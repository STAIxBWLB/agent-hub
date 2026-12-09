import { supersededDeliveryReason, deliveryTaskContext } from "./delivery-superseded.ts";
import { type ControlWriteTelemetry } from "./control-write-trace.ts";
import { type RunTracker } from "./completions.ts";
import { REVIEWER_FALLBACK_UNCONFIRMED } from "../adapters/reviewer-print.ts";
import { type Board } from "./board.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { queueResolveChoices, queueResolveCommand } from "./person-command.ts";
import { ACCEPTED_SETTLE_TIMEOUT_REASON } from "./delivery-journal.ts";
import { isInvocationKind, sanitize, type PeerId } from "./envelope.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { QueueBackpressurePolicy } from "./queue-backpressure.ts";
import type { SupervisionFeed } from "./supervision.ts";

interface DaemonDeliverySettlementScope {
  readonly board: Board;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly controlWriteTelemetry: ControlWriteTelemetry | undefined;
  readonly log: (line: string) => void;
  readonly notify: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly queuePolicy: () => QueueBackpressurePolicy;
  readonly ready: boolean;
  readonly recoveryActive: () => boolean;
  readonly remoteQueueChanged: () => void;
  readonly runs: RunTracker;
  readonly settleCheck: (peer: PeerId) => void;
  readonly startupSpecPending: () => boolean;
  readonly stopping: boolean;
  readonly supervision: SupervisionFeed;
  readonly tasks: Tasks;
  readonly writeStatus: () => void;
}

export function createDaemonDeliverySettlement(scope: DaemonDeliverySettlementScope) {
  // A queue change is not a bus event: without this, status.json reports the queue as it was before the last
  // message and keeps a phantom `queued N` after the queue drains (measured on a live 0.6.3 hub).
  function heldRows(peer: PeerId) {
    return scope.bus.queueList(peer, true).filter(row => row.state === "needs_review").map(row => ({
      id: row.id, senders: [...new Set(row.originals.map(env => sanitize(env.from)))],
      kinds: [...new Set(row.originals.map(env => env.kind))], createdAt: row.createdAt,
      reason: row.reason, revision: row.revision, holdsSelf: row.holdsSelf === true,
      context: deliveryTaskContext(row.originals, scope.board, peer),
    }));
  }
  /** #1399: the full command for one held row, with the choices the hub cannot make for the person. */
  function holdCommand(peer: PeerId, id: string): string {
    const row = heldRows(peer).find(held => held.id === id);
    return `${queueResolveCommand(row ? { ...row, peer, state: "needs_review" } : { id, peer }, scope.opts.cwd)} (${queueResolveChoices("needs_review")})`;
  }
  function queueHold(peer: PeerId): string | undefined {
    const rows = heldRows(peer);
    if (!rows.length) return undefined;
    return rows.map(row => `held by needs_review ${row.id} (from ${row.senders.join(",")}; kind ${row.kinds.join(",")}; age ${Math.max(0, Math.floor((Date.now() - row.createdAt) / 1000))}s${row.context ? `; ${row.context}` : ""}); ${queueResolveCommand({ ...row, peer, state: "needs_review" }, scope.opts.cwd)} (${queueResolveChoices("needs_review")})`).join("; ");
  }
  let settlingSuperseded = false;
  function settleSupersededDeliveries() {
    if (settlingSuperseded || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) return;
    settlingSuperseded = true;
    try {
      for (const row of scope.bus.queueList(undefined, true)) {
        if (row.state !== "needs_review" || row.reason === ACCEPTED_SETTLE_TIMEOUT_REASON || row.reason?.startsWith("requested stop:") || row.reason?.startsWith(REVIEWER_FALLBACK_UNCONFIRMED)) continue;
        const reason = supersededDeliveryReason(row.originals, scope.board, row.peer);
        if (!reason) continue;
        try { scope.bus.resolveDelivery(row.id, row.revision, "completed", reason, "hub"); }
        catch { /* Busy peers, storage failures and changed revisions remain held for the next queue/board change. */ }
      }
    } finally { settlingSuperseded = false; }
  }
  // #1946: bus.hold_notice_ms, the one repeat of an unresolved hold notice.
  const holdNoticeMs = (): number => scope.config.bus?.hold_notice_ms ?? 1_800_000;
  const selfHold = (holdsSelf: boolean | undefined, invocation: boolean) => holdsSelf === true && !invocation ? { afterMs: holdNoticeMs() } : undefined;
  const noticedHolds = new Set<string>();
  let reportingQueues = false;
  let queuePressureStatusQueued = false;
  const onQueues = () => {
    const changed = () => {
    if (scope.stopping || settlingSuperseded || reportingQueues) return;
    scope.remoteQueueChanged();
    try { for (const run of scope.runs.open()) scope.settleCheck(run.peer); } catch { scope.log("completion settle after a queue change failed"); } // #1054: a drained or withdrawn continuation may be the last thing a run waited on
    reportingQueues = true;
    try {
      settleSupersededDeliveries();
      for (const peer of scope.bus.knownPeers()) {
        const rows = heldRows(peer);
        if (!rows.some(row => !noticedHolds.has(row.id))) continue;
        for (const row of rows) { noticedHolds.add(row.id); if (row.reason !== ACCEPTED_SETTLE_TIMEOUT_REASON) scope.supervision.needsReview(peer, row.id, () => holdCommand(peer, row.id), selfHold(row.holdsSelf, row.kinds.some(kind => isInvocationKind({ kind })))); }
        scope.notify(`${peer} queue ${queueHold(peer)}`);
      }
      scope.writeStatus();
    } finally { reportingQueues = false; }
    if (scope.ready) {
      if (!scope.startupSpecPending()) scope.tasks.scheduleQueuePressureRecheck();
      scope.tasks.refreshReviewerQuotaWaits();
      const policy = scope.queuePolicy();
      if ((policy.max_queued > 0 || policy.max_oldest_s > 0) && !queuePressureStatusQueued) {
        queuePressureStatusQueued = true;
        // withdraw() notifies before its synchronous checkpoint. Refresh only after it commits.
        queueMicrotask(() => {
          queuePressureStatusQueued = false;
          if (!scope.stopping) try { scope.writeStatus(); } catch { scope.log("queue pressure status unavailable"); }
        });
      }
    }
    };
    if (scope.controlWriteTelemetry) scope.controlWriteTelemetry.observe("queue-hook", () => true, changed);
    else changed();
  };

  return {
    onQueues,
    queueHold,
    holdCommand,
    selfHold,
    heldRows,
    settleSupersededDeliveries,
  };
}
