import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type TaskClass, type TaskRefs } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { DaemonScope } from "../src/hub/control/scope.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { USER, type Envelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { IMPLEMENTER_HUB_TOOL_NAMES } from "../src/hub/hub-tools.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcStatus } from "../src/hub/sdlc.ts";
import { approvalBinding } from "../src/hub/task-approval.ts";
import { TaskWorktrees } from "../src/hub/task-worktree.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { TasksDeps } from "../src/hub/tasks-types.ts";
import { A, fakeGhWith, pr } from "./helpers/sdlc-fake-gh.ts";

const repo = "owner/repo";
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function rig(given: Partial<TasksDeps> | ((dir: string) => Partial<TasksDeps>) = {}, reopened?: string) {
  const dir = reopened ?? realPath(mkdtempSync(join(tmpdir(), "ahub-no-change-"))), deps = typeof given === "function" ? given(dir) : given;
  const board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 }), sent: Envelope[] = [];
  cleanup.push(() => { bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); });
  const publish = bus.publish.bind(bus);
  bus.publish = ((envelope: Envelope, ...rest: unknown[]) => { sent.push(envelope); return (publish as (...args: unknown[]) => unknown)(envelope, ...rest); }) as typeof bus.publish;
  const { run } = fakeGhWith([], { 1: pr({ branch: "feat/x", paths: ["src/a.ts"] }) });
  const tasks = new Tasks({ board, bus, cwd: dir, project: "no-change", repository: repo, routing: () => loadRouting(dir), notify: () => {},
    sdlc: { gh: run, config: () => sdlcConfig({ mode: "enforce", auto_merge: "off", required_checks: ["gate"] }) }, ...deps });
  const scope = { board, tasks, turns: new Map(), citeMemory: () => {} } as unknown as DaemonScope;
  function start(id: number, reviewer: string | null = "claude", stage?: string) {
    board.update(id, "codex", "accepted", { state: "in_progress", owner: "codex", reviewer });
    tasks.recordLifecycle(USER, id, { repo, issue: 2, ...(stage ? { stage } : {}) });
    return id;
  }
  const card = (kind: TaskClass, opts: { refs?: TaskRefs; paths?: string[]; deps?: number[]; reviewer?: string | null; stage?: string; signals?: string[] } = {}) =>
    start(board.propose(USER, { title: `${kind} card`, class: kind, refs: opts.refs, plan: { paths: opts.paths }, deps: opts.deps, signals: opts.signals }).id, opts.reviewer === undefined ? "claude" : opts.reviewer, opts.stage);
  const done = (id: number, refs?: TaskRefs) => taskOpPart1(scope, "codex", "hub_task_done", { id, summary: "settled the outcome", ...(refs ? { refs } : {}) }, false, false, undefined, false);
  const accept = (id: number) => taskOpPart1(scope, "codex", "hub_task_accept", { id }, false, false, undefined, false);
  return { dir, board, tasks, sent, card, done, accept };
}

for (const kind of ["plan", "review", "summarize", "triage", "test"] as const) test(`#2380 AC1 a ${kind} card that names no change reaches its reviewer without a PR`, async () => {
  const r = rig(), id = r.card(kind, { refs: { paths: ["docs/read.md"] } });
  expect(await r.done(id)).toContain("in_review");
  const request = r.sent.findLast(envelope => envelope.to?.includes("claude"));
  expect(request?.body).toContain("No CI evidence applies");
  expect((await r.tasks.review("claude", id, "approved")).state).toBe("approved");
  expect(JSON.stringify(r.tasks.publicView(r.board.get(id)!))).toContain("evidence-only");
});

