import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, CLASSES, type TaskClass } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { DEFAULT_TASK_SWEEP } from "../src/hub/task-sweep.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { compactRow } from "../src/hub/task-list-page.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 as until } from "./helpers/until.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const origin = { projectId: "other-project", peer: "jcode" };
const review = { revision: 0, review: { scope: "full", reviewers: 1 }, ci: "full", reason: "reviewed steps and checks" };
const wait = "waiting for conductor triage";
const edit = { lastEditedAt: null, updatedAt: "2026-12-16T14:02:11Z" };

function rig(opts: { enforce?: boolean; noConductor?: boolean; offline?: boolean; otherPlanner?: boolean; cwd?: string } = {}) {
  const cwd = opts.cwd ?? mkdtempSync(join(tmpdir(), "triage-2498-"));
  const board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const roles: Record<string, string[]> = { claude: opts.noConductor ? ["planner"] : opts.otherPlanner ? ["conductor"] : ["conductor", "planner"], kimi: ["planner"], codex: ["implementer", "verifier"] };
  const messages: Envelope[] = [], notices: string[] = [];
  let automatic = false, closed = false;
  const tasks = new Tasks({ cwd, board, bus, roles, project: "here", repository: "owner/repo",
    routing: () => loadRouting(cwd), notify: text => notices.push(text),
    sweep: { ...DEFAULT_TASK_SWEEP, enabled: true, ready_min: 1, ladder_min: 1, auto_reassign: true },
    autoPull: () => automatic, autoPullUnreserved: () => true,
    sdlc: { config: () => sdlcConfig({ mode: opts.enforce ? "enforce" : "off", required_checks: ["gate"] }),
      gh: async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 7, state: "OPEN", createdAt: edit.updatedAt, ...edit } } } }) }) },
  });
  const close = () => { if (!closed) { closed = true; tasks.stopCiWatchers(); bus.closeJournal(); board.close(); } };
  cleanup.push(() => { close(); if (!opts.cwd) rmSync(cwd, { recursive: true, force: true }); });
  const publish = bus.publish.bind(bus);
  bus.publish = (env, ...rest) => { messages.push(env); return publish(env, ...rest); };
  const attach = (id: string) => bus.add({ id, state: "idle", start: async () => {}, stop: async () => {}, deliver: async () => {} });
  for (const id of Object.keys(roles)) if (id !== "claude" || !opts.offline) attach(id);
  const send = (cls: TaskClass = "implement", key = crypto.randomUUID(), issue?: number) =>
    tasks.handoffIn(origin, { title: "Shared work", class: cls, detail: "Do not quote my detail", handoffKey: key, ...(issue ? { issue } : {}) });
  const row = (id: number) => board.get(id)!;
  const reason = (id: number) => tasks.publicView(row(id)).handoffTriage;
  const auto = async () => { automatic = true; attach("pi"); await until(() => !tasks.autoPullsPending(), "auto pull drained"); };
  return { board, bus, tasks, cwd, roles, send, row, reason, auto, close, messages, notices };
}

test("#2498 all handoff classes wait for one conductor notice, with no offer or replay notice", async () => {
  const r = rig();
  for (const cls of CLASSES) {
    const key = crypto.randomUUID(), sent = await r.send(cls, key, cls === "test" ? 7 : undefined);
    expect(sent).toMatchObject({ state: "proposed", note: expect.stringContaining(wait) });
    expect(r.row(sent.task)).toMatchObject({ owner: null, planner: "claude" });
    expect(r.reason(sent.task)).toContain(wait);
    expect(compactRow(r.tasks.publicView(r.row(sent.task))).handoffTriage).toContain(wait);
    const input = r.messages.filter(e => e.kind === "task" && e.refs?.task === String(sent.task));
    expect(input).toHaveLength(1);
    expect(input[0]!.to).toEqual(["claude"]);
    for (const text of [String(sent.task), cls, "Shared work", origin.projectId, origin.peer, "hub_task_assign", "hub_plan_review", "hub_task_cancel"])
      expect(input[0]!.body).toContain(text);
    if (cls === "test") expect(input[0]!.body).toContain("#7");
    expect(input[0]!.body).not.toContain("Do not quote");
    const total = r.messages.length;
    expect(await r.send(cls, key, cls === "test" ? 7 : undefined)).toMatchObject({ task: sent.task, replayed: true });
    expect(r.messages).toHaveLength(total);
  }
  expect(r.board.list()).toHaveLength(CLASSES.length);
});

