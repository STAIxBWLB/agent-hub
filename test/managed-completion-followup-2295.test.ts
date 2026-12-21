import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { TaskWorktrees } from "../src/hub/task-worktree.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { HubGuardRefusal, PostEffectFailure, PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { LocalPeer, taskToolError } from "../src/adapters/local-worker.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { startFakeModelServer, toolCall } from "./fakes/model-server.ts";
import { untilThrowTries500Sleep10P1 as until } from "./helpers/until.ts";

// #2295: a hub guard that refuses after the managed commit is reached through Tasks.done itself. No reviewer is named, so AREV names the
// console user inside complete and the readiness read runs after the managed commit.
// The fixture uses a synthetic git repository and GitHub responses to exercise the production completion path.
class GuardPeer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(_envs: Envelope[]) {}
}
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); delete process.env.OMNIROUTE_API_KEY; });

const CHECKS = ["check (ubuntu-latest)", "seeded guards"];
const OPEN_ROUTING = "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\",\"local\"]\n";

/**
 * One real local-worker turn. The model calls hub_task_done once, the worker answers through its own handler, and the answer is read from the
 * next model request: what the local model is actually shown. The task tool makes the two calls src/hub/control/task-ops.ts makes for it.
 */
async function localAnswer(f: Awaited<ReturnType<typeof guardRig>>, id: number, deliveryStates: string[]): Promise<string> {
  const model = startFakeModelServer({ key: "sk-fake-secret", script: body => {
    if (!body.messages.some(message => message.role === "tool")) return { tool_calls: [toolCall("hub_task_done", { id, summary: "finished" })] };
    throw new Error("model disconnected after completion tool");
  } });
  process.env.OMNIROUTE_API_KEY = "sk-fake-secret";
  const bus = new Bus({ batchMs: 0 });
  const worker = new LocalPeer("local", { cwd: f.cwd, omni: new OmniRoute({ urls: [model.url], access_hosts: [] }), fixedModel: "m", tools: { deny: [], permit: async () => true },
    taskTool: async (name, args) => { expect(name).toBe("hub_task_done"); return (await f.tasks.done("local", args.id, String(args.summary), await f.tasks.worktreeHandoff("local", args.id, undefined))).state; } });
  bus.add(worker); await worker.start();
  worker.onDelivery = receipt => { deliveryStates.push(receipt.state); };
  cleanup.push(model.stop, () => worker.stop(), () => bus.closeJournal());
  await worker.deliver([newEnvelope("user", "file the task", { to: ["local"] })], `local-${model.url}`);
  await until(() => model.requests.length >= 2 && worker.state === "idle", "local turn");
  return String(model.requests[1]!.body.messages.findLast((message: { role: string }) => message.role === "tool")?.content);
}

