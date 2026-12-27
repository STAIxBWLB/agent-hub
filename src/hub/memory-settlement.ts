// #2371: settling a task's notes is the store's slowest mutation (it can wait out the 3 s lock window), so an approval
// only records the intent here and returns. One coalesced entry per task key is driven after the approval response has
// gone out: one attempt per wake, three bounded attempts with widening backoff, then `failed` (the fence refused) or
// `unresolved` (the store could not prove what landed). Records are dropped when eligibility is revoked, and
// `unresolved` is never replayed by this queue.
//
// ponytail: settlement stays in this process, and `store.settle` blocks the thread for up to its 3 s mutation-lock
// window when another writer holds it. The quiet period only keeps that wait off an approval that is still being
// written; a held lock can still stall other requests for one window per attempt. Upgrade path: run `settle` in a
// worker thread over the same supported API so no attempt ever occupies the daemon's loop.
import type { MemoryStore, TaskSettlementOutcome } from "@staix/agent-mem";
import type { Task } from "./board-types.ts";
import type { PeerId } from "./envelope.ts";

const SETTLEMENT_ATTEMPTS = 3;
const BACKOFF_MS = [100, 400];
/**
 * Long enough for the approval's own response and automatic note to be written before an attempt can take the store's
 * lock window. Settlement is background work, so the delay costs nothing but keeps the first attempt off that tail.
 */
const QUIET_MS = 250;
/**
 * ponytail: these values are fixed in code and not settings (docs/agent-notes/daemon.md settings rule). They bound a
 * background retry of one store call, they are not an operator policy, and a tunable here could only widen the window in
 * which a held lock stalls the daemon. Ceiling: no per-store tuning. Upgrade path: an `OPERATIONAL_NUMBERS` row.
 * Failed and unresolved entries are bounded at TERMINAL_MAX so a store that keeps failing cannot grow the map.
 */
const TERMINAL_MAX = 64;
/** The startup sweep of unresolved keys reads at most this many (TERMINAL_MAX squared), however long the store's list is. */
export const SWEEP_MAX = TERMINAL_MAX * TERMINAL_MAX;

/** What a status reader may see of the queue: counts and per-task states only, never a key, project or error text. */
export function publicSettlement(snapshot: SettlementSnapshot): { pending: number; settled: number; failed: number; unresolved: number; dropped: number; tasks: { task: number; state: string; attempts: number }[] } {
  return { pending: snapshot.pending, settled: snapshot.settled, failed: snapshot.failed, unresolved: snapshot.unresolved, dropped: snapshot.dropped,
    tasks: snapshot.entries.map(entry => ({ task: entry.id, state: entry.state, attempts: entry.attempts })) };
}

// used-by: test/memory-profile-settle.test.ts
export type SettlementStore = Pick<MemoryStore, "settleWithOutcome" | "settlementStatus">;
/** What the queue reads of a task at attempt time: the board is the truth, the enqueued target is only a claim. */
// used-by: test/memory-profile-settle.test.ts
export type SettlementSubject = Pick<Task, "id" | "created" | "owner" | "reviewer" | "signals" | "state">;
type SettlementState = "pending" | "settled" | "failed" | "unresolved";
type SettlementEntry = Readonly<{ key: string; id: number; state: SettlementState; attempts: number; error?: string }>;
export type SettlementSnapshot = Readonly<{ pending: number; settled: number; failed: number; unresolved: number; dropped: number; entries: readonly SettlementEntry[] }>;
type SettlementTarget = Readonly<{ id: number; key: string }>;
type SettlementPorts = Readonly<{
  store: () => SettlementStore | undefined;
  fence: () => void;
  task: (id: number) => SettlementSubject | undefined;
  key: (task: SettlementSubject) => string;
  refused: (task: SettlementSubject) => boolean;
  actor: (task: SettlementSubject) => PeerId;
  notify: (line: string) => void;
  now?: () => number;
}>;
export type MemorySettlement = Readonly<{
  enqueue: (target: SettlementTarget) => boolean;
  /** Attempts one entry now: the named key when given, else the first one nobody has tried or whose backoff has run out. */
  drive: (key?: string) => void;
  /** Counts a settlement the caller settled itself and proved complete by the store's durable status (startup repair). */
  markSettled: () => void;
  /** Records a settlement the store reports unresolved from an earlier run: visible in the snapshot, never attempted. */
  adopt: (target: SettlementTarget) => void;
  /**
   * Holds arming while an approval's response is being produced. Entries queued under a hold start no timer. The
   * returned release runs after the response has been written, and then arms every held entry for the next wake.
   */
  hold: () => () => void;
  stop: () => void;
  snapshot: () => SettlementSnapshot;
}>;

