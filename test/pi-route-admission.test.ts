import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { createAdapterRouteAdmissionRegistry } from "../src/adapters/registry.ts";
import { PI_ROUTE_SUCCESS_MS, createPiRouteAdmission, createPiOwnerRouteAdmissionPort, resolvePiLaunchAlias } from "../src/hub/pi-route-admission.ts";
import { ModelOverrides, ModelOverrideLatches } from "../src/hub/model-overrides.ts";
import { untilExpectDeadline3000Sleep5P1 } from "./helpers/until.ts";

const models = ["hub/auto", "dgx/coding", "dgx/fast", "mlx/fast"];
const defaults = { backend: "auto", mlxEnabled: true, models } as const;
const tick = () => new Promise(resolve => setImmediate(resolve));

class OfferPeer extends BasePeer {
  readonly offers: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(envelopes: Envelope[]) { this.offers.push(...envelopes); }
}

async function withTasks(ready: (cls: string, peer: string) => boolean, run: (ctx: { tasks: Tasks; board: Board; bus: Bus; peer: OfferPeer }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-offer-"));
  const board = new Board(join(dir, "board.db"));
  const bus = new Bus({ batchMs: 0 });
  const peer = new OfferPeer("codex");
  bus.add(peer);
  await peer.start();
  const tasks = new Tasks({ board, bus, cwd: dir, project: "route-probe", routing: () => loadRouting(dir), notify: () => {}, ownerRouteReady: (task, id) => ready(task.class, id) });
  try { await run({ tasks, board, bus, peer }); }
  finally { await peer.stop(); bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("admission and delivery share one class-aware route resolver", () => {
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "dgx", taskClass: "implement" })).toBe("dgx/coding");
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "dgx", taskClass: "test" })).toBe("dgx/fast");
  expect(resolvePiLaunchAlias({ ...defaults, classBackend: "mlx", backend: "dgx" })).toBe("dgx/coding");
  expect(resolvePiLaunchAlias({ ...defaults, backend: "dgx", model: "mlx/fast" })).toBe("mlx/fast");
  expect(resolvePiLaunchAlias({ ...defaults, backend: "dgx", runtimeModel: "mlx/fast" })).toBe("mlx/fast");
});

test("a DGX launch with a runtime MLX override probes and admits MLX", async () => {
  let probed: string | undefined;
  const gate = createPiRouteAdmission({ now: () => 0, successMs: 60, retryMs: 10 });
  const ready = createPiOwnerRouteAdmissionPort({
    backend: "dgx", runtimeModel: () => "mlx/fast", models,
    probe: alias => ({ key: alias, probe: async () => { probed = alias; return "ok"; } }),
    ready: gate.ready,
    classBackend: () => undefined,
    mlxEnabled: () => true,
    disabledMlxPolicyProblem: () => undefined,
  });
  expect(ready({ class: "implement" })).toBe(false);
  await tick();
  expect(probed).toBe("mlx/fast");
  expect(ready({ class: "implement" })).toBe(true);
});

test("idle admission reads the current override after set or clear before delivery", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-route-model-"));
  const overrides = new ModelOverrides(join(dir, "hub.db"));
  const latches = new ModelOverrideLatches(overrides), owner = {}, checked: string[][] = [];
  const ready = createPiOwnerRouteAdmissionPort({
    backend: "dgx", runtimeModel: () => overrides.get("pi")?.model, models,
    probe: alias => ({ key: alias, probe: async () => "ok" as const }),
    ready: routes => { checked.push(routes.map(route => route.key)); return true; },
    classBackend: () => undefined, mlxEnabled: () => true, disabledMlxPolicyProblem: () => undefined,
  });
  try {
    const daemon = readFileSync(join(import.meta.dir, "../src/hub/daemon.ts"), "utf8");
    expect(daemon).toContain("runtimeModel: () => modelOverrides.get(peer)?.model,");
    expect(daemon).not.toContain("runtimeModel: () => modelSelection(peer).model,");

    expect(ready({ class: "implement" })).toBe(true);
    expect(checked.at(-1)).toEqual(["dgx/coding"]);
    overrides.set("pi", "mlx/fast", 1);
    expect(ready({ class: "implement" })).toBe(true);
    expect(checked.at(-1)).toEqual(["mlx/fast"]);
    expect(latches.capture("pi", owner, {}, () => true).model).toBe("mlx/fast");

    overrides.clear("pi");
    expect(ready({ class: "implement" })).toBe(true);
    expect(checked.at(-1)).toEqual(["dgx/coding"]);
    expect(latches.capture("pi", owner, {}, () => true).model).toBeUndefined();
  } finally {
    overrides.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adapter route admission is resolved by daemon engine and current owner identity", () => {
  const registry = createAdapterRouteAdmissionRegistry();
  const pi = new OfferPeer("pi");
  const other = new OfferPeer("pi");
  registry.register("pi-rpc", pi, task => task.class !== "implement");
  expect(registry.ownerReady("pi-rpc", pi, { class: "implement" })).toBe(false);
  expect(registry.ownerReady("pi-rpc", other, { class: "implement" })).toBe(true);
  expect(registry.ownerReady("codex-appserver", pi, { class: "implement" })).toBe(true);
});

