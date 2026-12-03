import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod/v4";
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

async function fakeEndpoint(f: ReturnType<typeof fixture>, handle: (socket: Socket, frame: any, sequence: number) => void) {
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
        handle(socket, JSON.parse(line), sequence);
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
