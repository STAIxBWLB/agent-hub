import { afterEach, expect, test } from "bun:test";
import { symlinkSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureJcodeMcp } from "../src/cli/jcode-mcp.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { DEFAULT_CONFIG as fileDefaults } from "../src/hub/config.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { idFor } from "../src/hub/project-id.ts";
import { hubJcodeHomePath } from "../src/adapters/definitions/native-cli-jcode-home.ts";
import { checkJcodeLogin, jcodeHomeGuidance } from "../src/adapters/definitions/jcode-provision.ts";
import { JcodePeer } from "../src/adapters/jcode.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

async function until(ready: () => boolean, detail?: () => unknown) {
  const end = Date.now() + 8000;
  while (!ready() && Date.now() < end) await Bun.sleep(20);
  expect(ready(), JSON.stringify(detail?.())).toBe(true);
}

async function fixture(options: { loggedIn?: boolean; fail?: boolean; busy?: boolean; tui?: boolean; ordinary?: boolean; staged?: boolean; offRoster?: boolean; files?: boolean; optOut?: boolean; relative?: boolean } = {}) {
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
    if (options.files) writeFileSync(join(target, "mcp.json"), "{}");
    writeFileSync(join(target, ".ahub-first-launch"), "unset");
    writeFileSync(local, JSON.stringify({ roster: { jcode: true }, jcode_home: target }));
  }
  const wrapper = join(cwd, "probe.ts");
  writeFileSync(wrapper, `
    import { existsSync, writeFileSync } from "node:fs";
    const pause = ${JSON.stringify(turn + ".pause")};
    if (process.argv.includes("version") && existsSync(pause)) {
      writeFileSync(pause + ".started", "");
      while (existsSync(pause)) await Bun.sleep(20);
    }
    if (process.argv.includes("version") && existsSync(${JSON.stringify(turn + ".untrusted")})) {
      console.log(JSON.stringify({ semver: "99.0.0" }));
      process.exit(0);
    }
    if (process.argv.includes("serve")) writeFileSync(${JSON.stringify(record + ".provider")}, process.argv[process.argv.indexOf("-p") + 1]);
    if (process.argv.includes("auth")) {
      console.log(JSON.stringify({ providers: existsSync(${JSON.stringify(login)}) ?
        [{id:"claude",status:"available",credential_source:"jcode-managed file",health:"CANARY-HEALTH"}] : [] }));
      process.exit(0);
    }
    if (process.argv.includes("acp") && existsSync(${JSON.stringify(fail)}) && (process.env.JCODE_HOME === ${JSON.stringify(target)} || ${!!options.ordinary})) process.exit(2);
    await import(${JSON.stringify(join(import.meta.dir, "fakes/jcode-agent.ts"))});
  `);
  const jcode_cmd = [process.execPath, options.relative ? "./probe.ts" : wrapper, "-p", "claude", "--record", record, ...(options.busy ? ["--steer-file", turn] : []), ...(options.tui ? ["--save-native-session"] : [])];
  const roster = { jcode: !options.offRoster }, jcode_home = options.staged ? target : own;
  if (options.files) {
    // The CLI normally has JCODE_HOME set before config.ts loads its defaults.
    const prior = fileDefaults.jcode_home;
    cleanups.push(() => { fileDefaults.jcode_home = prior; });
    fileDefaults.jcode_home = own;
    writeFileSync(local, JSON.stringify({ jcode_cmd, roster, jcode_home, ...(options.optOut && { jcode_home_auto: false }) }));
    writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ batch_ms: 0, memory: { enabled: false, native: false }, inference: { enabled: false }, mlx: { enabled: false }, pi: { enabled: false, auto_start: false } }));
    writeFileSync(join(cwd, ".agenthub/routing.toml"), readFileSync(join(import.meta.dir, "../templates/routing.toml"), "utf8").replace(/^pi_backend = "mlx"$/gm, 'pi_backend = "dgx"'));
  }
  const daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    ...(!options.files && { configWatch: false, config: { ...DEFAULT_CONFIG, jcode_cmd, jcode_home, batch_ms: 0, roster, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }) });
  cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" });
  cleanups.push(() => client.close());
  const send = (text: string) => daemon.bus.publish(newEnvelope("user", text, { to: ["jcode"] }));
  const rows = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const selected = () => JSON.parse(readFileSync(local, "utf8")).jcode_home;
  const start = (providerProfile?: string) => client.request({ t: "start", peer: "jcode", args: { mode: "headless", model: "fixture-alt", providerProfile } }, 10000);
  const launch = () => (daemon.bus.peers.get("jcode") as JcodePeer).recoveryMetadata().launch;
  const setup = () => client.request({ t: "jcode_home_init" }, 10000);
  const status = async () => (await client.request({ t: "status" })).status;
  if (options.loggedIn && !options.offRoster) await until(() => selected() === target);
  else if (!options.staged || !options.offRoster) await setup();
  const trace = () => [daemon.bus.stateOf("jcode"), daemon.bus.queued("jcode"), rows().map(r => [r.kind,r.method,r.home === target])];
  return { provider: () => readFileSync(record + ".provider", "utf8"), cwd, local, launch, trace, fail, daemon, client, rows, own, target, selected, start, setup, status, send, turn, login, stateDir };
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
  expect(jcodeHomeGuidance(f.cwd, (await f.status()).jcodeHomeReason)).toContain(`jcode login && cd '${f.cwd}' && ahub init`);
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

