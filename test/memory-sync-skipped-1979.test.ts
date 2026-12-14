import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath, syncMemory, type SyncResult } from "@staix/agent-mem";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { effectiveMemorySyncIntervalMin } from "../src/hub/memory-sync-state.ts";
import { memorySyncLine } from "../src/cli/status-lines.ts";

const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-sync-skipped-1979-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), memoryDir = join(root, "memory"), stateDir = join(cwd, "state"), home = join(root, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(memoryDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const prior = { HOME: process.env.HOME, AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  process.env.HOME = home;
  process.env.AMEM_HOME = memoryDir;
  process.env.AGENTHUB_HOME = join(root, "parent");
  cleanup.push(() => {
    for (const key of ["HOME", "AMEM_HOME", "AGENTHUB_HOME"] as const) {
      if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key];
    }
  });
  return { cwd, stateDir };
}

async function start(f: ReturnType<typeof fixture>, results: SyncResult[], syncIntervalMin?: number, manualSync = true) {
  let syncNow: (() => Promise<void>) | undefined;
  const options: Array<Parameters<typeof syncMemory>[1]> = [];
  const config = { ...DEFAULT_CONFIG, batch_ms: 0, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true,
      ...(syncIntervalMin === undefined ? {} : { sync_interval_min: syncIntervalMin }) } };
  const daemon = await startDaemon({
    cwd: f.cwd, stateDir: f.stateDir, projectId: "p-sync-skipped-1979", instanceId: "i-sync-skipped-1979",
    controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    memorySync: async (_memory, syncOptions) => {
      options.push(syncOptions);
      const result = results.shift();
      if (!result) throw new Error("test sync result exhausted");
      return result;
    },
    ...(manualSync ? { memorySyncTrigger: (run: () => Promise<void>) => { syncNow = run; } } : {}),
    config,
  });
  cleanup.push(() => daemon.stop());
  const person = await ControlClient.connect(f.stateDir, { role: "console" });
  cleanup.push(() => person.close());
  return {
    config,
    options,
    syncNow: async () => { if (!syncNow) throw new Error("sync trigger not bound"); await syncNow(); },
    status: async () => {
      const reply = await person.request({ t: "status" });
      expect(reply.t).toBe("status");
      return reply.status.memoryProfile.sync;
    },
  };
}

test("an omitted sync interval uses the 10-minute recent-success window", async () => {
  const f = fixture();
  const h = await start(f, [{ ok: true, pushed: true, entries: 1 }]);
  expect(Object.hasOwn(h.config.memory, "sync_interval_min")).toBe(false);
  await h.syncNow();
  expect(h.options[0]?.ifRecentOkWithinMs).toBe(600_000);
});

test("a configured sync interval supplies the recent-success window in milliseconds", async () => {
  const f = fixture();
  const h = await start(f, [{ ok: true, pushed: true, entries: 1 }], 7);
  await h.syncNow();
  expect(h.options[0]?.ifRecentOkWithinMs).toBe(7 * 60_000);
});

test("zero keeps memory sync disabled and schedules no periodic pass", async () => {
  const f = fixture();
  expect(effectiveMemorySyncIntervalMin(0)).toBe(0);
  const h = await start(f, [], 0, false);
  expect(await h.status()).toEqual({ state: "disabled" });
  await Bun.sleep(5_100);
  expect(h.options).toHaveLength(0);
}, 10_000);

test("skipped periodic syncs preserve the prior result and are visible without failure noise (#1979)", async () => {
  const f = fixture();
  const h = await start(f, [
    { ok: false, pushed: false, entries: 0, error: "push failed: synthetic transport detail" },
    { ok: true, pushed: false, entries: 0, skipped: "busy" },
    { ok: true, pushed: true, entries: 4 },
    { ok: true, pushed: false, entries: 0, skipped: "busy" },
    { ok: true, pushed: false, entries: 0, skipped: "recent-success" },
    { ok: false, pushed: false, entries: 0, error: "push failed: control failure" },
    { ok: true, pushed: true, entries: 2 },
  ], 10);

  await h.syncNow();
  const failed = await h.status();
  expect(failed).toMatchObject({ state: "failed", cause: "transport" });
  await h.syncNow();
  const busyAfterFailure = await h.status();
  expect(busyAfterFailure).toMatchObject({ state: "failed", cause: "transport", at: failed.at,
    lastAttempt: { state: "skipped", reason: "busy" } });
  expect(memorySyncLine(busyAfterFailure)).toContain("skipped (busy)");
  expect(memorySyncLine(busyAfterFailure)).toContain("previous failed (transport)");

  await h.syncNow();
  const succeeded = await h.status();
  expect(succeeded.state).toBe("ok");
  const lastSuccessAt = succeeded.at;
  await h.syncNow();
  const busyAfterSuccess = await h.status();
  expect(busyAfterSuccess).toMatchObject({ state: "ok", at: lastSuccessAt,
    lastAttempt: { state: "skipped", reason: "busy" } });
  expect(memorySyncLine(busyAfterSuccess)).toContain("skipped (busy)");
  expect(memorySyncLine(busyAfterSuccess)).toContain("previous ok");

  await h.syncNow();
  const recentSuccess = await h.status();
  expect(recentSuccess).toMatchObject({ state: "ok", at: lastSuccessAt,
    lastAttempt: { state: "skipped", reason: "recent-success" } });
  expect(memorySyncLine(recentSuccess)).toContain("skipped (recent-success)");

  await h.syncNow();
  expect((await h.status()).state).toBe("failed");
  await h.syncNow();
  const controlSuccess = await h.status();
  expect(controlSuccess.state).toBe("ok");
  expect(controlSuccess).not.toHaveProperty("lastAttempt");

  expect(h.options).toHaveLength(7);
  for (const options of h.options) expect(options?.ifRecentOkWithinMs).toBe(600_000);
  const log = readFileSync(join(f.stateDir, "hub.log"), "utf8");
  expect(log.match(/hub memory sync skipped: busy/g)).toHaveLength(2);
  expect(log.match(/hub memory sync skipped: recent-success/g)).toHaveLength(1);
  expect(log).not.toContain("hub memory sync failed: unknown");
});

test("legacy lock-error text remains an unknown failure without exposing the text", async () => {
  const f = fixture();
  const lockErrors = [
    "another sync is running on this machine",
    "another shard sync is running or its owner is unknown",
    "user shard: another source mutation is running",
  ];
  const h = await start(f, [
    { ok: true, pushed: true, entries: 1 },
    ...lockErrors.map(error => ({ ok: false as const, pushed: false, entries: 0, error })),
  ], 10);
  await h.syncNow();
  const success = await h.status();
  expect(success.state).toBe("ok");
  for (const error of lockErrors) {
    await h.syncNow();
    const status = await h.status();
    expect(status).toMatchObject({ state: "failed", cause: "unknown" });
    expect(status).not.toHaveProperty("lastAttempt");
    expect(JSON.stringify(status)).not.toContain(error);
    expect(memorySyncLine(status)).not.toContain(error);
  }
  const log = readFileSync(join(f.stateDir, "hub.log"), "utf8");
  for (const error of lockErrors) expect(log).not.toContain(error);
});
