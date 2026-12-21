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

async function fixture(unreserved = true, autoPull = true, plannerRostered = true, screen?: () => Promise<void>) {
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
      return { ...routing, ...(screen ? { signals: { ...routing.signals, pii_screen: "local" as const } } : {}), classes: { ...routing.classes, implement: { ...routing.classes.implement, peers: ["codex", "kimi"] } } };
    },
    ...(screen && { piiScreen: async () => { await screen(); return { label: "clear" as const, ms: 0 }; } }),
    sdlc: {
      config: () => sdlcConfig({ mode: "advise" }),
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
  const setUnreserved = (enabled: boolean) => { unreserved = enabled; };
  const setAutoPull = (enabled: boolean) => { autoPull = enabled; };
  return { board, bus, tasks, clock, notices, codex, kimi, claude, card, settled, setUnreserved, setAutoPull };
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
  f.tasks.configureSweep({ ...DEFAULT_TASK_SWEEP, enabled: true, auto_reassign: true, unaccepted_min: 1, idle_min: 1, ladder_min: 1, person_owner_min: 1 });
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

test("offline sweep rechecks capacity backoff after awaiting plan admission", async () => {
  const f = await fixture(false, false);
  await f.codex.start();
  await f.kimi.start();
  const card = f.card();
  const pulled = f.board.pullAssigned(card.id, HUB, "codex", 0, "planner pull", false, null, "offer", {}, card.history.length);
  f.board.update(pulled.id, USER, "plan reviewed", { sdlc: { stage: "build",
    planReview: { planner: "claude", planningRevision: pulled.planningRevision!, recordedAt: Date.now() } } });
  f.clock.now = Date.now();
  await f.codex.stop();
  for (const elapsed of [61_000, 122_000]) await f.tasks.sweep(f.clock.now + elapsed);

  const pending = f.tasks.sweep(f.clock.now + 183_000);
  expect(f.notices.some(line => line.includes("Owner reassignment suggestion: kimi"))).toBe(true);
  const other = f.card();
  f.board.pullAssigned(other.id, HUB, "kimi", 0, "another pull", false, null, "offer", {}, other.history.length);
  f.kimi.busy();
  await f.tasks.decline("kimi", other.id, "at capacity", true);
  await pending;
  expect(f.board.get(other.id)?.state).toBe("backlog");
  expect(f.board.get(card.id)?.owner).toBe("codex");
  expect(f.board.get(card.id)?.history.some(entry => entry.event === "reassigned")).toBe(false);
});

test("offline reassignment delivers the committed offer when the former owner reattaches during the brief", async () => {
  const f = await fixture(false, false);
  f.tasks.configureSweep({ ...DEFAULT_TASK_SWEEP, enabled: true, auto_reassign: true, unaccepted_min: 1, idle_min: 1, ladder_min: 1, person_owner_min: 1 });
  await f.codex.start();
  await f.kimi.start();
  const offered = await f.tasks.propose(USER, { title: "reattachment during delivery", class: "implement", owner: "codex" });
  f.clock.now = Date.now();
  await f.codex.stop();
  for (const elapsed of [61_000, 122_000]) await f.tasks.sweep(f.clock.now + elapsed);

  const pending = f.tasks.sweep(f.clock.now + 183_000);
  expect(f.board.get(offered.id)?.owner).toBe("kimi");
  expect(f.kimi.received).toHaveLength(0);
  await f.codex.start();
  await pending;
  const offer = f.board.get(offered.id)?.offer;
  expect(offer?.owner).toBe("kimi");
  expect(await until(() => f.kimi.received.some(envelope => envelope.id === offer?.envelopeId))).toBe(true);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function expectReadyResult(f: Fixture, id: number, enabled: boolean) {
  await f.settled();
  const saved = f.board.get(id);
  expect(saved).toMatchObject(enabled ? { state: "proposed", owner: "codex" } : { state: "backlog", owner: null });
  if (enabled) {
    const pulls = saved!.history.filter(entry => entry.event === "backlog pulled");
    expect(pulls).toHaveLength(1);
    expect(pulls[0]?.note).toContain("auto_pull: backlog ready for codex");
  }
}

for (const enabled of [true, false]) {
  test(`creating a ready backlog card with an idle owner, auto_pull_unreserved=${enabled}`, async () => {
    const f = await fixture(enabled);
    await f.codex.start();
    await f.settled();
    const card = await f.tasks.propose(USER, { title: "ready now", class: "implement", backlog: true });
    await expectReadyResult(f, card.id, enabled);
  });

  test(`unpinning a backlog card makes it ready, auto_pull_unreserved=${enabled}`, async () => {
    const f = await fixture(enabled);
    const card = f.card();
    f.board.plan(card.id, USER, { pinned: true }, 0);
    await f.codex.start();
    await f.settled();
    expect(f.board.get(card.id)?.state).toBe("backlog");
    await f.tasks.planBacklog(USER, { id: card.id, revision: 1, fields: { pinned: false }, reason: "allow pickup" });
    await expectReadyResult(f, card.id, enabled);
  });

  test(`approval releases the dependent to an already idle peer, auto_pull_unreserved=${enabled}`, async () => {
    const f = await fixture(enabled);
    const prerequisite = f.board.propose(USER, { title: "prerequisite", class: "plan" });
    f.board.update(prerequisite.id, HUB, "assigned", { owner: "claude", reviewer: USER });
    f.board.update(prerequisite.id, "claude", "accepted", { state: "in_progress" });
    f.board.update(prerequisite.id, "claude", "done", { state: "in_review" });
    const card = f.card({ deps: [prerequisite.id] });
    await f.codex.start();
    await f.settled();
    expect(f.board.get(card.id)?.state).toBe("backlog");
    await f.tasks.review(USER, prerequisite.id, "approved");
    await expectReadyResult(f, card.id, enabled);
  });

  test(`a backlog split offers its ready child, auto_pull_unreserved=${enabled}`, async () => {
    const f = await fixture(false);
    const parent = f.card();
    await f.codex.start();
    await f.settled();
    f.setUnreserved(enabled);
    const split = await f.tasks.splitBacklog(USER, { id: parent.id, revision: 0, reason: "deliver in order",
      parts: [{ title: "first part" }, { title: "second part", afterParts: [0] }] });
    await expectReadyResult(f, split.children[0]!.id, enabled);
    expect(f.board.get(split.children[1]!.id)?.state).toBe("backlog");
    expect(f.board.get(parent.id)?.state).toBe("backlog");
  });

  test(`undoing a backlog split offers the restored parent, auto_pull_unreserved=${enabled}`, async () => {
    const f = await fixture(false);
    const parent = f.card();
    const split = await f.tasks.splitBacklog(USER, { id: parent.id, revision: 0, reason: "split work",
      parts: [{ title: "first part" }, { title: "second part" }] });
    await f.codex.start();
    await f.settled();
    f.setUnreserved(enabled);
    await f.tasks.undoPlanning(USER, parent.id, split.parent.planningRevision!);
    await expectReadyResult(f, parent.id, enabled);
  });
}

for (const ordering of ["priority", "rank", "reservation"] as const) {
  test(`a new unreserved card preserves ${ordering} precedence`, async () => {
    const f = await fixture(false, false);
    const oldest = f.card();
    const earlier = f.card(ordering === "reservation" ? { reserved: "codex" } : {});
    if (ordering === "priority") f.board.plan(earlier.id, USER, { priority: 0 }, 0);
    if (ordering === "rank") f.board.plan(earlier.id, USER, { rank: 1 }, 0);
    await f.codex.start();
    await f.settled();
    f.setUnreserved(true);
    f.setAutoPull(true);
    const trigger = await f.tasks.propose(USER, { title: "newly ready", class: "implement", backlog: true });
    await expectReadyResult(f, earlier.id, true);
    for (const waiting of [oldest, trigger]) expect(f.board.get(waiting.id)).toMatchObject({ state: "backlog", owner: null });
  });
}

test("editing an already ready card does not manufacture a readiness transition", async () => {
  const f = await fixture(false);
  const card = f.card();
  await f.codex.start();
  await f.settled();
  f.setUnreserved(true);
  await f.tasks.planBacklog(USER, { id: card.id, revision: 0, fields: { priority: 1 }, reason: "reorder" });
  await f.settled();
  expect(f.board.get(card.id)).toMatchObject({ state: "backlog", owner: null });
});

for (const change of ["new reservation", "higher priority", "trigger pinned"] as const) {
  test(`backlog readiness during admission rechecks ${change}`, async () => {
    let screened = false;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const f = await fixture(false, false, true, async () => { screened = true; await held; });
    const competing = f.card();
    // For the withdrawal case the already-ready card is the selected one. Pinning the
    // trigger must cancel this pull even though its selected card is still eligible.
    f.board.plan(competing.id, USER, { priority: change === "trigger pinned" ? 1 : 3 }, 0);
    await f.codex.start();
    await f.settled();
    f.setAutoPull(true);
    f.setUnreserved(true);
    const trigger = f.card();
    try {
      expect(await until(() => screened)).toBe(true);
      expect(f.board.get(trigger.id)?.state).toBe("backlog");
      if (change === "trigger pinned") f.board.plan(trigger.id, USER, { pinned: true }, 0);
      else f.board.plan(competing.id, USER, change === "new reservation" ? { reserved: "codex" } : { priority: 1 }, 1);
    } finally {
      resume();
    }
    await f.settled();
    expect(f.board.get(trigger.id)).toMatchObject({ state: "backlog", owner: null });
    await expectReadyResult(f, competing.id, change !== "trigger pinned");
  });
}
