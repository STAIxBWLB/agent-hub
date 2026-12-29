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
import { ArevReviewer, acquireHeavySlot, arevSupervisionFields, commitArevReview, gitOut, prBaseOf, type ArevReviewDeps } from "../src/hub/arev-review.ts";
import { SupervisionFeed } from "../src/hub/supervision.ts";
import { readLedger, resolveFinding, type RecordFinding } from "@staix/agent-review/core";
import { legacyReviewWriter, reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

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
  delete process.env.FAKE_AREV_VERDICT; delete process.env.FAKE_AREV_FAIL; delete process.env.FAKE_AREV_PREEXISTING;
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
  findings: process.env.FAKE_AREV_CALLERR ? [{ id: "bugs:minor-nit", term: "bugs", severity: "advisory", path: "src/a.ts", text: "a nit", disposition: "open", origin: "introduced" }] : process.env.FAKE_AREV_PREEXISTING ? [{ id: "bugs:source-bound-file-remedy-suppressed", term: "bugs", severity: "blocking", path: "src/a.ts", text: "SECRET FINDING TEXT", disposition: "open", origin: "pre_existing" }] : blocked ? [{ id: "bugs:off-by-one", term: "bugs", severity: "blocking", path: "src/a.ts", text: "SECRET FINDING TEXT", disposition: "open", origin: "introduced" }] : [],
  verdict: blocked || process.env.FAKE_AREV_PREEXISTING ? "changes_requested" : "approved", call: process.env.FAKE_AREV_CALLERR ? { ok: false, error: "SECRET REVIEWER PROSE" } : { ok: true },
}, { label: "arev run", implementer: args[args.indexOf("--implementer") + 1] });
} catch (error) { console.error(String(error && error.message || error)); process.exit(1); }
`;

async function rig(opts: { failedRoot?: string; patterns?: string[]; piiScreen?: ConstructorParameters<typeof Tasks>[0]["piiScreen"]; reviewAuthority?: ConstructorParameters<typeof Tasks>[0]["reviewAuthority"]; verdict?: "approved" | "changes_requested"; fail?: boolean; executable?: boolean; slot?: ArevReviewDeps["slot"]; run?: ArevReviewDeps["run"]; headOf?: ArevReviewDeps["headOf"]; baseOf?: ArevReviewDeps["baseOf"]; skip?: boolean; callError?: boolean; apply?: ArevReviewDeps["apply"]; privatePath?: ArevReviewDeps["privatePath"]; subdirectory?: string; exe?: string; noRetry?: boolean; roles?: ConstructorParameters<typeof Tasks>[0]["roles"] } = {}) {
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
  const routing = loadRouting(dir);
  if (opts.patterns) routing.signals.pii_patterns = opts.patterns;
  if (opts.piiScreen) { routing.signals.pii_screen = "local"; routing.constraints.pii = "local_only"; }
  const tasks: Tasks = new Tasks({ board, bus, reviewAuthority: opts.reviewAuthority, routing: () => routing, piiScreen: opts.piiScreen, cwd: dir, project: "agent-hub", notify: line => notices.push(line), ...(opts.noRetry ? {} : { arevRetry: (task: Task) => reviewer.retry(task) }), ...(opts.roles ? { roles: opts.roles } : {}) });
  await tasks.propose("claude", { title: "fix the parser", class: "implement", refs: {} });
  await tasks.assignTo(1, "claude", "user", true, "reviewer");
  tasks.accept("local", 1);
  await tasks.done("local", 1, "v1", { commit: head, branch: "work" } as never);
  const reviewer = new ArevReviewer({
    tasks: () => board.list("in_review"), get: id => board.get(id), root: () => root, isPrivate: task => tasks.isPii(task),
    privatePath: opts.privatePath ?? (() => false),
    apply: opts.apply ?? (verdict => tasks.applyArevVerdict(verdict)), notice: (task, text, notifyOwner) => tasks.tellArev(task, text, notifyOwner), log: line => logs.push(line),
    executable: () => opts.executable === false ? undefined : opts.exe ?? arev, outRoot: () => scratch("ahub-arev-out-"), ...(opts.failedRoot ? { failedRoot: () => opts.failedRoot! } : {}),
    slot: opts.slot ?? (async () => () => {}), ...(opts.run ? { run: opts.run } : {}), ...(opts.headOf ? { headOf: opts.headOf } : {}),
    baseOf: opts.baseOf ?? (async () => git("rev-parse", "origin/main")), // the PR was opened at the default branch's tip; no test reaches GitHub
  });
  cleanups.push(() => { void reviewer.stop(); });
  const settle = async () => { for (let i = 0; i < 400 && reviewer.pending(); i++) await Bun.sleep(25); expect(reviewer.pending()).toBe(0); };
  const runs = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return { tasks, board, reviewer, settle, runs, notices, logs, dir, head, bus, home: process.env.AGENTHUB_HOME! };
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
  const { board, reviewer, settle, tasks } = await rig({ verdict: "approved" });
  const messages = watchReviews(board, tasks);
  reviewer.request(board.get(1)!);
  await settle();
  const task = board.get(1)!;
  expect(task).toMatchObject({ state: "approved", reviewer: "arev" });
  const approved = task.history.findLast(entry => entry.event === "approved")!;
  expect(approved.by).toBe("arev");
  expect(approved.note).toContain("Reviewed by arev on kimi k2-test");
  expect(approved.note).toContain("The record's verdict is approved");
  expect(messages.join("\n")).toContain("recorded approved");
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
  expect(rejected.note).not.toContain("another reason");
  expect(rejected.note).toContain("The record's verdict is changes_requested; the gate is open");   // #2262: an open introduced blocker is never reported as a passing gate
  expect(JSON.stringify([task.history, notices])).not.toContain("SECRET FINDING TEXT");
});

test("#2262 a passing gate does not approve a record whose verdict is changes_requested: the note names the recorded verdict and the open important id", async () => {
  process.env.FAKE_AREV_PREEXISTING = "1";
  const { board, reviewer, settle, notices, tasks } = await rig({});
  const emitted = watchReviews(board, tasks);
  reviewer.request(board.get(1)!);
  await settle();
  const task = board.get(1)!;
  expect(task.state).toBe("in_progress");
  expect(task.history.some(entry => entry.event === "approved")).toBe(false);
  const rejected = task.history.findLast(entry => entry.event === "changes_requested")!;
  expect(rejected.by).toBe("arev");
  expect(rejected.note).toContain("changes_requested");
  expect(rejected.note).toContain("bugs:source-bound-file-remedy-suppressed");
  expect(JSON.stringify([task.history, notices])).not.toContain("SECRET FINDING TEXT");
  expect(JSON.stringify(notices)).not.toMatch(/verdict approved/);
  expect(rejected.note).toContain("The record's verdict is changes_requested; the gate passes");   // the fixture gate passes: the open finding is pre_existing
  // The conductor's real supervision milestone carries the recorded verdict and the id, never an approval or the finding text.
  const review = emitted.filter(body => body.includes("review;"));
  expect(review).toHaveLength(1);
  expect(review[0]).toContain("verdict changes_requested");
  expect(review[0]).toContain("recorded changes_requested");
  expect(review[0]).toContain("bugs:source-bound-file-remedy-suppressed");
  expect(emitted.join("\n")).not.toMatch(/verdict approved|; approved/);
  expect(emitted.join("\n")).not.toContain("SECRET FINDING TEXT");
});

function watchReviews(board: Board, tasks: Tasks) {
  const emitted: string[] = [];
  const feed = new SupervisionFeed({ conductor: () => "claude", scope: () => "all", tasks: () => [board.get(1)!],
    task: id => board.get(id), isPrivate: task => tasks.isPii(task), publicTitle: task => `#${task.id}`,
    emit: notice => { emitted.push(notice.body); return true; } });
  board.onChange = (task, entry) => feed.taskChanged(task, entry, arevSupervisionFields(tasks, task.id, entry));
  return emitted;
}

