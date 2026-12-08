import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { gitFailureCategory, TaskWorktrees, type TaskWorktreeCommit } from "../src/hub/task-worktree.ts";

// #2002 S1b: a re-filed `hub_task_done` completes when the branch tip is still the commit the hub recorded, which is the state a failed push or
// PR step leaves behind (hub task 1380). The hub pushes the validated commit by SHA, never a ref name, and reads exactly `refs/heads/<branch>`
// to know whether a push is still needed. git's own output never reaches the refusal or the log: one line with the step, the exit status and a
// fixed category, and a reason a caller can word on its own.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const hookText = (record: string): string => `#!/bin/sh
while read old new ref; do printf '%s %s\\n' "$new" "$ref" >> '${record}'; done
if [ -f '${record}.sentinel' ]; then exit 0; fi
: > '${record}.sentinel'
echo "remote hook says: boom-marker-leaks-nothing" 1>&2
exit 1
`;

function rig(options: { probeTimeoutMs?: number } = {}) {
  const base = mkdtempSync(join(tmpdir(), "ahub-task-worktree-refile-")); cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const dir = realPath(base), cwd = join(dir, "project"), origin = join(dir, "origin.git"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state);
  const git = (where: string, ...args: string[]): string => {
    const run = hubGitSync(["-C", where, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "init", "-q", "-b", "main", cwd); git(cwd, "config", "core.excludesFile", "/dev/null");
  writeFileSync(join(cwd, "a.txt"), "a\n"); writeFileSync(join(cwd, ".gitignore"), ".worktrees/\n.agenthub/\n");
  git(cwd, "add", "-A"); git(cwd, "commit", "-qm", "base"); git(cwd, "remote", "add", "origin", origin); git(cwd, "push", "-q", "origin", "main");
  // Installed after the base push: the origin then refuses the first branch push, the way a network or a remote hook fails after the hub made its commit.
  const record = join(dir, "received.txt"), hook = join(origin, "hooks", "pre-receive");
  writeFileSync(hook, hookText(record)); chmodSync(hook, 0o755);
  const lines: string[] = [];
  const worktrees = new TaskWorktrees({
    root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false,
    pushAllowed: () => true, log: line => lines.push(line),
    ...(options.probeTimeoutMs === undefined ? {} : { probeTimeoutMs: options.probeTimeoutMs }),
  });
  // Every ref update the origin accepted or refused, as `sha ref` lines, in order.
  const received = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean) : [];
  return {
    cwd, original: origin, worktrees, lines, git, received,
    tips: (branch: string) => received().filter(line => line.endsWith(` refs/heads/${branch}`)).map(line => line.split(" ")[0]!),
    remoteTip: (branch: string) => { const out = hubGitSync(["-C", origin, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { encoding: "utf8" }); return out.status === 0 ? out.stdout.trim() : undefined; },
    accept: () => writeFileSync(`${record}.sentinel`, ""),
  };
}

test("hub task 1380: a push that failed after the hub's own commit is completed by the re-filed call, with no second commit", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 1380 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-1380"), branch = "task/1380-pi";
  writeFileSync(join(path, "a.txt"), "a\nedited\n");

  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "edit a" });
  // The commit exists and is recorded; only the push failed, so the caller is told the outcome is uncertain, never to start over.
  expect(first.ok).toBe(false);
  const failed = first as Extract<TaskWorktreeCommit, { ok: false }>, commit = failed.commit!;
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
  expect(failed.uncertain).toBe(true);
  expect(f.remoteTip(branch)).toBeUndefined();
  // The remote's own words never reach the refusal, and the log carries only the step, the exit status and a category.
  expect(failed.reason).not.toContain("boom-marker-leaks-nothing");
  expect(f.lines.some(line => /^task worktree pi#1380 push: exit \d+, other$/.test(line))).toBe(true);
  expect(f.lines.every(line => !line.includes("boom-marker-leaks-nothing"))).toBe(true);

  // The re-file: nothing new to stage, the tip is still the hub's commit, so it pushes that commit and completes.
  const second = await f.worktrees.commitAndPush({ peer: "pi", task: 1380, title: "edit a" });
  expect(second.ok).toBe(true);
  expect((second as Extract<TaskWorktreeCommit, { ok: true }>).commit).toBe(commit);
  expect((second as Extract<TaskWorktreeCommit, { ok: true }>).pushed).toBe(true);
  expect(f.remoteTip(branch)).toBe(commit);
  // Both attempts carried exactly the same commit object, so the retry reused the hub's commit instead of making another one: it can prove that,
  // but not that the refspec named the SHA (a hook sees the same ref and SHA either way).
  expect(f.tips(branch)).toEqual([commit, commit]);
});

test("a re-file after the push landed pushes nothing and still reports the branch as published", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 7 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-7"), branch = "task/7-pi";
  writeFileSync(join(path, "a.txt"), "a\none\n");
  f.accept(); // this origin accepts the first push
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "edit a" });
  expect(first.ok).toBe(true);
  const commit = (first as Extract<TaskWorktreeCommit, { ok: true }>).commit;
  expect(f.remoteTip(branch)).toBe(commit);

  const again = await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "edit a" });
  expect(again.ok).toBe(true);
  // `pushed: true` is what lets the caller reconcile the PR: the branch is published, whether this call pushed it or found it published.
  expect((again as Extract<TaskWorktreeCommit, { ok: true }>).pushed).toBe(true);
  expect((again as Extract<TaskWorktreeCommit, { ok: true }>).note).toContain("origin already had the commit");
  expect(f.tips(branch)).toEqual([commit]); // one push for this branch, the one that published it
});

test("a moved tip is refused before any push", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 9 }).ok).toBe(true);
  f.accept();
  const path = join(f.cwd, ".worktrees", "pi-9"), branch = "task/9-pi";
  writeFileSync(join(path, "a.txt"), "a\nmoved\n");
  const done = await f.worktrees.commitAndPush({ peer: "pi", task: 9, title: "edit a" });
  expect(done.ok).toBe(true);
  // A branch the peer moved on is not the hub's commit any more, so nothing is pushed and the reason names the mismatch. The refusal comes from
  // the tip check at the top of commit(), which runs before any remote read; the re-check after the probe's await is not exercised here.
  f.git(f.cwd, "update-ref", `refs/heads/${branch}`, f.git(f.cwd, "rev-parse", "HEAD"));
  const again = await f.worktrees.commitAndPush({ peer: "pi", task: 9, title: "edit a" });
  expect(again.ok).toBe(false);
  expect((again as Extract<TaskWorktreeCommit, { ok: false }>).reason).toContain("not at the commit the hub recorded");
});


test("a remote branch whose name merely ends the same way is not this branch (#1427)", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 11 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-11"), branch = "task/11-pi";
  writeFileSync(join(path, "a.txt"), "a\ntail\n");
  const first = await f.worktrees.commitAndPush({ peer: "pi", task: 11, title: "edit a" });
  expect(first.ok).toBe(false); // this origin refuses its first push
  const commit = (first as Extract<TaskWorktreeCommit, { ok: false }>).commit!;
  f.accept();
  // `ls-remote` matches its pattern against the tail of a ref, so this impostor answers the query for the branch the hub asked about.
  f.git(f.cwd, "push", "-q", "origin", `${commit}:refs/heads/x/refs/heads/${branch}`);
  expect(f.git(f.cwd, "ls-remote", "origin", `refs/heads/${branch}`)).toContain(`refs/heads/x/refs/heads/${branch}`);
  const again = await f.worktrees.commitAndPush({ peer: "pi", task: 11, title: "edit a" });
  expect(again.ok).toBe(true);
  // Reading the impostor would have reported the branch as already published and skipped the push; the exact ref had to be created.
  expect((again as Extract<TaskWorktreeCommit, { ok: true }>).note ?? "").not.toContain("origin already had the commit");
  expect(f.remoteTip(branch)).toBe(commit);
});

test("a repository that names a remote upload-pack program is refused before any commit (#1427)", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 12 }).ok).toBe(true);
  writeFileSync(join(f.cwd, ".worktrees", "pi-12", "a.txt"), "a\nuploadpack\n");
  f.git(f.cwd, "config", "remote.origin.uploadpack", "/bin/echo");
  try {
    const done = await f.worktrees.commitAndPush({ peer: "pi", task: 12, title: "edit a" });
    expect(done.ok).toBe(false);
    expect((done as Extract<TaskWorktreeCommit, { ok: false }>).reason).toContain("remote override");
  } finally {
    f.git(f.cwd, "config", "--unset", "remote.origin.uploadpack");
  }
});

// A `git` that never answers `ls-remote` and hands everything else to the real one: a probe that cannot answer, with no network involved.
function hangingProbe(dir: string, git: string): { with<T>(work: () => Promise<T>): Promise<T> } {
  const shim = join(dir, "shim"); mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "git"), `#!/bin/sh\nfor a in "$@"; do case "$a" in ls-remote) sleep 5; exit 1;; esac; done\nexec '${git}' "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  return {
    async with<T>(work: () => Promise<T>): Promise<T> {
      const before = process.env.PATH;
      process.env.PATH = `${shim}:${before ?? ""}`;
      try { return await work(); } finally { if (before === undefined) delete process.env.PATH; else process.env.PATH = before; }
    },
  };
}

