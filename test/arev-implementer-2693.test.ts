import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendPacketEvent, buildPacket, conductorSnapshot, gateReport, packetSettings, readLedger, recordReview, reviewProjectId } from "@staix/agent-review/core";
import { prCommit } from "../src/hub/arev-implementer.ts";
import { heldHead } from "../src/hub/filing-fact.ts";
import { ArevReviewer, arevApproval, type ArevReviewDeps } from "../src/hub/arev-review.ts";
import type { TaskPlan, TaskRefs } from "../src/hub/board-types.ts";
import { Board, type Task } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB, USER } from "../src/hub/envelope.ts";
import { instructedExecution } from "../src/hub/instructed-exact.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { reviewGit, reviewScratch } from "./helpers/review-fixture.ts";

// #2693 proposals 2 to 4: the filed implementer of a PR head decides every run and every verdict. Offline: a run is an injected function that
// writes its record through the AREV core, and `jobs` counts the runs.
class IdlePeer extends BasePeer { async deliver() {} async start() { this.setState("idle"); } async stop() {} }
const cleanups: (() => void)[] = [], savedHome = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
  if (savedHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = savedHome;
});

type Run = NonNullable<ArevReviewDeps["run"]>;
interface Options { host?: string; policy?: string; stopAfter?: number; slot?: ArevReviewDeps["slot"]; check?: boolean }
const REPO = "example/repo", CHANGE = 1, VERIFIER = 2;

/** Task 1 (owner codex) makes the change and task 2 (owner claude) verifies it, both linked to PR 7 and neither filed. `host` reviews. */
async function rig(options: Options = {}) {
  const scratch = reviewScratch(cleanups);
  process.env.AGENTHUB_HOME = scratch("ahub-impl-home-");
  const dir = scratch("ahub-impl-repo-"), git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "REVIEW.md"), "# Review\n" + (options.stopAfter ? `\n[review] stop_after = ${options.stopAfter}\n` : "") + (options.policy ? `\n[gate] same_family = "${options.policy}"\n` : ""));
  writeFileSync(join(dir, "src/a.ts"), "export const a = 0;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  git("remote", "add", "origin", `https://github.com/${REPO}.git`);
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  git("add", "."); git("commit", "-qm", "work");
  const head = git("rev-parse", "HEAD"), base = git("rev-parse", "origin/main");
  const bus = new Bus({ batchMs: 0 }), board = new Board(join(scratch("ahub-impl-db-"), "hub.db")), notices: string[] = [], routing = loadRouting(dir);
  for (const id of ["claude", "codex", "local"]) { const peer = new IdlePeer(id); bus.add(peer); await peer.start(); }
  cleanups.push(() => board.close());

  const jobs: string[] = [], argv: string[][] = [], hostReads: string[] = [];
  const state = { host: options.host ?? "kimi", run: undefined as Run | undefined, onApply: undefined as (() => void) | undefined };
  const record = (implementer: string | undefined, reviewer = state.host, more: { finding?: string; at?: string } & Record<string, unknown> = {}) => {
    const { finding, at = head, ...shown } = more, bundle = buildPacket(dir, { kind: "range", base: "origin/main", head: at, pr: 7 });
    appendPacketEvent(dir, bundle, packetSettings(dir, bundle));
    const findings = finding ? [{ id: finding, term: "bugs", severity: "blocking", text: "src/a.ts: the parser drops a case", disposition: "open", origin: "introduced", path: "src/a.ts" }] : [];
    recordReview(dir, { v: 1, packet: { id: bundle.packet.id, subject: { head: at, pr: 7 } },
      reviewer: { id: reviewer, modelFamily: reviewer, started: "self", sameFamilyFallback: false, ...(implementer ? { implementer } : {}), ...shown },
      coverage: { reviewed: bundle.packet.units.map(unit => unit.path), skipped: [] }, findings, verdict: finding ? "changes_requested" : "approved", call: { ok: true } } as never, { label: "test" });
    return readLedger(dir).findLast(event => event.type === "record")!.id;
  };
  const run: Run = async job => {
    const implementer = job.argv[job.argv.indexOf("--implementer") + 1]!;
    jobs.push(implementer); argv.push(job.argv);
    if (state.run) return state.run(job);
    record(implementer);
    return { code: 0, stderr: "" };
  };
  let reviewer!: ArevReviewer;
  const tasks = new Tasks({ board, bus, routing: () => routing, cwd: dir, project: "agent-hub", notify: line => notices.push(line), arevReview: true,
    ...(options.check ? { check: () => "check", runCheck: async () => ({ code: 0, timedOut: false, tail: "" }) } : {}),
    arevRetry: (task: Task, root?: string) => reviewer.retry(task, root) } as ConstructorParameters<typeof Tasks>[0]);
  const verdicts: [number, string][] = [];
  const restart = () => {
    reviewer = new ArevReviewer({
      tasks: () => board.list("in_review"), filing: { filers: (...at) => board.changeFilers(...at), cards: (...at) => board.prCards(...at) },
      get: id => board.get(id), root: () => dir, isPrivate: task => tasks.isPii(task), privatePath: () => false, log: () => {},
      notice: (task, text, owner) => tasks.tellArev(task, text, owner), executable: () => process.execPath, outRoot: () => scratch("ahub-impl-out-"),
      slot: options.slot ?? (async () => () => {}), baseOf: async () => base, headOf: () => head, run,
      hosts: async (_root, pr, implementer) => { hostReads.push(`${pr} ${implementer}`); return JSON.stringify({ host: state.host, considered: [{ host: "kimi", skipped: "cooldown", until: "2027-01-07T07:30:00.000Z" }, { host: "codex", skipped: "implementer" }] }); },
      gh: async () => ({ code: 0, stdout: JSON.stringify({ number: 7, state: "OPEN", headRefOid: head, baseRefOid: base }) }),
      apply: async verdict => { const during = state.onApply; state.onApply = undefined; during?.(); const next = await tasks.applyArevVerdict(verdict); verdicts.push([verdict.task, verdict.verdict]); return next; },
    });
    const made = reviewer;
    cleanups.push(() => { void made.stop(); });
  };
  restart();
  const settle = async () => { for (let i = 0; i < 400 && reviewer.pending(); i++) await Bun.sleep(10); expect(reviewer.pending()).toBe(0); };
  const pass = async () => { reviewer.pass(); await settle(); };
  const step = (id: number, event: string, patch: object) => board.update(id, HUB, event, patch as never);
  const card = (kind: "implement" | "test", owner: string | null, more: { plan?: TaskPlan; sdlc?: object } = {}) => {
    const { id } = board.propose(USER, { title: kind === "test" ? "verify the parser" : "fix the parser", class: kind });
    return step(id, "accepted", { owner, reviewer: USER, state: "in_progress", sdlc: { repo: REPO, pr: 7 }, ...more }).id;
  };
  /** An accepted hub_task_done, then the pass the daemon starts for it. */
  const file = async (id: number, refs: TaskRefs = { commit: head, branch: "work" }, by = board.get(id)!.owner!) => {
    await tasks.done(by, id, "v1", refs);
    for (let i = 0; i < 200 && tasks.checksPending(); i++) await Bun.sleep(10);
    reviewer.request(board.get(id)!); await settle();
  };
  const retry = async (id: number) => { await tasks.assignTo(id, "arev", USER, true, "reviewer"); await settle(); };
  const states = (...ids: number[]) => ids.map(id => board.get(id)!.state);
  const about = (text: string) => notices.filter(line => line.includes(text));
  card("implement", "codex"); card("test", "claude");
  const command = (input: Parameters<ArevReviewer["command"]>[0]) => reviewer.command(input, board, () => {}, () => true) as Promise<Record<string, unknown>>;
  return { dir, git, head, base, board, tasks, jobs, argv, notices, verdicts, hostReads, state, record, restart, settle, pass, step, card, file, retry, states, about, command, reviewer: () => reviewer };
}
const HELD = "gives no task on this head a verdict", UNKNOWN = "AREV starts no run";

