import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { CiWatchers, pollCi, type CiOutcome, type CiPoll, type CiWatch } from "../src/hub/ci-watch.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";

// #785 P1b: one bounded CI watcher per exact PR head, with a fake gh. Intervals are a few milliseconds; nothing here waits on a real runner.
const head = "a".repeat(40), newer = "b".repeat(40);
const NAMES = ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"];
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(5); return condition(); };

class Recorder extends BasePeer {
  received: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() {}
  async deliver(envs: Envelope[]) { this.received.push(...envs); }
}

function rig(mode: "advise" | "enforce", watch: NonNullable<ConstructorParameters<typeof Tasks>[0]["ciWatch"]> = { deadlineMs: 5000, pollMs: 10 }) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-ci-watch-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const state = { conclusion: "IN_PROGRESS" as string, prHead: head, prState: "OPEN", polls: 0, draft: false,
    mergeable: "MERGEABLE", unresolved: 0, noChecks: false, unreadable: false, checkPage: false, threadPage: false,
    macosConclusion: undefined as string | undefined };
  const notices: string[] = [], unexpected: string[] = [];
  const checks = () => state.noChecks ? [] : NAMES.map(name => ({
    name, status: state.conclusion === "IN_PROGRESS" ? "IN_PROGRESS" : "COMPLETED",
    conclusion: name === "check (macos-latest)" && state.macosConclusion ? state.macosConclusion : state.conclusion,
  }));
  const gh: SdlcGh = async args => {
    if (args[0] === "pr" && args[1] === "view" && args.includes("--json") && !args.includes("headRefOid,state,statusCheckRollup,isDraft"))
      return { code: 0, stdout: JSON.stringify({ headRefOid: state.prHead, state: state.prState, statusCheckRollup: [], reviewRequests: [], files: [], changedFiles: 0 }) };
    const query = args.find(arg => arg.startsWith("query=")) ?? "";
    const watcher = args[0] === "api" && args[1] === "graphql" && query.includes("READY_FOR_REVIEW_EVENT");
    const admission = args[0] === "api" && args[1] === "graphql" && (query.includes("reviewRequests(first:100)") || query.includes("headRefOid reviewThreads(first:100)"));
    if (!watcher && !admission) { unexpected.push(query || args.slice(0, 2).join(" ")); throw new Error("unexpected fixture GitHub call"); }
    if (watcher) {
      state.polls++;
      if (state.unreadable) return { code: 1, stdout: "" };
    }
    return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: state.prHead, state: state.prState, isDraft: state.draft, mergeable: state.mergeable, timelineItems: { nodes: [] },
      commits: { nodes: [{ commit: { oid: state.prHead, tree: { oid: "c".repeat(40) }, statusCheckRollup: { contexts: { nodes: checks(), pageInfo: { hasNextPage: state.checkPage } } } } }] },
      reviewThreads: { nodes: Array.from({ length: state.unresolved }, () => ({ isResolved: false })), pageInfo: { hasNextPage: state.threadPage } },
    } } } }) };
  };
  const roles: Record<string, string[]> = { codex: ["implementer"], claude: ["reviewer"], director: ["conductor"] };
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", routing: () => loadRouting(cwd), notify: text => notices.push(text), ciWatch: watch,
    sdlc: { config: () => sdlcConfig({ mode, required_checks: NAMES }), gh } });
  const task = board.propose("user", { title: "finished implementation", class: "implement" });
  board.update(task.id, "user", "accepted", { owner: "codex", reviewer: "claude", state: "in_progress", refs: { commit: head }, sdlc: { stage: "build", repo: "o/r", issue: 1, pr: 1, head, localHead: head, localResult: "passed" } });
  const owner = new Recorder("codex"), reviewer = new Recorder("claude"), conductor = new Recorder("director");
  bus.add(owner); bus.add(reviewer); bus.add(conductor);
  cleanup.push(() => { tasks.stopCiWatchers(); bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); expect(unexpected).toEqual([]); });
  const watchers = () => (tasks as unknown as { ciWatchers: CiWatchers }).ciWatchers;
  const ciNotices = (peer: Recorder) => peer.received.filter(env => env.body.startsWith("ci_completed:"));
  const reviews = () => reviewer.received.filter(env => env.kind === "review");
  return { tasks, board, bus, task, state, notices, owner, reviewer, conductor, watchers, ciNotices, reviews, start: async () => { await owner.start(); await reviewer.start(); await conductor.start(); } };
}

