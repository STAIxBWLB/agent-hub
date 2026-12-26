import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod/v4";
import { WsPeer } from "../src/adapters/channel-peer.ts";
import { claudeRelayParentEvidence } from "../src/adapters/claude-channel-evidence.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { realPath } from "../src/hub/project.ts";
import { untilReturnDeadline8000Sleep20P1 as until } from "./helpers/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const entry = resolve(import.meta.dir, "../plugins/agent-hub/server.js");

function fixture() {
  const root = realPath(mkdtempSync("/tmp/ahr-"));
  const project = join(root, "project"), stateDir = join(project, ".agenthub", "state"), home = join(root, "hub");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(project, ".agenthub", "config.json"), "{}");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return { project, stateDir, home, endpoint: join(home, "run", "p1", "mcp.sock") };
}

function host(f: ReturnType<typeof fixture>, mode: "channel" | "tools") {
  const client = new Client({ name: "fixture", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], cwd: f.project, stderr: "ignore", env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin", AGENTHUB_PROJECT_DIR: f.project, AGENTHUB_STATE_DIR: f.stateDir,
    AGENTHUB_PEER_ID: mode === "channel" ? "claude" : "codex", CLAUDE_CONFIG_DIR: join(f.home, "fixture-native-home"),
    ...(mode === "channel" ? { AGENTHUB_CHANNEL: "1" } : { AGENTHUB_MODE: "tools" }),
  } });
  cleanup.push(() => client.close());
  return { client, connect: () => client.connect(transport) };
}

const channelNotification = z.object({ method: z.literal("notifications/claude/channel"), params: z.object({ content: z.string() }) });

for (const mcpServe of [true, false]) test(`the bundled relay uses the served endpoint or the old bridge: ${mcpServe}`, async () => {
  const f = fixture(), seen: string[] = [];
  const daemon = await startDaemon({ cwd: f.project, stateDir: f.stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    mcpHome: f.home, mcpServe, mcpChannelEvidence: hello => { seen.push(hello.home ?? ""); return "development-channel-launch"; },
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } } });
  cleanup.push(() => daemon.stop());
  const status = JSON.parse(readFileSync(join(f.stateDir, "status.json"), "utf8"));
  expect(status.mcpSocket).toBe(f.endpoint);
  expect(status.mcpServing === true).toBe(mcpServe);
  const client = host(f, "channel");
  const pushes: string[] = [];
  client.client.setNotificationHandler(channelNotification, message => { pushes.push(message.params.content); });
  await client.connect();
  expect((await client.client.listTools()).tools.some(tool => tool.name === "hub_inbox")).toBe(true);
  expect(seen).toEqual(mcpServe ? [join(f.home, "fixture-native-home")] : []);
  daemon.bus.publish(newEnvelope("user", "fixture channel message", { to: ["claude"] }));
  if (mcpServe) {
    expect(await until(() => pushes.includes("fixture channel message"))).toBe(true);
  } else {
    const pulled = await client.client.callTool({ name: "hub_inbox", arguments: {} });
    expect(JSON.stringify(pulled)).toContain("fixture channel message");
    expect(pushes).toEqual([]);
  }
}, 30_000);

test("#2593 a hung parent reader leaves the bundled relay attached for inbox pulls", async () => {
  const f = fixture(), logs: string[] = [];
  let reads = 0, elapsed = Infinity;
  const daemon = await startDaemon({ cwd: f.project, stateDir: f.stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    mcpHome: f.home, mcpServe: true, mcpChannelEvidence: async hello => {
      const start = performance.now();
      const result = await claudeRelayParentEvidence(hello.pid, hello.ppid, () => {
        reads++;
        return new Promise<string>(() => {});
      }, line => logs.push(line));
      elapsed = performance.now() - start;
      return result;
    },
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } } });
  cleanup.push(() => daemon.stop());
  const client = host(f, "channel");
  await client.connect();
  expect(reads).toBe(2);
  expect(elapsed).toBeLessThan(2_000);
  expect(logs).toEqual(["Claude relay parent evidence unknown: timeout"]);
  const peer = daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("missing channel peer");
  expect(peer.claudeRelay).toBe(true);
  expect(peer.attachMode).toBe("tools-only");
  expect(peer.attachEvidence).toBe("unknown");
  const owner = peer.ownerAttachment;
  expect(owner).toBeDefined();
  daemon.bus.publish(newEnvelope("user", "fixture after timeout", { to: ["claude"] }));
  const reply = await client.client.callTool({ name: "hub_inbox", arguments: {} });
  expect(JSON.stringify(reply)).toContain("fixture after timeout");
  expect(peer.claudeRelay).toBe(true);
  expect(peer.ownerAttachment).toEqual(owner);
}, 15_000);

