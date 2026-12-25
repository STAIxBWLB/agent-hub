import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { attentionCommand } from "../src/cli/attention.ts";
import { Board } from "../src/hub/board.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { TaskWorktreePort } from "../src/hub/task-worktree.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "cancel-2464-")), board = new Board(join(cwd, "hub.db"));
  const state = { roster: true, held: false, removed: false, onScreen: () => {} };
  const roles = { claude: ["conductor", "planner"], codex: ["implementer"] };
  const bus = new Bus({ batchMs: 0, rostered: peer => peer !== "claude" || state.roster });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  const routing = loadRouting(cwd);
  routing.signals.pii_screen = "local";
  routing.constraints.pii = "local_only";
  const tasks = new Tasks({ board, bus, cwd, project: "fixture", roles, routing: () => routing, notify() {},
    cancellationHeld: () => state.held, piiScreen: async () => { state.onScreen(); return { label: "clear", ms: 0 }; },
    taskWorktree: { applies: () => true, describe: (peer: string) => ({ path: join(cwd, peer, "work"), branch: peer === "kimi" ? "second" : "topic", base: "a".repeat(40) }),
      remove() { state.removed = true; return {}; } } as unknown as TaskWorktreePort });
  return { tasks, board, bus, state, roles };
}

for (const state of ["backlog", "proposed", "in_progress", "in_review", "changes_requested"] as const) {
  test(`#2464 direct conductor cancellation of ${state} preserves work and dependent blocks`, async () => {
    const f = fixture();
    let task = f.board.propose("hub", { title: "duplicate", class: "implement", backlog: state === "backlog" });
    const started = state !== "backlog" && state !== "proposed";
    if (started) {
      task = f.board.update(task.id, "user", "assigned", { owner: "codex", reviewer: "kimi" });
      task = f.board.update(task.id, "codex", "accepted", { state: "in_progress", refs: { branch: "topic", commit: "a".repeat(40) } });
      if (state !== "in_progress") task = f.board.update(task.id, "codex", "done", { state: "in_review" });
      if (state === "changes_requested") task = f.board.update(task.id, "kimi", state, { state });
      await expect(f.tasks.cancel(task.id, "claude", { reason: "duplicate" })).rejects.toThrow("revision");
      expect(f.board.get(task.id)).toEqual(task);
    }
    if (started) f.bus.pause("codex");
    const child = f.board.propose("user", { title: "blocked", class: "implement", deps: [task.id] });
    const result = await f.tasks.cancel(task.id, "claude", { reason: "duplicate", supersededBy: "#42", expectedFlowRevision: started ? task.history.length : undefined });
    expect(result.state).toBe("cancelled");
    expect(result.history.at(-1)).toMatchObject({ event: "cancelled", by: "claude", cancellationRevision: task.history.length, supersededBy: "#42" });
    expect(result.cancelled).toMatchObject({ reason: "duplicate", supersededBy: "#42", flowRevision: task.history.length + 1 });
    expect(f.state.removed).toBe(false);
    if (started) {
      expect(f.bus.isPaused("codex")).toBe(true);
      expect(f.tasks.cancellationView(result).remaining).toMatchObject({ branch: "topic", commit: "a".repeat(40), worktree: expect.stringContaining("work"), possibleRunningOwner: "codex", blocked: [child.id] });
    }
    expect(f.board.get(child.id)?.deps).toEqual([task.id]);
    await expect(f.tasks.cancel(task.id, "claude", { reason: "again" })).rejects.toThrow("already cancelled");
  });
}

test("#2464 conductor unassignment keeps the cancellation hint and permits direct cancellation", async () => {
  const { tasks, board } = fixture();
  const task = board.propose("claude", { title: "duplicate", class: "implement" });
  board.update(task.id, "user", "assigned", { owner: "codex" });
  const cleared = await tasks.unassign(task.id, "claude");
  expect(cleared.history.at(-1)).toMatchObject({ by: "claude", conductorManual: true });
  await expect(tasks.cancel(task.id, "codex", { reason: "duplicate" })).rejects.toThrow("Ask the configured conductor claude");
  expect((await tasks.cancel(task.id, "claude", { reason: "duplicate" })).state).toBe("cancelled");
});