function hostVerdict(head: string, ids: string[]) {
  return { task: 1, head, verdict: "changes_requested" as const, blockingIds: ids, openImportant: ids,
    recordedVerdict: "changes_requested" as const, gateOk: true, coverage: { reviewed: ["src/a.ts"], skipped: [] },
    host: "kimi", model: "m", record: "d".repeat(64) };
}

for (const pattern of ["private-fixture", "Reviewed by arev"]) test(`#2262 a routing pattern on the id or the whole note withholds the milestone ids (${pattern})`, async () => {
  const { board, tasks, head } = await rig({ patterns: [pattern] });
  const messages = watchReviews(board, tasks);
  await tasks.applyArevVerdict(hostVerdict(head, ["bugs:private-fixture"]));
  expect(messages.join("\n")).toContain("verdict changes_requested");
  expect(messages.join("\n")).not.toContain("private-fixture");
  expect(JSON.stringify(tasks.publicView(board.get(1)!, true))).not.toContain("private-fixture");
});

test("#2262 the real supervision feed retains the last of nine cleared ids", async () => {
  const { board, tasks, head } = await rig();
  const messages = watchReviews(board, tasks);
  const ids = Array.from({ length: 9 }, (_, i) => `bugs:finding-${i + 1}`);
  await tasks.applyArevVerdict(hostVerdict(head, ids));
  expect(messages.join("\n")).toContain(`findings ${ids.join(", ")}`);
});

