import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB, type PeerState } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { needs } from "../src/ui/needs.ts";
import { attentionFacts } from "../src/cli/attention.ts";
import { TaskWorktrees, type TaskWorktreePort } from "../src/hub/task-worktree.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";
import { DEFAULT_TASK_SWEEP } from "../src/hub/task-sweep.ts";

class EscalationPeer extends BasePeer {
  got: import("../src/hub/envelope.ts").Envelope[] = [];
  async deliver(envs: import("../src/hub/envelope.ts").Envelope[]) { this.got.push(...envs); }
  async start() { this.setState("idle"); }
  async stop() {}
  set(state: PeerState) { this.setState(state); }
}

const clean: (() => void)[] = [];
afterEach(() => { for (const fn of clean.splice(0)) fn(); });

async function fixture(options: { escalation?: string[]; wip?: number; taskWorktree?: TaskWorktreePort } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-escalation-2307-"));
  mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  const template = await Bun.file(join(import.meta.dir, "../templates/routing.toml")).text();
  const escalation = options.escalation ?? ["codex", "kimi"];
  const routing = template.replace(/(\[classes\.implement\][\s\S]*?escalate_to = )\[[^\]]*\]/, `$1[${escalation.map(peer => JSON.stringify(peer)).join(", ")}]`);
  writeFileSync(join(cwd, ".agenthub", "routing.toml"), routing);
  let board = new Board(join(cwd, "hub.db"));
  const bus = new Bus({ batchMs: 0 });
  const peers = { claude: new EscalationPeer("claude"), codex: new EscalationPeer("codex"), kimi: new EscalationPeer("kimi") };
  for (const peer of Object.values(peers)) { bus.add(peer); await peer.start(); }
  const notices: string[] = [];
  const makeTasks = () => new Tasks({ board, bus, cwd, taskWorktree: options.taskWorktree, project: "fixture", routing: () => loadRouting(cwd), notify: line => notices.push(line), ...(options.wip ? { wipLimit: () => options.wip! } : {}) });
  let tasks = makeTasks();
  const task = (refs: Record<string, unknown> = {}) => {
    const row = board.propose("claude", { title: "synthetic work", class: "implement", refs });
    return board.update(row.id, "claude", "accepted", { owner: "claude", state: "in_progress" });
  };
  clean.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return {
    cwd, bus, peers, task, notices, get board() { return board; }, get tasks() { return tasks; },
    restart() { board.close(); board = new Board(join(cwd, "hub.db")); tasks = makeTasks(); },
  };
}

for (const blocked of ["offline", "budget-paused", "wip-full"] as const) test(`#2307 rejections escalation leaves owner in place for ${blocked} peer and records one durable waiting episode`, async () => {
  const f = await fixture({ escalation: ["codex"] , ...(blocked === "wip-full" ? { wip: 1 } : {}) });
  const task = f.task();
  if (blocked === "offline") f.peers.codex.set("offline");
  if (blocked === "budget-paused") { f.bus.pause("codex"); writeFileSync(join(f.cwd, ".agenthub", "routing.toml"), (await Bun.file(join(f.cwd, ".agenthub", "routing.toml")).text()).replace('budget_paused = "skip_peer"', 'budget_paused = "off"')); }
  if (blocked === "wip-full") {
    const occupied = f.board.propose("claude", { title: "occupies candidate", class: "implement" });
    f.board.update(occupied.id, "claude", "accepted", { owner: "codex", state: "in_progress" });
    expect(f.tasks.wip("codex")).toBe(1);
    expect(f.tasks.wipLimit("codex")).toBe(1);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.tasks.escalate(HUB, task.id, "2 consecutive changes_requested", "rejections");
    expect(f.board.get(task.id)?.owner).toBe("claude");
  }
  f.restart();
  await f.tasks.escalate(HUB, task.id, "2 consecutive changes_requested", "rejections");
  expect(f.tasks.escalationNeeds()).toEqual([{ id: task.id }]);
  const held = f.board.get(task.id)!;
  expect(held.owner).toBe("claude");
  expect(f.notices.filter(line => line.includes("escalation waiting"))).toHaveLength(1);
  expect(held.history.find(entry => entry.escalationWaiting)?.escalationWaiting?.skipped).toContainEqual({ peer: "codex", reason: blocked === "wip-full" ? "wip" : blocked });
  expect(held.history.filter(entry => entry.event === "escalation waiting")).toHaveLength(1);
});

