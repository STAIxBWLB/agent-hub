import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { MemoryStore, openShardStore, realPath, syncMemory, type NoteInput, type SyncResult } from "@staix/agent-mem";
import { ControlClient } from "../src/hub/control-client.ts";
import { Board } from "../src/hub/board.ts";
import { createDaemonStartupMemory } from "../src/hub/daemon-startup-memory.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { DEFAULT_CONFIG, quietSyncError, startDaemon } from "../src/hub/daemon.ts";
import { memoryProjectFor } from "../src/hub/memory-profile.ts";
import { memorySyncLine } from "../src/cli/status-lines.ts";
import { memorySyncProgress, memorySyncStructuredFailure, memorySyncView } from "../src/hub/memory-sync-state.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 as until } from "./helpers/until.ts";
import { gitProject } from "./fakes/git-project.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const AMEM_ENTRY = fileURLToPath(import.meta.resolve("@staix/agent-mem"));
const AMEM_ROOT = dirname(dirname(AMEM_ENTRY));
const AMEM_BIN = join(AMEM_ROOT, "bin/amem.js");

function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-memory-sync-2166-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), memoryDir = join(root, "memory"), stateDir = join(cwd, "state"), home = join(root, "home");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(memoryDir, { recursive: true }); mkdirSync(home, { recursive: true });
  const prior = { HOME: process.env.HOME, AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  process.env.HOME = home; process.env.AMEM_HOME = memoryDir; process.env.AGENTHUB_HOME = join(root, "parent");
  cleanup.push(() => {
    for (const key of ["HOME", "AMEM_HOME", "AGENTHUB_HOME"] as const) {
      if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key];
    }
  });
  return { root, cwd, memoryDir, stateDir };
}

type Step = SyncResult | Error | (() => Promise<SyncResult>);
function assertRedacted(status: unknown, line: string, log: string, canaries: readonly string[]): void {
  const visible = `${JSON.stringify(status)}\n${line}\n${log}`;
  for (const canary of canaries) expect(visible).not.toContain(canary);
}

async function start(f: ReturnType<typeof fixture>, steps: Step[]) {
  let trigger: (() => Promise<void>) | undefined;
  const daemon = await startDaemon({ cwd: f.cwd, stateDir: f.stateDir, projectId: "p-memory-sync-2166", instanceId: "i-memory-sync-2166",
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    memorySync: async () => {
      const step = steps.shift();
      if (!step) throw new Error("synthetic sync result exhausted");
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step() : step;
    },
    memorySyncTrigger: run => { trigger = run; },
    config: { ...DEFAULT_CONFIG, batch_ms: 0, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 10 } },
  });
  cleanup.push(async () => { await daemon.stop(); });
  const person = await ControlClient.connect(f.stateDir, { role: "console" });
  cleanup.push(() => { person.close(); });
  return {
    syncNow: async () => { if (!trigger) throw new Error("synthetic sync trigger was not bound"); await trigger(); },
    status: async () => {
      const reply = await person.request({ t: "status" });
      expect(reply.t).toBe("status");
      return reply.status.memoryProfile.sync;
    },
    log: () => readFileSync(join(f.stateDir, "hub.log"), "utf8"),
  };
}

interface RealPlacementFixture { root: string; memoryDir: string; projects: string[]; remote: string; fakeWriter: string; firstPush: string; releasePush: string }

function realPlacementFixture(): RealPlacementFixture {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-memory-sync-2166-measure-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const memoryDir = join(root, "memory"), home = join(root, "home"), hubHome = join(root, "hub"), testBin = join(root, "bin");
  const projects = [join(root, "project-one"), join(root, "project-two"), join(root, "project-three")];
  const remote = join(root, "remote.git");
  for (const path of [memoryDir, home, hubHome, testBin, ...projects]) mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const project of projects) gitProject(project);
  const init = Bun.spawnSync(["git", "init", "-q", "--bare", remote], { stdout: "pipe", stderr: "pipe" });
  if (init.exitCode !== 0) throw new Error("synthetic remote setup failed");
  // Isolate writer discovery only. Process identities, including the gate's ownership ledger, must be real.
  writeFileSync(join(testBin, "ps"), `#!/bin/sh
if [ "$*" = "-axo pid=,args=" ]; then exit 0; fi
PATH=/usr/bin:/bin exec ps "$@"
`, { mode: 0o700 });
  const prior = { HOME: process.env.HOME, AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.AMEM_HOME = memoryDir;
  process.env.AGENTHUB_HOME = hubHome;
  process.env.PATH = `${testBin}:/usr/bin:/bin`;
  cleanup.push(() => {
    for (const key of ["HOME", "AMEM_HOME", "AGENTHUB_HOME", "PATH"] as const) {
      if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key];
    }
  });
  writeFileSync(join(memoryDir, "amem.config.json"), `${JSON.stringify({ privateRemotes: [remote] })}\n`, { mode: 0o600 });
  const writer = join(root, "synthetic-writer-root");
  for (const dir of [writer, join(writer, "src"), join(writer, "bin")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(writer, "package.json"), `${JSON.stringify({ name: "@staix/agent-mem", version: "0.22.0" })}\n`, { mode: 0o600 });
  writeFileSync(join(writer, "src/index.ts"), "// synthetic writer\n", { mode: 0o600 });
  writeFileSync(join(writer, "bin/amem.js"), "// synthetic writer\n", { mode: 0o700 });
  const firstPush = join(root, "first-push-seen"), releasePush = join(root, "release-push");
  return { root, memoryDir, projects, remote, fakeWriter: writer, firstPush, releasePush };
}

