import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { parseSpecsConfig, SpecsEngine, type SpecsConfig } from "../src/hub/specs.ts";
import { SpecTaskInspector, type SpecExposure } from "../src/hub/specs-task.ts";
import { telemetryId } from "../src/hub/specs-telemetry.ts";
import { startSpecsStatusWorker, type SpecsStatusRunner } from "../src/hub/specs-status-worker.ts";

const drops: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const drop of drops.splice(0).reverse()) await drop(); });

function repo() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-specs-status-worker-"))); drops.push(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = hubGitSync(["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8", timeout: 5000 });
    if (result.status !== 0) throw new Error(`fixture git ${args[0]} failed`);
    return String(result.stdout).trim();
  };
  git("init", "-q"); mkdirSync(join(root, "src"), { recursive: true }); mkdirSync(join(root, "docs", "design"), { recursive: true });
  writeFileSync(join(root, "src", "bus.ts"), "export const bus = 1;\n");
  writeFileSync(join(root, "AGENTS.md"), "# Fixture project\n\nNo managed specs block is present.\n");
  writeFileSync(join(root, "docs", "design", "bus.md"), ["---", "id: bus", "type: module", "title: Bus", "paths: [src/bus.ts]", "---", "", "The bus sends bounded messages.", ""].join("\n"));
  git("add", "-A"); git("commit", "-qm", "fixture base");
  return { root, git };
}

function gated(): { gate: Int32Array; runner: SpecsStatusRunner } {
  const gate = new Int32Array(new SharedArrayBuffer(8)), runner = startSpecsStatusWorker({ gate: gate.buffer as SharedArrayBuffer });
  drops.push(() => runner.stop());
  return { gate, runner };
}

/** Two numeric cells: how many inspections entered, and one release flag that lets them all through. */
async function entered(gate: Int32Array, count: number): Promise<void> {
  while (Atomics.load(gate, 0) < count) {
    const wait = Atomics.waitAsync(gate, 0, Atomics.load(gate, 0));
    if (wait.async) await wait.value;
  }
  expect(Atomics.load(gate, 0)).toBeGreaterThanOrEqual(count);
}

function release(gate: Int32Array): void {
  Atomics.store(gate, 1, 1); Atomics.notify(gate, 1);
}

/** What a notice of `paths` hands over for `ids`, by default for every spec it names. Undefined when none of them can get a state. */
function read(root: string, config: SpecsConfig, paths = ["src/bus.ts"], ids?: readonly string[]): SpecExposure | undefined {
  const notice = new SpecTaskInspector(root, () => config).notice(paths)!;
  return notice.exposure!(ids ?? notice.specs.map(spec => telemetryId(spec.id)));
}

/** The same, dated `at`. The default is ahead of the clock, so files the fixture has just written count as untouched. */
function exposed(root: string, config: SpecsConfig, at = Date.now() + 60_000, paths = ["src/bus.ts"]): SpecExposure {
  return { ...read(root, config, paths)!, at };
}

/** A design spec named `file` that covers `path`. */
function design(root: string, file: string, id: string, path: string, stamp?: string): void {
  writeFileSync(join(root, "docs", "design", `${file}.md`),
    ["---", `id: ${id}`, "type: module", `title: ${file}`, `paths: ['${path}']`, ...(stamp ? [`verified-against: ${stamp}`] : []), "---", "", "Design.", ""].join("\n"));
}

test("one worker read matches the inspector it stands in for", async () => {
  const { root } = repo(), config = parseSpecsConfig({ enabled: true }), request = { root, config, generation: 1 };
  const inspector = new SpecTaskInspector(root, () => config), runner = startSpecsStatusWorker();
  drops.push(() => runner.stop());
  expect(await runner.status(request, { current: () => true })).toEqual({ ok: true, reply: { status: inspector.status(), missingBlock: inspector.missingBlock() } });
  expect(await runner.status(request, { current: () => true })).toMatchObject({ ok: true, reply: { status: { specCount: 1, documents: 1 } } });
  expect(await runner.status({ root, config: { ...config, enabled: false }, generation: 1 }, { current: () => true }))
    .toMatchObject({ ok: true, reply: { status: undefined, missingBlock: true } });
  // An instruction file the inspection may not follow is not a missing block: the worker keeps the distinction the daemon drew.
  rmSync(join(root, "AGENTS.md")); symlinkSync(join(root, "src", "bus.ts"), join(root, "AGENTS.md"));
  expect(await runner.status(request, { current: () => true })).toMatchObject({ ok: true, reply: { missingBlock: undefined } });
}, 20_000);

