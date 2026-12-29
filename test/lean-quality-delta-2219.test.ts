import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "../src/hub/board.ts";
import { processTable } from "../src/hub/child-process.ts";
import { CodeFacts } from "../src/hub/code-facts.ts";
import { decodeLeanDelta, renderLeanDelta, type LeanDelta } from "../src/hub/lean-quality-delta.ts";
import { LeanReview } from "../src/hub/lean-review.ts";
import { realPath } from "../src/hub/project.ts";
import { renderReviewBrief, withCodeSymbols, type ReviewBrief } from "../src/hub/review-brief.ts";
import { runSdlcCheck, sdlcCheckExitCode } from "../src/hub/sdlc-check.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { gitProject } from "./fakes/git-project.ts";
import { installFakeRipwire } from "./helpers/ripwire-probe.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";

const base = "a".repeat(40), head = "b".repeat(40), engine = "c".repeat(64);
const packet: ReviewBrief = { head, base: "origin/main", mergeBase: base, reviewable: [{ path: "a.ts", status: "M" }],
  excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] };
const row = { kind: "complexity", symbol: "internalName", path: "a.ts", line: 1, was: "3", now: "8", severity: "minor", origin: "preexisting-worse" };
const known = { status: "known", engine, cached: true, regressions: 1, gating: 0, minor: 1, rows: [row] };
const missing = { status: "unknown", reason: "engine-missing" };
const response = (root: string, quality: unknown) => ({
  v: 1, kind: "lean.delta", status: "known", root, base, head, quality,
  files: [{ path: "a.ts", change: "modified", added: 7, removed: 2 }],
  markers: { word: "ponytail", added: [], removed: [], unread: [] },
  dependencies: { added: [], removed: [], unread: [] },
  totals: { files: 1, added: 7, removed: 2, new_files: 0 },
});
const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of dispose.splice(0)) await cleanup(); });

function fixture() {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-delta-")));
  const root = join(home, "repo"), bin = join(home, "bin"), log = join(home, "calls");
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  const facts = new CodeFacts({ env });
  dispose.push(async () => { await facts.close(); rmSync(home, { recursive: true, force: true }); });
  mkdirSync(root);
  mkdirSync(bin);
  gitProject(root);
  const provider = join(bin, "alean");
  writeFileSync(provider, `#!/bin/sh
set -eu
if [ "$1" = --warm ]; then exit 0; fi
echo "$*" >> "$HOME/calls"
case "$1" in
  --version) echo 'alean 0.5.0';;
  facts) exit 3;;
  delta)
    if [ -p "$HOME/gate" ]; then
      echo $$ > "$HOME/pid"
      read -r token < "$HOME/gate"
    fi
    if [ "$#" = 4 ]; then
      cat "$HOME/compute"
      exit "$(cat "$HOME/code")"
    fi
    cat "$HOME/cache";;
esac
`, { mode: 0o755 });
  expect(Bun.spawnSync([provider, "--warm"], { cwd: root, env }).exitCode).toBe(0);
  function replies(compute: unknown, cache: unknown, code = 0) {
    writeFileSync(join(home, "compute"), JSON.stringify(response(root, compute)));
    writeFileSync(join(home, "cache"), JSON.stringify(response(root, cache)));
    writeFileSync(join(home, "code"), String(code));
  }
  replies({ ...known, cached: false }, known);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const task: Task = { id: 1, created: 1, updated: 2, title: "test", detail: "", class: "implement", owner: "codex", reviewer: null,
    state: "in_review", refs: { commit: head }, rejections: 0, signals: [], history: [] };
  const state = { task, policy: 1, private: false };
  const lean = new LeanReview({ facts, get: () => state.task, observations: new Map(), allowed: text => !text.includes("private"),
    policy: () => state.policy, eligible: () => !state.private });
  const read = () => lean.quality(task, root, packet);
  const render = () => renderReviewBrief({ ...withCodeSymbols(packet, lean.lookup(task, root, packet), [], () => true), leanQuality: read() });
  return { home, root, bin, env, facts, calls, task, state, lean, read, render, replies };
}

async function audit(leanQuality?: (id: number) => LeanDelta | undefined) {
  return runSdlcCheck({ offline: true, running: { mode: "off", requiredChecks: [] }, repository: undefined,
    file: () => ({ present: true, config: sdlcConfig(undefined) }), securityScan: () => ({ configured: false }),
    holders: { planner: [], reviewer: [], conductor: [] }, gh: async () => { throw Error(); }, discover: async () => { throw Error(); },
    tasks: [1, 2].map(id => ({ id, title: "fixture", state: "in_review", pii: id === 2 })), leanQuality });
}

