import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, memoryProjectKey, migrate } from "@staix/agent-mem";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { memoryCommand, goalCommand } from "../src/cli/memory.ts";
import { realPath } from "../src/hub/project.ts";

const dirs: string[] = [], closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const value = realPath(mkdtempSync(join(tmpdir(), "ahub-profile-cli-"))); dirs.push(value); return value; };
const G = "d".repeat(32);
function fixture() {
  const home = temp(), cwd = temp(); mkdirSync(join(cwd, ".agenthub")); writeFileSync(join(cwd, ".agenthub", "config.json"), "{}\n");
  const project = memoryProjectKey(cwd), store = new MemoryStore({ home, deferPromotions: true });
  closes.push(() => store.close());
  const id = store.note({ op: "note", project, scope: "project", tier: "long", kind: "contract", peer: "person", source: "person", text: "selected profile note", about: [] });
  return { home, cwd, project, store, id, memoryDir: store.dir };
}
async function selectGeneration(home: string, memoryDir: string) {
  await migrate({ memoryDir, generation: G, mode: "apply", authorizedPerson: true, tty: true });
  const store = new MemoryStore({ home, deferPromotions: true }); closes.push(() => store.close()); return store;
}

test("memory and goal person output reports the actual selected profile while JSON lists remain arrays", async () => {
  const f = fixture();
  expect(await memoryCommand(["list"], f.cwd, { store: f.store, person: true })).toContain("memory profile: shared-v1");
  expect(await goalCommand(["list"], f.cwd, { store: f.store, person: true })).toContain("memory profile: shared-v1");
  const memories = JSON.parse(await memoryCommand(["list", "--json"], f.cwd, { store: f.store, person: true }));
  const goals = JSON.parse(await goalCommand(["list", "--json"], f.cwd, { store: f.store, person: true }));
  expect(Array.isArray(memories)).toBe(true); expect(memories[0]?.id).toBe(f.id); expect(Array.isArray(goals)).toBe(true);
});

test("generation CLI receipts include nonzero skipped legacy rows and default-open goals close cleanly", async () => {
  const f = fixture();
  appendFileSync(join(f.memoryDir, "log", `${f.store.machine.id}.jsonl`), "malformed legacy line\n");
  const store = await selectGeneration(f.home, f.memoryDir);
  expect(await memoryCommand(["list"], f.cwd, { store, person: true })).toContain(`memory profile: generation ${G}; skipped malformed legacy rows: 1`);
  expect(await goalCommand(["list"], f.cwd, { store, person: true })).toContain(`memory profile: generation ${G}; skipped malformed legacy rows: 1`);
  const previous = process.env.AMEM_HOME; process.env.AMEM_HOME = f.memoryDir;
  try {
    expect(await memoryCommand(["list"], f.cwd, { person: true })).toContain(`memory profile: generation ${G}`);
    expect(await goalCommand(["list"], f.cwd, { person: true })).toContain(`memory profile: generation ${G}; skipped malformed legacy rows: 1`);
    expect(Array.isArray(JSON.parse(await memoryCommand(["list", "--json"], f.cwd)))).toBe(true);
  } finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
});

test("injected stale-profile stores refuse rather than silently falling back and retain caller close ownership", async () => {
  const f = fixture(); await selectGeneration(f.home, f.memoryDir);
  await expect(memoryCommand(["list"], f.cwd, { store: f.store, person: true })).rejects.toThrow("memory profile unavailable");
  await expect(goalCommand(["list"], f.cwd, { store: f.store, person: true })).rejects.toThrow("memory profile unavailable");
  expect(f.store.get(f.id)?.text).toBe("selected profile note");
});

test("invalid selected profile refuses before a default CLI open can create legacy storage effects", async () => {
  const home = temp(), cwd = temp(), memoryDir = join(home, "memory"); mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, "profile.json"), JSON.stringify({ schema: "agent-mem.profile/v1", kind: "generation", generation: G }));
  const before = readFileSync(join(memoryDir, "profile.json"));
  const previous = process.env.AMEM_HOME; process.env.AMEM_HOME = memoryDir;
  try {
    await expect(memoryCommand(["list"], cwd)).rejects.toThrow();
    expect(existsSync(join(memoryDir, "machine.json"))).toBe(false);
    expect(readdirSync(memoryDir).some((name) => /^index(-v\d+)?\.db$/.test(name))).toBe(false);
    expect(readFileSync(join(memoryDir, "profile.json"))).toEqual(before);
  } finally { if (previous === undefined) delete process.env.AMEM_HOME; else process.env.AMEM_HOME = previous; }
});