for (const [name, order] of [["the change first", [CHANGE, VERIFIER]], ["the verifier first", [VERIFIER, CHANGE]]] as const) {
  test(`two cards at one head pay for one run that names the change's filer, ${name} (#2693 AC1)`, async () => {
    const r = await rig();
    for (const id of order) await r.file(id);
    await r.pass();
    expect(r.jobs).toEqual(["codex"]);
    expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
  });

  test(`a hub restart before the run still names the change's filer, ${name} (#2693 AC1)`, async () => {
    const r = await rig({ slot: queue() });
    for (const id of order) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
    r.restart();
    for (const id of [...order].reverse()) r.reviewer().request(r.board.get(id)!);
    await r.settle(); await r.pass();
    expect(r.jobs).toEqual(["codex"]);
    expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
  });

  test(`a dependent record starts no run by itself, ${name}, also after a restart (#2693 AC5, AC6)`, async () => {
    const r = await rig({ host: "codex" });
    for (const id of order) await r.file(id);
    await r.pass(); await r.pass();
    expect(r.jobs).toEqual(["codex"]);
    expect(r.states(CHANGE, VERIFIER)).toEqual(["in_review", "in_review"]);
    expect(r.about(HELD)).toHaveLength(1);
    r.restart(); await r.pass(); await r.pass();
    expect(r.jobs).toEqual(["codex"]);
  });
}

test("the implementer stays the filer after a new plan, a new owner, another PR and a refused completion (#2693 AC2)", async () => {
  const r = await rig();
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  r.step(CHANGE, "changes_requested", { state: "changes_requested" });
  r.step(CHANGE, "accepted", { state: "in_progress", owner: "local", plan: { paths: ["src/b.ts"] }, sdlc: { repo: REPO, pr: 8 } });
  await expect(r.tasks.done("codex", CHANGE, "v2", { commit: "b".repeat(40) })).rejects.toThrow();
  await r.file(VERIFIER);
  expect(r.jobs).toEqual(["codex"]);
});

test("a repository name in another case is the same repository (#2693)", async () => {
  const r = await rig();
  r.step(CHANGE, "linked", { sdlc: { repo: "Example/Repo", pr: 7 } });
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  await r.file(VERIFIER);
  expect(r.jobs).toEqual(["codex"]);
});

test("without a filed change no card gets a run or a verdict, one without an owner included (#2693 AC4)", async () => {
  const r = await rig();
  await r.file(VERIFIER);
  const ownerless = r.card("test", "local");
  r.step(ownerless, "done", { owner: null, state: "in_review", refs: { commit: r.head } });
  r.record("claude");
  await r.pass(); await r.pass();
  expect(r.jobs).toEqual([]);
  expect(r.verdicts).toEqual([]);
  expect(r.states(VERIFIER, ownerless)).toEqual(["in_review", "in_review"]);
  expect(r.about(UNKNOWN)).toHaveLength(1);
  expect(r.about(UNKNOWN)[0]).toContain(`File task #${CHANGE} with hub_task_done and the full commit ${r.head}`);
});

test("a change filed without its full commit is held, and the notice names a step the hub accepts (#2693 AC4)", async () => {
  const r = await rig();
  r.step(CHANGE, "linked", { refs: { commit: r.head } });
  await r.file(CHANGE, {});
  await r.pass();
  expect(r.jobs).toEqual([]);
  expect(r.about(UNKNOWN)).toHaveLength(1);
  expect(r.about(UNKNOWN)[0]).toContain(`Push a new commit and file task #${CHANGE} with its full commit`);
  await expect(r.tasks.done("codex", CHANGE, "again", { commit: r.head })).rejects.toThrow("different full head SHA");
  await r.tasks.done("codex", CHANGE, "v2", { commit: "c".repeat(40) });
  expect(r.board.changeFilers(REPO, 7, "c".repeat(40))).toEqual(["codex"]);
});

test("two peers that filed one head are no single implementer, and an accepted sibling is no filing (#2693 AC4, behavior 11)", async () => {
  const r = await rig(), other = r.card("implement", "local");
  r.step(other, "linked", { refs: { commit: r.head } });
  await r.file(CHANGE);
  expect(r.jobs).toEqual(["codex"]); // the sibling only names the commit
  const held = await rig(), second = held.card("implement", "local");
  await held.tasks.done("codex", CHANGE, "v1", { commit: held.head });
  await held.tasks.done("local", second, "v1", { commit: held.head });
  await held.pass(); await held.pass();
  expect(held.jobs).toEqual([]);
  expect(held.about(UNKNOWN)).toHaveLength(1);
  expect(held.about(UNKNOWN)[0]).toContain("codex and local each filed this head as the change");
});

