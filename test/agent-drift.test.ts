import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentVersions, agentVersionsAsync, type AgentVersionRow } from "../src/cli/agents.ts";
import { paint } from "../src/cli/console-state.ts";
import { renderStatus, statusAttention } from "../src/cli/output.ts";
import { COMPAT, assessVersion, hubPinnedVerified, trustFile, writeTrust, type CompatId } from "../src/adapters/compat.ts";
import { PreEffectToolRefusal } from "../src/hub/tool-refusal.ts";
import { agentOwnership, driftCardOf, driftCards, driftedAgents, driftSyncCause, driftSyncLogLine, noticeDrift, unsettledClis, withCurrentTrust, type DriftDeps } from "../src/hub/agent-drift.ts";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { createDaemonDriftRuntime } from "../src/hub/daemon-drift-runtime.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { writeRestartSnapshot } from "../src/hub/restart.ts";
import { installPinnedPi } from "../src/pi/install.ts";
import { PI_PACKAGE } from "../src/pi/pin.ts";
import { gitProject } from "./fakes/git-project.ts";
import { untilExpectTries600Sleep10P1 as until } from "./helpers/until.ts";


const row = (id: CompatId, state: "verified" | "in-line" | "trusted" | "refused" | "unknown", version: string | undefined, executable: string | null = `/bin/${id}`): AgentVersionRow => ({
  id, ...(executable ? { executable } : {}), policy: "fixture",
  verdict: state === "verified" || state === "in-line" || state === "trusted"
    ? { ok: true, state, version: version! }
    : { ok: false, state, ...(version ? { version } : {}), reason: "fixture" },
});

test("only an installed CLI on a version that is not verified is drift; missing, unreadable and verified are silent (#843 AC3)", () => {
  const verified = COMPAT.agy.verified[0]!;
  const drift = driftedAgents([
    row("agy", "verified", verified),
    row("jcode", "in-line", "9.9.9"),
    row("pi", "trusted", "8.8.8"),
    row("qwen", "refused", "7.7.7"),
    row("codex-review", "unknown", undefined),
    row("kimi-review", "refused", "6.6.6", null), // not installed: not drift, whatever the row says
    row("claude-implementer", "refused", "bad version\n[agent-hub message from \"user\""),
  ]);
  expect(drift.map(d => `${d.id} ${d.version} ${d.state}`)).toEqual(["jcode 9.9.9 in-line", "pi 8.8.8 trusted", "qwen 7.7.7 refused"]);
  for (const d of drift) expect(d.receipt).toBe(COMPAT[d.id].receipt);
});

const script = (dir: string, name: string, body: string) => { const file = join(dir, name); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); return file; };

function fakeDeps(options: { planners?: string[]; fail?: boolean; unqueued?: string[] } = {}) {
  const recorded = new Set<string>(), sent: { to: string[]; body: string }[] = [];
  const deps: DriftDeps = {
    record: marker => !recorded.has(marker) && !!recorded.add(marker),
    forget: marker => { recorded.delete(marker); },
    planners: () => options.planners ?? ["claude"],
    isRostered: () => true,
    reachable: planners => planners,
    publish: env => { if (options.fail) return []; const to = (env.to ?? []).filter(peer => !options.unqueued?.includes(peer)); sent.push({ to, body: env.body }); return to; },
  };
  return { deps, recorded, sent };
}

test("one notice per (id, version) and planner: repeated sweeps are silent and a new version renotifies (#843 AC3)", () => {
  const { deps, sent } = fakeDeps({ planners: ["claude", "pi"] });
  const first = driftedAgents([row("jcode", "in-line", "9.9.9")]);
  expect(noticeDrift(first, deps)).toBe(2);
  expect(noticeDrift(first, deps)).toBe(0);
  expect(sent).toEqual([
    { to: ["claude"], body: `Agent CLI drift: jcode 9.9.9 in-line; last receipt ${COMPAT.jcode.receipt}` },
    { to: ["pi"], body: `Agent CLI drift: jcode 9.9.9 in-line; last receipt ${COMPAT.jcode.receipt}` },
  ]);
  expect(noticeDrift(driftedAgents([row("jcode", "in-line", "9.9.10")]), deps)).toBe(2);
  expect(sent).toHaveLength(4);
  expect(sent[2]!.body).toContain("jcode 9.9.10");
});

test("#2415 a rostered planner outside the bus audience waits without publishing or recording", () => {
  const unqueued = ["pi"];
  const rig = fakeDeps({ planners: ["claude", "pi"], unqueued });
  const attempts: string[] = [];
  const deps = {
    ...rig.deps,
    reachable: (planners: string[]) => planners.filter(peer => !unqueued.includes(peer)),
    record: (marker: string) => {
      attempts.push(marker);
      return rig.deps.record(marker);
    },
  };
  const drift = driftedAgents([row("jcode", "in-line", "9.9.9"), row("pi", "trusted", "8.8.8"), row("qwen", "refused", "7.7.7")]);

  expect(noticeDrift(drift, deps)).toBe(3);
  expect(noticeDrift(drift, deps)).toBe(0);
  expect(noticeDrift(drift, deps)).toBe(0);
  expect(rig.sent.map(({ to }) => to)).toEqual([["claude"], ["claude"], ["claude"]]);
  expect(attempts.some(marker => marker.endsWith("@pi"))).toBe(false);

  unqueued.length = 0;
  expect(noticeDrift(drift, deps)).toBe(3);
  expect(noticeDrift(drift, deps)).toBe(0);
  expect(rig.sent.slice(3).map(({ to }) => to)).toEqual([["pi"], ["pi"], ["pi"]]);
  expect([...rig.recorded].filter(marker => marker.endsWith("@pi"))).toEqual([
    "jcode:9.9.9@pi", "pi:8.8.8@pi", "qwen:7.7.7@pi",
  ]);
});

test("a planner that was not queued is retried alone: the queued one is never told twice (#843 AC3)", () => {
  const unqueued = ["pi"];
  const rig = fakeDeps({ planners: ["claude", "pi"], unqueued });
  const drift = driftedAgents([row("jcode", "in-line", "9.9.9")]);
  expect(noticeDrift(drift, rig.deps)).toBe(1);
  expect([...rig.recorded]).toEqual(["jcode:9.9.9@claude"]); // pi's marker was forgotten, so the next sweep tries it
  unqueued.length = 0;
  expect(noticeDrift(drift, rig.deps)).toBe(1);
  expect(rig.sent.map(entry => entry.to).filter(to => to.length)).toEqual([["claude"], ["pi"]]); // claude once, pi once, on its retry
  expect(noticeDrift(drift, rig.deps)).toBe(0);
  // A planner that joins the roster later is told once, without repeating the others.
  const late = fakeDeps({ planners: ["claude", "pi"] });
  const roster = new Set(["claude"]);
  late.deps.isRostered = peer => roster.has(peer);
  expect(noticeDrift(drift, late.deps)).toBe(1);
  roster.add("pi");
  expect(noticeDrift(drift, late.deps)).toBe(1);
  expect(late.sent.map(entry => entry.to)).toEqual([["claude"], ["pi"]]);
});

test("no planner records nothing, and a notice that could not be queued is retried by the next sweep (#843 AC3)", () => {
  const drift = driftedAgents([row("jcode", "in-line", "9.9.9")]);
  const none = fakeDeps({ planners: [] });
  expect(noticeDrift(drift, none.deps)).toBe(0);
  expect(none.recorded.size).toBe(0);
  const failing = fakeDeps({ fail: true });
  expect(noticeDrift(drift, failing.deps)).toBe(0);
  expect(failing.recorded.size).toBe(0);
});

test("the status line is one attention line per drifted id and carries ids, version, state and the receipt only (#843 AC3)", () => {
  const status = { peers: {}, agentDrift: [
    { id: "jcode", version: "9.9.9", state: "in-line", receipt: COMPAT.jcode.receipt },
    { id: "pi", version: "8.8.8", state: "trusted", receipt: COMPAT.pi.receipt },
  ] } as Parameters<typeof renderStatus>[0];
  const lines = renderStatus(status, 200).map(line => paint(line, false)).filter(line => line.includes("agent CLI drift"));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain(`jcode 9.9.9 in-line; last receipt ${COMPAT.jcode.receipt}`);
  expect(lines[1]).toContain(`pi 8.8.8 trusted; last receipt ${COMPAT.pi.receipt}`);
  expect(renderStatus({ peers: {} } as Parameters<typeof renderStatus>[0], 200).map(line => paint(line, false)).join("\n")).not.toContain("agent CLI drift");
});

