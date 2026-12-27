import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { processTable } from "../src/hub/child-process.ts";
import { CodeFacts } from "../src/hub/code-facts.ts";
import { readEvents, eventLog, type LeanEvidence } from "../src/hub/events.ts";
import { realPath } from "../src/hub/project.ts";
import { gitProject } from "./fakes/git-project.ts";
import { outputCliRunner } from "./helpers/output-cli-runner.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";

const base = "a".repeat(40), head = "b".repeat(40), paths = ["canary.ts"];
const clean: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of clean.splice(0)) await close(); });

function fixture(script = 'cat "$HOME/symbols"', version = "alean 0.8.0", failWrite = false) {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-2543-")));
  const root = join(home, "repo"), bin = join(home, "bin"), state = join(root, ".agenthub/state");
  mkdirSync(state, { recursive: true }); mkdirSync(bin); gitProject(root);
  const events: LeanEvidence[] = [], append = eventLog(join(state, "events.jsonl"));
  const env = { HOME: home, PATH: bin + ":/usr/bin:/bin" };
  const facts = new CodeFacts({ env, leanMemory: true, evidence: event => {
    events.push(event);
    if (failWrite) throw Error("unwritable");
    append(event);
  } });
  clean.push(async () => { await facts.close(); rmSync(home, { recursive: true, force: true }); });
  const skipped = { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 };
  const common = { v: 1, kind: "lean.facts", root, head, engine: "native 0.8.0", skipped };
  const symbols = JSON.stringify({ ...common, base, status: "known", floor: true,
    query: { verb: "pr-context", arg: base, scope: "changed-lines" },
    symbols: [{ name: "canaryName", kind: "fn", path: paths[0], line: 1, end_line: 1, ambiguous: false }] });
  writeFileSync(join(home, "symbols"), symbols);
  writeFileSync(join(home, "miss"), JSON.stringify({ ...common, status: "unknown", reason: "symbol-not-found",
    query: { verb: "callers", arg: "missing", in: paths[0] } }));
  const provider = join(bin, "alean");
  writeFileSync(provider, `#!/bin/sh
if [ "$1" = --version ]; then echo '${version}'; exit 0; fi
echo $$ > "$HOME/started"
${script}
`, { mode: 0o755 });
  expect(Bun.spawnSync([provider, "--version"], { cwd: root, env }).exitCode).toBe(0);
  const query = (task = 7, current = () => true) => facts.changedSymbolsLean(root, root, base, head, paths, { task, current });
  return { facts, env, home, root, bin, events, provider, query, symbols };
}

test("#2543 one screened event survives export and cache hits add none", async () => {
  const f = fixture();
  await f.query(); await f.query();
  expect(f.events).toEqual([{ type: "lean_evidence", task: 7, query: "symbols", state: "known", ms: expect.any(Number),
    bytes: Buffer.byteLength(f.symbols), version: "0.8.0", n: 1, complete: true }]);
  const run = outputCliRunner({ root: f.root, bin: f.bin, wrapper: join(import.meta.dir, "../src/cli/main.ts") });
  const result = await run(["export", "--since", "7d"]);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject(f.events[0]!);
  expect(result.stdout).not.toMatch(/canary|repo|producer|aaaaaaaa|bbbbbbbb/);
  expect((await fixture(undefined, undefined, true).query()).state).toBe("known");
});

test("#2543 memory verifies a miss without a task or producer text", async () => {
  const f = fixture('cat "$HOME/miss"; exit 3');
  expect((await f.facts.exists(f.root, head, "missing", { file: paths[0] })).state).toBe("known");
  expect(f.events).toEqual([{ type: "lean_evidence", query: "memory", state: "known", ms: expect.any(Number),
    bytes: expect.any(Number), version: "0.8.0" }]);
});

for (const [reason, script] of [
  ["launcher", ":"], ["version", ":"], ["format", "echo producer-canary"], ["output_limit", "head -c 300000 /dev/zero"],
  ["exit", "exit 42"], ["producer", 'echo \'{"status":"unknown","reason":"producer-canary"}\'; exit 3'],
] as const) test("#2543 closed cause " + reason, async () => {
  const f = fixture(script, reason === "version" ? "alean 0.1.0" : undefined);
  if (reason === "launcher") rmSync(f.provider);
  expect((await f.query()).state).toBe("unknown");
  expect(f.events).toHaveLength(1);
  expect(f.events[0]).toMatchObject({ task: 7, query: "symbols", state: "unknown", reason });
  expect(JSON.stringify(f.events)).not.toMatch(/canary|repo|aaaaaaaa|bbbbbbbb/);
});

