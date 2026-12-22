import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { USER, type Envelope } from "../src/hub/envelope.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 as until } from "./helpers/until.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";

class DeclinePeer extends BasePeer { async start() { this.setState("idle"); } async stop() { this.setState("offline"); } busy() { this.setState("busy"); } idle() { this.setState("idle"); } async deliver(_items: Envelope[]) {} }
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function rig() {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-decline-2308-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const routing = loadRouting(cwd), roles = { claude: ["planner"], codex: ["implementer"], kimi: ["implementer"] };
  const peers = new Map<string, DeclinePeer>();
  for (const id of Object.keys(roles)) { const peer = new DeclinePeer(id); peers.set(id, peer); bus.add(peer); await peer.start(); }
  const deps = { cwd, board, bus, roles, project: "decline-2308", notify: () => {}, wipLimit: () => 3, autoPull: () => true,
    routing: () => ({ ...routing, classes: { ...routing.classes, implement: { ...routing.classes.implement, peers: ["codex", "kimi"] } } }) };
  const tasks = new Tasks(deps);
  cleanup.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { board, bus, deps, peers, tasks };
}

async function assigned(r: Awaited<ReturnType<typeof rig>>, title: string) {
  const task = await r.tasks.propose(USER, { title, class: "implement", owner: "codex" });
  return r.tasks.accept("codex", task.id);
}

test("#2308 capacity decline persists its accepted-task identities across idle, untouched return and restart", async () => {
  const r = await rig();
  const active = await assigned(r, "accepted workload");
  const candidate = await r.tasks.propose(USER, { title: "declined candidate", class: "implement", backlog: true });
  await r.tasks.pullPlanned("claude", { id: candidate.id, revision: 0, reason: "ready" });
  await r.tasks.releaseReady();
  expect(r.board.get(candidate.id)?.owner).toBe("codex");
  r.peers.get("codex")!.busy();
  const back = await r.tasks.decline("codex", candidate.id, "busy", true, "capacity");
  expect(back.history.findLast(entry => entry.event === "declined")?.decline).toMatchObject({ class: "capacity", accepted: [`${active.id}:${active.created}`] });
  expect(r.tasks.plannerRefusal(back)).toContain("codex");
  const waitingHistory = r.board.get(candidate.id)!.history.length;
  await r.peers.get("codex")!.stop(); await r.peers.get("codex")!.start();
  await until(() => r.tasks.autoPullsPending() === 0, "automatic offers settled");
  expect(r.board.get(candidate.id)?.history).toHaveLength(waitingHistory);
  const afterReturn = r.board.get(candidate.id)!;
  const restarted = new Tasks(r.deps);
  expect(restarted.plannerRefusal(afterReturn)).toContain("codex");
  await restarted.releaseReady();
  expect(r.board.get(candidate.id)?.owner).toBeNull();
  expect(r.board.get(candidate.id)?.history).toHaveLength(waitingHistory);
  const approved = r.board.update(active.id, USER, "approved", { state: "approved" });
  expect(approved.state).toBe("approved");
  expect(restarted.plannerRefusal(r.board.get(candidate.id)!)).not.toContain("codex declined");
  r.peers.get("codex")!.busy(); r.peers.get("codex")!.idle();
  await until(() => restarted.autoPullsPending() === 0, "automatic offers settled");
  await restarted.releaseReady();
  expect(r.board.get(candidate.id)?.owner).toBe("codex");
});

test("#2308 a material plan change clears a capacity hold; legacy capacity stays temporary and legacy plain decline permanent", async () => {
  const r = await rig();
  const task = await r.tasks.propose(USER, { title: "legacy capacity", class: "implement", owner: "codex" });
  const capacity = await r.tasks.decline("codex", task.id, "busy", true);
  expect(capacity.history.findLast(entry => entry.event === "declined")).toMatchObject({ capacity: true, decline: { class: "capacity" } });
  r.board.update(capacity.id, USER, "planned", { plan: { paths: ["src/new-scope.ts"] } });
  expect(r.tasks.plannerRefusal(r.board.get(capacity.id)!)).not.toContain("codex declined");

  const permanent = await r.tasks.propose(USER, { title: "legacy plain", class: "implement", owner: "codex" });
  const plain = await r.tasks.decline("codex", permanent.id, "cannot do this");
  const history = plain.history.findLast(entry => entry.event === "declined")!;
  expect(history.capacity).toBeUndefined();
  expect(r.tasks.plannerRefusal(plain)).toContain("codex");
});

test("#2308 order declines require named blockers and lift only after all named tasks settle", async () => {
  const r = await rig();
  const blockerA = await assigned(r, "prerequisite A"), blockerB = await assigned(r, "prerequisite B");
  const task = await r.tasks.propose(USER, { title: "ordered task", class: "implement", owner: "codex" });
  const declined = await r.tasks.decline("codex", task.id, "wait for prerequisites", false, "order", [blockerA.id, blockerB.id]);
  expect(r.tasks.plannerRefusal(declined)).toContain("codex");
  r.board.update(blockerA.id, USER, "approved", { state: "approved" });
  expect(r.tasks.plannerRefusal(r.board.get(task.id)!)).toContain("codex");
  r.board.update(blockerB.id, USER, "approved", { state: "approved" });
  expect(r.tasks.plannerRefusal(r.board.get(task.id)!)).not.toContain("codex declined");

  const missing = await r.tasks.propose(USER, { title: "missing order evidence", class: "implement", owner: "codex" });
  const held = await r.tasks.decline("codex", missing.id, "wait", false, "order", [99999]);
  expect(r.tasks.plannerRefusal(held)).toContain("codex");
  r.board.update(missing.id, USER, "planned", { plan: { paths: ["src/renamed-scope.ts"] } });
  expect(r.tasks.plannerRefusal(r.board.get(missing.id)!)).toContain("codex");
  r.board.plan(missing.id, USER, { priority: 1 }, r.board.get(missing.id)!.planningRevision ?? 0, "revise the order");
  expect(r.tasks.plannerRefusal(r.board.get(missing.id)!)).not.toContain("codex declined");
});

