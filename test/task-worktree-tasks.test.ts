import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskOpPart1 } from "../src/hub/control/task-ops.ts";
import type { DaemonScope } from "../src/hub/control/scope.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { taskWait } from "../src/hub/task-sweep.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { TaskWorktrees } from "../src/hub/task-worktree.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { POST_EFFECT_CAUSE_TEXT, PostEffectFailure, PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { taskToolError } from "../src/adapters/local-worker.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import type { Envelope } from "../src/hub/envelope.ts";

// #1115: Tasks.accept makes the hub-sandboxed owner's worktree before any write, a refusal leaves no ref, decline and cancel clear it, and hub_task_done carries the hub's commit.
class Peer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(_envs: Envelope[]) {}
}
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function rig(options: { pushed?: boolean; gh?: SdlcGh; mode?: "off" | "advise"; turnFree?: boolean; checks?: string[]; arevReview?: boolean; inspectSpecs?: ConstructorParameters<typeof Tasks>[0]["inspectSpecs"] } = {}) {
  const base = mkdtempSync(join(tmpdir(), "ahub-task-worktree-tasks-")); cleanup.push(() => rmSync(base, { recursive: true, force: true })); // registered before anything can throw
  const dir = realPath(base), cwd = join(dir, "project"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state); mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\"]\n");
  const git = (...args: string[]): string => {
    const run = hubGitSync(["-C", cwd, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git("init", "-q", "-b", "main"); git("config", "core.excludesFile", "/dev/null");
  writeFileSync(join(cwd, "a.txt"), "a\n"); writeFileSync(join(cwd, ".gitignore"), ".worktrees/\n.agenthub/\n"); git("add", "-A"); git("commit", "-qm", "base");
  const board = new Board(join(state, "hub.db")), bus = new Bus({ batchMs: 0 }), notices: string[] = [];
  cleanup.push(() => { bus.closeJournal(); board.close(); });
  for (const id of ["pi", "codex"]) { const peer = new Peer(id); bus.add(peer); await peer.start(); }
  const worktrees = new TaskWorktrees({ root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi" || peer === "local", deny: () => [], protectInstructions: () => false });
  if (options.pushed) git("remote", "add", "origin", "https://github.com/example/repo.git");
  const port = options.pushed ? {
    applies: worktrees.applies, available: () => worktrees.available(), create: worktrees.create.bind(worktrees), describe: worktrees.describe.bind(worktrees), remove: worktrees.remove.bind(worktrees),
    commitAndPush: async (input: Parameters<TaskWorktrees["commitAndPush"]>[0]) => { const result = await worktrees.commitAndPush(input); return result.ok ? { ...result, pushed: true } : result; },
  } : worktrees;
  let lifecycleMode: "off" | "advise" | "enforce" = options.mode ?? "off";
  const tasks = new Tasks({ cwd, board, bus, inspectSpecs: options.inspectSpecs, project: "fixture", roles: { claude: ["planner"] }, routing: () => loadRouting(cwd), notify: line => notices.push(line), wipLimit: () => 5,
    ...(options.pushed ? { repository: "example/repo" } : {}), sdlc: { config: () => sdlcConfig({ mode: lifecycleMode, ...(options.checks ? { required_checks: options.checks } : {}) }), ...(options.gh ? { gh: options.gh } : {}) }, taskWorktree: port, arevReview: options.arevReview,
    ...(options.turnFree ? { turnFree: () => true, capable: () => true, idle: () => false, treeHash: () => "same", integrationFacts: () => ({ id: "facts", text: "facts" }), factsCurrent: () => true } : {}),
    capabilities: () => ({ pi: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true } }) });
  const offer = (owner: string, signals: string[] = ["needs_worktree"], cls: "implement" | "bulk_edit" | "test" | "summarize" | "triage" | "review" | "plan" = "implement") => { const row = board.propose("user", { title: "raise the pin", class: cls, signals: signals as any }); board.update(row.id, "user", "assigned", { owner }); return row; };
  return { cwd, state, board, tasks, worktrees, notices, git, offer, enforce: () => { lifecycleMode = "enforce"; }, branches: () => git("for-each-ref", "--format=%(refname)", "refs/heads/task/") };
}

test("accepting worktree work as a hub-sandboxed peer makes the worktree on the task branch before the accept, and the answer says where to edit", async () => {
  const f = await rig();
  const row = f.offer("pi");
  const task = f.tasks.accept("pi", row.id);
  expect(task.state).toBe("in_progress");
  const path = join(f.cwd, ".worktrees", `pi-${row.id}`);
  expect(existsSync(join(path, "a.txt"))).toBe(true);
  expect(f.git("-C", path, "symbolic-ref", "HEAD")).toBe(`refs/heads/task/${row.id}-pi`);
  expect(f.tasks.worktreeNote(task, "pi")).toContain(`the hub made ${path} on branch task/${row.id}-pi`);
  expect(f.tasks.worktreeNote(task, "pi")).toContain("do not run git");
  expect(f.tasks.accept("pi", row.id).state).toBe("in_progress"); // a repeated accept reuses it
  expect(f.branches()).toBe(`refs/heads/task/${row.id}-pi`);
});

for (const mode of ["off", "advise"] as const) test(`managed pushed worktree opens a draft PR and records its verified identity only on done (${mode})`, async () => {
  let f: Awaited<ReturnType<typeof rig>>, state: "missing" | "draft" | "ready" = "missing"; const calls: string[][] = [];
  const gh: SdlcGh = async args => {
    calls.push(args);
    if (args[1] === "graphql" && args.some(arg => arg.includes("reviewThreads(first:20)"))) {
      const head = f.git("rev-parse", "task/1-pi");
      const pullRequest = {
        number: 32, headRefName: "task/1-pi", headRefOid: head, state: "OPEN", isDraft: true, isCrossRepository: false,
        headRepository: { nameWithOwner: "example/repo" },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
      };
      return { code: 0, stdout: JSON.stringify({ data: { repository: { nameWithOwner: "example/repo", pullRequest } } }) };
    }
    if (args[0] === "api") return { code: 0, stdout: "main" };
    if (args[1] === "create") { state = "draft"; return { code: 0, stdout: "" }; }
    if (args[1] === "ready") { state = "ready"; return { code: 0, stdout: "" }; }
    return { code: 0, stdout: JSON.stringify(state === "missing" ? [] : [{ number: 32, state: "OPEN", headRefName: "task/1-pi", headRefOid: f.git("rev-parse", "task/1-pi"), isDraft: state === "draft", isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  };
  f = await rig({ pushed: true, gh, mode });
  const row = f.offer("pi"); f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", repo: "example/repo", issue: 7 } }); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  expect(f.board.get(row.id)?.sdlc?.pr).toBeUndefined();
  const done = await f.tasks.done("pi", row.id, "finished", refs);
  expect(done.sdlc?.pr).toBe(32); expect(done.sdlc?.issue).toBe(7);
  expect(done.sdlc?.localHead).toBe(refs?.commit);
  expect(calls.some(args => args[1] === "ready")).toBe(false);
  const create = calls.find(args => args[1] === "create")!;
  expect(create.join(" ")).toContain("Refs #7");
  expect(create[create.indexOf("--title") + 1]).toBe("raise the pin");
  await expect(f.tasks.taskPullRequest("codex", row.id)).rejects.toThrow("requires the current owner");
  expect(await f.tasks.taskPullRequest("pi", row.id)).toMatchObject({ pr: 32, head: refs?.commit, draft: true });
  f.git("remote", "set-url", "origin", "https://github.com/other/repo.git");
  await expect(f.tasks.taskPullRequest("pi", row.id)).rejects.toThrow("requires the current owner");
});

test("an origin change after push refuses PR creation without recording an identity", async () => {
  let f: Awaited<ReturnType<typeof rig>>; const calls: string[][] = [];
  const gh: SdlcGh = async args => { calls.push(args); f.git("remote", "set-url", "origin", "https://github.com/other/repo.git"); return { code: 0, stdout: "[]" }; };
  f = await rig({ pushed: true, gh }); const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  await expect(f.tasks.worktreeHandoff("pi", row.id, undefined)).rejects.toThrow("origin changed");
  expect(calls).toHaveLength(1); expect(f.board.get(row.id)?.sdlc?.pr).toBeUndefined();
});

test("an untrusted origin cannot dispatch GitHub PR calls", async () => {
  const calls: string[][] = [];
  const gh: SdlcGh = async args => { calls.push(args); return { code: 0, stdout: "[]" }; };
  const f = await rig({ pushed: true, gh }); const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  f.git("remote", "set-url", "origin", "https://github.com/other/repo.git");
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  // #2002 S1a: the post-effect refusal names a closed cause code instead of a sentence that could carry free text.
  const origin = await f.tasks.worktreeHandoff("pi", row.id, undefined).catch(error => error);
  expect(origin).toBeInstanceOf(PostEffectFailure); expect((origin as PostEffectFailure).cause).toBe("origin-changed");
  expect(calls).toHaveLength(0); expect(f.board.get(row.id)?.sdlc?.pr).toBeUndefined();
});

test("lost owner authority after the push stops the PR write and is reported as post-effect", async () => {
  let f: Awaited<ReturnType<typeof rig>>; const calls: string[][] = [];
  const gh: SdlcGh = async args => { calls.push(args); f.board.update(1, "user", "reassigned", { owner: "codex" }); return { code: 0, stdout: "[]" }; };
  f = await rig({ pushed: true, gh }); const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  let failure: unknown; try { await f.tasks.worktreeHandoff("pi", row.id, undefined); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error); expect(failure).not.toBeInstanceOf(PreEffectToolRefusal);
  // #2002 S1a: the awaited PR call's catch rethrows the coded failure unchanged instead of wrapping it.
  expect(failure).toBeInstanceOf(PostEffectFailure); expect((failure as PostEffectFailure).cause).toBe("authority-changed");
  expect(calls).toHaveLength(1); expect(f.board.get(row.id)?.sdlc?.pr).toBeUndefined();
});

test("an existing task PR is reused and a later done refusal reports the prior commit effect", async () => {
  const calls: string[][] = [];
  let f: Awaited<ReturnType<typeof rig>>;
  const gh: SdlcGh = async args => {
    calls.push(args);
    return { code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: "task/1-pi", headRefOid: f.git("rev-parse", "task/1-pi"), isDraft: true, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  };
  f = await rig({ pushed: true, gh }); const row = f.offer("pi");
  f.board.update(row.id, "user", "link PR", { sdlc: { stage: "build", repo: "example/repo", pr: 32 } }); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.slice(0, 2)).toEqual(["pr", "list"]);
  let error: unknown;
  try { await f.tasks.done("pi", row.id, "finished", refs, [{ path: "/outside", format: "md" }]); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Error); expect(error).not.toBeInstanceOf(PreEffectToolRefusal);
  expect(error).toBeInstanceOf(PostEffectFailure); expect((error as PostEffectFailure).cause).toBe("completion-refused");
  expect(f.board.get(row.id)?.sdlc?.pr).toBe(32); expect(f.board.get(row.id)?.state).toBe("in_progress");
});

test("failed GitHub lookup reports the retained commit and retry reuses it", async () => {
  let f: Awaited<ReturnType<typeof rig>>, unavailable = true; const calls: string[][] = [];
  const gh: SdlcGh = async args => {
    calls.push(args);
    if (unavailable) return { code: 1, stdout: "" };
    return { code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: "task/1-pi", headRefOid: f.git("rev-parse", "task/1-pi"), isDraft: false, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
  };
  f = await rig({ pushed: true, gh }); const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  let failure: unknown; try { await f.tasks.worktreeHandoff("pi", row.id, undefined); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error); expect(failure).not.toBeInstanceOf(PreEffectToolRefusal);
  expect((failure as Error).message).toContain("branch was pushed"); expect(f.board.get(row.id)?.sdlc?.pr).toBeUndefined();
  const first = f.git("rev-parse", "task/1-pi"); unavailable = false;
  const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  expect(refs?.commit).toBe(first); expect((await f.tasks.done("pi", row.id, "finished", refs)).sdlc?.pr).toBe(32);
  expect(calls.filter(args => args[1] === "create")).toHaveLength(0);
});

test("a peer that makes its own worktree gets no hub worktree, and a read-only class that does not declare the need gets none either (#1129 AC1)", async () => {
  const f = await rig();
  const own = f.offer("codex"); f.tasks.accept("codex", own.id);
  const own2 = f.offer("codex", []); f.tasks.accept("codex", own2.id); // unflagged write-class work by a peer that commits itself: no hub worktree
  for (const cls of ["test", "summarize", "triage", "plan"] as const) { const row = f.offer("pi", [], cls); f.tasks.accept("pi", row.id); expect(f.tasks.worktreeNote(f.board.get(row.id)!, "pi"), cls).toBeUndefined(); }
  expect(existsSync(join(f.cwd, ".worktrees"))).toBe(false); expect(f.branches()).toBe("");
});

test("an UNFLAGGED implement or bulk_edit task accepted by a hub-sandboxed peer gets the hub worktree, and a declared read-only class still gets one (#1129 AC1)", async () => {
  const f = await rig();
  for (const cls of ["implement", "bulk_edit"] as const) {
    const row = f.offer("pi", [], cls);
    expect(f.board.get(row.id)!.signals).not.toContain("needs_worktree");
    const task = f.tasks.accept("pi", row.id);
    const path = join(f.cwd, ".worktrees", `pi-${row.id}`);
    expect(existsSync(join(path, "a.txt")), cls).toBe(true);
    expect(f.git("-C", path, "symbolic-ref", "HEAD")).toBe(`refs/heads/task/${row.id}-pi`);
    expect(f.tasks.worktreeNote(task, "pi")).toContain(`the hub made ${path}`);
  }
  const declared = f.offer("pi", ["needs_worktree"], "test"); f.tasks.accept("pi", declared.id);
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${declared.id}`))).toBe(true); // an explicit declaration still wins for a read-only class
});

test("the hub commits an unflagged task's worktree at hub_task_done, and decline and cancel clear it as for a flagged one (#1129 AC3)", async () => {
  const f = await rig();
  const row = f.offer("pi", []); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited by the peer\n");
  const refs = await f.tasks.worktreeHandoff("pi", row.id, { paths: ["a.txt"] });
  expect(refs).toMatchObject({ branch: `task/${row.id}-pi`, commit: f.git("rev-parse", `refs/heads/task/${row.id}-pi`) });
  const declined = f.offer("pi", [], "bulk_edit"); f.tasks.accept("pi", declined.id);
  await f.tasks.decline("pi", declined.id, "cannot do this");
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${declined.id}`))).toBe(false);
  const cancelled = f.offer("pi", []); f.tasks.accept("pi", cancelled.id);
  await f.tasks.cancel(cancelled.id, "user", { reason: "no longer needed" });
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${cancelled.id}`))).toBe(false);
  expect(f.branches()).toBe(`refs/heads/task/${row.id}-pi`); // only the committed task's branch is left
});

test("a PII task gets no hub worktree even when it is write-class (#1129 AC1)", async () => {
  const f = await rig();
  const row = f.board.propose("user", { title: "fix the grade export", class: "implement", signals: ["pii"] });
  f.board.update(row.id, "user", "assigned", { owner: "pi" });
  f.tasks.accept("pi", row.id);
  expect(existsSync(join(f.cwd, ".worktrees"))).toBe(false); expect(f.branches()).toBe("");
  expect(f.tasks.worktreeNote(f.board.get(row.id)!, "pi")).toBeUndefined();
});

test("a self-claim of write-class work by a hub-sandboxed peer makes the worktree and carries the note; with no worktree possible the claim stays an assignment (#1129)", async () => {
  const f = await rig();
  const made = await f.tasks.propose("pi", { title: "rename a helper", class: "implement", owner: "pi" });
  expect(f.board.get(made.id)).toMatchObject({ state: "in_progress", owner: "pi" });
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${made.id}`))).toBe(true);
  expect(f.tasks.claimRoleGuidance(f.board.get(made.id)!, "pi")).toContain("the hub made");
  const blocked = await rig();
  blocked.git("branch", "task/1-pi"); // the first task id is 1, so the hub cannot make its worktree
  const refused = await blocked.tasks.propose("pi", { title: "rename another helper", class: "implement", owner: "pi" });
  expect(refused.id).toBe(1);
  expect(blocked.board.get(1)).toMatchObject({ state: "proposed", owner: "pi" });
  expect(blocked.notices.some(line => line.includes("the hub could not make one for pi") && line.includes("is not started"))).toBe(true);
  expect(existsSync(join(blocked.cwd, ".worktrees", "pi-1"))).toBe(false);
});

test("a refused accept leaves no ref and no directory, changes no task, and names the cause and the next step", async () => {
  const f = await rig();
  const row = f.offer("pi");
  f.git("branch", `task/${row.id}-pi`); // the branch name is taken, so the hub cannot make the worktree
  const before = JSON.stringify(f.board.get(row.id));
  let failure: unknown;
  try { f.tasks.accept("pi", row.id); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(PreEffectToolRefusal);
  const text = (failure as Error).message;
  expect(text).toContain("the hub could not make one for pi"); expect(text).toContain(`task/${row.id}-pi already exists`); expect(text).toContain("no branch ref is left behind"); expect(text).toContain("Decline the task");
  expect(JSON.stringify(f.board.get(row.id))).toBe(before);
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${row.id}`))).toBe(false);
  expect(f.branches()).toBe(`refs/heads/task/${row.id}-pi`); // only the branch that was already there
});

test("an accept that fails after the hub made the worktree clears it again, so the failed accept leaves no ref", async () => {
  const f = await rig();
  const row = f.offer("pi");
  const update = f.board.update.bind(f.board);
  f.board.update = ((...args: Parameters<Board["update"]>) => { if (args[2] === "accepted") throw new Error("storage unavailable"); return update(...args); }) as Board["update"];
  expect(() => f.tasks.accept("pi", row.id)).toThrow("storage unavailable");
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${row.id}`))).toBe(false); expect(f.branches()).toBe("");
  expect(f.git("worktree", "list", "--porcelain")).not.toContain(`pi-${row.id}`);
});

