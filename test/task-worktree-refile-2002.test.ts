import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { TaskWorktrees, taskWorktreeBranch } from "../src/hub/task-worktree.ts";

// #2002 S1, the 1380 sequence: the hub committed and pushed Pi's worktree inside hub_task_done and a later step of that call failed, so the
// board stayed in_progress. A re-filed hub_task_done found nothing new to stage and pushed (and asked for a pull request) again, failing the
// same way. Once origin has the hub's own commit, a re-file now completes: nothing is pushed again and the board gets a note instead.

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
  const stateFile = join(state, "task-worktrees.json");
  const make = () => new TaskWorktrees({ root, stateFile, applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false, pushAllowed: urls => urls.every(url => url === bare) });
  return { dir, root, bare, stateFile, git, worktrees: make(), again: make, base: git(root, "rev-parse", "HEAD") };
}

test("#2002 S1 a re-filed done completes once origin has the hub's commit, without pushing or asking for a pull request again", async () => {
  const f = fixture();
  const made = f.worktrees.create({ peer: "pi", task: 1380 });
  if (!made.ok) throw new Error(made.reason);
  writeFileSync(join(made.path, "feature.txt"), "work\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  if (!first.ok) throw new Error(first.reason);
  expect(first.pushed).toBe(true);
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(first.commit);

  // The 1380 shape: the commit and the push landed, and the step after them threw, so the same call comes again with nothing new staged.
  const retry = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  expect(retry.ok).toBe(true);
  if (!retry.ok) throw new Error("unreachable");
  expect(retry.commit).toBe(first.commit);
  expect(retry.pushed).toBe(false); // no second push, so no second pull-request attempt behind it
  expect(retry.note).toContain(`${first.commit.slice(0, 12)} on ${taskWorktreeBranch("pi", 1380)} was already pushed`);
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(first.commit);

  // The marker is durable: a restarted hub reads it from the record file and still completes the re-file.
  const reopened = f.again();
  const afterRestart = await reopened.commitAndPush({ peer: "pi", task: 1380, title: "feat: work (Refs #2002)" });
  expect(afterRestart).toMatchObject({ ok: true, commit: first.commit, pushed: false });

  // New work after the hub's commit is a normal commit, and it is pushed: the marker never suppresses a real push.
  writeFileSync(join(made.path, "feature.txt"), "work, revised\n");
  const second = await reopened.commitAndPush({ peer: "pi", task: 1380, title: "fix: revise (Refs #2002)" });
  expect(second.ok).toBe(true);
  if (!second.ok) throw new Error("unreachable");
  expect(second.pushed).toBe(true);
  expect(second.commit).not.toBe(first.commit);
  expect(f.git(f.bare, "rev-parse", `refs/heads/${taskWorktreeBranch("pi", 1380)}`)).toBe(second.commit);
});

test("#2002 S1 a commit whose push failed is pushed on the retry, so a missing marker never pretends origin has it", async () => {
  const f = fixture();
  const made = f.worktrees.create({ peer: "pi", task: 7 });
  if (!made.ok) throw new Error(made.reason);
  // Origin disappears after the worktree exists: the commit is made and kept, the push fails, and the failure is the uncertain kind the done path reports.
  rmSync(f.bare, { recursive: true, force: true });
  writeFileSync(join(made.path, "a.txt"), "changed\n");
  const failed = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "fix: work (Refs #2002)" });
  expect(failed.ok).toBe(false);
  if (failed.ok) throw new Error("unreachable");
  expect(failed.uncertain).toBe(true);
  expect(failed.reason).toContain("the push failed");
  if (!failed.commit) throw new Error("the commit must be reported so the caller knows what landed");
  expect(f.git(made.path, "rev-parse", taskWorktreeBranch("pi", 7))).toBe(failed.commit);
  // With no pushed marker, the retry pushes the hub's own commit instead of completing silently.
  const retried = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "fix: work (Refs #2002)" });
  expect(retried.ok).toBe(false);
  if (retried.ok) throw new Error("unreachable");
  expect(retried.commit).toBe(failed.commit);
  expect(retried.reason).toContain("the push failed");
});
