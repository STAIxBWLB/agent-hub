import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, HOST_MERGE_ADOPTION, type Task } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import type { TaskWorktreePort } from "../src/hub/task-worktree.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";

// agent-hub#2380 AC4: the planner settles a leftover verifier card once the change it verifies is approved. Kimi proposes the cards, so the
// planner's older rule (its own untouched proposals) admits none of them.
const A = "a".repeat(40), B = "b".repeat(40), repo = "owner/repo", branch = "feat/high";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function rig(over: { roles?: Record<string, string[]>; advise?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-verifier-cancel-")), board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0, rostered: () => true });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); });
  const removed: number[] = [];
  const taskWorktree = { applies: () => true, describe: () => undefined, remove({ task }: { task: number }) { removed.push(task); return {}; } } as unknown as TaskWorktreePort;
  const tasks = new Tasks({ board, bus, cwd: dir, project: "verifier-cancel", repository: repo, taskWorktree, routing: () => loadRouting(dir), roles: { codex: ["planner"], ...over.roles }, notify: () => {},
    ...(over.advise ? { sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh: async () => ({ code: 1, stdout: "" }) } } : {}) });
  const change = (over: { tier?: "high" | "medium"; riskHead?: string; signals?: string[]; repo?: string; refsRepo?: string; noCommit?: boolean } = {}): Task => {
    const t = board.propose(USER, { title: "high change", class: "implement", refs: { branch, ...(over.noCommit ? {} : { commit: A }), ...(over.refsRepo ? { repo: over.refsRepo } : {}) }, plan: { paths: ["src/a.ts"] }, ...(over.signals ? { signals: over.signals } : {}) });
    board.update(t.id, "jcode", "accepted", { state: "in_progress", owner: "jcode", reviewer: USER });
    return board.update(t.id, "jcode", "done", { state: "in_review", sdlc: { stage: "review", repo: over.repo ?? repo, pr: 1, head: A, risk: { tier: over.tier ?? "high", head: over.riskHead ?? A, matched: 1 } } });
  };
  const later = (than: number): void => { while (Date.now() <= than) Bun.sleepSync(1); }; // A filing and an approval in one millisecond prove no order.
  const approve = (subject: Task, reviewedHead = A): Task => (later(Math.max(...board.list().flatMap(t => t.history.map(h => h.at)))), board.update(subject.id, USER, "approved", { state: "approved", sdlc: { ...subject.sdlc!, reviewedHead } }, undefined, { reviewedHead }));
  const filed = (repoName = repo, head = A, pr = 1) => ({ state: "in_review" as const, sdlc: { stage: "review" as const, repo: repoName, pr, head, risk: { tier: "high" as const, head, matched: 1 } } });
  const verifier = (over: { state?: Task["state"]; owner?: string; commit?: string; plan?: NonNullable<Task["plan"]>; cls?: "test" | "implement"; signals?: string[]; repo?: string; pr?: number } = {}): Task => {
    const t = board.propose("kimi", { title: "verify the change", class: over.cls ?? "test", refs: { branch, commit: over.commit ?? A, ...(over.repo ? { repo: over.repo } : {}) }, ...(over.plan ? { plan: over.plan } : {}), ...(over.signals ? { signals: over.signals } : {}) });
    if (over.state === "proposed") return t;
    const owner = over.owner ?? "kimi", live = board.update(t.id, owner, "accepted", { state: "in_progress", owner, reviewer: "claude" });
    return over.state === "in_progress" ? live : board.update(t.id, owner, "done", filed(over.repo, over.commit, over.pr));
  };
  const cancel = (card: Task, by = "codex", revision: number | undefined = card.history.length) => tasks.cancel(card.id, by, { reason: "verification no longer needed", ...(revision === undefined ? {} : { expectedFlowRevision: revision }) });
  const refusal = async (card: Task, by = "codex") => {
    const error = await cancel(card, by).then(() => undefined, e => e as Error);
    expect(error).toBeInstanceOf(PreEffectToolRefusal);
    expect(board.get(card.id)).toEqual(card);
    return error!.message;
  };
  return { board, tasks, later, change, approve, filed, verifier, cancel, refusal, removed };
}

const ordinary = "planner may cancel only its own";

test("the planner cancels a verifier card whose change is approved, and the note names the change", async () => {
  const r = rig(), open = r.change(), cards = [r.verifier(), r.verifier({ plan: { base: A } }), r.verifier({ repo: "Owner/Repo" })], change = r.approve(open);
  for (const card of cards) {
    const next = await r.cancel(card);
    expect(next).toMatchObject({ state: "cancelled", cancelled: { reason: "verification no longer needed" } });
    expect(next.history.at(-1)).toMatchObject({ by: "codex", event: "cancelled", note: `verification no longer needed (verified task #${change.id} is approved)` });
  }
  expect(r.board.get(change.id)).toEqual(change);
  expect(r.removed).toEqual([]); // The tool says a cancellation leaves worktrees in place.
});