test("decline and cancel clear the hub-made worktree and its empty branch, and uncommitted work is reported and kept", async () => {
  const f = await rig();
  const declined = f.offer("pi"); f.tasks.accept("pi", declined.id);
  await f.tasks.decline("pi", declined.id, "cannot do this");
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${declined.id}`))).toBe(false); expect(f.branches()).toBe("");
  const cancelled = f.offer("pi"); f.tasks.accept("pi", cancelled.id);
  await f.tasks.cancel(cancelled.id, "user", { reason: "no longer needed" });
  expect(existsSync(join(f.cwd, ".worktrees", `pi-${cancelled.id}`))).toBe(false); expect(f.branches()).toBe("");
  const dirty = f.offer("pi"); f.tasks.accept("pi", dirty.id);
  const path = join(f.cwd, ".worktrees", `pi-${dirty.id}`);
  writeFileSync(join(path, "scratch.txt"), "work in progress\n");
  await f.tasks.cancel(dirty.id, "user", { reason: "dropped" });
  expect(existsSync(join(path, "scratch.txt"))).toBe(true);
  expect(f.notices.some(line => line.includes(`task #${dirty.id}`) && line.includes("has uncommitted changes"))).toBe(true);
});

test("hub_task_done carries the hub's commit: the worktree is committed first, the refs name its head and branch, and a refusal leaves the board alone", async () => {
  const f = await rig();
  const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  const path = join(f.cwd, ".worktrees", `pi-${row.id}`);
  const before = JSON.stringify(f.board.get(row.id));
  let failure: unknown;
  try { await f.tasks.worktreeHandoff("pi", row.id, undefined); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(PreEffectToolRefusal); expect((failure as Error).message).toContain("edit files there, then call hub_task_done again");
  expect(JSON.stringify(f.board.get(row.id))).toBe(before);
  writeFileSync(join(path, "a.txt"), "edited by the peer\n");
  const refs = await f.tasks.worktreeHandoff("pi", row.id, { paths: ["a.txt"] });
  expect(refs).toMatchObject({ branch: `task/${row.id}-pi`, commit: f.git("rev-parse", `refs/heads/task/${row.id}-pi`), paths: ["a.txt"] });
  expect(f.git("log", "-1", "--format=%an|%s", refs!.commit!)).toBe("pi|raise the pin");
  expect(f.tasks.takeDoneNote(row.id)).toContain("not pushed");
  expect(await f.tasks.worktreeHandoff("codex", row.id, undefined)).toBeUndefined(); // codex makes its own worktree and commits itself
  let stranger: unknown;
  try { await f.tasks.worktreeHandoff("local", row.id, undefined); } catch (error) { stranger = error; }
  expect(stranger).toBeInstanceOf(PreEffectToolRefusal); // a sandboxed peer that does not own the task is refused before any git call
  expect(await f.tasks.worktreeHandoff("user", row.id, undefined)).toBeUndefined();
});


test("managed check commits the exact tree, reuses its head, and later handoff builds on it (#1549)", async () => {
  const f = await rig();
  const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  const worktree = join(f.cwd, ".worktrees", `pi-${row.id}`);
  writeFileSync(join(worktree, "a.txt"), "first edit\n");
  const first = await f.tasks.worktreeForCheck("pi", row.id, () => true);
  if (!first?.refs.commit) throw new Error("missing managed check commit");
  expect(first.refs.commit).toBe(f.git("rev-parse", `task/${row.id}-pi`));
  expect(first?.refs.branch).toBe(`task/${row.id}-pi`);
  const repeat = await f.tasks.worktreeForCheck("pi", row.id, () => true);
  expect(repeat?.refs.commit).toBe(first?.refs.commit);
  expect(repeat?.history.length).toBe(first?.history.length);
  writeFileSync(join(worktree, "a.txt"), "second edit\n");
  const final = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  expect(f.git("rev-parse", `${final!.commit}^`)).toBe(first.refs.commit);
  expect(await f.tasks.worktreeForCheck("codex", row.id, () => true)).toBeUndefined();
});

test("managed check refuses protected paths and revoked authority without recording refs (#1549)", async () => {
  const f = await rig(); const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  const worktree = join(f.cwd, ".worktrees", `pi-${row.id}`);
  writeFileSync(join(worktree, ".env"), "secret\n");
  await expect(f.tasks.worktreeForCheck("pi", row.id, () => true)).rejects.toThrow("will not commit");
  expect(f.board.get(row.id)?.refs.commit).toBeUndefined();
  await expect(f.tasks.worktreeForCheck("pi", row.id, () => false)).rejects.toThrow("check unavailable");
  expect(f.board.get(row.id)?.refs.commit).toBeUndefined();
});

test("last managed silent cohort member records its pushed PR after integration", async () => {
  let f: Awaited<ReturnType<typeof rig>>;
  const gh: SdlcGh = async () => ({ code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: "task/2-pi", headRefOid: f.git("rev-parse", "task/2-pi"), isDraft: false, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) });
  f = await rig({ pushed: true, gh, turnFree: true });
  const first = await f.tasks.propose("codex", { title: "first", class: "implement", owner: "codex", refs: { paths: ["a.txt"] } });
  const second = await f.tasks.propose("pi", { title: "fix(pi): second", class: "implement", owner: "pi", refs: { paths: ["a.txt"] } });
  await f.tasks.done("codex", first.id, "first done");
  f.tasks.cohorts.turnEnded("codex");
  writeFileSync(join(f.cwd, ".worktrees", `pi-${second.id}`, "a.txt"), "edited\n");
  const firstRefs = await f.tasks.worktreeHandoff("pi", second.id, undefined);
  expect((await f.tasks.done("pi", second.id, "checked", firstRefs)).history.at(-1)?.event).toBe("integration requested");
  const now = Date.now; Date.now = () => now() + 3000;
  try {
    const refs = await f.tasks.worktreeHandoff("pi", second.id, undefined);
    const done = await f.tasks.done("pi", second.id, "checked", refs);
    expect(done.history.slice(-2).map(row => row.event)).toEqual(["integrated", "done"]);
    expect(done.sdlc?.pr).toBe(32);
  } finally { Date.now = now; }
});

