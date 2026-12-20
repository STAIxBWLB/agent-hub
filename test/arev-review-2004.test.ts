import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Board, type Task } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { ArevReviewer, acquireHeavySlot, gitOut, prBaseOf, type ArevReviewDeps } from "../src/hub/arev-review.ts";
import { parseArevArgs, run as runArevCommand } from "../src/cli/commands/arev.ts";
import { commandLoader } from "../src/cli/command-table.ts";
import type { ArevConductorAction, ArevConductorCore } from "../src/hub/arev-range.ts";
import { readLedger } from "@staix/agent-review/core";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

// #2004 part 1 (AC1, AC2, AC5, AC7): the hub runs `arev run` once per head and applies the ledger record. Offline: a fake arev executable, a
// temporary AGENTHUB_HOME and a scratch repository. The fake writes its record through the AREV core, as the real runner does.
class FakePeer extends BasePeer {
  async deliver() {}
  async start() { this.setState("idle"); }
  async stop() {}
}
const cleanups: (() => void)[] = [];
const boards: Board[] = [];
const savedHome = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const board of boards.splice(0)) board.close();
  for (const f of cleanups.splice(0).reverse()) f();
  if (savedHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = savedHome;
  delete process.env.FAKE_AREV_VERDICT; delete process.env.FAKE_AREV_FAIL;
});

const FAKE = (core: string) => `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { appendPacketEvent, buildPacket, packetSettings, recordReview } from "${core}";
const [, , command, ...args] = process.argv;
appendFileSync(process.env.FAKE_AREV_LOG, [command, ...args].join(" ") + "\\n");
if (process.env.FAKE_AREV_FAIL) { console.error("No selected reviewer executable is available"); process.exit(2); }
try {
const cwd = process.cwd();
const head = execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"]).toString().trim();
const bundle = buildPacket(cwd, { kind: "range", base: "origin/main", head });
const settings = packetSettings(cwd, bundle);
appendPacketEvent(cwd, bundle, settings);
const units = bundle.packet.units.map(u => u.path);
const blocked = process.env.FAKE_AREV_VERDICT === "changes_requested";
recordReview(cwd, {
  v: 1, packet: { id: bundle.packet.id, subject: { head } },
  reviewer: { id: "kimi", modelFamily: "kimi", model: "k2-test", started: "self", sameFamilyFallback: false, implementer: args[args.indexOf("--implementer") + 1] },
  coverage: process.env.FAKE_AREV_SKIP ? { reviewed: [], skipped: units.map(path => ({ path, reason: "not read" })) } : { reviewed: units, skipped: [] },
  findings: process.env.FAKE_AREV_CALLERR ? [{ id: "bugs:minor-nit", term: "bugs", severity: "advisory", path: "src/a.ts", text: "a nit", disposition: "open", origin: "introduced" }] : blocked ? [{ id: "bugs:off-by-one", term: "bugs", severity: "blocking", path: "src/a.ts", text: "SECRET FINDING TEXT", disposition: "open", origin: "introduced" }] : [],
  verdict: blocked ? "changes_requested" : "approved", call: process.env.FAKE_AREV_CALLERR ? { ok: false, error: "SECRET REVIEWER PROSE" } : { ok: true },
}, { label: "arev run", implementer: args[args.indexOf("--implementer") + 1] });
} catch (error) { console.error(String(error && error.message || error)); process.exit(1); }
`;

async function rig(opts: { reviewAuthority?: ConstructorParameters<typeof Tasks>[0]["reviewAuthority"]; verdict?: "approved" | "changes_requested"; fail?: boolean; executable?: boolean; slot?: ArevReviewDeps["slot"]; run?: ArevReviewDeps["run"]; host?: ArevReviewDeps["host"]; conductorCore?: ArevReviewDeps["conductorCore"]; confirmConductor?: ArevReviewDeps["confirmConductor"]; headOf?: ArevReviewDeps["headOf"]; baseOf?: ArevReviewDeps["baseOf"]; skip?: boolean; callError?: boolean; apply?: ArevReviewDeps["apply"]; privatePath?: ArevReviewDeps["privatePath"]; subdirectory?: string; exe?: string; noRetry?: boolean; roles?: ConstructorParameters<typeof Tasks>[0]["roles"] } = {}) {
  const scratch = reviewScratch(cleanups);
  process.env.AGENTHUB_HOME = scratch("ahub-arev-home-");
  const dir = scratch("ahub-arev-repo-");
  const git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), "# Review\n");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  git("add", "."); git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD");
  const root = opts.subdirectory === undefined ? dir : join(dir, opts.subdirectory);
  mkdirSync(root, { recursive: true });
  const bin = scratch("ahub-arev-bin-"), log = join(bin, "arev.log"), arev = join(bin, "arev");
  writeFileSync(arev, FAKE(resolve(import.meta.dir, "../node_modules/@staix/agent-review/src/core.ts")));
  chmodSync(arev, 0o755);
  process.env.FAKE_AREV_LOG = log;
  if (opts.verdict) process.env.FAKE_AREV_VERDICT = opts.verdict;
  if (opts.fail) process.env.FAKE_AREV_FAIL = "1";
  if (opts.skip) process.env.FAKE_AREV_SKIP = "1"; else delete process.env.FAKE_AREV_SKIP;
  if (opts.callError) process.env.FAKE_AREV_CALLERR = "1"; else delete process.env.FAKE_AREV_CALLERR;
  const bus = new Bus({ batchMs: 0 });
  for (const id of ["claude", "codex", "local"]) { const p = new FakePeer(id); bus.add(p); await p.start(); }
  const board = new Board(join(scratch("ahub-arev-db-"), "hub.db")); boards.push(board);
  const notices: string[] = [];
  const logs: string[] = [];
  const tasks: Tasks = new Tasks({ board, bus, reviewAuthority: opts.reviewAuthority, routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: line => notices.push(line), ...(opts.noRetry ? {} : { arevRetry: (task: Task) => reviewer.retry(task) }), ...(opts.roles ? { roles: opts.roles } : {}) });
  await tasks.propose("claude", { title: "fix the parser", class: "implement", refs: {} });
  await tasks.assignTo(1, "claude", "user", true, "reviewer");
  tasks.accept("local", 1);
  await tasks.done("local", 1, "v1", { commit: head, branch: "work" } as never);
  const reviewer = new ArevReviewer({
    tasks: () => board.list("in_review"), get: id => board.get(id), root: () => root, isPrivate: task => tasks.isPii(task),
    privatePath: opts.privatePath ?? (() => false),
    apply: opts.apply ?? (verdict => tasks.applyArevVerdict(verdict)), notice: (task, text, notifyOwner) => tasks.tellArev(task, text, notifyOwner), log: line => logs.push(line),
    executable: () => opts.executable === false ? undefined : opts.exe ?? arev, outRoot: () => scratch("ahub-arev-out-"),
    slot: opts.slot ?? (async () => () => {}), ...(opts.run ? { run: opts.run } : {}), ...(opts.host ? { host: opts.host } : {}),
    ...(opts.conductorCore ? { conductorCore: opts.conductorCore } : {}), ...(opts.confirmConductor ? { confirmConductor: opts.confirmConductor } : {}),
    ...(opts.headOf ? { headOf: opts.headOf } : {}),
    baseOf: opts.baseOf ?? (async () => git("rev-parse", "origin/main")), // the PR was opened at the default branch's tip; no test reaches GitHub
  });
  cleanups.push(() => { void reviewer.stop(); });
  const settle = async () => { for (let i = 0; i < 400 && reviewer.pending(); i++) await Bun.sleep(25); expect(reviewer.pending()).toBe(0); };
  const runs = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return { tasks, board, reviewer, settle, runs, notices, logs, dir, head, home: process.env.AGENTHUB_HOME! };
}

