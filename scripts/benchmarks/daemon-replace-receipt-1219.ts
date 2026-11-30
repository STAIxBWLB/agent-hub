// #1807 AC1 receipt probe: what a channel session's tools/call returns while its daemon is replaced.
// Scratch only: a mkdtemp project with its own HOME and AGENTHUB_HOME, an in-process daemon, the repository's own channel entry.
// It never touches a running hub, a real agent home or a live session. Run: bun scripts/benchmarks/daemon-replace-receipt-1219.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} finally {
  await client.close().catch(() => {}); await daemon.stop().catch(() => {}); rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify({ bun: Bun.version, rows }, null, 2));
