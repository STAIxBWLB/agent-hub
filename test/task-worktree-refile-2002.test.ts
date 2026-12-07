import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
  // #1409 rounds 3 and 5: no marker is trusted, and the proof is a read. The re-file reads the remote head, sees this exact commit and
  // skips the push (so a read-only grant completes), while still naming the head as published for PR reconciliation.
  const retry = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  if (!retry.ok) throw new Error(retry.reason);
  expect(retry.commit).toBe(first.commit);
  expect(retry.pushed).toBe(false); // ls-remote already showed origin at this commit, so nothing was written
  expect(retry.published).toBe(first.commit);
  expect(retry.note).toBeUndefined();
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(first.commit);

  // Nothing durable is remembered as "already pushed", so a restarted hub takes the same safe path.
  const reopened = f.again();
  expect(await reopened.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" })).toMatchObject({ ok: true, commit: first.commit, pushed: false, published: first.commit });

  // New work after the hub's commit is a normal commit and is pushed. A deleted or moved remote branch is re-proved the same way.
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
  // The re-file delegates to the push, which repeats the same tip check, so a moved branch is refused before anything is pushed.
  expect(racing.uncertain).toBe(true);
  expect(racing.reason).toContain(`no longer points at the hub's commit`);
  expect(racing.reason).toContain(branch);
  expect(racing.commit).toBe(first.commit); // the caller learns which head the hub had
  expect(f.git(f.root, "rev-parse", `refs/heads/${branch}`)).toBe(moved); // and nothing was reported or pushed for the stale head
  expect(f.git(f.bare, "rev-parse", `refs/heads/${branch}`)).toBe(first.commit); // the remote ref was never touched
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
  expect(failed.reason).toContain("hub.log records its exit status and a fixed category");
  expect(failed.reason).not.toContain("ghp_"); // no subprocess output in a refusal that reaches Pi and the board
  expect(failed.reason).not.toContain("x-access-token");
  if (!failed.commit) throw new Error("the commit must be reported so the caller knows what landed");
  expect(f.git(made.path, "rev-parse", taskWorktreeBranch("pi", 7))).toBe(failed.commit);
  const line = f.lines.at(-1) ?? "";
  // #1409 round 4: the log line carries the step, the exit status and one fixed category — no subprocess text at all.
  expect(line).toMatch(/^task worktree push: exit \d+, (the remote branch moved or rejected it|authentication or permission refused|the network refused or could not be reached|it timed out|other)$/u);
  expect(line).not.toContain("ghp_abcdefghijklmnop");
  expect(line).not.toContain("x-access-token");
  // With no pushed marker, the retry pushes the hub's own commit again instead of completing silently.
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
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", piiPaths: ["patients/"], roles: { claude: ["planner"] }, routing: () => loadRouting(cwd), notify: () => {}, wipLimit: () => 5, repository: "example/repo",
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
test("#1409 round 3 a re-file restores a remote branch deleted after the PR step failed, then records its PR", async () => {
  let lookupFails = true, draft = true; const calls: string[][] = [];
  const f = await tasksRig(async args => {
    calls.push(args);
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "list" && lookupFails) return { code: 1, stdout: "" };
    if (args[1] === "ready") { draft = false; return { code: 0, stdout: "" }; }
    return { code: 0, stdout: JSON.stringify(lookupFails ? [] : [{ number: 43, state: "OPEN", headRefName: `task/${f.row.id}-pi`, headRefOid: f.git("rev-parse", `task/${f.row.id}-pi`), isDraft: draft, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  });
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  let failure: unknown;
  try { await f.tasks.worktreeHandoff("pi", f.row.id, undefined); } catch (error) { failure = error; }
  expect((failure as Error).name).toBe("PostEffectFailure");
  const pushed = f.at(f.bare, "rev-parse", `refs/heads/task/${f.row.id}-pi`);
  f.at(f.bare, "update-ref", "-d", `refs/heads/task/${f.row.id}-pi`); // the branch is gone, as after a merge that pruned it
  lookupFails = false;
  const refs = await f.tasks.worktreeHandoff("pi", f.row.id, undefined);
  expect(refs?.commit).toBe(pushed); // the re-file re-pushed, so the pull-request step has a head branch again
  expect(f.at(f.bare, "rev-parse", `refs/heads/task/${f.row.id}-pi`)).toBe(pushed);
  expect(calls.some(args => args[1] === "create")).toBe(false); // the open PR was found, never a second one
  expect((await f.tasks.done("pi", f.row.id, "finished", refs)).sdlc?.pr).toBe(43);
});

test("#1409 round 3 a re-file whose remote branch moved fails closed and opens no pull request", async () => {
  let lookupFails = true; const calls: string[][] = [];
  const f = await tasksRig(async args => {
    calls.push(args);
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "list" && lookupFails) return { code: 1, stdout: "" };
    return { code: 0, stdout: "[]" };
  });
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  let failure: unknown;
  try { await f.tasks.worktreeHandoff("pi", f.row.id, undefined); } catch (error) { failure = error; }
  expect((failure as Error).name).toBe("PostEffectFailure");
  const branch = `task/${f.row.id}-pi`, pushed = f.at(f.bare, "rev-parse", `refs/heads/${branch}`);
  // Another commit reaches the remote branch, so the hub's head is no longer a fast-forward of it.
  writeFileSync(join(f.cwd, "b.txt"), "b\n"); f.git("add", "b.txt"); f.git("commit", "-qm", "moved on main");
  f.git("push", "-q", "origin", "main");
  const elsewhere = f.git("rev-parse", "HEAD");
  f.at(f.bare, "update-ref", `refs/heads/${branch}`, elsewhere);
  lookupFails = false;
  let second: unknown;
  try { await f.tasks.worktreeHandoff("pi", f.row.id, undefined); } catch (error) { second = error; }
  expect((second as Error).name).toBe("PostEffectFailure"); // the receipt shows which commit the hub kept
  expect((second as Error).message).toContain("the push failed");
  expect((second as Error).message).toContain(pushed.slice(0, 12));
  expect(calls.some(args => args[1] === "create")).toBe(false); // no draft for the commit that moved the branch
  expect(f.at(f.bare, "rev-parse", `refs/heads/${branch}`)).toBe(elsewhere); // and the remote ref was left alone
});

test("#1409 round 3 a managed check that cannot push reports the hub's own reason instead of a withheld one", async () => {
  const f = await tasksRig(async args => (args[0] === "api" ? { code: 0, stdout: "main" } : { code: 0, stdout: "[]" }));
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  rmSync(f.bare, { recursive: true, force: true }); // the commit lands and the push then fails, which is a post-effect outcome
  let failure: unknown;
  try { await f.tasks.worktreeForCheck("pi", f.row.id, () => true); } catch (error) { failure = error; }
  // The receipt shows a PostEffectFailure's text and withholds a plain Error's, so this class is what keeps the cause visible to the peer.
  expect((failure as Error).name).toBe("PostEffectFailure");
  expect((failure as Error).message).toContain("managed worktree check");
  expect((failure as Error).message).toContain("the push failed");
  expect((failure as Error).message).toContain("hub_check_start"); // the retry this check's caller must make, not hub_task_done
});

/**
 * #1409 round 4: a git on PATH that can do two things the real one cannot be made to: print a stderr of our choosing on push, and move the
 * task branch inside the push process (after the hub's tip check, before git resolves the refspec). Everything else execs the real git.
 */
function shimGit() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-git-shim-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "argv.log");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const script = join(dir, "git"), before = process.env.PATH ?? "";
  writeFileSync(script, [
    "#!/bin/sh",
    'if [ -n "$SHIM_LOG" ]; then printf "%s\\n" "$*" >> "$SHIM_LOG"; fi',
    'for a in "$@"; do',
    '  if [ "$a" = "push" ]; then',
    `    if [ -n "$SHIM_MOVE_REF" ]; then "${real}" -C "$SHIM_MOVE_DIR" update-ref "$SHIM_MOVE_REF" "$SHIM_MOVE_SHA" || exit 1; fi`,
    '    if [ -n "$SHIM_PUSH_STDERR" ]; then printf "%s" "$SHIM_PUSH_STDERR" >&2; fi',
    '    if [ -n "$SHIM_PUSH_EXIT" ]; then exit "$SHIM_PUSH_EXIT"; fi',
    "    break",
    "  fi",
    "done",
    `exec "${real}" "$@"`,
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  process.env.PATH = `${dir}:${before}`;
  const priorLog = process.env.SHIM_LOG;
  process.env.SHIM_LOG = log;
  const set = (options: { pushStderr?: string; pushExit?: number; moveRef?: { dir: string; ref: string; sha: string } }) => {
    const pairs: [string, string | undefined][] = [["SHIM_PUSH_STDERR", options.pushStderr], ["SHIM_PUSH_EXIT", options.pushExit === undefined ? undefined : String(options.pushExit)], ["SHIM_MOVE_DIR", options.moveRef?.dir], ["SHIM_MOVE_REF", options.moveRef?.ref], ["SHIM_MOVE_SHA", options.moveRef?.sha]];
    for (const [key, value] of pairs) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  };
  const invoked = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  const fresh = () => { rmSync(log, { force: true }); };
  return { set, restore: () => { process.env.PATH = before; if (priorLog === undefined) delete process.env.SHIM_LOG; else process.env.SHIM_LOG = priorLog; set({}); }, log, invoked, fresh };
}

test("#1409 round 4 a failing push logs a fixed category, and no subprocess text reaches hub.log or the refusal", async () => {
  const f = fixture(), shim = shimGit();
  try {
    const made = f.worktrees.create({ peer: "pi", task: 8 });
    if (!made.ok) throw new Error(made.reason);
    writeFileSync(join(made.path, "a.txt"), "changed\n");
    // A stderr full of the shapes a scrubber keeps losing: an unlisted authorization scheme, Digest fields after the first comma, and a
    // credential in the URL's userinfo. None of it may reach the log line or the reason the peer reads.
    const stderr = "fatal: unable to access 'https://user:pw123@example.invalid/o/r.git': Authorization: Custom opaque123\n"
      + 'Digest username="digestuser", realm="r", nonce="nonce123", response="resp123"\n';
    shim.set({ pushStderr: stderr, pushExit: 1 });
    const failed = await f.worktrees.commitAndPush({ peer: "pi", task: 8, title: "fix: work (Refs #2002)" });
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("unreachable");
    expect(failed.uncertain).toBe(true);
    const line = f.lines.at(-1) ?? "";
    expect(line).toMatch(/^task worktree push: exit 1, (the remote branch moved or rejected it|authentication or permission refused|the network refused or could not be reached|it timed out|other)$/u);
    for (const secret of ["opaque123", "pw123", "user:pw123", "digestuser", "nonce123", "resp123", "Digest", "Custom"]) {
      expect(line).not.toContain(secret);
      expect(failed.reason).not.toContain(secret); // the refusal that reaches Pi and the board carries no subprocess text either
    }
    expect(failed.reason).toContain("hub.log records its exit status and a fixed category");
  } finally { shim.restore(); }
});

test("#1409 round 4 the push sends the validated commit, so a branch moved inside the push cannot reach origin", async () => {
  const f = fixture(), shim = shimGit();
  try {
    const made = f.worktrees.create({ peer: "pi", task: 9 });
    if (!made.ok) throw new Error(made.reason);
    writeFileSync(join(made.path, "feature.txt"), "work\n");
    shim.set({ pushExit: 1, pushStderr: "fatal: the remote end hung up unexpectedly\n" });
    const failed = await f.worktrees.commitAndPush({ peer: "pi", task: 9, title: "feat: work (Refs #2002)" });
    expect(failed.ok).toBe(false);
    if (failed.ok || !failed.commit) throw new Error("the hub must keep its commit when the push fails");
    const kept = failed.commit, branch = taskWorktreeBranch("pi", 9);
    // The retry: the shim moves the task branch to the base commit inside the push, after the hub's tip check and before git resolves the
    // refspec. A refspec naming the branch would send the base commit; naming the validated commit sends exactly what was checked.
    shim.set({ moveRef: { dir: f.root, ref: `refs/heads/${branch}`, sha: f.base } });
    const retried = await f.worktrees.commitAndPush({ peer: "pi", task: 9, title: "feat: work (Refs #2002)" });
    if (!retried.ok) throw new Error(retried.reason);
    expect(retried.commit).toBe(kept);
    expect(f.git(f.root, "rev-parse", `refs/heads/${branch}`)).toBe(f.base); // the local ref really did move
    expect(f.git(f.bare, "rev-parse", `refs/heads/${branch}`)).toBe(kept); // origin received the validated commit, not the moved tip
  } finally { shim.restore(); }
});

test("#1409 round 5 a re-file whose remote head already holds the commit completes without a push", async () => {
  let lookupFails = true, draft = true; const calls: string[][] = [];
  const f = await tasksRig(async args => {
    calls.push(args);
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "list" && lookupFails) return { code: 1, stdout: "" };
    if (args[1] === "ready") { draft = false; return { code: 0, stdout: "" }; }
    return { code: 0, stdout: JSON.stringify(lookupFails ? [] : [{ number: 44, state: "OPEN", headRefName: `task/${f.row.id}-pi`, headRefOid: f.git("rev-parse", `task/${f.row.id}-pi`), isDraft: draft, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  });
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  let failure: unknown;
  try { await f.tasks.worktreeHandoff("pi", f.row.id, undefined); } catch (error) { failure = error; }
  expect((failure as Error).name).toBe("PostEffectFailure"); // the push landed and the pull-request step then failed
  const pushed = f.at(f.bare, "rev-parse", `refs/heads/task/${f.row.id}-pi`);
  // From here the peer may read the remote but not write it: any push attempt fails outright, while ls-remote answers for real.
  const shim = shimGit();
  try {
    shim.set({ pushExit: 1 });
    lookupFails = false;
    const refs = await f.tasks.worktreeHandoff("pi", f.row.id, undefined);
    expect(refs?.commit).toBe(pushed);
    const seen = shim.invoked();
    expect(seen.some(line => line.includes("ls-remote"))).toBe(true);
    expect(seen.some(line => line.includes(" push "))).toBe(false); // the remote already had the commit, so nothing was written
    expect(calls.some(args => args[1] === "create")).toBe(false); // and the open PR was reused
    if (!refs) throw new Error("the re-file must name its refs");
    expect((await f.tasks.done("pi", f.row.id, "finished", refs)).sdlc?.pr).toBe(44);
  } finally { shim.restore(); }
});

test("#1409 round 5 a managed refusal after the commit keeps a caller-supplied path out of its fixed cause", async () => {
  let draft = true;
  const f = await tasksRig(async args => {
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "ready") { draft = false; return { code: 0, stdout: "" }; }
    return { code: 0, stdout: JSON.stringify([{ number: 45, state: "OPEN", headRefName: `task/${f.row.id}-pi`, headRefOid: f.git("rev-parse", `task/${f.row.id}-pi`), isDraft: draft, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  });
  f.tasks.accept("pi", f.row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${f.row.id}`, "a.txt"), "edited\n");
  const file = (path: string) => ({ path, format: "csv" });
  // A duplicate deliverable path is refused by name, before the privacy check screens it. With nothing handed off yet the refusal is
  // pre-effect, so the caller still learns the reason.
  let pre: unknown;
  try { await f.tasks.done("pi", f.row.id, "finished", undefined, [file("patients/dup.csv"), file("patients/dup.csv")]); } catch (error) { pre = error; }
  expect((pre as Error).name).toBe("PreEffectToolRefusal");
  expect((pre as Error).message).toContain("patients/dup.csv");
  // Once the hub's commit exists the same refusal is post-effect, and that text is what the receipt shows and hub.log records, so it must
  // not echo the path the caller supplied.
  const refs = await f.tasks.worktreeHandoff("pi", f.row.id, undefined);
  let post: unknown;
  try { await f.tasks.done("pi", f.row.id, "finished", refs, [file("patients/dup.csv"), file("patients/dup.csv")]); } catch (error) { post = error; }
  expect((post as Error).name).toBe("PostEffectFailure");
  expect((post as Error).message).toBe("managed worktree was committed before completion was refused; the commit is kept, call hub_task_done again to see the refusal reason");
  expect((post as Error).message).not.toContain("patients");
});
