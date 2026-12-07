import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { TaskWorktrees, type TaskWorktreeCommit } from "../src/hub/task-worktree.ts";

// #2002 S2: a sandboxed owner re-files `hub_task_done` after someone rebased its branch. When the rebase left the change itself untouched — the
// hub task 1380 sequence, where only CHANGELOG.md moved in the base — the patch is identical and the new tip is accepted and pushed. A move that
// changes the patch is still refused, and the refusal names the patch-id comparison so the caller knows what was checked.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const hookText = (record: string) => `#!/bin/sh
while read old new ref; do printf '%s %s\\n' "$new" "$ref" >> '${record}'; done
exit 0
`;

function rig() {
  const base = mkdtempSync(join(tmpdir(), "ahub-task-worktree-moved-")); cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const dir = realPath(base), cwd = join(dir, "project"), origin = join(dir, "origin.git"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state);
  const git = (where: string, ...args: string[]): string => {
    const run = hubGitSync(["-C", where, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", cwd); git(cwd, "config", "core.excludesFile", "/dev/null");
  writeFileSync(join(cwd, "a.txt"), "a\n"); writeFileSync(join(cwd, "CHANGELOG.md"), "- first\n"); writeFileSync(join(cwd, ".gitignore"), ".worktrees/\n.agenthub/\n");
  git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "base"); git(cwd, "remote", "add", "origin", origin); git(cwd, "push", "-q", "origin", "main");
  const record = join(dir, "received.txt"), hook = join(origin, "hooks", "pre-receive");
  writeFileSync(hook, hookText(record)); chmodSync(hook, 0o755);
  const worktrees = new TaskWorktrees({
    root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false,
    pushAllowed: () => true,
  });
  const received = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean) : [];
  return {
    cwd, origin, worktrees, git, received,
    remoteTip: (branch: string) => { const out = hubGitSync(["-C", origin, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8" }); return out.status === 0 ? out.stdout.trim() : undefined; },
    /**
     * The move a person makes when main changed the changelog: a commit on main touching only CHANGELOG.md, `git rebase main` in the task worktree,
     * then the force-push a rebase needs, so the remote carries the rewritten commit. The change itself is untouched.
     */
    rebaseOverChangelog: (path: string, branch: string) => {
      git(cwd, "checkout", "-q", "main");
      writeFileSync(join(cwd, "CHANGELOG.md"), "- first\n- someone else's entry\n"); git(cwd, "add", "CHANGELOG.md"); git(cwd, "commit", "-qm", "changelog only");
      git(cwd, "checkout", "-q", "-");
      git(path, "rebase", "main");
      const head = git(path, "rev-parse", "HEAD");
      git(path, "push", "-q", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`);
      return head;
    },
  };
}

test("hub task 1380: a rebase that only changed CHANGELOG.md is accepted on re-file, and the new tip is pushed", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 1380 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-1380"), branch = "task/1380-pi";
  writeFileSync(join(path, "a.txt"), "a\nedited\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "edit a" });
  expect(first.ok).toBe(true);
  const recorded = (first as Extract<TaskWorktreeCommit, { ok: true }>).commit;

  const moved = f.rebaseOverChangelog(path, branch);
  expect(moved).not.toBe(recorded);
  expect(f.git(f.cwd, "rev-parse", `${moved}^`)).not.toBe(f.git(f.cwd, "rev-parse", `${recorded}^`));
  expect(f.remoteTip(branch)).toBe(moved);
  const before = f.received().length;

  // Nothing new is staged, the tip is the rebased commit: the same patch, so the re-file completes at that tip instead of refusing the move.
  const again = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "edit a" });
  expect(again.ok).toBe(true);
  const done = again as Extract<TaskWorktreeCommit, { ok: true }>;
  expect(done.commit).toBe(moved);
  expect(done.pushed).toBe(true);
  expect(done.note).toContain("origin already had the commit"); // the rewritten tip is published; the hub does not force-push again
  expect(f.received().length).toBe(before);
  expect(f.remoteTip(branch)).toBe(moved);
});

test("a moved tip with a different patch is refused, and the refusal names the patch-id comparison", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 5 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-5"), branch = "task/5-pi";
  writeFileSync(join(path, "a.txt"), "a\nedited\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 5, title: "edit a" });
  expect(first.ok).toBe(true);
  const recorded = (first as Extract<TaskWorktreeCommit, { ok: true }>).commit;

  // A move that changes the work itself: a further commit on the task branch, pushed, so the remote carries a different patch at the tip.
  writeFileSync(join(path, "a.txt"), "a\nedited differently\n");
  f.git(path, "add", "a.txt"); f.git(path, "commit", "-qm", "different patch");
  const moved = f.git(path, "rev-parse", "HEAD");
  f.git(path, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);

  const again = await f.worktrees.commitAndPush({ peer: "pi", task: 5, title: "edit a" });
  expect(again.ok).toBe(false);
  const failed = again as Extract<TaskWorktreeCommit, { ok: false }>;
  expect(failed.reason).toContain("patch-id");
  expect(failed.reason).toContain(moved.slice(0, 12));
  expect(failed.commit).toBeUndefined(); // nothing was kept: the refusal is before any commit
  expect(f.remoteTip(branch)).toBe(moved); // and nothing was pushed
});