test("a refused AREV verdict preserves the peer's bound review request", async () => {
  let boundPeerReview: () => boolean = () => false;
  const { tasks, board, head } = await rig({
    reviewAuthority: by => () => by === "arev" ? "AREV verdict refused"
      : boundPeerReview() ? undefined : "peer review request changed",
  });
  const before = board.get(1)!;
  const binding = { head, flowRevision: before.history.findLastIndex(entry => entry.event === "done") + 1 };
  boundPeerReview = () => tasks.reviewBindingCurrent("claude", 1, binding);
  expect(boundPeerReview()).toBe(true);
  await expect(tasks.applyArevVerdict({ task: 1, head, verdict: "approved", blockingIds: [],
    coverage: { reviewed: [], skipped: [] }, host: "kimi", model: "test", record: "record-id" })).rejects.toThrow("AREV verdict refused");
  expect(board.get(1)!.history).toEqual(before.history);
  expect(boundPeerReview()).toBe(true);
  expect(await tasks.review("claude", 1, "approved", "peer verdict", undefined, head)).toMatchObject({ state: "approved", reviewer: "claude" });
});

test("#2030 a private changed path outside task refs starts no reviewer or ledger write", async () => {
  const { board, reviewer, settle, runs, logs, dir, head } = await rig({
    privatePath: (task, path) => task.id === 1 && path === "src/a.ts",
  });
  expect(board.get(1)!.refs.paths ?? []).toEqual([]);
  reviewer.pass();
  await settle();
  expect(runs()).toEqual([]);
  expect(readLedger(dir)).toEqual([]);
  expect(board.get(1)!.state).toBe("in_review");
  expect(logs).toEqual([`arev-private-diff ${head}`]);
  expect(logs.join("\n")).not.toMatch(/src\/a\.ts|fix the parser/);
});

test.each([
  { subdirectory: "sandbox", privateName: "src/a.ts" },
  { subdirectory: "src", privateName: "a.ts" },
])("#2030 screens repository and execution-root paths from $subdirectory", async ({ subdirectory, privateName }) => {
  const { reviewer, settle, runs, logs, head } = await rig({
    subdirectory,
    privatePath: (_task, path) => path === privateName,
  });
  reviewer.pass();
  await settle();
  expect(runs()).toEqual([]);
  expect(logs).toEqual([`arev-private-diff ${head}`]);
});

test("AC1 filing a head starts exactly one arev run, and the same head again starts none", async () => {
  const { board, reviewer, settle, runs, head } = await rig({ verdict: "approved" });
  expect(board.get(1)).toMatchObject({ state: "in_review", reviewer: "claude" });
  reviewer.request(board.get(1)!); reviewer.request(board.get(1)!); // a second done at the same head while the run is in flight
  await settle();
  expect(runs()).toHaveLength(1);
  expect(runs()[0]).toContain("run --implementer local --out ");
  // the record is applied: the head is no longer in review, so a later request starts nothing either
  expect(board.get(1)!.state).toBe("approved");
  reviewer.request(board.get(1)!); reviewer.pass();
  await settle();
  expect(runs()).toHaveLength(1);
  expect(head).toMatch(/^[a-f0-9]{40}$/);
});

test("AC2 an approved record approves the task with reviewer arev, naming the host and model the record holds", async () => {
  const { board, reviewer, settle } = await rig({ verdict: "approved" });
  reviewer.request(board.get(1)!);
  await settle();
  const task = board.get(1)!;
  expect(task).toMatchObject({ state: "approved", reviewer: "arev" });
  const approved = task.history.findLast(entry => entry.event === "approved")!;
  expect(approved.by).toBe("arev");
  expect(approved.note).toContain("Reviewed by arev on kimi k2-test");
});

test("AC2 a record with an open blocking finding returns the task naming the finding id, never its text", async () => {
  const { board, reviewer, settle, notices } = await rig({ verdict: "changes_requested" });
  reviewer.request(board.get(1)!);
  await settle();
  const task = board.get(1)!;
  expect(task.state).toBe("in_progress");
  expect(task.reviewer).toBe("arev");
  const rejected = task.history.findLast(entry => entry.event === "changes_requested")!;
  expect(rejected.by).toBe("arev");
  expect(rejected.note).toContain("bugs:off-by-one");
  expect(JSON.stringify([task.history, notices])).not.toContain("SECRET FINDING TEXT");
});

