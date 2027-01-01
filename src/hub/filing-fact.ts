import type { Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { ReviewReadiness, SdlcReceipt } from "./sdlc.ts";

/** #2693: who filed which full head of which PR. Written once on the accepted `done`, never rewritten, never projected publicly. */
export interface FilingFact { repo: string; pr: number; head: string; by: PeerId; kind: "change" | "evidence" }

type PrLink = Pick<SdlcReceipt, "repo" | "pr">;
/**
 * One completion while it is under way. `link`: the PR it was called for, the card's own or the one the hub found for it. `named`: the
 * commit it names, or the reviewed head a re-file was verified against. `gateHead`: the PR head `done()`'s gate read. `linking`: the
 * completion itself is writing that link to the card.
 */
export interface Filing { task?: number; link?: PrLink; named?: string; gateHead?: string; linking?: boolean; moved?: boolean; checking?: boolean }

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

const fullSha = (value: string | undefined): value is string => !!value && /^[a-f0-9]{40}$/.test(value);

/**
 * The head a filing names: its own full commit, else the card's commit, if each PR head the admission and the lifecycle gate read
 * for this completion is that commit. A short commit, a read the admission could not match, or no read at all is no identity.
 */
function filedHead(task: Task, named: string | undefined, admission: ReviewReadiness | undefined, gateHead: string | undefined): string | undefined {
  const commit = named ?? task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead;
  if (!fullSha(commit)) return undefined;
  if (named) return commit;
  if (admission?.blockers.includes("review head changed")) return undefined;
  const read = [admission?.head, gateHead].filter(head => head !== undefined);
  return read.length && read.every(head => head === commit) ? commit : undefined;
}

/** Called right before the write, with the card as it is then and the reads the completion was admitted on. The caller keeps private cards out. */
export function filingFact(task: Task, by: PeerId, { link, named, moved }: Filing, admission: ReviewReadiness | undefined, gateHead: string | undefined): FilingFact | undefined {
  const head = filedHead(task, named, admission, gateHead);
  if (moved || prKey(task.sdlc) !== prKey(link) || !link?.repo || !link.pr || !head) return undefined;
  // A check alone is evidence about a change; a test card that plans paths writes the change itself.
  const kind = task.class === "test" && !task.plan?.paths?.length ? "evidence" : "change";
  return { repo: link.repo, pr: link.pr, head, by: by === USER ? task.owner ?? USER : by, kind };
}
