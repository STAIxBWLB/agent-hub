import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskKey } from "@staix/agent-mem";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import { openProfileMemory } from "../src/hub/memory-profile.ts";
import { promotionScreen } from "../src/hub/memory-policy.ts";
import { createMemorySettlement, publicSettlement, type SettlementStore, type SettlementSubject } from "../src/hub/memory-settlement.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { createMemorySyncPolicy } from "../src/hub/memory-sync-policy.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 } from "./helpers/until.ts";

function authoredRows(dir: string): Record<string, string> {
  return Object.fromEntries(["log", "local"].flatMap(folder => {
    const path = join(dir, folder);
    return existsSync(path) ? readdirSync(path).filter(name => name.endsWith(".jsonl")).map(name => [`${folder}/${name}`, readFileSync(join(path, name), "utf8")]) : [];
  }));
}

function subject(over: Partial<SettlementSubject> = {}): SettlementSubject {
  return { id: 7, created: 1700000000000, owner: "codex", reviewer: null, signals: [], state: "approved", ...over };
}

/** The real profile store over one home, bound to the fixture's synthetic project. */
function openStore(dir: string, home: string, project: string) {
  return openProfileMemory({ home, screen: promotionScreen(project, dir, () => loadRouting(dir), () => [], () => [],
    () => createMemorySyncPolicy({ home: join(home, "memory"), cwd: dir })) });
}

type Host = { dir: string; home: string; project: string; board: Board; bus: Bus };

/** One Tasks over the host's board and store; only the notice sink and the settle counter belong to the test. */
function mount(host: Host) {
  const opened = openStore(host.dir, host.home, host.project);
  const notices: string[] = [], counts = { settles: 0, checks: 0 };
  const settle = opened.store.settleWithOutcome.bind(opened.store);
  opened.store.settleWithOutcome = (...args) => { counts.settles += 1; return settle(...args); };
  const tasks = new Tasks({ board: host.board, bus: host.bus, cwd: host.dir, project: host.project, routing: () => loadRouting(host.dir),
    notify: line => notices.push(line), memoryCheck: () => { counts.checks += 1; opened.binding.assertCurrent(); },
    store: { store: opened.store, project: host.project, repo: host.project } });
  return { opened, tasks, notices, counts };
}

/** One approval-driven fixture: the store is real, only the notice sink and the settle wrapper are the test's. */
function stage(approval: "review" | "done without reviewer") {
  const dir = mkdtempSync(join(tmpdir(), "ahub-profile-settle-"));
  const host: Host = { dir, home: join(dir, "home"), project: "synthetic/profile-settle", board: new Board(join(dir, "hub.db")), bus: new Bus({ batchMs: 0 }) };
  let mounted = mount(host);
  const task = host.board.propose(USER, { title: "synthetic work ready for approval", class: "implement" });
  host.board.update(task.id, "codex", "accepted", { owner: "codex", reviewer: approval === "review" ? "claude" : null, state: "in_progress" });
  if (approval === "review") host.board.update(task.id, "codex", "done", { state: "in_review" }, "synthetic work complete");
  const key = taskKey(host.project, task);
  const note = () => mounted.opened.store.note({ op: "note", project: host.project, scope: "project", tier: "short", kind: "decision", peer: "codex", source: "hub",
    task: key, text: "synthetic decision remains short while unsettled", about: [`task:${key}`] });
  const approve = () => approval === "review" ? mounted.tasks.review("claude", task.id, "approved", "synthetic accepted work") : mounted.tasks.done("codex", task.id, "synthetic accepted work");
  /** A restart: the running Tasks and its store are closed and a fresh pair opens over the same home. */
  const reopen = () => { mounted.tasks.stopMemorySettlement(); mounted.opened.store.close(); mounted = mount(host); return mounted; };
  const close = () => { mounted.tasks.stopMemorySettlement(); mounted.opened.store.close(); host.bus.closeJournal(); host.board.close(); rmSync(dir, { recursive: true, force: true }); };
  const snapshot = () => mounted.tasks.memorySettlementSnapshot();
  return { dir, home: host.home, host, project: host.project, task, key, note, approve, reopen, close,
    get opened() { return mounted.opened; }, get notices() { return mounted.notices; }, get tasks() { return mounted.tasks; },
    get board() { return host.board; },
    counts: () => mounted.counts, snapshot, settled: () => snapshot().settled === 1 };
}