for (const outcome of ["nonzero exit", "zero exit without record", "ledger refusal"] as const) {
  test(`paid retries stop after two attempts: ${outcome}`, async () => {
    let attempts = 0;
    const { board, reviewer, settle, notices, home } = await rig({ run: async job => {
      attempts++;
      if (outcome === "ledger refusal") process.env.AGENTHUB_HOME = job.cwd;
      return { code: outcome === "nonzero exit" ? 1 : 0, stderr: "reviewer failed" };
    } });
    for (let i = 0; i < 4; i++) {
      process.env.AGENTHUB_HOME = home;
      reviewer.pass(); await settle();
      if (outcome === "ledger refusal") {
        // A still-unreadable ledger on the next pass cannot authorize another run.
        const before = attempts;
        reviewer.pass(); await settle();
        expect(attempts).toBe(before);
      }
    }
    expect(attempts).toBe(2);
    expect(notices.filter(line => line.includes("stopped after two failed attempts") && line.includes("hub_review"))).toHaveLength(1);
    expect(board.get(1)?.state).toBe("in_review");
  });
}

test("an unavailable run leaves the task in_review with one notice, retries on the next pass, and never asks a peer", async () => {
  const { board, reviewer, settle, runs, notices } = await rig({ fail: true });
  reviewer.request(board.get(1)!);
  await settle();
  expect(board.get(1)).toMatchObject({ state: "in_review", reviewer: "claude" });
  expect(notices.filter(line => line.includes("arev run for"))).toHaveLength(1);
  expect(notices.join("\n")).toContain("no peer review is started");
  reviewer.pass(); await settle();
  expect(runs()).toHaveLength(2); // retried
  expect(notices.filter(line => line.includes("arev run for"))).toHaveLength(1); // not told again
  // the host comes back: the next pass records and applies
  delete process.env.FAKE_AREV_FAIL; process.env.FAKE_AREV_VERDICT = "approved";
  reviewer.pass(); await settle();
  expect(board.get(1)).toMatchObject({ state: "approved", reviewer: "arev" });
});

test("a record already in the ledger is applied without a second run", async () => {
  const { board, reviewer, settle, runs, tasks } = await rig({ verdict: "approved" });
  // the first apply fails (the task is held), so its record stays in the ledger
  const real = tasks.applyArevVerdict.bind(tasks); let refuse = true;
  (tasks as unknown as { applyArevVerdict: typeof real }).applyArevVerdict = async verdict => { if (refuse) throw new Error("held for the test"); return real(verdict); };
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(1); expect(board.get(1)!.state).toBe("in_review");
  refuse = false; reviewer.pass(); await settle();
  expect(runs()).toHaveLength(1);
  expect(board.get(1)!.state).toBe("approved");
});

test("a missing arev executable is a notice, not a peer fallback", async () => {
  const { board, reviewer, settle, runs, notices } = await rig({ executable: false });
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(0);
  expect(board.get(1)).toMatchObject({ state: "in_review", reviewer: "claude" });
  expect(notices.join("\n")).toContain("arev executable is not installed");
});

test("AC5 a [pii] task starts no run and writes nothing under the ledger paths", async () => {
  const { board, reviewer, settle, runs, notices, home, tasks } = await rig({ verdict: "approved" });
  board.update(1, HUB, "marked", { signals: ["pii"] });
  expect(tasks.isPii(board.get(1)!)).toBe(true);
  reviewer.request(board.get(1)!); reviewer.pass(); await settle();
  expect(runs()).toHaveLength(0);
  expect(readdirSync(home)).toEqual([]);
  expect(notices.join("\n")).not.toContain("arev");
  await expect(tasks.applyArevVerdict({ task: 1, head: board.get(1)!.refs.commit!, verdict: "approved", blockingIds: [], coverage: { reviewed: [], skipped: [] }, host: "kimi", model: "x", record: "r".repeat(8) })).rejects.toThrow(/\[pii\]/);
});

test("the heavy-job slot is shared: a held slot blocks a run and a released one is taken", async () => {
  const scratch = reviewScratch(cleanups);
  const dir = scratch("ahub-arev-slot-");
  reviewGit(dir, "throw")("init", "-q", "-b", "main");
  const controller = new AbortController();
  const release = await acquireHeavySlot(dir, controller.signal, 100);
  await expect(acquireHeavySlot(dir, controller.signal, 50)).rejects.toThrow(/heavy-job slot is held; if its holder is gone, delete .*ahub-heavy\.lock/);
  release();
  const again = await acquireHeavySlot(dir, controller.signal, 100);
  again();
});

test("a task with a PR is reviewed by number: arev run --pr N --implementer <owner>, in the owner's checkout, outside the worktree", async () => {
  const jobs: { cwd: string; argv: string[] }[] = [];
  const { board, reviewer, settle, dir } = await rig({ headOf: () => board.get(1)!.refs.commit, run: async job => { jobs.push(job); return { code: 0, stderr: "" }; } });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!); await settle();
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.cwd).toBe(dir);
  expect(jobs[0]!.argv.slice(1, 6)).toEqual(["run", "--pr", "7", "--implementer", "local"]);
  expect(jobs[0]!.argv.slice(-4)).toEqual(["--expect-base", reviewGit(dir, "throw")("rev-parse", "origin/main"), "--expect-head", board.get(1)!.refs.commit!]);
  const out = jobs[0]!.argv[jobs[0]!.argv.indexOf("--out") + 1]!;
  expect(out.startsWith(dir)).toBe(false);
});

/** #2134: the default branch moved on after the PR was opened: the PR still records the old tip as its base, so its tip is not what AREV compares. */
const movedMain = (dir: string) => {
  const git = reviewGit(dir, "throw"), old = git("rev-parse", "origin/main");
  git("checkout", "-q", "--detach", old);
  writeFileSync(join(dir, "other.ts"), "export const other = 1;\n");
  git("add", "."); git("commit", "-qm", "main moves on");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("checkout", "-q", "work");
  return old;
};

test("#2134 a PR whose base is older than the default branch is screened from and pinned to the PR's own base", async () => {
  const jobs: { argv: string[] }[] = [], asked: number[] = [];
  let base: string | undefined;
  const { board, reviewer, settle, dir } = await rig({
    headOf: () => board.get(1)!.refs.commit, baseOf: async (_root, pr) => { asked.push(pr); return base; },
    run: async job => { jobs.push(job); return { code: 0, stderr: "" }; },
  });
  base = movedMain(dir);
  expect(reviewGit(dir, "throw")("rev-parse", "origin/main")).not.toBe(base);
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!); await settle();
  expect(asked).toEqual([7]);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.argv.slice(-4)).toEqual(["--expect-base", base, "--expect-head", board.get(1)!.refs.commit!]);
});

