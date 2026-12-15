import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { USER } from "../src/hub/envelope.ts";
import { EVENTS_SCHEMA, type HubEvent, type StampedEvent } from "../src/hub/events.ts";
import { projectEventRow } from "../src/hub/events-export-row.ts";
import { taskRecords } from "../src/hub/research.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { DEFAULT_SPECS_CONFIG, parseSpecsConfig, SpecsEngine } from "../src/hub/specs.ts";
import { publicSpecReadRows } from "../src/hub/specs-telemetry.ts";
import { Tasks } from "../src/hub/tasks.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
const temp = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `ahub-1732-${label}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

function fixture() {
  const dir = temp("ledger"), board = new Board(join(dir, "hub.db"));
  cleanup.push(() => board.close());
  const bus = new Bus({ batchMs: 0 }), sha256 = "a".repeat(64);
  mkdirSync(join(dir, ".agenthub"));
  writeFileSync(join(dir, ".agenthub", "routing.toml"), '[local]\nfixed_model = "coding"\n[signals]\npii_patterns = ["PRIVATE-MARKER"]\n');
  const report = { specs: [{ id: "bus", path: "bus.md", title: "Bus", sha256 }, { id: "PRIVATE-MARKER", path: "private.md", title: "Private", sha256: "c".repeat(64) }], errors: 0, truncated: false, items: [] };
  const tasks = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => loadRouting(dir), notify: () => {},
    piiScreen: async () => ({ label: "clear", ms: 0 }), specsConfig: () => ({ ...DEFAULT_SPECS_CONFIG, review: "report" }),
    specNotice: () => report, specsRead: () => report });
  const proposed = board.propose(USER, { title: "change bus", class: "implement", refs: { paths: ["src/bus.ts"] } });
  const task = board.update(proposed.id, "codex", "accepted", { owner: "codex", reviewer: USER, state: "in_progress" });
  return { dir, board, bus, tasks, task, sha256 };
}

test("covering specs and hub_specs reads form task and turn ledgers and public ratios", async () => {
  const f = fixture();
  expect(f.tasks.specNotice(f.task, "codex")).toContain("bus");
  expect(f.board.specTelemetry(f.task.id)).toMatchObject({ specsCoveringCount: 1, specsCovering: ["bus"], specsReadCount: 0 });
  const origin = { id: "codex#abc.1", private: false, attribution: { task: f.task.id, attribution: "delivery", pii: false } };
  const events: HubEvent[] = [];
  const scope = { definitionOf: () => undefined, board: f.board, tasks: f.tasks, turns: new Map([["codex", origin]]),
    event: (event: HubEvent) => { events.push(event); return true; } };

  const answer = await taskOpPart1(scope as never, "codex", "hub_specs", { action: "covers", paths: ["src/bus.ts"] }, false, false, undefined, false);

  expect(JSON.parse(answer).specs[0]).toMatchObject({ id: "bus", sha256: f.sha256 });
  expect(f.board.specTelemetry(f.task.id, origin.id)).toMatchObject({ specsCoveringCount: 1, specsReadCount: 1, specsRead: [{ id: "bus", sha256: f.sha256 }] });
  expect(events).toHaveLength(1);
  const raw = events[0]!;
  expect(raw).toMatchObject({ type: "spec_read", task: f.task.id, turn: origin.id, specsCoveringCount: 1, specsReadCount: 1 });
  const exported = projectEventRow(JSON.stringify({ v: EVENTS_SCHEMA, at: "2026-12-16T00:00:00.000Z", ...raw }));
  expect(exported).toMatchObject({ kind: "spec_read", taskId: f.task.id, turnId: origin.id, specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: 1 });
  expect(exported?.specsRead).toEqual([{ id: digest("bus"), sha256: f.sha256 }]);

  const stamp = (event: HubEvent, at: string): StampedEvent => ({ v: EVENTS_SCHEMA, at, ...event }) as StampedEvent;
  const boardEvent = (event: string, state: string, at: string) => stamp({ type: "task", id: f.task.id, event, by: "codex", state, owner: "codex", reviewer: USER, class: "implement", pii: false }, at);
  const records = taskRecords([
    boardEvent("proposed", "in_progress", "2026-12-16T00:00:00.000Z"),
    stamp(raw, "2026-12-16T00:00:01.000Z"),
    boardEvent("approved", "approved", "2026-12-16T00:00:02.000Z"),
  ], "project", { version: "fixture", source: "backfill" });
  expect(records).toHaveLength(1);
  expect(records[0]?.specs).toMatchObject({ specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: 1, specsRead: [{ id: digest("bus"), sha256: f.sha256 }] });
});

test("PII spec telemetry exports counts without ids or turn attribution", () => {
  const raw = { v: EVENTS_SCHEMA, at: "2026-12-16T00:00:00.000Z", type: "spec_read", peer: "local", task: 7, turn: "local#abc.1",
    specsCoveringCount: 1, specsCovering: ["private-spec"], specsReadCount: 1, specsRead: [{ id: "private-spec", sha256: "b".repeat(64) }], pii: true, private: true };
  const row = projectEventRow(JSON.stringify(raw));
  expect(row).toMatchObject({ kind: "spec_read", taskId: 7, specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: null, pii: true, private: true });
  expect(row).not.toHaveProperty("turnId");
  expect(row).not.toHaveProperty("specsRead");
  expect(JSON.stringify(row)).not.toContain("private-spec");
  const privateOnly = projectEventRow(JSON.stringify({ ...raw, pii: false }));
  expect(privateOnly).toMatchObject({ specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: null, private: true });
  expect(privateOnly).not.toHaveProperty("specsRead");
  expect(JSON.stringify(privateOnly)).not.toContain("private-spec");
});

test("spec hashes bind the returned id to committed and working bytes", () => {
  const root = temp("hashes"), git = (...args: string[]) => expect(spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).status).toBe(0);
  git("init", "-q");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/bus.ts"), "export const bus = 1;\n");
  const text = "---\nid: bus\ntype: module\ntitle: Bus\npaths: [src/bus.ts]\n---\nBus design.\n";
  writeFileSync(join(root, "bus.md"), text);
  git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture");
  const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const config = parseSpecsConfig(undefined);
  const committed = new SpecsEngine(root, config, { commit: head }).covers(["src/bus.ts"]);
  expect(committed.specs[0]).toMatchObject({ id: "bus", sha256: digest(text) });
  const working = new SpecsEngine(root, config).covers(["src/bus.ts"]);
  expect(working.specs[0]).toMatchObject({ id: "bus", sha256: digest(text) });
  expect(readFileSync(join(root, "bus.md"), "utf8")).toBe(text);
});

test("the board ledger caps covering ids and deduplicates reads per id", () => {
  expect(publicSpecReadRows([{ id: "bus", sha256: "a".repeat(64) }])).toEqual([{ id: "bus", sha256: "a".repeat(64) }]);
  const f = fixture();
  f.board.recordSpecsCovering(f.task.id, Array.from({ length: 65 }, (_, index) => `spec-${index}`));
  expect(f.board.specTelemetry(f.task.id).specsCoveringCount).toBe(64);
  f.board.recordSpecsRead(f.task.id, "codex#abc.1", [{ id: "bus", sha256: "a".repeat(64) }]);
  const telemetry = f.board.recordSpecsRead(f.task.id, "codex#abc.1", [{ id: "bus", sha256: "b".repeat(64) }]);
  expect(telemetry).toMatchObject({ specsReadCount: 1, specsRead: [{ id: "bus", sha256: "b".repeat(64) }] });
  for (let turn = 0; turn < 3; turn++) f.board.recordSpecsRead(f.task.id, `codex#abc.${turn + 2}`, Array.from({ length: 64 }, (_, index) => ({ id: `spec-${turn}-${index}`, sha256: "c".repeat(64) })));
  expect(f.board.specTelemetry(f.task.id).specsReadCount).toBe(64);
});