test("#2380 AC1 with no reviewer the card is approved, and under AREV it waits for the person", async () => {
  const plain = rig(), id = plain.card("plan", { reviewer: null });
  await plain.done(id);
  expect(plain.board.get(id)?.state).toBe("approved");
  const arev = rig({ arevReview: true }), waiting = arev.card("plan", { reviewer: null });
  await arev.done(waiting);
  expect(arev.board.get(waiting)).toMatchObject({ state: "in_review", reviewer: USER });
  expect((await arev.tasks.review(USER, waiting, "approved")).state).toBe("approved");
});

test("#2380 AC1 a card accepted through hub_task_accept with no planned path completes without a PR", async () => {
  const r = rig(), id = r.board.propose(USER, { title: "plan card", class: "plan" }).id;
  r.board.update(id, USER, "assigned", { owner: "codex", reviewer: "claude" });
  await r.accept(id);
  expect(r.board.get(id)).toMatchObject({ state: "in_progress", owner: "codex" });
  r.tasks.recordLifecycle(USER, id, { repo, issue: 2 });
  await r.done(id, { paths: ["docs/read.md"] });
  expect(r.board.get(id)?.state).toBe("in_review");
});

test("#2380 a rejected no-change card can be filed again", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  await r.tasks.review("claude", id, "changes_requested", "cover the second case");
  expect(await r.done(id)).toContain("in_review");
});

test("#2380 AC2 a commit, branch or planned path still owes its PR, and the refusal names which", async () => {
  const r = rig();
  await expect(r.done(r.card("plan"), { commit: A })).rejects.toThrow(/PR identity missing.*refs\.commit.*hub_sdlc_record/);
  await expect(r.done(r.card("plan"), { branch: "feat/other" })).rejects.toThrow(/PR identity missing.*refs\.branch/);
  await expect(r.done(r.card("plan", { refs: { commit: A } }))).rejects.toThrow(/PR identity missing.*refs\.commit/);
  await expect(r.done(r.card("plan", { paths: ["docs/new.md"] }))).rejects.toThrow(/PR identity missing.*plan\.paths.*conductor or a person/);
  const unlinked = r.board.propose(USER, { title: "no issue", class: "plan" }).id;
  r.board.update(unlinked, "codex", "accepted", { state: "in_progress", owner: "codex", reviewer: "claude" });
  await expect(r.done(unlinked)).rejects.toThrow(/issue identity missing/);
});

test("#2380 a no-change card has no spec to acknowledge, even when specs.review requires it", async () => {
  const inspected: string[] = [];
  const specs = { enabled: true, roots: ["docs/design"], review: "require" };
  const r = rig({ specsConfig: () => specs as never, inspectSpecs: async (_task, head) => { inspected.push(head); return undefined; } });
  expect(await r.done(r.card("plan", { refs: { paths: ["src/a.ts"] } }))).toContain("in_review");
  expect(inspected).toEqual([]);
});

/** The hub makes the owner's worktree, as it does for a sandboxed peer on a build card or one that declares needs_worktree. */
function hosted() {
  let mode: "off" | "enforce" = "off"; // the spec gate at accept is not under test
  const r = rig(dir => {
    const git = (...args: string[]) => { const run = hubGitSync(["-C", dir, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 }); if (run.status !== 0) throw new Error(run.stderr); };
    git("init", "-q", "-b", "main"); writeFileSync(join(dir, ".gitignore"), ".worktrees/\nhub.db*\nstate.json\n"); writeFileSync(join(dir, "a.txt"), "a\n"); git("add", "-A"); git("commit", "-qm", "base");
    return { sdlc: { gh: async () => ({ code: 1, stdout: "" }), config: () => sdlcConfig({ mode, auto_merge: "off", required_checks: ["gate"] }) }, taskWorktree: new TaskWorktrees({ root: dir, stateFile: join(dir, "state.json"), applies: peer => peer === "codex", deny: () => [], protectInstructions: () => false }) };
  });
  const open = async (id: number) => {
    r.board.update(id, USER, "offered", { state: "proposed", owner: "codex" });
    mode = "off"; await r.accept(id); mode = "enforce";
    const path = join(r.dir, ".worktrees", `codex-${id}`);
    expect(existsSync(path)).toBe(true);
    return path;
  };
  return { ...r, open };
}

