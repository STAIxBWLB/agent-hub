import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskKey, type MemoryStore } from "@staix/agent-mem";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";

// #2371: a startup repair counts a task as settled only when the store's durable status says complete.
type Status = { status: "none" | "complete" } | { status: "unresolved"; reason: "transition" | "promotion" | "unavailable" };
function stage(over: { throws?: boolean; status?: Status; settledRow?: boolean; endless?: boolean; before?: Status }) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-startup-repair-"));
  const board = new Board(join(dir, "hub.db")), project = "synthetic/startup-repair";
  const task = board.propose(USER, { title: "synthetic approved work", class: "implement" });
  board.update(task.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  const approved = board.update(task.id, "codex", "done", { state: "approved" });
  const key = taskKey(project, approved), calls = { settle: 0, outcome: 0 };
  const store = {
    unsettledTaskKeys: () => ({ keys: [key] }), hasTask: () => true, settled: () => over.settledRow === true && calls.settle > 0,
    settle: () => { calls.settle += 1; if (over.throws) throw new Error("settle failed"); return 1; },
    ...(over.endless ? { unresolvedSettlementKeys: (_project: string, o: { after?: string }) => ({ keys: [`other#1@${Number(o.after ?? 0) + 1}`], next: String(Number(o.after ?? 0) + 1) }) } : {}),
    ...(over.status ? { settlementStatus: () => (over.before && calls.settle === 0 ? over.before : over.status) } : {}),
    settleWithOutcome: () => { calls.outcome += 1; return { status: "complete" as const, promoted: 1 }; },
  } as unknown as MemoryStore;
  const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd: dir, project, routing: () => loadRouting(dir), notify: () => {}, store: { store, project, repo: project } });
  const close = () => { tasks.stopMemorySettlement(); board.close(); rmSync(dir, { recursive: true, force: true }); };
  return { tasks, calls, key, close };
}

test("a settle that returned and a complete durable status counts as settled", () => {
  const h = stage({ status: { status: "complete" } });
  try {
    expect(h.tasks.reconcileMemory()).toBe(1);
    expect(h.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 1, unresolved: 0, pending: 0 });
  } finally { h.close(); }
});

test("a settle that returned over an unresolved status is not counted, stays visible and is never replayed", () => {
  const h = stage({ before: { status: "none" }, status: { status: "unresolved", reason: "promotion" } });
  try {
    expect(h.tasks.reconcileMemory()).toBe(0);
    expect(h.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 0, unresolved: 1 });
    expect(h.tasks.memorySettlementSnapshot().entries[0]).toMatchObject({ key: h.key, state: "unresolved" });
    expect(h.tasks.reconcileMemory()).toBe(0);
    expect(h.calls.settle).toBe(1);
    expect(h.calls.outcome).toBe(0);
  } finally { h.close(); }
});

test("a settle that threw with nothing written goes back to the queue, not the count", () => {
  const h = stage({ throws: true, status: { status: "none" } });
  try {
    expect(h.tasks.reconcileMemory()).toBe(0);
    expect(h.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 0, pending: 1, unresolved: 0 });
  } finally { h.close(); }
});

test("a settle that threw over an unresolved or unreadable status is adopted as unresolved", () => {
  for (const status of [{ status: "unresolved", reason: "transition" } as Status, { status: "complete" } as Status]) {
    const h = stage({ throws: true, status });
    try {
      expect(h.tasks.reconcileMemory()).toBe(0);
      expect(h.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 0, unresolved: 1, pending: 0 });
    } finally { h.close(); }
  }
});

test("a store without a status method falls back to settled() after a settle that returned, and adopts a throw", () => {
  const counted = stage({ settledRow: true });
  try {
    expect(counted.tasks.reconcileMemory()).toBe(1);
    expect(counted.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 1, unresolved: 0 });
  } finally { counted.close(); }
  const threw = stage({ throws: true, settledRow: true });
  try {
    expect(threw.tasks.reconcileMemory()).toBe(0);
    expect(threw.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 0, unresolved: 1 });
  } finally { threw.close(); }
});

test("a store whose unresolved list never ends is swept to a bound, and a key past it is still never replayed", () => {
  const h = stage({ endless: true, status: { status: "unresolved", reason: "promotion" } });
  try {
    expect(h.tasks.reconcileMemory()).toBe(0);
    expect(h.calls.settle).toBe(0);
    expect(h.tasks.memorySettlementSnapshot()).toMatchObject({ settled: 0, unresolved: 1 });
  } finally { h.close(); }
});