test("profile-check admits agent diagnosis and decay JSON alone carries additive profile metadata", async () => {
  expect(classifyPeerCommand("memory", ["profile-check"])).toBe("allowed");
  expect(classifyPeerCommand("memory", ["profile-check", "--json"])).toBe("allowed");
  expect(classifyPeerCommand("memory", ["--json", "profile-check"])).toBe("allowed");
  const f = fixture();
  const result = JSON.parse(await memoryCommand(["decay", "--json"], f.cwd, { store: f.store, person: true }));
  expect(result.memoryProfile).toMatchObject({ profile: "shared-v1", state: "ready" });
  expect(Array.isArray(result.candidates)).toBe(true);
  expect(JSON.parse(await memoryCommand(["list", "--json"], f.cwd, { store: f.store, person: true }))[0]?.memoryProfile).toBeUndefined();
});

test("declined person inspection reports complete generation ids without exposing row text", async () => {
  const f = fixture();
  const store = await selectGeneration(f.home, f.memoryDir);
  writeFileSync(join(f.cwd, ".agenthub", "config.json"), JSON.stringify({ pii: { paths: ["private/student.txt"] } }));
  const id = store.note({ op: "note", project: f.project, scope: "project", tier: "long", kind: "finding", peer: "person", source: "person", text: "details in private/student.txt; never print this text", about: ["file:private/student.txt"] });
  let inspectedTargets = 0, inspectedSnapshots = 0;
  const openedSyncTargets = store.openedSyncTargets.bind(store), prunePort = store.prunePort.bind(store);
  store.openedSyncTargets = () => { inspectedTargets++; return openedSyncTargets(); };
  store.prunePort = () => { inspectedSnapshots++; return prunePort(); };
  const result = JSON.parse(await memoryCommand(["declined", "--json"], f.cwd, { store, person: true }));
  expect(result).toMatchObject({ complete: true, rows: [{ id, rule: "host" }], memoryProfile: { profile: "generation", state: "ready" } });
  expect(inspectedTargets).toBeGreaterThan(0);
  expect(inspectedSnapshots).toBe(0);
  expect(JSON.stringify(result)).not.toContain("never print this text");
  expect(JSON.stringify(result)).not.toContain("private/student.txt");
  // #1522: an agent may inspect declined rows, and sees the same screened result without the person-only generation id or row text.
  const agentView = await memoryCommand(["declined"], f.cwd, { store, person: false });
  expect(agentView).not.toContain(G); expect(agentView).not.toContain("never print this text"); expect(agentView).not.toContain("private/student.txt");
  const human = await memoryCommand(["declined"], f.cwd, { store, person: true });
  expect(human).toContain(`mem:${id} host`);
  expect(human).not.toContain("never print this text"); expect(human).not.toContain("private/student.txt");
});

test("declined person inspection confirms an empty shared-v1 result through bounded physical inspection", async () => {
  const f = fixture(), store = f.store;
  let inspectedTargets = 0, inspectedSnapshots = 0;
  const openedSyncTargets = store.openedSyncTargets.bind(store), prunePort = store.prunePort.bind(store);
  store.openedSyncTargets = () => { inspectedTargets++; return openedSyncTargets(); };
  store.prunePort = () => { inspectedSnapshots++; return prunePort(); };
  const result = JSON.parse(await memoryCommand(["declined", "--json"], f.cwd, { store, person: true }));
  expect(result).toMatchObject({ rows: [], complete: true });
  expect(inspectedTargets).toBeGreaterThan(0);
  expect(inspectedSnapshots).toBe(0);
  expect(JSON.stringify(result)).not.toContain("selected profile note");
  expect(await memoryCommand(["declined"], f.cwd, { store, person: true })).toContain("no declined physical outbound rows; inspection complete");
});

test("manual sync does not apply current-project task paths to a foreign project's task note", async () => {
  const f = fixture(), task = "foreign-project#1@1";
  f.store.note({ op: "note", project: "foreign-project", scope: "project", tier: "long", kind: "finding", peer: "codex", source: "hub", task, text: "safe foreign project note", about: [] });
  const stopped = new AbortController(); stopped.abort();
  await expect(memoryCommand(["sync"], f.cwd, { store: f.store, person: true, sync: { signal: stopped.signal } }))
    .rejects.toThrow("stopped");
  expect(existsSync(join(f.store.dir, ".git"))).toBe(false);
});


