import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";

const cleanups: (() => void)[] = [];
const gh: SdlcGh = async () => ({ code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: 7, state: "OPEN", createdAt: "2026-10-18T00:00:00Z", lastEditedAt: "2026-10-18T01:00:00Z" } } } }) });
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function rig() {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-person-step-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const roles = { claude: ["conductor", "planner"], kimi: ["planner"] };
  (bus as unknown as { stateOf: (peer: string) => string }).stateOf = () => "idle";
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", notify: () => {}, wipLimit: () => 1, routing: () => loadRouting(cwd), sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh } });
  const task = board.propose("user", { title: "ordinary implementation", class: "implement", backlog: true });
  board.update(task.id, "user", "lifecycle", { sdlc: { stage: "build", repo: "owner/repo", issue: 7 } });
  board.update(task.id, "claude", "planned", { plan: { steps: [{ description: "author the change" }] } });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { board, tasks, task };
}

test("conductor SDLC person steps persist host-owned attribution and bounded subjects", async () => {
  const r = rig(), revision = r.board.get(r.task.id)!.planningRevision ?? 0;
  const reviewed = await r.tasks.conductorStep("claude", "record plan review", "ahub sdlc plan-review", () => r.tasks.recordPlanReview("claude", r.task.id, { revision, reason: "person asked" }));
  expect(reviewed.history.at(-1)).toMatchObject({ personStep: { instructed: true }, personStepSubject: { kind: "plan-review" } });

  const release = await r.tasks.newRelease("user", { name: "0.66.0", goal: "ship", order: 1 });
  const current = r.board.get(r.task.id)!;
  const assigned = await r.tasks.conductorStep("claude", "assign a release", "ahub sdlc release-assign", () => r.tasks.assignRelease("claude", { id: current.id, revision: current.planningRevision ?? 0, release: release.id, reason: "person asked" }));
  expect(assigned.history.at(-1)).toMatchObject({ personStep: { instructed: true }, personStepSubject: { kind: "release", id: String(release.id) } });
});

test("a note that imitates legacy conductor provenance does not create structured attribution", () => {
  const r = rig();
  const changed = r.board.update(r.task.id, "user", "lifecycle", { sdlc: { ...r.task.sdlc, stage: "build" } }, "user text (run by the conductor on the person's instruction)");
  expect(changed.history.at(-1)).not.toHaveProperty("personStep");
  expect(changed.history.at(-1)).not.toHaveProperty("personStepSubject");
});
