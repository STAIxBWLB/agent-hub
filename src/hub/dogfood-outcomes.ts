import type { HistoryEntry } from "./board.ts";
import type { DogfoodTask, Source } from "./dogfood.ts";

export const validPeer = (peer: unknown): peer is string => typeof peer === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(peer) && !Object.hasOwn(Object.prototype, peer);
const participant = (peer: unknown): peer is string => validPeer(peer) && peer !== "user" && peer !== "hub";
type Exit = "reassigned" | "escalated" | "idleSweep" | "cancelledSuperseded" | "cancelled" | "unknown";
interface Credit {
  peer: string;
  submitted: boolean;
  first?: "approved" | "changes_requested";
  approved: boolean;
  exit?: Exit;
}
export interface CardOutcome { implementation: boolean; unknownHistory: boolean; credits: Credit[] }
export interface DeliveryAttempt { peer: string; created: number; updated: number; completed: boolean; originals: string[] }
export interface OutcomeInput { tasks: Source<DogfoodTask[]>; attempts: Source<DeliveryAttempt[]> }

function exitFor(h: HistoryEntry, peer: string): Exit {
  if (h.from !== undefined && h.from !== peer) return "unknown";
  if (h.event === "cancelled") return !h.withheld && typeof h.supersededBy === "string" && h.supersededBy.trim() ? "cancelledSuperseded" : "cancelled";
  if (!validPeer(h.owner) || h.owner === "hub") return "unknown";
  if (h.event === "escalated") return "escalated";
  if (h.event === "reassigned") return h.reason === "idle" ? "idleSweep" : h.reason === "manual" ? "reassigned" : "unknown";
  return "unknown";
}

/** Fold one public card in append order. Only credit survives a handoff, never a pending review or a head. */
export function cardOutcome(history: HistoryEntry[], until: number, implementation: boolean,
  snapshot?: { owner: string | null; state: string | null }): CardOutcome {
  const credits = new Map<string, Credit>();
  let active: Credit | undefined, owner: string | null | undefined;
  let pending: { head?: string; first: boolean } | undefined;
  let unknownHistory = !history.length;
  const leave = (exit: Exit) => {
    if (active) {
      active.exit = exit;
      active.approved = false;
      if (exit === "unknown") unknownHistory = true;
    }
    active = undefined;
    pending = undefined;
  };
  for (const h of history) {
    if (h.at > until) {
      snapshot = undefined;
      continue;
    }
    if (h.event === "cancelled") {
      if (active) leave(exitFor(h, active.peer));
      break;
    }
    if (["assigned", "reassigned", "escalated", "unassigned"].includes(h.event) || (h.owner !== undefined && h.owner !== owner)) {
      if (active && h.owner !== active.peer) leave(exitFor(h, active.peer));
      owner = h.owner;
      pending = undefined;
    }
    if (h.event === "accepted") {
      if (!participant(h.by) || (owner !== undefined && owner !== h.by)) {
        leave("unknown");
        unknownHistory = true;
        continue;
      }
      owner = h.by;
      active = credits.get(owner) ?? { peer: owner, submitted: false, approved: false };
      delete active.exit;
      credits.set(owner, active);
    } else if (h.event === "done") {
      if (!active || h.by !== active.peer) {
        leave("unknown");
        unknownHistory = true;
        continue;
      }
      pending = { head: h.requestHead, first: !active.submitted };
      active.submitted = true;
      active.approved = false;
    } else if (h.event === "approved" || h.event === "changes_requested") {
      // A later request for changes can reopen an approved card without a second filing.
      if (active?.approved && !pending && h.event === "changes_requested") {
        active.approved = false;
        continue;
      }
      if (!active || !pending || (pending.head && h.reviewedHead && pending.head !== h.reviewedHead)) {
        unknownHistory = true;
        continue;
      }
      if (pending.first) active.first = h.event;
      active.approved = h.event === "approved";
      pending = undefined;
    } else if (h.event === "merged outside the hub" && active) {
      active.approved = true;
      pending = undefined;
    } else if (["reopened", "done (checking)", "released", "declined"].includes(h.event)) {
      pending = undefined;
      if (active) active.approved = false;
    }
  }
  // A class without a reviewer can approve directly at done. Never project today's state into an earlier cutoff.
  if (active && snapshot) {
    if (snapshot.owner !== active.peer || snapshot.state === "cancelled") leave("unknown");
    else if (snapshot.state === "approved" && pending && !unknownHistory) active.approved = true;
    else if (snapshot.state !== "approved" && active.approved) leave("unknown");
  }
  return { implementation, unknownHistory, credits: [...credits.values()] };
}

