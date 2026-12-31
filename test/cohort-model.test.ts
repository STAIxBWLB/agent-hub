import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Task } from "../src/hub/board.ts";
import { Cohorts, MAX_REQUESTS } from "../src/hub/cohorts.ts";
import { explore, vectors } from "../verification/cohort/model.ts";
import { cap, next, type Event, type State } from "../verification/cohort/oracle.ts";

const recorded = readFileSync(new URL("../verification/cohort/vectors.txt", import.meta.url), "utf8");

test("the bounded cohort graph exhausts the queue and reproduces every recorded vector", () => {
  expect(MAX_REQUESTS).toBe(cap);
  const run = explore();
  expect(run).toMatchObject({ status: "complete", distinct: 131, generated: 319, queued: 0 });
  expect(run.waiting).toHaveLength(100);
  expect(vectors(run)).toBe(recorded);
});

test("neither a bound nor an interruption can certify a partial graph", () => {
  let polls = 0;
  for (const partial of [explore({ maxExpanded: 1 }), explore({ interrupted: () => ++polls === 4 })]) {
    expect(partial.status).toBe("incomplete");
    expect(partial.queued).toBeGreaterThan(0);
    expect(() => vectors(partial)).toThrow("incomplete");
  }
});

function task(id: number, owner: string): Task {
  return {
    id, owner, title: "member " + id, detail: "", class: "implement", state: "in_progress",
    reviewer: null, refs: {}, signals: [], rejections: 0, history: [], created: 0, updated: 0,
  };
}

// Each prefix uses real, unmodified requests. Only the final probe can
// ignore a tree mismatch, and only where every other premise holds.
// In particular an ordinary re-request still records the actual new tree.
function replay({ state, trace }: { state: State; trace: Event[] }, omitTree: boolean) {
  const cohorts = new Cohorts({ silence: () => true, idle: () => false });
  const first = task(1, "kimi");
  let last = task(2, "codex");
  let generation = 0;
  let tree = "0";
  let factsCurrent = true;
  const gen = (t: Task) => t.id === last.id ? generation : 0;
  const saved = Date.now;
  let clock = 1000;
  Date.now = () => clock;
  try {
    const { cohort } = cohorts.join(last, [first], gen)!;
    expect(cohorts.completion(cohort, first, { gen: 0, tree, factsCurrent })).toEqual({ action: "proceed" });
    cohorts.closed(first.id);
    const request = () => cohorts.completion(cohort, last, { gen: generation, tree, factsCurrent });
    expect(request().action).toBe("request");
    expect(cohorts.isRetry(cohort, last, generation)).toBe(true);
    for (const event of trace) {
      switch (event) {
        case "stop": cohorts.turnEnded(first.owner!); break;
        case "edit": tree = "1"; break;
        case "toggleFacts": factsCurrent = !factsCurrent; break;
        case "handoff":
          cohorts.withdraw(last.id);
          last = task(2, "claude");
          generation++;
          cohorts.join(last, [first], gen);
          break;
        case "confirm":
          clock += 3000;
          expect(cohorts.isRetry(cohort, last, generation)).toBe(false);
          expect(request().action, trace.join(" ")).toBe("request");
          break;
      }
    }
    clock += 3000;
    expect(cohorts.isRetry(cohort, last, generation)).toBe(false);
    const target = cohort.integration!;
    expect(target, trace.join(" ")).toMatchObject({
      gen: state.targetGeneration, tree: String(state.targetTree), requests: state.requests,
    });
    expect(target.revision === cohort.revision).toBe(state.targetGeneration === state.generation);
    expect(cohort.members.get(first.id)?.stoppedAt !== undefined).toBe(state.stopped);
    const mask = omitTree && target.revision === cohort.revision && target.gen === generation
      && factsCurrent && cohort.members.get(first.id)?.stoppedAt !== undefined;
    const result = cohorts.completion(cohort, last, { gen: generation, tree: mask ? target.tree : tree, factsCurrent });
    const after = cohort.integration!;
    const phase = result.action === "proceed" ? (result.integrated ? "integrated" : "proceed")
      : result.action === "request" ? "waiting" : "unresolved";
    if (result.action === "request") expect(result.requests).toBe(after.requests);
    expect(!!after.confirmed).toBe(phase === "integrated");
    expect(!!after.closed).toBe(phase === "unresolved");
    return {
      decision: { phase, generation: after.gen, tree: after.tree, requests: after.requests },
      holds: cohorts.holds(last.id, generation, tree),
      holdsOtherTree: cohorts.holds(last.id, generation, tree === "0" ? "1" : "0"),
    };
  } finally {
    Date.now = saved;
  }
}

test("real completion agrees with the independent oracle on every waiting state", () => {
  const run = explore();
  expect(vectors(run)).toBe(recorded);
  const counts = { waiting: 0, integrated: 0, unresolved: 0 };
  for (const { state, trace } of run.waiting) {
    const expected = next(state, "confirm");
    const { decision } = replay({ state, trace }, false);
    expect(decision, trace.join(" ") || "start").toEqual({
      phase: expected.phase, generation: expected.targetGeneration,
      tree: String(expected.targetTree), requests: expected.requests,
    });
    counts[expected.phase]++;
  }
  expect(counts).toEqual({ waiting: 69, integrated: 11, unresolved: 20 });
});

test("omitting tree equality changes six decisions, including stop then edit", () => {
  const differences: string[] = [];
  for (const { state, trace } of explore().waiting) {
    const mutant = replay({ state, trace }, true);
    if (mutant.decision.phase === next(state, "confirm").phase) continue;
    expect(mutant.decision.phase).toBe("integrated");
    expect(state.tree).not.toBe(state.targetTree);
    differences.push(trace.join(" "));
  }
  expect(differences).toHaveLength(6);
  expect(differences).toContain("stop edit");
});

test("downstream holds rejects every modified tree even after a mutant confirmation", () => {
  let rejected = 0;
  for (const { state, trace } of explore().waiting) {
    const original = replay({ state, trace }, false);
    if (original.decision.phase === "integrated") {
      expect(original.holds).toBe(true);
      expect(original.holdsOtherTree).toBe(false);
    }
    const mutant = replay({ state, trace }, true);
    if (mutant.decision.phase !== "integrated" || state.tree === state.targetTree) continue;
    expect(mutant.holds, trace.join(" ")).toBe(false);
    expect(mutant.holdsOtherTree).toBe(true);
    rejected++;
  }
  expect(rejected).toBe(6);
});

test("the optional predicate check uses the same bounds and removes only tree equality", () => {
  const spec = readFileSync(new URL("../verification/cohort/Cohort.tla", import.meta.url), "utf8");
  const normal = readFileSync(new URL("../verification/cohort/Cohort.cfg", import.meta.url), "utf8");
  const control = readFileSync(new URL("../verification/cohort/MissingTree.cfg", import.meta.url), "utf8");
  expect(normal).toContain("Values = {0, 1}");
  expect(normal).toContain("Cap = " + cap);
  expect(normal).toContain("CheckTree = TRUE");
  expect(normal).toContain("INVARIANTS AcceptsValid AcceptedTarget");
  expect(control).toBe(normal.replace("CheckTree = TRUE", "CheckTree = FALSE"));
  expect(spec).toContain("~CheckTree \\/ tree = targetTree");
});
