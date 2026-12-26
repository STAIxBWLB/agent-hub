import { shellQuote } from "../primitives.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { HistoryEntry, Task } from "./board-types.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import { executionText, EXECUTION_REFERENCE_LIMITS } from "./execution-reference.ts";
import { probeSessionGeneration } from "./guidance-probes.ts";
import type { PeerAdapter } from "./peers.ts";
import type { HubRounds } from "./review-ledger.ts";
import type { EscalationEligibility } from "./escalation.ts";

export class ReviewStopMismatch extends Error {}

/** An owned ACP launch has its own proof. Other ACP tools need both session bindings. */
export function unboundAcpDecision(definition: AdapterDefinition | undefined, adapter: PeerAdapter | undefined): boolean {
  return definition?.transport === "acp" && definition.start?.daemonPort !== "owned-acp"
    && (!probeSessionGeneration(adapter?.sessionGeneration) || !executionText(adapter?.nativeSession, EXECUTION_REFERENCE_LIMITS.id));
}

interface ReviewStop {
  task: number;
  created: number;
  head: string;
  pr?: number;
  repo?: string;
  round: number;
  record?: string;
}

interface EscalationWait {
  owner: PeerId;
  head?: string;
  branch?: string;
  pr?: number;
  repo?: string;
  round: number;
  skipped: EscalationEligibility["skipped"];
  resumeOwner?: true;
}

export interface ReviewHistory {
  reviewStop?: ReviewStop;
  reviewRelease?: ReviewStop;
  reportedRelease?: true;
  reportedAcceptance?: string;
  refiledUnderStop?: true;
  escalationWaiting?: EscalationWait;
}

export const HOST_REVIEW_CONTROL = Symbol("host review control");
export type ReviewControl = { authority: typeof HOST_REVIEW_CONTROL } & (
  { acceptance: { head: string; record: string; id: string; reason: string } } | { stop: ReviewStop } | { release: ReviewStop; reported?: true } | { waiting: EscalationWait } | { resumed: PeerId }
);

function sameStop(a: ReviewStop, b: ReviewStop): boolean {
  return a.task === b.task && a.created === b.created && a.head === b.head && a.pr === b.pr
    && a.repo === b.repo && a.round === b.round && a.record === b.record;
}

function sameTarget(task: Task, stop: ReviewStop): boolean {
  return stop.task === task.id && stop.created === task.created
    && stop.pr === task.sdlc?.pr && stop.repo === (task.sdlc?.repo ?? task.refs.repo);
}

function releaseHeadMatches(task: Task, stop: ReviewStop): boolean {
  const head = task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead;
  if (head === stop.head) return true;
  // The newest filing must postdate this stop. An arbitrary refs update is never evidence of a filing.
  const last = task.history.findLast(h => h.reviewStop || h.event === "done");
  return !!head && last?.refiledUnderStop === true && last.requestHead === head;
}

/** Replay the typed pair. A new head or a later reopen is never a disposition. */
export function activeReviewStop(task: Task): ReviewStop | undefined {
  let active: ReviewStop | undefined;
  for (const h of task.history) {
    const stop = h.reviewStop;
    if (!active && stop && stop.task === task.id && stop.created === task.created
      && (h.event === "changes_requested" || h.event === "review stopped" && h.by === HUB)) active = stop;
    if (active && h.event === "review released" && (h.by === USER || h.reportedRelease) && h.reviewRelease && sameStop(active, h.reviewRelease)) active = undefined;
  }
  return active;
}

/**
 * The board disposition and the review checkout's decision are independent. `root` is the hub project's directory, for text that stays on this machine (console, a local conductor, a refusal to a local peer): the person may run the
 * command from anywhere, and a bare `ahub task escalate` reaches another hub or none. Published text passes none and keeps the bare command.
 */
export function roundsAction(task: Task, board: boolean, root?: string, conductor = false): string {
  const pr = board ? activeReviewStop(task)?.pr : task.sdlc?.pr;
  if (conductor && pr !== undefined) return `Tell the configured conductor your choice (redesign, narrow, split or continue) and reason for PR #${pr} in its session. It records your decision with hub_review_decide for task #${task.id}.`;
  const release = board ? `The person releases the board hold in a terminal with ${root === undefined ? "" : `cd ${shellQuote(root)} && `}ahub task escalate ${task.id}.` : "";
  if (pr === undefined) return release;
  // The supported core 2 entry point exports roundSignal but not its decisionCommand formatter.
  const action = `In the review checkout the person runs arev decide --pr ${pr} with --as set to redesign, narrow, split or continue and --rationale set to the reason.`;
  return board ? `${release} If AREV also holds the PR, a separate decision is required. ${action}` : action;
}