test("#2308 capability and stale classes are lasting; a legacy capacity row remains temporary", async () => {
  const r = await rig();
  for (const declineClass of ["capability", "stale"] as const) {
    const task = await r.tasks.propose(USER, { title: declineClass, class: "implement", owner: "codex" });
    const declined = await r.tasks.decline("codex", task.id, "passed", false, declineClass);
    expect(r.tasks.plannerRefusal(declined)).toContain("codex");
  }
  const oldCapacity = await r.tasks.propose(USER, { title: "pre-class capacity row", class: "implement", owner: "codex" });
  const legacy = r.board.update(oldCapacity.id, "codex", "declined", { owner: null }, "old row", { from: "codex", capacity: true });
  expect(r.tasks.plannerRefusal(legacy)).not.toContain("codex declined");
});

test("#2308 two capacity holds survive restart independently and an equal count with a different accepted task releases just one", async () => {
  const r = await rig();
  const first = await assigned(r, "first accepted task");
  const second = await r.tasks.propose(USER, { title: "second accepted task", class: "implement", owner: "kimi" });
  r.tasks.accept("kimi", second.id);
  const offer = await r.tasks.propose(USER, { title: "shared candidate", class: "implement", owner: "codex" });
  await r.tasks.decline("codex", offer.id, "occupied", false, "capacity");
  expect(r.board.get(offer.id)?.owner).toBe("kimi");
  await r.tasks.decline("kimi", offer.id, "occupied", true);
  const waiting = r.board.get(offer.id)!;
  const restarted = new Tasks(r.deps);
  for (const peer of ["codex", "kimi"]) expect(restarted.plannerRefusal(waiting)).toContain(peer + " declined temporarily");
  const view = restarted.publicView(waiting, true);
  expect(JSON.stringify(view)).not.toContain(first.id + ":" + first.created);
  expect(JSON.stringify(view)).not.toContain(second.id + ":" + second.created);
  await assigned(r, "replacement accepted task");
  expect(restarted.plannerRefusal(waiting)).toContain("codex declined temporarily");
  r.board.update(first.id, USER, "approved", { state: "approved" });
  expect(restarted.plannerRefusal(waiting)).not.toContain("codex declined");
  expect(restarted.plannerRefusal(waiting)).toContain("kimi declined temporarily");
  r.peers.get("codex")!.busy(); r.peers.get("codex")!.idle();
  await until(() => restarted.autoPullsPending() === 0 && r.tasks.autoPullsPending() === 0, "replacement load offers");
  await restarted.releaseReady();
  expect(r.board.get(offer.id)?.owner).toBe("codex");
});

test("#2383 a peer's newest capacity decline supersedes its older one when only the newer one's condition has cleared", async () => {
  const r = await rig();
  const a = await assigned(r, "workload A");
  const candidate = await r.tasks.propose(USER, { title: "twice declined", class: "implement", backlog: true });
  await r.tasks.pullPlanned("claude", { id: candidate.id, revision: 0, reason: "ready" });
  await r.tasks.releaseReady();
  r.peers.get("codex")!.busy();
  await r.tasks.decline("codex", candidate.id, "busy", true, "capacity"); // snapshot [A]
  const b = await assigned(r, "workload B");
  r.board.update(candidate.id, "claude", "assigned", { state: "proposed", owner: "codex" }); // the planner's manual pull keeps the persisted hold
  expect(r.board.get(candidate.id)?.owner).toBe("codex");
  await r.tasks.decline("codex", candidate.id, "busy", true, "capacity"); // snapshot [A, B]
  r.board.update(b.id, USER, "approved", { state: "approved" }); // B leaves, A still accepted
  expect(r.board.get(a.id)?.state).not.toBe("approved");
  expect(r.tasks.plannerRefusal(r.board.get(candidate.id)!)).not.toContain("codex declined");
});

test("#2383 a newer capacity decline made under another plan still supersedes the older hold after the plan returns", async () => {
  const r = await rig();
  const a = await assigned(r, "workload A");
  const candidate = await r.tasks.propose(USER, { title: "plan round trip", class: "implement", backlog: true });
  r.board.plan(candidate.id, USER, { priority: 1 }, r.board.get(candidate.id)!.planningRevision ?? 0, "set priority");
  await r.tasks.pullPlanned("claude", { id: candidate.id, revision: r.board.get(candidate.id)!.planningRevision ?? 0, reason: "ready" });
  await r.tasks.releaseReady();
  r.peers.get("codex")!.busy();
  await r.tasks.decline("codex", candidate.id, "busy", true, "capacity"); // priority 1, accepted [A]
  r.board.plan(candidate.id, USER, { priority: 2 }, r.board.get(candidate.id)!.planningRevision ?? 0, "raise priority");
  const b = await assigned(r, "workload B");
  r.board.update(candidate.id, "claude", "assigned", { state: "proposed", owner: "codex" });
  await r.tasks.decline("codex", candidate.id, "busy", true, "capacity"); // priority 2, accepted [A, B]
  r.board.update(b.id, USER, "approved", { state: "approved" }); // B leaves
  r.board.plan(candidate.id, USER, { priority: 1 }, r.board.get(candidate.id)!.planningRevision ?? 0, "restore priority"); // the plan returns to the first decline's
  expect(r.board.get(a.id)?.state).not.toBe("approved");
  expect(r.tasks.plannerRefusal(r.board.get(candidate.id)!)).not.toContain("codex declined");
});