test("the board remembers an announced (id, version) across a reopen and refuses a malformed marker", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-board-"));
  try {
    const first = new Board(join(dir, "hub.db"));
    expect(first.recordAgentDriftNotice("jcode:9.9.9@claude")).toBe(true);
    expect(first.recordAgentDriftNotice("jcode:9.9.9@claude")).toBe(false);
    expect(() => first.recordAgentDriftNotice("jcode:9 9@claude\n")).toThrow();
    first.close();
    const second = new Board(join(dir, "hub.db"));
    expect(second.recordAgentDriftNotice("jcode:9.9.9@claude")).toBe(false);
    second.forgetAgentDriftNotice("jcode:9.9.9@claude");
    expect(second.recordAgentDriftNotice("jcode:9.9.9@claude")).toBe(true);
    second.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("production daemon: start and daily sweeps tell the planner once per (id, version), across a restart, and status shows the drift (#843 AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-daemon-"));
  const stateDir = join(dir, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true });
  let rows: AgentVersionRow[] = [row("jcode", "in-line", "9.9.9"), row("agy", "verified", COMPAT.agy.verified[0]!), row("qwen", "refused", "7.7.7", null)];
  let probes = 0;
  const delivered: string[] = [];
  const start = (everyMs: number) => startDaemon({
    cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, roles: { claude: ["planner"] }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
    agentDrift: async () => { probes++; return rows; }, agentDriftEveryMs: everyMs,
  });
  const attach = async () => {
    const planner = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
    planner.onPush = (message) => {
      if (message.t !== "deliver") return;
      for (const env of message.envs as { body: string }[]) delivered.push(env.body);
      void (async () => {
        await planner.request({ t: "delivery_receipt", deliveryId: message.deliveryId, generation: message.generation, state: "accepted" });
        await planner.request({ t: "delivery_complete", deliveryId: message.deliveryId, generation: message.generation });
      })();
    };
    return planner;
  };
  const drift = () => delivered.filter(body => body.startsWith("Agent CLI drift:"));
  let daemon = await start(60);
  let planner = await attach();
  try {
    await until(() => drift().length === 1, "the first notice");
    await until(() => probes >= 4, "later sweeps ran");
    expect(drift()).toEqual([`Agent CLI drift: jcode 9.9.9 in-line; last receipt ${COMPAT.jcode.receipt}`]); // dedupe: qwen has no executable, agy is verified
    const status = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));
    expect(status.agentDrift).toEqual([{ id: "jcode", version: "9.9.9", state: "in-line", receipt: COMPAT.jcode.receipt }]);
    const shown = renderStatus(status, 200).map(line => paint(line, false)).filter(line => line.includes("agent CLI drift"));
    expect(shown).toHaveLength(1);
    rows = [row("jcode", "in-line", "9.9.10")];
    await until(() => drift().length === 2, "a new version is a new notice");
    expect(drift()[1]).toContain("jcode 9.9.10");
    planner.close(); await daemon.stop();
    // A restart keeps what was announced: the same two versions are not told again, a third is.
    daemon = await start(60);
    planner = await attach();
    const before = probes;
    await until(() => probes >= before + 3, "sweeps after restart");
    expect(drift()).toHaveLength(2);
    rows = [row("jcode", "in-line", "9.9.11")];
    await until(() => drift().length === 3, "a version after the restart");
  } finally {
    planner.close();
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a kept row follows the trust record: trust, revoke to the state without it, and an unreadable record trusts nothing (#2141)", () => {
  const version = "7.7.7", entry = (id: CompatId, v = version) => ({ id, version: v, at: 1 });
  const refused = driftedAgents([row("qwen", "refused", version)]), trusted = driftedAgents([row("qwen", "trusted", version)]);
  const states = (drift: typeof refused, record: Parameters<typeof withCurrentTrust>[1]) => withCurrentTrust(drift, record).map(d => d.state);
  expect(states(refused, [entry("qwen")])).toEqual(["trusted"]);
  expect(states(trusted, [entry("qwen")])).toEqual(["trusted"]);
  expect(states(trusted, [])).toEqual(["refused"]);
  expect(states(refused, [entry("pi"), entry("qwen", "7.7.8")])).toEqual(["refused"]); // another id or version is not this one
  // Revoked on the compatible line: back to in-line, not refused.
  expect(assessVersion("jcode", "1.0.99", []).state).toBe("in-line");
  expect(states(driftedAgents([row("jcode", "trusted", "1.0.99")]), [])).toEqual(["in-line"]);
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-trust-")), home = process.env.AGENTHUB_HOME;
  try {
    process.env.AGENTHUB_HOME = dir;
    writeFileSync(trustFile(), "{ not json");
    expect(withCurrentTrust(trusted).map(d => d.state)).toEqual(["refused"]);
  } finally { if (home === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = home; rmSync(dir, { recursive: true, force: true }); }
});

test("a running daemon shows a trust or a revoke in the next status without a probe, and a planner that attaches later gets one notice with the current state (#2141)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-live-trust-")), stateDir = join(dir, ".agenthub/state"), home = process.env.AGENTHUB_HOME;
  mkdirSync(stateDir, { recursive: true });
  process.env.AGENTHUB_HOME = join(dir, "hub-home");
  let probes = 0;
  const delivered: string[] = [];
  const clients: ControlClient[] = [];
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({
      cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, roles: { claude: ["planner"] }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
      agentDrift: async () => { probes++; return [row("qwen", "refused", "7.7.7")]; }, agentDriftEveryMs: 86_400_000,
    });
    const console_ = await ControlClient.connect(stateDir, { role: "console" }); clients.push(console_);
    const shown = async () => {
      const { status } = await console_.request({ t: "status" }) as { status: Parameters<typeof renderStatus>[0] };
      return { state: status.agentDrift?.map(d => d.state), attention: statusAttention(status).filter(item => item.text.startsWith("agent CLI")).map(item => item.next) };
    };
    const refused = { state: ["refused"], attention: ["ahub agents trust qwen 7.7.7"] };
    await until(() => probes === 1, "the only probe");
    expect(await shown()).toEqual(refused);
    writeTrust("qwen", "7.7.7", false);
    expect(await shown()).toEqual({ state: ["trusted"], attention: [] });
    const planner = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" }); clients.push(planner);
    planner.onPush = (message) => {
      if (message.t !== "deliver") return;
      for (const env of message.envs as { body: string }[]) if (env.body.startsWith("Agent CLI drift:")) delivered.push(env.body);
      void (async () => {
        await planner.request({ t: "delivery_receipt", deliveryId: message.deliveryId, generation: message.generation, state: "accepted" });
        await planner.request({ t: "delivery_complete", deliveryId: message.deliveryId, generation: message.generation });
      })();
    };
    await until(() => delivered.length === 1, "the later planner's notice");
    writeTrust("qwen", "7.7.7", true);
    expect(await shown()).toEqual(refused);
    await Bun.sleep(1300); // a main tick (1 s) offers again: a changed state alone is not a new notice
    expect(delivered).toEqual([`Agent CLI drift: qwen 7.7.7 trusted; last receipt ${COMPAT.qwen.receipt}`]);
    expect(probes).toBe(1);
  } finally {
    for (const client of clients) client.close();
    await daemon?.stop();
    if (home === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a daemon without the product switch never probes (#843 AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-off-"));
  const stateDir = join(dir, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true });
  const daemon = await startDaemon({ cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } }, agentDriftEveryMs: 20 });
  try {
    await Bun.sleep(120);
    expect(JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).agentDrift).toBeUndefined();
  } finally { await daemon.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("the daemon's async probe and `ahub agents` share one probe target: same rows, a missing executable is not drift (#843 AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-probe-"));
  try {
    const qwen = script(dir, "fake-qwen", "echo 7.7.7");
    const asyncRows = await agentVersionsAsync({ qwen: [qwen], agy: [join(dir, "no-such-agy")] }, 2000);
    const syncRow = agentVersions({ qwen: [qwen] }).find(r => r.id === "qwen")!;
    const asyncQwen = asyncRows.find(r => r.id === "qwen")!;
    expect(asyncQwen.executable).toBe(syncRow.executable);
    expect(asyncQwen.verdict).toEqual(syncRow.verdict);
    expect(asyncQwen.verdict).toMatchObject({ ok: false, state: "refused", version: "7.7.7" });
    expect(asyncRows.find(r => r.id === "agy")!.executable).toBeUndefined();
    expect(driftedAgents(asyncRows).map(d => d.id)).toContain("qwen");
    expect(driftedAgents(asyncRows).map(d => d.id)).not.toContain("agy");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sync and async native version probes scrub Orca variables and preserve explicit home selectors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-env-"));
  try {
    const trace = join(dir, "probe-env.jsonl"), qwen = join(dir, "fake-qwen");
    writeFileSync(qwen, `#!${process.execPath}\nconst { appendFileSync } = await import("node:fs");const env={orcaNames:Object.keys(process.env).filter(name=>name.startsWith("ORCA_")).sort(),claude:process.env.CLAUDE_CONFIG_DIR,codex:process.env.CODEX_HOME,probeFlags:{telemetry:process.env.JCODE_NO_TELEMETRY,mcp:process.env.JCODE_DISABLE_CLAUDE_MCP}};appendFileSync(process.env.AGENT_DRIFT_TEST_TRACE,JSON.stringify(env)+"\\n");console.log("7.7.7");\n`, { mode: 0o700 });
    const names = ["PATH", "ORCA_CLI_COMMAND", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_PANE", "ORCA_AGENT_HOOK_PORT", "ORCA_AGENT_HOOK_TOKEN", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENT_DRIFT_TEST_TRACE"];
    const saved = new Map(names.map(name => [name, process.env[name]]));
    Object.assign(process.env, { PATH: dir, ORCA_CLI_COMMAND: "/fake/orca", ORCA_TERMINAL_HANDLE: "term-fake", ORCA_AGENT_PANE: "pane-fake", ORCA_AGENT_HOOK_PORT: "4321", ORCA_AGENT_HOOK_TOKEN: "hook-fake", CLAUDE_CONFIG_DIR: join(dir, "claude-home"), CODEX_HOME: join(dir, "codex-home"), AGENT_DRIFT_TEST_TRACE: trace });
    try {
      expect(agentVersions({ qwen: [qwen] }).find(row => row.id === "qwen")!.verdict.version).toBe("7.7.7");
      expect((await agentVersionsAsync({ qwen: [qwen] }, 2000)).find(row => row.id === "qwen")!.verdict.version).toBe("7.7.7");
    } finally {
      for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const probes = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as { orcaNames: string[]; claude: string; codex: string; probeFlags: { telemetry: string; mcp: string } });
    expect(probes).toHaveLength(2);
    for (const env of probes) {
      expect(env.orcaNames).toEqual([]);
      expect(env.claude).toBe(join(dir, "claude-home"));
      expect(env.codex).toBe(join(dir, "codex-home"));
      expect(env.probeFlags).toEqual({ telemetry: "1", mcp: "1" });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("excessive output is cut at the cap while streaming: the probe is killed and reads unknown, never buffered whole (#843 AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-flood-"));
  try {
    // 4 MiB per second, forever: only a reader that counts as it streams and then kills the probe can finish.
    const flood = script(dir, "fake-qwen", "while :; do head -c 1048576 /dev/zero | tr '\\0' 'x'; done");
    const started = Date.now();
    const qwen = (await agentVersionsAsync({ qwen: [flood] }, 8000)).find(r => r.id === "qwen")!;
    expect(Date.now() - started).toBeLessThan(6000); // ended by the cap, not by the 8 s deadline; slack for a contended runner
    expect(qwen.verdict.state).toBe("unknown");
    expect(driftedAgents([qwen])).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a descendant that inherited stdout cannot hold the reader past the grace after the probe exits, and a hung probe ends at its deadline (#843 AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-pipe-"));
  const stray = join(dir, "stray.pid");
  try {
    // The probe prints a version and exits 0 while a background child keeps the inherited pipe open.
    const inherited = script(dir, "fake-qwen", `echo 7.7.7\n(sleep 20 & echo $! > ${stray}; wait) &\nexit 0`);
    const started = Date.now();
    const [row1] = (await agentVersionsAsync({ qwen: [inherited] }, 8000, 150)).filter(r => r.id === "qwen");
    expect(Date.now() - started).toBeLessThan(6000); // far under the 8 s deadline and the stray's 20 s sleep
    expect(row1!.verdict).toMatchObject({ state: "refused", version: "7.7.7" }); // what was read before the grace is kept
    const hung = script(dir, "fake-jcode", "sleep 20");
    const t0 = Date.now();
    const jcode = (await agentVersionsAsync({ jcode: [hung] }, 300, 100)).find(r => r.id === "jcode")!;
    expect(Date.now() - t0).toBeLessThan(6000); // its deadline is 300 ms; a reader held by the 20 s sleep would overshoot
    expect(jcode.verdict.state).toBe("unknown");
  } finally {
    try { process.kill(Number(readFileSync(stray, "utf8").trim()), "SIGKILL"); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a daemon that starts inside a controlled recovery owes the first probe and pays it when the hold ends, not a day later (#843 AC3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-recovery-"));
  const stateDir = join(dir, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true });
  writeRestartSnapshot(stateDir, { schemaVersion: 1, projectRoot: dir, projectId: "drift-recovery", sourceInstanceId: "source", operationId: "drift-op", committedAt: Date.now(),
    bus: { schemaVersion: 1, queues: {}, prefaces: {}, seen: [], attempts: {}, withdrawn: [], manualPaused: [] }, manualPaused: [], peers: [] });
  let probes = 0;
  const previous = process.env.AGENTHUB_RECOVERY_OPERATION;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  try {
    process.env.AGENTHUB_RECOVERY_OPERATION = "drift-op";
    daemon = await startDaemon({
      cwd: dir, stateDir, projectId: "drift-recovery", instanceId: "target", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, roles: { claude: ["planner"] }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
      agentDrift: async () => { probes++; return [row("jcode", "in-line", "9.9.9")]; }, agentDriftEveryMs: 86_400_000,
    });
  } finally { if (previous === undefined) delete process.env.AGENTHUB_RECOVERY_OPERATION; else process.env.AGENTHUB_RECOVERY_OPERATION = previous; }
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  try {
    await Bun.sleep(1300); // a main tick (1 s) passes while the hold stands
    expect(probes).toBe(0);
    const aborted = await console_.request({ t: "recovery", op: "abort", expectedInstanceId: "target", operationId: "drift-op" }); expect(aborted).toMatchObject({ ok: true });
    await until(() => probes === 1, "the owed probe runs once the hold has ended");
    await Bun.sleep(1300);
    expect(probes).toBe(1); // owed once, not every tick
    expect(JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).agentDrift).toHaveLength(1);
  } finally { console_.close(); await daemon.stop(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2258 changing pi.cmd clears its drift before publication and discards a superseded probe", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-pi-drift-reload-"))), stateDir = join(dir, ".agenthub/state");
  const previousHome = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = join(dir, "hub-home");
  const second = Promise.withResolvers<AgentVersionRow[]>(), third = Promise.withResolvers<AgentVersionRow[]>();
  const other = row("jcode", "in-line", "9.9.9");
  const pi = (version: string) => row("pi", "refused", version, process.execPath);
  const notices: string[] = [], clients: ControlClient[] = [];
  let probes = 0, daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    mkdirSync(stateDir, { recursive: true });
    gitProject(dir);
    writeFileSync(join(dir, ".agenthub/config.local.json"), JSON.stringify({
      roles: { claude: ["planner"] }, batch_ms: 0, memory: { enabled: false }, pi: { cmd: [process.execPath, "old.ts"] },
    }));
    daemon = await startDaemon({
      cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
      agentDrift: async () => {
        probes++;
        return probes === 1 ? [other, pi("9.9.1")] : probes === 2 ? second.promise : third.promise;
      }, agentDriftEveryMs: 86_400_000,
    });
    const editor = await ControlClient.connect(stateDir, { role: "console" }); clients.push(editor);
    const status = async () => (await editor.request({ t: "status" })).status.agentDrift;
    const saved = () => JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).agentDrift;
    const change = async (script: string) => {
      const view = await editor.request({ t: "config_edit_get" });
      const applied = await editor.request({ t: "config_edit_apply", confirm: "pi.cmd", edit: {
        file: "config.local.json", revision: view.revisions["config.local.json"],
        set: [{ path: ["pi", "cmd"], value: [process.execPath, script] }],
      } });
      expect(applied.ok === true, String(applied.error ?? "")).toBe(true);
    };
    await until(() => probes === 1, "initial sweep");
    expect(await status()).toEqual(driftedAgents([other, pi("9.9.1")]));
    // Changing only the argv tail changes the selected command too.
    await change("intermediate.ts");
    await until(() => probes === 2, "deferred second sweep");
    const afterEdit = [saved(), await status()];
    await change("current.ts");
    const planner = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" }); clients.push(planner);
    planner.onPush = message => {
      if (message.t !== "deliver") return;
      for (const env of message.envs as { body: string }[]) if (env.body.startsWith("Agent CLI drift:")) notices.push(env.body);
      void (async () => {
        await planner.request({ t: "delivery_receipt", deliveryId: message.deliveryId, generation: message.generation, state: "accepted" });
        await planner.request({ t: "delivery_complete", deliveryId: message.deliveryId, generation: message.generation });
      })();
    };
    await until(() => notices.some(body => body.includes("jcode 9.9.9")), "unaffected late planner notice");
    second.resolve([other, pi("9.9.2")]);
    await until(() => probes === 3, "one fresh sweep is still owed after discarding the in-flight result");
    const afterOldProbe = [saved(), await status()];
    third.resolve([other, pi("9.9.3")]);
    await until(() => notices.some(body => body.includes("pi 9.9.3")), "current Pi notice");
    for (const snapshot of [...afterEdit, ...afterOldProbe]) expect(snapshot).toEqual(driftedAgents([other]));
    expect(await status()).toEqual(driftedAgents([other, pi("9.9.3")]));
    expect(notices).toEqual([
      `Agent CLI drift: jcode 9.9.9 in-line; last receipt ${COMPAT.jcode.receipt}`,
      `Agent CLI drift: pi 9.9.3 refused; last receipt ${COMPAT.pi.receipt}`,
    ]);
  } finally {
    second.resolve([]); third.resolve([]);
    for (const client of clients) client.close();
    await daemon?.stop();
    if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

async function pinVerifiedPiFixture(home: string, version: string) {
  const manifest = JSON.stringify({ name: PI_PACKAGE, version, bin: { pi: "cli.js" } });
  const cli = `#!${process.execPath}\nconsole.log(${JSON.stringify(version)});\n`;
  const data = Buffer.from(await new Bun.Archive({ "package/package.json": manifest, "package/cli.js": cli }, { compress: "gzip" }).bytes());
  const integrity = "sha512-" + createHash("sha512").update(data).digest("base64");
  const tarball = "https://registry.npmjs.org/pi-drift-fixture.tgz";
  return installPinnedPi(version, {
    home,
    fetch: (async (url: string | URL | Request) =>
      String(url) === tarball
        ? new Response(new Uint8Array(data))
        : Response.json({ name: PI_PACKAGE, version, dist: { tarball, integrity } })) as typeof fetch,
    install: async (prefix: string) => {
      const pkg = join(prefix, "node_modules", PI_PACKAGE);
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(prefix, "node_modules", ".bin"));
      writeFileSync(join(pkg, "package.json"), manifest);
      writeFileSync(join(pkg, "cli.js"), cli, { mode: 0o755 });
      symlinkSync(join("..", PI_PACKAGE, "cli.js"), join(prefix, "node_modules", ".bin", "pi"));
    },
  });
}

test("#2258 a fresh mismatch from the pinned Pi remains visible until another pin supersedes it", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-pi-pin-mismatch-")));
  const home = join(dir, "hub-home"), stateDir = join(dir, ".agenthub/state"), previousHome = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  let probes = 0, daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, client: ControlClient | undefined;
  try {
    mkdirSync(stateDir, { recursive: true });
    const pin = await pinVerifiedPiFixture(home, COMPAT.pi.verified.at(-2)!);
    const mismatch = row("pi", "refused", "9.9.8", pin.command);
    daemon = await startDaemon({
      cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
      agentDrift: async () => { probes++; return [mismatch]; }, agentDriftEveryMs: 86_400_000,
    });
    client = await ControlClient.connect(stateDir, { role: "console" });
    await until(() => probes === 1, "pinned Pi mismatch");
    expect((await client.request({ t: "status" })).status.agentDrift).toEqual([
      { id: "pi", version: "9.9.8", state: "refused", receipt: COMPAT.pi.receipt },
    ]);
    await pinVerifiedPiFixture(home, COMPAT.pi.verified.at(-1)!);
    expect((await client.request({ t: "status" })).status.agentDrift).toBeUndefined();
    expect(probes).toBe(1);
  } finally {
    client?.close(); await daemon?.stop();
    if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hubPinnedVerified clears stale Pi drift without extra probes, and removing pi.cmd live re-sweeps drift", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-drift-pi-pin-"))), home = join(dir, "hub-home");
  const prevHome = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  const drift = driftedAgents([row("pi", "refused", "9.9.9"), row("jcode", "in-line", "9.9.9")]);
  expect(withCurrentTrust(drift, [], id => id === "pi").map(d => d.id)).toEqual(["jcode"]);
  expect(hubPinnedVerified("pi", { pi: {} }, home)).toBe(false);
  expect(hubPinnedVerified("qwen", { pi: {} }, home)).toBe(false);

  const projectNoCmd = join(dir, "no-cmd"), stateNoCmd = join(projectNoCmd, ".agenthub/state");
  mkdirSync(stateNoCmd, { recursive: true });
  const clients: ControlClient[] = [];
  const delivered: string[] = [];
  let probes = 0;
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({
      cwd: projectNoCmd, stateDir: stateNoCmd, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
      config: { ...DEFAULT_CONFIG, roles: { claude: ["planner"] }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
      agentDrift: async () => { probes++; return [row("pi", "refused", "9.9.9")]; }, agentDriftEveryMs: 86_400_000,
    });
    const console_ = await ControlClient.connect(stateNoCmd, { role: "console" }); clients.push(console_);
    await until(() => probes === 1, "initial drift probe");
    const beforePin = (await console_.request({ t: "status" })).status as Parameters<typeof renderStatus>[0];
    expect(beforePin.agentDrift).toEqual([{ id: "pi", version: "9.9.9", state: "refused", receipt: COMPAT.pi.receipt }]);

    await pinVerifiedPiFixture(home, COMPAT.pi.verified.at(-1)!);
    expect(hubPinnedVerified("pi", { pi: {} }, home)).toBe(true);
    expect(hubPinnedVerified("pi", { pi: { cmd: ["pi"] } }, home)).toBe(false);

    const afterPin = (await console_.request({ t: "status" })).status as Parameters<typeof renderStatus>[0];
    expect(afterPin.agentDrift).toBeUndefined();
    expect(statusAttention(afterPin).filter(item => item.text.startsWith("agent CLI"))).toEqual([]);
    expect(probes).toBe(1);

    const planner = await ControlClient.connect(stateNoCmd, { role: "peer", peer: "claude" }); clients.push(planner);
    planner.onPush = message => {
      if (message.t !== "deliver") return;
      for (const env of message.envs as { body: string }[]) if (env.body.startsWith("Agent CLI drift:")) delivered.push(env.body);
      void (async () => {
        await planner.request({ t: "delivery_receipt", deliveryId: message.deliveryId, generation: message.generation, state: "accepted" });
        await planner.request({ t: "delivery_complete", deliveryId: message.deliveryId, generation: message.generation });
      })();
    };
    await Bun.sleep(1300);
    expect(delivered).toEqual([]);
    for (const client of clients.splice(0)) client.close();
    await daemon.stop();
    daemon = undefined;

    const projectWithCmd = join(dir, "with-cmd"), stateWithCmd = join(projectWithCmd, ".agenthub/state");
    mkdirSync(stateWithCmd, { recursive: true });
    gitProject(projectWithCmd);
    writeFileSync(join(projectWithCmd, ".agenthub/config.local.json"), JSON.stringify({
      roles: { claude: ["planner"] },
      memory: { enabled: false },
      pi: { cmd: [join(dir, "unverified-pi")] },
    }, null, 2));
    probes = 0;
    daemon = await startDaemon({
      cwd: projectWithCmd, stateDir: stateWithCmd, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
      agentDrift: async () => { probes++; return [row("pi", "refused", "9.9.9")]; }, agentDriftEveryMs: 86_400_000,
    });
    const editorClient = await ControlClient.connect(stateWithCmd, { role: "console" }); clients.push(editorClient);
    await until(() => probes === 1, "explicit pi.cmd initial drift probe");
    // Explicit pi.cmd overrides the hub pin, so Pi drift remains active until pi.cmd is removed.
    const whileExplicit = (await editorClient.request({ t: "status" })).status as Parameters<typeof renderStatus>[0];
    expect(whileExplicit.agentDrift).toHaveLength(1);

    const editView = await editorClient.request({ t: "config_edit_get" });
    const removed = await editorClient.request({
      t: "config_edit_apply",
      edit: { file: "config.local.json", revision: editView.revisions["config.local.json"], set: [{ path: ["pi", "cmd"], value: null }] },
      confirm: "pi.cmd",
    });
    expect(removed.ok).toBe(true);
    await until(() => probes === 2, "removing pi.cmd triggers a live drift resweep");
    const afterRemove = (await editorClient.request({ t: "status" })).status as Parameters<typeof renderStatus>[0];
    expect(afterRemove.agentDrift).toBeUndefined();
  } finally {
    for (const client of clients) client.close();
    await daemon?.stop();
    if (prevHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- #2466 T5: one backlog card per upstream CLI ----
const KIMI_IDS = ["kimi-review", "kimi-tui", "kimi-capabilities", "kimi-acp"] as const;

test("#2466 two or four ids of one CLI are one card naming each id, version, state and receipt, from closed values only", () => {
  const cards = driftCards(driftedAgents([...KIMI_IDS.map(id => row(id, "refused", "2.10.2")), row("jcode", "in-line", "9.9.9")]));
  expect(cards.map(card => card.cli)).toEqual(["jcode", "kimi"]);
  const kimi = cards.find(card => card.cli === "kimi")!;
  expect(kimi.title).toBe("Agent CLI drift: kimi 2.10.2");
  expect(kimi.detail.split("\n").slice(0, 2)).toEqual(["Agent drift key: kimi", "Agent drift versions: kimi-acp=2.10.2,kimi-capabilities=2.10.2,kimi-review=2.10.2,kimi-tui=2.10.2"]);
  for (const id of KIMI_IDS) expect(kimi.detail).toContain(`- ${id} 2.10.2 refused; last receipt ${COMPAT[id].receipt}`);
  expect(kimi.detail).toContain("issue #888");
  // A version with a control character, a newline or a path never becomes a row, so it never reaches the card.
  const hostile = driftCards(driftedAgents([row("jcode", "refused", "9.9.9\n/Users/me/.ssh"), row("pi", "refused", "../../etc/passwd"), row("qwen", "refused", "1.0.0")]));
  expect(hostile.map(card => card.cli)).toEqual(["qwen"]);
  expect(JSON.stringify(hostile)).not.toMatch(/\/Users|etc\/passwd|\\n\/|ssh/);
});

async function cardDaemon(initial: AgentVersionRow[], options: { planner?: boolean; source?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-card-"));
  const stateDir = join(dir, ".agenthub/state");
  // #2633: cards are filed only in the agent-hub source project, so the default fixture is one: the package name and an empty compat file.
  const makeSource = (source: boolean) => {
    if (!source) { rmSync(join(dir, "package.json"), { force: true }); return; }
    mkdirSync(join(dir, "src/adapters"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@staix/agent-hub" })); writeFileSync(join(dir, "src/adapters/compat.ts"), "");
  };
  try { mkdirSync(stateDir, { recursive: true }); makeSource(options.source !== false); } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  const state = { rows: initial, probes: 0, gate: undefined as Promise<void> | undefined }, notices: string[] = [];
  const start = () => startDaemon({
    cwd: dir, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, roles: options.planner === false ? {} : { claude: ["planner"] }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
    agentDrift: async () => { state.probes++; await state.gate; return state.rows; }, agentDriftEveryMs: 60,
  });
  const attach = async () => {
    const planner = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
    planner.onPush = (message) => {
      if (message.t !== "deliver") return;
      for (const env of message.envs as { body: string }[]) notices.push(env.body);
      void (async () => {
        await planner.request({ t: "delivery_receipt", deliveryId: message.deliveryId, generation: message.generation, state: "accepted" });
        await planner.request({ t: "delivery_complete", deliveryId: message.deliveryId, generation: message.generation });
      })();
    };
    return planner;
  };
  const read = <T>(use: (board: Board) => T): T => { const board = new Board(join(stateDir, "hub.db")); try { return use(board); } finally { board.close(); } };
  const cards = (cli?: string) => read(board => board.list().flatMap(task => { const card = driftCardOf(task); return card && (!cli || card.cli === cli) ? [{ id: task.id, state: task.state, versions: card.versions, by: task.history.at(-1)?.by, task }] : []; }));
  const sweeps = async (more = 3) => { const before = state.probes; await until(() => state.probes >= before + more, "sweeps"); };
  return { dir, stateDir, state, notices, makeSource, start, attach, read, cards, sweeps, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("#2466 AC8 two drifted ids of one CLI file one card, a restart files no second, and a newer version supersedes an untouched card", async () => {
  const f = await cardDaemon([row("kimi-review", "refused", "2.10.2"), row("kimi-acp", "refused", "2.10.2"), row("agy", "verified", COMPAT.agy.verified[0]!)]);
  let daemon = await f.start(), planner = await f.attach();
  try {
    await until(() => f.cards("kimi").length === 1, "one card for two ids");
    await f.sweeps();
    expect(f.cards("kimi")).toHaveLength(1);
    expect(f.cards("kimi")[0]!.versions).toBe("kimi-acp=2.10.2,kimi-review=2.10.2");
    expect(f.cards("kimi")[0]!.task).toMatchObject({ class: "plan", state: "backlog", owner: null });          // unaccepted: nothing started, assigned or accepted
    planner.close(); await daemon.stop();
    daemon = await f.start(); planner = await f.attach(); await f.sweeps();
    expect(f.cards("kimi")).toHaveLength(1);                                                                  // a restart files no second card
    f.state.rows = [row("kimi-review", "refused", "2.10.3"), row("kimi-acp", "refused", "2.10.3")];
    await until(() => f.cards("kimi").length === 2, "the newer version's card");
    await until(() => f.cards("kimi").filter(card => card.state === "cancelled").length === 1, "the old untouched card is withdrawn");
    const open = f.cards("kimi").filter(card => card.state === "backlog");
    expect(open).toHaveLength(1); expect(open[0]!.versions).toBe("kimi-acp=2.10.3,kimi-review=2.10.3");
    expect(f.cards("kimi").find(card => card.state === "cancelled")!.by).toBe("hub");
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2466 AC8 a started card is left alone and blocks a second one, and a verified or uninstalled CLI withdraws only an untouched card", async () => {
  const f = await cardDaemon([row("kimi-review", "refused", "2.10.2"), row("jcode", "in-line", "9.9.9")]);
  const daemon = await f.start(), planner = await f.attach();
  try {
    await until(() => f.cards().length === 2, "a card per CLI");
    const jcode = f.cards("jcode")[0]!.id;
    // The planner reserves the kimi card: it is theirs now.
    const kimi = f.cards("kimi")[0]!.id;
    f.read(board => board.update(kimi, "claude", "reserved", { reserved: "claude" }, "taking it"));
    f.state.rows = [row("kimi-review", "refused", "2.10.3")];                  // jcode is gone (uninstalled); kimi has a newer version
    await until(() => f.cards("jcode")[0]!.state === "cancelled", "the untouched jcode card is withdrawn");
    await f.sweeps();
    expect(f.cards("jcode").map(card => card.id)).toEqual([jcode]);
    expect(f.cards("kimi")).toHaveLength(1);                                    // started: not updated, not duplicated
    expect(f.cards("kimi")[0]!).toMatchObject({ id: kimi, state: "backlog", versions: "kimi-review=2.10.2" });
    f.state.rows = [row("kimi-review", "verified", "2.10.3")];                  // verified: no drift, yet the started card stays
    await f.sweeps();
    expect(f.cards("kimi")[0]!.state).toBe("backlog");
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2466 a card the person cancelled is not filed again for the same versions, only for a newer one; a withdrawn one may return", async () => {
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9")]);
  const daemon = await f.start(), planner = await f.attach();
  try {
    await until(() => f.cards("jcode").length === 1, "the card");
    const [first] = f.cards("jcode");
    f.read(board => board.update(first!.id, "user", "cancelled", { state: "cancelled", reserved: null, cancelled: { reason: "not now", flowRevision: first!.task.history.length + 1 } }, "not now", {}, first!.task.history.length));
    await f.sweeps(4);
    expect(f.cards("jcode")).toHaveLength(1);                                   // same versions: not asked again
    f.state.rows = [row("jcode", "in-line", "9.9.10")];
    await until(() => f.cards("jcode").length === 2, "a newer version files again");
    // The hub's own withdrawal (the CLI vanished) does not block a later card for the same versions.
    f.state.rows = [];
    await until(() => f.cards("jcode").every(card => card.state === "cancelled"), "withdrawn");
    f.state.rows = [row("jcode", "in-line", "9.9.10")];
    await until(() => f.cards("jcode").filter(card => card.state === "backlog").length === 1, "returned after a hub withdrawal");
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2466 with no rostered planner nothing is filed, and a hostile or private card text is never filed", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-sync-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {} });
    const drift = driftedAgents([row("jcode", "in-line", "9.9.9"), ...KIMI_IDS.map(id => row(id, "refused", "2.10.2"))]);
    expect(await tasks.syncAgentDriftCards(drift, false)).toEqual({ filed: [], withdrawn: [] });
    expect(board.list()).toEqual([]);
    const result = await tasks.syncAgentDriftCards(drift, true);
    expect(result.filed).toHaveLength(2); expect(result.withdrawn).toEqual([]);
    expect(await tasks.syncAgentDriftCards(drift, true)).toEqual({ filed: [], withdrawn: [] });         // the key lines are the marker: a repeat files nothing
    for (const task of board.list()) { expect(task).toMatchObject({ class: "plan", state: "backlog", owner: null, reviewer: null }); expect(task.detail).not.toMatch(/\/Users|\/tmp|ghp_/); }
    // With no planner the untouched cards are still withdrawn once the CLI is gone, and nothing new is filed.
    expect((await tasks.syncAgentDriftCards([], false)).withdrawn).toHaveLength(2);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 a CLI whose version cannot be read keeps its card: nothing is filed, updated or withdrawn on a guess, until a sweep can judge it", async () => {
  expect([...unsettledClis([row("jcode", "unknown", undefined), row("kimi-review", "unknown", undefined, null), row("pi", "refused", "bad version\nx"), row("qwen", "verified", COMPAT.qwen.verified[0]!)])]).toEqual(["jcode", "pi"]);
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9")]);
  const daemon = await f.start(), planner = await f.attach();
  try {
    await until(() => f.cards("jcode").length === 1, "the card");
    const first = f.cards("jcode")[0]!.id;
    f.state.rows = [row("jcode", "unknown", undefined)];                      // installed, version unreadable
    await f.sweeps(4);
    expect(f.cards("jcode").map(card => [card.id, card.state])).toEqual([[first, "backlog"]]);
    f.state.rows = [row("jcode", "verified", COMPAT.jcode.verified[0]!)];     // now readable and verified: the untouched card is withdrawn
    await until(() => f.cards("jcode")[0]!.state === "cancelled", "withdrawn once judged");
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2466 the card sync obeys the host holds: sweep, recovery and storage holds file and withdraw nothing", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-hold-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    let hold = false;
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, sweepHeld: () => hold });
    const drift = driftedAgents([row("jcode", "in-line", "9.9.9")]);
    hold = true;
    expect(await tasks.syncAgentDriftCards(drift, true)).toEqual({ filed: [], withdrawn: [] });
    expect(board.list()).toEqual([]);
    hold = false;
    expect((await tasks.syncAgentDriftCards(drift, true)).filed).toHaveLength(1);
    hold = true;
    expect(await tasks.syncAgentDriftCards([], true)).toEqual({ filed: [], withdrawn: [] });                // a hold also keeps an untouched card from being withdrawn
    expect(board.list()[0]!.state).toBe("backlog");
    hold = false;
    expect((await tasks.syncAgentDriftCards([], true)).withdrawn).toHaveLength(1);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 a hold that begins between the loop check and the write files nothing, and one unreadable id of four keeps the kimi card as it is", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-hold2-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    let calls = 0, flipAt = Infinity;
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, sweepHeld: () => ++calls >= flipAt });
    const four = [row("kimi-review", "refused", "2.10.2"), row("kimi-acp", "refused", "2.10.2"), row("kimi-tui", "refused", "2.10.2"), row("kimi-capabilities", "refused", "2.10.2")];
    flipAt = calls + 3;                                                        // start check, loop check, then the check just before the write
    expect(await tasks.syncAgentDriftCards(driftedAgents(four), true)).toEqual({ filed: [], withdrawn: [] });
    expect(board.list()).toEqual([]);
    flipAt = Infinity;
    const filed = (await tasks.syncAgentDriftCards(driftedAgents(four), true)).filed;
    expect(filed).toHaveLength(1);
    const unreadable = [...four.slice(0, -1), row(four[four.length - 1]!.id, "unknown", undefined)];
    const unsettled = unsettledClis(unreadable);
    expect([...unsettled]).toEqual(["kimi"]);
    expect(await tasks.syncAgentDriftCards(driftedAgents(unreadable), true, unsettled)).toEqual({ filed: [], withdrawn: [] });
    expect(board.list().map(task => [task.id, task.state])).toEqual([[filed[0]!, "backlog"]]);
    const only = [row("jcode", "unknown", undefined)];                         // a failed probe of the only id
    expect(await tasks.syncAgentDriftCards([], true, unsettledClis([...only, ...unreadable]))).toEqual({ filed: [], withdrawn: [] });
    expect(board.list()[0]!.state).toBe("backlog");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 a hold that begins during the cancel's awaited screen leaves the untouched card in the backlog, and answered versions withdraw a stale card", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-hold3-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    let held = false;
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, sweepHeld: () => held });
    const a = driftedAgents([row("jcode", "in-line", "9.9.9")]), b = driftedAgents([row("jcode", "in-line", "9.9.10")]);
    const first = (await tasks.syncAgentDriftCards(a, true)).filed[0]!;
    held = true;
    await expect(tasks.cancel(first, "hub", { reason: "test" })).rejects.toThrow(/held/);
    expect(board.list().find(task => task.id === first)!.state).toBe("backlog");
    held = false;
    await tasks.cancel(first, "user", { reason: "answered by a person" });        // a person closes A
    const second = (await tasks.syncAgentDriftCards(b, true)).filed[0]!;          // B is filed for the newer version
    expect(board.list().find(task => task.id === second)!.state).toBe("backlog");
    const back = await tasks.syncAgentDriftCards(a, true);                         // back to A, which was answered: B is stale
    expect(back.filed).toEqual([]); expect(back.withdrawn).toEqual([second]);
    expect(board.list().find(task => task.id === second)!.state).toBe("cancelled");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 the card sync reads the cards again per CLI, so a card a planner reserved during an earlier cancel is not duplicated", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-stale-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    let injected = false;
    const cardOf = (cli: string) => board.list().filter(task => driftCardOf(task)?.cli === cli);
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, sweepHeld: () => {
      // The moment the first CLI's new card exists, a planner reserves the second CLI's old card.
      if (!injected && cardOf("jcode").length === 2) { injected = true; board.update(cardOf("kimi")[0]!.id, "claude", "reserved", { reserved: "claude" }, "taking it"); }
      return false;
    } });
    await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2")]), true);
    expect(cardOf("jcode")).toHaveLength(1); expect(cardOf("kimi")).toHaveLength(1);
    await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.10"), row("kimi-review", "refused", "2.10.3")]), true);
    expect(injected).toBe(true);
    expect(cardOf("kimi").filter(task => task.state !== "cancelled")).toHaveLength(1);       // the reserved card blocks a second one
    expect(cardOf("kimi")).toHaveLength(1);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 a storage fault that begins while the cancel's privacy screen is pending leaves the untouched card in the backlog", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-screen-"));
  const board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 });
  try {
    let screened = 0;
    const routing = loadRouting(dir);
    const tasks = new Tasks({ board, bus, routing: () => ({ ...routing, signals: { ...routing.signals, pii_screen: "local" } }), cwd: dir, project: "agent-hub", notify: () => {},
      piiScreen: async () => { screened++; bus.storageError = "disk full"; return { label: "clear", ms: 0 }; } });
    const first = (await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.9")]), true)).filed[0]!;
    screened = 0; bus.storageError = undefined;
    await expect(tasks.cancel(first, "hub", { reason: "Superseded by a card for the newer drift versions." })).rejects.toThrow(/held/);
    expect(screened).toBeGreaterThan(0);                                                    // the screen ran, and the hold began during it
    expect(board.list().find(task => task.id === first)!.state).toBe("backlog");
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 a failed card sync logs one closed cause word and never the error's text", () => {
  const quiet = { isRecoveryHeld: false };
  expect(driftSyncCause(new Error("EACCES /secret/path"), quiet)).toBe("unexpected");
  expect(driftSyncCause(new Error("x"), { ...quiet, storageError: "disk" })).toBe("storage");
  expect(driftSyncCause(new Error("x"), { isRecoveryHeld: true })).toBe("recovery");
  expect(driftSyncCause(new PreEffectToolRefusal("secret words"), quiet)).toBe("refused");
  // A hold surfaces as a typed refusal from Tasks.cancel; the log still names the hold.
  expect(driftSyncCause(new PreEffectToolRefusal("held"), { ...quiet, storageError: "disk" })).toBe("storage");
  expect(driftSyncCause(new PreEffectToolRefusal("held"), { isRecoveryHeld: true })).toBe("recovery");
});

test("#2466 a withdrawal that fails does not stop the other cards, and the sync hands its error back for the closed log line", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-failure-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    let calls = 0, failAt = Infinity;
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, sweepHeld: () => ++calls === failAt });
    const both = driftedAgents([row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2")]);
    await tasks.syncAgentDriftCards(both, true);
    expect(board.list()).toHaveLength(2);
    failAt = calls + 4;                                                        // start, loop check, withdraw check, then the check inside the first cancel
    const result = await tasks.syncAgentDriftCards([], true);
    expect(result.failure).toBeInstanceOf(PreEffectToolRefusal);               // the first card could not be withdrawn
    expect(result.withdrawn).toHaveLength(1);                                  // the other card was still tried and withdrawn
    expect(board.list().filter(task => task.state === "backlog")).toHaveLength(1);
    expect(driftSyncCause(result.failure, { isRecoveryHeld: false })).toBe("refused");
    expect(Object.keys(await tasks.syncAgentDriftCards([], true))).not.toContain("failure");   // a clean retry reports none
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#2466 the card sync log line names ahub board, a command that exists, and no error text", () => {
  const line = driftSyncLogLine("storage");
  expect(line).toContain("(storage)"); expect(line).toContain("ahub board"); expect(line).not.toContain("task list");
});

test("#2466 a planner that starts the old card while it is being superseded keeps it, and the replacement this call filed is withdrawn", async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-start-"));
  const board = new Board(join(dir, "hub.db"));
  try {
    let injected = false;
    const jcode = () => board.list().filter(task => driftCardOf(task)?.cli === "jcode");
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, sweepHeld: () => {
      // Once the replacement is filed, a planner starts the old card before the hub can withdraw it.
      if (!injected && jcode().length === 2) { injected = true; board.update(jcode()[0]!.id, "claude", "reserved", { reserved: "claude" }, "taking it"); }
      return false;
    } });
    const old = (await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.9")]), true)).filed[0]!;
    const result = await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.10")]), true);
    expect(injected).toBe(true);
    expect(result.failure).toBeUndefined(); expect(result.filed).toEqual([]);                  // the replacement is not reported as filed
    expect(jcode().filter(task => task.state !== "cancelled").map(task => task.id)).toEqual([old]);   // only the started card is open
    expect(jcode()).toHaveLength(2);
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const when of ["during the cancel's screen", "before the sweep starts"] as const) test(`#2466 a card an earlier sweep filed does not stay beside a started old card, started ${when}`, async () => {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-pair-"));
  const board = new Board(join(dir, "hub.db")), routing = loadRouting(dir);
  try {
    let onScreen = () => {};
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), routing: () => ({ ...routing, signals: { ...routing.signals, pii_screen: "local" } }), cwd: dir, project: "agent-hub", notify: () => {},
      piiScreen: async () => { onScreen(); return { label: "clear", ms: 0 }; } });
    const jcode = () => board.list().filter(task => driftCardOf(task)?.cli === "jcode");
    const old = (await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.9")]), true)).filed[0]!;
    // An earlier sweep filed the replacement but could not withdraw the old card: both are open and untouched.
    const wanted = driftCards(driftedAgents([row("jcode", "in-line", "9.9.10")]))[0]!;
    const replacement = board.propose("hub", { title: wanted.title, detail: wanted.detail, refs: {}, class: "plan", backlog: true, signals: [] }).id;
    const reserve = () => board.update(old, "claude", "reserved", { reserved: "claude" }, "taking it");
    if (when === "before the sweep starts") reserve(); else { let once = true; onScreen = () => { if (once) { once = false; reserve(); } }; }
    const result = await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.10")]), true);
    expect(result.failure).toBeUndefined(); expect(result.filed).toEqual([]);
    expect(jcode().filter(task => task.state !== "cancelled").map(task => task.id)).toEqual([old]);   // only the started card stays open
    expect(jcode().find(task => task.id === replacement)!.state).toBe("cancelled");
    // The next sweep changes nothing.
    expect(await tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.10")]), true)).toEqual({ filed: [], withdrawn: [] });
  } finally { board.close(); rmSync(dir, { recursive: true, force: true }); }
});

// #2633: a project that is not the agent-hub source files no drift card and withdraws the untouched ones it has.
const NON_SOURCE_REASON = "Agent CLI receipts are repeated in the agent-hub project, so this project keeps no card.";
test("#2633 AC1 a project that is not the agent-hub source files no card and no backlog entry however often it sweeps", async () => {
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2")], { source: false });
  const daemon = await f.start(), planner = await f.attach();
  try {
    await f.sweeps(4);
    expect(f.cards()).toEqual([]);
    expect(f.read(board => board.list())).toEqual([]);
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2633 AC2 cards filed while the root answers owner are withdrawn on the next sweep after it stops, and come back when it answers owner again", async () => {
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2")]);
  const daemon = await f.start(), planner = await f.attach();
  try {
    await until(() => f.cards().length === 2, "a card per CLI");
    f.makeSource(false);
    await until(() => f.cards().every(card => card.state === "cancelled"), "every untouched card withdrawn");
    for (const card of f.cards()) expect(card.task.history.at(-1)).toMatchObject({ by: "hub", note: NON_SOURCE_REASON });
    await f.sweeps(3);
    expect(f.cards()).toHaveLength(2);                                          // nothing new was filed
    f.makeSource(true);
    await until(() => f.cards().filter(card => card.state === "backlog").length === 2, "the cards return under owner");
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2633 AC4 ownership reads in a fixed order: absent is other, unreadable is unknown before anything else, then the name, then the compat file", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-owner-"));
  const put = (name: string, text: string) => { mkdirSync(join(dir, name, ".."), { recursive: true }); writeFileSync(join(dir, name), text); };
  const reset = () => { rmSync(join(dir, "package.json"), { recursive: true, force: true }); rmSync(join(dir, "src"), { recursive: true, force: true }); };
  try {
    expect(agentOwnership(dir)).toBe("other");                                                       // no package.json
    expect(agentOwnership(join(dir, "package.json", "x"))).toBe("other");                            // a parent that is not a directory or is missing
    put("package.json", "{ not json"); expect(agentOwnership(dir)).toBe("unknown");
    put("package.json", JSON.stringify({ name: "other", pad: " ".repeat(70000) })); expect(agentOwnership(dir)).toBe("other");   // valid and over 64 KiB: it answers by its name
    put("package.json", JSON.stringify({ name: "@staix/agent-hub" }) + " ".repeat(65537)); expect(agentOwnership(dir)).toBe("other");   // source name, no compat file yet
    put("src/adapters/compat.ts", ""); expect(agentOwnership(dir)).toBe("owner"); rmSync(join(dir, "src"), { recursive: true });
    put("package.json", JSON.stringify({ name: "other" }) + " ".repeat(1024 * 1024)); expect(agentOwnership(dir)).toBe("unknown");     // over 1 MiB: not read
    put("package.json", Buffer.from('{"name":"other","description":"caf\xe9"}', "latin1") as unknown as string); expect(agentOwnership(dir)).toBe("unknown");   // invalid UTF-8
    put("src/adapters/compat.ts", ""); put("package.json", Buffer.from('{"name":"@staix/agent-hub","description":"caf\xe9"}', "latin1") as unknown as string); expect(agentOwnership(dir)).toBe("unknown");
    rmSync(join(dir, "src"), { recursive: true });
    for (const root of ["null", "[1]", '"x"', "7", "true"]) { put("package.json", root); expect(agentOwnership(dir)).toBe("unknown"); }   // a root that is not an object
    put("package.json", JSON.stringify({ name: 5 })); expect(agentOwnership(dir)).toBe("other"); put("package.json", "{}"); expect(agentOwnership(dir)).toBe("other");
    reset(); mkdirSync(join(dir, "package.json")); expect(agentOwnership(dir)).toBe("unknown");      // not a regular file
    reset(); put("package.json", JSON.stringify({ name: "other" })); expect(agentOwnership(dir)).toBe("other");
    put("package.json", JSON.stringify({ name: "@staix/agent-hub" })); expect(agentOwnership(dir)).toBe("other");   // no compat file
    mkdirSync(join(dir, "src/adapters/compat.ts"), { recursive: true }); expect(agentOwnership(dir)).toBe("unknown"); // compat is a directory
    rmSync(join(dir, "src"), { recursive: true }); put("src/adapters/compat.ts", ""); expect(agentOwnership(dir)).toBe("owner");        // an empty compat file counts
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #2633 AC3 to AC6 on the board: a direct Tasks fixture with each host hold settable.
async function ownedTasks() {
  const { Bus } = await import("../src/hub/bus.ts"), { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-own-"));
  const board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0 });
  const holds = { sweep: false, recovery: false, cancellation: false };
  Object.defineProperty(bus, "isRecoveryHeld", { get: () => holds.recovery });
  const hooks: { screen?: (text: string) => void; heldCall?: () => boolean } = {};
  const routing = loadRouting(dir);
  const tasks = new Tasks({ board, bus, routing: () => ({ ...routing, signals: { ...routing.signals, pii_screen: "local" } }), cwd: dir, project: "agent-hub", notify: () => {},
    sweepHeld: () => holds.sweep || !!hooks.heldCall?.(), cancellationHeld: () => holds.cancellation,
    piiScreen: async (text: string) => { hooks.screen?.(text); return { label: "clear", ms: 0 }; } });
  const state = (cli: string) => board.list().filter(task => driftCardOf(task)?.cli === cli).map(task => task.state);
  const idOf = (cli: string) => board.list().find(task => driftCardOf(task)?.cli === cli)!.id;
  return { board, bus, holds, hooks, tasks, state, idOf, done: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const TWO = [row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2")];

test("#2633 AC3 unknown ownership keeps a stale card and files nothing, planner ready or not", async () => {
  const f = await ownedTasks();
  try {
    await f.tasks.syncAgentDriftCards(driftedAgents([row("jcode", "in-line", "9.9.9")]), true);
    for (const ready of [true, false]) expect(await f.tasks.syncAgentDriftCards(driftedAgents([row("kimi-review", "refused", "2.10.2")]), ready, new Set(), "unknown")).toEqual({ filed: [], withdrawn: [] });
    expect(f.state("jcode")).toEqual(["backlog"]); expect(f.state("kimi")).toEqual([]);
  } finally { f.done(); }
});

test("#2633 AC3 a daemon whose compat file cannot be read keeps the stale card and files none (mode 000)", async () => {
  if (process.getuid?.() === 0) return;                                          // root reads mode 000
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9")]);
  const daemon = await f.start(), planner = await f.attach();
  try {
    await until(() => f.cards("jcode").length === 1, "the card");
    chmodSync(join(f.dir, "src/adapters/compat.ts"), 0);
    f.state.rows = [row("kimi-review", "refused", "2.10.2")];
    await f.sweeps(4);
    expect(f.cards("jcode").map(card => card.state)).toEqual(["backlog"]); expect(f.cards("kimi")).toEqual([]);
    chmodSync(join(f.dir, "src/adapters/compat.ts"), 0o644);
  } finally { planner.close(); await daemon.stop(); f.done(); }
});

test("#2633 AC4 outside the source project every untouched card goes with the exact reason, planner ready or not, settled or not", async () => {
  for (const [ready, unsettled] of [[true, new Set<string>()], [false, new Set<string>()], [true, new Set(["kimi"])]] as const) {
    const f = await ownedTasks();
    try {
      await f.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
      const result = await f.tasks.syncAgentDriftCards(driftedAgents([]), ready, unsettled, "other");
      expect(result.withdrawn).toHaveLength(2); expect(result.filed).toEqual([]); expect(result.failure).toBeUndefined();
      for (const task of f.board.list()) expect(task).toMatchObject({ state: "cancelled" });
      for (const task of f.board.list()) expect(task.history.at(-1)).toMatchObject({ by: "hub", note: NON_SOURCE_REASON });
    } finally { f.done(); }
  }
});

test("#2633 AC4 outside the source project a touched or closed card is left alone while an untouched one beside it is withdrawn", async () => {
  const f = await ownedTasks();
  try {
    const all = [row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2"), row("qwen", "refused", "1.0.0"), row("pi", "refused", "0.0.1"), row("agy", "refused", "0.0.2"), row("codex-review", "refused", "0.0.3"), row("claude-implementer", "refused", "0.0.4")];
    await f.tasks.syncAgentDriftCards(driftedAgents(all), true);
    expect(f.board.list()).toHaveLength(7);
    f.board.update(f.idOf("jcode"), "claude", "note", {}, "a planner looked at it");
    f.board.update(f.idOf("kimi"), "hub", "assigned", { state: "proposed", owner: "claude" }, "owner");
    f.board.update(f.idOf("qwen"), "hub", "assigned", { state: "proposed", owner: "claude", reviewer: "codex" }, "reviewer");
    f.board.update(f.idOf("pi"), "claude", "reserved", { reserved: "claude" }, "taking it");
    await f.tasks.cancel(f.idOf("agy"), "user", { reason: "closed by a person" });
    const before = f.board.list().map(task => [task.id, task.state, task.history.length]);
    const result = await f.tasks.syncAgentDriftCards([], true, new Set(), "other");
    expect(result.withdrawn).toEqual([f.idOf("codex"), f.idOf("claude")].sort((a, b) => a - b));
    const after = f.board.list().map(task => [task.id, task.state, task.history.length]);
    for (const cli of ["jcode", "kimi", "qwen", "pi", "agy"]) expect(after.find(item => item[0] === f.idOf(cli))).toEqual(before.find(item => item[0] === f.idOf(cli)));
    expect(f.state("codex")).toEqual(["cancelled"]); expect(f.state("claude")).toEqual(["cancelled"]);
  } finally { f.done(); }
});

test("#2633 AC4 outside the source project a card reserved during its own cancel's screen stays without a failure, and a real failure leaves the next card withdrawn", async () => {
  const f = await ownedTasks();
  try {
    await f.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
    let once = true;
    f.hooks.screen = () => { if (once) { once = false; f.board.update(f.idOf("jcode"), "claude", "reserved", { reserved: "claude" }, "taking it"); } };
    const result = await f.tasks.syncAgentDriftCards([], true, new Set(), "other");
    expect(result.failure).toBeUndefined();
    expect(f.state("jcode")).toEqual(["backlog"]);                               // reserved during the screen: it stays
    expect(f.state("kimi")).toEqual(["cancelled"]);
  } finally { f.done(); }
  const g = await ownedTasks();
  try {
    await g.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
    let calls = 0, failAt = Infinity;
    g.hooks.heldCall = () => ++calls === failAt;
    failAt = calls + 3;                                                           // start check, loop check, then the check inside the first cancel
    const result = await g.tasks.syncAgentDriftCards([], true, new Set(), "other");
    expect(result.failure).toBeInstanceOf(PreEffectToolRefusal);
    expect(result.withdrawn).toHaveLength(1);                                     // the second card is still withdrawn
    expect(g.board.list().filter(task => task.state === "backlog")).toHaveLength(1);
  } finally { g.done(); }
});

test("#2633 AC5 each host hold stops the sync for owner, other and unknown, and the expected result follows once it clears", async () => {
  for (const hold of ["sweep", "recovery", "cancellation", "storage"] as const) {
    for (const ownership of ["owner", "other", "unknown"] as const) {
      const f = await ownedTasks();
      try {
        const set = (on: boolean) => { if (hold === "storage") f.bus.storageError = on ? "disk full" : undefined; else f.holds[hold] = on; };
        if (ownership !== "owner") await f.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
        set(true);
        const input = ownership === "owner" ? driftedAgents(TWO) : [];
        expect(await f.tasks.syncAgentDriftCards(input, true, new Set(), ownership)).toEqual({ filed: [], withdrawn: [] });
        expect(f.board.list().length).toBe(ownership === "owner" ? 0 : 2);
        expect(f.board.list().every(task => task.state === "backlog")).toBe(true);
        set(false);
        const after = await f.tasks.syncAgentDriftCards(input, true, new Set(), ownership);
        expect(after.filed.length).toBe(ownership === "owner" ? 2 : 0); expect(after.withdrawn.length).toBe(ownership === "other" ? 2 : 0);
      } finally { f.done(); }
    }
  }
});

test("#2633 AC5 a hold that begins during the first cancel's screen leaves that card and every later one", async () => {
  const f = await ownedTasks();
  try {
    await f.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
    f.hooks.screen = () => { f.bus.storageError = "disk full"; };
    const result = await f.tasks.syncAgentDriftCards([], true, new Set(), "other");
    expect(result.withdrawn).toEqual([]);
    expect(f.board.list().every(task => task.state === "backlog")).toBe(true);
  } finally { f.done(); }
});

test("#2633 AC6 a non-source daemon tells the planner and shows the status rows exactly as a source project does", async () => {
  const seen: Record<string, { notices: string[]; status: unknown }> = {};
  for (const source of [true, false]) {
    const f = await cardDaemon([row("jcode", "in-line", "9.9.9"), row("kimi-review", "refused", "2.10.2")], { source });
    const daemon = await f.start(), planner = await f.attach();
    try {
      await until(() => f.notices.filter(body => body.startsWith("Agent CLI drift:")).length === 2, "both notices");
      await f.sweeps(3);
      seen[String(source)] = { notices: f.notices.filter(body => body.startsWith("Agent CLI drift:")).sort(), status: JSON.parse(readFileSync(join(f.stateDir, "status.json"), "utf8")).agentDrift };
    } finally { planner.close(); await daemon.stop(); f.done(); }
  }
  expect(seen.false).toEqual(seen.true);
});

// #2646: outside the source project the old untouched cards are withdrawn before the probe, and planners are not told about them first.
const namesCard = (notices: string[], id: number) => notices.filter(body => body.startsWith("Backlog items") && body.split(/[ ,.]/).includes(`#${id}`));

test("#2646 AC1 not the source project, a legacy card, an attached planner and a probe that has not returned: no notice names the card and it is withdrawn first", async () => {
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9")]);
  let daemon = await f.start(), planner = await f.attach(), release = () => {};
  try {
    await until(() => f.cards("jcode").length === 1, "the card under a source project");
    const id = f.cards("jcode")[0]!.id;
    planner.close(); await daemon.stop();
    f.makeSource(false); f.notices.length = 0;
    f.state.gate = new Promise<void>(resolve => { release = resolve; });
    daemon = await f.start(); planner = await f.attach();
    await until(() => f.cards("jcode")[0]!.state === "cancelled", "the card is withdrawn while the probe is pending");
    expect(f.cards("jcode")[0]!.task.history.at(-1)).toMatchObject({ by: "hub", note: NON_SOURCE_REASON });
    await new Promise(resolve => setTimeout(resolve, 1300));                    // past at least one planner-notice interval (1 s)
    expect(namesCard(f.notices, id)).toEqual([]);
    release();
  } finally { release(); planner.close(); await daemon.stop(); f.done(); }
});

// A legacy card under a source project, then a restart in the given mode with the probe held back and a planner attached.
async function legacyRestart(mode: "other" | "owner" | "unknown", between?: (f: Awaited<ReturnType<typeof cardDaemon>>, id: number) => number[] | void) {
  const f = await cardDaemon([row("jcode", "in-line", "9.9.9")]);
  let daemon: Awaited<ReturnType<typeof f.start>> | undefined, planner: Awaited<ReturnType<typeof f.attach>> | undefined, release = () => {};
  const stop = async () => { const running = daemon; planner?.close(); planner = daemon = undefined; await running?.stop(); };
  // Ready before the first start: a setup step that throws returns no `finish` to the test, so this function cleans up itself.
  // The unreadable file of "unknown" needs no mode restored: removing it needs only its folder.
  const finish = async () => { release(); try { await stop(); } finally { f.done(); } };
  try {
    daemon = await f.start(); planner = await f.attach();
    await until(() => f.cards("jcode").length === 1, "the card under a source project");
    const id = f.cards("jcode")[0]!.id;
    await stop();
    const extra = between?.(f, id) ?? [];
    if (mode === "other") f.makeSource(false); else if (mode === "unknown") chmodSync(join(f.dir, "src/adapters/compat.ts"), 0);
    f.notices.length = 0;
    f.state.gate = new Promise<void>(resolve => { release = resolve; });
    daemon = await f.start(); planner = await f.attach();
    return { f, id, extra, finish };
  } catch (error) { await finish().catch(() => {}); throw error; }                 // the setup error is the one to report
}

test("#2646 AC2 in the source project, and with unreadable ownership, the backlog notice goes out without waiting for the probe", async () => {
  for (const mode of ["owner", "unknown"] as const) {
    if (mode === "unknown" && process.getuid?.() === 0) continue;                // root reads mode 000
    const { f, id, finish } = await legacyRestart(mode);
    try {
      await until(() => namesCard(f.notices, id).length > 0, `${mode}: the notice names the card`);
      expect(f.cards("jcode")[0]!.state).toBe("backlog");                          // and nothing was withdrawn
    } finally { await finish(); }
  }
});

test("#2646 AC3 AC4 outside the source project an ordinary card is announced at once beside a held card with a lower id, and a card a person reserved is not held", async () => {
  let reserved = 0;
  const { f, id, extra, finish } = await legacyRestart("other", fixture => {
    // A second legacy card that a planner has already reserved (touched), and an ordinary card with a higher id.
    const card = driftCards(driftedAgents([row("kimi-review", "refused", "2.10.2")]))[0]!;
    reserved = fixture.read(board => board.propose("hub", { title: card.title, detail: card.detail, refs: {}, class: "plan", backlog: true, signals: [] }).id);
    fixture.read(board => board.update(reserved, "claude", "reserved", { reserved: "claude" }, "taking it"));
    return [fixture.read(board => board.propose("user", { title: "An ordinary card", class: "plan", backlog: true }).id)];
  });
  try {
    await until(() => namesCard(f.notices, extra[0]!).length > 0, "the ordinary card is announced");
    await until(() => f.cards("jcode")[0]!.state === "cancelled", "the held card is withdrawn");
    expect(namesCard(f.notices, id)).toEqual([]);
    expect(namesCard(f.notices, reserved).length).toBeGreaterThan(0);               // touched: never held
    expect(f.read(board => board.get(reserved))!.state).toBe("backlog");
  } finally { await finish(); }
});

test("#2646 AC5 a hub that starts in recovery sends no notice for the card while the hold lasts, and withdraws it after the release", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-early-recovery-"));
  const stateDir = join(dir, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true });
  const seeded = new Board(join(stateDir, "hub.db"));
  const card = driftCards(driftedAgents([row("jcode", "in-line", "9.9.9")]))[0]!;
  const id = seeded.propose("hub", { title: card.title, detail: card.detail, refs: {}, class: "plan", backlog: true, signals: [] }).id; seeded.close();
  writeRestartSnapshot(stateDir, { schemaVersion: 1, projectRoot: dir, projectId: "drift-early", sourceInstanceId: "source", operationId: "early-op", committedAt: Date.now(),
    bus: { schemaVersion: 1, queues: {}, prefaces: {}, seen: [], attempts: {}, withdrawn: [], manualPaused: [] }, manualPaused: [], peers: [{ id: "claude", state: "idle", queueIds: [] }] });
  const notices: string[] = [];
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const previous = process.env.AGENTHUB_RECOVERY_OPERATION;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  try {
    process.env.AGENTHUB_RECOVERY_OPERATION = "early-op";
    daemon = await startDaemon({
      cwd: dir, stateDir, projectId: "drift-early", instanceId: "target", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, roles: { claude: ["planner"] }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false } },
      agentDrift: async () => { await gate; return []; }, agentDriftEveryMs: 86_400_000,
    });
  } finally { if (previous === undefined) delete process.env.AGENTHUB_RECOVERY_OPERATION; else process.env.AGENTHUB_RECOVERY_OPERATION = previous; }
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  const attachPlanner = async () => {
    const planner = await ControlClient.connect(stateDir, { role: "peer", peer: "claude" });
    planner.onPush = (message) => {
      if (message.t !== "deliver") return;
      for (const env of message.envs as { body: string }[]) notices.push(env.body);
      void (async () => {
        await planner.request({ t: "delivery_receipt", deliveryId: message.deliveryId, generation: message.generation, state: "accepted" });
        await planner.request({ t: "delivery_complete", deliveryId: message.deliveryId, generation: message.generation });
      })();
    };
    return planner;
  };
  let planner: ControlClient | undefined;
  const read = () => { const board = new Board(join(stateDir, "hub.db")); try { return board.get(id)!; } finally { board.close(); } };
  try {
    planner = await attachPlanner();                                               // the planner is in the recovery roster, so a notice would reach it
    await Bun.sleep(1300);                                                         // a main tick passes while the hold stands
    expect(read().state).toBe("backlog"); expect(namesCard(notices, id)).toEqual([]);   // nothing is withdrawn while held
    expect(await console_.request({ t: "recovery", op: "abort", expectedInstanceId: "target", operationId: "early-op" })).toMatchObject({ ok: true });
    await until(() => read().state === "cancelled", "the card is withdrawn after the release, with the probe still pending");
    await Bun.sleep(1300);
    expect(namesCard(notices, id)).toEqual([]);
  } finally { release(); console_.close(); planner?.close(); await daemon.stop(); rmSync(dir, { recursive: true, force: true }); }
});

// #2646: the early withdrawal and its notice hold, judged on a runtime with a scripted Tasks, bus and probe.
function earlyRuntime(options: { ownership?: "owner" | "other" | "unknown"; agentDrift?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-early-unit-"));
  const source = (options.ownership ?? "other") === "owner";
  if (source) { mkdirSync(join(dir, "src/adapters"), { recursive: true }); writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@staix/agent-hub" })); writeFileSync(join(dir, "src/adapters/compat.ts"), ""); }
  if (options.ownership === "unknown") { writeFileSync(join(dir, "package.json"), "{ not json"); }
  const world = { stopping: false, recovery: false, busRecovery: false, storage: undefined as string | undefined, probes: 0, syncs: 0, logs: [] as string[],
    syncResult: (): Promise<{ filed: number[]; withdrawn: number[]; failure?: unknown }> => Promise.resolve({ filed: [], withdrawn: [] }),
    probe: new Promise<never[]>(() => {}) as Promise<never[]> };
  const board = new Board(join(dir, "hub.db"));
  const runtime = createDaemonDriftRuntime({
    board, bus: { get isRecoveryHeld() { return world.busRecovery; }, get storageError() { return world.storage; } } as never, config: DEFAULT_CONFIG, instanceId: "i", log: (line: string) => world.logs.push(line),
    opts: { cwd: dir, stateDir: dir, mergeReadbackTrigger: () => () => {}, ...(options.agentDrift === false ? {} : { agentDrift: async () => { world.probes++; return world.probe; } }) } as never,
    plannerPeers: () => [], queueRoadmapNotices: () => {}, ready: true, recoveryActive: () => world.recovery, startupCleanup: [],
    get stopping() { return world.stopping; }, tasks: { syncAgentDriftCards: () => { world.syncs++; return world.syncResult(); } } as never, writeStatus: () => {},
  } as never);
  return { dir, world, runtime, done: () => { board.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("#2646 the notice hold is only on while sweeps are on, the first withdrawal is owed and the project is not the source project", async () => {
  for (const [name, options, held] of [["other", {}, true], ["owner", { ownership: "owner" as const }, false], ["unknown", { ownership: "unknown" as const }, false], ["sweeps off", { agentDrift: false }, false]] as const) {
    const f = earlyRuntime(options);
    try {
      expect(f.runtime.holdUntouchedDriftNotices(), name).toBe(held);
      await f.runtime.earlyWithdrawal();
      expect(f.runtime.holdUntouchedDriftNotices(), name).toBe(false);              // other: released by a completed attempt; the rest were never held
      expect(f.world.syncs, name).toBe(held ? 1 : 0);
    } finally { f.done(); }
  }
});

test("#2646 AC4 a real failed cancellation in a current, unheld attempt releases the notices once; the next sweep tries the card again", async () => {
  const f = earlyRuntime();
  try {
    f.world.syncResult = () => Promise.resolve({ filed: [], withdrawn: [], failure: new Error("cancel failed") });
    await f.runtime.earlyWithdrawal();
    expect(f.runtime.holdUntouchedDriftNotices()).toBe(false);
    expect(f.world.logs).toHaveLength(1); expect(f.world.logs[0]).not.toContain("cancel failed");
    await f.runtime.earlyWithdrawal(); expect(f.world.syncs).toBe(1);               // released: not repeated by the tick
  } finally { f.done(); }
});

test("#2646 AC5 AC6 each host hold before the attempt, during it, or as its failure leaves the withdrawal and the notice hold owed, and the tick retries after the release", async () => {
  for (const hold of ["stopping", "recovery", "busRecovery", "storage"] as const) {
    const set = (f: ReturnType<typeof earlyRuntime>, on: boolean) => { if (hold === "storage") f.world.storage = on ? "disk full" : undefined; else f.world[hold] = on; };
    // before the attempt
    let f = earlyRuntime();
    try {
      set(f, true); await f.runtime.earlyWithdrawal();
      expect(f.world.syncs, hold).toBe(0); expect(f.runtime.holdUntouchedDriftNotices(), hold).toBe(true);
      set(f, false); await f.runtime.earlyWithdrawal();
      expect(f.world.syncs, hold).toBe(1); expect(f.runtime.holdUntouchedDriftNotices(), hold).toBe(false);
    } finally { f.done(); }
    // a hold that begins during the attempt, whether the sync returns empty or reports the hold as its failure
    for (const asFailure of [false, true]) {
      f = earlyRuntime();
      try {
        f.world.syncResult = () => { set(f, true); return Promise.resolve({ filed: [], withdrawn: [], ...(asFailure ? { failure: new PreEffectToolRefusal("held") } : {}) }); };
        await f.runtime.earlyWithdrawal();
        expect(f.runtime.holdUntouchedDriftNotices(), `${hold} ${asFailure}`).toBe(true);
        set(f, false); f.world.syncResult = () => Promise.resolve({ filed: [], withdrawn: [] });
        await f.runtime.earlyWithdrawal();
        expect(f.runtime.holdUntouchedDriftNotices(), `${hold} ${asFailure}`).toBe(false);
      } finally { f.done(); }
    }
  }
});

test("#2646 AC5 the tick retries the withdrawal while the first probe is unresolved, starts no second probe, and a newer command generation keeps it owed", async () => {
  const f = earlyRuntime();
  try {
    f.world.busRecovery = true;                                                     // a hold that does not stop the sweep entry guards
    void f.runtime.sweepAgentDrift();
    await until(() => f.world.probes === 1, "the probe has started and has not returned");
    expect(f.world.syncs).toBe(0); expect(f.runtime.holdUntouchedDriftNotices()).toBe(true);
    f.world.busRecovery = false;
    await f.runtime.earlyWithdrawal();                                              // what the main tick does
    expect(f.world.syncs).toBe(1); expect(f.runtime.holdUntouchedDriftNotices()).toBe(false); expect(f.world.probes).toBe(1);
  } finally { f.done(); }
  const g = earlyRuntime();
  try {
    let release = () => {};
    g.world.syncResult = () => new Promise(resolve => { release = () => resolve({ filed: [], withdrawn: [] }); });
    const sweep = g.runtime.sweepAgentDrift();
    await until(() => g.world.syncs === 1, "the early withdrawal is awaiting");
    g.runtime.resweepAgentDrift([]);                                                // a command change during the await
    release(); await sweep;
    expect(g.runtime.holdUntouchedDriftNotices()).toBe(true);                        // the stale attempt decided nothing
    expect(g.runtime.agentDriftOwed).toBe(true);                                      // and the sweep is still owed
    expect(g.world.probes).toBe(0);
  } finally { g.done(); }
});

test("#2646 AC3 seventy untouched legacy cards with lower ids cannot crowd an ordinary card out of the first batch, and none is named", async () => {
  let legacy: number[] = [];
  const { f, extra, finish } = await legacyRestart("other", fixture => {
    legacy = Array.from({ length: 70 }, (_, n) => {
      const card = driftCards(driftedAgents([row("jcode", "in-line", `1.0.${n + 1}`)]))[0]!;
      return fixture.read(board => board.propose("hub", { title: card.title, detail: card.detail, refs: {}, class: "plan", backlog: true, signals: [] }).id);
    });
    return [fixture.read(board => board.propose("user", { title: "An ordinary card", class: "plan", backlog: true }).id)];
  });
  try {
    await until(() => namesCard(f.notices, extra[0]!).length > 0, "the ordinary card is announced on an early tick");
    for (const id of legacy) expect(namesCard(f.notices, id), `#${id}`).toEqual([]);
  } finally { await finish(); }
});

test("#2667 a status request is answered between the first and last withdrawals at startup", async () => {
  const f = await cardDaemon([], { source: false });
  let daemon: Awaited<ReturnType<typeof f.start>> | undefined, client: ControlClient | undefined;
  try {
    f.read(board => {
      for (let n = 1; n <= 70; n++) {
        const card = driftCards(driftedAgents([row("jcode", "in-line", `1.0.${n}`)]))[0]!;
        board.propose("hub", { title: card.title, detail: card.detail, refs: {}, class: "plan", backlog: true, signals: [] });
      }
    });
    daemon = await f.start();
    client = await ControlClient.connect(f.stateDir, { role: "console" });
    expect((await client.request({ t: "status" })).t).toBe("status");
    const cards = f.cards();
    expect(cards[0]?.state).toBe("cancelled");
    expect(cards.at(-1)?.state).toBe("backlog");
    await until(() => f.state.probes > 0, "the version probe follows withdrawal");
    expect(f.cards().filter(card => card.state === "cancelled")).toHaveLength(70);
  } finally { client?.close(); await daemon?.stop(); f.done(); }
});

test("#2667 a hold between cancellations leaves the remaining withdrawal and planner notice hold owed", async () => {
  for (const hold of ["storage", "busRecovery", "recovery", "stopping"] as const) {
    const f = await ownedTasks(), g = earlyRuntime();
    try {
      await f.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
      g.world.syncResult = () => f.tasks.syncAgentDriftCards([], false, new Set(), "other");
      const set = (on: boolean) => {
        if (hold === "storage") f.bus.storageError = g.world.storage = on ? "disk full" : undefined;
        else if (hold === "busRecovery") f.holds.recovery = g.world.busRecovery = on;
        else f.holds.sweep = f.holds.cancellation = g.world[hold] = on;
      };
      // Queue this turn before the withdrawal queues its own continuation.
      const pause = new Promise<void>(resolve => setImmediate(resolve));
      const attempt = g.runtime.earlyWithdrawal();
      await pause;
      const noticesHeld = g.runtime.holdUntouchedDriftNotices();
      set(true);
      await attempt;
      expect(noticesHeld, hold).toBe(true);
      expect(f.board.list().map(card => card.state), hold).toEqual(["cancelled", "backlog"]);
      expect(g.runtime.holdUntouchedDriftNotices(), hold).toBe(true);
      expect(g.world.logs, hold).toEqual([]);
      set(false);
      await g.runtime.earlyWithdrawal();
      expect(f.board.list().map(card => card.state), hold).toEqual(["cancelled", "cancelled"]);
      expect(g.runtime.holdUntouchedDriftNotices(), hold).toBe(false);
    } finally { g.done(); f.done(); }
  }
});

test("#2667 a planner starts the next card during the pause and no cancellation is attempted for it", async () => {
  const f = await ownedTasks();
  try {
    const { filed } = await f.tasks.syncAgentDriftCards(driftedAgents(TWO), true);
    expect(filed).toHaveLength(2);
    const attempted: unknown[] = [], cancel = f.tasks.cancel.bind(f.tasks);
    f.tasks.cancel = (id, by, input) => { attempted.push(id); return cancel(id, by, input); };
    const pause = new Promise<void>(resolve => setImmediate(resolve));
    const attempt = f.tasks.syncAgentDriftCards([], false, new Set(), "other");
    await pause;
    f.board.update(filed[1]!, "claude", "backlog pulled", { state: "proposed", owner: "codex" });
    expect(await attempt).toEqual({ filed: [], withdrawn: [filed[0]!] });
    expect(attempted).toEqual([filed[0]]);
    expect(f.board.get(filed[1]!)).toMatchObject({ state: "proposed", owner: "codex" });
  } finally { f.done(); }
});

test("#2646 a withdrawal the tick started is shared: a sweep waits for it before its probe, and the sync after the probe waits for a retry still running", async () => {
  const f = earlyRuntime();
  try {
    let release = () => {}; const order: string[] = [];
    f.world.syncResult = () => { order.push(`sync ${f.world.syncs}`); return f.world.syncs === 1 ? new Promise(resolve => { release = () => resolve({ filed: [], withdrawn: [] }); }) : Promise.resolve({ filed: [], withdrawn: [] }); };
    f.world.probe = Promise.resolve([]) as never;
    const tick = f.runtime.earlyWithdrawal();                                       // the tick starts it and does not wait
    const sweep = f.runtime.sweepAgentDrift();
    await Bun.sleep(50);
    expect(f.world.probes).toBe(0);                                                 // the probe has not overtaken the running withdrawal
    release(); await tick; await sweep;
    expect(f.world.probes).toBe(1);
    expect(f.world.syncs).toBe(2);                                                  // one withdrawal, then the sync after the probe; never two withdrawals
  } finally { f.done(); }
  const g = earlyRuntime();
  try {
    let release = () => {}, returnProbe = () => {};
    g.world.probe = new Promise<never[]>(resolve => { returnProbe = () => resolve([]); });
    g.world.busRecovery = true;
    const sweep = g.runtime.sweepAgentDrift();                                      // held: no early withdrawal; the probe is pending
    await until(() => g.world.probes === 1, "the probe started");
    expect(g.world.syncs).toBe(0);
    g.world.busRecovery = false;
    g.world.syncResult = () => g.world.syncs === 1 ? new Promise(resolve => { release = () => resolve({ filed: [], withdrawn: [] }); }) : Promise.resolve({ filed: [], withdrawn: [] });
    const retry = g.runtime.earlyWithdrawal();                                      // the tick's retry, paused in its cancellation
    await until(() => g.world.syncs === 1, "the retry is running");
    returnProbe();                                                                  // the probe returns while the retry is still running
    await Bun.sleep(50);
    expect(g.world.syncs).toBe(1);                                                  // the sync after the probe has not cancelled the same card again
    release(); await retry; await sweep;
    expect(g.world.syncs).toBe(2);                                                  // it ran once the retry ended
  } finally { g.done(); }
});

test("#2646 an ownership change after an owner answer still withdraws before that sweep's probe, without holding notices again", async () => {
  const f = earlyRuntime({ ownership: "owner" });
  try {
    f.world.probe = Promise.resolve([]) as never;
    await f.runtime.sweepAgentDrift();                                              // owner: the one-time state ends, the sync after the probe runs
    const before = f.world.syncs;
    rmSync(join(f.dir, "package.json"));                                            // the project is no longer the source project
    expect(f.runtime.holdUntouchedDriftNotices()).toBe(false);
    f.world.probe = new Promise<never[]>(() => {});                                  // a probe that never returns
    void f.runtime.sweepAgentDrift();
    await until(() => f.world.probes === 2, "the second probe is pending");
    expect(f.world.syncs).toBe(before + 1);                                         // the withdrawal ran before it
    expect(f.runtime.holdUntouchedDriftNotices()).toBe(false);
  } finally { f.done(); }
});

// A planner attached to a real Tasks, to see which backlog ids one flush names.
class FlushPlanner extends BasePeer { async deliver(_envs: Envelope[]) {} async start() { this.setState("idle"); } async stop() { this.setState("offline"); } }
test("#2646 AC3 the first flush names only the ordinary card while seventy lower untouched drift cards are held, and a survivor is announced once after the release", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-drift-flush-"));
  let tasksRef: { relevant(peer: string, env: Envelope): boolean } | undefined;
  const board = new Board(join(dir, "hub.db")), bus = new Bus({ batchMs: 0, relevant: (peer, env) => tasksRef!.relevant(peer, env) }), sent: number[][] = [];
  try {
    let hold = true;
    const { Tasks } = await import("../src/hub/tasks.ts"), { loadRouting } = await import("../src/hub/routing.ts");
    board.proposalPlanner = () => ({ planner: null, plannerReason: "none" });
    const legacy = Array.from({ length: 70 }, (_, n) => { const card = driftCards(driftedAgents([row("jcode", "in-line", `1.0.${n + 1}`)]))[0]!; return board.propose("hub", { title: card.title, detail: card.detail, refs: {}, class: "plan", backlog: true, signals: [] }).id; });
    const ordinary = board.propose("user", { title: "An ordinary card", class: "plan", backlog: true }).id;
    const tasks = new Tasks({ board, bus, roles: { claude: ["planner"], codex: ["implementer"] }, routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {}, holdUntouchedDriftNotices: () => hold });
    tasksRef = tasks;
    const peer = new FlushPlanner("claude"); bus.add(peer); await peer.start();
    bus.tap(event => { if (event.t === "envelope" && event.env.body.startsWith("Backlog items")) sent.push([...event.env.body.matchAll(/#(\d+)/g)].map(match => Number(match[1]))); });
    tasks.flushPlannerNotices();

    expect(sent).toEqual([[ordinary]]);                                              // the first batch, while every lower id is still in the backlog
    for (const id of legacy.slice(1)) await tasks.cancel(id, "hub", { reason: "withdrawn" });
    hold = false;
    tasks.flushPlannerNotices();
    expect(sent).toEqual([[ordinary], [legacy[0]!]]);                                // the survivor is announced once
    tasks.flushPlannerNotices();
    expect(sent).toHaveLength(2);
  } finally { bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); }
});

// #2646: the sync after the probe is the same attempt as the early one.
const gatedProbe = (f: ReturnType<typeof earlyRuntime>) => { let returnProbe = () => {}; f.world.probe = new Promise<never[]>(resolve => { returnProbe = () => resolve([]); }); return () => returnProbe(); };
const pausedSync = (f: ReturnType<typeof earlyRuntime>, result: { failure?: unknown } = {}) => { let release = () => {}; f.world.syncResult = () => new Promise(resolve => { release = () => resolve({ filed: [], withdrawn: [], ...result }); }); return () => release(); };

test("#2646 a storage hold that clears during the probe, then a real failure in the post-probe cancellation, releases the notices once and logs once", async () => {
  const f = earlyRuntime();
  try {
    const returnProbe = gatedProbe(f);
    f.world.storage = "disk full";
    const sweep = f.runtime.sweepAgentDrift();                                      // the early attempt is deferred by the hold; the probe is read-only and starts
    await until(() => f.world.probes === 1, "the probe started under a storage hold");
    expect(f.world.syncs).toBe(0); expect(f.runtime.holdUntouchedDriftNotices()).toBe(true);
    f.world.storage = undefined;
    f.world.syncResult = () => Promise.resolve({ filed: [], withdrawn: [], failure: new Error("cancel failed") });
    returnProbe(); await sweep;
    expect(f.world.syncs).toBe(1);
    expect(f.runtime.holdUntouchedDriftNotices()).toBe(false);                      // a real failure of the first current, unheld attempt ends the hold
    expect(f.world.logs.filter(line => line.includes("agent"))).toHaveLength(1);
  } finally { f.done(); }
});

test("#2646 the same start with a successful post-probe cancellation ends the hold without a tick retry", async () => {
  const f = earlyRuntime();
  try {
    const returnProbe = gatedProbe(f);
    f.world.storage = "disk full";
    const sweep = f.runtime.sweepAgentDrift();
    await until(() => f.world.probes === 1, "the probe started");
    f.world.storage = undefined; returnProbe(); await sweep;
    expect(f.runtime.holdUntouchedDriftNotices()).toBe(false); expect(f.world.syncs).toBe(1);
  } finally { f.done(); }
});

test("#2646 a post-probe cancellation that is still running is shared with the tick's retry: one cancellation, both callers wait", async () => {
  const f = earlyRuntime();
  try {
    const returnProbe = gatedProbe(f);
    f.world.storage = "disk full";
    const sweep = f.runtime.sweepAgentDrift();
    await until(() => f.world.probes === 1, "the probe started");
    f.world.storage = undefined;
    const release = pausedSync(f);
    returnProbe();
    await until(() => f.world.syncs === 1, "the post-probe cancellation is screening");
    const tick = f.runtime.earlyWithdrawal();                                       // what the main tick does
    await Bun.sleep(30);
    expect(f.world.syncs).toBe(1);
    release(); await tick; await sweep;
    expect(f.world.syncs).toBe(1); expect(f.runtime.holdUntouchedDriftNotices()).toBe(false);
  } finally { f.done(); }
});

test("#2646 a hold that returns during the post-probe cancellation, or a newer generation, leaves the notices held for the tick to retry", async () => {
  for (const interrupt of ["hold", "generation"] as const) {
    const f = earlyRuntime();
    try {
      const returnProbe = gatedProbe(f);
      f.world.storage = "disk full";
      const sweep = f.runtime.sweepAgentDrift();
      await until(() => f.world.probes === 1, "the probe started");
      f.world.storage = undefined;
      const release = pausedSync(f);
      returnProbe();
      await until(() => f.world.syncs === 1, "the post-probe cancellation is screening");
      if (interrupt === "hold") f.world.storage = "disk full"; else f.runtime.resweepAgentDrift([]);
      release(); await sweep;
      expect(f.runtime.holdUntouchedDriftNotices(), interrupt).toBe(true);
      f.world.storage = undefined; f.world.syncResult = () => Promise.resolve({ filed: [], withdrawn: [] });
      await f.runtime.earlyWithdrawal();                                            // the tick retries
      expect(f.runtime.holdUntouchedDriftNotices(), interrupt).toBe(false);
    } finally { f.done(); }
  }
});

test("#2646 recovery that starts during the pre-probe cancellation starts no probe, keeps the sweep owed, and one probe runs after the release", async () => {
  const f = earlyRuntime();
  try {
    f.world.probe = Promise.resolve([]) as never;
    const release = pausedSync(f);
    const sweep = f.runtime.sweepAgentDrift();
    await until(() => f.world.syncs === 1, "the early cancellation is screening");
    f.world.recovery = true;
    release(); await sweep;
    expect(f.world.probes).toBe(0); expect(f.runtime.agentDriftOwed).toBe(true);
    f.world.recovery = false; f.world.syncResult = () => Promise.resolve({ filed: [], withdrawn: [] });
    await f.runtime.sweepAgentDrift();                                              // what the tick pays after the release
    expect(f.world.probes).toBe(1);
  } finally { f.done(); }
});