test("#2543 stale, busy and private requests keep separate outcomes", async () => {
  const f = fixture('while [ ! -f "$HOME/release" ]; do sleep 0.05; done; cat "$HOME/symbols"');
  await f.facts.changedSymbolsLean(f.root, f.root, base, head, paths, { private: true });
  expect(f.events).toEqual([]);
  const started = join(f.home, "started");
  expect(existsSync(started)).toBe(false);
  let live = true;
  const pending = f.query(7, () => live);
  await until(() => existsSync(started), "provider started");
  await f.facts.changedSymbolsLean(f.root, f.root, base, head, paths, { task: 8, binding: "other" });
  live = false;
  writeFileSync(join(f.home, "release"), "");
  await pending;
  expect(f.events.map(e => [e.task, e.reason])).toEqual([[8, "busy"], [7, "stale"]]);
});

test("#2543 a 12 second quality computation survives while symbols still time out", async () => {
  const f = fixture(`if [ "$1" = delta ]; then
  if [ "$4" = --quality ]; then sleep 12; fi
  cat "$HOME/delta"
else
  sleep 9
  cat "$HOME/symbols"
fi`);
  writeFileSync(join(f.home, "delta"), JSON.stringify({
    v: 1, kind: "lean.delta", status: "known", root: f.root, base, head,
    files: [{ path: paths[0], change: "modified", added: 7, removed: 2 }],
    markers: { word: "ponytail", added: [], removed: [], unread: [] },
    dependencies: { added: [], removed: [], unread: [] }, totals: { files: 1, added: 7, removed: 2, new_files: 0 },
    quality: { status: "known", engine: "c".repeat(64), cached: true, regressions: 0, gating: 0, minor: 0, rows: [] },
  }));
  const quality = f.facts.qualityDelta(f.root, base, head, paths, { task: 7 });
  expect((await f.query()).state).toBe("unknown");
  expect(f.events[0]).toMatchObject({ query: "symbols", reason: "timeout" });
  expect((await quality)?.quality.state).toBe("known");
  expect(f.events).toHaveLength(2);
  expect(f.events[1]).toMatchObject({ task: 7, query: "quality", state: "known", regressions: 0, gating: 0, version: "0.8.0" });
}, 30000);

for (const mode of ["off", "advise"] as const) test("#2543 public done without a range and private done in " + mode, async () => {
  const { root, home, bin, provider } = fixture();
  const previous = process.env.PATH;
  process.env.PATH = bin + ":" + previous;
  clean.unshift(async () => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
  writeFileSync(provider, '#!/bin/sh\ntouch "$(dirname "$0")/../started"\nexit 1\n');
  const stateDir = join(root, ".agenthub/state");
  writeFileSync(join(root, ".agenthub/sdlc.toml"), `mode = "advise"\n[lean]\nmode = "${mode}"\n`);
  const board = new Board(join(stateDir, "hub.db"));
  const ids = [[], ["pii"], ["pii_path"]].map(signals => {
    const task = board.propose("user", { title: "example", class: "test" });
    board.update(task.id, "user", "accepted", { owner: signals.length ? "claude" : "codex", state: "in_progress", signals });
    return task.id;
  });
  board.close();
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {},
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
      snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false } } });
  try {
    for (const id of ids) {
      const owner = await ControlClient.connect(stateDir, { role: "tools", peer: id === ids[0] ? "codex" : "claude" });
      try {
        const reply = await owner.request({ t: "task", op: "hub_task_done", args: { id, summary: "ready", refs: { commit: head } } });
        if (id === ids[0]) expect(reply.ok, reply.error).toBe(true);
      } finally { owner.close(); }
    }
    const events = readEvents(join(stateDir, "events.jsonl")).filter(e => e.type === "lean_evidence");
    expect(events).toEqual(mode === "off" ? [] : [{ type: "lean_evidence", v: 1, at: expect.any(String),
      task: ids[0]!, query: "symbols", state: "unknown", reason: "not_started" }]);
    expect(existsSync(join(home, "started"))).toBe(false);
  } finally { await daemon.stop(); }
});

test("#2543 shutdown reaps the quality process group without waiting for its deadline", async () => {
  const f = fixture("sleep 60 & wait");
  const pending = f.facts.qualityDelta(f.root, base, head, paths, { task: 7 });
  const file = join(f.home, "started");
  await until(() => existsSync(file) && Number(readFileSync(file, "utf8")) > 1, "running quality process");
  const pid = Number(readFileSync(file, "utf8"));
  const group = processTable()?.find(row => row.pid === pid)?.pgid;
  expect(group).toBeDefined();
  await f.facts.close();
  expect(await pending).toBeUndefined();
  expect(processTable()?.some(row => row.pgid === group)).toBe(false);
  expect(f.events).toMatchObject([{ query: "quality", state: "unknown", reason: "stale" }]);
}, 15000);
