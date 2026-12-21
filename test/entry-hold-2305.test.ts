import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Task } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { DEFAULT_TASK_SWEEP, nextSweep } from "../src/hub/task-sweep.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 as until } from "./helpers/until.ts";

const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
const date = "2026-12-16T14:02:11Z";
const link = { repo: "owner/repo", issue: 7 };
const edit = { lastEditedAt: null, updatedAt: date };
const reviewed = { planner: "claude", planningRevision: 0, recordedAt: 1,
  issue: { ...link, state: "OPEN" as const, editedAt: date, lastEditedAt: null } };
const episodes = (task: Task) => task.history.filter(h => h.event === "ready held").map(h => h.hold?.code);
function rig(mode: "enforce" | "advise" | "off" = "enforce", cwd = mkdtempSync(join(tmpdir(), "entry-2305-")), implementers?: string[]) {
  const board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 }), notices: string[] = [];
  const control = { auto: false, reads: 0, limit: 2, issueState: "OPEN", now: Date.now() };
  const tasks = new Tasks({ cwd, board, bus, project: "entry",
    routing: () => {
      const routing = loadRouting(cwd);
      return implementers ? { ...routing, classes: { ...routing.classes, implement: { ...routing.classes.implement, peers: implementers } } } : routing;
    },
    roles: { claude: ["planner"], codex: ["implementer"], kimi: ["implementer"] }, notify: text => notices.push(text),
    autoPull: () => control.auto, autoPullUnreserved: () => true, wipLimit: () => control.limit, now: () => control.now,
    sweep: { ...DEFAULT_TASK_SWEEP, enabled: true, ready_min: 1, auto_reassign: true },
    sdlc: { config: () => sdlcConfig({ mode, required_checks: ["gate"] }), gh: async () => {
      control.reads++;
      return { code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 7, state: control.issueState, createdAt: date, ...edit } } } }) };
    } } });
  const attach = (ids = ["claude", "codex"]) => {
    for (const id of ids) bus.add({ id, state: "idle", start: async () => {}, stop: async () => {}, deliver: async () => {} });
  };
  let closed = false;
  const close = () => { if (!closed) { closed = true; tasks.stopCiWatchers(); bus.closeJournal(); board.close(); } };
  clean.push(() => { close(); rmSync(cwd, { recursive: true, force: true }); });
  const card = (backlog: boolean, reserved?: string, deps?: number[]) => {
    const task = board.propose("user", { title: "build", class: "implement", planner: "claude", backlog, reserved, deps });
    board.update(task.id, "user", "lifecycle", { sdlc: { stage: "build", ...link, planReview: reviewed } });
    return task.id;
  };
  const accept = (id: number) => tasks.acceptSpec("user", id, { ...link, edit });
  const flush = async () => { await until(() => !tasks.autoPullsPending(), "entry readiness drained"); };
  return { cwd, board, bus, tasks, notices, control, card, attach, accept, close, flush, row: (id: number) => board.get(id)! };
}

for (const [kind, backlog, reserved] of [["reserved", true, "codex"], ["unreserved", true, undefined], ["fill", false, undefined]] as const) {
  test(`#2305 ${kind} skips unaccepted work before pulling or offering, then wakes once`, async () => {
    const r = rig(), id = r.card(backlog, reserved);
    r.control.auto = true;
    r.attach();
    await r.flush();
    expect(r.row(id).owner).toBeNull();
    expect(r.row(id).state).toBe(backlog ? "backlog" : "proposed");
    expect(r.row(id).reserved ?? undefined).toBe(reserved);
    expect(r.row(id).history.filter(h => ["assigned", "backlog pulled", "declined"].includes(h.event))).toHaveLength(0);
    expect(episodes(r.row(id))).toEqual(["spec-unaccepted"]);
    expect(r.control.reads).toBe(0);
    const waiting = r.row(id);
    expect(nextSweep(waiting, { ...DEFAULT_TASK_SWEEP, enabled: true }, Date.now() + 7200000)).toBeUndefined();
    for (let i = 0; i < 10; i++) await r.tasks.releaseReady();
    await r.flush();
    expect(r.row(id)).toEqual(waiting);
    expect(await r.tasks.sweep(Date.now() + 7200000)).toEqual([]);
    r.accept(id);
    await r.flush();
    expect(r.row(id).owner).toBe("codex");
    expect(r.row(id).history.filter(h => h.event === "assigned")).toHaveLength(1);
    expect(r.row(id).history.filter(h => h.event === "backlog pulled")).toHaveLength(backlog ? 1 : 0);
    const offered = r.row(id);
    r.accept(id);
    await r.tasks.releaseReady();
    await r.flush();
    expect(r.row(id)).toEqual(offered);
  });
}

