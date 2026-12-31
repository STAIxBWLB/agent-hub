import { criterionEvidence, type CriterionKey, type VerifierObservation } from "../hub/contract-evidence.ts";
import { criterionId, criterionReview, type CriteriaReceipt, type CriterionReview } from "../hub/criteria-receipt.ts";

// A read contains the whole bounded comparison. Truncating arms could hide a failure or change a total.
const MAX_CRITERIA = 32, MAX_ARMS = 128;
const ties = ["equal scores", "no comparable winner", "none"] as const;
const stops = ["budget exhausted", "cancelled", "held", "repeated failure", "completed", "no winner"] as const;
const executions = ["unlinked", "unknown", "unrun", "stale", "zero-executed", "failed", "incomplete", "passed", "lost"] as const;
const reviews = ["missing", "stale", "verified", "failed", "unverified"] as const;
type Row = { arm: number | null; criterion: string; execution: typeof executions[number]; review: CriterionReview["state"]; tokens: number | null };
interface Scope {
  taskId: number; repo?: string; ownerGeneration?: number; base?: string; head?: string;
  criteriaHead?: string; reviewedHead?: string; checkHead?: string;
  tie?: typeof ties[number]; stop?: typeof stops[number];
}
interface EvidenceInput extends Scope {
  criteria: { id: string; review?: CriterionReview; expected?: CriterionKey; matrix?: readonly string[] }[];
  arms?: { arm: number; criterion: string; observation?: VerifierObservation; lost?: boolean; tokens?: number }[];
}
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const sha = (s: unknown) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s) ? s : null;
const invalid = (): never => { throw new Error("Invalid task evidence. Refresh the selected task."); };

export function evidenceTaskId(value: unknown): number | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "taskId")) return;
  const id = (value as { taskId: unknown }).taskId;
  if (count(id) && id > 0) return id;
}

// Build a fresh allowlist at both boundaries. No caller-supplied prose or nested receipt is returned.
function summarize(scope: Scope, input: Row[]) {
  if (!count(scope.taskId) || !scope.taskId || !Array.isArray(input) || input.length > MAX_ARMS + MAX_CRITERIA) invalid();
  const arms = new Set<number>(), criteria = new Set<string>(), covered = new Set<string>();
  let observed = 0, stale = 0, unknown = 0;
  let tokens: number | null = input.length ? 0 : null;
  const rows = input.map(({ arm, criterion, execution, review, tokens: used }) => {
    if (!criterionId(criterion) || !executions.includes(execution) || !reviews.includes(review)) invalid();
    if (arm === null && execution !== "unlinked" && execution !== "unrun") invalid();
    if (arm !== null) {
      if (!count(arm) || !arm || arms.has(arm)) invalid();
      arms.add(arm);
    }
    criteria.add(criterion);
    if (execution === "passed") covered.add(criterion);
    if (execution === "stale") stale++;
    else if (["passed", "failed", "zero-executed", "incomplete"].includes(execution)) observed++;
    else unknown++;
    tokens = arm !== null && tokens !== null && count(used) && count(tokens + used) ? tokens + used : null;
    return { arm, criterion, execution, review, tokens: count(used) ? used : null };
  });
  if (arms.size > MAX_ARMS || criteria.size > MAX_CRITERIA) invalid();
  return {
    state: "available" as const, taskId: scope.taskId,
    repo: typeof scope.repo === "string" && /^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}$/.test(scope.repo) ? scope.repo : null,
    ownerGeneration: count(scope.ownerGeneration) ? scope.ownerGeneration : null,
    head: sha(scope.head), base: sha(scope.base), criteriaHead: sha(scope.criteriaHead), reviewedHead: sha(scope.reviewedHead), checkHead: sha(scope.checkHead),
    rows, observed, stale, unknown, tokens, gaps: [...criteria].filter(id => !covered.has(id)),
    tie: scope.tie && ties.includes(scope.tie) ? scope.tie : null, stop: scope.stop && stops.includes(scope.stop) ? scope.stop : null,
  };
}

