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
