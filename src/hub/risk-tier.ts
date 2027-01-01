import type { Task } from "./board-types.ts";
import { USER } from "./envelope.ts";
import { configPathList, matchConfigPath } from "./eval-gate.ts";
import { completePlanInventory } from "./plan-conformance.ts";

/**
 * #1645 T1: the risk tier of a filed change, derived from its complete file inventory. Pure: no clock, no I/O, no board, and never
 * the worktree. `[risk]` in `.agenthub/sdlc.toml` names the paths that make a change `high` and the ones that keep it `low`; a path
 * no pattern names is `medium`, and a path `[security]` names is always `high`, so a project with a security table can never derive
 * `low` from a change the security pass treats as sensitive. The tier names are this repository's closed set, never a model's word for one, and they stay
 * unexported: the one place outside this file that spells a tier's rules is `riskMinimum`, which the verdict, the plan review and the merge gate all read
 * (#1645 T3).
 */
const RISK_TIERS = ["low", "medium", "high"] as const;
type RiskTier = (typeof RISK_TIERS)[number];
/** Globs only, in the `config_paths` pattern language: no model call ever decides a tier. */
export interface RiskPolicy { high: string[]; low: string[] }

/**
 * Validated at load, like `securityPolicy`: unknown fields, a non-table, an empty table, a repeated pattern or a pattern outside the
 * language are refused with the language spelled out, because these names are printed back in review requests and merge gates.
 */
export function riskPolicy(value: unknown): RiskPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("sdlc.risk: expected a table with high and low");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (key !== "high" && key !== "low") throw new Error(`sdlc.risk.${key}: unknown field (use high and low)`);
  if (raw.high === undefined && raw.low === undefined) throw new Error("sdlc.risk: name at least one of high and low (for example high = [\"src/hub/sdlc-merge.ts\"], low = [\"docs/**\"])");
  const high = raw.high === undefined ? [] : configPathList(raw.high, "sdlc.risk.high");
  const low = raw.low === undefined ? [] : configPathList(raw.low, "sdlc.risk.low");
  const both = high.find(pattern => low.includes(pattern));
  if (both !== undefined) throw new Error(`sdlc.risk: "${both}" is named in both high and low`);
  return { high, low };
}

/** What a filing recorded: the tier, the head it was derived for, and how many changed paths decided it. A tier for another head is never read. */
export interface RiskRecord { tier: RiskTier; head: string; matched: number }

/** The lifecycle receipt a re-file starts from: the tier it carried belonged to the head that filing replaced, so it is dropped rather than read across heads. */
export function withoutRisk<T extends object>(receipt: T | undefined): Omit<T, "risk"> | undefined {
  if (!receipt) return undefined;
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(receipt)) if (key !== "risk") rest[key] = value;
  return rest as Omit<T, "risk">;
}

/**
 * `undefined` when no `[risk]` table exists (the project keeps today's behaviour), when the inventory is incomplete or unreadable
 * (never `medium` by default: an unreadable change is not a classified one), when the PR changed no file at all, or when the evidence
 * belongs to a head other than the one being filed: a tier is a statement about one inventory, so it is never carried across heads.
 */
export function deriveRiskTier(policy: RiskPolicy | undefined, securityPaths: readonly string[], evidence: { head: string; paths: readonly string[]; pathsComplete?: boolean; typesComplete?: boolean } | undefined, head: string | undefined): RiskRecord | undefined {
  if (!policy || !evidence || !head || evidence.head !== head) return undefined;
  const inventory = completePlanInventory(evidence);
  if (inventory === undefined || !inventory.length) return undefined;
  const matching = (patterns: readonly string[]): number => inventory.filter(path => patterns.some(pattern => matchConfigPath(pattern, path))).length;
  const high = matching([...securityPaths, ...policy.high]);
  if (high) return { tier: "high", head: evidence.head, matched: high };
  const low = matching(policy.low);
  if (low === inventory.length) return { tier: "low", head: evidence.head, matched: low };
  return { tier: "medium", head: evidence.head, matched: inventory.length - low };
}

/** The one-review floor of the workspace lifecycle: no tier and no plan goes below it (#1645, "Family constraint"). */
const RISK_REVIEW_FLOOR = 1;

/**
 * #1645 T3: what one tier owes. The floor is one reviewer on every tier and this file is the only place it is spelled, so raising it moves
 * the verdict check, the plan-review report, the review request, the brief and the merge gate together. `high` adds a verifier card, which is
 * a task of class `test` (docs/sdlc.md's own lifecycle table gives that stage the acting role verifier/reviewer) owned by a peer other than
 * the implementer. That is the person's table of 2026-11-25 and nothing else.
 */
