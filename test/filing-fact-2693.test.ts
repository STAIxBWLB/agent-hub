import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TaskRefs } from "../src/hub/board-types.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import type { FilingFact } from "../src/hub/filing-fact.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { DEFAULT_SPECS_CONFIG } from "../src/hub/specs.ts";
import { Tasks, type TasksDeps } from "../src/hub/tasks.ts";
import { until500TriesAt10Ms } from "./helpers/until.ts";

// #2693 proposal 1: an accepted completion writes one immutable filing fact, and nothing later changes it.
const A = "a".repeat(40), B = "b".repeat(40);
const CHECKS = ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"];
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

/** An attached, idle peer, so a card can be assigned to it. */
class IdlePeer extends BasePeer { async start() { this.setState("idle"); } async stop() {} async deliver() {} }

type Mode = "off" | "advise" | "enforce";
type Overrides = Pick<Partial<TasksDeps>, "check" | "runCheck" | "specsConfig" | "inspectSpecs" | "arevReview" | "piiScreen" | "taskWorktree">;
function rig(mode: Mode, overrides: Overrides = {}, checks = CHECKS) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-filing-fact-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  // The live PR as the fake GitHub serves it: its head and the state of its required checks.
  // `headOnly`: every read but the plain PR head fails, as when GitHub cannot serve the full PR evidence.
  // `onRead`: runs once, while the first read after `skip` others is under way. `found`: the open PR a lookup by commit finds, if any, with `onFind` during it.
  const live = { head: A, ci: "SUCCESS", headOnly: false, onRead: undefined as (() => void) | undefined, skip: 0, found: 0, onFind: undefined as (() => void) | undefined, labels: [] as string[] };
  const gh: SdlcGh = async args => {
    if (live.found && args[1] === "list") live.onFind?.();
    if (live.found && args[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: live.found, headRefOid: live.head, headRefName: args.includes("--head") ? args[args.indexOf("--head") + 1] : "feat/x", state: "OPEN", isDraft: true, isCrossRepository: false, headRepository: { nameWithOwner: "o/r" } }]) };
    if (live.onRead && live.skip-- <= 0) { const during = live.onRead; live.onRead = undefined; during(); }
    if (live.headOnly && !(args[0] === "pr" && args[args.indexOf("--json") + 1] === "headRefOid")) return { code: 1, stdout: "" };
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify({ headRefOid: live.head, state: "OPEN", isDraft: false, statusCheckRollup: [], reviewRequests: [], files: [], changedFiles: 0 }) };
    const page = { hasNextPage: false }, done = live.ci !== "PENDING";
    const issue = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify({ data: { repository: {
      pullRequest: { headRefOid: live.head, state: "OPEN", isDraft: false, reviewThreads: { nodes: [], pageInfo: page }, commits: { nodes: [{ commit: { oid: live.head, tree: { oid: "c".repeat(40) },
        statusCheckRollup: { contexts: { nodes: CHECKS.map(name => ({ name, status: done ? "COMPLETED" : "IN_PROGRESS", conclusion: done ? live.ci : null })), pageInfo: page } } } }] } },
      ...(issue ? { issue: { number: Number(issue.split("=")[1]), labels: { nodes: live.labels.map(name => ({ name })), pageInfo: page } } } : {}),
    } } }) };
  };
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", repository: "o/r", roles: { claude: ["planner"], codex: ["implementer"], jcode: ["implementer"] },
    routing: () => loadRouting(cwd), notify: () => {}, piiScreen: async () => ({ label: "clear", ms: 0 }), ...overrides,
    sdlc: { config: () => sdlcConfig({ mode, required_checks: checks }), gh } });
  for (const name of ["codex", "jcode"]) { const peer = new IdlePeer(name); bus.add(peer); void peer.start(); }
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }), () => board.close(), () => bus.closeJournal());
  return { board, tasks, live, file: join(cwd, "hub.db") };
}
type Rig = ReturnType<typeof rig>;
type Card = { title?: string; class?: "implement" | "test" | "review"; owner?: string | null; reviewer?: string | null; pr?: number | null; head?: null; refs?: TaskRefs; paths?: string[]; signals?: string[] };
function card(r: Rig, options: Card = {}) {
  const proposed = r.board.propose(USER, { title: options.title ?? "finished work", class: options.class ?? "implement", ...(options.signals ? { signals: options.signals } : {}) });
  const pr = options.pr === undefined ? 1 : options.pr;
  return r.board.update(proposed.id, USER, "accepted", {
    owner: options.owner === undefined ? "codex" : options.owner, reviewer: options.reviewer === undefined ? USER : options.reviewer, state: "in_progress",
    refs: options.refs ?? { commit: A }, ...(options.paths ? { plan: { paths: options.paths } } : {}),
    sdlc: { stage: "build", repo: "o/r", issue: 1, ...(pr ? { pr } : {}), ...(pr && options.head !== null ? { head: A, localHead: A, localResult: "passed" as const } : {}) },
  });
}
const facts = (r: Rig, id: number) => r.board.get(id)!.history.flatMap(entry => entry.filing ? [{ event: entry.event, ...entry.filing }] : []);
const fact = (over: Partial<FilingFact> = {}) => ({ event: "done", repo: "o/r", pr: 1, head: A, by: "codex", kind: "change" as const, ...over });
const settled = (r: Rig) => until500TriesAt10Ms(() => r.tasks.checksPending() === 0);
const passing: Overrides = { check: () => "fixture check", runCheck: async () => ({ code: 0, timedOut: false, tail: "passed" }) };

