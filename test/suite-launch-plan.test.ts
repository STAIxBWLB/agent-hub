import { until3000MsAt10Ms, untilExpectDeadlineTimeoutSleep10AsyncP1 } from "./helpers/until.ts";
import { ClaudeImplementerPeer } from "../src/adapters/claude-implementer.ts";
import { newEnvelope } from "../src/hub/envelope.ts";

import { AcpPeer } from "../src/adapters/acp.ts";
import { randomUUID } from "node:crypto";
import { prepareClaudeTerminalLaunch } from "../src/adapters/definitions/native-cli-entry-claude.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySuiteLaunchPlan, prepareQwenTerminalSuitePlan, readSuiteLaunchPlan } from "../src/adapters/definitions/native-suite-launch.ts";
import { readProcessTable } from "../src/hub/child-process.ts";
import { shellQuote } from "../src/cli/shell-quote.ts";
import { applyManagedPiLaunch, buildPiLaunch } from "../src/pi/launch.ts";
import { ControlClient } from "../src/hub/control-client.ts";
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

test("a governor timeout stops the placement helper in the governor process group", async () => {
  const f = fixture(null, [
    "/bin/sleep 5 &",
    'printf "%s" "$!" > "$PWD/placement-pid"',
    "wait",
  ]);
  try {
    expect(await readSuiteLaunchPlan("claude", f.cwd, [], f.env)).toEqual({ status: "timeout" });
    const helper = Number(readFileSync(join(f.cwd, "placement-pid"), "utf8"));
    expect(helper).toBeGreaterThan(0);
    await untilExpectDeadlineTimeoutSleep10AsyncP1(async () => {
      const rows = await readProcessTable();
      return !!rows && !rows.some(row => row.pid === helper);
    }, "governor placement helper exits");
  } finally { f.close(); }
});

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
    expect(notices).toEqual(Array(4).fill(expect.stringContaining("resumes in the launcher's home")));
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

test("#1970 a terminal Qwen home preset reaches the planner, so no suite account is planned for it", async () => {
  const f = fixture({ contract: 1, env: { QWEN_HOME: "/suite/work" }, args: [], account: "work", off: false }, skipQwenPreset);
  try {
    const log: string[] = [];
    const preset = await prepareQwenTerminalSuitePlan(f.cwd, [], { ...f.env, QWEN_HOME: "/daemon/home" }, line => log.push(line), true);
    expect(preset).toEqual({ env: {}, args: [], account: null });
    expect(log).toEqual([]);
    const presetOnly = await prepareQwenTerminalSuitePlan(f.cwd, [], f.env, line => log.push(line), true);
    expect(presetOnly).toEqual({ env: {}, args: [], account: null });
    expect(log).toEqual([]);
    const none = await prepareQwenTerminalSuitePlan(f.cwd, [], { ...f.env, QWEN_HOME: "/daemon/home" }, line => log.push(line));
    expect(none).toEqual({ env: {}, args: [], account: null, notice: expect.stringContaining("resumes in the launcher's home") });
  } finally { f.close(); }
});

test("#1970 a preset native home still reports the suppressed suite home", async () => {
  const f = fixture({ contract: 1, env: { CLAUDE_CONFIG_DIR: "/suite/work" }, args: [], account: "work", off: false });
  try {
    const notices: string[] = [];
    const launch = await prepareClaudeTerminalLaunch(f.cwd, [], { ...f.env, CLAUDE_CONFIG_DIR: "/launcher/home" }, line => notices.push(line));
    expect(launch.env.CLAUDE_CONFIG_DIR).toBe("/launcher/home");
    expect(notices).toEqual([expect.stringContaining("resumes in the launcher's home")]);
  } finally { f.close(); }
});
