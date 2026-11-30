// #1807 AC1 receipt probe: what a channel session's tools/call returns while its daemon is replaced.
// Scratch only: a mkdtemp project with its own HOME and AGENTHUB_HOME, an in-process daemon, the repository's own channel entry.
// It never touches a running hub, a real agent home or a live session. Run: bun scripts/benchmarks/daemon-replace-receipt-1219.ts
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startDaemon, DEFAULT_CONFIG } from "../../src/hub/daemon.ts";
import { realPath } from "../../src/hub/project.ts";
import { syntheticClaudeParentEvidenceSetup } from "../../test/fakes/claude-channel-parent.ts";

const config = { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } };
const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-receipt-1219-")));
// The in-process daemon reads these from this process, so isolate the parent too (HOME alone does not isolate the hub home).
for (const key of Object.keys(process.env)) if (key.startsWith("AGENTHUB_") || key === "CLAUDECODE" || key === "CLAUDE_CODE_SESSION_ID") delete process.env[key];
Object.assign(process.env, { HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "memory-home"), CLAUDE_CONFIG_DIR: join(dir, "claude-home") });
const start = () => startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
const until = async (check: () => boolean, ms: number) => { const t = Date.now(); while (!check() && Date.now() - t < ms) await Bun.sleep(10); return check(); };
const textOf = (r: unknown): string => {
  const content = (r as { content?: unknown }).content;
  return Array.isArray(content) ? content.map(b => (b as { text?: string }).text ?? "").join("\n") : JSON.stringify(r);
};
const rows: Record<string, unknown>[] = [];
const timed = async (label: string, run: () => Promise<unknown>) => {
  const t = Date.now();
  try { const r = await run(); rows.push({ label, ms: Date.now() - t, isError: (r as { isError?: boolean }).isError === true, text: textOf(r).slice(0, 240) }); }
  catch (e) { rows.push({ label, ms: Date.now() - t, threw: String((e as Error).message).slice(0, 240) }); }
};

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AGENTHUB_") && k !== "CLAUDECODE" && k !== "CLAUDE_CODE_SESSION_ID") env[k] = v;
Object.assign(env, { HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "memory-home"), CLAUDE_CONFIG_DIR: join(dir, "claude-home"),
  AGENTHUB_STATE_DIR: dir, AGENTHUB_PROJECT_DIR: dir, AGENTHUB_PEER_ID: "claude", AGENTHUB_CHANNEL: "1" });
const wrapper = join(dir, "channel.ts");
writeFileSync(wrapper, `${syntheticClaudeParentEvidenceSetup()} await import(${JSON.stringify(join(import.meta.dir, "../../src/adapters/claude-channel.ts"))});`);

let daemon = await start();
const client = new Client({ name: "receipt-1219", version: "1" });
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
  // A loopback proxy sits between this channel and the real scratch daemon. It forwards one chosen request, withholds the
  // daemon's reply to it, then closes the channel's socket. The hold is the reply, not a sleep. src/ is unchanged.
  const upstreamPort = (JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as { controlPort: number }).controlPort;
  const held: { t?: string; reply?: Record<string, unknown> } = {};
  const heldReply = (): Record<string, unknown> => held.reply ?? {};
  let arm: string | undefined;
  const proxy = Bun.serve<{ up: WebSocket; queue: string[]; rid?: number }>({
    port: 0,
    fetch: (req, server) => server.upgrade(req, { data: { up: undefined as unknown as WebSocket, queue: [] } }) ? undefined : new Response("upgrade required", { status: 426 }),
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
  const viaState = join(dir, "via-proxy");
  mkdirSync(viaState, { recursive: true });
  const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(viaState, "status.json"), JSON.stringify({ ...status, controlPort: proxy.port }));
  copyFileSync(join(dir, "control-token"), join(viaState, "control-token"));
  await client.close().catch(() => {}); // free the peer id: a second session as the same peer would stand by instead of attaching
  await until(() => daemon.bus.peers.get("claude")?.state !== "idle", 5_000);
  const proxied = new Client({ name: "receipt-1219-proxied", version: "1" });
  await proxied.connect(new StdioClientTransport({ command: process.execPath, args: [wrapper], env: { ...env, AGENTHUB_STATE_DIR: viaState, AGENTHUB_PEER_ID: "claude", AGENTHUB_CHANNEL: "1" }, cwd: dir, stderr: "ignore" }));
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
  await proxied.close().catch(() => {}); proxy.stop(true);
} finally {
  await client.close().catch(() => {}); await daemon.stop().catch(() => {}); rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify({ bun: Bun.version, rows }, null, 2));
