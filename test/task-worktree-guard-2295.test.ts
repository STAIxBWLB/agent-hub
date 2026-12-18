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
import { POST_EFFECT_CAUSE_TEXT } from "../src/hub/tool-refusal.ts";
import { taskToolError } from "../src/adapters/local-worker.ts";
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
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

const CHECKS = ["check (ubuntu-latest)", "seeded guards"];

async function guardRig(routing?: string) {
  const base = mkdtempSync(join(tmpdir(), "ahub-task-worktree-guard-")); cleanup.push(() => rmSync(base, { recursive: true, force: true })); // registered before anything can throw
  const dir = realPath(base), cwd = join(dir, "project"), state = join(dir, "state");
  mkdirSync(cwd); mkdirSync(state); mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), routing ?? "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\"]\n");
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
  for (const id of ["pi", "codex"]) { const peer = new GuardPeer(id); bus.add(peer); await peer.start(); }
  const worktrees = new TaskWorktrees({ root: cwd, stateFile: join(state, "task-worktrees.json"), applies: peer => peer === "pi" || peer === "local", deny: () => [], protectInstructions: () => false });
  const port = {
    applies: worktrees.applies, available: () => worktrees.available(), create: worktrees.create.bind(worktrees), describe: worktrees.describe.bind(worktrees), remove: worktrees.remove.bind(worktrees),
    commitAndPush: async (input: Parameters<TaskWorktrees["commitAndPush"]>[0]) => { const result = await worktrees.commitAndPush(input); return result.ok ? { ...result, pushed: true } : result; },
  };
  const world = { ci: "PENDING", read: () => {} };
  const gh: SdlcGh = async args => {
    const head = git("rev-parse", "task/1-pi");
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: JSON.stringify([{ number: 32, state: "OPEN", headRefName: "task/1-pi", headRefOid: head, isDraft: true, isCrossRepository: false, headRepository: { nameWithOwner: "example/repo" } }]) };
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
    capabilities: () => ({ pi: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true } }) });
  const offer = (signals: string[] = ["needs_worktree"]) => { const row = board.propose("user", { title: "raise the pin", class: "implement", signals: signals as any }); board.update(row.id, "user", "assigned", { owner: "pi" }); return row; };
  const lines: string[] = [];
  const receipts = new PiToolReceipts(join(state, "receipts.db"), { warn: line => lines.push(line) });
  cleanup.push(() => { void receipts.close(); });
  receipts.setRegistered(name => name === "hub_task_done");
  const file = (call: string, id: number) => receipts.execute("session", call, "hub_task_done", { task: id }, async () => {
    const refs = await tasks.worktreeHandoff("pi", id, undefined);
    return (await tasks.done("pi", id, "finished", refs)).state;
  });
  return { cwd, board, tasks, git, offer, enforce: () => { lifecycleMode = "enforce"; }, world, lines, file };
}

test("#2295: a pending required check reaches the managed owner's receipt through Tasks.done, and the green re-file reuses the commit", async () => {
  const f = await guardRig();
  const row = f.offer();
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  const base = f.git("rev-parse", "task/1-pi");
  f.enforce();
  writeFileSync(join(f.cwd, ".worktrees", "pi-1", "a.txt"), "edited\n");
  expect(await f.file("commit", row.id)).toContain("local gate on current head missing or failed");   // the managed commit exists from here on
  const head = f.git("rev-parse", "task/1-pi");
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  const blockers = "premature review: exact-head full CI is not green: pending check (ubuntu-latest); pending seeded guards (task #1)";
  const refused = await f.file("pending", row.id);
  expect(refused).toContain(`${POST_EFFECT_CAUSE_TEXT["completion-refused"]}. PR #32 at ${head}. Read hub_task_pr for the recorded head. ${blockers})`);
  expect(refused).not.toContain("withheld");
  expect(f.lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: completion-refused");   // the code, never the blockers
  expect(f.board.get(row.id)?.state).toBe("in_progress");
  // The local worker shares this path and reads only the error text: it gets the same cause, and a private turn the fixed wording.
  const failure = await f.tasks.done("pi", row.id, "finished", await f.tasks.worktreeHandoff("pi", row.id, undefined)).catch(error => error);
  expect(taskToolError(false)(failure)).toBe(`error: ${POST_EFFECT_CAUSE_TEXT["completion-refused"]}. PR #32 at ${head}. Read hub_task_pr for the recorded head. ${blockers}`);
  expect(taskToolError(true)(failure)).toBe(`error: ${POST_EFFECT_CAUSE_TEXT["completion-refused"]}`);
  expect(taskToolError(false)(new Error("plain"))).toBe("error: plain");
  f.world.ci = "SUCCESS";
  expect(await f.file("green", row.id)).toBe("in_review");
  expect(f.board.get(row.id)?.refs.commit).toBe(head);
  expect(f.git("rev-parse", "task/1-pi")).toBe(head);
  expect(f.git("rev-list", "--count", `${base}..task/1-pi`)).toBe("1");
});

test("#2295: a task that turns private during the final readiness read keeps the guard text out of the receipt", async () => {
  const open = "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\"]\n";
  const f = await guardRig(`${open}[constraints]\npii=\"off\"\n`);
  const row = f.offer(["needs_worktree", "pii"]);
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.cwd, ".worktrees", "pi-1", "a.txt"), "edited\n");
  await f.file("commit", row.id);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  // The policy tightens to local_only inside the last read, so both snapshots the admission guard compares are private and it lets the
  // premature-review refusal through with the task id and the check names.
  let reads = 0;
  f.world.read = () => { if (++reads === 2) writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), open); };
  const refused = await f.file("pending", row.id);
  expect(reads).toBe(2);
  expect(refused).toContain("(withheld: ");
  for (const leaked of ["premature review", "check (ubuntu-latest)", "PR #32", "task #1"]) expect(refused).not.toContain(leaked);
  expect(f.lines.at(-1)).toBe("pi tool hub_task_done stayed unsettled: withheld");
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});