for (const mode of ["off", "advise", "enforce"] as const) test(`an accepted completion records the filed commit, its PR and its filer (${mode}, #2693 AC2)`, async () => {
  const r = rig(mode), task = card(r);
  expect((await r.tasks.done("codex", task.id, "ready", { commit: A })).state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([fact()]);
});

// The card records A, the PR is at A and every gate reads A: only the filing itself does not say so.
for (const mode of ["off", "advise", "enforce"] as const) for (const check of [false, true]) for (const reviewer of [USER, null]) {
  if (mode === "enforce" && !reviewer) continue; // enforce approves nothing unreviewed
  test(`a filing that names no commit writes no fact (${mode}, ${check ? "check" : "no check"}, ${reviewer ? "reviewer" : "no reviewer"}, #2693 AC3)`, async () => {
    const r = rig(mode, check ? passing : {}), task = card(r, { reviewer });
    await r.tasks.done("codex", task.id, "ready");
    await settled(r);
    expect(r.board.get(task.id)?.state).toBe(reviewer ? "in_review" : "approved");
    expect(facts(r, task.id)).toEqual([]);
  });
}

test("a PR the hub finds by branch at the recorded commit gives an unnamed filing no head (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { pr: null, refs: { repo: "o/r" } });
  r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...task.sdlc!, localHead: A, localResult: "passed" } });
  r.live.found = 3;
  await r.tasks.done("codex", task.id, "ready", { branch: "feat/x" });
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 3, localHead: A } });
  expect(facts(r, task.id)).toEqual([]);
});

