import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { TaskWorktrees } from "../src/hub/task-worktree.ts";

// agent-hub#2039: the ls-remote probe and the push keep the person's credential helper, every other git call clears it, and a repository cannot supply its own.
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "ahub-tw-cred-")); cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const dir = realPath(base), root = join(dir, "project"), bare = join(dir, "origin.git"), state = join(dir, "state");
  mkdirSync(root); mkdirSync(state);
  const git = (cwd: string, ...args: string[]): string => {
    const run = hubGitSync(["-C", cwd, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(root, "init", "-q", "-b", "main"); git(root, "config", "core.excludesFile", "/dev/null");
  writeFileSync(join(root, "a.txt"), "a\n"); writeFileSync(join(root, ".gitignore"), ".worktrees/\n");
  git(root, "add", "-A"); git(root, "commit", "-qm", "base");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "remote", "add", "origin", bare); git(root, "push", "-q", "origin", "main"); git(root, "remote", "set-head", "origin", "main");
  const worktrees = new TaskWorktrees({ root, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi", deny: () => [], protectInstructions: () => false, pushAllowed: urls => urls.every(url => url === bare) });
  return { dir, root, git, worktrees };
}

test("each credential, askpass, insteadOf and pushurl key in the repository's local config refuses", () => {
  for (const [key, value] of [["credential.helper", "!evil"], ["credential.https://github.com.helper", "!evil"], ["core.askPass", "evil"], ["url.https://x/.insteadOf", "git@x:"], ["url.https://x/.pushInsteadOf", "git@x:"], ["remote.origin.pushurl", "https://evil/"]] as const) {
    const f = fixture();
    expect(f.worktrees.available(), "before").toEqual({ ok: true });
    f.git(f.root, "config", "--local", key, value);
    const fresh = new TaskWorktrees({ root: f.root, stateFile: join(f.dir, "other.json"), applies: () => true, deny: () => [], protectInstructions: () => false });
    const available = fresh.available();
    expect(available.ok, key).toBe(false);
    expect(available.ok ? "" : available.reason, key).toContain("will not run git with it");
  }
});

test("only the ls-remote probe and the push keep the credential helper; every other git call clears it", async () => {
  const f = fixture();
  const bin = join(f.dir, "bin"), log = join(f.dir, "git.log"), real = Bun.which("git")!;
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${real}" "$@"\n`); chmodSync(join(bin, "git"), 0o755);
  const made = f.worktrees.create({ peer: "pi", task: 7 }); if (!made.ok) throw new Error(made.reason);
  writeFileSync(join(made.path, "a.txt"), "edit\n");
  const path = process.env.PATH; process.env.PATH = `${bin}:${path}`;
  try { expect(await f.worktrees.commitAndPush({ peer: "pi", task: 7, title: "t" })).toMatchObject({ ok: true }); } finally { process.env.PATH = path; }
  const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const keeps = (line: string) => !line.includes("credential.helper=");
  const network = lines.filter(line => / (ls-remote|push) /.test(line));
  expect(network.length).toBeGreaterThanOrEqual(2);
  for (const line of network) expect(keeps(line), line).toBe(true);
  for (const line of lines.filter(line => !network.includes(line))) expect(keeps(line), line).toBe(false);
});