/** A second connection holding the store's mutation lock, which is what a settle waits out for its 3 s window. */
function lockStore(dir: string): Database {
  const lock = new Database(join(dir, "mutation-lock.db"), { create: true });
  lock.run("PRAGMA busy_timeout = 0");
  return lock;
}

for (const approval of ["review", "done without reviewer"] as const) {
  test(`${approval} approval preserves the board outcome but fences stale-profile settlement and promotion`, async () => {
    const h = stage(approval);
    try {
      const note = h.note();
      const before = authoredRows(h.opened.store.dir);
      expect(h.opened.store.get(note, h.project)?.tier).toBe("short");
      expect(h.opened.store.settled(h.key)).toBe(false);
      writeFileSync(join(h.opened.store.dir, "profile.json"), JSON.stringify({ schema: "agent-mem.profile/v1", kind: "generation", generation: "f".repeat(32) }));
      const result = await h.approve();
      expect(result.state).toBe("approved"); expect(h.board.get(h.task.id)?.state).toBe("approved");
      expect(h.counts().settles).toBe(0);
      expect(authoredRows(h.opened.store.dir)).toEqual(before);
      await untilExpectDeadlineTimeoutSleep10AsyncP1(() => h.snapshot().failed === 1, "the deferred settlement is reported failed", 4000);
      expect(h.counts().checks).toBeGreaterThan(0);
      expect(authoredRows(h.opened.store.dir)).toEqual(before);
      expect(h.opened.store.settled(h.key)).toBe(false);
      expect(h.opened.store.get(note, h.project)?.tier).toBe("short");
      expect(h.notices.some(line => line.includes("hub memory could not settle its notes"))).toBe(true);
    } finally { h.close(); }
  });
}

test("an approval under a held mutation lock is one board transition whose settlement lands once it clears", async () => {
  const h = stage("done without reviewer");
  const lock = lockStore(h.opened.store.dir);
  try {
    const note = h.note();
    lock.run("BEGIN IMMEDIATE");
    // The approval's own automatic finding note is still written synchronously, so it waits out the lock inside the
    // approval (#2371 reports that cost; this change covers settlement only). What this covers is the settlement half:
    // the request records it and returns, and the store's settle runs only afterwards.
    expect((await h.approve()).state).toBe("approved");
    expect(h.counts().settles).toBe(0);
    expect(h.board.get(h.task.id)?.state).toBe("approved");
    expect(h.snapshot()).toMatchObject({ pending: 1, settled: 0, failed: 0, unresolved: 0, dropped: 0 });
    expect(h.snapshot().entries[0]).toMatchObject({ key: h.key, id: h.task.id, state: "pending", attempts: 0 });
    expect(h.opened.store.settled(h.key)).toBe(false);
    // The attempt waits out the lock window, is kept as pending with its count, and reports nothing yet: the retry after
    // the release is what settles it, once.
    await untilExpectDeadlineTimeoutSleep10AsyncP1(() => (h.snapshot().entries[0]?.attempts ?? 0) === 1, "the attempt meets the held lock and is kept", 8000);
    expect(h.snapshot()).toMatchObject({ pending: 1, settled: 0, failed: 0, unresolved: 0 });
    expect(h.notices.some(line => line.includes("hub memory could not settle its notes"))).toBe(false);
    lock.run("ROLLBACK");
    await untilExpectDeadlineTimeoutSleep10AsyncP1(h.settled, "the settlement lands once the lock clears", 15000);
    expect(h.counts().settles).toBe(2);
    expect(h.opened.store.get(note, h.project)?.tier).toBe("long");
    expect(h.snapshot()).toMatchObject({ pending: 0, settled: 1, failed: 0, unresolved: 0, dropped: 0 });
    expect(h.notices.some(line => line.includes("hub memory could not settle its notes"))).toBe(false);
  } finally { lock.close(); h.close(); }
}, 20000);

