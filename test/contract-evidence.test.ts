import { expect, test } from "bun:test";
import { VERIFIERS, contractRevision, criterionEvidence, type CriterionEvidenceInput, type CriterionKey, type SymbolFact, type VerifierObservation } from "../src/hub/contract-evidence.ts";
import { criterionReview, criteriaReceipt } from "../src/hub/criteria-receipt.ts";
import { criterionRationale } from "../src/hub/spec-report-history.ts";
import { criterionRule } from "../src/hub/spec-read.ts";
import type { HistoryEntry } from "../src/hub/board.ts";

// #2504 T1: a read-only projection for one acceptance criterion, judged on synthetic evidence only. Nothing here runs a command or reads a repository.
const HEAD = "a".repeat(40), HEAD2 = "b".repeat(40), BASE = "c".repeat(40);
const fact = (over: Partial<SymbolFact> = {}): SymbolFact => ({ name: "same", signature: "(a: number, b: number): boolean", body: "return a === b", ...over });
const keyFor = (symbol: SymbolFact, over: Partial<CriterionKey> = {}): CriterionKey => ({
  repo: "STAIxBWLB/agent-hub", task: 1860, goalRevision: 1, ownerGeneration: 1, attempt: 1, base: BASE, criterion: "AC1", contractRevision: contractRevision(symbol),
  head: HEAD, tree: "d".repeat(40), verifier: "equality-grid", environment: "env-1", ...over,
});
const GRID = [0, 1, 2].flatMap(a => [0, 1, 2].map(b => [a, b] as const));
const CASES = GRID.map(([a, b]) => `${a},${b}`);
/** Run a candidate over the 3 by 3 grid against equality, the oracle of the fixture. */
function runGrid(candidate: (a: number, b: number) => boolean, key: CriterionKey): VerifierObservation {
  const cases = Object.fromEntries(GRID.map(([a, b]) => [`${a},${b}`, candidate(a, b) === (a === b) ? "passed" as const : "failed" as const]));
  const failed = Object.values(cases).filter(result => result === "failed").length;
  return { key, executed: GRID.length, passed: GRID.length - failed, failed, cases };
}
const equality = (a: number, b: number) => a === b;
const freeze = <T>(value: T): T => { if (value && typeof value === "object") { Object.freeze(value); for (const inner of Object.values(value)) freeze(inner); } return value; };
const review = { state: "missing" } as const;
const REF = `sha256:${"f".repeat(64)}`;
const rule = { state: "covered", spec: { id: "task-board", path: "docs/design/task-board.md", title: "Task Board" }, rationale: "the board owns it" } as const;
function project(over: Partial<CriterionEvidenceInput> & { symbol?: SymbolFact }) {
  const symbol = over.symbol ?? fact();
  const expected = over.expected ?? keyFor(symbol);
  return criterionEvidence(freeze({ expected, rule, structure: { before: fact(), after: symbol }, matrix: CASES, verifier: { toolPresent: true, observation: runGrid(equality, expected) }, review, ...over }) as CriterionEvidenceInput);
}

test("control: the unchanged case passes the full grid, and structure, execution and review stay separate fields", () => {
  const result = project({});
  expect(result.structure).toEqual({ state: "unchanged", changes: [] });
  expect(result.execution).toMatchObject({ state: "passed", executed: 9, passed: 9, failed: 0 });
  expect(result.review).toEqual({ state: "missing" });
  expect(result.rule).toMatchObject({ state: "covered" });
  expect(Object.keys(result).sort()).toEqual(["criterion", "execution", "review", "rule", "structure"]);
});

test("a single observed test title cannot establish unchanged structure", () => {
  for (const title of [{ testBefore: "equal" }, { testAfter: "equal" }]) {
    expect(project({ structure: { before: fact(), after: fact(), ...title } }).structure.state).toBe("unknown");
  }
});

test("an observation matching the expected key cannot pass against a different current contract", () => {
  const after = fact({ signature: "(a: string, b: string): boolean" });
  expect(project({ structure: { before: fact(), after } }).execution)
    .toMatchObject({ state: "stale", mismatched: ["contractRevision"] });
});