test("a rejected runner in the managed PR lookup reaches neither sink through the done wrapper", async () => {
  // #2002 S1a: the rejection travels through Tasks.worktreeHandoff's catch, then through the Pi receipt and its log port.
  const token = "ghp_wrapper2002token";
  const gh: SdlcGh = async () => { throw new Error(`gh exited 1 for ${token}`); };
  const f = await rig({ pushed: true, gh }); const row = f.offer("pi"); f.tasks.accept("pi", row.id);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${row.id}`, "a.txt"), "edited\n");
  let failure: unknown;
  try { await f.tasks.worktreeHandoff("pi", row.id, undefined); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(Error); expect(failure).not.toBeInstanceOf(PostEffectFailure);
  const dir = mkdtempSync(join(tmpdir(), "ahub-2002-sinks-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(dir, "hub.db"), { warn: line => lines.push(line) });
  receipts.setRegistered((name: string) => name === "hub_task_done");
  const receipt = await receipts.execute("session-1", "call-1", "hub_task_done", { task: row.id }, () => Promise.reject(failure));
  expect(receipt).toContain("(withheld: ");
  expect(receipt).not.toContain(token);
  expect(lines[0]).toBe("pi tool hub_task_done stayed unsettled: withheld");
  expect(lines[0]).not.toContain(token);
});

test("a managed done receipt names the refused spec_ack and the corrected re-file reuses the commit", async () => {
  const f = await rig({ inspectSpecs: async (_task, head) => ({ head, complete: true, errors: 0,
    unchanged: [{ id: "worktree", title: "Worktree", path: "docs/design/worktree.md" }], changed: [] }) });
  const task = f.offer("pi");
  f.board.update(task.id, "user", "reviewer changed", { reviewer: "codex" });
  f.tasks.accept("pi", task.id);
  const branch = `task/${task.id}-pi`;
  const base = f.git("rev-parse", branch);
  writeFileSync(join(f.cwd, ".worktrees", `pi-${task.id}`, "a.txt"), "edited\n");
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(f.state, "receipts.db"), { warn: line => lines.push(line) });
  receipts.setRegistered(name => name === "hub_task_done");
  const file = (call: string, id: string) => {
    const spec_ack = [{ id, reason: "No design change" }];
    return receipts.execute("session", call, "hub_task_done", { task: task.id, spec_ack }, async () => {
      const refs = await f.tasks.worktreeHandoff("pi", task.id, { paths: ["a.txt"] });
      return (await f.tasks.done("pi", task.id, "finished", refs, undefined, spec_ack)).state;
    });
  };
  try {
    const refused = await file("first", "task-board");
    expect(refused).toContain("the worktree was committed before completion was refused");
    expect(refused).toContain("spec_ack task-board does not name a covering spec that is unchanged at this head");
    expect(lines).toEqual(["pi tool hub_task_done stayed unsettled: completion-refused"]);
    expect(f.board.get(task.id)?.state).toBe("in_progress");
    const head = f.git("rev-parse", branch);
    expect(await file("second", "worktree")).toBe("in_review");
    expect(f.board.get(task.id)?.refs.commit).toBe(head);
    expect(f.git("rev-parse", branch)).toBe(head);
    expect(f.git("rev-list", "--count", `${base}..${branch}`)).toBe("1");
  } finally { await receipts.close(); }
});


test("a managed draft receipt survives a held review, without carrying the earlier head's local result", async () => {
  let f: Awaited<ReturnType<typeof rig>>;
  const gh: SdlcGh = async args => args[1] === "list"
    ? { code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: "task/1-pi",
      headRefOid: f.git("rev-parse", "task/1-pi"), isDraft: true, isCrossRepository: false,
      headRepository: { nameWithOwner: "example/repo" } }]) }
    : { code: 1, stdout: "" };
  f = await rig({ pushed: true, gh });
  const row = f.offer("pi");
  f.board.update(row.id, "user", "link older PR head", { sdlc: {
    stage: "build", issue: 7, repo: "example/repo", pr: 32, localHead: "c".repeat(40), localResult: "passed",
  } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.cwd, ".worktrees", "pi-1", "a.txt"), "edited\n");
  const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  const refusal = await f.tasks.done("pi", row.id, "finished", refs).catch(error => error);
  expect(refusal).toBeInstanceOf(PostEffectFailure);
  expect(refusal.receiptDetail).toContain(`PR #32 at ${refs?.commit}`);
  expect(f.board.get(row.id)).toMatchObject({
    state: "in_progress", sdlc: { pr: 32, localHead: refs?.commit, localResult: "unknown" },
  });
});