test("the lookup sees a filing written by this or another connection (#2693)", async () => {
  const r = await rig(), file = (r.board as unknown as { db: { filename: string } }).db.filename, other = new Board(file);
  cleanups.push(() => other.close());
  for (const board of [r.board, other]) expect(board.changeFilers(REPO, 7, r.head)).toEqual([]);
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  for (const board of [r.board, other]) expect(board.changeFilers(REPO, 7, r.head)).toEqual(["codex"]);
});

test("a change the console user completes without an owner names no implementer (#2693)", async () => {
  const r = await rig(), card = r.card("implement", null);
  await r.tasks.done(USER, card, "v1", { commit: r.head });
  expect(r.board.get(card)!.history.at(-1)!.filing?.by).toBe(USER);
  expect(r.board.changeFilers(REPO, 7, r.head)).toEqual([]);
});

test("the one notice names the reviewer, the implementer, the refused host and the retry (#2693 AC6)", async () => {
  const r = await rig({ host: "codex" }), id = r.record("claude"); // passes AREV's gate: codex is independent of claude
  expect(gateReport(r.dir, { head: r.head, pr: 7 }).ok).toBe(true);
  await r.file(CHANGE); await r.file(VERIFIER); await r.pass();
  expect(r.jobs).toEqual([]);
  expect(r.verdicts).toEqual([]);
  expect(r.hostReads).toEqual(["7 codex"]);
  expect(r.about(HELD)).toHaveLength(1);
  for (const part of [id.slice(0, 8), "is by codex", "independent of codex, who filed the change", "kimi is in a quota cooldown until 2027-01-07T07:30:00.000Z",
    `ahub task assign ${CHANGE} arev --role reviewer`, "arev host cooldown <host>"]) expect(r.about(HELD)[0]).toContain(part);
});

test("a record AREV refuses for the peer it names holds the change of another peer (#2693 behavior 7)", async () => {
  const r = await rig();
  r.record("claude", "claude"); // claude is independent of codex, and no independent reviewer of the implementer it names
  await r.file(CHANGE);
  expect(r.jobs).toEqual([]);
  expect(r.board.get(CHANGE)).toMatchObject({ state: "in_review", rejections: 0 });
  expect(r.about(HELD)[0]).toContain("whom the record names. codex filed the change");
});

for (const host of ["kimi", "codex"]) test(`an explicit retry starts exactly one run, answered by ${host} (#2693 AC7)`, async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE); await r.file(VERIFIER);
  expect(r.jobs).toHaveLength(1);
  r.state.host = host;
  await r.retry(VERIFIER); await r.pass(); await r.pass();
  expect(r.jobs).toEqual(["codex", "codex"]);
  expect(r.argv.map(args => args.includes("--again"))).toEqual([false, true]);
  expect(r.states(CHANGE, VERIFIER)).toEqual(host === "kimi" ? ["approved", "approved"] : ["in_review", "in_review"]);
  expect(r.about(HELD)).toHaveLength(host === "kimi" ? 1 : 2);
});

test("an independent record with a blocking finding returns the filed task, as before (#2693 AC10)", async () => {
  const r = await rig();
  r.record("codex", "kimi", { finding: "bugs:parser" });
  await r.file(CHANGE);
  expect(r.jobs).toEqual([]);
  expect(r.verdicts).toEqual([[CHANGE, "changes_requested"]]);
  expect(r.board.get(CHANGE)).toMatchObject({ rejections: 1 });
});

for (const [policy, state] of [["", "in_review"], ["allow", "approved"]] as const)
  test(`a declared same-family review of a single PR task is ${state} under policy "${policy}" (#2693 behavior 2, 3)`, async () => {
    const r = await rig({ policy });
    r.record("codex", "codex", { sameFamilyFallback: true });
    await r.file(CHANGE); await r.pass();
    expect(r.jobs).toEqual([]);
    expect(r.board.get(CHANGE)).toMatchObject({ state, rejections: 0 });
  });

test("the notice names the task filed at this head before another unfiled one (#2693 AC4)", async () => {
  const r = await rig();
  r.card("implement", "local");
  r.step(CHANGE, "done", { state: "in_review", refs: { commit: r.head } }); // filed before the fact existed
  await r.pass();
  expect(r.about(UNKNOWN)[0]).toContain(`task #${CHANGE} was filed without naming the full commit`);
});

test("a dependent reviewer instance is held and retried like its peer id (#2693 behavior 5)", async () => {
  const r = await rig({ host: "codex-2" });
  await r.file(CHANGE);
  expect(r.about("is by codex-2")).toHaveLength(1);
  r.state.host = "kimi";
  await r.retry(CHANGE);
  expect(r.states(CHANGE)).toEqual(["approved"]);
});

test("a launch without an available host and the record from before it leave the retry unused (#2693 AC8)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE);
  r.state.run = async () => ({ code: 1, stderr: "No selected reviewer executable is available" });
  await r.retry(CHANGE); await r.pass();
  expect(r.jobs).toHaveLength(3); // the retry is still owed, so each pass tries to start it
  r.state.run = undefined; r.state.host = "kimi";
  await r.pass();
  expect(r.states(CHANGE)).toEqual(["approved"]);
});

test("a retry that fails is used up, and the old record is not its result (#2693 AC8)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE);
  r.state.run = async () => ({ code: 1, stderr: "the reviewer failed" });
  await r.retry(CHANGE); await r.pass(); await r.pass();
  expect(r.jobs).toHaveLength(2);
  expect(r.about("the reviewer failed")).toHaveLength(1);
  await r.retry(CHANGE); // a new request is possible
  expect(r.jobs).toHaveLength(3);
});

test("a retry whose card is cancelled during the run still counts for the PR head (#2693 AC7)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE); await r.file(VERIFIER);
  r.state.run = async () => { r.step(VERIFIER, "withdrawn", { state: "cancelled" }); return { code: 1, stderr: "the reviewer failed" }; };
  await r.retry(VERIFIER); await r.pass(); await r.pass();
  expect(r.jobs).toHaveLength(2);
});

test("two cards of one head cannot both ask for a retry, in flight or still owed (#2693 AC7)", async () => {
  const r = await rig({ host: "codex" }), retries = (id: number) => r.board.get(id)!.history.filter(entry => entry.event === "arev retry").length;
  await r.file(CHANGE); await r.file(VERIFIER);
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  r.state.run = async () => { await gate; return { code: 1, stderr: "No selected reviewer executable is available" }; };
  await r.tasks.assignTo(CHANGE, "arev", USER, true, "reviewer");
  await expect(r.retry(VERIFIER)).rejects.toThrow("an AREV run is in flight");
  open(); await r.settle();
  await expect(r.retry(VERIFIER)).rejects.toThrow("already requested for PR #7");
  await expect(r.retry(CHANGE)).rejects.toThrow("already requested for PR #7");
  expect([retries(CHANGE), retries(VERIFIER)]).toEqual([1, 0]);
});

