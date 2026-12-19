import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { classifyPeerCommand } from "../src/cli/identity.ts";

// #2248: record, release-assign, train and plan-review join accept as the conductor's person-instructed steps.
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });
const gh: SdlcGh = async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 7, state: "OPEN", createdAt: "2026-10-18T00:00:00Z", lastEditedAt: "2026-10-18T01:00:00Z" } } } }) });

function rig(opts: { onHash?: (roles: Record<string, string[]>) => void } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-steps-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const roles: Record<string, string[]> = { claude: ["conductor", "planner"], kimi: ["planner"], codex: ["implementer"] };
  // A second planner is online, so the tool's independence rule applies to the conductor as plan author.
  (bus as unknown as { stateOf: (peer: string) => string }).stateOf = () => "idle";
  // `onHash` runs inside the deliverable reader, which is the only await a receipt with deliverables spends before its write.
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", notify: () => {}, wipLimit: () => 1, routing: () => loadRouting(cwd), sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh },
    ...(opts.onHash ? { executionRoot: () => { opts.onHash!(roles); return cwd; } } : {}) });
  const task = board.propose("user", { title: "ordinary implementation", class: "implement", backlog: true });
  board.update(task.id, "user", "lifecycle", { sdlc: { stage: "build", repo: "owner/repo", issue: 7 } });
  board.update(task.id, "claude", "planned", { plan: { steps: [{ description: "author the change" }] } });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { board, tasks, task, bus, cwd };
}

test("#2248 AC3: a conductor-run plan review of its own plan passes independence and is marked, while the tool keeps the rule", async () => {
  const r = rig(), revision = r.board.get(r.task.id)!.planningRevision ?? 0;
  await expect(r.tasks.recordPlanReview("claude", r.task.id, { revision, reason: "own plan" })).rejects.toThrow("an independent planner reviews this plan");
  const saved = await r.tasks.conductorStep("claude", "record a plan review", "ahub sdlc plan-review", () => r.tasks.recordPlanReview("claude", r.task.id, { revision, reason: "person asked me to review it" }));
  expect(saved.sdlc?.planReview).toMatchObject({ planner: "claude", planAuthor: "claude", selfReview: true, conductorRun: true });
  const entry = saved.history.at(-1)!;
  expect(entry).toMatchObject({ event: "plan reviewed", by: "claude" });   // AC4: the conductor, never user
  expect(entry.note).toContain("run by the conductor on the person's instruction");
  // The authority ends with the step: the same peer's next tool call is refused again.
  await expect(r.tasks.recordPlanReview("claude", r.task.id, { revision, reason: "again" })).rejects.toThrow("an independent planner reviews this plan");
});

test("#2248 AC2: every other peer is refused before any effect, and a conductor in a private turn too", async () => {
  const r = rig(), before = JSON.stringify(r.board.get(r.task.id));
  for (const peer of ["codex", "kimi"]) await expect(r.tasks.conductorStep(peer, "record a plan review", "ahub sdlc plan-review", async () => "ran")).rejects.toThrow("only the person or the current configured conductor");
  (r.tasks as unknown as { d: { privateTurn?: (peer: string) => boolean } }).d.privateTurn = peer => peer === "claude";
  await expect(r.tasks.conductorStep("claude", "record a plan review", "ahub sdlc plan-review", async () => "ran")).rejects.toThrow("private turn");
  expect(JSON.stringify(r.board.get(r.task.id))).toBe(before);
});

test("#2248 AC1: the conductor records evidence on a task it does not own, as itself, only inside the step", async () => {
  const r = rig(), task = r.board.propose("user", { title: "owned elsewhere", class: "implement" });
  r.board.update(task.id, "user", "assigned", { owner: "codex", reviewer: "user" });
  await expect(r.tasks.recordSdlc("claude", task.id, { repo: "owner/repo", issue: 7 })).rejects.toThrow("owner, reviewer or console user");
  const saved = await r.tasks.conductorStep("claude", "record lifecycle evidence", "ahub sdlc record", () => r.tasks.recordSdlc("claude", task.id, { repo: "owner/repo", issue: 7 }));
  expect(saved.sdlc).toMatchObject({ repo: "owner/repo", issue: 7 });
  expect(saved.history.at(-1)!.by).toBe("claude");
});