test("#2380 an untouched worktree the hub made on a test card is no change, and an edited one still owes its PR", async () => {
  const r = hosted(), clean = r.card("test", { signals: ["needs_worktree"] }), edited = r.card("test", { signals: ["needs_worktree"] });
  await r.open(clean);
  expect(await r.done(clean)).toContain("in_review");
  expect(r.board.get(clean)?.refs.branch).toBeUndefined();
  expect((await r.tasks.review("claude", clean, "approved")).state).toBe("approved");
  writeFileSync(join(await r.open(edited), "a.txt"), "own work\n");
  await expect(r.done(edited)).rejects.toThrow(/committed before completion was refused/);
  expect(r.board.get(edited)?.state).toBe("in_progress");
});

test("#2380 an untouched worktree on an ordinary build card is still refused, with the reason", async () => {
  const r = hosted(), id = r.card("implement");
  await r.open(id);
  await expect(r.done(id)).rejects.toThrow(/no changes under .*owes a PR: open its PR/);
  expect(r.board.get(id)?.state).toBe("in_progress");
});

test("#2380 under github_review arev a named reviewer's approval settles the card and releases its dependent", async () => {
  const r = rig({ arevReview: true, sdlc: { gh: async () => ({ code: 1, stdout: "" }), config: () => sdlcConfig({ mode: "enforce", auto_merge: "off", github_review: "arev", required_checks: ["gate"] }) } });
  const id = r.card("plan"), next = r.board.propose(USER, { title: "next", class: "plan", deps: [id] }).id;
  expect(r.tasks.waitsFor(r.board.get(next)!)).toEqual([id]);
  await r.done(id);
  expect(r.board.get(id)).toMatchObject({ state: "in_review", reviewer: "claude" });
  expect((await r.tasks.review("claude", id, "approved")).state).toBe("approved");
  expect(r.tasks.waitsFor(r.board.get(next)!)).toEqual([]);
});

/** A project with its own stages: even without one gate on PR evidence, every card owes its PR as before. */
const staged = (dir?: string) => rig({ sdlc: { gh: async () => ({ code: 1, stdout: "" }), config: () => sdlcConfig({ mode: "enforce", auto_merge: "off", required_checks: ["gate"],
  stages: ["plan", "review", "merge"], definitions: { plan: { base: "plan", exit_gates: ["issue"] }, review: { base: "review" }, merge: { base: "merge" } } }) } }, dir);

test("#2380 a project with its own stages still asks every card for a PR, and says so", async () => {
  const r = staged();
  await expect(r.done(r.card("plan"))).rejects.toThrow(/PR identity missing.*own lifecycle stages ask every task for a PR/);
});

test("#2380 a card filed without a change owes its PR once the project adds its own stages", async () => {
  const before = rig(), id = before.card("plan");
  await before.done(id);
  const r = staged(before.dir);
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/PR identity missing.*own lifecycle stages/);
  expect((await r.tasks.lifecycleStatus(id)).blockers).toContain("PR identity missing");
  expect((await rig({}, before.dir).tasks.review("claude", id, "approved")).state).toBe("approved");
});

test("#2380 AC5 a card with no linked issue is told to link one", async () => {
  const r = rig(), id = r.board.propose(USER, { title: "plan card", class: "plan" }).id;
  r.board.update(id, "codex", "accepted", { state: "in_progress", owner: "codex", reviewer: "claude" });
  await expect(r.done(id)).rejects.toThrow(/issue identity missing\. link this task's issue with hub_sdlc_record .*make this call again/);
  r.tasks.recordLifecycle(USER, id, { repo, issue: 2 });
  expect(await r.done(id)).toContain("in_review");
});

test("#2380 the review request asks for no finding, which would need a PR head", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  const body = r.sent.findLast(envelope => envelope.to?.includes("claude"))?.body ?? "";
  expect(body).toContain("note, unmet}. Say what is missing in note and unmet and leave findings and head out");
  expect(body).not.toContain("findings: [");
  expect(body).not.toContain("Plan conformance");
  await r.tasks.review("claude", id, "changes_requested", "name the source", ["the source"]);
  expect(r.board.get(id)!.state).not.toBe("in_review");
});