test("#2262 one withheld review screen protects every id in supervision", async () => {
  const screens: string[] = [];
  const { board, tasks, head } = await rig({ piiScreen: async text => {
    if (text.includes("bugs:")) screens.push(text);
    return { label: text.includes("Reviewed by arev") ? "pii" : "clear", ms: 0 };
  } });
  const messages = watchReviews(board, tasks);
  await tasks.applyArevVerdict(hostVerdict(head, ["bugs:first", "bugs:second"]));
  expect(board.get(1)!.history.findLast(h => h.event === "changes_requested")?.withheld).toBe(true);
  expect(messages.join("\n")).toContain("verdict changes_requested");
  expect(messages.join("\n")).not.toContain("bugs:");
  expect(screens).toHaveLength(1);
});

for (const match of ["bugs:pending", "Reviewed by arev"]) test(`#2262 a person approving during screening of ${match} keeps the independent verdict`, async () => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  const { board, tasks, head } = await rig({ piiScreen: async text => {
    if (text.includes(match)) { entered(); await hold; }
    return { label: "clear", ms: 0 };
  } });
  const messages = watchReviews(board, tasks);
  const applying = tasks.applyArevVerdict(hostVerdict(head, ["bugs:pending"])).then(() => "applied", () => "refused");
  try { await started; await tasks.review("user", 1, "approved", "person override", undefined, head); }
  finally { release(); }
  expect(await applying).toBe("refused");
  expect(board.get(1)!.state).toBe("approved");
  expect(messages.join("\n")).toContain("verdict approved");
  expect(messages.join("\n")).not.toMatch(/recorded changes_requested|bugs:pending/);
});

