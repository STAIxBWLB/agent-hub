// #1807 AC1 receipt probe: what a channel session's tools/call returns while its daemon is replaced.
// What this version sets up: a mkdtemp scratch folder holds the project, the hub home, the memory home, the Claude and Codex config dirs and HOME.
// The parent process environment is cleared to PATH and TMPDIR and then set to that folder BEFORE any hub module loads (the static imports below are
// Node built-ins only). It starts an in-process daemon on port 0, and one child that runs the repository's own channel entry with a small explicit env.
// It makes no model call and reads no credential. It is not a guarantee about earlier runs: run 1 was not isolated, see the isolation history in
// docs/verification/2026-11-30-upgrade-keep-1807.md. Run it under `env -i PATH=... TMPDIR=...`: bun scripts/benchmarks/daemon-replace-receipt-1219.ts
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Environment first. Nothing here needs a variable to load modules except PATH (to find `bun`/children) and TMPDIR (canonical temp root).
const rawDir = mkdtempSync(join(tmpdir(), "ahub-receipt-1219-"));
const KEEP = ["PATH", "TMPDIR"];
for (const key of Object.keys(process.env)) if (!KEEP.includes(key)) delete process.env[key];
const scratchEnv = (root: string): Record<string, string> => ({ HOME: root, AGENTHUB_HOME: join(root, "hub-home"), AMEM_HOME: join(root, "memory-home"), CLAUDE_CONFIG_DIR: join(root, "claude-home"), CODEX_HOME: join(root, "codex-home") });
Object.assign(process.env, scratchEnv(rawDir));
const { realPath } = await import("../../src/hub/project.ts");
const dir = realPath(rawDir);
Object.assign(process.env, scratchEnv(dir));
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
const { startDaemon, DEFAULT_CONFIG } = await import("../../src/hub/daemon.ts");
const { syntheticClaudeParentEvidenceSetup } = await import("../../test/fakes/claude-channel-parent.ts");

const config = { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } };
const start = () => startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
const until = async (check: () => boolean, ms: number) => { const t = Date.now(); while (!check() && Date.now() - t < ms) await Bun.sleep(10); return check(); };
const textOf = (r: unknown): string => {
  if (r instanceof Error) return r.message;
  const content = (r as { content?: unknown }).content;
  return Array.isArray(content) ? content.map(b => (b as { text?: string }).text ?? "").join("\n") : JSON.stringify(r);
};
const rows: Record<string, unknown>[] = [];
const timed = async (label: string, run: () => Promise<unknown>) => {
  const t = Date.now();
  try { const r = await run(); rows.push({ label, ms: Date.now() - t, isError: (r as { isError?: boolean }).isError === true, text: textOf(r).slice(0, 240) }); }
  catch (e) { rows.push({ label, ms: Date.now() - t, threw: String((e as Error).message).slice(0, 240) }); }
};

// The child gets an explicit small environment, never a filtered copy of this process's: PATH and TMPDIR, the scratch homes and the hub variables it needs.
const env: Record<string, string> = { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? dir, ...scratchEnv(dir),
  AGENTHUB_STATE_DIR: dir, AGENTHUB_PROJECT_DIR: dir, AGENTHUB_PEER_ID: "claude", AGENTHUB_CHANNEL: "1" };
const wrapper = join(dir, "channel.ts");
writeFileSync(wrapper, `${syntheticClaudeParentEvidenceSetup()} await import(${JSON.stringify(join(import.meta.dir, "../../src/adapters/claude-channel.ts"))});`);