for (const check of [false, true]) test(`a PR head that moves under a filing leaves the commit it named (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r);
  r.live.onRead = () => { r.live.head = B; r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, head: B } }); };
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review" });
  expect(r.live.onRead).toBeUndefined();
  expect(facts(r, task.id)).toEqual([fact()]);
});

test("a PR head that moves after the completion check leaves the commit the filing named (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", { check: () => "fixture check", runCheck: async () => {
    r.live.onRead = () => { r.live.head = B; r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, head: B } }); };
    return { code: 0, timedOut: false, tail: "passed" };
  } });
  id = card(r).id;
  await r.tasks.done("codex", id, "ready", { commit: A });
  await settled(r);
  expect(r.live.onRead).toBeUndefined();
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { head: B } });
  expect(facts(r, id)).toEqual([fact()]);
});

test("an approval without a reviewer records the commit it named (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { reviewer: null });
  expect((await r.tasks.done("codex", task.id, "ready", { commit: A })).state).toBe("approved");
  expect(facts(r, task.id)).toEqual([fact()]);
});

test("the check path keeps the submitted commit, with the fact on the accepted done only (#2693 AC3)", async () => {
  const r = rig("off", passing), task = card(r, { refs: {} });
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(facts(r, task.id)).toEqual([]);
  await settled(r);
  expect(facts(r, task.id)).toEqual([fact()]);
});

test("the fact survives a reopened board and stays out of the public view (#2693 AC2)", async () => {
  const r = rig("advise"), task = card(r);
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  const reopened = new Board(r.file);
  cleanup.push(() => reopened.close());
  expect(facts({ ...r, board: reopened }, task.id)).toEqual([fact()]);
  expect(JSON.stringify(r.tasks.publicView(r.board.get(task.id)!, true))).not.toContain('"filing"');
});

test("an identity the hub cannot state in full writes no fact (#2693 AC3)", async () => {
  const short = rig("advise"), abbreviated = card(short);
  await short.tasks.done("codex", abbreviated.id, "ready", { commit: A.slice(0, 12) });
  expect(short.board.get(abbreviated.id)?.state).toBe("in_review");
  expect(facts(short, abbreviated.id)).toEqual([]);

  const unlinked = rig("off"), noPr = card(unlinked, { pr: null });
  await unlinked.tasks.done("codex", noPr.id, "ready", { commit: A });
  expect(unlinked.board.get(noPr.id)?.state).toBe("in_review");
  expect(facts(unlinked, noPr.id)).toEqual([]);

  const unnamed = rig("off"), noRepo = card(unnamed);
  unnamed.board.update(noRepo.id, "hub", "lifecycle", { sdlc: { stage: "build", pr: 1 } });
  await unnamed.tasks.done("codex", noRepo.id, "ready", { commit: A });
  expect(unnamed.board.get(noRepo.id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(unnamed, noRepo.id)).toEqual([]);
});

test("a private card never writes a filing fact (#2693)", async () => {
  const r = rig("off"), task = card(r, { signals: ["pii"] });
  await r.tasks.done(USER, task.id, "ready", { commit: A });
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([]);
});

test("the console files for the owner of that moment, and for itself without one (#2693)", async () => {
  const r = rig("off"), owned = card(r), unowned = card(r, { owner: null });
  await r.tasks.done(USER, owned.id, "ready", { commit: A });
  await r.tasks.done(USER, unowned.id, "ready", { commit: A });
  expect(facts(r, owned.id)).toEqual([fact()]);
  expect(facts(r, unowned.id)).toEqual([fact({ by: USER })]);
});

test("only a test card without planned change paths files evidence (#2693)", async () => {
  const r = rig("off"), verifier = card(r, { class: "test" }), writer = card(r, { class: "test", paths: ["test/a.test.ts"] });
  await r.tasks.done("codex", verifier.id, "checked", { commit: A });
  await r.tasks.done("codex", writer.id, "wrote tests", { commit: A });
  expect(facts(r, verifier.id)).toEqual([fact({ kind: "evidence" })]);
  expect(facts(r, writer.id)).toEqual([fact()]);
});

/** Reports the specs as read at `head`, after `during` changed the card in the same inspection. */
const inspecting = (head: string, during: () => void = () => {}): Overrides => ({ specsConfig: () => ({ ...DEFAULT_SPECS_CONFIG, review: "report" }),
  inspectSpecs: async () => { during(); return { head, complete: true, errors: 0, unchanged: [], changed: [] }; } });

/** Links the card to `pr` while the filing is under way. */
const relink = (r: Rig, id: number, pr: number | undefined, repo = "o/r") => { r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, repo, pr } }); };
/** A bug's red-first receipt, which the gate reads after it has verified the PR head with its first two reads. */
const proof = { source: "local" as const, check: "bun test" }, redFirst = { red: { ...proof, head: B, result: "failed" as const }, green: { ...proof, head: A, result: "passed" as const } };

// The PR of a filing is the one its accepted `done` stores, whoever linked it and however often that changed on the way. The PR linked before gets no fact.
for (const check of [false, true]) for (const linked of [1, null]) {
  const title = `${check ? "check" : "no check"}, ${linked ? "after PR 1" : "the first PR"}`;
  test(`a PR linked while the filing is inspected is the one the fact names (${title}, #2693 AC3)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { ...(check ? passing : {}), ...inspecting(A, () => relink(r, id, 2)) });
    id = card(r, { pr: linked, refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
    await r.tasks.done("codex", id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
    expect(facts(r, id)).toEqual([fact({ pr: 2 })]);
  });
  for (const head of [A, B]) test(`a PR linked while the filing's gate reads is the one the fact names (${title}, PR 2 at ${head === A ? "that" : "another"} head, #2693 AC3)`, async () => {
    const r = rig("advise", check ? passing : {}), task = card(r, { pr: linked, refs: { commit: A, repo: "o/r" } });
    // Without a PR the first read is the lookup by commit, so the link lands during that one.
    r.live.onRead = () => { r.live.head = head; relink(r, task.id, 2); };
    await r.tasks.done("codex", task.id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
    expect(facts(r, task.id)).toEqual([fact({ pr: 2 })]);
  });
}

for (const repo of ["o/other", "O/R"]) test(`a card linked to PR 1 of ${repo} while the gate reads has the fact name that repository (#2693 AC3)`, async () => {
  const r = rig("advise"), task = card(r);
  r.live.onRead = () => relink(r, task.id, 1, repo);
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { repo, pr: 1 } });
  expect(facts(r, task.id)).toEqual([fact({ repo })]);
});

for (const check of [false, true]) test(`a PR linked while the approval gate reads is the one the fact names (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r, { class: "review", reviewer: null });
  r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, redFirst } });
  r.live.labels = ["bug"];
  // `done()` gates the filing first, with three reads of its own.
  r.live.skip = 5;
  r.live.onRead = () => relink(r, task.id, 2);
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "approved", sdlc: { pr: 2 } });
  expect(facts(r, task.id)).toEqual([fact({ pr: 2 })]);
});

test("a PR linked while the completion check runs leaves the card uncompleted, without a fact (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", { check: () => "fixture check", runCheck: async () => { relink(r, id, 2); return { code: 0, timedOut: false, tail: "passed" }; } });
  id = card(r).id;
  await r.tasks.done("codex", id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(id)).toMatchObject({ state: "in_progress", sdlc: { pr: 2 } });
  expect(facts(r, id)).toEqual([]);
});

test("a filing whose card was seen with another PR names the PR its link was changed back to (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", inspecting(A, () => relink(r, id, 1)));
  id = card(r, { refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
  r.live.onRead = () => relink(r, id, 2);
  await r.tasks.done("codex", id, "ready", { commit: A });
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, id)).toEqual([fact()]);
});

for (const check of [false, true]) test(`a link changed and changed back within one read keeps the fact (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r);
  r.live.onRead = () => { relink(r, task.id, 2); relink(r, task.id, 1); };
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, task.id)).toEqual([fact()]);
});

