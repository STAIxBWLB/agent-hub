import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";
import { removeGatewayPin } from "../src/cli/gateway-pin.ts";
import { OmniRoute } from "../src/omniroute/client.ts";

let home: string, endpoint: string;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  home = realPath(mkdtempSync(join(tmpdir(), "hub-gateway-")));
  endpoint = join(home, ".local/share/dotfiles/ai/gateway/endpoint.json");
  mkdirSync(dirname(endpoint), { recursive: true, mode: 0o700 });
  for (const [key, value] of Object.entries({ HOME: home, AGENTHUB_HOME: join(home, "hub"), OMNIROUTE_API_KEY: "fixture",
    AGENTHUB_OMNIROUTE_URL: undefined, DOT_AI_GATEWAY_ENDPOINT: undefined })) {
    const previous = process.env[key];
    cleanup.push(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  rmSync(home, { recursive: true, force: true });
});
function gateway() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: [] }) });
  cleanup.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/v1`;
}
function publish(urls: string[], file = endpoint) {
  writeFileSync(file + ".new", JSON.stringify({ schema: "dot.ai.gateway.endpoint/v1", gateway: "local", urls,
    updated_at: "2026-12-21T00:00:00Z", extra: true }), { mode: 0o600 });
  renameSync(file + ".new", file);
}
test("machine gateway order refreshes on the next resolution and explicit pins win", async () => {
  const first = gateway(), second = gateway(), lines: string[] = [];
  publish([first, second]);
  const client = new OmniRoute(undefined, line => lines.push(line));
  expect(await client.base(), JSON.stringify(client.gatewayStatus())).toBe(first);
  publish([second, first]);
  expect(await client.base()).toBe(second);
  expect(lines.join(" ")).toContain("machine record");
  const pinned = new OmniRoute({ urls: [first], access_hosts: [] }, line => lines.push(line));
  expect(await pinned.base()).toBe(first);
  expect(lines.at(-1)).toContain("project");
  process.env.AGENTHUB_OMNIROUTE_URL = second;
  expect(await pinned.base()).toBe(second);
  expect(lines.at(-1)).toContain("env");
});

test("read failures reuse only a trusted record, once per outage; trust failures revoke it", async () => {
  const url = gateway(), logs: string[] = [];
  const client = new OmniRoute(undefined, s => logs.push(s));
  publish([url]);
  expect(await client.base()).toBe(url);
  rmSync(endpoint);
  expect(await client.base()).toBe(url);
  expect(await new OmniRoute(undefined, s => logs.push(s)).base()).toBe(url);
  expect(logs.filter(s => s.includes("last good"))).toHaveLength(1);
  publish([url]);
  chmodSync(endpoint, 0o666);
  expect(await client.base()).toBeUndefined();
  expect(client.gatewayStatus().warning).toContain("writable");
  rmSync(endpoint);
  expect(await client.base()).toBeUndefined();
});

test("unsafe records fail closed without exposing their payload", async () => {
  const client = new OmniRoute(), url = gateway();
  const bad = ["ftp://example.invalid/v1", "http://127.0.0.1/v2", "http://abc:PRIVATE@example.invalid/v1", url + "?PRIVATE"];
  for (const other of bad) {
    publish([url, other]);
    expect(client.gatewayStatus().warning).toContain("/v1");
    expect(client.gatewayStatus().warning).not.toContain("PRIVATE");
    expect(await client.base()).toBeUndefined();
  }
  writeFileSync(endpoint, "{");
  expect(client.gatewayStatus().warning).toContain("JSON");
  writeFileSync(endpoint, "{}");
  expect(client.gatewayStatus().warning).toContain("schema");
  const other = join(home, "other");
  publish([url], other);
  rmSync(endpoint);
  symlinkSync(other, endpoint);
  expect(client.gatewayStatus().warning).toContain("symlink");
  process.env.DOT_AI_GATEWAY_ENDPOINT = other;
  expect(await client.base()).toBe(url);
  mkdirSync(join(home, ".git"));
  expect(client.gatewayStatus().warning).toContain("project tree");
  expect(await client.base()).toBeUndefined();
});

function project(name: string, text: string) {
  const root = join(home, name), dir = join(root, ".agenthub");
  mkdirSync(dir, { recursive: true });
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
  writeFileSync(join(dir, "config.json"), "{}");
  writeFileSync(join(dir, "config.local.json"), text);
  return root;
}

async function doctor(root: string, args: string[], peer = false, delegated = false) {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "pi", "dot"]) {
    writeFileSync(join(bin, name), '#!/bin/sh\necho "fixture 1.0"\n', { mode: 0o755 });
  }
  const cli = join(import.meta.dir, "../src/cli/main.ts"), wrapper = join(home, "doctor.ts");
  writeFileSync(wrapper, `const original = fetch; globalThis.fetch = (input, init) => new URL(String(input)).hostname === "127.0.0.1" ? original(input, init) : Promise.resolve(new Response("unavailable", {status:503})); await import(${JSON.stringify(cli)});`);
  const child = Bun.spawn([process.execPath, wrapper, ...(delegated ? ["--live-test"] : []), "doctor", ...args], { cwd: root, stdout: "pipe", stderr: "pipe",
    env: { HOME: home, AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem"), PATH: bin + ":" + process.env.PATH,
      ...(peer ? { AGENTHUB_PEER_ID: "codex" } : {}) } });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

test("doctor explains the active source and the person removes only pins across projects", async () => {
  const url = gateway();
  publish([gateway()]);
  const raw = `{ "omniroute": { "urls" : ["${url}"], "access_hosts" : [] }, "x": 1.00 }\n`;
  const a = project("alpha project", raw), b = project("beta", raw);
  const file = (root: string) => join(root, ".agenthub/config.local.json");
  const status = await doctor(a, ["--json"]);
  const rows = JSON.parse(status.out) as { name: string; detail: string }[];
  expect(rows.find(r => r.name === "omniroute")?.detail).toContain("source: project");
  expect(rows.find(r => r.name === "machine gateway")?.detail).toContain(`ahub doctor --remove-gateway-pin '${a}'`);
  const args = ["--remove-gateway-pin", a, b];
  expect((await doctor(a, args, true)).code).not.toBe(0);
  expect(readFileSync(file(a), "utf8")).toBe(raw);
  const removed = await doctor(a, args);
  expect(removed.code, removed.err).toBe(0);
  for (const root of [a, b]) {
    expect(readFileSync(file(root), "utf8")).toBe(raw.replace(`"urls" : ["${url}"],`, ""));
    const backups = readdirSync(dirname(file(root))).filter(name => name.startsWith("config.local.json.bak-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dirname(file(root)), backups[0]!), "utf8")).toBe(raw);
  }
  const follow = await doctor(a, ["--json"]);
  expect(follow.out).toContain("source: machine record");
  chmodSync(endpoint, 0o620);
  expect((await doctor(a, ["--json"])).out).toContain("group- or world-writable");
}, 20000);

test("a late probe cannot restore an old gateway after a switch", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const slow = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    started.resolve();
    await release.promise;
    return Response.json({ data: [] });
  } });
  cleanup.push(() => slow.stop(true));
  const old = `http://127.0.0.1:${slow.port}/v1`, next = gateway(), logs: string[] = [];
  publish([old]);
  const client = new OmniRoute(undefined, line => logs.push(line));
  const pending = client.base();
  try {
    await started.promise;
    publish([next]);
    expect(await client.base()).toBe(next);
  } finally { release.resolve(); }
  expect(await pending).toBe(old);
  expect(await client.base()).toBe(next);
  expect(logs.join(" ")).not.toContain(new URL(old).host);
});