test("one computation across a staged submission, two briefs and an offline SDLC read", async () => {
  const f = fixture();
  f.state.task = { ...f.task, state: "in_progress", refs: {} };
  await f.lean.prepare(f.task, f.root, packet);
  expect(f.read()).toBeUndefined();
  f.state.task = { ...f.task, updated: 3 };
  await until(() => !!f.read(), "cached delta");
  const detail = "alean delta 1 file, +7 -2, quality 1 regression (0 gating, 1 minor)";
  expect(f.render()).toContain(detail);
  await f.lean.prepare(f.task, f.root, packet);
  expect(f.render()).toContain(detail);
  const ids: number[] = [];
  const check = await audit(id => { ids.push(id); return f.lean.quality(f.task, f.root); });
  expect(ids).toEqual([1]);
  expect(check.rows.find(r => r.id === "quality #1")?.detail).toContain(detail);
  expect(sdlcCheckExitCode(check)).toBe(0);
  expect(JSON.stringify(check) + f.render()).not.toContain(row.symbol);
  const command = `delta ${base}..${head} --json`;
  expect(f.calls().filter(call => call.startsWith("delta"))).toEqual([command + " --quality", command]);
  expect(f.lean.quality(f.task, f.root, { ...packet, mergeBase: head })).toBeUndefined();
  f.state.private = true;
  expect(f.read()).toBeUndefined();
  f.state.private = false;
  writeFileSync(join(f.root, ".ripwire_quality_acks"), "changed");
  expect(f.read()).toBeUndefined();
}, 20_000);

test("exit 3 with a known basic delta keeps counts and never implies clean quality", async () => {
  const f = fixture();
  f.replies(missing, known, 3);
  await f.lean.prepare(f.task, f.root, packet);
  await until(() => !!f.read(), "known basic delta");
  expect(f.render()).toContain("+7 -2, quality unknown");
  expect(f.calls().filter(call => call.startsWith("delta"))).toHaveLength(1);
  const check = await audit(f.read);
  expect(check.rows.find(row => row.id === "quality #1")).toMatchObject({ state: "unknown" });
  expect(sdlcCheckExitCode(check)).toBe(0);
}, 20_000);

test("invalid, stale, private and inconsistent delta data never becomes evidence", () => {
  const text = (x: unknown, cap = 512): x is string => typeof x === "string" && x.length <= cap;
  const limits = { text, pathName: text, maxOutput: 256 * 1024, maxSymbols: 256 };
  const good = response("/repo", known);
  const parse = (over: object, code = 0) => decodeLeanDelta(JSON.stringify({ ...good, ...over }), code, false,
    "/repo", base, head, limits, p => !p.includes("private"));
  expect(renderLeanDelta(parse({}))).toContain("1 regression");
  for (const over of [
    { v: 2 }, { kind: "lean.facts" }, { status: "unknown" }, { base: base.slice(1) }, { head: base }, { root: "/elsewhere" },
    { totals: { ...good.totals, removed: 3 } }, { files: [{ ...good.files[0], path: "private.ts" }] },
    { markers: { ...good.markers, unread: [{ path: "a.ts", reason: "other" }] } },
    { dependencies: { ...good.dependencies, removed: Array(257).fill({ manifest: "a.ts", name: "pkg" }) } },
    ...[{ cached: false }, { engine: "wrong" }, { minor: 2 }, { gating: -1 }, { rows: [{ ...row, line: null }] },
      { rows: [{ ...row, symbol: "x".repeat(257 * 1024) }] }].map(change => ({ quality: { ...known, ...change } })),
  ]) expect(() => parse(over)).toThrow();
  expect(() => parse({}, 3)).toThrow();
});

