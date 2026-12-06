import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { TaskWorktrees, taskWorktreeBranch } from "../src/hub/task-worktree.ts";

// #2002 S1, the 1380 sequence: the hub committed and pushed Pi's worktree inside hub_task_done and a later step of that call failed, so the
// board stayed in_progress. A re-filed hub_task_done found nothing new to stage and pushed again, failing the same way. Once origin has the
// hub's own commit, a re-file completes and names that head as published (#1409 finding 1 keeps "this head is published" separate from
// "this call pushed", and finding 3 rechecks the branch on that cached path).

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "ahub-refile-2002-")); cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const dir = realPath(base), root = join(dir, "project"), bare = join(dir, "origin.git"), state = join(dir, "state");
  mkdirSync(root); mkdirSync(state);
  const git = (cwd: string, ...args: string[]): string => {
    const run = hubGitSync(["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "core.excludesFile", "/dev/null");
  writeFileSync(join(root, "a.txt"), "a\n"); writeFileSync(join(root, ".gitignore"), ".worktrees/\n");
  git(root, "add", "-A"); git(root, "commit", "-qm", "base");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "remote", "add", "origin", bare); git(root, "push", "-q", "origin", "main"); git(root, "remote", "set-head", "origin", "main");
  const stateFile = join(state, "task-worktrees.json"), lines: string[] = [];
  let pushable = true;
  const make = () => new TaskWorktrees({ root, stateFile, applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false, log: line => lines.push(line), pushAllowed: urls => pushable && urls.length > 0 });
  return { dir, root, bare, stateFile, git, lines, worktrees: make(), again: make, base: git(root, "rev-parse", "HEAD"), block: () => { pushable = false; } };
}

test("#2002 S1 a re-filed done completes once origin has the hub's commit, and names that head as published", async () => {
  const f = fixture();
  const made = f.worktrees.create({ peer: "pi", task: 1380 });
  if (!made.ok) throw new Error(made.reason);
  writeFileSync(join(made.path, "feature.txt"), "work\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  if (!first.ok) throw new Error(first.reason);
  expect(first.pushed).toBe(true);
  expect(first.published).toBe(first.commit); // origin has it, so the PR step still runs on a later call
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(first.commit);

  // The 1380 shape: the commit and the push landed, and the step after them threw, so the same call comes again with nothing new staged.
  const retry = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  if (!retry.ok) throw new Error(retry.reason);
  expect(retry.commit).toBe(first.commit);
  expect(retry.pushed).toBe(false); // this call did not push…
  expect(retry.published).toBe(first.commit); // …and the head is still published, so PR reconciliation is not skipped (#1409 finding 1)
  expect(retry.note).toContain(`${first.commit.slice(0, 12)} on ${taskWorktreeBranch("pi", 1380)} was already pushed`);
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(first.commit);

  // The marker is durable: a restarted hub reads it from the record file and still completes the re-file.
  const reopened = f.again();
  expect(await reopened.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" })).toMatchObject({ ok: true, commit: first.commit, pushed: false, published: first.commit });

  // New work after the hub's commit is a normal commit, and it is pushed: the marker never suppresses a real push.
  writeFileSync(join(made.path, "feature.txt"), "work, revised\n");
  const second = await reopened.commitAndPush({ peer: "pi", task: 1380, title: "fix: revise (Refs #2002)" });
  if (!second.ok) throw new Error(second.reason);
  expect(second.pushed).toBe(true);
  expect(second.commit).not.toBe(first.commit);
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(second.commit);
});

test("#1409 finding 3 the cached path rechecks the branch after its awaited git work, so a ref moved meanwhile never reads as the hub's head", async () => {
  const f = fixture();
  const made = f.worktrees.create({ peer: "pi", task: 1380 });
  if (!made.ok) throw new Error(made.reason);
  writeFileSync(join(made.path, "feature.txt"), "work\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  if (!first.ok) throw new Error(first.reason);
  // A peer moves the task branch while the hub's own git add is running: the ref now points at a commit the hub never read.
  const branch = taskWorktreeBranch("pi", 1380), moved = f.base;
  let calls = 0;
  const racing = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)", current: () => { calls += 1; if (calls === 2) f.git(f.root, "update-ref", `refs/heads/${branch}`, moved); return true; } });
  expect(racing.ok).toBe(false);
  if (racing.ok) throw new Error("unreachable");
  expect(racing.reason).toContain("moved after the hub read it");
  expect(racing.reason).toContain(branch);
  expect(racing.commit).toBe(first.commit); // the caller learns which head the hub had
  expect(f.git(f.root, "rev-parse", `refs/heads/${branch}`)).toBe(moved); // and nothing was reported or pushed for the stale head
});

test("#2002 S1 a commit whose push failed is pushed on the retry, and its stderr goes to the log only (#1409 finding 2)", async () => {
  const f = fixture();
  const made = f.worktrees.create({ peer: "pi", task: 7 });
  if (!made.ok) throw new Error(made.reason);
  // A remote URL that carries a credential, and an unreachable host: git fails at once and prints the URL in its stderr.
  f.git(f.root, "remote", "set-url", "origin", "https://x-access-token:ghp_abcdefghijklmnop@127.0.0.1:1/o/r.git");
  writeFileSync(join(made.path, "a.txt"), "changed\n");
  const failed = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "fix: work (Refs #2002)" });
  expect(failed.ok).toBe(false);
  if (failed.ok) throw new Error("unreachable");
  expect(failed.uncertain).toBe(true);
  expect(failed.reason).toContain("the push failed");
  expect(failed.reason).toContain("its output is in hub.log");
  expect(failed.reason).not.toContain("ghp_"); // no subprocess output in a refusal that reaches Pi and the board
  expect(failed.reason).not.toContain("x-access-token");
  if (!failed.commit) throw new Error("the commit must be reported so the caller knows what landed");
  expect(f.git(made.path, "rev-parse", taskWorktreeBranch("pi", 7))).toBe(failed.commit);
  const line = f.lines.at(-1) ?? "";
  expect(line).toStartWith("task worktree push: ");
  expect(line).not.toContain("ghp_abcdefghijklmnop"); // screened before it reaches hub.log
  expect(line).not.toContain("x-access-token");
  // With no pushed marker, the retry pushes the hub's own commit instead of completing silently.
  const retried = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "fix: work (Refs #2002)" });
  expect(retried.ok).toBe(false);
  if (retried.ok) throw new Error("unreachable");
  expect(retried.commit).toBe(failed.commit);
  expect(retried.reason).toContain("the push failed");
});