test("#2262 supervision metadata is bound to its host board, keeps every cleared id and drops withheld ones", () => {
  const hostA = {}, hostB = {};
  const nine = Array.from({ length: 9 }, (_, i) => `bugs:finding-${i + 1}`);
  const input = hostVerdict("a".repeat(40), [...nine, "bugs:Jane-Doe-ssn"]);
  const entry = { by: "arev", at: 1, event: input.verdict, reviewedHead: input.head };
  expect(() => commitArevReview(hostA, input, id => id.includes("Jane"), () => {
    expect(arevSupervisionFields(hostA, 1, entry)).toEqual({ recorded: "changes_requested", findings: nine });
    expect(arevSupervisionFields(hostB, 1, entry)).toEqual({});
    expect(arevSupervisionFields(hostA, 1, { ...entry, by: "user" })).toEqual({});
    expect(arevSupervisionFields(hostA, 1, { ...entry, event: "approved" })).toEqual({});
    expect(arevSupervisionFields(hostA, 1, { ...entry, reviewedHead: "b".repeat(40) })).toEqual({});
    expect(arevSupervisionFields(hostA, 1, { ...entry, withheld: true })).not.toHaveProperty("findings");
    throw new Error("fixture write failure");
  })).toThrow("fixture write failure");
  expect(arevSupervisionFields(hostA, 1, entry)).toEqual({});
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
  expect(entry?.note).toContain("The record's verdict is approved; the gate is open");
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

test("#2260 a blocked GitHub approval gives the next step without offering a hub override", async () => {
  const { board, reviewer, settle, notices } = await rig({ apply: async () => {
    throw new Error("GitHub review approval missing. Request approval from a non-author account");
  } });
  reviewer.request(board.get(1)!); await settle();
  const notice = notices.find(line => line.includes("could not be applied"));
  expect(notice).toContain("non-author");
  expect(notice).toContain("ahub sdlc status 1");
  expect(notice).not.toContain("hub_review");
  expect(board.get(1)!.state).toBe("in_review");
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
async function seedRecord(dir: string, head: string, pr: number | undefined, implementer: string, findings: RecordFinding[] = []): Promise<void> {
  const core = await import("@staix/agent-review/core");
  const bundle = core.buildPacket(dir, { kind: "range", base: "origin/main", head, ...(pr === undefined ? {} : { pr }) });
  core.appendPacketEvent(dir, bundle, core.packetSettings(dir, bundle));
  const units = bundle.packet.units.map((u: { path: string }) => u.path);
  legacyReviewWriter().recordReview(dir, {
    v: 1, packet: { id: bundle.packet.id, subject: { head, ...(pr === undefined ? {} : { pr }) } },
    reviewer: { id: "kimi", modelFamily: "kimi", model: "k2-test", started: "self", sameFamilyFallback: false, implementer },
    coverage: { reviewed: units, skipped: [] }, findings, verdict: findings.length ? "changes_requested" : "approved", call: { ok: true },
  }, { label: "arev run", implementer });
}

function important(term: RecordFinding["term"]): RecordFinding {
  return { id: `${term}:pending`, term, severity: "blocking", origin: "introduced", disposition: "open", path: "src/a.ts", text: "fixture finding" };
}

test("#2262 a second PR head carries bugs and compliance ids until each is resolved", async () => {
  const { board, dir, reviewer, settle, head, runs, tasks } = await rig();
  const git = reviewGit(dir, "throw"), messages = watchReviews(board, tasks);
  await seedRecord(dir, head, 7, "local", [important("bugs"), important("compliance")]);
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n");
  git("commit", "-qam", "second");
  const next = git("rev-parse", "HEAD");
  await seedRecord(dir, next, 7, "local");
  board.update(1, HUB, "linked", { refs: { commit: next }, sdlc: { pr: 7 } as never });
  reviewer.request(board.get(1)!); await settle();
  const rejected = board.get(1)!.history.findLast(h => h.event === "changes_requested")!;
  expect(rejected.note).toContain("bugs:pending");
  expect(rejected.note).toContain("compliance:pending");
  expect(rejected.note).not.toMatch(/compliance:gate-open|another reason/);
  expect(messages.join("\n")).toContain("findings bugs:pending, compliance:pending");
  resolveFinding(dir, "bugs:pending", { head: next, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] });
  board.update(1, HUB, "resubmitted", { state: "in_review" });
  reviewer.request(board.get(1)!); await settle();
  const remaining = board.get(1)!.history.findLast(h => h.event === "changes_requested")!;
  expect(remaining.note).toContain("Unmet: compliance:pending");
  expect(remaining.note).not.toContain("bugs:pending");
  resolveFinding(dir, "compliance:pending", { head: next, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] });
  board.update(1, HUB, "resubmitted", { state: "in_review" });
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.state).toBe("approved");
  expect(board.get(1)!.history.findLast(h => h.event === "approved")?.note).not.toContain("pending");
  expect(runs()).toEqual([]);
});

test("#2306 a resolution while the carried note is screened invalidates the stale result", async () => {
  let duringScreen = () => {};
  const { board, dir, reviewer, settle, head, runs } = await rig({ piiScreen: async text => {
    if (text.includes("Open from earlier heads")) duringScreen();
    return { label: "clear", ms: 0 };
  } });
  const git = reviewGit(dir, "throw");
  git("config", "remote.origin.url", "https://github.com/owner/repo.git");
  await seedRecord(dir, head, 7, "local", [important("bugs")]);
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n");
  git("commit", "-qam", "second");
  const next = git("rev-parse", "HEAD");
  await seedRecord(dir, next, 7, "local");
  board.update(1, HUB, "linked", { refs: { commit: next }, sdlc: { repo: "owner/repo", pr: 7 } as never });
  duringScreen = () => { resolveFinding(dir, "bugs:pending", { head: next, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] }); };
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.history.some(h => h.event === "review carried")).toBe(false);
  expect(board.get(1)!.state).toBe("in_review");
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.state).toBe("approved");
  expect(runs()).toEqual([]);
}, 20_000);