test("a checkout of another repository gets no run, no retry and no verdict (#2693)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE);
  r.git("remote", "set-url", "origin", "https://github.com/example/fork.git");
  await expect(r.retry(CHANGE)).rejects.toThrow("is not example/repo");
  r.record("codex", "kimi");
  await r.pass(); await r.pass();
  expect(r.jobs).toHaveLength(1);
  expect(r.states(CHANGE)).toEqual(["in_review"]);
  expect(r.about("is not example/repo")).toHaveLength(1);
  r.git("remote", "set-url", "origin", "https://github.com/example/repo.git");
  r.record("codex", "kimi"); // the ledger belongs to origin, so the fork's record does not count here
  await r.pass();
  expect(r.states(CHANGE)).toEqual(["approved"]);
});

for (const [order, urls] of [["the fork first", ["fork", "repo"]], ["the fork last", ["repo", "fork"]]] as const)
  test(`with two origin URLs the repository AREV uses decides, ${order} (#2693)`, async () => {
    const r = await rig({ host: "codex" });
    r.git("remote", "set-url", "origin", `https://github.com/example/${urls[0]}.git`);
    r.git("remote", "set-url", "--add", "origin", `https://github.com/example/${urls[1]}.git`);
    const ours = reviewProjectId(r.dir) === "github.com/example/repo";
    expect(ours).toBe(urls[0] === "repo");
    r.record("claude", "codex"); // dependent on codex, in the ledger AREV uses
    await r.file(CHANGE);
    expect(r.about(ours ? HELD : "is not example/repo")).toHaveLength(1);
    if (ours) { r.state.host = "kimi"; await r.retry(CHANGE); expect(r.states(CHANGE)).toEqual(["approved"]); }
    else await expect(r.retry(CHANGE)).rejects.toThrow("is not example/repo");
    expect(r.jobs).toHaveLength(ours ? 1 : 0);
    expect(arevApproval(r.dir, REPO, r.head, 7, r.base)).toBe(ours);
  });

for (const held of [false, true]) test(`a card left at the head reports the stop when the card that ran was cancelled, ${held ? "after a retry" : "without a record"} (#2693)`, async () => {
  const r = await rig({ host: "codex" });
  r.state.run = async () => ({ code: 1, stderr: "the first failure" });
  if (held) r.record("claude");
  await r.file(CHANGE);
  await r.tasks.done("claude", VERIFIER, "v1", { commit: r.head });
  r.state.run = async () => { r.step(VERIFIER, "withdrawn", { state: "cancelled" }); return { code: 1, stderr: "the last failure" }; };
  if (held) await r.retry(VERIFIER); else { r.reviewer().request(r.board.get(VERIFIER)!); await r.settle(); }
  expect(r.about("the last failure")).toHaveLength(0);
  const runs = r.jobs.length;
  await r.pass(); await r.pass();
  expect(r.jobs).toHaveLength(runs);
  expect(r.about("the last failure")).toHaveLength(1);
  expect(r.about("the last failure")[0]).toContain(`ahub task assign ${CHANGE} arev --role reviewer`);
  // The step the notice names works: exactly one more run, whose record settles the card that is left.
  r.state.run = undefined; r.state.host = "kimi";
  await r.retry(CHANGE); await r.pass();
  expect(r.jobs).toHaveLength(runs + 1);
  expect(r.states(CHANGE)).toEqual(["approved"]);
});

test("a run requested on the verifier answers running while the change card's run has the head (#2693)", async () => {
  let finish!: () => void, begun!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { begun = resolve; });
  const r = await rig(), pins = { head: r.head, base: r.base };
  await r.file(VERIFIER); // its own pass ends on the unknown implementer
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  r.state.run = async () => { begun(); await gate; r.record("codex"); return { code: 0, stderr: "" }; };
  r.reviewer().request(r.board.get(CHANGE)!); await started;
  expect(await r.command({ op: "run", id: VERIFIER, ...pins })).toMatchObject({ status: "running" });
  r.reviewer().request(r.board.get(VERIFIER)!); // a second card waits while the first finishes
  finish(); await r.settle(); await r.pass();
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
  expect(r.reviewer()["running"].size).toBe(0);
});

test("the run command's answer: a run of the head first, then the record, then a failed attempt (#2693)", async () => {
  const held = (r: Awaited<ReturnType<typeof rig>>) => r.record("claude"), good = (r: Awaited<ReturnType<typeof rig>>) => r.record("codex", "kimi");
  for (const [name, record, idle] of [["no record", undefined, "attempted"], ["a held record", held, "held"], ["a record that counts", good, "recorded"]] as const) {
    const r = await rig({ host: "codex" }), pins = { head: r.head, base: r.base };
    const answers = async () => Promise.all([CHANGE, VERIFIER].map(async id => (await r.command({ op: "run", id, ...pins })).status));
    for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
    r.state.run = async () => ({ code: 1, stderr: "the reviewer failed" });
    if (name === "no record") { r.reviewer().request(r.board.get(CHANGE)!); await r.settle(); }
    record?.(r);
    expect([name, await answers()]).toEqual([name, [idle, idle]]);
    if (name === "a record that counts") continue; // it is applied, so no run starts beside it
    let finish!: () => void, begun!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; }), started = new Promise<void>(resolve => { begun = resolve; });
    r.state.run = async () => { begun(); await gate; good(r); return { code: 0, stderr: "" }; };
    const run = name === "a held record" ? r.retry(CHANGE) : void r.reviewer().request(r.board.get(CHANGE)!);
    await started;
    expect([name, await answers()]).toEqual([name, ["running", "running"]]);
    for (const id of [CHANGE, VERIFIER]) await expect(r.retry(id)).rejects.toThrow("an AREV run is in flight");
    finish(); await run; await r.settle(); await r.pass();
    expect([name, r.states(CHANGE, VERIFIER)]).toEqual([name, ["approved", "approved"]]);
  }
});

for (const read of ["headOf", "baseOf"] as const) test(`a record that lands during a failing PR read is applied in the same pass, ${read} (#2693 behavior 10)`, async () => {
  const r = await rig();
  r.reviewer()["d"][read] = async () => { r.record("codex"); return undefined; };
  await r.file(CHANGE);
  expect(r.jobs).toEqual([]);
  expect(r.states(CHANGE)).toEqual(["approved"]);
  expect(r.about("unreadable").concat(r.about("could not be read"))).toEqual([]);
});