test("a registered project without a checkout marker cannot supply a machine endpoint", () => {
  const root = join(home, "registered");
  mkdirSync(root);
  const registry = new Registry();
  try { registry.register(root); } finally { registry.close(); }
  const file = join(root, "endpoint.json");
  publish([gateway()], file);
  process.env.DOT_AI_GATEWAY_ENDPOINT = file;
  expect(new OmniRoute().gatewayStatus().warning).toContain("project tree");
});

test("pin removal handles last and only keys and refuses ambiguous input before backup", () => {
  for (const prefix of ["", '"access_hosts": [ ], ']) {
    const root = project(prefix ? "last" : "only", `{"omniroute":{${prefix}"urls":[]}}`);
    expect(removeGatewayPin(root)).toBeDefined();
    expect(readFileSync(join(root, ".agenthub/config.local.json"), "utf8")).toBe(
      prefix ? '{"omniroute":{"access_hosts": [ ]}}' : '{"omniroute":{}}');
    expect(removeGatewayPin(root)).toBeUndefined();
  }
  const raw = '{"omniroute":{"urls":[],"urls":[]}}', root = project("duplicate", raw);
  expect(() => removeGatewayPin(root)).toThrow("duplicate");
  expect(readFileSync(join(root, ".agenthub/config.local.json"), "utf8")).toBe(raw);
  expect(readdirSync(join(root, ".agenthub")).some(name => name.includes(".bak-"))).toBe(false);
});

test("live-test delegation cannot remove project pins or create backups", async () => {
  const raw = '{"omniroute":{"urls":[]}}', root = project("delegated", raw);
  const result = await doctor(root, ["--remove-gateway-pin", root], true, true);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("live-test cannot write");
  expect(readFileSync(join(root, ".agenthub/config.local.json"), "utf8")).toBe(raw);
  expect(readdirSync(join(root, ".agenthub")).some(name => name.includes(".bak-"))).toBe(false);
});

test("test preload isolates unpinned clients from inherited and default machine endpoints", async () => {
  const url = gateway(), override = join(home, "inherited.json");
  publish([url]);
  publish([url], override);
  const script = join(home, "probe.ts");
  writeFileSync(script, `import { OmniRoute } from ${JSON.stringify(join(import.meta.dir, "../src/omniroute/client.ts"))};
console.log(new OmniRoute().gatewayStatus().source);`);
  for (const inherited of [{}, { DOT_AI_GATEWAY_ENDPOINT: override }, { AGENTHUB_OMNIROUTE_URL: url }]) {
    const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "hub-home.ts"), script], {
      cwd: home, stdout: "pipe", stderr: "pipe", env: { HOME: home, AGENTHUB_HOME: join(home, "hub"), ...inherited },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, err).toBe(0);
    expect(out.trim()).toBe("none");
  }
});