test("a link changed and changed back after the completion check keeps the fact (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", { check: () => "fixture check", runCheck: async () => {
    r.live.onRead = () => { relink(r, id, 2); relink(r, id, 1); };
    return { code: 0, timedOut: false, tail: "passed" };
  } });
  id = card(r).id;
  await r.tasks.done("codex", id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, id)).toEqual([fact()]);
});

test("another card's new link and an unrelated write of this card keep the fact of the PR the hub found (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } }), other = card(r, { owner: "jcode" });
  r.live.found = 3;
  r.live.onRead = () => { relink(r, other.id, 2); r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, stage: "test" } }); };
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(r.live.onRead).toBeUndefined();
  expect(facts(r, task.id)).toEqual([fact({ pr: 3 })]);
});

test("a found PR the card does not take, since its repository changed, leaves no fact (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } });
  r.live.found = 3;
  r.live.onRead = () => r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, repo: "o/other" } });
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(r.board.get(task.id)?.sdlc?.pr).toBeUndefined();
  expect(facts(r, task.id)).toEqual([]);
});

for (const during of ["onFind", "onRead"] as const) for (const check of [false, true]) {
  test(`a first PR linked ${during === "onFind" ? "while the hub looks for one" : "right after the hub found it"} is the one the fact names (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
    const r = rig("advise", check ? passing : {}), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } });
    Object.assign(r.live, { found: 3, [during]: () => relink(r, task.id, 3) });
    await r.tasks.done("codex", task.id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 3 } });
    expect(facts(r, task.id)).toEqual([fact({ pr: 3 })]);
  });
}

test("a PR linked between the tool call and the completion is the one the fact names (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r), worktreeHandoff = r.tasks.worktreeHandoff.bind(r.tasks);
  // The dispatcher waits for the handoff before it calls `done()`, which is the first thing that sees the card.
  r.tasks.worktreeHandoff = async (...args) => { const handed = await worktreeHandoff(...args); relink(r, task.id, 2); return handed; };
  await r.tasks.done("codex", task.id, "ready", await r.tasks.worktreeHandoff("codex", task.id, { commit: A }) ?? { commit: A });
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
  expect(facts(r, task.id)).toEqual([fact({ pr: 2 })]);
});

for (const check of [false, true]) {
  test(`a PR found for a card that only had its repository recorded meanwhile keeps the fact (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { ...(check ? passing : {}), piiScreen: async () => { relink(r, id, undefined, "o/sibling"); return { label: "clear", ms: 0 }; } });
    r.tasks.screenOn = () => true;
    id = card(r, { pr: null }).id;
    r.board.update(id, "hub", "lifecycle", { sdlc: { stage: "build", issue: 1 } });
    r.live.found = 3;
    await r.tasks.done("codex", id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { repo: "o/sibling", pr: 3 } });
    expect(facts(r, id)).toEqual([fact({ repo: "o/sibling", pr: 3 })]);
  });

  test(`a PR whose repository the hub completes from the card's issue is a full identity (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
    const r = rig("advise", check ? passing : {}), task = card(r, { title: "finished work #1", refs: { commit: A, repo: "o/r" } });
    r.board.update(task.id, "hub", "lifecycle", { sdlc: { stage: "build", pr: 1, head: A, localHead: A, localResult: "passed" } });
    await r.tasks.done("codex", task.id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { repo: "o/r", pr: 1 } });
    expect(facts(r, task.id)).toEqual([fact()]);
  });
}

test("a PR unlinked and linked again before the hub reads it is the one the fact names (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", { piiScreen: async () => { relink(r, id, undefined); relink(r, id, 1); return { label: "clear", ms: 0 }; } });
  r.tasks.screenOn = () => true; // the screen is the first thing the completion waits for
  id = card(r).id;
  await r.tasks.done("codex", id, "ready", { commit: A });
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, id)).toEqual([fact()]);
});

for (const check of [false, true]) test(`a PR found at the filed commit is the filing's PR when nothing more of it can be read (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } });
  Object.assign(r.live, { found: 3, headOnly: true });
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 3 } });
  expect(facts(r, task.id)).toEqual([fact({ pr: 3 })]);
});