type Entry = { key: string; id: number; state: SettlementState; attempts: number; error?: string; at: number; held?: boolean };

export function createMemorySettlement(ports: SettlementPorts): MemorySettlement {
  const entries = new Map<string, Entry>();
  const now = ports.now ?? (() => Date.now());
  let settled = 0, dropped = 0, running = false, stopped = false, holds = 0, evictedUnresolved = 0;
  let wake: ReturnType<typeof setImmediate> | undefined, retry: ReturnType<typeof setTimeout> | undefined;

  const ready = (): Entry | undefined => {
    for (const entry of entries.values()) if (entry.state === "pending" && !entry.held && entry.at <= now()) return entry;
    return undefined;
  };
  const earliest = (): number | undefined => {
    let at: number | undefined;
    for (const entry of entries.values()) if (entry.state === "pending" && !entry.held && (at === undefined || entry.at < at)) at = entry.at;
    return at;
  };
  function schedule(delay: number): void {
    if (stopped || running || wake !== undefined || retry !== undefined) return;
    if (delay <= 0) { wake = setImmediate(() => { wake = undefined; pass(); }); wake.unref?.(); return; }
    retry = setTimeout(() => { retry = undefined; pass(); }, delay); retry.unref?.();
  }
  function pass(): void {
    if (stopped || running) return;
    running = true;
    try { const entry = ready(); if (entry) attempt(entry); } finally { running = false; }
    if (stopped) return;
    const at = earliest();
    if (at !== undefined) schedule(at - now());
  }
  /** Past the bound the oldest failed entry goes first, then the oldest unresolved one, which stays counted in the snapshot. */
  function trim(): void {
    const terminal = [...entries.values()].filter(entry => entry.state !== "pending");
    for (let extra = terminal.length - TERMINAL_MAX; extra > 0; extra--) {
      const victim = terminal.find(entry => entry.state === "failed") ?? terminal[0]!;
      terminal.splice(terminal.indexOf(victim), 1);
      entries.delete(victim.key);
      if (victim.state === "unresolved") evictedUnresolved += 1; else dropped += 1;
    }
  }
  function attempt(entry: Entry): void {
    // The board can go away under a pending record, because a daemon stop races this timer and a shard closes its board
    // with one still scheduled. An unreadable subject is a dropped record and never an exception out of a timer.
    let store: SettlementStore | undefined, task: SettlementSubject | undefined;
    try { store = ports.store(); task = store ? ports.task(entry.id) : undefined; } catch { store = undefined; }
    // A task that was replaced, un-approved or became PII stops here: the enqueued key is only a claim about the board.
    if (!store || !task || ports.key(task) !== entry.key || ports.refused(task) || task.state !== "approved") { entries.delete(entry.key); dropped += 1; return; }
    entry.attempts += 1;
    let error: string | undefined, fenced = false, proven = false;
    try { ports.fence(); } catch (failure) { error = (failure as Error | undefined)?.message ?? String(failure); fenced = true; }
    if (!fenced) {
      // The store reports what this call proved (agent-mem 0.65): `complete` settles, `not-written` proves nothing landed
      // so a bounded retry is safe, and `unresolved` means a row may have landed. Only a positive `complete` from the
      // store's own durable status turns an unresolved call into settled; a project row without its overlay never does.
      let outcome: TaskSettlementOutcome | undefined;
      // The store's durable status decides before anything is written: a key it holds unresolved is never replayed, also after a
      // restart or after the in-memory entry was evicted (a repeated approval notification only re-enqueues it).
      let before: ReturnType<SettlementStore["settlementStatus"]> | undefined, unreadable = false;
      if (typeof store.settlementStatus === "function") { try { before = store.settlementStatus(entry.key); } catch { unreadable = true; } }
      if (before?.status === "complete") { entries.delete(entry.key); settled += 1; return; }
      if (before?.status === "unresolved") { error = `settlement unresolved (${before.reason}) before this attempt`; proven = true; }
      else if (unreadable) error = "settlement status unreadable";
      else try { outcome = store.settleWithOutcome(entry.key, ports.actor(task)); } catch (failure) { error = (failure as Error | undefined)?.message ?? String(failure); }
      if (outcome?.status === "complete") { entries.delete(entry.key); settled += 1; return; }
      if (outcome?.status === "unresolved") {
        let status: ReturnType<SettlementStore["settlementStatus"]> | undefined;
        try { status = store.settlementStatus(entry.key); } catch { status = undefined; }
        if (status?.status === "complete") { entries.delete(entry.key); settled += 1; return; }
        error = `settlement unresolved at ${outcome.stage}`;
        proven = true; // a write may have started: never replayed by this queue
      } else if (outcome) error = `settlement not written at ${outcome.stage}`;
      else error ??= "settlement outcome unknown";
      if (!outcome && !unreadable && before?.status !== "unresolved") proven = true; // an exception is not evidence that nothing landed
    }
    entry.error = error;
    if (!proven && entry.attempts < SETTLEMENT_ATTEMPTS) { entry.at = now() + (BACKOFF_MS[entry.attempts - 1] ?? 0); return; }
    entry.state = proven ? "unresolved" : "failed";
    trim();
    // The host that would carry the line can be gone as well; the record still reads as it ended in the snapshot.
    try { ports.notify(`task #${entry.id}: hub memory could not settle its notes (${entry.error})`); } catch { /* no carrier */ }
  }

  return {
    enqueue(target) {
      if (stopped) return false;
      const entry = entries.get(target.key);
      if (entry) {
        if (entry.state === "unresolved") return false;
        if (entry.state === "failed") { entry.attempts = 0; entry.at = now() + QUIET_MS; entry.state = "pending"; if (holds > 0) entry.held = true; else schedule(QUIET_MS); }
        return true;
      }
      entries.set(target.key, { key: target.key, id: target.id, state: "pending", attempts: 0, at: now() + QUIET_MS, ...(holds > 0 ? { held: true } : {}) });
      if (holds === 0) schedule(QUIET_MS);
      return true;
    },
    markSettled() { settled += 1; },
    adopt(target) {
      if (stopped || entries.has(target.key)) return;
      entries.set(target.key, { key: target.key, id: target.id, state: "unresolved", attempts: 0, at: 0, error: "settlement unresolved before this start" });
      trim();
    },
    hold() {
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true; holds -= 1;
        if (holds > 0 || stopped) return;
        for (const entry of entries.values()) if (entry.held) { delete entry.held; entry.at = now(); }
        schedule(0);
      };
    },
    drive(key) {
      if (stopped || running) return;
      let entry: Entry | undefined;
      if (key !== undefined) { const named = entries.get(key); if (!named || named.state !== "pending") return; entry = named; }
      // Only an entry nobody has tried yet, or one whose backoff has run out, is brought forward: one still waiting keeps its wait, so a startup walk never
      // retries an earlier failure ahead of its schedule.
      else for (const candidate of entries.values()) if (candidate.state === "pending" && (candidate.attempts === 0 || candidate.at <= now())) { entry = candidate; break; }
      if (!entry) return;
      entry.at = 0;
      running = true;
      try { attempt(entry); } finally { running = false; }
      const at = stopped ? undefined : earliest();
      if (at !== undefined) schedule(at - now());
    },
    stop() {
      stopped = true;
      if (wake !== undefined) clearImmediate(wake);
      if (retry !== undefined) clearTimeout(retry);
      wake = undefined; retry = undefined;
      entries.clear();
    },
    snapshot() {
      const rows = [...entries.values()].map(entry => ({ key: entry.key, id: entry.id, state: entry.state, attempts: entry.attempts, ...(entry.error === undefined ? {} : { error: entry.error }) }));
      const count = (state: SettlementState) => rows.filter(row => row.state === state).length;
      return { pending: count("pending"), settled, failed: count("failed"), unresolved: count("unresolved") + evictedUnresolved, dropped, entries: rows };
    },
  };
}
