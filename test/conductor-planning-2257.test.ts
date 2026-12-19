import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";

// #2257: the instructed conductor manages the board release plan without the planner role, as itself. Goal writes are #2321.
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

function rig(screen?: () => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-planning-2257-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const roles = { claude: ["conductor"], kimi: ["planner"], codex: ["implementer"] };
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", notify: () => {}, wipLimit: () => 1,
    routing: () => { const base = loadRouting(cwd); return screen ? { ...base, signals: { ...base.signals, pii_screen: "local" as const } } : base; },
    ...(screen ? { piiScreen: async () => { await screen(); return { label: "clear" as const, ms: 0 }; } } : {}) });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { board, tasks };
}

test("#2257 AC1: a conductor without the planner role plans a release only inside the instructed step, as itself", async () => {
  const r = rig();
  await expect(r.tasks.newRelease("claude", { name: "next", goal: "ship the plan", order: 1 })).rejects.toThrow("planning requires a person or configured planner role");
  const release = await r.tasks.conductorStep("claude", "create a release planning row", "ahub release new", () => r.tasks.newRelease("claude", { name: "next", goal: "ship the plan", order: 1 }));
  expect(release.name).toBe("next");
  expect(r.board.releases().find(row => row.id === release.id)?.planner).toBe("claude");   // readback names the conductor, never the console user
  const planned = await r.tasks.conductorStep("claude", "change a release plan", "ahub release plan", async () => r.tasks.changeRelease("claude", { id: release.id, revision: release.revision, state: "active" }));
  expect(planned.state).toBe("active");
  // #2257: freeze, ship and drop are the person's, or the conductor's inside the step the person instructed; the bare tool call still needs a person.
  await expect(Promise.resolve().then(() => r.tasks.changeRelease("claude", { id: release.id, revision: planned.revision, state: "frozen" }))).rejects.toThrow();
  const frozen = await r.tasks.conductorStep("claude", "change a release plan", "ahub release freeze", async () => r.tasks.changeRelease("claude", { id: release.id, revision: planned.revision, state: "frozen" }));
  expect(frozen.state).toBe("frozen");
  const shipped = await r.tasks.conductorStep("claude", "change a release plan", "ahub release ship", async () => r.tasks.changeRelease("claude", { id: release.id, revision: frozen.revision, state: "shipped" }));
  expect(shipped.state).toBe("shipped");
  // The authority ends with the step.
  await expect(Promise.resolve().then(() => r.tasks.changeRelease("claude", { id: release.id, revision: shipped.revision, state: "dropped" }))).rejects.toThrow();
});

test("#2257 AC2: another peer, a stale revision and a private turn have no delegated effect", async () => {
  const r = rig(), release = await r.tasks.newRelease("user", { name: "next", goal: "ship the plan", order: 1 }), before = JSON.stringify(r.board.releases());
  for (const peer of ["codex", "kimi"]) await expect(r.tasks.conductorStep(peer, "change a release plan", "ahub release plan", async () => r.tasks.changeRelease(peer, { id: release.id, revision: release.revision, state: "active" }))).rejects.toThrow("only the person or the current configured conductor");
  await expect(r.tasks.conductorStep("claude", "change a release plan", "ahub release plan", async () => r.tasks.changeRelease("claude", { id: release.id, revision: release.revision + 7, state: "active" }))).rejects.toThrow();
  (r.tasks as unknown as { d: { privateTurn?: (peer: string) => boolean } }).d.privateTurn = peer => peer === "claude";
  await expect(r.tasks.conductorStep("claude", "change a release plan", "ahub release plan", async () => "ran")).rejects.toThrow("private turn");
  expect(JSON.stringify(r.board.releases())).toBe(before);
});

test("#2257 the agent shell keeps release writes as instructed exact forms, never a self-run conductor form", async () => {
  const { classifyPeerCommand } = await import("../src/cli/identity.ts");
  const { conductorOperation } = await import("../src/hub/operational-authority.ts");
  for (const sub of ["new", "plan", "activate", "freeze", "ship", "drop"]) { expect(classifyPeerCommand("release", [sub, "next", "0"])).toBe("console"); expect(conductorOperation("release", [sub, "next", "0"])).toBeUndefined(); }
  expect(classifyPeerCommand("release", ["list"])).toBe("allowed");
  expect(classifyPeerCommand("goal", ["take", "x", "--force"])).toBe("console"); // goal forms behave as on main (#2321)
});