test("agent memory and goal reads reveal only profile kind and generation prefix, never person-only skip totals", async () => {
  const f = fixture();
  appendFileSync(join(f.memoryDir, "log", `${f.store.machine.id}.jsonl`), "malformed legacy line\n");
  const store = await selectGeneration(f.home, f.memoryDir);
  for (const args of [["list"], ["search", "selected"], ["show", f.id]]) {
    const text = await memoryCommand(args, f.cwd, { store, person: false });
    expect(text).toContain(`memory profile: generation ${G.slice(0, 8)}`);
    expect(text).not.toContain(G); expect(text).not.toContain("skipped"); expect(text).not.toContain(f.memoryDir);
  }
  const goals = await goalCommand(["list"], f.cwd, { store, person: false });
  expect(goals).toContain(`memory profile: generation ${G.slice(0, 8)}`);
  expect(goals).not.toContain(G); expect(goals).not.toContain("skipped");
  const rows = JSON.parse(await memoryCommand(["list", "--json"], f.cwd, { store, person: false }));
  expect(Array.isArray(rows)).toBe(true); expect(rows[0]?.memoryProfile).toBeUndefined();
  // #1522: decay is a review-only listing, open to an agent; it shows only the generation prefix and never the skip totals.
  const decayJson = await memoryCommand(["decay", "--json"], f.cwd, { store, person: false });
  expect(decayJson).not.toContain(G); expect(decayJson).not.toContain("skipped");
  const decayText = await memoryCommand(["decay"], f.cwd, { store, person: false });
  expect(decayText).not.toContain(G); expect(decayText).not.toContain("skipped malformed");
  expect(await memoryCommand(["list"], f.cwd, { store, person: true })).toContain(`generation ${G}; skipped malformed legacy rows: 1`);
});

test("direct memory wrapper defaults marked agent sessions to the reduced profile projection", async () => {
  const f = fixture(), store = await selectGeneration(f.home, f.memoryDir), previous = process.env.AGENTHUB_PEER_ID;
  process.env.AGENTHUB_PEER_ID = "codex";
  try {
    const text = await memoryCommand(["list"], f.cwd, { store });
    expect(text).toContain(`generation ${G.slice(0, 8)}`); expect(text).not.toContain(G);
  } finally { if (previous === undefined) delete process.env.AGENTHUB_PEER_ID; else process.env.AGENTHUB_PEER_ID = previous; }
});


test("standalone memory and goal refusals explain selector inspection and explicit deactivation rather than hub restart", async () => {
  const f = fixture(); await selectGeneration(f.home, f.memoryDir);
  for (const command of [memoryCommand, goalCommand]) {
    let message = "";
    try { await command(["list"], f.cwd, { store: f.store, person: true }); }
    catch (error) { message = (error as Error).message; }
    expect(message).toContain("selector and generation state");
    expect(message).toContain("ahub memory profile-check");
    expect(message).toContain("amem migrate --deactivate");
    expect(message).not.toContain("restart the hub");
  }
});