test("#2293 pending TUI start keeps the owner through the first saved session", async () => {
  const f = await fixture({ tui: true });
  expect((await f.client.request({ t: "start", peer: "jcode", args: { mode: "tui" } }, 10000)).ok).toBe(true);
  writeFileSync(f.login, "");
  await f.setup(); // setup can finish before the first native_tui_launch poll
  expect((await f.status()).jcodeHomeReason).toBe("waiting for idle");
  const request = { t: "native_tui_launch", peer: "jcode" } as const;
  const first = await f.client.request(request);
  expect(first.state).toBe("waiting");
  f.send("save session");
  await until(() => existsSync(join(f.own, "sessions/jcode-s1.json")) && f.daemon.bus.stateOf("jcode") === "idle");
  const ready = await f.client.request({ ...request, binding: first.binding });
  expect(ready.state).toBe("ready");
  expect(ready.binding).toEqual(first.binding);
  expect(f.rows().some(r => r.kind === "term")).toBe(false);
});

test("#2293 pending TUI polls protect an existing owner until the last waiting console closes", async () => {
  const f = await fixture();
  expect((await f.start()).ok).toBe(true);
  const clients = await Promise.all([1, 2].map(() => ControlClient.connect(f.stateDir, { role: "console" })));
  for (const client of clients) {
    cleanups.push(() => client.close());
    expect((await client.request({ t: "native_tui_launch", peer: "jcode" })).state).toBe("waiting");
  }
  clients[0]!.close();
  writeFileSync(f.login, "");
  await f.setup();
  expect((await f.status()).jcodeHomeReason).toBe("waiting for idle");
  expect(f.rows().some(r => r.kind === "term")).toBe(false);
  clients[1]!.close();
  await until(() => f.rows().some(r => r.kind === "serve" && r.home === f.target), f.trace);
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
    expect(guidance).toContain("ordinary failed start");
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
      expect(f.launch()).toMatchObject({ model: "fixture-alt" });
      expect(f.provider()).toBe("claude");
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

test("#2293 automatic idle switch keeps the launch model and provider without resuming the old session", async () => {
  const f = await fixture();
  expect((await f.start()).ok).toBe(true);
  writeFileSync(f.login, "");
  expect((await f.setup()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own, f.target]);
  expect(f.launch()).toMatchObject({ model: "fixture-alt" });
  expect(f.provider()).toBe("claude");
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
    expect(jcodeHomeGuidance(f.cwd, (await f.status()).jcodeHomeReason)).toContain("ordinary failed start leaves Jcode stopped");
    expect((await f.status()).jcodeHomeReason).toBe("waiting for exit");
  } finally { JcodePeer.prototype.stop = stop; }
  await until(() => JSON.parse(readFileSync(join(f.stateDir, "status.json"), "utf8")).jcodeHomeReason === "start failed");
  rmSync(f.fail);
  expect((await f.start()).ok).toBe(true);
  expect((await f.status()).jcodeHomeReason).toBeUndefined();
  expect(f.selected()).toBeUndefined();
});

test("#2293 reload keeps the staged home while a separate command edit remains guarded", async () => {
  const f = await fixture({ files: true, loggedIn: true });
  const local = JSON.parse(readFileSync(f.local, "utf8"));
  writeFileSync(f.local, JSON.stringify({ ...local, jcode_cmd: ["unapproved"] }));
  const retained = () => JSON.parse(readFileSync(join(f.stateDir, "status.json"), "utf8")).retainedConfig ?? [];
  await until(() => retained().some((row: { key: string }) => row.key === "jcode_cmd"), retained);
  expect(retained()).toEqual([expect.objectContaining({ key: "jcode_cmd" })]);
  const reload = await f.client.request({ t: "settings_reload" });
  expect(reload.confirmation?.keys).toEqual(["jcode_cmd"]);
  expect((await f.start()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.target]);
});

for (const mode of ["expired", "failed", "ready"] as const) {
  test("#2293 offline init before roster add checks the first launch: " + mode, async () => {
    const f = await fixture({ files: true, staged: true, offRoster: true, loggedIn: mode !== "expired", fail: mode === "failed" });
    expect(await f.client.request({ t: "settings_set", key: "roster.jcode", value: true })).toMatchObject({ ok: true });
    const started = await f.start(); expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(existsSync(join(f.target, ".ahub-first-launch"))).toBe(false);
    expect(f.selected()).toBe(mode === "ready" ? f.target : undefined);
    expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual(mode === "failed" ? [f.target, f.own] : [mode === "ready" ? f.target : f.own]);
    const reload = await f.client.request({ t: "settings_reload" });
    expect(reload.confirmation?.keys ?? []).toEqual([]);
    expect((await f.status()).retainedConfig ?? []).toEqual([]);
  });
}

test("#2293 setup names the failing config without exposing its contents", async () => {
  const f = await fixture();
  writeFileSync(join(f.target, "config.toml"), "[CANARY-invalid");
  await f.setup();
  const guidance = jcodeHomeGuidance(f.cwd, (await f.status()).jcodeHomeReason);
  expect(guidance).toContain("config.toml");
  expect(guidance).toContain("ahub init");
  expect(guidance).not.toContain("CANARY");
});

for (const cause of ["version", "project MCP", "login"] as const) {
  test("#2293 idle preflight keeps the working owner after a change to " + cause, async () => {
    const f = await fixture({ busy: true });
    expect((await f.start()).ok).toBe(true);
    const owner = f.daemon.bus.peers.get("jcode");
    f.send("busy during setup");
    await until(() => existsSync(f.turn + ".busy"));
    writeFileSync(f.login, "");
    await f.setup();
    expect((await f.status()).jcodeHomeReason).toBe("waiting for idle");
    const mcp = join(f.cwd, ".jcode/mcp.json"), original = readFileSync(mcp);
    if (cause === "version") writeFileSync(f.turn + ".untrusted", "");
    if (cause === "project MCP") writeFileSync(mcp, "{}");
    if (cause === "login") rmSync(f.login);
    writeFileSync(f.turn, "");
    await until(() => f.selected() === undefined || f.rows().some(r => r.kind === "term"), f.trace);
    expect(f.rows().some(r => r.kind === "term")).toBe(false);
    expect(f.selected()).toBeUndefined();
    expect(f.daemon.bus.peers.get("jcode")).toBe(owner);
    expect(f.daemon.bus.stateOf("jcode")).toBe("idle");
    expect((await f.status()).jcodeHomeReason).toContain(cause);
    writeFileSync(mcp, original);
    rmSync(f.turn + ".untrusted", { force: true });
    writeFileSync(f.login, "");
    await f.setup();
    expect(f.selected()).toBe(f.target);
    expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own, f.target]);
  });
}

