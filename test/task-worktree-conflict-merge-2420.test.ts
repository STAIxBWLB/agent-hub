import { afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { TaskWorktrees, type TaskWorktreeCommit } from "../src/hub/task-worktree.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

// #2420: a hub-managed branch that conflicts with main may move to one merge commit: first parent the head the hub recorded, second parent on origin's
// default branch, and nothing changed beyond the files git's own merge of those two reports as conflicted. Every other move is refused as before.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const hookText = (record: string) => `#!/bin/sh
while read old new ref; do printf '%s %s\\n' "$new" "$ref" >> '${record}'; done
exit 0
`;
const TASK = 2420, BRANCH = `task/${TASK}-pi`;
type Done = Extract<TaskWorktreeCommit, { ok: true }>;
type Failed = Extract<TaskWorktreeCommit, { ok: false }>;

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
  const worktrees = new TaskWorktrees({
    root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false, pushAllowed: urls => pushAllowed(urls, origin),
  });
  const path = join(cwd, ".worktrees", `pi-${TASK}`);
  const file = () => worktrees.commitAndPush({ peer: "pi", task: TASK, title: "edit" });
  return {
    dir, cwd, origin, state, path, git, tryGit, file,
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
    /** A merge git makes without a conflict: main moved in a.txt only. */
    async clean(extra?: string): Promise<{ recorded: string; moved: string }> {
      const recorded = await this.start(); this.advanceMain({ "CHANGELOG.md": "- first\n" });
      git(path, "merge", "-q", "--no-ff", "--no-commit", "main");
      if (extra) writeFileSync(join(path, extra), "in neither parent\n");
      git(path, "add", "-A"); git(path, "commit", "-qm", "merge main");
      return { recorded, moved: git(path, "rev-parse", "HEAD") };
    },
    /** The merge a person makes in the task worktree; `resolve` writes the files of the result. */
    merge(resolve: Record<string, string> = {}): string {
      expect(tryGit(path, "merge", "--no-commit", "--no-ff", "main").status).toBe(1);
      for (const [name, text] of Object.entries({ "CHANGELOG.md": "- main entry\n- task entry\n- first\n", ...resolve })) writeFileSync(join(path, name), text);
      git(path, "add", "-A"); git(path, "commit", "-qm", "merge main");
      return git(path, "rev-parse", "HEAD");
    },
  };
}
const refusal = (result: TaskWorktreeCommit, moved: string): string => {
  expect(result.ok).toBe(false);
  const failed = result as Failed;
  expect(failed.commit).toBeUndefined(); // refused before any commit
  expect(failed.reason).toContain(moved.slice(0, 12));
  return failed.reason;
};

test("a merge of main that changes only the conflicted file is accepted for a branch with several hub commits, and the merge commit itself is published", async () => {
  const f = rig();
  const recorded = await f.start(); f.advanceMain();
  const moved = f.merge();
  expect(f.git(f.cwd, "rev-parse", `${moved}^1`)).toBe(recorded);
  const first = await f.file();
  expect(first).toMatchObject({ ok: true, commit: moved, pushed: true });
  expect(f.remoteTip()).toBe(moved);
  // The merge is the recorded head now: a repeat finds it on origin, and later work is an ordinary hub commit on top of it.
  const pushes = f.received().length, again = await f.file();
  expect(again).toMatchObject({ ok: true, commit: moved, pushed: true });
  expect((again as Done).note).toContain("origin already had the commit");
  expect(f.received().length).toBe(pushes);
  writeFileSync(join(f.path, "a.txt"), "after the merge\n");
  const next = await f.file();
  expect(next.ok).toBe(true);
  expect(f.git(f.cwd, "rev-parse", `${(next as Done).commit}^`)).toBe(moved);
  expect(readdirSync(f.state)).toEqual(["task-worktrees.json"]); // the private index and the scratch repository are gone
});

test("a merge already pushed by the person is accepted without a second push", async () => {
  const f = rig();
  await f.start(); f.advanceMain();
  const moved = f.merge(); f.git(f.path, "push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
  const pushes = f.received().length;
  expect(await f.file()).toMatchObject({ ok: true, commit: moved, pushed: true });
  expect(f.received().length).toBe(pushes);
});

test("a clean merge of main is accepted as git made it, and refused with one more edit", async () => {
  const f = rig(), { recorded, moved } = await f.clean();
  expect(f.git(f.cwd, "rev-parse", `${moved}^1`)).toBe(recorded);
  expect(await f.file()).toMatchObject({ ok: true, commit: moved, pushed: true });
  expect(f.remoteTip()).toBe(moved);
  const g = rig(), edited = await g.clean("a.txt"), pushes = g.received().length, reason = refusal(await g.file(), edited.moved);
  expect(reason).toContain("did not conflict"); expect(reason).toContain("a.txt");
  expect(g.received().length).toBe(pushes);
});

/** The hub's git answers `status` (after `output`) whenever an argument matches `pattern`; every other call is the real one. */
function gitThat(dir: string, pattern: string, status: number, output = "") {
  const real = Bun.which("git")!, bin = join(dir, "bin"), before = process.env.PATH;
  mkdirSync(bin); writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in ${pattern}) printf '%s\\n' '${output}'; exit ${status};; esac; done\nexec '${real}' "$@"\n`); chmodSync(join(bin, "git"), 0o755);
  process.env.PATH = `${bin}:${before}`;
  cleanup.push(() => { process.env.PATH = before; });
}

