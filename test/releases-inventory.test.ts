import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { writeProjectRuntimeState } from "../src/hub/project-runtime-state.ts";
import { listReleases, pruneReleases } from "../src/hub/releases-inventory.ts";
import { classifyPeerCommand, liveTestRefusal } from "../src/cli/identity.ts";
import { runtimePruneHealth } from "../src/hub/runtime-prune-health.ts";
import { lstatSync, readdirSync } from "node:fs";
const readQuarantine = (releases: string) => readdirSync(releases).filter(name => name.startsWith(".runtime-prune-")).map(name => join(releases, name));

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const NO_PROCESSES = { processTable: () => "/sbin/launchd\n", executingRoot: "/nonexistent-executing-root" };
const digest = (c: string) => c.repeat(64);
const put = (path: string, text = "x") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-releases-"))), home = join(root, "home");
  mkdirSync(home); const registry = new Registry(join(home, "registry.db"));
  cleanup.push(() => { registry.close(); rmSync(root, { recursive: true, force: true }); });
  const releases = join(home, "releases");
  const capture = join(releases, "0.9.0", `source-${digest("a")}`), bare = join(releases, `source-${digest("b")}`);
  const install = join(releases, "0.8.0", "registry"), unknown = join(releases, "mystery");
  put(join(capture, "package.json")); put(join(bare, "package.json")); put(join(install, "verified.json")); put(join(install, "node_modules/@staix/agent-hub/package.json")); put(join(unknown, "file"));
  const old = (Date.now() - 3 * 3600_000) / 1000;
  const age = (path: string) => { if (lstatSync(path).isSymbolicLink()) return; if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name)); utimesSync(path, old, old); };
  age(releases);
  const project = (name: string) => { const cwd = join(root, name); mkdirSync(cwd); return registry.register(cwd); };
  const point = (name: string, target: string) => { const p = project(name); registry.runtimeCaptureLocked(() => writeProjectRuntimeState(p, { version: "0.9.0", root: target, digest: digest("a"), kind: "restart" }, null)); return p; };
  return { root, home, registry, releases, capture, bare, install, unknown, project, point };
}
const byName = (inventory: ReturnType<typeof listReleases>) => Object.fromEntries(inventory.entries.map(entry => [entry.name, entry]));

test("AC1 a fixture home classifies all four kinds and names the referring project", () => {
  const f = fixture(), p = f.point("proj", f.bare);
  const entries = byName(listReleases(f.home, NO_PROCESSES));
  expect(entries[`0.9.0/source-${digest("a")}`]).toMatchObject({ kind: "capture", version: "0.9.0", digest: digest("a"), referencedBy: [] });
  expect(entries[`source-${digest("b")}`]).toMatchObject({ kind: "coordinator-source", digest: digest("b"), referencedBy: [`project ${p.root}`] });
  expect(entries["0.8.0/registry"]).toMatchObject({ kind: "registry-install", version: "0.8.0", referencedBy: [] });
  expect(entries.mystery).toMatchObject({ kind: "unknown" });
  expect(entries[`0.9.0/source-${digest("a")}`]!.bytes).toBeGreaterThan(0);
});

test("AC2 prune without --apply removes nothing", () => {
  const f = fixture();
  const result = pruneReleases(f.home, { apply: false, olderThanDays: 0 }, NO_PROCESSES);
  expect(result.candidates.sort()).toEqual([f.capture, f.bare, f.install].sort());
  expect(result.removed).toEqual([]);
  for (const path of [f.capture, f.bare, f.install, f.unknown]) expect(existsSync(path)).toBe(true);
});