test("#2134 a private path that only the PR's own range shows still stops the run", async () => {
  // The default branch already holds the same change, so its range is empty; the PR's range is not.
  const jobs: unknown[] = [];
  let base: string | undefined;
  const { board, reviewer, settle, dir, head, logs } = await rig({
    headOf: () => board.get(1)!.refs.commit, baseOf: async () => base, privatePath: (_task, path) => path === "src/a.ts",
    run: async job => { jobs.push(job); return { code: 0, stderr: "" }; },
  });
  const git = reviewGit(dir, "throw");
  base = git("rev-parse", "origin/main");
  git("update-ref", "refs/remotes/origin/main", head);
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!); await settle();
  expect(jobs).toHaveLength(0);
  expect(logs).toContain(`arev-private-diff ${head}`);
});

test("#2134 a base that cannot be read or is not in the checkout starts nothing, uses no attempt and says so once", async () => {
  for (const [missing, reason] of [[undefined, /could not be read from GitHub/], ["c".repeat(40), /base commit c{40} is not in this checkout/]] as const) {
    const jobs: unknown[] = [];
    let base: string | undefined = missing;
    const { board, reviewer, settle, dir, notices } = await rig({
      headOf: () => board.get(1)!.refs.commit, baseOf: async () => base, run: async job => { jobs.push(job); return { code: 1, stderr: "x" }; },
    });
    board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
    for (let i = 0; i < 3; i++) { reviewer.pass(); await settle(); }
    expect(jobs).toHaveLength(0);
    const lines = notices.filter(line => reason.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/No attempt was used\. Next step: .*git fetch origin/);
    base = reviewGit(dir, "throw")("rev-parse", "origin/main");
    for (let i = 0; i < 3; i++) { reviewer.pass(); await settle(); }
    expect(jobs).toHaveLength(2); // both counted attempts were still there
  }
});

test("#2134 a PR relinked while its base is read starts nothing, and a task without a PR reads no base", async () => {
  const jobs: unknown[] = [];
  let asked = 0, release!: (base: string) => void;
  const { board, reviewer, settle, dir } = await rig({
    headOf: () => board.get(1)!.refs.commit, baseOf: () => { asked++; return new Promise(resolve => { release = resolve; }); },
    run: async job => { jobs.push(job); return { code: 0, stderr: "" }; },
  });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!);
  for (let i = 0; i < 100 && !asked; i++) await Bun.sleep(10);
  board.update(1, HUB, "relinked", { sdlc: { pr: 8 } as never });
  release(reviewGit(dir, "throw")("rev-parse", "origin/main"));
  await settle();
  expect(jobs).toHaveLength(0);
  board.update(1, HUB, "unlinked", { sdlc: {} as never });
  reviewer.request(board.get(1)!); await settle();
  expect(asked).toBe(1);
  expect(jobs).toHaveLength(1);
});

test("#2134 the base comes from the repository origin names, in one bounded read that a stop does not wait for", async () => {
  const { dir } = await rig();
  const base = "a".repeat(40), calls: { args: string[]; bound?: number }[] = [];
  const gh = (stdout: string, code = 0) => async (args: string[], _timeout?: number, _cwd?: string, bound?: number) => { calls.push({ args, bound }); return { code, stdout }; };
  expect(await prBaseOf(dir, 7, undefined, gh(JSON.stringify({ baseRefOid: base })))).toBeUndefined(); // no GitHub origin
  expect(calls).toEqual([]);
  reviewGit(dir, "throw")("config", "remote.origin.url", "https://github.com/owner/repo.git");
  expect(await prBaseOf(dir, 7, undefined, gh(JSON.stringify({ baseRefOid: base })))).toBe(base);
  expect(calls).toEqual([{ args: ["pr", "view", "7", "--repo", "owner/repo", "--json", "baseRefOid"], bound: 1024 }]);
  for (const bad of [gh("{"), gh("null"), gh(JSON.stringify({ baseRefOid: "main" })), gh(JSON.stringify({ baseRefOid: base }), 1)]) expect(await prBaseOf(dir, 7, undefined, bad)).toBeUndefined();
  const controller = new AbortController(), hung = prBaseOf(dir, 7, controller.signal, () => new Promise(() => {}));
  controller.abort();
  expect(await hung).toBeUndefined();
});

test("after changes_requested the owner re-files a new head and AREV reviews that head too", async () => {
  const { board, reviewer, settle, runs, tasks, dir, notices } = await rig({ verdict: "changes_requested" });
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.state).toBe("in_progress");
  const git = reviewGit(dir, "throw");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n");
  git("add", "."); git("commit", "-qm", "fix");
  const next = git("rev-parse", "HEAD");
  process.env.FAKE_AREV_VERDICT = "approved";
  await tasks.done("local", 1, "v2", { commit: next, branch: "work" } as never);
  expect(board.get(1)).toMatchObject({ state: "in_review" });
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(2);
  expect(board.get(1)).toMatchObject({ state: "approved", reviewer: "arev" });
  expect(notices.filter(line => /unavailable|could not/.test(line))).toEqual([]);
});

test("a run is bound to the filed head: a checkout or PR at another head starts nothing and says what to do", async () => {
  const jobs: unknown[] = [];
  const { board, reviewer, settle, notices } = await rig({ headOf: () => "b".repeat(40), run: async job => { jobs.push(job); return { code: 0, stderr: "" }; } });
  reviewer.request(board.get(1)!); await settle();
  expect(jobs).toHaveLength(0);
  expect(board.get(1)!.state).toBe("in_review");
  expect(notices.join("\n")).toMatch(/not the filed head.*Next step/);
});

test("arev exiting 0 without a record for the head says so", async () => {
  const { board, reviewer, settle, notices } = await rig({ run: async () => ({ code: 0, stderr: "" }) });
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.state).toBe("in_review");
  expect(notices.join("\n")).toMatch(/wrote no record/);
});