// 2.41 and 2.42 know the option but crash in the merge, so the version is read before it.
for (const answer of ["git version 2.42.4", "git version 2.9.5", "nothing a version can be read from"]) test(`a git that answers "${answer}" refuses the merge and asks for an upgrade`, async () => {
  const f = rig();
  const recorded = await f.start(); f.advanceMain();
  const moved = f.merge(); gitThat(f.dir, "version", 0, answer);
  const reason = refusal(await f.file(), moved);
  expect(reason).toContain("git 2.43 or newer"); expect(reason).not.toContain("redone");
  expect(f.recorded()).toBe(recorded);
});

for (const [what, pattern] of [["the scratch repository cannot be made", "init"], ["the parents cannot be read", "rev-list"], ["the object directory cannot be found", "--git-common-dir"]] as const) test(`${what}: the refusal says so and never takes the commit for a plain move`, async () => {
  const f = rig();
  const recorded = await f.start(); f.advanceMain();
  const moved = f.merge();
  gitThat(f.dir, pattern, 1, `${moved} ${recorded}`); // output from a failed command is not an answer
  const reason = refusal(await f.file(), moved);
  expect(reason).toContain("could not read that commit's parents"); expect(reason).toContain("Call hub_task_done again");
  expect(reason).not.toContain("patch"); expect(reason).not.toContain("Decline");
  expect(f.recorded()).toBe(recorded);
});

test("a merge that resolves more files than one hub commit may carry names the count and the limit", async () => {
  const f = rig(), files = (from: number, to: number, text: string) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`many-${from + i}.txt`, text]));
  await f.start(files(0, 300, "task\n"));
  for (const [name, text] of Object.entries(files(300, 513, "task\n"))) writeFileSync(join(f.path, name), text);
  expect((await f.file()).ok).toBe(true);
  f.advanceMain({ "CHANGELOG.md": "- first\n", ...files(0, 513, "main\n") });
  const moved = f.merge({ "CHANGELOG.md": "- task entry\n- first\n", ...files(0, 513, "both\n") }), reason = refusal(await f.file(), moved);
  expect(reason).toContain("513"); expect(reason).toContain("512"); expect(reason).toContain("Split the work");
  expect(reason).not.toContain("redone");
});

test("a binary conflict kept at the task's side counts toward the limit", async () => {
  const f = rig(), files = (from: number, to: number, text: string) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`many-${from + i}.txt`, text]));
  await f.start(files(0, 300, "task\n"));
  for (const [name, text] of Object.entries({ ...files(300, 512, "task\n"), "b.bin": "\0task" })) writeFileSync(join(f.path, name), text);
  expect((await f.file()).ok).toBe(true);
  f.advanceMain({ "CHANGELOG.md": "- first\n", ...files(0, 512, "main\n"), "b.bin": "\0main" });
  const moved = f.merge({ "CHANGELOG.md": "- task entry\n- first\n", ...files(0, 512, "both\n"), "b.bin": "\0task" });
  expect(refusal(await f.file(), moved)).toContain("513 conflicted files");
});

