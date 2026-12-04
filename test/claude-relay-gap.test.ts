import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod/v4";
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


test("a tool call made while the relay reconnects waits for the next connection and runs once, never twice", async () => {
  const f = fixture(), calls: string[] = [];
  const endpoint = await fakeEndpoint(f, (socket, message, sequence) => {
    if (message.v === 1) return;
    if (message.method === "ping") reply(socket, message.id, {});
    if (message.method === "initialize") reply(socket, message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
    if (message.method === "tools/call") {
      calls.push(`${sequence}:${message.params.name}`);
      if (sequence === 1) { endpoint.writeStatus("replacement"); socket.destroy(); }
      else reply(socket, message.id, { content: [{ type: "text", text: `ran ${message.params.name}` }] });
    }
  });
  const { client, connect } = host(f, "tools");
  await connect();
  // The first call was already written to the old socket: it keeps the unconfirmed-outcome answer and is never resent.
  await expect(client.callTool({ name: "hub_send", arguments: { text: "once only" } })).rejects.toThrow("outcome may be unknown");
  // These two arrive while the relay waits to reconnect: they are held, then forwarded in arrival order.
  const [one, two] = await Promise.all([client.callTool({ name: "hub_task_list", arguments: {} }), client.callTool({ name: "hub_inbox", arguments: {} })]);
  expect(one.content).toEqual([{ type: "text", text: "ran hub_task_list" }]);
  expect(two.content).toEqual([{ type: "text", text: "ran hub_inbox" }]);
  expect(calls).toEqual(["1:hub_send", "2:hub_task_list", "2:hub_inbox"]);
  expect(endpoint.connections()).toBe(2);
}, 30_000);