test("AC3 --apply removes unreferenced entries and keeps ones a project, a recovery operation or a live process refers to", () => {
  const f = fixture(); f.point("proj", f.bare);
  const live = join(f.releases, `source-${digest("c")}`); put(join(live, "package.json"));
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0 }, { ...NO_PROCESSES, processTable: () => `/sbin/launchd\nbun ${live}/src/cli/main.js daemon\n` });
  expect(result.removed.sort()).toEqual([f.capture, f.install].sort());
  expect(existsSync(f.capture)).toBe(false); expect(existsSync(f.install)).toBe(false);
  expect(existsSync(f.bare)).toBe(true); expect(existsSync(live)).toBe(true);
  expect(byName(listReleases(f.home, NO_PROCESSES))[`source-${digest("c")}`]!.kept).toBeUndefined();
  expect(byName(listReleases(f.home, { ...NO_PROCESSES, processTable: () => live }))[`source-${digest("c")}`]!.referencedBy).toEqual(["running process"]);
});

test("a real running process keeps its entry", async () => {
  const f = fixture();
  const child = Bun.spawn(["sh", "-c", `sleep 30; echo ${f.bare}`], { stdout: "ignore", stderr: "ignore" });
  cleanup.push(() => child.kill());
  await Bun.sleep(200);
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0, kinds: ["coordinator-source"] }, { executingRoot: "/nonexistent-executing-root" });
  expect(result.removed).toEqual([]); expect(existsSync(f.bare)).toBe(true);
  expect(byName(listReleases(f.home, { executingRoot: "/nonexistent-executing-root" }))[`source-${digest("b")}`]!.referencedBy).toContain("running process");
});

test("AC3 an entry named by a recovery operation is kept", () => {
  const f = fixture();
  const id = randomUUID(), recovery = join(f.home, "recovery");
  put(join(recovery, `${id}.json`), JSON.stringify({ schema: 3, id, phase: "completed", sourceRoot: f.bare, targetRoot: f.capture, targetDigest: digest("a"),
    plan: { kind: "upgrade", sourceRoot: f.bare, sourceDigest: digest("b"), projects: [] }, projects: [] }));
  const entries = byName(listReleases(f.home, NO_PROCESSES));
  expect(entries[`source-${digest("b")}`]!.referencedBy).toEqual([`recovery operation ${id}`]);
  expect(entries[`0.9.0/source-${digest("a")}`]!.referencedBy).toEqual([`recovery operation ${id}`]);
  expect(pruneReleases(f.home, { apply: true, olderThanDays: 0 }, NO_PROCESSES).removed).toEqual([f.install]);
});

test("AC4 an unreadable project state directory keeps everything and says why", () => {
  const f = fixture(), p = f.point("proj", f.bare);
  chmodSync(p.stateDir, 0o000); cleanup.push(() => chmodSync(p.stateDir, 0o700));
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0 }, NO_PROCESSES);
  expect(result.complete).toBe(false);
  expect(result.cause).toContain("references could not be read completely");
  expect(result.next).toBeTruthy();
  expect(result.removed).toEqual([]);
  for (const path of [f.capture, f.bare, f.install]) expect(existsSync(path)).toBe(true);
});

test("AC4 an unreadable process table keeps everything", () => {
  const f = fixture();
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0 }, { executingRoot: "/nonexistent", processTable: () => { throw new Error("the process table could not be read"); } });
  expect(result.complete).toBe(false); expect(result.removed).toEqual([]); expect(existsSync(f.capture)).toBe(true);
});

test("AC5 an unknown entry is never removed, even with a matching kind filter or --older-than 0", () => {
  const f = fixture();
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0 }, NO_PROCESSES);
  expect(result.removed).not.toContain(f.unknown); expect(existsSync(f.unknown)).toBe(true);
});

test("--kind and --older-than narrow the removable set", () => {
  const f = fixture();
  expect(pruneReleases(f.home, { apply: false, olderThanDays: 0, kinds: ["registry-install"] }, NO_PROCESSES).candidates).toEqual([f.install]);
  expect(pruneReleases(f.home, { apply: false, olderThanDays: 3650 }, NO_PROCESSES).candidates).toEqual([]);
});

