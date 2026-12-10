import { until3000MsAt10Ms, untilReturnDeadline8000Sleep20AsyncP1 } from "./helpers/until.ts";
import { ClaudeImplementerPeer } from "../src/adapters/claude-implementer.ts";
import { newEnvelope } from "../src/hub/envelope.ts";

import { claudeSuiteAccount } from "../src/hub/claude-suite-account.ts";
import { AcpPeer } from "../src/adapters/acp.ts";
import { randomUUID } from "node:crypto";
import { claudeStateFile } from "../src/hub/claude-state.ts";
import { homeTag } from "../src/hub/home-tag.ts";
import { prepareClaudeTerminalLaunch } from "../src/adapters/definitions/native-cli-entry-claude.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySuiteLaunchPlan, prepareQwenTerminalSuitePlan, readSuiteLaunchPlan } from "../src/adapters/definitions/native-suite-launch.ts";
import { shellQuote } from "../src/cli/shell-quote.ts";
import { applyManagedPiLaunch, buildPiLaunch } from "../src/pi/launch.ts";
import { ControlClient, readControl } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";

const skipQwenPreset = [
  'if [ "${QWEN_HOME+x}" = x ]; then',
  `  printf "%s" ${shellQuote(JSON.stringify({ contract: 1, env: {}, args: [], account: null, off: false }))}`,
  '  exit 0',
  'fi',
];

function fixture(output: unknown, governorPrelude: string[] = []) {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-suite-plan-")));
  const binary = join(cwd, "asuite");
  const env = { PATH: cwd, HOME: cwd };
  writeFileSync(binary, [
    "#!/bin/sh",
    'if [ "$1" = "--fixture-ready" ]; then exit 0; fi',
    'printf "%s\\n" "$@" > "$PWD/asuite-args"',
    'printf "%s" "$PI_CODING_AGENT_DIR" > "$PWD/asuite-pi-dir"',
    'printf "%s" "$AGENTHUB_PI_BRIDGE_TOKEN" > "$PWD/asuite-bridge-token"',
    ...governorPrelude,
    `printf "%s" ${shellQuote(JSON.stringify(output))}`,
  ].join("\n"), { mode: 0o700 });
  // Warm the script's first native exec on macOS outside the production governor deadline.
  expect(Bun.spawnSync([binary, "--fixture-ready"], { cwd, env }).exitCode).toBe(0);
  return { cwd, env, close: () => rmSync(cwd, { force: true, recursive: true }) };
}

test("a managed Pi launch passes its own agent directory as a preset and applies no suite account label", async () => {
  const f = fixture({ contract: 1, env: { PI_CODING_AGENT_DIR: "/suite/other" }, args: [], account: "work", off: false });
  try {
    const original = buildPiLaunch({ stateDir: f.cwd, mode: "headless", backend: "auto", relay: { url: "local", token: "fixture", models: [] }, tools: [] }, f.env, "/fixture/extension.ts", 1, "private-bridge-fixture");
    const applied = await applyManagedPiLaunch(original, f.cwd, f.env, () => {});
    expect(applied.launch.env.PI_CODING_AGENT_DIR).toBe(join(f.cwd, "pi"));
    expect(applied.account).toBeNull();
    expect(applied.launch.args).toEqual(original.args);
    expect(readFileSync(join(f.cwd, "asuite-pi-dir"), "utf8")).toBe(join(f.cwd, "pi"));
    expect(readFileSync(join(f.cwd, "asuite-bridge-token"), "utf8")).toBe("");
    expect(readFileSync(join(f.cwd, "asuite-args"), "utf8").split("\n").slice(0, 8))
      .toEqual(["govern", "plan", "pi", "--cwd", f.cwd, "--apply", "--json", "--"]);
  } finally { f.close(); }
});

