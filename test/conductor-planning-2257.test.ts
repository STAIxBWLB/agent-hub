import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, memoryProjectKey } from "@staix/agent-mem";
import { withAgentAttribution } from "../src/cli/agent-attribution.ts";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { goalCommand } from "../src/cli/memory.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { conductorLocalOperation, conductorOperation } from "../src/hub/operational-authority.ts";
import { realPath } from "../src/hub/project.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";

// #2257: the instructed conductor carries a goal through a release plan without the planner role, as itself, and never gains a force take or a shared goal.
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); });

function rig() {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-planning-2257-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const roles = { claude: ["conductor"], kimi: ["planner"], codex: ["implementer"] };
  const tasks = new Tasks({ cwd, board, bus, roles, project: "fixture", notify: () => {}, wipLimit: () => 1, routing: () => loadRouting(cwd) });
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

test("#2257 the agent shell keeps release and goal writes as instructed exact forms, never a self-run conductor form", () => {
  for (const sub of ["new", "plan", "activate", "freeze", "ship", "drop"]) expect(classifyPeerCommand("release", [sub, "next", "0"])).toBe("console");
  for (const sub of ["new", "state", "done", "take"]) { expect(conductorOperation("goal", [sub, "x", "y"])).toBeUndefined(); expect(classifyPeerCommand("goal", [sub, "x", "y"])).toBe("console"); expect(conductorLocalOperation(`goal ${sub}`)).toBe(false); }
  expect(classifyPeerCommand("release", ["list"])).toBe("allowed");
  expect(classifyPeerCommand("goal", ["take", "x", "--force"])).toBe("console");
});

test("#2257 AC1: the conductor's goal write is recorded as the agent and its peer, not the person", async () => {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-goal-2257-"))), cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-goal-2257-cwd-")));
  mkdirSync(join(cwd, ".agenthub")); writeFileSync(join(cwd, ".agenthub", "config.json"), "{}\n");
  const store = new MemoryStore({ home, deferPromotions: true });
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); });
  expect(memoryProjectKey(cwd)).toBeTruthy();
  const out = await withAgentAttribution("claude", cwd, () => goalCommand(["new", "plan the next release"], cwd, { store, person: false }));
  expect(out).toContain("created");
  const rows = ["log", "local"].flatMap(dir => { try { return readdirSync(join(store.dir, dir)).filter(name => name.endsWith(".jsonl")).flatMap(name => readFileSync(join(store.dir, dir, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { op: string; actor?: string })); } catch { return []; } });
  const written = rows.filter(row => row.op === "goal");
  expect(written.length).toBeGreaterThan(0);
  expect(written.every(row => row.actor === "agent")).toBe(true);
});

test("#2257 exact forms close the goal and release operand shapes", async () => {
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  expect(exactForm(["goal", "new", "plan", "the", "release", "--milestone", "m1"])).toBeDefined();
  expect(exactForm(["goal", "state", "deadbeef01", "active"])).toBeDefined();
  expect(exactForm(["goal", "take", "deadbeef01", "--force"])).toBeUndefined();
  expect(exactForm(["goal", "new", "x", "--shared"])).toBeUndefined();
  expect(exactForm(["goal", "state", "zz", "active"])).toBeUndefined();
  expect(exactForm(["release", "freeze", "next", "3"])).toBeDefined();
  expect(exactForm(["release", "ship", "next", "3", "--force"])).toBeUndefined();
});