test("#2464 person unassignment blocks cancellation until an explicit reassignment", async () => {
  const { tasks, board } = fixture();
  const task = board.propose("hub", { title: "held", class: "implement" });
  board.update(task.id, "user", "assigned", { owner: "codex" });
  const held = await tasks.unassign(task.id, "user");
  await expect(tasks.cancel(task.id, "claude", { reason: "duplicate" })).rejects.toThrow("only the person");
  expect(board.get(task.id)).toEqual(held);
  board.update(task.id, "user", "assigned", { owner: "codex" });
  await tasks.unassign(task.id, "claude");
  expect((await tasks.cancel(task.id, "claude", { reason: "duplicate" })).state).toBe("cancelled");
});

test("#2464 cancellation reports a retained worktree after its owner declines", async () => {
  const { tasks, board } = fixture();
  const task = board.propose("hub", { title: "obsolete", class: "implement" });
  board.update(task.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  const declined = board.update(task.id, "codex", "declined", { owner: null, state: "proposed" });
  const cancelled = await tasks.cancel(task.id, "claude", { reason: "duplicate", expectedFlowRevision: declined.history.length });
  expect(tasks.cancellationView(cancelled).remaining).toEqual({ branch: "topic", worktree: expect.stringContaining("work"), blocked: [] });
});

test("#2464 a declined owner with evidence requires the current revision", async () => {
  const { tasks, board } = fixture();
  const task = board.propose("codex", { title: "superseded", class: "implement" });
  board.update(task.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  const declined = board.update(task.id, "codex", "declined", { owner: null, state: "proposed", refs: { branch: "topic", commit: "b".repeat(40) } });
  await expect(tasks.cancel(task.id, "claude", { reason: "duplicate" })).rejects.toThrow(/revision 3.*proposed.*owner.*branch.*commit/);
  await expect(tasks.cancel(task.id, "claude", { reason: "duplicate", expectedFlowRevision: 2 })).rejects.toThrow("revision changed");
  expect(board.get(task.id)).toEqual(declined);
  expect((await tasks.cancel(task.id, "claude", { reason: "duplicate", expectedFlowRevision: 3 })).state).toBe("cancelled");
});

for (const change of ["other", "remote", "private", "reserved", "unassigned", "owner", "roster", "lost", "held", "approved"]) {
  test(`#2464 no cancellation after ${change} exclusion`, async () => {
    const f = fixture();
    let t = f.board.propose("claude", { title: "guard", class: "implement", signals: change === "private" ? ["pii"] : [] });
    if (change === "reserved") t = f.board.update(t.id, "user", "reserved", { reserved: "codex" });
    if (change === "unassigned") t = f.board.update(t.id, "user", "unassigned", { owner: null });
    if (change === "owner") t = f.board.update(t.id, "user", "assigned", { owner: "user" });
    if (change === "approved") {
      f.board.update(t.id, "codex", "accepted", { state: "in_progress", owner: "codex" });
      t = f.board.update(t.id, "codex", "done", { state: "approved" });
    }
    if (change === "roster") f.state.roster = false;
    if (change === "lost") f.state.onScreen = () => { f.roles.claude = ["planner"]; };
    if (change === "held") f.state.onScreen = () => { f.state.held = true; };
    await expect(f.tasks.cancel(t.id, change === "other" ? "codex" : change === "remote" ? "claude@other" : "claude",
      { reason: "obsolete", expectedFlowRevision: t.history.length })).rejects.toThrow();
    expect(f.board.get(t.id)).toEqual(t);
  });
}

test("#2464 person-run work and recovery holds cannot be overridden by a conductor", async () => {
  const { tasks, board, bus } = fixture();
  const card = board.propose("user", { title: "person leg", class: "implement", backlog: true });
  board.plan(card.id, "user", { needsPerson: true }, 0);
  await expect(tasks.cancel(card.id, "claude", { reason: "obsolete" })).rejects.toThrow("only the person");
  const open = board.propose("hub", { title: "public", class: "implement" });
  bus.setRecoveryHold(true);
  await expect(tasks.cancel(open.id, "claude", { reason: "obsolete" })).rejects.toThrow("recovery");
  expect(board.get(open.id)).toEqual(open);
});

for (const hold of ["person-owned", "person-reserved", "person-unassigned"]) {
  test(`#2464 conductor moves cannot release a ${hold} cancellation hold`, async () => {
    const { tasks, board } = fixture();
    const dep = board.propose("hub", { title: "gate", class: "implement" });
    const task = board.propose("hub", { title: "held", class: "implement", deps: [dep.id] });
    const id = task.id;
    if (hold === "person-reserved") await tasks.assignTo(id, "codex", "user");
    else board.update(id, "user", "assigned", { owner: hold === "person-owned" ? "user" : "codex" });
    if (hold === "person-unassigned") await tasks.unassign(id, "user");
    else await tasks.unassign(id, "claude");
    const check = async () => {
      const before = board.get(id);
      await expect(tasks.cancel(id, "claude", { reason: "duplicate" })).rejects.toThrow(hold);
      await expect(tasks.cancel(id, "codex", { reason: "duplicate" })).rejects.not.toThrow("Ask the configured conductor");
      await expect(tasks.cancel(id, "claude", { reason: "duplicate" })).rejects.toThrow(`ahub task cancel ${id} --reason <text>`);
      expect(board.get(id)).toEqual(before);
    };
    if (hold !== "person-unassigned") await check();
    expect((await tasks.assignTo(id, "codex", "claude")).reserved).toBe("codex");
    await check();
    await tasks.unassign(id, "claude");
    await check();
    await tasks.assignTo(id, "codex", "user");
    await expect(tasks.cancel(id, "claude", { reason: "duplicate" })).rejects.toThrow("person-reserved");
    board.update(id, "user", "assigned", { owner: "codex", reserved: null });
    expect((await tasks.cancel(id, "claude", { reason: "duplicate" })).state).toBe("cancelled");
  });
}

test("#2464 reports retained worktrees from both owners after reassignment", async () => {
  const { tasks, board } = fixture();
  const { id } = board.propose("hub", { title: "reassigned", class: "implement" });
  board.update(id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  board.update(id, "codex", "declined", { owner: null, state: "proposed" });
  const next = board.update(id, "kimi", "accepted", { owner: "kimi", state: "in_progress" });
  const result = await tasks.cancel(id, "claude", { reason: "obsolete", expectedFlowRevision: next.history.length });
  expect(tasks.cancellationView(result).remaining).toMatchObject({ worktrees: [
    { branch: "second", path: expect.stringContaining("kimi/work") },
    { branch: "topic", path: expect.stringContaining("codex/work") },
  ] });
});

test("#2464 an explicit conductor assignment resumes routing without releasing a person cancellation hold", async () => {
  const { tasks, board, bus } = fixture();
  const peer = new class extends BasePeer {
    async start() { this.setState("busy"); }
    async stop() { this.clearWatchdog(); }
    async deliver() {}
  }("codex");
  bus.add(peer);
  await peer.start();
  cleanups.push(() => void peer.stop());
  const { id } = board.propose("hub", { title: "held", class: "implement" });
  board.update(id, "user", "assigned", { owner: "codex" });
  await tasks.unassign(id, "user");
  expect((await tasks.assignTo(id, "codex", "claude")).owner).toBe("codex");
  await expect(tasks.cancel(id, "claude", { reason: "duplicate" })).rejects.toThrow("person-unassigned");
});

test("#2464 stall advice and private refusal retain the person's command without private text", async () => {
  const { tasks, board } = fixture();
  const { id } = board.propose("hub", { title: "private canary", class: "implement", signals: ["pii"] });
  const command = `ahub task cancel ${id} --reason <text>`;
  expect(attentionCommand({ kind: "stall", id, level: "act" })).toContain(command);
  await expect(tasks.cancel(id, "claude", { reason: "duplicate" })).rejects.toThrow(new Error(`only the person may cancel private work. The person can run ${command}`));
});