// #1409 finding 1, through the real Tasks.worktreeHandoff caller: "this head is published" and "this call pushed" are separate facts, so a
// check that published the head first cannot make the following done skip PR reconciliation, and a re-file after a post-push PR failure
// reuses the open PR instead of pushing again.
async function tasksRig(gh: (args: string[]) => Promise<{ code: number; stdout: string }>) {
  const { Board } = await import("../src/hub/board.ts"), { Bus } = await import("../src/hub/bus.ts"), { BasePeer } = await import("../src/hub/peers.ts");
  const { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts"), { sdlcConfig } = await import("../src/hub/sdlc.ts");
  class Peer extends BasePeer { async start() { this.setState("idle"); } async stop() { this.setState("offline"); } async deliver() {} }
  const base = mkdtempSync(join(tmpdir(), "ahub-refile-tasks-")); cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const dir = realPath(base), cwd = join(dir, "project"), bare = join(dir, "origin.git"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state); mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\"]\n");
  const git = (...args: string[]): string => {
    const run = hubGitSync(["-C", cwd, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git("init", "-q", "-b", "main"); git("config", "core.excludesFile", "/dev/null");
  writeFileSync(join(cwd, "a.txt"), "a\n"); writeFileSync(join(cwd, ".gitignore"), ".worktrees/\n.agenthub/\n"); git("add", "-A"); git("commit", "-qm", "base");
  const at = (where: string, ...args: string[]): string => {
    const run = hubGitSync(["-C", where, ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git -C ${where} ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const bareInit = hubGitSync(["init", "-q", "--bare", "-b", "main", bare], { encoding: "utf8", timeout: 20_000 });
  if (bareInit.status !== 0) throw new Error(`git init --bare: ${bareInit.stderr}`);
  // The origin stays the GitHub URL the hub reads (so its repository is example/repo), and insteadOf sends the push to a local bare repo.
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  git("config", `url.${bare}.insteadOf`, "https://github.com/example/repo.git");
  git("push", "-q", "origin", "main");
  const board = new Board(join(state, "hub.db")), bus = new Bus({ batchMs: 0 });
  cleanup.push(() => { bus.closeJournal(); board.close(); });
  for (const id of ["pi", "codex"]) { const peer = new Peer(id); bus.add(peer); await peer.start(); }
  const worktrees = new TaskWorktrees({ root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false, log: () => {}, pushAllowed: urls => urls.length > 0 && urls.every(url => url === bare || url === "https://github.com/example/repo.git") }); // get-url reports the insteadOf target
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", roles: { claude: ["planner"] }, routing: () => loadRouting(cwd), notify: () => {}, wipLimit: () => 5, repository: "example/repo",
    sdlc: { config: () => sdlcConfig({ mode: "off" }), gh },
    taskWorktree: { applies: worktrees.applies, available: () => worktrees.available(), create: worktrees.create.bind(worktrees), describe: worktrees.describe.bind(worktrees), remove: worktrees.remove.bind(worktrees), commitAndPush: worktrees.commitAndPush.bind(worktrees) },
    capabilities: () => ({ pi: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true } }) });
  const row = board.propose("user", { title: "raise the pin", class: "implement", signals: ["needs_worktree"] as never });
  board.update(row.id, "user", "assigned", { owner: "pi" });
  board.update(row.id, "user", "link issue", { sdlc: { stage: "build", repo: "example/repo", issue: 7 } });
  return { cwd, board, tasks, git, at, bare, row };
}

test("#1409 finding 1 a head a check published first still reconciles its pull request on the following done", async () => {
  const calls: string[][] = []; let draft = true;
  const f = await tasksRig(async args => {
    calls.push(args);
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "create") return { code: 0, stdout: "" };
    if (args[1] === "ready") { draft = false; return { code: 0, stdout: "" }; }
    return { code: 0, stdout: JSON.stringify([{ number: 41, state: "OPEN", headRefName: `task/${f.row.id}-pi`, headRefOid: f.git("rev-parse", `task/${f.row.id}-pi`), isDraft: draft, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  });
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  // hub_check_start publishes the head before the first hub_task_done: the commit and the push happen there, and nothing changes after it.
  await f.tasks.worktreeForCheck("pi", f.row.id, () => true);
  const refs = await f.tasks.worktreeHandoff("pi", f.row.id, undefined);
  expect(f.at(f.bare, "rev-parse", `refs/heads/task/${f.row.id}-pi`)).toBe(f.git("rev-parse", `task/${f.row.id}-pi`));
  const done = await f.tasks.done("pi", f.row.id, "finished", refs);
  expect(done.sdlc?.pr).toBe(41); // the lookup ran even though this call pushed nothing
  expect(calls.some(args => args[1] === "list")).toBe(true);
  expect(calls.some(args => args[1] === "create")).toBe(false); // the open PR was reused, never a second one
});

test("#1409 finding 1 a post-push PR failure re-files onto the published head and records the existing PR", async () => {
  let lookupFails = true, draft = true; const calls: string[][] = [];
  const f = await tasksRig(async args => {
    calls.push(args);
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "list" && lookupFails) return { code: 1, stdout: "" };
    if (args[1] === "ready") { draft = false; return { code: 0, stdout: "" }; }
    return { code: 0, stdout: JSON.stringify(lookupFails ? [] : [{ number: 42, state: "OPEN", headRefName: `task/${f.row.id}-pi`, headRefOid: f.git("rev-parse", `task/${f.row.id}-pi`), isDraft: draft, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  });
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  let failure: unknown;
  try { await f.tasks.worktreeHandoff("pi", f.row.id, undefined); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).name).toBe("PostEffectFailure");
  expect((failure as Error).message).toContain("managed branch was pushed");
  const pushed = f.at(f.bare, "rev-parse", `refs/heads/task/${f.row.id}-pi`);
  lookupFails = false;
  const refs = await f.tasks.worktreeHandoff("pi", f.row.id, undefined);
  expect(refs?.commit).toBe(pushed); // the re-file adopted the hub's own commit
  expect(f.at(f.bare, "rev-parse", `refs/heads/task/${f.row.id}-pi`)).toBe(pushed); // and pushed nothing again
  const done = await f.tasks.done("pi", f.row.id, "finished", refs);
  expect(done.sdlc?.pr).toBe(42);
});