interface RiskMinimum { reviewers: number; verifier: boolean }
export function riskMinimum(tier: RiskTier, verificationOnly = false): RiskMinimum {
  return { reviewers: RISK_REVIEW_FLOOR, verifier: tier === "high" && !verificationOnly };
}

/**
 * A board card as the verdict check sees it: only the fields that say which change it verified and for whom. A verifier is identified by what
 * the board already records and never by a new field - class `test`, the subject's repository and branch, the filed head in `refs.commit`, an
 * approved state and another peer's owner - so #1645 T3 invents no card shape and no board column.
 */
export interface RiskCard { id: number; class: string; state: string; owner: string | null; repo?: string; branch?: string; commit?: string; pr?: number }
/** The filed change a verifier answers to: its repository, branch and head, and whoever implemented it. */
interface RiskSubject { repo?: string; branch?: string; head?: string; implementer: string | null; pr?: number; verificationOnly?: boolean }

function matchesChange(card: RiskCard, subject: RiskSubject): boolean {
  return !!subject.head && card.class === "test" && card.owner !== null && card.owner !== subject.implementer
    && card.commit === subject.head && (subject.branch === undefined || card.branch === subject.branch)
    && (subject.repo === undefined || card.repo === undefined || card.repo.toLowerCase() === subject.repo.toLowerCase())
    && (subject.pr === undefined || card.pr === undefined || card.pr === subject.pr);
}

/** What a card submits: a test card with no change plan brings evidence for someone else's change (#2595). */
export function filingRole(card: Pick<Task, "class" | "plan">): "change" | "evidence" {
  return card.class === "test" && !card.plan?.paths?.length ? "evidence" : "change";
}

/** A high-risk test filing with no change plan is evidence only. Never let it
 * initiate a merge, even if the change is withdrawn while a review is mirrored. */
export function isVerifierFiling(card: Task): boolean {
  return filingRole(card) === "evidence" && !!card.sdlc?.risk
    && riskMinimum(card.sdlc.risk.tier).verifier;
}

/** Whether another card belongs to the same repository and PR. */
function sharesPr(task: Task, other: Task): boolean {
  return other.id !== task.id && task.sdlc?.pr !== undefined && other.sdlc?.pr === task.sdlc.pr
    && other.sdlc.repo?.toLowerCase() === task.sdlc.repo?.toLowerCase();
}

/**
 * The task's filing of this head: who owned the task then, and what it submitted. A later owner did not write it, a later plan does not change
 * what was filed, and an accepted card that only names the commit filed nothing. A filing older than `filedAs` is read from the card as it is now.
 */
function filingOf(task: Task, head: string): { by: string | undefined; as: "change" | "evidence" } | undefined {
  const at = task.history.findLastIndex(entry => entry.event === "done"), done = task.history[at];
  if (!done || (done.requestHead ?? task.refs.commit) !== head) return undefined;
  return { as: done.filedAs ?? filingRole(task),
    by: done.by !== USER ? done.by : task.history.slice(0, at).findLast(entry => entry.owner)?.owner ?? task.owner ?? undefined };
}

/**
 * #2595: who wrote the change a review of this head judges. A verifier card's owner did not, so the card borrows the filer of the change filed
 * for the same PR at the same head; every other task, and any task without a PR, is its own change. `undefined`: the filed tasks do not name
 * exactly one implementer.
 */
export function implementerOf(task: Task, head: string, filed: (head: string) => readonly Task[]): string | undefined {
  if (task.sdlc?.pr === undefined) return task.owner ?? undefined;
  const own = filingOf(task, head), tier = task.sdlc.risk?.tier;
  if ((own?.as ?? filingRole(task)) === "change" || !tier || !riskMinimum(tier).verifier) return own?.by ?? task.owner ?? undefined;
  // This head needs a verifier, so evidence filed by another card is another verifier, whether or not that filing has recorded a tier.
  const filers = new Set(filed(head).filter(t => sharesPr(task, t)).map(t => filingOf(t, head))
    .map(filing => filing?.as === "change" ? filing.by : undefined).filter(name => name !== undefined));
  return filers.size === 1 ? [...filers][0] : undefined;
}

/** #2322: infer a verification from two actual filings. Evidence paths in refs are fine,
 * but a separate change plan, a different base or another empty verifier cannot qualify. */
