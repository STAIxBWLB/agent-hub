import { baseAccount } from "./accounts.ts";
import { join } from "node:path";
import { memoryReviewTask, reviewBudgetNote, reviewBudgetStop, reviewCheckpointRequest, type ReviewSpend } from "./memory-review.ts";
import { type Board, isClosedTaskState, type Task } from "./board.ts";
import { UsageRollup } from "./usage-rollup.ts";
import { type Budget } from "./budget.ts";
import { earlyBudgetWarning, projectExhaustion, windowLeft, WINDOW_MINS, type ExhaustionProjection } from "./budget-projection.ts";
import { HUB } from "./envelope.ts";
import { AssignmentUndeliveredError, type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { newEnvelope, type PeerId } from "./envelope.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonBudgetRuntimeScope {
  readonly accountMembers: (account: string, keyOf?: (peer: string) => string) => string[];
  readonly board: Board;
  readonly budget: Budget;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly log: (line: string) => void;
  readonly notify: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly pollUsageRollup: () => void;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly tasks: Tasks;
}

export function createDaemonBudgetRuntime(scope: DaemonBudgetRuntimeScope) {
  // #683 U2: events.jsonl folded into hub.db, a bounded pass at a time, so `usage` never rescans the log.
  const usageRollup = new UsageRollup(join(scope.opts.stateDir, "hub.db"), join(scope.opts.stateDir, "events.jsonl"));
  scope.startupCleanup.push(() => usageRollup.close());
  // #1329 part 2 (AC5, report): one memory-review card's counted spend and per-hub-run counts. The spend is read from the
  // hub's own roll-up, so it is what the hub counted, never an estimate; the counts are what this daemon observed on the
  // card's turns (memory entries read, proposals filed) and are written to the board as counts only when the card is done.
  const reviewCounts = new Map<number, { notes: number; corrections: number; remembered: number }>();
  const REVIEW_WEEK_MS = 7 * 86_400_000;
    const reviewCountedTokens = (ids: readonly number[]): number => {
    if (!ids.length) return 0;
    scope.pollUsageRollup();
    const wanted = new Set(ids.map(String));
    return usageRollup.query({ by: "task" }).rows.filter(row => wanted.has(row.key)).reduce((sum, row) => sum + (row.counted.value ?? 0), 0);
  };
  const reviewSpend = (card: Task): ReviewSpend => {
    const week = scope.board.list().filter(task => memoryReviewTask(task) && task.created >= Date.now() - REVIEW_WEEK_MS).map(task => task.id);
    return { run: reviewCountedTokens([card.id]), week: reviewCountedTokens(week) };
  };
      /**
   * The stop itself: a counted spend at either cap asks the owner for one checkpoint and then escalates the card with reason
   * `budget`, through the ordinary escalation path, so the board records who moved it and why. Each card stops once: the stop
   * is read from the card's own history, so it survives a daemon restart and a second turn cannot escalate it again.
   */
  const reviewBudgetAfterTurn = async (peer: PeerId, taskIds: readonly number[]): Promise<void> => {
    const caps = scope.config.memory.review;
    if (caps?.enabled !== true || !taskIds.length) return;
    // Only the run's own owner: a reviewer's turn that names the card spends the reviewer's tokens, not the review's.
    const cards = [...new Set(taskIds)].map(id => scope.board.get(id)).filter((task): task is Task => !!task && task.owner === peer && memoryReviewTask(task) && !isClosedTaskState(task.state));
    if (!cards.length) return;
    for (const card of cards) {
      if (card.history.some(entry => entry.reason === "budget" && (entry.event === "escalated"
        || entry.escalationWaiting && !entry.escalationWaiting.resumeOwner))) continue;
      const spend = reviewSpend(card), stop = reviewBudgetStop(spend, caps);
      if (!stop) continue;
      if (card.owner) scope.bus.publish(newEnvelope(HUB, reviewCheckpointRequest(card.id, stop), { to: [card.owner], kind: "task", priority: "important", refs: { task: String(card.id) } }));
      try { await scope.tasks.escalate(HUB, card.id, reviewBudgetNote(card.id, stop, spend), "budget"); }
      catch (error) { if (!(error instanceof AssignmentUndeliveredError)) scope.notify(`memory review task #${card.id} reached its ${stop.cap} token cap but could not be escalated; inspect it with ahub task show`); return; }
    }
  };
  /** One advisory line for the stop that runs after a turn; it never fails the turn. */
  const reviewBudgetFailure = (error: Error): void => { scope.log(`memory review budget: ${error.message.slice(0, 120)}`); };
  // #1513 AC2: one window view feeds the `budget` reply, the dashboard snapshot and therefore `ahub budget` and the
  // console, so the three cannot disagree. The burn series is hourly and an answer is kept for a minute per reading:
  // the page polls every second and must not query the roll-up that often.
  type BudgetRowStatus = ReturnType<Budget["status"]>[string];
  const projectionCache = new Map<string, { at: number; value: ExhaustionProjection }>();
  const PROJECTION_TTL_MS = 60_000, PROJECTION_LOOKBACK_MS = 86_400_000;
  type WindowView = BudgetRowStatus["windows"][number] & { left: number | null; projection: ExhaustionProjection };
  function windowView(peer: string, window: BudgetRowStatus["windows"][number]): WindowView {
    const now = Date.now();
    const resetsAt = typeof window.resetsAt === "number" ? window.resetsAt : null;
    const windowMins = window.windowMins ?? WINDOW_MINS[window.id] ?? 0;
    const windowStart = resetsAt !== null && windowMins > 0 ? resetsAt - windowMins * 60_000 : null;
    // A stale reading is no usable reading, so its forecast is never served from the cache, never cached, and never
    // computed from points it would not look at (the page polls every second, and a stale row is what a pause leaves).
    const renewedAt = scope.budget.renewalAt(peer);
    const key = `${peer}\0${window.id}\0${window.kind}\0${window.at}\0${window.used}\0${resetsAt ?? ""}\0${renewedAt ?? ""}\0${scope.budget.forecastReadingVersion(window) ?? ""}`;
    const cached = window.stale ? undefined : projectionCache.get(key);
    const projection = cached && now - cached.at < PROJECTION_TTL_MS ? cached.value : (() => {
      const value = projectExhaustion({
        used: window.used, windowStart, resetsAt, now, stale: window.stale, renewedAt, baseline: scope.budget.forecastBaseline(peer, window),
        lookbackMs: windowMins > 0 ? Math.min(PROJECTION_LOOKBACK_MS, windowMins * 60_000) : PROJECTION_LOOKBACK_MS,
        points: windowStart === null || window.stale || (renewedAt !== undefined && windowStart < renewedAt)
          ? [] : usageRollup.points(peer, windowStart, now),
      });
      /* ponytail: the cache is per reading and cleared whole past 256 entries; a per-window expiry is the upgrade if a project ever holds more. */
      if (!window.stale) {
        if (projectionCache.size > 256) projectionCache.clear();
        projectionCache.set(key, { at: now, value });
      }
      return value;
    })();
    return { ...window, left: windowLeft(window.used), projection };
  }
  /** The same view for one peer's row and for a whole status: `left` and the projection ride each window, never the summary. */
  function windowRow(peer: string, row: BudgetRowStatus) {
    const now = Date.now();
    const windows = row.windows.map(window => windowView(peer, window));
    const warnings = row.paused ? [] : windows.flatMap(window => {
      if (window.stale || window.superseded) return [];
      const at = earlyBudgetWarning(window.projection, window.resetsAt, now);
      return at === undefined ? [] : [{ window: window.id, at }];
    });
    const def = scope.definitionOf(peer) ?? scope.definitionOf(baseAccount(peer)); // #1952: an account key (`claude:default`, `claude:lab`) is not a peer id
    const renewable = !!def?.budget && !def.budget.quotaExempt;
    // `ahub budget renew` takes a peer id; an account key (`claude:default`) is renewed through any member peer of that account.
    const renewPeer = renewable && peer.includes(":") ? scope.accountMembers(peer).find(id => { const d = scope.definitionOf(id); return !!d?.budget && !d.budget.quotaExempt; }) : undefined;
    return { ...row, windows, ...(warnings.length ? { warnings } : {}),
      ...(renewable ? { renewable: true } : {}), ...(renewPeer ? { renewPeer } : {}) };
  }
  function budgetViews(status: ReturnType<Budget["status"]>): ReturnType<Budget["status"]> {
    return Object.fromEntries(Object.entries(status).map(([peer, row]) => [peer, windowRow(peer, row)]));
  }

  return {
    usageRollup,
    reviewCountedTokens,
    reviewCounts,
    reviewSpend,
    budgetViews,
    windowRow,
    reviewBudgetAfterTurn,
    reviewBudgetFailure,
  };
}