test("#2305 a new reason starts a new episode and the idle ladder waits for the person", async () => {
  const r = rig();
  r.attach();
  const task = await r.tasks.propose("user", { title: "new build", class: "implement" });
  const id = task.id;
  expect(episodes(r.row(id))).toEqual(["spec-unrecorded"]);
  expect(r.tasks.explain(id).join(" ")).toContain("hub_sdlc_record");
  r.board.update(id, "user", "lifecycle", { sdlc: { stage: "build", ...link } });
  await r.flush();
  for (let i = 0; i < 10; i++) await r.tasks.releaseReady();
  expect(episodes(r.row(id))).toEqual(["spec-unrecorded", "spec-unaccepted"]);
  expect(await r.tasks.sweep(Date.now() + 7200000)).toEqual([]);
  r.accept(id);
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unrecorded", "spec-unaccepted", "plan-unreviewed"]);
  expect(r.row(id).owner).toBeNull();
  await r.tasks.recordPlanReview("claude", id, { revision: 0, reason: "reviewed", ci: "full", review: { scope: "full", reviewers: 1 } });
  await r.flush();
  expect(r.row(id).owner).toBe("codex");
  expect(r.row(id).history.filter(h => h.event === "assigned")).toHaveLength(1);
});

test("#2305 restart keeps one episode, and a priority edit invalidates the plan at release", async () => {
  const a = rig(), id = a.card(true, "codex");
  a.control.auto = true; a.attach(); await a.flush();
  const before = a.row(id);
  a.close();
  const b = rig("enforce", a.cwd);
  b.control.auto = true; b.attach(); await b.flush();
  expect(b.row(id)).toEqual(before);
  b.board.plan(id, "user", { priority: 1 }, 0, "actual change");
  b.accept(id); await b.flush();
  expect(b.row(id).state).toBe("backlog");
  expect(b.row(id).planningRevision).toBe(1);
  expect(episodes(b.row(id))).toEqual(["spec-unaccepted", "plan-unreviewed"]);
  expect(await b.tasks.planReviewGap(b.row(id))).toContain("planning revision");
});

for (const mode of ["off", "advise"] as const) test(`#2305 ${mode} keeps ordinary automatic offers`, async () => {
  const r = rig(mode), id = r.card(true, "codex");
  r.control.auto = true; r.attach(); await r.flush();
  expect(r.row(id).owner).toBe("codex");
  expect(episodes(r.row(id))).toEqual([]);
});

test("#2305 a dependency, an excluded reservation or a full owner still prevents automatic release", async () => {
  for (const reason of ["dependency", "excluded", "capacity"]) {
    const r = rig();
    const other = r.board.propose("user", { title: "other work", class: "summarize" });
    r.board.update(other.id, "user", "assigned", { owner: "codex" });
    const id = r.card(true, "codex", reason === "dependency" ? [other.id] : undefined);
    if (reason === "capacity") r.control.limit = 1;
    if (reason === "excluded") r.board.update(id, "codex", "declined", {}, "not this peer", { from: "codex" });
    r.control.auto = true;
    r.attach();
    await r.flush();
    r.accept(id);
    await r.flush();
    const row = r.row(id);
    expect(row.owner, reason).toBeNull();
    expect(row.state, reason).toBe("backlog");
    expect(row.reserved).toBe("codex");
    expect(row.history.some(h => h.event === "assigned" || h.event === "backlog pulled")).toBe(false);
  }
});

test("#2305 an untouched return preserves backlog, reservation and the missing acceptance across restart", async () => {
  const a = rig();
  a.attach();
  const id = a.card(true, "codex");
  const initial = a.row(id);
  a.board.pullAssigned(id, "hub", "codex", 0, "prior planner pull", false, null, "offer", {}, initial.history.length);
  const old = await a.tasks.decline("codex", id, "at capacity", true);
  expect(old.state).toBe("backlog");
  expect(old.planningRevision).toBe(2);
  a.close();
  const b = rig("enforce", a.cwd);
  b.control.auto = true;
  b.attach();
  await b.flush();
  const held = b.row(id);
  expect(held.reserved).toBe("codex");
  expect(held.state).toBe("backlog");
  expect(held.planningRevision).toBe(2);
  expect(episodes(held)).toEqual(["spec-unaccepted"]);
  expect(held.history.slice(old.history.length).map(h => h.event)).toEqual(["ready held"]);
  for (let i = 0; i < 10; i++) await b.tasks.releaseReady();
  expect(b.row(id)).toEqual(held);
});

