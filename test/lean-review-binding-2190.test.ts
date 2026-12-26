import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { Task } from "../src/hub/board.ts";
import type { CodeFactResult, CodeFacts, CodeSymbol } from "../src/hub/code-facts.ts";
import { LeanReview } from "../src/hub/lean-review.ts";
import { renderReviewBrief, withCodeSymbols, type ReviewBrief } from "../src/hub/review-brief.ts";
import { buildTaskCodeSymbols } from "../src/hub/task-code-symbols.ts";

const head = "a".repeat(40), base = "b".repeat(40), root = "/fixture";
const packet: ReviewBrief = {
  head, base: "origin/main", mergeBase: base, reviewable: [{ path: "a.ts", status: "M" }],
  excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [],
};
const symbol: CodeSymbol = { name: "observed", kind: "fn", path: "a.ts", line: 1, endLine: 2, ambiguous: false, change: "unknown" };

function fixture(previous?: string, qualityDelta?: CodeFacts["qualityDelta"]) {
  const task: Task = {
    id: 1, created: 1, updated: 2, title: "test", detail: "", class: "implement", owner: "codex", reviewer: null,
    state: "in_progress", refs: { commit: head }, rejections: 0, signals: [], history: [],
  };
  const state = {
    stored: { ...task, refs: previous ? { commit: previous } : {} } as Task,
    private: false, policy: 1, provider: "v1" as string | undefined, calls: 0, fail: false,
    observe: (_current: () => boolean) => {},
  };
  const observations = new Map<string, CodeFactResult<CodeSymbol[]>>();
  const lean = new LeanReview({
    get: id => id === state.stored.id ? state.stored : undefined, observations, policy: () => state.policy,
    eligible: t => !state.private && !t.signals.includes("pii"), allowed: text => !text.includes("private"),
    facts: {
      qualityDelta,
      leanIdentity: () => state.provider,
      changedSymbolsLean: async (_repo, _root, _base, _head, _paths, options) => {
        state.calls++;
        state.observe(options!.current!);
        return state.fail ? { provider: "alean", state: "unknown" } : { provider: "alean", state: "known", value: [symbol] };
      },
    },
  });
  return { state, lean, task, observations };
}

for (const previous of [undefined, base]) {
  test("alean keeps staged " + (previous ? "refile" : "first submission") + " separate from the stored head", async () => {
    const { state, lean, task } = fixture(previous);
    const current = await lean.prepare(task, root, packet);
    expect(current()).toBe(true);
    expect(state.calls).toBe(1);
    expect(lean.lookup(task, root, packet).state).toBe("unknown");
    state.stored = { ...task, updated: 3, state: "in_review" };
    expect(lean.lookup(state.stored, root, packet).state).toBe("known");
    expect(lean.lookup(state.stored, "/elsewhere", packet).state).toBe("unknown");
    expect(lean.lookup(state.stored, root, { ...packet, mergeBase: head }).state).toBe("unknown");
    expect(lean.lookup(state.stored, root, { ...packet, reviewable: [{ path: "b.ts", status: "M" }] }).state).toBe("unknown");
    expect(lean.lookup({ ...task, id: 2 }, root, packet).state).toBe("unknown");
    state.provider = "v2";
    expect(lean.lookup(task, root, packet).state).toBe("unknown");
    await lean.prepare(task, root, packet);
    expect(state.calls).toBe(2);
    state.policy++;
    expect(lean.lookup(task, root, packet).state).toBe("unknown");
  });
}

test("a private, withheld, unnameable or unavailable packet never starts the provider", async () => {
  const { state, lean, task } = fixture(head);
  state.private = true;
  await lean.prepare(task, root, packet);
  state.private = false;
  await lean.prepare(task, root, { ...packet, withheld: 1 });
  await lean.prepare(task, root, { ...packet, ledgerSkipsPrivatePaths: true });
  await lean.prepare(task, root, { ...packet, reviewable: [{ path: "private.ts", status: "M" }] });
  state.provider = undefined;
  await lean.prepare(task, root, packet);
  expect(state.calls).toBe(0);
  expect(lean.lookup(task, root, packet).state).toBe("unknown");
});

for (const change of ["privacy", "owner", "policy", "history", "head"]) {
  test("alean drops an in-flight answer after a change to " + change, async () => {
    const { state, lean, task, observations } = fixture(head);
    const pending = lean.prepare(task, root, packet);
    if (change === "privacy") state.private = true;
    if (change === "owner") state.stored = { ...task, owner: "other" };
    if (change === "policy") state.policy++;
    if (change === "history") state.stored = { ...task, updated: 3 };
    if (change === "head") state.stored = { ...task, refs: { commit: base } };
    const current = await pending;
    expect(state.calls).toBe(1);
    expect(current()).toBe(false);
    expect(observations.size).toBe(0);
  });
}