test("a restart reconciles the note a fenced settlement left short, once and unrewritten", async () => {
  const h = stage("done without reviewer");
  try {
    const note = h.note();
    const text = h.opened.store.get(note, h.project)?.text;
    // The home carries no selector, so the fence latches on the one that appears; removing it restores the open state.
    const profile = join(h.opened.store.dir, "profile.json");
    expect(existsSync(profile)).toBe(false);
    writeFileSync(profile, JSON.stringify({ schema: "agent-mem.profile/v1", kind: "generation", generation: "f".repeat(32) }));
    expect((await h.approve()).state).toBe("approved");
    await untilExpectDeadlineTimeoutSleep10AsyncP1(() => h.snapshot().failed === 1, "the deferred settlement is reported failed", 4000);
    expect(h.opened.store.settled(h.key)).toBe(false);
    rmSync(profile);
    // A restart opens a fresh binding over the same home and repeats the discovery walk reconcileMemory always did. The
    // repair settles inside it, because a daemon must answer memory reads against a settled board from its first request.
    const again = h.reopen();
    expect(again.tasks.reconcileMemory()).toBe(1);
    // Once: the second walk finds the key settled and enqueues nothing.
    expect(again.tasks.reconcileMemory()).toBe(0);
    expect(again.opened.store.get(note, h.project)).toMatchObject({ tier: "long", text });
    expect(again.tasks.memorySettlementSnapshot()).toMatchObject({ pending: 0, settled: 1, failed: 0, unresolved: 0, dropped: 0 });
  } finally { h.close(); }
}, 15000);

function queue(ports: Partial<Parameters<typeof createMemorySettlement>[0]> = {}) {
  const settledKeys: string[] = [], notices: string[] = [];
  const store: SettlementStore = { settleWithOutcome: key => { settledKeys.push(key); return { status: "complete", promoted: 1 }; }, settlementStatus: () => ({ status: "none" }) };
  let clock = 0;
  const settlement = createMemorySettlement({ now: () => clock, store: () => store, fence: () => {}, task: () => subject(), key: () => "p#7@1700000000000",
    refused: () => false, actor: () => "hub", notify: line => notices.push(line), ...ports });
  /** Every synchronous wake the queue owns, so a bounded case proves it stops instead of idling forever. */
  const drain = () => { for (let pass = 0; pass < 8 && settlement.snapshot().pending > 0; pass++) { clock += 1000; settlement.drive(); } return settlement.snapshot(); };
  return { settlement, settledKeys, notices, store, drain };
}

test("one coalesced entry per task key settles the notes once", () => {
  const { settlement, settledKeys, notices } = queue();
  try {
    expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(true);
    expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(true);
    expect(settlement.snapshot()).toMatchObject({ pending: 1, settled: 0 });
    settlement.drive();
    expect(settledKeys).toEqual(["p#7@1700000000000"]);
    expect(settlement.snapshot()).toMatchObject({ pending: 0, settled: 1, failed: 0, unresolved: 0, dropped: 0 });
    expect(notices).toEqual([]);
  } finally { settlement.stop(); }
});

test("a fence that keeps refusing ends failed after three bounded attempts", () => {
  const { settlement, settledKeys, notices, drain } = queue({ fence: () => { throw new Error("hub memory profile is stale"); } });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    expect(drain()).toMatchObject({ pending: 0, settled: 0, failed: 1, unresolved: 0 });
    expect(drain().entries[0]?.attempts).toBe(3);
    expect(settledKeys).toEqual([]);
    expect(notices).toEqual(["task #7: hub memory could not settle its notes (hub memory profile is stale)"]);
  } finally { settlement.stop(); }
});