test("unfamiliar fields at every level are ignored, never reach the result, and every listed key and check still applies (#2660)", () => {
  const text = (x: unknown, cap = 512): x is string => typeof x === "string" && x.length <= cap;
  const limits = { text, pathName: text, maxOutput: 256 * 1024, maxSymbols: 256 };
  const good = response("/repo", known);
  const decode = (value: object) => decodeLeanDelta(JSON.stringify(value), 0, false, "/repo", base, head, limits, p => !p.includes("private"));
  const same = decode(good);
  const SENTINEL = "SECRET-IGNORED-VALUE";
  const extras = { sql: { files: 3, note: SENTINEL }, unscanned_langs: [SENTINEL], languages: [SENTINEL], extra: true };
  // AC1: unfamiliar fields at the root, with the three language lists and an sql object
  expect(decode({ ...good, ...extras })).toEqual(same);
  // AC2: unfamiliar fields inside a file, a total, a dependency, a marker, the quality object and a quality row
  const nested = {
    ...good,
    files: good.files.map((file: object) => ({ ...file, sql: SENTINEL })),
    totals: { ...good.totals, extra: SENTINEL },
    dependencies: { ...good.dependencies, extra: [SENTINEL], added: (good.dependencies as { added: object[] }).added.map(entry => ({ ...entry, extra: SENTINEL })) },
    markers: { ...good.markers, extra: SENTINEL, added: (good.markers as { added: object[] }).added.map(entry => ({ ...entry, extra: SENTINEL })) },
    quality: { ...known, unscanned_langs: [SENTINEL], rows: known.rows.map((row: object) => ({ ...row, extra: SENTINEL })) },
  };
  const result = decode(nested);
  expect(result).toEqual(same);
  // AC4: nothing from an ignored field is retained or rendered
  expect(JSON.stringify(result)).not.toContain(SENTINEL); expect(renderLeanDelta(result)).not.toContain(SENTINEL);
  // AC3: a missing listed key is still refused at every level, extras or not
  const withoutKey = (object: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
  for (const key of ["v", "kind", "status", "root", "base", "head", "files", "dependencies", "markers", "totals", "quality"])
    expect(() => decode({ ...extras, ...withoutKey(good as Record<string, unknown>, key) }), key).toThrow();
  expect(() => decode({ ...good, totals: withoutKey(good.totals as Record<string, unknown>, "new_files"), extra: true })).toThrow();
  expect(() => decode({ ...good, quality: { ...withoutKey(known as Record<string, unknown>, "engine"), extra: true } })).toThrow();
  expect(() => decode({ ...good, files: good.files.map((file: object) => withoutKey(file as Record<string, unknown>, "added")) })).toThrow();
  for (const over of [{ v: 2 }, { kind: "lean.facts" }, { root: "/elsewhere" }, { head: base }, { totals: { ...good.totals, removed: 3 } }, { files: [{ ...good.files[0], path: "private.ts" }] }])
    expect(() => decode({ ...good, ...extras, ...over })).toThrow();
});

test("the worker rechecks privacy after computation and verifies the cache engine", async () => {
  const f = fixture();
  const run = (current: () => boolean) => f.facts.qualityDelta(f.root, base, head, ["a.ts"], { current });
  expect(await run(() => !f.calls().some(call => call.endsWith("--quality")))).toBeUndefined();
  expect(f.calls().filter(call => call.startsWith("delta"))).toHaveLength(1);
  f.replies(known, { ...known, engine: "d".repeat(64) });
  expect(await run(() => true)).toBeUndefined();
  f.replies(known, { ...known, regressions: 0, minor: 0, rows: [] });
  expect(await run(() => true)).toBeUndefined();
  f.replies(known, { status: "unknown", reason: "not-computed" });
  expect((await run(() => true))?.quality.state).toBe("unknown");
}, 20_000);

test("private or withheld reviews never start a provider, and a blocked computation cannot hold the brief or shutdown", async () => {
  const f = fixture();
  await f.lean.prepare(f.task, f.root, { ...packet, withheld: 1 });
  f.state.private = true;
  await f.lean.prepare(f.task, f.root, packet);
  expect(f.calls()).toEqual([]);
  f.state.private = false;
  expect(Bun.spawnSync(["mkfifo", join(f.home, "gate")]).exitCode).toBe(0);
  await f.lean.prepare(f.task, f.root, packet);
  const pidFile = join(f.home, "pid");
  await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 1, "blocked worker");
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(f.render()).toContain("quality unknown");
  expect(processTable()?.some(row => row.pid === pid)).toBe(true);
  await f.facts.close();
  expect(processTable()?.some(row => row.pid === pid)).toBe(false);
  expect(f.read()).toBeUndefined();
}, 20_000);

test("off retains direct ripwire structure advice and advise never starts both providers", async () => {
  const f = fixture();
  installFakeRipwire(f.home, f.bin, 'console.log("public")');
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.email=test@example.test", "-c", "user.name=fixture", ...args], { cwd: f.root, env: f.env });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  };
  mkdirSync(join(f.root, ".agenthub"));
  mkdirSync(join(f.root, "src"));
  writeFileSync(join(f.root, ".agenthub/sdlc.toml"), "[structure]\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(join(f.root, "src/new.ts"), "// line\n// another\n");
  git("add", ".");
  git("commit", "-qm", "head");
  // Bun.which uses the startup PATH. Isolate it before loading the production brief builder.
  const run = Bun.spawnSync([process.execPath, "-e", `
    import { buildReviewBrief } from ${JSON.stringify(new URL("../src/hub/review-brief.ts", import.meta.url).href)};
    const policy = { privatePath: () => false, nameable: () => true, structureRules: () =>
      ({ roots: ["src"], maxLines: 1, maxBytes: 1024, shared: [], baseline: "baseline.json", grow: "warn" }) };
    for (const lean of [undefined, {}]) {
      const brief = buildReviewBrief(process.cwd(), "${git("rev-parse", "HEAD")}", { ...policy, lean }, { private: true });
      if ("unavailable" in brief) throw Error(brief.unavailable);
      console.log(brief.structure?.some(s => s.startsWith("Ripwire advisory")));
    }
  `], { cwd: f.root, env: f.env, stderr: "pipe" });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  expect(run.stdout.toString().trim()).toBe("true\nfalse");
  const calls = readFileSync(join(f.home, "ripwire-marks.log"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.filter(c => c.event === "script" && c.argv.includes("--quality-delta="))).toHaveLength(1);
  expect(f.calls()).toEqual([]);
  expect((await audit()).rows.some(row => row.id.startsWith("quality"))).toBe(false);
}, 20_000);
