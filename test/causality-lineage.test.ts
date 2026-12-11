import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attribute, upgradeTurnAttribution } from "../src/hub/attribution.ts";
import { Board } from "../src/hub/board.ts";
import { USER } from "../src/hub/envelope.ts";
import { EVENTS_SCHEMA } from "../src/hub/events.ts";
import { projectEventRow } from "../src/hub/events-export-row.ts";
import { parseExecutionLinkRecord } from "../src/hub/execution-links.ts";
import { parseLineageResult } from "../src/hub/execution-lineage.ts";
import { eventTurnId } from "../src/hub/turn-attribution.ts";

const project = "synthetic-project";
const foreign = { v: 1, tool: "ares", projectKey: "foreign-producer-project", kind: "attempt", id: "attempt-1" } as const;

test("launch hints identify a turn only when no delivery does, ahead of a single open task", () => {
  expect(attribute(7, [1], 9)).toEqual({ task: 7, attribution: "delivery" });
  expect(attribute(undefined, [1], 9)).toEqual({ task: 9, attribution: "launch_env" });
  expect(attribute(undefined, [1, 2], 9)).toEqual({ task: 9, attribution: "launch_env" });
  expect(attribute(undefined, [1])).toEqual({ task: 1, attribution: "single_open" });
  expect(attribute(undefined, [1, 2], 0)).toEqual({ attribution: "unattributed" });
});

test("a validated launch hint upgrades only a single_open or unattributed turn snapshot", () => {
  const launch = { task: 9, attribution: "launch_env" as const };
  expect(upgradeTurnAttribution({ task: 1, attribution: "single_open" }, launch, "codex#abc.1")).toEqual({ ...launch, turn: "codex#abc.1" });
  expect(upgradeTurnAttribution({ attribution: "unattributed" }, launch, "codex#abc.1")).toEqual({ ...launch, turn: "codex#abc.1" });
  expect(upgradeTurnAttribution({ task: 1, attribution: "single_open", pii: true }, launch, "codex#abc.1")).toEqual({ ...launch, pii: true, turn: "codex#abc.1" });
  expect(upgradeTurnAttribution({ task: 7, attribution: "delivery" }, launch, "codex#abc.1")).toEqual({ task: 7, attribution: "delivery" });
});

test("event turn ids require the originating turn to remain open at the event time", () => {
  const origin = { id: "codex#abc.1", startedAt: 100 };
  expect(eventTurnId(origin, origin, 100)).toBe(origin.id);
  expect(eventTurnId(origin, { id: "codex#abc.2", startedAt: 200 }, 250)).toBeUndefined();
  expect(eventTurnId(origin, undefined, 250)).toBeUndefined();
  expect(eventTurnId(origin, origin, 99)).toBeUndefined();
});

test("an execution link carries host-observed strength only with its turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-causality-"));
  const file = join(dir, "hub.db");
  let board = new Board(file);
  try {
    const t = board.propose(USER, { title: "synthetic lineage task", class: "implement" });
    board.update(t.id, USER, "assigned", { state: "in_progress", owner: "codex", reviewer: "claude", planner: "pi" });
    const task = board.get(t.id)!;
    const input = { taskId: task.id, taskCreated: task.created, flowRevision: task.history.length };
    const observed = board.recordExecutionReference(project, { ...input, reference: foreign }, { by: "codex", at: 10, turn: "codex#abc.1" });
    expect(observed.record.strength).toBe("host-observed");
    expect(observed.record.turn).toBe("codex#abc.1");
    const declared = board.recordExecutionReference(project, { ...input, reference: { ...foreign, id: "attempt-2" } }, { by: "codex", at: 11 });
    expect(declared.record.strength).toBe("declared");
    expect(declared.record).not.toHaveProperty("turn");
    // A replay never upgrades or downgrades a stored link.
    expect(board.recordExecutionReference(project, { ...input, reference: foreign }, { by: "codex", at: 12 }).record.strength).toBe("host-observed");
    board.close(); board = new Board(file);
    const rows = board.executionReferences(project, task.id, task.created);
    expect(rows.map(r => [r.strength, r.turn])).toEqual(expect.arrayContaining([["host-observed", "codex#abc.1"], ["declared", undefined]]));
    expect(() => parseExecutionLinkRecord({ ...observed.record, turn: undefined })).toThrow();
    expect(() => parseExecutionLinkRecord({ ...declared.record, turn: "x" })).toThrow();
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a lineage page accepts a declared external edge with the observing turn", () => {
  const from = { v: 1, tool: "ahub", projectKey: project, kind: "task", id: "1:2" } as const;
  const page = { state: "available", nodes: [{ ref: from, state: "in_progress", strength: "host-observed" }, { ref: foreign, state: "declared", strength: "declared" }],
    edges: [{ from, to: foreign, relation: "declared-external", strength: "declared", turn: "codex#abc.1" }], truncated: false };
  expect(parseLineageResult(page)).toEqual(page as never);
  expect(() => parseLineageResult({ ...page, edges: [{ ...page.edges[0], strength: "host-observed" }] })).toThrow();
});

test("the events export projects turn for all attributed event rows", () => {
  const row = (type: string, extra: object) => projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, type, at: "2026-12-11T00:00:00.000Z", ...extra }));
  expect(row("permission", { id: "p1", peer: "codex", event: "requested", turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("question", { set: "q1", peer: "codex", event: "asked", turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("agent_cli", { peer: "codex", command: "status", refused: false, turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("tokens", { peer: "codex", n: 3, turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("usage", { peer: "codex", source: "codex_appserver", id: "u1", turn: "codex#abc.1" })?.turnId).toBe("codex#abc.1");
  expect(row("tokens", { peer: "codex", n: 3 })).not.toHaveProperty("turnId");
});

test("a two-task digest names no launch hint, so the daemon records no launch_env task", async () => {
  const { turnAttribution } = await import("../src/hub/turn-attribution.ts");
  const { newEnvelope } = await import("../src/hub/envelope.ts");
  const envs = [newEnvelope(USER, "a", { refs: { task: "5" } }), newEnvelope(USER, "b", { refs: { task: "7" } })];
  // The daemon takes launchHintTask from this context's task, the value AGENTHUB_TASK_ID carries.
  expect(turnAttribution(envs, { task: 5 }).task).toBeUndefined();
  expect(turnAttribution(envs.slice(0, 1), { task: 5 }).task).toBe(5);
});

test("a Kimi wire row inside a turn projects turnId on its tokens and usage events", async () => {
  const { KimiEventWriter } = await import("../src/hub/kimi-events.ts");
  const events: any[] = [];
  const writer = new KimiEventWriter({ append: e => { events.push(e); return true; }, read: () => events });
  writer.write("kimi", { id: "r1", at: 1, model: "m", inputOther: 1, inputCacheRead: 0, inputCacheCreation: 0, output: 1 } as never, 2, { attribution: { attribution: "unattributed" }, turn: "kimi#abc.1" });
  expect(events.map(e => e.turn)).toEqual(["kimi#abc.1", "kimi#abc.1"]);
  const partial = [events[0]!];
  const reseeded = new KimiEventWriter({ append: e => { partial.push(e); return true; }, read: () => partial }, partial);
  reseeded.write("kimi", { id: "r1", at: 1, model: "m", inputOther: 1, inputCacheRead: 0, inputCacheCreation: 0, output: 1 } as never, 2, { attribution: { attribution: "unattributed" } });
  expect(partial).toHaveLength(2);
  expect(partial[1]).toMatchObject({ type: "usage", turn: "kimi#abc.1" });
});
