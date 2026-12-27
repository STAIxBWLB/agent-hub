import { PERSON_STEP_ROUTE } from "./sdlc-person-step.ts";
import { sameReceiptRepo } from "./receipt-repo.ts";
import type { Task } from "./board.ts";
import { HUB, USER } from "./envelope.ts";

/** S9 keeps the original receipt. Prove every later revision from the board's
 * structured events, including the capacity decline that caused a return. */
export function planRevisionChanged(task: Pick<Task, "history" | "planningRevision">, reviewed: number): boolean {
  const revision = task.planningRevision ?? 0;
  if (!Number.isSafeInteger(reviewed) || reviewed < 0 || !Number.isSafeInteger(revision) || revision < reviewed) return true;
  if (revision === reviewed) return false;

  let proven = reviewed;
  let pulled = false;
  let owner: string | null = null;
  for (const [index, entry] of task.history.entries()) {
    const { event, planning } = entry;
    if (planning && (planning.revision > reviewed || proven > reviewed)) {
      if (planning.revision !== proven + 1 || !Array.isArray(planning.fields) || planning.fields.length !== 1 || planning.split) return true;
      proven = planning.revision;
      const [field] = planning.fields;
      if (event === "planned" && field === "release" && planning.pull === undefined) continue;
      const prior = planning.previous;
      if (field !== "reserved" || !prior || Object.keys(prior).length !== 1 || !Object.hasOwn(prior, "reserved")
        || !(prior.reserved === null || typeof prior.reserved === "string" && prior.reserved.length > 0)) return true;
      if (event === "backlog pulled") {
        if (planning.pull !== true) return true;
      } else if (event === "backlog returned untouched") {
        // A planner can also return a card with a reservation edit. Only the
        // hub's capacity path pairs this transition with the owner's decline.
        const decline = task.history[index - 1];
        if (!pulled || planning.pull !== undefined || entry.by !== HUB || entry.owner !== null || !owner || prior.reserved !== owner
          || decline?.event !== "declined" || decline.capacity !== true || decline.from !== owner
          || decline.by !== owner && decline.by !== USER) return true;
      } else return true;
    }
    if (event === "backlog pulled" || event === "backlog returned" || event === "backlog returned untouched") {
      pulled = event === "backlog pulled" && planning?.pull === true;
      owner = null;
    }
    if (entry.owner !== undefined) owner = entry.owner;
  }
  return proven !== revision;
}

export interface EntryHold {
  code: "spec-unrecorded" | "spec-unaccepted" | "plan-unreviewed";
  actor: "person" | "planner";
  command: string;
}

/** No readback here. Selection only observes receipts already committed to this card. */
export function entryHold(task: Pick<Task, "id" | "sdlc">, planGap = !task.sdlc?.planReview): EntryHold | undefined {
  const receipt = task.sdlc;
  if (!receipt?.repo || !receipt.issue) return { code: "spec-unrecorded", actor: "planner", command: "hub_sdlc_record" };
  const accepted = receipt.acceptance;
  if (!accepted || !sameReceiptRepo(accepted.repo, receipt.repo) || accepted.issue !== receipt.issue) {
    return { code: "spec-unaccepted", actor: "person", command: `ahub sdlc accept ${task.id} --issue ${receipt.issue}` };
  }
  if (planGap) return { code: "plan-unreviewed", actor: "planner", command: "hub_plan_review" };
}

function entryBoundary(h: Task["history"][number]): boolean {
  return h.event === "ready held" || h.event === "ready" || h.owner !== undefined
    || h.event === "backlog pulled" || h.event === "backlog returned" || h.event === "backlog returned untouched";
}

/** An entry episode survives unrelated bookkeeping and ends at release, ownership or a backlog move. */
export function heldEntry(task: Pick<Task, "history">): EntryHold["code"] | undefined {
  return task.history.findLast(entryBoundary)?.hold?.code;
}

/** A release can leave a ready card unowned. The same history makes it retryable after restart. */
export function releasedEntry({ history }: Pick<Task, "history">): boolean {
  // A later reservation hold still waits on the original release.
  const ready = history.findLastIndex(entry => entryBoundary(entry) && (entry.event !== "ready held" || !!entry.hold));
  return history[ready]?.event === "ready"
    && history.findLast((entry, index) => index < ready && entryBoundary(entry))?.hold !== undefined;
}

/** Snapshot guidance only; live spec/plan readbacks remain the acceptance gates. */
export function buildEntryDiagnostic(task: Pick<Task, "id" | "sdlc">, planGap = task.sdlc?.planReview ? undefined : "plan not reviewed"): string | undefined {
  const hold = entryHold(task, !!planGap);
  if (hold?.code === "spec-unrecorded") return `spec issue not recorded (owner/planner: ${hold.command})`;
  if (hold?.code === "spec-unaccepted") return `spec not accepted (person: ${hold.command}). ${PERSON_STEP_ROUTE}`;
  if (planGap && !planGap.startsWith("plan not reviewed")) return `${planGap} (planner: hub_plan_review)`;
  return planGap ? `plan not reviewed (planner: hub_plan_review)${planGap === "plan not reviewed" ? "" : `; ${planGap}`}` : undefined;
}
