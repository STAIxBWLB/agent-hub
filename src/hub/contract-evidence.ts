import { createHash } from "node:crypto";
import type { CriterionReview } from "./criteria-receipt.ts";

// ---- #2504 T1: a read-only evidence projection for one acceptance criterion. Pure: it runs nothing, reads no file and writes no board row.

/** The immutable join of one execution result to the candidate it is judged for. Any difference makes the result stale. Execution identity itself is defined in #2505. */
// used-by: test/contract-evidence.test.ts
export interface CriterionKey {
  repo: string; task: number; goalRevision: number; ownerGeneration: number; attempt: number; base: string; criterion: string;
  contractRevision: string; head: string; tree: string; verifier: string; environment: string;
}
const JOIN_FIELDS: readonly (keyof CriterionKey)[] = ["repo", "task", "goalRevision", "ownerGeneration", "attempt", "base", "criterion", "contractRevision", "head", "tree", "verifier", "environment"];
/** One symbol as the structure sees it. The contract is its name and signature, never its body. */
// used-by: test/contract-evidence.test.ts
export interface SymbolFact { name: string; signature: string; body: string }
/** The contract revision of a symbol: a body change keeps it, a rename or a changed signature moves it. */
// used-by: test/contract-evidence.test.ts
export const contractRevision = (symbol: Pick<SymbolFact, "name" | "signature">): string => createHash("sha256").update(JSON.stringify(["contract-v1", symbol.name, symbol.signature])).digest("hex");
/** A trusted runner's observation of one verifier run. `cases` names the matrix cases that ran. */
// used-by: test/contract-evidence.test.ts
export interface VerifierObservation { key: CriterionKey; executed: number; passed: number; failed: number; cases?: Record<string, "passed" | "failed"> }
/** Verifiers are identifiers mapped in code. Spec or issue text is data and never becomes a command. */
// used-by: test/contract-evidence.test.ts
export const VERIFIERS: Readonly<Record<string, { kind: "test" | "matrix" }>> = Object.freeze({ "bun-test": { kind: "test" }, "equality-grid": { kind: "matrix" } });
export type RuleEvidence =
  | { state: "covered"; spec: { id: string; path: string; title: string; sha256?: string }; rationale: string | null }
  | { state: "ambiguous"; specs: { id: string; path: string; title: string; sha256?: string; rationale: string | null }[] }
  | { state: "gap" } | { state: "unknown"; reason: string };
type ReviewEvidence = CriterionReview;
type ExecutionState = "unlinked" | "unknown" | "unrun" | "stale" | "zero-executed" | "failed" | "incomplete" | "passed";
// used-by: test/contract-evidence.test.ts
export interface CriterionEvidenceInput {
  /** The candidate being judged. An empty `verifier` means the criterion is not linked to one. */
  expected: CriterionKey;
  rule: RuleEvidence;
  structure?: { before?: SymbolFact; after?: SymbolFact; testBefore?: string; testAfter?: string };
  /** The declared matrix: every case must have run and passed. */
  matrix?: readonly string[];
  verifier?: { toolPresent: boolean; observation?: VerifierObservation };
  review: ReviewEvidence;
}
interface CriterionEvidence {
  criterion: string;
  rule: RuleEvidence;
  structure: { state: "unknown" | "unchanged" | "changed"; changes: ("name" | "signature" | "body" | "test-title")[] };
  execution: { state: ExecutionState; executed: number; passed: number; failed: number; mismatched?: (keyof CriterionKey)[]; reason?: string };
  review: ReviewEvidence;
}
const COUNT_FIELDS: readonly (keyof CriterionKey)[] = ["task", "goalRevision", "ownerGeneration", "attempt"];
/** The join fields a key does not bind: a blank or non-string text field, or a count that is not a non-negative safe integer. */
const unbound = (key: Partial<CriterionKey> | undefined): (keyof CriterionKey)[] => JOIN_FIELDS.filter(field => {
  const value = key?.[field];
  return COUNT_FIELDS.includes(field) ? typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 : typeof value !== "string" || !value.trim();
});
const counts = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Join the four kinds of evidence for one criterion without merging them: the covering rule, the structure, the executed verifier result and the review.
 * A missing binding or an absent tool is unknown, zero executed tests is its own state, and a result for another candidate is stale.
 */
// used-by: test/contract-evidence.test.ts
export function criterionEvidence(input: CriterionEvidenceInput): CriterionEvidence {
  const { expected } = input;
  const changes: CriterionEvidence["structure"]["changes"] = [];
  const { before, after, testBefore, testAfter } = input.structure ?? {};
  if (before && after) {
    if (before.name !== after.name) changes.push("name");
    if (before.signature !== after.signature) changes.push("signature");
    if (before.body !== after.body) changes.push("body");
  }
  if (testBefore !== undefined && testAfter !== undefined && testBefore !== testAfter) changes.push("test-title");
  const known = !!before && !!after && (testBefore === undefined) === (testAfter === undefined);
  const structure: CriterionEvidence["structure"] = { state: !known && !changes.length ? "unknown" : changes.length ? "changed" : "unchanged", changes };
  const result = (state: ExecutionState, extra: Partial<CriterionEvidence["execution"]> = {}): CriterionEvidence["execution"] => ({ state, executed: 0, passed: 0, failed: 0, ...extra });
  const execution = ((): CriterionEvidence["execution"] => {
    if (!expected.verifier) return result("unlinked");
    if (!Object.hasOwn(VERIFIERS, expected.verifier)) return result("unknown", { reason: "verifier-not-allowlisted" });
    if (!input.verifier?.toolPresent) return result("unknown", { reason: "tool-absent" });
    // a join field that is unbound on either side cannot match anything: two blanks are not agreement
    if (unbound(expected).length) return result("unknown", { reason: "missing-binding" });
    const observed = input.verifier.observation;
    if (!observed) return result("unrun");
    if (unbound(observed.key).length) return result("unknown", { reason: "missing-binding" });
    const mismatched = JOIN_FIELDS.filter(field => observed.key?.[field] !== expected[field]);
    if (after && contractRevision(after) !== expected.contractRevision && !mismatched.includes("contractRevision"))
      mismatched.push("contractRevision");
    if (mismatched.length) return result("stale", { mismatched });
    const { executed, passed, failed } = observed;
    if (!counts(executed) || !counts(passed) || !counts(failed) || passed + failed !== executed) return result("unknown", { reason: "inconsistent-observation" });
    const shown = { executed, passed, failed };
    if (observed.cases) {
      const outcomes = Object.values(observed.cases);
      const ran = outcomes.filter(outcome => outcome === "passed" || outcome === "failed");
      if (ran.length !== outcomes.length || ran.length !== executed || ran.filter(outcome => outcome === "passed").length !== passed) return result("unknown", { reason: "inconsistent-observation" });
    }
    if (executed === 0) return result("zero-executed", shown);
    if (failed > 0) return result("failed", shown);
    // a matrix verifier proves nothing without a declared matrix: every declared case must have run and passed
    if (VERIFIERS[expected.verifier]?.kind === "matrix" && !input.matrix?.length) return result("incomplete", { ...shown, reason: "no-matrix" });
    if (input.matrix?.some(name => observed.cases?.[name] !== "passed")) return result("incomplete", shown);
    return result("passed", shown);
  })();
  return { criterion: expected.criterion, rule: input.rule, structure, execution, review: input.review };
}
