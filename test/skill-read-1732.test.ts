import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { peerSkillDirectory } from "../src/adapters/definitions/native-cli-skills.ts";
import { runTool, type ToolContext } from "../src/local/tools.ts";
import { sha256Hex } from "../src/primitives.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { until3000MsAt10Ms as until } from "./helpers/until.ts";
import { USER } from "../src/hub/envelope.ts";
import { readEvents, EVENTS_SCHEMA, type HubEvent, type StampedEvent } from "../src/hub/events.ts";
import { projectEventRow } from "../src/hub/events-export-row.ts";
import { realPath } from "../src/hub/project.ts";
import { taskRecords } from "../src/hub/research.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { scanSkills, SKILL_ROOT_LIMIT } from "../src/hub/skill-roots.ts";
import { Tasks } from "../src/hub/tasks.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function temporary() {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-skills-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
const body = "fixture-only manifest text";
function manifest(directory: string, id: string) {
  const file = join(directory, id, "SKILL.md");
  mkdirSync(join(directory, id), { recursive: true });
  writeFileSync(file, body);
  return file;
}

function fixture(held?: () => boolean) {
  const cwd = temporary(), db = join(cwd, "hub.db");
  const old = new Database(db);
  old.run("CREATE TABLE spec_read_ledger (task INTEGER NOT NULL, turn TEXT NOT NULL, covering INTEGER NOT NULL DEFAULT 0, covering_ids TEXT NOT NULL DEFAULT '[]', reads TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(task,turn))");
  old.run("INSERT INTO spec_read_ledger(task,turn,covering,covering_ids) VALUES(1,'',1,?)", [JSON.stringify(["S"])]);
  old.close();
  const board = new Board(db);
  cleanup.push(() => board.close());
  const bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({ board, bus, cwd, project: "fixture", routing: () => loadRouting(cwd), notify: () => {},
    piiScreen: async () => ({ label: "clear", ms: 0 }), reviewObserverInput: held });
  const task = board.propose(USER, { title: "fixture", class: "implement" }).id;
  const turn = { id: "codex#test.1", private: false, attribution: { task, attribution: "delivery" as const } };
  const directory = peerSkillDirectory("codex", cwd, { HOME: cwd }, false)!;
  const path = manifest(directory, "alpha"), other = manifest(directory, "beta");
  const events: HubEvent[] = [];
  const start = (current = turn) => tasks.skillReads.start("codex", current, () => ({ directory, cwd }), event => events.push(event));
  return { cwd, db, directory, path, other, board, task, turn, events, start, observer: tasks.skillReads };
}

const command = (path: string) => ({ type: "commandExecution", status: "completed", exitCode: 0, commandActions: [{ type: "read", path }] });
const stamp = (event: HubEvent): StampedEvent => ({ v: EVENTS_SCHEMA, at: "2026-12-16T00:00:01.000Z", ...event } as StampedEvent);
const exported = (event: HubEvent) => projectEventRow(JSON.stringify(stamp(event)));
function folded(events: HubEvent[]) {
  const task = { type: "task" as const, id: 1, by: "codex", owner: "codex", reviewer: USER, class: "implement", pii: false };
  return taskRecords([
    { ...stamp({ ...task, event: "proposed", state: "in_progress" }), at: "2026-12-16T00:00:00.000Z" },
    ...events.map(stamp),
    { ...stamp({ ...task, event: "approved", state: "approved" }), at: "2026-12-16T00:00:02.000Z" },
  ], "project", { version: "fixture", source: "backfill" })[0]!.skills;
}

