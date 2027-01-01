import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENTS_SCHEMA, eventLog } from "../src/hub/events.ts";
import { eventEpochPath, readEventEpoch } from "../src/hub/events-epoch.ts";
import { exportEvents } from "../src/hub/events-export.ts";
import { rotateEventsIfLarge } from "../src/hub/log-rotation.ts";
import { CLASSES } from "../src/hub/task-classes.ts";
import { exportProjectId, readOnlyExportProject } from "../src/cli/events-export-project.ts";

const dirs: string[] = [];
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });
const dir = () => { const path = mkdtempSync(join(tmpdir(), "ahub-export-")); dirs.push(path); return path; };
const file = () => join(dir(), "events.jsonl");
const event = { type: "tokens", peer: "claude", n: 1 } as const;
const projectId = "test-project";
function read(path: string, cursor?: string, limit = 100) {
  return exportEvents(path, { projectId, limit, ...(cursor !== undefined ? { cursor } : {}) });
}

test("AC1 pages append and rotate without repeating a stream position", () => {
  const path = file(), append = eventLog(path);
  expect(append(event)).toBe(true);
  expect(append(event)).toBe(true);
  const first = read(path, undefined, 1);
  expect(first.rows).toHaveLength(1);
  rotateEventsIfLarge(path, { maxBytes: 0, keep: 2 });
  expect(append(event)).toBe(true);
  const next = read(path, first.trailer.nextCursor!);
  expect(next.rows).toHaveLength(2);
  expect(next.trailer.complete).toBe(true);
  expect(new Set([...first.rows, ...next.rows].map(row => [row.projectId, row.epoch, row.offset].join("/"))).size).toBe(3);
  expect(read(path, next.trailer.nextCursor!).rows).toEqual([]);
});

test("AC2 dropped segments report the exact old-stream gap", () => {
  const path = file(), append = eventLog(path);
  append(event);
  const cursor = read(path).trailer.nextCursor!;
  append(event);
  const oldest = statSync(path).size;
  rotateEventsIfLarge(path, { maxBytes: 0, keep: 1 });
  append(event);
  rotateEventsIfLarge(path, { maxBytes: 0, keep: 1 });
  expect(read(path, cursor).trailer).toMatchObject({ complete: false, reason: "rotated", gap: { from: oldest / 2, to: oldest } });
  expect(read(path).trailer).toMatchObject({ reason: "rotated", gap: { from: 0, to: oldest } });
});

test("AC3 deleting and rewriting the same or a longer stream changes epoch", () => {
  const path = file(), append = eventLog(path);
  append(event);
  const first = read(path);
  for (const count of [1, 2]) {
    rmSync(path);
    for (let n = 0; n < count; n++) append(event);
    const page = read(path, first.trailer.nextCursor!);
    expect(page.trailer).toMatchObject({ reason: "replaced", gap: { epoch: first.rows[0]!.epoch } });
    expect(page.rows).toHaveLength(count);
    expect(page.rows[0]!.epoch).not.toBe(first.rows[0]!.epoch);
  }
});

