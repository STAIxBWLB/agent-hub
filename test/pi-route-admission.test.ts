import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { createRelayRouteProbe } from "../src/models/relay-route-probe.ts";
import { untilExpectDeadline3000Sleep5P1 } from "./helpers/until.ts";
import { createPiRouteAdmission, piConcreteRoutes, resolvePiLaunchAlias } from "../src/hub/pi-route-admission.ts";

const models = ["hub/auto", "dgx/coding", "dgx/fast", "mlx/fast"];
const defaults = { backend: "auto", mlxEnabled: true, models } as const;

test("Pi route admission uses the same launch overrides and class aliases as delivery", () => {
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "dgx", taskClass: "implement" })).toBe("dgx/coding");
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "dgx", taskClass: "test" })).toBe("dgx/fast");
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "mlx" })).toBe("mlx/fast");
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "mlx", mlxEnabled: false })).toBe("hub/auto");
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "mlx", backend: "dgx" })).toBe("dgx/coding");
  expect(resolvePiLaunchAlias({ ...defaults, backend: "dgx", model: "mlx/fast" })).toBe("mlx/fast");
  expect(piConcreteRoutes(resolvePiLaunchAlias(defaults), models)).toEqual(["dgx/coding", "dgx/fast", "mlx/fast"]);
  expect(piConcreteRoutes("hub/auto", models.slice(0, -1))).toEqual(["dgx/coding", "dgx/fast"]);
  expect(piConcreteRoutes("dgx/fast", models)).toEqual(["dgx/fast"]);
});