test("an upgraded T2a ledger retains S and tracks two installed skills with one completed native read", () => {
  const f = fixture();
  f.start();
  expect(f.board.skillTelemetry(f.task, f.turn.id)).toEqual({ skillsAvailableCount: 2, skillsReadCount: 0, skillsAvailable: ["alpha", "beta"], skillsRead: [] });
  expect(exported(f.events[0]!)?.skillsReadRatio).toBe(0);
  f.board.recordSpecsRead(f.task, f.turn.id, [{ id: "S", sha256: sha256Hex("spec") }]);
  f.observer.command(f.turn, { ...command(f.other), exitCode: 1 });
  f.observer.command(f.turn, { ...command(f.other), status: "failed" });
  f.observer.command(f.turn, { ...command(f.other), command: f.other, commandActions: [] });
  f.observer.command(f.turn, { ...command("beta/SKILL.md"), cwd: f.cwd });
  f.observer.command(f.turn, command(manifest(f.directory, "late")));
  f.observer.command(f.turn, command(manifest(f.cwd, "beta")));
  f.observer.command(f.turn, { ...command("alpha/SKILL.md"), cwd: f.directory });
  expect(f.events).toHaveLength(2);
  f.observer.command(f.turn, command(f.path));
  expect(f.events).toHaveLength(2);
  expect(f.board.specTelemetry(f.task, f.turn.id)).toMatchObject({ specsCovering: ["S"], specsReadCount: 1 });
  const row = { skillsAvailableCount: 2, skillsReadCount: 1, skillsAvailable: ["alpha", "beta"], skillsRead: [{ id: "alpha", sha256: sha256Hex(body) }] };
  expect(f.board.skillTelemetry(f.task)).toEqual(row);
  expect(f.board.skillTelemetry(f.task, f.turn.id)).toEqual(row);
  expect(f.events[1]).toMatchObject({ type: "skill_read", turn: f.turn.id, task: f.task, ...row });
  const fields = { ...row, skillsAvailable: ["alpha", "beta"].map(sha256Hex),
    skillsRead: [{ id: sha256Hex("alpha"), sha256: sha256Hex(body) }], skillsReadRatio: 0.5 };
  expect(exported(f.events[1]!)).toMatchObject({ turnId: f.turn.id, taskId: f.task, ...fields });
  expect(folded(f.events)).toEqual(fields);
  expect(JSON.stringify(f.events)).not.toContain(f.cwd);
  expect(JSON.stringify(f.events)).not.toContain(body);
});

test("a peer with no verified read channel stays unobserved in the ledger and both exports", () => {
  const f = fixture();
  for (const kind of ["kimi", "qwen", "jcode", "pi", "local", "claude", "agy", "custom"]) {
    const turn = { ...f.turn, id: kind + "#test.1" };
    f.observer.start(kind, turn, () => ({ cwd: f.cwd, directory: peerSkillDirectory(kind, f.cwd, { HOME: f.cwd }, false) }), e => f.events.push(e));
    f.observer.command(turn, command(f.path));
    expect(f.board.skillTelemetry(f.task, turn.id)?.skillsReadCount).toBe("unobserved");
    expect(exported(f.events.at(-1)!)).toMatchObject({ skillsReadCount: "unobserved", skillsReadRatio: null });
  }
  f.start();
  expect(f.board.skillTelemetry(f.task)?.skillsReadCount).toBe("unobserved");
  expect(folded(f.events)).toEqual({ skillsAvailableCount: "unobserved", skillsReadCount: "unobserved", skillsReadRatio: null });
});

test("tool hooks require the same turn, call, manifest and digest, and local reads require the observed bytes", () => {
  const f = fixture();
  f.start();
  const hook = (phase: string, id: string, file = f.path, turn = f.turn) => f.observer.hook(turn, phase, id, "Read", { file_path: file });
  hook("post", "no-pre");
  hook("pre", "1"); hook("post", "1", f.other);
  hook("pre", "2"); hook("post", "2", f.path, { ...f.turn });
  hook("pre", "3"); writeFileSync(f.path, "changed"); hook("post", "3");
  f.observer.local(f.turn, f.other, Buffer.from("stale"));
  expect(f.events).toHaveLength(1);
  hook("pre", "4"); hook("post", "4");
  f.observer.local(f.turn, f.other, Buffer.from(body));
  expect(f.board.skillTelemetry(f.task)?.skillsRead).toEqual([
    { id: "alpha", sha256: sha256Hex("changed") }, { id: "beta", sha256: sha256Hex(body) },
  ]);
  expect(folded(f.events)?.skillsReadRatio).toBe(1);
});

test("the sandboxed read tool reports delivered bytes without an edit guard and skips denied or empty ranges", async () => {
  const f = fixture();
  f.start();
  const ctx: ToolContext = {
    cwd: f.cwd, sandboxProfile: "", deny: ["beta/"], permit: async () => false, send: () => "",
    skillRead: (file, bytes) => f.observer.local(f.turn, file, bytes),
  };
  const read = (path: string, offset = 1) => runTool("read", JSON.stringify({ path, offset }), ctx);
  expect(await read(f.other)).toMatch(/error/);
  expect(await read(f.path, 9)).toBe("");
  expect(f.events).toHaveLength(1);
  writeFileSync(f.path, "");
  expect(await read(f.path)).toBe("1\t");
  expect(f.events).toHaveLength(1);
  expect(f.board.skillTelemetry(f.task)?.skillsReadCount).toBe(0);
  writeFileSync(f.path, body);
  expect(await read(f.path)).toContain(body);
  expect(f.board.skillTelemetry(f.task)?.skillsReadCount).toBe(1);
});