test("each request reads the live tree, so an unstaged spec edit is never served from an earlier answer", async () => {
  const { root } = repo(), config: SpecsConfig = parseSpecsConfig({ enabled: true }), request = { root, config, generation: 1 };
  const runner = startSpecsStatusWorker(); drops.push(() => runner.stop());
  const first = await runner.status(request, { current: () => true });
  expect(first).toMatchObject({ ok: true, reply: { status: { specCount: 1 }, missingBlock: true } });
  writeFileSync(join(root, "docs", "design", "routing.md"), ["---", "id: routing", "type: module", "title: Routing", "---", "", "Routing design.", ""].join("\n"));
  const second = await runner.status(request, { current: () => true });
  expect(second).toMatchObject({ ok: true, reply: { status: { specCount: 2 } } });
});

test("a running inspection lets exactly one request wait and answers a third busy", async () => {
  const { root } = repo(), { gate, runner } = gated(), request = { root, config: parseSpecsConfig({ enabled: true }), generation: 1 }, current = { current: () => true };
  const first = runner.status(request, current);
  await entered(gate, 1);
  const second = runner.status(request, current);
  expect(await runner.status(request, current)).toEqual({ ok: false, reason: "busy" });
  expect(gate[0]).toBe(1); // the busy answer launched no inspection of its own
  release(gate);
  expect(await first).toMatchObject({ ok: true, reply: { status: { specCount: 1 } } });
  expect(await second).toMatchObject({ ok: true, reply: { status: { specCount: 1 } } });
  expect(gate[0]).toBe(2);
}, 20_000);

test("a queued caller can leave without taking the next caller's worker slot", async () => {
  const { root } = repo(), { gate, runner } = gated(), request = { root, config: parseSpecsConfig({ enabled: true }), generation: 1 };
  const current = () => true, departed = new AbortController();
  const active = runner.status(request, { current });
  await entered(gate, 1);
  const queued = runner.status(request, { current, signal: departed.signal });
  departed.abort();
  expect(await queued).toEqual({ ok: false, reason: "stopping" });
  const successor = runner.status(request, { current });
  release(gate);
  expect(await active).toMatchObject({ ok: true });
  expect(await successor).toMatchObject({ ok: true });
  expect(gate[0]).toBe(2);
}, 20_000);

test("worker projects Git config paths but drops repository and tracing overrides", async () => {
  const { root } = repo(), config = parseSpecsConfig({ enabled: true }), runner = startSpecsStatusWorker();
  drops.push(() => runner.stop());
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("fixture Git binary unavailable");
  const bin = join(root, "bin"), log = join(root, "git-environment");
  mkdirSync(bin);
  const quote = (text: string) => "'" + text.replaceAll("'", "'\"'\"'") + "'";
  writeFileSync(join(bin, "git"), `#!/bin/sh
printf '%s|%s|%s|%s\\n' "$XDG_CONFIG_HOME" "$GIT_CONFIG_GLOBAL" "${"$"}{GIT_DIR-unset}" "${"$"}{GIT_TRACE-unset}" >> ${quote(log)}
exec ${quote(realGit)} "$@"
`, { mode: 0o755 });
  const values = { PATH: `${bin}:${process.env.PATH ?? ""}`, XDG_CONFIG_HOME: join(root, "xdg"),
    GIT_CONFIG_GLOBAL: join(root, "global"), GIT_DIR: join(root, "wrong-repository"), GIT_TRACE: "1" };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, values);
    expect(await runner.status({ root, config, generation: 1 }, { current: () => true })).toMatchObject({ ok: true, reply: { status: { specCount: 1 } } });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  const observations = readFileSync(log, "utf8").trim().split("\n");
  expect(new Set(observations)).toEqual(new Set([`${values.XDG_CONFIG_HOME}|${values.GIT_CONFIG_GLOBAL}|unset|unset`]));
}, 20_000);

test("a failed inspection answers failed and leaves the next request a live worker", async () => {
  const { root } = repo(), config = parseSpecsConfig({ enabled: true }), runner = startSpecsStatusWorker(); drops.push(() => runner.stop());
  // The worker resolves the root itself, so a root it cannot resolve is one whole inspection failing inside the worker.
  expect(await runner.status({ root: join(root, "missing"), config, generation: 1 }, { current: () => true })).toEqual({ ok: false, reason: "failed", cause: "worker-error" });
  expect(await runner.status({ root, config, generation: 1 }, { current: () => true })).toMatchObject({ ok: true, reply: { status: { specCount: 1 } } });
}, 20_000);

