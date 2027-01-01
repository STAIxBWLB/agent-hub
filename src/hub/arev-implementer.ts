// #2595: whose change a run reviews, and whether a record's reviewer is independent of that peer. arev-review.ts applies these rules.
import { packetSettings, type ReviewRecordV1 } from "@staix/agent-review/core";
import { modelVendorOf } from "../adapters/registry.ts";
import type { Task } from "./board-types.ts";

export const unknownImplementer = (task: Task) => `Task #${task.id} gets no AREV verdict: it verifies PR #${task.sdlc?.pr}, and the filed tasks do not name exactly one implementer of that PR. Next step: the PR's implementer files the implementation task for PR #${task.sdlc?.pr} with hub_task_done; if two peers filed one, the person cancels the task that is not the change. The hub retries on its next pass; hub_review is the override.`;

/**
 * #2595: AREV checks independence against the implementer a record names. When another peer wrote the change, apply the same rule to that peer:
 * gate.ts of @staix/agent-review, where `allowed` is its `[gate] same_family = "allow"`. A record that names the writer was judged by the gate itself.
 * ponytail: a copy, because the AREV core does not export the rule. Import it once the core does.
 */
export function independentOf(reviewer: ReviewRecordV1["reviewer"], implementer: string, allowed: () => boolean): boolean {
  if (reviewer.implementer === undefined || reviewer.implementer === implementer) return true;
  const theirs = modelVendorOf(implementer), names = [modelVendorOf(reviewer.id), modelVendorOf(reviewer.modelFamily)].filter(name => name !== undefined);
  const same = reviewer.id === implementer || theirs !== undefined && names.includes(theirs);
  return same ? reviewer.sameFamilyFallback && allowed() : names.length > 0 && !reviewer.sameFamilyFallback || allowed();
}

/** Whether REVIEW.md at the record's own merge base allows a same-family review. */
export function sameFamilyAllowed(cwd: string, packet: ReviewRecordV1["packet"]): boolean {
  return packet.subject.mergeBase !== undefined && packetSettings(cwd, { packet } as Parameters<typeof packetSettings>[1]).sameFamily === "allow";
}
