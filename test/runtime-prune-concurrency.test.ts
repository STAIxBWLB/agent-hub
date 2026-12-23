import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stageCurrentRuntime, verifyPackage } from "../src/cli/recovery-package.ts";
import { realPath } from "../src/hub/project.ts";
import { recordProjectRuntime } from "../src/hub/project-runtime.ts";
import { readProjectRuntime } from "../src/hub/project-runtime-state.ts";
import { retireOperation } from "../src/hub/recovery-store.ts";
import { Registry, REGISTRY_DB_BUSY_TIMEOUT_MS } from "../src/hub/registry.ts";

const VERSION = "0.99.0";
const put = (root: string, name: string, body: string) => { const file = join(root, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); };
type Child = Bun.Subprocess<"ignore", "ignore", "pipe">;
interface Capture { root: string; digest: string; version: string; source: string; tag: string }
interface Verification { name: string; root: string; tag: string }

/** Package fixtures contain data only; only the copied production pruner and narrow dependency exports execute. */
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-prune-concurrency-"))), home = join(root, "hub-home");
  mkdirSync(home);
  const registry = new Registry(join(home, "registry.db"));
  let revision = 0;
  const capture = (tag: string): Capture => {
    const source = join(root, `package-${++revision}`);
    put(source, "package.json", JSON.stringify({ name: "@staix/agent-hub", version: VERSION, fixtureTag: tag }));
    put(source, "src/cli/main.js", "// data-only synthetic entry\n");
    put(source, "src/value.ts", `export const marker = ${JSON.stringify(tag)};\n`);
    put(source, "plugins/agent-hub/.claude-plugin/plugin.json", JSON.stringify({ name: "agent-hub", version: VERSION }));
    put(source, "templates/fixture.txt", "fixture\n"); put(source, ".claude-plugin/marketplace.json", "{}\n");
    for (const name of ["README.md", "LICENSE", "CHANGELOG.md"]) put(source, name, `synthetic ${name}\n`);
    const runtime = stageCurrentRuntime(source, VERSION, home, registry);
    utimesSync(runtime.root, 1000 + revision, 1000 + revision);
    return { ...runtime, source, tag };
  };
  const project = (name: string) => {
    const cwd = join(root, name); put(cwd, ".agenthub/config.json", "{}\n"); return registry.register(cwd);
  };
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("ORCA_") || key.startsWith("AGENTHUB_") || key.startsWith("AMEM_") || key.startsWith("OMNIROUTE_")
    || key.startsWith("CF_ACCESS_") || /(?:_API_KEY|_ACCESS_TOKEN|_SECRET|_TOKEN)$/.test(key)) delete env[key];
  env.AGENTHUB_HOME = home; env.HOME = join(root, "home"); env.AMEM_HOME = join(root, "memory-home");
  mkdirSync(env.HOME); mkdirSync(env.AMEM_HOME);
  return { root, home, registry, capture, project, env };
}

/** Readiness is a file barrier; the deadline only bounds a broken fixture, never supplies test ordering. */
async function marker(file: string, child: Child) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(file) && child.exitCode === null && Date.now() < deadline) await Bun.sleep(5);
  if (!existsSync(file) && child.exitCode !== null) throw new Error(`owned subprocess exited before ${basename(file)}: ${await new Response(child.stderr).text()}`);
  expect(existsSync(file), `owned subprocess missed ${basename(file)}`).toBe(true);
}

