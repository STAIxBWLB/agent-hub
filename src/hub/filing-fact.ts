import type { Task } from "./board-types.ts";
import { USER, type PeerId } from "./envelope.ts";

/** #2693: who filed which full head of which PR. Written once on the accepted `done`, never rewritten, never projected publicly. */
export interface FilingFact { repo: string; pr: number; head: string; by: PeerId; kind: "change" | "evidence" }

/**
 * `task`: the card exactly as the accepted `done` stores it, so the fact and the entry name one PR whoever linked it. `head`: the
 * commit the filing itself named, and nothing else. The caller keeps private cards out.
 */
export function filingFact(task: Task, by: PeerId, head: string | undefined): FilingFact | undefined {
  const { repo, pr } = task.sdlc ?? {};
  if (!repo || !pr || !head || !/^[a-f0-9]{40}$/.test(head)) return undefined;
  return { repo, pr, head, by: by === USER ? task.owner ?? USER : by, kind: filingKind(task) };
}

/** A check alone is evidence about a change; a test card that plans paths writes the change itself. */
export function filingKind(task: Task): FilingFact["kind"] {
  return task.class === "test" && !task.plan?.paths?.length ? "evidence" : "change";
}

const fullHead = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

/** The head of the last recorded review of this card. */
export function reviewedTaskHead(task: Task): string | undefined {
  return [task.sdlc?.reviewedHead, task.history.findLast(entry => (entry.event === "approved" || entry.event === "changes_requested") && fullHead(entry.reviewedHead))?.reviewedHead].find(fullHead);
}

/**
 * #2703: the head a filed card already holds. `hub_task_done`, the board and the AREV notice all ask here whether a filing names a new one: the full commit its filing named, or the one a
 * review is recorded for. A head that only the receipt names was never filed, so a card in review takes it. An approved card does not.
 */
export function heldHead(task: Task): string | undefined {
  return [task.refs.commit, reviewedTaskHead(task), ...(task.state === "approved" ? [task.sdlc?.head, task.sdlc?.localHead] : [])].find(fullHead);
}