test("#2380 a head given for a task without a change is refused before it is recorded", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  for (const verdict of ["approved", "changes_requested"] as const)
    await expect(r.tasks.review("claude", id, verdict, "read", ["the source"], A)).rejects.toThrow(/there is no head to review: call hub_review again without head/);
  expect(r.board.get(id)!.state).toBe("in_review");
  await r.tasks.review("claude", id, "changes_requested", "name the source", ["the source"]);
  expect(await r.done(id)).toContain("in_review");
  expect((await r.tasks.review("claude", id, "approved")).state).toBe("approved");
});

test("#2380 the status of a task without a change lists no PR blocker, and a PR card keeps them", async () => {
  const r = rig(), id = r.card("plan"), shown = async (card: number) => [await r.tasks.lifecycleStatus(card), r.tasks.publicView(r.board.get(card)!).lifecycle as SdlcStatus];
  for (const status of await shown(id)) {
    expect(status).toMatchObject({ blockers: [], ready: true, next: expect.stringContaining("names no change") });
    expect(status.display?.blockers).toEqual([]);
  }
  for (const status of await shown(r.card("plan", { paths: ["src/a.ts"] }))) expect(status.blockers).toContain("PR identity missing");
  const unlinked = r.board.propose(USER, { title: "no issue", class: "plan" }).id;
  for (const status of await shown(unlinked)) expect(status).toMatchObject({ blockers: ["issue identity missing"], next: expect.stringContaining("name one issue") });
});

test("#2380 a build card owes its PR even when its subtasks are all approved", async () => {
  const r = rig();
  for (const kind of ["implement", "bulk_edit"] as const) {
    const part = r.card(kind);
    for (const state of ["in_review", "approved"] as const) r.board.update(part, USER, state, { state });
    await expect(r.done(r.card(kind, { deps: [part] }))).rejects.toThrow(/PR identity missing.*owes a PR: open its PR.*conductor or a person to cancel it/);
  }
});