function installSlowWriterChangeHook(f: RealPlacementFixture): void {
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const hook = join(f.remote, "hooks/pre-receive"), source = join(f.fakeWriter, "src/index.ts");
  // The contender waits for SQLite admission. Release only after its actual busy receipts, with a fail-closed deadline.
  writeFileSync(hook, `#!/bin/sh
set -eu
if [ ! -e ${quote(f.firstPush)} ]; then
  : > ${quote(f.firstPush)}
  attempts=0
  until [ -e ${quote(f.releasePush)} ]; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 360 ] || exit 1
    sleep 0.05
  done
  echo '// writer changed after publication' >> ${quote(source)}
fi
`, { mode: 0o700 });
  chmodSync(hook, 0o700);
}

const realNote = (text: string, scope: "project" | "shared" = "project"): NoteInput => ({
  op: "note", project: "synthetic", scope, tier: "long", kind: "finding", peer: "person", source: "person", text, about: [],
});

function seedRealPlacement(f: RealPlacementFixture, suffix: string): void {
  const split = existsSync(join(f.memoryDir, "shards.json"));
  for (const [index, project] of f.projects.entries()) {
    const projectKey = memoryProjectFor(project, { home: f.memoryDir });
    const store = split ? openShardStore({ memoryDir: f.memoryDir, project: projectKey, deferPromotions: true })
      : new MemoryStore({ memoryDir: f.memoryDir, deferPromotions: true });
    try { store.note({ ...realNote(`safe synthetic fact ${suffix} ${index}`), project: projectKey }); }
    finally { store.close(); }
  }
  const sharedProject = memoryProjectFor(f.projects[0]!, { home: f.memoryDir });
  const shared = split ? openShardStore({ memoryDir: f.memoryDir, user: true, deferPromotions: true })
    : new MemoryStore({ memoryDir: f.memoryDir, deferPromotions: true });
  try { shared.note({ ...realNote(`safe synthetic shared fact ${suffix}`, "shared"), project: sharedProject }); }
  finally { shared.close(); }
}

async function runSyntheticCommand(command: string, args: string[], cwd: string, label: string, timeoutMs = 7_000): Promise<string> {
  const child = Bun.spawn([process.execPath, command, ...args], { cwd, env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`${label} failed (${code})`);
    return stdout;
  } finally { clearTimeout(timer); await child.exited; }
}

async function activateRealPlacement(f: RealPlacementFixture): Promise<void> {
  const cwd = f.projects[0]!;
  await runSyntheticCommand(AMEM_BIN, ["migrate", "--shards", "--apply", "--json"], cwd, "synthetic shard setup");
  await runSyntheticCommand(AMEM_BIN, ["migrate", "--public-prune-view", "--apply", "--json"], cwd, "synthetic prune setup");
  writeFileSync(join(f.memoryDir, "formats.json"), `${JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }])}\n`, { mode: 0o600 });
  await runSyntheticCommand(AMEM_BIN, ["migrate", "--sync-placement", "--apply", "--writer-root", AMEM_ROOT,
    "--writer-root", f.fakeWriter, "--json"], cwd, "synthetic placement setup");
}

