import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { startMcpEndpoint, type McpEndpoint } from "../src/hub/mcp-endpoint.ts";

// #1780 T2a, the three T1 review findings: the uid check does not block the loop, the run directory is created without a check first, and a stale socket is replaced only by a daemon that owns its project.
const TOKEN = "t".repeat(48);
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const hello = JSON.stringify({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token: TOKEN });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function homeDir(): string { const dir = mkdtempSync("/tmp/ahm-"); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; }
async function start(home: string, extra: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const result = await startMcpEndpoint({ home, projectId: "p1", token: TOKEN, log: line => lines.push(line), accountLabel: () => undefined, ...extra });
  if (result.ok) cleanup.push(() => result.endpoint.stop());
  return { result, lines };
}
const connect = (path: string): Promise<{ socket: Socket; received: string[] }> => new Promise((resolve, reject) => {
  const socket = createConnection(path), received: string[] = [];
  socket.setEncoding("utf8"); socket.on("data", chunk => received.push(String(chunk)));
  socket.once("connect", () => resolve({ socket, received })); socket.once("error", reject);
  cleanup.push(() => socket.destroy());
});
const endpointOf = (result: Awaited<ReturnType<typeof start>>["result"]): McpEndpoint => { if (!result.ok) throw new Error(result.refusal); return result.endpoint; };
const leaveStaleSocket = (path: string) => {
  const stale = Bun.spawnSync([process.execPath, "-e", `const net=require("node:net");const s=net.createServer();s.listen(${JSON.stringify(path)},()=>process.exit(0));`]);
  expect(stale.exitCode).toBe(0);
  expect(existsSync(path)).toBe(true);
};

test("the uid check is asynchronous: the loop keeps running while it waits, and a request sent right after the hello waits for the session", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { result } = await start(homeDir(), { uidOfPid: async () => { await held; return process.getuid?.(); } });
  const endpoint = endpointOf(result);
  const client = await connect(endpoint.path);
  client.socket.write(`${hello}\n${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })}\n`);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  await sleep(120);
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(5); // a blocking ps would have frozen the timer
  expect(endpoint.sessions()).toEqual([]);
  expect(client.received).toEqual([]);
  release();
  await sleep(100);
  expect(endpoint.sessions()).toHaveLength(1);
  expect(JSON.parse(client.received.join("").trim()).id).toBe(5);
});

test("two hubs creating the run directory at once never fail on EEXIST: one listens and the other names it", async () => {
  const home = homeDir();
  const [first, second] = await Promise.all([start(home), start(home)]);
  const ok = [first, second].filter(entry => entry.result.ok), refused = [first, second].filter(entry => !entry.result.ok);
  expect(ok).toHaveLength(1);
  expect(refused).toHaveLength(1);
  const refusal = refused[0]!.result;
  if (!refusal.ok) expect(refusal.refusal).toContain("another hub already serves");
});

test("a daemon that owns its project replaces a stale socket, and the replaced socket serves", async () => {
  const home = homeDir();
  const probe = await start(home);
  const path = endpointOf(probe.result).path;
  await endpointOf(probe.result).stop();
  leaveStaleSocket(path);
  const { result, lines } = await start(home, { exclusiveOwner: true });
  const endpoint = endpointOf(result);
  expect(lines.join("\n")).toContain("replaced a stale socket");
  const client = await connect(endpoint.path);
  client.socket.write(`${hello}\n`);
  await sleep(150);
  expect(endpoint.sessions()).toHaveLength(1);
});

test("a socket that answers is never replaced, even by the owner", async () => {
  const home = homeDir();
  const live = await start(home);
  const liveEndpoint = endpointOf(live.result);
  const second = await start(home, { exclusiveOwner: true });
  expect(second.result.ok).toBe(false);
  if (!second.result.ok) expect(second.result.refusal).toContain("another hub already serves");
  const client = await connect(liveEndpoint.path);
  client.socket.write(`${hello}\n`);
  await sleep(150);
  expect(liveEndpoint.sessions()).toHaveLength(1);
});

test("a regular file at the socket path is refused and left alone, even for the owner", async () => {
  const home = homeDir();
  const directory = join(home, "run", "p1");
  mkdirSync(directory, { recursive: true, mode: 0o700 }); chmodSync(join(home, "run"), 0o700); chmodSync(directory, 0o700);
  writeFileSync(join(directory, "mcp.sock"), "not a socket");
  const { result } = await start(home, { exclusiveOwner: true });
  expect(result.ok).toBe(false);
  expect(existsSync(join(directory, "mcp.sock"))).toBe(true);
});

test("two recoverers of one stale socket: exactly one listens and the other never removes its fresh socket", async () => {
  const home = homeDir();
  const probe = await start(home);
  const path = endpointOf(probe.result).path;
  await endpointOf(probe.result).stop();
  leaveStaleSocket(path);
  const [first, second] = await Promise.all([start(home, { exclusiveOwner: true }), start(home, { exclusiveOwner: true })]);
  const winners = [first, second].filter(entry => entry.result.ok);
  expect(winners).toHaveLength(1);
  const client = await connect(path);
  client.socket.write(`${hello}\n`);
  await sleep(150);
  expect(endpointOf(winners[0]!.result).sessions()).toHaveLength(1);
});

test("bytes that arrive while the uid check waits are bounded: a client that keeps sending is cut off, not buffered without limit", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { result } = await start(homeDir(), { uidOfPid: async () => { await held; return process.getuid?.(); } });
  const client = await connect(endpointOf(result).path);
  let closed = false;
  client.socket.once("close", () => { closed = true; });
  client.socket.write(`${hello}\n`);
  const junk = Buffer.alloc(64 * 1024, 0x61);
  for (let i = 0; i < 64 && !closed; i++) { client.socket.write(junk); await sleep(5); }
  await sleep(100);
  expect(closed).toBe(true);
  release();
  expect(endpointOf(result).sessions()).toHaveLength(0);
});

test("a relay that ends while the uid check waits leaves no session and no onSession call", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const opened: string[] = [];
  const { result } = await start(homeDir(), { uidOfPid: async () => { await held; return process.getuid?.(); }, onSession: (session: { id: string }) => opened.push(session.id) });
  const endpoint = endpointOf(result);
  const client = await connect(endpoint.path);
  client.socket.write(`${hello}\n`);
  await sleep(50);
  client.socket.end();
  await sleep(100);
  release();
  await sleep(100);
  expect(opened).toHaveLength(0);
  expect(endpoint.sessions()).toHaveLength(0);
});

test("a socket the probe cannot judge is not stale: an owner refuses and leaves it, only ECONNREFUSED or ENOENT counts as stale", async () => {
  const home = homeDir();
  const probe = await start(home);
  const path = endpointOf(probe.result).path;
  await endpointOf(probe.result).stop();
  leaveStaleSocket(path);
  // A mode-000 socket file makes connect fail with EACCES, an error that says nothing about whether a listener exists. The 1 s timeout takes the same branch;
  // a listener that accepts too slowly cannot be built without a seam on the probe, so EACCES stands for the "maybe alive" class.
  chmodSync(path, 0o000);
  const { result } = await start(home, { exclusiveOwner: true });
  expect(result.ok).toBe(false);
  expect(existsSync(path)).toBe(true);
  chmodSync(path, 0o600);
});
