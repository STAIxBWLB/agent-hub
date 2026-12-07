import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { HUB, USER, newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { DEFAULT_TASK_SWEEP } from "../src/hub/task-sweep.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { untilReturnDeadlineMsSleep5P1 as until } from "./helpers/until.ts";

class BacklogTestPeer extends BasePeer {
  readonly received: Envelope[] = [];
  async start() { this.setState("idle"); }
  busy() { this.setState("busy"); }
  async stop() { this.setState("offline"); }
  async deliver(envelopes: Envelope[]) { this.received.push(...envelopes); }
}
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function fixture(unreserved = true, autoPull = true, plannerRostered = true) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-unreserved-"));
  const board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0, rostered: peer => plannerRostered || peer !== "claude" });
  cleanup.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  const clock = { now: Date.now() };
  const notices: string[] = [];
  const roles = { claude: ["planner", "conductor"], codex: ["implementer"], kimi: ["implementer"] };
  const tasks = new Tasks({
    cwd, board, bus, roles, project: "backlog-unreserved", notify: line => notices.push(line),
    now: () => clock.now, autoPull: () => autoPull, autoPullUnreserved: () => unreserved, wipLimit: () => 1,
    routing: () => {
      const routing = loadRouting(cwd);
      return { ...routing, classes: { ...routing.classes, implement: { ...routing.classes.implement, peers: ["codex", "kimi"] } } };
    },
    sdlc: {
      config: () => sdlcConfig({ mode: "advise", bands: { rework_rounds: { window: 10, min_samples: 8, min_delta: 0 } } }),
      gh: async () => ({ code: 1, stdout: "" }),
    },
    sweep: { ...DEFAULT_TASK_SWEEP, enabled: true, auto_reassign: true, unaccepted_min: 1, idle_min: 1, ladder_min: 1 },
  });
  const codex = new BacklogTestPeer("codex"), kimi = new BacklogTestPeer("kimi"), claude = new BacklogTestPeer("claude");
  for (const peer of [codex, kimi, claude]) bus.add(peer);
  await claude.start();
  const card = (input: Partial<Parameters<Board["propose"]>[1]> = {}) =>
    board.propose(USER, { title: "ready work", class: "implement", backlog: true, planner: "claude", ...input });
  const settled = async () => expect(await until(() => tasks.autoPullsPending() === 0)).toBe(true);
  return { board, bus, tasks, clock, notices, codex, kimi, claude, card, settled };
}

for (const [base, enabled, owner] of [[true, true, "codex"], [true, false, null], [false, true, null]] as const) {
  test(`backlog pickup with auto_pull=${base} and unreserved=${enabled}`, async () => {
    const f = await fixture(enabled, base);
    const normal = f.card(), urgent = f.card({ signals: ["urgent"] });
    await f.codex.start();
    await f.settled();
    expect(f.board.get(urgent.id)?.owner).toBe(owner);
    expect(f.board.get(normal.id)?.state).toBe("backlog");
  });
}

test("unreserved pickup skips protected and unready cards", async () => {
  const f = await fixture();
  const release = f.board.newRelease("train", "goal", 1);
  for (const state of ["active", "frozen"] as const) f.board.updateRelease(release.id, { state }, f.board.release(release.id)!.revision);
  const exclusions = [
    f.card({ signals: ["pii_path"] }), f.card({ reserved: "kimi" }),
    f.card({ draft: true }), f.card({ deps: [9999] }),
    ...([{ pinned: true }, { needsPerson: true }, { plannedStart: f.clock.now + 60_000 }, { release: release.id }].map(fields => {
      const card = f.card();
      return f.board.plan(card.id, USER, fields, 0);
    })),
  ];
  const ready = f.card();
  await f.codex.start();
  await f.settled();
  expect(f.board.get(ready.id)?.owner).toBe("codex");
  for (const excluded of exclusions) expect(f.board.get(excluded.id)?.state).toBe("backlog");
});

test("a new ready card is offered once and a recovery hold delays pickup", async () => {
  const f = await fixture();
  await f.codex.start();
  f.bus.setRecoveryHold(true);
  const waiting = await f.tasks.propose(USER, { class: "implement", title: "held", backlog: true });
  await f.settled();
  expect(f.board.get(waiting.id)?.state).toBe("backlog");
  f.bus.setRecoveryHold(false);
  await f.codex.stop();
  await f.codex.start();
  await f.settled();
  expect(f.board.get(waiting.id)?.owner).toBe("codex");
  await f.kimi.start();
  const ready = await f.tasks.propose(USER, { class: "implement", title: "ready", backlog: true });
  await f.settled();
  const saved = f.board.get(ready.id);
  expect(saved?.owner).toBe("kimi");
  expect(saved?.history.filter(row => row.event === "backlog pulled")).toMatchObject([
    { note: "auto_pull: backlog ready for kimi (unreserved); hub acted for planner claude" },
  ]);
});