for (const [what, file] of [["edits a file git merged cleanly", "a.txt"], ["adds a file", "added.txt"]] as const) test(`a merge that also ${what} is refused and names it`, async () => {
  const f = rig();
  await f.start(); f.advanceMain();
  const moved = f.merge({ [file]: "in neither parent\n" }), pushes = f.received().length, reason = refusal(await f.file(), moved);
  expect(reason).toContain("did not conflict"); expect(reason).toContain(file);
  expect(f.received().length).toBe(pushes);
});

test("a second parent that is not on origin's default branch is refused", async () => {
  const f = rig();
  await f.start(); f.advanceMain({}, false);
  const moved = f.merge(), reason = refusal(await f.file(), moved);
  expect(reason).toContain("second parent"); expect(reason).toContain("default branch");
});

test("a merge filed while origin is another repository is not recorded, so a corrected URL cannot publish it", async () => {
  const f = rig((urls, origin) => urls.every(url => url === origin)), fork = join(f.dir, "fork.git");
  const recorded = await f.start(), before = f.remoteTip();
  f.git(f.dir, "clone", "-q", "--bare", f.origin, fork); f.git(f.cwd, "remote", "set-url", "origin", fork);
  f.advanceMain(); // published on the fork's default branch only
  const moved = f.merge(), refused = refusal(await f.file(), moved);
  expect(refused).toContain("check the origin URL"); expect(f.recorded()).toBe(recorded);
  f.git(f.cwd, "remote", "set-url", "origin", f.origin);
  expect(refusal(await f.file(), moved)).toContain("not on origin's default branch");
  expect(f.recorded()).toBe(recorded); expect(f.remoteTip()).toBe(before);
});

test("a merge is refused when the hub knows no GitHub repository for the project", async () => {
  const f = rig(() => undefined);
  const recorded = await f.start(); f.advanceMain();
  const moved = f.merge();
  expect(refusal(await f.file(), moved)).toContain("origin could not be confirmed");
  expect(f.recorded()).toBe(recorded);
});

for (const [what, pattern] of [["origin does not answer", "ls-remote"], ["the history cannot be compared", "--is-ancestor"]] as const) test(`${what}: the refusal asks for a retry, not another merge`, async () => {
  const f = rig();
  await f.start(); f.advanceMain();
  const moved = f.merge(); gitThat(f.dir, pattern, 128);
  const reason = refusal(await f.file(), moved);
  expect(reason.toLowerCase()).toContain("call hub_task_done again"); expect(reason).not.toContain("redone");
});

test("a first parent other than the recorded head stays refused by the earlier rule", async () => {
  const f = rig();
  await f.start(); f.advanceMain();
  writeFileSync(join(f.path, "below.txt"), "not validated\n"); f.git(f.path, "add", "-A"); f.git(f.path, "commit", "-qm", "below the merge");
  expect(refusal(await f.file(), f.git(f.path, "rev-parse", "HEAD"))).toContain("patch-id");
  const onTop = f.merge();
  expect(refusal(await f.file(), onTop)).toContain("patch-id");
});

test("a third parent stays refused by the earlier rule", async () => {
  const g = rig();
  const recorded = await g.start(), main = g.advanceMain(), merged = g.merge();
  const octopus = g.git(g.cwd, "commit-tree", `${merged}^{tree}`, "-p", recorded, "-p", main, "-p", `${main}^`, "-m", "three parents");
  g.git(g.path, "reset", "-q", "--hard", octopus);
  expect(refusal(await g.file(), octopus)).toContain("patch-id");
});