function copiedPruner(f: ReturnType<typeof fixture>, held: string, release: string, calls: string): string {
  const coordinator = join(f.root, "coordinator"), actual = (file: string) => new URL(file, import.meta.url).href;
  const module = join(coordinator, "src/hub/runtime-capture-prune.ts");
  // The production module is copied unchanged. Dependency wiring is the same narrow pattern used by capture-prune's executing-root fixture.
  put(coordinator, "src/hub/runtime-capture-prune.ts", readFileSync(new URL("../src/hub/runtime-capture-prune.ts", import.meta.url), "utf8"));
  const reexport = (file: string, names: string, dependency: string) => put(coordinator, file, `export { ${names} } from ${JSON.stringify(actual(dependency))};\n`);
  reexport("src/pi/process-signature.ts", "processLiveness, processSignature", "../src/pi/process-signature.ts");
  reexport("src/hub/runtime-package-assets.ts", "MEMORY_RUNTIME_LAYOUTS, REVIEW_RUNTIME_LAYOUT", "../src/hub/runtime-package-assets.ts");
  reexport("src/hub/project.ts", "hubHome, realPath", "../src/hub/project.ts");
  reexport("src/hub/project-runtime-state.ts", "readProjectRuntime, readProjectRuntimeReference, projectRuntimeFile", "../src/hub/project-runtime-state.ts");
  reexport("src/hub/registry.ts", "Registry, REGISTRY_DB_BUSY_TIMEOUT_MS", "../src/hub/registry.ts");
  reexport("src/hub/child-process.ts", "childEnv", "../src/hub/child-process.ts");
  reexport("src/cli/self-command.ts", "currentRuntimeRoot, isCompiledCli, selfCommand", "../src/cli/self-command.ts");
  reexport("src/cli/recovery-executable.ts", "executableRuntimeMetadata, inspectExecutableRuntime", "../src/cli/recovery-executable.ts");
  reexport("src/hub/recovery-store.ts", "anyRecoveryHold, retireOperation", "../src/hub/recovery-store.ts");
  put(coordinator, "src/cli/recovery-package.ts", `import { appendFileSync, existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyPackage as realVerifyPackage, verifyRecoveryTarget as realVerifyRecoveryTarget } from ${JSON.stringify(actual("../src/cli/recovery-package.ts"))};
function observe(name, root) {
 const tag = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).fixtureTag;
 appendFileSync(${JSON.stringify(calls)}, JSON.stringify({name, root, tag}) + '\\n');
 if (name === 'verifyPackage' && tag.startsWith('orphan-') && !existsSync(${JSON.stringify(held)})) {
  // Publish the marker whole: the parent reads it as soon as it exists, so it must never be seen empty. link(2) keeps the exclusive create of flag 'wx' (it refuses an existing target).
  const staged = ${JSON.stringify(held)} + '.' + process.pid + '.tmp';
  writeFileSync(staged, JSON.stringify({root, tag}));
  try { linkSync(staged, ${JSON.stringify(held)}); } finally { unlinkSync(staged); }
  const deadline = Date.now() + 10000;
  while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) Bun.sleepSync(5);
  if (!existsSync(${JSON.stringify(release)})) throw new Error('candidate verifier barrier was not released');
 }
}
export function verifyPackage(root, version, options) { observe('verifyPackage', root); return realVerifyPackage(root, version, options); }
export function verifyRecoveryTarget(kind, root, version) { observe('verifyRecoveryTarget', root); return realVerifyRecoveryTarget(kind, root, version); }
`);
  return module;
}

