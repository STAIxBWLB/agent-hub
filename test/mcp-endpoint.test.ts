import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { startMcpEndpoint, type McpEndpoint } from "../src/hub/mcp-endpoint.ts";

// #1780 T1 (AC4): hello validation before any MCP byte, socket permissions, and cleanup. The home is a short /tmp path: a socket path is limited to about 104 bytes.
const TOKEN = "t".repeat(48);
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const hello = (over: Record<string, unknown> = {}) => JSON.stringify({ v: 1, mode: "channel", peer: "claude", pid: process.pid, ppid: process.ppid, cwd: "/work/project", home: "/home/person/.claude", token: TOKEN, ...over });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function homeDir(): string { const dir = mkdtempSync("/tmp/ahm-"); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; }
async function start(home = homeDir(), extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const result = await startMcpEndpoint({ home, projectId: "p1", token: TOKEN, log: line => lines.push(line), accountLabel: (path, peer) => path === "/home/person/.claude-work" && peer === "claude" ? "work" : undefined, ...extra });
  if (result.ok) cleanup.push(() => result.endpoint.stop());
  return { result, home, lines };
}
const connect = (path: string): Promise<{ socket: Socket; received: string[]; closed: Promise<void> }> => new Promise((resolve, reject) => {
  const socket = createConnection(path), received: string[] = [];
  const closed = new Promise<void>(done => socket.once("close", () => done()));
  socket.setEncoding("utf8"); socket.on("data", chunk => received.push(String(chunk)));
  socket.once("connect", () => resolve({ socket, received, closed })); socket.once("error", reject);
  cleanup.push(() => socket.destroy());
});
const endpointOf = (result: Awaited<ReturnType<typeof start>>["result"]): McpEndpoint => { if (!result.ok) throw new Error(result.refusal); return result.endpoint; };

test("every malformed or unknown hello is closed with no reply and no session", async () => {
  const endpoint = endpointOf((await start()).result);
  const bads = [hello({ token: "short" }), hello({ v: undefined }), hello({ peer: "Bad Peer" }), hello({ peer: "user" }), hello({ pid: 0 }), hello({ pid: "1" }), hello({ ppid: -1 }), hello({ cwd: "" }), hello({ home: 7 }), "[]", "null", "{"];
  for (const line of bads) {
    const client = await connect(endpoint.path);
    client.socket.write(`${line}\n`);
    await Promise.race([client.closed, sleep(1000).then(() => { throw new Error(`not closed: ${line.slice(0, 40)}`); })]);
    expect(client.received).toEqual([]);
  }
  expect(endpoint.sessions()).toEqual([]);
});

test("the socket is 0600 in a 0700 directory, and a valid hello opens a session that keeps a label and no path", async () => {
  const { result } = await start();
  const endpoint = endpointOf(result);
  expect(lstatSync(endpoint.path).mode & 0o777).toBe(0o600);
  expect(lstatSync(join(endpoint.path, "..")).mode & 0o777).toBe(0o700);
  const client = await connect(endpoint.path);
  client.socket.write(`${hello({ mode: "tools", home: "/home/person/.claude-work" })}\n`);
  await sleep(100);
  const [session] = endpoint.sessions();
  expect(session).toMatchObject({ peer: "claude", mode: "tools", pid: process.pid, accountLabel: "work" });
  expect(JSON.stringify(session)).not.toContain("/home/person");
  client.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" })}\n`);
  await sleep(100);
  expect(JSON.parse(client.received.join("").trim())).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32601, message: "not served yet" } });
  client.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  await sleep(50);
  expect(client.received.join("").trim().split("\n")).toHaveLength(1);
});

test("a wrong token, an unknown version, a malformed line or another user's process closes the connection with no reply and no session", async () => {
  const { result } = await start(undefined, { uidOfPid: (pid: number) => pid === 4242 ? 0 : process.getuid?.() });
  const endpoint = endpointOf(result);
  for (const line of [hello({ token: "w".repeat(48) }), hello({ v: 9 }), hello({ mode: "x" }), "garbage", hello({ pid: 4242 })]) {
    const client = await connect(endpoint.path);
    client.socket.write(`${line}\n`);
    await Promise.race([client.closed, sleep(1000).then(() => { throw new Error(`not closed: ${line.slice(0, 40)}`); })]);
    expect(client.received).toEqual([]);
  }
  expect(endpoint.sessions()).toEqual([]);
});

