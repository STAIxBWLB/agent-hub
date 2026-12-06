import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRouting } from "../src/hub/routing.ts";
import { GatewayInventoryError, OmniRoute } from "../src/omniroute/client.ts";
import { startFakeModelServer } from "./fakes/model-server.ts";

const cleanup: (() => unknown)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  delete process.env.OMNIROUTE_API_KEY;
  delete process.env.AGENTHUB_OMNIROUTE_URL;
});
const secretFile = (value: string) => {
  const file = join(mkdtempSync(join(tmpdir(), "agenthub-")), "secret");
  writeFileSync(file, `${value}\n`);
  return file;
};

test("the first healthy candidate wins; key comes from the file; provider header and no reasoning come back", async () => {
  const down = startFakeModelServer({ healthy: false });
  const up = startFakeModelServer({ key: "sk-file-key" });
  cleanup.push(down.stop, up.stop);
  const lines: string[] = [];
  const client = new OmniRoute({ urls: [down.url, up.url], api_key_file: secretFile("sk-file-key"), access_hosts: [] }, (l) => lines.push(l));

  const res = await client.chat({ model: "m", messages: [{ role: "user", content: "hi" }] });
  expect(res.message).toEqual({ role: "assistant", content: "echo: hi" });
  expect(res.provider).toBe("vllm");
  expect(down.requests).toHaveLength(0);
  expect(lines.join("\n")).not.toContain("sk-file-key");
});

test("preference order wins even when the preferred candidate answers last; an Access-style 403 is not healthy", async () => {
  const slowPreferred = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => (new URL(req.url).pathname === "/v1/models" ? (await Bun.sleep(300), Response.json({ data: [] })) : Response.json({ choices: [{ message: { role: "assistant", content: "from preferred" } }] })) });
  const fastFallback = startFakeModelServer();
  const forbidden = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("access denied", { status: 403 }) });
  cleanup.push(() => slowPreferred.stop(true), fastFallback.stop, () => forbidden.stop(true));
  process.env.OMNIROUTE_API_KEY = "k";
  const preferred = `http://127.0.0.1:${slowPreferred.port}/v1`;
  expect(await new OmniRoute({ urls: [preferred, fastFallback.url], access_hosts: [] }).base()).toBe(preferred);
  expect(await new OmniRoute({ urls: [`http://127.0.0.1:${forbidden.port}/v1`, fastFallback.url], access_hosts: [] }).base()).toBe(fastFallback.url);
  expect(await new OmniRoute({ urls: [`http://127.0.0.1:${forbidden.port}/v1`], access_hosts: [] }).base()).toBeUndefined();
});

test("env key beats the file; a wrong key fails without echoing it; no key is an error before any request", async () => {
  const up = startFakeModelServer({ key: "sk-env" });
  cleanup.push(up.stop);
  const client = new OmniRoute({ urls: [up.url], api_key_file: secretFile("sk-wrong"), access_hosts: [] });
  await expect(client.chat({ model: "m", messages: [] })).rejects.toThrow(/HTTP 401/);
  await client.chat({ model: "m", messages: [] }).catch((e: Error) => expect(e.message).not.toContain("sk-wrong"));
  process.env.OMNIROUTE_API_KEY = "sk-env";
  expect((await client.chat({ model: "m", messages: [{ role: "user", content: "x" }] })).message.content).toBe("echo: x");

  delete process.env.OMNIROUTE_API_KEY;
  await expect(new OmniRoute({ urls: [up.url], access_hosts: [] }).chat({ model: "m", messages: [] })).rejects.toThrow(/no OmniRoute API key/);
});

test("Cloudflare Access headers go only to listed hosts", async () => {
  const up = startFakeModelServer();
  cleanup.push(up.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  const files = { cf_client_id_file: secretFile("cf-id"), cf_client_secret_file: secretFile("cf-secret") };
  await new OmniRoute({ urls: [up.url], access_hosts: ["127.0.0.1"], ...files }).chat({ model: "m", messages: [] });
  await new OmniRoute({ urls: [up.url], access_hosts: ["gateway.example.edu"], ...files }).chat({ model: "m", messages: [] });
  expect(up.requests[0]!.headers["cf-access-client-id"]).toBe("cf-id");
  expect(up.requests[0]!.headers["cf-access-client-secret"]).toBe("cf-secret");
  expect(up.requests[1]!.headers["cf-access-client-id"]).toBeUndefined();
});

test("a pinned campus chat refuses an unconfirmed route", async () => {
  await expect(new OmniRoute().pinCampusChat("qwen27b/qwen3.8-27b")).rejects.toThrow("campus gateway unavailable (no healthy endpoint); run ahub doctor");
});

test("a pinned campus chat reports an Access route without sending a generation request", async () => {
  const gateway = startFakeModelServer();
  cleanup.push(gateway.stop);
  process.env.OMNIROUTE_API_KEY = "fixture";
  const client = new OmniRoute({ urls: [gateway.url], access_hosts: [new URL(gateway.url).hostname] });
  await expect(client.pinCampusChat("qwen27b/qwen3.8-27b"))
    .rejects.toThrow("campus gateway unavailable (Access endpoint selected); run ahub doctor on campus");
  expect(gateway.requests).toHaveLength(0);
});

test("a pinned campus chat reports the response model without selecting another route", async () => {
  const fallback = startFakeModelServer();
  const requested: string[] = [];
  const source = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method === "GET") return Response.json({ data: [] });
      requested.push((await req.json() as { model: string }).model);
      return Response.json({ model: "different/model", choices: [{ message: { content: "fixture answer" } }] });
    },
  });
  cleanup.push(fallback.stop, () => source.stop(true));
  process.env.OMNIROUTE_API_KEY = "fixture";
  const client = new OmniRoute({ urls: [`http://127.0.0.1:${source.port}/v1`, fallback.url], access_hosts: [] });
  const chat = await client.pinCampusChat("qwen27b/qwen3.8-27b");
  expect(await chat({ messages: [] }, new AbortController().signal))
    .toMatchObject({ servedModel: "different/model", servedModelExact: true });
  expect(requested).toEqual(["qwen27b/qwen3.8-27b"]);
  expect(fallback.requests).toHaveLength(0);
});