test("a caller whose binding changed is answered stopping before any inspection starts", async () => {
  const { root } = repo(), { gate, runner } = gated();
  expect(await runner.status({ root, config: parseSpecsConfig({ enabled: true }), generation: 1 }, { current: () => false })).toEqual({ ok: false, reason: "stopping" });
  expect(gate[0]).toBe(0);
});

test("an inspection that runs past the hard timeout answers timeout and frees its slot", async () => {
  const { root } = repo(), gate = new Int32Array(new SharedArrayBuffer(8));
  const runner = startSpecsStatusWorker({ gate: gate.buffer as SharedArrayBuffer, timeoutMs: 1_500 }); drops.push(() => runner.stop());
  const request = { root, config: parseSpecsConfig({ enabled: true }), generation: 1 }, current = { current: () => true };
  const first = runner.status(request, current);
  await entered(gate, 1);
  expect(await first).toEqual({ ok: false, reason: "timeout" });
  release(gate);
  // The slot was reclaimed with the timed-out job: the next request inspects instead of queueing behind it.
  expect(await runner.status(request, current)).toMatchObject({ ok: true, reply: { status: { specCount: 1 } } });
}, 20_000);

test("stop settles a gated inspection, refuses new requests and joins the worker it blocked", async () => {
  const { root } = repo(), { gate, runner } = gated(), request = { root, config: parseSpecsConfig({ enabled: true }), generation: 1 }, current = { current: () => true };
  const first = runner.status(request, current);
  await entered(gate, 1);
  const stopping = runner.stop();
  expect(await first).toEqual({ ok: false, reason: "stopping" });
  expect(await runner.status(request, current)).toEqual({ ok: false, reason: "stopping" });
  await stopping;
  release(gate);
  expect(gate[0]).toBe(1); // the blocked inspection never finished: nothing survived the stop
}, 20_000);

test("the worker entry refuses an environment the host did not project", async () => {
  const { root } = repo();
  const worker = new Worker(new URL("../src/hub/specs-status-worker.js", import.meta.url), {
    env: { ...process.env, AGENTHUB_SPECS_STATUS_LEAK: "1" }, execArgv: [], stdout: true, stderr: true,
    workerData: { id: 1, root, config: parseSpecsConfig({ enabled: true }), env: ["HOME", "PATH"] },
  });
  const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
  drops.push(async () => { await worker.terminate(); await exited; });
  const failure = new Promise<Error>(resolve => worker.once("error", resolve));
  expect((await failure).message).toContain("specs status worker environment is invalid");
  await exited;
}, 20_000);

test("#2674 a freshness read answers one state per id in request order and null where the check has no single row", async () => {
  const { root, git } = repo(), missing = "f".repeat(40), prose = "a spec named in prose";
  const spec = (file: string, id: string, stamp?: string) => writeFileSync(join(root, "docs", "design", `${file}.md`),
    ["---", `id: ${id}`, "type: module", `title: ${file}`, "paths: [src/bus.ts]", ...(stamp ? [`verified-against: ${stamp}`] : []), "---", "", "Design.", ""].join("\n"));
  const base = git("rev-parse", "HEAD"), other = git("commit-tree", "-m", "another history", "HEAD^{tree}");
  writeFileSync(join(root, "src", "bus.ts"), "export const bus = 2;\n"); git("commit", "-qam", "change the bus");
  spec("stale", "stale", base); spec("fresh", "fresh", git("rev-parse", "HEAD")); spec("elsewhere", "elsewhere", other); spec("lost", "lost", missing);
  spec("prose", prose); spec("twice-a", "twice"); spec("twice-b", "twice");
  const config = parseSpecsConfig({ enabled: true }), runner = startSpecsStatusWorker(); drops.push(() => runner.stop());
  const ids = ["stale", "gone", "fresh", "bus", "twice", "elsewhere", "lost", telemetryId(prose)];
  expect(ids.at(-1)).toMatch(/^sha256:/);
  expect(await runner.freshness({ exposure: exposed(root, config), config, generation: 1, ids }, { current: () => true }))
    .toEqual({ ok: true, reply: ["stale", null, "fresh", "unverified", null, "nonancestor", "unknown", "unverified"] });
}, 20_000);