test("a connection that sends no hello is closed after the timeout, and an oversized hello is closed at once", async () => {
  const { result } = await start(undefined, { helloTimeoutMs: 100 });
  const endpoint = endpointOf(result);
  const silent = await connect(endpoint.path);
  await Promise.race([silent.closed, sleep(1500).then(() => { throw new Error("silent connection stayed open"); })]);
  const big = await connect(endpoint.path);
  big.socket.write("x".repeat(20_000));
  await Promise.race([big.closed, sleep(1500).then(() => { throw new Error("oversized hello stayed open"); })]);
  expect(endpoint.sessions()).toEqual([]);
});

test("a group-writable socket directory is refused, naming the path and the fix", async () => {
  const home = homeDir();
  mkdirSync(join(home, "run", "p1"), { recursive: true });
  chmodSync(join(home, "run"), 0o700); chmodSync(join(home, "run", "p1"), 0o775);
  const { result } = await start(home);
  expect(result.ok).toBe(false);
  if (!result.ok) { expect(result.refusal).toContain(join(home, "run", "p1")); expect(result.refusal).toContain("group or world accessible"); expect(result.refusal).toContain("chmod 700"); }
  expect(existsSync(join(home, "run", "p1", "mcp.sock"))).toBe(false);
  chmodSync(join(home, "run"), 0o755);
  chmodSync(join(home, "run", "p1"), 0o700);
  const run = await start(home);
  expect(run.result.ok).toBe(false);
  if (!run.result.ok) expect(run.result.refusal).toContain("run directory");
});

test("a directory owned by another user is refused where the OS reports a different owner", async () => {
  const { result } = await start(undefined, { daemonUid: (process.getuid?.() ?? 0) + 1 });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal).toContain("belongs to another user");
});

test("an existing socket is never unlinked: a live hub is named, and a stale one is left for the person", async () => {
  const first = await start();
  const live = await start(first.home);
  expect(live.result.ok).toBe(false);
  if (!live.result.ok) expect(live.result.refusal).toContain("another hub already serves");
  const path = endpointOf(first.result).path;
  await endpointOf(first.result).stop();
  expect(existsSync(path)).toBe(false); // a clean stop removes its own socket
  // Leave a dead socket file the way a crashed hub does: bind, then drop the listener without unlinking.
  const stale = Bun.spawnSync([process.execPath, "-e", `const net=require("node:net");const s=net.createServer();s.listen(${JSON.stringify(path)},()=>process.exit(0));`]);
  expect(stale.exitCode).toBe(0);
  expect(existsSync(path)).toBe(true);
  const again = await start(first.home);
  expect(again.result.ok).toBe(false);
  if (!again.result.ok) { expect(again.result.refusal).toContain("stale MCP socket"); expect(again.result.refusal).toContain(path); }
  expect(existsSync(path)).toBe(true);
});

test("stop closes open sessions and removes the socket", async () => {
  const { result } = await start();
  const endpoint = endpointOf(result);
  const client = await connect(endpoint.path);
  client.socket.write(`${hello()}\n`);
  await sleep(100);
  expect(endpoint.sessions()).toHaveLength(1);
  await endpoint.stop();
  await client.closed;
  expect(existsSync(endpoint.path)).toBe(false);
  expect(endpoint.sessions()).toEqual([]);
});

test("a path longer than the platform allows is refused before anything is created", async () => {
  const home = homeDir();
  const { result } = await start(join(home, "x".repeat(90)));
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.refusal).toContain("longer than the platform allows");
});

test("a hub home that holds no run directory yet is created private", async () => {
  const home = join(homeDir(), "fresh");
  writeFileSync(join(homeDir(), "unused"), "");
  const { result } = await start(home);
  expect(result.ok).toBe(true);
  expect(lstatSync(join(home, "run")).mode & 0o777).toBe(0o700);
});