test("a pinned campus chat rejects a redirect without sending a request to its target", async () => {
  const target = startFakeModelServer();
  const source = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: req => req.method === "GET"
      ? Response.json({ data: [] })
      : Response.redirect(`${target.url}/chat/completions`, 307),
  });
  cleanup.push(target.stop, () => source.stop(true));
  process.env.OMNIROUTE_API_KEY = "fixture";
  const client = new OmniRoute({ urls: [`http://127.0.0.1:${source.port}/v1`], access_hosts: [] });
  const chat = await client.pinCampusChat("qwen27b/qwen3.8-27b");
  await expect(chat({ messages: [] }, new AbortController().signal)).rejects.toThrow();
  expect(target.requests).toHaveLength(0);
});

test("direct calls send gateway auth", async () => {
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new URL(req.url).pathname.endsWith("/models")
    ? Response.json({ data: [{ id: "coding" }] })
    : Response.json({ model: "vllm/x", choices: [{ message: { role: "assistant", content: `auth=${req.headers.get("authorization")}` } }] }) });
  cleanup.push(() => gateway.stop(true));
  process.env.OMNIROUTE_API_KEY = "fixture-key";
  const res = await new OmniRoute({ urls: [`http://127.0.0.1:${gateway.port}/v1`], access_hosts: [] }).chat({ model: "coding", messages: [] });
  expect(res.message.content).toBe("auth=Bearer fixture-key");
  expect(res.servedModel).toBe("vllm/x");
});

test("provider usage and served-model provenance are normalized without filling missing counters", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new URL(req.url).pathname.endsWith("/models") ? Response.json({ data: [] }) : Response.json({ model: "vendor/served-7b", usage: { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } }, choices: [{ message: { role: "assistant", content: "ok" } }] }, { headers: { "x-omniroute-provider": "vllm" } }) });
  cleanup.push(() => server.stop(true));
  process.env.OMNIROUTE_API_KEY = "k";
  const result = await new OmniRoute({ urls: [`http://127.0.0.1:${server.port}/v1`], access_hosts: [] }).chat({ model: "coding", messages: [] });
  expect(result).toMatchObject({ servedModel: "vendor/served-7b", provider: "vllm", usage: { inputTokens: 12, outputTokens: 5, cacheReadTokens: 3 } });
  expect(result.usage).not.toHaveProperty("cacheWriteTokens");
});

for (const [name, raw, served, exact] of [
  ["exact", "qwen27b/qwen3.8-27b", "qwen27b/qwen3.8-27b", true],
  ["trimmed", " qwen27b/qwen3.8-27b ", "qwen27b/qwen3.8-27b", undefined],
  ["missing", undefined, undefined, undefined],
] as const) test(`served-model exact provenance is positive only for an unchanged raw identity: ${name}`, async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new URL(req.url).pathname.endsWith("/models")
    ? Response.json({ data: [] })
    : Response.json({ ...(raw === undefined ? {} : { model: raw }), choices: [{ message: { role: "assistant", content: "fixture answer" } }] }) });
  cleanup.push(() => server.stop(true)); process.env.OMNIROUTE_API_KEY = "fixture-key";
  const result = await new OmniRoute({ urls: [`http://127.0.0.1:${server.port}/v1`], access_hosts: [] }).chat({ model: "qwen27b/qwen3.8-27b", messages: [] });
  expect(result.servedModel).toBe(served);
  expect(result.servedModelExact).toBe(exact);
});

test("routing.toml: shipped default loads; a project file wins; a file without fixed_model is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-"));
  const routing = loadRouting(dir);
  expect(routing.local).toEqual({ route: "hub/stage", fixed_model: "coding" });
  expect(routing.hub_routes?.["hub/stage"]?.type).toBe("stage");

  Bun.spawnSync(["mkdir", "-p", join(dir, ".agenthub")]);
  writeFileSync(join(dir, ".agenthub", "routing.toml"), '[local]\nfixed_model = "mine"\n');
  expect(loadRouting(dir).local.fixed_model).toBe("mine");
  writeFileSync(join(dir, ".agenthub", "routing.toml"), '[local]\nroute = "sy/x"\n');
  expect(() => loadRouting(dir)).toThrow(/fixed_model is required/);
});

