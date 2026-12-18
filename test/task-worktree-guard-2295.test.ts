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
import { LocalPeer, taskToolError } from "../src/adapters/local-worker.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { PiToolReceipts } from "../src/pi/tool-receipts.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { startFakeModelServer, toolCall } from "./fakes/model-server.ts";
import { untilThrowTries500Sleep10P1 as until } from "./helpers/until.ts";

// #2295: a hub guard that refuses after the managed commit is reached through Tasks.done itself. No reviewer is named, so AREV names the
// console user inside complete and the readiness read runs after the managed commit.
// The rig repeats the pushed-worktree fixture of test/task-worktree-tasks.test.ts: that file predates this bug fix and stays unchanged.
class GuardPeer extends BasePeer {
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(_envs: Envelope[]) {}
}
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); delete process.env.OMNIROUTE_API_KEY; });

const CHECKS = ["check (ubuntu-latest)", "seeded guards"];
const OPEN_ROUTING = "[local]\nfixed_model=\"m\"\n[classes.implement]\npeers=[\"pi\",\"codex\",\"local\"]\n";
const FIXED = POST_EFFECT_CAUSE_TEXT["completion-refused"];

/**
 * One real local-worker turn. The model calls hub_task_done once, the worker answers through its own handler, and the answer is read from the
 * next model request: what the local model is actually shown. The task tool makes the two calls src/hub/control/task-ops.ts makes for it.
 */
async function localAnswer(f: Awaited<ReturnType<typeof guardRig>>, id: number, retained?: string[]): Promise<string> {
  const model = startFakeModelServer({ key: "sk-fake-secret", script: body => body.messages.some(message => message.role === "tool") ? { content: "stopped" } : { tool_calls: [toolCall("hub_task_done", { id, summary: "finished" })] } });
  process.env.OMNIROUTE_API_KEY = "sk-fake-secret";
  const bus = new Bus({ batchMs: 0 });
  const worker = new LocalPeer("local", { cwd: f.cwd, omni: new OmniRoute({ urls: [model.url], access_hosts: [] }), fixedModel: "m", tools: { deny: [], permit: async () => true },
    taskTool: async (name, args) => { expect(name).toBe("hub_task_done"); return (await f.tasks.done("local", args.id, String(args.summary), await f.tasks.worktreeHandoff("local", args.id, undefined))).state; } });
  bus.add(worker); await worker.start();
  cleanup.push(model.stop, () => worker.stop(), () => bus.closeJournal());
  await worker.deliver([newEnvelope("user", "file the task", { to: ["local"] })], `local-${model.url}`);
  await until(() => model.requests.length >= 2 && worker.state === "idle", "local turn");
  if (retained) {
    await worker.deliver([newEnvelope("user", "read the previous outcome", { to: ["local"] })], `history-${model.url}`);
    await until(() => model.requests.length >= 3 && worker.state === "idle", "next local turn");
    for (const message of model.requests[2]!.body.messages) if (message.role === "tool") retained.push(String(message.content));
  }
  return String(model.requests[1]!.body.messages.findLast((message: { role: string }) => message.role === "tool")?.content);
}

async function guardRig(routing?: string, owner: "pi" | "local" = "pi") {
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
  const world = { ci: "PENDING", read: () => {}, lifecycle: () => {}, calls: [] as string[] };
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
    capabilities: () => ({ pi: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true }, local: { tests: true, spec: true, network: true, worktree: true } }) });
  const offer = (signals: string[] = ["needs_worktree"]) => { const row = board.propose("user", { title: "raise the pin", class: "implement", signals: signals as any }); board.update(row.id, "user", "assigned", { owner }); return row; };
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
  // The local worker shares this path and reads only the error text: it gets the same cause (Tasks verified owner and privacy here), and a
  // turn that was private at dispatch the fixed wording. Its real handler is exercised in the two local tests below.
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
  const open = OPEN_ROUTING;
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

test("#2295: three more guards on the post-push path reach the receipt through Tasks.done, each with the code alone in the log", async () => {
  const f = await guardRig();
  const row = f.offer();
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  // The lifecycle gate: the first filing commits, records the head with an unknown local result, and is refused for it.
  const gate = await f.file("gate", row.id);
  const head = f.git("rev-parse", f.branch);
  expect(gate).toContain(`${FIXED}. PR #32 at ${head}. Read hub_task_pr for the recorded head. task #1: SDLC review blocked: local gate on current head missing or failed)`);
  expect(f.lines).toEqual(["pi tool hub_task_done stayed unsettled: completion-refused"]);
  // Two drift guards: the row changes under the lifecycle gate's readback, then under the next read, where the managed revision no longer matches.
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  const noteOnRead = (nth: number) => { let reads = 0; f.world.read = () => { if (++reads === nth) f.board.update(row.id, "user", "note", {}); }; };
  noteOnRead(1);
  const readback = await f.file("readback", row.id);
  expect(readback).toContain(`${FIXED}. PR #32 at ${head}. Read hub_task_pr for the recorded head. task #1: changed during lifecycle readback; retry on current work)`);
  noteOnRead(2);
  const drift = await f.file("drift", row.id);
  expect(drift).toContain(`${FIXED}. PR #32 at ${head}. Read hub_task_pr for the recorded head. managed handoff changed; inspect the task and GitHub before retrying)`);
  expect(f.lines).toEqual(Array(3).fill("pi tool hub_task_done stayed unsettled: completion-refused"));
  for (const receipt of [gate, readback, drift]) expect(receipt).not.toContain("withheld");
  expect(f.board.get(row.id)?.state).toBe("in_progress");
  expect(f.git("rev-parse", f.branch)).toBe(head);   // neither refusal committed again
});