export function stopDecision(task: Task, rounds: HubRounds | undefined): ReviewControl | undefined {
  if (!rounds || !(rounds.stop || rounds.latched) || activeReviewStop(task)) return;
  const head = task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead;
  if (!head || !/^[a-f0-9]{40}$/.test(head)) throw new Error("review stop needs the filed head");
  return { authority: HOST_REVIEW_CONTROL, stop: { task: task.id, created: task.created, head,
    pr: task.sdlc?.pr, repo: task.sdlc?.repo ?? task.refs.repo, round: rounds.round, record: rounds.record } };
}

export function waitingEscalation(task: Task): EscalationWait | undefined {
  const last = task.history.findLast(h => h.escalationWaiting || h.owner !== undefined
    || h.reviewStop || (h.by === HUB && h.event === "escalation resumed")
    || ["approved", "done", "done (checking)", "cancelled", "changes_requested"].includes(h.event));
  const wait = last?.escalationWaiting;
  return wait && last?.by === HUB && wait.owner === task.owner && ["proposed", "in_progress", "changes_requested"].includes(task.state) ? wait : undefined;
}

/** Board writes never accept these fields through free-form extra or a caller's event name. */
export function reviewHistory(task: Task, by: PeerId, event: string, patch: Partial<Task>, revision: number | undefined,
  control: ReviewControl | undefined, extra: Partial<HistoryEntry>): ReviewHistory {
  const reserved = ["review stopped", "review released", "escalation waiting", "escalation reasons", "escalation resumed"].includes(event);
  if (extra.reportedAcceptance !== undefined || extra.reportedRelease || extra.reviewStop || extra.reviewRelease || extra.refiledUnderStop || extra.escalationWaiting) throw new Error("review history is host-only");
  if (!control && !reserved) {
    if (event === "done" && revision === task.history.length && (by === task.owner || by === USER) && patch.state === "in_review"
      && extra.requestHead && extra.requestHead === patch.refs?.commit && /^[a-f0-9]{40}$/.test(extra.requestHead)) {
      const stop = activeReviewStop(task);
      if (stop && sameTarget(task, stop) && sameTarget({ ...task, ...patch }, stop)) return { refiledUnderStop: true };
    }
    return {};
  }
  if (control?.authority !== HOST_REVIEW_CONTROL || revision !== task.history.length) throw new Error("review control needs host authority and the current task revision");
  const active = activeReviewStop(task);
  if ("acceptance" in control) {
    const { head, record } = control.acceptance;
    if (event === "review decision" && !Object.keys(patch).length && task.refs.commit === head
      && /^[a-f0-9]{40}$/.test(head) && /^[a-f0-9]{64}$/.test(record)) return { reportedAcceptance: record };
  } else if ("stop" in control) {
    const stop = control.stop;
    if (!active && sameTarget(task, stop) && stop.head === (task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead)
      && Number.isSafeInteger(stop.round) && stop.round > 0 && /^[a-f0-9]{40}$/.test(stop.head)
      && (event === "changes_requested" && patch.state === event && !extra.evidenceOnly
        || event === "review stopped" && by === HUB && task.state === "changes_requested" && task.history.at(-1)?.event === "changes_requested")) return { reviewStop: stop };
  } else if ("release" in control) {
    if (event === "review released" && (by === USER || control.reported) && active && sameStop(active, control.release) && !Object.keys(patch).length) {
      if (!sameTarget(task, active) || !releaseHeadMatches(task, active))
        throw new ReviewStopMismatch("Review stop belongs to another PR or head. Check the original task and PR, then file the current head before escalating.");
      return { reviewRelease: active, ...(control.reported ? { reportedRelease: true } : {}) };
    }
  } else if ("resumed" in control) {
    const wait = waitingEscalation(task);
    if (by === HUB && !active && event === "escalation resumed" && !Object.keys(patch).length
      && wait?.owner === control.resumed && wait.resumeOwner === true) return {};
  } else if (by === HUB && !active && (event === "escalation waiting" || event === "escalation reasons")
    && control.waiting.owner === (patch.owner ?? task.owner)) return { escalationWaiting: control.waiting };
  throw new Error("review control does not match the task, PR, head or round");
}
