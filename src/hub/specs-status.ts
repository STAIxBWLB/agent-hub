// #2369: the specs part of a status reply. Pure composition, so the control path keeps exactly one answer per request.
import type { SpecsStatus } from "./specs-task.ts";
import type { SpecStatusReply, SpecStatusUnavailable } from "./specs-status-worker.ts";

/** `changed` is the caller's own finding: the config generation moved while the inspection was running. */
type SpecsUnavailableReason = Exclude<SpecStatusUnavailable, "stopping"> | "changed";

/** Absent `specs` keeps the opt-in quiet status: disabled or empty specs read exactly as they did before. */
export interface SpecsStatusFields {
  specs?: SpecsStatus & { missingBlockHint?: boolean };
  unavailable?: SpecsUnavailableReason;
}

export function specsStatusFields(reply: SpecStatusReply, hintShown: boolean): SpecsStatusFields {
  if (!reply.status) return {};
  const missingBlockHint = !hintShown && reply.missingBlock === true;
  return { specs: { ...reply.status, ...(missingBlockHint ? { missingBlockHint: true } : {}) } };
}

/** One sentence for a caller whose inspection did not happen; the CLI text view has no line for it, the JSON does. */
export function specsUnavailableText(reason: SpecsUnavailableReason): string {
  switch (reason) {
    case "busy": return "another specs inspection is running; run ahub status again";
    case "timeout": return "the specs inspection ran out of time; run ahub status again";
    case "failed": return "the specs inspection failed; see the hub log";
    case "changed": return "the specification configuration changed while specs were being read; run ahub status again";
  }
}