test("the eight changes: structure drift, execution result and staleness are reported independently", () => {
  const swapped = fact({ body: "return b === a" }), renamed = fact({ name: "renamed" }), widened = fact({ signature: "(a: number, b?: number): boolean" });
  const oldKey = keyFor(fact());
  const rows = [
    // [name, projection, structure changes, execution state]
    ["unchanged", project({}), [], "passed"],
    ["equivalent operand swap", project({ symbol: swapped }), ["body"], "passed"],                                        // the contract is the same, a fresh run passes
    ["rename", project({ symbol: renamed, expected: keyFor(renamed), verifier: { toolPresent: true, observation: runGrid(equality, oldKey) } }), ["name"], "stale"],
    ["test title edit", project({ structure: { before: fact(), after: fact(), testBefore: "equal values", testAfter: "equal numbers" } }), ["test-title"], "passed"],
    ["no verifier", project({ expected: keyFor(fact(), { verifier: "" }), verifier: undefined }), [], "unlinked"],
    ["constant assertion", project({ verifier: { toolPresent: true, observation: { key: keyFor(fact()), executed: 1, passed: 1, failed: 0, cases: { "0,1": "passed" } } } }), [], "incomplete"],
    ["inverted body", project({ symbol: fact({ body: "return a !== b" }), verifier: { toolPresent: true, observation: runGrid((a, b) => a !== b, keyFor(fact({ body: "return a !== b" }))) } }), ["body"], "failed"],
    ["widened signature", project({ symbol: widened, expected: keyFor(widened), verifier: { toolPresent: true, observation: runGrid(equality, oldKey) } }), ["signature"], "stale"],
  ] as const;
  for (const [name, result, changes, state] of rows) {
    expect(result.structure.changes, name).toEqual([...changes]);
    expect(result.execution.state, name).toBe(state);
  }
  // a stale result names the fields that differ and never their values
  const stale = rows[2][1].execution;
  expect(stale).toMatchObject({ mismatched: ["contractRevision"] }); expect(JSON.stringify(stale)).not.toContain(oldKey.contractRevision);
});

test("the four grid cases over 0..2: equality passes, always-false, inversion and rejection of 2 fail with their own counts", () => {
  const cases: [string, (a: number, b: number) => boolean, string, number][] = [
    ["equality", equality, "passed", 0], ["always false", () => false, "failed", 3], ["inversion", (a, b) => a !== b, "failed", 9], ["rejects the observed value 2", (a, b) => a === b && a !== 2, "failed", 1],
  ];
  for (const [name, candidate, state, failed] of cases) {
    const expected = keyFor(fact());
    const result = project({ verifier: { toolPresent: true, observation: runGrid(candidate, expected) } });
    expect(result.execution, name).toMatchObject({ state, failed });
  }
});

test("one passing negative test cannot satisfy a declared matrix", () => {
  const expected = keyFor(fact());
  const single = { key: expected, executed: 1, passed: 1, failed: 0, cases: { "0,1": "passed" as const } };
  const result = project({ verifier: { toolPresent: true, observation: single } });
  expect(result.execution).toMatchObject({ state: "incomplete", executed: 1, passed: 1 });
  expect(result.execution.state).not.toBe("passed");
  // a matrix verifier with no declared matrix, missing or empty, is never a pass either
  for (const matrix of [undefined, []]) expect(project({ matrix, verifier: { toolPresent: true, observation: single } }).execution, String(matrix)).toMatchObject({ state: "incomplete", reason: "no-matrix" });
  // an ordinary test verifier has no matrix to satisfy
  const plain = keyFor(fact(), { verifier: "bun-test" });
  expect(project({ expected: plain, matrix: undefined, verifier: { toolPresent: true, observation: { key: plain, executed: 1, passed: 1, failed: 0 } } }).execution.state).toBe("passed");
});

test("a join field unbound on either side is unknown, never a pass: two blanks are not agreement", () => {
  const fields = Object.keys(keyFor(fact())).filter(name => name !== "verifier") as (keyof CriterionKey)[];
  const counts = ["task", "goalRevision", "ownerGeneration", "attempt"];
  const blank = (field: keyof CriterionKey) => counts.includes(field) ? [undefined, -1, 1.5, "1"] : [undefined, "", "   ", 7];
  const full = keyFor(fact());
  const run = (expected: CriterionKey, key: CriterionKey) => project({ expected, verifier: { toolPresent: true, observation: { ...runGrid(equality, key), key } } }).execution;
  for (const field of fields) for (const value of blank(field)) {
    const broken = { ...full, [field]: value } as CriterionKey;
    for (const [where, result] of [["expected only", run(broken, full)], ["observed only", run(full, broken)], ["both", run(broken, broken)]] as const) {
      expect(result.state, `${field}=${String(value)} ${where}`).toBe("unknown");
      expect(result.reason, `${field} ${where}`).toBe("missing-binding");
    }
  }
  // an absent observed key is unbound too, a bound difference stays stale, and an empty verifier stays unlinked
  expect(project({ verifier: { toolPresent: true, observation: { ...runGrid(equality, full), key: undefined as never } } }).execution.reason).toBe("missing-binding");
  expect(run(full, { ...full, head: HEAD2 }).state).toBe("stale");
  expect(project({ expected: keyFor(fact(), { verifier: "" }), verifier: undefined }).execution.state).toBe("unlinked");
  // the finding's reproduction: head, tree and environment blank in both keys with one passing test
  const blanks = keyFor(fact(), { verifier: "bun-test", head: "", tree: "", environment: "" });
  expect(project({ expected: blanks, matrix: undefined, verifier: { toolPresent: true, observation: { key: blanks, executed: 1, passed: 1, failed: 0 } } }).execution.state).toBe("unknown");
});