// Git's own merge already holds the task's side of a binary conflict, so keeping that side changes nothing against it.
for (const [what, task, main, resolved] of [["resolved", "task\n", "main\n", "resolved\n"], ["kept at the task's binary side", "\0task", "\0main", "\0task"]] as const) test(`a conflict ${what} in a path the hub would not commit is refused`, async () => {
  // The path was allowed when the hub committed the task's side of it, and is denied when the merge is filed.
  const g = rig();
  await g.start({ "secret.txt": task }); g.advanceMain({ "secret.txt": main });
  const moved = g.merge({ "secret.txt": resolved });
  const strict = new TaskWorktrees({ root: g.cwd, stateFile: join(g.state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => ["secret.txt"], protectInstructions: () => false, pushAllowed: () => true });
  const reason = refusal(await strict.commitAndPush({ peer: "pi", task: TASK, title: "edit" }), moved);
  expect(reason).toContain("1 path the hub will not commit (secret.txt)"); expect(reason).toContain("reassign the task"); expect(reason).not.toContain("redone");
});

// `merge=binary` turns every file both sides changed into a conflict, which would let the merge rewrite a.txt.
for (const place of ["worktree", "branch", "info"] as const) test(`attributes cannot widen the list of conflicted files: ${{ worktree: "uncommitted", branch: "committed by the task", info: "in the repository's info directory" }[place]}`, async () => {
  const wide = "* merge=binary\n";
  const f = rig();
  await f.start(place === "branch" ? { ".gitattributes": wide } : {}); f.advanceMain();
  const moved = f.merge({ "a.txt": "rewritten\n" });
  if (place === "worktree") writeFileSync(join(f.path, ".gitattributes"), wide);
  if (place === "info") { mkdirSync(join(f.cwd, ".git", "info"), { recursive: true }); appendFileSync(join(f.cwd, ".git", "info", "attributes"), wide); }
  expect(refusal(await f.file(), moved)).toContain("did not conflict");
});

test("main's own published attributes count: a file main marks unmergeable is a conflict", async () => {
  const f = rig();
  await f.start(); f.advanceMain({ ".gitattributes": "a.txt -merge\n" });
  const moved = f.merge({ "a.txt": "resolved by hand\n" });
  expect(await f.file()).toMatchObject({ ok: true, commit: moved });
});

test("a merge driver in the repository's configuration is never run", async () => {
  const f = rig();
  const ran = join(f.dir, "ran");
  await f.start(); f.advanceMain({ ".gitattributes": "a.txt merge=planted\n" });
  const moved = f.merge();
  f.git(f.cwd, "config", "merge.planted.driver", `touch '${ran}'; true`);
  expect(await f.file()).toMatchObject({ ok: true, commit: moved });
  expect(existsSync(ran)).toBe(false);
});

class Recorder extends BasePeer {
  received: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() {}
  async deliver(envs: Envelope[]) { this.received.push(...envs); }
}

test("the conflict notice tells a managed owner about the merge the hub accepts, and keeps the rebase advice for everyone else", async () => {
  const head = "a".repeat(40);
  for (const owner of ["pi", "codex"]) {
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
    if (owner === "pi") writeFileSync(join(cwd, "task-worktrees.json"), JSON.stringify({ [`pi-${task.id}`]: { peer: "pi", task: task.id, path: join(cwd, ".worktrees", `pi-${task.id}`), branch: `task/${task.id}-pi`, base: head, head } }));
    const peer = new Recorder(owner), director = new Recorder("director"); bus.add(peer); bus.add(director); await peer.start(); await director.start();
    tasks.recordLifecycle(owner, task.id, { stage: "test", repo: "o/r", pr: 1, localHead: head });
    const told = (who: Recorder) => who.received.filter(env => env.body.startsWith("ci_completed:"));
    expect(await until(() => told(peer).length === 1 && told(director).length === 1)).toBe(true);
    for (const body of [told(peer)[0]!.body, told(director)[0]!.body]) {
      expect(body).toContain("GitHub runs no CI on it");
      if (owner === "codex") { expect(body).toContain("PR #1 conflicts with main; GitHub runs no CI on it; rebase onto main and push once."); continue; }
      expect(body).not.toContain("main"); expect(body).not.toContain("rebase"); // the default branch may have another name
      expect(body).toContain("origin's default branch"); expect(body).toContain("local worktree");
      expect(body).toContain("merge commit"); expect(body).toContain(head.slice(0, 12)); expect(body).toContain("conductor"); expect(body).toContain("hub_task_done");
      expect(body).not.toContain(cwd); // ids and fixed words only, never a path
    }
  }
});