test("a retry from a fork's checkout names the fork, not its round decision (#2693)", async () => {
  const r = await rig({ host: "codex", stopAfter: 1 });
  await r.file(CHANGE);
  const earlier = ["one", "two"].map(name => r.git("commit-tree", `${r.head}^{tree}`, "-p", r.base, "-m", name));
  const latch = () => { for (const at of [...earlier, r.head]) r.record("codex", "kimi", { finding: `bugs:at-${at.slice(0, 8)}`, at }); };
  r.git("remote", "set-url", "origin", "https://github.com/example/fork.git");
  latch();
  await expect(r.retry(CHANGE)).rejects.toThrow("is not example/repo");
  r.git("remote", "set-url", "origin", "https://github.com/example/repo.git");
  latch();
  await expect(r.retry(CHANGE)).rejects.toThrow("rounds stop latched"); // the control: the same stop in the right repository
});

test("the PR head and base are read from AREV's repository, whatever global Git config rewrites (#2693)", async () => {
  const r = await rig(), file = join(reviewScratch(cleanups)("ahub-impl-git-"), "config"), saved = process.env.GIT_CONFIG_GLOBAL, asked: string[][] = [];
  writeFileSync(file, '[url "https://github.com/example/fork"]\n\tinsteadOf = https://github.com/example/repo\n');
  process.env.GIT_CONFIG_GLOBAL = file;
  try {
    for (const field of ["headRefOid", "baseRefOid"] as const)
      expect(await prCommit(r.dir, 7, field, undefined, async args => { asked.push(args); return { code: 0, stdout: JSON.stringify({ [field]: r.head }) }; })).toBe(r.head);
  } finally { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; }
  expect(asked).toEqual(["headRefOid", "baseRefOid"].map(field => ["pr", "view", "7", "--repo", "example/repo", "--json", field]));
});

test("a change filed at an older head is asked to file this one, without another push, and that works (#2693 AC4)", async () => {
  const r = await rig(), older = "a".repeat(40);
  await r.tasks.done("codex", CHANGE, "v1", { commit: older });
  r.step(CHANGE, "lifecycle", { sdlc: { ...r.board.get(CHANGE)!.sdlc, localHead: r.head } }); // the new push is recorded, not filed
  await r.file(VERIFIER);
  expect(r.about(UNKNOWN)[0]).toContain(`task #${CHANGE} is filed at ${older}, not at this head. File task #${CHANGE} again with hub_task_done and the full commit ${r.head}`);
  await r.file(CHANGE); await r.pass();
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
});

test("a restart forgets a retry that no host took; the head is held again and a new request works (#2693)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE);
  r.state.run = async () => ({ code: 1, stderr: "No selected reviewer executable is available" });
  await r.retry(CHANGE);
  r.state.run = undefined; r.state.host = "kimi"; r.restart();
  const jobs = r.jobs.length;
  await r.pass();
  expect(r.jobs).toHaveLength(jobs);
  expect(r.about(HELD)).toHaveLength(2);
  await r.retry(CHANGE);
  expect(r.states(CHANGE)).toEqual(["approved"]);
});

test("a card that waited for the slot applies a sibling's record before any PR read (#2693 behavior 10)", async () => {
  let open!: () => void, asked!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; }), waiting = new Promise<void>(resolve => { asked = resolve; });
  const r = await rig({ slot: async () => { asked(); await gate; return () => {}; } });
  r.reviewer()["d"].headOf = () => undefined; // the PR cannot be read
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  r.reviewer().request(r.board.get(CHANGE)!); await waiting;
  r.record("codex");
  open(); await r.settle();
  expect(r.jobs).toEqual([]);
  expect(r.states(CHANGE)).toEqual(["approved"]);
});

test("a filing that names only a branch is explained once, and the step it names works (#2693 AC4)", async () => {
  const r = await rig();
  await r.file(CHANGE, { branch: "work" }); await r.pass(); await r.pass();
  expect(r.jobs).toEqual([]);
  expect(r.about("its filing names no full commit")).toHaveLength(1);
  await r.file(CHANGE);
  expect(r.jobs).toEqual(["codex"]);
});

test("a change filed with a branch only is asked for the current head, not for a push, and that works (#2703 AC2)", async () => {
  const r = await rig();
  await r.file(CHANGE, { branch: "work" }); await r.file(VERIFIER); await r.pass();
  expect(r.jobs).toEqual([]);
  const told = r.about(UNKNOWN);
  expect(told).toHaveLength(1);
  expect(told[0]).toContain(`File task #${CHANGE} again with hub_task_done and the full commit ${r.head} in refs.commit`);
  expect(r.notices.filter(line => line.includes(UNKNOWN) && /push a new commit/i.test(line))).toEqual([]);
  await r.file(CHANGE); await r.pass();
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
});

for (const check of [false, true]) test(`a head that only hub_sdlc_record names does not block the filing the notice asks for, completion check ${check} (#2703 AC2)`, async () => {
  const r = await rig({ check });
  await r.tasks.recordSdlc("codex", CHANGE, { localHead: r.head, localResult: "passed" });
  await r.file(CHANGE, { branch: "work" }); await r.file(VERIFIER); await r.pass();
  expect(r.about(UNKNOWN)[0]).toContain(`File task #${CHANGE} again with hub_task_done and the full commit ${r.head} in refs.commit`);
  await r.file(CHANGE); await r.pass();
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
});

test("a change filed with a branch only whose head was already reviewed is asked for a new commit (#2703 AC3)", async () => {
  const r = await rig();
  r.step(CHANGE, "done", { state: "in_review", refs: { branch: "work" }, sdlc: { repo: REPO, pr: 7, reviewedHead: r.head } });
  await r.file(VERIFIER); await r.pass();
  expect(r.about(UNKNOWN)[0]).toContain(`Push a new commit and file task #${CHANGE}`);
  await expect(r.tasks.done("codex", CHANGE, "v1", { commit: r.head })).rejects.toThrow("re-file requires a different full head SHA");
});

test("a change held at this head without a filing fact is still asked for a new commit (#2703 AC3)", async () => {
  const r = await rig();
  r.step(CHANGE, "done", { state: "in_review", refs: { commit: r.head, branch: "work" } });
  await r.pass();
  expect(r.jobs).toEqual([]);
  expect(r.about(UNKNOWN)).toHaveLength(1);
  expect(r.about(UNKNOWN)[0]).toContain(`Push a new commit and file task #${CHANGE}`);
});

