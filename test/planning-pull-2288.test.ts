import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Task } from "../src/hub/board.ts";
import { buildEntryDiagnostic } from "../src/hub/build-entry.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB, USER } from "../src/hub/envelope.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { pulledCapacityReturn } from "./helpers/planning-history-2288.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const date = "2026-12-16T14:02:11Z";
const link = { repo: "owner/repo", issue: 7 };

function rig(cwd = mkdtempSync(join(tmpdir(), "planning-pull-"))) {
  const board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const control = { edited: date };
  const tasks = new Tasks({ cwd, board, bus, project: "fixture", routing: () => loadRouting(cwd),
    roles: { claude: ["planner"], codex: ["implementer"] }, notify: () => {}, wipLimit: () => 3,
    sdlc: { config: () => sdlcConfig({ mode: "enforce", required_checks: ["gate"] }), gh: async () => ({
      code: 0, stdout: JSON.stringify({ data: { repository: { issue: {
        number: link.issue, state: "OPEN", createdAt: date, updatedAt: control.edited, lastEditedAt: control.edited,
      } } } }),
    }) } });
  for (const id of ["claude", "codex"]) bus.add({ id, state: "idle", start: async () => {}, stop: async () => {}, deliver: async () => {} });
  let closed = false;
  const close = () => { if (!closed) { closed = true; tasks.stopCiWatchers(); bus.closeJournal(); board.close(); } };
  cleanup.push(() => { close(); rmSync(cwd, { recursive: true, force: true }); });
  const card = async (accepted = true) => {
    const { id } = board.propose(USER, { title: "reviewed work", class: "implement", planner: "claude", backlog: true, reserved: "codex" });
    board.update(id, USER, "lifecycle", { sdlc: { stage: "build", ...link } });
    if (accepted) await tasks.acceptSpec(USER, id, { ...link, edit: { lastEditedAt: date, updatedAt: date } });
    return tasks.recordPlanReview("claude", id, { revision: 0, reason: "checked scope", review: { scope: "full", reviewers: 1 }, ci: "full" });
  };
  const pull = (task: Task, auto = false) => tasks.pullPlanned(auto ? HUB : "claude",
    { id: task.id, revision: task.planningRevision ?? 0, reason: "ready" }, auto ? { onBehalfOf: "claude" } : {});
  return { cwd, control, tasks, board, card, pull, close };
}

for (const auto of [false, true]) test("#2288 admit the owner with the original review after " + (auto ? "auto_pull" : "planner pull"), async () => {
  const r = rig(), original = await r.card();
  const pulled = await r.pull(original, auto);
  expect(pulled).toMatchObject({ owner: "codex", planningRevision: 1 });
  expect(pulled.history.findLast(entry => entry.event === "backlog pulled")?.by).toBe(auto ? HUB : "claude");
  expect(await r.tasks.planReviewGap(pulled)).toBeUndefined();
  const accepted = await r.tasks.acceptReviewed("codex", pulled.id);
  expect(accepted.state).toBe("in_progress");
  expect(accepted.sdlc?.planReview).toEqual(original.sdlc?.planReview);
  expect(accepted.planningRevision).toBe(1);
});