test("#2674 a scan that stopped early measures nothing", async () => {
  const { root } = repo(), runner = startSpecsStatusWorker(); drops.push(() => runner.stop());
  writeFileSync(join(root, "stamps.json"), " ".repeat(5 * 1024 * 1024));
  const config = parseSpecsConfig({ enabled: true, stamps_file: "stamps.json" });
  expect(new SpecTaskInspector(root, () => config).read("check", [])).toMatchObject({ truncated: true, freshness: [{ id: "bus", state: "unverified" }] });
  expect(await runner.freshness({ exposure: exposed(root, config), config, generation: 1, ids: ["bus"] }, { current: () => true })).toEqual({ ok: true, reply: [null] });
}, 20_000);

test("#2674 a long diagnostic list hides no row, so the state is still measured", async () => {
  const { root } = repo(), runner = startSpecsStatusWorker(), config = parseSpecsConfig({ enabled: true }); drops.push(() => runner.stop());
  for (let file = 0; file < 251; file++) writeFileSync(join(root, "docs", "design", `loose-${file}.md`), `---\nid: loose-${file}\ntype: module\n---\n\nNo title and no parent.\n`);
  expect(new SpecTaskInspector(root, () => config).read("check", [])).toMatchObject({ truncated: true, errors: 251, specCount: 252 });
  expect(await runner.freshness({ exposure: exposed(root, config), config, generation: 1, ids: ["bus"] }, { current: () => true })).toEqual({ ok: true, reply: ["unverified"] });
}, 20_000);

test("#2674 a file that only the measurement saw withholds the state it made stale", () => {
  const { root, git } = repo(), file = join(root, "src", "ui", "temp.js");
  mkdirSync(join(root, "src", "ui")); writeFileSync(join(root, "src", "ui", "page.css"), "a {}\n"); writeFileSync(join(root, "src", "main.js"), "\n");
  git("add", "-A"); git("commit", "-qm", "sources");
  writeFileSync(join(root, "docs", "design", "scripts.md"), ["---", "id: scripts", "type: module", "title: Scripts", "paths: ['src/**/*.js']", `verified-against: ${git("rev-parse", "HEAD")}`, "---", "", "Design.", ""].join("\n"));
  git("add", "-A"); git("commit", "-qm", "stamp");
  const config = parseSpecsConfig({ enabled: true }), scripts = () => exposed(root, config, undefined, ["src/ui/temp.js"]), exposure = scripts();
  // The inspector reads its config once per step: the file is there for the measurement and gone for the comparison after it.
  const measure = (steps: (() => void)[]) => new SpecTaskInspector(root, () => { steps.shift()?.(); return config; }).freshnessAt(exposure, ["scripts"]);
  expect(measure([])).toEqual(["fresh"]);
  expect(measure([() => writeFileSync(file, "\n"), () => rmSync(file)])).toEqual([null]);
  expect(measure([])).toEqual(["fresh"]);
  // One that stays is measured, in a directory Git does not know either.
  mkdirSync(join(root, "src", "new dir")); writeFileSync(join(root, "src", "new dir", "한글.js"), "\n");
  expect(new SpecTaskInspector(root, () => config).freshnessAt(scripts(), ["scripts"])).toEqual(["stale"]);
}, 20_000);

test("#2674 a file list cut at the output bound measures nothing for its spec", () => {
  const { root } = repo(), long = Array.from({ length: 3 }, () => "d".repeat(240)).join("/"), blob = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
  // Just over the 16 MiB bound: Git has then written everything and exits with 0, and only the error says that the output was cut.
  const name = (index: number) => `src/huge/${long}/${String(index).padStart(5, "0")}.ts`, count = Math.ceil(16 * 1024 * 1024 / (name(0).length + 1)) + 2;
  const input = Array.from({ length: count }, (_, index) => `100644 ${blob} 0\t${name(index)}\n`).join("");
  expect(hubGitSync(["-C", root, "update-index", "--index-info"], { input, encoding: "utf8", timeout: 20_000 }).status).toBe(0);
  writeFileSync(join(root, "docs", "design", "huge.md"), ["---", "id: huge", "type: module", "title: Huge", "paths: ['src/huge/**']", "---", "", "Design.", ""].join("\n"));
  const config = parseSpecsConfig({ enabled: true }), exposure = exposed(root, config, undefined, ["src/bus.ts", "src/huge/one.ts"]);
  expect(exposure.specs.map(spec => spec.id)).toEqual(["bus", "huge"]);
  expect(new SpecTaskInspector(root, () => config).freshnessAt(exposure, ["bus", "huge"])).toEqual(["unverified", null]);
}, 30_000);

