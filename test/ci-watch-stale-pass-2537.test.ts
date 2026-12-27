import { expect, test } from "bun:test";
import { effectiveCheckRuns, isUnfinishedCheckStatus } from "../src/hub/ci-check-runs.ts";
import { CiWatchers, pollCi } from "../src/hub/ci-watch.ts";
import { type SdlcGh } from "../src/hub/sdlc.ts";
import { A as head } from "./helpers/sdlc-fake-gh.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

// #2537 follow-up: an older pass stays pending while a newer run's shard exists, running or finished, until the newer aggregate row exists.
const repo = "owner/repo", ubuntu = "check (ubuntu-latest)", job = ubuntu + " shard 6/6";
const target = { repo, pr: 1, id: 1, head, phase: "approved" as const, deadlineAt: Date.now() + 5000 };
const earlier = "2026-12-25T09:50:00Z", later = "2026-12-25T09:56:00Z";
function row(name: string, databaseId: number | null, runAttempt: number | null, status: string, startedAt: string | null, conclusion: string | null = status === "COMPLETED" ? "SUCCESS" : null, workflow = "check") {
  return { name, status, startedAt, conclusion,
    checkSuite: { workflowRun: { databaseId, runAttempt, workflow: { resourcePath: "/owner/repo/actions/workflows/" + workflow + ".yml" } } } };
}
const old = row(ubuntu, 100, 1, "COMPLETED", earlier);
const stateOf = (rows: unknown[]) => { const [row] = effectiveCheckRuns(rows).filter(item => (item as { name: string }).name === ubuntu) as { status: string }[]; return row!.status; };
function graph(rows: unknown[]): SdlcGh {
  const page = (nodes: unknown[]) => ({ nodes, pageInfo: { hasNextPage: false } });
  return async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { nameWithOwner: repo, pullRequest: { number: 1, headRefOid: head, state: "OPEN", isDraft: false, headRefName: "topic",
    isCrossRepository: false, headRepository: { nameWithOwner: repo }, mergeable: "MERGEABLE", reviewThreads: page([]), reviewRequests: page([]), reviewDecision: "APPROVED", timelineItems: page([]),
    commits: page([{ commit: { oid: head, statusCheckRollup: { contexts: page(rows) } } }]) } } } }) });
}

test("every unfinished status counts, a finished one does not", () => {
  for (const status of ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"]) expect(isUnfinishedCheckStatus(status)).toBe(true);
  for (const status of ["COMPLETED", "", undefined, null, 3]) expect(isUnfinishedCheckStatus(status)).toBe(false);
});

for (const status of ["WAITING", "PENDING", "REQUESTED", "QUEUED", "IN_PROGRESS"]) test(`a newer shard in status ${status} holds the old pass`, () => {
  expect(stateOf([old, row(job, 200, 1, status, later, null)])).toBe("PENDING");
});

test("when the last newer shard has finished and no newer aggregate exists yet, the old pass stays pending", () => {
  expect(stateOf([old, row(job, 200, 1, "COMPLETED", later)])).toBe("PENDING");
  expect(stateOf([old, row(job, 200, 1, "COMPLETED", later, "FAILURE")])).toBe("PENDING");
  // The same run attempt later: the old run's id with a higher attempt is newer too.
  expect(stateOf([old, row(job, 100, 2, "COMPLETED", later)])).toBe("PENDING");
});

test("the newer aggregate row ends the hold", () => {
  const next = row(ubuntu, 200, 1, "COMPLETED", later), finished = row(job, 200, 1, "COMPLETED", later);
  expect(stateOf([old, finished, next])).toBe("COMPLETED");
  expect(stateOf([old, finished, { ...next, conclusion: "FAILURE" }])).toBe("COMPLETED");
});

test("a shard of another workflow, an older run, the same run, or a cancelled or skipped one never holds the pass", () => {
  expect(stateOf([old, row(job, 200, 1, "COMPLETED", later, "SUCCESS", "other")])).toBe("COMPLETED");
  expect(stateOf([old, row(job, 99, 1, "COMPLETED", earlier)])).toBe("COMPLETED");
  expect(stateOf([old, row(job, 100, 1, "COMPLETED", later)])).toBe("COMPLETED");
  expect(stateOf([old, row(job, 200, 1, "COMPLETED", later, "CANCELLED")])).toBe("COMPLETED");
  expect(stateOf([old, row(job, 200, 1, "COMPLETED", later, "SKIPPED")])).toBe("COMPLETED");
});

test("a finished shard of a run that has its own aggregate never holds, so an older run rerun later is not held forever", () => {
  // Run 200 finished with its shard and aggregate; run 100 is rerun as attempt 2 and its aggregate passes later, so it is the latest row by start time.
  const second = row(ubuntu, 200, 1, "COMPLETED", later), shardOf200 = row(job, 200, 1, "COMPLETED", later);
  const rerun = row(ubuntu, 100, 2, "COMPLETED", "2026-12-25T10:10:00Z");
  expect(stateOf([second, shardOf200, rerun])).toBe("COMPLETED");
  // Without the aggregate of run 200 in the rows, the same shard still holds the rerun's pass.
  expect(stateOf([shardOf200, rerun])).toBe("PENDING");
});

test("without run ids a finished shard holds only when it started strictly later; unknown order never holds", () => {
  const bare = (name: string, status: string, startedAt: string | null, conclusion: string | null = status === "COMPLETED" ? "SUCCESS" : null) => row(name, null, null, status, startedAt, conclusion);
  const base = bare(ubuntu, "COMPLETED", earlier);
  expect(stateOf([base, bare(job, "COMPLETED", later)])).toBe("PENDING");
  expect(stateOf([base, bare(job, "COMPLETED", earlier)])).toBe("COMPLETED");
  expect(stateOf([base, bare(job, "COMPLETED", null)])).toBe("COMPLETED");
  expect(stateOf([base, bare(job, "COMPLETED", "2026-12-25T09:40:00Z")])).toBe("COMPLETED");
});

for (const outcome of ["passed", "failed"]) test("no notice while only finished newer shards exist, one notice once the new aggregate arrives and it " + outcome, async () => {
  let aggregateArrived = false, polls = 0;
  const notices: string[] = [], conclusion = outcome === "passed" ? "SUCCESS" : "FAILURE";
  const finished = row(job, 200, 1, "COMPLETED", later, conclusion);
  const watcher = new CiWatchers({
    pollMs: 5, current: () => true, finish: (_, result) => { notices.push(result); },
    poll: async watch => {
      const rows = aggregateArrived ? [old, finished, { ...finished, name: ubuntu }] : [old, finished];
      const result = await pollCi(watch, head, [ubuntu], graph(rows), true);
      polls++;
      return result;
    },
  });
  try {
    watcher.start(target);
    expect(await until(() => polls >= 3)).toBe(true);
    expect(notices).toEqual([]);
    const before = polls;
    aggregateArrived = true;
    expect(await until(() => polls >= before + 3)).toBe(true);
    expect(notices).toEqual([outcome]);
  } finally { watcher.stopAll(); }
});