test("revocation stays effective through dispatch and an unavailable result is retryable", async () => {
  const { state, lean, task } = fixture(head);
  let valid: boolean | undefined;
  state.observe = current => { state.private = true; valid = current(); state.private = false; };
  await lean.prepare(task, root, packet);
  expect(valid).toBe(false);
  expect(lean.lookup(task, root, packet).state).toBe("unknown");
  state.observe = () => {};
  state.fail = true;
  await lean.prepare(task, root, packet);
  state.fail = false;
  await lean.prepare(task, root, packet);
  expect(state.calls).toBe(3);
  expect(lean.lookup(task, root, packet).state).toBe("known");
});

test("daemon preparation keeps a memory hit separate from fresh review evidence and leaves off unchanged", async () => {
  const { state, task, lean, observations } = fixture(head);
  const key = JSON.stringify([root, head, base]);
  const legacy = { state: "known", value: [{ ...symbol, name: "legacy" }] } as const;
  observations.set(key, { state: "known", value: [...legacy.value] });
  const memorySymbols = new Map([[key, { state: "known" }]]);
  // Exercise the same daemon port as the legacy #684 memory fixture, without starting a daemon.
  const source = readFileSync(new URL("../src/hub/daemon.ts", import.meta.url), "utf8");
  const body = source.split("prepareReviewBrief: async task => {")[1]!.split("    memorySymbolNodes: task => {")[0]!.replace(/\n    },\s*$/, "");
  let mode: "off" | "advise" = "off", privateTask = false;
  const prepare = runInNewContext(new Bun.Transpiler({ loader: "ts" }).transformSync("globalThis.prepare = async task => {" + body + "};"), {
    tasks: { isPii: () => privateTask }, executionRoot: () => root, buildReviewBrief: () => packet,
    briefPolicy: () => ({ lean: mode === "advise" ? lean : undefined }),
    memorySymbols, memoryStore: {}, reviewSymbols: observations,
  }) as (task: Task) => Promise<void>;
  await prepare(task);
  mode = "advise";
  privateTask = true;
  await prepare(task);
  expect(state.calls).toBe(0);
  privateTask = false;
  await prepare(task);
  expect(state.calls).toBe(1);
  expect(memorySymbols.size).toBe(1);
  const allow = () => true;
  const original = withCodeSymbols(packet, observations.get(key)!, undefined, allow);
  const shown = withCodeSymbols(original, lean.lookup(task, root, packet), undefined, allow);
  expect(renderReviewBrief(shown)).toContain("observed (fn");
  expect(renderReviewBrief(shown)).not.toContain("legacy (fn");
  // #2485 T2: in advise mode the stored symbols come from the alean slot. Off mode keeps the ripwire ones.
  expect(buildTaskCodeSymbols(shown, "test", allow)?.symbols.map(row => row.name)).toEqual(["observed"]);
  expect(buildTaskCodeSymbols(original, "test", allow)?.symbols.map(row => row.name)).toEqual(["legacy"]);
});

test("#2545 a same-head quality result is visible only after the staged PR identity is stored", async () => {
  let calls = 0;
  const { state, lean, task } = fixture(head, async () => {
    calls++;
    return { files: 1, added: 1, removed: 0, unread: 0, quality: { state: "unknown" } };
  });
  const staged: Task = { ...task, sdlc: { repo: "owner/repo", pr: 42, stage: "review" } };
  const current = await lean.prepare(staged, root, packet);
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(lean.quality(staged, root, packet)).toBeUndefined();
  state.stored = { ...staged, updated: 3, state: "in_review" };
  expect(current()).toBe(true);
  expect(lean.lookup(state.stored, root, packet).state).toBe("known");
  expect(lean.quality(staged, root, packet)?.added).toBe(1);
  state.stored = { ...state.stored, sdlc: { ...staged.sdlc!, pr: 43 } };
  expect(lean.quality(staged, root, packet)).toBeUndefined();
  expect(lean.quality(state.stored, root, packet)).toBeUndefined();
  expect(current()).toBe(false);
  expect(lean.lookup(staged, root, packet).state).toBe("unknown");
});

test("#2545 storing a different repository for the same PR number revokes the prepared symbols", async () => {
  const { state, lean, task, observations } = fixture(head);
  const staged: Task = { ...task, sdlc: { repo: "owner/repo", pr: 42, stage: "review" } };
  const current = await lean.prepare(staged, root, packet);
  expect(observations.size).toBe(1);
  state.stored = { ...staged, updated: 3, state: "in_review", sdlc: { ...staged.sdlc!, repo: "other/repo" } };
  expect(current()).toBe(false);
  expect(observations.size).toBe(0);
});