test("#2674 a waiting freshness read gives its place to a status request and never displaces one", async () => {
  const { root } = repo(), { gate, runner } = gated(), current = { current: () => true };
  const request = { root, config: parseSpecsConfig({ enabled: true }), generation: 1 }, measure = { ...request, exposure: exposed(root, request.config), ids: ["bus"] };
  expect(runner.acceptsFreshness()).toBe(true);
  const first = runner.freshness(measure, current);
  await entered(gate, 1);
  expect(runner.acceptsFreshness()).toBe(true);
  const waiting = runner.freshness(measure, current);
  expect(runner.acceptsFreshness()).toBe(false);
  expect(await runner.freshness(measure, current)).toEqual({ ok: false, reason: "busy" });
  const status = runner.status(request, current);
  expect(await waiting).toEqual({ ok: false, reason: "busy" });
  expect(await runner.freshness(measure, current)).toEqual({ ok: false, reason: "busy" });
  expect(await runner.status(request, current)).toEqual({ ok: false, reason: "busy" });
  release(gate);
  expect(await first).toEqual({ ok: true, reply: ["unverified"] });
  expect(await status).toMatchObject({ ok: true, reply: { status: { specCount: 1 } } });
  expect(gate[0]).toBe(2);
}, 20_000);

test("#2674 a freshness read runs out of time while measuring, and one that waited that long never starts", async () => {
  const { root } = repo(), gate = new Int32Array(new SharedArrayBuffer(8)), current = { current: () => true };
  const runner = startSpecsStatusWorker({ gate: gate.buffer as SharedArrayBuffer, timeoutMs: 300 }); drops.push(() => runner.stop());
  const request = { root, config: parseSpecsConfig({ enabled: true }), generation: 1 }, measure = { ...request, exposure: exposed(root, request.config), ids: ["bus"] };
  expect(await runner.freshness(measure, current)).toEqual({ ok: false, reason: "timeout" });
  const active = runner.status(request, current), waited = runner.freshness(measure, current);
  // Holding this thread past both deadlines expires the wait before the status job can hand over its slot.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  expect(await active).toEqual({ ok: false, reason: "timeout" });
  expect(await waited).toEqual({ ok: false, reason: "timeout" });
  expect(gate[0]).toBe(2);
}, 20_000);

test("#2674 stopping answers a running and a waiting freshness read, and a changed binding never starts one", async () => {
  const { root } = repo(), { gate, runner } = gated(), config = parseSpecsConfig({ enabled: true }), measure = { exposure: exposed(root, config), config, generation: 1, ids: ["bus"] };
  expect(await runner.freshness(measure, { current: () => false })).toEqual({ ok: false, reason: "stopping" });
  const running = runner.freshness(measure, { current: () => true });
  await entered(gate, 1);
  const waiting = runner.freshness(measure, { current: () => true });
  await runner.stop();
  expect(runner.acceptsFreshness()).toBe(false);
  expect(await Promise.all([running, waiting])).toEqual([{ ok: false, reason: "stopping" }, { ok: false, reason: "stopping" }]);
  expect(gate[0]).toBe(1);
}, 20_000);

test("#2674 an answer that lands after the deadline is a timeout even when its message is read first", async () => {
  const { root } = repo(), gate = new Int32Array(new SharedArrayBuffer(8)), config = parseSpecsConfig({ enabled: true });
  const runner = startSpecsStatusWorker({ gate: gate.buffer as SharedArrayBuffer, timeoutMs: 1_500 }); drops.push(() => runner.stop());
  const late = runner.freshness({ exposure: exposed(root, config), config, generation: 1, ids: ["bus"] }, { current: () => true });
  await entered(gate, 1);
  release(gate);
  // The worker finishes inside this hold, so its message and the timer are both due when the thread comes back.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_000);
  expect(await late).toEqual({ ok: false, reason: "timeout" });
}, 20_000);

