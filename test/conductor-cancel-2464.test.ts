import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { attentionCommand } from "../src/cli/attention.ts";
import { Board } from "../src/hub/board.ts";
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

for (const change of ["other", "remote", "roster", "lost", "held", "approved"]) {
  test(`#2464 no cancellation after ${change} exclusion`, async () => {
    const f = fixture();
    let t = f.board.propose("claude", { title: "guard", class: "implement" });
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

test("#2464 stall advice and private refusal retain the person's command without private text", async () => {
  const { tasks, board } = fixture();
  const { id } = board.propose("hub", { title: "private canary", class: "implement", signals: ["pii"] });
  const command = `ahub task cancel ${id} --reason <text>`;
  expect(attentionCommand({ kind: "stall", id, level: "act" })).toContain(command);
  await expect(tasks.cancel(id, "claude", { reason: "duplicate" })).rejects.toThrow(new Error(`only the person may cancel private work. The person can run ${command}`));
});


for (const [scenario, refusal] of [
  ["private", "private"], ["person owner", "person-owned"], ["person reservation", "person-reserved"],
  ["person run", "person-run"], ["person filed", null], ["planner pull", null], ["auto pull", null],
  ["reserved agent", null], ["unassigned", null], ["cleared mark", null],
] as const) {
  test(`#2464 AC6/6a cancellation reads current state: ${scenario}`, async () => {
    const { tasks, board } = fixture();
    const { id } = board.propose("user", { title: "current", class: "implement",
      backlog: scenario.endsWith("pull"), signals: scenario === "private" ? ["pii"] : [] });
    if (scenario === "person owner") board.update(id, "user", "assigned", { owner: "user" });
    if (scenario === "person reservation" || scenario === "reserved agent")
      board.update(id, "user", "reserved", { reserved: scenario === "reserved agent" ? "codex" : "user" });
    if (scenario === "person run" || scenario === "cleared mark") {
      board.plan(id, "user", { needsPerson: true }, 0);
      if (scenario === "cleared mark") board.plan(id, "user", { needsPerson: false }, 1);
    }
    if (scenario === "unassigned") {
      board.update(id, "user", "assigned", { owner: "codex" });
      await tasks.unassign(id, "user");
    }
    if (scenario.endsWith("pull")) {
      const planner = scenario === "auto pull" ? "hub" : "claude";
      board.pullPlanned(id, planner, "codex", 0, "ready");
      board.update(id, planner, "assigned", { owner: "codex" });
      board.update(id, "codex", "accepted", { owner: "codex", state: "in_progress" });
    }
    const before = board.get(id)!;
    const input = { reason: "duplicate", expectedFlowRevision: before.history.length };
    if (refusal) {
      await expect(tasks.cancel(id, "claude", input)).rejects.toThrow(refusal);
      expect(board.get(id)).toEqual(before);
    } else {
      await expect(tasks.cancel(id, "codex", input)).rejects.toThrow("Ask the configured conductor");
      expect((await tasks.cancel(id, "claude", input)).state).toBe("cancelled");
    }
  });
}

for (const move of ["unassign owner", "reassign owner", "unassign reservation", "replace reservation", "plan reservation", "escalate owner"]) {
  test(`#2464 AC6b conductor cannot ${move} to enable cancellation`, async () => {
    const { tasks, board } = fixture();
    const backlog = move === "plan reservation";
    const dep = board.propose("hub", { title: "gate", class: "implement" });
    const { id } = board.propose("hub", { title: "protected", class: "implement", backlog,
      deps: move === "replace reservation" ? [dep.id] : [], reserved: move.endsWith("reservation") ? "user" : undefined });
    if (move.endsWith("owner")) board.update(id, "user", "assigned", { owner: "user" });
    const before = board.get(id);
    const operation = move.startsWith("unassign") ? tasks.unassign(id, "claude")
      : backlog ? tasks.planBacklog("claude", { id, revision: 0, fields: { reserved: null }, reason: "release" })
      : move === "escalate owner" ? tasks.escalate("claude", id)
      : tasks.assignTo(id, "codex", "claude");
    await expect(operation).rejects.toThrow("person");
    expect(board.get(id)).toEqual(before);
    await expect(tasks.cancel(id, "claude", { reason: "obsolete" })).rejects.toThrow("only the person");
    expect(board.get(id)).toEqual(before);
  });
}

test("#2464 AC6b pull and undo preserve the person's reservation, and the person can release it", () => {
  const { board } = fixture();
  const { id } = board.propose("hub", { title: "held", class: "implement", backlog: true, reserved: "user" });
  const before = board.get(id);
  expect(() => board.pullPlanned(id, "claude", "codex", 0, "ready")).toThrow("person");
  expect(board.get(id)).toEqual(before);
  board.plan(id, "user", { reserved: null }, 0);
  const pulled = board.pullPlanned(id, "user", "user", 1, "ready");
  expect(() => board.undoPlannedPull(id, "claude", 2)).toThrow("person");
  expect(board.get(id)).toEqual(pulled);
  expect(board.undoPlannedPull(id, "user", 2).reserved).toBeNull();
});

test("#2464 AC6b reviewer changes leave the person's ownership intact", async () => {
  const { tasks, board } = fixture();
  const { id } = board.propose("hub", { title: "review", class: "implement" });
  board.update(id, "user", "assigned", { owner: "user", reviewer: "codex" });
  await tasks.unassign(id, "claude", true, "reviewer");
  expect(board.get(id)).toMatchObject({ owner: "user", reviewer: null });
  await tasks.unassign(id, "user");
  expect(board.get(id)?.owner).toBeNull();
});

test("#2546 planner refusal chooses a rostered conductor or the person's command without changing the card", async () => {
  const { tasks, roles, board, state } = fixture();
  roles.codex.push("planner");
  const other = board.propose("kimi", { title: "other", class: "implement" });
  const mine = board.propose("codex", { title: "mine", class: "implement" });
  const started = board.update(mine.id, "kimi", "accepted", { owner: "kimi", state: "in_progress" });
  for (const task of [other, started]) {
    for (const roster of [true, false]) {
      state.roster = roster;
      const refusal = await tasks.cancel(task.id, "codex", { reason: "obsolete" }).then(() => undefined, (error: Error) => error.message);
      if (roster) {
        expect(refusal).toContain(`Ask the configured conductor claude to inspect task #${task.id}`);
        expect(refusal).not.toContain("ahub task cancel");
      } else {
        expect(refusal).toBe(`planner may cancel only its own historically unaccepted backlog or proposed work. The person can run ahub task cancel ${task.id} --reason <text>`);
      }
      expect(board.get(task.id)).toEqual(task);
    }
  }
});

test("#2546 private planner refusals reveal only the id even with a conductor on the roster", async () => {
  const { tasks, board, roles } = fixture();
  roles.codex.push("planner");
  const task = board.propose("kimi", { title: "private title", detail: "private detail", class: "implement", signals: ["pii"] });
  const refusal = await tasks.cancel(task.id, "codex", { reason: "obsolete" }).then(() => undefined, (error: Error) => error.message);
  expect(refusal).toBe(`planner may cancel only its own historically unaccepted backlog or proposed work. The person can run ahub task cancel ${task.id} --reason <text>`);
  expect(board.get(task.id)).toEqual(task);
});

test("#2546 a planning authority refusal still gives the next step for an unrostered conductor", async () => {
  const { tasks, board, state } = fixture();
  state.roster = false;
  const task = board.propose("kimi", { title: "unassigned", class: "implement" });
  const refusal = await tasks.cancel(task.id, "codex", { reason: "obsolete" }).then(() => undefined, (error: Error) => error.message);
  expect(refusal).toContain("planning requires a person or configured planner role");
  expect(refusal).toContain(`The person can run ahub task cancel ${task.id} --reason <text>`);
  expect(board.get(task.id)).toEqual(task);
});

test("#2546 only an agent owner can have a running turn after cancellation by the person", async () => {
  const { tasks, board } = fixture();
  for (const owner of ["user", "codex"]) {
    const { id } = board.propose("user", { title: "assigned", class: "implement" });
    board.update(id, "user", "assigned", { owner });
    const result = await tasks.cancel(id, "user", { reason: "obsolete" });
    const { remaining } = tasks.cancellationView(result);
    if (owner === "user") expect(remaining).not.toHaveProperty("possibleRunningOwner");
    else expect(remaining).toHaveProperty("possibleRunningOwner", owner);
  }
});