test("AC1: an unavailable class route is not offered and stalls route_unavailable, a healthy class is offered", async () => {
  await withTasks(cls => cls !== "implement", async ({ tasks, board, peer }) => {
    const blocked = await tasks.propose("user", { title: "route gated", class: "implement", owner: "codex" });
    expect(blocked.owner).toBeNull();
    expect(board.stall(blocked.id)?.cause.code).toBe("route_unavailable");
    const healthy = await tasks.propose("user", { title: "healthy route", class: "bulk_edit", owner: "codex" });
    await untilExpectDeadline3000Sleep5P1(() => board.get(healthy.id)?.owner === "codex");
    expect(peer.offers.filter(env => env.kind === "task" && env.refs?.task === String(blocked.id))).toHaveLength(0);
  });
});

test("AC2: the first offer and the first after expiry wait for a fresh probe, once", async () => {
  let now = 0, probes = 0, finish!: (value: "ok") => void;
  const route = { key: "route", probe: () => { probes++; return new Promise<"ok">(resolve => { finish = resolve; }); } };
  const gate = createPiRouteAdmission({ now: () => now, successMs: 60, retryMs: 10 });
  expect(gate.ready([route])).toBe(false);
  expect(gate.ready([route])).toBe(false);
  await tick();
  expect(probes).toBe(1);
  finish("ok"); await tick();
  expect(gate.ready([route])).toBe(true);
  now = 60;
  expect(gate.ready([route])).toBe(false);
  await tick();
  expect(probes).toBe(2);
  finish("ok"); await tick();
  expect(gate.ready([route])).toBe(true);
  const failing = createPiRouteAdmission({ now: () => now, successMs: 60, retryMs: 10 });
  expect(failing.ready([{ key: "bad", probe: async () => "failed" as const }])).toBe(false);
  await tick();
  expect(failing.ready([{ key: "bad", probe: async () => "failed" as const }])).toBe(false);
});

test("AC3: after the probe succeeds, an explicit assignment pass offers the task again without stored hold state", async () => {
  let ok = false;
  await withTasks(() => ok, async ({ tasks, board, peer }) => {
    const task = await tasks.propose("user", { title: "route recovers", class: "implement", owner: "codex" });
    expect(task.owner).toBeNull();
    const before = JSON.stringify(board.stalls().map(row => row.cause.code));
    expect(before).toBe('["route_unavailable"]');
    ok = true;
    await tasks.assignTo(task.id, "codex");
    expect(board.get(task.id)?.owner).toBe("codex");
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
    await tasks.releaseReady();
    expect(board.stalls()).toEqual([]);
  });
});

test("the release pass, the status view and route explain keep reporting an unavailable route until it recovers", async () => {
  let ok = false, checks = 0;
  await withTasks(() => { checks++; return ok; }, async ({ tasks, board, peer }) => {
    const task = await tasks.propose("user", { title: "route stays down", class: "implement" });
    await tasks.releaseReady();
    expect(board.stall(task.id)?.cause.code).toBe("route_unavailable");
    const before = checks;
    expect(tasks.stalled().map(stall => stall.task)).toEqual([task.id]);
    expect(checks).toBe(before);
    const draft = { title: "draft", class: "implement" as const };
    expect(tasks.explain(task.id).join("\n")).toContain("model route not verified");
    expect(tasks.explain(draft).join("\n")).toContain("model route not verified");
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(0);
    ok = true;
    expect(tasks.explain(task.id).join("\n")).not.toContain("model route not verified");
    expect(tasks.explain(draft).join("\n")).not.toContain("model route not verified");
    await tasks.releaseReady();
    expect(board.stall(task.id)).toBeUndefined();
  });
});

test("AC3: the release pass offers a plain held task once its route recovers, and only once", async () => {
  let ok = false;
  await withTasks(() => ok, async ({ tasks, board, peer }) => {
    const task = await tasks.propose("user", { title: "nobody assigns this by hand", class: "implement" });
    await tasks.releaseReady();
    expect(board.get(task.id)?.owner).toBeNull();
    ok = true;
    await tasks.releaseReady();
    await tasks.releaseReady();
    expect(board.get(task.id)?.owner).toBe("codex");
    expect(board.stall(task.id)).toBeUndefined();
    expect(peer.offers.filter(env => env.kind === "task")).toHaveLength(1);
  });
});

test("AC3: a reserved held task goes to its reserved owner once the route recovers", async () => {
  let ok = false;
  await withTasks(() => ok, async ({ tasks, board }) => {
    const task = await tasks.propose("user", { title: "kept for codex", class: "implement" });
    board.update(task.id, "user", "reserved", { reserved: "codex" });
    board.clearStall(task.id);
    await tasks.releaseReady();
    expect(board.stall(task.id)?.cause).toMatchObject({ kind: "reservation", code: "route_unavailable" });
    ok = true;
    await tasks.releaseReady();
    expect(board.get(task.id)?.owner).toBe("codex");
  });
});