async function startReal(f: RealPlacementFixture, projectIndex: number, label: string) {
  const cwd = f.projects[projectIndex]!;
  const stateDir = join(f.root, `state-${label}`);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let trigger: (() => Promise<void>) | undefined;
  const results: SyncResult[] = [];
  const daemon = await startDaemon({ cwd, stateDir, projectId: `p-${label}`, instanceId: `i-${label}`, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    configWatch: false,
    memorySync: async (memory, options) => {
      // This fixture deliberately requests each controlled pass, including the changed-data follow-up just after its baseline success.
      const result = await syncMemory(memory, { ...options, ifRecentOkWithinMs: 0, remote: f.remote, visibility: async () => "private" });
      results.push(result);
      return result;
    },
    memorySyncTrigger: run => { trigger = run; },
    config: { ...DEFAULT_CONFIG, batch_ms: 0, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      memory: { ...DEFAULT_CONFIG.memory, enabled: true, native: true, sync_interval_min: 10 } },
  });
  cleanup.push(async () => { await daemon.stop(); });
  return {
    results,
    stateDir,
    syncNow: async () => { if (!trigger) throw new Error("synthetic sync trigger was not bound"); await trigger(); },
    status: async () => {
      // Open a console per observation, as the CLI does. A real baseline sync can outlive an idle socket.
      const person = await ControlClient.connect(stateDir, { role: "console" });
      try {
        const reply = await person.request({ t: "status" });
        expect(reply.t).toBe("status");
        return reply.status.memoryProfile.sync;
      } finally { person.close(); }
    },
    log: () => readFileSync(join(stateDir, "hub.log"), "utf8"),
  };
}

test("structured returned failures expose only a closed category, phase and next step", async () => {
  const f = fixture();
  const canaries = ["POLICY-CANARY-2166", "/private/synthetic/2166", "POLICY-HASH-2166", "PRIVATE-ROW-2166"];
  const h = await start(f, [
    { ok: false, pushed: false, entries: 0, error: canaries.join(" "), failure: { cause: "refusal", category: "policy" },
      placementPublication: { outcome: "unknown", withheld: 1, exported: 0, attemptHash: canaries[2], policyCeiling: "last-positive-check-before-in-flight-push", refusal: { category: "policy", phase: "policy-evaluation" } } },
    { ok: false, pushed: false, entries: 0, error: canaries[0], failure: { cause: "bound" },
      placementPublication: { outcome: "not-needed", withheld: 0, exported: 0, policyCeiling: "last-positive-check-before-in-flight-push", bound: { kind: "journal-objects", phase: "publication-plan", limit: 256, observed: 257 } } },
    { ok: false, pushed: false, entries: 0, error: canaries[0], failure: { cause: "refusal", category: "writer-pin" },
      placementPublication: { outcome: "unknown", withheld: 0, exported: 0, policyCeiling: "last-positive-check-before-in-flight-push", refusal: { category: "writer-pin", phase: "writer-verification" } } },
    { ok: false, pushed: false, entries: 0, error: canaries[0], failure: { cause: "unavailable" } },
    new Error(canaries.join(" ")),
    { ok: false, pushed: false, entries: 0, error: `push failed: ${canaries[0]}` },
  ]);

  await h.syncNow();
  let status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "policy", category: "policy", phase: "policy-evaluation", origin: "returned" });
  expect(status.nextStep).toContain("privacy policy");
  expect(memorySyncLine(status)).toContain("phase policy-evaluation");
  assertRedacted(status, memorySyncLine(status), h.log(), canaries);

  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "bound", category: "bound", phase: "publication-plan", bound: { kind: "journal-objects", limit: 256, observed: 257 } });
  expect(memorySyncLine(status)).toContain("bound journal-objects (257/256)");
  assertRedacted(status, memorySyncLine(status), h.log(), canaries);

  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "writer", category: "writer-pin", phase: "writer-verification" });
  assertRedacted(status, memorySyncLine(status), h.log(), canaries);

  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "unavailable", category: "unavailable", origin: "returned" });
  assertRedacted(status, memorySyncLine(status), h.log(), canaries);
  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "unknown", category: "local", origin: "thrown" });
  assertRedacted(status, memorySyncLine(status), h.log(), canaries);
  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "transport", origin: "returned" });
  assertRedacted(status, memorySyncLine(status), h.log(), canaries);

  const combined = `${JSON.stringify(await h.status())}\n${memorySyncLine(await h.status())}\n${h.log()}`;
  for (const canary of canaries) expect(combined).not.toContain(canary);
  expect(h.log()).toContain("category policy");
  expect(h.log()).toContain("phase publication-plan");
});

