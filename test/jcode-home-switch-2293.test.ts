import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureJcodeMcp } from "../src/cli/jcode-mcp.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { idFor } from "../src/hub/project-id.ts";
import { hubJcodeHomePath } from "../src/adapters/definitions/native-cli-jcode-home.ts";
import { jcodeHomeGuidance } from "../src/adapters/definitions/jcode-provision.ts";
import { JcodePeer } from "../src/adapters/jcode.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function until(ready: () => boolean, detail?: () => unknown) {
  const end = Date.now() + 8000;
  while (!ready() && Date.now() < end) await Bun.sleep(20);
  expect(ready(), JSON.stringify(detail?.())).toBe(true);
}

async function fixture(options: { loggedIn?: boolean; fail?: boolean; busy?: boolean; tui?: boolean; ordinary?: boolean; staged?: boolean; offRoster?: boolean } = {}) {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-home-switch-")));
  const cwd = join(dir, "project"), stateDir = join(cwd, ".agenthub/state"), own = join(dir, "personal"), hub = join(dir, "hub");
  const saved = { JCODE_HOME: process.env.JCODE_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  cleanups.push(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.JCODE_HOME = own; process.env.AGENTHUB_HOME = hub;
  mkdirSync(stateDir, { recursive: true }); mkdirSync(own);
  expect(hubGitSync(["init", "-q"], { cwd }).status).toBe(0);
  const target = hubJcodeHomePath(hub, idFor(cwd)), record = join(dir, "record"), login = join(dir, "logged-in"), turn = join(dir, "turn");
  const local = join(cwd, ".agenthub/config.local.json");
  writeFileSync(local, JSON.stringify({ roster: { jcode: true } }));
  writeFileSync(join(own, "mcp.json"), "{}");
  writeFileSync(join(own, "auth.json"), "CANARY-PERSONAL");
  const fail = join(dir, "fail");
  if (options.fail || options.ordinary) writeFileSync(fail, "");
  if (options.loggedIn) writeFileSync(login, "");
  configureJcodeMcp(cwd, stateDir, join(import.meta.dir, "../plugins/agent-hub/server.js"));
  if (options.staged) {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, ".ahub-first-launch"), "unset");
    writeFileSync(local, JSON.stringify({ roster: { jcode: true }, jcode_home: target }));
  }
  const wrapper = join(dir, "probe.ts");
  writeFileSync(wrapper, `
    import { existsSync } from "node:fs";
    if (process.argv.includes("auth")) {
      console.log(JSON.stringify({ providers: existsSync(${JSON.stringify(login)}) ?
        [{id:"claude",status:"available",credential_source:"jcode-managed file",health:"CANARY-HEALTH"}] : [] }));
      process.exit(0);
    }
    if (process.argv.includes("acp") && existsSync(${JSON.stringify(fail)}) && (process.env.JCODE_HOME === ${JSON.stringify(target)} || ${!!options.ordinary})) process.exit(2);
    await import(${JSON.stringify(join(import.meta.dir, "fakes/jcode-agent.ts"))});
  `);
  const daemon = await startDaemon({ cwd, stateDir, configWatch: false, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, jcode_cmd: [process.execPath, wrapper, "--record", record, ...(options.busy ? ["--steer-file", turn] : []), ...(options.tui ? ["--save-native-session"] : [])],
      jcode_home: options.staged ? target : own, batch_ms: 0, roster: { jcode: !options.offRoster }, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } });
  cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" });
  cleanups.push(() => client.close());
  const send = (text: string) => daemon.bus.publish(newEnvelope("user", text, { to: ["jcode"] }));
  const rows = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const selected = () => JSON.parse(readFileSync(local, "utf8")).jcode_home;
  const start = () => client.request({ t: "start", peer: "jcode", args: { mode: "headless", model: "fixture-alt", providerProfile: "fixture-profile" } }, 10000);
  const launch = () => (daemon.bus.peers.get("jcode") as JcodePeer).recoveryMetadata().launch;
  const setup = () => client.request({ t: "jcode_home_init" }, 10000);
  const status = async () => (await client.request({ t: "status" })).status;
  if (options.loggedIn && !options.offRoster) await until(() => selected() === target);
  else await setup();
  const trace = () => [daemon.bus.stateOf("jcode"), daemon.bus.queued("jcode"), rows().map(r => [r.kind,r.method,r.home === target])];
  return { cwd, launch, trace, fail, daemon, client, rows, own, target, selected, start, setup, status, send, turn, login, stateDir };
}

