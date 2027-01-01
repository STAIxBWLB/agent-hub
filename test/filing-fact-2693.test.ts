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
  const live = { head: A, ci: "SUCCESS", headOnly: false, onRead: undefined as (() => void) | undefined, skip: 0, found: 0, onFind: undefined as (() => void) | undefined, labels: [] as string[], lastCommit: undefined as string | undefined, draft: false, served: [] as string[] };
  const gh: SdlcGh = async args => {
    if (live.found && args[1] === "list") live.onFind?.();
    if (live.found && args[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: live.found, headRefOid: live.head, headRefName: args.includes("--head") ? args[args.indexOf("--head") + 1] : "feat/x", state: "OPEN", isDraft: true, isCrossRepository: false, headRepository: { nameWithOwner: "o/r" } }]) };
    if (live.onRead && live.skip-- <= 0) { const during = live.onRead; live.onRead = undefined; during(); }
    if (live.headOnly && !(args[0] === "pr" && args[args.indexOf("--json") + 1] === "headRefOid")) return { code: 1, stdout: "" };
    live.served.push(live.head);
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify({ headRefOid: live.head, state: "OPEN", isDraft: live.draft, statusCheckRollup: [], reviewRequests: [], files: [], changedFiles: 0 }) };
    const page = { hasNextPage: false }, done = live.ci !== "PENDING";
    const issue = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify({ data: { repository: {
      pullRequest: { headRefOid: live.head, state: "OPEN", isDraft: live.draft, reviewThreads: { nodes: [], pageInfo: page }, commits: { nodes: live.lastCommit === "" ? [] : [{ commit: { oid: live.lastCommit ?? live.head, tree: { oid: "c".repeat(40) },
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
type Card = { class?: "implement" | "test" | "review"; owner?: string | null; reviewer?: string | null; pr?: number | null; head?: null; refs?: TaskRefs; paths?: string[]; signals?: string[] };
function card(r: Rig, options: Card = {}) {
  const proposed = r.board.propose(USER, { title: "finished work", class: options.class ?? "implement", ...(options.signals ? { signals: options.signals } : {}) });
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

for (const path of ["no check", "check"] as const) for (const mode of ["advise", "enforce"] as const) {
  test(`a filing that repeats no commit records the admitted head (${path}, ${mode}, #2693 AC3)`, async () => {
    const r = rig(mode, path === "check" ? passing : {}), task = card(r);
    await r.tasks.done("codex", task.id, "ready");
    await settled(r);
    expect(r.board.get(task.id)?.state).toBe("in_review");
    expect(facts(r, task.id)).toEqual([fact()]);
  });
}

test("an advisory filing with pending CI records the head its admission read (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r);
  r.live.ci = "PENDING";
  await r.tasks.done("codex", task.id, "ready");
  expect(facts(r, task.id)).toEqual([fact()]);
});

test("an approval without a reviewer records the head its gate read (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { reviewer: null });
  expect((await r.tasks.done("codex", task.id, "ready")).state).toBe("approved");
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

for (const check of [false, true]) test(`a PR head that is not the card's recorded commit writes no fact (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const overrides = check ? passing : {};
  // Advise admits a stored commit that is no longer the PR head: neither commit is the one this filing names.
  const moved = rig("advise", overrides), stale = card(moved);
  moved.live.head = B;
  await moved.tasks.done("codex", stale.id, "ready");
  await settled(moved);
  expect(moved.board.get(stale.id)?.state).toBe("in_review");
  expect(facts(moved, stale.id)).toEqual([]);

  // No commit on the card at all: the PR head that was read is not one this filing named, with a reviewer or without.
  for (const reviewer of [USER, null]) {
    const direct = rig("advise", overrides), headless = card(direct, { reviewer, refs: {}, head: null });
    await direct.tasks.done("codex", headless.id, "ready");
    await settled(direct);
    expect(direct.board.get(headless.id)?.state).toBe(reviewer ? "in_review" : "approved");
    expect(facts(direct, headless.id)).toEqual([]);
  }
});

test("an identity the hub cannot state in full writes no fact (#2693 AC3)", async () => {
  const short = rig("advise"), abbreviated = card(short);
  await short.tasks.done("codex", abbreviated.id, "ready", { commit: A.slice(0, 12) });
  expect(short.board.get(abbreviated.id)?.state).toBe("in_review");
  expect(facts(short, abbreviated.id)).toEqual([]);

  const off = rig("off"), unnamed = card(off);
  await off.tasks.done("codex", unnamed.id, "ready");
  expect(facts(off, unnamed.id)).toEqual([]);

  const unlinked = rig("off"), noPr = card(unlinked, { pr: null });
  await unlinked.tasks.done("codex", noPr.id, "ready", { commit: A });
  expect(unlinked.board.get(noPr.id)?.state).toBe("in_review");
  expect(facts(unlinked, noPr.id)).toEqual([]);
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

/** Links the card to `pr` behind the filing's back. */
const relink = (r: Rig, id: number, pr: number | undefined, repo = "o/r") => { r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, repo, pr } }); };
/** A bug's red-first receipt, which the gate reads after it has verified the PR head with its first two reads. */
const proof = { source: "local" as const, check: "bun test" }, redFirst = { red: { ...proof, head: B, result: "failed" as const }, green: { ...proof, head: A, result: "passed" as const } };

// The PR of a filing is the one the card had, or the hub found, when it was called. Linked elsewhere before the write, it has no fact, at whatever head.
for (const check of [false, true]) for (const refs of [{ commit: A }, undefined]) for (const linked of [1, null]) {
  const title = `${check ? "check" : "no check"}, ${refs ? "named" : "admitted"} head, ${linked ? "after PR 1" : "the first PR"}`;
  test(`a PR linked while the filing is inspected leaves no fact (${title}, #2693 AC3)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { ...(check ? passing : {}), ...inspecting(A, () => relink(r, id, 2)) });
    id = card(r, { pr: linked, refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
    await r.tasks.done("codex", id, "ready", refs);
    await settled(r);
    expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
    expect(facts(r, id)).toEqual([]);
  });
  for (const head of [A, B]) test(`a PR linked while the filing's gate reads leaves no fact (${title}, PR 2 at ${head === A ? "that" : "another"} head, #2693 AC3)`, async () => {
    const r = rig("advise", check ? passing : {}), task = card(r, { pr: linked, refs: { commit: A, repo: "o/r" } });
    // Without a PR the first read is the lookup by commit, so the link lands during that one.
    r.live.onRead = () => { r.live.head = head; relink(r, task.id, 2); };
    await r.tasks.done("codex", task.id, "ready", refs);
    await settled(r);
    expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
    expect(facts(r, task.id)).toEqual([]);
  });
}

for (const [repo, expected] of [["o/other", []], ["O/R", [fact()]]] as const) test(`a card linked to PR 1 of ${repo} while the gate reads leaves ${expected.length ? "the" : "no"} fact (#2693 AC3)`, async () => {
  const r = rig("advise"), task = card(r);
  r.live.onRead = () => relink(r, task.id, 1, repo);
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { repo, pr: 1 } });
  expect(facts(r, task.id)).toEqual([...expected]);
});

for (const check of [false, true]) test(`a PR linked while the approval gate reads leaves no fact (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r, { class: "review", reviewer: null });
  r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, redFirst } });
  r.live.labels = ["bug"];
  // `done()` gates the filing first, with three reads of its own.
  r.live.skip = 5;
  r.live.onRead = () => relink(r, task.id, 2);
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "approved", sdlc: { pr: 2 } });
  expect(facts(r, task.id)).toEqual([]);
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

test("a filing whose card was seen with another PR leaves no fact after the link is changed back (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", inspecting(A, () => relink(r, id, 1)));
  id = card(r, { refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
  r.live.onRead = () => relink(r, id, 2);
  await r.tasks.done("codex", id, "ready", { commit: A });
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, id)).toEqual([]);
});

for (const check of [false, true]) test(`a link changed and changed back within one read leaves no fact (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r);
  r.live.onRead = () => { relink(r, task.id, 2); relink(r, task.id, 1); };
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, task.id)).toEqual([]);
});

test("a link changed and changed back after the completion check leaves no fact (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", { check: () => "fixture check", runCheck: async () => {
    r.live.onRead = () => { relink(r, id, 2); relink(r, id, 1); };
    return { code: 0, timedOut: false, tail: "passed" };
  } });
  id = card(r).id;
  await r.tasks.done("codex", id, "ready", { commit: A });
  await settled(r);
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, id)).toEqual([]);
});

test("another card's new link and an unrelated write of this card keep the fact of the PR the hub found (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } }), other = card(r, { owner: "jcode" });
  r.live.found = 3;
  r.live.onRead = () => { relink(r, other.id, 2); r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, stage: "test" } }); };
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(r.live.onRead).toBeUndefined();
  expect(facts(r, task.id)).toEqual([fact({ pr: 3 })]);
});

