import type { Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { SdlcGh, SdlcReceipt } from "./sdlc.ts";

/** #2693: who filed which full head of which PR. Written once on the accepted `done`, never rewritten, never projected publicly. */
export interface FilingFact { repo: string; pr: number; head: string; by: PeerId; kind: "change" | "evidence" }

type PrLink = Pick<SdlcReceipt, "repo" | "pr">;
/**
 * One completion while it is under way, as it was when it was called. `link`: the PR it was called for, the card's own or the one the
 * hub found for it. `named`: the commit it names. `recorded`: the commit the card recorded. `heads`: every PR head GitHub returned for
 * it (`watchHeads`). `linking`: the completion itself is writing that link to the card.
 */
export interface Filing { task?: number; link?: PrLink; named?: string; recorded?: string; heads?: Set<string>; linking?: boolean; moved?: boolean; checking?: boolean }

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
 * The GitHub runner of one completion: it notes every PR head a reply carries, so a head counts even when the gate that asked for it
 * drops its evidence. A reply whose newest commit is not its head counts as both, and one that names no newest commit as an unknown head. Only reads of the card's own PR go through it.
 */
export function watchHeads(filing: Filing | undefined, gh: SdlcGh): SdlcGh {
  if (!filing) return gh;
  return async (...args) => {
    const reply = await gh(...args);
    if (reply.code !== 0) return reply;
    try {
      const body = JSON.parse(reply.stdout), pr = body?.data?.repository?.pullRequest ?? body, commits = pr?.commits?.nodes;
      const newest = pr?.commits === undefined || commits?.length > 1 ? undefined : commits?.[0]?.commit?.oid ?? "";
      for (const head of [pr?.headRefOid, newest]) if (typeof head === "string") (filing.heads ??= new Set()).add(head);
    } catch { /* Not a PR reply; its reader judges it. */ }
    return reply;
  };
}

/**
 * The head a filing names: its own full commit, else the commit the card recorded when it was called, if GitHub returned that head
 * and no other while it ran. A short commit, or no read at all, is no identity.
 */
function filedHead({ named, recorded, heads }: Filing): string | undefined {
  const commit = named ?? recorded;
  return fullSha(commit) && (named || heads?.size === 1 && heads.has(commit)) ? commit : undefined;
}

/** Called right before the write, with the card as it is then. The caller keeps private cards out. */
export function filingFact(task: Task, by: PeerId, filing: Filing): FilingFact | undefined {
  const { link, moved } = filing, head = filedHead(filing);
  if (moved || prKey(task.sdlc) !== prKey(link) || !link?.repo || !link.pr || !head) return undefined;
  // A check alone is evidence about a change; a test card that plans paths writes the change itself.
  const kind = task.class === "test" && !task.plan?.paths?.length ? "evidence" : "change";
  return { repo: link.repo, pr: link.pr, head, by: by === USER ? task.owner ?? USER : by, kind };
}