for (const mode of ["off", "advise"] as const) test(`the PR the hub opens for its own branch and writes to the card keeps the fact (${mode}, #2693 AC3)`, async () => {
  const branch = "task/1-codex";
  const r = rig(mode, { taskWorktree: { applies: () => true, available: () => ({ ok: true }), create: () => { throw new Error("unused"); }, describe: () => ({ path: "unused", branch, base: B }),
    commitAndPush: async () => ({ ok: true, commit: A, branch, pushed: true }), remove: () => ({ removed: false, branchDeleted: false }) } });
  for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/o/r.git"]]) expect(hubGitSync(["-C", dirname(r.file), ...args], { encoding: "utf8", timeout: 20_000 }).status).toBe(0);
  const task = card(r, { pr: null, refs: {} });
  r.live.found = 3;
  await r.tasks.done("codex", task.id, "ready", await r.tasks.worktreeHandoff("codex", task.id, undefined));
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 3, localHead: A } });
  expect(facts(r, task.id)).toEqual([fact({ pr: 3 })]);
});

// A card without a reviewer is read again by the approval gate, which then names the first PR it sees.
for (const [path, overrides] of [["no check", {}], ["check", passing], ["AREV", { arevReview: true }]] as const) {
  test(`a first PR read by the completion itself is the one the fact names (${path}, #2693 AC3)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { ...overrides, ...inspecting(A, () => relink(r, id, 2)) });
    id = card(r, { reviewer: null, pr: null, refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
    await r.tasks.done("codex", id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(id)).toMatchObject({ state: path === "AREV" ? "in_review" : "approved", sdlc: { pr: 2 } });
    expect(facts(r, id)).toEqual([fact({ pr: 2 })]);
  });
}

// AC2: every later change of the card leaves the first fact as it was written.
async function filed(mode: Mode, overrides: Overrides = {}, options: Card = {}) {
  const r = rig(mode, overrides), task = card(r, options);
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  const before = JSON.stringify(facts(r, task.id));
  expect(facts(r, task.id)).toHaveLength(1);
  await r.tasks.review(USER, task.id, "changes_requested", "one more change");
  return { r, id: task.id, before };
}

test("planning again, a new owner and another PR leave the filing fact unchanged (#2693 AC2)", async () => {
  const { r, id, before } = await filed("off", {}, { class: "test" });
  r.board.update(id, USER, "plan changed", { plan: { paths: ["src/a.ts"] } });
  await r.tasks.assignTo(id, "jcode");
  r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, pr: 2, head: B } });
  expect(r.board.get(id)).toMatchObject({ owner: "jcode", sdlc: { pr: 2 }, plan: { paths: ["src/a.ts"] } });
  expect(JSON.stringify(facts(r, id))).toBe(before);
  expect(facts(r, id)).toEqual([fact({ kind: "evidence" })]);
});

test("a refused completion writes no fact and leaves the earlier one (#2693 AC2)", async () => {
  const { r, id, before } = await filed("enforce");
  r.board.update(id, "codex", "accepted", { state: "in_progress" });
  r.live.head = B; r.live.ci = "PENDING";
  await expect(r.tasks.done("codex", id, "ready again", { commit: B })).rejects.toThrow("SDLC review blocked");
  expect(JSON.stringify(facts(r, id))).toBe(before);
});

test("a completion whose check fails writes no fact and leaves the earlier one (#2693 AC2)", async () => {
  let code = 0;
  const { r, id, before } = await filed("off", { check: () => "fixture check", runCheck: async () => ({ code, timedOut: false, tail: "" }) });
  code = 1;
  await r.tasks.done("codex", id, "ready again", { commit: B });
  await settled(r);
  const after = r.board.get(id)!;
  expect(after).toMatchObject({ state: "in_progress", refs: { commit: B } });
  expect(after.history.map(entry => entry.event)).toContain("check failed");
  expect(JSON.stringify(facts(r, id))).toBe(before);
});

test("the next accepted completion adds its own fact beside the first (#2693 AC2)", async () => {
  const { r, id } = await filed("off");
  await r.tasks.assignTo(id, "jcode");
  await r.tasks.done("jcode", id, "ready again", { commit: B });
  expect(facts(r, id)).toEqual([fact(), fact({ head: B, by: "jcode" })]);
});

for (const check of [false, true]) for (const refs of [{ commit: A }, undefined]) {
  test(`filing the reviewed head again records it only when the filing names it (${check ? "check" : "no check"}, ${refs ? "named" : "unnamed"}, #2693 AC3)`, async () => {
    const { r, id } = await filed("advise", check ? passing : {});
    await r.tasks.done("codex", id, "answered the review", refs);
    await settled(r);
    expect(r.board.get(id)?.state).toBe("in_review");
    expect(facts(r, id)).toEqual(refs ? [fact(), fact()] : [fact()]);
  });
}

for (const check of [false, true]) test(`a PR linked while the reviewed head is filed again is the one the second fact names (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const { r, id } = await filed("advise", { ...(check ? passing : {}), arevReview: true });
  // Without an assigned reviewer no admission reads the card again after the head was verified.
  r.board.update(id, "hub", "reviewer released", { reviewer: null, sdlc: { ...r.board.get(id)!.sdlc!, redFirst } });
  r.live.labels = ["bug"];
  r.live.skip = 2;
  r.live.onRead = () => relink(r, id, 2);
  await r.tasks.done("codex", id, "answered the review", { commit: A });
  await settled(r);
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
  expect(facts(r, id)).toEqual([fact(), fact({ pr: 2 })]);
});