test("#610 candidate hashing does not starve registry publication and cannot remove a recreated original capture", async () => {
  const f = fixture(), children: Child[] = [], held = join(f.root, "verifier-held.json"), release = join(f.root, "release-verifier");
  const calls = join(f.root, "verifier-calls.jsonl"), resultFile = join(f.root, "prune-result.json"), published = join(f.root, "published.json");
  try {
    const protectedCaptures = [f.capture("protected-a"), f.capture("protected-b")];
    for (const [index, capture] of protectedCaptures.entries()) {
      const project = f.project(`protected-project-${index}`);
      recordProjectRuntime(project, { ...capture, kind: "restart" }, null, f.registry);
    }
    const orphans = [f.capture("orphan-a"), f.capture("orphan-b")];
    const newest = [f.capture("newest-a"), f.capture("newest-b"), f.capture("newest-c")];
    const originalIdentities = new Map(orphans.map(capture => [capture.tag, lstatSync(capture.root)]));
    const module = copiedPruner(f, held, release, calls), driver = join(f.root, "collector.ts");
    writeFileSync(driver, `import { writeFileSync } from 'node:fs';
import { pruneRuntimeCaptures } from ${JSON.stringify(module)};
writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(pruneRuntimeCaptures(${JSON.stringify(f.home)}, 3)));
`);
    const collector = Bun.spawn([process.execPath, driver], { env: f.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" }); children.push(collector);
    await marker(held, collector);
    const collectorErrors = new Response(collector.stderr).text();
    const observed = JSON.parse(readFileSync(held, "utf8")) as { root: string; tag: string };
    const old = orphans.find(capture => capture.tag === observed.tag);
    if (!old) throw new Error("verifier barrier did not name an orphan fixture");
    expect(basename(observed.root)).toBe("capture");
    expect(basename(dirname(observed.root))).toMatch(/^\.runtime-prune-/);
    expect(existsSync(old.root)).toBe(false);
    const oldIdentity = originalIdentities.get(old.tag)!;
    expect(lstatSync(observed.root)).toMatchObject({ dev: oldIdentity.dev, ino: oldIdentity.ino });

    const writerProject = join(f.root, "new-project"); put(writerProject, ".agenthub/config.json", "{}\n");
    const writerScript = join(f.root, "publisher.ts"), registryModule = fileURLToPath(new URL("../src/hub/registry.ts", import.meta.url));
    const packageModule = fileURLToPath(new URL("../src/cli/recovery-package.ts", import.meta.url));
    const runtimeModule = fileURLToPath(new URL("../src/hub/project-runtime.ts", import.meta.url));
    const stateModule = fileURLToPath(new URL("../src/hub/project-runtime-state.ts", import.meta.url));
    writeFileSync(writerScript, `import { writeFileSync } from 'node:fs';
import { Registry, REGISTRY_DB_BUSY_TIMEOUT_MS } from ${JSON.stringify(registryModule)};
import { stageCurrentRuntime } from ${JSON.stringify(packageModule)};
import { recordProjectRuntime } from ${JSON.stringify(runtimeModule)};
import { createProjectRuntimeAccess } from ${JSON.stringify(stateModule)};
const registry = new Registry(${JSON.stringify(join(f.home, "registry.db"))});
try {
 const project = registry.register(${JSON.stringify(writerProject)}), access = createProjectRuntimeAccess(project);
 registry.runtimeCaptureLocked(() => {
  const capture = stageCurrentRuntime(${JSON.stringify(old.source)}, ${JSON.stringify(VERSION)}, ${JSON.stringify(f.home)}, registry);
  recordProjectRuntime(project, {...capture, kind:'restart'}, null, registry, access);
  writeFileSync(${JSON.stringify(published)}, JSON.stringify({project, capture, busyTimeout:REGISTRY_DB_BUSY_TIMEOUT_MS}));
 });
} finally { registry.close(); }
`);
    const writer = Bun.spawn([process.execPath, writerScript], { env: f.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" }); children.push(writer);
    const completed = await Promise.race([
      writer.exited.then(code => ({ code, stderr: new Response(writer.stderr).text() })),
      collector.exited.then(async () => { throw new Error(`collector exited before verifier release: ${await collectorErrors}`); }),
    ]);
    expect(completed.code, await completed.stderr).toBe(0);
    // A contended writer would fail at Registry's existing busy timeout. It must succeed while hashing is still blocked, with no extended budget.
    expect(collector.exitCode).toBeNull(); expect(existsSync(release)).toBe(false);
    expect(existsSync(resultFile)).toBe(false);
    const publication = JSON.parse(readFileSync(published, "utf8")) as { project: Parameters<typeof readProjectRuntime>[0]; capture: {root:string;digest:string}; busyTimeout:number };
    expect(publication.busyTimeout).toBe(REGISTRY_DB_BUSY_TIMEOUT_MS);
    expect(publication.capture).toMatchObject({ root: old.root, digest: old.digest });
    expect(readProjectRuntime(publication.project)?.root).toBe(old.root);
    expect(lstatSync(old.root).ino).not.toBe(oldIdentity.ino);

    writeFileSync(release, "verify now\n");
    expect(await collector.exited, await collectorErrors).toBe(0);
    const result = JSON.parse(readFileSync(resultFile, "utf8")) as { removed: string[]; kept: string[]; deferred?: string };
    expect(result.deferred).toBeUndefined();
    expect(result.removed).toContain(old.root);
    expect(existsSync(observed.root)).toBe(false);
    expect(existsSync(dirname(observed.root))).toBe(false);
    expect(existsSync(old.root)).toBe(true);
    expect(verifyPackage(old.root, VERSION, { ownDependencies: true })).toBe(old.digest);
    for (const capture of [...protectedCaptures, ...newest]) {
      expect(result.kept).toContain(capture.root); expect(existsSync(capture.root)).toBe(true);
    }
    const verified = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as Verification);
    expect(verified.length).toBeGreaterThan(0);
    expect(verified.every(row => row.name === "verifyPackage" && row.tag.startsWith("orphan-"))).toBe(true);
    expect(verified.some(row => [...protectedCaptures, ...newest].some(capture => capture.tag === row.tag))).toBe(false);
  } finally {
    writeFileSync(release, "release owned verifier\n");
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(children.map(child => child.exited));
    f.registry.close(); rmSync(f.root, { recursive: true, force: true });
  }
}, 20_000);

/** #1541 / AGENTS.md "Lock files and stale holders": two retirers on the same inventory, some receipts under a stale runner claim. */
test("#1541 two maintenance passes on one inventory, with stale runner claims, retire each receipt once and never leave a half", async () => {
  const f = fixture(), children: Child[] = [];
  try {
    const keep = f.capture("keep"), recovery = join(f.home, "recovery"), total = 90, stale = new Set<number>();
    mkdirSync(recovery, { recursive: true });
    const ids: string[] = [];
    for (let i = 0; i < total; i++) {
      const id = randomUUID(); ids.push(id);
      const body = { schema: 1, id, phase: i % 2 ? "completed" : "cancelled", createdAt: 1000 + i, updatedAt: 1000 + i, sourceRoot: keep.root, step: "fixture",
        plan: { schema: 1, kind: "upgrade", version: VERSION, sourceRoot: keep.root, sourceDigest: "a".repeat(64), projects: [], blockers: [] }, projects: [],
        ...(i % 2 ? { targetRoot: keep.root, targetDigest: "a".repeat(64) } : {}) };
      writeFileSync(join(recovery, `${id}.json`), JSON.stringify(body), { mode: 0o600 });
      const db = new Database(join(recovery, `${id}.json.runner.db`), { create: true });
      db.run("CREATE TABLE runner (slot INTEGER PRIMARY KEY, pid INTEGER NOT NULL, nonce TEXT NOT NULL, signature TEXT)");
      if (i % 3 === 0) { stale.add(i); db.query("INSERT INTO runner VALUES(1,?,?,?)").run(process.pid, "stale", "retired-signature"); }
      db.close();
    }
    const module = copiedPruner(f, join(f.root, "unused-held"), join(f.root, "unused-release"), join(f.root, "unused-calls")), start = join(f.root, "start");
    const runner = (name: string) => { const out = join(f.root, `${name}.json`), driver = join(f.root, `${name}.ts`);
      writeFileSync(driver, `import { writeFileSync, existsSync } from 'node:fs';
import { retireTerminalReceipts } from ${JSON.stringify(module)};
import { Registry } from ${JSON.stringify(fileURLToPath(new URL("../src/hub/registry.ts", import.meta.url)))};
while (!existsSync(${JSON.stringify(start)})) Bun.sleepSync(1);
const registry = new Registry(${JSON.stringify(join(f.home, "registry.db"))});
try { writeFileSync(${JSON.stringify(out)}, JSON.stringify({ retired: retireTerminalReceipts(${JSON.stringify(f.home)}, registry) })); } finally { registry.close(); }
`);
      const child = Bun.spawn([process.execPath, driver], { env: f.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" }); children.push(child);
      return { out, child }; };
    const [a, b] = [runner("a"), runner("b")];
    writeFileSync(start, "go\n");
    for (const r of [a, b]) expect(await r.child.exited, await new Response(r.child.stderr).text()).toBe(0);
    const retired = [a, b].map(r => (JSON.parse(readFileSync(r.out, "utf8")) as { retired: number }).retired);
    const left = readdirSync(recovery), receipts = left.filter(name => name.endsWith(".json")), dbs = left.filter(name => name.endsWith(".json.runner.db"));
    expect(receipts.length).toBe(32); expect(dbs.length).toBe(32);
    expect(dbs.map(name => name.slice(0, -".runner.db".length)).sort()).toEqual(receipts.sort());
    expect(retired[0]! + retired[1]!).toBe(total - 32); // each receipt is retired by exactly one pass
    // The newest 32 stay; no receipt a pass still read was taken from under it.
    for (const id of ids.slice(total - 32)) expect(receipts).toContain(`${id}.json`);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(children.map(child => child.exited));
    f.registry.close(); rmSync(f.root, { recursive: true, force: true });
  }
}, 20_000);

/** #1541 / AGENTS.md "Lock files and stale holders": a pass never unlinks a runner db another pass holds. */
test("#1541 a second pass that reaches the freed slot during a retire is refused, so no release writes to a moved runner db", async () => {
  const f = fixture(), children: Child[] = [];
  try {
    const id = randomUUID(), recovery = join(f.home, "recovery"), db = join(recovery, `${id}.json.runner.db`);
    mkdirSync(recovery, { recursive: true });
    writeFileSync(join(recovery, `${id}.json`), JSON.stringify({ schema: 1, id, phase: "completed", createdAt: 1, updatedAt: 1, step: "fixture" }), { mode: 0o600 });
    const created = new Database(db, { create: true });
    created.run("CREATE TABLE runner (slot INTEGER PRIMARY KEY, pid INTEGER NOT NULL, nonce TEXT NOT NULL, signature TEXT)");
    created.close();
    const seam = join(f.root, "a-at-seam"), verdict = join(f.root, "b-verdict.json"), outcome = join(f.root, "a-outcome.json");
    const store = fileURLToPath(new URL("../src/hub/recovery-store.ts", import.meta.url));
    // A retires the receipt and stops where its runner db is about to leave. B claims from that instant, which is exactly the
    // window the previous order opened between releasing the claim and unlinking the file.
    const pass = join(f.root, "a.ts");
    writeFileSync(pass, `import { existsSync, writeFileSync } from "node:fs";
import { retireOperation } from ${JSON.stringify(store)};
const settled = retireOperation(${JSON.stringify(id)}, ${JSON.stringify(f.home)}, () => true, { beforeRunnerRemoval: () => {
  writeFileSync(${JSON.stringify(seam)}, "at the seam\\n");
  const deadline = Date.now() + 15000;
  while (!existsSync(${JSON.stringify(verdict)}) && Date.now() < deadline) Bun.sleepSync(5);
} });
writeFileSync(${JSON.stringify(outcome)}, JSON.stringify({ outcome: settled }));
`);
    const second = join(f.root, "b.ts");
    writeFileSync(second, `import { existsSync, writeFileSync } from "node:fs";
import { claimRunner } from ${JSON.stringify(store)};
const waitFor = (condition: () => boolean) => { const deadline = Date.now() + 15000; while (!condition() && Date.now() < deadline) Bun.sleepSync(5); if (!condition()) throw new Error("fixture barrier was missed"); };
waitFor(() => existsSync(${JSON.stringify(seam)}));
let release: (() => void) | undefined;
try { release = claimRunner(${JSON.stringify(id)}, ${JSON.stringify(f.home)}); }
catch (error) { writeFileSync(${JSON.stringify(verdict)}, JSON.stringify({ decision: "refused", message: (error as Error).message })); process.exit(0); }
writeFileSync(${JSON.stringify(verdict)}, JSON.stringify({ decision: "claimed" }));
// The pass that removed the receipt unlinks this db; a release after that would write to a moved file.
waitFor(() => !existsSync(${JSON.stringify(db)}));
try { release(); writeFileSync(${JSON.stringify(verdict)}, JSON.stringify({ decision: "claimed", released: true })); }
catch (error) { writeFileSync(${JSON.stringify(verdict)}, JSON.stringify({ decision: "claimed", released: false, message: (error as Error).message })); process.exitCode = 1; }
`);
    const retiring = Bun.spawn([process.execPath, pass], { env: f.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" }); children.push(retiring);
    await marker(seam, retiring);
    const claimant = Bun.spawn([process.execPath, second], { env: f.env, stdin: "ignore", stdout: "ignore", stderr: "pipe" }); children.push(claimant);
    expect(await claimant.exited, await new Response(claimant.stderr).text()).toBe(0);
    expect(await retiring.exited, await new Response(retiring.stderr).text()).toBe(0);
    expect(JSON.parse(readFileSync(outcome, "utf8"))).toEqual({ outcome: "retired" });
    const claimed = JSON.parse(readFileSync(verdict, "utf8")) as { decision: string; message?: string };
    expect(claimed.decision).toBe("refused");
    expect(claimed.message).toMatch(/^recovery runner \d+ (is still alive|cannot be identified)/);
    expect(existsSync(db)).toBe(false);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(children.map(child => child.exited));
    f.registry.close(); rmSync(f.root, { recursive: true, force: true });
  }
}, 20_000);

/** #329: a runner db another pass moved away settles as `kept`; giving the claim back never throws out of the retire. */
test("#1541 a retire whose runner db another pass moved answers kept and leaves the receipt", async () => {
  const f = fixture();
  try {
    const id = randomUUID(), recovery = join(f.home, "recovery"), db = join(recovery, `${id}.json.runner.db`), moved = join(f.root, "moved.runner.db");
    mkdirSync(recovery, { recursive: true });
    writeFileSync(join(recovery, `${id}.json`), JSON.stringify({ schema: 1, id, phase: "completed", createdAt: 1, updatedAt: 1, step: "fixture" }), { mode: 0o600 });
    const created = new Database(db, { create: true });
    created.run("CREATE TABLE runner (slot INTEGER PRIMARY KEY, pid INTEGER NOT NULL, nonce TEXT NOT NULL, signature TEXT)");
    created.close();
    // Another pass takes the db out from under this claim between the read and the release, which the previous order reached
    // through a `finally` whose DELETE threw SQLITE_READONLY_DBMOVED out of the whole maintenance pass.
    const outcome = retireOperation(id, f.home, () => { renameSync(db, moved); return false; });
    expect(outcome).toBe("kept");
    expect(existsSync(join(recovery, `${id}.json`))).toBe(true);
  } finally { f.registry.close(); rmSync(f.root, { recursive: true, force: true }); }
}, 20_000);
