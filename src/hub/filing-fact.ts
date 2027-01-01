import type { Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { PrEvidence, ReviewReadiness, SdlcReceipt } from "./sdlc.ts";

/** #2693: who filed which full head of which PR. Written once on the accepted `done`, never rewritten, never projected publicly. */
export interface FilingFact { repo: string; pr: number; head: string; by: PeerId; kind: "change" | "evidence" }

/** The PR link and head `done()` bound together. The card can be linked to another PR before its `done` is written. */
export interface FiledIdentity { link?: PrLink; head?: string }
type PrLink = Pick<SdlcReceipt, "repo" | "pr">;

const fullSha = (value: string | undefined): value is string => !!value && /^[a-f0-9]{40}$/.test(value);

/** The PR head the admission, or without one the gate, read. */
export const headRead = (admission: ReviewReadiness | undefined, gate: PrEvidence | undefined): string | undefined => admission ? admission.head : gate?.head;

/**
 * The head a filing names: `submitted`, its own full commit or the reviewed head a re-file was verified against, else the one
 * the admission (or, without a reviewer, the approval gate) read and matched with the card. A short commit or a head the read
 * did not match is no identity.
 */
export function filedHead(task: Task, submitted: string | undefined, admission: ReviewReadiness | undefined, gate: PrEvidence | undefined): string | undefined {
  if (submitted) return fullSha(submitted) ? submitted : undefined;
  const head = admission
    ? admission.blockers.some(blocker => blocker.startsWith("review head")) ? undefined : admission.head
    : gate?.head === (task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead) ? gate?.head : undefined;
  return fullSha(head) ? head : undefined;
}

/** `admitted` is the PR the completion was admitted for; the card may name another one by now. The caller keeps private cards out. */
export function filingFact(task: Task, by: PeerId, admitted: PrLink | undefined, head: string | undefined): FilingFact | undefined {
  if (!admitted?.repo || !admitted.pr || !head) return undefined;
  // A check alone is evidence about a change; a test card that plans paths writes the change itself.
  const kind = task.class === "test" && !task.plan?.paths?.length ? "evidence" : "change";
  return { repo: admitted.repo, pr: admitted.pr, head, by: by === USER ? task.owner ?? USER : by, kind };
}