test("a symlinked entry is listed as unknown and never followed or removed", () => {
  const f = fixture(), outside = join(f.root, "outside"); put(join(outside, "keep.txt"));
  symlinkSync(outside, join(f.releases, `source-${digest("d")}`));
  const entries = byName(listReleases(f.home, NO_PROCESSES));
  expect(entries[`source-${digest("d")}`]!.kind).toBe("unknown");
  pruneReleases(f.home, { apply: true, olderThanDays: 0 }, NO_PROCESSES);
  expect(existsSync(join(outside, "keep.txt"))).toBe(true); expect(existsSync(join(f.releases, `source-${digest("d")}`))).toBe(true);
});

test("an agent session is refused `releases prune --apply` and `releases list`", async () => {
  expect(classifyPeerCommand("releases", ["prune", "--apply"])).toBe("console");
  const f = fixture(), CLI = join(import.meta.dir, "../src/cli/main.ts");
  for (const markers of [{ AGENTHUB_PEER_ID: "claude" }, { CLAUDECODE: "1" }, { CODEX_THREAD_ID: "thread" }] as Record<string, string>[]) {
    const wrapper = join(f.root, `cli-${randomUUID()}.ts`);
    writeFileSync(wrapper, `for (const name of ["AGENTHUB_PEER_ID","CLAUDECODE","CLAUDE_CODE_SESSION_ID","CODEX_THREAD_ID","AGENTHUB_CHANNEL"]) delete process.env[name];
Object.assign(process.env, ${JSON.stringify(markers)}, { AGENTHUB_HOME: ${JSON.stringify(f.home)} });
process.argv = [process.execPath, ${JSON.stringify(CLI)}, "releases", "prune", "--apply"];
await import(${JSON.stringify(CLI)});
`);
    const child = Bun.spawn([process.execPath, wrapper], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(1); expect(stderr).toContain("cannot run ahub releases prune");
    for (const path of [f.capture, f.bare, f.install]) expect(existsSync(path)).toBe(true);
  }
}, 60_000);

test("liveTestRefusal refuses `releases prune --apply` and leaves preview and list delegable (#1781)", () => {
  expect(liveTestRefusal("releases", ["prune", "--apply"])).toBe(true);
  expect(liveTestRefusal("releases", ["prune", "--kind", "capture", "--apply", "--json"])).toBe(true);
  expect(liveTestRefusal("releases", ["prune"])).toBe(false);
  expect(liveTestRefusal("releases", ["list", "--json"])).toBe(false);
});

test("an agent identity is refused `releases prune --apply` with and without --live-test, nothing removed", async () => {
  const f = fixture(), CLI = join(import.meta.dir, "../src/cli/main.ts");
  for (const argv of [["releases", "prune", "--apply"], ["--live-test", "releases", "prune", "--apply"]]) {
    const wrapper = join(f.root, `cli-${randomUUID()}.ts`);
    writeFileSync(wrapper, `for (const name of ["AGENTHUB_PEER_ID","CLAUDECODE","CLAUDE_CODE_SESSION_ID","CODEX_THREAD_ID","AGENTHUB_CHANNEL"]) delete process.env[name];
Object.assign(process.env, { AGENTHUB_PEER_ID: "claude", AGENTHUB_HOME: ${JSON.stringify(f.home)} });
process.argv = [process.execPath, ${JSON.stringify(CLI)}, ...${JSON.stringify(argv)}];
await import(${JSON.stringify(CLI)});
`);
    const child = Bun.spawn([process.execPath, wrapper], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code, stderr).toBe(1); expect(stderr).toMatch(/cannot run ahub releases prune|live-test cannot/);
    for (const path of [f.capture, f.bare, f.install]) expect(existsSync(path)).toBe(true);
  }
}, 60_000);

test("AC5 a legacy install holding an unknown child or a symlinked source is kept whole", () => {
  const f = fixture(), legacy = join(f.releases, "0.7.0");
  put(join(legacy, "verified.json")); put(join(legacy, "node_modules/x/package.json"));
  put(join(legacy, ".runtime-prune-keepme/capture/file"));
  symlinkSync(f.root, join(legacy, `source-${digest("e")}`));
  const entry = byName(listReleases(f.home, NO_PROCESSES))["0.7.0"]!;
  expect(entry.kind).toBe("registry-install"); expect(entry.kept).toContain("holds an unknown entry");
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0 }, NO_PROCESSES);
  expect(result.removed).not.toContain(legacy);
  expect(existsSync(join(legacy, ".runtime-prune-keepme/capture/file"))).toBe(true);
  expect(existsSync(f.root)).toBe(true);
});

