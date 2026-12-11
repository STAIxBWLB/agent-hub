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
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { DeliveryJournal } from "../src/hub/delivery-journal.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { createRelayRouteProbe } from "../src/models/relay-route-probe.ts";
import { untilExpectDeadline3000Sleep5P1 } from "./helpers/until.ts";
import { createPiRouteAdmission, createPiRouteBatchKey, createRouteHolds, piConcreteRoutes, resolvePiLaunchAlias } from "../src/hub/pi-route-admission.ts";

const transitions: [string, () => void | Promise<void>][] = [];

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

test("a task envelope with no current board row fails closed at Pi route admission", () => {
  const batchKey = createPiRouteBatchKey({
    effectiveAlias: () => "dgx/coding",
    routes: () => [],
    ready: () => true,
  });
  expect(batchKey(newEnvelope("hub", "task", { kind: "task", refs: { task: "42" } }), undefined)).toBe(false);
  expect(batchKey(newEnvelope("hub", "chat"), undefined)).toBeUndefined();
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

transitions.push(["b5465bef held work is re-offered exactly once after recovery releases it", async () => {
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
}]);

transitions.push(["3a9e0731 a proposal held during recovery preparation survives hub restart and produces one offer", async () => {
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
}]);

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


transitions.push(["b4194cea controlled recovery requires the Pi route-hold feature only while retryable proposals are retained", async () => {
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
    board.update(task.id, "user", "accepted", { owner: "user", state: "in_progress" });
    board.update(task.id, "user", "approved", { state: "approved" });
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
    expect(await request("prepare", legacy)).toMatchObject({ ok: true });
  } finally {
    client?.close();
    await daemon?.stop();
    board.close();
    rmSync(root, { recursive: true, force: true });
  }
}]);

transitions.push(["3a9e0731 a route that changes during the brief holds the proposal before assignment and publish", async () => {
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
}]);

transitions.push(["87aa1e12 quiet history written during a route-gated brief keeps the initial offer", async () => {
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
}]);

for (const move of ["decline", "budget", "roster", "offline", "escalate"] as const) {
  transitions.push([`3ce2ff57 a route-gated ${move} releases the former owner and retries from the saved stall`, async () => {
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
  }]);
}

transitions.push(["eedf259b a published offer survives a stall cleanup failure without a duplicate retry", async () => {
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
}]);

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
  transitions.push([`a3f72a4f a route-gated initial offer rechecks ${change} after preparing its brief`, async () => {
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
  }]);
}

