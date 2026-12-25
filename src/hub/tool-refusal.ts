import { sanitize } from "./envelope.ts";

/** A hub guard proved this request was refused before any task or board effect (screen telemetry is allowed). Never wrap arbitrary failures in this type. */
export class PreEffectToolRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreEffectToolRefusal";
  }
}

/**
 * #2295: a hub guard refused this request on a path where the effect may already exist (the done path, after the managed commit). Its text is
 * the hub's own explanation, so a receipt may show it as completion-refused detail, sanitized and capped. Never wrap arbitrary failures in this
 * type and never throw it before an effect: use PreEffectToolRefusal there.
 */
export class HubGuardRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HubGuardRefusal";
  }
}

/**
 * #2002 S1a: a throw that runs after its effect may already exist carries one of these codes. The optional completion refusal detail is private to the calling receipt.
 * One code per site (file:line on main a8f004b47): commit-push-failed (tasks.ts:5873), authority-changed (tasks.ts:5876, 5913, 5915),
 * origin-changed (tasks.ts:5883, 5889), pr-identity-unavailable (tasks.ts:5885-5887), completion-refused (tasks.ts:6146),
 * check-commit-failed (tasks.ts:5911), check-unavailable (task-ops.ts:171), check-runner-busy and check-runner-refused
 * (task-ops.ts:180, by its own busy branch).
 */
export type PostEffectCause =
  | "review-board-write-failed"
  | "commit-push-failed"
  | "authority-changed"
  | "origin-changed"
  | "pr-identity-unavailable"
  | "completion-refused"
  | "check-commit-failed"
  | "check-unavailable"
  | "check-runner-busy"
  | "check-runner-refused";

/** The one wording a receipt or a log line may show for a cause. Fixed text, never interpolated. */
export const POST_EFFECT_CAUSE_TEXT: Record<PostEffectCause, string> = {
  "review-board-write-failed": "AREV recorded the decision. Board update failed. Check the board before retrying the same request to finish it.",
  "commit-push-failed": "the hub could not confirm its commit or push; verify the branch head and the remote before relying on the commit",
  "authority-changed": "task authority changed after the commit; read the task before retrying",
  "origin-changed": "the project origin changed after the push; check the origin before retrying",
  "pr-identity-unavailable": "the pull request identity is unavailable after the push; inspect the task before retrying",
  "completion-refused": "the worktree was committed before completion was refused; check hub_task_show and the task pull request before re-filing",
  "check-commit-failed": "the hub could not confirm the managed check worktree commit or push; check the worktree branch and the remote before retrying",
  "check-unavailable": "the check runner or the task authority changed after the commit; read the task before retrying",
  "check-runner-busy": "the check runner is busy; the commit is recorded, retry hub_check_start",
  "check-runner-refused": "the check runner refused the check; the commit is recorded, retry hub_check_start",
};

const RECEIPT_DETAIL_CAP = 512;

/** The error message stays fixed so ordinary error handlers cannot expose caller receipt detail. */
export class PostEffectFailure extends Error {
  readonly cause: PostEffectCause;
  #receiptDetail?: string;
  #ownerVerified = false;

  /** `ownerVerified`: Tasks read the board at this refusal and found the caller still owning a task that is not private, on a turn that is not private. */
  static completionRefused(refusal: PreEffectToolRefusal | HubGuardRefusal, ownerVerified = false): PostEffectFailure {
    const failure = new PostEffectFailure("completion-refused");
    failure.#ownerVerified = ownerVerified;
    const text = sanitize(refusal.message).toWellFormed();
    const marker = " [...truncated...] ";
    const available = RECEIPT_DETAIL_CAP - marker.length;
    const prefixLength = Math.floor(available / 2);
    failure.#receiptDetail = text.length <= RECEIPT_DETAIL_CAP ? text
      : (text.slice(0, prefixLength) + marker + text.slice(-(available - prefixLength))).toWellFormed();
    return failure;
  }

  get receiptDetail(): string | undefined { return this.#receiptDetail; }

  /**
   * The same detail, only when Tasks verified owner and privacy at the refusal. A handler that puts its answer into model input (the local
   * worker) reads this one: a privacy flag it captured before the call cannot see a policy that tightened while the call ran.
   */
  get ownerDetail(): string | undefined { return this.#ownerVerified ? this.#receiptDetail : undefined; }

  constructor(cause: PostEffectCause) {
    super(POST_EFFECT_CAUSE_TEXT[cause]);
    this.name = "PostEffectFailure";
    this.cause = cause;
  }
}
