// #1830 S5j: the daemon boot and the socket session opener that the mcp-endpoint tests each declared. The caller passes its own `cleanup` list (its afterEach drains it), so the caller still owns teardown and ordering.
import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../../src/hub/daemon.ts";
import { realPath } from "../../src/hub/project.ts";
import { untilReturnDeadline8000Sleep20P1 as until } from "./until.ts";

export type McpEndpointBoot = { evidence?: "development-channel-launch" | "unknown"; extra?: Record<string, unknown>; prefix?: string };

export function mcpEndpointRig(cleanup: (() => unknown)[]) {
  async function boot({ evidence, extra = {}, prefix = "ahp-" }: McpEndpointBoot = {}) {
    const root = realPath(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix))), project = join(root, "project"), stateDir = join(project, "state"), home = mkdtempSync("/tmp/ahm-");
    mkdirSync(stateDir, { recursive: true });
    cleanup.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
    const daemon = await startDaemon({ cwd: project, stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {}, mcpHome: home, mcpServe: true, ...(evidence === undefined ? {} : { mcpChannelEvidence: () => evidence }), config: {
      ...DEFAULT_CONFIG, roles: { codex: ["implementer"], claude: ["planner"] }, roster: { ...DEFAULT_CONFIG.roster, codex: true, claude: true, pi: false, kimi: false, qwen: false, jcode: false, local: false }, batch_ms: 0,
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
      snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false }, ...extra } as never });
    cleanup.push(() => daemon.stop());
    const token = readFileSync(join(stateDir, "control-token"), "utf8").trim(), path = join(home, "run", "p1", "mcp.sock");
    expect(await until(() => existsSync(path))).toBe(true);
    return { bus: daemon.bus, token, path, stateDir, project };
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
  return { boot, open };
}