test("a settle the store proves was not written retries three times then fails and can be enqueued again", () => {
  let calls = 0;
  const { settlement, notices, drain } = queue({ store: () => ({ settleWithOutcome: () => { calls += 1; return { status: "not-written", stage: "primary-append" }; }, settlementStatus: () => ({ status: "none" }) }) });
  try {
    expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(true);
    expect(drain()).toMatchObject({ pending: 0, settled: 0, failed: 1, unresolved: 0 });
    expect(calls).toBe(3);
    expect(notices).toEqual(["task #7: hub memory could not settle its notes (settlement not written at primary-append)"]);
    expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(true);
  } finally { settlement.stop(); }
});

test("an unresolved settle whose durable status is not complete is unresolved at once and never replayed", () => {
  let calls = 0;
  for (const status of [{ status: "none" }, { status: "unresolved", reason: "transition" }] as const) {
    calls = 0;
    const { settlement, notices, drain } = queue({ store: () => ({ settleWithOutcome: () => { calls += 1; return { status: "unresolved", stage: "overlay-append" }; }, settlementStatus: () => (calls === 0 ? { status: "none" } : status) }) });
    try {
      expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(true);
      expect(drain()).toMatchObject({ pending: 0, settled: 0, failed: 0, unresolved: 1 });
      expect(calls).toBe(1); // a partial overlay append is never counted settled and never retried
      expect(notices).toEqual(["task #7: hub memory could not settle its notes (settlement unresolved at overlay-append)"]);
      expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(false);
    } finally { settlement.stop(); }
  }
});

test("a key the store already holds unresolved is never settled, also after a restart or an eviction (durable no-replay)", () => {
  let calls = 0;
  const { settlement, notices, drain } = queue({ store: () => ({ settleWithOutcome: () => { calls += 1; return { status: "complete", promoted: 1 }; }, settlementStatus: () => ({ status: "unresolved", reason: "promotion" }) }) });
  try {
    expect(settlement.enqueue({ id: 7, key: "p#7@1700000000000" })).toBe(true);
    expect(drain()).toMatchObject({ pending: 0, settled: 0, failed: 0, unresolved: 1 });
    expect(calls).toBe(0);
    expect(notices).toEqual(["task #7: hub memory could not settle its notes (settlement unresolved (promotion) before this attempt)"]);
  } finally { settlement.stop(); }
});

test("a key the store already holds complete counts as settled without a second write, and an unreadable status is retried, never replayed", () => {
  let calls = 0, mode: "complete" | "throws" = "complete";
  const { settlement, drain } = queue({ store: () => ({ settleWithOutcome: () => { calls += 1; return { status: "complete", promoted: 1 }; }, settlementStatus: () => { if (mode === "throws") throw new Error("status unreadable"); return { status: "complete" }; } }) });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" }); drain();
    expect(settlement.snapshot()).toMatchObject({ settled: 1, pending: 0 }); expect(calls).toBe(0);
    mode = "throws"; settlement.enqueue({ id: 8, key: "p#8@1700000000000" });
  } finally { settlement.stop(); }
  const unreadable = queue({ store: () => ({ settleWithOutcome: () => { calls += 1; return { status: "complete", promoted: 1 }; }, settlementStatus: () => { throw new Error("status unreadable"); } }) });
  try {
    unreadable.settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    expect(unreadable.drain()).toMatchObject({ pending: 0, settled: 0, failed: 1 });
    expect(calls).toBe(0);
  } finally { unreadable.settlement.stop(); }
});