test("#2293 startup switches after separate login, no private data in status or log", async () => {
  const f = await fixture({ loggedIn: true });
  expect(f.selected()).toBe(f.target);
  expect((await f.start()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.target]);
  expect(JSON.stringify(await f.status())).not.toContain("CANARY");
  expect(readFileSync(join(f.stateDir, "hub.log"), "utf8")).not.toContain("CANARY");
  expect(readFileSync(join(f.own, "auth.json"), "utf8")).toBe("CANARY-PERSONAL");
});

test("#2293 the idle switch waits for a turn and delivers work queued during stop once", async () => {
  const f = await fixture({ busy: true });
  expect((await f.status()).jcodeHomeReason).toBe("login needed");
  expect((await f.start()).ok).toBe(true);
  const owner = f.daemon.bus.peers.get("jcode")!;
  f.send("active turn"); await until(() => existsSync(f.turn + ".busy"));
  writeFileSync(f.login, ""); await f.setup();
  expect((await f.status()).jcodeHomeReason).toBe("waiting for idle");
  expect(f.rows().some(r => r.kind === "term")).toBe(false);
  const stop = owner.stop.bind(owner);
  let queued = false;
  owner.stop = async reason => {
    if (!queued) { queued = true; f.send("held across restart"); }
    await stop(reason);
  };
  writeFileSync(f.turn, "");
  const prompts = () => f.rows().filter(r => r.method === "session/prompt" && JSON.stringify(r.params).includes("held across restart"));
  await until(() => prompts().length > 0 && f.daemon.bus.stateOf("jcode") === "idle", f.trace);
  expect(prompts().map(r => r.home)).toEqual([f.target]);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own, f.target]);
});

test("#2293 a served TUI waits for the next independent launch", async () => {
  const f = await fixture({ tui: true });
  expect((await f.start()).ok).toBe(true);
  f.send("save session"); await until(() => existsSync(join(f.own, "sessions/jcode-s1.json")) && f.daemon.bus.stateOf("jcode") === "idle");
  expect((await f.client.request({ t: "native_tui_launch", peer: "jcode" })).ok).toBe(true);
  writeFileSync(f.login, ""); await f.setup();
  expect((await f.status()).jcodeHomeReason).toBe("terminal attached");
  expect(f.rows().some(r => r.kind === "term")).toBe(false);
  expect((await f.client.request({ t: "peer_stop", peer: "jcode" })).ok).toBe(true);
  expect((await f.start()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own, f.target]);
});

test("#2293 a failed first launch restores the unset key and starts the previous home", async () => {
  const f = await fixture({ loggedIn: true, fail: true });
  expect(f.selected()).toBe(f.target);
  expect((await f.start()).ok).toBe(true);
  expect(f.selected()).toBeUndefined();
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.target, f.own]);
  expect((await f.status()).jcodeHomeReason).toBe("start failed");
  expect(f.daemon.bus.stateOf("jcode")).toBe("idle");
  rmSync(f.fail);
  await f.setup();
  expect(f.selected()).toBe(f.target);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.target, f.own, f.target]);
  expect((await f.status()).jcodeHomeReason).toBeUndefined();
});

