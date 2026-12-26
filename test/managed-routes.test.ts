import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { OmniRoute } from "../src/omniroute/client.ts";
import { startModelRelay } from "../src/models/relay.ts";
import { realPath } from "../src/hub/project.ts";

const clean: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (clean.length) await clean.pop()!(); });

function digest(value: unknown): string {
  const json = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  return "sha256:" + createHash("sha256").update(json).digest("hex");
}

function fixture() {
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
  let hold: Promise<void> | undefined;
  let listed = ["blue", "green", "gpu-a", "gpu-b", "pinned", "coding", "fast"];
  function start(gateway: string) {
    const keyFile = join(home, gateway + ".key");
    writeFileSync(keyFile, gateway + "-canary", { mode: 0o600 });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      attempted.push(gateway);
      if (req.headers.get("authorization") !== "Bearer " + gateway + "-canary") return new Response(null, { status: 403 });
      if (req.method === "GET") return Response.json({ data: listed.map(id => ({ id })) });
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
  const publish = (gateway = first.gateway, combo = "blue", targets = ["gpu-a", "gpu-b"]) => {
    const selections = targets.map(id => {
      const routes = [{ gateway, model: id }], variant = { devices: [id], context_tokens: 4096 };
      const profile = { id, model: "same-model", routes, variant, declared: { tools: true, streaming: true, locality: "local" } };
      write(join(home, id + ".json"), { schema: "dot.ai.models.profiles/v1", profiles: [{ ...profile, current: true }] });
      return { profile: id, profile_checksum: digest(profile), model: profile.model, routes, variant };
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
