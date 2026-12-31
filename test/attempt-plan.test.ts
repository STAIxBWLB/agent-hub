import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewAttempts, replayAttempts } from "../src/hub/planning.ts";
import type { AttemptPlanInput, AttemptReplay } from "../src/hub/attempt-plan.ts";
import type { CriterionKey, VerifierObservation } from "../src/hub/contract-evidence.ts";
import { taskWorktreeBranch, taskWorktreePath } from "../src/hub/task-worktree.ts";

const binding = { repo: "test/project", task: 7, goalRevision: 3, ownerGeneration: 2, base: "a".repeat(40) };
const check = { contractRevision: "contract", verifier: "bun-test", environment: "env" };
const arm = (attempt: number, criterion = "AC" + attempt): AttemptPlanInput["arms"][number] => ({
  ...check, attempt, criterion, peer: "pi", writes: [criterion + ".ts"], timeMs: 100, tokens: 20,
});
const input = (patch: Partial<AttemptPlanInput> = {}): AttemptPlanInput => ({
  ...binding, root: "/fixture", slots: 3, held: [], shape: "slice", arms: [arm(1), arm(2), arm(3)], ...patch,
});
const candidate = (n: number) => ({ head: String(n).repeat(40), tree: "tree-" + n });
const key = (n: number, criterion: string): CriterionKey => ({ ...binding, ...check, attempt: n, criterion, ...candidate(n) });
const pass = (key: CriterionKey): VerifierObservation => ({ key, executed: 1, passed: 1, failed: 0 });
const failedKey = key(1, "AC1");
const failure = { ...pass(failedKey), passed: 0, failed: 1, cases: { boundary: "failed" as const } };
const witness = { expected: failedKey, observation: failure, failingCase: "boundary" };
const race = () => input({ shape: "race", arms: [arm(1), arm(2, "AC1")], rubric: "acceptance-v1" });
const result = (attempt: number, criterion = "AC1"): AttemptReplay["results"][number] => ({
  attempt, status: "finished", candidate: candidate(attempt), observation: pass(key(attempt, criterion)),
  tokens: 5, elapsedMs: attempt, rubric: "acceptance-v1",
});
const replay = (patch: Partial<AttemptReplay> = {}) => replayAttempts(previewAttempts(race()), {
  activeRevision: 3, results: [result(1), result(2)], ...patch,
});

test("only the affected step is held, over capacity or in conflict with a writer", () => {
  const held = previewAttempts(input({ held: ["kimi"], slots: 1, arms: [{ ...arm(1), peer: "kimi" }, arm(2), arm(3)] }));
  expect(held.steps.map(step => step.blockers)).toEqual([["owner-held"], [], ["no-slot"]]);
  expect(held.ceiling).toEqual({ attempts: 3, timeMs: 300, tokens: 60 });
  const clash = previewAttempts(input({ arms: [{ ...arm(1), writes: ["./src/"] }, { ...arm(2), writes: ["src/a"] }, arm(3)] }));
  expect(clash.steps.map(step => step.blockers)).toEqual([[], ["writer-conflict"], []]);
  expect(previewAttempts(input({ slots: 0 })).steps.every(s => s.blockers.includes("no-slot"))).toBe(true);
});

test("repair requires an independently bound observation of one isolated failure", () => {
  const preview = (evidence?: AttemptPlanInput["arms"][number]["witness"]) =>
    previewAttempts(input({ shape: "repair", arms: [{ ...arm(2, "AC1"), witness: evidence }] })).steps[0]!.blockers;
  expect(preview(witness)).toEqual([]);
  expect(preview()).toEqual(["unverified-witness"]);
  expect(preview({ ...witness, failingCase: "other" })).toEqual(["unverified-witness"]);
  expect(preview({ ...witness, observation: pass(failedKey) })).toEqual(["unverified-witness"]);
  expect(preview({ ...witness, observation: { ...failure, key: { ...failedKey, goalRevision: 2 } } })).toEqual(["unverified-witness"]);
  expect(preview({ ...witness, observation: { ...failure, failed: 2, executed: 2, cases: { boundary: "failed", other: "failed" } } })).toEqual(["unverified-witness"]);
});