for (const switching of [false, true]) for (const late of [true, false]) test(`#2293 ${switching ? "working peer stop" : "failed target"} retains the owner and queue until exit is confirmed (late=${late})`, async () => {
  const f = await fixture({ loggedIn: !switching, fail: !switching });
  if (switching) expect((await f.start()).ok).toBe(true);
  // Only withhold the fixture's stop acknowledgement. Always settle the actual child before cleanup.
  const original = JcodePeer.prototype.stop;
  let attempts = 0, confirmed = false, failed: JcodePeer | undefined;
  JcodePeer.prototype.stop = async function(reason) {
    await original.call(this, reason);
    if (!confirmed && (!failed || failed === this)) {
      attempts++;
      failed = this;
      throw new Error("fixture has no exit proof");
    }
  };
  try {
    if (switching) {
      writeFileSync(f.login, "");
      await f.setup();
    } else expect((await f.start()).ok).toBe(false);
    expect(failed).toBeDefined();
    expect(f.daemon.bus.peers.get("jcode")).toBe(failed);
    const guidance = jcodeHomeGuidance(f.cwd, (await f.status()).jcodeHomeReason);
    expect(guidance).toContain("stopped because process exit is unconfirmed");
    expect(guidance).toContain(`cd '${f.cwd}' && ahub jcode --mode headless`);
    expect((await f.client.request({ t: "start", peer: "jcode", args: { mode: "headless" } })).ok).toBe(false);
    expect((await f.client.request({ t: "native_tui_launch", peer: "jcode" })).ok).toBe(false);
    expect((await f.status()).jcodeHomeReason).toBe("waiting for exit");
    expect(f.send("delayed delivery")).toEqual(["jcode"]);
    expect(f.daemon.bus.queued("jcode")).toBe(1);
    expect((await f.start()).ok).toBe(false);
    expect(f.selected()).toBe(f.target);
    expect(f.rows().filter(r => r.kind === "serve")).toHaveLength(1);
    const initial = attempts;
    await until(() => attempts > initial);
    expect(f.rows().filter(r => r.kind === "serve")).toHaveLength(1);
    expect(f.daemon.bus.queued("jcode")).toBe(1);
    if (late) {
      confirmed = true;
      await until(() => f.rows().some(r => r.method === "session/prompt" && JSON.stringify(r.params).includes("delayed delivery")), f.trace);
      expect(f.launch()).toMatchObject({ model: "fixture-alt", providerProfile: "fixture-profile" });
      expect(f.selected()).toBeUndefined();
      expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([switching ? f.own : f.target, f.own]);
      expect(f.rows().filter(r => r.method === "session/prompt" && JSON.stringify(r.params).includes("delayed delivery")).map(r => r.home)).toEqual([f.own]);
    }
  } finally { JcodePeer.prototype.stop = original; }
});

test("#2293 ordinary failed owned start does not try a second home", async () => {
  const f = await fixture({ ordinary: true });
  expect((await f.start()).ok).toBe(false);
  expect(f.selected()).toBeUndefined();
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own]);
});

test("#2293 an offline init marker cannot authorize a first start after the separate login disappears", async () => {
  const f = await fixture({ staged: true });
  expect((await f.start()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own]);
  expect(f.selected()).toBeUndefined();
  expect((await f.status()).jcodeHomeReason).toBe("login needed");
});

test("#2293 automatic idle switch keeps the launch model and profile without resuming the old session", async () => {
  const f = await fixture();
  expect((await f.start()).ok).toBe(true);
  writeFileSync(f.login, "");
  expect((await f.setup()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own, f.target]);
  expect(f.launch()).toMatchObject({ model: "fixture-alt", providerProfile: "fixture-profile" });
  expect(f.rows().some(r => r.method === "session/load")).toBe(false);
});

test("#2293 live init prepares an installed off-roster home without starting a peer", async () => {
  const f = await fixture({ offRoster: true });
  expect(await f.setup()).toMatchObject({ ok: true, reason: "login needed" });
  expect(existsSync(join(f.target, "mcp.json"))).toBe(true);
  expect(f.selected()).toBeUndefined();
  writeFileSync(f.login, "");
  expect((await f.setup()).ok).toBe(true);
  expect(f.selected()).toBe(f.target);
  expect(f.rows().some(r => r.kind === "serve")).toBe(false);
});

test("#2293 an ordinary start clears its retained failure after confirmed exit and successful retry", async () => {
  const f = await fixture({ ordinary: true });
  const stop = JcodePeer.prototype.stop;
  JcodePeer.prototype.stop = async function(reason) {
    await stop.call(this, reason);
    throw new Error("fixture withholds exit proof");
  };
  try {
    expect((await f.start()).ok).toBe(false);
    expect((await f.status()).jcodeHomeReason).toBe("waiting for exit");
  } finally { JcodePeer.prototype.stop = stop; }
  await until(() => JSON.parse(readFileSync(join(f.stateDir, "status.json"), "utf8")).jcodeHomeReason === "start failed");
  rmSync(f.fail);
  expect((await f.start()).ok).toBe(true);
  expect((await f.status()).jcodeHomeReason).toBeUndefined();
  expect(f.selected()).toBeUndefined();
});