test("AC3: a held task that named its owner waits for that peer, and a person's unassign is never undone", async () => {
  let ok = false;
  await withTasks((_cls, id) => id !== "codex" || ok, async ({ tasks, board, bus }) => {
    const other = new OfferPeer("jcode");
    bus.add(other);
    await other.start();
    const named = await tasks.propose("user", { title: "for codex only", class: "implement", owner: "codex" });
    const manual = await tasks.propose("user", { title: "taken back", class: "implement", owner: "codex" });
    await tasks.releaseReady();
    expect(board.stall(named.id)?.cause).toMatchObject({ code: "route_unavailable", peer: "codex" });
    expect(tasks.stalled().map(stall => stall.task)).toContain(named.id);
    expect(board.get(named.id)?.owner).toBeNull();
    board.update(manual.id, "user", "unassigned", { owner: null });
    ok = true;
    await tasks.releaseReady();
    expect(board.get(named.id)?.owner).toBe("codex");
    expect(board.get(manual.id)?.owner).toBeNull();
    expect(other.offers.filter(env => env.kind === "task")).toHaveLength(0);
    await other.stop();
  });
});

test("the routes of hub/auto converge on the 60 s release pass, however far apart their verdicts started", async () => {
  let now = 0;
  const gate = createPiRouteAdmission({ now: () => now, successMs: PI_ROUTE_SUCCESS_MS, retryMs: 5_000 });
  const routes = ["a", "b", "c"].map(key => ({ key, probe: async () => "ok" as const }));
  for (const route of routes) { gate.ready([route]); await tick(); now += 60_000; }
  let passes = 0;
  while (!gate.ready(routes)) { await tick(); now += 60_000; expect(++passes).toBeLessThan(6); }
});

test("AC4: no configured gateway skips the probe, a configured but failing one is a failure", async () => {
  const oldUrl = process.env.AGENTHUB_OMNIROUTE_URL, oldKey = process.env.OMNIROUTE_API_KEY;
  delete process.env.AGENTHUB_OMNIROUTE_URL; delete process.env.OMNIROUTE_API_KEY;
  let status = 503;
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture-model" }] });
    return Response.json({ choices: [{ message: { role: "assistant", content: "OK" } }] }, { status });
  } });
  try {
    expect(await new OmniRoute().probeConfiguredModel("fixture-model")).toBe("skip");
    process.env.OMNIROUTE_API_KEY = "fixture";
    const omni = new OmniRoute({ urls: [`${gateway.url.origin}/v1`], access_hosts: [] });
    expect(await omni.probeConfiguredModel("fixture-model")).toBe("failed");
    status = 200;
    expect(await omni.probeConfiguredModel("fixture-model")).toBe("ok");
    const gate = createPiRouteAdmission({ now: () => 0, successMs: 60, retryMs: 10 });
    expect(gate.ready([{ key: "dgx:x", skip: () => true, probe: async () => "failed" as const }])).toBe(true);
  } finally {
    gateway.stop(true);
    if (oldUrl === undefined) delete process.env.AGENTHUB_OMNIROUTE_URL; else process.env.AGENTHUB_OMNIROUTE_URL = oldUrl;
    if (oldKey === undefined) delete process.env.OMNIROUTE_API_KEY; else process.env.OMNIROUTE_API_KEY = oldKey;
  }
});

test("AC5: a route probe settlement writes nothing to the board", async () => {
  await withTasks(() => false, async ({ tasks, board }) => {
    const task = await tasks.propose("user", { title: "no writes on settle", class: "implement", owner: "codex" });
    const historyBefore = board.get(task.id)!.history.length;
    const gate = createPiRouteAdmission({ now: () => 0, successMs: 60, retryMs: 10 });
    gate.ready([{ key: "r", probe: async () => "ok" as const }]);
    await tick();
    expect(board.get(task.id)!.history.length).toBe(historyBefore);
  });
});

test("a resolver error or an empty route list never reads as an unverified route", async () => {
  let probes = 0;
  const gate = createPiRouteAdmission({ now: () => 0, successMs: 60, retryMs: 10 });
  const probe = () => ({ key: "k", probe: async () => { probes++; return "ok" as const; } });
  const port = (runtimeModel: string | undefined, availableModels: readonly string[]) => createPiOwnerRouteAdmissionPort({
    backend: "auto", runtimeModel: () => runtimeModel, models: availableModels, probe, ready: gate.ready,
    classBackend: () => undefined, mlxEnabled: () => true, disabledMlxPolicyProblem: () => undefined,
  });
  expect(port("unknown", models)({ class: "implement" })).toBe(true);
  expect(port(undefined, ["hub/auto"])({ class: "implement" })).toBe(true);
  await tick();
  expect(probes).toBe(0);
  expect(port("dgx/coding", models)({ class: "implement" })).toBe(false);
  await tick();
  expect(probes).toBe(1);
});
