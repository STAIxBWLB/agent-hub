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
import { LocalPeer } from "../src/adapters/local-worker.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { startFakeModelServer, toolCall } from "./fakes/model-server.ts";
import { untilThrowTries500Sleep10P1 as until } from "./helpers/until.ts";

// #2295 guard inventory on the managed (post-commit) path, one case each: the admission guard and the pending-check and re-file fences are
// covered in test/managed-completion-followup-2295.test.ts. Below are the two fences that were left as plain errors. The final state fence
// throws out of Tasks.done, so its text is the owner's receipt. The quiet-drift read fence throws inside a closure both readiness readers turn
// into unknown readiness, and an earlier readback fence on the managed path refuses a moved task first, so its classification reaches no
// receipt: the second case pins that order. An arbitrary error on the same path still stays withheld there.
//
// ISSUE #2295 carries the bug label, so test integrity refuses a PR that modifies a pre-existing test file (#903). These cases therefore live
// in their own file, and the rig below is the same one test/managed-completion-followup-2295.test.ts carries.
// ponytail: a duplicated rig, kept only because editing the original file would block the filing. When a non-bug change can touch it, move the
// rig into a shared test helper and delete the copy here.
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

async function guardRig(owner: "pi" | "local" = "pi") {
  const branch = `task/1-${owner}`;
  const base = mkdtempSync(join(tmpdir(), "ahub-managed-guard-receipt-")); cleanup.push(() => rmSync(base, { recursive: true, force: true })); // registered before anything can throw
  const dir = realPath(base), cwd = join(dir, "project"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state); mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), OPEN_ROUTING);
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
      commits: { nodes: [{ commit: { oid: head, tree: { oid: "b".repeat(40) }, statusCheckRollup: { contexts: { nodes: CHECKS.map(name => ({ name, status: world.ci === "PENDING" ? "IN_PROGRESS" : "COMPLETED", conclusion: world.ci })), pageInfo: { hasNextPage: false } } } } }] },
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }) };
  };
  let lifecycleMode: "off" | "enforce" = "off";
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", roles: { claude: ["planner"] }, routing: () => loadRouting(cwd), notify: () => {}, wipLimit: () => 5, repository: "example/repo",
    sdlc: { config: () => sdlcConfig({ mode: lifecycleMode, required_checks: CHECKS }), gh }, taskWorktree: port, arevReview: true,
    check: () => { world.beforeCompletion(); return undefined; }, runCheck: async () => { throw new Error("unexpected fixture check job"); },
    requestAuthority: () => () => { world.afterRead(); return undefined; },
    capabilities: () => ({ pi: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true }, local: { tests: true, spec: true, network: true, worktree: true } }) });
  const offer = () => { const row = board.propose("user", { title: "raise the pin", class: "implement", signals: ["needs_worktree"] as any }); board.update(row.id, "user", "assigned", { owner }); return row; };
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

test("#2295: a final state move names its guard in the receipt instead of withholding it", async () => {
  const f = await guardRig();
  const row = f.offer();
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  await f.file("gate", row.id);
  const head = f.git("rev-parse", f.branch);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  f.world.ci = "SUCCESS";
  // The second metadata read is the admission's readiness read; the move lands right after it, as a concurrent actor's would.
  let reads = 0;
  f.world.read = () => {
    if (++reads !== 2) return;
    f.world.afterRead = () => {
      f.world.afterRead = () => {};
      f.board.update(row.id, "user", "done", { state: "in_review", refs: { commit: head } });
    };
  };
  const receipt = await f.file("state moved", row.id);
  expect(reads).toBe(2);
  expect(receipt).toContain(`task #${row.id} is already in_review`);
  expect(receipt).toContain("Read hub_task_pr for the recorded head");
  expect(receipt).not.toContain("withheld");
  expect(f.lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: completion-refused");
  expect(f.board.get(row.id)?.state).toBe("in_review");
  expect(f.git("rev-parse", f.branch)).toBe(head);
});

test("#2295: a quiet append during the managed readback is refused by an earlier fence, never by the readiness one", async () => {
  const f = await guardRig();
  const row = f.offer();
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  await f.file("gate", row.id);
  const head = f.git("rev-parse", f.branch);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  f.world.ci = "SUCCESS";
  // A quiet entry still moves history, and the managed path rechecks it twice before the readiness read: the lifecycle readback below, then the
  // handoff revision. Both refuse first, so the readiness fence is never the refusal an owner sees on a managed completion.
  f.world.read = () => { f.board.update(row.id, "hub", "answer", {}); };
  const receipt = await f.file("quiet drift", row.id);
  expect(receipt).toContain("changed during lifecycle readback");
  expect(receipt).not.toContain("review readiness unknown");
  expect(receipt).not.toContain("withheld");
  expect(f.lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: completion-refused");
  expect(f.git("rev-parse", f.branch)).toBe(head);
});

test("#2295: a model failure after a successful managed completion needs review and replays nothing", async () => {
  const f = await guardRig("local");
  const row = f.offer();
  f.tasks.accept("local", row.id);
  const base = f.git("rev-parse", f.branch);
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  const states: string[] = [];
  expect(await localAnswer(f, row.id, states)).toContain("in_review");
  expect(states).toEqual(["accepted", "needs_review"]);
  expect(f.git("rev-list", "--count", `${base}..${f.branch}`)).toBe("1");
  expect(f.board.get(row.id)?.state).toBe("in_review");
});