test("a legacy install with nothing unknown inside is removable as one entry", () => {
  const f = fixture(), legacy = join(f.releases, "0.7.0");
  put(join(legacy, "verified.json")); put(join(legacy, "node_modules/x/package.json"));
  expect(byName(listReleases(f.home, NO_PROCESSES))["0.7.0"]!.kept).toBeUndefined();
});

test("an entry younger than the default age floor is kept unless --older-than 0 is given", () => {
  const f = fixture(), now = new Date(); utimesSync(join(f.capture, "package.json"), now, now);
  const result = pruneReleases(f.home, { apply: true }, NO_PROCESSES);
  expect(result.removed.sort()).toEqual([f.bare, f.install].sort()); expect(existsSync(f.capture)).toBe(true);
  expect(pruneReleases(f.home, { apply: true, olderThanDays: 0 }, NO_PROCESSES).removed).toEqual([f.capture]);
});

test("a source created after the inventory is never removed, and a changed entry is skipped", () => {
  const f = fixture(), late = join(f.releases, `source-${digest("f")}`);
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0 }, { ...NO_PROCESSES, beforeRecheck: entry => { if (entry.path === f.bare) put(join(f.bare, "late-file")); } });
  expect(result.skipped.find(item => item.path === f.bare)?.why).toContain("changed since it was listed");
  expect(existsSync(f.bare)).toBe(true);
  put(join(late, "package.json"));
  const next = pruneReleases(f.home, { apply: true }, NO_PROCESSES);
  expect(next.removed).not.toContain(late); expect(existsSync(late)).toBe(true);
});

test("a failed recursive removal names the quarantine path", () => {
  const f = fixture();
  const locked = join(f.bare, "sub"); put(join(locked, "file"));
  const old = new Date(Date.now() - 3 * 3600_000); for (const path of [join(locked, "file"), locked, f.bare]) utimesSync(path, old, old);
  chmodSync(locked, 0o500); cleanup.push(() => { for (const dir of [locked, ...readQuarantine(f.releases).map(q => join(q, "entry", "sub"))]) { try { chmodSync(dir, 0o700); } catch { /* gone */ } } });
  const result = pruneReleases(f.home, { apply: true, olderThanDays: 0, kinds: ["coordinator-source"] }, NO_PROCESSES);
  if (result.removed.length && !result.quarantined.length) return; // a platform that lets the owner delete a read-only tree
  expect(result.quarantined).toHaveLength(1);
  expect(result.quarantined[0]).toContain(".runtime-prune-");
  expect(existsSync(result.quarantined[0]!)).toBe(true);
  expect(runtimePruneHealth(f.home).some(check => check.detail.includes(result.quarantined[0]!))).toBe(true);
});

test("the CLI lists JSON and previews by default on a fixture home", async () => {
  const f = fixture(), CLI = join(import.meta.dir, "../src/cli/main.ts");
  const run = async (...args: string[]) => {
    const env: Record<string, string> = {}; for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(AGENTHUB_|CLAUDECODE|CLAUDE_CODE|CODEX_THREAD)/.test(k)) env[k] = v;
    const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: f.root, env: { ...env, AGENTHUB_HOME: f.home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
  const list = await run("releases", "list", "--json");
  expect(list.code, list.stderr).toBe(0);
  expect(JSON.parse(list.stdout).entries.map((entry: { kind: string }) => entry.kind).sort()).toEqual(["capture", "coordinator-source", "registry-install", "unknown"]);
  const preview = await run("releases", "prune");
  expect(preview.code, preview.stderr).toBe(0); expect(preview.stdout).toContain("add --apply");
  expect(existsSync(f.capture)).toBe(true);
  expect((await run("releases", "prune", "--kind", "nope")).code).toBe(2);
}, 60_000);
