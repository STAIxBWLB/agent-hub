import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskRefs } from "../src/hub/board-types.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import type { FilingFact } from "../src/hub/filing-fact.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { DEFAULT_SPECS_CONFIG } from "../src/hub/specs.ts";
import { Tasks, type TasksDeps } from "../src/hub/tasks.ts";

// #2693 proposal 1: an accepted completion writes one immutable filing fact, and nothing later changes it.
const A = "a".repeat(40), B = "b".repeat(40);
const CHECKS = ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"];
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

/** An attached, idle peer, so a card can be assigned to it. */
class IdlePeer extends BasePeer { async start() { this.setState("idle"); } async stop() {} async deliver() {} }

type Mode = "off" | "advise" | "enforce";
type Overrides = Pick<Partial<TasksDeps>, "check" | "runCheck" | "specsConfig" | "inspectSpecs" | "arevReview">;
function rig(mode: Mode, overrides: Overrides = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-filing-fact-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  // The live PR as the fake GitHub serves it: its head and the state of its required checks.
  // `headOnly`: every read but the plain PR head fails, as when GitHub cannot serve the full PR evidence.
  // `onRead`: runs once, while the first read is under way. `found`: the open PR a lookup by commit finds, if any.
  const live = { head: A, ci: "SUCCESS", headOnly: false, onRead: undefined as (() => void) | undefined, found: 0 };
  const gh: SdlcGh = async args => {
    if (live.found && args[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: live.found, headRefOid: live.head, headRefName: "feat/x" }]) };
    const during = live.onRead; live.onRead = undefined; during?.();
    if (live.headOnly && !(args[0] === "pr" && args[args.indexOf("--json") + 1] === "headRefOid")) return { code: 1, stdout: "" };
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify({ headRefOid: live.head, state: "OPEN", statusCheckRollup: [], reviewRequests: [], files: [], changedFiles: 0 }) };
    const page = { hasNextPage: false }, done = live.ci !== "PENDING";
    const issue = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify({ data: { repository: {
      pullRequest: { headRefOid: live.head, state: "OPEN", reviewThreads: { nodes: [], pageInfo: page }, commits: { nodes: [{ commit: { oid: live.head, tree: { oid: "c".repeat(40) },
        statusCheckRollup: { contexts: { nodes: CHECKS.map(name => ({ name, status: done ? "COMPLETED" : "IN_PROGRESS", conclusion: done ? live.ci : null })), pageInfo: page } } } }] } },
      ...(issue ? { issue: { number: Number(issue.split("=")[1]), labels: { nodes: [], pageInfo: page } } } : {}),
    } } }) };
  };
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", repository: "o/r", roles: { claude: ["planner"], codex: ["implementer"], jcode: ["implementer"] },
    routing: () => loadRouting(cwd), notify: () => {}, piiScreen: async () => ({ label: "clear", ms: 0 }), ...overrides,
    sdlc: { config: () => sdlcConfig({ mode, required_checks: CHECKS }), gh } });
  for (const name of ["codex", "jcode"]) { const peer = new IdlePeer(name); bus.add(peer); void peer.start(); }
  cleanup.push(() => rmSync(cwd, { recursive: true, force: true }), () => board.close(), () => bus.closeJournal());
  return { board, tasks, live, file: join(cwd, "hub.db") };
}
type Rig = ReturnType<typeof rig>;
type Card = { class?: "implement" | "test"; owner?: string | null; reviewer?: string | null; pr?: number | null; head?: null; refs?: TaskRefs; paths?: string[]; signals?: string[] };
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
const settled = async (r: Rig) => {
  for (let attempt = 0; attempt < 500 && r.tasks.checksPending(); attempt++) await Bun.sleep(10);
  expect(r.tasks.checksPending()).toBe(0);
};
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

for (const check of [false, true]) for (const refs of [{ commit: A }, undefined]) {
  test(`a PR linked while the filing is inspected is not the PR that was admitted (${check ? "check" : "no check"}, ${refs ? "named" : "admitted"} head, #2693 AC2)`, async () => {
    let id = 0;
    const r: Rig = rig("advise", { ...(check ? passing : {}), ...inspecting(A, () => r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, pr: 2 } })) });
    id = card(r, { refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
    await r.tasks.done("codex", id, "ready", refs);
    await settled(r);
    expect(r.board.get(id)).toMatchObject({ state: "in_review", sdlc: { pr: 2 } });
    expect(facts(r, id)).toEqual([fact()]);
  });
}

// Advise goes on after the card was linked elsewhere during its gate. The commit then belongs to PR 2 only when PR 2 was read at that commit.
for (const check of [false, true]) for (const [linked, head, pr] of [[1, B, 1], [1, A, 2], [null, B, null], [null, A, 2]] as const) {
  test(`a PR linked while the filing's gate reads is recorded only at the filed head (${check ? "check" : "no check"}, ${linked ? "after PR 1" : "the first PR"}, PR 2 at ${head === A ? "that" : "another"} head, #2693 AC3)`, async () => {
    const r = rig("advise", check ? passing : {}), task = card(r, { pr: linked, refs: { commit: A, repo: "o/r" } });
    r.live.onRead = () => { r.live.head = head; r.board.update(task.id, "hub", "lifecycle", { sdlc: { ...r.board.get(task.id)!.sdlc!, pr: 2 } }); };
    await r.tasks.done("codex", task.id, "ready", { commit: A });
    await settled(r);
    expect(r.board.get(task.id)?.sdlc?.pr).toBe(2);
    expect(facts(r, task.id)).toEqual(pr ? [fact({ pr })] : []);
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

// A card without a reviewer is read again by the approval gate, or by the admission once the completion itself names AREV's reviewer.
for (const [path, overrides, reviewer, state, pr] of [
  ["a reviewer, no check", {}, USER, "in_review", null], ["a reviewer, check", passing, USER, "in_review", 2],
  ["no reviewer, no check", {}, null, "approved", 2], ["no reviewer, check", passing, null, "approved", 2], ["AREV, no check", { arevReview: true }, null, "in_review", 2],
] as const) for (const head of [A, B]) test(`a first PR linked while the filing is inspected counts only once the completion read it at the filed commit (${path}, PR 2 at ${head === A ? "that" : "another"} head, #2693 AC2)`, async () => {
  let id = 0;
  const r: Rig = rig("advise", { ...overrides, ...inspecting(A, () => { r.live.head = head; r.board.update(id, "hub", "lifecycle", { sdlc: { ...r.board.get(id)!.sdlc!, pr: 2 } }); }) });
  id = card(r, { reviewer, pr: null, refs: { commit: A, repo: "o/r", paths: ["src/a.ts"] } }).id;
  // The approval gate refuses a PR at another head outright, so that card is not completed at all.
  const refused = state === "approved" && head === B, done = r.tasks.done("codex", id, "ready", { commit: A });
  if (refused && path.endsWith("no check")) await expect(done).rejects.toThrow("review head");
  else await done;
  await settled(r);
  expect(r.board.get(id)).toMatchObject({ state: refused ? "in_progress" : state, sdlc: { pr: 2 } });
  expect(facts(r, id)).toEqual(pr && head === A ? [fact({ pr })] : []);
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