test("only the hub-managed MCP binding suppresses the enforced suite profile and reports the reason", async () => {
  const profile = ["--strict-mcp-config", "--mcp-config", "/suite/mcp.json"];
  const model = ["--model", "fixture-model"];
  const f = fixture({ contract: 1, env: { CLAUDE_CONFIG_DIR: "/suite/work" }, args: [...model, ...profile], account: "work", off: false });
  try {
    const logs: string[] = [];
    const protectedLaunch = await applySuiteLaunchPlan("claude", f.cwd, [], f.env, line => logs.push(line), true);
    expect(protectedLaunch.args).toEqual(model);
    expect(protectedLaunch.env).toEqual({ CLAUDE_CONFIG_DIR: "/suite/work" });
    expect(protectedLaunch.account).toBe("work");
    expect(protectedLaunch.notice).toContain("hub-managed MCP binding");
    expect(protectedLaunch.notice).toContain("enforced MCP restrictions do not apply");
    expect(logs).toEqual([protectedLaunch.notice!]);

    const standalone = await applySuiteLaunchPlan("claude", f.cwd, [], f.env, () => {});
    expect(standalone.args).toEqual([...model, ...profile]);
    expect(standalone.notice).toBeUndefined();
  } finally { f.close(); }
});

test("off produces no plan and protected environment overrides fail closed", async () => {
  const off = fixture({ contract: 1, env: {}, args: [], account: null, off: true });
  const malformed = fixture({ contract: 1, env: { AGENTHUB_PROJECT_DIR: "/elsewhere" }, args: [], account: null, off: false });
  try {
    expect(await readSuiteLaunchPlan("codex", off.cwd, [], off.env)).toEqual({ status: "off" });
    expect(await readSuiteLaunchPlan("codex", malformed.cwd, [], malformed.env)).toEqual({ status: "failed" });
  } finally { off.close(); malformed.close(); }
});

test("a managed Kimi home wins and the rejected suite home reports its cause", async () => {
  const f = fixture({ contract: 1, env: { KIMI_CODE_HOME: "/suite/work" }, args: [], account: "work", off: false });
  try {
    const logs: string[] = [];
    const result = await applySuiteLaunchPlan("kimi", f.cwd, [], { ...f.env, KIMI_CODE_HOME: "/hub/usage-home" }, line => logs.push(line), true);
    expect(result.env).toEqual({});
    expect(result.account).toBeNull();
    expect(logs).toEqual([result.notice!]);
    expect(result.notice).toContain("quota reader share");
  } finally { f.close(); }
});

async function openCodexThread(proxyUrl: string, sessionId?: string) {
  const tui = new WebSocket(proxyUrl);
  try {
    await new Promise<void>((resolve, reject) => {
      tui.onopen = () => resolve();
      tui.onerror = () => reject(new Error("Codex test proxy could not open"));
    });
    const request = (id: number, method: string, params: object) => new Promise<void>((resolve, reject) => {
      tui.onmessage = ({ data }) => {
        const reply = JSON.parse(String(data));
        if (reply.id !== id) return;
        if (reply.error) reject(new Error(JSON.stringify(reply.error)));
        else resolve();
      };
      tui.send(JSON.stringify({ id, method, params }));
    });
    await request(1, "initialize", { clientInfo: { name: "fixture" } });
    if (sessionId) await request(2, "thread/resume", { threadId: sessionId });
    else await request(2, "thread/start", {});
  } finally {
    tui.close();
  }
}

