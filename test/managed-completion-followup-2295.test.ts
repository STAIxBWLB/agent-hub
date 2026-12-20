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
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import type { Envelope } from "../src/hub/envelope.ts";

// #2295: a hub guard that refuses after the managed commit is reached through Tasks.done itself. No reviewer is named, so AREV names the
// console user inside complete and the readiness read runs after the managed commit.
// The rig repeats the pushed-worktree fixture of test/task-worktree-tasks.test.ts: that file predates this bug fix and stays unchanged.
class GuardPeer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(_envs: Envelope[]) {}
}
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const CHECKS = ["check (ubuntu-latest)", "seeded guards"];
const OPEN_ROUTING = "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\",\"local\"]\n";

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