test("AC4 old logs acquire an epoch, rotation preserves it, and epoch publish failure skips append", () => {
  const path = file();
  writeFileSync(path, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n");
  const waiting = read(path);
  expect(waiting.exit).toBe(75);
  expect(waiting.trailer.reason).toBe("no-identity");
  const append = eventLog(path);
  expect(append(event)).toBe(true);
  const epoch = readEventEpoch(path);
  expect(epoch).toMatch(/^[0-9a-f]{32}$/);
  rotateEventsIfLarge(path, { maxBytes: 0 });
  expect(append(event)).toBe(true);
  expect(readEventEpoch(path)).toBe(epoch);
  const blocked = file();
  mkdirSync(eventEpochPath(blocked));
  let failures = 0;
  expect(eventLog(blocked, () => { failures++; })(event)).toBe(false);
  expect(failures).toBe(1);
  expect(readdirSync(join(blocked, ".."))).toEqual(["events.epoch"]);
});

test("AC5 unreadable files keep the cursor and an unstable read retries three times", () => {
  const path = file(), append = eventLog(path);
  append(event);
  const page = read(path), cursor = page.trailer.nextCursor!;
  if (process.getuid?.() === 0) { rmSync(path); mkdirSync(path); }
  else chmodSync(path, 0);
  const unreadable = read(path, cursor);
  expect(unreadable.exit).toBe(1);
  expect(unreadable.rows).toEqual([]);
  expect(unreadable.trailer).toMatchObject({ complete: false, reason: "unreadable", nextCursor: cursor });
  rmSync(path, { recursive: true });
  append(event);
  rotateEventsIfLarge(path, { maxBytes: 0 });
  if (process.getuid?.() === 0) { rmSync(path + ".0"); mkdirSync(path + ".0"); }
  else chmodSync(path + ".0", 0);
  expect(read(path, cursor).trailer).toMatchObject({ reason: "unreadable", nextCursor: cursor });

  const unstable = file(), next = eventLog(unstable);
  next(event);
  let attempts = 0;
  const rotated = exportEvents(unstable, { projectId, limit: 1 }, () => {
    attempts++;
    rotateEventsIfLarge(unstable, { maxBytes: 0 });
    next(event);
  });
  expect(attempts).toBe(3);
  expect(rotated.exit).toBe(75);
  expect(rotated.trailer).toMatchObject({ complete: false, reason: "unstable", nextCursor: null });
  expect(rotated.rows).toEqual([]);
});

const CLI = join(import.meta.dir, "../src/cli/main.js");
async function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd, env: { PATH: process.env.PATH, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

function tree(path: string): unknown {
  const st = statSync(path);
  return [st.mtimeMs, st.size, ...(st.isDirectory() ? readdirSync(path).sort().map(name => [name, tree(join(path, name))]) : [])];
}

test("AC6 the stopped project and Git tree do not change and Git tracing never starts", async () => {
  const root = dir(), state = join(root, ".agenthub", "state"), git = join(root, ".git");
  mkdirSync(state, { recursive: true });
  mkdirSync(git);
  const general = join(root, "trace"), eventTrace = join(root, "trace-event"), configuredTrace = join(root, "trace-configured");
  const config = join(root, "global-config");
  writeFileSync(config, '[trace2]\n  eventTarget = ' + configuredTrace + '\n');
  writeFileSync(join(git, "config"), '[remote "origin"]\n  url = https://example.test/Team/Repo.git\n');
  writeFileSync(join(state, "hub.db"), "forbidden database input");
  eventLog(join(state, "events.jsonl"))(event);
  const before = tree(root);
  const run = await cli(root, ["export", "--format", "jsonl", "--read-only"], { GIT_CONFIG_GLOBAL: config, GIT_TRACE: general, GIT_TRACE2_EVENT: eventTrace });
  expect(run.code, run.stderr).toBe(0);
  expect(run.stdout.trim().split("\n")).toHaveLength(2);
  expect(tree(root)).toEqual(before);
});

test("AC7 origin spellings share a digest without retaining userinfo or query", () => {
  const variants = [
    "https://token@example.test:443/Team/Repo.git/?secret=yes",
    "ssh://git@EXAMPLE.TEST:22/Team/Repo.git",
    "git@example.test:Team/Repo/",
  ];
  const id = (origin: string) => exportProjectId('[remote "origin"]\n url = ' + origin, "fallback");
  expect(new Set(variants.map(id)).size).toBe(1);
  expect(id("ssh://git@[2001:DB8::1]/Team/Repo.git")).toBe(id("git@[2001:db8::1]:Team/Repo"));
  expect(id(variants[0]!)).toMatch(/^[a-f0-9]{64}$/);
  expect(exportProjectId(undefined, "fallback")).toBe("local:fallback");
});

test("AC7 a linked worktree reads only the common local config", () => {
  const root = dir(), worktree = join(root, "checkout"), git = join(root, "main-git"), pointer = join(git, "worktrees", "checkout");
  mkdirSync(worktree);
  mkdirSync(pointer, { recursive: true });
  writeFileSync(join(worktree, ".git"), "gitdir: ../main-git/worktrees/checkout\n");
  writeFileSync(join(pointer, "commondir"), "../..\n");
  writeFileSync(join(pointer, "config"), '[remote "origin"]\n url = https://wrong.example.test/Repo\n');
  const config = '[include]\n path = ignored-config\n[remote "origin"]\n url = git@example.test:Team/Repo.git\n';
  writeFileSync(join(git, "config"), config);
  expect(readOnlyExportProject(worktree).projectId).toBe(exportProjectId(config, "fallback"));
});

test("AC8 and AC9 projections keep flags, count malformed rows and never copy raw fields", () => {
  const path = file(), append = eventLog(path);
  append(event);
  appendFileSync(path, JSON.stringify({ v: EVENTS_SCHEMA, type: "envelope", at: new Date().toISOString(), id: "1", from: "user", priority: "normal", hop: 0, private: true, pii: true, body: "hidden text", title: "hidden title", path: "/hidden/file" }) + "\n");
  appendFileSync(path, "broken\n" + JSON.stringify({ type: "tokens", at: new Date().toISOString() }) + "\n");
  const page = read(path);
  expect(page.rows[1]).toMatchObject({ pii: true, private: true });
  expect(JSON.stringify(page)).not.toContain("hidden");
  expect(page.trailer).toMatchObject({ schema: "agent-hub.events-export/v1", exported: 2, reason: "unparsed", unparsed: { count: 2 }, complete: false });
  expect(read(path, page.trailer.nextCursor!).rows).toEqual([]);
});

test("AC8 links daemon-shaped turns across the export and projects stale task ids", () => {
  const path = file(), append = eventLog(path);
  const peer = "codex", turn = "codex#abc.1";
  append({ type: "turn_start", peer, turn });
  append({ type: "turn_end", peer, turn, ms: 1 });
  append({ type: "supervision_turn", peer, turn });
  append({ type: "route", peer, route: "fixture", tier: "fast", source: "decision", score: 1, ms: 1, turn });
  append({ type: "route_outcome", peer, decision: "fixture", turnId: turn, turn: "completed", pii: false, latched: false });
  append({ type: "stale", id: "fixture", from: "user", peer, task: "42" });

  const page = read(path);
  expect(page.rows.map(({ kind, turnId, taskId }) => ({ kind, turnId, taskId }))).toEqual([
    ...(["turn_start", "turn_end", "supervision_turn", "route", "route_outcome"] as const).map(kind => ({ kind, turnId: turn, taskId: undefined })),
    { kind: "stale", taskId: 42, turnId: undefined },
  ]);
  expect(page.trailer).toMatchObject({ complete: true, exported: 6 });
});

test("#2267 v1 exports partial spec reads and preserves the bytes of a legacy row", () => {
  const path = file(), at = "2026-12-16T00:00:00.000Z", schema = "agent-hub.events-export/v1";
  writeFileSync(path, JSON.stringify({ v: EVENTS_SCHEMA, at, ...event }) + "\n");
  const spec = { type: "spec_read" as const, task: 7, peer: "codex", turn: "codex#abc.1", pii: false,
    specsCoveringCount: 2, specsCovering: ["S1", "S2"], specsReadCount: 1, specsRead: [{ id: "S1", sha256: "a".repeat(64) }] };
  const append = eventLog(path);
  expect(append(spec)).toBe(true);
  expect(append({ ...spec, specsCovering: ["S1", "S1"] })).toBe(true);
  const page = read(path);
  expect(JSON.stringify(page.rows[0])).toBe(JSON.stringify({
    schema, projectId, epoch: readEventEpoch(path), offset: 0, at, kind: "tokens", usage: { tokens: 1 }, pii: false, private: false,
  }));
  const ids = ["S1", "S2"].map(id => createHash("sha256").update(id).digest("hex"));
  expect(page.rows[1]).toMatchObject({ schema, kind: "spec_read", specsCovering: ids, specsCoveringCount: 2,
    specsRead: [{ id: ids[0], sha256: "a".repeat(64) }], specsReadCount: 1, specsReadRatio: 0.5 });
  expect(page.trailer).toMatchObject({ schema, exported: 2, reason: "unparsed", unparsed: { count: 1 } });
});

test("#2674 a public spec row exports measured freshness in covering order, and an invalid list drops only that field", () => {
  const path = file(), append = eventLog(path);
  const spec = { type: "spec_read" as const, task: 7, peer: "codex", pii: false,
    specsCoveringCount: 5, specsCovering: ["S1", "S2", "S3", "S4", "S5"], specsReadCount: 0, specsRead: [] };
  const states = ["fresh", "stale", "unverified", "nonancestor", "unknown"] as const;
  const every = spec.specsCovering.map((id, index) => ({ id, state: states[index]! })), first = every[0]!;
  const invalid = [[], null, "fresh", {}, [null], [{ id: "S9", state: "fresh" }], [first, first], [{ id: "S1", state: "new" }], [{ id: "S1" }],
    [{ ...first, commitsSince: 2 }], [first, { id: "S2", state: "Stale" }], Array.from({ length: 65 }, () => first)];
  append({ ...spec, specsFreshness: [...every].reverse() });
  append({ ...spec, specsFreshness: [every[3]!, every[1]!] });
  for (const specsFreshness of [undefined, ...invalid]) append({ ...spec, specsFreshness } as never);
  append({ ...spec, specsFreshness: every, pii: true });
  append({ ...spec, specsFreshness: every, private: true });
  const page = read(path), hash = (id: string) => createHash("sha256").update(id).digest("hex");
  expect(page.trailer).toMatchObject({ complete: true, exported: 5 + invalid.length });
  expect(page.rows[0]).toMatchObject({ schema: "agent-hub.events-export/v1", specsFreshness: every.map(row => ({ id: hash(row.id), state: row.state })) });
  expect(page.rows[1]!.specsFreshness).toEqual([{ id: hash("S2"), state: "stale" }, { id: hash("S4"), state: "nonancestor" }]);
  const bytes = (row: object) => JSON.stringify({ ...row, at: "", offset: 0 }), legacy = page.rows[2]!;
  expect(Object.keys(legacy)).not.toContain("specsFreshness");
  for (const row of page.rows.slice(3, 3 + invalid.length)) expect(bytes(row)).toBe(bytes(legacy));
  for (const row of page.rows.slice(-2)) expect(row).not.toHaveProperty("specsFreshness");
});

test("#2129 task rows carry event, state and class, and usage rows carry what served them", () => {
  const path = file(), append = eventLog(path);
  const task = { type: "task", id: 7, event: "changes_requested", by: "claude", state: "changes_requested", owner: "codex", reviewer: "claude", class: "implement", pii: false } as const;
  const usage = { type: "usage", peer: "kimi", source: "omniroute", id: "fixture", inputTokens: 3, provider: "fixture-provider", servedModel: "fixture/model-1.0" } as const;
  const labels = (row: object) => Object.fromEntries(Object.entries(row).filter(([key]) => ["event", "state", "class", "provider", "servedModel"].includes(key)));
  append(task);
  append(usage);
  append({ ...task, pii: true });
  append({ ...usage, pii: true });
  append({ ...task, event: "hidden free text", state: "hidden", class: "hidden" });
  append({ ...usage, provider: "hidden provider text", servedModel: "h".repeat(161) });
  append({ type: "usage", peer: "codex", source: "codex_appserver", id: "fixture", inputTokens: 1 });
  append({ type: "cohort", id: 1, event: "formed", silent: false, tasks: [7], owners: ["codex"] });

  const page = read(path);
  expect(page.rows.map(labels)).toEqual([
    { event: "changes_requested", state: "changes_requested", class: "implement" },
    { provider: "fixture-provider", servedModel: "fixture/model-1.0" },
    {}, {}, {}, {}, {}, {},
  ]);
  expect(page.rows.map(row => row.schema)).toEqual(Array(8).fill("agent-hub.events-export/v1"));
  expect(page.rows[3]).toMatchObject({ pii: true, usage: { inputTokens: 3 } });
  expect(JSON.stringify(page)).not.toMatch(/hidden|hhh|codex|claude/);
  expect(page.trailer).toMatchObject({ complete: true, exported: 8 });
});

test("#2129 every task event, state and class docs/events.md lists is exported as written", async () => {
  const section = (await Bun.file(join(import.meta.dir, "../docs/events.md")).text()).split("## Read-only event export")[1]!.split("\n## ")[0]!;
  const listed = (field: string) => [...section.match(new RegExp(`^- \`${field}\`: ([^]*?)\\.$`, "m"))![1]!.matchAll(/`([^`]+)`/g)].map(match => match[1]!);
  expect(listed("class")).toEqual([...CLASSES]);
  for (const field of ["event", "state", "class"]) {
    const path = file(), append = eventLog(path), values = listed(field);
    expect(values.length).toBeGreaterThan(5);
    for (const value of values) append({ type: "task", id: 7, event: "done", by: "user", state: "approved", owner: null, reviewer: null, class: "test", pii: false, [field]: value });
    expect(read(path).rows.map(row => (row as unknown as Record<string, unknown>)[field])).toEqual(values);
  }
});

test("AC9 invalid read-only export flags exit with a usage error and no JSONL", async () => {
  const root = dir(), base = ["export", "--format", "jsonl", "--read-only"];
  for (const [args, error] of [
    [["--read-only"], "duplicate export flag"],
    [["--unknown"], "unsupported read-only export flag"],
    [["--limit"], "missing export flag value"],
    [["--limit", "10001"], "--limit must be an integer"],
    [["--cursor", "invalid!"], "usage: invalid event cursor"],
  ] as const) {
    const out = await cli(root, [...base, ...args]);
    expect(out.code).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(error);
    expect(out.stderr).toContain("ahub export --format jsonl --read-only");
  }
});

test("AC7 git transport omits its default port from the project ID", () => {
  const id = (origin: string) => exportProjectId('[remote "origin"]\n url = ' + origin, "fallback");
  const canonical = id("git://example.test/Team/Repo.git");
  expect(id("git://EXAMPLE.TEST:9418/Team/Repo.git")).toBe(canonical);
  expect(id("git://example.test:9419/Team/Repo.git")).not.toBe(canonical);
});

test("AC7 Git SSH aliases share a project ID with the canonical transport", () => {
  const id = (origin: string) => exportProjectId('[remote "origin"]\n url = ' + origin, "fallback");
  const canonical = id("ssh://example.test/Team/Repo");
  expect(id("git+ssh://EXAMPLE.TEST:22/Team/Repo.git")).toBe(canonical);
  expect(id("ssh+git://example.test/Team/Repo")).toBe(canonical);
  expect(id("ssh+git://example.test:22/Team/Repo")).toBe(canonical);
  expect(id("git+ssh://example.test:2222/Team/Repo")).not.toBe(canonical);
});

test("AC8 a known event missing its schema version is unparsed", () => {
  const path = file(), append = eventLog(path);
  append(event);
  appendFileSync(path, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n");
  const page = read(path);
  expect(page.rows).toHaveLength(1);
  expect(page.trailer).toMatchObject({ complete: false, reason: "unparsed", unparsed: { count: 1 } });
});

test("AC8 release authorization needs one complete documentation variant", () => {
  const path = file(), append = eventLog(path);
  const release = { type: "release_authorization", by: "user", authorization: "fixture", commit: "a".repeat(40), version: "0.1.0" } as const;
  const docsDigest = "b".repeat(64);
  append({ ...release, docs: "none" });
  append({ ...release, docsDigest, documents: 1 });
  appendFileSync(path, [release, { ...release, docsDigest }].map(row =>
    JSON.stringify({ ...row, v: EVENTS_SCHEMA, at: new Date().toISOString() }) + "\n").join(""));
  const page = read(path);
  expect(page.rows.map(row => row.kind)).toEqual(["release_authorization", "release_authorization"]);
  expect(page.trailer).toMatchObject({ complete: false, reason: "unparsed", unparsed: { count: 2 } });
});

test("AC9 help and both project selector positions name read-only refusals", async () => {
  const root = dir(), base = ["export", "--format", "jsonl", "--read-only"];
  for (const [args, flag] of [
    [["--project", root, ...base], "--project"],
    [[...base, "--project", root], "--project"],
    [[...base, "--since", "7d"], "--since"],
    [[...base, "--live-test"], "--live-test"],
  ] as const) {
    const out = await cli(root, [...args]);
    expect(out.code).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(flag);
  }
  const tools = await cli(root, base, { AGENTHUB_PEER_ID: "claude", AGENTHUB_MODE: "tools" });
  expect(tools.code).toBe(1);
  expect(tools.stderr).toContain("tools-role delegation");
  const help = await cli(root, ["help", "export"]);
  for (const flag of ["--read-only", "--project", "--since", "--live-test"]) expect(help.stdout).toContain(flag);
});