test("a probe that cannot answer is given up by the probe bound, and the push still happens (#2002 S1c)", async () => {
  const f = rig({ probeTimeoutMs: 300 });
  expect(f.worktrees.create({ peer: "pi", task: 21 }).ok).toBe(true);
  const path = join(f.cwd, ".worktrees", "pi-21"), branch = "task/21-pi";
  writeFileSync(join(path, "a.txt"), "a\nprobe\n");
  f.accept();
  const started = Date.now();
  const done = await hangingProbe(f.cwd, execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim())
    .with(() => f.worktrees.commitAndPush({ peer: "pi", task: 21, title: "edit a" }));
  const elapsed = Date.now() - started;
  // The shim's silence would take 5 s and the push bound is 90 s; only the 300 ms probe bound explains giving up this fast.
  expect(elapsed).toBeLessThan(1500);
  expect(f.lines.some(line => /^task worktree pi#21 probe: exit (none|\d+), /.test(line))).toBe(true);
  // A probe it could not make is not a refusal: the hub pushes rather than trusting a read it does not have.
  expect(done.ok).toBe(true);
  const commit = (done as Extract<TaskWorktreeCommit, { ok: true }>).commit;
  expect(f.remoteTip(branch)).toBe(commit);
});

test("a failure is categorised by the step it happened in (#1427)", () => {
  expect(gitFailureCategory("push", " ! [rejected] main -> main (non-fast-forward)")).toBe("rejected");
  expect(gitFailureCategory("probe", " ! [rejected] main -> main (non-fast-forward)")).toBe("other");
  expect(gitFailureCategory("probe", "Permission denied (publickey)")).toBe("auth");
  expect(gitFailureCategory("push", "fatal: Unable to create '.git/index.lock'")).toBe("other");
  expect(gitFailureCategory("stage", "fatal: Unable to create '.git/index.lock'")).toBe("lock");
  expect(gitFailureCategory("push", "fatal: '/tmp/x' does not appear to be a git repository")).toBe("repository");
  expect(gitFailureCategory("probe", "fatal: '/tmp/x' does not appear to be a git repository")).toBe("repository");
});

test("a failed step's log line names the peer and the task, and nothing a peer wrote (#1427)", async () => {
  const f = rig();
  expect(f.worktrees.create({ peer: "pi", task: 13 }).ok).toBe(true);
  writeFileSync(join(f.cwd, ".worktrees", "pi-13", "a.txt"), "a\nlog\n");
  const done = await f.worktrees.commitAndPush({ peer: "pi", task: 13, title: "edit a" });
  expect(done.ok).toBe(false);
  const line = f.lines.find(candidate => candidate.startsWith("task worktree pi#13 "));
  expect(line).toBeDefined();
  expect(line).toMatch(/^task worktree pi#13 push: exit \d+, other$/);
  expect(line).not.toContain("boom-marker-leaks-nothing");
});