test("stopping the reviewer kills the child's process group and releases the heavy slot", async () => {
  let released = false, seen: AbortSignal | undefined;
  const { board, reviewer } = await rig({
    slot: async () => () => { released = true; },
    run: job => new Promise(resolve => { seen = job.signal; job.signal?.addEventListener("abort", () => resolve({ code: null, stderr: "" }), { once: true }); }),
  });
  reviewer.request(board.get(1)!);
  for (let i = 0; i < 100 && !seen; i++) await Bun.sleep(10);
  await reviewer.stop();
  expect(seen?.aborted).toBe(true);
  expect(released).toBe(true);
});

// #2004 follow-up (hub task 1434): AREV runner advisories from PR #2007 round 6.
test("a gate that is open without a blocking finding carries its reason into the changes_requested note", async () => {
  const { board, reviewer, settle } = await rig({ skip: true });
  reviewer.request(board.get(1)!); await settle();
  const entry = board.get(1)!.history.findLast(row => row.event === "changes_requested");
  expect(entry?.note).toContain("The AREV gate is open:");
  expect(entry?.note).toContain("coverage:src/a.ts was skipped");
});

test("the head check never blocks the event loop: an async headOf is awaited and the run starts after it resolves", async () => {
  let release!: (sha: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const jobs: unknown[] = [];
  const { board, reviewer, settle } = await rig({ headOf: () => pending, run: async job => { jobs.push(job); return { code: 0, stderr: "" }; } });
  reviewer.request(board.get(1)!);
  await Bun.sleep(50);
  expect(reviewer.pending()).toBe(1);
  expect(jobs).toHaveLength(0);
  release(board.get(1)!.refs.commit!);
  await settle();
  expect(jobs).toHaveLength(1);
});

test("stopping the daemon while a job waits for the slot sends no stays-in_review notice", async () => {
  const { board, reviewer, notices } = await rig({ slot: (_root, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))) });
  reviewer.request(board.get(1)!);
  await Bun.sleep(50);
  const before = notices.length;
  await reviewer.stop();
  expect(notices.slice(before)).toEqual([]);
  expect(notices.join("\n")).not.toMatch(/AREV cannot start/);
});

test("an approval blocked by the security pass is a person's verdict: one notice names hub_review with security_pass and tells the owner", async () => {
  const { board, reviewer, settle, notices } = await rig({ apply: async () => { throw new Error("security pass required: this PR changes 2 security-sensitive paths; record hub_review security_pass"); } });
  reviewer.request(board.get(1)!); await settle();
  reviewer.pass(); await settle();
  const lines = notices.filter(line => /security-sensitive/.test(line));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/hub_review with security_pass/);
  expect(board.get(1)!.state).toBe("in_review");
});

test("the head notice for a PR names the PR as the next step, not a checkout", async () => {
  const { board, reviewer, settle, notices } = await rig({ headOf: () => "b".repeat(40) });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!); await settle();
  expect(notices.join("\n")).toMatch(/push the filed head to PR #7/);
  expect(notices.join("\n")).not.toMatch(/check out the filed head/);
});

test("a task without a PR is bound to its own record: a record of another implementer at the same head is not applied", async () => {
  const { board, reviewer, settle, runs } = await rig({ headOf: () => board.get(1)!.refs.commit, apply: async () => board.get(1)! });
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(1);
  board.update(1, HUB, "owner changed", { owner: "codex" } as never);
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(2);
});

test("the gate note carries fixed text for known causes, never the reviewer's call error", async () => {
  const { board, reviewer, settle } = await rig({ callError: true });
  reviewer.request(board.get(1)!); await settle();
  const note = board.get(1)!.history.findLast(row => row.event === "changes_requested")?.note ?? "";
  expect(note).toContain("the recorded review call failed");
  expect(note).not.toContain("SECRET REVIEWER PROSE");
});

test("a security pass that is unknown (unreadable inventory) stays on the retry notice, not the person route", async () => {
  const { board, reviewer, settle, notices } = await rig({ apply: async () => { throw new Error("security pass applicability unknown: the PR file inventory is incomplete or unreadable; fix the readback, then approve"); } });
  reviewer.request(board.get(1)!); await settle();
  const text = notices.join("\n");
  expect(text).toMatch(/could not be applied/);
  expect(text).not.toMatch(/security-sensitive paths/);
});

test("a hung git head check is killed when the reviewer stops, inside the shutdown deadline", async () => {
  const { dir } = await rig();
  const abort = new AbortController();
  const started = Date.now();
  const call = gitOut(["-c", "alias.hang=!sleep 30", "hang"], dir, 20_000, abort.signal);
  setTimeout(() => abort.abort(), 100);
  expect(await call).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(5000);
});

test("a no-PR task whose newest record at the head is another implementer's runs its own review instead of applying that gate", async () => {
  const { board, reviewer, settle, runs } = await rig({ verdict: "changes_requested", headOf: () => board.get(1)!.refs.commit, apply: async () => board.get(1)! });
  board.update(1, HUB, "owner changed", { owner: "codex" } as never);
  reviewer.request(board.get(1)!); await settle(); // codex's blocked record is now the newest at the head
  expect(runs()).toHaveLength(1);
  board.update(1, HUB, "owner changed", { owner: "local" } as never);
  process.env.FAKE_AREV_VERDICT = "approved";
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(2); // the blocked record of another implementer was not applied: the owner's own run followed
});

test("the security route matches the whole refusal, not its first 200 characters", async () => {
  const long = `task #1: SDLC approve blocked: ${"plan departure from the accepted plan; ".repeat(12)}security pass required: this PR changes 2 security-sensitive paths; record hub_review security_pass`;
  const { board, reviewer, settle, notices } = await rig({ apply: async () => { throw new Error(long); } });
  reviewer.request(board.get(1)!); await settle();
  expect(notices.join("\n")).toMatch(/hub_review with security_pass/);
});

test("a PR link that changes during the async head check is not reviewed at the old PR", async () => {
  let release!: (sha: string) => void;
  const pending = new Promise<string>(resolve => { release = resolve; });
  const jobs: { argv: string[] }[] = [];
  const { board, reviewer, settle } = await rig({ headOf: () => pending, run: async job => { jobs.push(job); return { code: 0, stderr: "" }; } });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!);
  await Bun.sleep(30);
  board.update(1, HUB, "relinked", { sdlc: { pr: 8 } as never });
  release(board.get(1)!.refs.commit!);
  await settle();
  expect(jobs).toHaveLength(0);
});