test("#2380 a head kept only in the review history still owes its PR, at filing and at approval", async () => {
  const r = rig(), id = r.card("plan"), filed = r.card("plan");
  r.board.update(id, "claude", "changes_requested", {}, "redo", { reviewedHead: A });
  await expect(r.done(id)).rejects.toThrow(/PR identity missing.*a recorded head.*call hub_task_done again with refs\.commit set to the PR's full head SHA/);
  await r.done(filed);
  r.board.update(filed, "claude", "changes_requested", {}, "redo", { reviewedHead: A });
  await expect(r.tasks.review("claude", filed, "approved")).rejects.toThrow(/PR identity missing.*a recorded head.*request changes so its owner can open the PR/);
});

test("#2380 the review request asks about the outcome, not about a diff", async () => {
  const r = rig({ sdlc: { gh: async () => ({ code: 1, stdout: "" }), config: () => sdlcConfig({ mode: "enforce", auto_merge: "off", required_checks: ["gate"], security: { paths: ["src/**"] } }) } }), id = r.card("plan");
  await r.done(id);
  const body = r.sent.findLast(envelope => envelope.to?.includes("claude"))?.body ?? "";
  expect(body).toContain("Compare the recorded outcome with");
  expect(body).not.toContain("changed signatures");
  // A review-only reviewer is not shown the outcome, so it is not asked to compare it.
  const blind = rig({ reviewOnly: () => true }), card = blind.card("plan");
  await blind.done(card);
  const request = blind.sent.findLast(envelope => envelope.to?.includes("claude"))?.body ?? "";
  expect(request).toContain("summary withheld");
  expect(request).toMatch(/outcome is withheld from you; if these do not settle it, request changes and name the evidence/);
  expect(request).not.toContain("Compare the recorded outcome");
  expect(body).not.toMatch(/security (pass|review)/i);
});

test("#2380 an approval without a head reads back as settled, and a PR card's still needs one", async () => {
  const r = rig(), id = r.card("plan"), owed = r.card("plan", { refs: { commit: A } });
  const brief = (card: number) => r.tasks.briefText(r.board.get(card)!);
  await r.done(id);
  await r.tasks.review("claude", id, "approved");
  for (const state of ["in_review", "approved"] as const) r.board.update(owed, USER, state, { state });
  expect(r.tasks.publicView(r.board.get(id)!)).not.toHaveProperty("approval");
  expect(brief(id)).toContain("Approved without a head: this task names no change.");
  expect(brief(owed)).toContain("review is required");
});

const moded = (mode: "off" | "advise" | "enforce", dir?: string) => rig({ sdlc: { gh: async () => ({ code: 1, stdout: "" }), config: () => sdlcConfig({ mode, auto_merge: "off", required_checks: ["gate"] }) } }, dir);

// `off` keeps the older stage names.
for (const [mode, stage] of [["off", "implement"], ["advise", "build"]] as const) test(`#2380 a filing made at a build stage in ${mode} owes its PR after a restart into enforce, when it is approved and when it is filed again`, async () => {
  const before = moded(mode), id = before.card("test", { stage }), direct = before.card("test", { stage, reviewer: null });
  await before.done(id);
  await before.done(direct);
  expect(before.board.get(id)!.state).toBe("in_review");
  const r = moded("enforce", before.dir);
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/PR identity missing.*counts as build work.*request changes so its owner/);
  expect((await r.tasks.lifecycleStatus(id)).blockers).toContain("PR identity missing");
  // One approved at once is not shown as settled either.
  expect(r.board.get(direct)!.state).toBe("approved");
  for (const status of [await r.tasks.lifecycleStatus(direct), r.tasks.publicView(r.board.get(direct)!).lifecycle as SdlcStatus]) {
    expect(status.display?.stage).not.toBe("evidence-only");
    expect(status.display?.blockers).toContain("PR identity missing");
  }
  await r.tasks.review("claude", id, "changes_requested", "show the PR");
  await expect(r.done(id)).rejects.toThrow(/PR identity missing.*counts as build work/);
});

for (const mode of ["off", "advise"] as const) test(`#2380 a card filed in ${mode} is filed again in enforce before it can be approved without a PR`, async () => {
  const before = moded(mode), id = before.card("test");
  await before.done(id);
  const r = moded("enforce", before.dir);
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/PR identity missing.*stored as a change.*call hub_task_done again$/);
  await r.tasks.review("claude", id, "changes_requested", "file it again");
  expect(await r.done(id)).toContain("in_review");
  expect((await r.tasks.review("claude", id, "approved")).state).toBe("approved");
});

test("#2380 a filing from before the kind was stored owes its PR, also when it is filed again", async () => {
  const r = rig(), id = r.card("plan");
  r.board.update(id, "codex", "done", { state: "in_review" }, "filed by an older hub");
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/PR identity missing.*an earlier filing/);
  await r.tasks.review("claude", id, "changes_requested", "file it again");
  await expect(r.done(id)).rejects.toThrow(/PR identity missing.*an earlier filing.*cancel it/);
});