test("#2306 an approved PR record carries only independently evidenced prior blockers and re-gates without refile", async () => {
  const { board, dir, reviewer, settle, head, runs, notices } = await rig();
  const git = reviewGit(dir, "throw");
  git("config", "remote.origin.url", "https://github.com/owner/repo.git");
  await seedRecord(dir, head, 7, "local", [important("bugs"), important("compliance")]);
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n");
  git("commit", "-qam", "second");
  const next = git("rev-parse", "HEAD");
  await seedRecord(dir, next, 7, "local");
  board.update(1, HUB, "linked", { rejections: 2, refs: { commit: next }, sdlc: { repo: "owner/repo", pr: 7 } as never });
  reviewer.request(board.get(1)!); await settle();
  const carried = board.get(1)!.history.findLast(h => h.event === "review carried")!;
  expect(board.get(1)).toMatchObject({ state: "in_review", rejections: 2 });
  expect(carried.arevCarried?.ids).toEqual(["bugs:pending", "compliance:pending"]);
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.history.filter(h => h.event === "review carried")).toHaveLength(1);
  expect(notices.filter(line => line.includes("owner must resolve each carried finding"))).toHaveLength(1);

  resolveFinding(dir, "bugs:pending", { head: next, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] });
  reviewer.request(board.get(1)!); await settle();
  const remaining = board.get(1)!.history.findLast(h => h.event === "review carried")!;
  expect(remaining.arevCarried?.ids).toEqual(["compliance:pending"]);
  expect(board.get(1)).toMatchObject({ state: "in_review", rejections: 2 });

  resolveFinding(dir, "compliance:pending", { head: next, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] });
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.state).toBe("approved");
  expect(board.get(1)!.rejections).toBe(0);
  expect(runs()).toEqual([]);
}, 20_000);

test("#2262 resolution in a numbered PR cannot settle a no-PR finding at the same head", async () => {
  const { board, dir, reviewer, settle, head } = await rig();
  const finding = { ...important("bugs"), origin: "pre_existing" as const };
  for (const pr of [undefined, 7]) await seedRecord(dir, head, pr, "local", [finding]);
  resolveFinding(dir, finding.id, { head, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] });
  reviewer.request(board.get(1)!); await settle();
  expect(board.get(1)!.history.findLast(h => h.event === "changes_requested")?.note).toContain(finding.id);
});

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