test("#2305 a changed link stays held and a second ready card can use the free slot", async () => {
  const r = rig();
  const first = r.card(true, "codex"), second = r.card(true, "codex");
  r.accept(second);
  r.control.auto = true;
  r.attach();
  await r.flush();
  expect(r.row(first).state).toBe("backlog");
  expect(r.row(second).owner).toBe("codex");
  r.accept(first);
  r.board.plan(first, "user", { sdlc: { repo: "owner/other", issue: 8 } }, 0, "relink", false, { stage: "build", repo: "owner/other", issue: 8 });
  await r.flush();
  expect(r.row(first).sdlc?.acceptance).toBeUndefined();
  expect(r.row(first).state).toBe("backlog");
  expect(r.row(first).history.some(h => h.event === "assigned")).toBe(false);
});

test("#2305 a spec hold cannot keep a declined task with its only implementer", async () => {
  const r = rig(), id = r.card(false);
  r.attach();
  await r.tasks.assignTo(id, "codex", "user", true);
  r.control.auto = true;
  const declined = await r.tasks.decline("codex", id, "cannot take this work");
  expect(declined.owner).toBeNull();
  expect(r.row(id).history.filter(h => h.event === "unassigned")).toHaveLength(1);
  await r.tasks.releaseReady();
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted"]);
  r.accept(id);
  await r.flush();
  expect(r.row(id).owner).toBeNull();
});

test("#2305 a spec hold lets an offline owner move without granting build entry", async () => {
  const r = rig(), id = r.card(false);
  r.board.update(id, "user", "assigned", { owner: "kimi" });
  r.attach();
  const moved = await r.tasks.releaseFromGone("kimi", 31);
  expect(moved.map(m => [m.id, m.to])).toEqual([[id, "codex"]]);
  expect(r.row(id).owner).toBe("codex");
  await expect(r.tasks.acceptReviewed("codex", id)).rejects.toThrow("spec not accepted");
  expect(r.row(id).state).toBe("proposed");
});

test("#2305 a released hold whose offer reaches no owner records readiness, and the same reason later is a new episode", async () => {
  const r = rig();
  r.control.limit = 1;
  const other = r.board.propose("user", { title: "other work", class: "summarize" });
  r.board.update(other.id, "user", "assigned", { owner: "codex" });
  const id = r.card(false);
  r.control.auto = true;
  r.attach();
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted"]);
  r.accept(id);
  await r.flush();
  expect(r.row(id).owner).toBeNull();
  expect(r.row(id).history.at(-1)?.event).toBe("ready");
  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(1);
  const settled = r.notices.length;
  for (let i = 0; i < 3; i++) await r.tasks.releaseReady();
  await r.flush();
  expect(r.notices).toHaveLength(settled);
  r.board.plan(id, "user", { sdlc: { repo: "owner/other", issue: 8 } }, 0, "relink", false, { stage: "build", repo: "owner/other", issue: 8 });
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted", "spec-unaccepted"]);
  expect(r.notices.filter(n => n.includes("is ready but held"))).toHaveLength(2);
});

test("#2305 a missing plan still blocks the next offer after the owner declines", async () => {
  const r = rig(), id = r.card(false);
  r.attach();
  await r.tasks.assignTo(id, "codex", "user", true);
  r.board.update(id, "user", "lifecycle", { sdlc: { stage: "build", ...link } });
  const declined = await r.tasks.decline("codex", id, "cannot continue");
  expect(declined.owner).toBeNull();
  expect(episodes(declined)).toEqual(["spec-unaccepted"]);
  r.accept(id);
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted", "plan-unreviewed"]);
  expect(r.row(id).owner).toBeNull();
});