for (const [name, implementer, reviewer, status] of [["a record that counts", "codex", "kimi", "recorded"], ["a dependent record", "codex", "codex", "held"]] as const)
  for (const at of ["slot", "headOf", "baseOf"] as const) test(`a requested run answers from ${name} that lands before a failed PR read, ${at} (#2703 AC4)`, async () => {
    let land = () => {};
    const r = await rig({ slot: async () => { if (at === "slot") land(); return () => {}; } });
    land = () => { r.record(implementer, reviewer); };
    await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
    r.reviewer()["d"][at === "slot" ? "headOf" : at] = async () => { if (at !== "slot") land(); return undefined; };
    expect(await r.command({ op: "run", id: CHANGE, head: r.head, base: r.base })).toMatchObject({ status });
    expect(r.jobs).toEqual([]);
    expect(r.about("unreadable").concat(r.about("could not be read"))).toEqual([]);
  });

test("a requested run still reports a failed PR read when no record landed (#2703 AC4)", async () => {
  const r = await rig();
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  r.reviewer()["d"].headOf = async () => undefined;
  await expect(r.command({ op: "run", id: CHANGE, head: r.head, base: r.base })).rejects.toThrow("AREV did not start");
  expect(r.about("unreadable")).toHaveLength(1);
});

test("a run that fails after its dependent record was told reports the kept output once (#2703 AC5)", async () => {
  const r = await rig({ host: "codex" });
  r.reviewer()["d"].failedRoot = () => reviewScratch(cleanups)("ahub-impl-failed-");
  let finish!: () => void, recorded!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; }), landed = new Promise<void>(resolve => { recorded = resolve; });
  r.state.run = async job => {
    const out = job.argv[job.argv.indexOf("--out") + 1]!;
    mkdirSync(out, { recursive: true }); writeFileSync(join(out, "transcript.txt"), "x");
    r.record("codex"); recorded(); await gate;
    return { code: 1, stderr: "cleanup failed" };
  };
  for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
  r.reviewer().request(r.board.get(CHANGE)!); await landed;
  r.reviewer().request(r.board.get(VERIFIER)!);
  for (let i = 0; i < 200 && !r.about(HELD).length; i++) await Bun.sleep(10);
  expect(r.about(HELD)).toHaveLength(1);
  expect(r.about("Inspect the failed run at ")).toEqual([]);
  finish(); await r.settle(); await r.pass();
  expect(r.about(HELD)).toHaveLength(1);
  expect(r.about("Inspect the failed run at ")).toHaveLength(1);
  expect(r.jobs).toHaveLength(1);
});

for (const told of [true, false]) test(`a requested run whose last PR read fails still reports the kept output once, hold told ${told} (#2703 AC5)`, async () => {
  const r = await rig({ host: "codex" });
  r.reviewer()["d"].failedRoot = () => reviewScratch(cleanups)("ahub-impl-failed-");
  const live = r.reviewer()["d"].gh!;
  for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
  r.state.run = async job => {
    const out = job.argv[job.argv.indexOf("--out") + 1]!;
    mkdirSync(out, { recursive: true }); writeFileSync(join(out, "transcript.txt"), "x");
    r.record("codex");
    if (told) { r.reviewer().request(r.board.get(VERIFIER)!); for (let i = 0; i < 200 && !r.about(HELD).length; i++) await Bun.sleep(10); }
    r.reviewer()["d"].gh = async () => ({ code: 1, stdout: "" });
    return { code: 1, stderr: "cleanup failed" };
  };
  expect(await r.command({ op: "run", id: CHANGE, head: r.head, base: r.base })).toMatchObject({ status: "started" });
  await r.settle();
  r.reviewer()["d"].gh = live;
  await r.pass(); await r.pass();
  expect(r.about("Inspect the failed run at ")).toHaveLength(1);
  expect(r.about(HELD)).toHaveLength(1);
  expect(r.jobs).toHaveLength(1);
});

test("a second change filer does not hide where a failed run's output is (#2703 AC5)", async () => {
  const r = await rig({ host: "codex" });
  r.reviewer()["d"].failedRoot = () => reviewScratch(cleanups)("ahub-impl-failed-");
  const second = r.card("implement", "local");
  for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
  r.state.run = async job => {
    const out = job.argv[job.argv.indexOf("--out") + 1]!;
    mkdirSync(out, { recursive: true }); writeFileSync(join(out, "transcript.txt"), "x");
    r.record("codex");
    await r.tasks.done("local", second, "v1", { commit: r.head });
    return { code: 1, stderr: "cleanup failed" };
  };
  r.reviewer().request(r.board.get(CHANGE)!); await r.settle(); await r.pass();
  expect(r.about("Inspect the failed run at ")).toHaveLength(1);
});

test("an approved card still holds the head its receipt names, also with a short commit (#2703)", () => {
  const head = "a".repeat(40), card = (state: string, commit?: string) => ({ state, refs: { commit }, history: [], sdlc: { localHead: head } }) as unknown as Task;
  expect([heldHead(card("approved")), heldHead(card("approved", "abc1234")), heldHead(card("in_review")), heldHead(card("in_review", "abc1234"))]).toEqual([head, head, undefined, undefined]);
});

test("a retry with another dependent result holds both cards again, and the next independent one serves both (#2703 AC7)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(CHANGE); await r.file(VERIFIER);
  await r.retry(VERIFIER); await r.pass(); await r.pass();
  expect(r.jobs).toHaveLength(2);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["in_review", "in_review"]);
  expect(r.about(HELD)).toHaveLength(2);
  r.state.host = "kimi";
  await r.retry(CHANGE); await r.pass();
  expect(r.jobs).toHaveLength(3);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
  expect(r.about(HELD)).toHaveLength(2);
});

