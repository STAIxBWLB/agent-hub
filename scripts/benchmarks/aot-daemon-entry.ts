// #2357 measurement stage entry. NOT shipped. It starts one hub daemon the way `runProjectDaemon` does, minus the
// registry claim and the "recorded runtime" check, which compare the package tree on disk and so cannot pass in a
// compiled executable (see the receipt, AC2). Run it only inside a throwaway project made by `ahub init`.
//   bun scripts/benchmarks/aot-daemon-entry.ts <project root>         (JIT)
//   bun build --compile --aot scripts/benchmarks/aot-daemon-entry.ts --outfile <exe> [--asset ...]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../../src/hub/daemon.ts";
import { hubHome } from "../../src/hub/project.ts";

const root = process.argv[2];
if (!root) throw new Error("usage: aot-daemon-entry <project root>");
const stateDir = join(root, ".agenthub/state");
const marker = join(stateDir, "project.json");
mkdirSync(stateDir, { recursive: true });
let projectId: string;
try { projectId = (JSON.parse(readFileSync(marker, "utf8")) as { projectId: string }).projectId; }
catch { projectId = `p_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`; writeFileSync(marker, JSON.stringify({ root, projectId }), { mode: 0o600 }); }
const base = Number(process.env.AOT_BENCH_PORT ?? 47100);
const daemon = await startDaemon({ cwd: root, stateDir, projectId, instanceId: crypto.randomUUID(), mcpHome: hubHome(), mcpServe: true, arevReview: true,
  controlPort: base, codexAppPort: base + 1, codexProxyPort: base + 2, unattended: false, agentDrift: true });
const stop = () => { void daemon.stop().finally(() => process.exit(0)); };
for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, stop);
await daemon.stopped;