test("#2532 agent checks only its own authenticated public profile, including turn and selector refusals", async () => {
  const { Registry } = await import("../src/hub/registry.ts");
  const { PROTOCOL } = await import("../src/hub/control-client.ts");
  const { statusMessage } = await import("../src/hub/control/dashboard-messages.ts");
  const home = temp(), root = temp(), otherRoot = temp(), registry = new Registry(join(home, "registry.db"));
  const projects = [registry.register(root), registry.register(otherRoot)];
  const other = projects[1]!;
  const roles: string[] = [];
  let foreign = 0, privateTurn = false, old = false;
  let profile: unknown = { state: "ready", profile: "shared-v1", home: otherRoot, sync: { detail: other.id } };
  for (const project of projects) {
    const instanceId = "instance-" + project.id;
    const pid = project === other ? 987654321 : process.pid;
    registry.claim(project.id, instanceId, pid, "signature");
    mkdirSync(project.stateDir, { recursive: true });
    writeFileSync(join(project.root, ".agenthub/config.json"), "{}");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(request, server) {
        if (project === other) foreign++;
        if (!server.upgrade(request)) return new Response("no", { status: 400 });
      },
      websocket: { message(socket, data) {
        const msg = JSON.parse(String(data));
        const reply = (value: object) => socket.send(JSON.stringify({ ...value, rid: msg.rid }));
        if (msg.t === "hello") {
          roles.push(msg.role);
          reply({ t: "welcome", projectId: project.id, instanceId, cwd: project.root });
        } else if (msg.t === "status") {
          if (old) return void reply({ t: "status", status: { memoryProfile: profile } });
          statusMessage({ turns: new Map(), contextPii: () => privateTurn, config: {}, status: () => ({ memoryProfile: profile }) } as never,
            { c: { role: "tools", peer: "codex" }, msg, reply } as never);
        }
      } },
    });
    closes.push(() => server.stop(true));
    writeFileSync(join(project.stateDir, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL,
      projectId: project.id, instanceId, cwd: project.root, pid }));
    writeFileSync(join(project.stateDir, "control-token"), "fixture-token");
  }
  registry.close();
  const run = async (json = false, selector?: string, peer = "codex", cwd = root) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"),
      ...(selector ? ["--project", selector] : []), "memory", "profile-check", ...(json ? ["--json"] : [])],
      { cwd, env: { PATH: process.env.PATH, HOME: home, AGENTHUB_HOME: home, AGENTHUB_PEER_ID: peer, AGENTHUB_PROJECT_DIR: root, NO_COLOR: "1" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    for (const hidden of [otherRoot, other.id, "987654321", "daemons", "registryHome"]) expect(out + err).not.toContain(hidden);
    expect(foreign).toBe(0);
    return { code, out, err };
  };
  const text = await run();
  expect(text.code, text.err).toBe(0);
  expect(text.out).toContain("ready");
  expect(text.out).toContain("not migration evidence");
  expect(JSON.parse((await run(true)).out)).toMatchObject({ scope: "own-project", migrationEvidence: false, ready: true, state: "ready" });
  profile = { state: "unavailable", latchCause: "metadata-read", error: otherRoot };
  const lost = await run(true);
  expect(lost.code).toBe(1);
  expect(JSON.parse(lost.out)).toMatchObject({ ready: false, diagnosis: "metadata-read", nextStep: expect.any(String) });
  old = true;
  expect((await run()).code).toBe(1);
  old = false; privateTurn = true;
  expect((await run()).err).toContain("private");
  expect(roles).toEqual(Array(5).fill("tools"));
  for (const refused of [await run(false, other.id), await run(false, otherRoot), await run(false, undefined, "codex@remote"),
    await run(false, undefined, "codex", otherRoot), await run(false, undefined, "codex", temp())]) {
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("ahub");
  }
  expect(roles).toHaveLength(5);
}, 60000);

test("#2532 the daemon checks the tools peer's private task before returning a profile", async () => {
  const { DEFAULT_CONFIG, startDaemon } = await import("../src/hub/daemon.ts");
  const { ControlClient } = await import("../src/hub/control-client.ts");
  const { Board } = await import("../src/hub/board.ts");
  const { checkOwnMemoryProfile } = await import("../src/hub/memory-profile-check.ts");
  const cwd = temp(), home = temp(), stateDir = join(cwd, "state");
  mkdirSync(stateDir);
  const saved = { AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  process.env.AMEM_HOME = join(home, "memory");
  process.env.AGENTHUB_HOME = home;
  try {
    const board = new Board(join(stateDir, "hub.db"));
    try {
      const task = board.propose("user", { title: "private fixture", class: "implement", signals: ["pii"] });
      board.update(task.id, "worker", "accepted", { owner: "worker", state: "in_progress" });
    } finally { board.close(); }
    const daemon = await startDaemon({ cwd, stateDir, projectId: "p-scoped", instanceId: "i-scoped",
      controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: { ...DEFAULT_CONFIG,
        snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
        memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 0 } } });
    try {
      const check = (peer: string) => checkOwnMemoryProfile(() => ControlClient.connect(stateDir, { role: "tools", peer, projectRoot: cwd }));
      expect(await check("claude")).toMatchObject({ state: "ready", scope: "own-project", ready: true });
      await expect(check("worker")).rejects.toThrow("private");
    } finally { await daemon.stop(); }
  } finally {
    for (const name of ["AMEM_HOME", "AGENTHUB_HOME"] as const) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  }
}, 30000);