async function fakeEndpoint(f: ReturnType<typeof fixture>, handle: (socket: Socket, frame: any, sequence: number, line: string) => void) {
  mkdirSync(dirname(f.endpoint), { recursive: true, mode: 0o700 });
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    const sequence = ++connections;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", chunk => {
      pending += chunk;
      let i: number;
      while ((i = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        handle(socket, JSON.parse(line), sequence, line);
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(f.endpoint, resolve); });
  chmodSync(f.endpoint, 0o600);
  const writeStatus = (instanceId: string, cwd = f.project) => writeFileSync(join(f.stateDir, "status.json"), JSON.stringify({
    projectId: "p1", instanceId, cwd, mcpServing: true, mcpSocket: f.endpoint,
  }));
  writeStatus("first");
  writeFileSync(join(f.stateDir, "control-token"), "synthetic");
  cleanup.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { connections: () => connections, writeStatus };
}

const reply = (socket: Socket, id: unknown, result: unknown) => socket.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");

test("relay keeps the two request directions independent at capacity and after disconnect (#2130)", async () => {
  const f = fixture();
  const received: unknown[] = [], output: { id: string | number; error?: { code: number } }[] = [];
  let link: Socket | undefined;
  await fakeEndpoint(f, (socket, message, sequence) => {
    if (sequence !== 1 || message.v === 1) return; // No admission on reconnect.
    if (message.method === "ping") { reply(socket, message.id, {}); return; }
    link = socket;
    received.push(message);
  });
  const child = spawn(process.execPath, [resolve(import.meta.dir, "../src/adapters/claude-relay.ts")], {
    cwd: f.project, env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: f.home, AMEM_HOME: join(f.home, "amem"), AGENTHUB_HOME: f.home,
      AGENTHUB_PROJECT_DIR: f.project, AGENTHUB_STATE_DIR: f.stateDir, AGENTHUB_PEER_ID: "codex", AGENTHUB_MODE: "tools",
    },
  });
  const closed = once(child, "close");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  });
  createInterface({ input: child.stdout }).on("line", line => output.push(JSON.parse(line)));
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + "\n");
  const requests = Array.from({ length: 128 }, (_, id) => ({ jsonrpc: "2.0", id, method: "tools/list" }));
  requests.forEach(send);
  expect(await until(() => received.length === requests.length)).toBe(true);

  const question = { jsonrpc: "2.0", id: "server", method: "roots/list" };
  link!.write(JSON.stringify(question) + "\n");
  expect(await until(() => output.length === 1)).toBe(true);
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
  const answer = { jsonrpc: "2.0", id: question.id, result: { roots: [] } };
  send(cancel);
  send(answer);
  send({ jsonrpc: "2.0", id: 128, method: "tools/list" });
  expect(await until(() => received.length >= 130 && output.length >= 2)).toBe(true);
  expect(received).toEqual([...requests, cancel, answer]);
  expect(output[0]).toEqual(question);
  expect(output.map(row => [row.id, row.error?.code])).toEqual([[question.id, undefined], [128, -32000]]);

  const collision = { ...question, id: 0 };
  link!.write(JSON.stringify(collision) + "\n");
  expect(await until(() => output.length === 3)).toBe(true);
  expect(output[2]).toEqual(collision);
  link!.destroy();
  expect(await until(() => output.length >= 3 + requests.length)).toBe(true);
  expect(output.slice(3).map(row => [row.id, row.error?.code])).toEqual(requests.map(row => [row.id, -32000]));

  send({ ...answer, id: collision.id });
  send({ jsonrpc: "2.0", id: "down", method: "tools/list" });
  expect(await until(() => output.some(row => row.id === "down"))).toBe(true);
  child.stdin.end();
  expect(await closed).toEqual([0, null]);
  expect(output.slice(3 + requests.length).map(row => [row.id, row.error?.code])).toEqual([["down", -32000]]);
}, 30_000);