test("the cancellation needs the current flow revision and the planner role", async () => {
  const r = rig(), open = r.change(), card = r.verifier(); r.approve(open);
  const missing = await r.tasks.cancel(card.id, "codex", { reason: "done" }).then(() => undefined, e => e as Error);
  expect(missing?.message).toContain(`requires revision ${card.history.length}`);
  await expect(r.cancel(card, "codex", card.history.length - 1)).rejects.toThrow("revision");
  expect(await r.refusal(card, "kimi")).toContain("planning requires a person or configured planner role");
});

test("while the change is open the refusal names it, and one open change outranks an approved one", async () => {
  const r = rig(), first = r.change(), open = r.change(), card = r.verifier(); r.approve(first);
  expect(await r.refusal(card)).toBe(`task #${card.id} verifies task #${open.id}, which is in_review; the planner may cancel it once task #${open.id} is approved. Check hub_task_show ${open.id}. The person can run ahub task cancel ${card.id} --reason <text>`);
  const led = rig({ roles: { claude: ["conductor"] } }), live = led.change(), waiting = led.verifier();
  expect(await led.refusal(waiting)).toContain(`Check hub_task_show ${live.id}. Ask the configured conductor claude to inspect task #${waiting.id} and use hub_task_cancel`);
});

test("a card that is not this change's filed verifier keeps the older refusal", async () => {
  const overs: Parameters<ReturnType<typeof rig>["verifier"]>[0][] = [{ commit: B }, { plan: { paths: ["test/own.test.ts"] } }, { plan: { base: B } }, { plan: { out_of_scope: ["src/a.ts"] } }, { cls: "implement" },
    { pr: 2 }, { owner: "jcode" }, { owner: USER }, { state: "in_progress" }, { state: "proposed" }];
  for (const over of overs) {
    const r = rig(), open = r.change(), card = r.verifier(over); r.approve(open);
    expect(await r.refusal(card)).toContain(ordinary);
  }
});

test("only a high risk recorded at the card's own commit makes a change one that is verified", async () => {
  for (const over of [{ tier: "medium" }, { riskHead: B }] as const) {
    const r = rig(), open = r.change(over), card = r.verifier(); r.approve(open);
    expect(await r.refusal(card)).toContain(ordinary);
  }
});

test("a test filed after the approval is new work, also when its card was filed for an older commit before", async () => {
  const r = rig(), open = r.change(), started = r.verifier({ state: "in_progress" }), older = r.verifier({ commit: B }); r.approve(open);
  await Bun.sleep(2);
  const late = r.board.update(started.id, "kimi", "done", r.filed());
  r.board.update(older.id, "claude", "changes_requested", { state: "changes_requested" });
  r.board.update(older.id, "kimi", "accepted", { state: "in_progress" });
  const again = r.board.update(older.id, "kimi", "done", { ...r.filed(), refs: { ...older.refs, commit: A } });
  for (const card of [late, again, r.verifier()]) expect(await r.refusal(card)).toContain(ordinary);
});

test("only the head the approval names settles a card, so an adopted or moved head keeps the older one", async () => {
  const moved = rig(), a = moved.change(), first = moved.verifier(); moved.approve(a, B);
  expect(await moved.refusal(first)).toContain(ordinary);
  for (const [head, settles] of [[B, false], [A, true]] as const) {
    const r = rig(), open = r.change(), card = r.verifier();
    r.later(card.history.at(-1)!.at);
    r.board.adoptMerge(open.id, USER, { ...open.sdlc!, head, mergeReadback: { repo, pr: 1, head, at: Date.now(), state: "merged" } }, head, open.history.length, HOST_MERGE_ADOPTION);
    if (settles) expect(await r.cancel(card)).toMatchObject({ state: "cancelled" });
    else expect(await r.refusal(card)).toContain(ordinary);
  }
});

test("a card filed for the project is never matched to a fork's change", async () => {
  const r = rig(), open = r.change({ repo: "fork/repo" }), card = r.verifier(), named = r.verifier({ repo: "fork/repo" }); r.approve(open);
  expect(await r.refusal(card)).toContain(ordinary);
  expect(await r.cancel(named)).toMatchObject({ state: "cancelled" });
});

test("an approval does not follow the change to another PR", async () => {
  const r = rig(), open = r.change(), other = r.verifier({ pr: 2 }), own = r.verifier(), change = r.approve(open);
  expect(await r.refusal(other)).toContain(ordinary);
  const relinked = await r.tasks.recordSdlc("jcode", change.id, { pr: 2 });
  expect(relinked).toMatchObject({ state: "approved", sdlc: { pr: 2, risk: { tier: "high", head: A } } });
  for (const card of [other, own]) expect(await r.refusal(card)).toContain(ordinary);
  // The person may name the reviewed head in the same call, which puts it back on the receipt. The approval was still for the first PR.
  await r.tasks.recordSdlc("jcode", change.id, { pr: 1 });
  expect(await r.tasks.recordSdlc(USER, change.id, { pr: 2, reviewedHead: A })).toMatchObject({ state: "approved", sdlc: { pr: 2, reviewedHead: A } });
  for (const card of [other, own]) expect(await r.refusal(card)).toContain(ordinary);
  // Back on the PR it was approved for, the approval counts again.
  await r.tasks.recordSdlc("jcode", change.id, { pr: 1 });
  expect(await r.cancel(own)).toMatchObject({ state: "cancelled" });
});