test("a long-running owner's terminal failure remains visible after later busy skips", async () => {
  const f = fixture();
  let finish!: (result: SyncResult) => void;
  const pending = new Promise<SyncResult>(resolve => { finish = resolve; });
  const h = await start(f, [
    { ok: true, pushed: true, entries: 3, placementPublication: { outcome: "committed", withheld: 1, exported: 3, policyCeiling: "last-positive-check-before-in-flight-push" } },
    () => pending,
    { ok: true, pushed: true, entries: 2, skipped: "busy", placementPublication: { outcome: "unknown", withheld: 1, exported: 2, policyCeiling: "last-positive-check-before-in-flight-push" } },
    { ok: true, pushed: false, entries: 0, skipped: "busy" },
  ]);

  await h.syncNow();
  const succeeded = await h.status();
  const lastSuccessAt = succeeded.at;
  const canaries = ["writer changed after publication", "PRIVATE-ATTEMPT-2166", "PRIVATE-POLICY-2166"];
  assertRedacted(succeeded, memorySyncLine(succeeded), h.log(), canaries);
  const completion = h.syncNow();
  await Promise.resolve();
  // The injected sync remains unresolved while the independent control status request returns.
  const running = await h.status();
  expect(running.activity).toMatchObject({ state: "running" });
  expect(memorySyncLine(running)).toContain("in progress");
  assertRedacted(running, memorySyncLine(running), h.log(), canaries);
  finish({ ok: false, pushed: true, entries: 11, error: "writer changed after publication", failure: { cause: "refusal", category: "writer-pin" },
    placementPublication: { outcome: "unknown", withheld: 1, exported: 11, attemptHash: "PRIVATE-ATTEMPT-2166", refusal: { category: "writer-pin", phase: "publication" },
      lastPolicyHash: "PRIVATE-POLICY-2166", policyCeiling: "last-positive-check-before-in-flight-push" } });
  await completion;
  const failed = await h.status();
  expect(failed).toMatchObject({ state: "failed", cause: "writer", category: "writer-pin", phase: "publication", origin: "returned",
    lastSuccess: { at: lastSuccessAt, withheldCount: 1, exportedCount: 3 },
    progress: { pushed: true, entries: 11, withheldCount: 1, exportedCount: 11, mayHavePublished: true } });
  assertRedacted(failed, memorySyncLine(failed), h.log(), canaries);
  const failedAt = failed.at;
  await h.syncNow();
  const afterPartialSkip = await h.status();
  expect(afterPartialSkip).toMatchObject({ state: "failed", cause: "writer", at: failedAt, lastSuccess: { at: lastSuccessAt },
    progress: { entries: 11, exportedCount: 11 }, lastAttempt: { state: "skipped", reason: "busy" }, partialProgress: { entries: 2, mayHavePublished: true } });
  expect(afterPartialSkip.progress?.entries).toBe(11);
  expect(afterPartialSkip.partialProgress?.entries).toBe(2);
  assertRedacted(afterPartialSkip, memorySyncLine(afterPartialSkip), h.log(), canaries);
  await h.syncNow();
  const afterAnotherSkip = await h.status();
  expect(afterAnotherSkip).toMatchObject({ state: "failed", cause: "writer", at: failedAt, lastAttempt: { state: "skipped", reason: "busy" },
    progress: { entries: 11, exportedCount: 11 }, partialProgress: { entries: 2, mayHavePublished: true } });
  expect(afterAnotherSkip.progress?.entries).toBe(11);
  expect(afterAnotherSkip.partialProgress?.entries).toBe(2);
  expect(memorySyncLine(afterAnotherSkip)).toContain("11 entries processed");
  expect(memorySyncLine(afterAnotherSkip)).toContain("2 entries processed");
  assertRedacted(afterAnotherSkip, memorySyncLine(afterAnotherSkip), h.log(), canaries);
  const visible = `${JSON.stringify(afterAnotherSkip)}\n${memorySyncLine(afterAnotherSkip)}\n${h.log()}`;
  expect(visible).toContain("some data may already have been published");
  expect(visible).not.toContain("PRIVATE-ATTEMPT-2166");
  expect(visible).not.toContain("PRIVATE-POLICY-2166");
});

async function prepareRealSync() {
  const f = realPlacementFixture();
  const canaries = ["SYNC-CANARY-2166", f.root];
  seedRealPlacement(f, "initial");
  await activateRealPlacement(f);
  const owner = await startReal(f, 0, "owner");
  const contender = await startReal(f, 1, "contender");
  const ownerSyncLog = () => owner.log().split("\n").filter(line => line.includes("hub memory sync ")).join("\n");
  const contenderSyncLog = () => contender.log().split("\n").filter(line => line.includes("hub memory sync ")).join("\n");

  await owner.syncNow();
  const baseline = await owner.status();
  expect(baseline.state).toBe("ok");
  const lastSuccessAt = baseline.at;
  assertRedacted(baseline, memorySyncLine(baseline), ownerSyncLog(), canaries);
  const contenderBefore = await contender.status();
  assertRedacted(contenderBefore, memorySyncLine(contenderBefore), contenderSyncLog(), canaries);

  seedRealPlacement(f, "SYNC-CANARY-2166");
  installSlowWriterChangeHook(f);
  return { f, owner, contender, ownerSyncLog, contenderSyncLog, lastSuccessAt, canaries };
}

