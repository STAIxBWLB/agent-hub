import { afterEach, expect, spyOn, test } from "bun:test";
import { MemoryStore, taskKey } from "@staix/agent-mem";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { USER } from "../src/hub/envelope.ts";
import { memoryProjectFor } from "../src/hub/memory-profile.ts";
import { realPath } from "../src/hub/project.ts";
import { reconcileMemoryBatches, startupReconciliation } from "../src/hub/reconcile-memory-batches.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

function fixture(count: number) {
  const root = realPath(mkdtempSync(join(tmpdir(), "hub-reconcile-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "repo"), stateDir = join(cwd, "state");
  mkdirSync(stateDir, { recursive: true });
  for (const key of ["AGENTHUB_HOME", "AMEM_HOME"]) {
    const old = process.env[key];
    process.env[key] = join(root, key);
    cleanup.push(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const project = memoryProjectFor(cwd), board = new Board(join(stateDir, "hub.db"));
  const rows = Array.from({ length: count }, () => {
    const t = board.propose(USER, { class: "implement", title: "synthetic pending note" });
    board.update(t.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
    return board.update(t.id, "codex", "done", { state: "approved" });
  });
  return { root, cwd, stateDir, project, board, rows, keys: rows.map(row => taskKey(project, row)) };
}

for (const indexed of [true, false]) {
  test(`#2584 rechecks approval, incarnation, privacy and settlement after yielding (index ${indexed})`, async () => {
    const { cwd, board, project, rows, keys } = fixture(24);
    cleanup.push(() => board.close());
    const seen: string[] = [], settled = new Set<string>();
    const read = board.get.bind(board);
    let changed = false;
    const replacements = spyOn(board, "get").mockImplementation(id => {
      const row = read(id);
      return changed && row && id === rows[21]!.id ? { ...row, created: row.created + 1 } : row;
    });
    cleanup.push(() => replacements.mockRestore());
    const store = {
      unsettledTaskKeys() { if (!indexed) throw Error("index unavailable"); return { keys }; },
      hasTask: () => true,
      settled: (key: string) => settled.has(key),
      settle(key: string) {
        seen.push(key);
        settled.add(key);
        if (seen.length === 1) queueMicrotask(() => {
          changed = true;
          board.update(rows[20]!.id, USER, "changes_requested", { state: "changes_requested" }, undefined, {}, rows[20]!.history.length);
          board.update(rows[22]!.id, USER, "private", { signals: ["pii_path"] });
          // Another approval has already written this settlement.
          settled.add(keys[23]!);
        });
        return 1;
      },
    } as unknown as MemoryStore;
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd, project,
      routing: () => loadRouting(cwd), notify: () => {}, store: { store, project, repo: project } });
    expect(await tasks.reconcileMemoryInBatches({ signal: new AbortController().signal })).toBe(20);
    expect(seen.sort()).toEqual(keys.slice(0, 20).sort());
  });
}

test("#2584 a slow startup pass answers hello and status, stops at shutdown and finishes before the next sync", async () => {
  const { cwd, stateDir, board, keys } = fixture(96);
  board.close();
  const seen: string[] = [], published: number[] = [];
  let first!: () => void;
  const began = new Promise<void>(resolve => { first = resolve; });
  const spies = [
    spyOn(MemoryStore.prototype, "unsettledTaskKeys").mockImplementation(() => ({ keys: keys.filter(k => !seen.includes(k)) })),
    spyOn(MemoryStore.prototype, "hasTask").mockReturnValue(true),
    spyOn(MemoryStore.prototype, "settled").mockImplementation(key => seen.includes(key)),
    spyOn(MemoryStore.prototype, "settle").mockImplementation(key => {
      Bun.sleepSync(4); // Simulate one synchronous library call.
      seen.push(key);
      first();
      return 1;
    }),
  ];
  cleanup.push(() => { for (const spy of spies) spy.mockRestore(); });
  let sync!: () => Promise<void>;
  async function start() {
    const daemon = await startDaemon({ cwd, stateDir, projectId: "p-batches",
      config: { ...DEFAULT_CONFIG, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
        memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 10 } },
      controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
      memorySyncTrigger: run => { sync = run; },
      memorySync: async () => { published.push(seen.length); return { ok: true, pushed: false, entries: 0 }; },
    });
    cleanup.push(() => daemon.stop());
    return daemon;
  }
  const daemon = await start();
  expect(seen.length).toBeLessThan(keys.length);
  await began;
  const client = await ControlClient.connect(stateDir, { role: "console" });
  try { expect(await client.request({ t: "status" })).toMatchObject({ t: "status" }); }
  finally { client.close(); }
  const interrupted = seen.length;
  expect(interrupted).toBeGreaterThan(0);
  expect(interrupted).toBeLessThan(keys.length);
  const pending = sync();
  await daemon.stop();
  await pending;
  expect(seen).toHaveLength(interrupted);
  expect(published).toEqual([]);
  await start();
  await sync();
  expect(published).toEqual([keys.length]);
  expect(seen.sort()).toEqual([...keys].sort());
}, 20_000);

test("#2584 both the count and elapsed limits yield before another step", async () => {
  for (const slow of [false, true]) {
    const stop = new AbortController();
    let steps = 0;
    function* work() {
      for (let i = 0; i < 10; i++) {
        steps++;
        if (i === 0) {
          if (slow) Bun.sleepSync(12);
          queueMicrotask(() => stop.abort());
        }
        yield true;
      }
    }
    const done = reconcileMemoryBatches(work(), stop.signal);
    expect(steps).toBe(0);
    expect(await done).toBe(steps);
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThanOrEqual(slow ? 1 : 4);
  }
});

test("#2584 a reload cannot start the first sync early and a failed recovery is reported once", async () => {
  const events: string[] = [];
  const recovery = startupReconciliation({
    rescheduleMemorySync: first => { events.push(first ? "first" : "reload"); },
    syncNow: async () => { events.push("sync"); },
  }, line => events.push(line));
  recovery.start({ reconcileMemoryInBatches: async () => { throw Error("unreadable board"); } });
  recovery.reschedule(false);
  const sync = recovery.syncNow();
  expect(events).toEqual([]);
  await sync;
  expect(events).toEqual(["hub memory reconciliation failed: unreadable board", "first", "sync"]);
  recovery.reschedule(false);
  expect(events.at(-1)).toBe("reload");
  recovery.stop();
});