test("#2293 failed rollback with an unconfirmed exit retains the recovery guidance", async () => {
  const f = await fixture({ ordinary: true });
  rmSync(f.fail);
  expect((await f.start()).ok).toBe(true);
  writeFileSync(f.fail, ""); writeFileSync(f.login, "");
  const original = JcodePeer.prototype.stop;
  JcodePeer.prototype.stop = async function(reason) {
    await original.call(this, reason);
    if (f.selected() === undefined) throw new Error("unconfirmed fixture rollback");
  };
  try {
    await f.setup();
    expect((await f.status()).jcodeHomeReason).toBe("waiting for exit");
    expect((await f.start()).ok).toBe(false);
  } finally { JcodePeer.prototype.stop = original; }
});

test("#2293 a turn arriving during the version probe defers handoff", async () => {
  const f = await fixture({ busy: true });
  expect((await f.start()).ok).toBe(true);
  writeFileSync(f.login, "");
  writeFileSync(f.turn + ".pause", "");
  const setup = f.setup();
  try {
    await until(() => existsSync(f.turn + ".pause.started"));
    f.send("during preflight");
    await until(() => existsSync(f.turn + ".busy"));
  } finally { rmSync(f.turn + ".pause", { force: true }); await setup; }
  expect((await f.status()).jcodeHomeReason).toBe("waiting for idle");
  expect(f.rows().some(r => r.kind === "term")).toBe(false);
  writeFileSync(f.turn, "");
  await until(() => f.rows().some(r => r.kind === "serve" && r.home === f.target), f.trace);
  expect(f.rows().filter(r => r.method === "session/prompt").map(r => r.home)).toEqual([f.own]);
});

