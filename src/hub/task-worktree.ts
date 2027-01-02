import { spawn } from "node:child_process";
import { manageMerge, resolutionRefusal, validMerge, type PreparedMerge, type WorktreeMergeInput, type WorktreeMergeResult } from "./task-worktree-merge.ts";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDenied } from "../local/deny.ts";
import { childEnv } from "./child-process.ts";
import type { PeerId } from "./envelope.ts";
import { hubGitArgv, hubGitEnv, hubGitSync } from "./git.ts";
import { grantablePath } from "./permission-paths.ts";
import { realPath } from "./project.ts";
import type { DependencyPreparation } from "../pi/task-dependencies.ts";

/**
 * #1115: a hub-sandboxed peer (Pi, the local worker) cannot run `git worktree add` or commit, because its profile refuses `.git` writes that
 * matter (#270). The hub makes the task worktree for it at the fixed root `.worktrees/<peer>-<task>`, the peer edits files there, and the hub
 * stages, commits and pushes at `hub_task_done` or before an isolated check. The sandbox profile is NOT changed. It already lets a sandboxed command write
 * `.git/worktrees/<name>/{HEAD,index}` and `.git/refs/heads` (#864 only closes config, hooks, commondir and packs), so this module never trusts
 * what the peer could have written there: the base commit is recorded at creation, and a hub commit needs the worktree still registered at
 * its path, HEAD still the task branch, and the branch tip still the recorded base (or the hub's own previous commit).
 */
const PEER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_PATHS = 512;
const GIT_TIMEOUT_MS = 30_000, PUSH_TIMEOUT_MS = 90_000, AVAILABLE_TTL_MS = 30_000;
/** The two `ls-remote` probes answer in seconds or not at all: their own bound, so a slow remote costs a probe rather than most of a push's 90 s. */
const PROBE_TIMEOUT_MS = 20_000;
/** Repository configuration that would make a hub git call run a program, read through a helper or reach another remote. The #845 host path refuses the same keys. */
const CONFIG_REFUSED = "^(include\\.path|includeif\\..*\\.path|extensions\\.partialclone|remote\\..*\\.promisor|filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(command|textconv)|core\\.(sshcommand|gitproxy)|remote\\.origin\\.(vcs|proxy|receivepack|push|mirror)|push\\.pushoption|credential\\..*|core\\.askpass|url\\..*\\.(insteadof|pushinsteadof)|remote\\..*\\.uploadpack|remote\\..*\\.pushurl)$";

// used-by: test/task-worktree.test.ts
export const taskWorktreePath = (root: string, peer: PeerId, task: number): string => join(root, ".worktrees", `${peer}-${task}`);
// used-by: test/task-worktree.test.ts
export const taskWorktreeBranch = (peer: PeerId, task: number): string => `task/${task}-${peer}`;

/** Preview only. Two candidates for the same task and peer must still have distinct targets. */
export function attemptTarget(root: string, peer: PeerId, task: number, attempt: number) {
  const suffix = `.attempt-${attempt}`;
  return { path: taskWorktreePath(root, peer, task) + suffix, branch: taskWorktreeBranch(peer, task) + suffix };
}

interface TaskWorktreeEntry { peer: string; task: number; path: string; branch: string; base: string; /** The hub's own last commit on the branch, once it made one. */ head?: string; merge?: PreparedMerge }
type TaskWorktreeAvailability = { ok: true } | { ok: false; reason: string; next: string };
type TaskWorktreeResult = { ok: true; path: string; branch: string; base: string; created: boolean } | { ok: false; reason: string };
// used-by: test/task-worktree-moved-branch-2002.test.ts
export type TaskWorktreeCommit = { ok: true; commit: string; branch: string; pushed: boolean; note?: string } | { ok: false; reason: string; commit?: string; uncertain?: true };
interface CommitInput { peer: PeerId; task: number; title: string; current?: () => boolean; forCheck?: boolean }
interface TaskWorktreeRemoval { removed: boolean; branchDeleted: boolean; kept?: string }

export interface TaskWorktreePort {
  /** Only a peer whose own sandbox cannot make the worktree is served by the hub; every other peer keeps making its own. */
  applies(peer: PeerId): boolean;
  available(): TaskWorktreeAvailability;
  create(input: { peer: PeerId; task: number }): TaskWorktreeResult;
  describe(peer: PeerId, task: number): Pick<TaskWorktreeEntry, "path" | "branch" | "base"> | undefined;
  merge?(input: WorktreeMergeInput): Promise<WorktreeMergeResult>;
  recordedHead?(peer: PeerId, task: number): string | undefined;
  /** Escalation needs to distinguish an empty registration from an unreadable registry. */
  registration?(task: number): "held" | "absent" | "unknown";
  prepareDependencies?(input: { peer: PeerId; task: number; current: () => boolean }): Promise<void>;
  preparesDependencies?(peer: PeerId): boolean;
  dependencyState?(peer: PeerId, task: number): DependencyPreparation | undefined;
  commitAndPush(input: CommitInput): Promise<TaskWorktreeCommit>;
  remove(input: { peer: PeerId; task: number }): TaskWorktreeRemoval;
}

/**
 * Whether the hub may push for this project, from the GitHub repository it learned at startup (`expected`) and the URLs `origin` has now. `undefined` means the project has no GitHub
 * origin the hub trusts, so the hub commits and does not push; `false` means an origin that is not this project's repository (changed since startup), which refuses the push.
 */
export function originVerdict(expected: string | undefined, urls: string[], repositoryOf: (url: string) => string | undefined): boolean | undefined {
  if (!expected) return undefined;
  const wanted = expected.toLowerCase();
  return urls.length > 0 && urls.length <= 16 && urls.every(url => repositoryOf(url)?.toLowerCase() === wanted);
}