describe("concurrent placement passes", () => {
  let setup: Awaited<ReturnType<typeof prepareRealSync>>;
  beforeEach(async () => { setup = await prepareRealSync(); }, 60_000);

  test("real multi-batch sync keeps its terminal failure while competing busy skips add only cancelled rows to agent-mem status", async () => {
    const { f, owner, contender, ownerSyncLog, contenderSyncLog, lastSuccessAt, canaries } = setup;
    const syncStarted = performance.now();
    const ownerCompletion = owner.syncNow();
    let statusDuringMs: number;
    try {
      await until(() => existsSync(f.firstPush), "the owner reached its first publication", 30_000);
      const lock = join(f.memoryDir, "shard-sync-placement", "sync.lock");
      expect(existsSync(lock), "the owner still holds the placement lock during the delayed publication").toBe(true);

      const duringStarted = performance.now();
      const during = await owner.status();
      statusDuringMs = performance.now() - duringStarted;
      expect(during.activity).toMatchObject({ state: "running" });
      assertRedacted(during, memorySyncLine(during), ownerSyncLog(), canaries);

      for (let index = 0; index < 4; index++) {
        await contender.syncNow();
        const skipped = await contender.status();
        expect(skipped).toMatchObject({ state: "notrun", lastAttempt: { state: "skipped", reason: "busy" } });
        expect(memorySyncLine(skipped)).toContain("skipped (busy)");
        assertRedacted(skipped, memorySyncLine(skipped), contenderSyncLog(), canaries);
        const ownerStatus = await owner.status();
        assertRedacted(ownerStatus, memorySyncLine(ownerStatus), ownerSyncLog(), canaries);
      }
    } finally {
      writeFileSync(f.releasePush, "");
      await ownerCompletion;
    }
    const passMs = performance.now() - syncStarted;
    const afterStarted = performance.now();
    const after = await owner.status();
    const statusAfterMs = performance.now() - afterStarted;
    expect(after).toMatchObject({ state: "failed", cause: "writer", writerCategory: "declared writer", writerCauseClass: "changed",
      lastSuccess: { at: lastSuccessAt }, progress: { pushed: true, mayHavePublished: true } });
    expect(after.progress?.entries).toBeGreaterThan(0);
    expect(after.progress?.publications).toBeGreaterThanOrEqual(2);
    expect(after.progress?.completedPublications).toBeGreaterThanOrEqual(1);
    assertRedacted(after, memorySyncLine(after), ownerSyncLog(), canaries);
    const contenderAfter = await contender.status();
    assertRedacted(contenderAfter, memorySyncLine(contenderAfter), contenderSyncLog(), canaries);

    const result = owner.results[1];
    expect(result?.ok).toBe(false);
    expect(result?.pushed).toBe(true);
    const batchCount = new Set(result?.placementRealms?.map(row => row.publication).filter((value): value is number => value !== undefined)).size;
    const completedBatches = new Set(result?.placementRealms?.filter(row => row.outcome === "committed" || row.outcome === "not-needed")
      .map(row => row.publication).filter((value): value is number => value !== undefined)).size;
    expect(batchCount).toBeGreaterThanOrEqual(2);
    expect(completedBatches).toBeGreaterThanOrEqual(1);
    const amemStatusText = await runSyntheticCommand(AMEM_BIN, ["sync", "--status", "--json"], f.projects[0]!, "synthetic shared sync status");
    const amemStatus = JSON.parse(amemStatusText) as { operations?: { state?: string; skipped?: string }[] };
    // Since agent-mem 0.61.0 (#868) a host sync writes its own status record, so the record holds the baseline success, the owner's failed pass and the four busy skips.
    const operations = amemStatus.operations ?? [];
    expect(operations.length).toBe(6);
    expect(operations.filter(row => row.state === "cancelled" && row.skipped === "busy").length).toBe(4);
    expect(operations.filter(row => row.state === "succeeded" && row.skipped === undefined).length).toBe(1);
    expect(operations.filter(row => row.state === "failed" && row.skipped === undefined).length).toBe(1);
    expect(amemStatusText).not.toContain(canaries[0]!);
    console.info("synthetic #2166 sync/status measurement", JSON.stringify({ batches: batchCount, completedBatches, competingSkips: 4,
      passMs: Math.round(passMs), statusDuringMs: Math.round(statusDuringMs), statusAfterMs: Math.round(statusAfterMs), agentMemStatusRows: operations.length }));
  }, 60_000);
});

