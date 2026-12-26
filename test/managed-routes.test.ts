import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { OmniRoute } from "../src/omniroute/client.ts";
import { startModelRelay } from "../src/models/relay.ts";
import { Inference, DEFAULT_INFERENCE } from "../src/hub/inference.ts";
import { createPiRouteAdmission } from "../src/hub/pi-route-admission.ts";
import { realPath } from "../src/hub/project.ts";

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (clean.length) await clean.pop()!(); });

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  return "sha256:" + createHash("sha256").update(json).digest("hex");
}

function fixture(sample?: { observations: { metric: string; state: string; value: number }[]; checksum?: string }) {
  const home = realPath(mkdtempSync(join(tmpdir(), "managed-servers-")));
  clean.push(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local/bin"), dot = join(bin, "dot"), endpoint = join(home, "endpoint.json");
  const policy = join(home, "serving.json");
  for (const [key, value] of Object.entries({ HOME: home, AGENTHUB_HOME: join(home, "hub"),
    DOT_AI_GATEWAY_ENDPOINT: endpoint, AGENTHUB_DOT_SERVING: policy, AGENTHUB_OMNIROUTE_URL: undefined,
    OMNIROUTE_API_KEY: "east-canary" })) {
    const old = process.env[key];
    clean.push(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const write = (file: string, data: unknown) => {
    writeFileSync(file + ".new", JSON.stringify(data), { mode: 0o600 });
    renameSync(file + ".new", file);
  };
  mkdirSync(bin, { recursive: true });
  // Fixed test executable. It has no access to any real gateway or account.
  writeFileSync(dot, [
    "#!/bin/sh", "set -eu", 'cd "$HOME"', 'echo "$*" >> reads',
    'test -z "${OMNIROUTE_API_KEY:-}" || exit 9',
    'case "$*" in',
    '  "ai eval decisions list --json") cat list.json ;;',
    '  "ai eval decisions show selected --json") cat show.json ;;',
    '  "ai eval adoptions selected --json") cat adoption.json ;;',
    '  "ai models profiles show "*" --json") cat "$5.json" ;;',
    '  *) exit 7 ;;', 'esac',
  ].join("\n"), { mode: 0o700 });

  const sent: { gateway: string; model: string }[] = [], attempted: string[] = [];
  let hold: Promise<void> | undefined, stall: Promise<void> | undefined;
  let started: (() => void) | undefined;
  let listed = ["blue", "green", "gpu-a", "gpu-b", "pinned", "coding", "fast"];
  function start(gateway: string) {
    const keyFile = join(home, gateway + ".key");
    writeFileSync(keyFile, gateway + "-canary", { mode: 0o600 });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      attempted.push(gateway);
      if (req.headers.get("authorization") !== "Bearer " + gateway + "-canary") return new Response(null, { status: 403 });
      if (req.method === "GET") {
        started?.();
        await stall;
        return Response.json({ data: listed.map(id => ({ id })) });
      }
      const { model, stream } = await req.json() as { model: string; stream?: boolean };
      sent.push({ gateway, model });
      await hold;
      return stream ? new Response('data: {"model":"observed","choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream", "x-model-router-selected-model": "observed" } })
        : Response.json({ choices: [{ message: { role: "assistant", content: "ok" } }], model: "observed" });
    } });
    clean.push(() => { server.stop(true); });
    return { gateway, urls: [`http://127.0.0.1:${server.port}/v1`], keyFile };
  }
  const first = start("east"), second = start("west");
  const state = join(home, ".local/share/dotfiles/ai");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const settings = { scope: "serving", roles: { coding: "coding", fast: "long-context" }, gateways: [first, second] };
  write(policy, settings);
  const point = (gateway: typeof first) => write(endpoint, { schema: "dot.ai.gateway.endpoint/v1", gateway: gateway.gateway, urls: gateway.urls, updated_at: "2026-12-22T12:00:00Z" });
  point(first);
  const publish = (gateway = first.gateway, combo = "blue", targets = ["gpu-a", "gpu-b"], limits: Record<string, unknown> = {}) => {
    const selections = targets.map(id => {
      const routes = [{ gateway, model: id }], variant = { devices: [id], context_tokens: 4096 };
      const measured = id === "gpu-a" ? sample : undefined;
      const profile = { id, model: "same-model", routes, variant, ...(measured && { observations: measured.observations }), declared: { tools: true, streaming: true, locality: "local", ...(id === "gpu-b" ? limits : {}) } };
      write(join(home, id + ".json"), { schema: "dot.ai.models.profiles/v1", profiles: [{ ...profile, current: true }] });
      return { profile: id, profile_checksum: measured?.checksum ?? digest(profile), model: profile.model, routes, variant };
    });
    const choices = ["coding", "long-context"].map(task => ({ task, primary: selections[0], fallbacks: selections.slice(1) }));
    const decision = { schema: "dot.ai.decision/v1", id: "selected", scope: "serving", reason: "test", decided_at: "2026-12-22T12:00:00Z", choices };
    const checksum = digest(decision), schema = "dot.ai.decisions/v1";
    const row = { id: decision.id, scope: decision.scope, current: true, historical: false, superseded_by: "", checksum,
      references: targets.map(id => ({ type: "profile", id, status: "current" })) };
    write(join(home, "list.json"), { schema, decisions: [row] });
    write(join(home, "show.json"), { schema, decisions: [{ ...row, decision }] });
    const checks = [{ type: "gateway", gateway, status: "match" }, ...choices.flatMap(({ task }) => [
      ...targets.map(name => ({ type: "route", gateway, task, name, status: "match" })),
      { type: "combo-targets", gateway, task, name: combo, expected: targets, actual: targets, status: "match" },
      { type: "combo-first", gateway, task, name: combo, status: "match" },
    ])];
    const receipt = { kind: "adoption", decision: row.id, decision_checksum: checksum, scope: row.scope, deployment_checksum: digest(checks),
      started_at: "2026-12-22T12:01:00Z", finished_at: "2026-12-22T12:02:00Z", requests: "not-sent", result: "match", checks };
    write(join(home, "adoption.json"), { schema: "dot.ai.adoptions/v1", receipts: [{ id: digest(receipt), ...receipt }] });
    write(join(state, "adoptions.json"), { revision: receipt.deployment_checksum });
    return receipt;
  };
  publish();
  return { home, policy, dot, sent, attempted, publish, point, first, second, write, settings,
    pauseInventory: (value?: Promise<void>, start?: () => void) => { stall = value; started = start; },
    hold: (value?: Promise<void>) => { hold = value; }, inventory: (ids: string[]) => { listed = ids; } };
}

const request = { model: "coding", messages: [{ role: "user" as const, content: "fixture" }] };

test("#2552 a single live relay follows reorder, combo rename, gateway switch and rollback", async () => {
  const f = fixture(), omni = new OmniRoute();
  const relay = await startModelRelay({ omni, allowedDGXmodels: { "dgx/coding": "coding", "dgx/fast": "fast" } });
  clean.push(relay.close);
  const call = async () => {
    const response = await fetch(relay.url + "/chat/completions", { method: "POST", headers: { authorization: "Bearer " + relay.token },
      body: JSON.stringify({ ...request, model: "dgx/coding", stream: true }) });
    const result = await response.text();
    expect(response.status, result).toBe(200);
    expect(result).toContain("observed");
  };
  await call();
  expect(f.sent).toEqual([{ gateway: "east", model: "blue" }]);
  f.publish("east", "blue", ["gpu-b", "gpu-a"]);
  await call();
  expect(omni.managedStatus()?.routes.coding?.targets.map(t => t.profile)).toEqual(["gpu-b", "gpu-a"]);
  f.publish("east", "green");
  await call();
  f.point(f.second);
  f.publish("west", "green");
  await call();
  f.point(f.first);
  f.publish();
  await call();
  expect(f.sent.map(x => x.gateway + "/" + x.model)).toEqual(["east/blue", "east/blue", "east/green", "west/green", "east/blue"]);
  expect(relay.requests().at(-1)).toMatchObject({ requestedModel: "blue", actualModel: "observed" });
});

test("#2552 an adoption for another gateway blocks inventory as well as prompts", async () => {
  const f = fixture();
  f.publish("west");
  await expect(new OmniRoute().chat(request)).rejects.toThrow();
  expect(f.attempted).toEqual([]);
});

test("#2552 concurrent discovery is shared and an old gateway cannot overwrite a new generation", async () => {
  const f = fixture(), omni = new OmniRoute();
  const pause = Promise.withResolvers<void>(), start = Promise.withResolvers<void>();
  f.pauseInventory(pause.promise, start.resolve);
  const old = Promise.all(Array.from({ length: 12 }, () => omni.base()));
  try {
    await start.promise;
    expect(f.attempted).toEqual(["east"]);
    expect(readFileSync(join(f.home, "reads"), "utf8").trim().split("\n")).toHaveLength(5);
    f.pauseInventory();
    f.point(f.second);
    f.publish("west", "green");
    expect(await omni.base()).toBe(f.second.urls[0]);
  } finally { pause.resolve(); }
  expect((await old).every(v => v === undefined)).toBe(true);
  expect(await omni.base()).toBe(f.second.urls[0]);
  expect(omni.managedStatus()).toMatchObject({ gateway: "west", state: "ready" });
  expect(omni.probeFailure()).toBeUndefined();
  expect(f.sent).toHaveLength(0);
});

test("#2552 pinned URLs select only authorized gateway bindings and unmanaged model names stay explicit", async () => {
  const f = fixture();
  f.point(f.second);
  const omni = new OmniRoute({ urls: f.first.urls, access_hosts: [] });
  await omni.chat(request);
  expect(omni.managedStatus()).toMatchObject({ gateway: "east", source: "project", pinned: true });
  f.publish("west", "green");
  process.env.AGENTHUB_OMNIROUTE_URL = f.second.urls[0];
  await omni.chat({ ...request, model: "pinned" });
  expect(omni.managedStatus()).toMatchObject({ gateway: "west", source: "env", pinned: true });
  expect(f.sent).toEqual([{ gateway: "east", model: "blue" }, { gateway: "west", model: "pinned" }]);
  process.env.AGENTHUB_OMNIROUTE_URL = f.second.urls[0] + "/wrong";
  await expect(omni.chat(request)).rejects.toThrow();
  expect(f.sent).toHaveLength(2);
});

test("#2552 an admitted request finishes on its own gateway without changing newer observations", async () => {
  const f = fixture(), omni = new OmniRoute();
  const pause = Promise.withResolvers<void>();
  f.hold(pause.promise);
  const old = omni.chat(request);
  try {
    for (let i = 0; i < 150 && !f.sent.length; i++) await Bun.sleep(10);
    expect(f.sent).toHaveLength(1);
    f.hold();
    f.point(f.second);
    f.publish("west", "green");
    expect(await omni.models()).toContain("green");
    expect(omni.managedStatus()?.observed).toEqual({});
  } finally { pause.resolve(); }
  expect((await old).message.content).toBe("ok");
  expect(omni.managedStatus()?.observed).toEqual({});
  await omni.chat(request);
  expect(omni.managedStatus()?.observed).toEqual({ coding: "observed" });
  expect(f.sent.map(s => s.gateway)).toEqual(["east", "west"]);
});

test("#2552 local inference, ordered variants and admission use the same authority across tool steps", async () => {
  const f = fixture(), omni = new OmniRoute();
  const inference = new Inference(DEFAULT_INFERENCE, { omni, fixedModel: () => "fast", log: () => {} });
  expect(await inference.complete("fixture", "question", 10)).toBe("ok");
  expect(omni.managedStatus()?.routes.fast).toMatchObject({ combo: "blue", task: "long-context",
    targets: [{ profile: "gpu-a", model: "same-model" }, { profile: "gpu-b", model: "same-model" }] });
  await omni.withGeneration(async () => {
    await omni.chat(request);
    f.publish("east", "green");
    expect(() => omni.managed!.assert()).toThrow();
    await expect(omni.chat(request)).rejects.toThrow();
  });
  expect(await inference.complete("fixture", "again", 10)).toBe("ok");
  expect(f.sent.map(s => s.model)).toEqual(["blue", "blue", "green"]);
  await expect(omni.chat({ ...request, max_tokens: 4096 })).rejects.toThrow("limits");
  expect(f.sent).toHaveLength(3);
});

test("#2552 recheck scoped access after relay admission, even when the old URL stays healthy", async () => {
  const f = fixture(), omni = new OmniRoute();
  const relay = await startModelRelay({ omni, allowedDGXmodels: { "dgx/coding": "coding" }, admitRequest: async () => {
    rmSync(f.first.keyFile);
    return { allowed: true };
  } });
  clean.push(relay.close);
  const response = await fetch(relay.url + "/chat/completions", { method: "POST", headers: { authorization: "Bearer " + relay.token },
    body: JSON.stringify({ ...request, model: "dgx/coding" }) });
  expect(response.ok).toBe(false);
  expect(f.sent).toEqual([]);
  expect(await response.text()).not.toContain("canary");
  await expect(omni.chat(request)).rejects.toThrow();
  expect(JSON.stringify(omni.managedStatus())).not.toContain(f.home);
});

test("#2552 only the current adopted checksum, ordered targets and matching inventory authorize a call", async () => {
  const f = fixture(), omni = new OmniRoute();
  const receipt = f.publish();
  for (const changed of [
    { ...receipt, kind: "observation" },
    { ...receipt, decision_checksum: digest("another") },
    { ...receipt, checks: receipt.checks.filter(c => c.type !== "combo-first") },
    { ...receipt, checks: receipt.checks.map(c => c.type === "combo-targets" ? { ...c, actual: ["gpu-b", "gpu-a"] } : c) },
  ]) {
    f.write(join(f.home, "adoption.json"), { schema: "dot.ai.adoptions/v1", receipts: [{ ...changed, id: digest(changed) }] });
    await expect(omni.chat(request)).rejects.toThrow();
  }
  expect(f.attempted).toEqual([]);
  f.publish();
  f.inventory(["blue", "gpu-a"]);
  await expect(omni.chat(request)).rejects.toThrow();
  expect(f.sent).toEqual([]);
  f.inventory(["blue", "gpu-a", "gpu-b"]);
  f.publish();
  await omni.chat(request);
  expect(f.sent).toHaveLength(1);
  chmodSync(f.policy, 0o666);
  await expect(omni.chat(request)).rejects.toThrow();
  chmodSync(f.policy, 0o600);
  rmSync(f.dot);
  await expect(omni.chat(request)).rejects.toThrow();
  expect(f.sent).toHaveLength(1);
});

test("#2552 Pi admission success expires when the serving generation changes", async () => {
  const f = fixture(), omni = new OmniRoute();
  const relay = await startModelRelay({ omni, allowedDGXmodels: { "dgx/coding": "coding" } });
  clean.push(relay.close);
  let next = Promise.withResolvers<void>();
  const admission = createPiRouteAdmission({ now: Date.now, successMs: 60_000, retryMs: 1000, onSettled: () => next.resolve() });
  const ready = () => admission.ready([relay.routeProbe("dgx/coding")]);
  expect(ready()).toBe(false);
  await next.promise;
  expect(ready()).toBe(true);
  f.publish("east", "green");
  expect(omni.managedStatus()?.state).toBe("stale");
  next = Promise.withResolvers<void>();
  expect(ready()).toBe(false);
  await next.promise;
  expect(ready()).toBe(true);
  expect(f.sent.map(s => s.model)).toEqual(["blue", "green"]);
  expect(relay.status().serving?.routes.coding?.combo).toBe("green");
});

test("#2552 offline preview reports pinned and inherited routes in order, with no sends or edits", async () => {
  const f = fixture();
  const roots = ["one", "two"].map(id => join(f.home, id));
  for (const root of roots) {
    mkdirSync(join(root, ".agenthub"), { recursive: true });
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
    f.write(join(root, ".agenthub/config.json"), {});
  }
  const pin = join(roots[0]!, ".agenthub/config.local.json");
  f.write(pin, { omniroute: { urls: f.first.urls }, pi: { dgx_fast: "user-override" } });
  const before = readFileSync(pin, "utf8");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "doctor", "--preview-managed-routes", ...roots, "--json"], {
    cwd: roots[0], stdout: "pipe", stderr: "pipe", env: { HOME: f.home, AGENTHUB_HOME: join(f.home, "hub"),
      AMEM_HOME: join(f.home, "mem"), PATH: "/usr/bin:/bin", AGENTHUB_DOT_SERVING: f.policy, DOT_AI_GATEWAY_ENDPOINT: process.env.DOT_AI_GATEWAY_ENDPOINT },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(0);
  const { projects } = JSON.parse(out);
  expect(projects[0]).toMatchObject({ pinned: true, gateway: "east", aliases: { "dgx/fast": "explicit" }, inventory: "unchecked" });
  expect(projects[1]).toMatchObject({ source: "machine record", pinned: false,
    aliases: { "dgx/fast": "fast", "dgx/coding": "coding", local: "coding" }, routes: { fast: { combo: "blue" } } });
  for (const value of [f.home, "canary", "user-override", f.first.urls[0]!]) expect(out + err).not.toContain(value);
  expect(readFileSync(pin, "utf8")).toBe(before);
  expect(f.attempted).toEqual([]);
}, 30_000);

test("#2552 timeouts, missing evidence, stale profiles and checkout executables never authorize a send", async () => {
  const f = fixture(), omni = new OmniRoute(), program = readFileSync(f.dot);
  const file = (name: string) => join(f.home, name + ".json");
  const data = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
  const git = join(f.home, ".local/bin/.git");
  mkdirSync(git);
  await expect(omni.chat(request)).rejects.toThrow();
  rmSync(git, { recursive: true });
  writeFileSync(f.dot, "#!/bin/sh\nexec /bin/sleep 12\n");
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  writeFileSync(f.dot, program);
  rmSync(file("adoption"));
  await expect(omni.chat(request)).rejects.toThrow();
  f.publish();
  const list = data("list");
  list.decisions[0].superseded_by = "next";
  f.write(file("list"), list);
  await expect(omni.chat(request)).rejects.toThrow();
  f.publish();
  const report = data("gpu-a");
  report.profiles[0].declared.tools = false;
  f.write(file("gpu-a"), report);
  await expect(omni.chat(request)).rejects.toThrow();
  expect(f.attempted).toEqual([]);
  f.publish();
  await omni.chat(request);
  expect(f.sent).toEqual([{ gateway: "east", model: "blue" }]);
}, 10_000);

test("#2552 a daemon keeps its Pi owner and listening relay through replacement, rename and rollback", async () => {
  const f = fixture();
  const { startDaemon, DEFAULT_CONFIG: defaults } = await import("../src/hub/daemon.ts");
  const { ControlClient } = await import("../src/hub/control-client.ts");
  const cwd = join(f.home, "project"), stateDir = join(cwd, "state");
  mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
  const daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    boundedTools: { specAvailable: async () => ({ available: true }), fetchSpec: async () => { throw new Error("unexpected spec fetch"); } },
    config: { ...defaults, memory: { ...defaults.memory, enabled: false, native: false },
      inference: { ...defaults.inference, enabled: false }, snapshots: { ...defaults.snapshots, enabled: false },
      approvals: { ...defaults.approvals, notify: false }, mlx: { ...defaults.mlx, enabled: false },
      pi: { ...defaults.pi, enabled: true, cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")] } } });
  clean.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
  clean.push(() => client.close());
  const start = await client.request({ t: "start", peer: "pi", args: { mode: "headless", backend: "dgx" } });
  expect(start.ok, start.error).toBe(true);
  const owner = daemon.bus.peers.get("pi") as import("../src/adapters/pi.ts").PiPeer;
  const env = owner.tuiLaunch!.env;
  const call = async (expected: string, gateway: string, profiles: string[]) => {
    const result = await fetch(env.AGENTHUB_PI_RELAY_URL + "/chat/completions", { method: "POST",
      headers: { authorization: "Bearer " + env.AGENTHUB_PI_RELAY_TOKEN },
      body: JSON.stringify({ ...request, model: "dgx/coding", stream: true }) });
    expect(await result.text()).toContain("observed");
    expect(f.sent.at(-1)).toEqual({ gateway, model: expected });
    const { status } = await client.request({ t: "status" });
    expect(status.serving.routes.coding.targets.map((t: { profile: string }) => t.profile)).toEqual(profiles);
    expect(status.serving.observed.coding).toBe("observed");
    expect(daemon.bus.peers.get("pi") === owner).toBe(true);
  };
  await call("blue", "east", ["gpu-a", "gpu-b"]);
  f.publish("east", "blue", ["gpu-b"]);
  await call("blue", "east", ["gpu-b"]);
  f.publish("east", "blue", ["gpu-b", "gpu-a"]);
  await call("blue", "east", ["gpu-b", "gpu-a"]);
  f.publish("east", "green");
  await call("green", "east", ["gpu-a", "gpu-b"]);
  f.point(f.second);
  f.publish("west", "green");
  await call("green", "west", ["gpu-a", "gpu-b"]);
  f.point(f.first);
  f.publish();
  await call("blue", "east", ["gpu-a", "gpu-b"]);
}, 45_000);

test("#2552 the least capable fallback constrains tools, locality, streaming and output", async () => {
  const f = fixture(), omni = new OmniRoute();
  f.publish("east", "blue", undefined, { locality: "cloud", max_output_tokens: 64, tools: false, streaming: false });
  expect(await omni.onCampus()).toBe(false);
  await expect(omni.chat(request, { onCampusOnly: true })).rejects.toThrow("campus");
  await expect(omni.chat({ ...request, tools: [{ type: "function" }] })).rejects.toThrow("limits");
  await expect(omni.chat({ ...request, max_tokens: 65 })).rejects.toThrow("limits");
  await expect(omni.managed!.prepare("coding", { ...request, stream: true })).rejects.toThrow("limits");
  expect((await omni.managed!.prepare("coding", request)).maxTokens).toBe(64);
  expect(f.sent).toEqual([]);
});

test("#2552 a silent inventory change expires after five seconds and a revoked combo stays blocked", async () => {
  const f = fixture(), omni = new OmniRoute();
  await omni.chat(request);
  f.inventory(["green", "gpu-a", "gpu-b"]);
  await Bun.sleep(5100);
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  expect(omni.managedStatus()?.state).toBe("mismatched");
  expect(f.sent).toHaveLength(1);
  f.publish("east", "green");
  await omni.chat(request);
  expect(f.sent.at(-1)?.model).toBe("green");
}, 20_000);

test("#2552 the default offline preview describes aliases and leaves inventory unchecked", async () => {
  const f = fixture(), cwd = join(f.home, "preview");
  mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  f.write(join(cwd, ".agenthub/config.json"), {});
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "doctor", "--preview-managed-routes", "."], {
    cwd, stdout: "pipe", stderr: "pipe", env: { HOME: f.home, AGENTHUB_HOME: join(f.home, "hub"), AMEM_HOME: join(f.home, "mem"),
      PATH: "/usr/bin:/bin", AGENTHUB_DOT_SERVING: f.policy, DOT_AI_GATEWAY_ENDPOINT: process.env.DOT_AI_GATEWAY_ENDPOINT },
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, err).toBe(0);
  expect(out).toContain("dgx/fast -> fast");
  expect(out).toContain("inventory unchecked");
  expect(out).toContain("coding -> blue (gpu-a, gpu-b)");
  expect(out + err).not.toContain(f.home);
  expect(f.attempted).toEqual([]);
}, 30_000);

test("#2552 a cask link chain binds the checked executable and detects a retarget", async () => {
  const f = fixture(), omni = new OmniRoute();
  const bin = join(f.home, "brew/bin"), link = join(bin, "dot");
  mkdirSync(bin, { recursive: true });
  chmodSync(bin, 0o775);
  const program = readFileSync(f.dot, "utf8");
  function install(version: string) {
    const dir = join(f.home, "brew/Caskroom/dotfiles", version);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const target = join(dir, "dot");
    writeFileSync(target, program.replace('cd "$HOME"', 'cd "$HOME"\necho "$0" >> executed'), { mode: 0o755 });
    symlinkSync(target, link + ".new");
    renameSync(link + ".new", link);
    return target;
  }
  const first = install("one");
  rmSync(f.dot);
  symlinkSync(link, f.dot);
  await omni.chat(request);
  const generation = omni.managedStatus()!.generation;
  const second = install("two");
  await omni.chat(request);
  expect(omni.managedStatus()!.generation).toBeGreaterThan(generation);
  expect([...new Set(readFileSync(join(f.home, "executed"), "utf8").trim().split("\n"))]).toEqual([first, second]);
  const attempted = f.attempted.length;
  const unsafe = install("unsafe");
  chmodSync(unsafe, 0o775);
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  chmodSync(unsafe, 0o755);
  chmodSync(join(unsafe, ".."), 0o775);
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  install("project");
  mkdirSync(join(f.home, "brew/Caskroom/dotfiles/project/.git"));
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  expect(f.attempted).toHaveLength(attempted);
  expect(readFileSync(join(f.home, "executed"), "utf8")).not.toContain("unsafe");
});

test("#2552 linking a grant or scoped key never confers command-link privileges", async () => {
  const f = fixture(), omni = new OmniRoute();
  for (const file of [f.policy, f.first.keyFile]) {
    renameSync(file, file + ".real");
    symlinkSync(file + ".real", file);
    await expect(omni.chat(request)).rejects.toThrow("managed gateway");
    renameSync(file + ".real", file);
  }
  expect(f.attempted).toEqual([]);
});

test("#2552 unrelated inventory additions and reordering preserve an admitted tool loop", async () => {
  const f = fixture(), omni = new OmniRoute();
  const ids = ["blue", "green", "gpu-a", "gpu-b", "pinned", "coding", "fast", "extra"];
  await omni.withGeneration(async () => {
    await omni.chat(request);
    const generation = omni.managedStatus()!.generation;
    for (const change of [ids, [...ids].reverse()]) {
      f.inventory(change);
      await Bun.sleep(5200);
      await omni.chat(request);
      expect(omni.managedStatus()!.generation).toBe(generation);
    }
  });
  expect(f.sent.map(s => s.model)).toEqual(["blue", "blue", "blue"]);
}, 30_000);

test("#2552 withdrawing a directly used ID fences that turn and its cached probe only", async () => {
  const f = fixture(), omni = new OmniRoute();
  const relay = await startModelRelay({ omni, allowedDGXmodels: { "dgx/coding": "pinned" } });
  clean.push(relay.close);
  const probe = relay.routeProbe("dgx/coding");
  await omni.withGeneration(async () => {
    await omni.chat({ ...request, model: "pinned" });
    const generation = probe.generation?.()!;
    expect(generation).toBeDefined();
    f.inventory(["blue", "gpu-a", "gpu-b"]);
    await Bun.sleep(5200);
    await expect(omni.chat(request)).rejects.toThrow("managed gateway");
    await expect(omni.chat({ ...request, model: "pinned" })).rejects.toThrow("managed gateway");
    expect(probe.generation!()).toBeUndefined();
    expect(omni.managedStatus()!.generation).toBe(generation);
  });
  await omni.chat(request);
  expect(f.sent.map(s => s.model)).toEqual(["pinned", "blue"]);
}, 20_000);

test("#2552 a slow admission revalidates and joins an in-progress refresh before attaching a key", async () => {
  const f = fixture(), omni = new OmniRoute();
  const inventory = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let admitted = 0;
  const relay = await startModelRelay({ omni, allowedDGXmodels: { "dgx/coding": "coding" }, admitRequest: async () => {
    await Bun.sleep(5200);
    if (++admitted === 2) {
      f.pauseInventory(release.promise, inventory.resolve);
      void omni.base();
      await inventory.promise;
      setTimeout(release.resolve, 50);
    }
    return { allowed: true };
  } });
  clean.push(relay.close);
  try {
    for (let i = 0; i < 2; i++) {
      const response = await fetch(relay.url + "/chat/completions", { method: "POST",
        headers: { authorization: "Bearer " + relay.token }, body: JSON.stringify({ ...request, model: "dgx/coding" }) });
      const result = await response.text();
      expect(response.status, result).toBe(200);
    }
  } finally { release.resolve(); }
  expect(f.sent.map(s => s.model)).toEqual(["blue", "blue"]);
  expect(f.attempted).toHaveLength(5);
}, 30_000);

test("#2552 slow admission cannot send a withdrawn direct model even if both roles remain valid", async () => {
  const f = fixture(), omni = new OmniRoute();
  const relay = await startModelRelay({ omni, allowedDGXmodels: { "dgx/coding": "pinned" }, admitRequest: async () => {
    f.inventory(["blue", "gpu-a", "gpu-b"]);
    await Bun.sleep(5200);
    return { allowed: true };
  } });
  clean.push(relay.close);
  const response = await fetch(relay.url + "/chat/completions", { method: "POST", headers: { authorization: "Bearer " + relay.token },
    body: JSON.stringify({ ...request, model: "dgx/coding" }) });
  expect(response.status).toBe(502);
  await response.text();
  expect(f.sent).toEqual([]);
  expect(f.attempted).toEqual(["east", "east"]);
}, 20_000);

test("#2552 an undeclared fallback locality cannot authorize a campus-only request", async () => {
  const f = fixture(), omni = new OmniRoute();
  f.publish("east", "blue", undefined, { locality: undefined });
  expect(await omni.onCampus()).toBe(false);
  await expect(omni.chat(request, { onCampusOnly: true })).rejects.toThrow("campus");
  expect(f.sent).toEqual([]);
  await omni.chat(request);
  expect(f.sent).toHaveLength(1);
});

test("#2552 key replacement stops the old turn and a transient inventory failure can recover", async () => {
  const f = fixture(), omni = new OmniRoute();
  await omni.withGeneration(async () => {
    await omni.chat(request);
    writeFileSync(f.first.keyFile + ".next", "replaced-canary", { mode: 0o600 });
    renameSync(f.first.keyFile + ".next", f.first.keyFile);
    await expect(omni.chat(request)).rejects.toThrow("managed gateway");
    expect(f.attempted).toHaveLength(2);
  });
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  expect(f.sent).toHaveLength(1);
  writeFileSync(f.first.keyFile, "east-canary");
  f.inventory([]);
  await expect(omni.chat(request)).rejects.toThrow("managed gateway");
  f.inventory(["blue", "gpu-a", "gpu-b"]);
  await Bun.sleep(1100);
  await omni.chat(request);
  expect(f.sent.map(s => s.gateway)).toEqual(["east", "east"]);
  expect(JSON.stringify(omni.managedStatus())).not.toContain("canary");
}, 15_000);

// Reference digests from dot v2.104.0 aieval.CanonicalJSON and Decimal.MarshalJSON,
// independent of the JSON.stringify fixture. 100 ties with 1e2. 1000 shortens to 1e3.
for (const [values, checksum] of [
  [[0.125], "sha256:0e6cf1e660e0844be779ac4baad81a1fafb7d868d551f5b881db45555d75c199"],
  [[0.125, 1e-5, 100, 1000, 0.00012345, 1.2345678901234567, 5e-324, 0],
    "sha256:38168a540699d80b189a05444bc0da01f932106699910468e220e3dafd36ee88"],
] as const) test(`#2552 dot decimal observations match the adopted profile (${values.length} values)`, async () => {
  const metrics = ["latency_seconds", "first_output_seconds", "wall_seconds", "output_tokens_per_second"];
  const observations = values.map((value, i) => ({ metric: metrics[i % metrics.length]!, state: "simulated", value }));
  const f = fixture({ observations, checksum }), omni = new OmniRoute();
  expect((await omni.chat(request)).message.content).toBe("ok");
  observations[0]!.value = 100;
  f.publish();
  await expect(omni.chat(request)).rejects.toThrow();
  expect(f.sent).toHaveLength(1);
});

for (const [metric, value] of [
  ["memory_available_bytes", 1.5], ["tested_context_tokens", 1.5], ["tested_context_tokens", 2 ** 53],
  ["latency_seconds", -0.125], ["unknown", 0.125],
] as const) test(`#2552 dot decimal support still rejects ${metric} = ${value}`, async () => {
  const f = fixture({ observations: [{ metric, state: "simulated", value }] });
  await expect(new OmniRoute().chat(request)).rejects.toThrow();
  expect(f.attempted).toEqual([]);
});

test("#2552 failed initial managed discovery backs off until an independent refresh succeeds", async () => {
  const f = fixture(), omni = new OmniRoute();
  const inference = new Inference(DEFAULT_INFERENCE, { omni, fixedModel: () => "fast", log: () => {} });
  f.write(join(f.home, "list.json"), {});
  expect(await inference.complete("fixture", "first", 10)).toBeUndefined();
  const reads = () => readFileSync(join(f.home, "reads"), "utf8");
  const before = reads();
  expect(before).toContain("decisions list");
  f.publish(); // New stamp clears the route reader's shorter retry delay.
  expect(await inference.complete("fixture", "second", 10)).toBeUndefined();
  expect(reads()).toBe(before);
  expect(await inference.complete("fixture", "person", 10, { interactive: true })).toBe("ok");
  expect(await inference.complete("fixture", "third", 10)).toBe("ok");
});