test("a done at a head whose CI is pending starts one watcher; green tells the owner and reviewer once while the watch stays live (#785 AC3, AC5)", async () => {
  const r = rig("advise"); await r.start();
  const done = await r.tasks.done("codex", r.task.id, "ready");
  expect(done.state).toBe("in_review");
  expect(r.watchers().size).toBe(1);
  await sleep(60);
  expect(r.ciNotices(r.owner)).toHaveLength(0); // still pending: nothing is told
  r.state.conclusion = "SUCCESS";
  expect(await until(() => r.ciNotices(r.owner).length === 1 && r.ciNotices(r.reviewer).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain(`ci_completed: #${r.task.id} head ${head.slice(0, 12)} passed`);
  expect(r.ciNotices(r.owner)[0]!.priority).toBe("status");
  expect(r.watchers().size).toBe(1);
  const polls = r.state.polls;
  await sleep(120);
  expect(r.state.polls).toBeGreaterThan(polls); // keep observing the head until the next phase or close
  expect(r.ciNotices(r.owner)).toHaveLength(1); expect(r.ciNotices(r.reviewer)).toHaveLength(1); // one notice per head
});

test("a failed CI is told once and does not re-offer a review (#785 AC3)", async () => {
  const r = rig("advise"); await r.start();
  await r.tasks.done("codex", r.task.id, "ready");
  r.state.conclusion = "FAILURE";
  expect(await until(() => r.ciNotices(r.owner).length === 1 && r.ciNotices(r.reviewer).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain("failed");
  expect(r.ciNotices(r.owner)[0]!.priority).toBe("status");
  await sleep(60);
  expect(r.ciNotices(r.owner)).toHaveLength(1); // still failed on later reads: not told again
  expect(r.watchers().size).toBe(1); // a failed head stays watched for a rerun (#540)
});

test("a failed CI, then a rerun of the same head going green: one failed notice, one passed notice and the held review re-offered (#540)", async () => {
  const r = rig("enforce"); await r.start();
  r.board.update(r.task.id, "codex", "done", { state: "in_review" });
  const task = r.board.get(r.task.id)!;
  expect((r.tasks as unknown as { sendReview(t: typeof task, reviewer: string, why: string): boolean }).sendReview(task, "claude", "")).toBe(false);
  r.state.conclusion = "FAILURE";
  expect(await until(() => r.ciNotices(r.owner).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain(`${head.slice(0, 12)} failed`);
  await sleep(60);
  expect(r.reviews()).toHaveLength(0); // a failed result re-offers nothing
  r.state.conclusion = "IN_PROGRESS"; // attempt 2 of the same head starts
  await sleep(40);
  r.state.conclusion = "SUCCESS";
  expect(await until(() => r.ciNotices(r.owner).length === 2 && r.reviews().length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[1]!.body).toContain(`${head.slice(0, 12)} passed`);
  expect(r.reviews()[0]!.body).toContain("it is green now");
  expect(r.watchers().size).toBe(1);
  await sleep(120);
  expect([r.ciNotices(r.owner).length, r.ciNotices(r.reviewer).length, r.reviews().length]).toEqual([2, 2, 1]);
});

test("a review the hub held as premature is re-offered once CI is green, once (#785 AC3)", async () => {
  const r = rig("enforce"); await r.start();
  r.board.update(r.task.id, "codex", "done", { state: "in_review" });
  const task = r.board.get(r.task.id)!;
  // What a background reviewer change does: a review request with no admission, which enforce holds.
  expect((r.tasks as unknown as { sendReview(t: typeof task, reviewer: string, why: string): boolean }).sendReview(task, "claude", "")).toBe(false);
  expect(r.reviews()).toHaveLength(0);
  expect(r.watchers().size).toBe(1);
  await sleep(60);
  expect(r.reviews()).toHaveLength(0); // CI still pending: still held
  r.state.conclusion = "SUCCESS";
  expect(await until(() => r.reviews().length === 1)).toBe(true);
  expect(r.reviews()[0]!.body).toContain("it is green now");
  await sleep(120);
  expect(r.reviews()).toHaveLength(1);
  expect(r.ciNotices(r.reviewer)).toHaveLength(1);
});

test("a newer head and cancellation stop the watch; approval keeps it until merge (#785 AC5)", async () => {
  for (const move of ["newer head", "approved", "cancelled"] as const) {
    const r = rig("advise"); await r.start();
    await r.tasks.done("codex", r.task.id, "ready");
    expect(r.watchers().size).toBe(1);
    if (move === "newer head") r.board.update(r.task.id, "codex", "done", { refs: { commit: newer }, sdlc: { stage: "build", repo: "o/r", issue: 1, pr: 1, head: newer } });
    else if (move === "approved") await r.tasks.review("claude", r.task.id, "approved", "fine", undefined, head);
    else await r.tasks.cancel(r.task.id, "user", { reason: "dropped" });
    r.state.conclusion = "SUCCESS";
    if (move === "approved") {
      expect(r.watchers().size).toBe(1);
      expect(await until(() => r.ciNotices(r.reviewer).length === 1 && r.ciNotices(r.conductor).length === 1)).toBe(true);
      expect(r.ciNotices(r.owner)).toHaveLength(0);
      expect(r.ciNotices(r.reviewer)[0]!.body).toContain("merge ready");
      r.state.prState = "MERGED";
      expect(await until(() => r.watchers().size === 0)).toBe(true);
      const polls = r.state.polls;
      await sleep(60);
      expect(r.state.polls).toBe(polls);
      expect(r.ciNotices(r.reviewer)).toHaveLength(1);
      expect(r.ciNotices(r.conductor)).toHaveLength(1);
      continue;
    }
    await sleep(100);
    expect([move, r.watchers().size, r.ciNotices(r.owner).length, r.ciNotices(r.reviewer).length]).toEqual([move, 0, 0, 0]);
    const polls = r.state.polls;
    await sleep(60);
    expect(r.state.polls).toBe(polls);
  }
});

test("a done again at a newer head replaces the watcher: one watcher, and only the newer head is reported (#785 AC5)", async () => {
  const r = rig("advise"); await r.start();
  await r.tasks.done("codex", r.task.id, "ready");
  r.board.update(r.task.id, "claude", "changes_requested", { state: "changes_requested" });
  r.board.update(r.task.id, "codex", "accepted", { state: "in_progress", refs: { commit: newer }, sdlc: { stage: "build", repo: "o/r", issue: 1, pr: 1, head: newer, localHead: newer, localResult: "passed" } });
  r.state.prHead = newer;
  await r.tasks.done("codex", r.task.id, "again");
  expect(r.watchers().size).toBe(1);
  r.state.conclusion = "SUCCESS";
  expect(await until(() => r.ciNotices(r.owner).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain(newer.slice(0, 12));
  expect(r.ciNotices(r.owner).some(env => env.body.includes(head.slice(0, 12)))).toBe(false);
});

test("no watcher outlives its deadline: it stops reading and tells the console only (#785 AC5)", async () => {
  const r = rig("advise", { deadlineMs: 80, pollMs: 10 }); await r.start();
  await r.tasks.done("codex", r.task.id, "ready");
  expect(await until(() => r.watchers().size === 0)).toBe(true);
  expect(r.notices.join("\n")).toContain("CI did not finish within the watch deadline");
  expect(r.ciNotices(r.owner)).toHaveLength(0);
  const polls = r.state.polls;
  expect(polls).toBeGreaterThan(0);
  r.state.conclusion = "SUCCESS";
  await sleep(100);
  expect(r.state.polls).toBe(polls);
});

test("stopCiWatchers (daemon shutdown) ends every watcher; a green admission stays quiet and a lifecycle that is off starts none (#785 AC5)", async () => {
  const r = rig("advise"); await r.start();
  await r.tasks.done("codex", r.task.id, "ready");
  expect(r.watchers().size).toBe(1);
  r.tasks.stopCiWatchers();
  expect(r.watchers().size).toBe(0);
  const polls = r.state.polls;
  await sleep(60);
  expect(r.state.polls).toBe(polls);

  const green = rig("advise"); await green.start(); green.state.conclusion = "SUCCESS";
  await green.tasks.done("codex", green.task.id, "ready");
  expect(green.watchers().size).toBe(1);
  expect(await until(() => green.state.polls > 0)).toBe(true);
  expect(green.ciNotices(green.owner)).toHaveLength(0);
  expect(green.ciNotices(green.reviewer)).toHaveLength(0);
  expect(green.reviews()).toHaveLength(1);

  const off = rig("advise"); await off.start();
  (off.tasks as unknown as { d: { sdlc: { config: () => ReturnType<typeof sdlcConfig> } } }).d.sdlc.config = () => sdlcConfig({ mode: "off" });
  await off.tasks.done("codex", off.task.id, "ready");
  expect(off.watchers().size).toBe(0);
  expect(off.state.polls).toBe(0);
});

test("pollCi reads one pr view and maps head, state and the required checks", async () => {
  const reply = (extra: object, rows = NAMES.map(name => ({ name, status: "COMPLETED", conclusion: "SUCCESS" }))) => async () => ({ code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", statusCheckRollup: rows, ...extra }) });
  const target = { repo: "o/r", pr: 1 };
  expect(await pollCi(target, head, NAMES, reply({}))).toBe("passed");
  expect(await pollCi(target, newer, NAMES, reply({}))).toBe("superseded");
  expect(await pollCi(target, head, NAMES, reply({ state: "MERGED" }))).toBe("closed");
  expect(await pollCi(target, head, NAMES, reply({}, NAMES.map((name, i) => ({ name, status: i ? "COMPLETED" : "IN_PROGRESS", conclusion: "SUCCESS" }))))).toBe("pending");
  expect(await pollCi(target, head, NAMES, reply({}, NAMES.slice(1).map(name => ({ name, status: "COMPLETED", conclusion: "SUCCESS" }))))).toBe("pending"); // a required check not reported yet
  expect(await pollCi(target, head, NAMES, reply({}, NAMES.map((name, i) => ({ name, status: "COMPLETED", conclusion: i ? "SUCCESS" : "FAILURE" }))))).toBe("failed");
  expect(await pollCi(target, head, NAMES, reply({}, NAMES.map((name, i) => ({ name, status: "COMPLETED", conclusion: i ? "SUCCESS" : "SKIPPED" }))))).toBe("incomplete");
  expect(await pollCi(target, head, NAMES, async () => ({ code: 1, stdout: "" }))).toBe("pending");
  expect(await pollCi(target, head, NAMES, async () => ({ code: 0, stdout: "not json" }))).toBe("pending");
  expect(await pollCi({ repo: "--bad", pr: 1 }, head, NAMES, reply({}))).toBe("closed");
});

test("CiWatchers: one watcher per head stays live after success and a different head replaces it", async () => {
  const finished: string[] = [];
  const w = new CiWatchers({ deadlineMs: 5000, pollMs: 5, poll: async () => "passed", current: () => true, finish: (watch, outcome) => { finished.push(`${watch.head}:${outcome}`); } });
  expect(w.start({ id: 1, head, repo: "o/r", pr: 1 })).toBe(true);
  expect(w.start({ id: 1, head, repo: "o/r", pr: 1 })).toBe(false); // already watched
  expect(await until(() => finished.length === 1)).toBe(true);
  expect(w.outcomeOf(1, head)).toBe("passed");
  expect(w.start({ id: 1, head, repo: "o/r", pr: 1 })).toBe(false); // already reported
  expect(w.start({ id: 1, head: newer, repo: "o/r", pr: 1 })).toBe(true);
  expect(await until(() => finished.length === 2)).toBe(true);
  expect(finished).toEqual([`${head}:passed`, `${newer}:passed`]);
  expect(w.size).toBe(1);
  w.stopAll();
});

test("CiWatchers: a failed head is watched again and each outcome is told once (#540)", async () => {
  const finished: string[] = [];
  let result: "failed" | "pending" | "passed" = "failed";
  const w = new CiWatchers({ deadlineMs: 150, pollMs: 5, poll: async () => result, current: () => true, finish: (watch, outcome) => { finished.push(`${watch.head}:${outcome}`); } });
  expect(w.start({ id: 1, head, repo: "o/r", pr: 1 })).toBe(true);
  expect(await until(() => finished.length === 1)).toBe(true);
  expect(await until(() => w.size === 0)).toBe(true); // the deadline after a told result ends silently
  expect(finished).toEqual([`${head}:failed`]);
  expect(w.outcomeOf(1, head)).toBe("failed");
  expect(w.start({ id: 1, head, repo: "o/r", pr: 1 })).toBe(true); // a later done at the same head watches again
  await sleep(20);
  expect(finished).toHaveLength(1); // the same failed result is not told twice
  result = "pending"; await sleep(20); result = "passed";
  expect(await until(() => finished.length === 2)).toBe(true);
  expect(finished).toEqual([`${head}:failed`, `${head}:passed`]);
  expect(w.size).toBe(1);
  expect(w.start({ id: 1, head, repo: "o/r", pr: 1 })).toBe(false); // still the same watcher
  w.stopAll();
});

test("CiWatchers: after a told failed or incomplete result, sustained pending, unreadable or flapping reads still end at a bounded deadline (#540)", async () => {
  const deadlineMs = 60;
  const cases: [string, CiOutcome, (n: number) => Promise<CiPoll>][] = [
    ["failed then pending forever", "failed", async n => n === 1 ? "failed" : "pending"],
    ["incomplete then pending forever", "incomplete", async n => n === 1 ? "incomplete" : "pending"],
    ["failed then unreadable gh", "failed", async n => { if (n === 1) return "failed"; throw new Error("gh down"); }],
    ["failed and pending alternating", "failed", async n => n % 2 ? "failed" : "pending"],
  ];
  for (const [name, first, poll] of cases) {
    const finished: string[] = [];
    let n = 0, polls = 0;
    const w = new CiWatchers({ deadlineMs, pollMs: 5, poll: () => { polls++; return poll(++n); }, current: () => true, finish: (_watch, outcome) => { finished.push(outcome); } });
    const started = Date.now();
    w.start({ id: 1, head, repo: "o/r", pr: 1 });
    expect([name, await until(() => w.size === 0, 2000)]).toEqual([name, true]);
    // one renewal for the one new attempt after the told result: at most about two deadlines in all
    expect([name, Date.now() - started < deadlineMs * 2 + 200]).toEqual([name, true]);
    expect([name, finished]).toEqual([name, [first]]); // told once; the deadline after it is silent
    const after = polls;
    await sleep(40);
    expect([name, polls]).toEqual([name, after]);
  }
});

// #1490 AC5: a draft PR defers its macOS check (the aggregate fails on purpose until `gh pr ready`) and a superseded run is cancelled. Neither is a CI failure the implementer has to fix, so
// neither tells it "failed"; a real failure of the same head still does.
test("#1490 AC5: pollCi reads a cancelled required check and a draft PR's deferred macOS check as pending, never failed", async () => {
  const MAC = "check (macos-latest)";
  const rows = (conclusion: (name: string) => string) => NAMES.map(name => ({ name, status: "COMPLETED", conclusion: conclusion(name) }));
  const reply = (extra: object, checks: object[]) => async (args: string[]) => {
    expect(args.join(" ")).toContain("headRefOid,state,statusCheckRollup,isDraft");
    return { code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", statusCheckRollup: checks, ...extra }) };
  };
  const target = { repo: "o/r", pr: 1 };
  // draft: the deferred macOS aggregate failed on purpose, the others passed: still waiting, not failed
  expect(await pollCi(target, head, NAMES, reply({ isDraft: true }, rows(name => name === MAC ? "FAILURE" : "SUCCESS")))).toBe("pending");
  // the same rows on a ready PR are a real failure
  expect(await pollCi(target, head, NAMES, reply({ isDraft: false }, rows(name => name === MAC ? "FAILURE" : "SUCCESS")))).toBe("failed");
  expect(await pollCi(target, head, NAMES, reply({}, rows(name => name === MAC ? "FAILURE" : "SUCCESS")))).toBe("failed"); // no isDraft field: not a draft
  // a draft's real failure elsewhere is still told
  expect(await pollCi(target, head, NAMES, reply({ isDraft: true }, rows(name => name === "seeded guards" ? "FAILURE" : name === MAC ? "FAILURE" : "SUCCESS")))).toBe("failed");
  expect(await pollCi(target, head, NAMES, reply({ isDraft: true }, rows(name => name === "check (ubuntu-latest)" ? "FAILURE" : "SUCCESS")))).toBe("failed");
  // a draft whose macOS check passed (a reused proof cannot, but a manual rerun could) is not held back
  expect(await pollCi(target, head, NAMES, reply({ isDraft: true }, rows(() => "SUCCESS")))).toBe("passed");
  // a cancelled run of this head (superseded or replaced by the ready run) is waiting for the next run, on a draft or a ready PR
  for (const isDraft of [true, false]) expect(await pollCi(target, head, NAMES, reply({ isDraft }, rows(name => name === "seeded guards" ? "CANCELLED" : "SUCCESS")))).toBe("pending");
  // a timed-out or action-required check is a real problem, not a cancellation
  expect(await pollCi(target, head, NAMES, reply({}, rows(name => name === "seeded guards" ? "TIMED_OUT" : "SUCCESS")))).toBe("failed");
});

test("#1490 AC5: a draft run's deferred macOS failure tells the owner nothing, the ready run's pass tells once, and a real failure after it is told", async () => {
  const r = rig("advise"); await r.start();
  r.state.draft = true;
  r.state.conclusion = "SUCCESS";
  r.state.macosConclusion = "FAILURE";
  await r.tasks.done("codex", r.task.id, "ready");
  await sleep(120);
  expect(r.ciNotices(r.owner)).toHaveLength(0); // the draft deferral is not a failure
  expect(r.ciNotices(r.reviewer)).toHaveLength(0);
  r.state.draft = false; // gh pr ready: the ready run passes
  r.state.macosConclusion = undefined;
  expect(await until(() => r.ciNotices(r.owner).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain(`${head.slice(0, 12)} passed`);
});

// #1490 AC5, the case PR #1527 hit on its own run: after `gh pr ready` one head carries the rows of two runs of the same workflow. The draft run's aggregates failed (its macOS one on
// purpose, the others because it was cancelled) while the ready run is going green. The newest run says what the head's CI is; the older run's rows are no failure to fix.
import { latestCheckRuns, parsePrEvidence, readReviewReadiness } from "../src/hub/sdlc.ts";
const row = (name: string, startedAt: string, conclusion: string, status = "COMPLETED", workflowName = "check") => ({ name, status, conclusion, startedAt, workflowName });
const draftRun = (at = "2026-11-15T21:13:28Z") => NAMES.map(name => row(name, at, "FAILURE"));
const readyRun = (conclusion: string, status = "COMPLETED", at = "2026-11-15T21:14:43Z") => NAMES.map(name => row(name, at, conclusion, status));

test("#1490: a newer ready-run macOS shard holds the old aggregate pending without hiding a new failure", async () => {
  const mac = "check (macos-latest)", old = "2026-11-15T21:13:28Z", newer = "2026-11-15T21:14:43Z";
  const poll = (rows: object[]) => pollCi({ repo: "o/r", pr: 1 }, head, NAMES, async () => ({ code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", isDraft: false, statusCheckRollup: rows }) }));
  const baseline = NAMES.map(name => row(name, old, name === mac ? "FAILURE" : "SUCCESS"));
  const shard = row(`${mac} shard 1/4`, newer, "", "IN_PROGRESS");
  expect(await poll([...baseline, shard])).toBe("pending");
  expect(await poll([...baseline, { ...shard, status: "QUEUED" }])).toBe("pending");
  expect(await poll([...baseline, shard, row(mac, "2026-11-15T21:15:43Z", "FAILURE")])).toBe("failed");
  expect(await poll([...baseline, { ...shard, workflowName: "other" }])).toBe("failed");
  expect(await poll([...baseline, { ...shard, startedAt: undefined }])).toBe("failed");
  expect(await poll([...baseline, { ...shard, status: "COMPLETED" }])).toBe("failed");
});

test("#1490 AC5: latestCheckRuns keeps only the newest run's row of a check name, and keeps every row when it cannot be sure", () => {
  const older = row("check (ubuntu-latest)", "2026-11-15T21:13:28Z", "CANCELLED"), newer = row("check (ubuntu-latest)", "2026-11-15T21:14:43Z", "SUCCESS");
  expect(latestCheckRuns([older, newer])).toEqual([newer]);
  expect(latestCheckRuns([newer, older])).toEqual([newer]); // order never decides
  expect(latestCheckRuns([older])).toEqual([older]);
  const other = row("seeded guards", "2026-11-15T21:00:00Z", "SUCCESS");
  expect(latestCheckRuns([older, other, newer])).toEqual([other, newer]); // other names are untouched, in order
  // not sure: keep both, so the readers still say `duplicate` and unknown stays unknown
  expect(latestCheckRuns([older, { ...newer, workflowName: "release" }])).toHaveLength(2); // another workflow with the same job name
  expect(latestCheckRuns([older, { ...newer, workflowName: undefined }])).toHaveLength(2); // no workflow identity
  expect(latestCheckRuns([older, { ...newer, startedAt: undefined }])).toHaveLength(2); // no start time
  expect(latestCheckRuns([older, { ...newer, startedAt: "not a time" }])).toHaveLength(2);
  expect(latestCheckRuns([older, { ...newer, startedAt: older.startedAt }])).toHaveLength(2); // a tie
  // a commit status has no run: kept as is, and two with one context stay a duplicate
  expect(latestCheckRuns([{ context: "ci/x", state: "FAILURE" }, { context: "ci/x", state: "SUCCESS" }])).toHaveLength(2);
  expect(latestCheckRuns([])).toEqual([]);
  // the GraphQL shape (workflow under the check suite) is understood too
  const graph = (at: string, conclusion: string) => ({ name: "n", status: "COMPLETED", conclusion, startedAt: at, checkSuite: { workflowRun: { workflow: { resourcePath: "/o/r/actions/workflows/check.yml" } } } });
  expect(latestCheckRuns([graph("2026-11-15T21:13:28Z", "CANCELLED"), graph("2026-11-15T21:14:43Z", "SUCCESS")]).map(item => item.conclusion)).toEqual(["SUCCESS"]);
});

test("#1490 AC5: the head's evidence is the newest run's, so a replaced draft run is no CI failure, in every reader", async () => {
  const state = (rows: object[]) => parsePrEvidence({ headRefOid: head, state: "OPEN", files: [], statusCheckRollup: latestCheckRuns(rows) }).checks;
  // the ready run is still going: pending, not failed by the draft run's rows
  expect(state([...draftRun(), ...readyRun("", "IN_PROGRESS")]).map(check => check.state)).toEqual(["pending", "pending", "pending"]);
  // the ready run is green: passed
  expect(state([...draftRun(), ...readyRun("SUCCESS")]).map(check => check.state)).toEqual(["passed", "passed", "passed"]);
  // the ready run really failed: failed
  expect(state([...draftRun(), ...readyRun("FAILURE")]).map(check => check.state)).toEqual(["failed", "failed", "failed"]);
  // the same rows without the filter are the false failure this guards against
  expect(parsePrEvidence({ headRefOid: head, state: "OPEN", files: [], statusCheckRollup: [...draftRun(), ...readyRun("SUCCESS")] }).checks.some(check => check.state === "failed")).toBe(true);

  // pollCi (the watcher): the draft run's rows never make the watcher say "failed" while the ready run is green or running
  const target = { repo: "o/r", pr: 1 };
  const poll = (rows: object[], isDraft = false) => pollCi(target, head, NAMES, async () => ({ code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", isDraft, statusCheckRollup: rows }) }));
  expect(await poll([...draftRun(), ...readyRun("", "IN_PROGRESS")])).toBe("pending");
  expect(await poll([...draftRun(), ...readyRun("SUCCESS")])).toBe("passed");
  expect(await poll([...draftRun(), ...readyRun("FAILURE")])).toBe("failed");

  // readReviewReadiness (the review admission, GraphQL): ready only when the newest run is green
  const graph = (rows: object[]) => async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head, state: "OPEN",
    commits: { nodes: [{ commit: { oid: head, tree: { oid: "b".repeat(40) }, statusCheckRollup: { contexts: { nodes: rows.map(item => ({ ...item, workflowName: undefined, checkSuite: { workflowRun: { workflow: { resourcePath: "/o/r/actions/workflows/check.yml" } } } })), pageInfo: { hasNextPage: false } } } } }] },
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) });
  const receipt = { stage: "build", repo: "o/r", pr: 1 };
  expect(await readReviewReadiness(receipt, head, graph([...draftRun(), ...readyRun("SUCCESS")]), NAMES)).toMatchObject({ ready: true, checks: NAMES });
  expect((await readReviewReadiness(receipt, head, graph([...draftRun(), ...readyRun("", "IN_PROGRESS")]), NAMES)).blockers.join(" ")).toContain("pending");
  expect((await readReviewReadiness(receipt, head, graph([...draftRun(), ...readyRun("FAILURE")]), NAMES)).blockers.join(" ")).toContain("failed");
  // not sure (no start times): both runs' rows stay, the draft run's failures still count, and the head is never ready
  const unsure = await readReviewReadiness(receipt, head, graph([...draftRun(), ...readyRun("SUCCESS")].map(item => ({ ...item, startedAt: undefined }))), NAMES);
  expect(unsure.ready).toBe(false);
  expect(unsure.blockers.join(" ")).toContain("not green");
});

test("#1801 a lifecycle-recorded draft reports its required result to the owner only", async () => {
  for (const expected of ["passed", "failed"]) {
    const r = rig("advise"); await r.start();
    r.state.draft = true;
    r.state.conclusion = expected === "passed" ? "SUCCESS" : "FAILURE";
    r.state.macosConclusion = "FAILURE";
    r.tasks.recordLifecycle("codex", r.task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
    expect(r.watchers().size).toBe(1);
    expect(await until(() => r.ciNotices(r.owner).length === 1)).toBe(true);
    expect(r.ciNotices(r.owner)[0]!.body).toContain(`${head.slice(0, 12)} ${expected}`);
    expect(r.ciNotices(r.owner)[0]!.body).not.toContain("macos-latest");
    expect(r.ciNotices(r.owner)[0]!.body).not.toContain("finished implementation");
    expect(r.ciNotices(r.owner)[0]!.priority).toBe("status");
    await sleep(50);
    expect(r.ciNotices(r.owner)).toHaveLength(1);
    expect(r.ciNotices(r.reviewer)).toHaveLength(0);
    expect(r.ciNotices(r.conductor)).toHaveLength(0);
  }
});

test("#1801 recording a wait starts watching an attached PR head", async () => {
  const r = rig("advise"); await r.start();
  r.tasks.configureSweep({ ...((r.tasks as unknown as { sweepConfig: object }).sweepConfig), enabled: true } as Parameters<Tasks["configureSweep"]>[0]);
  r.state.draft = true;
  await r.tasks.wait("codex", { id: r.task.id, until: Date.now() + 60_000, reason: "waiting for CI" });
  expect(r.watchers().size).toBe(1);
  r.state.conclusion = "SUCCESS";
  expect(await until(() => r.ciNotices(r.owner).length === 1)).toBe(true);
  expect(r.ciNotices(r.reviewer)).toHaveLength(0);
});

test("#1801 a conflict needs two consecutive polls, notifies once, and replacement fences the old head", async () => {
  const r = rig("advise", { deadlineMs: 5000, pollMs: 35 }); await r.start();
  r.state.mergeable = "CONFLICTING";
  r.tasks.recordLifecycle("codex", r.task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
  expect(await until(() => r.state.polls === 1)).toBe(true);
  expect(r.ciNotices(r.owner)).toHaveLength(0);
  expect(await until(() => r.ciNotices(r.owner).length === 1 && r.ciNotices(r.conductor).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain("PR #1 conflicts with main; GitHub runs no CI on it; rebase onto main and push once.");
  expect(r.ciNotices(r.reviewer)).toHaveLength(0);
  await sleep(80);
  expect(r.ciNotices(r.owner)).toHaveLength(1);
  r.state.prHead = newer;
  r.state.mergeable = "MERGEABLE";
  r.tasks.recordLifecycle("codex", r.task.id, { stage: "test", repo: "o/r", pr: 1, localHead: newer });
  await sleep(80);
  expect(r.ciNotices(r.owner)).toHaveLength(1);
  expect(r.ciNotices(r.conductor)).toHaveLength(1);
});

test("#1801 the missing-run bound notifies once and leaves time to see a later run", async () => {
  const r = rig("advise", { deadlineMs: 600, missingRunMs: 100, pollMs: 10 }); await r.start();
  r.state.noChecks = true;
  r.tasks.recordLifecycle("codex", r.task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
  expect(await until(() => r.state.polls > 0)).toBe(true);
  expect(r.ciNotices(r.owner)).toHaveLength(0);
  expect(await until(() => r.ciNotices(r.owner).length === 1 && r.ciNotices(r.conductor).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain("PR #1 has no observed CI run for this head");
  expect(r.ciNotices(r.reviewer)).toHaveLength(0);
  expect(r.watchers().size).toBe(1);
  await sleep(40);
  expect(r.ciNotices(r.owner)).toHaveLength(1);
  expect(r.ciNotices(r.conductor)).toHaveLength(1);
  r.state.noChecks = false;
  r.state.conclusion = "SUCCESS";
  expect(await until(() => r.ciNotices(r.owner).length === 2)).toBe(true);
  expect(r.ciNotices(r.owner)[1]!.body).toContain(`${head.slice(0, 12)} passed`);
  expect(await until(() => r.watchers().size === 0)).toBe(true);
});

test("#1801 a conflict suppresses missing-run until the same head is mergeable", async () => {
  const r = rig("advise", { deadlineMs: 600, missingRunMs: 80, pollMs: 10 }); await r.start();
  r.state.mergeable = "CONFLICTING";
  r.state.noChecks = true;
  r.tasks.recordLifecycle("codex", r.task.id, { pr: 1, localHead: head });
  expect(await until(() => r.ciNotices(r.owner).length === 1 && r.ciNotices(r.conductor).length === 1)).toBe(true);
  expect(r.ciNotices(r.owner)[0]!.body).toContain("conflicts with main");
  expect(r.ciNotices(r.conductor)[0]!.body).toContain("conflicts with main");
  await sleep(120);
  expect(r.ciNotices(r.owner)).toHaveLength(1);
  expect(r.ciNotices(r.conductor)).toHaveLength(1);
  r.state.mergeable = "MERGEABLE";
  expect(await until(() => r.ciNotices(r.owner).length === 2 && r.ciNotices(r.conductor).length === 2)).toBe(true);
  expect(r.ciNotices(r.owner)[1]!.body).toContain("has no observed CI run");
});

test("#1801 unreadable snapshots cannot establish a missing run", async () => {
  const r = rig("advise", { deadlineMs: 175, missingRunMs: 80, pollMs: 10 }); await r.start();
  r.state.noChecks = true;
  r.tasks.recordLifecycle("codex", r.task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
  expect(await until(() => r.state.polls > 0)).toBe(true);
  r.state.unreadable = true;
  expect(await until(() => r.watchers().size === 0)).toBe(true);
  expect(r.ciNotices(r.owner)).toHaveLength(0);
  expect(r.ciNotices(r.conductor)).toHaveLength(0);
});

test("#1801 an observed run suppresses missing-run notices for that head", async () => {
  const r = rig("advise", { deadlineMs: 175, missingRunMs: 80, pollMs: 10 }); await r.start();
  r.tasks.recordLifecycle("codex", r.task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
  expect(await until(() => r.state.polls > 0)).toBe(true);
  r.state.noChecks = true;
  expect(await until(() => r.watchers().size === 0)).toBe(true);
  expect(r.ciNotices(r.owner)).toHaveLength(0);
  expect(r.ciNotices(r.conductor)).toHaveLength(0);
});

test("#1801 an owner or reviewer can record a draft head without claiming a local result", async () => {
  for (const actor of ["codex", "claude"]) {
    const r = rig("advise"); await r.start();
    r.board.update(r.task.id, "user", "lifecycle", { sdlc: { stage: "build", repo: "o/r", issue: 1 } });
    r.state.draft = true;
    const saved = await r.tasks.recordSdlc(actor, r.task.id, { pr: 1, localHead: head });
    expect(saved.sdlc?.localHead).toBe(head);
    expect(saved.sdlc?.localResult).toBeUndefined();
    expect(r.watchers().size).toBe(1);
    r.state.conclusion = "SUCCESS";
    r.state.macosConclusion = "FAILURE";
    expect(await until(() => r.ciNotices(r.owner).length === 1)).toBe(true);
    expect(r.ciNotices(r.owner)[0]!.body).toContain(`${head.slice(0, 12)} passed`);
    expect(r.ciNotices(r.reviewer)).toHaveLength(0);
  }
});

test("#1801 approved readiness waits for zero unresolved threads and names the failed job", async () => {
  const r = rig("advise"); await r.start();
  await r.tasks.done("codex", r.task.id, "ready");
  await r.tasks.review("claude", r.task.id, "approved", "fine", undefined, head);
  r.state.conclusion = "SUCCESS";
  r.state.unresolved = 1;
  await sleep(80);
  expect(r.ciNotices(r.reviewer)).toHaveLength(0);
  expect(r.ciNotices(r.conductor)).toHaveLength(0);
  r.state.macosConclusion = "FAILURE";
  expect(await until(() => r.ciNotices(r.reviewer).length === 1 && r.ciNotices(r.conductor).length === 1)).toBe(true);
  expect(r.ciNotices(r.reviewer)[0]!.body).toContain("PR #1 failed check (macos-latest)");
  r.state.macosConclusion = undefined;
  r.state.unresolved = 0;
  expect(await until(() => r.ciNotices(r.reviewer).length === 2 && r.ciNotices(r.conductor).length === 2)).toBe(true);
  expect(r.ciNotices(r.conductor)[1]!.body).toContain("merge ready");
  expect(r.ciNotices(r.owner)).toHaveLength(0);
  r.state.prState = "CLOSED";
  expect(await until(() => r.watchers().size === 0)).toBe(true);
});

test("#1801 one PR metadata query distinguishes older draft results and complete merge evidence", async () => {
  const watch: CiWatch = { id: 1, repo: "o/r", pr: 1, head, phase: "approved", deadlineAt: 0 };
  const readyAt = "2026-11-30T00:00:10Z";
  const mac = "check (macos-latest)";
  const probe = async (options: { ready?: boolean; runAt?: string; checkPage?: boolean; threadPage?: boolean; errors?: boolean; macConclusion?: string }) => {
    const contexts = { pageInfo: { hasNextPage: options.checkPage ?? false }, nodes: NAMES.map(name => ({
      name, status: "COMPLETED", conclusion: name === mac ? options.macConclusion ?? "FAILURE" : "SUCCESS",
      checkSuite: { workflowRun: { createdAt: options.runAt, workflow: { resourcePath: "/o/r/actions/workflows/check.yml" } } },
    })) };
    let calls = 0;
    const result = await pollCi(watch, head, NAMES, async (args, timeout, _cwd, cap) => {
      calls++;
      expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
      expect(args.join(" ")).toContain("READY_FOR_REVIEW_EVENT");
      expect(timeout).toBe(10_000);
      expect(cap).toBe(512 * 1024);
      const body = { headRefOid: head, state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
        timelineItems: { nodes: options.ready ? [{ createdAt: readyAt }] : [] },
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] },
        reviewThreads: { pageInfo: { hasNextPage: options.threadPage ?? false }, nodes: [] },
      };
      return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: body } }, ...(options.errors ? { errors: [{}] } : {}) }) };
    }, true);
    expect(calls).toBe(1);
    return result;
  };
  expect((await probe({ ready: true, runAt: "2026-11-30T00:00:09Z" })).result).toBe("pending");
  expect(await probe({ ready: true, runAt: "2026-11-30T00:00:11Z" })).toMatchObject({ result: "failed", failedChecks: [mac] });
  expect((await probe({})).result).toBe("failed");
  expect((await probe({ ready: true })).result).toBe("pending");
  expect((await probe({ ready: true, runAt: readyAt })).result).toBe("pending");
  for (const incomplete of [{ checkPage: true }, { threadPage: true }, { errors: true }]) {
    expect((await probe({ macConclusion: "SUCCESS", ...incomplete })).result).toBe("pending");
  }
  expect((await probe({ macConclusion: "SUCCESS" })).result).toBe("passed");
});

const UBUNTU_SHARD = "check (ubuntu-latest) shard 1/6";
const MAC_AGGREGATE = "check (macos-latest)";

async function retryRig(limit: number, deadlineMs = 5000) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-ci-retry-")), file = join(cwd, "hub.db"), bus = new Bus({ batchMs: 0 });
  let board = new Board(file);
  const calls: string[][] = [], notices: string[] = [];
  const state = { head, attempt: 1, polls: 0, draft: false, failures: [UBUNTU_SHARD], matchedPr: 1, event: "pull_request", readyAt: undefined as string | undefined, refuse: false, suiteStatus: "COMPLETED", macRunning: false, mergeable: "MERGEABLE", keepOldTime: false, timeOverride: undefined as "missing" | "invalid" | undefined, unconfirmedStarted: false, missingAggregateStart: false };
  const firstStart = Date.parse("2026-11-30T00:01:01Z");
  const times = new Map<string, number>();
  let timeHead = head, rerunning: { attempt: number; names: Set<string> } | undefined;
  const suite = () => ({
    status: state.suiteStatus, matchingPullRequests: { nodes: [{ number: state.matchedPr }], pageInfo: { hasNextPage: false } },
    workflowRun: { databaseId: 54321, runAttempt: state.attempt, event: state.event, createdAt: "2026-11-30T00:01:00Z",
      workflow: { resourcePath: "/o/r/actions/workflows/check.yml" } },
  });
  const failedNames = () => {
    const failed = new Set(state.failures);
    if (state.failures.some(name => name.startsWith("check (ubuntu-latest) shard "))) failed.add("check (ubuntu-latest)");
    if (failed.has("seeded guards (1/4)")) failed.add("seeded guards");
    if (state.failures.some(name => name.startsWith("check (macos-latest) shard "))) failed.add(MAC_AGGREGATE);
    return failed;
  };
  const gh: SdlcGh = async args => {
    if (args[0] === "run") {
      calls.push(args);
      if (!state.refuse || state.unconfirmedStarted) rerunning = { attempt: state.attempt, names: failedNames() };
      return { code: state.refuse ? 1 : 0, stdout: "" };
    }
    if (args[0] !== "api" || args[1] !== "graphql" || !args.some(arg => arg.includes("READY_FOR_REVIEW_EVENT"))) throw new Error("unexpected GitHub call");
    state.polls++;
    if (timeHead !== state.head) { times.clear(); rerunning = undefined; timeHead = state.head; }
    if (rerunning && state.attempt > rerunning.attempt && !state.keepOldTime) {
      for (const name of rerunning.names) times.set(name, firstStart + state.attempt * 1000);
      rerunning = undefined;
    }
    const failed = failedNames();
    const nodes = [...new Set([...NAMES, ...state.failures])].map(name => ({
      name, status: state.macRunning && name === MAC_AGGREGATE ? "IN_PROGRESS" : "COMPLETED", conclusion: failed.has(name) ? "FAILURE" : failed.has("decision") ? "SKIPPED" : "SUCCESS",
      startedAt: state.missingAggregateStart && name === "check (ubuntu-latest)" ? undefined
        : failed.has(name) && state.timeOverride ? (state.timeOverride === "invalid" ? "invalid" : undefined)
        : new Date(times.get(name) ?? firstStart).toISOString(), checkSuite: suite(),
    }));
    return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: state.head, state: "OPEN", isDraft: state.draft, mergeable: state.mergeable, timelineItems: { nodes: state.readyAt ? [{ createdAt: state.readyAt }] : [] },
      commits: { nodes: [{ commit: { oid: state.head, statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage: false } } } } }] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } }) };
  };
  const makeTasks = () => new Tasks({ cwd, board, bus, repository: "o/r", project: "fixture",
    roles: { codex: ["implementer"], claude: ["reviewer"], director: ["conductor"] }, routing: () => loadRouting(cwd), notify: text => notices.push(text),
    ciWatch: { deadlineMs, pollMs: 10 }, sdlc: { config: () => sdlcConfig({ mode: "advise", required_checks: NAMES, ci_shard_retries: limit }), gh } });
  let tasks = makeTasks();
  const row = board.propose("user", { title: "private fixture words", class: "implement" });
  board.update(row.id, "user", "accepted", { owner: "codex", reviewer: "claude", state: "in_progress", refs: { commit: head },
    sdlc: { stage: "build", repo: "o/r", issue: 1, pr: 1, head } });
  board.update(row.id, "codex", "done", { state: "in_review" });
  const owner = new Recorder("codex"), conductor = new Recorder("director");
  bus.add(owner); bus.add(conductor);
  await owner.start(); await conductor.start();
  cleanup.push(() => { tasks.stopCiWatchers(); bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  const start = () => tasks.recordLifecycle("codex", row.id, { pr: 1, localHead: state.head });
  return { state, calls, owner, conductor, notices, start, history: () => board.get(row.id)!.history,
    restart: () => { tasks.stopCiWatchers(); board.close(); board = new Board(file); tasks = makeTasks(); start(); },
    replaceHead: () => { state.head = newer; state.attempt = 1; board.update(row.id, "codex", "done", { refs: { commit: newer } }); start(); } };
}

const retryNotices = (peer: Recorder) => peer.received.filter(env => env.body.startsWith("ci_rerun:"));
const failedNotices = (peer: Recorder) => peer.received.filter(env => env.body.startsWith("ci_completed:") && env.body.includes(" failed"));
const passedNotices = (peer: Recorder) => peer.received.filter(env => env.body.startsWith("ci_completed:") && env.body.includes(" passed"));

test("#1801 ready shard reruns are capped at 0, 1 or 2, with success or exhaustion reported", async () => {
  for (const [limit, passes] of [[0, false], [1, false], [2, false], [2, true]] as const) {
    const r = await retryRig(limit);
    r.start();
    for (let n = 1; n <= limit; n++) {
      expect(await until(() => retryNotices(r.owner).length === n)).toBe(true);
      expect(r.calls).toHaveLength(n);
      expect(r.calls[n - 1]).toEqual(["run", "rerun", "54321", "--failed", "--repo", "o/r"]);
      expect(retryNotices(r.owner)[n - 1]!.body).toContain(`${UBUNTU_SHARD} retry ${n} of ${limit}`);
      expect(retryNotices(r.owner)[n - 1]!.priority).toBe("status");
      await sleep(40); // The same failure snapshot must not dispatch again.
      expect(r.calls).toHaveLength(n);
      if (n === limit && passes) r.state.failures = [];
      r.state.attempt++;
    }
    if (passes) {
      expect(await until(() => passedNotices(r.owner).length === 1)).toBe(true);
      expect(failedNotices(r.owner)).toHaveLength(0);
    } else {
      expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
      expect(failedNotices(r.owner)[0]!.body).toContain(UBUNTU_SHARD);
      expect(failedNotices(r.owner)[0]!.body).not.toContain("private fixture words");
    }
    expect(r.calls).toHaveLength(limit);
    expect(r.history().filter(entry => entry.event === "ci shard rerun")).toHaveLength(limit);
  }
});

test("#1801 multiple jobs, draft, deferred aggregate and an unrelated PR or event do not rerun", async () => {
  for (const flags of [
    { failures: [UBUNTU_SHARD, "check (ubuntu-latest) shard 2/6"] },
    { failures: [UBUNTU_SHARD, "unrelated-job"] },
    { draft: true },
    { failures: [MAC_AGGREGATE] },
    { matchedPr: 2 },
    { event: "pull_request_target" },
    { readyAt: "2026-11-30T00:02:00Z" },
  ]) {
    const r = await retryRig(2);
    Object.assign(r.state, flags);
    r.start();
    expect(await until(() => failedNotices(r.owner).length === 1)).toBe(true);
    expect(r.calls).toHaveLength(0);
    expect(r.history().filter(entry => entry.event === "ci shard rerun")).toHaveLength(0);
  }
});

test("#1801 an admission failure with skipped gates tells the owner and conductor and does not rerun", async () => {
  const r = await retryRig(1);
  r.state.failures = ["decision"];
  r.start();
  expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
  expect(failedNotices(r.owner)[0]!.body).toContain("failed decision");
  expect(r.calls).toHaveLength(0);
});

test("#1801 a macOS shard and its aggregate qualify after a manual GitHub rerun", async () => {
  const r = await retryRig(1);
  r.state.attempt = 2;
  r.state.failures = ["check (macos-latest) shard 1/4"];
  r.start();
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  expect(retryNotices(r.owner)[0]!.body).toContain("check (macos-latest) shard 1/4 retry 1 of 1");
  expect(r.calls).toHaveLength(1);
  r.state.attempt = 3;
  expect(await until(() => failedNotices(r.owner).length === 1)).toBe(true);
  expect(r.calls).toHaveLength(1);
});

test("#1801 an unconfirmed rerun consumes its reservation without repeating the same request", async () => {
  const r = await retryRig(2);
  r.state.refuse = true;
  r.start();
  expect(await until(() => failedNotices(r.owner).length === 1)).toBe(true);
  expect(retryNotices(r.owner)[0]!.body).toContain("retry 1 of 2 unconfirmed");
  await sleep(50);
  expect(r.calls).toHaveLength(1);
  expect(r.history().map(entry => entry.event)).toContain("ci shard rerun unconfirmed");
});

test("#1801 retry reservations survive restart and a new exact head gets fresh capacity", async () => {
  const r = await retryRig(1);
  r.start();
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  r.restart();
  const countBefore = r.state.polls;
  expect(await until(() => r.state.polls > countBefore + 1)).toBe(true);
  expect(r.calls).toHaveLength(1);
  r.state.attempt++;
  expect(await until(() => failedNotices(r.owner).length === 1)).toBe(true);
  r.replaceHead();
  expect(await until(() => retryNotices(r.owner).length === 2)).toBe(true);
  expect(r.calls).toHaveLength(2);
  expect(r.history().filter(entry => entry.event === "ci shard rerun").map(entry => entry.note)).toEqual([
    expect.stringContaining(`head ${head}`), expect.stringContaining(`head ${newer}`),
  ]);
});

test("#1801 different failed shards have independent budgets on the same head", async () => {
  const r = await retryRig(1);
  r.start();
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  r.state.attempt++;
  r.state.failures = ["check (ubuntu-latest) shard 2/6"];
  expect(await until(() => retryNotices(r.owner).length === 2)).toBe(true);
  expect(retryNotices(r.owner)[1]!.body).toContain("shard 2/6 retry 1 of 1");
  expect(r.calls).toHaveLength(2);
});

test("#1801 exhaustion of a phase still reports a deadline after earlier head-wide warnings", async () => {
  for (const snapshot of [{ result: "pending", mergeable: "CONFLICTING" }, { result: "pending", hasRuns: false }] as const) {
    const outcomes: CiOutcome[] = [];
    const watcher = new CiWatchers({ deadlineMs: 100, missingRunMs: 25, pollMs: 5, poll: async () => snapshot,
      current: () => true, finish: (_watch, outcome) => { outcomes.push(outcome); } });
    watcher.start({ id: 1, head, repo: "o/r", pr: 1 });
    expect(await until(() => watcher.size === 0)).toBe(true);
    expect(outcomes).toEqual(["mergeable" in snapshot ? "conflicting" : "missing-run", "deadline"]);
  }
});

test("#1801 ci_shard_retries accepts integers 0 through 3 with actionable validation", () => {
  expect(sdlcConfig({ mode: "advise" }).ciShardRetries).toBeUndefined();
  for (const n of [0, 1, 2, 3]) expect(sdlcConfig({ mode: "advise", ci_shard_retries: n }).ciShardRetries).toBe(n);
  for (const n of [-1, 1.5, 4, "1"])
    expect(() => sdlcConfig({ mode: "advise", ci_shard_retries: n })).toThrow("expected an integer from 0 to 3; set it in .agenthub/sdlc.toml");
});

test("#1801 waits for one attributable active run, then tells the final failure after its retry", async () => {
  for (const passes of [false, true]) {
    const r = await retryRig(1);
    Object.assign(r.state, { suiteStatus: "IN_PROGRESS", macRunning: true });
    r.start();
    expect(await until(() => r.state.polls >= 3)).toBe(true);
    expect(r.calls).toHaveLength(0);
    expect(failedNotices(r.owner)).toHaveLength(0);
    expect(failedNotices(r.conductor)).toHaveLength(0);
    Object.assign(r.state, { suiteStatus: "COMPLETED", macRunning: false });
    expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
    r.state.attempt++;
    if (passes) r.state.failures = [];
    expect(await until(() => passes ? passedNotices(r.owner).length === 1 : failedNotices(r.conductor).length === 1)).toBe(true);
    const polls = r.state.polls;
    expect(await until(() => r.state.polls >= polls + 2)).toBe(true);
    expect(r.calls).toHaveLength(1);
    expect(failedNotices(r.owner)).toHaveLength(passes ? 0 : 1);
    expect(failedNotices(r.conductor)).toHaveLength(passes ? 0 : 1);
  }
});

test("#1801 an active run reports failures immediately when a rerun is ineligible", async () => {
  for (const limit of [0, 1]) {
    const r = await retryRig(limit);
    Object.assign(r.state, { suiteStatus: "IN_PROGRESS", macRunning: true });
    if (limit) r.state.failures.push("check (ubuntu-latest) shard 2/6");
    r.start();
    expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
    expect(r.calls).toHaveLength(0);
  }
});

test("#1801 a prior failed notice does not suppress the final rerun failure", async () => {
  const r = await retryRig(1);
  r.state.mergeable = "UNKNOWN";
  r.start();
  expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
  r.state.mergeable = "MERGEABLE";
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  r.state.attempt++;
  expect(await until(() => failedNotices(r.owner).length === 2 && failedNotices(r.conductor).length === 2)).toBe(true);
  const polls = r.state.polls;
  expect(await until(() => r.state.polls >= polls + 2)).toBe(true);
  expect(failedNotices(r.owner)).toHaveLength(2);
  expect(failedNotices(r.conductor)).toHaveLength(2);
  expect(r.calls).toHaveLength(1);
});

test("#1801 only a confirmed rerun renews its deadline once", async () => {
  for (const scenario of ["passes", "no-attempt", "unconfirmed"]) {
    let now = 0, retries = 0, polls = 0;
    const reports: string[] = [];
    const watcher = new CiWatchers({
      now: () => now, pollMs: 5, deadlineMs: 400, current: () => true,
      poll: async () => {
        polls++;
        if (now < 250) return "pending";
        if (scenario === "passes" && now >= 550) return "passed";
        return { result: "failed", mergeable: "MERGEABLE", retry: { job: UBUNTU_SHARD, run: 1, attempt: 1 } };
      },
      retry: async () => {
        if (scenario === "unconfirmed") return "unconfirmed";
        return ++retries === 1 ? "confirmed" : "reserved";
      },
      finish: (_watch, outcome) => { reports.push(outcome); },
    });
    try {
      watcher.start({ id: 1, head, repo: "o/r", pr: 1 });
      expect(await until(() => polls >= 1)).toBe(true);
      now = 250;
      const atStart = polls;
      expect(await until(() => polls > atStart)).toBe(true);
      now = 401;
      if (scenario === "unconfirmed") {
        expect(await until(() => watcher.size === 0)).toBe(true);
        expect(reports).toEqual(["failed"]);
        continue;
      }
      const afterOriginal = polls;
      expect(await until(() => polls > afterOriginal)).toBe(true);
      expect(reports).toEqual([]);
      now = scenario === "passes" ? 550 : 651;
      expect(await until(() => reports.length === 1)).toBe(true);
      expect(reports).toEqual([scenario === "passes" ? "passed" : "deadline"]);
      if (scenario === "no-attempt") expect(watcher.size).toBe(0);
    } finally { watcher.stopAll(); }
  }
});

async function observeCopiedFailure(r: Awaited<ReturnType<typeof retryRig>>, status = "IN_PROGRESS") {
  r.state.keepOldTime = true;
  r.state.suiteStatus = status;
  r.state.macRunning = status !== "COMPLETED";
  r.state.attempt++;
  const before = r.state.polls;
  expect(await until(() => r.state.polls >= before + 3)).toBe(true);
}

for (const restart of [false, true]) for (const passes of [true, false]) {
  test(`#1801 a copied failure does not mask a rerun that ${passes ? "passes" : "fails"}${restart ? " after restart" : ""}`, async () => {
    const r = await retryRig(1);
    r.start();
    expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
    if (restart) r.restart();
    await observeCopiedFailure(r);
    expect(r.calls).toHaveLength(1);
    expect(failedNotices(r.owner)).toHaveLength(0);
    expect(failedNotices(r.conductor)).toHaveLength(0);
    Object.assign(r.state, { keepOldTime: false, suiteStatus: "COMPLETED", macRunning: false });
    if (passes) r.state.failures = [];
    expect(await until(() => passes ? passedNotices(r.owner).length === 1 : failedNotices(r.conductor).length === 1)).toBe(true);
    const before = r.state.polls;
    expect(await until(() => r.state.polls >= before + 2)).toBe(true);
    expect(failedNotices(r.owner)).toHaveLength(passes ? 0 : 1);
    expect(failedNotices(r.conductor)).toHaveLength(passes ? 0 : 1);
    expect(r.calls).toHaveLength(1);
  });
}

for (const status of ["IN_PROGRESS", "COMPLETED"]) {
  test(`#1801 a copied failure cannot spend a second reservation while its suite is ${status}`, async () => {
    const r = await retryRig(2);
    r.start();
    expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
    await observeCopiedFailure(r, status);
    expect(r.calls).toHaveLength(1);
    expect(failedNotices(r.owner)).toHaveLength(0);
    Object.assign(r.state, { keepOldTime: false, suiteStatus: "COMPLETED", macRunning: false });
    expect(await until(() => retryNotices(r.owner).length === 2)).toBe(true);
    expect(r.calls).toHaveLength(2);
  });
}

test("#1801 unknown shard start times never start or repeat a rerun", async () => {
  for (const timeOverride of ["missing", "invalid"] as const) {
    const first = await retryRig(2);
    first.state.timeOverride = timeOverride;
    first.start();
    expect(await until(() => failedNotices(first.owner).length === 1)).toBe(true);
    expect(first.calls).toHaveLength(0);

    const after = await retryRig(2, 400);
    after.start();
    expect(await until(() => retryNotices(after.owner).length === 1)).toBe(true);
    after.state.timeOverride = timeOverride;
    await observeCopiedFailure(after, "COMPLETED");
    expect(await until(() => after.notices.some(line => line.includes("CI did not finish within the watch deadline")))).toBe(true);
    expect(after.calls).toHaveLength(1);
    expect(failedNotices(after.owner)).toHaveLength(0);
    expect(failedNotices(after.conductor)).toHaveLength(0);
  }
});

test("#1801 an unconfirmed request that did start reports its newer failure once", async () => {
  const r = await retryRig(1);
  Object.assign(r.state, { refuse: true, unconfirmedStarted: true });
  r.start();
  expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
  r.state.attempt++;
  expect(await until(() => failedNotices(r.owner).length === 2 && failedNotices(r.conductor).length === 2)).toBe(true);
  const before = r.state.polls;
  expect(await until(() => r.state.polls >= before + 2)).toBe(true);
  expect(failedNotices(r.owner)).toHaveLength(2);
  expect(failedNotices(r.conductor)).toHaveLength(2);
  expect(r.calls).toHaveLength(1);
});

test("#1801 a copied aggregate alone does not replace a newer shard result", async () => {
  const r = await retryRig(1);
  r.start();
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  r.state.failures = ["check (ubuntu-latest)"];
  await observeCopiedFailure(r, "COMPLETED");
  expect(failedNotices(r.owner)).toHaveLength(0);
  expect(failedNotices(r.conductor)).toHaveLength(0);
  expect(r.calls).toHaveLength(1);
  r.state.keepOldTime = false;
  expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
  expect(r.calls).toHaveLength(1);
});

test("#1801 another required check failure is reported during a copied shard failure", async () => {
  const r = await retryRig(1);
  r.start();
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  r.state.failures.push("seeded guards (1/4)");
  await observeCopiedFailure(r, "COMPLETED");
  expect(await until(() => failedNotices(r.owner).length === 1 && failedNotices(r.conductor).length === 1)).toBe(true);
  expect(failedNotices(r.owner)[0]!.body).toContain("seeded guards (1/4)");
  expect(failedNotices(r.owner)[0]!.body).not.toContain(UBUNTU_SHARD);
  expect(r.calls).toHaveLength(1);
});

test("#1801 an aggregate with no saved start time cannot establish a fresh failure", async () => {
  const r = await retryRig(1, 400);
  r.state.missingAggregateStart = true;
  r.start();
  expect(await until(() => retryNotices(r.owner).length === 1)).toBe(true);
  Object.assign(r.state, { missingAggregateStart: false, failures: ["check (ubuntu-latest)"] });
  await observeCopiedFailure(r, "COMPLETED");
  r.state.keepOldTime = false;
  expect(await until(() => r.notices.some(line => line.includes("CI did not finish within the watch deadline")))).toBe(true);
  expect(failedNotices(r.owner)).toHaveLength(0);
  expect(r.calls).toHaveLength(1);
});