test("#2307 exact-artifact escalation never changes owner or sends an offer that needs a checkout transfer", async () => {
  const f = await fixture({ escalation: ["codex"] });
  const task = f.task({ branch: "feature/exact-artifact", commit: "a".repeat(40), repo: "example/repo" });
  const beforeBranch = task.refs.branch;
  const result = await f.tasks.escalate(HUB, task.id, "2 consecutive changes_requested", "rejections");
  expect(result.owner).toBe("claude");
  expect(result.refs.branch).toBe(beforeBranch);
  expect(f.peers.codex.got.filter(envelope => envelope.kind === "task")).toEqual([]);
  expect(result.history.filter(entry => entry.event === "escalation waiting")).toHaveLength(1);
});

test("#2307 an eligible idle candidate receives a retry for branchless work and clears the waiting episode", async () => {
  const f = await fixture({ escalation: ["codex"] });
  const task = f.task();
  f.bus.pause("codex");
  await f.tasks.escalate(HUB, task.id, "2 consecutive changes_requested", "rejections");
  expect(f.board.get(task.id)?.owner).toBe("claude");
  const before = needs({ escalations: f.tasks.escalationNeeds() }, Date.now());
  expect(before.items).toEqual([{ kind: "escalation", level: "act", class: "judgment", id: task.id }]);
  expect(attentionFacts(before.items)).toEqual([{ kind: "escalation", id: task.id }]);
  f.bus.resume("codex");
  await Bun.sleep(0);
  const result = f.board.get(task.id)!;
  expect(result.owner).toBe("codex");
  expect(f.tasks.escalationNeeds()).toEqual([]);
  expect(result.history.filter(entry => entry.event === "escalation waiting")).toHaveLength(1);
  expect(result.history.filter(entry => entry.event === "escalated")).toHaveLength(1);
});

test("#2307 a review spend cap waits for a candidate after the owner becomes idle", async () => {
  const f = await fixture({ escalation: ["codex"] });
  const task = f.task();
  f.peers.claude.set("busy");
  f.bus.pause("codex");
  await f.tasks.escalate(HUB, task.id, "memory review spend cap", "budget");

  f.peers.claude.set("idle");
  expect(f.tasks.escalationNeeds()).toEqual([{ id: task.id }]);
  expect(f.board.get(task.id)?.owner).toBe("claude");

  f.bus.resume("codex");
  await until(() => f.board.get(task.id)?.owner === "codex", "spend cap transfers when candidate resumes");
  expect(f.board.get(task.id)?.history.findLast(entry => entry.event === "escalated")?.reason).toBe("budget");
  expect(f.tasks.escalationNeeds()).toEqual([]);
});

test("#2307 the last decline after escalation restores the former owner instead of unassigning the task", async () => {
  const f = await fixture({ escalation: ["codex"] });
  f.peers.kimi.set("offline");
  const task = f.task();
  await f.tasks.escalate(HUB, task.id, "2 consecutive changes_requested", "rejections");
  expect(f.board.get(task.id)?.owner).toBe("codex");
  const result = await f.tasks.decline("codex", task.id, "cannot continue safely");
  expect(result.owner).toBe("claude");
  expect(result.state).not.toBe("unassigned");
  await until(() => f.peers.claude.got.some(e => e.kind === "task" && e.refs?.task === String(task.id)
    && e.body.includes("returned to you") && e.body.includes("ahub task show " + task.id)), "restored owner notification");
  expect(f.notices.some(line => line.includes("declined by codex"))).toBe(true);
  expect(result.history.filter(entry => entry.event === "escalation waiting")).toHaveLength(1);
});