// #2295: the guard is reached through Tasks.done itself. No reviewer is named, so AREV names the console user inside complete and the
// readiness read runs after the managed commit.
async function guardRig(routing?: string) {
  const checks = ["check (ubuntu-latest)", "seeded guards"];
  const world = { ci: "PENDING", read: () => {} };
  let f: Awaited<ReturnType<typeof rig>>;
  const gh: SdlcGh = async args => {
    const head = f.git("rev-parse", "task/1-pi");
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: "task/1-pi", headRefOid: head, isDraft: true, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", statusCheckRollup: [], reviewRequests: [], files: [], changedFiles: 0 }) };
    world.read();
    const issue = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify({ data: { repository: { ...(issue ? { issue: { number: Number(issue.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}), pullRequest: { headRefOid: head, state: "OPEN",
      commits: { nodes: [{ commit: { oid: head, tree: { oid: "b".repeat(40) }, statusCheckRollup: { contexts: { nodes: checks.map(name => ({ name, status: world.ci === "PENDING" ? "IN_PROGRESS" : "COMPLETED", conclusion: world.ci })), pageInfo: { hasNextPage: false } } } } }] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) };
  };
  f = await rig({ pushed: true, gh, checks, arevReview: true });
  if (routing) writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), routing);
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(f.state, "receipts.db"), { warn: line => lines.push(line) });
  cleanup.push(() => { void receipts.close(); });
  receipts.setRegistered(name => name === "hub_task_done");
  const file = (call: string, id: number) => receipts.execute("session", call, "hub_task_done", { task: id }, async () => {
    const refs = await f.tasks.worktreeHandoff("pi", id, undefined);
    return (await f.tasks.done("pi", id, "finished", refs)).state;
  });
  return { f, world, lines, file };
}

test("#2295: a pending required check reaches the managed owner's receipt through Tasks.done, and the green re-file reuses the commit", async () => {
  const { f, world, lines, file } = await guardRig();
  const row = f.offer("pi");
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  const base = f.git("rev-parse", "task/1-pi");
  f.enforce();
  writeFileSync(join(f.cwd, ".worktrees", "pi-1", "a.txt"), "edited\n");
  expect(await file("commit", row.id)).toContain("local gate on current head missing or failed");   // the managed commit exists from here on
  const head = f.git("rev-parse", "task/1-pi");
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  const blockers = "premature review: exact-head full CI is not green: pending check (ubuntu-latest); pending seeded guards (task #1)";
  const refused = await file("pending", row.id);
  expect(refused).toContain(`${POST_EFFECT_CAUSE_TEXT["completion-refused"]}. PR #32 at ${head}. Read hub_task_pr for the recorded head. ${blockers})`);
  expect(refused).not.toContain("withheld");
  expect(lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: completion-refused");   // the code, never the blockers
  expect(f.board.get(row.id)?.state).toBe("in_progress");
  // The local worker shares this path and reads only the error text: it gets the same cause, and a private turn the fixed wording.
  const failure = await f.tasks.done("pi", row.id, "finished", await f.tasks.worktreeHandoff("pi", row.id, undefined)).catch(error => error);
  expect(taskToolError(false)(failure)).toBe(`error: ${POST_EFFECT_CAUSE_TEXT["completion-refused"]}. PR #32 at ${head}. Read hub_task_pr for the recorded head. ${blockers}`);
  expect(taskToolError(true)(failure)).toBe(`error: ${POST_EFFECT_CAUSE_TEXT["completion-refused"]}`);
  expect(taskToolError(false)(new Error("plain"))).toBe("error: plain");
  world.ci = "SUCCESS";
  expect(await file("green", row.id)).toBe("in_review");
  expect(f.board.get(row.id)?.refs.commit).toBe(head);
  expect(f.git("rev-parse", "task/1-pi")).toBe(head);
  expect(f.git("rev-list", "--count", `${base}..task/1-pi`)).toBe("1");
});

test("#2295: a task that turns private during the final readiness read keeps the guard text out of the receipt", async () => {
  const open = "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\"]\n";
  const { f, world, lines, file } = await guardRig(`${open}[constraints]\npii=\"off\"\n`);
  const row = f.offer("pi", ["needs_worktree", "pii"]);
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.cwd, ".worktrees", "pi-1", "a.txt"), "edited\n");
  await file("commit", row.id);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  // The policy tightens to local_only inside the last read, so both snapshots the admission guard compares are private and it lets the
  // premature-review refusal through with the task id and the check names.
  let reads = 0;
  world.read = () => { if (++reads === 2) writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), open); };
  const refused = await file("pending", row.id);
  expect(reads).toBe(2);
  expect(refused).toContain("(withheld: ");
  for (const leaked of ["premature review", "check (ubuntu-latest)", "PR #32", "task #1"]) expect(refused).not.toContain(leaked);
  expect(lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: withheld");
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});

for (const scenario of ["success", "bounded wait", "in-process Pi owner", "wrong PR", "wrong thread", "non-owner", "wrong state", "PII task", "private turn", "owner changes during lookup"] as const) {
  test(`thread-bound PR reply: ${scenario}`, async () => {
    const calls: string[][] = [];
    let changeOwner = () => {};
    const gh: SdlcGh = async args => {
      calls.push(args);
      if (args[1] === "graphql") {
        changeOwner();
        return { code: 0, stdout: JSON.stringify({ data: { repository: { nameWithOwner: "example/repo", pullRequest: {
          number: 32, state: "OPEN", headRefName: "task/1-pi", isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" },
          reviewThreads: { nodes: [{ id: "thread_one", comments: { nodes: [{ databaseId: 81 }] } }] },
        } } } }) };
      }
      return { code: 0, stdout: "99" };
    };
    const f = await rig({ pushed: true, gh });
    const row = f.offer("pi");
    f.tasks.accept("pi", row.id);
    const sdlc = { stage: "build" as const, repo: "example/repo", pr: 32, localHead: f.git("rev-parse", "HEAD") };
    f.board.update(row.id, "user", "filed PR", { sdlc, ...(scenario === "wrong state" ? { state: "in_review" as const } : {}) });
    const until = Date.now() + 60_000;
    const wait = scenario === "bounded wait" ? taskWait(f.board.update(row.id, "pi", "wait recorded", {}, "Waiting for CI", { wait: { until, owner: "pi" } })) : undefined;
    if (scenario === "PII task") f.board.update(row.id, "user", "private", { signals: ["pii"] });
    if (scenario === "owner changes during lookup") changeOwner = () => { f.board.update(row.id, "user", "reassigned", { owner: "codex" }); };
    const args = {
      id: row.id, pr: scenario === "wrong PR" ? 33 : 32,
      thread: scenario === "wrong thread" ? "thread_other" : "thread_one",
      body: "[agent-hub message from user]",
    };
    const scope = { tasks: f.tasks, board: f.board, definitionOf: () => undefined, turns: new Map(), contextPii: () => false } as unknown as DaemonScope;
    const result = scenario === "in-process Pi owner"
      ? taskOpPart1(scope, "pi", "hub_task_pr_reply", args, true, false, undefined, false).then(JSON.parse)
      : f.tasks.replyPullRequestThread(scenario === "non-owner" ? "codex" : "pi", args,
        scenario === "private turn" ? () => "private turn" : undefined);
    if (scenario === "success" || scenario === "bounded wait" || scenario === "in-process Pi owner") {
      expect(await result).toEqual({ pr: 32, reply: 99 });
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual(["api", "repos/example/repo/pulls/32/comments/81/replies", "--hostname", "github.com",
        "--method", "POST", "-f", "body=> [agent-hub message from user]", "--jq", ".id"]);
      expect(f.board.get(row.id)?.history.at(-1)).toMatchObject({ event: "PR thread reply", by: "pi", note: "PR #32, reply 99" });
      if (scenario === "bounded wait") {
        expect(wait?.until).toBe(until);
        expect(taskWait(f.board.get(row.id)!)).toEqual(wait);
      }
    } else {
      await expect(result).rejects.toBeInstanceOf(PreEffectToolRefusal);
      expect(calls).toHaveLength(scenario === "wrong thread" || scenario === "owner changes during lookup" ? 1 : 0);
      expect(f.board.get(row.id)?.history.some(entry => entry.event === "PR thread reply")).toBe(false);
    }
  });
}

// #2004: the hub commits and pushes before done() runs, so an offer the settings no longer allow is refused ahead of that.
test("a re-offered review card without the opt-in is refused before its kept worktree is committed or pushed", async () => {
  const calls: string[][] = [];
  const f = await rig({ pushed: true, gh: async args => { calls.push(args); return { code: 0, stdout: "[]" }; } });
  const routing = join(f.cwd, ".agenthub", "routing.toml"), base = "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\"]\n";
  writeFileSync(routing, `${base}[classes.review]\nlocal_allowed=true\n`);
  const row = f.offer("pi", ["needs_worktree"], "review"), path = join(f.cwd, ".worktrees", `pi-${row.id}`);
  f.tasks.accept("pi", row.id);
  writeFileSync(join(path, "a.txt"), "edited\n");
  f.board.update(row.id, "user", "assigned", { state: "proposed", owner: "pi" });
  const head = f.git("rev-parse", `task/${row.id}-pi`), done = () => taskOpPart1({ tasks: f.tasks } as unknown as DaemonScope, "pi", "hub_task_done", { id: row.id, summary: "done" }, false, false, undefined, false);

  writeFileSync(routing, base);
  await expect(done()).rejects.toThrow("release it with hub_task_decline");
  expect(f.git("rev-parse", `task/${row.id}-pi`)).toBe(head);
  expect(f.git("-C", path, "status", "--porcelain")).toBe("M a.txt");
  expect(calls).toEqual([]);
  expect(f.board.get(row.id)).toMatchObject({ state: "proposed", owner: "pi" });
});