test("#2248 the conductor moves a pinned task's release as itself; the same tool call without the step is refused", async () => {
  const r = rig(), release = await r.tasks.newRelease("user", { name: "0.66.0", goal: "ship", order: 1 });
  r.board.plan(r.task.id, "user", { pinned: true, release: release.id }, r.board.get(r.task.id)!.planningRevision ?? 0, "pin it", false);
  const now = r.board.get(r.task.id)!.planningRevision ?? 0;
  await expect(r.tasks.assignRelease("claude", { id: r.task.id, revision: now, release: null, reason: "by tool" })).rejects.toThrow("planning requires a person or configured planner role");
  const moved = await r.tasks.conductorStep("claude", "assign a release", "ahub sdlc release-assign", () => r.tasks.assignRelease("claude", { id: r.task.id, revision: now, release: null, reason: "person asked" }));
  expect(moved.release ?? null).toBeNull();
  expect(moved.history.at(-1)!.by).toBe("claude");
  expect(moved.history.at(-1)!.note).toContain("person asked");
});

test("#2248 the agent-shell classes admit the conductor for the five forms and keep train report a read", () => {
  for (const args of [["record", "5", "{}"], ["release-assign", "5", "0", "none", "why"], ["plan-review", "5", "0", "why"], ["train", "cut", "1", "0"], ["train", "configure", "1", "0", "{}"]]) expect(classifyPeerCommand("sdlc", args)).toBe("conductor");
  expect(classifyPeerCommand("sdlc", ["train", "report", "1"])).not.toBe("conductor");
});

// #2279: the grant that admitted the step is rechecked on the fresh task after the hash. Keeping only the planner role would otherwise admit the peer
// through the lifecycle call's planner-stage arm, which commits the records the step hashed. The recheck runs before the lifecycle call's own rules, so
// the refusal names the authority that ended rather than the owner rule the peer would have been judged by next.
test("#2248 a conductor whose role ends while its deliverables are hashed records none of them", async () => {
  const r = rig({ onHash: roles => { roles.claude = ["planner"]; } });
  writeFileSync(join(r.cwd, "deck.pptx"), "slides");
  const task = r.board.propose("user", { title: "owned elsewhere", class: "implement" });
  r.board.update(task.id, "user", "assigned", { owner: "codex", reviewer: "user" });
  const before = JSON.stringify(r.board.get(task.id));
  const receipt = { stage: "build", repo: "owner/repo", issue: 7, deliverables: [{ path: "deck.pptx", format: "pptx" }] };
  await expect(r.tasks.conductorStep("claude", "record lifecycle evidence", "ahub sdlc record", () => r.tasks.recordSdlc("claude", task.id, receipt)))
    .rejects.toThrow("the conductor's grant to record lifecycle evidence ended while it ran");
  expect(JSON.stringify(r.board.get(task.id))).toBe(before);
});

// #2279: the records a deliverable receipt hashes are committed by the lifecycle call, which admits a planner for a stage-only receipt. A planner that
// does not own the task must not ride that arm with deliverables it never hashed.
test("#2279 a planner that is not the owner records no deliverable receipt, while a stage-only one is its to record", async () => {
  const r = rig();
  writeFileSync(join(r.cwd, "deck.pptx"), "slides");
  const task = r.board.propose("user", { title: "owned elsewhere", class: "implement" });
  r.board.update(task.id, "user", "assigned", { owner: "codex", reviewer: "user", planner: "kimi" });
  const before = JSON.stringify(r.board.get(task.id));
  // kimi is this task's planner and not its owner: the stage-only receipt is the arm recordLifecycle grants a planner.
  const stageOnly = await r.tasks.recordSdlc("kimi", task.id, { stage: "build", repo: "owner/repo", issue: 7 });
  expect(stageOnly.sdlc).toMatchObject({ repo: "owner/repo", issue: 7 });
  const recorded = JSON.stringify(r.board.get(task.id));
  await expect(r.tasks.recordSdlc("kimi", task.id, { stage: "build", repo: "owner/repo", issue: 7, deliverables: [{ path: "deck.pptx", format: "pptx" }] }))
    .rejects.toThrow("only the task owner, reviewer or console user may record lifecycle evidence");
  expect(JSON.stringify(r.board.get(task.id))).toBe(recorded);
  expect(before).not.toBe(recorded);
  // The rule answers before the hub reads any named file: an absent path is refused as authority, never as a missing deliverable.
  await expect(r.tasks.recordSdlc("kimi", task.id, { stage: "build", repo: "owner/repo", issue: 7, deliverables: [{ path: "absent.pptx", format: "pptx" }] }))
    .rejects.toThrow("only the task owner, reviewer or console user may record lifecycle evidence");
});