test("on campus is a positive finding: an unreachable gateway is not on campus, an Access host is off campus", async () => {
  const up = startFakeModelServer();
  cleanup.push(up.stop);
  process.env.OMNIROUTE_API_KEY = "k";
  expect(await new OmniRoute({ urls: [up.url], access_hosts: [] }).onCampus()).toBe(true);
  expect(await new OmniRoute({ urls: [up.url], access_hosts: ["127.0.0.1"] }).onCampus()).toBe(false);
  const dead = new OmniRoute({ urls: ["http://127.0.0.1:9/v1"], access_hosts: [] });
  expect(await dead.onCampus()).toBe(false);
  expect(await dead.offCampus()).toBe(false); // which is why PII decisions must not use !offCampus()
  expect(dead.isAccessHost("not a url")).toBe(true);
});

test("#1995 login redirects and non-JSON probe responses cannot select a gateway", async () => {
  const healthy = startFakeModelServer();
  let followed = 0;
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/redirect/models") return Response.redirect(new URL("/login", url).href, 302);
    if (url.pathname === "/login") followed++;
    return new Response("<title>fixture login body</title>", { headers: { "content-type": "text/html" } });
  } });
  cleanup.push(healthy.stop, () => gateway.stop(true));
  process.env.OMNIROUTE_API_KEY = "fixture";
  const address = `http://127.0.0.1:${gateway.port}`;
  const invalid = [`${address}/redirect`, `${address}/html`];
  expect(await new OmniRoute({ urls: [...invalid, healthy.url], access_hosts: [] }).base()).toBe(healthy.url);
  const access = new OmniRoute({ urls: [invalid[0]!], access_hosts: ["127.0.0.1"] });
  expect(await access.base()).toBeUndefined();
  expect(await access.onCampus()).toBe(false);
  expect(await access.offCampus()).toBe(false);
  await expect(access.models()).rejects.toBeInstanceOf(GatewayInventoryError);
  await expect(access.models()).rejects.toThrow("gateway answered with a login redirect");
  expect(followed).toBe(0);
});

test("#1995 an unauthenticated /models 401 keeps the missing-key diagnostic", async () => {
  delete process.env.OMNIROUTE_API_KEY;
  let chats = 0;
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/v1/models") {
      return new Response("fixture auth body", { status: 401 });
    }
    chats++;
    return new Response(null, { status: 500 });
  } });
  cleanup.push(() => gateway.stop(true));
  const client = new OmniRoute({ urls: [`http://127.0.0.1:${gateway.port}/v1`], access_hosts: [] });
  expect(await client.base()).toBeUndefined();
  const diagnostic = "no OmniRoute API key (set OMNIROUTE_API_KEY or omniroute.api_key_file)";
  await expect(client.chat({ model: "m", messages: [] })).rejects.toThrow(diagnostic);
  await expect(client.models()).rejects.toThrow(diagnostic);
  expect(chats).toBe(0);
});

for (const status of [401, 403]) test(`#1995 Access HTTP ${status} with a token pair points to the token settings`, async () => {
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.headers.get("cf-access-client-id") !== "fixture-id" || req.headers.get("cf-access-client-secret") !== "fixture-secret") {
      return new Response(null, { status: 500 });
    }
    return new Response("fixture denial body", { status });
  } });
  cleanup.push(() => gateway.stop(true));
  process.env.OMNIROUTE_API_KEY = "fixture-key";
  const client = new OmniRoute({
    urls: [`http://127.0.0.1:${gateway.port}/v1`],
    access_hosts: ["127.0.0.1"],
    cf_client_id_file: secretFile("fixture-id"),
    cf_client_secret_file: secretFile("fixture-secret"),
  });
  expect(await client.base()).toBeUndefined();
  const detail = client.probeFailure()?.message ?? "";
  expect(detail).toContain(`HTTP ${status}; Access service token may have been rejected`);
  expect(detail).toContain("recheck omniroute.cf_client_id_file and omniroute.cf_client_secret_file in .agenthub/config.local.json");
  expect(detail).not.toContain("fixture denial body");
  expect(detail).not.toContain("fixture-secret");
});

for (const status of [401, 403]) test(`#1995 gateway HTTP ${status} with an API key points to the key settings`, async () => {
  const gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.headers.get("authorization") !== "Bearer fixture-key") return new Response(null, { status: 500 });
    return new Response("fixture denial body", { status });
  } });
  cleanup.push(() => gateway.stop(true));
  process.env.OMNIROUTE_API_KEY = "fixture-key";
  const client = new OmniRoute({ urls: [`http://127.0.0.1:${gateway.port}/v1`], access_hosts: [] });
  expect(await client.base()).toBeUndefined();
  expect(client.probeFailure()?.message).toBe(
    `model inventory failed: HTTP ${status}; recheck the OmniRoute API key in OMNIROUTE_API_KEY or omniroute.api_key_file`,
  );
});
