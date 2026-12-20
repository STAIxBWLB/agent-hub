import type { PrEvidence, MergeRecord, ReadbackMergeRecord, SdlcReceipt, SdlcStatus } from "./sdlc.ts";

type DisplayTask = { state: string; adopted?: boolean; reviewRequired?: boolean; evidenceOnly?: boolean; approvedHead?: string; latestHead?: string };
const fullHead = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const repoName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);

/** Display-only task lifecycle projection. Gate fields remain exactly as computed from live evidence. */
export function lifecycleDisplay(task: DisplayTask, receipt: SdlcReceipt | undefined, status: SdlcStatus, evidenceRead: "not_read" | "unavailable" | "observed" = "not_read", live?: Pick<PrEvidence, "head" | "state" | "mergeCommit">): SdlcStatus {
  if (task.state === "cancelled") return { ...status, display: { stage: "cancelled", next: "none", blockers: [] } };
  if (task.state === "approved" && task.evidenceOnly && !receipt?.pr) return { ...status, display: { stage: "evidence-only", next: "none", blockers: [] } };

  // Reviewerless completion approves the filed commit. Older done entries may lack a separate request head.
  const approvedHead = task.adopted ? task.approvedHead : task.approvedHead ?? receipt?.reviewedHead
    ?? (task.reviewRequired ? undefined : task.latestHead);
  const records = [receipt?.merge, receipt?.mergeReadback].filter((row): row is MergeRecord | ReadbackMergeRecord => row !== undefined);
  const merged = records.filter(row => row.state === "merged");
  const adoptedFromHead = task.adopted ? receipt?.mergeReadback?.adoptedFromHead : undefined;
  const identity = receipt && repoName(receipt.repo) && typeof receipt.pr === "number" && Number.isSafeInteger(receipt.pr) && receipt.pr > 0
    && (receipt.head === undefined || receipt.head === approvedHead)
    // Adoption preserves earlier local and reviewer observations as history. Only its observed head and readback bind the merge.
    && (task.adopted ? receipt.mergeReadback?.state === "merged" && receipt.head === approvedHead
      : (receipt.reviewedHead === undefined || receipt.reviewedHead === approvedHead)
        && (receipt.localHead === undefined || receipt.localHead === approvedHead))
    && (!live || live.state === "MERGED" && live.head === approvedHead && (!live.mergeCommit || fullHead(live.mergeCommit)
      && merged.every(row => !row.mergeCommit || row.mergeCommit === live.mergeCommit)))
    && fullHead(approvedHead) && (adoptedFromHead === undefined
      ? task.latestHead === undefined || task.latestHead === approvedHead
      : fullHead(adoptedFromHead) && task.latestHead === adoptedFromHead)
    && records.every(row => repoName(row.repo) && row.repo.toLowerCase() === receipt.repo!.toLowerCase() && row.pr === receipt.pr && row.head === approvedHead
      && Number.isSafeInteger(row.at) && row.at > 0 && (row.mergeCommit === undefined || fullHead(row.mergeCommit)))
    && merged.length > 0 && merged.length === records.length && new Set(merged.flatMap(row => row.mergeCommit ? [row.mergeCommit] : [])).size <= 1;
  if (task.state === "approved" && identity) {
    const commit = merged.find(row => row.mergeCommit)?.mergeCommit ?? live?.mergeCommit;
    return { ...status, display: { stage: "merged", next: "none", blockers: [], ...(commit ? { mergeCommit: commit.slice(0, 12) } : {}) } };
  }
  return { ...status, display: { stage: status.stage, actor: status.actor, next: status.next, blockers: [...status.blockers], evidenceRead } };
}
