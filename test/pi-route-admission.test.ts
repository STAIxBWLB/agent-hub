import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("a persisted route hold survives hub restart and produces one offer after the route recovers", async () => {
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
    const { id } = await tasksFor(board).propose("user", { title: "route held across restart", class: "implement", owner: "codex" });
    expect(board.get(id)?.owner).toBeNull();
    expect(board.stall(id)?.cause.code).toBe("route_unavailable");

    await peer.stop();
    board.close();
    board = new Board(database);
    const restored = tasksFor(board);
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
