import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exactVersion, packageDigest } from "../src/cli/recovery-package.ts";
import { makeRecoveryDriver, preserveSource } from "../src/cli/upgrade-runtime.ts";
import hubPackage from "../package.json";
import { abortRecovery, createOperation, planFingerprint, type RecoveryOperation, type UpgradePlan } from "../src/cli/upgrade.ts";
import { DAEMON_FEATURES, PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";
import { realPath } from "../src/hub/project.ts";
import { readProjectRuntime, recordProjectRuntime } from "../src/hub/project-runtime.ts";
import { Registry } from "../src/hub/registry.ts";
import { pruneRuntimeCaptures } from "../src/hub/runtime-capture-prune.ts";
import { operationPath, readOperation, recoveryLock, writeOperation } from "../src/hub/recovery-store.ts";
import { runInNewContext } from "node:vm";
import { memorySyncLine } from "../src/cli/status-lines.ts";
import { memorySyncFailureLine } from "../src/hub/memory-sync-state.ts";

const packageRoot = (name: string) => dirname(dirname(fileURLToPath(import.meta.resolve(name))));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function temporaryHome() {
  const base = mkdtempSync(join(tmpdir(), "ahub-restart-writer-"));
  roots.push(base);
  return join(base, "home");
}

function restartFixture(scoped: boolean) {
  const home = temporaryHome(), root = join(dirname(home), "runtime"), version = "0.0.0";
  const memory = packageRoot("@staix/agent-mem");
  const siblings = Object.keys(JSON.parse(readFileSync(join(memory, "package.json"), "utf8")).dependencies ?? {});
  const { "@staix/agent-mem": core, "@staix/cli-output": output } = hubPackage.dependencies;
  const dependencies = { "@staix/agent-mem": core, "@staix/cli-output": output };
  for (const name of new Set([...Object.keys(dependencies), ...siblings]))
    cpSync(packageRoot(name), join(root, "node_modules", name), { recursive: true });
  for (const dir of ["src", "templates", ".claude-plugin"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@staix/agent-hub", version, dependencies }));
  for (const name of ["README.md", "LICENSE", "CHANGELOG.md"]) writeFileSync(join(root, name), "fixture");
  mkdirSync(join(root, "plugins/agent-hub/.claude-plugin"), { recursive: true });
  mkdirSync(join(root, "src/cli"));
  writeFileSync(join(root, "src/cli/main.js"), "// fixture\n");
  writeFileSync(join(root, "plugins/agent-hub/.claude-plugin/plugin.json"), JSON.stringify({ version }));
  mkdirSync(home, { mode: 0o700 });
  const registry = new Registry(join(home, "registry.db"));
  const cwd = join(dirname(root), "project");
  mkdirSync(cwd);
  const project = registry.register(cwd);
  const body: Omit<UpgradePlan, "fingerprint"> = { schema: 1, kind: "restart", version, sourceRoot: realPath(root), sourceDigest: packageDigest(root),
    ...(scoped ? { scope: { projectRoot: project.root } } : {}),
    projects: [{ project, source: { state: "running", instanceId: "fixture-source", peers: [], blockers: [] }, terminals: [], blockers: [] }], blockers: [] };
  const driver = makeRecoveryDriver(async () => ({ code: 0, stdout: JSON.stringify({ protocol: PROTOCOL, protocolMin: PROTOCOL_MIN, features: DAEMON_FEATURES }), stderr: "" }));
  return { home: realPath(home), registry, project, driver, restart: { ...body, fingerprint: planFingerprint(body) } };
}

for (const scoped of [false, true]) test(`#2450 ${scoped ? "project" : "machine"} restart stages and records a protected versioned runtime`, async () => {
  const { home, registry, project, driver, restart } = restartFixture(scoped);
  try {
    const root = join(home, "releases", restart.version, "source-" + restart.sourceDigest);
    const prepared = preserveSource(restart, home);
    // Conductor preflight can finish before the operation has a durable reference.
    if (scoped) expect(pruneRuntimeCaptures(home, 0).removed).toEqual([prepared]);
    const op = createOperation(restart, prepared, home);
    const target = await driver.stage(op);
    expect(target.root).toBe(root);
    expect(pruneRuntimeCaptures(home, 0)).toMatchObject({ removed: [], deferred: expect.stringContaining("recovery coordination is present") });
    expect(existsSync(root)).toBe(true);
    recordProjectRuntime(project, { ...target, version: restart.version, kind: "restart" }, null, registry);
    expect(readProjectRuntime(project)?.root).toBe(root);
    expect(preserveSource({ ...restart, sourceRoot: root }, home)).toBe(root);
  } finally { registry.close(); }
});

for (const failure of ["changed source", "missing source", "pruned self", "changed capture"]) {
  test(`#2450 ${failure} refuses restart before publishing a receipt or hold`, () => {
    const { home, registry, project, restart } = restartFixture(true);
    try {
      const prepared = preserveSource(restart, home), id = randomUUID();
      const { fingerprint, ...body } = restart;
      if (failure === "pruned self") body.sourceRoot = prepared;
      const planned = { ...body, fingerprint: planFingerprint(body) };
      const entry = join(prepared, "src/cli/main.js");
      if (failure === "changed capture") writeFileSync(entry, "// tampered");
      else expect(pruneRuntimeCaptures(home, 0).removed).toEqual([prepared]);
      if (failure === "changed source") writeFileSync(join(body.sourceRoot, "src/cli/main.js"), "// changed");
      if (failure === "missing source") rmSync(body.sourceRoot, { recursive: true });
      expect(() => createOperation(planned, prepared, home, undefined, id)).toThrow();
      expect(existsSync(operationPath(id, home))).toBe(false);
      expect(recoveryLock(home, project.root)).toBeUndefined();
      if (failure === "changed capture") expect(readFileSync(entry, "utf8")).toBe("// tampered");
      else expect(existsSync(prepared)).toBe(false);
    } finally { registry.close(); }
  });
}

test("#2450 legacy pending restart keeps its original target through restaging and abort", async () => {
  const { home, registry, driver, restart } = restartFixture(true);
  try {
    const legacy = preserveSource({ ...restart, kind: "upgrade", version: "1.2.3" }, home);
    expect(legacy).toBe(join(home, "releases", "source-" + restart.sourceDigest));
    const op = createOperation(restart, legacy, home);
    op.targetRoot = legacy;
    op.targetDigest = restart.sourceDigest;
    writeOperation(op.id, op, home);
    expect((await driver.stage(readOperation<RecoveryOperation>(op.id, home))).root).toBe(legacy);
    const current = preserveSource({ ...restart, sourceRoot: legacy }, home);
    expect(current).toBe(join(home, "releases", restart.version, "source-" + restart.sourceDigest));
    await abortRecovery(op.id, { ...driver, inspect: async () => restart.projects[0]!.source }, home);
    expect(readOperation<RecoveryOperation>(op.id, home)).toMatchObject({ phase: "cancelled", targetRoot: legacy });
    writeFileSync(join(legacy, "src/cli/main.js"), "// tampered");
    await expect(driver.stage(op)).rejects.toThrow("preserved source changed");
    writeFileSync(join(current, "src/cli/main.js"), "// tampered");
    expect(() => preserveSource(restart, home)).toThrow("preserved runtime changed");
    writeFileSync(join(restart.sourceRoot, "src/cli/main.js"), "// changed");
    expect(() => preserveSource(restart, home)).toThrow("source package changed since planning");
  } finally { registry.close(); }
});

// Older supported agent-mem builds predate release admission. Exercise the installed implementation when available.
const admissionModule = "src/memory/sync-placement-writer-admission.ts";
test.skipIf(!existsSync(join(packageRoot("@staix/agent-mem"), admissionModule)))("#2450 agent-mem admits the restarted package only with a matching registry receipt", async () => {
  const { home, registry, restart } = restartFixture(true);
  try {
    const root = preserveSource(restart, home);
    const memory = join(root, "node_modules/@staix/agent-mem");
    const { placementWriterAdmissionKind } = await import(join(memory, admissionModule));
    const store = join(home, "store"), receipts = join(home, "releases", restart.version, "registry");
    mkdirSync(store, { mode: 0o700 });
    writeFileSync(join(store, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.21.0", since: "2026-11-06" }]), { mode: 0o600 });
    const admit = () => placementWriterAdmissionKind(store, memory, { AGENTHUB_HOME: home });
    expect(admit()).toBeUndefined();
    mkdirSync(receipts, { mode: 0o700 });
    const receipt = join(receipts, "verified.json");
    writeFileSync(receipt, JSON.stringify({ digest: "0".repeat(64) }), { mode: 0o600 });
    expect(admit()).toBeUndefined();
    writeFileSync(receipt, JSON.stringify({ digest: restart.sourceDigest }));
    expect(admit()).toBe("agent-hub-release");
  } finally { registry.close(); }
});

test("#2450 status, daemon and console identify the running writer layout without exposing its path", async () => {
  const html = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const dashboard = runInNewContext(html.slice(html.indexOf("function memorySyncLine(sync) {"), html.indexOf("function renderMemory(")) +
    "\nmemorySyncLine", { time: () => "now" }) as (view: unknown) => string;
  const home = temporaryHome();
  const outcome = { state: "failed", at: 1, cause: "writer", category: "writer-pin", writerCategory: "host package", writerCauseClass: "missing" } as const;
  for (const prefix of ["releases/", "releases/0.0.0/", "checkout/"]) {
    const dir = join(home, prefix, "source-" + "a".repeat(64), "src/hub");
    mkdirSync(dir, { recursive: true });
    const module = join(dir, "memory-sync-state.ts");
    cpSync(join(import.meta.dir, "../src/hub/memory-sync-state.ts"), module);
    const daemon = await import(module);
    const view = daemon.memorySyncView({ outcome }, "enabled");
    const expected = prefix === "releases/" ? "releases/source-<digest>" : prefix === "checkout/" ? "agent-hub" : "releases/<version>/source-<digest>";
    for (const line of [memorySyncLine(view), dashboard(view), daemon.memorySyncFailureLine(outcome)]) {
      expect(line).toContain(expected + " root");
      expect(line).toContain("not an admitted writer");
      expect(line).toContain("ahub upgrade --to");
      expect(line).not.toContain("repair the amem install");
      expect(line).not.toContain(home);
    }
  }
  expect(memorySyncFailureLine({ ...outcome, writerCauseClass: "changed" })).toContain("repair the amem install");
  expect(memorySyncFailureLine({ ...outcome, writerCategory: "running CLI" })).toContain("repair the amem install");
});

test("a daemon under releases/<prerelease>/source-<digest> reports the versioned layout (#2454 AC4)", async () => {
  const home = temporaryHome();
  const outcome = { state: "failed", at: 1, cause: "writer", category: "writer-pin", writerCategory: "host package", writerCauseClass: "missing" } as const;
  const dir = join(home, "releases", "1.2.3-rc.1", "source-" + "a".repeat(64), "src/hub");
  mkdirSync(dir, { recursive: true });
  const module = join(dir, "memory-sync-state.ts");
  cpSync(join(import.meta.dir, "../src/hub/memory-sync-state.ts"), module);
  const daemon = await import(module);
  expect(daemon.memorySyncFailureLine(outcome)).toContain("releases/<version>/source-<digest> root");
});

test("a changed restart capture is refused with its name, that nothing restarted and the recovery (#2454 AC3)", () => {
  const { home, registry, restart } = restartFixture(true);
  try {
    const capture = preserveSource({ ...restart, sourceRoot: restart.sourceRoot }, home);
    writeFileSync(join(capture, "src/cli/main.js"), "// tampered");
    const id = randomUUID();
    let message = "";
    try { createOperation(restart, capture, home, undefined, id); } catch (error) { message = (error as Error).message; }
    expect(message).toContain(`${restart.version}/source-${restart.sourceDigest.slice(0, 12)}`);
    expect(message).toContain("changed before operation creation");
    expect(message).toContain("Nothing was restarted and no recovery receipt was published");
    // The named step works and the repeated one does not: another restart of the same runtime stages the same directory and is refused again.
    expect(message).toContain("refuses it again"); expect(message).toContain("ahub upgrade --to <version>");
    expect(message).toContain("Do not delete the directory while a hub may still run from it");
    expect(() => preserveSource(restart, home)).toThrow("preserved runtime changed; refusing it");
    expect(() => exactVersion("1.2.4")).not.toThrow();                                         // the version form the step names is accepted by the CLI
    expect(message).not.toContain(home);
    expect(existsSync(operationPath(id, home))).toBe(false);                                   // no receipt
  } finally { registry.close(); }
});

test("a pruned capture with a missing source manifest reports an incomplete runtime (#2454 AC3)", () => {
  const { home, registry, project, restart } = restartFixture(true);
  try {
    const capture = preserveSource(restart, home);
    rmSync(capture, { recursive: true });
    rmSync(join(restart.sourceRoot, "plugins/agent-hub/.claude-plugin/plugin.json"));
    const id = randomUUID();
    let message = "";
    try { createOperation(restart, capture, home, undefined, id); } catch (error) { message = (error as Error).message; }
    expect(message).toContain(`${restart.version}/source-${restart.sourceDigest.slice(0, 12)}`);
    expect(message).toContain("was pruned");
    expect(message).toContain("missing a required file");
    expect(message).not.toContain("is gone");
    expect(message).toContain("Nothing was restarted and no recovery receipt was published");
    expect(message).toContain("complete installation");
    expect(message).toContain("ahub restart");
    expect(message).not.toContain(restart.sourceRoot);
    expect(message).not.toContain(home);
    expect(existsSync(capture)).toBe(false);
    expect(existsSync(operationPath(id, home))).toBe(false);
    expect(recoveryLock(home, project.root)).toBeUndefined();
  } finally { registry.close(); }
});

test("a pruned capture whose planned source is gone too is refused the same way, not with a raw ENOENT (#2454 AC3)", () => {
  const { home, registry, restart } = restartFixture(true);
  try {
    const capture = preserveSource(restart, home);
    rmSync(capture, { recursive: true, force: true });
    rmSync(restart.sourceRoot, { recursive: true, force: true });
    const id = randomUUID();
    let message = "";
    try { createOperation(restart, capture, home, undefined, id); } catch (error) { message = (error as Error).message; }
    expect(message).not.toContain("ENOENT");
    expect(message).toContain(`${restart.version}/source-${restart.sourceDigest.slice(0, 12)}`);
    expect(message).toContain("the runtime it was planned from is gone too");
    expect(message).toContain("was pruned");
    expect(message).toContain("Nothing was restarted and no recovery receipt was published");
    expect(message).toContain("Run ahub restart again"); expect(message).not.toContain("ahub upgrade --to");
    expect(message).not.toContain(home);
    expect(existsSync(operationPath(id, home))).toBe(false);
  } finally { registry.close(); }
});

test("a dangling link at the capture path is a change with the upgrade step, never a retryable prune (#2454 AC3)", () => {
  const { home, registry, restart } = restartFixture(true);
  try {
    const capture = preserveSource(restart, home);
    rmSync(capture, { recursive: true, force: true });
    symlinkSync(join(home, "gone-target"), capture);
    const id = randomUUID();
    let message = "";
    try { createOperation(restart, capture, home, undefined, id); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("is a dangling link");
    expect(message).not.toContain("was pruned");
    expect(message).toContain("refuses it again"); expect(message).toContain("ahub upgrade --to <version>");
    expect(message).not.toContain(home);
    expect(existsSync(operationPath(id, home))).toBe(false);
  } finally { registry.close(); }
});

for (const [label, damage] of [["a file missing inside it", (capture: string) => rmSync(join(capture, "package.json"))],
  ["a malformed package.json", (capture: string) => writeFileSync(join(capture, "package.json"), "{ not json")]] as const) {
  test(`a capture with ${label} is refused with its name and next step, whatever the verifier throws (#2454 AC3)`, () => {
    const { home, registry, restart } = restartFixture(true);
    try {
      const capture = preserveSource(restart, home);
      damage(capture);
      const id = randomUUID();
      let message = "";
      try { createOperation(restart, capture, home, undefined, id); } catch (error) { message = (error as Error).message; }
      expect(message).toContain(`${restart.version}/source-${restart.sourceDigest.slice(0, 12)}`);
      expect(message).toContain("was changed or is incomplete");                                // a file lost inside a present capture is a change, not a prune
      expect(message).not.toContain("was pruned");
      expect(message).toContain("Nothing was restarted and no recovery receipt was published");
      expect(message).toContain("ahub upgrade --to <version>");
      expect(message).not.toContain(home); expect(message).not.toContain(capture);              // no path, even from the verifier's own error
      expect(existsSync(operationPath(id, home))).toBe(false);
    } finally { registry.close(); }
  });
}

for (const place of ["outside home", "inside home"] as const) test.skipIf(process.getuid?.() === 0)(`a pruned capture whose restage fails for another reason never prints the original runtime path, ${place} (#2472)`, () => {
  const { home, registry, restart } = restartFixture(true);
  let runtime = restart.sourceRoot;
  try {
    const capture = preserveSource(restart, home);
    let plan = restart;
    if (place === "inside home") {
      runtime = join(home, "original-runtime");
      cpSync(restart.sourceRoot, runtime, { recursive: true });
      const { fingerprint, ...body } = { ...restart, sourceRoot: realPath(runtime) };
      plan = { ...body, fingerprint: planFingerprint(body) };
    }
    rmSync(capture, { recursive: true, force: true });
    chmodSync(join(runtime, "README.md"), 0);                                   // not ENOENT: the open names the file, which sits under the original runtime
    let message = "";
    try { createOperation(plan, capture, home, undefined, randomUUID()); } catch (error) { message = (error as Error).message; }
    chmodSync(join(runtime, "README.md"), 0o600);
    expect(message).toContain("was pruned and could not be restored");
    expect(message).not.toContain(plan.sourceRoot); expect(message).not.toContain(runtime); expect(message).not.toContain(home);
    expect(message).not.toContain(dirname(home));
    if (place === "inside home") expect(message).not.toContain("original-runtime");           // longest path first: no partial path after <home>
  } finally { registry.close(); }
});
