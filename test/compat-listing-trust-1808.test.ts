import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpPeer } from "../src/adapters/acp.ts";
import { CodexPeer } from "../src/adapters/codex-appserver.ts";
import { type CompatId, trustFile, writeTrust } from "../src/adapters/compat.ts";
import { acpManifest, codexSkillsManifest, NATIVE_PINS } from "../src/adapters/native-capabilities.ts";
import { listedCapabilities, readShare, type ShareConfig } from "../src/hub/capabilities.ts";

// #1808 (owner choice A): a capability listing of an untested CLI version is shown only when this machine's person trusted that exact version for that listing id.
// Every test runs in an isolated AGENTHUB_HOME with fake agents; no native CLI, account or real home is read.
type ListingId = "kimi-capabilities" | "qwen-capabilities" | "codex-capabilities";
const UNTESTED = { kimi: "9.9.1", qwen: "9.9.2", codex: "9.9.3" } as const;
const IDS: Record<keyof typeof UNTESTED, ListingId> = { kimi: "kimi-capabilities", qwen: "qwen-capabilities", codex: "codex-capabilities" };
let home: string;
const previous = process.env.AGENTHUB_HOME;
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "listing-trust-1808-")); process.env.AGENTHUB_HOME = home; });
afterAll(() => { if (previous === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previous; rmSync(home, { recursive: true, force: true }); });
beforeEach(() => rmSync(trustFile(), { force: true }));
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f(); });
const trust = (id: CompatId, version: string) => writeTrust(id, version, false);
const revoke = (id: CompatId, version: string) => writeTrust(id, version, true);

const acpRig = async (kind: "kimi" | "qwen", version: string) => {
  const cmd = [process.execPath, join(import.meta.dir, "fakes/commands-acp.ts"), ...(kind === "qwen" ? ["--qwen"] : []), "--version", version];
  const peer = new AcpPeer(kind, { cmd, cwd: process.cwd() });
  cleanups.push(() => peer.stop()); await peer.start();
  await Bun.sleep(150);
  return peer;
};
function fakeCodex(version: string) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(req, srv) { return new URL(req.url).pathname === "/healthz" ? new Response("ok") : srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
    websocket: { message(ws, data): void {
      const msg = JSON.parse(String(data));
      const reply = (result: unknown): void => { ws.send(JSON.stringify({ id: msg.id, result })); };
      if (msg.method === "initialize") reply({ userAgent: `codex-tui/${version} (test)`, codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" });
      else if (msg.method === "thread/start") reply({ thread: { id: "th1" } });
      else if (msg.method === "skills/list") reply({ data: [{ cwd: msg.params.cwds?.[0], errors: [], skills: [{ name: "imagegen", description: "Make images.", scope: "system", enabled: true }] }] });
    } },
  });
  cleanups.push(() => server.stop(true));
  return `ws://127.0.0.1:${server.port}`;
}
const codexRig = async (version: string) => {
  const peer = new CodexPeer("codex", { proxyPort: 0, appPort: 0, upstreamUrl: fakeCodex(version), cwd: process.cwd() });
  await peer.start(); cleanups.push(() => peer.stop());
  const tui = new WebSocket(peer.proxyUrl);
  await new Promise(resolve => (tui.onopen = resolve)); cleanups.push(() => tui.close());
  tui.send(JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "fake-tui" } } }));
  tui.send(JSON.stringify({ id: 2, method: "thread/start", params: {} }));
  for (let i = 0; i < 300 && (peer.state !== "idle" || peer.version === undefined); i++) await Bun.sleep(10);
  return peer;
};
const listed = async (kind: keyof typeof UNTESTED, version: string) =>
  (kind === "codex" ? await (await codexRig(version)).capabilityManifest() : await (await acpRig(kind, version)).capabilityManifest()).capabilities.length;

for (const kind of ["kimi", "qwen", "codex"] as const) {
  const id = IDS[kind], other = Object.values(IDS).find(value => value !== id)!;
  test(`${kind}: the C0 version lists, with no trust record`, async () => {
    expect(await listed(kind, NATIVE_PINS[kind].version)).toBe(1);
  });
  test(`${kind}: an untested version lists nothing without trust and lists with exact trust`, async () => {
    expect(await listed(kind, UNTESTED[kind])).toBe(0);
    trust(id, UNTESTED[kind]);
    expect(await listed(kind, UNTESTED[kind])).toBe(1);
  });
  test(`${kind}: trust for another version, another id, a revoked record or an unreadable file lists nothing`, async () => {
    trust(id, "9.8.8");
    expect(await listed(kind, UNTESTED[kind])).toBe(0);
    rmSync(trustFile(), { force: true });
    trust(other, UNTESTED[kind]);
    expect(await listed(kind, UNTESTED[kind])).toBe(0);
    rmSync(trustFile(), { force: true });
    trust(id, UNTESTED[kind]); revoke(id, UNTESTED[kind]);
    expect(await listed(kind, UNTESTED[kind])).toBe(0);
    writeFileSync(trustFile(), "{ this is not json");
    expect(await listed(kind, UNTESTED[kind])).toBe(0);
  });
}

