import type { Task } from "./board.ts";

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
  if (!accepted || accepted.repo !== receipt.repo || accepted.issue !== receipt.issue) {
    return { code: "spec-unaccepted", actor: "person", command: `ahub sdlc accept ${task.id} --issue ${receipt.issue}` };
  }
  if (planGap) return { code: "plan-unreviewed", actor: "planner", command: "hub_plan_review" };
}

/** An entry episode survives unrelated bookkeeping, including a plan review while waiting for the spec. */
export function heldEntry(task: Pick<Task, "history">): EntryHold["code"] | undefined {
  const last = task.history.findLast(h => h.event === "ready held" || h.event === "ready" || h.owner !== undefined
    || h.event === "backlog pulled" || h.event === "backlog returned" || h.event === "backlog returned untouched");
  return last?.hold?.code;
}

/** Shared with live admission. A release-only planning edit retains its existing exemption. */
export function planRevisionChanged(task: Pick<Task, "history" | "planningRevision">, reviewed: number): boolean {
  const revision = task.planningRevision ?? 0;
  if (reviewed === revision) return false;
  const changes = task.history.filter(entry => entry.planning && entry.planning.revision > reviewed);
  return reviewed > revision || changes.length !== revision - reviewed || changes.some(({ event, planning }, index) =>
    event !== "planned" || planning!.revision !== reviewed + index + 1 || planning!.fields.length !== 1 || planning!.fields[0] !== "release");
}

/** Snapshot guidance only; live spec/plan readbacks remain the acceptance gates. */
export function buildEntryDiagnostic(task: Pick<Task, "id" | "sdlc">, planGap = task.sdlc?.planReview ? undefined : "plan not reviewed"): string | undefined {
  const hold = entryHold(task, !!planGap);
  if (hold?.code === "spec-unrecorded") return `spec issue not recorded (owner/planner: ${hold.command})`;
  if (hold?.code === "spec-unaccepted") return `spec not accepted (person: ${hold.command})`;
  if (planGap && !planGap.startsWith("plan not reviewed")) return `${planGap} (planner: hub_plan_review)`;
  return planGap ? `plan not reviewed (planner: hub_plan_review)${planGap === "plan not reviewed" ? "" : `; ${planGap}`}` : undefined;
}