test("the hold notice keeps a retained run and a latched round decision (#2693 AC6)", async () => {
  const { heldNotice } = await import("../src/hub/arev-implementer.ts");
  const r = await rig({ host: "codex" }), id = r.record("claude"), event = readLedger(r.dir).findLast(row => row.type === "record")! as never as { record: Parameters<typeof heldNotice>[2]["record"] };
  const notice = (next?: string) => heldNotice(r.board.get(CHANGE)!, r.head, { id, record: event.record }, { cause: "dependent", of: "codex" }, "codex", "", next);
  expect(notice()).not.toContain("rounds stop");
  expect(notice("The person decides.")).toContain("refused until a person decides it. The person decides. After that, to start exactly one more run");
  const fresh = await rig({ host: "codex" });
  fresh.state.run = async job => { const out = job.argv[job.argv.indexOf("--out") + 1]!; mkdirSync(out, { recursive: true }); writeFileSync(join(out, "transcript.txt"), "x"); fresh.record("codex"); return { code: 1, stderr: "cleanup failed" }; };
  fresh.reviewer()["d"].failedRoot = () => reviewScratch(cleanups)("ahub-impl-failed-");
  await fresh.file(CHANGE);
  expect(fresh.about(HELD)).toHaveLength(1);
  expect(fresh.about(HELD)[0]).toContain("Inspect the failed run at ");
});

test("a retry is refused without an implementer, and for a record that counts (#2693)", async () => {
  const r = await rig();
  await r.file(VERIFIER);
  await expect(r.retry(VERIFIER)).rejects.toThrow("its implementer is unknown");
  expect(r.board.get(VERIFIER)!.history.some(entry => entry.event === "arev retry")).toBe(false);
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  r.record("codex");
  await expect(r.retry(VERIFIER)).rejects.toThrow("exists for");
  expect(r.jobs).toEqual([]);
});

test("a manual record without an implementer changes no card, and show and gate return it with the cause (#2693 AC9)", async () => {
  const r = await rig(), id = r.record(undefined, "kimi", { finding: "bugs:parser" });
  await r.file(CHANGE); await r.file(VERIFIER); await r.pass();
  expect(r.jobs).toEqual([]);
  for (const card of [CHANGE, VERIFIER]) {
    expect(r.board.get(card)).toMatchObject({ state: "in_review", rejections: 0 });
    for (const op of ["show", "gate"] as const) expect(await r.command({ op, id: card })).toMatchObject({ record: id, gate: "open", causes: expect.arrayContaining(["the record names no implementer"]) });
  }
  expect(r.about(HELD)).toHaveLength(1);
  expect(r.about(HELD)[0]).toContain("reviewer.implementer is missing");
});

test("resolve works on a record without an implementer, and a stale range does not (#2693 behavior 9)", async () => {
  const r = await rig(), record = r.record(undefined, "kimi", { finding: "bugs:parser" });
  await r.file(CHANGE); await r.file(VERIFIER);
  const resolve = (base: string, revision = conductorSnapshot(r.dir).revision) => {
    const input = { id: CHANGE, op: "resolve" as const, head: r.head, base, record, revision, pr: 7, finding: "bugs:parser", as: "accepted" as const, rationale: "Known limit" };
    return instructedExecution.run({ current: () => {}, receipt: "fixture", taskId: CHANGE, active: true, peer: "claude",
      taskOperation: { op: "arev", input, taskId: CHANGE, revision: r.board.get(CHANGE)!.history.length, board: r.board } } as never, () => r.command(input));
  };
  await expect(resolve("d".repeat(40))).rejects.toThrow();
  await expect(resolve(r.base, "e".repeat(64))).rejects.toThrow();
  expect(await resolve(r.base)).toMatchObject({ status: "applied", record });
});

test("the commands answer for the filed implementer on either card (#2693 behavior 1)", async () => {
  const r = await rig({ host: "codex" });
  await r.file(VERIFIER);
  const pins = { head: r.head, base: r.base };
  await expect(r.command({ op: "run", id: VERIFIER, ...pins })).rejects.toThrow("its implementer is unknown");
  const id = r.record("claude");
  expect(await r.command({ op: "gate", id: VERIFIER })).toMatchObject({ record: id, gate: "open", causes: ["no filing names the one implementer of this head"] });
  await r.file(CHANGE);
  for (const card of [CHANGE, VERIFIER]) {
    expect(await r.command({ op: "gate", id: card })).toMatchObject({ gate: "open", causes: ["the reviewer is not independent of the implementer"] });
    expect(await r.command({ op: "run", id: card, ...pins })).toMatchObject({ status: "held" });
    await expect(r.command({ op: "record", id: card, ...pins, record: id })).rejects.toThrow(HELD);
  }
  const good = r.record("codex", "kimi");
  expect(await r.command({ op: "record", id: VERIFIER, ...pins, record: good })).toMatchObject({ status: "approved" });
  expect(r.jobs).toEqual([]);
});

test("a requested run passes the filed implementer from the verifier card (#2693 behavior 1)", async () => {
  const r = await rig();
  for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
  expect(await r.command({ op: "run", id: VERIFIER, head: r.head, base: r.base })).toMatchObject({ status: "started" });
  await r.settle();
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(VERIFIER)).toEqual(["approved"]);
});

/** One slot at a time, as the repository lock gives it. */
function queue(): NonNullable<ArevReviewDeps["slot"]> {
  let last: Promise<unknown> = Promise.resolve();
  return async () => { const before = last; let free!: () => void; last = new Promise<void>(resolve => { free = resolve; }); await before; return free; };
}

test("two cards that wait for the slot together pay for one run (#2693 behavior 10)", async () => {
  const r = await rig({ slot: queue() });
  for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
  await r.pass();
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(CHANGE, VERIFIER)).toEqual(["approved", "approved"]);
});

test("two cards share the two attempts of their head, and one retry starts one run (#2693 behavior 6, 10)", async () => {
  const r = await rig({ slot: queue() });
  r.state.run = async () => ({ code: 1, stderr: "the reviewer failed" });
  for (const id of [CHANGE, VERIFIER]) await r.tasks.done(r.board.get(id)!.owner!, id, "v1", { commit: r.head });
  for (let i = 0; i < 5; i++) await r.pass();
  expect(r.jobs).toHaveLength(2);
  await r.retry(VERIFIER); await r.pass(); await r.pass();
  expect(r.jobs).toHaveLength(3);
});

test("a change filed while the run waits for the slot stops that run (#2693 behavior 10)", async () => {
  let open!: () => void, asked!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; }), waiting = new Promise<void>(resolve => { asked = resolve; });
  const r = await rig({ slot: async () => { asked(); await gate; return () => {}; } }), second = r.card("implement", "local");
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  r.reviewer().request(r.board.get(CHANGE)!); await waiting;
  await r.tasks.done("local", second, "v1", { commit: r.head });
  open(); await r.settle();
  expect(r.jobs).toEqual([]);
});

