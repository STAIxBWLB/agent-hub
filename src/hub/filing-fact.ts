import type { Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { SdlcReceipt } from "./sdlc.ts";

/** #2693: who filed which full head of which PR. Written once on the accepted `done`, never rewritten, never projected publicly. */
export interface FilingFact { repo: string; pr: number; head: string; by: PeerId; kind: "change" | "evidence" }

type PrLink = Pick<SdlcReceipt, "repo" | "pr">;
/**
 * One completion while it is under way, as it was when it was called. `link`: the PR it was called for, the card's own or the one the
 * hub found for it. `head`: the commit its refs name, and nothing else. `linking`: the completion itself is writing that link to the card.
 */
export interface Filing { task?: number; link?: PrLink; head?: string; linking?: boolean; moved?: boolean; checking?: boolean }

const prKey = (link: PrLink | undefined): string => link?.pr ? `${link.repo?.toLowerCase()}#${link.pr}` : "";

/**
 * Called for every committed write of a card. Any change of the card's PR that the completion does not write itself ends the filing's
 * identity for good, even if it is changed back or is the PR the hub found.
 */
export function noteRelink(filing: Filing, task: Task, previous: Task | undefined): void {
  if (filing.task === task.id && !filing.linking && prKey(task.sdlc) !== prKey(previous?.sdlc)) filing.moved = true;
}

/** Runs the completion's own write of the PR it was called for. */
export function linking<T>(filing: Filing, write: () => T): T {
  filing.linking = true;
  try { return write(); } finally { filing.linking = false; }
}

/** Called right before the write, with the card as it is then. The caller keeps private cards out. */
export function filingFact(task: Task, by: PeerId, filing: Filing): FilingFact | undefined {
  const { link, head, moved } = filing;
  if (moved || prKey(task.sdlc) !== prKey(link) || !link?.repo || !link.pr || !head || !/^[a-f0-9]{40}$/.test(head)) return undefined;
  // A check alone is evidence about a change; a test card that plans paths writes the change itself.
  const kind = task.class === "test" && !task.plan?.paths?.length ? "evidence" : "change";
  return { repo: link.repo, pr: link.pr, head, by: by === USER ? task.owner ?? USER : by, kind };
}
