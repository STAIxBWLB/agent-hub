import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stageCurrentRuntime } from "../src/cli/recovery-package.ts";
import { hostSocketPath } from "../src/hub/host.ts";
import { realPath } from "../src/hub/project.ts";
import { processLiveness, processSignature } from "../src/pi/process-signature.ts";
import { recordProjectRuntime } from "../src/hub/project-runtime.ts";
import { Registry, type Project } from "../src/hub/registry.ts";
import { VERSION } from "../src/version.ts";

const repo = resolve(import.meta.dir, "..");
const root = realPath(mkdtempSync(join(tmpdir(), "ahub-host-retarget-")));
const saved = { ...process.env };
afterAll(() => { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); rmSync(root, { recursive: true, force: true }); });

function projectOf(registry: Registry, name: string): Project {
  const dir = join(root, name);
  mkdirSync(join(dir, ".agenthub"), { recursive: true });
  writeFileSync(join(dir, ".agenthub", "config.json"), JSON.stringify({ host: { shared: true }, roster: {}, roles: {}, memory: { enabled: false }, inference: { enabled: false },
    omniroute: { urls: [], access_hosts: [] }, mlx: { enabled: false }, pi: { enabled: false, auto_start: false }, recovery: { auto_resume_after_crash: false },
    snapshots: { enabled: false }, task_sweep: { enabled: false }, approvals: { notify: false }, terminal: { open: [] } }));
  return registry.register(dir);
}

async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await Bun.sleep(100); }
  throw new Error(`timed out: ${what}`);
}

test("#1779 AC6 retargeting A's runtime.json moves A to the host of its new runtime; B keeps serving; each host exits with its last project", async () => {
  const home = join(root, "hub-home");
  for (const key of Object.keys(process.env)) if (key.startsWith("AGENTHUB_") || key === "CLAUDECODE") delete process.env[key];
  Object.assign(process.env, { HOME: join(root, "home"), AGENTHUB_HOME: home, AMEM_HOME: join(root, "amem"), CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude") });
  mkdirSync(process.env.HOME!, { recursive: true });
  const lifecycle = await import("../src/hub/lifecycle.ts");
  const registry = new Registry(join(home, "registry.db"));
  const hostPids = new Set<number>();
  try {
    const a = projectOf(registry, "a"), b = projectOf(registry, "b");
    // R1 is what an ordinary start stages from this checkout. R2 is a second, distinct capture: a copy of the tree with one comment changed, so its digest and root differ.
    const r1 = stageCurrentRuntime(repo, VERSION, home, registry);
    const copy = join(root, "second-source");
    mkdirSync(copy);
    for (const name of ["src", "plugins", "templates", ".claude-plugin", "package.json", "README.md", "LICENSE", "CHANGELOG.md"]) if (existsSync(join(repo, name))) cpSync(join(repo, name), join(copy, name), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(copy, "node_modules"));
    writeFileSync(join(copy, "src/version.ts"), `${readFileSync(join(copy, "src/version.ts"), "utf8")}\n// second runtime for the retarget test\n`);
    const r2 = stageCurrentRuntime(copy, VERSION, home, registry);
    expect(realPath(r2.root)).not.toBe(realPath(r1.root));
    expect(r2.digest).not.toBe(r1.digest);

    const status = async (project: Project) => (await lifecycle.inspectProject(registry.get(project.id)!)).status as { hostId: string; pid: number; instanceId: string; controlPort: number };
    const healthy = async (project: Project) => { const s = await status(project); return (await fetch(`http://127.0.0.1:${s.controlPort}/healthz`)).text(); };
    await lifecycle.startProject(registry.get(a.id)!, { env: process.env });
    await lifecycle.startProject(registry.get(b.id)!, { env: process.env });
    const first = await status(a), second = await status(b);
    expect(first.hostId).toBe(second.hostId);
    expect(first.pid).toBe(second.pid);
    expect(first.pid).not.toBe(process.pid); // a real host process, not this test
    hostPids.add(first.pid);
    const hostOneSignature = processSignature(first.pid)!;
    const bInstance = second.instanceId;

    await lifecycle.stopProject(registry.get(a.id)!);
    recordProjectRuntime(registry.get(a.id)!, { ...r2, kind: "restart" }, null, registry);
    await lifecycle.startProject(registry.get(a.id)!, { env: process.env });
    const moved = await status(a), stayed = await status(b);
    hostPids.add(moved.pid);
    expect(moved.hostId).not.toBe(stayed.hostId);
    expect(moved.pid).not.toBe(stayed.pid);
    expect(await healthy(a)).toBe("ok");
    expect(await healthy(b)).toBe("ok");
    expect(stayed.instanceId).toBe(bInstance);
    expect(stayed.pid).toBe(first.pid);

    await lifecycle.stopProject(registry.get(b.id)!);
    await until(() => processLiveness(first.pid, hostOneSignature) === "gone", 15_000, "host 1 exits with its last project");
    expect(existsSync(hostSocketPath(r1.root, home))).toBe(false);
    expect(await healthy(a)).toBe("ok");
    const hostTwoSignature = processSignature(moved.pid)!;
    await lifecycle.stopProject(registry.get(a.id)!);
    await until(() => processLiveness(moved.pid, hostTwoSignature) === "gone", 15_000, "host 2 exits with its last project");
    expect(existsSync(hostSocketPath(r2.root, home))).toBe(false);
  } finally {
    for (const pid of hostPids) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    registry.close();
  }
}, 180_000);