test("#2295: the local worker's model reads a guard's cause for the public task it owns", async () => {
  const f = await guardRig(undefined, "local");
  const row = f.offer();
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("local", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  const gate = await localAnswer(f, row.id);
  const head = f.git("rev-parse", f.branch);
  expect(gate).toBe(`error: ${FIXED}. PR #32 at ${head}. Read hub_task_pr for the recorded head. task #1: SDLC review blocked: local gate on current head missing or failed`);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  expect(await localAnswer(f, row.id)).toBe(`error: ${FIXED}. PR #32 at ${head}. Read hub_task_pr for the recorded head. premature review: exact-head full CI is not green: pending check (ubuntu-latest); pending seeded guards (task #1)`);
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});

test("#2295: a task that turns private during the first lifecycle read shows the local worker's model the fixed wording alone", async () => {
  const f = await guardRig(`${OPEN_ROUTING}[constraints]\npii=\"off\"\n`, "local");
  const row = f.offer(["needs_worktree", "pii"]);
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("local", row.id);
  const base = f.git("rev-parse", f.branch);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  // The turn starts public, so the worker's own privacy flag is false for the whole call. The policy tightens to local_only inside the
  // lifecycle PR read of the first managed commit; the gate then refuses with the task id and its blockers.
  let tightened = 0;
  f.world.lifecycle = () => { tightened++; writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), OPEN_ROUTING); };
  expect(await localAnswer(f, row.id)).toBe(`error: ${FIXED}`);
  expect(tightened).toBe(1);
  expect(f.git("rev-parse", f.branch)).not.toBe(base);   // the managed commit happened: this is the post-effect path
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});

test("#2295: the final readiness read turns private before pending checks reach local input or later history", async () => {
  const f = await guardRig(`${OPEN_ROUTING}[constraints]\npii="off"\n`, "local");
  const row = f.offer(["needs_worktree", "pii"]);
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("local", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  expect(await localAnswer(f, row.id)).toContain("local gate on current head missing or failed");
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  let reads = 0;
  f.world.read = () => { if (++reads === 2) writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), OPEN_ROUTING); };
  const retained: string[] = [];
  const answer = await localAnswer(f, row.id, retained);
  expect(reads).toBe(2);
  expect([answer, ...retained]).toEqual([`error: ${FIXED}`, `error: ${FIXED}`]);
  expect(f.board.get(row.id)?.state).toBe("in_progress");
});

test("#2295: the managed catch strips row text before either renderer for both guard classes", async () => {
  const f = await guardRig(`${OPEN_ROUTING}[constraints]\npii="off"\n`);
  const row = f.offer(["needs_worktree", "pii"]);
  f.board.update(row.id, "user", "link issue", { sdlc: { stage: "build", issue: 7, repo: "example/repo" } });
  f.tasks.accept("pi", row.id);
  f.enforce();
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  const tighten = () => writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), OPEN_ROUTING);
  const submit = async () => {
    const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
    const refusal: unknown = await f.tasks.done("pi", row.id, "finished", refs).catch(error => error);
    expect(refusal).toBeInstanceOf(Error);
    return refusal as Error;
  };
  f.world.lifecycle = tighten;
  const early = await submit();
  f.world.lifecycle = () => {};
  writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), `${OPEN_ROUTING}[constraints]\npii="off"\n`);
  f.board.update(row.id, "user", "local gate", { sdlc: { ...f.board.get(row.id)!.sdlc!, localResult: "passed" } });
  let reads = 0;
  f.world.read = () => { if (++reads === 2) tighten(); };
  const late = await submit();
  expect(reads).toBe(2);
  for (const error of [early, late]) {
    expect(error.constructor).toBe(Error);
    expect(error.message).toBe(FIXED);
    expect(error).not.toHaveProperty("ownerDetail");
    expect(error).not.toHaveProperty("receiptDetail");
  }
});

test("#2295: the previous owner cannot receive detail after a managed commit changes hands", async () => {
  const f = await guardRig();
  const row = f.offer();
  f.tasks.accept("pi", row.id);
  writeFileSync(join(f.worktree, "a.txt"), "edited\n");
  const refs = await f.tasks.worktreeHandoff("pi", row.id, undefined);
  expect(refs?.commit).toBe(f.git("rev-parse", f.branch));
  f.board.update(row.id, "user", "assigned", { owner: "codex" });
  const error = await f.tasks.done("pi", row.id, "finished", refs).catch(error => error);
  expect(error.constructor).toBe(Error);
  expect(error.message).toBe(FIXED);
  expect(taskToolError(false)(error)).toBe(`error: ${FIXED}`);
  expect(error).not.toHaveProperty("ownerDetail");
});