test("a change filed while the verdict is being written leaves it unwritten (#2693 behavior 10)", async () => {
  const r = await rig(), second = r.card("implement", "local");
  r.step(second, "linked", { refs: { commit: r.head } });
  r.state.onApply = () => { r.board.update(second, "local", "done", { state: "in_review" }, undefined, { filing: { repo: REPO, pr: 7, head: r.head, by: "local", kind: "change" } }); };
  await r.file(CHANGE);
  expect(r.jobs).toEqual(["codex"]);
  expect(r.states(CHANGE)).toEqual(["in_review"]);
});

test("a single task and a task without a PR are reviewed as before (#2693 AC10)", async () => {
  const r = await rig();
  await r.file(CHANGE);
  expect(r.argv[0]!.slice(1, 5)).toEqual(["run", "--pr", "7", "--implementer"]);
  expect(r.states(CHANGE)).toEqual(["approved"]);
  const plain = r.card("implement", "local", { sdlc: undefined });
  r.state.run = async () => ({ code: 1, stderr: "the reviewer failed" });
  await r.file(plain, { commit: r.head, branch: "work" });
  await r.pass(); await r.pass();
  expect(r.jobs).toEqual(["codex", "local", "local"]);
  expect(r.argv[1]).not.toContain("--pr");
});

// The rule is AREV's own. Each row is judged twice: by the real gate for a record that names codex, and by the hub for one that names another peer.
for (const policy of ["", "allow"]) test(`the hub and arev gate agree on a reviewer's independence with policy "${policy}" (#2693 behavior 2)`, async () => {
  const r = await rig({ policy });
  const { recordHold } = await import("../src/hub/arev-implementer.ts");
  const newest = () => readLedger(r.dir).findLast(event => event.type === "record")! as { record: Parameters<typeof recordHold>[1] };
  const seen: string[] = [];
  for (const [id, more] of [["kimi", {}], ["codex", {}], ["codex-2", {}], ["gpt5", {}], ["someone", {}], ["someone", { modelFamily: "gpt" }],
    ["someone", { modelFamily: "kimi" }], ["codex", { sameFamilyFallback: true }], ["kimi", { sameFamilyFallback: true }]] as const) {
    const row = `${id} ${JSON.stringify(more)}`;
    r.record("codex", id, more);
    const real = gateReport(r.dir, { head: r.head, pr: 7 }).ok;
    expect([row, recordHold(r.dir, newest().record, "codex") === undefined]).toEqual([row, real]);
    r.record("local", id, more);
    const named = gateReport(r.dir, { head: r.head, pr: 7 }).ok;
    expect([row, recordHold(r.dir, newest().record, "codex") === undefined]).toEqual([row, real && named]);
    if (real) seen.push(row);
  }
  expect(seen).toHaveLength(policy ? 5 : 2);
});

test("an approved record replaces the GitHub review only when it is independent of every filer (#2693 behavior 2)", async () => {
  const r = await rig();
  r.record("claude", "codex");
  expect(arevApproval(r.dir, REPO, r.head, 7, r.base)).toBe(true);
  expect(arevApproval(r.dir, REPO, r.head, 7, r.base, ["codex"])).toBe(false);
  expect(arevApproval(r.dir, REPO, r.head, 7, r.base, ["local", "codex"])).toBe(false);
  expect(arevApproval(r.dir, REPO, r.head, 7, r.base, ["local"])).toBe(true);
  const approved = () => r.tasks["arevApproved"](r.board.get(VERIFIER)!, sdlcConfig({ mode: "enforce", github_review: "arev" }),
    { repo: REPO, pr: 7, reviewedHead: r.head } as never, { head: r.head, baseHead: r.base, reviewAbsent: true } as never);
  expect(approved()).toBe(true); // nothing filed yet: as before, so a hub_review verdict is not locked out
  await r.tasks.done("codex", CHANGE, "v1", { commit: r.head });
  expect(approved()).toBe(false);
});

test("the host line keeps only known words, and the real reader runs arev host (#2693 AC6)", async () => {
  const { hostLine, readHosts } = await import("../src/hub/arev-implementer.ts");
  expect(hostLine("not json", 7, "codex")).toContain("arev host --pr 7 --implementer codex");
  const line = hostLine(JSON.stringify({ host: "claude; rm", considered: [{ host: "kimi", skipped: "unavailable" }, { host: "gpt", skipped: "cooldown" }, { host: "<x>", skipped: "cooldown" }, null] }), 7, "codex");
  expect(line).toContain("Refused independent hosts: kimi is not installed outside this worktree.");
  expect(line).toContain("The next run would find no host.");
  expect(hostLine(JSON.stringify({ host: "codex", considered: [], preview: { hosts: { codex: { executable: "found" }, claude: { executable: "worktree only" }, kimi: { executable: "found" } } },
    cooldowns: [{ host: "kimi", until: "2027-01-07T07:30:00.000Z" }] }), 7, "codex-2")).toContain("Refused independent hosts: kimi is in a quota cooldown until 2027-01-07T07:30:00.000Z, claude is not installed outside this worktree.");
  const dir = reviewScratch(cleanups)("ahub-impl-host-"), exe = join(dir, "arev");
  writeFileSync(exe, "#!/bin/sh\necho \"$@\"\n"); chmodSync(exe, 0o755);
  expect((await readHosts(exe, "arev", dir, 7, "codex", new AbortController().signal))?.trim()).toBe("host --pr 7 --implementer codex --worktree --json");
  writeFileSync(exe, `#!/bin/sh\necho '{"reason":"blocked","considered":[{"host":"kimi","skipped":"cooldown","until":"2027-01-07T07:30:00.000Z"},{"host":"claude","skipped":"unavailable"}]}'\nexit 1\n`);
  expect(hostLine(await readHosts(exe, "arev", dir, 7, "codex", new AbortController().signal), 7, "codex"))
    .toContain("kimi is in a quota cooldown until 2027-01-07T07:30:00.000Z, claude is not installed outside this worktree. The next run would find no host.");
  expect(await readHosts(join(dir, "missing"), "arev", dir, 7, "codex", new AbortController().signal)).toBeUndefined();
});

test("the daemon gives the reviewer the filing lookup (#2693)", () => {
  const source = readFileSync(new URL("../src/hub/daemon.ts", import.meta.url), "utf8"), at = source.indexOf("new ArevReviewer({");
  expect(source.slice(at, source.indexOf("apply: verdict", at))).toContain("filing: { filers: (...at) => board.changeFilers(...at)");
});
