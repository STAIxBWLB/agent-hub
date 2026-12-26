import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, declaredRowScreen, realPath, type SyncResult } from "@staix/agent-mem";
import { rowScreenIdentity } from "../node_modules/@staix/agent-mem/src/memory/sync-screen.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon, type DaemonOptions } from "../src/hub/daemon.ts";
import { boardPathsDigester, composeMemorySyncOptions, hostSyncPolicyInputs } from "../src/cli/memory.ts";
import { SYNC_SCREEN_REVISION, pinSyncIdentity, syncScreenIdentity, type SyncScreenIdentityInput } from "../src/hub/memory-sync-identity.ts";
import { taskPathsDigest } from "../src/hub/task-paths-digest.ts";

// #2483: the identity behind agent-mem's declared row screen. Each covered input is changed alone, the daemon wiring runs through the
// real daemon with the host-only sync seam, and the screen sources the identity stands for are pinned.
const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const temp = () => { const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-sync-identity-2483-"))); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

function boardDb(file = ":memory:") {
  const db = new Database(file);
  db.run("CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '{}', plan TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'proposed', created INTEGER NOT NULL)");
  db.run("INSERT INTO tasks (title, refs, plan, created) VALUES ('a', '{\"paths\":[\"src/a.ts\"]}', '{\"paths\":[\"src/b.ts\"]}', 100)");
  return db;
}

test("a boardless CLI pass resolves state once and still notices a late board", () => {
  const dir = temp();
  let resolutions = 0;
  const board = boardPathsDigester(dir, cwd => { resolutions++; return cwd; });
  cleanup.push(board.close);
  const identity = pinSyncIdentity(board.digest)!;
  for (let i = 0; i < 32; i++) expect(identity()).toBe("no board");
  expect(resolutions).toBe(1);
  boardDb(join(dir, "hub.db")).close();
  expect(identity).toThrow("memory sync policy inputs changed");
  expect(resolutions).toBe(1);
});

test("a redirected state directory cannot mix one board's identity with another board's paths", () => {
  const first = temp(), second = temp();
  boardDb(join(first, "hub.db")).close();
  const other = boardDb(join(second, "hub.db"));
  other.run("UPDATE tasks SET refs = ?", [JSON.stringify({ paths: ["secret"] })]);
  other.close();
  let state = first;
  const resolveState = () => state;
  const board = boardPathsDigester(first, resolveState);
  cleanup.push(board.close);
  const identity = pinSyncIdentity(board.digest)!;
  const before = identity();
  state = second;
  expect(board.taskPaths("p", "p", "p#1@100")).toEqual(["src/a.ts", "src/b.ts"]);
  expect(identity()).toBe(before);
  const next = boardPathsDigester(first, resolveState);
  cleanup.push(next.close);
  expect(next.digest()).not.toBe(before);
  expect(next.taskPaths("p", "p", "p#1@100")).toEqual(["secret", "src/b.ts"]);
});

test("the task paths digest follows the stored refs and plan paths only, across a fresh handle and a rollback", () => {
  const dir = temp(), file = join(dir, "hub.db");
  const db = boardDb(file);
  const first = taskPathsDigest(db);
  expect(taskPathsDigest(db)).toBe(first);
  db.run("UPDATE tasks SET state = 'done', title = 'renamed'");
  expect(taskPathsDigest(db)).toBe(first);
  db.run("UPDATE tasks SET refs = '{\"paths\":[\"src/private.ts\"]}'");
  const refsChanged = taskPathsDigest(db);
  expect(refsChanged).not.toBe(first);
  db.run("UPDATE tasks SET plan = '{\"paths\":[\"src/other.ts\"]}'");
  const planChanged = taskPathsDigest(db);
  expect(new Set([first, refsChanged, planChanged]).size).toBe(3);
  db.run("UPDATE tasks SET refs = '{\"paths\":[\"src/a.ts\"]}', plan = '{\"paths\":[\"src/b.ts\"]}'");
  expect(taskPathsDigest(db)).toBe(first);
  db.close();
  const reopened = new Database(file, { readonly: true });
  expect(taskPathsDigest(reopened)).toBe(first);
  reopened.close();
});

test("a commit by another connection reaches a handle that already memoized the digest", () => {
  const dir = temp(), file = join(dir, "hub.db");
  const writer = boardDb(file), reader = new Database(file, { readonly: true });
  const before = taskPathsDigest(reader);
  writer.run("UPDATE tasks SET plan = '{\"paths\":[\"src/moved.ts\"]}'");
  expect(taskPathsDigest(reader)).not.toBe(before);
  writer.close(); reader.close();
});

function identityFixture() {
  const root = temp(), home = join(root, "home"), cwd = join(root, "repo", "pkg");
  mkdirSync(home, { recursive: true }); mkdirSync(cwd, { recursive: true });
  const state = { host: "host-1", board: "board-1", project: "work/app", tag: "daemon" as SyncScreenIdentityInput["tag"], cwd, home };
  const read = () => syncScreenIdentity({ tag: state.tag, home: state.home, cwd: state.cwd, project: state.project, host: () => state.host, board: () => state.board });
  return { root, home, cwd, state, read };
}

test("the identity repeats for equal inputs and changes when any one covered input changes alone", () => {
  const f = identityFixture();
  const base = f.read();
  expect(base).toMatch(/^[0-9a-f]{64}$/);
  expect(f.read()).toBe(base);
  const seen = new Set([base]);
  const changed = (mutate: () => void, restore: () => void) => {
    mutate();
    const value = f.read();
    expect(seen.has(value)).toBe(false);
    seen.add(value);
    restore();
    expect(f.read()).toBe(base);
  };
  changed(() => { f.state.host = "host-2"; }, () => { f.state.host = "host-1"; });
  changed(() => { f.state.board = "board-2"; }, () => { f.state.board = "board-1"; });
  changed(() => { f.state.project = "work/other"; }, () => { f.state.project = "work/app"; });
  changed(() => { f.state.tag = "cli"; }, () => { f.state.tag = "daemon"; });
  const moved = join(f.root, "elsewhere"); mkdirSync(moved);
  changed(() => { f.state.cwd = moved; }, () => { f.state.cwd = f.cwd; });
  const machine = join(f.home, "amem.config.json"), repo = join(f.root, "repo", ".amem", "config"), near = join(f.cwd, ".amem", "config");
  mkdirSync(join(f.root, "repo", ".amem")); mkdirSync(join(f.cwd, ".amem"));
  const withFile = (file: string, text: string) => changed(() => writeFileSync(file, text), () => rmSync(file));
  withFile(machine, "{\"denyPaths\":[\"secret\"]}");
  withFile(repo, "{\"piiPatterns\":[\"abc\"]}");
  withFile(near, "{\"piiPatterns\":[\"abc\"]}");
});

test("a rewrite of a config file that keeps its size still moves the identity, and a rollback gives the earlier one back", () => {
  const f = identityFixture(), machine = join(f.home, "amem.config.json");
  writeFileSync(machine, "{\"denyPaths\":[\"aaa\"]}");
  const first = f.read();
  writeFileSync(machine, "{\"denyPaths\":[\"bbb\"]}");
  const second = f.read();
  expect(second).not.toBe(first);
  writeFileSync(machine, "{\"denyPaths\":[\"aaa\"]}");
  expect(f.read()).toBe(first);
});

test("an unreadable input refuses and never yields a partial identity", () => {
  const f = identityFixture();
  mkdirSync(join(f.home, "amem.config.json"));
  expect(() => f.read()).toThrow("memory sync policy input unreadable");
  expect(pinSyncIdentity(f.read)).toBeUndefined();
});

test("a pinned identity refuses once any input moved, without naming a value, and reports the move", () => {
  const f = identityFixture();
  let moved = 0;
  const pinned = pinSyncIdentity(f.read, () => { moved++; });
  expect(pinned).toBeDefined();
  expect(pinned!()).toBe(f.read());
  f.state.board = "board-2 PRIVATE-PATH";
  let message = "";
  try { pinned!(); } catch (error) { message = (error as Error).message; }
  expect(message).toBe("memory sync policy inputs changed");
  expect(moved).toBe(1);
});

test("the CLI composition declares the final screen only when it states an identity and no caller screen exists", () => {
  const host = { screen: () => true, policyVersion: () => "v" };
  expect(rowScreenIdentity(composeMemorySyncOptions({ ...host, identity: () => "one" }, undefined, true).screen!)).toMatch(/^[0-9a-f]{64}$/);
  expect(rowScreenIdentity(composeMemorySyncOptions(host, undefined, true).screen!)).toBeUndefined();
  expect(rowScreenIdentity(composeMemorySyncOptions({ ...host, identity: () => "one" }, { screen: () => true }, true).screen!)).toBeUndefined();
  // A closure wrapped again loses the declaration, so the declared function must be the one returned.
  const inner = declaredRowScreen(() => true, { identity: () => "x" });
  expect(rowScreenIdentity(inner)).toBeDefined();
  expect(rowScreenIdentity(row => inner(row))).toBeUndefined();
});

test("adding or removing a .git entry alone moves the identity, because it decides which repository config governs", () => {
  const f = identityFixture(), repo = join(f.root, "repo");
  mkdirSync(join(repo, ".amem"));
  writeFileSync(join(repo, ".amem", "config"), "{\"piiPatterns\":[\"abc\"]}");
  const none = f.read();
  mkdirSync(join(repo, ".git"));
  const atRepo = f.read();
  expect(atRepo).not.toBe(none);
  rmSync(join(repo, ".git"), { recursive: true });
  expect(f.read()).toBe(none);
  writeFileSync(join(f.cwd, ".git"), "gitdir: elsewhere");
  const atCwd = f.read();
  expect(new Set([none, atRepo, atCwd]).size).toBe(3);
  rmSync(join(f.cwd, ".git"));
  expect(f.read()).toBe(none);
});

test("a later identity read that fails reports a move, so the refusal cannot leave the pass blocked", () => {
  const f = identityFixture();
  let moved = 0;
  const pinned = pinSyncIdentity(f.read, () => { moved++; });
  mkdirSync(join(f.home, "amem.config.json"));
  expect(() => pinned!()).toThrow("memory sync policy input unreadable");
  expect(moved).toBe(1);
});

test("a task column over the 64 KiB screen bound moves the digest although its paths are equal", () => {
  const db = boardDb();
  const before = taskPathsDigest(db);
  db.run("UPDATE tasks SET plan = ?", [JSON.stringify({ paths: ["src/b.ts"], pad: "x".repeat(70_000) })]);
  const over = taskPathsDigest(db);
  expect(over).not.toBe(before);
  db.run("UPDATE tasks SET plan = '{\"paths\":[\"src/b.ts\"]}'");
  expect(taskPathsDigest(db)).toBe(before);
  db.close();
});

function daemonFixture(piiPaths: string[] = [], deny: string[] = []) {
  const root = temp(), cwd = join(root, "project"), memoryDir = join(root, "memory"), stateDir = join(cwd, "state");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(memoryDir, { recursive: true });
  const prior = { AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  process.env.AMEM_HOME = memoryDir; process.env.AGENTHUB_HOME = join(root, "parent");
  cleanup.push(() => { for (const key of ["AMEM_HOME", "AGENTHUB_HOME"] as const) { if (prior[key] === undefined) delete process.env[key]; else process.env[key] = prior[key]; } });
  const calls: Parameters<NonNullable<DaemonOptions["memorySync"]>>[1][] = [];
  let behave: (options: Parameters<NonNullable<DaemonOptions["memorySync"]>>[1]) => Promise<SyncResult> | SyncResult = () => ({ ok: true, skipped: "no remote" } as unknown as SyncResult);
  const trigger: { run?: () => Promise<void> } = {};
  return { cwd, stateDir, calls, setBehavior: (fn: typeof behave) => { behave = fn; }, trigger, piiPaths,
    async start() {
      const daemon = await startDaemon({ cwd, stateDir, projectId: "p-sync-2483", instanceId: "i-sync-2483", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
        memorySync: async (_store: MemoryStore, options) => { calls.push(options); return behave(options); },
        memorySyncTrigger: run => { trigger.run = run; },
        config: { ...DEFAULT_CONFIG, batch_ms: 0, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
          ...(piiPaths.length ? { pii: { paths: piiPaths } } : {}),
          ...(deny.length ? { local: { ...DEFAULT_CONFIG.local, deny } } : {}),
          memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 10 } } });
      cleanup.push(() => daemon.stop());
      const person = await ControlClient.connect(stateDir, { role: "console" });
      cleanup.push(() => person.close());
      return { person, sync: async () => { await trigger.run!(); } };
    } };
}

const insertTask = (stateDir: string, refs: string) => {
  const db = new Database(join(stateDir, "hub.db"));
  db.run("INSERT INTO tasks (title, detail, class, state, refs, created, updated) VALUES ('t', '', 'implement', 'proposed', ?, 1, 1)", [refs]);
  return db;
};

test("the daemon passes a declared screen, an unchanged second pass repeats its identity, and a changed task path moves it", async () => {
  const f = daemonFixture();
  const hub = await f.start();
  await hub.sync();
  await hub.sync();
  const [first, second] = f.calls.map(call => rowScreenIdentity(call!.screen!));
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(second).toBe(first);
  const db = insertTask(f.stateDir, "{\"paths\":[\"src/a.ts\"]}");
  cleanup.push(() => db.close());
  await hub.sync();
  const third = rowScreenIdentity(f.calls[2]!.screen!);
  expect(third).not.toBe(first);
  db.run("UPDATE tasks SET refs = '{\"paths\":[\"src/b.ts\"]}'");
  await hub.sync();
  const fourth = rowScreenIdentity(f.calls[3]!.screen!);
  expect(new Set([first, third, fourth]).size).toBe(3);
});

test("local.deny reaches the daemon identity through the real host policy version", async () => {
  const identities: (string | undefined)[] = [];
  for (const deny of [[], ["secret/**"], ["other/**"]]) {
    const f = daemonFixture([], deny);
    const hub = await f.start();
    await hub.sync();
    identities.push(rowScreenIdentity(f.calls[0]!.screen!));
  }
  expect(identities.every(value => value && /^[0-9a-f]{64}$/.test(value))).toBe(true);
  expect(new Set(identities).size).toBe(3);
});

test("a set pii.paths keeps the plain screen", async () => {
  const f = daemonFixture(["private/"]);
  const hub = await f.start();
  await hub.sync();
  expect(f.calls).toHaveLength(1);
  expect(rowScreenIdentity(f.calls[0]!.screen!)).toBeUndefined();
});

test("a task path edited in the middle of a pass refuses the next identity read and the following pass evaluates the new rules", async () => {
  const f = daemonFixture();
  const hub = await f.start();
  const db = insertTask(f.stateDir, "{\"paths\":[\"src/a.ts\"]}");
  cleanup.push(() => db.close());
  let refusal = "";
  f.setBehavior(options => {
    if (!options) throw new Error("options");
    db.run("UPDATE tasks SET refs = '{\"paths\":[\"src/changed.ts\"]}'");
    try { rowScreenIdentity(options.screen!); } catch (error) { refusal = (error as Error).constructor.name; }
    return { ok: false, pushed: false, entries: 0, error: "policy refused", failure: { cause: "refusal", category: "policy" } } as unknown as SyncResult;
  });
  await hub.sync();
  expect(refusal).not.toBe("");
  // The refusal classified as a blocking policy cause, yet the moved input lifted the block.
  const syncStatus = async () => (await hub.person.request({ t: "status" })).status.memoryProfile.sync;
  expect((await syncStatus()).blocked).toBeUndefined();
  f.setBehavior(() => ({ ok: true, skipped: "no remote" } as unknown as SyncResult));
  await hub.sync();
  // The refused pass was not left blocked: a pass ran under the new paths.
  expect(f.calls).toHaveLength(2);
  expect(rowScreenIdentity(f.calls[1]!.screen!)).toMatch(/^[0-9a-f]{64}$/);
});

/** The source text of one function, from its marker through the brace that closes its body. */
function functionSource(file: string, marker: string): string {
  const text = readFileSync(join(import.meta.dir, "..", file), "utf8"), start = text.indexOf(marker);
  if (start < 0) throw new Error(`pinned function not found: ${marker}`);
  let depth = 0, index = text.indexOf("{", start + marker.length);
  for (; index < text.length; index++) {
    if (text[index] === "{") depth++;
    else if (text[index] === "}" && --depth === 0) break;
  }
  return text.slice(start, index + 1);
}

test("the sources a sync screen decides in are pinned to the screen revision", () => {
  const digest = createHash("sha256");
  for (const file of ["src/hub/memory-sync-policy.ts", "src/hub/memory-policy.ts"]) digest.update(readFileSync(join(import.meta.dir, "..", file)));
  // The host screens live in large files; pin their function bodies, not the files, so an unrelated edit does not demand a bump.
  for (const [file, marker] of [["src/hub/daemon-startup-memory.ts", "const memorySyncHostScreen ="], ["src/cli/memory.ts", "function memoryTaskPaths("],
    ["src/cli/memory.ts", "function boardPathsDigester("],
    ["src/cli/memory.ts", "function createHubMemorySyncPolicy("], ["src/hub/routing.ts", "export function detectSignals("]] as const) digest.update(functionSource(file, marker));
  // Changing these sources changes what a screen decides: bump SYNC_SCREEN_REVISION in src/hub/memory-sync-identity.ts and update the digest here.
  expect({ revision: SYNC_SCREEN_REVISION, sources: digest.digest("hex") }).toEqual({ revision: 7, sources: "7d17d53189390e765e4167a2684353309d7d61ee1413218d59e75bb805922036" });
});

test("the host sync policy version moves when local.deny, routing pii_patterns or the profile receipt generation change alone", () => {
  const cwd = temp();
  mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  const template = readFileSync(join(import.meta.dir, "../templates/routing.toml"), "utf8");
  const config = (deny: string[]) => writeFileSync(join(cwd, ".agenthub", "config.json"), JSON.stringify({ local: { deny } }));
  const routing = (pattern: string | undefined) => writeFileSync(join(cwd, ".agenthub", "routing.toml"),
    pattern === undefined ? template : template.replace(/^pii_patterns = .*$/m, `pii_patterns = ["${pattern}"]`));
  const receipt = (generation: string) => ({ profile: "p", generation, selectorRevision: "r" }) as never;
  const version = (generation = "g1") => hostSyncPolicyInputs(cwd, "/home", "proj", receipt(generation)).version;
  config([]); routing(undefined);
  const base = version();
  expect(version()).toBe(base);
  config(["secret/**"]);
  const denied = version();
  routing("zzqq");
  const patterned = version();
  config([]); routing(undefined);
  const generation = version("g2");
  expect(new Set([base, denied, patterned, generation]).size).toBe(4);
  expect(version()).toBe(base);
});