test("a case map that contradicts the counts is an inconsistent observation, never a pass or a failure", () => {
  const key = keyFor(fact());
  const run = (observation: VerifierObservation, matrix?: readonly string[]) => project({ matrix, verifier: { toolPresent: true, observation } }).execution;
  expect(run({ key, executed: 1, passed: 1, failed: 0, cases: { "0,1": "failed" } }, ["0,1"])).toMatchObject({ state: "unknown", reason: "inconsistent-observation" });
  expect(run({ key, executed: 1, passed: 1, failed: 0, cases: { "0,0": "passed", "1,1": "passed", "2,2": "passed" } }, ["0,0"])).toMatchObject({ state: "unknown", reason: "inconsistent-observation" });
  expect(run({ key, executed: 1, passed: 1, failed: 0, cases: { "0,0": "bogus" as never } }, ["0,0"])).toMatchObject({ state: "unknown" });
});

test("unlinked, zero executed, failed, passed, stale and unrun are distinct, and an absent tool is unknown", () => {
  const expected = keyFor(fact());
  const obs = (over: Partial<VerifierObservation>) => ({ toolPresent: true, observation: { ...runGrid(equality, expected), ...over } });
  const states = {
    unlinked: project({ expected: keyFor(fact(), { verifier: "" }), verifier: undefined }).execution,
    zero: project({ verifier: obs({ executed: 0, passed: 0, failed: 0, cases: {} }) }).execution,
    failed: project({ verifier: obs(runGrid(() => false, expected)) }).execution,
    passed: project({}).execution,
    stale: project({ verifier: obs({ key: { ...expected, head: HEAD2 } }) }).execution,
    unrun: project({ verifier: { toolPresent: true } }).execution,
    absentTool: project({ verifier: { toolPresent: false } }).execution,
    notAllowlisted: project({ expected: keyFor(fact(), { verifier: "rm -rf /" }), verifier: { toolPresent: true, observation: runGrid(equality, keyFor(fact(), { verifier: "rm -rf /" })) } }).execution,
    inconsistent: project({ verifier: obs({ executed: 9, passed: 9, failed: 1 }) }).execution,
  };
  expect(Object.fromEntries(Object.entries(states).map(([name, value]) => [name, value.state]))).toEqual({
    unlinked: "unlinked", zero: "zero-executed", failed: "failed", passed: "passed", stale: "stale", unrun: "unrun", absentTool: "unknown", notAllowlisted: "unknown", inconsistent: "unknown",
  });
  expect(states.zero.state).not.toBe("passed");
  expect(new Set(Object.values(states).map(value => value.state)).size).toBe(7);                      // unknown covers the absent tool, the unmapped verifier and an inconsistent observation
});

test("any single changed join field makes the result stale, and the join names no values", () => {
  const expected = keyFor(fact());
  const fields: (keyof CriterionKey)[] = ["repo", "task", "goalRevision", "ownerGeneration", "attempt", "base", "criterion", "contractRevision", "head", "tree", "verifier", "environment"];
  expect([...fields].sort() as string[]).toEqual(Object.keys(expected).sort());
  for (const field of fields) {
    const changed = { ...expected, [field]: typeof expected[field] === "number" ? (expected[field] as number) + 1 : `${expected[field]}-x` } as CriterionKey;
    // a changed verifier id is not allowlisted any more, so judge the field on the observation side only
    const observation = runGrid(equality, field === "verifier" ? expected : changed);
    const result = project({ verifier: { toolPresent: true, observation: field === "verifier" ? { ...observation, key: changed } : observation } });
    expect(result.execution.state, field).toBe("stale");
    expect(result.execution.mismatched, field).toEqual([field]);
    expect(JSON.stringify(result)).not.toContain("-x");
  }
});

test("the verifier allowlist is code: only mapped identifiers count, and spec or issue text is never executed", () => {
  expect(Object.keys(VERIFIERS).sort()).toEqual(["bun-test", "equality-grid"]);
  for (const id of ["", "bash -c true", "$(id)", "equality-grid ", "__proto__", "constructor", "toString"]) {
    const expected = keyFor(fact(), { verifier: id });
    const result = project({ expected, verifier: { toolPresent: true, observation: runGrid(equality, expected) } });
    expect(result.execution.state, JSON.stringify(id)).toBe(id === "" ? "unlinked" : "unknown");
  }
});

