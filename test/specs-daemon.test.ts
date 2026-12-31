import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { ControlClient, DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { USER } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { parseSpecsConfig } from "../src/hub/specs.ts";
import type { SpecsStatusWorkerOptions } from "../src/hub/specs-status-worker.ts";
import { EXPOSURE_MARGIN_MS, SpecTaskInspector } from "../src/hub/specs-task.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 } from "./helpers/until.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const fakePiiScreen = async () => ({ label: "clear" as const, ms: 0 });

/** The worker fixture gates: cell 0 counts inspections that entered, cell 1 releases every one of them. */
async function entered(gate: Int32Array, count: number): Promise<void> {
  while (Atomics.load(gate, 0) < count) {
    const wait = Atomics.waitAsync(gate, 0, Atomics.load(gate, 0));
    if (wait.async) await wait.value;
  }
  expect(Atomics.load(gate, 0)).toBeGreaterThanOrEqual(count);
}
const release = (gate: Int32Array) => { Atomics.store(gate, 1, 1); Atomics.notify(gate, 1); };

async function project(extraSpecs = 0, includeSpecs = true, review: "require" | "report" = "require", specsStatusWorker?: SpecsStatusWorkerOptions) {
  const home = mkdtempSync(join(tmpdir(), "ahub-specs-daemon-")), projectRoot = join(home, "project"), stateDir = join(home, "state"), bin = join(home, "bin");
  mkdirSync(projectRoot, { recursive: true });
  const root = realPath(projectRoot);
  mkdirSync(join(root, ".agenthub"), { recursive: true }); mkdirSync(bin);
  const sharedConfig = join(root, ".agenthub", "config.json"), shared = {
    specs: { enabled: true, review, roots: [], stamps_file: "" },
    memory: { enabled: false, native: false }, inference: { enabled: false, triage: false }, mlx: { enabled: false },
    snapshots: { enabled: false, keep: 1 }, pi: { enabled: false, auto_start: false }, batch_ms: 0,
  };
  writeFileSync(sharedConfig, `${JSON.stringify(shared, null, 2)}\n`);
  writeFileSync(join(root, "AGENTS.md"), "# Fixture project\n\nNo managed specs block is present.\n");
  mkdirSync(join(root, "src", "hub"), { recursive: true });
  mkdirSync(join(root, "docs", "design"), { recursive: true });
  writeFileSync(join(root, "src", "hub", "bus.ts"), "export const bus = 1;\n");
  if (includeSpecs) {
    writeFileSync(join(root, "docs", "design", "bus.md"), [
      "---", "id: bus", "type: module", "title: Bus", "parent: architecture", "status: active", "paths:", "  - src/hub/bus.ts", "---", "",
      "The bus sends bounded messages.", "",
    ].join("\n"));
    writeFileSync(join(root, "docs", "design", "architecture.md"), ["---", "id: architecture", "type: architecture", "title: Architecture", "parent: goal", "status: draft", "---", "", "Fixture architecture.", ""].join("\n"));
    writeFileSync(join(root, "docs", "design", "goal.md"), ["---", "id: goal", "type: goal", "title: Goal", "status: active", "paths: [docs/design]", "---", "", "Fixture goal.", ""].join("\n"));
    for (let i = 0; i < extraSpecs; i++) {
      writeFileSync(join(root, "docs", "design", `module-${i}.md`), ["---", `id: module-${i}`, "type: module", `title: Module ${i}`, "parent: architecture", "status: active", "---", "", "Fixture module.", ""].join("\n"));
    }
  }

  const git = (...args: string[]) => {
    const result = hubGitSync(["-C", root, ...args], { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    if (result.status !== 0) throw new Error(`fixture git ${args[0]} failed: ${result.stderr ?? ""}`);
    return (result.stdout ?? "").trim();
  };
  git("init", "--quiet"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "core.hooksPath", "/dev/null"); git("remote", "add", "origin", "https://example.invalid/fixture.git");
  git("add", "-A"); git("commit", "--quiet", "-m", "fixture base"); git("branch", "-M", "main");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base);
  if (includeSpecs) {
    writeFileSync(join(root, "src", "hub", "bus.ts"), "export const bus = 2;\n");
    git("add", "src/hub/bus.ts"); git("commit", "--quiet", "-m", "change bus implementation");
  }
  const head = git("rev-parse", "HEAD");

  const fake = join(import.meta.dir, "fakes", "fake-ripwire.ts"), ripwire = join(bin, "ripwire");
  writeFileSync(ripwire, `#!/bin/sh\nunset FAKE_RIPWIRE_MODE FAKE_RIPWIRE_RECORD FAKE_RIPWIRE_CHILD\nexec ${quote(process.execPath)} ${quote(fake)} "$@"\n`);
  chmodSync(ripwire, 0o755);
  const previousPath = process.env.PATH;
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const clients: ControlClient[] = [];
  cleanup.push(async () => {
    for (const client of clients) client.close();
    if (daemon) await daemon.stop();
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  const warmed = Bun.spawnSync([ripwire, "--version"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (warmed.exitCode !== 0) throw new Error("fake ripwire warm-up failed");
  daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, piiScreen: fakePiiScreen, ...(specsStatusWorker ? { specsStatusWorker } : {}) });
  const connect = async (role: "console" | "tools", peer?: string) => {
    const client = await ControlClient.connect(stateDir, { role, ...(peer ? { peer } : {}), projectRoot: root });
    clients.push(client); return client;
  };
  const stop = async () => { const running = daemon; daemon = undefined; await running?.stop(); };
  return { stop, home, root, stateDir, sharedConfig, sharedBytes: readFileSync(sharedConfig, "utf8"), head, connect, git };
}

test("daemon control tools expose specs, require acknowledgements, and keep status opt-in", async () => {
  const f = await project(24), person = await f.connect("console"), codex = await f.connect("tools", "codex");
  const quietStatus = await person.request({ t: "status" });
  expect(quietStatus.status).not.toHaveProperty("specs");
  expect(JSON.parse(readFileSync(join(f.stateDir, "status.json"), "utf8"))).not.toHaveProperty("specs");
  const requestedStatus = await codex.request({ t: "status", specs: true });
  expect(requestedStatus.status.specs).toMatchObject({ specCount: 27, errors: 0, missingBlockHint: true });
  const repeatedStatus = await person.request({ t: "status", specs: true });
  expect(repeatedStatus.status.specs).not.toHaveProperty("missingBlockHint");

  const floor = await person.request({ t: "recovery", op: "inspect", expectedInstanceId: quietStatus.status.instanceId, targetFeatures: [] });
  expect(floor.error).toContain("target lacks design_specs");
  const supported = await person.request({ t: "recovery", op: "inspect", expectedInstanceId: quietStatus.status.instanceId, targetFeatures: DAEMON_FEATURES });
  expect(supported.ok).toBe(true);

  const proposed = await person.request({ t: "task", op: "hub_task_propose", args: { title: "change bus", class: "implement", backlog: true, refs: { paths: ["src/hub/bus.ts"] } } });
  expect(proposed.ok).toBe(true);
  expect(proposed.text).toContain("Specs covering these paths: bus (docs/design/bus.md)");
  const covered = await codex.request({ t: "task", op: "hub_specs", args: { action: "covers", paths: ["src/hub/bus.ts"] } });
  expect(covered.ok).toBe(true);
  expect(JSON.parse(covered.text).specs.map((spec: { id: string }) => spec.id)).toEqual(["bus"]);
  const checked = await codex.request({ t: "task", op: "hub_specs", args: { action: "check" } });
  expect(checked.ok).toBe(true);
  const checkReport = JSON.parse(checked.text);
  expect(checkReport.items.length + checkReport.freshness.length).toBeLessThanOrEqual(20);
  expect(checkReport.truncated).toBe(true);

  const board = new Board(join(f.stateDir, "hub.db"));
  const task = board.propose(USER, { title: "change bus", class: "implement", refs: { branch: "feature/specs", commit: f.head, paths: ["src/hub/bus.ts"] } });
  board.update(task.id, USER, "assigned", { owner: "codex", reviewer: USER }); board.close();
  const accepted = await codex.request({ t: "task", op: "hub_task_accept", args: { id: task.id, plan: { paths: ["src/hub/bus.ts"] } } });
  expect(accepted.ok).toBe(true);
  expect(accepted.text).toContain("Specs covering these paths: bus (docs/design/bus.md)");
  const refused = await codex.request({ t: "task", op: "hub_task_done", args: { id: task.id, summary: "changed the bus", refs: { commit: f.head, paths: ["src/hub/bus.ts"] } } });
  expect(refused.ok).toBe(false);
  expect(refused.error).toContain("spec not updated: bus");
  const completed = await codex.request({ t: "task", op: "hub_task_done", args: { id: task.id, summary: "changed the bus", refs: { commit: f.head, paths: ["src/hub/bus.ts"] }, spec_ack: [{ id: "bus", reason: "This change preserves the bus contract." }] } });
  expect(completed.ok).toBe(true);
  expect(completed.text).toContain("acknowledged: This change preserves the bus contract.");

  const db = new Board(join(f.stateDir, "hub.db"));
  const privateTask = db.propose(USER, { title: "private fixture", class: "implement", signals: ["pii_path"] });
  db.update(privateTask.id, USER, "assigned", { state: "in_progress", owner: "kimi" }); db.close();
  const kimi = await f.connect("tools", "kimi");
  const privateRead = await kimi.request({ t: "task", op: "hub_specs", args: { action: "check" } });
  expect(privateRead.ok).toBe(false);
  expect(privateRead.error).toContain("private turn");

  const sharedBefore = readFileSync(f.sharedConfig, "utf8");
  expect(sharedBefore).toBe(f.sharedBytes);
  const localDisable = await person.request({ t: "settings_set", key: "specs.enabled", value: false });
  expect(localDisable.ok).toBe(true);
  expect(readFileSync(f.sharedConfig, "utf8")).toBe(sharedBefore);
  expect(JSON.parse(readFileSync(join(f.root, ".agenthub", "config.local.json"), "utf8")).specs.enabled).toBe(false);
  const quiet = await person.request({ t: "task", op: "hub_task_propose", args: { title: "quiet bus work", class: "implement", backlog: true, refs: { paths: ["src/hub/bus.ts"] } } });
  expect(quiet.ok).toBe(true);
  expect(quiet.text).not.toContain("Specs covering these paths");
  const explicitReadAfterOff = await person.request({ t: "task", op: "hub_specs", args: { action: "covers", paths: ["src/hub/bus.ts"] } });
  expect(explicitReadAfterOff.ok).toBe(true);
  const disabledStatus = await person.request({ t: "status", specs: true });
  expect(disabledStatus.status).not.toHaveProperty("specs");
  const disabledFloor = await person.request({ t: "recovery", op: "inspect", expectedInstanceId: quietStatus.status.instanceId, targetFeatures: DAEMON_FEATURES.filter(feature => feature !== "design_specs") });
  expect(disabledFloor.ok).toBe(true);
});

test("opt-in status stays quiet for projects with no specs or stamps", async () => {
  const f = await project(0, false), person = await f.connect("console");
  const status = await person.request({ t: "status", specs: true });
  expect(status.status).not.toHaveProperty("specs");
});

test("the owner can acknowledge an unchanged spec over control without re-filing", async () => {
  const f = await project(0, true, "report"), codex = await f.connect("tools", "codex");
  const board = new Board(join(f.stateDir, "hub.db"));
  const { id } = board.propose(USER, { title: "change bus", class: "implement", refs: { branch: "feature/specs", commit: f.head, paths: ["src/hub/bus.ts"] } });
  board.update(id, USER, "assigned", { owner: "codex", reviewer: USER });
  board.close();
  expect((await codex.request({ t: "task", op: "hub_task_accept", args: { id } })).ok).toBe(true);
  const done = { id, summary: "updated the bus", refs: { commit: f.head, paths: ["src/hub/bus.ts"] } };
  expect((await codex.request({ t: "task", op: "hub_task_done", args: done })).ok).toBe(true);
  const taskShow = async () => JSON.parse((await codex.request({ t: "task", op: "hub_task_show", args: { id } })).text);
  const before = await taskShow();
  expect(before).toMatchObject({ state: "in_review", reviewer: USER, specReport: { head: f.head } });
  const reason = "The public contract is unchanged.";
  const spec_ack = [{ id: "bus", reason }];
  expect((await codex.request({ t: "task", op: "hub_spec_ack", args: { id, head: f.head, spec_ack } })).ok).toBe(true);
  const after = await taskShow();
  expect(after).toMatchObject({ state: "in_review", reviewer: USER, specReport: { head: f.head, unchanged: spec_ack } });
  expect(after.history.at(-1)).toMatchObject({ event: "spec acknowledged" });
  expect((await codex.request({ t: "task", op: "hub_task_done", args: { ...done, spec_ack } })).error).toContain("different full head SHA");
});
test("#2253 a console or tools socket cannot authorize or commit a stamp", async () => {
  const { connect, root, head } = await project();
  const spec = join(root, "docs/design/bus.md"), before = readFileSync(spec);
  for (const client of [await connect("console"), await connect("tools", "claude")]) {
    for (const recheck of [false, true]) {
      const result = await client.request({ t: "specs", op: "authorize", documents: 1, digest: "e".repeat(64), head, recheck });
      expect(result.ok).toBe(false);
    }
  }
  expect(readFileSync(spec)).toEqual(before);
});

test("#2369 a held spec inspection leaves the daemon answering, and its request gets exactly one reply", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const f = await project(0, true, "require", { gate: gate.buffer as SharedArrayBuffer }), person = await f.connect("console");
  // A quiet status that returns while the gate is untouched proves the hub is past its startup probes: the
  // inspection below is the only one that can enter the worker.
  expect((await person.request({ t: "status" })).status).not.toHaveProperty("specs");
  expect(Atomics.load(gate, 0)).toBe(0);
  const held = 9_001, frames: { rid?: number; t?: string; status?: { specs?: { specCount?: number; missingBlockHint?: boolean } } }[] = [];
  const answered = new Promise<(typeof frames)[number]>(resolve => {
    person.onPush = (msg: (typeof frames)[number]) => { frames.push(msg); if (msg.rid === held) resolve(msg); };
  });
  person.send({ t: "status", specs: true, rid: held });
  await entered(gate, 1);
  // A second client's hello and plain status both complete while the first inspection is still held in the worker.
  const peer = await f.connect("tools", "codex");
  expect((await peer.request({ t: "status" })).status).not.toHaveProperty("specs");
  expect(Atomics.load(gate, 0)).toBe(1); // the plain status launched no inspection of its own
  release(gate);
  const reply = await answered;
  expect(reply.t).toBe("status");
  expect(reply.status?.specs).toMatchObject({ specCount: 3, missingBlockHint: true });
  // A later answer on the same socket settles the count: a second reply to the held request would have been sent first.
  expect((await person.request({ t: "status" })).status).not.toHaveProperty("specs");
  expect(frames.filter(frame => frame.rid === held)).toHaveLength(1);
}, 20_000);

test("#2369 a status read matches a fresh check after unstaged, staged, HEAD and configuration edits", async () => {
  const f = await project(0, true, "report"), person = await f.connect("console");
  let config = parseSpecsConfig({ enabled: true, review: "report" });
  // What the reply says and what a fresh inspector of the same tree says are one and the same answer, arm by arm.
  const parity = async (arm: string) => {
    const fresh = new SpecTaskInspector(f.root, () => config).status();
    if (!fresh) throw new Error(`the ${arm} fixture tree must yield a specs status`);
    const specs = (await person.request({ t: "status", specs: true })).status.specs;
    expect({ arm, ...specs }).toMatchObject({ arm, ...fresh });
    return fresh;
  };
  await parity("baseline");
  const routing = join(f.root, "docs", "design", "routing.md"), frontmatter = ["---", "id: routing", "type: module", "title: Routing", "parent: architecture", "status: active"];
  writeFileSync(routing, [...frontmatter, "---", "", "Fixture routing.", ""].join("\n"));
  await parity("unstaged spec edit");
  // An unsafe paths entry is an inspection result like any other, so it crosses the worker boundary intact.
  writeFileSync(routing, [...frontmatter, "paths:", "  - ../outside/secret.ts", "---", "", "Fixture routing.", ""].join("\n"));
  expect((await parity("unstaged unsafe path"))?.errors).toBeGreaterThan(0);
  f.git("add", "docs/design/routing.md");
  await parity("staged spec edit");
  f.git("commit", "-qm", "add the routing design");
  await parity("HEAD moved");
  expect((await person.request({ t: "settings_set", key: "specs.review", value: "require" })).ok).toBe(true);
  config = parseSpecsConfig({ enabled: true, review: "require" });
  await parity("configuration edit");
}, 20_000);

test("#2369 a configuration edit mid-inspection answers changed instead of a stale read", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const f = await project(0, true, "report", { gate: gate.buffer as SharedArrayBuffer }), person = await f.connect("console");
  expect((await person.request({ t: "status" })).status).not.toHaveProperty("specs");
  const held = 9_002, frames: { rid?: number; t?: string; status?: { specs?: unknown; specsUnavailable?: string } }[] = [];
  const answered = new Promise<(typeof frames)[number]>(resolve => {
    person.onPush = (msg: (typeof frames)[number]) => { frames.push(msg); if (msg.rid === held) resolve(msg); };
  });
  person.send({ t: "status", specs: true, rid: held });
  await entered(gate, 1);
  expect((await person.request({ t: "settings_set", key: "specs.review", value: "require" })).ok).toBe(true);
  release(gate);
  const reply = await answered;
  expect(reply.status).not.toHaveProperty("specs");
  expect(reply.status?.specsUnavailable).toContain("configuration changed");
  // The next read answers under the generation it now reads, not from a cache keyed to the earlier one.
  const after = (await person.request({ t: "status", specs: true })).status;
  const fresh = new SpecTaskInspector(f.root, () => parseSpecsConfig({ enabled: true, review: "require" })).status();
  if (!fresh) throw new Error("the fixture tree must yield a specs status");
  expect(after.specs).toMatchObject(fresh);
  expect(frames.filter(frame => frame.rid === held)).toHaveLength(1);
}, 20_000);

test("#2369 an inspection that outruns its own time answers one unavailable outcome and frees its slot", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const f = await project(0, true, "require", { gate: gate.buffer as SharedArrayBuffer, timeoutMs: 300 }), person = await f.connect("console");
  expect((await person.request({ t: "status" })).status).not.toHaveProperty("specs");
  const held = 9_003, frames: { rid?: number; t?: string; status?: { specs?: unknown; specsUnavailable?: string } }[] = [];
  const answered = new Promise<(typeof frames)[number]>(resolve => {
    person.onPush = (msg: (typeof frames)[number]) => { frames.push(msg); if (msg.rid === held) resolve(msg); };
  });
  person.send({ t: "status", specs: true, rid: held });
  const reply = await answered;
  expect(reply.t).toBe("status");
  expect(reply.status).not.toHaveProperty("specs");
  expect(reply.status?.specsUnavailable).toContain("ran out of time");
  // The held worker is gone with the job that timed out; releasing the gate lets the next inspection through instead.
  expect(Atomics.load(gate, 0)).toBe(1);
  release(gate);
  expect((await person.request({ t: "status", specs: true })).status.specs).toMatchObject({ specCount: 3 });
  expect(Atomics.load(gate, 0)).toBe(2);
  expect(frames.filter(frame => frame.rid === held)).toHaveLength(1);
}, 20_000);

test("#2369 a caller that leaves mid-inspection frees the slot, and the caller waiting behind it is answered", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const f = await project(0, true, "require", { gate: gate.buffer as SharedArrayBuffer }), person = await f.connect("console");
  expect((await person.request({ t: "status" })).status).not.toHaveProperty("specs");
  const first = await f.connect("tools", "codex");
  first.send({ t: "status", specs: true, rid: 4_001 });
  await entered(gate, 1);
  first.close();
  const queued = person.request({ t: "status", specs: true });
  await untilExpectDeadlineTimeoutSleep10AsyncP1(() => Atomics.load(gate, 0) === 2, "waiting worker enters before the departed worker's gate is released");
  release(gate);
  // The departed caller's slot was reclaimed and the one wait behind it ran: the queue stayed bounded at one waiter.
  expect((await queued).status.specs).toMatchObject({ specCount: 3 });
  expect(Atomics.load(gate, 0)).toBe(2);
  expect((await person.request({ t: "status", specs: true })).status.specs).toMatchObject({ specCount: 3 });
  expect(Atomics.load(gate, 0)).toBe(3);
}, 20_000);