test("#2288 capacity return and another pull preserve revision proof on disk", async () => {
  const a = rig(), original = await a.card();
  const workload = a.board.propose(USER, { title: "accepted workload", class: "implement" });
  a.board.update(workload.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
  const back = await pulledCapacityReturn(a.board, a.tasks, original.id);
  expect(back).toMatchObject({ state: "backlog", planningRevision: 2, reserved: "codex" });
  a.close();
  const b = rig(a.cwd), stored = b.board.get(original.id)!;
  expect(await b.tasks.planReviewGap(stored)).toBeUndefined();
  expect(b.board.get(original.id)).toEqual(back);
  await expect(b.pull(stored, true)).rejects.toThrow("codex declined temporarily (capacity)");
  expect(b.board.get(original.id)).toEqual(back);
  b.board.update(workload.id, USER, "approved", { state: "approved" });
  const pulled = await b.pull(stored, true);
  expect(pulled.history.flatMap(h => h.planning ? [h.planning.revision] : [])).toEqual([1, 2, 3]);
  expect(await b.tasks.planReviewGap(pulled)).toBeUndefined();
  expect((await b.tasks.acceptReviewed("codex", original.id)).sdlc?.planReview).toEqual(original.sdlc?.planReview);
});

test("#2288 review readback leaves a missing spec, decline and hold history intact across restart", async () => {
  const a = rig(), original = await a.card(false);
  const back = await pulledCapacityReturn(a.board, a.tasks, original.id);
  expect(back.history.findLast(h => h.event === "declined")).toMatchObject({ from: "codex", capacity: true });
  a.close();
  const b = rig(a.cwd);
  for (let i = 0; i < 2; i++) {
    const current = b.board.get(original.id)!;
    expect(await b.tasks.planReviewGap(current)).toBeUndefined();
    expect(buildEntryDiagnostic(current)).toContain("spec not accepted");
    expect(current.sdlc?.acceptance).toBeUndefined();
    expect(b.board.get(original.id)).toEqual(back);
  }
  const changed = b.board.plan(original.id, USER, { priority: 1 }, 2, "move up");
  expect(await b.tasks.planReviewGap(changed)).toContain("planning revision");
});

for (const field of ["reserved", "priority", "deps", "sdlc"] as const) test("#2288 explicit backlog edit requires a new review for " + field, async () => {
  const r = rig(), t = await r.card();
  const dep = r.board.propose(USER, { title: "prerequisite", class: "implement", backlog: true });
  const fields = { reserved: null, priority: 1, deps: [dep.id], sdlc: { ...link, issue: 8 } };
  const changed = await r.tasks.planBacklog(USER, { id: t.id, revision: 0, fields: { [field]: fields[field] }, reason: "change planning" });
  expect(await r.tasks.planReviewGap(changed)).toContain("planning revision");
});

test("#2288 a planner reservation edit alone cannot masquerade as a pull", async () => {
  const r = rig(), t = await r.card();
  const edited = r.board.plan(t.id, "claude", { reserved: null }, 0, "capacity decline");
  expect(await r.tasks.planReviewGap(edited)).toContain("planning revision");
});

test("#2288 cost scope and issue edits still invalidate a mechanically pulled card", async () => {
  const r = rig(), pulled = await r.pull(await r.card());
  expect(await r.tasks.planReviewGap({ ...pulled, plan: { ...pulled.plan, ci: "focused" } })).toContain("cost scope");
  r.control.edited = "2026-12-16T16:10:00Z";
  expect(await r.tasks.planReviewGap(pulled)).toContain("issue edit");
});

test("#2288 no inferred consent for missing, out-of-order, mixed or ambiguous transitions", async () => {
  const r = rig(), t = await r.card();
  const back = await pulledCapacityReturn(r.board, r.tasks, t.id);
  const bad = async (change: (row: Task) => void) => {
    const row = structuredClone(back);
    change(row);
    expect(await r.tasks.planReviewGap(row)).toContain("planning revision");
  };
  const pull = (row: Task) => row.history.find(h => h.event === "backlog pulled")!;
  const decline = (row: Task) => row.history.find(h => h.event === "declined")!;
  const returned = (row: Task) => row.history.at(-1)!;
  await bad(row => { row.planningRevision = 3; });
  await bad(row => { row.planningRevision = 1; });
  await bad(row => { pull(row).planning!.revision = 2; returned(row).planning!.revision = 1; });
  await bad(row => { delete pull(row).planning!.pull; });
  await bad(row => { pull(row).event = "planned"; });
  await bad(row => { pull(row).planning!.fields.push("priority"); });
  await bad(row => { delete decline(row).capacity; });
  await bad(row => { decline(row).from = "someone-else"; });
  await bad(row => { returned(row).by = "claude"; });
  await bad(row => { returned(row).planning!.pull = true; });
  await bad(row => { returned(row).planning!.fields.push("deps"); });
  await bad(row => { delete returned(row).planning!.previous.reserved; });
  await bad(row => { row.history = row.history.filter(h => h.event !== "declined"); });
});

test("#2288 release-only edits interleave with host transitions and retain the full revision sequence", async () => {
  const r = rig(), original = await r.card();
  const planned = r.board.plan(original.id, USER, { release: null }, 0, "keep off train");
  expect(await r.tasks.planReviewGap(planned)).toBeUndefined();
  const back = await pulledCapacityReturn(r.board, r.tasks, original.id);
  const next = r.board.plan(back.id, USER, { release: null }, 3, "still off train");
  expect(next.planningRevision).toBe(4);
  expect(await r.tasks.planReviewGap(next)).toBeUndefined();
  const edited = r.board.plan(next.id, USER, { release: null, priority: 1 }, 4, "also change priority");
  expect(await r.tasks.planReviewGap(edited)).toContain("planning revision");
});

test("#2288 an explicit return that edits the reservation needs a review even with a capacity note", async () => {
  const r = rig(), original = await r.card();
  const pulled = await r.pull(original);
  const back = await r.tasks.returnUntouchedToBacklog(USER, { id: pulled.id, revision: 1, reason: "capacity decline", fields: { reserved: null } });
  expect(back.history.at(-1)?.event).toBe("backlog returned untouched");
  expect(await r.tasks.planReviewGap(back)).toContain("planning revision");
});

test("#2288 a review recorded after pull still needs a consistent reservation on return", async () => {
  const r = rig(), pulled = await r.pull(await r.card());
  await r.tasks.recordPlanReview("claude", pulled.id, { revision: 1, reason: "review while offered", review: { scope: "full", reviewers: 1 }, ci: "full" });
  const back = await r.tasks.decline("codex", pulled.id, "full", true);
  expect(back.sdlc?.planReview?.planningRevision).toBe(1);
  expect(await r.tasks.planReviewGap(back)).toBeUndefined();
  const stale = structuredClone(back);
  stale.history.at(-1)!.planning!.previous.reserved = "different-peer";
  expect(await r.tasks.planReviewGap(stale)).toContain("planning revision");
});