test("review evidence: missing, stale, verified, failed and unverified read from the existing receipt without creating one", () => {
  const receipt = freeze(criteriaReceipt({ id: "spec", head: HEAD, criteria: [{ id: "AC1", required: true, result: "verified", refs: [REF] }, { id: "AC2", required: true, result: "failed", refs: [] }, { id: "AC3", required: false, result: "unverified", refs: [] }] }));
  expect(criterionReview(undefined, "AC1", HEAD)).toEqual({ state: "missing" });
  expect(criterionReview(receipt, "AC9", HEAD)).toEqual({ state: "missing" });
  expect(criterionReview(receipt, "AC1", HEAD2)).toEqual({ state: "stale" });
  expect(criterionReview(receipt, "AC1", HEAD)).toEqual({ state: "verified" });
  expect(criterionReview(receipt, "AC2", HEAD)).toEqual({ state: "failed" });
  expect(criterionReview(receipt, "AC3", HEAD)).toEqual({ state: "unverified" });
  expect(criterionReview(freeze(criteriaReceipt({ id: "spec", criteria: [{ id: "AC1", required: true, result: "verified", refs: [REF] }] })), "AC1", HEAD)).toEqual({ state: "stale" });   // a receipt with no head binds nothing
  // the strict receipt shape is unchanged
  expect(() => criteriaReceipt({ id: "spec", criteria: [{ id: "AC1", required: true, result: "verified", refs: [], extra: 1 }] })).toThrow();
});

test("the covering rule and its rationale, or an explicit gap; a cover that could not be read is unknown, never a gap", () => {
  const spec = { id: "task-board", path: "docs/design/task-board.md", title: "Task Board", sha256: "e".repeat(64) };
  const note = (id: string) => id === "task-board" ? "the board owns it" : null;
  const cover = (specs: unknown[], over = {}) => ({ specs, errors: 0, truncated: false, items: [], ...over }) as never;
  expect(criterionRule(cover([spec]), note)).toMatchObject({ state: "covered", spec: { id: "task-board" }, rationale: "the board owns it" });
  expect(criterionRule(cover([{ ...spec, id: "other" }]), note)).toMatchObject({ state: "covered", rationale: null });
  expect(criterionRule(cover([]), note)).toEqual({ state: "gap" });
  expect(criterionRule(cover([], { errors: 1 }), note)).toMatchObject({ state: "unknown" });
  expect(criterionRule(cover([], { truncated: true }), note)).toMatchObject({ state: "unknown" });
  expect(criterionRule(undefined, note)).toMatchObject({ state: "unknown" });
  // two covering specs are never narrowed to one: both are returned, each with the rationale of its own id
  const two = criterionRule(cover([{ ...spec, id: "zeta" }, spec]), note);
  expect(two).toMatchObject({ state: "ambiguous", specs: [{ id: "task-board", rationale: "the board owns it" }, { id: "zeta", rationale: null }] });
  const BIND = "9".repeat(64), expected = { head: HEAD, binding: BIND }, isPublic = (text: string) => !text.includes("secret");
  const row = (over = {}) => ({ event: "done", specRefBinding: BIND, specReport: { head: HEAD, complete: true, errors: 0, unchanged: [{ id: "task-board", path: "p", title: "t", reason: "the board owns it" }], changed: [] }, ...over });
  const history = [row(), { event: "note" }] as unknown as HistoryEntry[];
  expect(criterionRationale(freeze(history), "task-board", expected, isPublic)).toBe("the board owns it");
  expect(criterionRationale(history, "other", expected, isPublic)).toBeNull();
  expect(criterionRationale([], "task-board", expected, isPublic)).toBeNull();
  // the newest done row decides: a later done row without a report hides an earlier report, and another head or binding shows nothing
  expect(criterionRationale([row(), { event: "done" }] as unknown as HistoryEntry[], "task-board", expected, isPublic)).toBeNull();
  expect(criterionRationale(history, "task-board", { head: HEAD2, binding: BIND }, isPublic)).toBeNull();
  expect(criterionRationale(history, "task-board", { head: HEAD, binding: "8".repeat(64) }, isPublic)).toBeNull();
  // text that is not public never leaves the report
  const secret = [row({ specReport: { head: HEAD, complete: true, errors: 0, unchanged: [{ id: "task-board", path: "p", title: "t", reason: "a secret" }], changed: [] } })] as unknown as HistoryEntry[];
  expect(criterionRationale(secret, "task-board", expected, isPublic)).toBeNull();
});

test("structure is never evidence of behavior: a changed body with no run is structure changed and execution unrun", () => {
  const result = project({ symbol: fact({ body: "return b === a" }), verifier: { toolPresent: true } });
  expect(result.structure.state).toBe("changed"); expect(result.execution.state).toBe("unrun");
  expect(project({ structure: undefined }).structure).toEqual({ state: "unknown", changes: [] });
});