test("Codex starts and resumes on the launcher home when a suite account is configured", async () => {
  const f = fixture({ contract: 1, env: { CODEX_HOME: "/replaced-by-test" }, args: [], account: "work", off: false });
  const suiteHome = join(f.cwd, "suite-home");
  const bin = join(f.cwd, "codex"), script = join(f.cwd, "codex.ts"), capture = join(f.cwd, "spawn-home");
  const stateDir = join(f.cwd, "state");
  const previous = { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
  try {
    for (const dir of [stateDir, suiteHome, join(f.cwd, ".codex")]) mkdirSync(dir);
    const asuite = join(f.cwd, "asuite");
    writeFileSync(asuite, readFileSync(asuite, "utf8").replace("/replaced-by-test", suiteHome));
    const fake = join(import.meta.dir, "../src/adapters/conformance/fakes/app-server.ts");
    writeFileSync(bin, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`, { mode: 0o700 });
    writeFileSync(script, `
      import { startFakeAppServer } from ${JSON.stringify(fake)};
      const url = new URL(process.argv[process.argv.indexOf("--listen") + 1]!);
      await Bun.write(${JSON.stringify(capture)}, process.env.CODEX_HOME ?? "");
      startFakeAppServer(1, Number(url.port));
    `);
    process.env.HOME = f.cwd;
    delete process.env.CODEX_HOME;
    process.env.PATH = [f.cwd, previous.PATH].filter(Boolean).join(":");
    const startHub = () => startDaemon({ cwd: f.cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, codex_bin: bin, instances: { "codex-govern": { kind: "codex", roles: ["verifier"] } },
        roster: { ...DEFAULT_CONFIG.roster, "codex-govern": true }, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    hub = await startHub();
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: f.cwd });
    const fresh = await person.request({ t: "start", peer: "codex-govern" });
    expect(fresh.ok).toBe(true);
    await openCodexThread(fresh.proxyUrl);
    expect(readFileSync(capture, "utf8")).toBe("");
    const sessionId = hub.bus.peers.get("codex-govern")?.nativeSession;
    expect(sessionId).toBe("th1");
    const renew = (callerHome: string) => person!.request({ t: "budget_renew", peer: "codex-govern", mode: "switched", callerHome });
    const budget = await renew(suiteHome);
    expect(budget.ok).toBe(false);
    expect(budget.homes).toContainEqual({ peer: "codex-govern", result: "different" });
    person.close();
    await hub.stop();
    hub = await startHub();
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: f.cwd });
    const resumed = await person.request({ t: "start", peer: "codex-govern", args: { sessionId } });
    expect(resumed.ok).toBe(true);
    await openCodexThread(resumed.proxyUrl, sessionId);
    expect(readFileSync(capture, "utf8")).toBe("");
    expect(hub.bus.peers.get("codex-govern")?.nativeSession).toBe(sessionId);
  } finally {
    person?.close();
    await hub?.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
}, 10_000);

test("the Claude terminal launch applies suite defaults with a visible MCP suppression", async () => {
  const f = fixture({ contract: 1, env: { CLAUDE_CODE_SUBAGENT_MODEL: "fixture-subagent" },
    args: ["--effort", "low", "--strict-mcp-config", "--mcp-config", "/suite/mcp.json"], account: null, off: false });
  try {
    const notices: string[] = [];
    const result = await prepareClaudeTerminalLaunch(f.cwd, ["--model", "user/fixture"], f.env, line => notices.push(line));
    expect(result.args).toEqual(["--effort", "low", "--model", "user/fixture"]);
    expect(result.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe("fixture-subagent");
    expect(notices).toEqual([expect.stringContaining("enforced MCP restrictions do not apply")]);
    expect(readFileSync(join(f.cwd, "asuite-args"), "utf8")).toContain("--\n--model\nuser/fixture\n");
  } finally { f.close(); }
});

for (const scenario of ["matching home", "default label", "different home", "configuration conflict", "path in label"] as const) {
  test(`Claude suite account evidence: ${scenario}`, async () => {
    const f = fixture(null);
    const suiteHome = join(f.cwd, "suite"), otherHome = join(f.cwd, "other");
    const stateDir = join(f.cwd, "state");
    let hub: Awaited<ReturnType<typeof startDaemon>> | undefined;
    const clients: ControlClient[] = [];
    try {
      mkdirSync(suiteHome); mkdirSync(otherHome);
      const account = claudeSuiteAccount(scenario === "default label" ? "default" : "work", suiteHome)!;
      expect(account.label).toBe(scenario === "default label" ? "default" : "work");
      expect(JSON.stringify(account)).not.toContain(suiteHome);
      hub = await startDaemon({ cwd: f.cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
        claudeUsagePollMs: 20,
        config: { ...DEFAULT_CONFIG, accounts: scenario === "configuration conflict" ? { work: { kind: "claude", home: otherHome } } : undefined,
          memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
      const launchId = randomUUID();
      writeFileSync(join(stateDir, claudeStateFile("claude-launch", "claude")), JSON.stringify({
        instanceId: readControl(stateDir)!.instanceId, launchId,
        suiteAccount: scenario === "path in label" ? { ...account, label: suiteHome } : account,
      }), { mode: 0o600 });
      const home = scenario === "different home" ? otherHome : suiteHome;
      clients.push(await ControlClient.connect(stateDir, { role: "peer", peer: "claude", projectRoot: f.cwd, home, launchId }));
      const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: f.cwd });
      clients.push(person);
      const usage = JSON.stringify({
        home: homeTag(home), peer: "claude", launchId, at: Date.now(),
        rate_limits: { five_hour: { used_percentage: 23, resets_at: Date.now() + 60_000 } },
      });
      writeFileSync(join(stateDir, "claude-usage.json"), usage);
      writeFileSync(join(stateDir, `claude-usage.${homeTag(home)}.json`), usage);
      const budget = async () => (await person.request({ t: "budget" })).budget;
      const key = scenario === "matching home" ? "claude:work" : scenario === "configuration conflict" ? "claude:default" : "claude";
      let rows = await budget();
      await untilReturnDeadline8000Sleep20AsyncP1(async () => {
        rows = await budget();
        return rows[key]?.windows[0]?.used === 0.23;
      }, 2000);
      expect(rows[key]?.windows[0]?.used).toBe(0.23);
      if (scenario !== "matching home") expect(rows["claude:work"]?.windows[0]?.used).toBeUndefined();
    } finally {
      for (const client of clients) client.close();
      await hub?.stop();
      f.close();
    }
  });
}

test("terminal Claude keeps its launcher home on fresh start and resume", async () => {
  const f = fixture({ contract: 1, env: { CLAUDE_CONFIG_DIR: "/suite/work", CLAUDE_CODE_SUBAGENT_MODEL: "helper" },
    args: ["--effort", "low"], account: "work", off: false });
  try {
    const notices: string[] = [];
    for (const env of [f.env, { ...f.env, CLAUDE_CONFIG_DIR: "/launcher/home" }]) {
      for (const args of [[], ["--resume", randomUUID()]]) {
        const launch = await prepareClaudeTerminalLaunch(f.cwd, args, env, line => notices.push(line));
        expect(launch).toEqual({ args: ["--effort", "low", ...args], env: { ...env, CLAUDE_CODE_SUBAGENT_MODEL: "helper" } });
      }
    }
    expect(notices).toEqual(Array(2).fill(expect.stringContaining("resumes in the launcher's home")));
  } finally { f.close(); }
});

test("Qwen TUI keeps its launcher home on fresh start and resume", async () => {
  const f = fixture({ contract: 1, env: { QWEN_HOME: "/suite/work" }, args: [], account: "work", off: false }, skipQwenPreset);
  try {
    const log: string[] = [];
    for (const args of [[], ["-r", randomUUID()]]) {
      const plan = await prepareQwenTerminalSuitePlan(f.cwd, args, { ...f.env, QWEN_HOME: "/daemon/home" }, line => log.push(line));
      expect(plan).toEqual({ env: {}, args: [], account: null, notice: expect.stringContaining("resumes in the launcher's home") });
      expect({ QWEN_HOME: "/launcher/home", ...plan.env }.QWEN_HOME).toBe("/launcher/home");
    }
    expect(log).toHaveLength(2);
  } finally { f.close(); }
});

test("headless Qwen keeps the launcher home on start and resume and plans once per start", async () => {
  const f = fixture({ contract: 1, env: { QWEN_HOME: "/suite/work" }, args: [], account: "work", off: false }, ['printf "call\\n" >> "$PWD/governor-calls"', ...skipQwenPreset, 'for arg; do [ "$arg" != "--resume" ] || exit 1; done']);
  const stateDir = join(f.cwd, "state"), capture = join(f.cwd, "qwen-home"), calls = join(f.cwd, "governor-calls");
  const previous = { PATH: process.env.PATH, QWEN_HOME: process.env.QWEN_HOME };
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
  try {
    const bin = join(f.cwd, "qwen");
    const fake = join(import.meta.dir, "fakes/acp-server.ts");
    writeFileSync(bin, [
      "#!/bin/sh",
      `printf "%s" "$QWEN_HOME" > ${shellQuote(capture)}`,
      `exec ${shellQuote(process.execPath)} ${shellQuote(fake)} --agent-name qwen-code --agent-version 0.25.0 --modes default,auto-edit,yolo "$@"`,
    ].join("\n"), { mode: 0o700 });
    delete process.env.QWEN_HOME;
    process.env.PATH = [f.cwd, previous.PATH].filter(Boolean).join(":");
    hub = await startDaemon({ cwd: f.cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, qwen_cmd: [bin, "--record-load", join(f.cwd, "loaded")], roster: { qwen: true },
        memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: f.cwd });
    expect(await person.request({ t: "start", peer: "qwen", args: { mode: "headless" } })).toMatchObject({ ok: true });
    expect(readFileSync(calls, "utf8")).toBe("call\n");
    expect(readFileSync(capture, "utf8")).toBe("");
    const peer = hub.bus.peers.get("qwen");
    expect(peer instanceof AcpPeer).toBe(true);
    expect(peer).not.toHaveProperty("accountLabel");
    const sessionId = peer?.nativeSession;
    expect(sessionId).toBeTruthy();
    expect(await person.request({ t: "peer_stop", peer: "qwen" })).toMatchObject({ ok: true });
    expect(await person.request({ t: "start", peer: "qwen", args: { mode: "headless", sessionId } })).toMatchObject({ ok: true });
    expect(readFileSync(capture, "utf8")).toBe("");
    expect(readFileSync(join(f.cwd, "loaded"), "utf8")).toBe(sessionId!);
    expect(readFileSync(calls, "utf8")).toBe("call\ncall\n");
    expect(readFileSync(join(stateDir, "hub.log"), "utf8")).toContain("qwen: suite launch plan failed; using the current launch settings");
  } finally {
    person?.close();
    await hub?.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
}, 10_000);

test("the Claude usage poll accounts for both attested suite homes after the shared tee file is overwritten", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-suite-quota-")));
  const stateDir = join(root, "state");
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const clients: ControlClient[] = [];
  try {
    hub = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      claudeUsagePollMs: 20,
      config: { ...DEFAULT_CONFIG, instances: { "claude-other": { kind: "claude", roles: ["planner"] } },
        roster: { ...DEFAULT_CONFIG.roster, "claude-other": true }, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    const instanceId = readControl(stateDir)!.instanceId;
    const launches = [
      { peer: "claude", label: "work", used: 23 },
      { peer: "claude-other", label: "personal", used: 47 },
    ].map(launch => ({ ...launch, home: join(root, launch.label), launchId: randomUUID() }));
    const tee = join(import.meta.dir, "../src/cli/statusline-tee.ts");
    for (const launch of launches) {
      mkdirSync(launch.home);
      const { peer, label, launchId, home, used } = launch;
      writeFileSync(join(stateDir, claudeStateFile("claude-launch", peer)), JSON.stringify({
        instanceId, launchId, suiteAccount: claudeSuiteAccount(label, home),
      }), { mode: 0o600 });
      const result = Bun.spawnSync([process.execPath, tee], {
        env: { ...process.env, AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PEER_ID: peer, AGENTHUB_LAUNCH_ID: launchId, CLAUDE_CONFIG_DIR: home },
        stdin: Buffer.from(JSON.stringify({ rate_limits: { five_hour: { used_percentage: used, resets_at: Date.now() + 60_000 } } })),
      });
      expect(result.exitCode).toBe(0);
    }
    expect(JSON.parse(readFileSync(join(stateDir, "claude-usage.json"), "utf8")).peer).toBe("claude-other");
    for (const { peer, home, launchId } of launches) {
      clients.push(await ControlClient.connect(stateDir, { role: "peer", peer, projectRoot: root, home, launchId }));
    }
    const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
    clients.push(person);
    let rows = (await person.request({ t: "budget" })).budget;
    await untilReturnDeadline8000Sleep20AsyncP1(async () => {
      rows = (await person.request({ t: "budget" })).budget;
      return launches.every(({ label, used }) => rows[`claude:${label}`]?.windows[0]?.used === used / 100);
    }, 2000);
    for (const { label, used } of launches) expect(rows[`claude:${label}`]?.windows[0]?.used).toBe(used / 100);
    expect(rows.claude?.windows[0]?.used).toBeUndefined();
  } finally {
    for (const client of clients) client.close();
    await hub?.stop();
    rmSync(root, { force: true, recursive: true });
  }
}, 10_000);

test("a persisted Claude task resumes on the launcher account after the suite plan changes", async () => {
  const f = fixture({ contract: 1, env: { CLAUDE_CONFIG_DIR: "/suite/old" }, args: ["--model", "suite-old"], account: "old", off: false });
  const previous = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const script = join(f.cwd, "claude.ts"), capture = join(f.cwd, "child.jsonl");
  const governors = join(f.cwd, "asuite");
  const makePeer = () => new ClaudeImplementerPeer("claude-worker", {
    cwd: f.cwd, stateDir: f.cwd, projectRoot: f.cwd, instanceId: randomUUID(),
    server: join(f.cwd, "server.js"), factsHook: join(f.cwd, "facts.ts"), watchdogMs: 5000, systemPrompt: "",
    command: [process.execPath, script], admit: () => true, chatTask: () => undefined, prove: async () => () => true,
  });
  let peer: ClaudeImplementerPeer | undefined;
  try {
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.PATH = [f.cwd, previous.PATH].filter(Boolean).join(":");
    writeFileSync(script, `
      import { appendFileSync } from "node:fs";
      await Bun.stdin.text();
      const args = process.argv.slice(2);
      const mode = args.includes("--resume") ? "--resume" : "--session-id";
      const session = args[args.indexOf(mode) + 1];
      const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : null;
      appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ mode, session, model, home: process.env.CLAUDE_CONFIG_DIR ?? null }) + "\\n");
      console.log(JSON.stringify({ type: "result", subtype: "success", session_id: session }));
    `);
    peer = makePeer();
    await peer.start();
    const send = async (task?: string) => {
      const target = peer!;
      await target.deliver([newEnvelope("hub", "fixture", { kind: "task", ...(task ? { refs: { task } } : {}) })]);
      await until3000MsAt10Ms(() => target.state !== "busy");
      expect(target.state).toBe("idle");
    };
    await send();
    expect(peer.accountLabel).toBe("old");
    await send("7");
    expect(peer.accountLabel).toBeUndefined();
    await peer.stop();
    writeFileSync(governors, readFileSync(governors, "utf8").replace("/suite/old", "/suite/new").replace("suite-old", "suite-new").replace('"old"', '"new"'));
    peer = makePeer();
    await peer.start();
    await send("7");
    expect(peer.accountLabel).toBeUndefined();
    const calls = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ mode: "--session-id", model: "suite-old", home: "/suite/old" });
    expect(calls[1]).toMatchObject({ mode: "--session-id", model: "suite-old", home: null });
    expect(calls[2]).toEqual({ mode: "--resume", session: calls[1].session, model: null, home: null });
  } finally {
    await peer?.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    f.close();
  }
}, 10_000);

test("a Claude standby leaves the active suite account intact until takeover", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-suite-standby-")));
  const stateDir = join(root, "state");
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const clients: ControlClient[] = [];
  try {
    hub = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, claudeUsagePollMs: 20,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    const instanceId = readControl(stateDir)!.instanceId;
    const connect = async (label: string, used: number) => {
      const home = join(root, label), launchId = randomUUID();
      mkdirSync(home);
      writeFileSync(join(stateDir, claudeStateFile("claude-launch", "claude")), JSON.stringify({
        instanceId, launchId, suiteAccount: claudeSuiteAccount(label, home),
      }), { mode: 0o600 });
      const client = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", projectRoot: root, home, launchId, retainStandby: true });
      clients.push(client);
      const tag = homeTag(home);
      return { client, writeUsage: () => writeFileSync(join(stateDir, `claude-usage.${tag}.json`), JSON.stringify({
        peer: "claude", launchId, home: tag, at: Date.now(), rate_limits: { five_hour: { used_percentage: used, resets_at: Date.now() + 60_000 } },
      })) };
    };
    const active = await connect("work", 29);
    const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
    clients.push(person);
    const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
      expect(await untilReturnDeadline8000Sleep20AsyncP1(predicate, 2500)).toBe(true);
    };
    const rate = async (label: string) => (await person.request({ t: "budget" })).budget[`claude:${label}`]?.windows[0]?.used;
    await waitFor(() => hub!.bus.stateOf("claude") === "idle");
    const standby = await connect("personal", 46);
    expect(standby.client.standby).toBe(true);
    active.writeUsage();
    standby.writeUsage();
    await waitFor(async () => await rate("work") === 0.29);
    expect(await rate("personal")).toBeUndefined();
    expect(await person.request({ t: "peer_takeover", peer: "claude", standbyId: standby.client.standbyId })).toMatchObject({ ok: true });
    await waitFor(async () => await rate("personal") === 0.46);
  } finally {
    for (const client of clients) client.close();
    await hub?.stop();
    rmSync(root, { force: true, recursive: true });
  }
}, 10_000);