interface TaskWorktreeOptions {
  /** The project root: the repository's top level, and the sandbox root of every hub-sandboxed peer. */
  root: string;
  /** Hub-owned record file, outside anything a peer's sandbox may write (`.agenthub` is refused to it, #270). */
  stateFile: string;
  applies: (peer: PeerId) => boolean;
  deny: () => string[];
  protectInstructions: () => boolean;
  /** `originVerdict`: true pushes, false refuses, undefined (or no callback) commits without pushing. */
  pushAllowed?: (urls: string[]) => boolean | undefined;
  now?: () => number;
  /**
   * Test seam: the bound of the two `ls-remote` probes, so a test can make one that cannot answer give up quickly instead of waiting out
   * PROBE_TIMEOUT_MS. Production leaves it unset; nothing else may shorten a probe, and a push never uses this bound (#2002 S1c).
   */
  probeTimeoutMs?: number;
  /** Test seam: runs after the staged change was validated and before the hub commits it, where a sandboxed peer could race the worktree's own index. */
  beforeCommit?: () => void;
  /**
   * Where a failed git step is reported: the step, its exit status and a fixed category, never the command's own stderr (#2002 S1b).
   * A peer can make git print whatever it likes, so the text stays out of the log and out of every refusal.
   */
  log?: (line: string) => void;
}

interface Run { status: number | null; stdout: string; stderr: string }
/** What a failed step's log line may name: the peer and the task number, and nothing a peer wrote. */
interface TaskLogIds { peer: PeerId; task: number }
const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
/** Peer-written bytes never reach an error text whole: bounded and without control characters. */
const shown = (text: string, limit = 160): string => clean(text).slice(0, limit);
/** The git steps whose failure the hub logs. Each answers with the categories that step can actually produce. */
type TaskWorktreeStep = "stage" | "commit" | "probe" | "push";
/**
 * The only part of a failed git step that may travel: a fixed category chosen from git's own wording, drawn from the words that step can print, so
 * the same output cannot be labelled as a failure the step did not have (a push is refused as non-fast-forward; a probe is not). Everything else git
 * printed (paths, a remote's message, a hook's output) stays out, because a peer or an origin can put arbitrary text there.
 */
const FAILURE_PATTERNS: Record<TaskWorktreeStep, readonly (readonly [RegExp, string])[]> = {
  stage: [[/index\.lock|another git process|cannot lock ref|unable to create .*lock/, "lock"]],
  commit: [[/index\.lock|another git process|cannot lock ref|unable to create .*lock/, "lock"]],
  probe: [
    [/authentication failed|could not read username|permission denied|access denied|terminal prompts disabled/, "auth"],
    [/could not resolve host|connection refused|connection timed out|network is unreachable|operation timed out|tls|ssl/, "network"],
    [/not a git repository|does not appear to be a git repository/, "repository"],
  ],
  push: [
    [/non-fast-forward|fetch first|\[rejected\]|stale info/, "rejected"],
    [/not a git repository|does not appear to be a git repository/, "repository"],
    [/authentication failed|could not read username|permission denied|access denied|terminal prompts disabled/, "auth"],
    [/could not resolve host|connection refused|connection timed out|network is unreachable|operation timed out|tls|ssl/, "network"],
  ],
};
// used-by: test/task-worktree-refile-2002.test.ts
export function gitFailureCategory(step: TaskWorktreeStep, text: string): string {
  const t = text.toLowerCase();
  for (const [pattern, category] of FAILURE_PATTERNS[step]) if (pattern.test(t)) return category;
  return "other";
}

export class TaskWorktrees implements TaskWorktreePort {
  private readonly root: string;
  private chain: Promise<unknown> = Promise.resolve();
  private cached?: { at: number; value: TaskWorktreeAvailability };
  private dependencyPreparers = new Map<PeerId, (cwd: string, current: () => boolean, base: string) => Promise<DependencyPreparation>>();
  private dependencyRuns = new Map<string, Promise<void>>();
  private dependencyStates = new Map<string, { path: string; state: DependencyPreparation }>();
  constructor(private readonly o: TaskWorktreeOptions) { this.root = realPath(o.root); }

  applies = (peer: PeerId): boolean => this.o.applies(peer);

  /** Host adapter registration only; a peer/tool cannot choose an installer or environment. */
  registerDependencyPreparation(peer: PeerId, prepare: (cwd: string, current: () => boolean, base: string) => Promise<DependencyPreparation>): void {
    this.dependencyPreparers.set(peer, prepare);
  }
  preparesDependencies = (peer: PeerId): boolean => this.dependencyPreparers.has(peer);

  prepareDependencies(input: { peer: PeerId; task: number; current: () => boolean }): Promise<void> {
    const { peer, task, current } = input, prepare = this.dependencyPreparers.get(peer), entry = this.describe(peer, task);
    if (!prepare || !entry || !current()) return Promise.resolve();
    const key = this.key(peer, task), running = this.dependencyRuns.get(key);
    // A repeated accept may supersede the running request's authority. Serialize
    // installs, then prepare under this caller instead of adopting its stale run.
    if (running) return running.then(() => current() ? this.prepareDependencies(input) : undefined);
    this.dependencyStates.delete(key);
    const run = (async () => {
      let state: DependencyPreparation;
      try { state = await prepare(entry.path, current, entry.base); }
      catch { state = { ready: false, reason: "install failed" }; }
      if (current() && this.describe(peer, task)?.path === entry.path) this.dependencyStates.set(key, { path: entry.path, state });
    })().finally(() => { if (this.dependencyRuns.get(key) === run) this.dependencyRuns.delete(key); });
    this.dependencyRuns.set(key, run);
    return run;
  }

  dependencyState(peer: PeerId, task: number): DependencyPreparation | undefined {
    const saved = this.dependencyStates.get(this.key(peer, task));
    return saved && this.describe(peer, task)?.path === saved.path ? saved.state : undefined;
  }

