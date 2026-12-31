import type { CriterionKey } from "./contract-evidence.ts";
import { criterionReview, type CriteriaReceipt } from "./criteria-receipt.ts";

/** Host observations only. An acceptance identifies the owner even across native sessions. */
export interface ResumeSnapshot extends Pick<CriterionKey, "task" | "ownerGeneration" | "attempt"> {
  created: number;
  sessionGeneration: string;
  goalRevision: number | null;
  head: string | null;
  remaining: number;
  dependencies: { id: number; state: string | null; head: string | null }[];
}

type Declaration = ReadonlyMap<string, readonly number[]>;

/** A missing declaration is different from an explicit declaration of independence. */
export function resumeCriteria(previous: ResumeSnapshot | undefined, current: ResumeSnapshot,
  receipt?: CriteriaReceipt, declared?: Declaration) {
  const reason = (id: string) => {
    if (!previous) return "first-exposure";
    if (previous.task !== current.task || previous.created !== current.created || previous.ownerGeneration !== current.ownerGeneration
      || previous.sessionGeneration !== current.sessionGeneration) return "owner-changed";
    if (previous.goalRevision === null || current.goalRevision === null) return "unknown-goal";
    if (!current.head || previous.head !== current.head) return "head-changed";
    const review = criterionReview(receipt, id, current.head);
    if (review.state !== "verified") return review.state;
    const dependencies = declared?.get(id);
    if (!dependencies) return "undeclared";
    for (const dependency of dependencies) {
      const before = previous.dependencies.find(d => d.id === dependency);
      const now = current.dependencies.find(d => d.id === dependency);
      if (!before?.head || !now?.head || before.state !== "approved" || now.state !== "approved") return "unknown-dependency";
      if (before.head !== now.head) return "dependency-changed";
    }
    return "revalidated";
  };
  return (receipt?.criteria ?? []).map(({ id }) => {
    const why = reason(id);
    return { id, reason: why, retained: why === "revalidated" };
  });
}

/** Session replacement and spending a slot are not new evidence of progress. */
export function continuationStop(state: {
  cancelled: boolean; held: boolean; remaining: number; previousFailure?: string; failure: string;
}) {
  if (state.cancelled) return "cancelled";
  if (state.held) return "held";
  if (state.remaining <= 0) return "exhausted";
  if (state.previousFailure === state.failure) return "repeated";
  return undefined;
}