test("#2674 a notice hands over the checkout it read, dated early enough to count an edit made just before it", () => {
  const { root, git } = repo(), before = Date.now(), exposure = read(root, parseSpecsConfig({ enabled: true }))!;
  expect(exposure).toMatchObject({ root, head: git("rev-parse", "HEAD") });
  expect(exposure.at).toBeGreaterThanOrEqual(before - 2_000);
  expect(exposure.at).toBeLessThanOrEqual(Date.now() - 2_000);
});

test("#2674 a linked worktree reads the shallow boundary of the repository it shares", () => {
  const { root, git } = repo(), linked = join(root, ".worktrees", "linked"), config = parseSpecsConfig({ enabled: true });
  git("worktree", "add", "-q", "--detach", linked);
  expect(exposed(linked, config).shallow).toBe("absent");
  writeFileSync(join(root, ".git", "shallow"), `${git("rev-parse", "HEAD")}\n`);
  expect(exposed(linked, config).shallow).toBe(exposed(root, config).shallow);
  expect(exposed(linked, config).shallow).not.toBe("absent");
});

for (const [change, before, after, bound, expected] of [
  ["nothing moved", "other", "other", ["bus"], ["unverified"]],
  ["the id moved to another spec's file", "other", "swap", ["bus"], [null]],
  ["another spec took the id as well", "other", "bus", ["bus"], [null]],
  ["another spec had the id and gave it up", "bus", "other", [], []], // Nothing is asked of the worker.
] as [string, string, string, string[], (string | null)[]][])
  // `at` is ahead of the clock here, so the file times withhold nothing and only the file behind the id is tested.
  test(`#2674 a state belongs to the file its id named at the notice: ${change}`, () => {
    const { root, git } = repo(), config = parseSpecsConfig({ enabled: true });
    design(root, "bus", "bus", "src/bus.ts"); design(root, "other", before, "src/elsewhere.ts", git("rev-parse", "HEAD"));
    git("add", "-A"); git("commit", "-qm", "two specs");
    const named = read(root, config);
    expect(named?.specs).toEqual(bound.length ? bound.map(id => ({ id, path: "docs/design/bus.md" })) : undefined);
    if (after === "swap") design(root, "bus", "moved", "src/bus.ts");
    design(root, "other", after === "swap" ? "bus" : after, "src/elsewhere.ts", git("rev-parse", "HEAD~1"));
    if (named) expect(new SpecTaskInspector(root, () => config).freshnessAt({ ...named, at: Date.now() + 60_000 }, ["bus"]) as unknown[]).toEqual(expected);
  });

test("#2674 a notice that could not read every spec names no file for an id", () => {
  const { root } = repo(), config = parseSpecsConfig({ enabled: true }), long = join(root, "docs", "design", "long.md");
  writeFileSync(long, `---\nid: long\ntype: module\ntitle: ${"x".repeat(9 * 1024)}\n---\n`);
  expect(read(root, config)).toBeUndefined();
  rmSync(long);
  expect(exposed(root, config).specs).toEqual([{ id: "bus", path: "docs/design/bus.md" }]);
});