// #2299: the output of a failed or voided run is kept and named in the notice; a clean exit, a private diff and a PII task keep nothing.
const kept2299 = (dir: string) => existsSync(dir) ? readdirSync(dir) : [];
const writeOut = (job: { argv: string[] }) => { const out = job.argv[job.argv.indexOf("--out") + 1]!; mkdirSync(out, { recursive: true }); writeFileSync(join(out, "reviewer.stdout"), "transcript"); return out; };

test("#2299 a nonzero run keeps its output and the notice names the kept directory", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  const { reviewer, settle, notices } = await rig({ failedRoot, run: async job => { writeOut(job); return { code: 1, stderr: "changed-checkout" }; } });
  reviewer.pass(); await settle();
  const [name] = kept2299(failedRoot);
  expect(name).toMatch(/^1-\d+-\d{13}-[a-f0-9]{8}$/);
  expect(readFileSync(join(failedRoot, name!, "run", "reviewer.stdout"), "utf8")).toBe("transcript");
  expect(notices.some(line => line.includes(join(failedRoot, name!)))).toBe(true);
});

test("#2299 a zero exit removes the scratch and keeps nothing", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  let scratch = "";
  const { reviewer, settle } = await rig({ failedRoot, run: async job => {
    scratch = resolve(writeOut(job), "..");
    return { code: 0, stderr: "" };
  } });
  reviewer.pass(); await settle();
  expect(scratch).not.toBe("");
  expect(existsSync(scratch)).toBe(false);
  expect(kept2299(failedRoot)).toEqual([]);
});

test("#2299 four failures of one task keep the last three", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  let launches = 0;
  const { reviewer, settle, board } = await rig({ failedRoot, run: async job => {
    writeFileSync(join(writeOut(job), "reviewer.stdout"), String(++launches));
    return { code: 1, stderr: "nonzero-exit" };
  } });
  for (let i = 0; i < 4; i++) {
    if (i < 2) reviewer.pass();
    else reviewer.retry(board.get(1)!)();
    await settle();
  }
  expect(board.get(1)?.state).toBe("in_review");
  expect(launches).toBe(4);
  expect(kept2299(failedRoot).map(dir => readFileSync(join(failedRoot, dir, "run", "reviewer.stdout"), "utf8")).sort()).toEqual(["2", "3", "4"]);
});

test("#2299 an interrupted run (no exit code) keeps nothing: its partial output was never screened", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  const { reviewer, settle } = await rig({ failedRoot, run: async job => { writeOut(job); return { code: null, stderr: "killed" }; } });
  reviewer.pass(); await settle();
  expect(kept2299(failedRoot)).toEqual([]);
});

test("#2299 a host refusal that left output still names each kept run in its own notice", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  const { reviewer, settle, notices } = await rig({ failedRoot, run: async job => { writeOut(job); return { code: 1, stderr: "No selected reviewer executable is available" }; } });
  for (let i = 0; i < 2; i++) { reviewer.pass(); await settle(); await Bun.sleep(5); }
  const names = kept2299(failedRoot);
  expect(names.length).toBe(2);
  for (const name of names) expect(notices.some(line => line.includes(join(failedRoot, name)))).toBe(true);
});

test("#2299 a large failed bundle is retained without a hub content screen and stale paths are replaced", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  let original = "";
  const { reviewer, settle, notices } = await rig({ failedRoot, run: async job => {
    original = writeOut(job);
    writeFileSync(join(original, "diff.patch"), "x".repeat(300 * 1024));
    return { code: 1, stderr: "timeout, see " + join(original, "reviewer.stdout") };
  } });
  reviewer.pass(); await settle();
  const dirs = kept2299(failedRoot);
  expect(dirs).toHaveLength(1);
  const run = join(failedRoot, dirs[0]!, "run");
  expect(readFileSync(join(run, "diff.patch"), "utf8").length).toBe(300 * 1024);
  const line = notices.find(text => text.includes("stays in_review"))!;
  expect(line).toContain(run);
  expect(line).not.toContain(original);
  expect(line).not.toContain("retained checkout");
});