test("#2498 local planner rotation and old handoffs stay unchanged", async () => {
  const r = rig();
  const local = () => r.board.propose("user", { title: "ordinary", class: "test" });
  expect(new Set([local().planner, local().planner])).toEqual(new Set(["claude", "kimi"]));
  const old = r.board.proposeHandoff("hub", { class: "implement", title: "legacy row" }, origin).task;
  expect(r.reason(old.id)).toBeUndefined();
  expect((await r.tasks.assignTo(old.id, "codex")).owner).toBe("codex");
});

test("#2498 no conductor routes as before and later configuration leaves old rows alone", async () => {
  const r = rig({ noConductor: true });
  const sent = await r.send();
  expect(r.row(sent.task).owner).toBe("codex");
  r.roles.claude = ["conductor", "planner"];
  expect(r.reason(sent.task)).toBeUndefined();
});

test("#2498 restart, ready pass, auto pull and idle reassignment cannot offer held work", async () => {
  const first = rig({ offline: true });
  const { task } = await first.send();
  first.close();
  const r = rig({ offline: true, cwd: first.cwd });
  expect(r.reason(task)).toContain(wait);
  await r.tasks.releaseReady();
  await r.auto();
  for (const n of [1, 2, 3, 4]) await r.tasks.sweep(Date.now() + n * 120000);
  expect(r.row(task).owner).toBeNull();
  expect(r.notices.some(text => text.includes(wait))).toBe(true);
  expect(r.messages.filter(e => e.kind === "task" && e.to?.includes("codex"))).toEqual([]);
});

test("#2498 the triage refusal precedes owner and build checks with no write", async () => {
  const r = rig({ enforce: true });
  const { task } = await r.send("implement", crypto.randomUUID(), 7);
  const initial = r.row(task);
  await expect(r.tasks.acceptReviewed("codex", task)).rejects.toThrow(wait);
  expect(() => r.tasks.accept("codex", task)).toThrow(wait);
  await expect(r.tasks.assignTo(task, "codex", "codex", true)).rejects.toThrow(wait);
  expect(r.row(task)).toEqual(initial);
});

for (const by of ["claude", "user"]) {
  test("#2498 successful owner assignment ends triage by " + by, async () => {
    const r = rig();
    const { task } = await r.send();
    await expect(r.tasks.assignTo(task, "unknown", by)).rejects.toThrow();
    expect(r.reason(task)).toContain(wait);
    await r.tasks.assignTo(task, "codex", by);
    expect(r.row(task).owner).toBe("codex");
    expect(r.reason(task)).toBeUndefined();
  });
  test("#2498 cancellation ends triage by " + by, async () => {
    const r = rig();
    const { task } = await r.send();
    await r.tasks.cancel(task, by, { reason: "obsolete" });
    expect(r.row(task).state).toBe("cancelled");
    expect(r.reason(task)).toBeUndefined();
  });
  test("#2498 another planner can review but only triage by " + by + " releases to routing", async () => {
    const r = rig();
    const { task } = await r.send();
    await r.tasks.recordPlanReview("kimi", task, review);
    expect(r.row(task).sdlc?.planReview?.planner).toBe("kimi");
    expect(r.reason(task)).toContain(wait);
    expect(r.row(task).owner).toBeNull();
    await r.tasks.recordPlanReview(by, task, review);
    expect(r.reason(task)).toBeUndefined();
    expect(r.row(task).owner).toBe("codex");
  });
}