test("private turns and private tasks persist only counts, including on replay", () => {
  for (const privateTurn of [true, false]) {
    const f = fixture();
    if (!privateTurn) f.board.update(f.task, USER, "private", { signals: ["pii_path"] });
    f.turn.private = privateTurn;
    f.start();
    f.observer.command(f.turn, command(f.path));
    const counts = { skillsAvailableCount: 2, skillsReadCount: 1 };
    expect(f.board.skillTelemetry(f.task)).toEqual(counts);
    expect(f.board.skillTelemetry(f.task, f.turn.id)).toEqual(counts);
    expect(f.events[1]).toMatchObject({ ...counts, pii: true });
    expect(f.events[1]).not.toHaveProperty("turn");
    expect(folded(f.events)).toEqual({ ...counts, skillsReadRatio: null });
    expect(exported(f.events[1]!)).toMatchObject({ ...counts, skillsReadRatio: null });
    const output = JSON.stringify([f.events, f.events.map(exported), folded(f.events)]);
    for (const secret of ["alpha", "beta", f.cwd, body, sha256Hex("alpha"), sha256Hex(body)]) expect(output).not.toContain(secret);
  }
});

test("an observer hold suppresses both sinks and a late turn cannot inherit it", () => {
  let held = true;
  const f = fixture(() => held);
  f.start();
  held = false;
  f.observer.command(f.turn, command(f.path));
  expect(f.events).toHaveLength(0);
  expect(f.board.skillTelemetry(f.task)).toBeUndefined();
  f.start();
  held = true;
  f.observer.command(f.turn, command(f.path));
  held = false;
  f.observer.command(f.turn, command(f.path));
  expect(f.events).toHaveLength(1);
  expect(f.board.skillTelemetry(f.task)?.skillsReadCount).toBe(0);
});

test("linked skill directories and changed manifests do not escape the resolved inventory", () => {
  const f = fixture();
  symlinkSync(f.cwd, join(f.directory, "linked"));
  writeFileSync(join(f.cwd, "SKILL.md"), "outside");
  f.start();
  rmSync(f.path);
  symlinkSync(join(f.cwd, "SKILL.md"), f.path);
  f.observer.command(f.turn, command(f.path));
  expect(f.board.skillTelemetry(f.task)).toMatchObject({ skillsAvailable: ["alpha", "beta"], skillsReadCount: 0 });
  const empty = join(f.cwd, "empty");
  mkdirSync(empty);
  expect(scanSkills(empty)).toEqual({ root: empty, ids: [] });
  const unsafe = manifest(empty, "free text");
  expect(scanSkills(empty)).toBeUndefined();
  rmSync(unsafe);
  for (let i = 0; i <= SKILL_ROOT_LIMIT * 2; i++) writeFileSync(join(empty, "junk" + i), "");
  expect(scanSkills(empty)).toBeUndefined();
});

test("only an enabled user plugin and observing hooks supply Claude's skill root", () => {
  const cwd = temporary(), root = join(cwd, ".claude"), plugin = "agent-hub@agent-hub";
  const installPath = join(root, "plugins", "cache", "agent-hub", "agent-hub", "1");
  const skills = join(installPath, "skills");
  manifest(skills, "ahub");
  const directory = (hooks: boolean) => peerSkillDirectory("claude", cwd, { HOME: cwd }, hooks);
  writeFileSync(join(root, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { [plugin]: [{ scope: "user", installPath }] } }));
  expect(directory(true)).toBeUndefined();
  writeFileSync(join(root, "settings.json"), JSON.stringify({ enabledPlugins: { [plugin]: true } }));
  expect(directory(false)).toBeUndefined();
  expect(directory(true)).toBe(skills);
  writeFileSync(join(root, "settings.local.json"), JSON.stringify({ enabledPlugins: { [plugin]: false } }));
  expect(directory(true)).toBeUndefined();
});