test("the offline sweep moves only the unaccepted offer", async () => {
  const f = await fixture(false);
  await f.codex.start();
  await f.kimi.start();
  const make = () => {
    const card = f.board.propose(USER, { title: "work", class: "implement" });
    return f.board.update(card.id, HUB, "assigned", { owner: "codex" });
  };
  const offered = make(), accepted = make();
  f.board.update(accepted.id, "codex", "accepted", { state: "in_progress" });
  f.clock.now = Date.now();
  await f.codex.stop();
  expect(await f.tasks.sweep(f.clock.now + 59_999)).toEqual([]);
  for (const elapsed of [61_000, 122_000, 183_000, 244_000]) await f.tasks.sweep(f.clock.now + elapsed);
  expect(f.board.get(offered.id)?.owner).toBe("kimi");
  expect(f.board.get(accepted.id)).toMatchObject({ owner: "codex", state: "in_progress" });
  expect(f.notices.filter(line => line.includes("accepted owner codex is offline"))).toHaveLength(1);
  expect(await until(() => f.claude.received.some(envelope => envelope.body.includes("accepted owner codex is offline")))).toBe(true);
  f.clock.now = f.board.get(accepted.id)!.history.findLast(entry => entry.sweep?.kind === "idle-owner")!.sweep!.at;
  await f.codex.start();
  await f.codex.stop();
  expect((await f.tasks.sweep(f.clock.now + 59_999)).filter(item => item.task === accepted.id)).toEqual([]);
  for (const elapsed of [61_000, 122_000, 183_000, 244_000]) await f.tasks.sweep(f.clock.now + elapsed);
  expect(f.notices.filter(line => line.includes("accepted owner codex is offline"))).toHaveLength(2);
  expect(await until(() => f.claude.received.filter(envelope => envelope.body.includes("accepted owner codex is offline")).length === 2)).toBe(true);
});

test("simultaneous availability triggers pull a ready backlog card only once", async () => {
  const f = await fixture();
  const waiting = await f.tasks.propose(USER, { class: "implement", title: "waiting", backlog: true });
  await f.settled();
  expect(f.board.get(waiting.id)?.state).toBe("backlog");
  await Promise.all([f.codex.start(), f.kimi.start()]);
  await f.settled();
  const saved = f.board.get(waiting.id);
  expect(["codex", "kimi"]).toContain(saved?.owner ?? "");
  expect(saved?.history.filter(row => row.event === "backlog pulled")).toHaveLength(1);
});

test("a ready reservation takes the last slot before newly ready unreserved work", async () => {
  const f = await fixture();
  await f.codex.start();
  await f.settled();
  const reserved = f.card({ reserved: "codex" });
  const unreserved = await f.tasks.propose(USER, { title: "new unreserved work", class: "implement", backlog: true });
  await f.settled();
  expect(f.board.get(reserved.id)?.owner).toBe("codex");
  expect(f.board.get(unreserved.id)).toMatchObject({ state: "backlog", owner: null });
});

test("backlog split immediately offers only the ready child", async () => {
  const f = await fixture();
  await f.codex.start();
  await f.settled();
  const parent = f.card();
  const { children: [ready, waiting] } = await f.tasks.splitBacklog("claude", {
    id: parent.id, revision: 0, reason: "sequence the work",
    parts: [{ title: "ready part" }, { title: "dependent part", afterParts: [0] }],
  });
  await f.settled();
  expect(f.board.get(ready!.id)?.owner).toBe("codex");
  expect(f.board.get(waiting!.id)).toMatchObject({ state: "backlog", owner: null });
});


for (const planner of [null, "retired"] as const) test(`unreserved work uses the effective planner for a ${planner} binding`, async () => {
  const f = await fixture();
  const ready = f.card({ planner });
  await f.codex.start();
  await f.settled();
  expect(f.board.get(ready.id)?.owner).toBe("codex");
});

test("unreserved work stays in backlog without an effective rostered planner", async () => {
  const f = await fixture(true, true, false);
  const ready = f.card({ planner: null });
  await f.codex.start();
  await f.settled();
  expect(f.board.get(ready.id)).toMatchObject({ state: "backlog", owner: null });
});