// used-by: test/evidence-view.test.ts
export function evidenceView(input: EvidenceInput) {
  const { criteria, arms = [] } = input;
  if (criteria.length > MAX_CRITERIA || arms.length > MAX_ARMS) invalid();
  const current = new Map(criteria.map(c => [c.id, c]));
  if (current.size !== criteria.length) invalid();
  const seen = new Set<string>();
  const rows: Row[] = arms.map(arm => {
    const item = current.get(arm.criterion) ?? invalid();
    seen.add(item.id);
    const expected = item.expected, review = item.review ?? { state: "missing" };
    let execution: Row["execution"] = "unknown";
    if (arm.lost) execution = "lost";
    else if (expected && expected.criterion === item.id && expected.task === input.taskId && expected.repo === input.repo
      && expected.base === input.base && expected.head === input.head && expected.ownerGeneration === input.ownerGeneration) {
      execution = criterionEvidence({ expected, review, rule: { state: "gap" }, matrix: item.matrix,
        verifier: { toolPresent: true, observation: arm.observation } }).execution.state;
    }
    return { arm: arm.arm, criterion: item.id, execution, review: review.state, tokens: arm.tokens ?? null };
  });
  for (const item of criteria) if (!seen.has(item.id)) rows.push({ arm: null, criterion: item.id,
    execution: item.expected?.verifier ? "unrun" : "unlinked", review: item.review?.state ?? "missing", tokens: null });
  return summarize(input, rows);
}

/** The board has review receipts, but no independently bound verifier run, arm or cost. */
export function taskEvidence(card: Record<string, unknown>, ownerGeneration: number, checkHead?: string) {
  const refs = card.refs as { commit?: string; repo?: string } | undefined;
  const lifecycle = card.sdlc as { criteria?: CriteriaReceipt; reviewedHead?: string } | undefined;
  const receipt = lifecycle?.criteria, head = sha(refs?.commit) ?? undefined;
  return evidenceView({ taskId: card.id as number, repo: refs?.repo, base: (card.plan as { base?: string } | undefined)?.base,
    head, ownerGeneration, criteriaHead: receipt?.head, reviewedHead: lifecycle?.reviewedHead, checkHead,
    criteria: receipt?.criteria.map(({ id }) => ({ id, review: criterionReview(receipt, id, head ?? "") })) ?? [] });
}

type EvidenceView = ReturnType<typeof evidenceView> | { state: "private"; taskId: number };
export function parseEvidenceView(value: unknown, taskId: number): EvidenceView {
  const view = value as EvidenceView;
  if (!view || view.taskId !== taskId) return invalid();
  if (view.state === "private") return { state: "private", taskId };
  if (view.state !== "available") return invalid();
  return summarize(view as Scope, view.rows);
}

export function evidenceLines(view: EvidenceView): string[] {
  if (view.state === "private") return ["Task #" + view.taskId + " [pii]"];
  const show = (v: unknown) => v ?? "unknown";
  return [
    "Task #" + view.taskId + " · " + show(view.repo) + " · owner generation " + show(view.ownerGeneration),
    "Base: " + show(view.base), "Candidate: " + show(view.head), "Criteria receipt: " + show(view.criteriaHead),
    "Reviewed: " + show(view.reviewedHead), "Check request: " + show(view.checkHead),
    "Observed " + view.observed + " · stale " + view.stale + " · unknown " + view.unknown + " · tokens " + show(view.tokens),
    ...(!view.rows.some(r => r.arm !== null) ? ["Arms: unknown", "Goal revision, attempt, contract revision, tree, verifier and environment: unknown"] : []),
    ...(!view.rows.length ? ["No criteria recorded."] : []),
    ...view.rows.map(row => (row.arm === null ? "" : "Arm " + row.arm + " · ") + row.criterion + " · execution " + row.execution
      + " · review " + row.review + " · tokens " + show(row.tokens)),
    "Gaps: " + (view.rows.length ? view.gaps.join(", ") || "none" : "unknown"), "Tie: " + show(view.tie), "Stop: " + show(view.stop),
  ];
}
