import { expect, test } from "bun:test";
import type { Filing, Task, TaskClass } from "../src/hub/board.ts";
import { filingKind, headlessFilings, withoutPrBlockers } from "../src/hub/no-change.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";

const head = "a".repeat(40);
function kind(patch: Partial<Task> = {}, rest: { build?: boolean; secret?: boolean; reviewedHead?: string; supported?: boolean; submitted?: Task["refs"]; filed?: Filing } = {}) {
  const task = { id: 1, class: "plan", refs: {}, history: [], ...patch } as unknown as Task;
  return filingKind({ task, submitted: rest.submitted, build: rest.build ?? false, filed: rest.filed, reviewedHead: rest.reviewedHead, supported: rest.supported ?? true, isPii: () => rest.secret === true });
}

test("#2380 every recorded head names a change, one kept only in the review history included", () => {
  for (const sdlc of [{ localHead: head }, { head }, { reviewedHead: head }, { redFirst: { green: { head } } }])
    expect(kind({ sdlc: sdlc as unknown as Task["sdlc"] }).reason).toContain("a recorded head");
  expect(kind({}, { reviewedHead: head }).reason).toContain("a recorded head");
  expect(kind({ sdlc: { pr: 7 } as Task["sdlc"] }).reason).toContain("PR #7");
});

test("#2380 a private task is never read as no change, and its next step is the same for every one", () => {
  const bare = kind({}, { secret: true });
  expect(bare).toMatchObject({ noChange: false, reason: expect.stringMatching(/reads no PR for a private task.*cancel it/) });
  expect(kind({ refs: { commit: head }, class: "implement", plan: { paths: ["src/a.ts"] } }, { secret: true, build: true })).toEqual(bare);
});

test("#2380 only enforce with the built-in stages has filings without a change", () => {
  const stages = ["plan", "review", "merge"], definitions = { plan: { base: "plan" }, review: { base: "review" }, merge: { base: "merge" } };
  for (const mode of ["off", "advise", "enforce"] as const) {
    expect(headlessFilings(sdlcConfig({ mode, auto_merge: "off", required_checks: ["gate"] }))).toBe(mode === "enforce");
    expect(headlessFilings(sdlcConfig({ mode, auto_merge: "off", required_checks: ["gate"], stages, definitions }))).toBe(false);
  }
  expect(headlessFilings(undefined)).toBe(false);
  expect(kind({}, { supported: false }).reason).toMatch(/own lifecycle stages ask every task for a PR: open its PR/);
});

test("#2380 a criteria checklist names a change, with or without a head", () => {
  for (const criteria of [{ id: "x", criteria: [] }, { id: "x", head, criteria: [] }])
    expect(kind({ sdlc: { criteria } as unknown as Task["sdlc"] }).reason).toContain("counts only at a PR head");
  expect(withoutPrBlockers(["PR identity missing", "current PR evidence unknown", "issue identity missing"])).toEqual(["issue identity missing"]);
});

// Every cell: only a card outside build that names nothing has no change, and a split changes none of them.
for (const cls of ["implement", "bulk_edit", "plan", "review", "summarize", "triage", "test"] as TaskClass[]) test(`#2380 a ${cls} card names no change only in the allowed cells`, () => {
  const wrong: string[] = [];
  const split = [{ at: 0, by: "user", event: "split", planning: { split: { children: [{ id: 2 }, { id: 3 }] } } }] as unknown as Task["history"];
  for (const build of cls === "implement" || cls === "bulk_edit" ? [true] : [true, false]) for (const paths of [undefined, [], ["src/a.ts"]])
    for (const history of [[], split]) for (const submitted of [undefined, {}, { paths: ["docs/read.md"] }, { commit: head }, { branch: "feat/x" }]) {
      const got = kind({ class: cls, plan: { paths }, history, deps: history.length ? [2, 3] : [] }, { build, submitted });
      const want = !build && !paths?.length && !submitted?.commit && !submitted?.branch;
      if (got.noChange !== want || want === !!got.reason) wrong.push(JSON.stringify([build, paths, history.length, submitted, got]));
    }
  expect(wrong).toEqual([]);
});

test("#2380 a filed card is no change only when it was stored as one and still names none", () => {
  const facts: Parameters<typeof kind>[] = [[], [{ plan: { paths: ["src/a.ts"] } }], [{ refs: { commit: head } }], [{ sdlc: { pr: 7 } as Task["sdlc"] }], [{}, { reviewedHead: head }]];
  const got = (["no_change", "change", "build"] as const).map(filed => facts.map(([patch, rest]) => kind(patch, { ...rest, filed }).noChange));
  expect(got).toEqual([[true, false, false, false, false], [false, false, false, false, false], [false, false, false, false, false]]);
  expect(kind({}, { filed: "change" }).reason).toMatch(/stored as a change .*request changes so its owner can call hub_task_done again$/);
});