test("#2305 a released dependency-free entry retries when capacity returns without auto pull", async () => {
  const r = rig(), id = r.card(false);
  const other = r.board.propose("user", { title: "occupies the only slot", class: "summarize" });
  r.board.update(other.id, "user", "assigned", { owner: "codex" });
  r.control.limit = 1;
  r.control.auto = true;
  r.attach();
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted"]);
  r.control.auto = false;
  r.accept(id);
  await r.flush();
  expect(r.row(id).owner).toBeNull();
  expect(r.row(id).history.at(-1)?.event).toBe("ready");

  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(1);
  r.close();
  const resumed = rig("enforce", r.cwd);
  resumed.attach();
  await resumed.tasks.releaseReady();
  expect(resumed.row(id).owner).toBe("codex");
  expect(resumed.row(id).history.filter(h => h.event === "ready")).toHaveLength(2);
  expect(resumed.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(0);
});

test("#2305 an unchanged live plan gap keeps the same entry hold until the issue reopens", async () => {
  const r = rig(), id = r.card(false);
  r.control.auto = true;
  r.attach();
  await r.flush();
  r.control.issueState = "CLOSED";
  r.accept(id);
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted", "plan-unreviewed"]);
  const history = r.row(id).history;
  for (let i = 0; i < 10; i++) await r.tasks.releaseReady();
  expect(r.row(id).history).toEqual(history);
  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(0);

  r.control.issueState = "OPEN";
  await r.tasks.releaseReady();
  expect(r.row(id).owner).toBe("codex");
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted", "plan-unreviewed"]);
  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(1);
});

test("#2305 a released dependent does not repeat readiness notices while the only owner is full", async () => {
  const r = rig();
  const dependency = r.board.propose("user", { title: "finished prerequisite", class: "summarize" });
  r.board.update(dependency.id, "user", "accepted", { state: "in_progress" });
  r.board.update(dependency.id, "user", "approved", { state: "approved" });
  const other = r.board.propose("user", { title: "occupies the only slot", class: "summarize" });
  r.board.update(other.id, "user", "assigned", { owner: "codex" });
  const id = r.card(false, undefined, [dependency.id]);
  r.control.limit = 1;
  r.control.auto = true;
  r.attach();
  await r.flush();
  r.accept(id);
  await r.flush();
  expect(r.row(id).owner).toBeNull();
  for (let i = 0; i < 3; i++) await r.tasks.releaseReady();
  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(1);
  expect(r.notices.filter(n => n.includes("no peer can take it"))).toHaveLength(1);
});

test("#2305 a slot fill announces the release after a future-start card becomes eligible", async () => {
  const r = rig(), id = r.card(false);
  r.control.auto = true;
  r.attach(["claude"]);
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted"]);
  const scheduled = r.board.plan(id, "user", { plannedStart: r.control.now + 1000 }, 0);
  r.board.update(id, "user", "lifecycle", { sdlc: { stage: "build", ...link, planReview: { ...reviewed, planningRevision: scheduled.planningRevision ?? 0 } } });
  r.accept(id);
  await r.flush();
  expect(r.row(id).owner).toBeNull();
  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(0);

  r.control.now += 1000;
  r.attach(["codex"]);
  await r.flush();
  expect(r.row(id).owner).toBe("codex");
  expect(r.notices.filter(n => n.includes("is ready: what it waited for is approved"))).toHaveLength(1);
});

for (const fullOnRelease of [true, false]) test(`#655 an entry with a reservation waits for its owner's capacity ${fullOnRelease ? "at release" : "on retry"}`, async () => {
  const r = rig("enforce", undefined, ["codex", "kimi"]), id = r.card(false, "codex");
  const other = r.board.propose("user", { title: "occupies the reserved owner's slot", class: "summarize" });
  r.control.limit = 1;
  r.control.auto = true;
  if (fullOnRelease) r.board.update(other.id, "user", "assigned", { owner: "codex" });
  r.attach(fullOnRelease ? ["claude", "codex", "kimi"] : ["claude"]);
  await r.flush();
  expect(episodes(r.row(id))).toEqual(["spec-unaccepted"]);

  r.control.auto = false;
  r.accept(id);
  await r.flush();
  if (!fullOnRelease) {
    expect(r.row(id).history.at(-1)?.event).toBe("ready");
    r.board.update(other.id, "user", "assigned", { owner: "codex" });
    r.attach(["codex", "kimi"]);
  }
  for (let i = 0; i < 3; i++) await r.tasks.releaseReady();
  expect(r.row(id).owner).toBeNull();
  expect(r.row(id).reserved).toBe("codex");
  expect(r.row(id).history.at(-1)?.event).toBe("ready held");
  expect(r.notices.filter(n => n.includes("reserved owner codex is at its planner WIP cap"))).toHaveLength(1);

  r.control.limit = 2;
  await r.tasks.releaseReady();
  expect(r.row(id).owner).toBe("codex");
});