test("a failed alternate holds auto while a healthy fixed route stays eligible", async () => {
  let now = 0;
  const settled: string[] = [];
  const gate = createPiRouteAdmission({ now: () => now, successMs: 60, retryMs: 10, onSettled: key => settled.push(key) });
  const primary = { key: "primary", probe: async () => "ok" as const };
  let alternateHealthy = false;
  const alternate = { key: "alternate", probe: async () => alternateHealthy ? "ok" as const : "failed" as const };
  expect(gate.ready([primary, alternate])).toBe(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(settled.sort()).toEqual(["alternate", "primary"]);
  expect(gate.ready([primary])).toBe(true);
  expect(gate.ready([primary, alternate])).toBe(false);
  alternateHealthy = true;
  now = 10;
  expect(gate.ready([primary, alternate])).toBe(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(gate.ready([primary, alternate])).toBe(true);
});

test("first use and expired success wait for the same fresh in-flight probe", async () => {
  let now = 0;
  let probes = 0;
  let finish!: (value: "ok") => void;
  const route = { key: "route", probe: () => { probes++; return new Promise<"ok">(resolve => { finish = resolve; }); } };
  const gate = createPiRouteAdmission({ now: () => now, successMs: 60, retryMs: 10, onSettled: () => {} });
  expect(gate.ready([route])).toBe(false);
  expect(gate.ready([route])).toBe(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(probes).toBe(1);
  finish("ok");
  await new Promise(resolve => setImmediate(resolve));
  expect(gate.ready([route])).toBe(true);
  now = 60;
  expect(gate.ready([route])).toBe(false);
  expect(gate.ready([route])).toBe(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(probes).toBe(2);
  finish("ok");
  await new Promise(resolve => setImmediate(resolve));
  expect(gate.ready([route])).toBe(true);
});


class RouteOfferPeer extends BasePeer {
  readonly offers: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(envelopes: Envelope[]) { this.offers.push(...envelopes); }
}

test("held work is re-offered exactly once after recovery releases it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-board-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  await peer.start();
  let ready = false;
  let now = Date.now();
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {},
    ownerRouteReady: () => ready, now: () => now,
  });
  try {
    const task = await tasks.propose("user", { title: "route gated offer", class: "implement", owner: "codex" });
    expect(task.owner).toBeNull();
    expect(tasks.stalled()).toMatchObject([{ task: task.id, cause: { code: "route_unavailable" } }]);
    expect(board.stalls()[0]?.cause.code).toBe("route_unavailable");
    bus.setRecoveryHold(true);
    const held = board.get(task.id);
    ready = true;
    await tasks.retryRouteOffers();
    expect(board.get(task.id)).toEqual(held);
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(0);
    bus.setRecoveryHold(false);
    board.plan(task.id, "user", { plannedStart: now + 1 }, task.planningRevision ?? 0);
    await tasks.retryRouteOffers();
    expect(board.get(task.id)?.owner).toBeNull();
    expect(board.stalls()[0]?.cause.code).toBe("route_unavailable");
    now++;
    await tasks.retryRouteOffers();
    await tasks.retryRouteOffers();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(board.get(task.id)?.owner).toBe("codex");
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
    expect(board.stalls()).toEqual([]);
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a proposal held during recovery preparation survives hub restart and produces one offer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-restart-"));
  const database = join(dir, "board.db");
  let board = new Board(database);
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  let ready = false;
  const tasksFor = (board: Board) => new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir),
    ownerRouteReady: () => ready, notify: () => {},
  });
  try {
    await peer.start();
    bus.setRecoveryHold(true);
    const { id } = await tasksFor(board).propose("user", { title: "route held across restart", class: "implement", owner: "codex" });
    expect(board.get(id)?.owner).toBeNull();
    expect(board.stall(id)?.cause.code).toBe("route_unavailable");

    await peer.stop();
    board.close();
    board = new Board(database);
    const restored = tasksFor(board);
    expect(restored.hasRetainedRouteHolds()).toBe(true);
    bus.setRecoveryHold(false);
    await restored.releaseReady();
    expect(board.stall(id)?.cause.code).toBe("route_unavailable");
    expect(peer.offers).toEqual([]);

    await peer.start();
    ready = true;
    await restored.retryRouteOffers();
    await restored.retryRouteOffers();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(board.get(id)?.owner).toBe("codex");
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
    expect(board.stall(id)).toBeUndefined();
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a configured gateway's model failure is distinct from an absent gateway", async () => {
  const oldUrl = process.env.AGENTHUB_OMNIROUTE_URL, oldKey = process.env.OMNIROUTE_API_KEY;
  delete process.env.AGENTHUB_OMNIROUTE_URL;
  delete process.env.OMNIROUTE_API_KEY;
  let status = 503;
  const gateway = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture-model" }] });
      return Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }, { status });
    },
  });
  try {
    expect(await new OmniRoute().probeConfiguredModel("fixture-model")).toBe("skip");
    process.env.OMNIROUTE_API_KEY = "fixture";
    const omni = new OmniRoute({ urls: [`${gateway.url.origin}/v1`], access_hosts: [] });
    expect(await omni.probeConfiguredModel("fixture-model")).toBe("failed");
    status = 200;
    expect(await omni.probeConfiguredModel("fixture-model")).toBe("ok");
  } finally {
    gateway.stop(true);
    if (oldUrl === undefined) delete process.env.AGENTHUB_OMNIROUTE_URL; else process.env.AGENTHUB_OMNIROUTE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.OMNIROUTE_API_KEY; else process.env.OMNIROUTE_API_KEY = oldKey;
  }
});

test("the MLX probe requests bounded JSON using the relay model and releases its generation slot", async () => {
  let status = 200;
  const requests: { path: string; body: unknown }[] = [];
  const backend = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      requests.push({ path: new URL(req.url).pathname, body: await req.json() });
      return Response.json({ choices: [{ message: { content: "OK" } }] }, { status });
    },
  });
  let released = 0;
  try {
    const routeProbe = createRelayRouteProbe({
      omni: new OmniRoute(), mlx: { provider: "ollama" }, mlxModel: "local-fixture", allowedDGXmodels: {},
    }, "fake-relay", "mlx/fast", async () => ({
      model: "local-fixture", url: `${backend.url.origin}/v1`,
      acquire: async () => () => { released++; },
    }));
    const route = routeProbe("mlx/fast");
    expect(await route.probe()).toBe("ok");
    status = 503;
    expect(await route.probe()).toBe("failed");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ path: "/v1/chat/completions", body: { model: "local-fixture", stream: false, max_tokens: 1 } });
    expect(released).toBe(2);
  } finally {
    backend.stop(true);
  }
});


