import type { RoutingRefusalCode } from "./routing.ts";
import type { PeerId } from "./envelope.ts";
import type { Task } from "./board-types.ts";

export type EscalationSkipReason =
  | RoutingRefusalCode
  | "budget-paused"
  | "wip"
  | "previous_owner"
  | "duplicate"
  | "excluded"
  | "off_roster"
  | "not_attached"
  | "missing_evidence"
  | "offline"
  | "busy"
  | "pending"
  | "checkout_active"
  | "checkout_uncertain"
  | "checkout_unsafe"
  | "checkout_mismatch";

export type EscalationCheckoutEvidence =
  | {
      state: "safe";
      taskId: number;
      taskCreated: number;
      /** Existing task branch, or null for branchless work. */
      branch: string | null;
      priorWriter: false;
      registeredCheckout: false;
    }
  | { state: "active" } | { state: "uncertain" } | { state: "unsafe" };

export interface EscalationCandidateEvidence {
  rostered: boolean;
  attached: boolean;
  state: "idle" | "busy" | "paused" | "offline" | string;
  excluded: boolean;
  full: boolean;
  pending: boolean;
  checkout: EscalationCheckoutEvidence;
}

export interface EscalationEligibility {
  eligible: PeerId[];
  skipped: { peer: PeerId; reason: EscalationSkipReason }[];
}

/** Pure D1 filter. It admits no routing-only exception and requires an exact, branch-safe continuation proof. */
export function escalationEligibility(
  task: Task,
  candidates: readonly PeerId[],
  evidence: ReadonlyMap<PeerId, EscalationCandidateEvidence>,
): EscalationEligibility {
  const eligible: PeerId[] = [];
  const skipped: EscalationEligibility["skipped"] = [];
  const seen = new Set<PeerId>();
  const skip = (peer: PeerId, reason: EscalationSkipReason) => { skipped.push({ peer, reason }); };

  for (const peer of candidates) {
    if (seen.has(peer)) { skip(peer, "duplicate"); continue; }
    seen.add(peer);
    if (peer === task.owner) { skip(peer, "previous_owner"); continue; }
    const row = evidence.get(peer);
    if (!row) { skip(peer, "missing_evidence"); continue; }
    if (row.excluded) { skip(peer, "excluded"); continue; }
    if (!row.rostered) { skip(peer, "off_roster"); continue; }
    if (!row.attached) { skip(peer, "not_attached"); continue; }
    if (row.state === "offline") { skip(peer, "offline"); continue; }
    if (row.state === "paused") { skip(peer, "budget-paused"); continue; }
    if (row.state !== "idle") { skip(peer, "busy"); continue; }
    if (row.full) { skip(peer, "wip"); continue; }
    if (row.pending) { skip(peer, "pending"); continue; }
    if (row.checkout.state === "active") { skip(peer, "checkout_active"); continue; }
    if (row.checkout.state === "uncertain") { skip(peer, "checkout_uncertain"); continue; }
    if (row.checkout.state === "unsafe") { skip(peer, "checkout_unsafe"); continue; }
    if (row.checkout.priorWriter !== false || row.checkout.registeredCheckout !== false) { skip(peer, "checkout_unsafe"); continue; }
    if (row.checkout.taskId !== task.id || row.checkout.taskCreated !== task.created
      || row.checkout.branch !== (task.refs.branch ?? null)) { skip(peer, "checkout_mismatch"); continue; }
    // The safe variant's literal false fields are the proof that no prior writer or registered checkout exists.
    eligible.push(peer);
  }
  return { eligible, skipped };
}