test("#2380 a recorded criteria checklist counts only at a PR head, so its card owes the PR", async () => {
  const criteria = { id: "issue-2", criteria: [{ id: "AC1", required: true, result: "verified" as const, refs: [`sha256:${"0".repeat(64)}`] }] };
  const r = rig(), id = r.card("plan"), early = r.card("plan");
  await r.done(id);
  for (const card of [id, early]) r.tasks.recordLifecycle(USER, card, { criteria });
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/PR identity missing.*a criteria checklist, which counts only at a PR head.*request changes/);
  await expect(r.done(early)).rejects.toThrow(/PR identity missing.*a criteria checklist.*open its PR/);
});

test("#2380 the refusal's own step works after a verdict without a head: the PR, its record and refs.commit reach review", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  await r.tasks.review("claude", id, "changes_requested", "this needs a file change");
  await expect(r.done(id, { branch: "feat/x" })).rejects.toThrow(/refs\.commit set to the PR's full head SHA/);
  r.tasks.recordLifecycle("claude", id, { repo, issue: 2, pr: 1 });
  r.tasks.recordLifecycle("codex", id, { localHead: A, localResult: "passed" });
  expect(await r.done(id, { branch: "feat/x", commit: A })).toContain("in_review");
});

test("#2380 a private card's refusal gives one next step and nothing about the card", async () => {
  const r = rig();
  for (const issue of [2, undefined]) {
    const id = r.board.propose(USER, { title: "secret card [pii]", class: "plan", signals: ["pii"] }).id;
    r.board.update(id, "codex", "accepted", { state: "in_progress", owner: "codex", reviewer: USER });
    if (issue) r.tasks.recordLifecycle(USER, id, { repo, issue });
    const refusal = await r.done(id).then(() => "", (error: Error) => error.message);
    expect(refusal).toMatch(/blocked: .*reads no PR for a private task.*cancel it$/);
    expect(refusal).not.toContain("secret card");
  }
});