test.each(["published", "unpublished", "withdrawn", "legacy", "storage error"] as const)(
  "classifies an exact route offer after restart: %s",
  async (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), "ahub-route-receipt-"));
    const open = () => new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "p", instanceId: "i" });
    const openBoard = () => new Board(join(dir, "board.db"));
    let journal = open(), board = openBoard(), retries = 0, unconfirmed = 0;
    const coordinator = (bus: Bus) => createRouteHolds({
      board, bus, now: Date.now, held: () => false, wantsOffer: task => !task.owner, waitsFor: () => [], order: (a, b) => a.id - b.id,
      capacityFull: () => false, retry: async () => { retries++; }, cleanup: (_task, run) => run(),
      notify: () => {}, departed: () => {}, unconfirmed: () => { unconfirmed++; },
    });
    try {
      const bus = new Bus({ journal, rostered: () => false });
      const task = board.propose("user", { title: "held route", class: "implement" });
      coordinator(bus).park(task, "user", "pi", { explicit: false });
      const assigned = board.update(task.id, "hub", "assigned", { owner: "pi" });
      const env = newEnvelope("hub", "route offer", {
        kind: "task", priority: "important", to: ["pi"], refs: { task: String(task.id), taskRecipient: "owner", taskOffer: assigned.history.length },
      });
      const record = { owner: "pi", envelopeId: env.id, assignmentFlowRevision: assigned.history.length };
      const offer = { ...record, task: task.id };
      const fence = scenario === "legacy" ? undefined : bus.routeOfferFence();
      if (scenario !== "legacy") expect(fence).toBeDefined();
      board.recordRouteOffer(board.stall(task.id)!, record, fence);
      if (scenario === "published" || scenario === "withdrawn") {
        expect(bus.publishRouteOffer(env, offer)).toEqual(["pi"]);
        if (scenario === "withdrawn") expect(bus.withdraw(env.id)).toBe(true);
      }
      journal.close();
      board.close();
      journal = open();
      board = openBoard();
      const restored = new Bus({ journal });
      if (scenario === "storage error") journal.close();
      const expected = scenario === "legacy" || scenario === "storage error" ? "unknown" : scenario;
      expect(restored.routeOfferPublication(offer, fence)).toBe(expected);
      if (scenario === "published") expect(restored.routeOfferPublication({ ...offer, assignmentFlowRevision: record.assignmentFlowRevision + 1 }, fence)).toBe("unknown");
      await coordinator(restored).reconcile(true);
      if (scenario === "withdrawn") {
        expect(board.stall(task.id)).toBeDefined();
        expect(restored.snapshot().routeOfferEvidence?.receipts).toContainEqual({ ...offer, state: "withdrawn" });
      }
      if (expected === "published") {
        expect(board.stall(task.id)).toBeUndefined();
        expect(board.get(task.id)?.owner).toBe("pi");
        expect(retries).toBe(0);
        expect(restored.snapshot().routeOfferEvidence?.receipts).not.toContainEqual({ ...offer, state: "published" });
      } else if (expected === "unknown") {
        expect(board.stall(task.id)?.routeAttempt?.envelopeId).toBe(offer.envelopeId);
        expect(unconfirmed).toBe(1);
        expect(retries).toBe(0);
        const tasks = new Tasks({ board, bus: restored, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), ownerRouteReady: () => false, notify: () => {} });
        await tasks.releaseReady();
        expect(board.stall(task.id)?.routeAttempt?.envelopeId).toBe(offer.envelopeId);
      } else {
        expect(board.stall(task.id)?.routeAttempt).toBeUndefined();
        expect(board.get(task.id)?.owner).toBeNull();
        expect(retries).toBe(1);
      }
    } finally {
      board.close();
      journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("the installed N-1 release reads a recovery snapshot carrying route offer evidence", async () => {
  const previous = join(import.meta.dir, "fixtures/release-n-1/node_modules/@staix/agent-hub/src/hub/delivery-journal.ts");
  const { validateJournalSnapshot, DeliveryJournal: PreviousJournal } = await import(previous);
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-receipt-n-1-"));
  const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "p", instanceId: "i" });
  try {
    const bus = new Bus({ journal, rostered: () => false });
    const env = newEnvelope("hub", "route offer", {
      kind: "task", priority: "important", to: ["pi"], refs: { task: "42", taskRecipient: "owner", taskOffer: 3 },
    });
    const offer = { task: 42, owner: "pi", envelopeId: env.id, assignmentFlowRevision: 3 };
    const fence = bus.routeOfferFence();
    expect(bus.publishRouteOffer(env, offer)).toEqual(["pi"]);
    journal.persistBusAndDeliveries(bus.snapshot(false), [], []);
    const snapshot = journal.snapshot();
    if (!fence) throw new Error("route offer coverage is missing");
    expect(snapshot.bus.routeOfferEvidence).toEqual({ version: 1, fence, receipts: [{ ...offer, state: "published" }] });
    expect(validateJournalSnapshot(snapshot)).toBe(true);
    const oldJournal = new PreviousJournal({ file: join(dir, "previous.db"), projectRoot: dir, projectId: "p", instanceId: "previous" });
    try {
      expect(oldJournal.importSnapshot(snapshot, "recover-route-offer")).toBe(true);
      expect(oldJournal.snapshot().bus.routeOfferEvidence).toEqual(snapshot.bus.routeOfferEvidence);
    } finally {
      oldJournal.close();
    }
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

transitions.push(["14220900 capacity polling waits 1, 2, 4 and 8 seconds across four checks, and a wake can offer sooner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-backoff-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus();
  let now = 0, full = true, offers = 0;
  const checkedAt: number[] = [];
  const hold = createRouteHolds({
    board, bus, now: () => now, held: () => false, wantsOffer: () => true, waitsFor: () => [], order: (a, b) => a.id - b.id,
    capacityFull: () => { checkedAt.push(now); return full; },
    retry: async () => { offers++; },
    cleanup: (_task, run) => run(), notify: () => {}, departed: () => {}, unconfirmed: () => {},
  });
  try {
    const task = board.propose("user", { title: "wait for owner capacity", class: "implement" });
    hold.park(task, "user", "pi", { explicit: false });
    for (now of [0, 999, 1_000, 2_999, 3_000, 6_999, 7_000, 14_999]) await hold.reconcile(false);
    expect(checkedAt).toEqual([0, 1_000, 3_000, 7_000]);
    expect(offers).toBe(0);
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
    full = false;
    await hold.reconcile(true);
    expect(offers).toBe(1);
  } finally {
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);


transitions.push(["route retry clears the same-process offer latch after a withdrawn attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-offer-latch-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  let ready = false;
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {},
    ownerRouteReady: () => ready,
  });
  try {
    await peer.start();
    const task = await tasks.propose("user", { title: "retry a withdrawn route offer", class: "implement", owner: "codex" });
    expect(task.owner).toBeNull();
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");

    ready = true;
    await peer.stop();
    const assigned = board.update(task.id, "hub", "assigned", { owner: "codex" });
    const env = newEnvelope("hub", "previous route offer", { to: ["codex"], kind: "task", priority: "important",
      refs: { task: String(task.id), taskRecipient: "owner", taskOffer: assigned.history.length } });
    const record = { owner: "codex", envelopeId: env.id, assignmentFlowRevision: assigned.history.length };
    const offer = { task: task.id, ...record };
    const fence = bus.routeOfferFence();
    expect(fence).toBeDefined();
    const marker = board.stall(task.id);
    expect(marker).toBeDefined();
    board.recordRouteOffer(marker!, record, fence);
    expect(bus.publishRouteOffer(env, offer)).toEqual(["codex"]);
    expect(bus.withdraw(env.id)).toBe(true);
    expect(bus.routeOfferPublication(offer, fence)).toBe("withdrawn");

    // A delivery failure leaves the in-process offered latch set until its owner departs.
    (tasks as unknown as { offered: Set<number> }).offered.add(task.id);
    await peer.start();
    await tasks.retryRouteOffers();
    expect(board.get(task.id)?.owner).toBe("codex");
    expect(board.stall(task.id)).toBeUndefined();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.kind === "task"));
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

transitions.push(["eedf259b two owner changes retain a direct proposal until the current owner is eligible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-owner-churn-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peers = ["codex", "kimi", "claude"].map(peer => new RouteOfferPeer(peer));
  for (const peer of peers) bus.add(peer);
  const routing = loadRouting(dir);
  routing.classes.implement!.peers = ["codex"];
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "route-probe", routing: () => routing, notify: () => {},
    ownerRouteReady: () => true,
    briefs: { forTask: async (owner: string) => {
      if (owner === "codex") routing.classes.implement!.peers = ["kimi"];
      if (owner === "kimi") routing.classes.implement!.peers = ["claude"];
      return `brief for ${owner}`;
    } } as never,
  });
  try {
    for (const peer of peers) await peer.start();
    const task = await tasks.propose("user", { title: "owner churn while preparing a brief", class: "implement" });
    expect(task.owner).toBeNull();
    expect(board.stall(task.id)?.cause).toMatchObject({ code: "route_unavailable", peer: "claude" });
    await tasks.retryRouteOffers();
    await tasks.retryRouteOffers();
    expect(board.get(task.id)?.owner).toBe("claude");
    expect(board.stall(task.id)).toBeUndefined();
    await untilExpectDeadline3000Sleep5P1(() => peers[2]!.offers.some(env => env.kind === "task"));
    expect(peers.map(peer => peer.offers.filter(env => env.kind === "task").length)).toEqual([0, 0, 1]);
  } finally {
    for (const peer of peers) await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

transitions.push(["an open dependency pauses route retries without repeating the dependency notice, and cancellation replaces the route stall", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-dependency-cancel-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  const notices: string[] = [];
  const tasks = new Tasks({ board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: line => notices.push(line), ownerRouteReady: () => false });
  try {
    await peer.start();
    const dependency = board.propose("user", { title: "pending prerequisite", class: "implement" });
    const task = await tasks.propose("user", { title: "route held dependent", class: "implement", owner: "codex" });
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
    board.plan(task.id, "user", { deps: [dependency.id] }, task.planningRevision ?? 0, "wait for prerequisite");

    await tasks.retryRouteOffers();
    await tasks.retryRouteOffers();
    expect(notices.filter(line => line.includes(`waits for #${dependency.id}`))).toHaveLength(0);
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");

    await tasks.cancel(dependency.id, "user", { reason: "prerequisite cancelled" });
    expect(board.stall(task.id)?.cause).toMatchObject({ kind: "cancelled-dependency", dependency: dependency.id, code: "cancelled" });
    await tasks.retryRouteOffers();
    expect(peer.offers.filter(env => env.refs?.task === String(task.id))).toHaveLength(0);
    expect(board.stall(task.id)?.cause.kind).toBe("cancelled-dependency");
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

transitions.push(["a route-held proposal retries once its open dependency is approved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-dependency-ready-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  let ready = false;
  const tasks = new Tasks({ board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {}, ownerRouteReady: () => ready });
  try {
    await peer.start();
    const dependency = board.propose("user", { title: "prerequisite to finish", class: "implement" });
    const task = await tasks.propose("user", { title: "dependent route offer", class: "implement", owner: "codex" });
    board.plan(task.id, "user", { deps: [dependency.id] }, task.planningRevision ?? 0, "wait for prerequisite");
    await tasks.retryRouteOffers();
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
    expect(peer.offers.filter(env => env.refs?.task === String(task.id))).toHaveLength(0);

    board.update(dependency.id, "user", "assigned", { owner: "codex" });
    board.update(dependency.id, "codex", "accepted", { state: "in_progress" });
    board.update(dependency.id, "codex", "done", { state: "in_review" });
    board.update(dependency.id, "user", "approved", { state: "approved" });
    ready = true;
    await tasks.retryRouteOffers();
    await untilExpectDeadline3000Sleep5P1(() => peer.offers.some(env => env.refs?.task === String(task.id)));
    expect(board.get(task.id)?.owner).toBe("codex");
    expect(peer.offers.filter(env => env.refs?.task === String(task.id))).toHaveLength(1);
    expect(board.stall(task.id)).toBeUndefined();
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

transitions.push(["person-hold and manual unassignment clear route holds that no longer want an offer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-person-run-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  const tasks = new Tasks({ board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {}, ownerRouteReady: () => false });
  try {
    await peer.start();
    const personHeld = await tasks.propose("user", { title: "person must run", class: "implement", owner: "codex" });
    const manuallyUnassigned = await tasks.propose("user", { title: "person moved this task", class: "implement", owner: "codex" });
    expect(board.stall(personHeld.id)?.cause.code).toBe("route_unavailable");
    expect(board.stall(manuallyUnassigned.id)?.cause.code).toBe("route_unavailable");
    board.plan(personHeld.id, "user", { needsPerson: true }, personHeld.planningRevision ?? 0, "person hold");
    board.update(manuallyUnassigned.id, "user", "unassigned", { owner: null }, "manual person-run step", { reason: "manual" });

    await tasks.releaseReady();
    await tasks.retryRouteOffers();
    expect(board.stall(personHeld.id)).toBeUndefined();
    expect(board.stall(manuallyUnassigned.id)).toBeUndefined();
    expect(tasks.hasRetainedRouteHolds()).toBe(false);
    expect(peer.offers.filter(env => env.refs?.task === String(personHeld.id) || env.refs?.task === String(manuallyUnassigned.id))).toHaveLength(0);
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

transitions.push(["expired caller authority stops a route-gated proposal after its brief await", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-route-request-fence-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new RouteOfferPeer("codex");
  bus.add(peer);
  let requestLive = true;
  const tasks = new Tasks({ board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {}, ownerRouteReady: () => true,
    briefs: { forTask: async () => { requestLive = false; return "brief"; } } as never });
  try {
    await peer.start();
    await expect(tasks.propose("user", { title: "proposal after authority expiry", class: "implement", owner: "codex" }, undefined, undefined,
      () => requestLive ? undefined : "caller authority expired")).rejects.toThrow("caller authority expired");
    const task = board.list().find(row => row.title === "proposal after authority expiry");
    expect(task).toMatchObject({ state: "proposed", owner: null });
    expect(peer.offers.filter(env => env.refs?.task === String(task?.id))).toHaveLength(0);
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

transitions.push(["a queued offer rechecks the live model override and delivers once after its route probe passes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-pi-queued-override-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  let override = "dgx/coding";
  const peer = new class extends RouteOfferPeer {
    readonly aliases: string[] = [];
    async deliver(envs: Envelope[]) { this.aliases.push(override); await super.deliver(envs); }
  }("pi");
  bus.add(peer);
  let resolveProbe!: (result: "ok" | "failed" | "skip") => void;
  const probes: string[] = [];
  const admission = createPiRouteAdmission({ now: () => 0, successMs: 60_000, retryMs: 5_000,
    onSettled: (_key, result) => { if (result === "ok") bus.wake(peer.id); } });
  const batchKey = createPiRouteBatchKey({
    effectiveAlias: () => override,
    routes: (_task, alias) => [{ key: alias, probe: () => { probes.push(alias); return new Promise(resolve => { resolveProbe = resolve; }); } }],
    ready: routes => admission.ready(routes),
  });
  try {
    await peer.start();
    const task = board.propose("user", { title: "queued under a changing model", class: "implement" });
    (peer as unknown as { batchKey: (env: Envelope) => string | undefined | false }).batchKey = env => batchKey(env, env.refs?.task === String(task.id) ? task : undefined);
    const env = newEnvelope("hub", "queued Pi offer", { to: [peer.id], kind: "task", refs: { task: String(task.id) } });
    bus.pause(peer.id);
    bus.publish(env);
    expect(bus.queued(peer.id)).toBe(1);
    override = "mlx/fast";
    bus.resume(peer.id);
    await untilExpectDeadline3000Sleep5P1(() => probes.includes("mlx/fast"));
    expect(peer.aliases).toEqual([]);
    expect(bus.queued(peer.id)).toBe(1);

    resolveProbe("ok");
    await untilExpectDeadline3000Sleep5P1(() => peer.aliases.length === 1);
    expect(peer.aliases).toEqual(["mlx/fast"]);
    expect(peer.offers.filter(item => item.id === env.id)).toHaveLength(1);
    expect(bus.queued(peer.id)).toBe(0);
    bus.wake(peer.id);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(peer.aliases).toEqual(["mlx/fast"]);
  } finally {
    await peer.stop();
    bus.closeJournal();
    board.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

test.each(transitions)("%s", async (_name, run) => {
  await run();
}, 20_000);