// hub task 1439 (Refs #2004): a no-PR task reads only the no-PR thread of the ledger, never a PR thread's record at the same head.
async function seedRecord(dir: string, head: string, pr: number | undefined, implementer: string): Promise<void> {
  const core = await import("@staix/agent-review/core");
  const bundle = core.buildPacket(dir, { kind: "range", base: "origin/main", head, ...(pr === undefined ? {} : { pr }) });
  core.appendPacketEvent(dir, bundle, core.packetSettings(dir, bundle));
  const units = bundle.packet.units.map((u: { path: string }) => u.path);
  core.recordReview(dir, {
    v: 1, packet: { id: bundle.packet.id, subject: { head, ...(pr === undefined ? {} : { pr }) } },
    reviewer: { id: "kimi", modelFamily: "kimi", model: "k2-test", started: "self", sameFamilyFallback: false, implementer },
    coverage: { reviewed: units, skipped: [] }, findings: [], verdict: "approved", call: { ok: true },
  }, { label: "arev run", implementer });
}

test("an approved PR-thread record at the head does not approve a no-PR task", async () => {
  const { board, reviewer, settle, runs, dir, head } = await rig({ headOf: () => board.get(1)!.refs.commit, apply: async () => board.get(1)! });
  await seedRecord(dir, head, 7, "local");
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(1); // the PR thread's record was not applied: the no-PR review ran itself
});

test("with a PR record and a no-PR record at the head, the no-PR task applies the no-PR verdict without a refusal", async () => {
  const applied: unknown[] = [];
  const { board, reviewer, settle, runs, dir, head, notices } = await rig({ headOf: () => board.get(1)!.refs.commit, apply: async v => { applied.push(v); return board.get(1)!; } });
  await seedRecord(dir, head, 7, "local");
  await seedRecord(dir, head, undefined, "local");
  reviewer.request(board.get(1)!); await settle();
  expect(runs()).toHaveLength(0);
  expect(applied).toHaveLength(1);
  expect(notices.join("\n")).not.toMatch(/--pr/);
});

// agent-hub#2036 AC2: the runner spawns the host's real path (a multi-call suite launcher) under the name arev.
test("the runner starts the arev executable under the name arev, even when its real path is a launcher", async () => {
  const launcherDir = mkdtempSync(join(tmpdir(), "ahub-arev-launcher-")); cleanups.push(() => rmSync(launcherDir, { recursive: true, force: true }));
  const launcher = join(launcherDir, ".asuite-launcher"), out = join(launcherDir, "argv0");
  symlinkSync("/bin/sh", launcher); // a stand-in multi-call binary: sh runs the `run` script below in its own process, so `ps` shows the name it was started under
  const { board, reviewer, settle, dir } = await rig({ exe: launcher, run: undefined });
  writeFileSync(join(dir, "run"), `ps -o args= -p $$ > '${out}'\n`);
  reviewer.request(board.get(1)!); await settle();
  expect(readFileSync(out, "utf8").trim().split(/\s+/)[0]).toBe("arev");
});

// #2124: a head AREV stopped on gets one more run on request, and the stop notice says why it stopped.
const retryRig = async (opts: Parameters<typeof rig>[0] = {}) => {
  const state = { attempts: 0, stderr: "reviewer failed: quota\nuntil Monday " + "x".repeat(400) };
  const r = await rig({ roles: { codex: ["conductor"] }, run: async () => { state.attempts++; return { code: 1, stderr: state.stderr }; }, ...opts });
  const exhaust = async () => { for (let i = 0; i < 4; i++) { r.reviewer.pass(); await r.settle(); } };
  const ask = (by = "user") => r.tasks.assignTo(1, "arev", by, true, "reviewer");
  return { ...r, state, exhaust, ask, stops: () => r.notices.filter(line => line.includes("AREV stopped after")) };
};

test("#2124 the stop notice carries the last failure in one bounded line and the exact retry", async () => {
  const { exhaust, stops } = await retryRig();
  await exhaust();
  expect(stops()).toHaveLength(1);
  expect(stops()[0]).toContain("Last failure: reviewer failed: quota until Monday x");
  expect(stops()[0]).not.toContain("\n");
  expect(stops()[0]).not.toContain("x".repeat(201));
  expect(stops()[0]).toContain("ahub task assign 1 arev --role reviewer");
});

test("#2109 an unknown suite launcher names the old daemon and the restart in both notices", async () => {
  const { exhaust, state, stops, notices } = await retryRig();
  state.stderr = "asuite: unknown suite launcher: /home/x/.agenthub/suite/bin/arev";
  await exhaust();
  const first = notices.filter(line => line.includes("did not finish"));
  expect(first).toHaveLength(1);
  expect(stops()).toHaveLength(1);
  for (const line of [first[0]!, stops()[0]!]) { expect(line).toContain("ahub restart"); expect(line).toContain("older release than the installed ahub"); }
});

for (const by of ["user", "codex"]) test(`#2124 a retry by ${by === "user" ? "the person" : "the conductor"} starts exactly one run and is recorded`, async () => {
  const { board, settle, state, exhaust, ask, stops, head } = await retryRig();
  await exhaust();
  expect(state.attempts).toBe(2);
  await ask(by); await settle();
  expect(state.attempts).toBe(3);
  await exhaust();
  expect(state.attempts).toBe(3);
  expect(stops()).toHaveLength(2);
  expect(stops()[1]).toContain("stopped after 3 failed attempts");
  const task = board.get(1)!;
  expect(task).toMatchObject({ state: "in_review", reviewer: "claude" });
  expect(task.history.filter(entry => entry.event === "arev retry")).toMatchObject([{ by, note: `one more AREV run requested for ${head}` }]);
});

