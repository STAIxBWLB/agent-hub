import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { taskOpBody } from "../src/hub/control/hub-tools.ts";
import { newEnvelope, USER } from "../src/hub/envelope.ts";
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

function fixture(reviewObserverInput?: () => boolean) {
  const dir = temp("ledger"), board = new Board(join(dir, "hub.db"));
  cleanup.push(() => board.close());
  const bus = new Bus({ batchMs: 0 }), sha256 = "a".repeat(64);
  mkdirSync(join(dir, ".agenthub"));
  writeFileSync(join(dir, ".agenthub", "routing.toml"), '[local]\nfixed_model = "coding"\n[signals]\npii_patterns = ["PRIVATE-MARKER"]\n');
  const report = { specs: [{ id: "bus", path: "bus.md", title: "Bus", sha256 }, { id: "PRIVATE-MARKER", path: "private.md", title: "Private", sha256: "c".repeat(64) }], errors: 0, truncated: false, items: [] };
  const tasks = new Tasks({ board, bus, cwd: dir, project: "fixture", routing: () => loadRouting(dir), notify: () => {},
    piiScreen: async () => ({ label: "clear", ms: 0 }), specsConfig: () => ({ ...DEFAULT_SPECS_CONFIG, review: "report" }),
    specNotice: () => report, specsRead: () => report, reviewObserverInput });
  const proposed = board.propose(USER, { title: "change bus", class: "implement", refs: { paths: ["src/bus.ts"] } });
  const task = board.update(proposed.id, "codex", "accepted", { owner: "codex", reviewer: USER, state: "in_progress" });
  return { dir, board, bus, tasks, task, sha256, report };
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
  expect(exported?.specsCovering).toEqual([digest("bus")]);
  expect(exported?.specsCovering?.[0]).toBe(exported?.specsRead?.[0]?.id);

  const stamp = (event: HubEvent, at: string): StampedEvent => ({ v: EVENTS_SCHEMA, at, ...event }) as StampedEvent;
  const boardEvent = (event: string, state: string, at: string) => stamp({ type: "task", id: f.task.id, event, by: "codex", state, owner: "codex", reviewer: USER, class: "implement", pii: false }, at);
  const records = taskRecords([
    boardEvent("proposed", "in_progress", "2026-12-16T00:00:00.000Z"),
    stamp(raw, "2026-12-16T00:00:01.000Z"),
    boardEvent("approved", "approved", "2026-12-16T00:00:02.000Z"),
  ], "project", { version: "fixture", source: "backfill" });
  expect(records).toHaveLength(1);
  expect(records[0]?.specs).toMatchObject({ specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: 1, specsRead: [{ id: digest("bus"), sha256: f.sha256 }] });
  expect(records[0]?.specs).not.toHaveProperty("specsCovering");
});

