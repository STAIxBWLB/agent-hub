import { expect, test } from "bun:test";
import { CiWatchers, pollCi } from "../src/hub/ci-watch.ts";
import { readReviewReadiness, type SdlcGh } from "../src/hub/sdlc.ts";
import { readAdoptMergeEvidence } from "../src/hub/sdlc-merge.ts";
import { readTaskPullRequest } from "../src/hub/task-pr.ts";
import { A as head } from "./helpers/sdlc-fake-gh.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

const repo = "owner/repo", ubuntu = "check (ubuntu-latest)", job = ubuntu + " shard 6/6";
const target = { repo, pr: 1, id: 1, head, phase: "approved" as const, deadlineAt: Date.now() + 5000 };
const receipt = { repo, pr: 1, stage: "implement" as const, reviewedHead: head };
const earlier = "2026-12-25T09:50:00Z", later = "2026-12-25T09:56:00Z";
function row(name: string, databaseId: number, runAttempt: number, status: string, startedAt: string | null, workflow = "check") {
  return { name, status, startedAt, conclusion: status === "COMPLETED" ? "SUCCESS" : null,
    checkSuite: { workflowRun: { databaseId, runAttempt, workflow: { resourcePath: "/owner/repo/actions/workflows/" + workflow + ".yml" } } } };
}
const aggregate = row(ubuntu, 51758619210, 1, "COMPLETED", earlier);
const shard = row(job, 51763847294, 2, "IN_PROGRESS", later);
function graph(rows: unknown[], queries: string[] = []): SdlcGh {
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
  return async args => {
    queries.push(args.find(arg => arg.startsWith("query=")) ?? "");
    const pullRequest = { number: 1, headRefOid: head, state: "OPEN", isDraft: false, headRefName: "topic",
      isCrossRepository: false, headRepository: { nameWithOwner: repo }, mergeable: "MERGEABLE",
      reviewThreads: page([]), reviewRequests: page([]), reviewDecision: "APPROVED", timelineItems: page([]),
      commits: page([{ commit: { oid: head, statusCheckRollup: { contexts: page(rows) } } }]) };
    return { code: 0, stdout: JSON.stringify({ data: { repository: { nameWithOwner: repo, pullRequest } } }) };
  };
}

test("#2537: run and attempt take precedence over clocks, across the same workflow and aggregate only", async () => {
  const read = async (active: unknown) => (await pollCi(target, head, [ubuntu], graph([aggregate, active]), true)).result;
  expect(await read(row(job, 1, 3, "IN_PROGRESS", later))).toBe("passed");
  expect(await read(row(job, 51763847294, 2, "IN_PROGRESS", later, "other"))).toBe("passed");
  expect(await read({ ...shard, name: "check (macos-latest) shard 1/5" })).toBe("passed");
  expect(await read(shard)).toBe("pending");
  expect(await read({ ...shard, startedAt: null, checkSuite: null })).toBe("pending");
  expect(await read({ ...shard, startedAt: "2026-12-24T00:00:00Z" })).toBe("pending");
  const second = row(ubuntu, 10, 2, "COMPLETED", earlier);
  const old = row(job, 10, 1, "IN_PROGRESS", later);
  expect((await pollCi(target, head, [ubuntu], graph([second, old]), true)).result).toBe("passed");
  expect(await read(row(job, 51758619210, 2, "QUEUED", null))).toBe("pending");
});

test("#2537: gh pr view uses start times and cannot certify a tied or undated shard", async () => {
  const read = (startedAt: string | null) => pollCi(target, head, ["seeded guards"], async () => ({
    code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", statusCheckRollup: [
      { name: "seeded guards", workflowName: "check", startedAt: earlier, status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "seeded guards (2/4)", workflowName: "check", startedAt, status: "QUEUED" },
    ] }),
  }));
  expect(await read("2026-12-24T00:00:00Z")).toBe("passed");
  for (const time of [later, earlier, null]) expect(await read(time)).toBe("pending");
});

for (const outcome of ["passed", "failed"]) test("#2537: no premature notice, one final notice when the rerun " + outcome, async () => {
  let done = false, polls = 0;
  const notices: string[] = [];
  const conclusion = outcome === "passed" ? "SUCCESS" : "FAILURE";
  const watcher = new CiWatchers({
    pollMs: 5, current: () => true, finish: (_, result) => { notices.push(result); },
    poll: async watch => {
      const rows = done ? [aggregate, { ...shard, status: "COMPLETED", conclusion },
        { ...shard, name: ubuntu, status: "COMPLETED", conclusion }] : [aggregate, shard];
      const result = await pollCi(watch, head, [ubuntu], graph(rows), true);
      polls++;
      return result;
    },
  });
  try {
    watcher.start(target);
    expect(await until(() => polls >= 2)).toBe(true);
    expect(notices).toEqual([]);
    const before = polls;
    done = true;
    expect(await until(() => polls >= before + 3)).toBe(true);
    expect(notices).toEqual([outcome]);
  } finally { watcher.stopAll(); }
});

test("#2537: merge adoption recognizes a newer run before its aggregate exists", async () => {
  const queries: string[] = [];
  const evidence = await readAdoptMergeEvidence(receipt, graph([aggregate, shard], queries));
  expect(evidence?.checks.find(check => check.name === ubuntu)?.state).toBe("pending");
  expect(queries[0]).toMatch(/workflowRun\s*\{[^}]*databaseId[^}]*runAttempt/);
});

test("#2537: admission and task PR read the shard before selecting required names", async () => {
  const queries: string[] = [], run = graph([aggregate, shard], queries);
  const view = await readTaskPullRequest({ repo, pr: 1, commit: head, branch: "topic", requiredChecks: [ubuntu], current() {} }, run);
  expect(view.checks).toEqual([{ name: ubuntu, state: "pending" }]);
  expect((await readReviewReadiness(receipt, head, run, [ubuntu])).blockers.join(" ")).toContain("pending " + ubuntu);
  expect(queries).toHaveLength(2);
  for (const query of queries) expect(query).toMatch(/workflowRun\s*\{[^}]*databaseId[^}]*runAttempt/);
});
