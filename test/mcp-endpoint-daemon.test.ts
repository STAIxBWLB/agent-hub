import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";

// #1780 T1 through a started daemon: status.json names the socket, a hello carrying the control token opens a session, and a stop removes the socket.
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(20); return condition(); };

async function boot(withHome: boolean) {
  const root = realPath(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ahd-"))), project = join(root, "project"), stateDir = join(project, "state"), home = mkdtempSync("/tmp/ahm-");
  mkdirSync(stateDir, { recursive: true });
  cleanup.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const daemon = await startDaemon({ cwd: project, stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {}, ...(withHome ? { mcpHome: home } : {}), config: {
    ...DEFAULT_CONFIG, roles: { codex: ["implementer"] }, roster: { ...DEFAULT_CONFIG.roster, codex: true, pi: false, claude: false, kimi: false, qwen: false, jcode: false, local: false }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
    snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false } } });
  let stopped = false;
  cleanup.push(async () => { if (!stopped) await daemon.stop(); });
  return { daemon, stateDir, home, stop: async () => { stopped = true; await daemon.stop(); } };
}
const status = (stateDir: string) => JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));

test("a daemon given a hub home listens, records mcpSocket in status.json, serves a valid hello and removes the socket on stop", async () => {
  const { stateDir, home, stop } = await boot(true);
  const path = join(home, "run", "p1", "mcp.sock");
  expect(await until(() => existsSync(path))).toBe(true);
  expect(status(stateDir).mcpSocket).toBe(path);
  const token = readFileSync(join(stateDir, "control-token"), "utf8").trim();
  const replies: string[] = [];
  const socket = createConnection(path); socket.setEncoding("utf8"); socket.on("data", chunk => replies.push(String(chunk)));
  await new Promise(resolve => socket.once("connect", resolve));
  socket.write(`${JSON.stringify({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: stateDir, token })}\n`);
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
  expect(await until(() => replies.join("").includes("not served yet"))).toBe(true);
  const wrong = createConnection(path); const closed = new Promise<void>(done => wrong.once("close", () => done()));
  await new Promise(resolve => wrong.once("connect", resolve));
  wrong.write(`${JSON.stringify({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: stateDir, token: "x".repeat(token.length) })}\n`);
  await Promise.race([closed, sleep(2000).then(() => { throw new Error("wrong token stayed open"); })]);
  socket.destroy();
  await stop();
  expect(existsSync(path)).toBe(false);
}, 40_000);

test("a daemon given no hub home opens no endpoint and writes no mcpSocket", async () => {
  const { stateDir, home } = await boot(false);
  await sleep(200);
  expect(status(stateDir).mcpSocket).toBeUndefined();
  expect(existsSync(join(home, "run"))).toBe(false);
}, 40_000);