let daemon = await start();
const client = new Client({ name: "receipt-1219", version: "1" });
const proxied = new Client({ name: "receipt-1219-proxied", version: "1" });
let proxy: ReturnType<typeof Bun.serve<{ up: WebSocket; queue: string[]; rid?: number }>> | undefined;
let failure: string | undefined;
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [wrapper], env, cwd: dir, stderr: "ignore" }));
  if (!await until(() => daemon.bus.peers.get("claude")?.state === "idle", 10_000)) throw new Error("channel never attached");
  await timed("A. tools/call while attached (baseline)", () => client.callTool({ name: "hub_inbox", arguments: {} }));
  await daemon.stop();
  await timed("B. tools/call with the daemon stopped", () => client.callTool({ name: "hub_inbox", arguments: {} }));
  const pending = (async () => { const t = Date.now(); const r = await client.callTool({ name: "hub_inbox", arguments: {} }).catch(e => e as Error); return { ms: Date.now() - t, r }; })();
  await Bun.sleep(500);
  daemon = await start();
  const reattached = await until(() => daemon.bus.peers.get("claude")?.state === "idle", 15_000);
  const settled = await pending;
  rows.push({ label: "C. tools/call issued while stopped, daemon restarted 0.5 s later", ms: settled.ms, reattached, text: textOf(settled.r).slice(0, 240) });
  await timed("D. tools/call after reattach", () => client.callTool({ name: "hub_inbox", arguments: {} }));

  // E/F: a call the daemon has received AND answered, whose reply is lost because the connection closes.
  // A proxy sits between this channel and the real scratch daemon. It forwards one chosen request, withholds the daemon's reply to it, then closes the
  // channel's socket. The hold is the reply, not a sleep. src/ is unchanged.
  // The proxy listens on 127.0.0.1 only and refuses any request that carries an Origin header (it opens its own upstream socket, so the daemon's own
  // Origin check would never see the header). It cannot be limited to this script's one connection: ControlClient connects to ws://127.0.0.1:<port>
  // with no path, so a secret path is not possible without a change under src/. Remaining risk: another process of the same user could connect to the
  // proxy's port while it runs. It would still need the control token, which the daemon requires on every hello and which only the scratch state files hold.
  const upstreamPort = (JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as { controlPort: number }).controlPort;
  const held: { t?: string; reply?: Record<string, unknown> } = {};
  const heldReply = (): Record<string, unknown> => held.reply ?? {};
  let arm: string | undefined;
  proxy = Bun.serve<{ up: WebSocket; queue: string[]; rid?: number }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) => {
      if (req.headers.has("origin")) return new Response("origin refused", { status: 403 });
      return server.upgrade(req, { data: { up: undefined as unknown as WebSocket, queue: [] } }) ? undefined : new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) {
        const up = new WebSocket(`ws://127.0.0.1:${upstreamPort}`);
        ws.data.up = up;
        up.onopen = () => { for (const frame of ws.data.queue) up.send(frame); ws.data.queue = []; };
        up.onmessage = event => {
          const frame = String(event.data);
          const reply = JSON.parse(frame) as Record<string, unknown>;
          if (ws.data.rid !== undefined && reply.rid === ws.data.rid) { held.reply = reply; ws.data.rid = undefined; ws.close(); return; }
          ws.send(frame);
        };
        up.onclose = () => ws.close();
      },
      message(ws, raw) {
        const frame = String(raw), msg = JSON.parse(frame) as Record<string, unknown>;
        if (arm !== undefined && msg.t === arm) { held.t = arm; ws.data.rid = msg.rid as number; arm = undefined; }
        if (ws.data.up.readyState === WebSocket.OPEN) ws.data.up.send(frame); else ws.data.queue.push(frame);
      },
      close(ws) { ws.data.up?.close(); },
    },
  });
  const withOrigin = await fetch(`http://127.0.0.1:${proxy.port}/`, { headers: { Origin: "http://example.invalid" } });
  const withoutOrigin = await fetch(`http://127.0.0.1:${proxy.port}/`);
  rows.push({ label: "E-proxy. the proxy is on 127.0.0.1 and refuses an Origin header", hostname: proxy.hostname, withOriginStatus: withOrigin.status, withoutOriginStatus: withoutOrigin.status });
  if (proxy.hostname !== "127.0.0.1" || withOrigin.status !== 403) throw new Error("the proxy is not loopback-only or accepted an Origin header");
  const viaState = join(dir, "via-proxy");
  mkdirSync(viaState, { recursive: true });
  const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(viaState, "status.json"), JSON.stringify({ ...status, controlPort: proxy.port }));
  copyFileSync(join(dir, "control-token"), join(viaState, "control-token"));
  await client.close().catch(() => {}); // free the peer id: a second session as the same peer would stand by instead of attaching
  await until(() => daemon.bus.peers.get("claude")?.state !== "idle", 5_000);
  await proxied.connect(new StdioClientTransport({ command: process.execPath, args: [wrapper], env: { ...env, AGENTHUB_STATE_DIR: viaState }, cwd: dir, stderr: "ignore" }));
  const attachedViaProxy = await until(() => daemon.bus.peers.get("claude")?.state === "idle", 10_000);
  rows.push({ label: "E0. a second channel session attaches through the proxy", attachedViaProxy });
  const warm = async () => { for (let i = 0; i < 100; i++) { const r = textOf(await proxied.callTool({ name: "hub_inbox", arguments: {} })); if (!r.includes("not running")) return r; await Bun.sleep(100); } return "never attached"; };
  rows.push({ label: "E1. warm-up read through the proxy (not armed)", text: (await warm()).slice(0, 80) });
  arm = "inbox";
  await timed("E. read (hub_inbox): daemon received and answered, reply lost, socket closed", () => proxied.callTool({ name: "hub_inbox", arguments: {} }));
  rows.push({ label: "E-daemon. what the daemon answered to the read the caller never saw", daemonReplyOk: heldReply().ok, daemonReplyError: heldReply().error, daemonReplyKeys: Object.keys(heldReply()).slice(0, 8) });
  held.reply = undefined;
  await warm();
  arm = "send";
  await timed("F. write (hub_send): daemon received and applied, reply lost, socket closed", () => proxied.callTool({ name: "hub_send", arguments: { text: "[FYI] receipt 1219 probe" } }));
  rows.push({ label: "F-daemon. what the daemon answered to the write the caller never saw (the write took effect if ok is true)", daemonReplyOk: heldReply().ok, daemonReplyError: heldReply().error, daemonReplyRecorded: heldReply().recorded, daemonReplyTargets: heldReply().targets });
} catch (e) {
  failure = String((e as Error).message ?? e);
} finally {
  // Every step runs even if an earlier one throws; the scratch folder goes last.
  const steps: Array<[string, () => unknown]> = [["proxied client", () => proxied.close()], ["channel client", () => client.close()], ["proxy", () => proxy?.stop(true)], ["daemon", () => daemon.stop()]];
  for (const [name, step] of steps) { try { await step(); } catch (e) { rows.push({ label: `cleanup: ${name} failed`, text: textOf(e) }); } }
  try { rmSync(dir, { recursive: true, force: true }); } catch (e) { rows.push({ label: "cleanup: scratch folder failed", text: textOf(e) }); }
  rows.push({ label: "cleanup. the scratch folder is gone", gone: !existsSync(dir) });
}
console.log(JSON.stringify({ bun: Bun.version, rows, ...(failure ? { failure } : {}) }, null, 2));
if (failure) process.exit(1);