function ownership(cards: CardOutcome[]) {
  const counts = () => ({
    accepted: 0, submitted: 0, approvedStillOwned: 0,
    firstVerdict: { approved: 0, changesRequested: 0, unknown: 0 },
    approvedImplementations: 0, approvedImplementationsFirstChangesRequested: 0,
    exits: { reassigned: 0, escalated: 0, idleSweep: 0, cancelledSuperseded: 0, cancelled: 0, unknown: 0 },
  });
  const peers = new Map<string, ReturnType<typeof counts>>();
  for (const card of cards) for (const credit of card.credits) {
    const row = peers.get(credit.peer) ?? counts();
    peers.set(credit.peer, row);
    row.accepted++;
    if (credit.submitted) {
      row.submitted++;
      if (credit.first === "changes_requested") row.firstVerdict.changesRequested++;
      else if (credit.first === "approved") row.firstVerdict.approved++;
      else row.firstVerdict.unknown++;
    }
    if (credit.exit) row.exits[credit.exit]++;
    if (credit.approved) {
      row.approvedStillOwned++;
      if (card.implementation) {
        row.approvedImplementations++;
        if (credit.first === "changes_requested") row.approvedImplementationsFirstChangesRequested++;
      }
    }
  }
  return Object.fromEntries(peers);
}

function retries(attempts: DeliveryAttempt[]) {
  // A later completion must be a new attempt. An older row updated after refusal is insufficient.
  const completions = new Map<string, Map<string, number>>();
  for (const row of attempts) if (row.completed) {
    const latest = completions.get(row.peer) ?? new Map<string, number>();
    completions.set(row.peer, latest);
    for (const id of row.originals) latest.set(id, Math.max(latest.get(id) ?? 0, row.created));
  }
  const counts = () => ({ refusedAttempts: 0, fullyMatchedAttempts: 0, refusedOriginals: 0, matchedOriginals: 0, unmatchedOriginals: 0 });
  const peers = new Map<string, ReturnType<typeof counts>>();
  for (const row of attempts) if (!row.completed) {
    const result = peers.get(row.peer) ?? counts();
    peers.set(row.peer, result);
    const latest = completions.get(row.peer);
    const ids = new Set(row.originals);
    let matched = 0;
    for (const id of ids) if ((latest?.get(id) ?? 0) > row.updated) matched++;
    result.refusedAttempts++;
    if (matched === ids.size) result.fullyMatchedAttempts++;
    result.refusedOriginals += ids.size;
    result.matchedOriginals += matched;
    result.unmatchedOriginals += ids.size - matched;
  }
  return Object.fromEntries(peers);
}

export function dogfoodOutcomes({ tasks, attempts }: OutcomeInput) {
  const visible = tasks.data.filter(task => !task.pii);
  const complete = tasks.available && tasks.complete && visible.every(task => task.outcome !== undefined);
  const cards = visible.flatMap(task => task.outcome ?? []);
  return {
    ownership: { cohort: "public_tasks_created_in_window", available: tasks.available, complete,
      cards: complete ? cards.length : null, unknownHistory: complete ? cards.filter(card => card.unknownHistory).length : null,
      byPeer: complete ? ownership(cards) : null },
    retries: { scope: "retained_journal", mayBePruned: true, available: attempts.available, complete: attempts.complete,
      rows: attempts.available ? attempts.data.length : null, byPeer: attempts.available && attempts.complete ? retries(attempts.data) : null },
  };
}