test("the public view carries counts and task states only, never a key or error text", () => {
  const { settlement } = queue({ store: () => ({ settleWithOutcome: () => ({ status: "unresolved", stage: "overlay-append" }), settlementStatus: () => ({ status: "unresolved", reason: "transition" }) }) });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" }); settlement.drive();
    const view = publicSettlement(settlement.snapshot());
    expect(view).toMatchObject({ unresolved: 1, tasks: [{ task: 7, state: "unresolved" }] });
    expect(JSON.stringify(view)).not.toContain("p#7");
    expect(JSON.stringify(view)).not.toContain("overlay-append");
  } finally { settlement.stop(); }
});

test("an unresolved settle that the store then reports complete counts as settled", () => {
  const { settlement, notices } = queue({ store: () => ({ settleWithOutcome: () => ({ status: "unresolved", stage: "promotion" }), settlementStatus: () => ({ status: "complete" }) }) });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    settlement.drive();
    expect(settlement.snapshot()).toMatchObject({ settled: 1, failed: 0, unresolved: 0 });
    expect(notices).toEqual([]);
  } finally { settlement.stop(); }
});

test("a drive never retries an entry that is waiting out its backoff", () => {
  let calls: string[] = [];
  const keys = new Map([[7, "p#7@1700000000000"], [8, "p#8@1700000000000"]]);
  const store: SettlementStore = { settleWithOutcome: key => { calls.push(key); return key.startsWith("p#7") ? { status: "not-written", stage: "primary-append" } : { status: "complete", promoted: 0 }; }, settlementStatus: () => ({ status: "none" }) };
  const { settlement } = queue({ store: () => store, task: id => subject({ id }), key: task => keys.get(task.id)! });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    settlement.drive(); // first attempt on #7 fails and waits out its backoff
    settlement.enqueue({ id: 8, key: "p#8@1700000000000" });
    calls = [];
    settlement.drive(); // the startup walk brings only the fresh entry forward
    expect(calls).toEqual(["p#8@1700000000000"]);
    expect(settlement.snapshot().entries.find(entry => entry.id === 7)).toMatchObject({ state: "pending", attempts: 1 });
  } finally { settlement.stop(); }
});

test("a drive by key attempts that key even when an earlier entry's backoff has run out", () => {
  let calls: string[] = [];
  let clock = 1_000;
  const keys = new Map([[7, "p#7@1700000000000"], [8, "p#8@1700000000000"]]);
  const store: SettlementStore = { settleWithOutcome: key => { calls.push(key); return key.startsWith("p#7") ? { status: "not-written", stage: "primary-append" } : { status: "complete", promoted: 0 }; }, settlementStatus: () => ({ status: "none" }) };
  const { settlement } = queue({ store: () => store, task: id => subject({ id }), key: task => keys.get(task.id)!, now: () => clock });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    settlement.drive();
    settlement.enqueue({ id: 8, key: "p#8@1700000000000" });
    clock += 10_000; // #7's backoff has run out, so an unkeyed drive would retry it first
    calls = [];
    settlement.drive("p#8@1700000000000");
    expect(calls).toEqual(["p#8@1700000000000"]);
    expect(settlement.snapshot().entries.find(entry => entry.id === 7)).toMatchObject({ state: "pending", attempts: 1 });
  } finally { settlement.stop(); }
});

test("a host that goes away mid-attempt drops or fails the record without throwing out of the timer", () => {
  // Exactly what bun:sqlite answers once a shard closes its board under a scheduled record, and what a stopped bus
  // answers when the unresolved notice tries to leave.
  const closed = () => { throw new RangeError("Cannot use a closed database"); };
  const unreadable = queue({ task: closed }), carrierGone = queue({ fence: closed, notify: closed });
  try {
    unreadable.settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    expect(() => unreadable.settlement.drive()).not.toThrow();
    expect(unreadable.settledKeys).toEqual([]);
    expect(unreadable.settlement.snapshot()).toMatchObject({ pending: 0, dropped: 1, failed: 0, unresolved: 0 });

    carrierGone.settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    expect(() => carrierGone.drain()).not.toThrow();
    expect(carrierGone.settledKeys).toEqual([]);
    expect(carrierGone.settlement.snapshot()).toMatchObject({ pending: 0, dropped: 0, failed: 1 });
    expect(carrierGone.notices).toEqual([]);
  } finally { unreadable.settlement.stop(); carrierGone.settlement.stop(); }
});

