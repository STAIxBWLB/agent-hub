import { readStartupEventSeeds } from "./startup-event-seeds.ts";
import { type StartupTimings } from "./startup-timing.ts";
import { join } from "node:path";
import { type waitForClaudeCompletion } from "./usage.ts";
import { reviewerAccountingIntegrity, reviewerAccountingRelevant } from "./review-budget.ts";
import { type Bus } from "./bus.ts";
import { type PeerId } from "./envelope.ts";
import type { NativeTurnStart } from "./control/scope.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { RestartSnapshot } from "./restart.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonTurnStateScope {
  readonly bus: Bus;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly opts: DaemonOptions;
  readonly restored: RestartSnapshot | undefined;
  reviewerJournalComplete: boolean;
  readonly reviewerJournalRows: unknown[];
  readonly startupTimings: StartupTimings;
}

export function createDaemonTurnState(scope: DaemonTurnStateScope) {
  // Claude's readback: the transcript row Claude Code writes for a hook's additional context, by tool use id.
  const injected = new Map<string, string>();
  let transcriptRead = { path: "", offset: 0 };
  // Native turn ends (issue #107): Codex's is its adapter going idle, Claude's is its Stop hook. Never a task approval,
  // never a delivery acknowledgement. Cohorts record them as they happen (`Cohorts.turnEnded`), so a later turn of the
  // same peer cannot undo a settlement.
  const turnEnded = new Map<PeerId, number>();
  const nativeCompletedAt = new Map<PeerId, number>();
  /** #1402: the model the latest accepted native hook payload named, per peer (Antigravity's `modelName`); `session` evidence, read once at the turn end and dropped when the peer goes offline. */
  const hookModels = new Map<PeerId, string>();
  scope.startupTimings.mark("task_runtime");
  const startupSeeds = readStartupEventSeeds(join(scope.opts.stateDir, "events.jsonl"));
  scope.reviewerJournalComplete &&= startupSeeds.complete;
  for (const row of startupSeeds.events) if (reviewerAccountingRelevant(row)) scope.reviewerJournalRows.push(row);
  const startupReviewerAccounting = reviewerAccountingIntegrity(scope.reviewerJournalRows, scope.reviewerJournalComplete);
  scope.reviewerJournalComplete &&= startupReviewerAccounting.complete;
  const expectedReviewerQuota = scope.restored?.integrity?.reviewerQuota;
  if (scope.restored?.integrity && (expectedReviewerQuota
    ? JSON.stringify(startupReviewerAccounting) !== JSON.stringify({ rows: expectedReviewerQuota.rows, completed: expectedReviewerQuota.completed, pending: expectedReviewerQuota.pending, unknown: expectedReviewerQuota.unknown, complete: expectedReviewerQuota.complete, digest: expectedReviewerQuota.digest })
    : startupReviewerAccounting.rows !== 0 || !startupReviewerAccounting.complete)) {
    throw new Error("reviewer accounting recovery binding changed; retain the journal and use a supporting recovery target");
  }
  try { scope.opts.startupSeedObserved?.({ readPasses: startupSeeds.readPasses, readBytes: startupSeeds.readBytes }); } catch { /* Diagnostic observers cannot change replay or readiness. */ }
  const nativeStopsSeen = startupSeeds.nativeStopsSeen;
  scope.startupTimings.mark("native_stop_seed");
  const activeAt = new Map<PeerId, number>();
  const nativeTurnStart = new Map<PeerId, NativeTurnStart>();
  const stopUnconfirmedNoticed = new WeakSet<NativeTurnStart>();
  const nativeStopWaits = new Map<PeerId, { start: NativeTurnStart; wait: ReturnType<typeof waitForClaudeCompletion> }>();
  /** Every Claude or managed native hook call's own start-up and the hub's time for it, summed per turn (issue #108): reported at Stop. */
  const hookStats = new Map<PeerId, { n: number; startupMs: number; hubMs: number; maxStartupMs: number }>();
  /**
   * Between native turns now: Claude stopped after its last tool call began (its channel going offline says nothing
   * about its session, whose hooks may still run); any other peer's adapter is not in a turn. The adapter's own state,
   * never `stateOf`: a paused peer may still be in its turn.
   */
  const idle = (peer: PeerId): boolean => {
    if (scope.definitionOf(peer)?.turnEnd === "native-hook") return (turnEnded.get(peer) ?? -1) >= (activeAt.get(peer) ?? 0);
    return (scope.bus.peers.get(peer)?.state ?? "offline") !== "busy";
  };
  /** What quiescence was judged on, for the log when an integration waits on it. */
  const stopEvidence = (peer: PeerId) => `${peer}: turn end ${turnEnded.has(peer) ? new Date(turnEnded.get(peer)!).toISOString() : "none"}, last tool call ${activeAt.has(peer) ? new Date(activeAt.get(peer)!).toISOString() : "none"}, ${scope.bus.peers.get(peer)?.state ?? "offline"}`;

  return {
    idle,
    stopEvidence,
    activeAt,
    turnEnded,
    startupSeeds,
    hookModels,
    hookStats,
    injected,
    nativeCompletedAt,
    nativeStopWaits,
    nativeStopsSeen,
    nativeTurnStart,
    stopUnconfirmedNoticed,
    get transcriptRead() { return transcriptRead; },
    set transcriptRead(value: typeof transcriptRead) { transcriptRead = value; },
  };
}