for (const skip of [0, 1, 2]) test(`a PR head that moves at read ${skip + 1} of an unnamed filing leaves no fact (#2693 AC3)`, async () => {
  const r = rig("advise"), task = card(r);
  Object.assign(r.live, { skip, onRead: () => { r.live.head = B; } });
  await r.tasks.done("codex", task.id, "ready");
  expect(r.live.onRead).toBeUndefined();
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([]);
});

// Every head GitHub serves while a completion runs counts, whichever step read it and even if that step drops its evidence.
for (const check of [false, true]) for (const reviewer of [USER, null]) for (const refile of [false, true]) for (const quiet of [false, true]) {
  test(`one read of another PR head during an unnamed ${refile ? "re-filing" : "filing"} leaves no fact (${check ? "check" : "no check"}, ${reviewer ? "reviewer" : "no reviewer"}${quiet ? ", quiet event" : ""}, #2693 AC3)`, async () => {
    let moved = 0;
    for (let skip = 0; ; skip++) {
      const r = rig("advise", check ? passing : {}), task = card(r, { reviewer: refile ? USER : reviewer });
      r.live.draft = true;
      if (refile) {
        await r.tasks.done("codex", task.id, "ready", { commit: A });
        await settled(r);
        await r.tasks.review(USER, task.id, "changes_requested", "one more change");
        if (!reviewer) r.board.update(task.id, USER, "accepted", { reviewer: null, state: "in_progress" });
      }
      const before = facts(r, task.id).length;
      r.live.served = [];
      // One read only: the next one is back at the card's commit.
      Object.assign(r.live, { skip, onRead: () => {
        r.live.head = B;
        if (quiet) r.board.update(task.id, "hub", "answer", {});
        queueMicrotask(() => { r.live.head = A; });
      } });
      const filed = r.tasks.done("codex", task.id, "ready").then(() => settled(r));
      await filed.catch(() => {});
      const open = !["in_review", "approved"].includes(r.board.get(task.id)!.state), ran = !r.live.onRead;
      r.live.onRead = undefined;
      const written = facts(r, task.id).length - before;
      if (open) expect(written).toBe(0);
      else expect({ skip, written }).toEqual({ skip, written: r.live.served.includes(B) ? 0 : 1 });
      if (!ran) break;
      if (r.live.served.includes(B)) moved++;
    }
    expect(moved).toBeGreaterThan(2);
  });
}

