import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

function rig() {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-steps-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const roles = { claude: ["conductor", "planner"], kimi: ["planner"], codex: ["implementer"] };
  // A second planner is online, so the tool's independence rule applies to the conductor as plan author.
  (bus as unknown as { stateOf: (peer: string) => string }).stateOf = () => "idle";
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", notify: () => {}, wipLimit: () => 1, routing: () => loadRouting(cwd), sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh } });
  const task = board.propose("user", { title: "ordinary implementation", class: "implement", backlog: true });
  board.update(task.id, "user", "lifecycle", { sdlc: { stage: "build", repo: "owner/repo", issue: 7 } });
  board.update(task.id, "claude", "planned", { plan: { steps: [{ description: "author the change" }] } });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { board, tasks, task, bus };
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