test("#2293 after a served TUI stops the pending command starts it directly", async () => {
  const f = await fixture({ tui: true });
  expect((await f.start()).ok).toBe(true);
  f.send("save session");
  await until(() => existsSync(join(f.own, "sessions/jcode-s1.json")) && f.daemon.bus.stateOf("jcode") === "idle");
  expect((await f.client.request({ t: "native_tui_launch", peer: "jcode" })).ok).toBe(true);
  writeFileSync(f.login, "");
  await f.setup();
  expect((await f.client.request({ t: "peer_stop", peer: "jcode" })).ok).toBe(true);
  const guidance = jcodeHomeGuidance(f.cwd, (await f.status()).jcodeHomeReason);
  expect(guidance).toContain(`cd '${f.cwd}' && ahub jcode`);
  expect(guidance).not.toContain("ahub stop");
});

test("#2293 a caller sees the failed target's unconfirmed exit", async () => {
  const f = await fixture({ loggedIn: true, fail: true });
  const original = JcodePeer.prototype.stop;
  JcodePeer.prototype.stop = async function(reason) {
    await original.call(this, reason);
    throw new Error("fixture withholds exit proof");
  };
  try {
    const result = await f.start();
    expect(result.error).toContain("exit is unconfirmed");
    expect(result.error).toContain("ahub status");
  } finally { JcodePeer.prototype.stop = original; }
});

test("#2293 T5 login follows launch, command and saved defaults in order", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-provider-")));
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  const home = join(cwd, "separate");
  mkdirSync(home);
  writeFileSync(join(cwd, "probe.ts"), `
    import { readFileSync } from "node:fs";
    const id = readFileSync(process.env.JCODE_HOME + "/fixture-id", "utf8");
    console.log(JSON.stringify({ providers: [{ id, status: "available", credential_source: "app config file" }] }));
  `);
  const check = (id: string, saved?: string, flags: string[] = [], launch = {}) => {
    writeFileSync(join(home, "fixture-id"), id);
    writeFileSync(join(home, "config.toml"), saved ? "[provider]\ndefault_provider=" + JSON.stringify(saved) : "");
    return checkJcodeLogin({ ...DEFAULT_CONFIG, jcode_cmd: [process.execPath, "./probe.ts", ...flags] }, home, cwd, launch);
  };
  for (const [name, id] of [["claude-oauth", "claude"], ["anthropic", "claude"], ["claude-api", "anthropic-api"],
    ["openai-oauth", "openai"], ["ai302", "302ai"], ["hugging-face", "huggingface"], ["moonshot-ai", "moonshotai"], ["together-ai", "togetherai"]] as const) {
    expect(await check(id, name), name).toBe("ready");
    expect(await check("kimi", name), name).toBe("login needed");
    expect(await check(id, "private-profile", ["-p", name]), name).toBe("ready");
  }
  for (const flags of [["-p", "claude"], ["-pclaude"], ["-p=claude"], ["--provider", "claude"], ["--provider=claude"]]) {
    expect(await check("claude", "private-profile", flags)).toBe("ready");
    expect(await check("anthropic-api", "private-profile", flags)).toBe("login needed");
    expect(await check("openai", "private-profile", flags)).toBe("login needed");
    expect(await check("openai", "private-profile", flags, { provider: "openai" })).toBe("ready");
  }
  expect(await check("anthropic-api", "claude", ["-p", "claude-api"])).toBe("ready");
  expect(await check("anthropic-api", "claude-oauth")).toBe("login needed");
  expect(await check("kimi")).toBe("ready");
  expect(await check("kimi", "auto")).toBe("ready");
  expect(await check("kimi", "claude", ["-p", "auto"])).toBe("ready");
  for (const flags of [[], ["--provider-profile", "claude"], ["--provider-profile=claude"], ["--provider", "unknown"]])
    expect(await check("claude", "private-profile", flags)).toBe("provider not supported for automatic switching");
});