test("PII spec telemetry exports counts without ids or turn attribution", () => {
  const raw = { v: EVENTS_SCHEMA, at: "2026-12-16T00:00:00.000Z", type: "spec_read", peer: "local", task: 7, turn: "local#abc.1",
    specsCoveringCount: 1, specsCovering: ["private-spec"], specsReadCount: 1, specsRead: [{ id: "private-spec", sha256: "b".repeat(64) }], pii: true, private: true };
  const row = projectEventRow(JSON.stringify(raw));
  expect(row).toMatchObject({ kind: "spec_read", taskId: 7, specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: null, pii: true, private: true });
  expect(row).not.toHaveProperty("turnId");
  expect(row).not.toHaveProperty("specsRead");
  expect(row).not.toHaveProperty("specsCovering");
  expect(JSON.stringify(row)).not.toContain("private-spec");
  const piiOnly = projectEventRow(JSON.stringify({ ...raw, private: false }));
  expect(piiOnly).toMatchObject({ specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: null, pii: true });
  expect(piiOnly).not.toHaveProperty("specsRead");
  expect(piiOnly).not.toHaveProperty("specsCovering");
  const privateOnly = projectEventRow(JSON.stringify({ ...raw, pii: false }));
  expect(privateOnly).toMatchObject({ specsCoveringCount: 1, specsReadCount: 1, specsReadRatio: null, private: true });
  expect(privateOnly).not.toHaveProperty("specsRead");
  expect(privateOnly).not.toHaveProperty("specsCovering");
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

function observation(held?: () => boolean) {
  const f = fixture(held);
  const origin = { id: "codex#test.1", private: false, attribution: { task: f.task.id, attribution: "delivery", pii: false } };
  const events: HubEvent[] = [];
  const scope = { ...f, definitionOf: () => undefined, turns: new Map([["codex", origin]]),
    event: (event: HubEvent) => { events.push(event); return true; } };
  const read = (review = false) => taskOpPart1(scope as never, "codex", "hub_specs", { action: "covers", paths: ["src/bus.ts"] }, false, false, undefined, review);
  const accept = (review = false) => taskOpPart1(scope as never, "codex", "hub_task_accept", { id: f.task.id }, false, false, undefined, review);
  return { ...scope, events, origin, read, accept };
}

function stampObservation(event: HubEvent): StampedEvent {
  return { v: EVENTS_SCHEMA, at: "2026-12-16T00:00:01.000Z", ...event } as StampedEvent;
}

function folded(events: HubEvent[]) {
  const task = { type: "task" as const, id: 1, by: "codex", owner: "codex", reviewer: USER, class: "implement", pii: false };
  return taskRecords([
    { ...stampObservation({ ...task, event: "proposed", state: "in_progress" }), at: "2026-12-16T00:00:00.000Z" },
    ...events.map(stampObservation),
    { ...stampObservation({ ...task, event: "approved", state: "approved" }), at: "2026-12-16T00:00:02.000Z" },
  ], "project", { version: "fixture", source: "backfill" })[0]!.specs;
}

test("both dispatcher and Tasks review holds keep the notice and read replies but suppress both sinks", async () => {
  for (const dispatcher of [true, false]) {
    const f = observation(() => !dispatcher);
    expect(await f.accept(dispatcher)).toContain("bus (bus.md)");
    expect(JSON.parse(await f.read(dispatcher)).specs).toHaveLength(1);
    expect(f.board.specTelemetry(f.task.id)).toMatchObject({ specsCoveringCount: 0, specsReadCount: 0 });
    expect(f.events).toHaveLength(0);
  }
});

test("the tool dispatcher preserves review package replies and refuses private turns before observation", async () => {
  const f = observation();
  const scope = { ...f, startupSpecPending: () => false, reviewObserverHeld: () => false, contextPii: () => false, progress: { clearPeer() {} } };
  const read = () => taskOpBody(scope as never, "codex", "hub_specs", { action: "covers", paths: ["src/bus.ts"] });
  f.bus.lastDeliveredTo = () => [newEnvelope("hub", "input", { to: ["codex"], kind: "review", refs: { reviewPackage: "review:fixture" } })];
  expect(JSON.parse(await read()).specs[0]?.id).toBe("bus");
  f.origin.private = true;
  await expect(read()).rejects.toThrow(/private turn/);
  expect(f.events).toHaveLength(0);
  expect(f.board.specTelemetry(1).specsReadCount).toBe(0);
});

test("advisory storage errors leave the notice and read available", async () => {
  const f = observation();
  f.board.recordSpecsCovering = f.board.recordSpecsRead = () => { throw new Error("unavailable"); };
  expect(await f.accept()).toContain("bus (bus.md)");
  expect(JSON.parse(await f.read()).specs[0]?.id).toBe("bus");
  expect(f.events).toHaveLength(0);
});

test("an accept announces only 20 of 21, exports zero before reading and reaches one when all announced specs are read", async () => {
  const f = observation();
  f.report.specs = Array.from({ length: 21 }, (_, i) => ({ id: "item-" + i, path: "item.md", title: "item", sha256: f.sha256 }));
  const answer = await f.accept();
  expect(answer).toContain("item-19 (item.md)");
  expect(answer).not.toContain("item-20 (item.md)");
  expect(f.events).toHaveLength(1);
  expect(f.events[0]).not.toHaveProperty("turn");
  expect(f.board.specTelemetry(1).specsCoveringCount).toBe(20);
  expect(projectEventRow(JSON.stringify(stampObservation(f.events[0]!)))).toMatchObject({ specsCoveringCount: 20, specsReadCount: 0, specsReadRatio: 0 });
  expect(folded([])).not.toHaveProperty("specsReadRatio");
  expect(folded(f.events)).toMatchObject({ specsCoveringCount: 20, specsReadCount: 0, specsReadRatio: 0 });
  await f.read();
  expect(folded(f.events)).toMatchObject({ specsCoveringCount: 20, specsReadCount: 20, specsReadRatio: 1 });
});

test("prose ids stay readable only in tool output and a hashless sibling does not discard valid reads", async () => {
  const f = observation(), prose = "an entire sentence that must stay out of telemetry";
  f.report.specs[0]!.id = prose;
  f.report.specs.push({ id: "large", path: "large.md", title: "Large", sha256: "" });
  expect(await f.accept()).toContain(prose);
  expect(JSON.parse(await f.read()).specs.map((row: { id: string }) => row.id)).toEqual([prose, "large"]);
  const id = "sha256:" + digest(prose);
  expect(f.board.specTelemetry(1)).toMatchObject({ specsCovering: [id, "large"], specsRead: [{ id, sha256: f.sha256 }] });
  expect(JSON.stringify(f.events)).not.toContain(prose);
  const notice = projectEventRow(JSON.stringify(stampObservation(f.events[0]!)));
  expect(notice?.specsCovering).toEqual([digest(id), digest("large")]);
  expect(folded(f.events)).toMatchObject({ specsReadRatio: 0.5, specsRead: [{ id: digest(id), sha256: f.sha256 }] });
});

test("a private or PII attribution never writes ids, content hashes or the turn to either sink", async () => {
  for (const privateTurn of [true, false]) {
    const f = observation();
    f.origin.private = privateTurn;
    f.origin.attribution.pii = !privateTurn;
    await f.accept();
    expect(f.board.specTelemetry(1).specsCoveringCount).toBe(0);
    await f.read();
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({ pii: true, specsReadCount: 1, specsRead: [], specsCovering: [] });
    expect(f.events[0]).not.toHaveProperty("turn");
    expect(f.board.specTelemetry(1).specsReadCount).toBe(0);
    expect(folded(f.events)).toMatchObject({ specsReadCount: 1, specsReadRatio: null });
    expect(folded(f.events)).not.toHaveProperty("specsRead");
  }
});

test("damaged SQLite counts do not enter private events or interfere with tool replies", async () => {
  const f = observation();
  await f.accept();
  const db = new Database(join(f.dir, "hub.db"));
  try { db.run("UPDATE spec_read_ledger SET covering='raw text' WHERE turn=''"); }
  finally { db.close(); }
  f.events.length = 0;
  f.origin.attribution.pii = true;
  expect(JSON.parse(await f.read()).specs[0]?.id).toBe("bus");
  expect(f.events).toHaveLength(0);
});

test("the ledger preserves first-read turn coverage and research uses the task union for both sides of the ratio", async () => {
  const f = observation();
  await f.accept();
  await f.read();
  f.report.specs[0]!.id = "later";
  f.origin.id = "codex#test.2";
  await f.accept();
  await f.read();
  expect(f.board.specTelemetry(1, "codex#test.1").specsCovering).toEqual(["bus"]);
  expect(f.board.specTelemetry(1, "codex#test.2").specsCovering).toEqual(["later"]);
  expect(f.board.specTelemetry(1).specsCovering).toEqual(["bus", "later"]);
  expect(folded(f.events)).toMatchObject({ specsCoveringCount: 2, specsReadCount: 2, specsReadRatio: 1 });
});

test("at capacity a repeat replaces its digest without eviction and the next distinct id evicts exactly one", () => {
  const f = fixture(), events: HubEvent[] = [];
  const rows = Array.from({ length: 64 }, (_, i) => ({ id: "item-" + i, sha256: f.sha256 }));
  const record = (turn: string, input: typeof rows) => {
    const snapshot = f.board.recordSpecsRead(1, turn, input);
    events.push({ type: "spec_read", task: 1, peer: "codex", turn, pii: false, ...snapshot });
    return snapshot;
  };
  record("first", rows);
  const again = { id: "item-63", sha256: digest("new") };
  const repeated = record("first", [again]);
  expect(repeated.specsRead).toEqual([...rows.slice(0, -1), again]);
  record("second", [{ id: "item-64", sha256: f.sha256 }]);
  const ledger = f.board.specTelemetry(1);
  expect(ledger.specsReadCount).toBe(64);
  expect(ledger.specsRead[0]?.id).toBe("item-1");
  expect(folded(events)).toMatchObject({ specsReadRatio: null, specsReadCount: 64, specsRead: ledger.specsRead.map(row => ({ ...row, id: digest(row.id) })) });
});

test("#2267 a public notice exports the hashed covering set for two specs, distinct and equal to the count", () => {
  const row: HubEvent = { type: "spec_read", task: 1, peer: "codex", pii: false, specsCoveringCount: 2, specsCovering: ["S1", "S2"], specsReadCount: 0, specsRead: [] };
  const exported = projectEventRow(JSON.stringify(stampObservation(row)));
  expect(exported).toMatchObject({ specsCoveringCount: 2, specsReadCount: 0, specsReadRatio: 0, specsCovering: [digest("S1"), digest("S2")] });
  expect(exported?.specsCovering).toHaveLength(exported?.specsCoveringCount ?? -1);
  expect(JSON.stringify(exported)).not.toContain('"S1"');
});

test("#2267 public coverage accepts empty and full sets and rejects invalid sets as a whole", () => {
  const project = (ids: string[]) => projectEventRow(JSON.stringify(stampObservation({
    type: "spec_read", task: 1, peer: "codex", pii: false,
    specsCoveringCount: ids.length, specsCovering: ids, specsReadCount: 0, specsRead: [],
  })));
  const full = Array.from({ length: 64 }, (_, i) => "spec-" + i);
  expect(project([])).toMatchObject({ specsCoveringCount: 0, specsCovering: [], specsReadRatio: null });
  expect(project(full)?.specsCovering).toEqual(full.map(digest));
  expect(project([...full, "extra"])).toBeUndefined();
  expect(project(["S1", "S1"])).toBeUndefined();
});

test("malformed public observations are withheld without corrupting backfill or exposing private data", () => {
  const read = { id: "bus", sha256: digest("data") };
  const row: HubEvent = { type: "spec_read", task: 1, peer: "codex", turn: "first", pii: false,
    specsCoveringCount: 1, specsCovering: ["bus"], specsReadCount: 1, specsRead: [read] };
  for (const invalid of [{ specsRead: null }, { specsRead: [{ id: "bus", sha256: "free text" }] },
    { specsCovering: ["free text"] }, { specsReadCount: 2, specsRead: [read, read] }, { specsCoveringCount: 0 }]) {
    const bad = { ...row, ...invalid } as HubEvent;
    expect(projectEventRow(JSON.stringify(stampObservation(bad)))).toBeUndefined();
    expect(folded([bad])).not.toHaveProperty("specsReadRatio");
    expect(folded([bad, row])).toMatchObject({ specsReadRatio: 1 });
    expect(folded([row, { ...bad, pii: true } as HubEvent])).not.toHaveProperty("specsRead");
  }
});

test("interleaved turns preserve their own digests and update only the current batch in the task summary", async () => {
  const f = observation();
  await f.accept();
  await f.read();
  const first = f.origin.id, newer = digest("newer");
  f.origin.id = "other";
  f.report.specs[0]!.sha256 = newer;
  await f.read();
  f.origin.id = first;
  f.report.specs[0]!.id = "another";
  await f.read();
  expect(f.board.specTelemetry(1, first).specsRead[0]?.sha256).toBe(f.sha256);
  expect(f.board.specTelemetry(1).specsRead[0]).toEqual({ id: "bus", sha256: newer });
  expect(folded(f.events)?.specsRead?.[0]).toEqual({ id: digest("bus"), sha256: newer });
  expect(projectEventRow(JSON.stringify({ ...stampObservation(f.events.at(-1)!), batchSize: 3 }))).toBeUndefined();
});

type Freshness = Awaited<ReturnType<import("../src/hub/specs-status-worker.ts").SpecsStatusRunner["freshness"]>>;

/** The accept dispatcher with a runner the test answers by hand. */
function measured(held?: () => boolean) {
  const f = observation(held), exposure = { root: f.dir, at: 1, head: "head", index: "index", shallow: "absent", untracked: "untracked", specs: [] };
  const asked: { exposure: unknown; ids: readonly string[]; answer: (outcome: Freshness) => Promise<void> }[] = [], logs: string[] = [];
  const scope = Object.assign(f, { stopping: false, configRevision: 1, config: { specs: DEFAULT_SPECS_CONFIG }, log: (line: string) => { logs.push(line); },
    specsStatus: { acceptsFreshness: () => room.free, freshness: ({ exposure, ids }: { exposure: unknown; ids: readonly string[] }) => new Promise<Freshness>(resolve => {
      asked.push({ exposure, ids, answer: async outcome => { resolve(outcome); await Bun.sleep(0); } });
    }) } });
  const reads: { count: number; ids?: readonly string[] } = { count: 0 }, room = { free: true };
  Object.assign(f.report, { exposure: (ids: readonly string[]) => { reads.count++; reads.ids = ids; return exposure; } });
  const accept = (review = false) => taskOpPart1(scope as never, "codex", "hub_task_accept", { id: f.task.id }, false, false, undefined, review);
  const covering = (...ids: string[]) => { f.report.specs = ids.map(id => ({ id, path: `${id}.md`, title: id, sha256: f.sha256 })); };
  return Object.assign(scope, { accept, asked, logs, covering, reads, room });
}

test("#2674 a first notice logs its receipt at once and one more row when its specs are measured", async () => {
  const f = measured();
  f.covering("bus", "routing", "gone");
  expect(await f.accept()).toContain("bus (bus.md)");
  expect(f.events).toHaveLength(1);
  expect(f.events[0]).not.toHaveProperty("specsFreshness");
  expect(f.asked).toMatchObject([{ exposure: { root: f.dir, at: 1, head: "head", index: "index", shallow: "absent", untracked: "untracked", specs: [] }, ids: ["bus", "routing", "gone"] }]);
  expect(f.reads.ids).toEqual(["bus", "routing", "gone"]);
  const ledger = f.board.specTelemetry(f.task.id), before = folded(f.events);
  await f.asked[0]!.answer({ ok: true, reply: ["stale", "unknown", null] });
  expect(f.events).toHaveLength(2);
  expect(f.events[1]).toEqual({ ...f.events[0]!, specsFreshness: [{ id: "bus", state: "stale" }, { id: "routing", state: "unknown" }] } as HubEvent);
  const row = projectEventRow(JSON.stringify(stampObservation(f.events[1]!)));
  expect(row).toMatchObject({ specsCoveringCount: 3, specsReadCount: 0, specsReadRatio: 0, specsFreshness: [{ id: digest("bus"), state: "stale" }, { id: digest("routing"), state: "unknown" }] });
  expect(row).not.toHaveProperty("turnId");
  expect(f.board.specTelemetry(f.task.id)).toEqual(ledger);
  expect(folded(f.events)).toEqual(before);
});

test("#2674 a spec is measured at its first notice only, whatever is named or read later", async () => {
  const f = measured();
  f.covering("bus");
  await f.accept();
  await f.asked[0]!.answer({ ok: false, reason: "timeout" });
  await f.read();
  await f.accept();
  expect(f.asked).toHaveLength(1);
  f.covering("bus", "routing");
  await f.accept();
  expect(f.asked).toHaveLength(2);
  expect(f.asked[1]!.ids).toEqual(["routing"]);
  await f.asked[1]!.answer({ ok: true, reply: ["fresh"] });
  expect(f.events.at(-1)).toMatchObject({ specsCovering: ["bus", "routing"], specsFreshness: [{ id: "routing", state: "fresh" }] });
  expect(f.events.filter(event => "specsFreshness" in event)).toHaveLength(1);
});

test("#2674 the checkout is read only when a spec will be measured", async () => {
  const named = measured(); named.covering();
  await named.accept();
  expect(named.reads.count).toBe(0);
  named.covering("bus");
  await named.accept(); await named.accept();
  expect(named.reads.count).toBe(1);
  const full = measured();
  full.board.recordSpecsCovering(full.task.id, Array.from({ length: 64 }, (_, index) => `old-${index}`));
  full.covering("bus");
  expect(await full.accept()).toContain("bus (bus.md)");
  for (const held of [measured(), measured(() => true)]) {
    expect(await held.accept(true)).toContain("bus (bus.md)");
    expect(held.reads.count).toBe(0);
  }
  expect([full.reads.count, full.events.length]).toEqual([0, 1]);
  // A runner that would answer busy costs no Git call either, and the receipt stays.
  const crowded = measured(); crowded.room.free = false;
  await crowded.accept();
  expect([crowded.reads.count, crowded.asked.length, crowded.events.length, crowded.logs.length]).toEqual([0, 0, 1, 0]);
});

test("#2674 nothing measured logs no second row and at most one bounded reason", async () => {
  for (const [outcome, logged] of [
    [{ ok: true, reply: [null] }, []],
    [{ ok: false, reason: "busy" }, []],
    [{ ok: false, reason: "stopping" }, []],
    [{ ok: false, reason: "timeout" }, ["specs freshness unavailable: timeout; this notice's specs stay unmeasured; if it repeats, run ahub specs check in the project checkout"]],
    [{ ok: false, reason: "failed", cause: "worker-exit" }, ["specs freshness unavailable: worker-exit; this notice's specs stay unmeasured; if it repeats, run ahub specs check in the project checkout"]],
  ] as [Freshness, string[]][]) {
    const f = measured();
    await f.accept();
    await f.asked[0]!.answer(outcome);
    expect(f.events).toHaveLength(1);
    expect(f.logs).toEqual(logged);
  }
});

test("#2674 a measurement is dropped once the hub stops, the config changes or the task turns private", async () => {
  for (const change of [
    (f: ReturnType<typeof measured>) => { f.stopping = true; },
    (f: ReturnType<typeof measured>) => { f.configRevision++; },
    (f: ReturnType<typeof measured>) => { f.board.update(f.task.id, USER, "edited", { signals: ["pii"] }); },
  ]) {
    const f = measured();
    await f.accept();
    change(f);
    await f.asked[0]!.answer({ ok: true, reply: ["fresh"] });
    expect(f.events).toHaveLength(1);
  }
});

test("#2674 held notices, an unreadable ledger, a full ledger and an unnamed checkout start no measurement", async () => {
  const review = measured();
  await review.accept(true);
  const observer = measured(() => true);
  await observer.accept();
  for (const f of [review, observer]) { expect(f.asked).toHaveLength(0); expect(f.events).toHaveLength(0); }
  const unreadable = measured();
  unreadable.board.specTelemetry = () => { throw new Error("unavailable"); };
  await unreadable.accept();
  const unnamed = measured();
  Object.assign(unnamed.report, { exposure: undefined });
  await unnamed.accept();
  const unread = measured();
  Object.assign(unread.report, { exposure: () => undefined });
  await unread.accept();
  const full = measured();
  full.board.recordSpecsCovering(full.task.id, Array.from({ length: 64 }, (_, index) => `spec-${index}`));
  await full.accept();
  const thrown = measured();
  Object.assign(thrown.report, { exposure: () => { throw new Error("unavailable"); } });
  expect(await thrown.accept()).toContain("bus (bus.md)");
  for (const f of [unreadable, unnamed, unread, thrown, full]) { expect(f.asked).toHaveLength(0); expect(f.events).toHaveLength(1); }
  const nearly = measured();
  nearly.board.recordSpecsCovering(nearly.task.id, Array.from({ length: 63 }, (_, index) => `spec-${index}`));
  await nearly.accept();
  expect(nearly.asked).toHaveLength(1);
});

test("#2674 a receipt the event log refused is never followed by a measurement of it", async () => {
  const f = measured();
  f.event = () => false;
  expect(await f.accept()).toContain("bus (bus.md)");
  expect(f.asked).toHaveLength(0);
});

test("#2674 a measured row that lands after a later notice leaves the research coverage alone at its 64-id bound", () => {
  const notice = (prefix: string, count: number): HubEvent => {
    const specsCovering = Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
    return { type: "spec_read", task: 1, peer: "codex", pii: false, specsCoveringCount: count, specsCovering, specsReadCount: 0, specsRead: [] };
  };
  const first = notice("early", 20), later = notice("later", 60);
  const measuredRow = { ...first, specsFreshness: [{ id: "early-0", state: "fresh" }] } as HubEvent;
  const read = { ...later, turn: "first", specsReadCount: 1, specsRead: [{ id: "later-0", sha256: digest("later-0") }], batchSize: 1 } as HubEvent;
  expect(folded([first, later, read])).toMatchObject({ specsCoveringCount: 64, specsReadRatio: 1 / 64 });
  expect(folded([first, later, measuredRow, read])).toEqual(folded([first, later, read]));
  // Only a measured row is a repeat: a read whose field is damaged still counts.
  for (const damaged of [null, [], [{ id: "later-0", state: "new" }], [{ id: "later-0", state: "fresh" }]])
    expect(folded([first, later, { ...read, specsFreshness: damaged } as unknown as HubEvent])).toEqual(folded([first, later, read]));
});