test("#2674 a proposal and another client are answered while the freshness of its specs is measured, and the row follows", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const f = await project(0, true, "report", { gate: gate.buffer as SharedArrayBuffer }), person = await f.connect("console"), codex = await f.connect("tools", "codex");
  const rows = () => readFileSync(join(f.stateDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "spec_read");
  await Bun.sleep(EXPOSURE_MARGIN_MS + 200); // A fixture written within the margin would count as changed since the notice.
  const proposed = await person.request({ t: "task", op: "hub_task_propose", args: { title: "change bus", class: "implement", backlog: true, refs: { paths: ["src/hub/bus.ts"] } } });
  expect(proposed.text).toContain("Specs covering these paths: bus (docs/design/bus.md)");
  await entered(gate, 1);
  expect((await codex.request({ t: "status" })).ok).not.toBe(false);
  expect(rows()).toMatchObject([{ specsCovering: ["bus"], specsReadCount: 0 }]);
  expect(rows()[0]).not.toHaveProperty("specsFreshness");
  release(gate);
  await untilExpectDeadlineTimeoutSleep10AsyncP1(() => rows().length === 2, "the measured row follows the receipt");
  expect(rows()[1]).toMatchObject({ specsCovering: ["bus"], specsReadCount: 0, specsFreshness: [{ id: "bus", state: "unverified" }] });
}, 20_000);

test("#2674 stopping the hub during a measurement leaves the receipt alone", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(8));
  const f = await project(0, true, "report", { gate: gate.buffer as SharedArrayBuffer }), person = await f.connect("console");
  expect((await person.request({ t: "task", op: "hub_task_propose", args: { title: "change bus", class: "implement", backlog: true, refs: { paths: ["src/hub/bus.ts"] } } })).ok).toBe(true);
  await entered(gate, 1);
  await f.stop();
  const rows = readFileSync(join(f.stateDir, "events.jsonl"), "utf8").split("\n").filter(line => line.includes('"spec_read"'));
  expect(rows).toHaveLength(1);
  expect(rows[0]).not.toContain("specsFreshness");
}, 20_000);
