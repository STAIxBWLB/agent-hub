import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { realPath, type SyncResult } from "@staix/agent-mem";
import { hubMemoryRow } from "../src/cli/doctor-memory-profile.ts";
import { memoryCommand } from "../src/cli/memory.ts";
import { memorySyncLine } from "../src/cli/status-lines.ts";
import { Board } from "../src/hub/board.ts";
import { ControlClient, stateDirFor } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, quietSyncError, startDaemon } from "../src/hub/daemon.ts";
import { createDaemonStartupMemory } from "../src/hub/daemon-startup-memory.ts";
import { memorySyncView } from "../src/hub/memory-sync-state.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { gitProject } from "./fakes/git-project.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const config = { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true } };
const success: SyncResult = { ok: true, pushed: false, entries: 0 };
const failure = (failure: NonNullable<SyncResult["failure"]>): SyncResult => ({ ...success, ok: false, failure });
const lock = failure({ cause: "refusal", category: "lock" });
const interval = 600_000, day = 86_400_000;

function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-backoff-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  for (const key of ["HOME", "AMEM_HOME", "AGENTHUB_HOME"] as const) {
    const previous = process.env[key];
    process.env[key] = join(root, key);
    mkdirSync(process.env[key]!, { mode: 0o700 });
    cleanup.push(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const cwd = join(root, "project");
  mkdirSync(cwd);
  return { cwd, root };
}

function automatic() {
  const { cwd, root } = fixture();
  const board = new Board(join(root, "hub.db"));
  cleanup.push(() => board.close());
  const logs: string[] = [];
  let version = 0, calls = 0, result = success;
  const memory = createDaemonStartupMemory({
    opts: { cwd, stateDir: root, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, memorySync: async () => { calls++; return result; } },
    config, board, startupCleanup: cleanup, activeRouting: () => loadRouting(cwd), stopping: false, controlWriteTelemetry: undefined,
    memorySyncPolicyVersion: () => "PRIVATE-POLICY-" + version, memoryProblem: undefined, quietSyncError, log: line => logs.push(line),
  });
  return {
    memory, logs, calls: () => calls, changePolicy: () => version++,
    view: () => memorySyncView(memory.memorySyncState, "enabled"),
    tick: (at: number, next: SyncResult) => { setSystemTime(at); result = next; return memory.syncIfDue(); },
  };
}

test("person-only failures stop later ticks without changing the receipt or log until policy changes", async () => {
  const h = automatic();
  let now = Date.now();
  for (const result of [failure({ cause: "bound" }), failure({ cause: "checkpoint-refused" }), failure({ cause: "checkpoint-pending" }),
    failure({ cause: "writer-renewal" }), failure({ cause: "refusal", category: "policy" }),
    { ...success, ok: false, error: "the configured privacy policy declines 1 long-term entry (private); fix the entry or the policy, then sync again" }]) {
    const before = h.calls();
    await h.tick(now, result);
    expect(h.calls()).toBe(before + 1);
    expect(h.view()).toMatchObject({ state: "failed", blocked: true });
    expect(h.view().nextStep).toBeTruthy();
    expect(JSON.stringify(h.view())).not.toContain("PRIVATE-POLICY");
    const receipt = h.memory.memorySyncState, logged = [...h.logs];
    for (const advance of [interval, day, 7 * day]) await h.tick(now += advance, success);
    expect(h.calls()).toBe(before + 1);
    expect(h.logs).toEqual(logged);
    expect(h.memory.memorySyncState).toBe(receipt);
    h.changePolicy();
    expect(h.view().blocked).toBeUndefined();
  }
  await h.tick(now, success);
  expect(h.view().state).toBe("ok");
});

test("transient retries double from completion, cap at one day and reset on success or policy change", async () => {
  const h = automatic();
  let now = Date.now();
  for (const delay of [1, 2, 4, 8, 16, 32, 64, 128, 144, 144]) {
    await h.tick(now, lock);
    const calls = h.calls();
    now += delay * interval;
    expect(h.view()).toMatchObject({ cause: "lock", retryAt: now });
    expect(h.view().blocked).toBeUndefined();
    await h.tick(now - 1, success);
    expect(h.calls()).toBe(calls);
  }
  await h.tick(now, success);
  expect(h.view().state).toBe("ok");
  expect(h.view().retryAt).toBeUndefined();
  for (const cause of ["remote", "unavailable", "unknown-outcome", "stopped"] as const) {
    await h.tick(now, failure({ cause }));
    expect(h.view().retryAt).toBe(now + interval);
    h.changePolicy();
    expect(h.view().retryAt).toBeUndefined();
  }
});

test("busy skips consume a due deadline without resetting the next failure delay", async () => {
  const h = automatic(), now = Date.now();
  await h.tick(now, lock);
  await h.tick(now + interval, { ...success, skipped: "busy" });
  expect(h.view().retryAt).toBeUndefined();
  expect(h.view().lastAttempt?.reason).toBe("busy");
  await h.tick(now + 2 * interval, lock);
  expect(h.view().retryAt).toBe(now + 4 * interval);
});

test("the project console clears backoff on successful manual sync only and preserves automatic history", async () => {
  const { cwd, root } = fixture();
  gitProject(cwd);
  const remote = join(root, "private.git");
  writeFileSync(join(process.env.AMEM_HOME!, "amem.config.json"), JSON.stringify({ privateRemotes: [remote] }), { mode: 0o600 });
  const stateDir = stateDirFor(cwd);
  mkdirSync(stateDir, { recursive: true });
  let run!: () => void, calls = 0, result = failure({ cause: "checkpoint-refused" });
  const original = globalThis.setInterval;
  // Exercise the same timer as the running daemon, including replacements after a failure.
  globalThis.setInterval = ((handler: Parameters<typeof setInterval>[0], ms?: number, ...args: unknown[]) => {
    if (ms === 7 * 60_000 && typeof handler === "function") run = () => Reflect.apply(handler, undefined, args);
    return Reflect.apply(original, globalThis, [handler, ms, ...args]);
  }) as typeof setInterval;
  cleanup.push(() => { globalThis.setInterval = original; });
  const daemon = await startDaemon({ cwd, stateDir, config: { ...config, memory: { ...config.memory, sync_interval_min: 7 } },
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0, memorySync: async () => { calls++; return result; } });
  cleanup.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" });
  cleanup.push(() => client.close());
  const status = async () => (await client.request({ t: "status" })).status.memoryProfile.sync;
  run();
  expect(await status()).toMatchObject({ blocked: true, cause: "checkpoint-refused" });
  const dashboard = await client.request({ t: "ui_snapshot", after: 0, view: "memory" });
  expect(dashboard.memorySync).toMatchObject({ blocked: true, cause: "checkpoint-refused" });
  run();
  expect(calls).toBe(1);
  await client.request({ t: "task", op: "memory_sync_succeeded", args: { homeHash: "wrong" } });
  expect((await status()).blocked).toBe(true);
  const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "worker" });
  cleanup.push(() => peer.close());
  const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "worker" });
  cleanup.push(() => tools.close());
  const homeHash = createHash("sha256").update(process.env.AMEM_HOME!).digest("hex");
  const refused = await tools.request({ t: "task", op: "memory_sync_succeeded", args: { homeHash } });
  expect(refused.ok).toBe(false);
  expect((await status()).blocked).toBe(true);
  const sync = (...flags: string[]) => memoryCommand(["sync", "--remote", remote, ...flags], cwd, { person: true });
  await expect(sync()).rejects.toThrow();
  expect((await status()).blocked).toBe(true);
  expect(Bun.spawnSync(["git", "init", "-q", "--bare", remote]).exitCode).toBe(0);
  expect(JSON.parse(await sync("--json")).ok).toBe(true);
  expect(await status()).toMatchObject({ state: "failed", cause: "checkpoint-refused" });
  expect((await status()).blocked).toBeUndefined();
  result = lock;
  run();
  expect(calls).toBe(2);
  const deadline = (await status()).retryAt;
  expect(deadline).toBeGreaterThan(Date.now());
  const skipped = await memoryCommand(["sync", "--json"], cwd, { person: true, sync: { ifRecentOkWithinMs: interval } });
  expect(JSON.parse(skipped)).toMatchObject({ ok: true, skipped: "recent-success" });
  expect((await status()).retryAt).toBe(deadline);
  expect(await sync()).toContain("synced");
  expect((await status()).retryAt).toBeUndefined();
  result = success;
  run();
  expect((await status()).state).toBe("ok");
  expect(calls).toBe(3);
}, 20_000);

test("status, doctor and dashboard show the pause with closed guidance and render the retry time", () => {
  const html = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
  const start = html.indexOf("function memorySyncLine(sync) {");
  const render = runInNewContext("const time = at => new Date(at).toISOString(); " + html.slice(start, html.indexOf("function renderMemory(", start)) + "memorySyncLine") as (sync: unknown) => string;
  const blocked = { state: "failed", cause: "declined", blocked: true as const, nextStep: "PRIVATE" };
  const delayed = { state: "failed", cause: "lock", retryAt: Date.now() + interval };
  for (const show of [memorySyncLine, render, (sync: unknown) => hubMemoryRow({ profile: "legacy", sync })?.detail ?? ""]) {
    expect(show(blocked)).toContain("blocked");
    expect(show(blocked)).toContain("ahub memory declined");
    expect(show(blocked)).not.toContain("PRIVATE");
    expect(show(delayed)).toContain(new Date(delayed.retryAt).toISOString());
  }
});