test("#2124 a retry that records a verdict applies it", async () => {
  let fail = true;
  const { board, settle, exhaust, ask, runs } = await retryRig({ verdict: "approved", run: async job => {
    if (fail) return { code: 1, stderr: "down" };
    const child = Bun.spawn(job.argv, { cwd: job.cwd, env: process.env as Record<string, string>, stderr: "pipe" });
    return { code: await child.exited, stderr: await new Response(child.stderr).text() };
  } });
  await exhaust();
  fail = false;
  await ask(); await settle();
  expect(runs()).toHaveLength(1);
  expect(board.get(1)).toMatchObject({ state: "approved", reviewer: "arev" });
  await expect(ask()).rejects.toThrow("there is no run to retry");
});

test("#2124 a retry whose host is unavailable keeps its one attempt for the next pass", async () => {
  const { reviewer, settle, state, exhaust, ask } = await retryRig();
  await exhaust();
  state.stderr = "No selected reviewer executable is available";
  await ask(); await settle();
  state.stderr = "reviewer failed";
  reviewer.pass(); await settle();
  expect(state.attempts).toBe(4); // two counted, one uncounted, the requested one
  await exhaust();
  expect(state.attempts).toBe(4);
});

test("#2124 a retry is refused, unrecorded, for another peer, an unstopped head, a run in flight and an existing record", async () => {
  let hold: Promise<void> | undefined, letGo = () => {};
  const { board, reviewer, settle, exhaust, ask, state, dir, head } = await retryRig({ slot: async () => { await hold; return () => {}; } });
  const before = board.get(1)!.history.length;
  await expect(ask()).rejects.toThrow("AREV has not stopped for");
  hold = new Promise(resolve => { letGo = resolve; });
  reviewer.pass();
  await expect(ask()).rejects.toThrow("an AREV run is in flight");
  letGo(); hold = undefined; await settle();
  await exhaust();
  await expect(ask("claude")).rejects.toThrow("only the console user or the configured conductor");
  await seedRecord(dir, head, undefined, "local");
  await expect(ask()).rejects.toThrow(`exists for ${head}`);
  expect(state.attempts).toBe(2);
  expect(board.get(1)!.history).toHaveLength(before);
});

test("#2124 naming arev on a hub that does not run AREV names hub_review, never an attachment", async () => {
  const { ask } = await rig({ noRetry: true }).then(r => ({ ask: () => r.tasks.assignTo(1, "arev", "user", true, "reviewer") }));
  await expect(ask()).rejects.toThrow("this hub does not run AREV, so there is no run to retry; give the verdict through hub_review");
});


test("#2255 the task-bound AREV parser accepts only the closed command matrix", () => {
  for (const op of ["host", "packet", "run", "show", "record", "gate"] as const) {
    expect(parseArevArgs(["17", op])).toEqual({ id: 17, op });
    expect(parseArevArgs(["17", op, "--json"])).toEqual({ id: 17, op });
  }
  expect(parseArevArgs([
    "17", "resolve", "bugs:fixture", "--record", "a".repeat(64), "--as", "fixed",
    "--evidence", "src:0123456789abcdef", "--evidence", "commit:" + "b".repeat(40), "--rationale", "Synthetic resolution.",
  ])).toEqual({
    id: 17, op: "resolve", finding: "bugs:fixture", record: "a".repeat(64), as: "fixed",
    evidence: ["src:0123456789abcdef", "commit:" + "b".repeat(40)], rationale: "Synthetic resolution.",
  });
  expect(parseArevArgs(["17", "decide", "--as", "continue", "--rationale", "Synthetic decision.", "--record", "a".repeat(64)])).toEqual({
    id: 17, op: "decide", as: "continue", rationale: "Synthetic decision.", record: "a".repeat(64),
  });
  expect(parseArevArgs(["17", "decide", "--as", "narrow", "--rationale", "Stopped review.", "--base", "b".repeat(40)])).toEqual({
    id: 17, op: "decide", as: "narrow", rationale: "Stopped review.", base: "b".repeat(40),
  });
});

test("#2255 the task-bound AREV parser refuses overrides, duplicates and unclassified effects", () => {
  const invalid = [
    [], ["0", "run"], ["x", "run"], ["17"], ["17", "unknown"], ["17", "run", "--again"],
    ["17", "show", "--head", "b".repeat(40)], ["17", "gate", "--post"], ["17", "packet", "--pr", "9"],
    ["17", "record", "report.json"], ["17", "record", "--report", "[]"],
    ["17", "resolve", "bugs:x", "--record", "a".repeat(64), "--as", "fixed", "--as", "accepted"],
    ["17", "resolve", "bugs:x", "--record", "a".repeat(64), "--record", "b".repeat(64), "--as", "fixed"],
    ["17", "resolve", "bugs:x", "--record", "not-a-record", "--as", "fixed"],
    ["17", "decide", "--as", "continue", "--rationale", " "],
    ["17", "decide", "--as", "continue", "--rationale", "Conflict.", "--record", "a".repeat(64), "--base", "b".repeat(40)],
    ["17", "decide", "--as", "approve", "--rationale", "Not a round decision."],
  ];
  for (const args of invalid) expect(parseArevArgs(args), JSON.stringify(args)).toBeUndefined();
  expect(parseArevArgs([
    "17", "resolve", "bugs:x", "--record", "a".repeat(64), "--as", "fixed",
    ...Array.from({ length: 9 }, (_, i) => ["--evidence", `fixture:${i}`]).flat(),
  ])).toBeUndefined();
});


function commandProvider(actions: ArevConductorAction[] = []) {
  let revision = "a".repeat(64), writes = 0;
  const core: ArevConductorCore = {
    conductorSnapshot: () => ({ project: "fixture-project", revision, events: [] }),
    applyConductorAction: (_cwd, action, confirm) => {
      actions.push(action);
      const digest = "d".repeat(64), receipt = confirm(action, digest);
      if (!receipt) throw new Error("No valid host confirmation for this action.");
      writes++;
      if (writes === 1) revision = "e".repeat(64);
      return {
        status: writes === 1 ? "applied" : "already_applied",
        event: {
          type: action.kind, as: action.as, actor: receipt.actor, head: action.head, pr: action.pr,
          ...(action.kind === "resolve" ? { finding: action.finding } : {}),
        },
      };
    },
  };
  return { core, writes: () => writes };
}

