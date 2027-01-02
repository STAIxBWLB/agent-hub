import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, symlinkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { validMerge } from "../src/hub/task-worktree-merge.ts";
import { TaskWorktrees, type TaskWorktreeCommit } from "../src/hub/task-worktree.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const hookText = (record: string) => `#!/bin/sh
while read old new ref; do printf '%s %s\\n' "$new" "$ref" >> '${record}'; done
exit 0
`;
const TASK = 1, BRANCH = `task/${TASK}-pi`;
type Done = Extract<TaskWorktreeCommit, { ok: true }>;


function rig(pushAllowed: (urls: string[], origin: string) => boolean | undefined = () => true) {
  const base = mkdtempSync(join(tmpdir(), "ahub-task-worktree-merge-")); cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const dir = realPath(base), cwd = join(dir, "project"), origin = join(dir, "origin.git"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state);
  const tryGit = (where: string, ...args: string[]) => hubGitSync(["-C", where, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
  const git = (where: string, ...args: string[]): string => {
    const run = tryGit(where, ...args);
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", cwd); git(cwd, "config", "core.excludesFile", "/dev/null");
  for (const [name, text] of Object.entries({ "a.txt": "one\ntwo\nthree\nfour\nfive\nsix\nseven\n", "CHANGELOG.md": "- first\n", "secret.txt": "old\n", ".gitignore": ".worktrees/\n.agenthub/\n" })) writeFileSync(join(cwd, name), text);
  git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "base"); git(cwd, "remote", "add", "origin", origin); git(cwd, "push", "-q", "origin", "main");
  const record = join(dir, "received.txt"), hook = join(origin, "hooks", "pre-receive");
  writeFileSync(hook, hookText(record)); chmodSync(hook, 0o755);
  const open = () => new TaskWorktrees({
    root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false, pushAllowed: urls => pushAllowed(urls, origin),
  });
  let worktrees = open();
  const path = join(cwd, ".worktrees", `pi-${TASK}`);
  const file = () => worktrees.commitAndPush({ peer: "pi", task: TASK, title: "edit" });
  return {
    dir, cwd, origin, state, path, git, tryGit, file, hook, worktrees,
    restart: () => { worktrees = open(); },
    prepare: (current = () => true) => worktrees.merge({ task: TASK, peer: "pi", action: "prepare", current }),
    undo: (confirm?: string) => worktrees.merge({ task: TASK, peer: "pi", action: "undo", current: () => true, confirm }),
    recorded: (): string => JSON.parse(readFileSync(join(state, "task-worktrees.json"), "utf8"))[`pi-${TASK}`].head,
    received: () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean) : [],
    remoteTip: () => git(origin, "rev-parse", "--verify", `refs/heads/${BRANCH}`),
    /** Two hub commits on the task branch: a shape no rebase can carry past the patch-id comparison. Both sides then edit the top of a.txt apart from CHANGELOG.md. */
    async start(edits: Record<string, string> = {}): Promise<string> {
      expect(worktrees.create({ peer: "pi", task: TASK }).ok).toBe(true);
      writeFileSync(join(path, "CHANGELOG.md"), "- task entry\n- first\n"); expect((await file()).ok).toBe(true);
      writeFileSync(join(path, "a.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven by the task\n");
      for (const [name, text] of Object.entries(edits)) writeFileSync(join(path, name), text);
      const second = await file();
      expect(second.ok).toBe(true);
      return (second as Done).commit;
    },
    /** Main moves: the changelog conflicts with the task branch, a.txt merges cleanly. */
    advanceMain(edits: Record<string, string> = {}, publish = true): string {
      for (const [name, text] of Object.entries({ "CHANGELOG.md": "- main entry\n- first\n", "a.txt": "one by main\ntwo\nthree\nfour\nfive\nsix\nseven\n", ...edits })) writeFileSync(join(cwd, name), text);
      git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "main moves");
      if (publish) git(cwd, "push", "-q", "origin", "main");
      return git(cwd, "rev-parse", "HEAD");
    },
  };
}

function gitThat(dir: string, pattern: string, status: number, output = "") {
  const real = Bun.which("git")!, bin = join(dir, "bin"), before = process.env.PATH;
  mkdirSync(bin); writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in ${pattern}) printf '%s\\n' '${output}'; exit ${status};; esac; done\nexec '${real}' "$@"\n`); chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${before}`;
  cleanup.push(() => { process.env.PATH = before; });
}

class Recorder extends BasePeer {
  received: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() {}
  async deliver(envs: Envelope[]) { this.received.push(...envs); }
}

type Rig = ReturnType<typeof rig>;
const read = (f: Rig, file = "CHANGELOG.md") => readFileSync(join(f.path, file), "utf8");
const resolve = (f: Rig) => writeFileSync(join(f.path, "CHANGELOG.md"), "resolved both\n");
const count = (f: Rig) => Number(f.git(f.path, "rev-list", "--first-parent", "--merges", "--count", "HEAD"));
function parents(f: Rig, first: string, second: string) {
  expect(count(f)).toBe(1);
  expect(f.git(f.path, "show", "-s", "--format=%P", "HEAD")).toBe(first + " " + second);
  expect(f.remoteTip()).toBe(f.recorded());
  expect(f.git(f.path, "status", "--porcelain")).toBe("");
}
function refused(result: {ok: boolean; reason?: string}) {
  expect(result.ok).toBe(false);
  return result.reason ?? "";
}

test("#2698 AC1 AC3 AC5 AC10 prepare once, refuse a marker and outside edits, restart and retry only the push", async () => {
  const f = rig(), first = await f.start(), second = f.advanceMain();
  const preview = await f.prepare();
  expect(preview).toMatchObject({ ok: true, conflicts: ["CHANGELOG.md"] });
  expect(read(f)).toContain("<<<<<<<");
  expect(read(f, "a.txt")).toContain("one by main");
  expect(read(f, "a.txt")).toContain("seven by the task");
  expect(refused(await f.file())).toContain("CHANGELOG.md");
  expect(count(f)).toBe(0);
  f.restart();
  resolve(f);
  const clean = read(f, "a.txt");
  writeFileSync(join(f.path, "a.txt"), "another edit");
  expect(refused(await f.file())).toContain("a.txt");
  expect(read(f, "a.txt")).toBe("another edit");
  expect(read(f)).toBe("resolved both\n");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
  writeFileSync(join(f.path, "a.txt"), clean);
  writeFileSync(f.hook, "#!/bin/sh\nexit 1\n");
  const failed = await f.file();
  expect(failed.ok).toBe(false);
  expect(failed.commit).toBe(f.recorded());
  expect(count(f)).toBe(1);
  expect(f.remoteTip()).toBe(first);
  f.restart();
  expect(refused(await f.prepare())).toContain("push");
  rmSync(f.hook);
  expect(await f.file()).toMatchObject({ok: true, pushed: true, commit: failed.commit});
  parents(f, first, second);
}, 20000);

test("#2698 AC2 file/directory and modify/delete use the names from the one stored merge", async () => {
  const f = rig(), first = await f.start({ guides: "task file\n", "secret.txt": "changed\n" });
  mkdirSync(join(f.cwd, "guides"));
  rmSync(join(f.cwd, "secret.txt"));
  const second = f.advanceMain({ "guides/page": "page\n" });
  const prepared = await f.prepare();
  if (!prepared.ok) throw new Error(prepared.reason);
  const moved = prepared.conflicts.find(name => name.startsWith("guides~"));
  expect(moved).toBeDefined();
  expect(read(f, moved!)).toBe("task file\n");
  expect(prepared.conflicts).toContain("secret.txt");
  rmSync(join(f.path, moved!));
  rmSync(join(f.path, "secret.txt"));
  resolve(f);
  expect((await f.file()).ok).toBe(true);
  expect(read(f, "guides/page")).toBe("page\n");
  parents(f, first, second);
}, 20000);

test("#2698 a clean merge still makes a two-parent commit, even if the result already equals the first tree", async () => {
  const f = rig(), first = await f.start();
  const second = f.advanceMain({ "CHANGELOG.md": read(f), "a.txt": read(f, "a.txt") });
  expect(await f.prepare()).toMatchObject({ok: true, conflicts: []});
  expect((await f.file()).ok).toBe(true);
  parents(f, first, second);
}, 20000);

test("#2698 AC4 stale authority, untracked and changed files or an altered origin leave the worktree alone", async () => {
  let allowed = true;
  const f = rig((urls, origin) => allowed && urls.every(url => url === origin)), first = await f.start();
  f.advanceMain();
  const before = read(f);
  refused(await f.prepare(() => false));
  const extra = join(f.path, "extra");
  writeFileSync(extra, "preserve");
  refused(await f.prepare());
  expect(read(f, "extra")).toBe("preserve");
  rmSync(extra);
  writeFileSync(join(f.path, "a.txt"), "not committed");
  refused(await f.prepare());
  expect(read(f, "a.txt")).toBe("not committed");
  f.git(f.path, "restore", "a.txt");
  allowed = false;
  expect(refused(await f.prepare())).toContain("origin");
  expect(f.recorded()).toBe(first);
  expect(read(f)).toBe(before);
  expect(count(f)).toBe(0);
}, 20000);

for (const status of [0, 1]) test("#2698 AC4 refuses an empty answer or a URL printed with an error, status " + status, async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  gitThat(f.dir, "--push", status, status ? f.origin : "");
  expect(refused(await f.prepare())).toContain("origin");
  expect(read(f)).not.toContain("<<<<<<<");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 AC6 undo requires a current preview and restores only merge edits", async () => {
  const f = rig(), first = await f.start(), before = read(f), original = read(f, "a.txt");
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  const preview = await f.undo();
  if (!preview.ok) throw new Error(preview.reason);
  expect(preview.discard).toContain("CHANGELOG.md");
  expect(preview.discard).toContain("a.txt");
  expect(preview.confirm).toBeTruthy();
  resolve(f);
  refused(await f.undo(preview.confirm));
  expect(read(f)).toBe("resolved both\n");
  const fresh = await f.undo();
  if (!fresh.ok || !fresh.confirm) throw new Error("no preview");
  expect((await f.undo(fresh.confirm)).ok).toBe(true);
  expect(read(f)).toBe(before);
  expect(read(f, "a.txt")).toBe(original);
  expect(f.recorded()).toBe(first);
  expect(f.git(f.path, "status", "--porcelain")).toBe("");
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 AC7 an ignored symlink cannot send checkout writes outside the worktree", async () => {
  const f = rig(), outside = join(f.dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "page"), "keep");
  const first = await f.start({ ".gitignore": ".worktrees/\n.agenthub/\nfolder/\n" });
  symlinkSync(outside, join(f.path, "folder"));
  mkdirSync(join(f.cwd, "folder"));
  f.advanceMain({ "folder/page": "new\n" });
  refused(await f.prepare());
  expect(readFileSync(join(outside, "page"), "utf8")).toBe("keep");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 AC8 a merge made elsewhere is still refused", async () => {
  const f = rig(), first = await f.start(), second = f.advanceMain();
  const moved = f.git(f.path, "commit-tree", first + "^{tree}", "-p", first, "-p", second, "-m", "external");
  f.git(f.path, "update-ref", "refs/heads/" + BRANCH, moved, first);
  refused(await f.file());
  expect(f.recorded()).toBe(first);
  expect(f.remoteTip()).toBe(first);
}, 20000);

test("#2698 AC9 conflicting notices distinguish a pending push, a managed merge and an unmanaged rebase", async () => {
  const head = "a".repeat(40);
  for (const [owner, recorded] of [["pi", head], ["pi", "b".repeat(40)], ["codex", head]] as const) {
    const cwd = mkdtempSync(join(tmpdir(), "ahub-conflict-notice-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
    const gh: SdlcGh = async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: head, state: "OPEN", isDraft: true, mergeable: "CONFLICTING", timelineItems: { nodes: [] }, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
      commits: { nodes: [{ commit: { oid: head, tree: { oid: "c".repeat(40) }, statusCheckRollup: null } }] },
    } } } }) });
    const worktrees = new TaskWorktrees({ root: cwd, stateFile: join(cwd, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false });
    const tasks = new Tasks({ cwd, board, bus, roles: { [owner]: ["implementer"], director: ["conductor"] }, project: "fixture", routing: () => loadRouting(cwd), notify: () => {}, ciWatch: { deadlineMs: 5000, pollMs: 10 },
      sdlc: { config: () => sdlcConfig({ mode: "advise", required_checks: ["check (ubuntu-latest)"] }), gh }, taskWorktree: worktrees });
    cleanup.push(() => { tasks.stopCiWatchers(); bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
    const task = board.propose("user", { title: "conflicting work", class: "implement" });
    board.update(task.id, "user", "accepted", { owner, state: "in_progress", refs: { commit: head }, sdlc: { stage: "build", repo: "o/r", issue: 1, pr: 1, head, localHead: head, localResult: "passed" } });
    if (owner === "pi") writeFileSync(join(cwd, "task-worktrees.json"), JSON.stringify({ [`pi-${task.id}`]: { peer: "pi", task: task.id, path: join(cwd, ".worktrees", `pi-${task.id}`), branch: `task/${task.id}-pi`, base: head, head: recorded } }));
    const peer = new Recorder(owner), director = new Recorder("director"); bus.add(peer); bus.add(director); await peer.start(); await director.start();
    tasks.recordLifecycle(owner, task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
    const told = (who: Recorder) => who.received.filter(env => env.body.startsWith("ci_completed:"));
    expect(await until(() => told(peer).length === 1 && told(director).length === 1)).toBe(true);
    for (const body of [told(peer)[0]!.body, told(director)[0]!.body]) {
      expect(body).toContain("GitHub runs no CI on it");
      if (owner === "codex") { expect(body).toContain("PR #1 conflicts with main; GitHub runs no CI on it; rebase onto main and push once."); continue; }
      expect(body).not.toContain("rebase");
      expect(body).toContain(recorded.slice(0, 12));
      if (recorded === head) expect(body).toContain("hub_task_merge");
      else {
        expect(body).not.toContain("hub_task_merge");
        expect(body).toContain("hub_task_done");
        expect(body).toContain("push");
      }
      expect(body).not.toContain(cwd);
    }
  }
}, 20000);

function mergeScope(f: Rig, first: string, contextPii = () => false) {
  const board = new Board(join(f.state, "hub.db")), bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({ board, bus, cwd: f.cwd, roles: { pi: ["implementer"], director: ["conductor"] }, project: "fixture",
    routing: () => loadRouting(f.cwd), notify: () => {}, taskWorktree: f.worktrees });
  cleanup.push(() => { tasks.stopCiWatchers(); bus.closeJournal(); board.close(); });
  const task = board.propose("user", { title: "prepare", class: "implement" });
  board.update(task.id, "user", "accepted", { owner: "pi", state: "in_progress", refs: { commit: first, branch: BRANCH },
    sdlc: { stage: "build", repo: "o/r", issue: 1, pr: 1, head: first, localHead: first } });
  const scope = { tasks, board, definitionOf: () => undefined, turns: new Map(), contextPii } as unknown as Parameters<typeof taskOpPart1>[0];
  return { scope, task };
}

test("#2698 the connected task tool admits only the current owner and conductor on a public task", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  const { scope, task } = mergeScope(f, first);
  const call = (who: string, action = "prepare", pii = false) =>
    taskOpPart1(scope, who, "hub_task_merge", { id: task.id, action }, true, pii, undefined, false);
  await expect(call("other")).rejects.toThrow();
  await expect(call("pi", "prepare", true)).rejects.toThrow();
  expect(read(f)).not.toContain("<<<<<<<");
  expect(await call("director")).toContain("CHANGELOG.md");
  expect(await call("pi", "undo")).toContain("confirm");
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 ordinary Markdown and source lines in a conflicted file are not generated markers", async () => {
  const f = rig(), first = await f.start({ "CHANGELOG.md": "- task entry\n- first\n===\n> quote\n" });
  const second = f.advanceMain({ "CHANGELOG.md": "- main entry\n- first\n===\n> quote\n" });
  expect((await f.prepare()).ok).toBe(true);
  writeFileSync(join(f.path, "CHANGELOG.md"), "combined\n=======\n===\n> quote\n");
  expect(refused(await f.file())).toContain("CHANGELOG.md");
  writeFileSync(join(f.path, "CHANGELOG.md"), "combined\n===\n> quote\n");
  expect((await f.file()).ok).toBe(true);
  parents(f, first, second);
}, 20000);

test("#2698 undo preserves independent untracked files and refuses to discard an edited clean merge path", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  const automatic = read(f, "a.txt");
  writeFileSync(join(f.path, "a.txt"), "keep this edit\n");
  expect(refused(await f.undo())).toContain("a.txt");
  writeFileSync(join(f.path, "a.txt"), automatic);
  writeFileSync(join(f.path, "mine"), "keep me\n");
  const preview = await f.undo();
  if (!preview.ok || !preview.confirm) throw new Error("no undo preview");
  expect(preview.discard).not.toContain("mine");
  expect((await f.undo(preview.confirm)).ok).toBe(true);
  expect(read(f, "mine")).toBe("keep me\n");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 the preparation cannot be consumed by an isolated check", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  resolve(f);
  refused(await f.worktrees.commitAndPush({ peer: "pi", task: TASK, title: "check", forCheck: true }));
  expect(count(f)).toBe(0);
  expect(f.recorded()).toBe(first);
}, 20000);

test("#2698 a malformed saved merge cannot authorize a checkout after restart", () => {
  const first = "1".repeat(40), second = "2".repeat(40);
  const saved = { first, second, tree: "3".repeat(40), conflicts: ["a b", "a\nb"] };
  expect(validMerge(saved, first, 2)).toBe(true);
  expect(validMerge(saved, second, 2)).toBe(false);
  expect(validMerge(saved, first, 1)).toBe(false);
  for (const conflicts of [["../outside"], ["a/../b"], ["/absolute"], ["a\0b"]])
    expect(validMerge({ ...saved, conflicts }, first, 2)).toBe(false);
  expect(validMerge({ ...saved, landing: "HEAD" }, first, 2)).toBe(false);
});

test("#2698 a repository driver or a missing trusted origin stops the preparation", async () => {
  const f = rig(() => undefined), first = await f.start();
  f.advanceMain();
  f.git(f.cwd, "config", "merge.example.driver", "false");
  expect(refused(await f.prepare())).toContain("driver");
  f.git(f.cwd, "config", "--unset", "merge.example.driver");
  expect(refused(await f.prepare())).toContain("origin");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 staged-only work blocks preparation without consuming the index", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  const original = read(f);
  writeFileSync(join(f.path, "CHANGELOG.md"), "only staged\n");
  f.git(f.path, "add", "CHANGELOG.md");
  writeFileSync(join(f.path, "CHANGELOG.md"), original);
  expect(refused(await f.prepare())).toContain("staged");
  expect(f.git(f.path, "show", ":CHANGELOG.md")).toBe("only staged");
  expect(read(f)).toBe(original);
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 review: a rename/rename conflict lists the absent original as well as both destinations", async () => {
  const f = rig();
  await f.start();
  rmSync(join(f.path, "secret.txt"));
  writeFileSync(join(f.path, "task-name"), "old\n");
  expect((await f.file()).ok).toBe(true);
  const first = f.recorded();
  rmSync(join(f.cwd, "secret.txt"));
  const second = f.advanceMain({ "main-name": "old\n" });
  const result = await f.prepare();
  if (!result.ok) throw new Error(result.reason);
  for (const name of ["secret.txt", "main-name", "task-name"]) expect(result.conflicts).toContain(name);
  expect(existsSync(join(f.path, "secret.txt"))).toBe(false);
  rmSync(join(f.path, "main-name"));
  resolve(f);
  expect(await f.file()).toMatchObject({ ok: true, pushed: true });
  expect(read(f, "task-name")).toBe("old\n");
  parents(f, first, second);
}, 20000);

test("#2698 review: undo can remove a symlink introduced by the merge without writing through it", async () => {
  const f = rig(), first = await f.start();
  const outside = join(f.dir, "outside");
  writeFileSync(outside, "keep\n");
  symlinkSync(outside, join(f.cwd, "incoming-link"));
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  const link = join(f.path, "incoming-link");
  expect(readlinkSync(link)).toBe(outside);
  const preview = await f.undo();
  if (!preview.ok || !preview.confirm) throw new Error(JSON.stringify(preview));
  expect(preview.discard).toContain("incoming-link");
  expect(readlinkSync(link)).toBe(outside);
  expect((await f.undo(preview.confirm)).ok).toBe(true);
  expect(readFileSync(outside, "utf8")).toBe("keep\n");
  expect(existsSync(link)).toBe(false);
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 review: an existing seven-equals underline can stay, but an additional separator cannot", async () => {
  const f = rig(), suffix = "\n- first\nHeading\n=======\n";
  const first = await f.start({ "CHANGELOG.md": "- task entry" + suffix });
  const second = f.advanceMain({ "CHANGELOG.md": "- main entry" + suffix });
  expect((await f.prepare()).ok).toBe(true);
  expect(read(f).split("\n").filter(line => line === "=======")).toHaveLength(2);
  writeFileSync(join(f.path, "CHANGELOG.md"), "combined\n=======" + suffix);
  expect(refused(await f.file())).toContain("CHANGELOG.md");
  writeFileSync(join(f.path, "CHANGELOG.md"), "combined" + suffix);
  expect(await f.file()).toMatchObject({ ok: true });
  parents(f, first, second);
}, 20000);

test("#2698 review: the clean worktree can be removed immediately after undo without git status", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  const preview = await f.undo();
  if (!preview.ok || !preview.confirm) throw new Error(JSON.stringify(preview));
  expect((await f.undo(preview.confirm)).ok).toBe(true);
  expect(f.worktrees.remove({ task: TASK, peer: "pi" })).toMatchObject({ removed: true, branchDeleted: false });
  expect(f.git(f.cwd, "rev-parse", BRANCH)).toBe(first);
}, 20000);

test("#2698 review: preparation keeps an ignored file at an incoming path and leaves no preparation", async () => {
  const f = rig(), first = await f.start({ ".gitignore": ".worktrees/\n.agenthub/\nprivate.txt\n" });
  writeFileSync(join(f.path, "private.txt"), "keep me");
  const original = read(f);
  f.advanceMain({ "private.txt": "incoming\n" });
  refused(await f.prepare());
  expect(read(f, "private.txt")).toBe("keep me");
  expect(read(f)).toBe(original);
  expect(f.recorded()).toBe(first);
  expect(refused(await f.undo())).toContain("no prepared merge");
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 review: ordinary filing and preparation accept multiple URLs only for the same trusted origin", async () => {
  const f = rig((urls, origin) => urls.length > 0 && urls.every(url => url === origin));
  f.git(f.cwd, "config", "--add", "remote.origin.url", f.origin);
  const first = await f.start();
  expect(f.remoteTip()).toBe(first);
  const second = f.advanceMain();
  f.git(f.cwd, "config", "--add", "remote.origin.url", join(f.dir, "other.git"));
  expect(refused(await f.prepare())).toContain("origin");
  f.git(f.cwd, "config", "--unset-all", "remote.origin.url", "other.git");
  expect((await f.prepare()).ok).toBe(true);
  resolve(f);
  expect((await f.file()).ok).toBe(true);
  parents(f, first, second);
}, 20000);

for (const directory of [false, true]) test("#2698 replacement: undo restores a " + (directory ? "directory" : "file") + " replaced by a link", async () => {
  const f = rig(), name = directory ? "guides" : "secret.txt", leaf = directory ? "guides/keep" : name;
  const outside = join(f.dir, "target"), target = directory ? join(outside, "keep") : outside;
  if (directory) {
    mkdirSync(outside);
    mkdirSync(join(f.cwd, name));
    writeFileSync(join(f.cwd, leaf), "old\n");
    f.git(f.cwd, "add", name);
    f.git(f.cwd, "commit", "-qm", "original directory");
    f.git(f.cwd, "push", "-q", "origin", "main");
  }
  writeFileSync(target, "outside\n");
  const first = await f.start();
  expect(read(f, leaf)).toBe("old\n");
  rmSync(join(f.cwd, name), { recursive: true });
  symlinkSync(outside, join(f.cwd, name));
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  const link = join(f.path, name);
  expect(readlinkSync(link)).toBe(outside);
  f.restart();
  const preview = await f.undo();
  if (!preview.ok || !preview.confirm) throw new Error(JSON.stringify(preview));
  expect(preview.discard).toContain(name);
  expect(preview.discard).toContain(leaf);
  expect(readlinkSync(link)).toBe(outside);
  const other = join(f.dir, "other");
  rmSync(link);
  symlinkSync(other, link);
  refused(await f.undo(preview.confirm));
  expect(readlinkSync(link)).toBe(other);
  expect(existsSync(other)).toBe(false);
  rmSync(link);
  symlinkSync(outside, link);
  expect(await f.undo(preview.confirm)).toMatchObject({ ok: true });
  expect(read(f, leaf)).toBe("old\n");
  expect(readFileSync(target, "utf8")).toBe("outside\n");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
  expect(f.git(f.path, "status", "--porcelain")).toBe("");
}, 20000);

test("#2698 replacement: an ignored file at an incoming parent survives preparation", async () => {
  const f = rig(), first = await f.start({ ".gitignore": ".worktrees/\n.agenthub/\nbuild\n" });
  writeFileSync(join(f.path, "build"), "local\n");
  const original = read(f);
  mkdirSync(join(f.cwd, "build"));
  f.advanceMain({ "build/page": "from upstream\n" });
  const refusedPrepare = await f.prepare();
  expect(read(f, "build")).toBe("local\n");
  expect(refused(refusedPrepare)).toContain("build");
  expect(read(f)).toBe(original);
  expect(refused(await f.undo())).toContain("no prepared merge");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 replacement: give the path and the protecting rule before checkout", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain({ ".env.example": "fixture\n" });
  const message = refused(await f.prepare());
  expect(message).toContain(".env.example");
  expect(message).toContain("denylist");
  expect(existsSync(join(f.path, ".env.example"))).toBe(false);
  expect(f.recorded()).toBe(first);
}, 20000);

test("#2698 replacement: undo and filing identify the original tree for the person to restore an automatic edit", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  const auto = read(f, "a.txt");
  writeFileSync(join(f.path, "a.txt"), "edit to keep\n");
  const undo = refused(await f.undo()), filing = refused(await f.file());
  const tree = /git restore --source=([a-f0-9]{40})/.exec(undo)?.[1];
  expect(tree).toBeDefined();
  for (const text of [undo, filing]) {
    expect(text).toContain("a.txt");
    expect(text).toContain("person");
    expect(text).toContain("git restore --source=" + tree);
  }
  expect(read(f, "a.txt")).toBe("edit to keep\n");
  f.git(f.path, "restore", "--source=" + tree, "--worktree", "--", "a.txt");
  expect(read(f, "a.txt")).toBe(auto);
  const preview = await f.undo();
  if (!preview.ok || !preview.confirm) throw new Error(JSON.stringify(preview));
  expect((await f.undo(preview.confirm)).ok).toBe(true);
  expect(f.recorded()).toBe(first);
}, 20000);

for (const change of ["regular file", "different target"]) test("#2698 replacement: prepare leaves an existing link alone when main supplies a " + change, async () => {
  const f = rig(), outside = join(f.dir, "outside"), source = join(f.cwd, "shortcut");
  writeFileSync(outside, "keep\n");
  symlinkSync(outside, source);
  f.git(f.cwd, "add", "shortcut");
  f.git(f.cwd, "commit", "-qm", "original link");
  f.git(f.cwd, "push", "-q", "origin", "main");
  const first = await f.start(), before = read(f);
  rmSync(source);
  if (change === "regular file") writeFileSync(source, "replacement\n");
  else symlinkSync("a.txt", source);
  f.advanceMain();
  expect(refused(await f.prepare())).toContain("shortcut");
  expect(refused(await f.undo())).toContain("no prepared merge");
  expect(readlinkSync(join(f.path, "shortcut"))).toBe(outside);
  expect(readFileSync(outside, "utf8")).toBe("keep\n");
  expect(read(f)).toBe(before);
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

test("#2698 replacement: undo never removes a link created by the owner on a conflict", async () => {
  const f = rig(), first = await f.start(), outside = join(f.dir, "outside"), link = join(f.path, "CHANGELOG.md");
  writeFileSync(outside, "keep\n");
  f.advanceMain();
  expect((await f.prepare()).ok).toBe(true);
  rmSync(link);
  symlinkSync(outside, link);
  expect(refused(await f.undo())).toContain("CHANGELOG.md");
  expect(readlinkSync(link)).toBe(outside);
  expect(readFileSync(outside, "utf8")).toBe("keep\n");
  expect(f.recorded()).toBe(first);
  expect(count(f)).toBe(0);
}, 20000);

function piMerge(f: Rig, first: string, contextPii?: () => boolean) {
  const { scope, task } = mergeScope(f, first, contextPii), file = join(f.state, "pi.db");
  let ledger = new PiToolReceipts(file);
  return {
    call(id: string, action = "prepare", confirm?: string) {
      const args = { id: task.id, action, ...(confirm ? { confirm } : {}) };
      return ledger.execute("session", id, "hub_task_merge", args,
        () => taskOpPart1(scope, "pi", "hub_task_merge", args, true, false, undefined, false));
    },
    get pending() { return ledger.unsettledCount; },
    async restart() { await ledger.close(); ledger = new PiToolReceipts(file); },
    close() { return ledger.close(); },
  };
}

test("#2698 receipt: Pi receives the guard and next step, and a replay after restart does not prepare", async () => {
  const f = rig(), first = await f.start(), pi = piMerge(f, first);
  try {
    f.advanceMain();
    const extra = join(f.path, "work");
    writeFileSync(extra, "not filed\n");
    const message = await pi.call("dirty");
    expect(message).toContain("uncommitted work");
    expect(message).toContain("hub_task_done");
    expect(pi.pending).toBe(0);
    expect(read(f, "work")).toBe("not filed\n");
    rmSync(extra);
    await pi.restart();
    expect(await pi.call("dirty")).toBe(message);
    expect(read(f)).not.toContain("<<<<<<<");
    expect(await pi.call("new")).toContain("CHANGELOG.md");
    const preview = JSON.parse(await pi.call("preview", "undo"));
    resolve(f);
    expect(await pi.call("stale", "undo", preview.confirm)).toContain("Preview undo again");
    expect(read(f)).toBe("resolved both\n");
    expect(pi.pending).toBe(0);
    expect(f.recorded()).toBe(first);
  } finally { await pi.close(); }
}, 20000);

test("#2698 receipt: a configuration refusal never returns the configured value to Pi", async () => {
  const f = rig(), first = await f.start(), pi = piMerge(f, first);
  try {
    f.advanceMain();
    f.git(f.cwd, "config", "filter.fixture.clean", "private-fixture-value");
    const refusal = await pi.call("config");
    expect(refusal).toContain("configuration");
    expect(refusal).toContain("person");
    expect(refusal).not.toContain("private-fixture-value");
    expect(pi.pending).toBe(0);
    expect(read(f)).not.toContain("<<<<<<<");
  } finally { await pi.close(); }
}, 20000);

for (const step of ["checkout", "index refresh"]) test("#2698 receipt: a failed " + step + " after the first save stays uncertain", async () => {
  const f = rig(), first = await f.start(), pi = piMerge(f, first);
  try {
    f.advanceMain();
    let confirm: string | undefined;
    if (step === "index refresh") {
      expect(await pi.call("merge")).toContain("CHANGELOG.md");
      confirm = JSON.parse(await pi.call("preview", "undo")).confirm;
    }
    gitThat(f.dir, confirm ? "update-index" : "--no-sparse-checkout", 1);
    const call = () => pi.call("pending", confirm ? "undo" : "prepare", confirm);
    expect(await call()).toContain("tool outcome is uncertain");
    expect(pi.pending).toBe(1);
    await pi.restart();
    expect(await call()).toContain("previous tool outcome is uncertain");
    expect(pi.pending).toBe(1);
    expect(f.recorded()).toBe(first);
    expect(count(f)).toBe(0);
  } finally { await pi.close(); }
}, 20000);

test("#2698 receipt: list the ignored file blocking an incoming path beyond the first twelve", async () => {
  const f = rig(), first = await f.start({ ".gitignore": ".worktrees/\n.agenthub/\nz-local\n" });
  writeFileSync(join(f.path, "z-local"), "local\n");
  const edits = Object.fromEntries(Array.from({ length: 15 }, (_, i) => ["incoming-" + i, "new\n"]));
  f.advanceMain({ ...edits, "z-local": "main\n" });
  const message = refused(await f.prepare());
  expect(message).toContain("z-local");
  expect(message).not.toContain("incoming-");
  expect(read(f, "z-local")).toBe("local\n");
  expect(f.recorded()).toBe(first);
}, 20000);

test("#2698 receipt: a tracked link changed upstream needs a person and a fresh base", async () => {
  const f = rig(), source = join(f.cwd, "shortcut");
  symlinkSync("a.txt", source);
  f.git(f.cwd, "add", "shortcut");
  f.git(f.cwd, "commit", "-qm", "original link");
  f.git(f.cwd, "push", "-q", "origin", "main");
  const first = await f.start();
  rmSync(source);
  f.advanceMain();
  const message = refused(await f.prepare());
  expect(message).toContain("shortcut");
  expect(message).toContain("person");
  expect(message).toContain("default branch");
  expect(readlinkSync(join(f.path, "shortcut"))).toBe("a.txt");
  expect(f.recorded()).toBe(first);
}, 20000);

test("#2698 receipt: identify the default branch as the cause of an oversized incoming merge", async () => {
  const f = rig(), first = await f.start();
  f.advanceMain(Object.fromEntries(Array.from({ length: 513 }, (_, i) => ["incoming-" + i, "new\n"])));
  const message = refused(await f.prepare());
  expect(message).toContain("512");
  expect(message).toContain("default branch");
  expect(message).toContain("conductor");
  expect(message).not.toContain("Split");
  expect(existsSync(join(f.path, "incoming-0"))).toBe(false);
  expect(f.recorded()).toBe(first);
}, 20000);

test("#2698 receipt: a newly private turn withholds the reason of a proven pre-checkout refusal", async () => {
  let preparing = false, hidden = false;
  const f = rig((urls, origin) => {
    if (preparing) { hidden = true; return false; }
    return urls.every(url => url === origin);
  });
  const first = await f.start(), pi = piMerge(f, first, () => hidden);
  try {
    f.advanceMain();
    preparing = true;
    const result = await pi.call("changed");
    expect(hidden).toBe(true);
    expect(result).toContain("task changed during hub_task_merge");
    expect(result).not.toContain("origin");
    expect(pi.pending).toBe(0);
    expect(read(f)).not.toContain("<<<<<<<");
    expect(f.recorded()).toBe(first);
  } finally { await pi.close(); }
}, 20000);
