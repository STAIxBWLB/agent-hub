import type { Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { ReviewReadiness, SdlcReceipt } from "./sdlc.ts";

/** #2693: who filed which full head of which PR. Written once on the accepted `done`, never rewritten, never projected publicly. */
export interface FilingFact { repo: string; pr: number; head: string; by: PeerId; kind: "change" | "evidence" }

/** What `done()` knows of a filing's identity: the PR it was called for, and its head once named or read. */
export interface FiledIdentity { link?: Pick<SdlcReceipt, "repo" | "pr">; head?: string }

/** Drops the filing's link for good once a view of the card names another PR, so no read of that PR can reach the fact. */
export function sameFiledPr(filed: FiledIdentity, task: Task): Task {
  if (task.sdlc?.pr !== filed.link?.pr || task.sdlc?.repo?.toLowerCase() !== filed.link?.repo?.toLowerCase()) filed.link = undefined;
  return task;
}

const fullSha = (value: string | undefined): value is string => !!value && /^[a-f0-9]{40}$/.test(value);

/**
 * The head a filing names: `submitted`, its own full commit or the reviewed head a re-file was verified against, else the one
 * the admission, or `gate`, the lifecycle gate before it, read and matched with the card. A short commit or a head the read did
 * not match is no identity.
 */
export function filedHead(task: Task, submitted: string | undefined, admission: ReviewReadiness | undefined, gate: string | undefined): string | undefined {
  if (submitted) return fullSha(submitted) ? submitted : undefined;
  if (admission?.blockers.some(blocker => blocker.startsWith("review head"))) return undefined;
  const head = admission?.head ?? (gate === (task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead) ? gate : undefined);
  return fullSha(head) ? head : undefined;
}

/** The caller keeps private cards out. */
export function filingFact(task: Task, by: PeerId, { link, head }: FiledIdentity): FilingFact | undefined {
  if (!link?.repo || !link.pr || !head) return undefined;
  // A check alone is evidence about a change; a test card that plans paths writes the change itself.
  const kind = task.class === "test" && !task.plan?.paths?.length ? "evidence" : "change";
  return { repo: link.repo, pr: link.pr, head, by: by === USER ? task.owner ?? USER : by, kind };
}