test("#2380 an Important finding stored without a head is settled without one, and a new one still needs a head", async () => {
  const finding = (id: string, disposition: string) => [{ id, pass: "bugs", severity: "important", disposition }];
  const before = moded("advise"), id = before.card("plan");
  await before.done(id);
  const review = (r: ReturnType<typeof rig>, verdict: "approved" | "changes_requested", findings?: unknown) => r.tasks.review("claude", id, verdict, "read", undefined, undefined, undefined, findings as never);
  await review(before, "changes_requested", finding("source", "open"));
  const r = moded("enforce", before.dir);
  await r.done(id);
  const request = r.sent.findLast(envelope => envelope.to?.includes("claude"))?.body ?? "";
  expect(request).toMatch(/findings: \[.*give only the carried ids above, each with its disposition/);
  await expect(review(r, "approved")).rejects.toThrow(/open important review findings/);
  await expect(review(r, "approved", [...finding("source", "fixed"), ...finding("other", "open")])).rejects.toThrow(/in findings give only ids the task already carries/);
  expect((await review(r, "approved", finding("source", "fixed"))).state).toBe("approved");
});

test("#2380 every next step is open to an owner whose tool list has no hub_sdlc_record", async () => {
  expect(IMPLEMENTER_HUB_TOOL_NAMES).not.toContain("hub_sdlc_record");
  expect(IMPLEMENTER_HUB_TOOL_NAMES).toContain("hub_send");
  const way = /hub_sdlc_record [^,]*\(without that tool, ask its reviewer or a person with hub_send to record it\)/;
  const r = rig(), id = r.board.propose(USER, { title: "no issue", class: "test" }).id;
  r.board.update(id, "codex", "accepted", { state: "in_progress", owner: "codex", reviewer: "claude" });
  await expect(r.done(id)).rejects.toThrow(way);
  await expect(r.done(r.card("plan", { paths: ["src/a.ts"] }))).rejects.toThrow(way);
  const held = staged();
  await expect(held.done(held.card("plan"))).rejects.toThrow(way);
});

test("#2380 a review card with no reviewer is approved when it is filed, under AREV too", async () => {
  const r = rig({ arevReview: true }), id = r.card("review", { reviewer: null });
  await r.done(id);
  expect(r.board.get(id)).toMatchObject({ state: "approved", reviewer: null });
});

const SETTLED = /was approved as a task that names no change.*Propose a new card.*request changes here/;
const evidence: [string, string, Record<string, unknown>][] = [
  ["a PR", USER, { repo, issue: 2, pr: 1 }], ["a local head", "codex", { localHead: A, localResult: "passed" }], ["a reviewed head", "claude", { reviewedHead: A }],
  ["a red-first pair", USER, { redFirst: { red: { source: "local", head: A, check: "bun test", result: "failed" }, green: { source: "local", head: "b".repeat(40), check: "bun test", result: "passed" } } }],
  ["a criteria checklist", USER, { criteria: { id: "issue-2", criteria: [{ id: "AC1", required: true, result: "verified", refs: [`sha256:${"0".repeat(64)}`] }] } }],
];

for (const reviewer of ["claude", null]) test(`#2380 AC6 an approval without a change takes no PR evidence and no new commit (${reviewer ?? "no reviewer"})`, async () => {
  const r = rig(), id = r.card("plan", { reviewer });
  await r.done(id);
  if (reviewer) await r.tasks.review(reviewer, id, "approved");
  const before = JSON.stringify(r.board.get(id));
  for (const [name, by, input] of evidence) expect(() => r.tasks.recordLifecycle(by === "claude" ? USER : by, id, input), name).toThrow(SETTLED);
  // The issue sync writes through the same place.
  expect(() => r.tasks.recordLifecycle("codex", id, { repo, pr: 1 }, undefined, undefined, true)).toThrow(SETTLED);
  for (const refs of [undefined, { commit: A }, { branch: "feat/x", commit: A }]) await expect(r.done(id, refs)).rejects.toThrow(SETTLED);
  expect(JSON.stringify(r.board.get(id))).toBe(before);
  // What is stored already, and the issue identity, can be recorded again.
  expect(r.tasks.recordLifecycle(USER, id, { repo, issue: 2 }).sdlc).toMatchObject({ repo, issue: 2 });
});

test("#2380 AC6 a change of mode does not open the approval to PR evidence", async () => {
  const before = rig(), id = before.card("plan");
  await before.done(id);
  await before.tasks.review("claude", id, "approved");
  for (const mode of ["advise", "off", "enforce"] as const) {
    const r = moded(mode, before.dir);
    expect(r.tasks.briefText(r.board.get(id)!), mode).toContain("Approved without a head");
    expect(() => r.tasks.recordLifecycle(USER, id, { repo, issue: 2, pr: 1 }), mode).toThrow(SETTLED);
    await expect(r.done(id, { commit: A }), mode).rejects.toThrow(SETTLED);
  }
});

test("#2380 AC6 after the reviewer requests changes the owner records the PR and files again, and its review needs the head", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  await r.tasks.review("claude", id, "approved");
  await r.tasks.review("claude", id, "changes_requested", "this needs a file change");
  expect(r.sent.findLast(envelope => envelope.to?.includes("codex"))?.body).toMatch(/withdrew approval.*without a commit if the task still names no change, or open and record its PR first/);
  r.tasks.recordLifecycle("claude", id, { repo, issue: 2, pr: 1 });
  r.tasks.recordLifecycle("codex", id, { localHead: A, localResult: "passed" });
  expect(await r.done(id, { branch: "feat/x", commit: A })).toContain("in_review");
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/current head has not been reviewed.*GitHub review approval missing/);
  expect(r.board.get(id)?.state).toBe("in_review");
  r.board.update(id, "claude", "approved", { state: "approved" }, undefined, { reviewedHead: A });
  // A reviewed head is an ordinary approval: its evidence stays writable.
  expect(r.tasks.recordLifecycle("codex", id, { localHead: A, localResult: "failed" }).sdlc?.localResult).toBe("failed");
});