test("#2257 an instruction revoked while the privacy screen is pending leaves no release behind", async () => {
  let revoked = false, leave!: () => void;
  const held = new Promise<void>(resolve => { leave = resolve; });
  const r = rig(async () => { await held; });
  const current = () => { if (revoked) throw new Error("instruction authority revoked"); };
  const creating = r.tasks.conductorStep("claude", "create a release planning row", "ahub release new", () => r.tasks.newRelease("claude", { name: "stopped", goal: "ship the plan", order: 1 }), current);
  revoked = true; leave();
  await expect(creating).rejects.toThrow("revoked");
  expect(r.board.releases()).toEqual([]);
  // The same step with a live instruction lands.
  const live = await r.tasks.conductorStep("claude", "create a release planning row", "ahub release new", () => r.tasks.newRelease("claude", { name: "kept", goal: "ship the plan", order: 1 }), () => {});
  expect(live.planner).toBe("claude");
});

test("#2257 a revoked instruction cannot change an existing release either", async () => {
  const r = rig(), release = await r.tasks.newRelease("user", { name: "next", goal: "ship the plan", order: 1 });
  await expect(r.tasks.conductorStep("claude", "change a release plan", "ahub release plan", async () => r.tasks.changeRelease("claude", { id: release.id, revision: release.revision, state: "active" }), () => { throw new Error("instruction authority revoked"); })).rejects.toThrow("revoked");
  expect(r.board.release(release.id)?.state).toBe("planning");
});

test("#2257 the conductor reads the plan through its scoped read while hub_release_list stays planner-only", async () => {
  const r = rig(), release = await r.tasks.newRelease("user", { name: "next", goal: "ship the plan", order: 1 });
  expect(() => r.tasks.releaseList("claude")).toThrow("planning requires a person or configured planner role");       // the tool: same non-planner peer
  const rows = r.tasks.releasePlan("claude");
  expect(rows.map(row => row.name)).toEqual(["next"]);
  for (const key of ["train", "tasks", "planner", "afterCut"]) expect(rows[0]).not.toHaveProperty(key);
  expect(r.tasks.releaseList("kimi")[0]).toHaveProperty("tasks");                                                      // a planner keeps the full list
  expect(r.tasks.releasePlan("kimi")[0]).toHaveProperty("tasks");
  expect(() => r.tasks.releasePlan("codex")).toThrow("planning requires a person or configured planner role");        // another peer reads nothing
  expect(rows[0]!.id as number).toBe(release.id);
});

test("#2257 exact forms: dates and a multiword goal are expressible, normalized for launch, screened and closed", async () => {
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  const created = exactForm(["release", "new", "next", "ship", "the", "plan", "2"]);
  expect(created).toMatchObject({ screen: true, launch: ["release", "new", "next", "ship the plan", "2"] });
  const dated = exactForm(["release", "plan", "next", "3", "start=2026-12-20", "ship=none"]);
  expect(JSON.parse(dated!.launch![4]!)).toEqual({ plannedStart: Date.UTC(2026, 11, 20), ship: null });
  expect(dated!.argv).toEqual(["release", "plan", "next", "3", "start=2026-12-20", "ship=none"]); // the receipt binds what was typed
  for (const bad of [["start=2026-02-30"], ["start=2026-12-20", "start=2026-12-21"], ["when=2026-12-20"], ["start=20261220"], []])
    expect(exactForm(["release", "plan", "next", "3", ...bad])).toBeUndefined();
  expect(exactForm(["release", "plan", "next", "3", '{"cut":1}'])).toBeUndefined();
  expect(exactForm(["release", "freeze", "next", "3"])).toBeDefined();
  expect(exactForm(["release", "ship", "next", "3", "--force"])).toBeUndefined();
  for (const goal of [["goal"], ["--x", "y"]]) expect(exactForm(["release", "new", "next", ...goal, "2"])?.launch?.[3] ?? "").not.toContain("--x");
  for (const form of [["goal", "new", "x"], ["goal", "take", "deadbeef01"]]) expect(exactForm(form)).toBeUndefined();   // goal forms are not instructed here (#2321)
});
