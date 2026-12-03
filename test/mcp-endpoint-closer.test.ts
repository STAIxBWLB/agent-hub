import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { realPath } from "../src/hub/project.ts";

// #1780 T2 closer: the bridge's pending-count footer on tool results, and the tools/list_changed re-announcement after a reconnect of the same peer (#221, #493, #490).
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(20); return condition(); };

async function boot(evidence: "development-channel-launch" | "unknown" = "unknown") {
  const root = realPath(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ahp-"))), project = join(root, "project"), stateDir = join(project, "state"), home = mkdtempSync("/tmp/ahm-");
  mkdirSync(stateDir, { recursive: true });
  cleanup.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const daemon = await startDaemon({ cwd: project, stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {}, mcpHome: home, mcpServe: true, mcpChannelEvidence: () => evidence, config: {
    ...DEFAULT_CONFIG, roles: { codex: ["implementer"], claude: ["planner"] }, roster: { ...DEFAULT_CONFIG.roster, codex: true, claude: true, pi: false, kimi: false, qwen: false, jcode: false, local: false }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
    snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false } } as never });
  cleanup.push(() => daemon.stop());
  const token = readFileSync(join(stateDir, "control-token"), "utf8").trim(), path = join(home, "run", "p1", "mcp.sock");
  expect(await until(() => existsSync(path))).toBe(true);
  return { bus: daemon.bus, token, path };
}
async function open(path: string, hello: Record<string, unknown>) {
  const socket: Socket = createConnection(path), lines: any[] = []; let buffer = "";
  socket.setEncoding("utf8"); socket.on("data", chunk => { buffer += chunk; let end; while ((end = buffer.indexOf("\n")) >= 0) { lines.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); } });
  cleanup.push(() => socket.destroy());
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  await new Promise(resolve => socket.once("connect", resolve));
  socket.write(`${JSON.stringify(hello)}\n`);
  const call = async (id: number, method: string, params?: unknown) => {
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`);
    expect(await until(() => lines.some(line => line.id === id))).toBe(true);
    return lines.find(line => line.id === id);
  };
  return { socket, lines, call, closed, notifications: () => lines.filter(line => line.method === "notifications/claude/channel") };
}
const channelHello = (token: string, over: Record<string, unknown> = {}) => ({ v: 1, mode: "channel", peer: "claude", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token, ...over });


const toolsHello = (token: string, over: Record<string, unknown> = {}) => ({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token, ...over });

test("a tool result carries the bridge's footer for important work waiting at the hub", async () => {
  const { bus, token, path } = await boot("unknown");
  const session = await open(path, channelHello(token));
  await session.call(1, "initialize", { protocolVersion: "2025-06-18" });
  bus.publish(newEnvelope("user", "urgent", { to: ["claude"], priority: "important" }));
  expect(await until(() => bus.queued("claude") === 1)).toBe(true);
  const sent = (await session.call(2, "tools/call", { name: "hub_send", arguments: { text: "[FYI] note", to: ["codex"] } })).result;
  const text = sent.content.map((block: { text: string }) => block.text).join("\n");
  expect(text).toContain("1 queued hub message(s), 1 important hub message(s) waiting: call hub_inbox before starting long local work");
  // The inbox itself says how many remain unread once, and never repeats the count in a footer.
  const inbox = (await session.call(3, "tools/call", { name: "hub_inbox", arguments: {} })).result;
  expect(inbox.content[0].text).toContain("urgent");
}, 40_000);

test("a new session of the same peer is told to list tools again only when the list differs from what the host last listed", async () => {
  const { token, path } = await boot();
  const first = await open(path, toolsHello(token));
  await first.call(1, "tools/list");
  first.socket.destroy();
  await first.closed;
  const same = await open(path, toolsHello(token));
  await sleep(1800);
  expect(same.lines.filter(line => line.method === "notifications/tools/list_changed")).toEqual([]);
  same.socket.destroy();
  await same.closed;
  const changed = await open(path, toolsHello(token, { permissionTool: true }));
  expect(await until(() => changed.lines.some(line => line.method === "notifications/tools/list_changed"))).toBe(true);
  // A peer whose host never listed gets no notification.
  const stranger = await open(path, toolsHello(token, { peer: "claude" }));
  await sleep(1800);
  expect(stranger.lines).toEqual([]);
}, 60_000);
