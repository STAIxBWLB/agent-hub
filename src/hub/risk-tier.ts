import type { HistoryEntry, Task } from "./board-types.ts";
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

/** A high-risk test filing with no change plan is evidence only. Never let it
 * initiate a merge, even if the change is withdrawn while a review is mirrored. */
export function isVerifierFiling(card: Task): boolean {
  return card.class === "test" && !card.plan?.paths?.length && !!card.sdlc?.risk
    && riskMinimum(card.sdlc.risk.tier).verifier;
}

/** What a verifier card and its change share, before any approval of the change is weighed. */
function filedAgainst(card: Task, subject: Task, head: string): boolean {
  if (!isVerifierFiling(card) || card.id === subject.id || (card.state !== "approved" && card.state !== "in_review")
    || !card.reviewer || !card.owner || card.owner === card.reviewer
    || card.plan?.out_of_scope?.length || card.plan?.base && card.plan.base !== head
    || !card.sdlc?.repo || !card.sdlc.pr || !card.refs.commit || card.refs.commit !== head
    || card.refs.repo && card.refs.repo.toLowerCase() !== card.sdlc.repo.toLowerCase()
    || (subject.state !== "in_review" && subject.state !== "approved")
    || !subject.owner || !subject.sdlc?.repo || !subject.sdlc.pr
    || subject.refs.commit !== head || subject.sdlc.risk?.head !== head || !riskMinimum(subject.sdlc.risk.tier).verifier
    || subject.class === "test" && !subject.plan?.paths?.length) return false;
  return matchesChange({ id: card.id, class: card.class, owner: card.owner, state: card.state,
    repo: card.sdlc.repo, pr: card.sdlc.pr, branch: card.refs.branch, commit: card.refs.commit },
    { repo: subject.sdlc.repo, pr: subject.sdlc.pr, branch: subject.refs.branch, head, implementer: subject.owner });
}

/** #2322: infer a verification from two actual filings. Evidence paths in refs are fine,
 * but a separate change plan, a different base or another empty verifier cannot qualify. */
export function verifiesHighChange(card: Task, subject: Task, head: string): boolean {
  if (!filedAgainst(card, subject, head)) return false;
  // Approval of the change may race a second verifier already filed against it.
  // An unrelated test filed after approval cannot claim the earlier review window.
  if (subject.state === "approved") {
    const approval = subject.history.findLast(h => h.event === "approved");
    const filing = card.history.findLast(h => h.event === "done");
    if (!approval || !filing || filing.at > approval.at || (approval.reviewedHead ?? subject.sdlc?.reviewedHead) !== head) return false;
  }
  return true;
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

/** #2380 AC4: what a filing, an approval or an adopted merge was made for, read from the row the event writes. */
export function settlementOf(event: string, task: Task, reviewedHead?: string): HistoryEntry["settledFor"] {
  const head = event === "done" ? task.refs.commit : event === "approved" ? reviewedHead : event === "merged outside the hub" ? task.sdlc?.mergeReadback?.head : undefined;
  const { repo, pr } = task.sdlc ?? {};
  if (!head || !/^[a-f0-9]{40}$/.test(head) || !repo || !pr || task.signals.includes("pii") || task.signals.includes("pii_path")) return undefined;
  return { repo, pr, head };
}

/** #2380 AC4: the card was filed before the change was settled, and both were recorded for the PR and head the two name now. The receipt alone
 * proves neither, because a relink changes it in place. A verdict or filing after the approval replaces it. Times have millisecond precision: a tie proves no order. */
function settledAfter(card: Task, subject: Task, head: string): boolean {
  const settled = subject.history.findLast(h => ["approved", "merged outside the hub", "changes_requested", "reopened", "done", "done (checking)"].includes(h.event));
  const filing = card.history.findLast(h => h.event === "done");
  const current = (entry: HistoryEntry, task: Task): boolean => entry.settledFor?.head === head && entry.settledFor.pr === task.sdlc?.pr
    && entry.settledFor.repo.toLowerCase() === task.sdlc.repo?.toLowerCase();
  return !!settled && (settled.event === "approved" || settled.event === "merged outside the hub") && !!filing && filing.at < settled.at && current(settled, subject) && current(filing, card);
}

/**
 * #2380 AC4: the change a filed verifier card answers to. It starts from the rule that lets the card be approved (#2322) and asks for more,
 * because the card closes without a verdict: both risk tiers are for the card's own commit, and each task's repository is its receipt's.
 * A change still in review comes first: the card is not finished with while one of them needs it.
 */
export function verifiedChange(card: Task, subjects: Task[]): Task | undefined {
  const head = card.refs.commit;
  if (card.state !== "in_review" || !head || card.sdlc?.risk?.head !== head) return undefined;
  const changes = subjects.filter(subject => filedAgainst(card, subject, head)
    && (!subject.refs.repo || subject.refs.repo.toLowerCase() === subject.sdlc?.repo?.toLowerCase())
    && (subject.state !== "approved" || settledAfter(card, subject, head)));
  return changes.find(change => change.state !== "approved") ?? changes[0];
}