async function guardRig(routing?: string, owner: "pi" | "local" = "pi", checks = CHECKS) {
  const branch = `task/1-${owner}`;
  const base = mkdtempSync(join(tmpdir(), "ahub-task-worktree-guard-")); cleanup.push(() => rmSync(base, { recursive: true, force: true })); // registered before anything can throw
  const dir = realPath(base), cwd = join(dir, "project"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state); mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), routing ?? OPEN_ROUTING);
  const git = (...args: string[]): string => {
    const run = hubGitSync(["-C", cwd, "-c", "user.name=f", "-c", "user.email=f@f.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git("init", "-q", "-b", "main"); git("config", "core.excludesFile", "/dev/null");
  writeFileSync(join(cwd, "a.txt"), "a\n"); writeFileSync(join(cwd, ".gitignore"), ".worktrees/\n.agenthub/\n"); git("add", "-A"); git("commit", "-qm", "base");
  git("remote", "add", "origin", "https://github.com/example/repo.git");
  const board = new Board(join(state, "hub.db")), bus = new Bus({ batchMs: 0 });
  cleanup.push(() => { bus.closeJournal(); board.close(); });
  for (const id of ["pi", "codex", "local"]) { const peer = new GuardPeer(id); bus.add(peer); await peer.start(); }
  const worktrees = new TaskWorktrees({ root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi" || peer === "local", deny: () => [], protectInstructions: () => false });
  const port = {
    applies: worktrees.applies, available: () => worktrees.available(), create: worktrees.create.bind(worktrees), describe: worktrees.describe.bind(worktrees), remove: worktrees.remove.bind(worktrees),
    commitAndPush: async (input: Parameters<TaskWorktrees["commitAndPush"]>[0]) => { const result = await worktrees.commitAndPush(input); return result.ok ? { ...result, pushed: true } : result; },
  };
  // `lifecycle` runs inside the lifecycle PR read, `read` inside the readiness read: a test changes the world there, as a concurrent actor would.
  const world = { ci: "PENDING", read: () => {}, lifecycle: () => {}, beforeCompletion: () => {}, afterRead: () => {}, calls: [] as string[] };
  const gh: SdlcGh = async args => {
    const head = git("rev-parse", branch);
    world.calls.push(args.slice(0, 2).join(" "));
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: branch, headRefOid: head, isDraft: true, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
    if (args[0] === "pr") world.lifecycle();
    if (args[0] === "pr") return { code: 0, stdout: JSON.stringify({ headRefOid: head, state: "OPEN", statusCheckRollup: [], reviewRequests: [], files: [], changedFiles: 0 }) };
    world.read();
    const issue = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify({ data: { repository: { ...(issue ? { issue: { number: Number(issue.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}), pullRequest: { headRefOid: head, state: "OPEN",
      commits: { nodes: [{ commit: { oid: head, tree: { oid: "b".repeat(40) }, statusCheckRollup: { contexts: { nodes: checks.map(name => ({ name, status: world.ci === "PENDING" ? "IN_PROGRESS" : "COMPLETED", conclusion: world.ci })), pageInfo: { hasNextPage: false } } } } }] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) };
  };
  let lifecycleMode: "off" | "enforce" = "off";
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", roles: { claude: ["planner"] }, routing: () => loadRouting(cwd), notify: () => {}, wipLimit: () => 5, repository: "example/repo",
    sdlc: { config: () => sdlcConfig({ mode: lifecycleMode, required_checks: checks }), gh }, taskWorktree: port, arevReview: true,
    check: () => { world.beforeCompletion(); return undefined; }, runCheck: async () => { throw new Error("unexpected fixture check job"); },
    requestAuthority: () => () => { world.afterRead(); return undefined; },
    capabilities: () => ({ pi: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true }, local: { tests: true, spec: true, network: true, worktree: true } }) });
  const offer = (signals: string[] = ["needs_worktree"], title = "raise the pin") => { const row = board.propose("user", { title, class: "implement", signals: signals as any }); board.update(row.id, "user", "assigned", { owner }); return row; };
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(state, "receipts.db"), { warn: line => lines.push(line) });
  cleanup.push(() => receipts.close());
  receipts.setRegistered(name => name === "hub_task_done");
  const file = (call: string, id: number) => receipts.execute("session", call, "hub_task_done", { task: id }, async () => {
    const refs = await tasks.worktreeHandoff(owner, id, undefined);
    return (await tasks.done(owner, id, "finished", refs)).state;
  });
  return { cwd, board, tasks, git, offer, enforce: () => { lifecycleMode = "enforce"; }, world, lines, file, branch, worktree: join(cwd, ".worktrees", `${owner}-1`) };
}

test("#2295: an arbitrary error after a managed commit leaves no guard authority or raw text", async () => {
  const f = await guardRig();
  const row = f.offer();
  f.tasks.accept("pi", row.id);
  const base = f.git("rev-parse", f.branch);
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  const raw = new Error("private subprocess fixture detail");
  let calls = 0;
  f.world.beforeCompletion = () => { calls++; throw raw; };
  const receipt = await f.file("throw", row.id);
  const head = f.git("rev-parse", f.branch);
  const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  const failure = await f.tasks.done("pi", row.id, "finished", refs).catch(error => error);
  expect(calls).toBe(2);
  expect(f.git("rev-list", "--count", `${base}..${head}`)).toBe("1");
  expect(receipt).toContain("(withheld: ");
  expect(receipt).not.toContain(raw.message);
  expect(f.lines).toEqual(["pi tool hub_task_done stayed unsettled: withheld"]);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(HubGuardRefusal);
  expect(failure).not.toBeInstanceOf(PreEffectToolRefusal);
  expect(failure).not.toBeInstanceOf(PostEffectFailure);
  expect(failure.message).toBe("managed completion outcome is uncertain. Check hub_task_show before re-filing");
  expect(taskToolError(false)(failure)).not.toContain(raw.message);
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});

test("#2295: long managed review refusals lead with the cause even with an assigned reviewer", async () => {
  const checks = [...CHECKS, ...Array.from({ length: 12 }, (_, i) => `required verification ${i + 1}`)];
  const f = await guardRig(undefined, "pi", checks);
  const row = f.offer(undefined, "long task title ".repeat(19));
  f.board.update(row.id, "user", "link issue", { reviewer: "user", sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  await f.file("gate", row.id);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  const refused = await f.file("pending", row.id);
  expect(refused).toContain("premature review: exact-head full CI is not green: pending check (ubuntu-latest)");
  expect(refused).toContain("[...truncated...]");
  expect(refused).not.toContain("long task title");
  expect(f.lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: completion-refused");
});

for (const blocker of ["running check", "review revision", "dependency"] as const) {
  test(`#2295: ${blocker} refuses from the final managed Tasks.done check`, async () => {
    const f = await guardRig();
    const row = f.offer();
    const dependency = f.board.propose("user", { title: "prerequisite", class: "implement" });
    f.board.update(dependency.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
    f.board.update(dependency.id, "user", "approved", { state: "approved" });
    f.board.plan(row.id, "user", { deps: [dependency.id] }, 0);
    f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
    f.tasks.accept("pi", row.id);
    const base = f.git("rev-parse", f.branch);
    f.enforce();
    writeFileSync(join(f.worktree, "a.txt"), "edited\n");
    await f.file("gate", row.id);
    const head = f.git("rev-parse", f.branch);
    const refile = blocker === "review revision";
    if (refile) f.board.update(row.id, "pi", "done", { state: "in_review", refs: { commit: base } });
    f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
    f.world.ci = "SUCCESS";
    let reads = 0;
    f.world.read = () => {
      if (++reads !== 2) return;
      f.world.afterRead = () => {
        f.world.afterRead = () => {};
        if (blocker === "running check") f.tasks["checking"].set(row.id, "pi");
        if (blocker === "review revision") f.board.update(row.id, "user", "note", {});
        if (blocker === "dependency") {
          const current = f.board.get(dependency.id)!;
          f.board.update(dependency.id, "codex", "done", { state: "in_review", refs: { commit: head } }, undefined, undefined, current.history.length);
        }
      };
    };
    const expected = blocker === "running check" ? "its check is still running" : blocker === "review revision" ? "review changed during re-file" : `waits for #${dependency.id}, not approved yet`;
    const receipt = await f.file("blocked", row.id);
    expect(reads).toBe(2);
    expect(receipt).toContain(expected);
    expect(f.lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: completion-refused");
    expect(f.board.get(row.id)?.state).toBe(refile ? "in_review" : "in_progress");
    expect(f.git("rev-parse", f.branch)).toBe(head);
  });
}

test("#2295: a failed model reply cannot replay a managed completion, but a pre-effect refusal permits retry", async () => {
  const f = await guardRig(undefined, "local");
  const row = f.offer();
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("local", row.id);
  const base = f.git("rev-parse", f.branch);
  const refused: string[] = [];
  await localAnswer(f, row.id + 1, refused);
  expect(refused).toEqual(["accepted", "failed_safe"]);
  expect(f.git("rev-parse", f.branch)).toBe(base);

  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  const committed: string[] = [];
  expect(await localAnswer(f, row.id, committed)).toContain("completion was refused");
  expect(committed).toEqual(["accepted", "needs_review"]);
  expect(f.git("rev-list", "--count", `${base}..${f.branch}`)).toBe("1");
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});