test("#2255 run is bound to the filed task head and dedupes its one paid reviewer", async () => {
  const { board, reviewer, settle, runs, head } = await rig({ verdict: "approved" });
  expect(await reviewer.command({ op: "run", id: 1 })).toMatchObject({ task: 1, op: "run", head, status: "requested" });
  expect(await reviewer.command({ op: "run", id: 1 })).toMatchObject({ status: "already_running" });
  await settle();
  expect(runs()).toHaveLength(1);
  expect(board.get(1)).toMatchObject({ state: "approved", reviewer: "arev" });
  expect(await reviewer.command({ op: "show", id: 1 })).toMatchObject({ status: "recorded", head, gate: { ok: true } });
  await expect(reviewer.command({ op: "record", id: 1 })).rejects.toThrow("needs an in_review task");
});

test("#2255 record applies the existing ledger record without another reviewer run", async () => {
  const { board, reviewer, runs, dir, head } = await rig();
  await seedRecord(dir, head, undefined, "local");
  const record = readLedger(dir).findLast(event => event.type === "record");
  expect(record?.type).toBe("record");
  expect(await reviewer.command({ op: "record", id: 1 })).toMatchObject({
    status: "applied", record: record!.id, gate: { ok: true }, taskState: "approved",
  });
  expect(board.get(1)).toMatchObject({ state: "approved", reviewer: "arev" });
  expect(runs()).toHaveLength(0);
});

test("#2255 host and packet derive their PR, implementer, base and head from the task", async () => {
  const jobs: { argv: string[] }[] = [];
  const { board, reviewer, head } = await rig({
    host: async job => {
      jobs.push(job);
      return { code: 0, stderr: "", stdout: JSON.stringify({ host: "codex", model: "fixture-model", reason: "rotation", considered: [] }) };
    },
  });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  expect(await reviewer.command({ op: "host", id: 1 })).toMatchObject({ status: "host_selected", host: "codex", model: "fixture-model", pr: 7 });
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.argv.slice(1)).toEqual(["host", "--pr", "7", "--implementer", "local", "--json"]);
  const packet = await reviewer.command({ op: "packet", id: 1 });
  expect(packet).toMatchObject({ status: "packet_built", head, pr: 7, packet: { subject: { head, pr: 7 } } });
  expect(packet.paths).toContain("src/a.ts");
});

test("#2255 a provider decision carries the exact task record and actual conductor attribution", async () => {
  const actions: ArevConductorAction[] = [];
  const provider = commandProvider(actions);
  const { board, reviewer, settle, runs, dir, head } = await rig({
    conductorCore: async () => ({ ok: true, core: provider.core }),
    confirmConductor: (task, input, action, digest) => {
      expect(task.id).toBe(1);
      expect(input.op).toBe("decide");
      expect(action.head).toBe(head);
      return { actor: "claude", instruction: "receipt:fixture", digest };
    },
  });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  await seedRecord(dir, head, 7, "local");
  const record = readLedger(dir).findLast(event => event.type === "record");
  expect(record?.type).toBe("record");
  expect(await reviewer.command({ op: "decide", id: 1, as: "continue", rationale: "Synthetic only.", record: record!.id })).toMatchObject({
    status: "applied", record: record!.id, event: { type: "decide", as: "continue", actor: "claude" }, gate: { ok: true },
  });
  await settle();
  expect(actions).toHaveLength(1);
  expect(actions[0]).toMatchObject({ kind: "decide", project: "fixture-project", head, pr: 7, record: record!.id, as: "continue" });
  expect(provider.writes()).toBe(1);
  expect(runs()).toHaveLength(0);
});

test("#2255 missing capability, stale records and missing instruction confirmation have no provider effect", async () => {
  const actions: ArevConductorAction[] = [];
  const provider = commandProvider(actions);
  let confirmations = 0;
  const missing = await rig({
    conductorCore: async () => ({ ok: false, reason: "missing conductor capability" }),
    confirmConductor: () => { confirmations++; return undefined; },
  });
  await expect(missing.reviewer.command({ op: "decide", id: 1, as: "continue", rationale: "Synthetic." })).rejects.toThrow("missing conductor capability");
  expect(confirmations).toBe(0);
  expect(provider.writes()).toBe(0);

  const { board, reviewer, dir, head } = await rig({
    conductorCore: async () => ({ ok: true, core: provider.core }),
    confirmConductor: () => { confirmations++; return undefined; },
  });
  board.update(1, HUB, "linked", { sdlc: { pr: 7 } as never });
  await seedRecord(dir, head, 7, "local");
  await expect(reviewer.command({ op: "decide", id: 1, as: "continue", rationale: "Stale.", record: "f".repeat(64) })).rejects.toThrow("supplied record conflicts");
  expect(actions).toHaveLength(0);
  const record = readLedger(dir).findLast(event => event.type === "record");
  await expect(reviewer.command({ op: "decide", id: 1, as: "continue", rationale: "Forged.", record: record!.id })).rejects.toThrow("No valid host confirmation");
  expect(provider.writes()).toBe(0);
  board.update(1, HUB, "marked", { signals: ["pii"] });
  await expect(reviewer.command({ op: "decide", id: 1, as: "continue", rationale: "Private.", record: record!.id })).rejects.toThrow("unavailable or private");
  expect(provider.writes()).toBe(0);
});


test("#2255 the CLI lazy-loads AREV and forwards validated input through the JSON output boundary", async () => {
  const load = commandLoader("arev", []);
  expect(load).toBeDefined();
  expect(typeof (await load!()).run).toBe("function");
  const calls: { op: string; input: unknown }[] = [];
  let presented: { text: string; json: boolean } | undefined;
  const context = {
    args: ["17", "show", "--json"],
    fail: (message: string): never => { throw new Error(message); },
    outputOptions: () => ({ json: true }),
    taskOp: async (op: string, input: unknown) => {
      calls.push({ op, input });
      return JSON.stringify({ task: 17, op: "show", status: "no_record" });
    },
    showToolText: (_render: unknown, text: string, present: { json: boolean }) => { presented = { text, json: present.json }; },
  } as unknown as Parameters<typeof runArevCommand>[0];
  await runArevCommand(context);
  expect(calls).toEqual([{ op: "arev", input: { op: "show", id: 17 } }]);
  expect(presented).toEqual({ text: JSON.stringify({ task: 17, op: "show", status: "no_record" }), json: true });
});