export function verifiesHighChange(card: Task, subject: Task, head: string): boolean {
  if (!isVerifierFiling(card) || card.id === subject.id || (card.state !== "approved" && card.state !== "in_review")
    || !card.reviewer || !card.owner || card.owner === card.reviewer
    || card.plan?.out_of_scope?.length || card.plan?.base && card.plan.base !== head
    || !card.sdlc?.repo || !card.sdlc.pr || !card.refs.commit || card.refs.commit !== head
    || card.refs.repo && card.refs.repo.toLowerCase() !== card.sdlc.repo.toLowerCase()
    || (subject.state !== "in_review" && subject.state !== "approved")
    || !subject.owner || !subject.sdlc?.repo || !subject.sdlc.pr
    || subject.refs.commit !== head || subject.sdlc.risk?.head !== head || !riskMinimum(subject.sdlc.risk.tier).verifier
    || subject.class === "test" && !subject.plan?.paths?.length) return false;
  // Approval of the change may race a second verifier already filed against it.
  // An unrelated test filed after approval cannot claim the earlier review window.
  if (subject.state === "approved") {
    const approval = subject.history.findLast(h => h.event === "approved");
    const filing = card.history.findLast(h => h.event === "done");
    if (!approval || !filing || filing.at > approval.at || (approval.reviewedHead ?? subject.sdlc.reviewedHead) !== head) return false;
  }
  return matchesChange({ id: card.id, class: card.class, owner: card.owner, state: card.state,
    repo: card.sdlc.repo, pr: card.sdlc.pr, branch: card.refs.branch, commit: card.refs.commit },
    { repo: subject.sdlc.repo, pr: subject.sdlc.pr, branch: subject.refs.branch, head, implementer: subject.owner });
}

/**
 * The approved verifier card of this exact change, or `undefined`. What identifies a card is the head it verified: `refs.commit` must be the filed
 * head, and a card for an older head is never one because a tier is a statement about one head. The branch narrows it to the same change when the
 * filing named one; a task filed without `refs.branch` is matched by repository and head instead, so it can still satisfy its tier (a change filed
 * that way would otherwise owe a card no proposal could satisfy).
 */
function riskVerifier(cards: readonly RiskCard[], subject: RiskSubject): RiskCard | undefined {
  return cards.find(card => card.state === "approved" && matchesChange(card, subject));
}

/** What the receipt's tier says about the head being judged, with the verifier the board holds for it. `undefined` for another head, never a carried tier. */
export interface RiskView { tier: RiskTier; head: string; matched: number; repo?: string; branch?: string; minimum: RiskMinimum; verifier?: { id: number; owner: string | null } }
export function riskView(risk: RiskRecord | undefined, cards: readonly RiskCard[], subject: RiskSubject): RiskView | undefined {
  if (!risk || risk.head !== subject.head) return undefined;
  const minimum = riskMinimum(risk.tier, subject.verificationOnly);
  const verifier = minimum.verifier ? riskVerifier(cards, subject) : undefined;
  return { tier: risk.tier, head: risk.head, matched: risk.matched, ...(subject.repo ? { repo: subject.repo } : {}), ...(subject.branch ? { branch: subject.branch } : {}), minimum, ...(verifier ? { verifier: { id: verifier.id, owner: verifier.owner } } : {}) };
}

/**
 * #1645 T3, AC3 and AC5's display: what this head owes its tier and whether the board holds it, in one line the review request, the brief, the
 * task view and a verdict's note all print. The command that supplies a missing card is not here: a refusal writes its own continuation, and
 * `scripts/refusal-inventory.ts` reads a command only from the site that throws it.
 */
export function riskLine(view: RiskView): string {
  const decided = `${view.matched} path${view.matched === 1 ? "" : "s"} decided it`;
  const owes = view.minimum.verifier ? "one reviewer plus a verifier card by another peer" : "one reviewer";
  if (view.minimum.verifier && !view.verifier) return `risk ${view.tier} (${decided}); minimum ${owes}; no verifier card by another peer is approved at this head`;
  const met = view.verifier ? `; verifier card ${view.verifier.id} is approved` : "";
  return `risk ${view.tier} (${decided}); minimum ${owes}${met}`;
}

/**
 * #1645 T4, AC5: a plan's `review` metadata is cost metadata and may ask for more than the floor, never less. No tier exists before a filed
 * inventory, so the plan-review report compares against the floor; where a tier does exist (the review request and the merge gate) the caller
 * passes that tier's minimum, because `high` owes the verifier card as well.
 */
export function riskPlanFloor(review: { scope?: string; reviewers?: number } | undefined, minimum: RiskMinimum = riskMinimum("low")): string | undefined {
  const asked = review?.scope === "none" ? 0 : review?.reviewers;
  if (asked === undefined || asked >= minimum.reviewers) return undefined;
  const owes = `${minimum.reviewers} reviewer${minimum.reviewers === 1 ? "" : "s"}${minimum.verifier ? " plus a verifier card" : ""}`;
  return `plan review asked for ${asked} reviewer${asked === 1 ? "" : "s"}, below the minimum of ${owes}`;
}