test("flattened lock causes and typed unknown-owner locks remain failures with safe repair guidance", async () => {
  const f = fixture();
  const texts = ["shard sync unavailable", "generation sync unavailable", "sharded sync binding or policy unavailable or changed"];
  const canary = "PRIVATE-LOCK-2166";
  const h = await start(f, [
    ...texts.map(error => ({ ok: false as const, pushed: false, entries: 0, error })),
    { ok: false, pushed: false, entries: 0, error: canary, failure: { cause: "refusal", category: "lock" },
      placementPublication: { outcome: "unknown", withheld: 0, exported: 0, policyCeiling: "last-positive-check-before-in-flight-push", refusal: { category: "lock", phase: "publication" } } },
    { ok: false, pushed: false, entries: 0, error: canary, failure: { cause: "unknown-outcome", category: "lock" },
      placementPublication: { outcome: "unknown", withheld: 0, exported: 0, policyCeiling: "last-positive-check-before-in-flight-push", refusal: { category: "lock", phase: "journal" } } },
    { ok: false, pushed: false, entries: 0, error: "shard sync unavailable with extra detail" },
  ]);

  for (const error of texts) {
    await h.syncNow();
    const status = await h.status();
    expect(status).toMatchObject({ state: "failed", cause: "lock", category: "lock" });
    expect(status.nextStep).toContain("repair the lock");
    expect(status).not.toHaveProperty("lastAttempt");
    assertRedacted(status, memorySyncLine(status), h.log(), [error, canary]);
  }

  await h.syncNow();
  let status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "lock", category: "lock" });
  expect(status.nextStep).toContain("repair the lock");
  expect(status).not.toHaveProperty("lastAttempt");
  assertRedacted(status, memorySyncLine(status), h.log(), [canary]);

  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "unknown-outcome", category: "lock-owner-unknown" });
  expect(status.nextStep).toContain("verify its owner or repair the lock");
  expect(status).not.toHaveProperty("lastAttempt");
  assertRedacted(status, memorySyncLine(status), h.log(), [canary]);

  await h.syncNow();
  status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "unknown" });
  expect(status).not.toHaveProperty("category");
  expect(status).not.toHaveProperty("lastAttempt");
  assertRedacted(status, memorySyncLine(status), h.log(), ["shard sync unavailable with extra detail", canary]);
});

test("diagnosis and progress readers reject malformed fields without copying their text", () => {
  const canary = "PRIVATE-IDENTIFIER-2166";
  expect(memorySyncStructuredFailure({ failure: { cause: "refusal", category: canary }, placementPublication: { refusal: { phase: canary } } }))
    .toMatchObject({ cause: "unknown", category: "refusal" });
  const progress = memorySyncProgress({ pushed: true, entries: 4, attemptHash: canary,
    placementRealms: [{ realm: canary, outcome: "committed", publication: 1 }] });
  expect(progress).toEqual({ pushed: true, entries: 4, publications: 1, completedPublications: 1, mayHavePublished: true });
  expect(JSON.stringify(progress)).not.toContain(canary);
  expect(memorySyncProgress({ entries: -1, pushed: 1, placementPublication: { withheld: Number.MAX_SAFE_INTEGER + 1, exported: 0.5 } })).toBeUndefined();
  expect(memorySyncStructuredFailure({ failure: { cause: "bound" },
    placementPublication: { bound: { kind: canary, limit: 1, observed: 2, phase: canary } } })).toEqual({ cause: "bound", category: "bound" });
});

test("the 0.62 broken-lock diagnostics match exactly and never imply a busy skip", async () => {
  const broken = "the sync lock could not be read or its owner could not be verified; check that no amem sync is running, then inspect sync.lock in the memory directory or its shard-sync folder";
  const mutation = "the memory mutation lock could not be opened or checked; check that no amem command is running, then inspect mutation-lock.db in the memory directory or its shard-sync folder";
  const h = await start(fixture(), [broken, mutation, broken + " PRIVATE", mutation + " PRIVATE"].map(error => ({ ok: false, pushed: false, entries: 0, error })));
  for (const category of ["lock-owner-unknown", "lock", undefined, undefined]) {
    await h.syncNow();
    const status = await h.status();
    expect(status.state).toBe("failed");
    expect(status.category).toBe(category);
    expect(status.lastAttempt).toBeUndefined();
    if (category) expect(status.nextStep).toContain("repair the lock");
    assertRedacted(status, memorySyncLine(status), h.log(), [broken, mutation, "PRIVATE"]);
  }
});

