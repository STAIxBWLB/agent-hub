import type { Filing, HistoryEntry, Task, TaskRefs } from "./board.ts";
import { checklistOf, nextStep, type SdlcConfig, type SdlcReceipt, type SdlcStatus } from "./sdlc.ts";

/** #2380: whether a completion names a file change, which owes a PR, or none, which has no PR to show. */
export interface FilingKind {
  noChange: boolean;
  /** Why this task owes a PR, and the next step for whoever makes the call. */
  reason?: string;
}

interface FilingInput {
  task: Task;
  /** The refs of a completion being made; unset while a stored filing or an open task is read. */
  submitted?: TaskRefs;
  /** Build work by class or stage, or a filing stored as such: it always owes a PR, split or not. */
  build: boolean;
  /** What the latest filing was stored as, for a task that is filed already. */
  filed?: Filing;
  /** The head a verdict recorded, from the receipt or the history; a later filing can inherit it. */
  reviewedHead?: string;
  /** Whether the project's lifecycle has completions without a change at all. */
  supported: boolean;
  isPii: (task: Task) => boolean;
}

/** Only `enforce` with the built-in stages. A project's own stage gates may ask for PR evidence anywhere, so there every task owes it as before. */
export const headlessFilings = (config: SdlcConfig | undefined): boolean => config?.mode === "enforce" && !config.definitions && !config.workflow;

const NO_TOOL = "(without that tool, ask its reviewer or a person with hub_send to record it)";
const REFILE = "call hub_task_done again with refs.commit set to the PR's full head SHA";
const OPEN_PR = `open its PR, record it with hub_sdlc_record ${NO_TOOL}, then ${REFILE}`;
// At a verdict the caller is the reviewer or a person, and only the owner can file again.
const ASK_OWNER = `request changes so its owner can open the PR, have it recorded with hub_sdlc_record and ${REFILE}`;
const CANCEL = "ask the conductor or a person to cancel it";

/** Only recorded facts decide, and they are all on the card itself: an unknown never counts as "no change". */
export function filingKind({ task, submitted, build, filed, reviewedHead, supported, isPii }: FilingInput): FilingKind {
  const record = filed ? ASK_OWNER : OPEN_PR, owes = (why: string, otherwise: string) => ({ noChange: false, reason: `${why}: ${record}, or ${otherwise}` });
  // The hub reads no PR for a private task. The text is the same for every one, so it says nothing about this one.
  if (isPii(task)) return { noChange: false, reason: `the hub reads no PR for a private task, so enforce cannot settle one: ${CANCEL}` };
  const refs = { ...task.refs, ...submitted }, receipt = task.sdlc;
  const named = [refs.commit && "refs.commit", refs.branch && "refs.branch", receipt?.pr && `PR #${receipt.pr}`,
    (reviewedHead || receipt?.localHead || receipt?.head || receipt?.reviewedHead || receipt?.redFirst) && "a recorded head",
    checklistOf(receipt) && "a criteria checklist, which counts only at a PR head"].filter(Boolean);
  if (named.length) return owes(`this task names a change (${named.join(", ")})`, `${CANCEL} if there is none`);
  if (build) return owes("this task counts as build work (its class, its stage or an earlier filing) and owes a PR", `${CANCEL} if the work landed elsewhere`);
  if (task.plan?.paths?.length) return owes("this task names a change (plan.paths)", `${CANCEL} and propose a card that has no plan.paths`);
  if (!supported) return owes("this project's own lifecycle stages ask every task for a PR", CANCEL);
  if (filed && filed !== "no_change") return { noChange: false, reason: "this filing was stored as a change (it named one then, or was made outside enforce with the built-in stages): request changes so its owner can call hub_task_done again" };
  return { noChange: true };
}

/** The completion that `task` stands on. */
export const lastFiling = (task: Task): HistoryEntry | undefined => task.history.findLast(entry => entry.event === "done");
/** An approval of a card filed without a change, with no reviewed head: it judged the outcome, so nothing recorded later may turn it into a review of code. */
export function approvedWithoutChange(task: Task): boolean {
  const decision = task.history.findLast(entry => ["approved", "merged outside the hub", "done"].includes(entry.event));
  return task.state === "approved" && lastFiling(task)?.filing === "no_change" && decision?.event !== "merged outside the hub" && !decision?.reviewedHead;
}
/** Whether a receipt adds or changes what only a PR has. Repeating what is stored is no change, and the issue and stage stay free. */
export const recordsChange = (next: SdlcReceipt, stored: SdlcReceipt | undefined): boolean =>
  ([row => row?.pr, row => row?.head, row => row?.localHead, row => row?.localResult, row => row?.reviewedHead, row => row?.redFirst, checklistOf] as ((row: SdlcReceipt | undefined) => unknown)[])
    .some(read => JSON.stringify(read(next)) !== JSON.stringify(read(stored)));
export const UNREADABLE_WORKTREE = "the task worktree record cannot be read, so the hub cannot tell whether this task left a change; ask the conductor or a person to check .worktrees and the record file, then call hub_task_done again";

/** What a task without a change cannot have. Every other lifecycle blocker still applies to it. */
const PR_ONLY = new Set(["PR identity missing", "current PR evidence unknown"]);
export const withoutPrBlockers = (blockers: readonly string[]): string[] => blockers.filter(blocker => !PR_ONLY.has(blocker));
/** The lifecycle as the gate reads it for a task without a change, so a status never asks for what the gate does not. */
export function withoutPrStatus(status: SdlcStatus): SdlcStatus {
  const blockers = withoutPrBlockers(status.blockers);
  return { ...status, blockers, ready: !blockers.length, next: nextStep(blockers) ?? "this task names no change: its reviewer or a person judges the outcome" };
}
export const HEADLESS_NEXT = "this task names no change, so there is no head to review: call hub_review again without head, put new feedback in note and unmet, and in findings give only ids the task already carries";
/** In place of the code-scope line, whose exact-head CI and code findings such a task does not have. */
export const HEADLESS_CODE_SCOPE = "Your sandbox cannot run tests: this task names no change, so there is no head, code or CI to read. Judge its recorded outcome against the plan, put feedback in note and unmet, and in findings give only ids the task already carries.";
export const HEADLESS_WITHDRAWN = "Review the feedback, then call hub_task_done again: without a commit if the task still names no change, or open and record its PR first and set refs.commit to that PR's full head SHA.";
export const HEADLESS_APPROVAL = "Approved without a head: this task names no change.";
export const ISSUE_NEXT = `link this task's issue with hub_sdlc_record (repo and issue) ${NO_TOOL}, then make this call again`;
/** The built-in checklist line (and the dev profile's) about a diff, and what takes its place when there is none. */
export const CHECKLIST_CODE_LINE = "Map the changed signatures and call sites to {target}, and name each one that does not match.";
export const CHECKLIST_OUTCOME_LINE = "Compare the recorded outcome with {target}, and name each part that is missing.";
/** The same line for a reviewer the outcome is withheld from. */
export const CHECKLIST_EVIDENCE_LINE = "Check {target} against what you can read yourself: the task detail, its issue, paths and deliverables. The owner's outcome is withheld from you; if these do not settle it, request changes and name the evidence you need.";
