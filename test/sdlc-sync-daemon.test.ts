import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { hubGitSync } from "../src/hub/git.ts";

// #1856 T3 through the real path: a started daemon, the person's console socket and a `gh` shim on PATH.
const head = "b".repeat(40);
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(20); return condition(); };

async function rig(conductor = false) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-sdlc-sync-"))), project = join(root, "project"), bin = join(root, "bin"), stateDir = join(project, "state");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(bin);
  const calls = join(root, "calls.jsonl"), oldPath = process.env.PATH;
  let stop: (() => Promise<void>) | undefined;
  cleanup.push(async () => { try { await stop?.(); await sleep(200); rmSync(root, { recursive: true, force: true }); } finally { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; } });
  const git = (args: string[]) => expect(hubGitSync(args, { cwd: project, encoding: "utf8", timeout: 5000 }).status).toBe(0);
  git(["init", "-q"]); writeFileSync(join(project, "package.json"), "{}");
  git(["add", "package.json"]); git(["-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-qm", "fixture"]);
  git(["remote", "add", "origin", "https://github.com/o/r.git"]);
  mkdirSync(join(project, ".agenthub")); writeFileSync(join(project, ".agenthub", "sdlc.toml"), `mode = "advise"\nrequired_checks = ["check"]\n`);
  const board = new Board(join(stateDir, "hub.db"));
  const bound = board.propose("user", { title: "bound by branch", class: "implement", refs: { branch: "feat/a" } });
  board.update(bound.id, "user", "accepted", { owner: "codex", reviewer: "pi", state: "in_progress", sdlc: { stage: "build", repo: "o/r", issue: 1 } });
  const linked = board.propose("user", { title: "feat(sdlc): #1856 T3", detail: "see other/repo#5", class: "implement" });
  board.update(linked.id, "user", "accepted", { owner: "codex", reviewer: "pi", state: "in_progress" });
  board.close();
  const shim = `#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args.some(a => a.includes("states:OPEN"))) process.stdout.write(JSON.stringify({ data: { repository: { pullRequests: { nodes: [{ number: 11, isDraft: true, headRefName: "feat/a", headRefOid: ${JSON.stringify(head)}, url: "u" }] } } } }));
else process.stdout.write("{}");
`;
  const ghFile = join(bin, "gh"); writeFileSync(ghFile, shim); chmodSync(ghFile, 0o755);
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  const daemon = await startDaemon({ cwd: project, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, notifier: () => {}, ciWatch: { pollMs: 40, deadlineMs: 20_000 }, config: {
    ...DEFAULT_CONFIG, roles: { codex: ["implementer"], pi: ["reviewer"], claude: conductor ? ["planner", "conductor"] : ["planner"] }, roster: { ...DEFAULT_CONFIG.roster, codex: true, pi: true, claude: conductor, kimi: false, qwen: false, jcode: false, local: false }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
    snapshots: { enabled: false, keep: 1 }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false } } });
  stop = daemon.stop;
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: project }); cleanup.push(() => person.close());
  const watchReads = () => existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(line => line.includes("READY_FOR_REVIEW_EVENT") || line.includes("statusCheckRollup")).length : 0;
  const historyOf = (id: number) => { const reader = new Board(join(stateDir, "hub.db")); try { return reader.get(id)!; } finally { reader.close(); } };
  return { person, bound, linked, watchReads, stateDir, historyOf };
}

test("preview writes nothing, a stale fingerprint is refused before any write, and the right one binds the PR and head and wakes the watcher", async () => {
  const { person, bound, linked, watchReads } = await rig();
  const preview = await person.request({ t: "sdlc", op: "sync" });
  expect(preview.ok, JSON.stringify(preview)).toBe(true);
  expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(preview.operations.map((op: { task: number; kind: string }) => [op.task, op.kind]).sort()).toEqual([[bound.id, "bind"], [linked.id, "link"]].sort());
  const again = await person.request({ t: "sdlc", op: "sync" });
  expect(again.fingerprint).toBe(preview.fingerprint); // a preview left the board as it was
  expect(watchReads()).toBe(0);

  const stale = await person.request({ t: "sdlc", op: "sync", apply: true, confirm: "0".repeat(64) });
  expect(stale.ok).toBe(false);
  expect(stale.fingerprint).toBe(preview.fingerprint);
  expect(String(stale.error)).toContain(preview.fingerprint);
  expect((await person.request({ t: "sdlc", op: "sync" })).fingerprint).toBe(preview.fingerprint);

  const applied = await person.request({ t: "sdlc", op: "sync", apply: true, confirm: preview.fingerprint });
  expect(applied.ok, JSON.stringify(applied)).toBe(true);
  expect(applied.results.map((row: { ok: boolean }) => row.ok)).toEqual([true, true]);
  expect(await until(() => watchReads() >= 1)).toBe(true); // the head record woke ci-watch on the live head
  const after = await person.request({ t: "sdlc", op: "sync" });
  expect(after.operations).toEqual([]);
}, 40_000);

test("a conductor apply through the daemon records the conductor, not the person", async () => {
  const { bound, linked, historyOf, stateDir } = await rig(true);
  const conductor = await ControlClient.connect(stateDir, { role: "tools", peer: "claude" }); cleanup.push(() => conductor.close());
  const preview = await conductor.request({ t: "sdlc", op: "sync" });
  expect(preview.ok, JSON.stringify(preview)).toBe(true);
  const applied = await conductor.request({ t: "sdlc", op: "sync", apply: true, confirm: preview.fingerprint });
  expect(applied.ok, JSON.stringify(applied)).toBe(true);
  expect(applied.results.map((row: { ok: boolean }) => row.ok)).toEqual([true, true]);
  for (const id of [bound.id, linked.id]) {
    const entry = historyOf(id).history.at(-1)!;
    expect(entry.by).toBe("claude");
  }
  expect(historyOf(linked.id).sdlc?.issue).toBe(1856);
}, 40_000);