test("#2380 a PR recorded while the card waits for review makes the approval owe its head", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  r.tasks.recordLifecycle(USER, id, { repo, issue: 2, pr: 1 });
  await expect(r.tasks.review("claude", id, "approved")).rejects.toThrow(/current head has not been reviewed.*GitHub review approval missing/);
  expect(r.board.get(id)?.state).toBe("in_review");
});

test("#2380 a head stored beside an approval without one never becomes the approved head", async () => {
  const r = rig(), id = r.card("plan");
  await r.done(id);
  await r.tasks.review("claude", id, "approved");
  const stored = { ...r.board.get(id)!.sdlc!, pr: 1, localHead: A, reviewedHead: A };
  r.board.update(id, USER, "lifecycle", { sdlc: stored });
  expect(approvalBinding(r.board.get(id)!)).toMatchObject({ latestHead: A, current: false });
  // An approval from before the kind was stored still reads the head its receipt has.
  const old = r.card("plan");
  for (const [event, state] of [["done", "in_review"], ["approved", "approved"]] as const) r.board.update(old, USER, event, { state });
  r.board.update(old, USER, "lifecycle", { sdlc: stored });
  expect(approvalBinding(r.board.get(old)!)).toMatchObject({ head: A, current: true });
});

test("#2380 a card is shown as settled without a PR only when the gate reads it so", async () => {
  const before = moded("advise"), tip = before.card("test", { reviewer: null }), legacy = before.card("plan"), headed = before.card("plan");
  await before.done(tip, { commit: A });
  for (const [event, state] of [["done", "in_review"], ["approved", "approved"]] as const) before.board.update(legacy, USER, event, { state });
  const r = moded("enforce", before.dir);
  await r.done(headed);
  await r.tasks.review("claude", headed, "approved");
  expect((await r.tasks.lifecycleStatus(headed)).display?.stage).toBe("evidence-only");
  r.board.update(headed, USER, "lifecycle", { sdlc: { ...r.board.get(headed)!.sdlc!, reviewedHead: A } });
  for (const id of [tip, legacy, headed]) for (const status of [await r.tasks.lifecycleStatus(id), r.tasks.publicView(r.board.get(id)!).lifecycle as SdlcStatus]) {
    expect(r.board.get(id)!.state).toBe("approved");
    expect(status.blockers).toContain("PR identity missing");
    expect(status.display?.stage).not.toBe("evidence-only");
    expect(status.display?.blockers).toContain("PR identity missing");
  }
});

test("#2380 a code-scope reviewer of a card without a change is asked about its outcome only", async () => {
  const r = rig({ reviewScope: () => "code" }), id = r.card("plan");
  await r.done(id);
  const request = r.sent.findLast(envelope => envelope.to?.includes("claude"))?.body ?? "";
  expect(request).toContain("no head, code or CI to read");
  expect(request).not.toContain("exact-head CI");
});

test("#2380 a worktree record the hub cannot read is not taken for an untouched worktree", async () => {
  const r = hosted(), id = r.card("test", { signals: ["needs_worktree"] });
  writeFileSync(join(await r.open(id), "a.txt"), "own work\n");
  writeFileSync(join(r.dir, "state.json"), "not json");
  await expect(r.done(id)).rejects.toThrow(/worktree record cannot be read/);
  expect(r.board.get(id)?.state).toBe("in_progress");
});

test("#2380 AC6 a held worktree is neither committed nor pushed for a card approved without a change", async () => {
  const r = hosted(), id = r.card("test", { signals: ["needs_worktree"] }), path = await r.open(id);
  await r.done(id);
  await r.tasks.review("claude", id, "approved");
  writeFileSync(join(path, "a.txt"), "late work\n");
  await expect(r.done(id)).rejects.toThrow(SETTLED);
  expect(hubGitSync(["-C", path, "status", "--porcelain"], { encoding: "utf8", timeout: 20_000 }).stdout).toContain("a.txt");
});