for (const mode of ["off", "advise"] as const) test(`a re-filing of a card that records only its reviewed head files that head (${mode}, #2693 AC3)`, async () => {
  const r = rig(mode), task = card(r, { refs: {}, head: null });
  r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...task.sdlc!, reviewedHead: A } });
  await r.tasks.done("codex", task.id, "ready again");
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([fact()]);
});

for (const late of [A, B]) test(`a commit recorded on the card while its completion runs is not the one filed (${late === A ? "first" : "another"}, #2693 AC3)`, async () => {
  let id = 0;
  const r: Rig = rig("advise", { inspectSpecs: async () => { r.tasks.recordLifecycle(USER, id, { localHead: late }); return undefined as never; } });
  id = card(r, late === A ? { refs: {}, head: null } : { refs: {} }).id;
  await r.tasks.done("codex", id, "ready");
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { localHead: late } });
  expect(facts(r, id)).toEqual(late === A ? [] : [fact()]);
});

test("a PR head that reaches the card's commit only after the gate's read leaves no fact for an unnamed filing (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r);
  Object.assign(r.live, { head: B, skip: 2, onRead: () => { r.live.head = A; } });
  await r.tasks.done("codex", task.id, "ready");
  expect(r.live.onRead).toBeUndefined();
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([]);
});

test("a found PR the card no longer matches when it is written leaves no fact (#2693 AC3)", async () => {
  const r = rig("advise"), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } });
  r.live.found = 3;
  r.live.onRead = () => r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, repo: "o/other" } });
  await r.tasks.done("codex", task.id, "ready", { commit: A });
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(r.board.get(task.id)?.sdlc?.pr).toBeUndefined();
  expect(facts(r, task.id)).toEqual([]);
});

test("a completion is watched no longer than it runs (#2693)", async () => {
  const watched = (r: Rig) => (r.tasks as unknown as { filings: Set<unknown> }).filings.size;
  for (const code of [0, 1]) {
    const r: Rig = rig("advise", { check: () => "fixture check", runCheck: async () => { expect(watched(r)).toBe(1); return { code, timedOut: false, tail: "ran" }; } }), id = card(r).id;
    await r.tasks.done("codex", id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(id)?.state).toBe(code ? "in_progress" : "in_review");
    expect(watched(r)).toBe(0);
    await expect(r.tasks.done("jcode", id, "not mine")).rejects.toThrow();
    expect(watched(r)).toBe(0);
  }
});