for (const refusal of ["security pass required", "cannot apply record", ""]) test(`#2299 a nonzero exit after recording reports the run once (${refusal || "applied"})`, async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  const { reviewer, settle, notices, bus, board } = await rig({
    failedRoot,
    run: async job => {
      const child = Bun.spawnSync(job.argv, { cwd: job.cwd, env: job.env });
      if (child.exitCode !== 0) throw new Error("fixture failed to record");
      writeOut(job);
      return { code: 1, stderr: "cleanup failed" };
    },
    ...(refusal ? { apply: async () => { throw new Error(refusal); } } : {}),
  });
  const owner: string[] = [], publish = bus.publish.bind(bus);
  bus.publish = env => {
    if (env.to?.includes("local") && env.kind === "task") owner.push(env.body);
    return publish(env);
  };
  reviewer.pass(); await settle();
  expect(kept2299(failedRoot)).toHaveLength(1);
  const run = join(failedRoot, kept2299(failedRoot)[0]!, "run");
  expect(notices.filter(line => line.includes(run))).toHaveLength(1);
  expect(board.get(1)!.state).toBe(refusal ? "in_review" : "approved");
  if (refusal) {
    expect(notices.find(line => line.includes("stays in_review"))).toContain(run);
    expect(owner.some(line => line.includes("stays in_review") && line.includes(run))).toBe(true);
  }
});

test("#2299 a private changed path starts no run and keeps nothing", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  const { reviewer, settle } = await rig({ failedRoot, privatePath: () => true, run: async job => { writeOut(job); return { code: 1, stderr: "x" }; } });
  reviewer.pass(); await settle();
  expect(kept2299(failedRoot)).toEqual([]);
});

test("#2299 without a failed root nothing is kept", async () => {
  const { reviewer, settle, notices } = await rig({ run: async job => { writeOut(job); return { code: 1, stderr: "x" }; } });
  reviewer.pass(); await settle();
  expect(notices.some(line => line.includes("is kept at"))).toBe(false);
});

test("#2299 privacy changing during a run prevents archival", async () => {
  const failedRoot = reviewScratch(cleanups)("ahub-arev-failed-");
  let withheld = false;
  const { reviewer, settle } = await rig({ failedRoot, privatePath: () => withheld, run: async job => {
    writeOut(job);
    withheld = true;
    return { code: 1, stderr: "nonzero-exit" };
  } });
  reviewer.pass(); await settle();
  expect(withheld).toBe(true);
  expect(kept2299(failedRoot)).toEqual([]);
});

test("#2255 one pinned request uses the normal slot and the same published record and gate", async () => {
  const f = await rig();
  const base = reviewGit(f.dir, "throw")("rev-parse", "origin/main");
  const call = (op: "host" | "packet" | "show" | "gate" | "run") =>
    f.reviewer.command({ op, id: 1, head: f.head, base }, f.board, () => {}, () => true);
  expect(await call("host")).toHaveProperty("rotation");
  expect(await call("packet")).toMatchObject({ units: 1, excluded: 0 });
  expect(await call("gate")).toMatchObject({ gate: "absent", record: null });
  expect(f.runs()).toHaveLength(0);
  const requests = await Promise.all([call("run"), call("run")]);
  expect(requests.map(r => "status" in r && r.status).sort()).toEqual(["running", "started"]);
  await f.settle();
  expect(f.runs()).toHaveLength(1);
  const core = await import("@staix/agent-review/core");
  const gate = core.gateReport(f.dir, { head: f.head, pr: "none" });
  expect(gate.ok).toBe(true);
  for (const op of ["show", "gate"] as const) expect(await call(op)).toMatchObject({ gate: "passed", record: gate.record, head: f.head });
  expect(f.board.get(1)).toMatchObject({ state: "approved", reviewer: "arev" });
  await expect(call("run")).rejects.toThrow();
  expect(f.runs()).toHaveLength(1);
});