test("#2307 a registered checkout blocks escalation and pause reassignment without a checkout write", async () => {
  const mutations: string[] = [];
  const f = await fixture({ escalation: ["codex"], taskWorktree: {
    applies: peer => peer === "claude",
    available: () => ({ ok: true }),
    describe: peer => peer === "claude" ? { path: "/private/holder", branch: "work", base: "main" } : undefined,
    create() { mutations.push("create"); throw new Error("unexpected checkout"); },
    async commitAndPush() { mutations.push("push"); throw new Error("unexpected push"); },
    remove() { mutations.push("remove"); throw new Error("unexpected cleanup"); },
  } });
  const original = f.task();
  f.bus.pause("claude");
  await f.tasks.reassignForPause("claude", undefined);
  const held = await f.tasks.escalate(HUB, original.id, "failed review", "rejections");
  expect(held).toMatchObject({ owner: original.owner, state: original.state });
  expect(held.history.filter(entry => entry.event === "escalation waiting")).toHaveLength(1);
  expect(f.tasks.escalationNeeds()).toEqual([{ id: original.id }]);
  expect(f.notices.join(" ")).not.toContain("/private/holder");
  expect(mutations).toEqual([]);
});

test("#2307 changing a reason refreshes the same judgment and never reopens a rejection to nobody", async () => {
  const f = await fixture({ escalation: ["codex"] });
  const original = f.task();
  f.board.update(original.id, "claude", "done", { state: "in_review" });
  f.board.update(original.id, "user", "changes_requested", { state: "changes_requested", rejections: 3 });
  f.peers.codex.set("busy");
  await f.tasks.escalate(HUB, original.id, "review", "rejections");
  f.bus.pause("codex");
  const row = await f.tasks.escalate(HUB, original.id, "review", "rejections");
  expect(row).toMatchObject({ state: "changes_requested", owner: "claude" });
  expect(row.history.at(-1)?.event).toBe("escalation reasons");
  expect(row.history.at(-1)?.note).toContain("budget-paused");
  expect(f.notices.filter(line => line.includes("escalation waiting"))).toHaveLength(1);
  expect(f.tasks.escalationNeeds()).toEqual([{ id: original.id }]);
});

test("#2307 a successful escalation records the skipped peers and never falls back to a paused reservation", async () => {
  const f = await fixture();
  const row = f.task();
  f.board.update(row.id, "user", "reserved", { reserved: "codex" });
  f.bus.pause("codex");
  const moved = await f.tasks.escalate(HUB, row.id, "review", "rejections");
  expect(moved.owner).toBe("kimi");
  expect(moved.history.findLast(h => h.event === "escalated")?.note).toContain("codex (budget-paused)");
  expect(f.tasks.escalationNeeds()).toEqual([]);
});

test("#2307 a missing registration is distinct from an unreadable or unrelated holder registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-registration-2307-"));
  clean.push(() => rmSync(root, { recursive: true, force: true }));
  const stateFile = join(root, "worktrees.json");
  const port = new TaskWorktrees({ root, stateFile, applies: peer => peer === "claude", deny: () => [], protectInstructions: () => true });
  const f = await fixture({ escalation: ["codex"], taskWorktree: port });
  const row = f.task();
  expect(port.registration(row.id)).toBe("absent");
  writeFileSync(stateFile, "{");
  expect(port.registration(row.id)).toBe("unknown");
  expect((await f.tasks.escalate(HUB, row.id)).owner).toBe("claude");
  const holder = { peer: "kimi", task: row.id, path: join(root, "elsewhere"), branch: "work", base: "f".repeat(40) };
  writeFileSync(stateFile, JSON.stringify({ [`kimi-${row.id}`]: holder }));
  expect(port.registration(row.id)).toBe("held");
  expect((await f.tasks.escalate(HUB, row.id)).owner).toBe("claude");
  expect(port.registration(row.id + 1)).toBe("absent");
  expect(f.tasks.escalationNeeds()).toEqual([{ id: row.id }]);
});

