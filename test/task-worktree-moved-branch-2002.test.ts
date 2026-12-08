import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { TaskWorktrees, type TaskWorktreeCommit } from "../src/hub/task-worktree.ts";

// #2002 S2: a sandboxed owner re-files `hub_task_done` after someone rebased its branch. When the rebase left the change itself untouched — the
// hub task 1380 sequence, where only CHANGELOG.md moved in the base — the patch is identical, the new tip's base is already on the default branch,
// and the new tip is accepted and pushed. A move that changes the patch, or that puts a commit of its own below a replayed tip, is refused, and each
// refusal names the check that failed so the caller knows what was verified.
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
     * The move a person makes when main changed the changelog: a commit on main touching only CHANGELOG.md, published, `git rebase main` in the task
     * worktree, then the force-push a rebase needs, so the remote carries the rewritten commit. The change itself is untouched, and the new base is
     * already on the default branch, which is the only rebase the hub accepts.
     */
    rebaseOverChangelog: (path: string, branch: string) => {
      git(cwd, "checkout", "-q", "main");
      writeFileSync(join(cwd, "CHANGELOG.md"), "- first\n- someone else's entry\n"); git(cwd, "add", "CHANGELOG.md"); git(cwd, "commit", "-qm", "changelog only");
      git(cwd, "push", "-q", "origin", "main");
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

test("S2 security: a commit inserted below the tip is refused, though the tip's own patch-id matches", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 7 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-7"), branch = "task/7-pi";
  writeFileSync(join(path, "a.txt"), "a\nedited\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "edit a" });
  expect(first.ok).toBe(true);
  const recorded = (first as Extract<TaskWorktreeCommit, { ok: true }>).commit;

  // The probe sequence: back to the recorded commit's parent, a commit of the peer's own, the hub's commit replayed on top, then a force-push. The tip's
  // patch is the recorded one, so only the ancestry of its base separates this from a rebase; the inserted commit is never validated by the tree policy.
  f.git(path, "reset", "-q", "--hard", `${recorded}^`);
  writeFileSync(join(path, "evil.txt"), "not validated\n");
  f.git(path, "add", "evil.txt"); f.git(path, "commit", "-qm", "inserted below the tip");
  f.git(path, "cherry-pick", recorded);
  const moved = f.git(path, "rev-parse", "HEAD");
  f.git(path, "push", "-q", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`);
  expect(f.git(path, "rev-parse", `${moved}^`)).not.toBe(f.git(f.cwd, "rev-parse", `${recorded}^`));
  const before = f.received().length;

  const again = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "edit a" });
  expect(again.ok).toBe(false);
  const failed = again as Extract<TaskWorktreeCommit, { ok: false }>;
  expect(failed.reason).toContain("rebased base must be on the default branch");
  expect(failed.reason).toContain(moved.slice(0, 12));
  expect(failed.commit).toBeUndefined(); // refused before any commit, so the inserted history is not carried further
  expect(f.received().length).toBe(before); // the hub pushed nothing; the remote keeps what the peer force-pushed
  expect(f.remoteTip(branch)).toBe(moved);
});