type Fixture = ReturnType<typeof repo> & { path: (...parts: string[]) => string };
for (const [change, apply, expected] of [
  ["nothing", () => {}, ["stale", "unverified"]],
  ["a new file at the root that no spec covers", ({ path }) => writeFileSync(path("notes.txt"), "beside\n"), [null, null]],
  ["a file only the other spec covers", ({ path }) => writeFileSync(path("src", "lib", "one.ts"), "export const one = 1;\n"), [null, "unverified"]],
  ["a covered file", ({ path }) => writeFileSync(path("src", "bus.ts"), "export const bus = 2;\n"), [null, null]],
  ["a covered file whose mtime is put back", ({ path }) => {
    const { atime, mtime } = statSync(path("src", "bus.ts"));
    writeFileSync(path("src", "bus.ts"), "export const bus = 2;\n"); utimesSync(path("src", "bus.ts"), atime, mtime);
  }, [null, null]],
  ["an untracked covered file, deleted", ({ path }) => rmSync(path("src", "lib", "draft.ts")), [null, null]],
  ["an ignore rule that hides a covered file", ({ path }) => appendFileSync(path("src", ".gitignore"), "draft.ts\n"), [null, null]],
  ["the only covered file of its directory, deleted", ({ path }) => rmSync(path("src", "generated", "only.ts")), [null, null]],
  ["an ignore rule beside the only covered file", ({ path }) => appendFileSync(path("src", "generated", ".gitignore"), "only.ts\n"), [null, null]],
  ["an ignore rule outside the tree", ({ path }) => appendFileSync(path(".git", "info", "exclude"), "only.ts\n"), [null, null]],
  ["the stamp of the other spec", ({ path, git }) => {
    const file = path("docs", "design", "bus.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("title: Bus", `title: Bus\nverified-against: ${git("rev-parse", "HEAD")}`));
  }, ["stale", null]],
  ["the index", ({ git }) => { git("rm", "-q", "--cached", "src/lib/one.ts"); }, [null, null]],
  ["the shallow boundary", ({ git, path }) => writeFileSync(path(".git", "shallow"), `${git("rev-parse", "HEAD")}\n`), [null, null]],
  ["the commit", ({ git }) => { git("commit", "-q", "--allow-empty", "-m", "next"); }, [null, null]],
] as [string, (f: Fixture) => void, (string | null)[]][])
  test(`#2674 a state is kept only while its inputs are those of the notice: ${change}`, async () => {
    const { root, git } = repo(), { gate, runner } = gated(), config = parseSpecsConfig({ enabled: true });
    const path = (...parts: string[]) => join(root, ...parts);
    mkdirSync(path("src", "lib")); mkdirSync(path("src", "generated")); writeFileSync(path("src", "generated", ".gitignore"), "*.log\n"); writeFileSync(path("src", "lib", "one.ts"), "export {};\n"); writeFileSync(path("src", ".gitignore"), "*.log\n");
    git("add", "-A"); git("commit", "-qm", "library");
    writeFileSync(path("docs", "design", "stamped.md"), ["---", "id: stamped", "type: module", "title: Stamped", "paths: [src/bus.ts, 'src/lib/**', 'src/generated/*.ts']", `verified-against: ${git("rev-parse", "HEAD")}`, "---", "", "Design.", ""].join("\n"));
    git("add", "-A"); git("commit", "-qm", "stamp");
    writeFileSync(path("src", "lib", "draft.ts"), "export {};\n"); // Untracked, so the notice saw a stale spec.
    writeFileSync(path("src", "generated", "only.ts"), "export {};\n");
    await Bun.sleep(50); // File times may lag the clock by a tick.
    const measuring = runner.freshness({ exposure: exposed(root, config, Date.now()), config, generation: 1, ids: ["stamped", "bus"] }, { current: () => true });
    await entered(gate, 1);
    await Bun.sleep(50);
    apply({ root, git, path });
    release(gate);
    expect(await measuring).toEqual({ ok: true, reply: expected } as never);
  }, 20_000);

test("#2674 a spec over the engine's bound on covered files is unknown, not unmeasured", async () => {
  const { root, git } = repo(), config = parseSpecsConfig({ enabled: true }), runner = startSpecsStatusWorker(); drops.push(() => runner.stop());
  mkdirSync(join(root, "src", "many"));
  for (let index = 0; index < 4_096; index++) writeFileSync(join(root, "src", "many", `${index}.ts`), "");
  git("add", "-A"); git("commit", "-qm", "many");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(root, "docs", "design", "many.md"), ["---", "id: many", "type: module", "title: Many", "paths: ['src/many/**']", `verified-against: ${head}`, "---", "", "Design.", ""].join("\n"));
  git("add", "-A"); git("commit", "-qm", "stamp");
  const measure = async () => runner.freshness({ exposure: exposed(root, config, undefined, ["src/many/0.ts"]), config, generation: 1, ids: ["many"] }, { current: () => true });
  expect(await measure()).toEqual({ ok: true, reply: ["fresh"] });
  writeFileSync(join(root, "src", "many", "4096.ts"), ""); git("add", "-A"); git("commit", "-qm", "one more");
  expect(await measure()).toEqual({ ok: true, reply: ["unknown"] });
}, 60_000);

test("#2674 one check keeps a bounded number of untracked covered files, each counted once over all specs", async () => {
  const { root, git } = repo(), config = parseSpecsConfig({ enabled: true }), stamp = git("rev-parse", "HEAD");
  design(root, "many", "many", "src/many/**", stamp); design(root, "most", "most", "src/many/**", stamp);
  git("add", "-A"); git("commit", "-qm", "two specs over one directory");
  mkdirSync(join(root, "src", "many"));
  for (let index = 0; index < 4_096; index++) writeFileSync(join(root, "src", "many", `${index}.ts`), "");
  const measure = () => new SpecTaskInspector(root, () => config).freshnessAt(exposed(root, config, undefined, ["src/bus.ts", "src/many/0.ts"]), ["bus", "many", "most"]);
  expect(measure()).toEqual(["unverified", "stale", "stale"]);
  writeFileSync(join(root, "src", "many", "4096.ts"), "");
  expect(measure()).toEqual([null, null, null]);
}, 60_000);