test("Codex 0.174.0 and 0.177.3 list enabled skills without trust, with nearby versions still refused", () => {
  const answer = { data: [{ skills: [{ name: "imagegen", description: "Image tool", enabled: true },
    { name: "disabled", description: "Disabled tool", enabled: false }] }] };
  for (const version of ["0.174.0", "0.177.3"]) {
    expect(codexSkillsManifest(version, answer, 1).capabilities.map(row => row.name)).toEqual(["imagegen"]);
  }
  for (const version of ["0.173.0", "0.174.1", "0.174.0-rc.1", "0.177.1", "0.177.4", "0.177.3-rc.1"]) {
    expect(codexSkillsManifest(version, answer, 1).capabilities).toEqual([]);
  }
});

test("a trust change is read on every call: a revoke and a later trust work on a running peer without a restart", async () => {
  const peer = await acpRig("kimi", UNTESTED.kimi);
  expect((await peer.capabilityManifest()).capabilities).toHaveLength(0);
  trust("kimi-capabilities", UNTESTED.kimi);
  expect((await peer.capabilityManifest()).capabilities).toHaveLength(1);
  revoke("kimi-capabilities", UNTESTED.kimi);
  expect((await peer.capabilityManifest()).capabilities).toHaveLength(0);
});

test("codex: a revoke between the version check and the answer gives an empty list", async () => {
  trust("codex-capabilities", UNTESTED.codex);
  const answer = { data: [{ skills: [{ name: "imagegen", description: "d", enabled: true }] }] };
  expect(codexSkillsManifest(UNTESTED.codex, answer, 1).capabilities).toHaveLength(1);
  revoke("codex-capabilities", UNTESTED.codex);
  expect(codexSkillsManifest(UNTESTED.codex, answer, 1).capabilities).toEqual([]);
});

// ---- what a trusted listing offers: an earlier share with the same digest is offered again, and nothing else ----
const update = { availableCommands: [{ name: "skill:review", description: "Review." }, { name: "skill:other", description: "Other." }] };
const shareOf = (peer: string, manifest: ReturnType<typeof acpManifest>, ids: string[], cls?: "read" | "write" | "destructive"): ShareConfig => readShare({
  [peer]: Object.fromEntries(manifest.capabilities.filter(cap => ids.includes(cap.id)).map(cap => [cap.id, { digest: cap.digest, ...(cls ? { class: cls } : {}) }])) });

test("listedCapabilities: a manifest of a trusted version offers an earlier share with the same digest again, and only that", () => {
  const probed = acpManifest(NATIVE_PINS.kimi.agent, NATIVE_PINS.kimi.version, update, 1);
  const share = shareOf("kimi", probed, ["command:skill:review"], "read");
  expect(listedCapabilities("kimi", acpManifest(NATIVE_PINS.kimi.agent, UNTESTED.kimi, update, 1), share)).toEqual([]); // no trust yet
  trust("kimi-capabilities", UNTESTED.kimi);
  const manifest = acpManifest(NATIVE_PINS.kimi.agent, UNTESTED.kimi, update, 1);
  expect(listedCapabilities("kimi", manifest, share).map(entry => [entry.id, entry.class])).toEqual([["command:skill:review", "read"]]); // shared once, offered again
  expect(listedCapabilities("kimi", manifest, shareOf("kimi", probed, ["command:skill:review"], "read")).some(entry => entry.id === "command:skill:other")).toBe(false); // unshared entry
  expect(listedCapabilities("qwen", manifest, share)).toEqual([]); // another peer's share
  expect(listedCapabilities("kimi-2", manifest, share)).toEqual([]); // an instance does not inherit
});

test("listedCapabilities: a changed digest is not offered", () => {
  const probed = acpManifest(NATIVE_PINS.kimi.agent, NATIVE_PINS.kimi.version, update, 1);
  const share = shareOf("kimi", probed, ["command:skill:review"], "read");
  trust("kimi-capabilities", UNTESTED.kimi);
  const stale: ShareConfig = { kimi: { "command:skill:review": { digest: `sha256:${"0".repeat(64)}`, class: "read" } } };
  expect(listedCapabilities("kimi", acpManifest(NATIVE_PINS.kimi.agent, UNTESTED.kimi, update, 1), stale)).toEqual([]);
  expect(Object.keys(share.kimi!)).toEqual(["command:skill:review"]);
});

test("listedCapabilities: an entry with no class in its share counts as destructive", () => {
  const probed = acpManifest(NATIVE_PINS.kimi.agent, NATIVE_PINS.kimi.version, update, 1);
  trust("kimi-capabilities", UNTESTED.kimi);
  const manifest = acpManifest(NATIVE_PINS.kimi.agent, UNTESTED.kimi, update, 1);
  const classless = shareOf("kimi", probed, ["command:skill:review"]);
  expect(listedCapabilities("kimi", manifest, classless).map(entry => entry.class)).toEqual(["destructive"]);
});

test("ahub agents trust prints the trust note before it records the trust, for the three listing ids", async () => {
  for (const id of Object.values(IDS)) {
    // The person's command refuses a shell that carries agent markers, so the child gets none of them.
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTHUB_HOME: home, HOME: home, AMEM_HOME: join(home, "mem") };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_INSTANCE_ID", "AGENTHUB_LAUNCH_ID", "AGENTHUB_OMNIROUTE_URL", "JCODE_SESSION_ID"]) delete env[marker];
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "agents", "trust", id, "9.9.9"], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(code, id).toBe(0);
    const note = out.indexOf("misclassify entries"), done = out.indexOf("trusted on this machine");
    expect(note, id).toBeGreaterThan(-1); expect(done, id).toBeGreaterThan(note);
    expect(out).toContain("digest covers neither the CLI version nor the skill content");
  }
});
