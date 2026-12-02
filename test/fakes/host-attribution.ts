// Fixture for test/host-shared.test.ts: a real host process whose hooks are installed, with real errors thrown from code a project started.
// Usage: bun host-attribution.ts <timer|socket|rejection> <dirA> <dirB>. Prints one JSON object per line.
import { createServer, connect } from "node:net";
import { join } from "node:path";
import { DEFAULT_CONFIG, startDaemon } from "../../src/hub/daemon.ts";
import { Host, type Launch } from "../../src/hub/host.ts";
import { hostedProjectContext } from "../../src/hub/project.ts";
import type { Project } from "../../src/hub/registry.ts";

const [mode, ...dirs] = process.argv.slice(2) as [string, string, string];
const say = (value: unknown) => console.log(JSON.stringify(value));
const config = { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false } };
const ports = new Map<string, number>();
const launch: Launch = async (project, { hostId }) => {
  const daemon = await startDaemon({ cwd: project.root, stateDir: project.stateDir, projectId: project.id, context: hostedProjectContext(project, process.env), hostId,
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  ports.set(project.id, daemon.port);
  return { daemon, release() {} };
};
const host = new Host({ launch, log: line => say({ log: line }), deadlineMs: 20_000, exit: () => {} });
host.install();
const projects: Project[] = dirs.slice(0, 2).map((dir, index) => ({ id: index === 0 ? "A" : "B", root: dir, stateDir: join(dir, ".agenthub", "state") }) as Project);
for (const project of projects) await host.add(project);
say({ ready: Object.fromEntries(ports) });

if (mode === "timer") host.within("A", () => { setTimeout(() => { throw new Error("timer in A"); }, 20); });
if (mode === "socket") {
  const server = host.within("A", () => createServer(socket => { socket.on("data", () => { throw new Error("socket handler in A"); }); }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  connect(port, "127.0.0.1", function (this: import("node:net").Socket) { this.write("x"); }).on("error", () => {});
}
if (mode === "rejection") host.within("A", () => { void Promise.reject(new Error("rejection in A")); });

await Bun.sleep(1500);
const alive = async (id: string) => ports.has(id) && await fetch(`http://127.0.0.1:${ports.get(id)}/healthz`).then(r => r.ok, () => false);
say({ after: { A: await alive("A"), B: await alive("B"), ids: host.ids } });
await host.stopAll().catch(() => {});
process.exit(0);