test("#2307 a waiting escalation keeps the first two sweep reminders and blocks automatic movement", async () => {
  const f = await fixture({ escalation: ["codex"] });
  f.tasks.configureSweep({ ...DEFAULT_TASK_SWEEP, enabled: true,
    idle_min: 1, ladder_min: 1, auto_reassign: true });
  const row = f.task();
  f.peers.codex.set("offline");
  const held = await f.tasks.escalate(HUB, row.id, "review", "rejections");
  const start = held.history.at(-1)!.at;
  const steps: number[] = [];
  for (const minutes of [2, 4, 6]) {
    await Bun.sleep(0);
    const results = await f.tasks.sweep(start + minutes * 60_000);
    steps.push(...results.map(r => r.finding.step));
  }
  expect(steps).toEqual([1, 2]);
  expect(f.board.get(row.id)!.owner).toBe("claude");
  expect(f.tasks.escalationNeeds()).toEqual([{ id: row.id }]);
});

test("#2307 a returning owner ends a budget wait without a transfer or a second judgment", async () => {
  const f = await fixture({ escalation: ["codex"] });
  const row = f.task({ branch: "retained", repo: "owner/repo" });
  f.bus.pause("claude");
  await f.tasks.reassignForPause("claude", undefined);
  expect(f.tasks.escalationNeeds()).toEqual([{ id: row.id }]);
  f.bus.resume("claude");
  await Bun.sleep(0);
  expect(f.tasks.escalationNeeds()).toEqual([]);
  f.restart();
  expect(f.tasks.escalationNeeds()).toEqual([]);
  expect(f.board.get(row.id)!.owner).toBe("claude");
});

test("#2307 a held checkout refuses the escalated owner's decline before any assignment or checkout change", async () => {
  let registered = false;
  const f = await fixture({ escalation: ["codex"], taskWorktree: {
    applies: peer => peer === "codex",
    available: () => ({ ok: true }),
    registration: () => registered ? "held" : "absent",
    describe: () => undefined,
    create() { registered = true; return { ok: true, created: true, branch: "held", base: "main", path: "work" }; },
    async commitAndPush() { throw new Error("unexpected push"); },
    remove() { registered = false; throw new Error("unexpected cleanup"); },
  } });
  const task = f.task();
  await f.tasks.escalate(HUB, task.id, "review", "rejections");
  f.tasks.accept("codex", task.id);
  const accepted = f.board.get(task.id)!;
  expect(registered).toBe(true);
  await expect(f.tasks.decline("codex", task.id, "cannot continue")).rejects.toThrow("checkout");
  expect(f.board.get(task.id)).toEqual(accepted);
  expect(registered).toBe(true);
});

test("#2307 idle retries with an exclusive checkout do not rewrite the wait or restart the sweep", async () => {
  const f = await fixture();
  f.tasks.configureSweep({ ...DEFAULT_TASK_SWEEP, enabled: true, idle_min: 1, ladder_min: 1 });
  const row = f.task({ branch: "work", repo: "example/repo", commit: "a".repeat(40) });
  f.peers.codex.set("busy");
  const first = await f.tasks.escalate(HUB, row.id, "review", "rejections");
  const start = first.history.at(-1)!.at;
  expect((await f.tasks.sweep(start + 120_000)).map(x => x.finding.step)).toEqual([1]);
  const before = f.board.get(row.id)!.history;
  f.peers.codex.set("idle");
  await Bun.sleep(0);
  expect(f.board.get(row.id)!.history).toEqual(before);
  expect((await f.tasks.sweep(start + 240_000)).map(x => x.finding.step)).toEqual([2]);
});