test("#2255 a revoked launch, stale pins, absent record and withheld diff cannot start work", async () => {
  let active = true;
  const f = await rig({ slot: async () => { active = false; return () => {}; } });
  const base = reviewGit(f.dir, "throw")("rev-parse", "origin/main");
  const request = { op: "run", id: 1, head: f.head, base } as const;
  const current = () => { if (!active) throw new Error("lost role"); };
  for (const pins of [{ base: f.head }, { head: base }, { id: 2 }, { op: "record" as const, record: "f".repeat(64) }, {}])
    await expect(f.reviewer.command({ ...request, ...pins }, f.board, current, () => true)).rejects.toThrow();
  await f.settle();
  expect(active).toBe(false);
  expect(f.runs()).toHaveLength(0);
  expect(f.board.get(1)!.state).toBe("in_review");
  const privateTask = await rig({ privatePath: () => true });
  await expect(privateTask.reviewer.command({ op: "packet", id: 1 }, privateTask.board, () => {}, () => true)).rejects.toThrow();
  expect(privateTask.runs()).toHaveLength(0);
});

test("#2255 record can apply only the existing record and never starts a reviewer", async () => {
  const f = await rig();
  await seedRecord(f.dir, f.head, undefined, "local");
  const record = readLedger(f.dir).findLast(e => e.type === "record")!.id;
  const base = reviewGit(f.dir, "throw")("rev-parse", "origin/main");
  const apply = (value: string) => f.reviewer.command({ op: "record", id: 1, head: f.head, base, record: value }, f.board, () => {}, () => true);
  await expect(apply("a".repeat(64))).rejects.toThrow();
  expect(f.board.get(1)!.state).toBe("in_review");
  expect(await apply(record)).toMatchObject({ status: "approved", record });
  expect(f.board.get(1)!.state).toBe("approved");
  expect(f.runs()).toHaveLength(0);
});

test("#2255 a carried-only id cannot be accepted by the ordinary conductor API, evidence does not approve", async () => {
  const f = await rig(), git = reviewGit(f.dir, "throw");
  git("config", "remote.origin.url", "https://github.com/owner/repo.git");
  await seedRecord(f.dir, f.head, 7, "local", [important("bugs")]);
  writeFileSync(join(f.dir, "src/a.ts"), "export const a = 2;\n");
  git("commit", "-qam", "second");
  const head = git("rev-parse", "HEAD");
  await seedRecord(f.dir, head, 7, "local");
  f.board.update(1, HUB, "linked", { refs: { commit: head }, sdlc: { repo: "owner/repo", pr: 7 } as never });
  const provider = await import("@staix/agent-review/core");
  const { project, revision, events } = provider.conductorSnapshot(f.dir);
  const last = events.findLast(e => e.type === "record")!;
  const action = { project, revision, head, pr: 7, record: last.id, kind: "resolve", finding: "bugs:pending",
    as: "accepted", rationale: "synthetic scope exception" } as const;
  expect(() => provider.applyConductorAction(f.dir, action, (_, digest) => ({ actor: "claude", instruction: "b".repeat(64), digest }))).toThrow(/finding|latest|record/i);
  expect(provider.conductorSnapshot(f.dir).revision).toBe(revision);
  f.reviewer.request(f.board.get(1)!); await f.settle();
  expect(f.board.get(1)!.state).toBe("in_review");
  expect(f.board.get(1)!.history.at(-1)?.arevCarried?.ids).toEqual(["bugs:pending"]);
  expect(provider.gateReport(f.dir, { head, pr: 7 }).ok).toBe(false);
  resolveFinding(f.dir, "bugs:pending", { head, pr: 7, as: "fixed", person: false, evidence: ["src/a.ts:1"] });
  f.reviewer.request(f.board.get(1)!); await f.settle();
  expect(f.board.get(1)!.state).toBe("approved");
  expect(f.runs()).toHaveLength(0);
}, 20000);
