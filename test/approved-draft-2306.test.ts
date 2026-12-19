import { expect, test } from "bun:test";
import { CiWatchers, ciWatchStatusKey, pollCi, type CiOutcome, type CiWatch } from "../src/hub/ci-watch.ts";
import type { SdlcGh } from "../src/hub/sdlc.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

const head = "a".repeat(40), required = ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"];


test("#2306 D6: an approved draft stays pending through restart until ready, then full CI is read at the same head", async () => {
  const state = { draft: true, readyAt: undefined as string | undefined, reads: 0, writes: 0 };
  const run: SdlcGh = async args => {
    if (args[0] === "pr" && args[1] === "ready") { state.writes++; return { code: 0, stdout: "" }; }
    state.reads++;
    const query = args.find(arg => arg.startsWith("query=")) ?? "";
    expect(query).toContain("READY_FOR_REVIEW_EVENT");
    return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: head, state: "OPEN", isDraft: state.draft, mergeable: "MERGEABLE",
      timelineItems: { nodes: state.readyAt ? [{ createdAt: state.readyAt }] : [] },
      commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: {
        nodes: required.map(name => ({ name, status: "COMPLETED", conclusion: "SUCCESS" })), pageInfo: { hasNextPage: false },
      } } } }] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } }) };
  };
  const task = { id: 41, created: 1_800_000_000_000 };
  const watch: CiWatch = { ...task, repo: "Org/Repo", pr: 7, head, phase: "approved", deadlineAt: Date.now() + 5_000 };
  const outcomes: CiOutcome[] = [];
  let watchers = new CiWatchers({ pollMs: 5, current: () => true,
    poll: w => pollCi(w, w.head, required, run, true), finish: (_w, result) => { outcomes.push(result); } });
  watchers.start(watch);
  expect(await until(() => state.reads > 0)).toBe(true);
  expect(watchers.size).toBe(1);
  expect(outcomes).toEqual([]); // deferred draft checks do not report merge readiness

  // The status identity survives casing changes and a watcher restart; the task incarnation and full SHA remain bound.
  const key = ciWatchStatusKey(task, watch.repo, watch.pr, head);
  expect(ciWatchStatusKey(task, "org/repo", watch.pr, head)).toBe(key);
  watchers.stopAll();
  watchers = new CiWatchers({ pollMs: 5, current: () => true,
    poll: w => pollCi(w, w.head, required, run, true), finish: (_w, result) => { outcomes.push(result); } });
  const priorReads = state.reads;
  watchers.start(watch);
  expect(await until(() => state.reads > priorReads)).toBe(true);
  expect(watchers.size).toBe(1);
  expect(outcomes).toEqual([]);

  state.draft = false;
  state.readyAt = new Date(Date.now() - 1_000).toISOString();
  expect(await until(() => outcomes.includes("passed"))).toBe(true);
  expect(watchers.size).toBe(1); // a passed approved phase remains observed until task/head changes
  expect(state.writes).toBe(0); // fixture path never invokes `gh pr ready`
  expect(ciWatchStatusKey({ ...task, created: task.created + 1 }, watch.repo, watch.pr, head)).not.toBe(key);
  expect(watchers.start({ ...watch, created: task.created + 1 })).toBe(true);
  expect(watchers.start({ ...watch, created: task.created + 1 })).toBe(false);
  watchers.stopAll();
});
