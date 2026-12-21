import { afterEach, expect, test } from "bun:test";
import { Board, type Task } from "../src/hub/board.ts";
import { USER, HUB } from "../src/hub/envelope.ts";
import { configApply } from "../src/hub/config-apply.ts";
import { DEFAULT_TASK_SWEEP, nextSweep, taskSweepConfig, type SweepRecord, type TaskSweepConfig } from "../src/hub/task-sweep.ts";

const boards: Board[] = [];
afterEach(() => { for (const board of boards.splice(0)) board.close(); });

function ownedTask(by: string): Task {
  const board = new Board(":memory:"); boards.push(board);
  const proposed = board.propose(USER, { title: "owned task", class: "implement" });
  board.update(proposed.id, by, "assigned", { owner: "codex" });
  return board.update(proposed.id, "codex", "accepted", { state: "in_progress" });
}

function next(task: Task, config: TaskSweepConfig, now: number, prior: SweepRecord[] = []) {
  const activity = task.history.length - 1;
  const history = [...task.history, ...prior.map((sweep): Task["history"][number] => ({ at: sweep.at, by: HUB, event: "idle sweep", sweep }))];
  return nextSweep({ ...task, history }, config, now);
}

test("person-named owners get step 1 and 2, then a 24-hour step 3 pin", () => {
  const task = ownedTask(USER), acceptedAt = task.history.at(-1)!.at;
  const config = taskSweepConfig({ enabled: true, idle_min: 1, ladder_min: 1 });
  expect(config.person_owner_min).toBe(1440);
  const step1 = next(task, config, acceptedAt + 60_000)!;
  expect(step1.step).toBe(1);
  const step2 = next(task, config, acceptedAt + 120_000, [step1])!;
  expect(step2.step).toBe(2);
  expect(next(task, config, acceptedAt + 180_000, [step1, step2])).toBeUndefined();
  const detached = { since: acceptedAt + 180_000, observed: true };
  expect(nextSweep({ ...task, history: [...task.history,
    ...[step1, step2].map(sweep => ({ at: sweep.at, by: HUB, event: "idle sweep", sweep }))] }, config, acceptedAt + 180_000, true, undefined, detached)).toBeUndefined();
  expect(next(task, config, acceptedAt + 1440 * 60_000, [step1, step2])?.step).toBe(3);
});

test("only a person or host-marked instructed conductor starts the pin; ordinary conductor and changed owner do not", () => {
  const config = { ...DEFAULT_TASK_SWEEP, enabled: true, idle_min: 1, ladder_min: 1 };
  const ordinary = ownedTask("claude"), acceptedAt = ordinary.history.at(-1)!.at;
  const step1 = next(ordinary, config, acceptedAt + 60_000)!;
  const step2 = next(ordinary, config, acceptedAt + 120_000, [step1])!;
  expect(next(ordinary, config, acceptedAt + 180_000, [step1, step2])?.step).toBe(3);

  const person = ownedTask(USER), personAt = person.history.at(-1)!.at;
  const history = person.history.map((entry, index) => index === 1 ? { ...entry, personStep: { instructed: true as const } } : entry);
  const instructed = { ...person, history } as Task;
  const p1 = next(instructed, config, personAt + 60_000)!;
  const p2 = next(instructed, config, personAt + 120_000, [p1])!;
  expect(next(instructed, config, personAt + 180_000, [p1, p2])).toBeUndefined();

  const changedBoard = new Board(":memory:"); boards.push(changedBoard);
  const task = changedBoard.propose(USER, { title: "changed owner", class: "implement" });
  changedBoard.update(task.id, USER, "assigned", { owner: "codex" });
  changedBoard.update(task.id, "codex", "accepted", { state: "in_progress" });
  const changed = changedBoard.update(task.id, "claude", "reassigned", { owner: "kimi" });
  const changedAt = changed.history.at(-1)!.at;
  const c1 = next(changed, config, changedAt + 60_000)!;
  const c2 = next(changed, config, changedAt + 120_000, [c1])!;
  expect(next(changed, config, changedAt + 180_000, [c1, c2])?.step).toBe(3);
});

test("person_owner_min is a live bounded task_sweep setting", () => {
  expect(taskSweepConfig({ person_owner_min: 30 }).person_owner_min).toBe(30);
  expect(configApply("task_sweep.person_owner_min").applies).toBe("live");
  for (const value of [0, -1, true, "1440", 1_000_000]) {
    expect(() => taskSweepConfig({ person_owner_min: value })).toThrow();
  }
  expect(() => configApply("task_sweep.unknown")).toThrow("unknown configuration key");
});
