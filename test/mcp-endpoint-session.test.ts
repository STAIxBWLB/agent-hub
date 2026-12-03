import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { mcpServerOptions, mcpToolList } from "../src/hub/mcp-bridge-core.ts";
import { DEFAULT_ROLES } from "../src/hub/hub-tools.ts";
import { projectProfile } from "../src/hub/profiles.ts";

// #1780 T2a-2c: an endpoint session is admitted by the control path, serves initialize, tools/list and tools/call, and keeps the account label and no path (AC7).
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(20); return condition(); };

async function boot(extra: Record<string, unknown> = {}) {
  const root = realPath(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ahs-"))), project = join(root, "project"), stateDir = join(project, "state"), home = mkdtempSync("/tmp/ahm-");
  mkdirSync(stateDir, { recursive: true });
  cleanup.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const daemon = await startDaemon({ cwd: project, stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {}, mcpHome: home, mcpServe: true, config: {
    ...DEFAULT_CONFIG, roles: { codex: ["implementer"], claude: ["planner"] }, roster: { ...DEFAULT_CONFIG.roster, codex: true, claude: true, pi: false, kimi: false, qwen: false, jcode: false, local: false }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
    snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false }, ...extra } as never });
  cleanup.push(() => daemon.stop());
  const token = readFileSync(join(stateDir, "control-token"), "utf8").trim(), path = join(home, "run", "p1", "mcp.sock");
  expect(await until(() => existsSync(path))).toBe(true);
  return { stateDir, project, path, token, bus: daemon.bus };
}
type Session = { socket: Socket; lines: any[]; call(id: number, method: string, params?: unknown): Promise<any>; closed: Promise<void> };
async function open(path: string, hello: Record<string, unknown>): Promise<Session> {
  const socket = createConnection(path), lines: any[] = []; let buffer = "";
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
  return { socket, lines, call, closed };
}
const base = (token: string, over: Record<string, unknown> = {}) => ({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token, ...over });

test("initialize and tools/list over the socket equal the shared core's answer for the same peer and mode", async () => {
  const { path, token } = await boot();
  const session = await open(path, base(token));
  const init = (await session.call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).result;
  const surface = { peerId: "codex", toolsMode: true, channel: false, permissionTool: false, deliveryOnly: false, roles: { ...DEFAULT_ROLES, codex: ["implementer"], claude: ["planner"] }, sessionRoles: [], profile: projectProfile("dev") };
  const core = mcpServerOptions(surface as never);
  expect(init.protocolVersion).toBe("2025-06-18");
  expect(init.capabilities).toEqual(core.capabilities);
  expect(init.serverInfo.name).toBe("agent-hub");
  expect(init.instructions).toContain("agent-hub task tools for this project");
  const list = (await session.call(2, "tools/list")).result;
  const names = list.tools.map((tool: { name: string }) => tool.name);
  expect(names).toContain("hub_send");
  expect(names).not.toContain("hub_inbox"); // a tools-mode session has no inbox, as the bridge's list says
  expect(mcpToolList(surface as never, undefined).tools.map((tool: { name: string }) => tool.name).includes("hub_send")).toBe(true);
  expect((await session.call(3, "ping")).result).toEqual({});
  expect((await session.call(4, "nope/never")).error.code).toBe(-32601);
}, 40_000);

test("a tools/call reaches a hub tool, and a refused call returns the bridge's refusal text", async () => {
  const { path, token } = await boot();
  const session = await open(path, base(token));
  const sent = (await session.call(1, "tools/call", { name: "hub_send", arguments: { text: "hello from the relay" } })).result;
  expect(sent.content[0].text).toContain("sent to:");
  const listed = (await session.call(2, "tools/call", { name: "hub_task_list", arguments: {} })).result;
  expect(listed.content[0].text).toBe(JSON.stringify({ tasks: [], total: 0 }));
  const implementerOnly = await open(path, base(token, { permissionTool: true }));
  const denied = (await implementerOnly.call(1, "tools/call", { name: "hub_inbox_x", arguments: {} })).result;
  expect(denied).toEqual({ content: [{ type: "text", text: "tool unavailable to this owned implementer child" }], isError: true });
  expect((await session.call(3, "tools/call", { arguments: {} })).error.code).toBe(-32602);
}, 40_000);

test("a pull-only channel session reads its inbox, and a hello the control path refuses gets one error line and a close", async () => {
  const { path, token } = await boot();
  const session = await open(path, base(token, { mode: "channel", peer: "claude" }));
  const inbox = (await session.call(1, "tools/call", { name: "hub_inbox", arguments: {} })).result;
  expect(inbox.content[0].text).toContain("(no queued hub messages)");
  const wrongRoot = await open(path, base(token, { projectRoot: "/somewhere/else" }));
  await wrongRoot.closed;
  expect(wrongRoot.lines[0].error.message).toContain("the hub refused this session");
  const unknown = await open(path, base(token, { roles: ["planner"] }));
  await unknown.closed;
  expect(unknown.lines).toEqual([]);
}, 40_000);

test("AC7: a declared home budgets under its label, an undeclared or missing one under the bare key, and no home path appears anywhere", async () => {
  const team = mkdtempSync("/tmp/ahh-team-"), other = mkdtempSync("/tmp/ahh-other-");
  cleanup.push(() => { rmSync(team, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); });
  const { path, token, stateDir, bus } = await boot({ accounts: { team: { kind: "claude", home: team } } });
  const label = () => (bus.peers.get("claude") as { accountLabel?: string } | undefined)?.accountLabel;
  const declared = await open(path, base(token, { mode: "channel", peer: "claude", home: team }));
  await declared.call(1, "initialize", { protocolVersion: "2025-06-18" });
  expect(await until(() => label() === "team")).toBe(true);
  declared.socket.destroy();
  await declared.closed;
  for (const home of [other, undefined]) {
    const session = await open(path, base(token, { mode: "channel", peer: "claude", ...(home ? { home } : {}) }));
    await session.call(1, "initialize", { protocolVersion: "2025-06-18" });
    await sleep(100);
    expect(label()).toBeUndefined();
    session.socket.destroy();
    await session.closed;
  }
  const everything = [join(stateDir, "status.json"), ...readdirSync(stateDir).filter(name => name.endsWith(".log") || name.endsWith(".jsonl")).map(name => join(stateDir, name))].map(file => readFileSync(file, "utf8")).join("\n");
  expect(everything).not.toContain(team);
  expect(everything).not.toContain(other);
}, 40_000);

import { ControlClient } from "../src/hub/control-client.ts";
test("every refusal path of ControlClient.inProcess closes its link: a refused, a non-welcome and a timed-out hello", async () => {
  const run = async (answer: ((msg: any, receive: (msg: any) => void) => void) | undefined, timeoutMs: number) => {
    let closes = 0;
    const link = { readyState: 1, send: (text: string) => { const msg = JSON.parse(text); if (answer) queueMicrotask(() => answer(msg, receiveRef)); }, close: () => { closes++; link.readyState = 3; } };
    let receiveRef: (msg: any) => void = () => {};
    await expect(ControlClient.inProcess(receive => { receiveRef = receive; return link as never; }, { token: "x" }, timeoutMs)).rejects.toBeInstanceOf(Error);
    return closes;
  };
  expect(await run((msg, receive) => receive({ rid: msg.rid, ok: false, error: "no" }), 1000)).toBe(1);
  expect(await run((msg, receive) => receive({ rid: msg.rid, t: "status", ok: true }), 1000)).toBe(1);
  expect(await run(undefined, 50)).toBe(1);
});
