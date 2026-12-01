// #1808 T3 AC3 child: starts the production daemon start path for one agent with the three watch-only COMPAT ids either present or removed, a version probe that exits 1 on PATH, and
// prints one JSON line. argv: <kimi|codex|claude-preview> <keep|remove> <root>. Fakes only: the Kimi agent is the ACP conformance fake, the Codex one the app-server conformance fake.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMPAT } from "../../src/adapters/compat.ts";

const [which, mode, root] = process.argv.slice(2) as [string, string, string];
if (mode === "remove") for (const id of ["codex-appserver", "kimi-acp", "claude-channel"]) delete (COMPAT as Record<string, unknown>)[id];
const { DEFAULT_CONFIG, startDaemon } = await import("../../src/hub/daemon.ts");
const { ControlClient } = await import("../../src/hub/control-client.ts");
const stateDir = join(root, "state");
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("port") }), appPort = probe.port!; await probe.stop(true); // a free port for the fake app-server
mkdirSync(join(root, ".agenthub"), { recursive: true }); mkdirSync(join(root, "kimi-home"), { recursive: true });
writeFileSync(join(root, ".agenthub/config.local.json"), "{}");
let extra: Record<string, unknown> = {};
if (which === "kimi") extra = { kimi_cmd: [process.execPath, join(import.meta.dir, "acp-server.ts")], peers: { kimi: { start_mode: "headless" } } };
if (which === "codex") {
  const executable = join(root, "codex-fixture");
  const fake = new URL("../../src/adapters/conformance/fakes/app-server.ts", import.meta.url).href;
  writeFileSync(executable, `#!${process.execPath}\nimport {startFakeAppServer} from ${JSON.stringify(fake)};\nconst args=process.argv.slice(2), listen=args[args.indexOf("--listen")+1];\nstartFakeAppServer(30,Number(new URL(listen).port),undefined,0,true);\nawait new Promise(()=>{});\n`, { mode: 0o700 });
  extra = { codex_bin: executable };
}
const config = { ...DEFAULT_CONFIG, adapters: {}, roster: {}, start: { agents: [] }, batch_ms: 0, configWatch: false,
  memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
  omniroute: { urls: [], access_hosts: [] }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, specs: { ...DEFAULT_CONFIG.specs, enabled: false },
  snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false }, approvals: { ...DEFAULT_CONFIG.approvals, notify: false }, ...extra };
const daemon = await startDaemon({ cwd: root, stateDir, kimiHome: join(root, "kimi-home"), config: config as never, configWatch: false, controlPort: 0, codexAppPort: appPort, codexProxyPort: 0, memorySyncTrigger: () => {} });
const client = await ControlClient.connect(stateDir, { role: "console" });
let out: Record<string, unknown>;
try {
  const peer = which === "kimi" ? "kimi" : "codex";
  const reply = await client.request({ t: "start", peer });
  const owner = daemon.bus.peers.get(peer);
  out = { ok: reply.ok === true, error: reply.ok === true ? undefined : String(reply.error ?? ""), owner: owner?.constructor.name, state: owner?.state };
} finally { client.close(); await daemon.stop(); }
console.log("RESULT " + JSON.stringify(out));
process.exit(0);