test("startup memory preserves typed refusals over quiet text and malformed return fields", async () => {
  const { cwd, stateDir } = fixture();
  const board = new Board(join(stateDir, "hub.db"));
  cleanup.push(() => board.close());
  const logs: string[] = [];
  let traps = 0, pass = 0;
  const malformed = new Proxy({ ok: false, pushed: false, entries: 0 }, {
    getPrototypeOf() { traps++; throw new Error("PRIVATE prototype"); },
    getOwnPropertyDescriptor() { traps++; throw new Error("PRIVATE descriptor"); },
    get(_target, key) {
      if (key === "then") return undefined;
      traps++; throw new Error("PRIVATE accessor");
    },
  });
  const memory = createDaemonStartupMemory({
    opts: { cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, memorySync: async (_store, options) => {
      pass++;
      if (pass === 1) return { ok: false, pushed: false, entries: 0, skipped: "busy", failure: { cause: "refusal", category: "policy" }, error: "stopped PRIVATE" };
      if (pass === 2) {
        try { options!.placementAttestation!(); } catch { /* simulate a transport swallowing the SDK error */ }
      }
      return malformed;
    } },
    board, config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, native: true } },
    startupCleanup: cleanup, activeRouting: () => loadRouting(cwd), stopping: false, controlWriteTelemetry: undefined,
    memorySyncPolicyVersion: () => "fixture", memoryProblem: undefined, quietSyncError, log: line => logs.push(line),
  });
  for (const cause of ["policy", "writer", "unknown"]) {
    await memory.syncNow();
    const status = memorySyncView(memory.memorySyncState, "enabled");
    expect(status).toMatchObject({ state: "failed", cause, origin: "returned" });
    expect(status.lastAttempt).toBeUndefined();
    expect(status.activity).toBeUndefined();
    if (cause === "writer") {
      expect(memorySyncLine(status)).toContain("writer attestation refused: home floor, unavailable");
      expect(status.nextStep).toContain("repair the amem install");
      expect(logs.join("\n")).toContain(status.nextStep!);
    }
    assertRedacted(status, memorySyncLine(status), logs.join("\n"), ["PRIVATE"]);
  }
  expect(traps).toBe(0);
});

test("a partial busy pass survives a later zero-work busy receipt and clears on success", async () => {
  const h = await start(fixture(), [
    { ok: true, skipped: "busy", pushed: false, entries: 7 },
    { ok: true, skipped: "busy", pushed: false, entries: 0, placementRealms: [{ realm: "user", publication: 1, outcome: "not-run" }] },
    { ok: true, pushed: false, entries: 0 },
  ]);
  for (let n = 0; n < 2; n++) {
    await h.syncNow();
    const status = await h.status();
    expect(status).toMatchObject({ state: "notrun", partialProgress: { entries: 7 }, lastAttempt: { reason: "busy" } });
    expect(memorySyncLine(status)).toContain("7 entries processed");
  }
  await h.syncNow();
  expect(await h.status()).not.toHaveProperty("partialProgress");
});

test("a typed stop is neutral before publication and preserves a possible publication as a failure", async () => {
  const h = await start(fixture(), [
    { ok: false, pushed: false, entries: 0, failure: { cause: "stopped" } },
    { ok: false, pushed: true, entries: 1, failure: { cause: "stopped" }, error: "stopped PRIVATE" },
  ]);
  await h.syncNow();
  expect(await h.status()).toMatchObject({ state: "stopped", nextStep: "retry after hub restart" });
  expect(h.log()).not.toContain("hub memory sync failed:");
  await h.syncNow();
  const status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "stopped", progress: { entries: 1, mayHavePublished: true } });
  expect(status.nextStep).toBe("recheck amem sync --status and the private remote before retrying");
  for (const line of [memorySyncLine(status), h.log()]) {
    expect(line).toContain(status.nextStep);
    expect(line).not.toContain("retry after hub restart");
  }
  assertRedacted(status, memorySyncLine(status), h.log(), ["PRIVATE"]);
});