test("a capacity decline queues one pull when the peer next reports idle", async () => {
  const f = await fixture();
  await f.codex.start();
  const mine = await f.tasks.propose(USER, { title: "current offer", class: "implement", owner: "codex" });
  f.codex.busy();
  await f.tasks.decline("codex", mine.id, "at capacity", true);
  await f.settled();
  const ready = f.card();
  const idle = f.codex.start();
  expect(f.tasks.autoPullsPending()).toBe(1);
  await idle;
  await f.settled();
  expect(f.board.get(ready.id)?.owner).toBe("codex");
});

test("a swept offer is withdrawn before the detached former owner reconnects", async () => {
  const f = await fixture(false);
  await f.codex.start();
  await f.kimi.start();
  f.codex.busy();
  const offered = await f.tasks.propose(USER, { title: "pending offer", class: "implement", owner: "codex" });
  const original = f.board.get(offered.id)?.offer?.envelopeId;
  if (!original) throw new Error("fixture assignment did not record an offer");
  expect(f.bus.pendingEnvelopes("codex").map(envelope => envelope.id)).toContain(original);

  f.clock.now = Date.now();
  await f.codex.stop();
  for (const elapsed of [61_000, 122_000, 183_000]) await f.tasks.sweep(f.clock.now + elapsed);
  expect(f.board.get(offered.id)?.owner).toBe("kimi");
  expect(f.bus.pendingEnvelopes("codex").map(envelope => envelope.id)).not.toContain(original);

  const ping = newEnvelope(HUB, "connection check", { to: ["codex"] });
  f.bus.publish(ping);
  await f.codex.start();
  expect(await until(() => f.codex.received.some(envelope => envelope.id === ping.id))).toBe(true);
  expect(f.codex.received.map(envelope => envelope.id)).not.toContain(original);
});

test("ready backlog auto-pull respects a person's manual unassignment", async () => {
  const f = await fixture();
  await f.codex.start();
  await f.settled();
  const offered = await f.tasks.propose(USER, { title: "manually unassigned", class: "implement", owner: "codex" });
  await f.tasks.unassign(offered.id);
  await f.tasks.moveBacklog(USER, offered.id, false);
  await f.tasks.planBacklog(USER, { id: offered.id, revision: 0, fields: { priority: 2 }, reason: "reorder backlog" });
  await f.settled();
  expect(f.board.get(offered.id)).toMatchObject({ state: "backlog", owner: null });
  await f.kimi.start();
  await f.settled();
  expect(f.board.get(offered.id)).toMatchObject({ state: "backlog", owner: null });
});

test("a generated control-band card is immediately offered to the idle planner", async () => {
  const f = await fixture();
  for (const rounds of [1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 9]) {
    const task = f.board.propose(USER, { title: "prior work", class: "implement" });
    f.board.update(task.id, "codex", "accepted", { state: "in_progress", owner: "codex" });
    for (let round = 0; round < rounds; round++) {
      f.board.update(task.id, "codex", "done", { state: "in_review" });
      f.board.update(task.id, "claude", "changes_requested", { state: "changes_requested" });
      f.board.update(task.id, "codex", "accepted", { state: "in_progress" });
    }
    f.board.update(task.id, "codex", "done", { state: "in_review" });
    f.board.update(task.id, "claude", "approved", { state: "approved" });
  }
  const created = f.tasks.proposeFromBands();
  expect(created).toHaveLength(1);
  await f.settled();
  expect(f.board.get(created[0]!)).toMatchObject({ class: "plan", state: "proposed", owner: "claude" });
});


test("offline sweep skips an offer reassigned while delivering an earlier offer", async () => {
  const f = await fixture(false);
  await f.codex.start();
  await f.kimi.start();
  const offer = () => {
    const row = f.board.propose(USER, { title: "work", class: "implement" });
    return f.board.update(row.id, HUB, "assigned", { owner: "codex" });
  };
  const first = offer(), later = offer();
  f.clock.now = Date.now();
  await f.codex.stop();
  for (const elapsed of [61_000, 122_000]) await f.tasks.sweep(f.clock.now + elapsed);
  const pending = f.tasks.sweep(f.clock.now + 183_000);
  expect(f.board.get(first.id)?.owner).toBe("kimi");
  const moved = f.board.update(later.id, USER, "reassigned", { owner: "claude" });
  expect((await pending).some(row => row.task === later.id)).toBe(false);
  expect(f.board.get(later.id)).toEqual(moved);
});