test("controlled recovery requires the Pi route-hold feature only while retryable proposals are retained", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-route-recovery-")), stateDir = join(root, "state");
  mkdirSync(stateDir);
  const board = new Board(join(stateDir, "hub.db"));
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let client: ControlClient | undefined;
  try {
    const task = board.propose("user", { title: "Pending model route", class: "implement" });
    const cause = { kind: "no-eligible-peer", code: "route_unavailable", peer: "pi" } as const;
    board.recordStall({ task: task.id, cause, signature: JSON.stringify(cause), replanRevision: 0, at: Date.now() });
    daemon = await startDaemon({ cwd: root, stateDir, projectId: "pi-route-recovery-fixture", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, roster: {}, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
        snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
        inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
    client = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
    const status = (await client.request({ t: "status" })).status;
    expect(status.features).toContain("pi_route_holds");
    expect(status.taskStalls).toMatchObject([{ task: task.id, cause }]);
    const legacy = status.features.filter((feature: string) => feature !== "pi_route_holds");
    const request = (op: string, targetFeatures: string[]) => client!.request({
      t: "recovery", op, operationId: "pi-route-recovery", expectedInstanceId: status.instanceId, targetFeatures,
    });
    for (const op of ["prepare", "commit", "inspect"]) {
      expect(await request(op, legacy)).toMatchObject({ ok: false, error: expect.stringContaining("target lacks pi_route_holds") });
    }
    expect(await request("prepare", status.features)).toMatchObject({ ok: true });
    expect(await request("abort", status.features)).toMatchObject({ ok: true });
    board.clearStall(task.id);
    expect(await request("prepare", legacy)).toMatchObject({ ok: true });
  } finally {
    client?.close();
    await daemon?.stop();
    board.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("a route that changes during the brief holds the proposal before assignment and publish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-brief-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let ready = true;
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {},
    ownerRouteReady: () => ready,
    briefs: { forTask: async () => { entered.resolve(); await resume.promise; return "prepared brief"; } } as never,
  });
  try {
    await peer.start();
    const proposing = tasks.propose("user", { title: "route changes before offer", class: "implement", owner: "codex" });
    await entered.promise;
    ready = false;
    resume.resolve();
    const held = await proposing;
    expect(held.owner).toBeNull();
    expect(held.offer).toBeUndefined();
    expect(board.stall(held.id)?.cause.code).toBe("route_unavailable");
    expect(peer.offers).toEqual([]);

    ready = true;
    await tasks.retryRouteOffers();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
    expect(board.stall(held.id)).toBeUndefined();
  } finally {
    resume.resolve();
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("quiet history written during a route-gated brief keeps the initial offer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-quiet-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {},
    ownerRouteReady: () => true,
    briefs: { forTask: async (_peer: string, task: { id: number }) => {
      await Promise.resolve();
      board.update(task.id, "hub", "reviewer changed", { reviewer: "claude" });
      board.update(task.id, "hub", "check finished late", {}, "check result recorded");
      return "prepared brief";
    } } as never,
  });
  try {
    await peer.start();
    const task = await tasks.propose("user", { title: "route remains verified through bookkeeping", class: "implement", owner: "codex" });
    expect(task.owner).toBe("codex");
    expect(board.get(task.id)?.reviewer).toBe("claude");
    expect(board.get(task.id)?.offer).toMatchObject({ owner: "codex" });
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(peer.offers.filter(env => env.kind === "task").map(env => env.body)).toEqual([expect.stringContaining("reviewer claude")]);
    expect(board.stall(task.id)).toBeUndefined();
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const move of ["decline", "budget", "roster", "offline", "escalate"] as const) {
  test(`a route-gated ${move} releases the former owner and retries from the saved stall`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-route-move-"));
    const board = new Board(join(dir, "board.db"));
    const bus = new Bus({ batchMs: 0 });
    const former = new RouteOfferPeer("kimi"), replacement = new RouteOfferPeer("codex");
    bus.add(former);
    bus.add(replacement);
    const routing = loadRouting(dir);
    routing.classes.implement!.peers = ["kimi", "codex"];
    routing.classes.implement!.escalate_to = ["codex"];
    let formerReady = false, ready = false;
    const tasks = new Tasks({
      board, bus, cwd: dir, project: "route-probe", routing: () => routing, notify: () => {},
      ownerRouteReady: (_task, peer) => peer === "codex" ? ready : formerReady,
    });
    try {
      await former.start();
      await replacement.start();
      const original = await tasks.propose("user", { title: "move to a gated route", class: "implement", owner: "kimi" });
      expect(original.owner).toBeNull();
      formerReady = true;
      await tasks.retryRouteOffers();
      expect(board.get(original.id)?.owner).toBe("kimi");
      tasks.accept("kimi", original.id);
      if (move === "decline") await tasks.decline("kimi", original.id, "try the other peer");
      else if (move === "budget") await tasks.reassignForPause("kimi", undefined);
      else if (move === "roster") await tasks.reassignForRoster("kimi");
      else if (move === "offline") {
        await former.stop();
        await tasks.releaseFromGone("kimi", 30);
      } else await tasks.escalate("user", original.id);
      expect(board.get(original.id)?.owner).toBeNull();
      expect(board.stall(original.id)?.cause).toMatchObject({ code: "route_unavailable", peer: "codex" });
      expect(tasks.stalled()).toMatchObject([{ task: original.id, cause: { code: "route_unavailable" } }]);
      expect(replacement.offers).toHaveLength(0);
      ready = true;
      await Promise.all([tasks.retryRouteOffers(), tasks.retryRouteOffers()]);
      await tasks.retryRouteOffers();
      await untilExpectDeadline3000Sleep5P1(() => replacement.offers.some(env => env.kind === "task"));
      expect(board.get(original.id)?.owner).toBe("codex");
      expect(replacement.offers.filter(env => env.kind === "task")).toHaveLength(1);
      expect(board.stall(original.id)).toBeUndefined();
    } finally {
      await former.stop();
      await replacement.stop();
      bus.closeJournal();
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("a published offer survives a stall cleanup failure without a duplicate retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-cleanup-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  const notices: string[] = [];
  let ready = false;
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir),
    ownerRouteReady: () => ready, notify: line => notices.push(line),
  });
  try {
    await peer.start();
    const { id } = await tasks.propose("user", { title: "offer before cleanup", class: "implement", owner: "codex" });
    board.clearStall = () => { throw new Error("storage unavailable"); };
    ready = true;
    await tasks.retryRouteOffers();
    await tasks.retryRouteOffers();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
    expect(board.get(id)?.owner).toBe("codex");
    expect(tasks.stalled()).toMatchObject([{ task: id, cause: { code: "route_unavailable" } }]);
    expect(notices.some(line => line.includes("could not clear the published route hold"))).toBe(true);
    expect(notices.some(line => line.includes("delivery is not confirmed"))).toBe(false);
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("route recovery honors owner WIP for unreserved offers, including capacity used during brief preparation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-capacity-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let ready = false, pauseBrief = false;
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {},
    ownerRouteReady: () => ready, wipLimit: () => 1,
    briefs: { forTask: async () => {
      if (pauseBrief) { entered.resolve(); await finish.promise; }
      return "prepared brief";
    } } as never,
  });
  try {
    await peer.start();
    const first = await tasks.propose("user", { title: "first held offer", class: "implement" });
    const second = await tasks.propose("user", { title: "second held offer", class: "implement" });
    expect(first.reserved).toBeFalsy();
    expect(second.reserved).toBeFalsy();
    for (const task of [first, second]) expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");

    ready = true;
    pauseBrief = true;
    const retry = tasks.retryRouteOffers();
    await entered.promise;
    const occupying = board.propose("user", { title: "work already occupying the slot", class: "implement" });
    board.update(occupying.id, "hub", "assigned", { owner: "codex" });
    finish.resolve();
    await retry;
    expect(peer.offers).toHaveLength(0);
    for (const task of [first, second]) {
      expect(board.get(task.id)?.owner).toBeNull();
      expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
    }

    board.update(occupying.id, "hub", "unassigned", { owner: null });
    pauseBrief = false;
    await tasks.retryRouteOffers();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
    expect(board.get(first.id)?.owner).toBe("codex");
    expect(board.stall(first.id)).toBeUndefined();
    expect(board.get(second.id)?.owner).toBeNull();
    expect(board.stall(second.id)?.cause.code).toBe("route_unavailable");
  } finally {
    finish.resolve();
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const change of ["offline", "class routing", "capacity"] as const) {
  test(`a route-gated initial offer rechecks ${change} after preparing its brief`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-route-owner-change-"));
    const board = new Board(join(dir, "board.db"));
    const bus = new Bus({ batchMs: 0 });
    const peer = new RouteOfferPeer("codex"), alternate = new RouteOfferPeer("kimi");
    bus.add(peer);
    bus.add(alternate);
    const routing = loadRouting(dir);
    routing.classes.implement!.peers = ["codex"];
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const tasks = new Tasks({
      board, bus, cwd: dir, project: "route-probe", routing: () => routing, notify: () => {},
      ownerRouteReady: (_task, owner) => owner === "codex" ? true : undefined,
      wipLimit: () => 1,
      briefs: { forTask: async (owner: string) => {
        if (owner === "codex") { entered.resolve(); await finish.promise; }
        return `brief for ${owner}`;
      } } as never,
    });
    try {
      await peer.start();
      await alternate.start();
      const proposing = tasks.propose("user", { title: "owner must still qualify", class: "implement" });
      await entered.promise;
      let occupying: number | undefined;
      if (change === "offline") await peer.stop();
      else if (change === "class routing") routing.classes.implement!.peers = ["kimi"];
      else {
        const other = board.propose("user", { title: "slot occupied during brief", class: "implement" });
        occupying = other.id;
        board.update(other.id, "hub", "assigned", { owner: "codex" });
      }
      finish.resolve();
      const task = await proposing;
      expect(board.get(task.id)?.owner).toBe(change === "class routing" ? "kimi" : null);
      expect(peer.offers).toEqual([]);
      if (change === "class routing") {
        await untilExpectDeadline3000Sleep5P1(() => alternate.offers.some(env => env.kind === "task"));
        expect(alternate.offers.filter(env => env.kind === "task").map(env => env.body)).toEqual([expect.stringContaining("brief for kimi")]);
      } else {
        expect(board.get(task.id)?.offer).toBeUndefined();
        expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
        await tasks.releaseReady();
        expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
        if (occupying !== undefined) board.update(occupying, "hub", "unassigned", { owner: null });
        if (change === "offline") await peer.start();
        await tasks.retryRouteOffers();
        await tasks.retryRouteOffers();
        await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
        expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
        expect(board.get(task.id)?.owner).toBe("codex");
        expect(board.stall(task.id)).toBeUndefined();
      }
    } finally {
      finish.resolve();
      await peer.stop();
      await alternate.stop();
      bus.closeJournal();
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