for (const during of ["onFind", "onRead"] as const) for (const check of [false, true]) {
  test(`a first PR linked ${during === "onFind" ? "while the hub looks for one" : "right after the hub found it"} leaves no fact, even as the same PR (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
    const r = rig("advise", check ? passing : {}), task = card(r, { pr: null, refs: { commit: A, repo: "o/r" } });
    Object.assign(r.live, { found: 3, [during]: () => relink(r, task.id, 3) });
    await r.tasks.done("codex", task.id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(task.id)).toMatchObject({ state: "in_review", sdlc: { pr: 3 } });
    expect(facts(r, task.id)).toEqual([]);
  });
}

test("a PR unlinked and linked again before the hub reads it leaves no fact (#2693 AC3)", async () => {
  let id = 0;
  const r: Rig = rig("advise", { piiScreen: async () => { relink(r, id, undefined); relink(r, id, 1); return { label: "clear", ms: 0 }; } });
  r.tasks.screenOn = () => true; // the screen is the first thing the completion waits for
  id = card(r).id;
  await r.tasks.done("codex", id, "ready", { commit: A });
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 1 } });
  expect(facts(r, id)).toEqual([]);
});

for (const last of [B, ""]) test(`a PR whose last commit is ${last ? "not its head" : "not in the reply"} names no head for an unnamed filing (#2693 AC3)`, async () => {
  const r = rig("advise"), task = card(r);
  r.live.lastCommit = last;
  await r.tasks.done("codex", task.id, "ready");
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([]);
});

// The completion reads the PR again after its check. A head that is no longer the commit it was called for names nothing, whatever the card says by then.
for (const [title, localHead] of [["with the card", B], ["past the card's commit", A]] as const) {
  test(`a PR head that moves ${title} after the check leaves no fact (#2693 AC3)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { check: () => "fixture check", runCheck: async () => {
      r.live.onRead = () => { r.live.head = B; r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, head: localHead, localHead } }); };
      return { code: 0, timedOut: false, tail: "passed" };
    } });
    id = card(r, { refs: {} }).id;
    await r.tasks.done("codex", id, "ready");
    await settled(r);
    expect(r.board.get(id)?.state).toBe("in_review");
    expect(facts(r, id)).toEqual([]);
  });
}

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

// A card without a reviewer is read again by the approval gate, which then names the first PR it sees. That is not the PR the filing was called for.
for (const [path, overrides] of [["no check", {}], ["check", passing], ["AREV", { arevReview: true }]] as const) {
  test(`a first PR read by the completion itself leaves no fact (${path}, #2693 AC3)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { ...overrides, ...inspecting(A, () => relink(r, id, 2)) });
    id = card(r, { reviewer: null, pr: null, refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
    await r.tasks.done("codex", id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(id)).toMatchObject({ state: path === "AREV" ? "in_review" : "approved", sdlc: { pr: 2 } });
    expect(facts(r, id)).toEqual([]);
  });
}

for (const check of [false, true]) test(`an approval whose gate could read only the PR head records that head (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const r = rig("advise", check ? passing : {}), task = card(r, { class: "review", reviewer: null });
  r.live.headOnly = true;
  await r.tasks.done("codex", task.id, "ready");
  await settled(r);
  expect(r.board.get(task.id)?.state).toBe("approved");
  expect(facts(r, task.id)).toEqual([fact()]);
});

for (const reviewer of [USER, null]) test(`a project without required checks records the head its gate read (${reviewer ? "assigned reviewer" : "AREV"}, #2693 AC3)`, async () => {
  const r = rig("advise", { arevReview: true }, []), task = card(r, { reviewer });
  await r.tasks.done("codex", task.id, "ready");
  expect(r.board.get(task.id)?.state).toBe("in_review");
  expect(facts(r, task.id)).toEqual([fact()]);
});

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

for (const check of [false, true]) for (const mode of ["off", "advise"] as const) {
  test(`filing the reviewed head again records it when only the PR head can be read (${check ? "check" : "no check"}, ${mode}, #2693 AC3)`, async () => {
    const { r, id } = await filed(mode, check ? passing : {});
    r.live.headOnly = true;
    await r.tasks.done("codex", id, "answered the review");
    await settled(r);
    expect(r.board.get(id)?.state).toBe("in_review");
    expect(facts(r, id)).toEqual([fact(), fact()]);
  });
}

for (const check of [false, true]) test(`a PR linked while the reviewed head is filed again leaves no second fact (${check ? "check" : "no check"}, #2693 AC3)`, async () => {
  const { r, id } = await filed("advise", { ...(check ? passing : {}), arevReview: true });
  // Without an assigned reviewer no admission reads the card again after the head was verified.
  r.board.update(id, "hub", "reviewer released", { reviewer: null, sdlc: { ...r.board.get(id)!.sdlc!, redFirst } });
  r.live.labels = ["bug"];
  r.live.skip = 2;
  r.live.onRead = () => relink(r, id, 2);
  await r.tasks.done("codex", id, "answered the review");
  await settled(r);
  expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
  expect(facts(r, id)).toEqual([fact()]);
});