test("a filing does not follow the card to another PR", async () => {
  const r = rig(), open = r.change(), card = r.verifier({ pr: 2 }); r.approve(open);
  const relinked = await r.tasks.recordSdlc("kimi", card.id, { pr: 1 });
  expect(relinked).toMatchObject({ state: "in_review", sdlc: { pr: 1, risk: { tier: "high", head: A } } });
  expect(await r.refusal(relinked)).toContain(ordinary);
});

test("an approval filed without a head counts for the commit under review", async () => {
  for (const advise of [false, true]) {
    const r = rig({ advise }), open = r.change(), card = r.verifier();
    r.later(card.history.at(-1)!.at);
    const change = await r.tasks.review(USER, open.id, "approved");
    expect(change).toMatchObject({ state: "approved" });
    expect(change.sdlc?.reviewedHead).toBeUndefined();
    expect(change.history.findLast(h => h.event === "approved")?.settledFor).toEqual({ repo, pr: 1, head: A });
    expect(await r.cancel(card)).toMatchObject({ state: "cancelled" });
  }
});

test("a filing or approval without the recorded PR and head, as an older hub wrote them, settles nothing", async () => {
  for (const event of ["approved", "done"]) {
    const r = rig(), open = r.change(), card = r.verifier(), change = r.approve(open), row = event === "done" ? card : change;
    const history = row.history.map(({ settledFor, ...entry }) => entry.event === event ? entry : { ...entry, ...(settledFor ? { settledFor } : {}) });
    (r.board as unknown as { db: Database }).db.query("UPDATE tasks SET history = ? WHERE id = ?").run(JSON.stringify(history), row.id);
    expect(await r.refusal(r.board.get(card.id)!)).toContain(ordinary);
  }
});

test("a change approved by its own filing after a reopen has no approval to settle a card", async () => {
  const r = rig(), open = r.change(), card = r.verifier(), change = r.approve(open);
  r.board.update(change.id, USER, "changes_requested", { state: "changes_requested" }, undefined, {}, change.history.length);
  r.board.update(change.id, "jcode", "accepted", { state: "in_progress", reviewer: null });
  expect(r.board.update(change.id, "jcode", "done", { state: "approved" })).toMatchObject({ state: "approved" });
  expect(await r.refusal(card)).toContain(ordinary);
});

test("private work records no PR or head on its filing and approval", () => {
  const r = rig(), change = r.approve(r.change({ signals: ["pii"] }));
  expect(change.state).toBe("approved");
  expect(change.history.some(h => h.settledFor)).toBe(false);
});

test("a card whose own risk was read at another head needs a new filing", async () => {
  const r = rig(), open = r.change(), started = r.verifier({ state: "in_progress" });
  const filed = r.filed(), card = r.board.update(started.id, "kimi", "done", { ...filed, sdlc: { ...filed.sdlc, risk: { ...filed.sdlc.risk, head: B } } });
  r.approve(open);
  expect(await r.refusal(card)).toContain(ordinary);
});

test("a change whose repository differs from its receipt is not the one this card verifies", async () => {
  const fork = rig(), moved = fork.change({ refsRepo: "fork/repo" }), card = fork.verifier(); fork.approve(moved);
  expect(await fork.refusal(card)).toContain(ordinary);
  const same = rig(), open = same.change({ refsRepo: "Owner/Repo" }), named = same.verifier(); same.approve(open);
  expect(await same.cancel(named)).toMatchObject({ state: "cancelled" });
});

test("a filing and an approval in the same millisecond prove no order", async () => {
  const now = Date.now, r = rig();
  try {
    const at = now(); Date.now = () => at;
    const open = r.change(), card = r.verifier();
    r.board.update(open.id, USER, "approved", { state: "approved", sdlc: { ...open.sdlc!, reviewedHead: A } });
    expect(await r.refusal(card)).toContain(ordinary);
  } finally { Date.now = now; }
});

test("a change that filed no commit is not matched from its receipt head", async () => {
  const r = rig(), open = r.change({ noCommit: true }), card = r.verifier(); r.approve(open, A);
  expect(await r.refusal(card)).toContain(ordinary);
});

test("private work is never matched or named", async () => {
  const hidden = rig(), secret = hidden.change({ signals: ["pii"] }), leftover = hidden.verifier(); hidden.approve(secret);
  expect(await hidden.refusal(leftover)).not.toContain(`#${secret.id}`);
  const r = rig(), open = r.change(), card = r.verifier({ signals: ["pii"] }); r.approve(open);
  expect(await r.refusal(card)).not.toContain("verifies task");
});