  /** `extra` is merged after the isolation, which strips GIT_INDEX_FILE: only the hub's own private index passes through it. */
  private git(args: string[], cwd = this.root, timeout = GIT_TIMEOUT_MS, extra: Record<string, string> = {}): Run {
    const run = hubGitSync(["-C", cwd, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { encoding: "buffer", timeout, maxBuffer: 8 * 1024 * 1024, env: { ...hubGitEnv(childEnv(), { repositoryIsolation: true }), ...extra } });
    // Path records must round-trip byte-for-byte. A replacement character could alias another filename.
    const status = run.error ? null : run.status;
    let stdout = "";
    if (status === 0 || status === 1 && args.includes("merge-tree")) {
      try { stdout = new TextDecoder("utf-8", { fatal: args.includes("-z"), ignoreBOM: true }).decode(run.stdout); }
      catch { return { status: null, stdout: "", stderr: "" }; }
    }
    return { status, stdout, stderr: String(run.stderr ?? "") };
  }
  private gitAsync(args: string[], cwd: string, timeoutMs: number, extra: Record<string, string> = {}, credentials = false, input?: string): Promise<Run> {
    return new Promise(resolve => {
      // Only the network calls (the ls-remote probes and the push) keep the person's credential helper; every other call clears it. CONFIG_REFUSED keeps a repository from supplying its own.
      const argv = hubGitArgv(["-C", cwd, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { credentials });
      // `input`, when given, is written to the command's stdin: `git patch-id` reads a patch there and nowhere else (#2002 S2).
      const child = spawn(argv[0]!, argv.slice(1), { env: { ...hubGitEnv(childEnv(), { repositoryIsolation: true }), ...extra }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: true });
      const out = child.stdout!, err = child.stderr!;
      let stdout = "", stderr = "", done = false;
      const finish = (status: number | null) => { if (done) return; done = true; clearTimeout(timer); resolve({ status, stdout, stderr }); };
      const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); } finish(null); }, timeoutMs);
      out.setEncoding("utf8"); err.setEncoding("utf8");
      out.on("data", chunk => { if (stdout.length < 8 * 1024 * 1024) stdout += chunk; });
      err.on("data", chunk => { if (stderr.length < 64 * 1024) stderr += chunk; });
      child.once("error", () => finish(null));
      child.once("close", code => finish(code));
      if (input !== undefined && child.stdin) { child.stdin.on("error", () => { /* the command may close stdin early; the exit status is the answer */ }); child.stdin.end(input); }
    });
  }

  private readRecords(): Record<string, TaskWorktreeEntry> {
    let text: string;
    try { text = readFileSync(this.o.stateFile, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error("the task worktree record file is unreadable; the person can delete it after checking .worktrees");
    }
    try {
      const parsed = JSON.parse(text) as Record<string, TaskWorktreeEntry>;
      for (const entry of Object.values(parsed)) if (!PEER.test(entry.peer) || !Number.isSafeInteger(entry.task) || !SHA.test(entry.base) || (entry.head !== undefined && !SHA.test(entry.head)) || (entry.merge !== undefined && !validMerge(entry.merge, entry.head, MAX_PATHS))) throw new Error("bad record");
      return parsed;
    } catch { throw new Error("the task worktree record file is malformed; the person can delete it after checking .worktrees"); }
  }
  private writeRecords(records: Record<string, TaskWorktreeEntry>): void {
    mkdirSync(dirname(this.o.stateFile), { recursive: true, mode: 0o700 });
    const temporary = `${this.o.stateFile}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(records), { mode: 0o600 });
    renameSync(temporary, this.o.stateFile);
  }
  /**
   * Every record change reads the file fresh and writes it back in one synchronous step, so a change made while another call awaits git is never overwritten by an older
   * snapshot of the file (create, commit and remove all go through it).
   */
  private mutate<T>(change: (records: Record<string, TaskWorktreeEntry>) => T): T {
    const records = this.readRecords();
    const result = change(records);
    this.writeRecords(records);
    return result;
  }
  private key = (peer: PeerId, task: number) => `${peer}-${task}`;

  /** The probe bound in force: PROBE_TIMEOUT_MS unless a test supplied one through the options seam. */
  private probeBound(): number { return this.o.probeTimeoutMs ?? PROBE_TIMEOUT_MS; }

  /**
   * Whether the REPOSITORY's own configuration lets the hub run git on it (F-worktree-config-scope). The guard is against configuration a repository or a peer can plant:
   * the shared `.git/config` (`--local`, which a linked worktree reads too) and, where `extensions.worktreeConfig` is on, the worktree's own `config.worktree`. The person's
   * global and system config is theirs and is left alone: git-lfs alone puts `filter.lfs.*` there on most machines, and refusing it would switch the feature off for them.
   * The hardened git helper's isolation still applies to that config.
   */
  private configProblem(cwd: string): string | undefined {
    const scopes: string[][] = [["--local"]];
    const extension = this.git(["config", "--local", "--type=bool", "--get", "extensions.worktreeConfig"], cwd);
    if (extension.status !== 0 && extension.status !== 1) return "the repository configuration could not be read";
    if (extension.status === 0 && extension.stdout.trim() === "true") scopes.push(["--worktree"]);
    for (const scope of scopes) {
      const found = this.git(["config", ...scope, "--get-regexp", CONFIG_REFUSED], cwd);
      if (found.status === 0 && found.stdout.trim()) return `the repository configuration names a helper, filter, include or remote override (${shown(found.stdout.split("\n")[0] ?? "", 60)}); the hub will not run git with it. Ask the person to remove it, or run this work with a peer that makes its own worktree`;
      if (found.status !== 0 && found.status !== 1) return "the repository configuration could not be read";
    }
    return undefined;
  }

  /** Whether the hub can make a worktree here: read-only, cached for 30 seconds, so a status read never waits on git twice. */
  available(): TaskWorktreeAvailability {
    const now = (this.o.now ?? Date.now)();
    if (this.cached && now - this.cached.at < AVAILABLE_TTL_MS) return this.cached.value;
    const value = this.probe();
    this.cached = { at: now, value };
    return value;
  }
  private probe(): TaskWorktreeAvailability {
    const no = (reason: string, next: string): TaskWorktreeAvailability => ({ ok: false, reason, next });
    const top = this.git(["rev-parse", "--show-toplevel"]);
    if (top.status !== 0) return no("the project is not a git repository", "run `git init` there, or use a peer that does not need a worktree");
    let toplevel: string;
    try { toplevel = realPath(top.stdout.trim()); } catch { return no("the repository root could not be resolved", "check the project directory"); }
    if (toplevel !== this.root) return no("the project root is not the repository root", "start the hub in the repository's top directory");
    if (this.git(["rev-parse", "--is-bare-repository"]).stdout.trim() === "true") return no("the repository is bare", "use a non-bare checkout");
    if (!this.base()) return no("the repository has no commit to branch from", "make a first commit");
    try { const info = lstatSync(join(this.root, ".worktrees")); if (info.isSymbolicLink() || !info.isDirectory()) return no(".worktrees is not a plain directory", "replace it with a real directory"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return no(".worktrees could not be inspected", "check its permissions"); }
    const config = this.configProblem(this.root);
    return config ? no(config, "see the cause") : { ok: true };
  }
  /** `origin/HEAD` when the repository has one, else the main checkout's HEAD. No fetch: the hub's network calls stay with the push. */
  private base(): string | undefined {
    for (const ref of ["refs/remotes/origin/HEAD", "HEAD"]) {
      const out = this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      const sha = out.stdout.trim();
      if (out.status === 0 && SHA.test(sha)) return sha;
    }
    return undefined;
  }
  private tip(branch: string): string | undefined {
    const out = this.git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    return out.status === 0 && SHA.test(out.stdout.trim()) ? out.stdout.trim() : undefined;
  }

  /**
   * #2002 S2: the stable id of one commit's own change, `git patch-id --stable` over the diff against its parent. Two commits with the same id
   * carry the same patch on whatever base they sit on, which is what a rebase that resolved a conflict elsewhere leaves behind. Undefined when
   * either step fails or the commit has no parent, so a caller refuses rather than accepting a move it could not compare.
   */
  private async patchId(sha: string): Promise<string | undefined> {
    const parent = this.git(["rev-parse", "--verify", "--quiet", `${sha}^`]).stdout.trim();
    if (!SHA.test(parent)) return undefined;
    const diff = this.git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--binary", parent, sha], this.root);
    if (diff.status !== 0) return undefined;
    const run = await this.gitAsync(["patch-id", "--stable"], this.root, GIT_TIMEOUT_MS, {}, false, diff.stdout);
    const id = run.status === 0 ? (run.stdout.trim().split(/\s+/)[0] ?? "") : "";
    return SHA.test(id) ? id : undefined;
  }

  private async samePatch(recorded: string, moved: string): Promise<boolean> {
    const [was, now] = await Promise.all([this.patchId(recorded), this.patchId(moved)]);
    return was !== undefined && now !== undefined && was === now;
  }

  /**
   * #2002 S2: a moved tip is a rebase only when the history under it is already published. The tip's parent must be an ancestor of origin's default
   * branch, so nothing a peer inserted below the tip can ride along: the patch-id check reads one commit, and only this one covers the rest of the
   * branch. False when the default branch, the parent or the ancestry cannot be read, so a caller refuses rather than accepting a move it could not check.
   */
  private async rebasedOntoDefault(tip: string, ids: TaskLogIds): Promise<boolean> {
    const parent = this.git(["rev-parse", "--verify", "--quiet", `${tip}^`]).stdout.trim();
    if (!SHA.test(parent)) return false;
    const run = await this.gitAsync(["ls-remote", "--symref", "origin", "HEAD"], this.root, this.probeBound(), {}, true);
    if (run.status !== 0) { this.logged("probe", run, ids); return false; }
    const lines = run.stdout.split("\n").map(line => line.trim()).filter(Boolean);
    // `git ls-remote --symref origin HEAD` answers `ref: refs/heads/<default> HEAD` and then that branch's commit; a remote that names no default branch answers neither.
    const named = lines.some(line => /^ref:\s+refs\/heads\/\S+\s+HEAD$/.test(line));
    const defaultTip = lines.find(line => /^[0-9a-f]{40}\s+HEAD$/.test(line))?.split(/\s+/)[0] ?? "";
    if (!named || !SHA.test(defaultTip)) return false;
    return this.git(["merge-base", "--is-ancestor", parent, defaultTip]).status === 0;
  }

  /** One log line per failed step: the peer and task ids, the step, the exit status and that step's fixed category. Never the command's stderr, never a peer's text. */
  private logged(step: TaskWorktreeStep, run: Run, ids: TaskLogIds): void {
    try { this.o.log?.(`task worktree ${ids.peer}#${ids.task} ${step}: exit ${run.status ?? "none"}, ${gitFailureCategory(step, run.stderr)}`); } catch { /* a log sink that throws must not change the outcome */ }
  }

  /**
   * The commit `origin` has for exactly this branch, read through the one ref name and nothing else (never a glob, a tag or another branch).
   * Undefined when the read fails, so a caller pushes rather than trusting a probe it could not make.
   */
  private async remoteHead(path: string, branch: string, ids: TaskLogIds): Promise<string | undefined> {
    const run = await this.gitAsync(["ls-remote", "origin", `refs/heads/${branch}`], path, this.probeBound(), {}, true);
    if (run.status !== 0) { this.logged("probe", run, ids); return undefined; }
    const lines = run.stdout.split("\n").map(line => line.trim()).filter(Boolean);
    // `ls-remote` matches its pattern against the tail of a ref, so a remote branch named `x/refs/heads/<branch>` answers this query too. Only a line
    // whose whole ref is this branch counts, and two of them mean the remote gave no single answer.
    const exact = lines.map(line => line.split(/\s+/)).filter(fields => fields[1] === `refs/heads/${branch}`);
    if (exact.length !== 1) return undefined;
    const sha = exact[0]![0] ?? "";
    return SHA.test(sha) ? sha : undefined;
  }

  registration(task: number): "held" | "absent" | "unknown" {
    try {
      const records = this.readRecords();
      if (!records || typeof records !== "object" || Array.isArray(records)) return "unknown";
      for (const [key, row] of Object.entries(records)) {
        if (key !== this.key(row.peer, row.task)) return "unknown";
        if (row.task === task) return "held";
      }
      return "absent";
    } catch { return "unknown"; }
  }

  describe(peer: PeerId, task: number): Pick<TaskWorktreeEntry, "path" | "branch" | "base"> | undefined {
    try { const entry = this.readRecords()[this.key(peer, task)]; return entry ? { path: entry.path, branch: entry.branch, base: entry.base } : undefined; } catch { return undefined; }
  }

  create(input: { peer: PeerId; task: number }): TaskWorktreeResult {
    const { peer, task } = input;
    const fail = (reason: string): TaskWorktreeResult => ({ ok: false, reason });
    if (!PEER.test(peer) || !Number.isSafeInteger(task) || task < 1) return fail("the peer or task id cannot name a worktree");
    let records: Record<string, TaskWorktreeEntry>;
    try { records = this.readRecords(); } catch (error) { return fail((error as Error).message); }
    const path = taskWorktreePath(this.root, peer, task), branch = taskWorktreeBranch(peer, task);
    const existing = records[this.key(peer, task)];
    if (existing) {
      // A repeated accept of the same task: the worktree is the one made before, never a second one.
      try { if (!lstatSync(existing.path).isDirectory()) throw new Error("not a directory"); } catch { return fail(`the recorded worktree ${existing.path} is missing; decline the task so the hub clears it, then accept it again`); }
      return { ok: true, path: existing.path, branch: existing.branch, base: existing.base, created: false };
    }
    this.cached = undefined;
    const avail = this.available();
    if (!avail.ok) return fail(`${avail.reason}; ${avail.next}`);
    if (this.tip(branch)) return fail(`the branch ${branch} already exists; delete it or decline the task so the person can clear it`);
    try { lstatSync(path); return fail(`${path} already exists; remove it or decline the task so the person can clear it`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return fail(`${path} could not be inspected`); }
    const base = this.base();
    if (!base) return fail("the repository has no commit to branch from");
    try { mkdirSync(join(this.root, ".worktrees"), { recursive: true }); } catch { return fail(".worktrees could not be created; check the project directory permissions"); }
    const added = this.git(["worktree", "add", "--quiet", "-b", branch, path, base]);
    // The tree and branch are the hub's own, a moment old, with nothing a peer wrote: `--force` here only clears a half-made one.
    const undo = () => { this.git(["worktree", "remove", "--force", path]); this.git(["branch", "-D", branch]); this.git(["worktree", "prune"]); };
    if (added.status !== 0) { undo(); return fail(`git worktree add failed: ${shown(added.stderr)}`); }
    const head = this.git(["rev-parse", "HEAD"], path).stdout.trim(), symbolic = this.git(["symbolic-ref", "-q", "HEAD"], path).stdout.trim();
    if (head !== base || symbolic !== `refs/heads/${branch}` || this.tip(branch) !== base) { undo(); return fail("the new worktree did not come up on the expected base; nothing was kept"); }
    try { this.mutate(current => { current[this.key(peer, task)] = { peer, task, path, branch, base }; }); } catch { undo(); return fail("the worktree record could not be written; nothing was kept"); }
    return { ok: true, path, branch, base, created: true };
  }

  recordedHead(peer: PeerId, task: number): string | undefined {
    try { return this.readRecords()[this.key(peer, task)]?.head; } catch { return undefined; }
  }

  private originUrls(path: string): string[] | undefined {
    const urls: string[] = [];
    for (const flags of [[], ["--push"]]) {
      const answer = this.git(["remote", "get-url", ...flags, "--all", "origin"], path);
      if (answer.status !== 0) return;
      const lines = answer.stdout.replace(/\n$/, "").split("\n");
      if (lines.some(url => !url.trim())) return;
      urls.push(...lines);
    }
    return urls;
  }

  merge(input: WorktreeMergeInput): Promise<WorktreeMergeResult> {
    const next = this.chain.then(() => this.mergeWorktree(input));
    this.chain = next.catch(() => undefined);
    return next.catch(() => ({ ok: false, reason: "the managed merge state could not be read or written. Inspect the worktree before retrying" }));
  }

  private async mergeWorktree(input: WorktreeMergeInput): Promise<WorktreeMergeResult> {
    const { peer, task } = input, key = this.key(peer, task);
    const entry = this.readRecords()[key];
    const fail = (reason: string): WorktreeMergeResult => ({ ok: false, reason, preEffect: true });
    if (!entry?.head || entry.peer !== peer || entry.task !== task || !input.current())
      return fail("the managed task has no current recorded head. Read hub_task_show and finish any pending push");
    const { path, branch, head } = entry;
    const current = () => {
      if (!input.current() || path !== taskWorktreePath(this.root, peer, task) || branch !== taskWorktreeBranch(peer, task)
        || realPath(path) !== path || this.tip(branch) !== head || this.recordedHead(peer, task) !== head) return false;
      const symbolic = this.git(["symbolic-ref", "-q", "HEAD"], path);
      const listed = this.git(["worktree", "list", "--porcelain", "-z"]);
      return symbolic.status === 0 && symbolic.stdout.trim() === "refs/heads/" + branch && listed.status === 0
        && listed.stdout.split("\0\0").some(block => {
          const fields = block.split("\0");
          return fields.includes("worktree " + path) && fields.includes("branch refs/heads/" + branch)
            && !fields.some(field => field.startsWith("prunable"));
        });
    };
    if (!current()) return fail("the managed branch or task changed. Read hub_task_show before retrying");
    // The configuration diagnostic may contain a local helper value. Never copy it to a Pi receipt.
    if (this.configProblem(path)) return fail("cannot verify the repository configuration for a managed merge. Ask the person to check the local Git configuration");
    // The worktree index is not a source of content. Even an index-only edit must veto preparation.
    if (input.action === "prepare" && !entry.merge && this.git(["diff-index", "--quiet", "--cached", "--no-ext-diff", "--no-textconv", head, "--"], path).status !== 0)
      return fail("the worktree has staged changes or an unreadable index. Save the work and retry");
    // A merge must never invoke a repository-selected driver, including one inherited from the checkout.
    if (this.git(["config", "--get-regexp", "^merge\\..*\\.driver$"], path).status !== 1)
      return fail("cannot rule out a custom merge driver. Check Git configuration before preparing the merge");
    let checked: string[] | undefined;
    const sameOrigin = () => {
      const now = this.originUrls(path);
      return !!now && now.length === checked?.length && now.every((url, i) => url === checked?.[i]) && this.o.pushAllowed?.(now) === true;
    };
    const fetch = async () => {
      const urls = this.originUrls(path);
      if (!urls || this.o.pushAllowed?.(urls) !== true || await this.remoteHead(path, branch, input) !== head || !current()) return;
      checked = urls;
      if (!sameOrigin()) return;
      const probe = await this.gitAsync(["ls-remote", "--symref", "origin", "HEAD"], path, this.probeBound(), {}, true);
      if (probe.status !== 0 || !current() || !sameOrigin()) return;
      const target = /^ref: (refs\/heads\/\S+)\tHEAD\n([a-f0-9]{40})\tHEAD\n?$/.exec(probe.stdout);
      if (!target) return;
      const fetched = await this.gitAsync(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "origin", target[2]!], path, PUSH_TIMEOUT_MS, {}, true);
      if (fetched.status !== 0 || !current() || !sameOrigin()) return;
      return target[2];
    };
    const index = join(dirname(this.o.stateFile), "task-merge-" + randomUUID()), own = { GIT_INDEX_FILE: index };
    try {
      const result = await manageMerge(input, { path, head, merge: entry.merge, current: () => current() && (!checked || sameOrigin()), fetch,
        git: args => this.git(args, path, GIT_TIMEOUT_MS, own),
        add: () => this.gitAsync(["add", "-A", "--", "."], path, GIT_TIMEOUT_MS, own),
        save: merge => this.mutate(records => { records[key] = { ...entry, merge }; }),
        limit: MAX_PATHS, deny: this.o.deny(), protect: this.o.protectInstructions() });
      // Undo restores content via a private index. Refresh only the worktree's
      // stat cache so an immediate decline sees clean files without git status.
      if (input.action === "undo" && input.confirm && result.ok && this.git(["update-index", "-q", "--refresh"], path).status !== 0)
        return { ok: false, reason: "undo restored the files but could not refresh the worktree index. Inspect the worktree before declining" };
      return result;
    } finally { rmSync(index, { force: true }); }
  }

  /** One hub commit at a time per worktree: a repeated or parallel check or `hub_task_done` queues behind the first. */
  commitAndPush(input: CommitInput): Promise<TaskWorktreeCommit> {
    const next = this.chain.then(() => this.commit(input), () => this.commit(input));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async commit(input: CommitInput): Promise<TaskWorktreeCommit> {
    const { peer, task } = input;
    const current = () => !input.current || input.current();
    let uncertain = false;
    const fail = (reason: string, commit?: string): TaskWorktreeCommit => ({ ok: false, reason, ...(commit ? { commit } : {}), ...(uncertain ? { uncertain: true as const } : {}) });
    if (!current()) return fail("task authority changed before the worktree commit");
    let records: Record<string, TaskWorktreeEntry>;
    try { records = this.readRecords(); } catch (error) { return fail((error as Error).message); }
    const entry = records[this.key(peer, task)];
    if (!entry) return fail("the hub made no worktree for this task");
    const { path, branch, base } = entry, expectedTip = entry.head ?? base;
    // 1. Registered at the fixed path, on the task branch, and the tip is where the hub left it. The peer can write HEAD and refs, so none of it is trusted unread.
    let real: string;
    try { real = realPath(path); } catch { return fail(`the worktree ${path} is missing; the hub cannot commit it. Decline the task so the hub clears it`); }
    if (real !== path) return fail(`the worktree path now resolves to ${shown(real)}, not ${path}; the hub will not commit it. Decline the task`);
    const listed = this.git(["worktree", "list", "--porcelain", "-z"]).stdout.split("\0\0").filter(Boolean).map(block => block.split("\0"));
    const mine = listed.find(fields => { const at = fields.find(f => f.startsWith("worktree "))?.slice(9); try { return !!at && realPath(at) === real; } catch { return false; } });
    if (!mine || mine.some(f => f === "prunable" || f.startsWith("prunable "))) return fail("the worktree is no longer registered with git; the hub will not commit it. Decline the task so the hub clears it");
    if (mine.find(f => f.startsWith("branch "))?.slice(7) !== `refs/heads/${branch}`) return fail(`the worktree is no longer on ${branch} (HEAD was changed); the hub will not commit it. Decline the task so the hub clears it`);
    if (this.git(["symbolic-ref", "-q", "HEAD"], path).stdout.trim() !== `refs/heads/${branch}`) return fail(`HEAD of the worktree is not ${branch}; the hub will not commit it. Decline the task so the hub clears it`);
    let tip = this.tip(branch), expected = expectedTip;
    const merge = entry.merge;
    if (merge?.updating) return fail("merge checkout was interrupted. Inspect the worktree and preview undo with hub_task_merge");
    if (merge && input.forCheck) return fail("finish or undo the prepared merge before starting a check");
    if (merge?.landing && tip === merge.landing) {
      // Restart after update-ref, before the normal registry update. Only the exact host-made commit can land.
      if (!current() || this.configProblem(path)) return fail("inspect the task and origin before retrying the merge push");
      this.mutate(records => { records[this.key(peer, task)] = { ...entry, head: tip, merge: undefined }; });
      return this.push(path, branch, tip, { peer, task }, current);
    }
    if (merge && tip !== expectedTip) return fail("the branch moved during a prepared merge. Restore the recorded tip before filing");
    if (tip !== expectedTip) {
      // #2002 S2: a moved branch is accepted only when the move added nothing of its own. The tip must carry the same patch as the commit the hub
      // recorded (`git patch-id --stable`, each against its own parent) and its base must already be on origin's default branch, which is the
      // rebase-onto-main that resolved a conflict outside the change; the patch-id reads one commit, so the ancestry check is what refuses a
      // commit a peer inserted below the tip. Anything else is refused with both checks named, exactly as every move was before this change.
      const same = tip !== undefined && entry.head !== undefined && await this.samePatch(entry.head, tip);
      if (!same || tip === undefined) return fail(`${branch} is at ${tip?.slice(0, 12) ?? "nothing"}, not at the commit the hub recorded (${expectedTip.slice(0, 12)}), and the git patch-id comparison of the two commits' ranges does not match; the peer must not move the branch with a different patch. The hub will not commit or push it. Decline the task so the hub clears it`);
      if (!await this.rebasedOntoDefault(tip, { peer, task })) return fail(`${branch} is at ${tip?.slice(0, 12) ?? "nothing"}, not at the commit the hub recorded (${expectedTip.slice(0, 12)}): its patch matches the hub's commit, but the rebased base must be on the default branch, and its parent is not on origin's default branch. Rebase ${branch} onto that branch and call hub_task_done again; any other move is refused`);
      try { this.mutate(current => { current[this.key(peer, task)] = { ...(current[this.key(peer, task)] ?? entry), head: tip! }; }); }
      catch { return fail("the branch moved with the same patch, but the hub could not record the new tip; call hub_task_done again"); }
      expected = tip!;
    }
    const problem = this.configProblem(path);
    if (problem) return fail(problem);
    // 2. The peer can write the worktree's own index (#864), so the hub never reads it: it builds a PRIVATE index in its state dir (outside every sandbox root) from the recorded tip,
    // adds the working tree to that, hashes it with write-tree, and validates and commits that exact tree. Swapping the worktree's index after the check cannot change what is committed.
    const index = join(dirname(this.o.stateFile), `task-index-${randomUUID()}`), own = { GIT_INDEX_FILE: index };
    try {
      if (this.git(["read-tree", merge?.tree ?? expected], path, GIT_TIMEOUT_MS, own).status !== 0) return fail("the hub's private index could not be built from the recorded commit");
      const added = await this.gitAsync(["add", "-A", "--", "."], path, GIT_TIMEOUT_MS, own);
      if (added.status !== 0) {
        this.logged("stage", added, { peer, task });
        // Pre-effect, so this is the whole answer the peer gets: the step and its status, a next step it can take, and the one place only the person can read.
        return fail(`staging the worktree failed (git add exited ${added.status ?? "none"}); nothing was committed. Check the worktree for a file the hub cannot read (a socket, an unreadable path or a broken link), then call hub_task_done again; if it repeats, decline the task and ask the person to read hub.log`);
      }
      const written = this.git(["write-tree"], path, GIT_TIMEOUT_MS, own), tree = written.stdout.trim();
      if (written.status !== 0 || !SHA.test(tree)) return fail("the staged tree could not be written");
      if (merge) {
        const reason = resolutionRefusal(args => this.git(args, path, GIT_TIMEOUT_MS, own), merge, tree);
        if (reason) return fail(reason);
      }
      const raw = this.git(["diff-tree", "-r", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", expected, tree], path);
      if (raw.status !== 0) return fail("the staged change could not be listed");
      const parts = raw.stdout.split("\0").filter(Boolean), changed: { mode: string; path: string }[] = [];
      for (let i = 0; i + 1 < parts.length; i += 2) { const meta = /^:(\d{6}) (\d{6}) /.exec(parts[i]!); if (!meta) return fail("the staged change has an unreadable entry"); changed.push({ mode: meta[2]!, path: parts[i + 1]! }); }
      if (!current()) return fail("task authority changed before the worktree commit");
      // Nothing new since the hub's own commit: this is a retry after a failed push, so push the commit it already made.
      if (!merge && !changed.length && entry.head) return this.push(path, branch, expected, { peer, task }, current);
      if (!merge && !changed.length) return fail(`no changes under ${path}: edit files there, then call hub_task_done again`);
      if (changed.length > MAX_PATHS) return fail(`${changed.length} paths changed, more than the ${MAX_PATHS} the hub commits for a sandboxed peer; split the work into smaller tasks`);
      // 3. The same path policy a person's grant uses: the denylist, the agent and hub write names, and (when the policy is on) the instruction files.
      const deny = this.o.deny(), protect = this.o.protectInstructions();
      const refused = changed.filter(c => c.mode === "160000" || isDenied(c.path, deny) || !grantablePath(path, join(path, c.path), c.path, protect));
      if (refused.length) return fail(`the hub will not commit ${refused.length} changed path${refused.length === 1 ? "" : "s"} (${refused.slice(0, 3).map(c => shown(c.path, 60)).join(", ")}): a secret, a git or hub or agent configuration name, a protected instruction file or a submodule. Revert ${refused.length === 1 ? "it" : "them"} in the worktree and call hub_task_done again`);
      this.o.beforeCommit?.();
      if (!current()) return fail("task authority changed before the worktree commit");
      // 4. The commit object is made from the validated tree by the hub (no hook, no signing, no index read), and the branch moves to it only if it still sits at the recorded tip.
      const title = shown(input.title, 200) || `task ${task}`;
      uncertain = true; // Git may have written an object or moved the branch even if a later step fails.
      const made = this.git(["-c", `user.name=${peer}`, "-c", `user.email=${peer}@agent-hub.invalid`, "-c", "commit.gpgSign=false", "commit-tree", tree, "-p", expected, ...(merge ? ["-p", merge.second] : []), "-m", title, "-m", `Task #${task} by ${peer}. Committed by the hub for a sandboxed peer.`], path), commit = made.stdout.trim();
      if (made.status !== 0 || !SHA.test(commit)) {
        this.logged("commit", made, { peer, task });
        return fail(`the hub could not make the commit (git commit-tree exited ${made.status ?? "none"}); nothing was committed. Call hub_task_done again; if it repeats, decline the task and ask the person to read hub.log`);
      }
      if (merge) this.mutate(records => { records[this.key(peer, task)] = { ...entry, merge: { ...merge, landing: commit } }; });
      if (this.git(["update-ref", `refs/heads/${branch}`, commit, expected], path).status !== 0) return fail(`${branch} moved while the hub was committing; nothing was kept. Decline the task so the hub clears it`);
      if (this.tip(branch) !== commit || this.git(["rev-parse", `${commit}^{tree}`], path).stdout.trim() !== tree) return fail("the commit did not land on the task branch as expected; the hub will not push it");
      // The worktree's own index (peer-writable) is brought in line with the new HEAD, and refreshed (read-tree leaves no stat data, so diff-index would call every file modified), so `git status`
      // there is clean and `remove` can tell finished work from uncommitted work. Nothing is ever committed from it.
      this.git(["read-tree", commit], path); this.git(["update-index", "-q", "--refresh"], path);
      try { this.mutate(current => { current[this.key(peer, task)] = { ...(current[this.key(peer, task)] ?? entry), head: commit, merge: undefined }; }); } catch { return fail("the commit was made but the hub could not record it; call hub_task_done again", commit); }
      return this.push(path, branch, commit, { peer, task }, current);
    } finally { rmSync(index, { force: true }); }
  }

  /** 5. One explicit refspec for this branch, only to an origin that is this project's repository. */
  private async push(path: string, branch: string, commit: string, ids: TaskLogIds, current: () => boolean): Promise<TaskWorktreeCommit> {
    const fail = (reason: string, sha?: string): TaskWorktreeCommit => ({ ok: false, reason, ...(sha ? { commit: sha } : {}), uncertain: true });
    if (!current()) return fail("task authority changed after the worktree commit; the commit was kept", commit);
    if (this.tip(branch) !== commit) return fail(`${branch} no longer points at the hub's commit ${commit.slice(0, 12)}; the hub will not push it. Decline the task so the hub clears it`);
    const urls = this.originUrls(path);
    const verdict = this.o.pushAllowed?.(urls ?? []);
    if (!urls && verdict !== undefined) return fail("origin URLs could not be read. Check origin and retry hub_task_done", commit);
    // No GitHub origin was configured when the hub started (a local repository, or another host): the commit is the result, and `hub_task_done` carries it without a push.
    // An origin that is not this project's repository (changed since startup, or two URLs that disagree) is refused with the commit kept.
    if (verdict === undefined) return { ok: true, commit, branch, pushed: false, note: "the project has no GitHub origin the hub trusts, so the branch was committed but not pushed" };
    if (verdict !== true) return fail(`committed ${commit.slice(0, 12)} on ${branch} but origin is not this project's repository, so nothing was pushed; ask the person to check the origin URL, then call hub_task_done again`, commit);
    // A re-file after a push that failed, or after a crash between the push and the record, finds the commit already on the remote: the branch is
    // published, so the result is the same as a push that just ran, and no second push is made (#2002 S1b, hub task 1380).
    const remote = await this.remoteHead(path, branch, ids);
    // Authority and the local tip are re-read after the probe's await: the worktree can be refused or the task reassigned while it runs.
    if (!current()) return fail("task authority changed after the worktree commit; the commit was kept", commit);
    if (this.tip(branch) !== commit) return fail(`${branch} no longer points at the hub's commit ${commit.slice(0, 12)}; the hub will not push it. Decline the task so the hub clears it`);
    if (urls) {
      const now = this.originUrls(path);
      if (!now || now.length !== urls.length || !now.every((url, i) => url === urls[i]) || this.o.pushAllowed?.(now) !== true)
        return fail("origin changed during the probe. Check origin before retrying hub_task_done", commit);
    }
    if (remote === commit) return { ok: true, commit, branch, pushed: true, note: "origin already had the commit, so the hub pushed nothing" };
    // The validated commit by SHA, never a ref name: what moves on the remote is exactly the commit the hub checked, whatever the local branch does next.
    const pushed = await this.gitAsync(["-c", "push.followTags=false", "-c", "remote.origin.mirror=false", "-c", "push.recurseSubmodules=no", "-c", "push.gpgSign=false", "push", "--no-verify", "origin", `${commit}:refs/heads/${branch}`], path, PUSH_TIMEOUT_MS, {}, true);
    // The cause stays a code (the caller words it from POST_EFFECT_CAUSE_TEXT); git's own output goes to the log as a category only.
    if (pushed.status !== 0) {
      this.logged("push", pushed, ids);
      return fail(`committed ${commit.slice(0, 12)} on ${branch} but the push did not complete (git push exited ${pushed.status ?? "none"}); the commit is kept, call hub_task_done again to retry the push; if it repeats, ask the person to check this machine's git credentials and this origin`, commit);
    }
    return { ok: true, commit, branch, pushed: true };
  }

  /**
   * Decline, cancel or a failed accept: remove the worktree and delete the branch, so no empty ref stays. A worktree with uncommitted work is
   * reported and kept, never force-removed, and a branch the hub committed to is kept (its commit may be pushed and under review).
   */
  remove(input: { peer: PeerId; task: number }): TaskWorktreeRemoval {
    const { peer, task } = input;
    this.dependencyStates.delete(this.key(peer, task));
    let records: Record<string, TaskWorktreeEntry>;
    try { records = this.readRecords(); } catch (error) { return { removed: false, branchDeleted: false, kept: (error as Error).message }; }
    const entry = records[this.key(peer, task)];
    if (!entry) return { removed: false, branchDeleted: false };
    const { path, branch, base } = entry;
    let present = true;
    try { lstatSync(path); } catch { present = false; }
    if (present) {
      const untracked = this.git(["ls-files", "--others", "--exclude-standard", "-z"], path);
      const changed = this.git(["diff-index", "--quiet", "--no-ext-diff", "--no-textconv", entry.head ?? base], path);
      const staged = this.git(["diff-index", "--cached", "--quiet", "--no-ext-diff", "--no-textconv", entry.head ?? base], path);
      if (untracked.status !== 0 || untracked.stdout.length || changed.status !== 0 || staged.status !== 0) {
        return { removed: false, branchDeleted: false, kept: `${path} has uncommitted changes or could not be checked, so it was kept with branch ${branch}; the person can review it, then run \`git worktree remove\` there` };
      }
      const gone = this.git(["worktree", "remove", path]);
      if (gone.status !== 0) return { removed: false, branchDeleted: false, kept: `${path} could not be removed (${shown(gone.stderr, 100)}); it was kept with branch ${branch}` };
    } else this.git(["worktree", "prune"]);
    let branchDeleted = false;
    const tip = this.tip(branch);
    if (tip === undefined) branchDeleted = true;
    else if (tip === base && entry.head === undefined) branchDeleted = this.git(["branch", "-D", branch]).status === 0;
    try { this.mutate(current => { delete current[this.key(peer, task)]; }); } catch { return { removed: true, branchDeleted, kept: "the worktree record could not be updated" }; }
    return { removed: true, branchDeleted, ...(branchDeleted ? {} : { kept: `branch ${branch} has the hub's commit and was kept` }) };
  }
}
