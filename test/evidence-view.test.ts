import { expect, test } from "bun:test";
import type { CriterionKey, VerifierObservation } from "../src/hub/contract-evidence.ts";
import { evidenceLines, evidenceView, parseEvidenceView, taskEvidence } from "../src/ui/evidence-view.ts";

const head = "a".repeat(40), base = "b".repeat(40);
const expected: CriterionKey = { repo: "repo/project", task: 7, goalRevision: 4, ownerGeneration: 2, attempt: 1,
  base, criterion: "AC1", contractRevision: "v1", head, tree: "c".repeat(40), verifier: "bun-test", environment: "env" };
const result = (change: Partial<CriterionKey> = {}, failed = 0): VerifierObservation =>
  ({ key: { ...expected, ...change }, executed: 1, passed: 1 - failed, failed });
const scope = { taskId: 7, head, base, repo: expected.repo, ownerGeneration: 2 };
const criteria = [{ id: "AC1", expected }, { id: "AC2", expected: { ...expected, criterion: "AC2" } }];
const arms = [
  { arm: 1, criterion: "AC1", observation: result(), tokens: 11 },
  { arm: 2, criterion: "AC1", observation: result({ attempt: 2 }), tokens: 12 },
  { arm: 3, criterion: "AC1", observation: result({ environment: "old" }), tokens: 13 },
  { arm: 4, criterion: "AC2", observation: result({ criterion: "AC2", ownerGeneration: 1 }), tokens: 14 },
  { arm: 5, criterion: "AC2", observation: result({ criterion: "AC2" }, 1), tokens: 15 },
  { arm: 6, criterion: "AC2", observation: result({ criterion: "AC2" }, 1), tokens: 16 },
  { arm: 7, criterion: "AC2", lost: true },
];

test("four same-head passes yield one current result, with stale passes, failures and a lost arm still visible", () => {
  const view = evidenceView({ ...scope, criteria, arms, tie: "equal scores", stop: "budget exhausted" });
  expect(view.rows.map(row => row.execution)).toEqual(["passed", "stale", "stale", "stale", "failed", "failed", "lost"]);
  expect(view).toMatchObject({ observed: 3, stale: 3, unknown: 1, tokens: null, gaps: ["AC2"] });
  const text = evidenceLines(view).join("\n");
  for (const arm of arms) expect(text).toContain("Arm " + arm.arm + " ");
  for (const fact of ["tokens unknown", "Gaps: AC2", "Tie: equal scores", "Stop: budget exhausted", "lost"]) expect(text).toContain(fact);
  expect(evidenceView({ ...scope, criteria, arms: arms.slice(0, 6) }).tokens).toBe(81);
  expect(parseEvidenceView(JSON.parse(JSON.stringify(view)), 7)).toEqual(view);
  expect(() => parseEvidenceView(view, 8)).toThrow();
});

test("a stale pass alone leaves a gap, and no unknown or stale join field can grant a pass", () => {
  for (const field of Object.keys(expected) as (keyof CriterionKey)[]) {
    const stale = { ...arms[0]!, observation: result({ [field]: typeof expected[field] === "number" ? 98 : "other" }) };
    const view = evidenceView({ ...scope, criteria: criteria.slice(0, 1), arms: [stale] });
    expect(view.gaps).toEqual(["AC1"]);
    expect(view.stale).toBe(1);
  }
  expect(evidenceView({ ...scope, criteria, head: undefined, arms }).rows.some(r => r.execution === "passed")).toBe(false);
});

test("a current review does not supply execution, and no prompt, path or raw receipt leaves the producer", () => {
  const receipt = { id: "review", head, criteria: [{ id: "AC1", required: true, result: "verified" as const, refs: ["source:/private/script"] }] };
  const card = { id: 7, refs: { repo: "/private/repo", commit: head, paths: ["/private/file"] }, plan: { base },
    title: "secret prompt", sdlc: { criteria: receipt, reviewedHead: "d".repeat(40) } };
  const view = taskEvidence(card, 2, "e".repeat(40));
  expect(view).toMatchObject({ head, criteriaHead: head, reviewedHead: "d".repeat(40), checkHead: "e".repeat(40),
    observed: 0, unknown: 1, tokens: null, rows: [{ criterion: "AC1", execution: "unlinked", review: "verified" }] });
  expect(JSON.stringify(view)).not.toMatch(/private|secret|source:/);
  const text = evidenceLines(view).join("\n");
  for (const part of ["Arms: unknown", "Tie: unknown", "Stop: unknown", "tokens unknown", "Gaps: AC1"]) expect(text).toContain(part);
  expect(text).not.toContain("passed");
  expect(taskEvidence({ ...card, refs: { commit: base } }, 2).rows[0]?.review).toBe("stale");
  expect(taskEvidence({ id: 7 }, 0).tokens).toBeNull();
  expect(evidenceLines(taskEvidence({ id: 7 }, 0))).toContain("No criteria recorded.");
  expect(() => parseEvidenceView({ ...view, rows: [{ ...view.rows[0], execution: "passed" }] }, 7)).toThrow();
});

test("no raw labels in the view and no partial reports for oversized input", () => {
  const view = evidenceView({ ...scope, criteria, arms, tie: "/private/prompt" as never, stop: "run /tmp/check" as never });
  expect(JSON.stringify(view)).not.toMatch(/private|tmp/);
  expect(() => parseEvidenceView({ ...view, rows: [{ ...view.rows[0], execution: "run /tmp/check" }] }, 7)).toThrow();
  expect(() => evidenceView({ ...scope, criteria, arms: Array.from({ length: 300 }, (_, arm) => ({ ...arms[0]!, arm: arm + 1 })) })).toThrow();
});