for (const [state, staged] of [["unverified", false], ["stale", true]] as const)
  test(`#2674 the bound on untracked covered files holds for a spec whose state needs no listing of them: ${state}`, () => {
    const { root, git } = repo(), config = parseSpecsConfig({ enabled: true });
    design(root, "many", "many", "src/many/**", staged ? git("rev-parse", "HEAD") : undefined);
    mkdirSync(join(root, "src", "many"));
    writeFileSync(join(root, "src", "many", "tracked.ts"), ""); git("add", "-A"); if (!staged) git("commit", "-qm", "many");
    for (let index = 0; index < 4_096; index++) writeFileSync(join(root, "src", "many", `${index}.ts`), "");
    const measure = () => new SpecTaskInspector(root, () => config).freshnessAt(exposed(root, config, undefined, ["src/many/tracked.ts"]), ["many"]);
    expect(measure()).toEqual([state]);
    writeFileSync(join(root, "src", "many", "4096.ts"), "");
    expect(measure()).toEqual([null]);
  }, 60_000);

test("#2674 a spec with a path this hub refuses has no state, because Git may still select files with it", () => {
  const { root, git } = repo(), config = parseSpecsConfig({ enabled: true }), file = join(root, "docs", "design", "bus.md");
  const measure = () => new SpecTaskInspector(root, () => config).freshnessAt(exposed(root, config), ["bus"]);
  expect(measure()).toEqual(["unverified"]);
  writeFileSync(file, readFileSync(file, "utf8").replace("paths: [src/bus.ts]", "paths: [src/bus.ts, ':(exclude)src/lib.ts']")); git("commit", "-qam", "refused path");
  expect(new SpecTaskInspector(root, () => config).read("check", []).freshness).toMatchObject([{ id: "bus", state: "unverified" }]);
  expect(measure()).toEqual([null]);
});

test("#2674 a Markdown file that cannot be read withholds every state, and one that is gone withholds none", () => {
  const { root, git } = repo(), config = parseSpecsConfig({ enabled: true }), other = join(root, "docs", "design", "other.md");
  design(root, "other", "other", "src/other.ts"); git("add", "-A"); git("commit", "-qm", "other");
  const exposure = exposed(root, config), freshness = () => new SpecTaskInspector(root, () => config).freshnessAt(exposure, ["bus"]);
  expect(freshness()).toEqual(["unverified"]);
  // A read error that holds for root as well, which a file mode does not.
  const open = fs.openSync, opened = spyOn(fs, "openSync").mockImplementation(((path: string, ...rest: [number]) => {
    if (path === other) throw Object.assign(new Error("unreadable"), { code: "EIO" });
    return open(path, ...rest);
  }) as typeof open);
  try {
    expect(read(root, config)).toBeUndefined();
    expect(freshness()).toEqual([null]);
  } finally { opened.mockRestore(); }
  rmSync(other);
  expect(read(root, config)?.specs).toEqual([{ id: "bus", path: "docs/design/bus.md" }]);
  expect(freshness()).toEqual(["unverified"]);
});

test("#2674 nothing of the checkout is read for ids that cannot get a state", () => {
  const { root, git } = repo(), config = parseSpecsConfig({ enabled: true });
  const states = spyOn(SpecTaskInspector.prototype as unknown as { checkoutState: () => unknown }, "checkoutState"), scans = spyOn(SpecsEngine.prototype, "measured");
  try {
    expect(read(root, config, undefined, ["another"])).toBeUndefined();
    design(root, "twin", "bus", "src/twin.ts"); git("add", "-A"); git("commit", "-qm", "twin");
    expect(read(root, config)).toBeUndefined();
    expect(states).not.toHaveBeenCalled();
    rmSync(join(root, "docs", "design", "twin.md"));
    const exposure = read(root, config)!;
    expect(states).toHaveBeenCalledTimes(1);
    expect(new SpecTaskInspector(root, () => config).freshnessAt(exposure, ["another"])).toEqual([null]);
    expect(scans).not.toHaveBeenCalled();
  } finally { states.mockRestore(); scans.mockRestore(); }
});