for (const staged of [false, true]) test("#2293 T5 a custom launch profile keeps the old home, staged=" + staged, async () => {
  const f = await fixture({ loggedIn: staged });
  writeFileSync(join(f.own, "config.toml"), '[providers.fixture-profile]\nmodel="CANARY-CUSTOM"');
  expect((await f.start("fixture-profile")).ok).toBe(true);
  if (!staged) { writeFileSync(f.login, ""); await f.setup(); }
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own]);
  expect(f.launch()).toMatchObject({ providerProfile: "fixture-profile" });
  expect(f.selected()).toBeUndefined();
  const reason = (await f.status()).jcodeHomeReason;
  expect(reason).toBe("provider not supported for automatic switching");
  const guidance = jcodeHomeGuidance(f.cwd, reason);
  expect(guidance).not.toContain("jcode login");
  expect(guidance).toContain("jcode_cmd");
  expect(guidance).toContain("jcode_home");
  expect(JSON.stringify(await f.status())).not.toContain("CANARY-CUSTOM");
});

test("#2293 T5 a project-relative wrapper overrides a saved profile in setup and at idle", async () => {
  const f = await fixture({ relative: true });
  expect((await f.start()).ok).toBe(true);
  writeFileSync(join(f.target, "config.toml"), '[provider]\ndefault_provider="private-profile"');
  expect(await f.setup()).toMatchObject({ reason: "login needed" });
  writeFileSync(f.login, "");
  await f.setup();
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own, f.target]);
});

test("#2293 T5 opt-out cancels a staged home on restart before launch", async () => {
  const f = await fixture({ staged: true, files: true, optOut: true });
  expect((await f.start()).ok).toBe(true);
  expect(f.selected()).toBeUndefined();
  expect(f.rows().filter(r => r.kind === "serve").map(r => r.home)).toEqual([f.own]);
});

test("#2293 T5 rollback survives a changed local selection", async () => {
  const f = await fixture({ loggedIn: true, fail: true });
  const edit = JSON.stringify({ jcode_home: join(f.cwd, "manual") });
  writeFileSync(f.local, edit);
  expect((await f.start()).ok).toBe(true);
  expect(f.rows().filter(r => r.kind === "serve").at(-1).home).toBe(f.own);
  expect(readFileSync(f.local, "utf8")).toBe(edit);
  expect((await f.status()).jcodeHomeReason).toContain("config");
});

test("#2293 T5 linked config remedy names the link and plain alternative", async () => {
  const f = await fixture();
  symlinkSync(join(f.own, "config.toml"), join(f.target, "config.toml"));
  await f.setup();
  const guidance = jcodeHomeGuidance(f.cwd, (await f.status()).jcodeHomeReason);
  expect(guidance).toContain("link");
  expect(guidance).toContain("plain config.toml");
});

test("#2293 T5 opting out during a busy turn cancels the switch without stopping the owner", async () => {
  const f = await fixture({ files: true, busy: true });
  expect((await f.start()).ok).toBe(true);
  const owner = f.daemon.bus.peers.get("jcode");
  f.send("stay here");
  await until(() => existsSync(f.turn + ".busy"));
  writeFileSync(f.login, "");
  await f.setup();
  expect(f.selected()).toBe(f.target);
  writeFileSync(f.local, JSON.stringify({ ...JSON.parse(readFileSync(f.local, "utf8")), jcode_home_auto: false }));
  const reload = await f.client.request({ t: "settings_reload" });
  if (reload.confirmation?.token) expect((await f.client.request({ t: "settings_reload", confirm: reload.confirmation.token })).ok).toBe(true);
  expect(f.selected()).toBe(f.own);
  expect(existsSync(join(f.target, ".ahub-first-launch"))).toBe(false);
  writeFileSync(f.turn, "");
  await until(() => f.daemon.bus.stateOf("jcode") === "idle", f.trace);
  expect(f.daemon.bus.peers.get("jcode")).toBe(owner);
  expect(f.rows().some(r => r.kind === "term")).toBe(false);
});