test("a post-sync binding change keeps the returned phase and partial publication in status and log", async () => {
  const f = fixture(), canary = "PRIVATE-SELECTOR-2166";
  const h = await start(f, [async () => {
    writeFileSync(join(f.memoryDir, "profile.json"), canary);
    return { ok: false, pushed: true, entries: 5, error: canary, failure: { cause: "refusal", category: "policy" },
      placementPublication: { outcome: "unknown", exported: 4, withheld: 1, policyCeiling: "last-positive-check-before-in-flight-push",
        refusal: { category: "policy", phase: "publication" } },
      placementRealms: [{ realm: "user", publication: 1, outcome: "committed" }, { realm: "0123456789abcdef", publication: 2, outcome: "unknown" }] };
  }]);
  await h.syncNow();
  const status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "binding", origin: "returned", phase: "publication", nextStep: "ahub memory profile-check",
    progress: { entries: 5, exportedCount: 4, withheldCount: 1, completedPublications: 1, publications: 2, mayHavePublished: true } });
  const log = h.log().split("\n").find(line => line.includes("hub memory sync failed:"))!;
  for (const line of [memorySyncLine(status), log]) {
    for (const detail of ["binding", "returned", "phase publication", "5 entries processed", "1/2 publications complete",
      "some data may already have been published", "ahub memory profile-check"]) expect(line).toContain(detail);
  }
  assertRedacted(status, memorySyncLine(status), log, [canary, "0123456789abcdef"]);
});

test("a pending writer renewal differs from a typed attestation refusal", async () => {
  const h = await start(fixture(), [
    { ok: false, pushed: false, entries: 0, failure: { cause: "writer-renewal" }, error: "PRIVATE" },
    { ok: false, pushed: false, entries: 0, failure: { cause: "refusal", category: "writer-pin" }, error: "PRIVATE" },
  ]);
  await h.syncNow();
  const renewal = await h.status();
  expect(renewal).toMatchObject({ state: "failed", cause: "writer", category: "writer-renewal" });
  expect(renewal).not.toHaveProperty("writerCategory");
  for (const line of [memorySyncLine(renewal), h.log()]) {
    expect(line).toContain("writer renewal pending");
    expect(line).not.toContain("attestation refused");
    for (const mode of ["--dry-run", "--resume", "--abandon"]) expect(line).toContain("amem migrate --sync-placement " + mode);
    expect(line).toContain(renewal.nextStep);
    expect(line).not.toContain("PRIVATE");
  }
  await h.syncNow();
  const pin = await h.status();
  expect(pin).toMatchObject({ state: "failed", cause: "writer", category: "writer-pin" });
  expect(memorySyncLine(pin)).toContain("writer pin mismatch");
  expect(memorySyncLine(pin)).not.toContain("attestation refused");
  expect(h.log()).toContain(pin.nextStep);
});

test("a legacy stop with partial publication keeps its warning and safe next step", async () => {
  const h = await start(fixture(), [{ ok: false, pushed: true, entries: 1, error: "stopped" }]);
  await h.syncNow();
  const status = await h.status();
  expect(status).toMatchObject({ state: "failed", cause: "stopped", progress: { mayHavePublished: true } });
  expect(status.nextStep).toContain("private remote");
  expect(h.log()).toContain(status.nextStep);
});

test("the post-return checkMemory throw preserves progress even with an unchanged policy version", async () => {
  const { cwd, stateDir, memoryDir } = fixture();
  const board = new Board(join(stateDir, "hub.db"));
  cleanup.push(() => board.close());
  const logs: string[] = [];
  const memory = createDaemonStartupMemory({
    opts: { cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, memorySync: async () => {
      writeFileSync(join(memoryDir, "profile.json"), "PRIVATE-BINDING");
      return { ok: false, pushed: false, entries: 3, failure: { cause: "refusal", category: "policy" },
        placementPublication: { outcome: "unknown", exported: 2, withheld: 1, policyCeiling: "last-positive-check-before-in-flight-push",
          refusal: { category: "policy", phase: "receipt" } } };
    } },
    board, config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, native: true } },
    startupCleanup: cleanup, activeRouting: () => loadRouting(cwd), stopping: false, controlWriteTelemetry: undefined,
    memorySyncPolicyVersion: () => "unchanged", memoryProblem: undefined, quietSyncError, log: line => logs.push(line),
  });
  await memory.syncNow();
  expect(memory.syncStop.signal.aborted).toBe(true);
  expect(memory.memorySyncState.outcome).toMatchObject({ state: "failed", cause: "binding", origin: "returned", phase: "receipt",
    progress: { mayHavePublished: true, entries: 3, exportedCount: 2, withheldCount: 1 } });
  const status = memorySyncView(memory.memorySyncState, "unavailable");
  expect(status.nextStep).toBe("ahub memory profile-check");
  expect(memorySyncView(memory.memorySyncState, "disabled")).toEqual({ state: "disabled" });
  expect(logs.join("\n")).toContain("some data may already have been published");
  assertRedacted(status, memorySyncLine(status), logs.join("\n"), ["PRIVATE-BINDING", memoryDir]);
});