test("relay reconnects after daemon replacement without repeating initialize or an unconfirmed tool call", async () => {
  const f = fixture(), hellos: any[] = [], calls: string[] = [];
  let initializes = 0;
  const endpoint = await fakeEndpoint(f, (socket, message, sequence) => {
    if (message.v === 1) { hellos.push(message); return; }
    if (message.method === "ping") reply(socket, message.id, {});
    if (message.method === "initialize") {
      initializes++;
      reply(socket, message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fixture", version: "1" } });
    }
    if (message.method === "tools/call") {
      calls.push(message.params.name);
      if (sequence === 1) { endpoint.writeStatus("replacement"); socket.destroy(); }
      else reply(socket, message.id, { content: [{ type: "text", text: "replacement reply" }] });
    }
  });
  const { client, connect } = host(f, "tools");
  let relists = 0;
  client.setNotificationHandler(z.object({ method: z.literal("notifications/tools/list_changed") }), () => { relists++; });
  await connect();
  await expect(client.callTool({ name: "hub_send", arguments: { text: "once only" } })).rejects.toThrow("outcome may be unknown");
  expect(await until(() => relists === 1)).toBe(true);
  expect((await client.callTool({ name: "hub_task_list", arguments: {} })).content).toEqual([{ type: "text", text: "replacement reply" }]);
  expect(hellos).toMatchObject([{ mode: "tools", instanceId: "first", reconnect: false }, { mode: "tools", instanceId: "replacement", reconnect: true }]);
  expect(initializes).toBe(1);
  expect(calls).toEqual(["hub_send", "hub_task_list"]);
}, 20_000);

test("a terminal close after relay startup is reported and stops reconnecting", async () => {
  const f = fixture();
  const endpoint = await fakeEndpoint(f, (socket, message, sequence) => {
    if (sequence > 1) {
      if (message.v === 1) socket.end(JSON.stringify({ jsonrpc: "2.0", id: null,
        error: { code: -32000, message: "fixture closed", data: { closeCode: 4430 } } }) + "\n");
      return;
    }
    if (message.method === "ping") reply(socket, message.id, {});
    if (message.method === "initialize") reply(socket, message.id, {
      protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
    });
    if (message.method === "tools/call") socket.destroy();
  });
  const { client, connect } = host(f, "channel");
  await connect();
  await expect(client.callTool({ name: "hub_send", arguments: {} })).rejects.toThrow("outcome may be unknown");
  let text = "";
  const deadline = Date.now() + 4000;
  do {
    const result = await client.callTool({ name: "hub_inbox", arguments: {} });
    text = JSON.stringify(result.content);
    if (text.includes("this Claude launch ended")) break;
    await Bun.sleep(50);
  } while (Date.now() < deadline);
  expect(text).toContain("this Claude launch ended; start a new session with ahub claude, or use a plain session with hub_inbox");
  await Bun.sleep(1200);
  expect(endpoint.connections()).toBe(2);
}, 20_000);

test("a descriptor naming a different project falls back before sending hello", async () => {
  const f = fixture();
  const endpoint = await fakeEndpoint(f, () => { throw new Error("unexpected connection to other project"); });
  endpoint.writeStatus("different-project", join(f.home, "other"));
  const { client, connect } = host(f, "tools");
  await connect();
  expect((await client.listTools()).tools.some(tool => tool.name === "hub_send")).toBe(true);
  expect(endpoint.connections()).toBe(0);
}, 20_000);

test("stale served status with no socket leaves initialize to the offline bridge", async () => {
  const f = fixture();
  writeFileSync(join(f.stateDir, "status.json"), JSON.stringify({
    projectId: "p1", instanceId: "stale-instance", cwd: f.project, mcpServing: true, mcpSocket: f.endpoint,
  }));
  const { client, connect } = host(f, "channel");
  await connect();
  expect((await client.listTools()).tools.some(tool => tool.name === "hub_inbox")).toBe(true);
  const result = await client.callTool({ name: "hub_inbox", arguments: {} });
  expect(JSON.stringify(result.content)).toContain("hub is not running for this project");
}, 20_000);

for (const refusal of ["terminal", "silent"] as const) test(`an unsuccessful first endpoint probe leaves initialize to the bridge: ${refusal}`, async () => {
  const f = fixture();
  const endpoint = await fakeEndpoint(f, (socket, message) => {
    if (refusal === "terminal" && message.v === 1) socket.end(JSON.stringify({ jsonrpc: "2.0", id: null,
      error: { code: -32000, message: "fixture closed", data: { closeCode: 4430 } } }) + "\n");
  });
  const { client, connect } = host(f, "channel");
  await connect();
  expect((await client.listTools()).tools.some(tool => tool.name === "hub_inbox")).toBe(true);
  expect(endpoint.connections()).toBe(1);
}, 20_000);

for (const scenario of ["normal", "absent-endpoint", "reconnect", "terminal-close", "refusal", "daemon-replacement"]) {
  test(`relay contract v1 replays ${scenario}`, async () => {
    const f = fixture();
    const received = { "endpoint<": [] as string[], "host<": [] as string[], "stderr<": [] as string[] };
    const checked = { "endpoint<": 0, "host<": 0, "stderr<": 0 };
    let activeSocket: Socket | undefined;
    const endpoint = scenario === "absent-endpoint" ? undefined : await fakeEndpoint(f, (socket, _frame, _sequence, line) => {
      activeSocket = socket;
      received["endpoint<"].push(line);
    });
    if (!endpoint) writeFileSync(join(f.stateDir, "status.json"), JSON.stringify({
      projectId: "p1", instanceId: "first", cwd: f.project, mcpServing: false,
    }));
    const nativeHome = join(f.home, "fixture-native-home");
    const child = spawn(process.execPath, [resolve(import.meta.dir, "../src/adapters/claude-relay.ts")], {
      cwd: f.project,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: f.home, AMEM_HOME: join(f.home, "amem"), AGENTHUB_HOME: f.home,
        AGENTHUB_PROJECT_DIR: f.project, AGENTHUB_STATE_DIR: f.stateDir, AGENTHUB_PEER_ID: "codex", AGENTHUB_MODE: "tools",
        CLAUDE_CONFIG_DIR: nativeHome, CLAUDE_CODE_SESSION_ID: "feedface-0000-4000-8000-000000000001",
        AGENTHUB_LAUNCH_ID: "fixture-launch", AGENTHUB_PERMISSION_TOOL: "1", AGENTHUB_DELIVERY_ONLY: "true",
      },
    });
    const closed = once(child, "close");
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    });
    createInterface({ input: child.stdout }).on("line", line => received["host<"].push(line));
    createInterface({ input: child.stderr }).on("line", line => received["stderr<"].push(line));

    const jsonStringBody = (value: string) => JSON.stringify(value).slice(1, -1);
    const values: Record<string, string> = {
      PID: String(child.pid), PPID: String(process.pid), PROJECT: jsonStringBody(f.project),
      HOME: jsonStringBody(nativeHome), TOKEN: "synthetic",
    };
    const expand = (line: string) => line.replaceAll(/\{\{([A-Z_]+)\}\}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`Unbound transcript placeholder: ${key}`);
      return value;
    });

    const transcript = readFileSync(join(import.meta.dir, "fixtures", "relay", `${scenario}.txt`), "utf8");
    for (const [index, row] of transcript.trimEnd().split("\n").entries()) {
      const space = row.indexOf(" ");
      const direction = row.slice(0, space), line = row.slice(space + 1);
      switch (direction) {
        case "host>":
          child.stdin.write(expand(line) + "\n");
          break;
        case "endpoint>":
          if (!activeSocket) throw new Error("No connected fixture socket");
          activeSocket.write(expand(line) + "\n");
          break;
        case "control":
          if (!activeSocket || !endpoint) throw new Error("No fixture endpoint to disconnect");
          if (line === "replace") endpoint.writeStatus("replacement");
          else if (line !== "drop") throw new Error(`Unknown transcript control: ${line}`);
          activeSocket.destroy();
          break;
        case "endpoint<":
        case "host<":
        case "stderr<": {
          const offset = checked[direction]++;
          expect(await until(() => received[direction].length > offset), `${scenario}:${index + 1} ${row}`).toBe(true);
          const actual = received[direction][offset]!;
          if (direction === "endpoint<" && line.includes("{{READY_ID}}") && values.READY_ID === undefined) {
            const { id } = JSON.parse(actual);
            expect(id).toMatch(/^ahub-relay-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
            values.READY_ID = id;
          }
          expect(actual, `${scenario}:${index + 1}`).toBe(expand(line));
          break;
        }
        default:
          throw new Error(`Unknown transcript direction: ${direction}`);
      }
    }
    child.stdin.end();
    expect(await closed).toEqual([0, null]);
    // The legacy bridge emits its own startup diagnostics outside the endpoint contract.
    for (const direction of ["endpoint<", "host<", "stderr<"] as const) {
      if (direction !== "stderr<" || checked[direction] > 0) {
        expect(received[direction].slice(checked[direction]), `Unexpected ${direction} lines`).toEqual([]);
      }
    }
    expect(endpoint?.connections() ?? 0).toBe(transcript.split("\n").filter(line => line.startsWith('endpoint< {"v":')).length);
  }, 20_000);
}