test("a record whose eligibility was revoked is dropped without touching the store", () => {
  const { settlement, settledKeys, notices } = queue({ task: () => subject({ state: "changes_requested" }) });
  try {
    settlement.enqueue({ id: 7, key: "p#7@1700000000000" });
    settlement.drive();
    expect(settledKeys).toEqual([]);
    expect(settlement.snapshot()).toMatchObject({ pending: 0, dropped: 1 });
    expect(notices).toEqual([]);
  } finally { settlement.stop(); }
});

test("a held settlement starts no timer until the response is written, then runs once", async () => {
  const h = stage("done without reviewer");
  try {
    h.note();
    const release = h.tasks.holdMemorySettlement();
    expect((await h.approve()).state).toBe("approved");
    // Longer than the quiet window: only the release, never the elapsed time, may start the attempt.
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(h.counts().settles).toBe(0);
    expect(h.snapshot()).toMatchObject({ pending: 1, settled: 0 });
    release();
    await untilExpectDeadlineTimeoutSleep10AsyncP1(h.settled, "the settlement runs after the release", 4000);
    expect(h.counts().settles).toBe(1);
  } finally { h.close(); }
}, 15000);

test("an approval slowed by a held store lock answers before settlement starts", async () => {
  const h = stage("done without reviewer");
  const lock = lockStore(h.opened.store.dir);
  try {
    h.note();
    lock.run("BEGIN IMMEDIATE");
    const release = h.tasks.holdMemorySettlement();
    const started = Date.now();
    const result = await h.approve();
    // The approval's work (the lock wait for its own note included) can outlast the quiet window; settlement had not started.
    expect(Date.now() - started).toBeGreaterThan(250);
    expect(result.state).toBe("approved");
    expect(h.counts().settles).toBe(0);
    release();
    lock.run("ROLLBACK");
    await untilExpectDeadlineTimeoutSleep10AsyncP1(h.settled, "settles once the reply is out and the lock clears", 15000);
  } finally { lock.close(); h.close(); }
}, 25000);

test("an unresolved settlement stays visible across restarts and is never replayed or counted settled", async () => {
  const h = stage("done without reviewer");
  try {
    h.note();
    const profile = join(h.opened.store.dir, "profile.json");
    writeFileSync(profile, JSON.stringify({ schema: "agent-mem.profile/v1", kind: "generation", generation: "f".repeat(32) }));
    await h.approve();
    await untilExpectDeadlineTimeoutSleep10AsyncP1(() => h.snapshot().failed === 1, "the fenced settlement is reported failed", 4000);
    rmSync(profile);
    for (let restart = 0; restart < 2; restart++) {
      const again = h.reopen();
      const store = again.opened.store;
      store.unresolvedSettlementKeys = () => ({ keys: [h.key] });
      expect(again.tasks.reconcileMemory()).toBe(0);
      expect(again.counts.settles).toBe(0);
      expect(again.tasks.memorySettlementSnapshot()).toMatchObject({ pending: 0, settled: 0, unresolved: 1 });
      expect(again.tasks.memorySettlementSnapshot().entries[0]).toMatchObject({ key: h.key, state: "unresolved" });
      expect(again.tasks.reconcileMemory()).toBe(0);
      expect(again.counts.settles).toBe(0);
    }
  } finally { h.close(); }
}, 20000);

test("failed and unresolved entries are bounded without losing the unresolved count", () => {
  const { settlement } = queue();
  try {
    for (let id = 1; id <= 100; id++) settlement.adopt({ id, key: `p#${id}@1` });
    const snapshot = settlement.snapshot();
    expect(snapshot.entries.length).toBeLessThanOrEqual(64);
    expect(snapshot.unresolved).toBe(100);
  } finally { settlement.stop(); }
});