test("interleaved turns preserve each digest without letting a cumulative event roll back another read", () => {
  const f = fixture(), second = { ...f.turn, id: "codex#test.2" };
  f.start();
  f.observer.command(f.turn, command(f.path));
  f.start(second);
  writeFileSync(f.path, "second");
  f.observer.command(second, command(f.path));
  f.observer.command(f.turn, command(f.other));
  expect(f.board.skillTelemetry(f.task, f.turn.id)?.skillsRead?.[0]?.sha256).toBe(sha256Hex(body));
  expect(f.board.skillTelemetry(f.task)?.skillsRead?.[0]?.sha256).toBe(sha256Hex("second"));
  expect(folded(f.events)).toMatchObject({ skillsReadCount: 2, skillsReadRatio: 1,
    skillsRead: [{ id: sha256Hex("alpha"), sha256: sha256Hex("second") }, { id: sha256Hex("beta"), sha256: sha256Hex(body) }] });
  const raw = stamp(f.events.at(-1)!);
  for (const change of [{ skillsAvailableCount: 1 }, { skillsAvailable: ["alpha", "alpha"] }, { skillsReadCount: 7 },
    { skillsReadCount: 1, skillsRead: [{ id: "../beta", sha256: sha256Hex(body) }] }, { turn: undefined }])
    expect(projectEventRow(JSON.stringify({ ...raw, ...change }))).toBeUndefined();
});

// A real daemon and its launch-bound control channel in an isolated home. No native agent or provider runs.
test("a managed agy hook updates the attributed turn even with turn-free coordination off", async () => {
  const cwd = temporary(), home = temporary(), stateDir = join(cwd, "state");
  const old = { HOME: process.env.HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME, AMEM_HOME: process.env.AMEM_HOME };
  const session = crypto.randomUUID(), logs = join(home, ".gemini/antigravity-cli/brain", session, ".system_generated/logs");
  const transcriptPath = join(logs, "transcript_full.jsonl");
  mkdirSync(logs, { recursive: true }); writeFileSync(transcriptPath, "");
  const path = manifest(join(home, ".gemini/config/skills"), "alpha");
  const config = { ...DEFAULT_CONFIG, roster: { agy: true }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } };
  mkdirSync(stateDir);
  const board = new Board(join(stateDir, "hub.db"));
  try {
    const row = board.propose(USER, { title: "fixture", class: "implement" });
    board.update(row.id, "agy", "accepted", { state: "in_progress", owner: "agy" });
  } finally { board.close(); }
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const clients: ControlClient[] = [];
  try {
    Object.assign(process.env, { HOME: home, AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "memory") });
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
    const person = await ControlClient.connect(stateDir, { role: "console" }); clients.push(person);
    const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "agy" }); clients.push(tools);
    const admission = await person.request({ t: "native_hook_launch", op: "begin", peer: "agy" });
    expect(admission.ok).toBe(true);
    clients.push(await ControlClient.connect(stateDir, { role: "peer", peer: "agy", channel: false }));
    await until(() => daemon?.bus.peers.get("agy")?.state === "idle");
    const hook = (event: string, launch = admission.launchId) => tools.request({ t: "native_facts", event,
      payload: { conversationId: session, transcriptPath, workspacePaths: [cwd], invocationNum: 0, stepIdx: 5, toolCall: { name: "read_file", args: { Path: path } } },
      nativeInstanceId: admission.instanceId, nativeLaunchId: launch });
    expect((await hook("PreInvocation")).ok).toBe(true);
    expect((await hook("PreToolUse")).ok).toBe(true);
    expect((await hook("PostToolUse", "stale")).ok).toBe(false);
    expect((await hook("PostToolUse")).ok).toBe(true);
    const events = readEvents(join(stateDir, "events.jsonl"));
    const start = events.find(row => row.type === "turn_start" && row.peer === "agy");
    if (start?.type !== "turn_start") throw new Error("no agy turn");
    expect(events.filter(row => row.type === "skill_read")).toMatchObject([
      { peer: "agy", task: 1, turn: start.turn, skillsAvailable: ["alpha"], skillsReadCount: 0 },
      { peer: "agy", task: 1, turn: start.turn, skillsRead: [{ id: "alpha", sha256: sha256Hex(body) }] },
    ]);
  } finally {
    for (const client of clients.reverse()) client.close();
    try { await daemon?.stop(); } finally {
      for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}, 20000);