test("race uses isolated names even for one peer, snapshots its inputs and creates nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "preview-"));
  try {
    const draft = { ...race(), root };
    const preview = previewAttempts(draft);
    draft.arms[0]!.writes[0] = "changed";
    draft.rubric = "changed";
    expect(preview.input.arms[0]!.writes).toEqual(["AC1.ts"]);
    expect(preview.input.rubric).toBe("acceptance-v1");
    expect(Object.isFrozen(preview.input)).toBe(true);
    expect(Object.isFrozen(preview.steps[0]!.blockers)).toBe(true);
    expect(preview.steps.map(s => s.blockers)).toEqual([[], []]);
    expect(new Set(preview.steps.map(s => s.path)).size).toBe(2);
    expect(new Set(preview.steps.map(s => s.branch)).size).toBe(2);
    expect(preview.steps[0]!.path).toStartWith(taskWorktreePath(root, "pi", 7));
    expect(preview.steps[0]!.branch).toStartWith(taskWorktreeBranch("pi", 7));
    expect(existsSync(join(root, ".worktrees"))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("only the duplicated subproblem in mixed needs the same rubric and environment", () => {
  const pair = [arm(1), arm(2, "AC1")];
  const mixed = previewAttempts({ ...race(), shape: "mixed", arms: [...pair, arm(3)] });
  expect(mixed.steps.map(s => s.blockers)).toEqual([[], [], []]);
  const partial = replayAttempts(mixed, { activeRevision: 3, results: [result(1), result(2), result(3, "AC3")], select: [1] });
  expect(partial.parent).toBe("open");
  expect(previewAttempts(input({ shape: "mixed", arms: [...pair, arm(3)] })).steps.map(s => s.blockers)).toEqual([["no-rubric"], ["no-rubric"], []]);
  const changed = [{ ...arm(1), environment: "elsewhere" }, arm(2, "AC1")];
  const preview = previewAttempts({ ...race(), arms: changed });
  expect(preview.steps.map(s => s.blockers)).toEqual([["incomparable"], ["incomparable"]]);
  expect(() => previewAttempts(input({ shape: "mixed", arms: [...pair, arm(3), arm(4, "AC3")] }))).toThrow();
  expect(() => previewAttempts(input({ shape: "race" }))).toThrow();
  expect(() => previewAttempts(input({ arms: [arm(1), arm(1)] }))).toThrow();
  expect(() => previewAttempts(input({ arms: [{ ...arm(1), tokens: -1 }, arm(2)] }))).toThrow();
  expect(() => previewAttempts(input({ arms: [{ ...arm(1), timeMs: Number.MAX_SAFE_INTEGER }, arm(2)] }))).toThrow();
});

test("a tie stays explicit regardless of timing and only a named current candidate can win", () => {
  expect(replay().ties).toEqual([{ criterion: "AC1", attempts: [1, 2] }]);
  expect(replay().selected).toEqual([]);
  expect(replay({ select: [2] }).selected).toEqual([2]);
  expect(replay({ select: [1, 2] }).selected).toEqual([]);
  expect(replay({ select: [2], activeRevision: 4 }).selected).toEqual([]);
  expect(replay({ select: [3] }).selected).toEqual([]);
  expect(replay({ results: [result(1)] }).selected).toEqual([]);
});

test("every outcome remains in the report and no absent, invalid or disqualified evidence can win", () => {
  const first = result(1);
  for (const status of ["late", "lost", "disqualified", "unknown"] as const) {
    const report = replay({ results: [{ ...first, status, tokens: undefined }], select: [1] });
    expect(report.attempts.map(a => a.outcome)).toEqual([status, "missing"]);
    expect(report.noWinner).toEqual(["AC1"]);
    expect(report.selected).toEqual([]);
    expect(report.tokens).toBeNull();
  }
  const stale = { ...first, observation: pass({ ...first.observation!.key, tree: "old" }) };
  const report = replay({ results: [stale, result(2)], select: [2] });
  expect(report.attempts.map(a => a.outcome)).toEqual(["stale", "passed"]);
  expect(report.tokens).toBe(10);
  expect(report.selected).toEqual([2]);
  for (const bad of [{ ...first, observation: undefined }, { ...first, rubric: "other" }, { ...first, observation: failure },
    { ...first, tokens: 21 }, { ...first, elapsedMs: 101 }, stale]) {
    expect(replay({ results: [bad], select: [1] }).selected).toEqual([]);
  }
  expect(() => replay({ results: [first, first] })).toThrow();
  expect(() => replay({ results: [result(3)] })).toThrow();
});

test("blocked steps never win and missing token data is not inferred from a passing check", () => {
  const preview = previewAttempts({ ...race(), slots: 1 });
  const report = replayAttempts(preview, { activeRevision: 3, results: [{ ...result(1), tokens: undefined }, result(2)], select: [2] });
  expect(report.attempts.map(a => a.outcome)).toEqual(["passed", "blocked"]);
  expect(report.selected).toEqual([]);
  expect(report.tokens).toBeNull();
});

for (const shape of ["single", "repair", "race"] as const) test(shape + " with one criterion honors a declared full check", () => {
  const plan = shape === "race" ? race() : input({ shape, arms: [{ ...arm(2, "AC1"), witness: shape === "repair" ? witness : undefined }] });
  const full = { ...check, attempt: 3, criterion: "parent", matrix: ["boundary"] };
  const preview = previewAttempts({ ...plan, full });
  const choice = { activeRevision: 3, results: plan.arms.map(a => result(a.attempt)), select: [2] };
  const combined: NonNullable<AttemptReplay["combined"]> = {
    parts: [{ attempt: 2, ...candidate(2) }],
    cohort: { id: 1, revision: 1, silent: true, members: new Map(), intents: new Map(), held: new Set(),
      integration: { task: binding.task, owner: "pi", gen: binding.ownerGeneration, revision: 1,
        tree: candidate(3).tree, at: 1, requests: 1, confirmed: true } },
    result: { ...result(3, "parent"), observation: { ...pass(key(3, "parent")), cases: { boundary: "passed" } } },
  };
  const evaluate = (change: Partial<typeof combined>) => replayAttempts(preview, { ...choice, combined: { ...combined, ...change } });
  const failed = evaluate({ result: { ...combined.result, observation: { ...failure, key: key(3, "parent") } } });
  expect(failed.attempts.at(-1)?.outcome).toBe("failed");
  expect(failed.parent).toBe("failed");
  expect(replayAttempts(preview, choice).parent).toBe("missing");
  expect(evaluate({ cohort: undefined }).parent).toBe("unconfirmed");
  expect(evaluate({ parts: [{ attempt: 2, ...candidate(1) }] }).parent).toBe("stale");
  expect(evaluate({ result: { ...combined.result, status: "lost" } }).parent).toBe("lost");
  expect(evaluate({}).parent).toBe("passed");
  expect(replayAttempts(previewAttempts(plan), choice).parent).toBe("passed");
});

test("combined verifier usage includes the losing arm and the full check exactly once", () => {
  const full = { ...check, attempt: 4, criterion: "parent", matrix: ["boundary"] };
  const preview = previewAttempts({ ...race(), shape: "mixed", arms: [...race().arms, arm(3)], full });
  const results = [result(1), result(2), result(3, "AC3")];
  const parts = [1, 3].map(attempt => ({ ...candidate(attempt), attempt }));
  const cohort = { id: 1, revision: 1, silent: true, members: new Map(), intents: new Map(), held: new Set<number>(),
    integration: { task: binding.task, owner: "pi", gen: binding.ownerGeneration, revision: 1,
      tree: candidate(4).tree, at: 1, requests: 1, confirmed: true } };
  const run = (patch: Partial<AttemptReplay["results"][number]>, select = [1, 3]) => replayAttempts(preview, {
    activeRevision: 3, results, select, combined: { cohort, parts, result: {
      ...result(4, "parent"), tokens: 7, elapsedMs: 11,
      observation: { ...pass(key(4, "parent")), cases: { boundary: "passed" } }, ...patch,
    } },
  });
  const report = run({});
  expect(report.parent).toBe("passed");
  expect(report.tokens).toBe(22);
  expect(report.attempts.map(a => a.attempt)).toEqual([1, 2, 3, 4]);
  expect(report.attempts.at(-1)).toEqual({ attempt: 4, criterion: "parent", candidate: candidate(4),
    tokens: 7, elapsedMs: 11, outcome: "passed" });
  expect(report.ties).toEqual([{ criterion: "AC1", attempts: [1, 2] }]);
  expect(report.selected).toEqual([1, 3]);
  expect(run({}, [4]).selected).toEqual([]);
  const failed = run({ observation: { ...failure, key: key(4, "parent") } });
  expect(failed.parent).toBe("failed");
  expect(failed.attempts.at(-1)?.outcome).toBe("failed");
  expect(failed.tokens).toBe(22);
  const missing = run({ tokens: undefined, elapsedMs: undefined });
  expect(missing.attempts.at(-1)).toMatchObject({ attempt: 4, tokens: null, elapsedMs: null });
  expect(missing.tokens).toBeNull();
  expect(run({ tokens: 0 }).tokens).toBe(15);
  expect(run({ status: "late" }, []).tokens).toBe(22);
  expect(() => run({ tokens: -1 })).toThrow();
  expect(() => run({ elapsedMs: -1 })).toThrow();
  expect(() => run({ tokens: Number.MAX_SAFE_INTEGER })).toThrow();
  expect(() => run({ attempt: 1 })).toThrow();
});

test("replay preserves late, lost, unknown and stale outcomes when limits or rubric also disagree", () => {
  const first = result(1);
  const classify = (patch: Partial<typeof first>, activeRevision = binding.goalRevision) => {
    const report = replay({ activeRevision, results: [{ ...first, ...patch }], select: [1] });
    expect(report.selected).toEqual([]);
    return report.attempts[0]!.outcome;
  };
  for (const excess of [{ tokens: 21 }, { elapsedMs: 101 }]) {
    for (const status of ["late", "lost", "unknown"] as const) expect(classify({ ...excess, status })).toBe(status);
    expect(classify(excess, binding.goalRevision + 1)).toBe("stale");
    expect(classify({ ...excess, observation: pass({ ...key(1, "AC1"), tree: "old" }) })).toBe("stale");
    expect(classify(excess)).toBe("disqualified");
    expect(classify({ ...excess, observation: failure })).toBe("disqualified");
  }
  expect(classify({ rubric: "other", observation: pass({ ...key(1, "AC1"), head: "old" }) })).toBe("stale");
  expect(classify({ rubric: "other", observation: undefined })).toBe("unrun");
  expect(classify({ rubric: "other" })).toBe("disqualified");
});

test("a no-op fragment permits an unchanged tree only with a fresh confirmed full check", () => {
  const full = { ...check, attempt: 3, criterion: "parent", matrix: ["left", "right"] };
  const preview = previewAttempts(input({ arms: [arm(1), arm(2)], full }));
  const results = [result(1), result(2, "AC2")];
  const target = candidate(1);
  const combined: NonNullable<AttemptReplay["combined"]> = {
    parts: [1, 2].map(attempt => ({ ...candidate(attempt), attempt })),
    cohort: { id: 1, revision: 1, silent: true, members: new Map(), intents: new Map(), held: new Set(),
      integration: { task: binding.task, owner: "pi", gen: binding.ownerGeneration, revision: 1,
        tree: target.tree, at: 1, requests: 1, confirmed: true } },
    result: { ...result(3, "parent"), candidate: target,
      observation: { key: { ...key(3, "parent"), ...target }, executed: 2, passed: 2, failed: 0,
        cases: { left: "passed", right: "passed" } } },
  };
  const evaluate = (change: Partial<typeof combined>) => replayAttempts(preview, {
    activeRevision: 3, results, select: [1, 2], combined: { ...combined, ...change },
  }).parent;
  expect(evaluate({})).toBe("passed");
  expect(evaluate({ cohort: undefined })).toBe("unconfirmed");
  expect(evaluate({ result: { ...combined.result, observation: results[0]!.observation } })).toBe("stale");
  expect(evaluate({ result: { ...combined.result, observation: { ...pass(combined.result.observation!.key),
    cases: { left: "passed" } } } })).toBe("incomplete");
});
