import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { definitionOf } from "../src/adapters/registry.ts";
import { peerStartConfig, startModeOf } from "../src/hub/start-mode.ts";
import { launcherPreview } from "../src/cli/preview.ts";
import { jcodeTuiCauseMessage, runJcodeEntry, waitForJcodeTui } from "../src/adapters/definitions/native-cli-entry-jcode.ts";
import type { NativeCliEntryContext } from "../src/adapters/definitions/native-cli-entry-types.ts";
import { JcodePeer } from "../src/adapters/jcode.ts";
import { configureJcodeMcp, JCODE_MCP_FILE, JCODE_MCP_NAME } from "../src/cli/jcode-mcp.ts";
import { realPath } from "../src/hub/project.ts";
import { VERSION } from "../src/version.ts";

test("Jcode defaults to TUI and accepts a configured headless override (#464)", () => {
  const definition = definitionOf("jcode")!;
  expect(definition.start.forms).toEqual(["tui", "headless"]);
  expect(definition.start.defaultForm).toBe("tui");
  expect(startModeOf(undefined, "jcode")).toBe("tui");
  expect(startModeOf(peerStartConfig({ jcode: { start_mode: "headless" } }), "jcode")).toBe("headless");
  expect(definition.start).not.toHaveProperty("ownsTerminal");
});

test("Jcode dry preview describes top-level TUI without resolving a private socket or writing config (#464)", () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-jcode-tui-preview-"));
  try {
    const preview = launcherPreview("jcode", ["--dry-run"], root, join(root, "state"), false);
    expect(preview.mode).toBe("tui");
    expect(preview.args).toContain("--resume");
    expect(preview.args).not.toContain("connect");
    expect(preview.args).not.toContain("acp");
    expect(preview.unresolved.some(row => row.field === "ownedDaemon")).toBe(true);
    const headless = launcherPreview("jcode", ["--mode", "headless"], root, join(root, "state"), false);
    expect(headless.args).toContain("acp");
    expect(headless.args).toContain("--mcp-tools");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function entry(args: string[] = []) {
  const requests: Record<string, unknown>[] = [];
  let configured = 0, executed = 0;
  const context = {
    person: true, args, cwd: "/project", stateDir: "/state", cliDir: "/package/src/cli", unattendedEnv: false,
    definition: definitionOf("jcode"), projectConfig: () => ({}),
    fail: (message: string): never => { throw new Error(message); },
    connect: async () => ({ features: ["native_tui_launch"], request: async (message: Record<string, unknown>) => {
      requests.push(message);
      return message.t === "status" ? { status: { roster: [{ peer: "jcode", on: true }] } }
        : message.t === "peer_start" ? { ok: true, mode: "tui", opened: "fixture", command: "ahub jcode --mode tui" } : { ok: true };
    }, close() {} }),
    takeFlags: (argv: string[]) => ({ one: Object.fromEntries(argv.reduce<string[][]>((pairs, value, index) => index % 2 ? pairs : [...pairs, [value, argv[index + 1]!]], [])), rest: [], many: {} }),
    execWithEnv: (): never => { executed++; throw new Error("TUI must have a terminal"); },
    helpers: { startModeOf, readControl: () => undefined, qwenSessionId: () => true,
      configureJcodeMcp: () => { configured++; return { changed: false, tracked: false }; } },
  } as unknown as NativeCliEntryContext;
  return { context, requests, configured: () => configured, executed: () => executed };
}

test("Jcode default without a terminal requests the terminal provider before configuring native files (#464)", async () => {
  const fixture = entry();
  const before = { input: Object.getOwnPropertyDescriptor(process.stdin, "isTTY"), output: Object.getOwnPropertyDescriptor(process.stdout, "isTTY") };
  try {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    await runJcodeEntry(fixture.context);
    expect(fixture.requests.some(row => row.t === "peer_start" && row.peer === "jcode")).toBe(true);
    expect(fixture.requests.some(row => row.t === "start")).toBe(false);
    expect(fixture.configured()).toBe(0);
    expect(fixture.executed()).toBe(0);
  } finally {
    if (before.input) Object.defineProperty(process.stdin, "isTTY", before.input); else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (before.output) Object.defineProperty(process.stdout, "isTTY", before.output); else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
});

test("Jcode explicit headless retains its direct start and native policy (#464)", async () => {
  const fixture = entry(["--mode", "headless"]);
  await runJcodeEntry(fixture.context);
  expect(fixture.requests.find(row => row.t === "start")).toMatchObject({ peer: "jcode", args: { mode: "headless" } });
  expect(fixture.configured()).toBe(1);
  expect(fixture.executed()).toBe(0);
});


test("Jcode save wait binds the launch and announces once, without inducing any native turn (#464)", async () => {
  const binding = { launchId: "launch", sessionId: "session" }, requests: unknown[] = [], lines: unknown[] = [];
  const log = console.log; console.log = (...args) => { lines.push(args); };
  let polls = 0;
  try {
    const hub = { request: async (message: unknown) => { requests.push(message); return ++polls === 1
      ? { ok: true, state: "waiting", binding } : { ok: true, state: "ready", binding, launch: { cmd: "jcode", args: ["--resume", "session"], env: {} } }; } };
    const ready = await waitForJcodeTui(hub as never, message => { throw new Error(message); }, new AbortController().signal, {});
    expect(ready?.state).toBe("ready");
    expect(lines).toEqual([["jcode's TUI opens after its first hub turn; send it work, or Ctrl-C"]]);
    expect(requests).toEqual([{ t: "native_tui_launch", peer: "jcode", binding: undefined, args: {} }, { t: "native_tui_launch", peer: "jcode", binding, args: {} }]);
  } finally { console.log = log; }
});

test("Jcode save wait aborts without a cancel/stop request and refuses a changed binding (#464)", async () => {
  const abort = new AbortController(), calls: string[] = [];
  const hub = { request: async (message: {t: string}) => { calls.push(message.t); abort.abort(); return {}; } };
  expect(await waitForJcodeTui(hub as never, message => { throw new Error(message); }, abort.signal, {})).toBeUndefined();
  expect(calls).toEqual(["native_tui_launch"]);
  await expect(waitForJcodeTui({ request: async () => ({ ok: true, state: "ready", binding: { launchId: "other", sessionId: "session" } }) } as never,
    message => { throw new Error(message); }, new AbortController().signal, {}, { state: "waiting", binding: { launchId: "launch", sessionId: "session" } })).rejects.toThrow("launch changed");
});

test("Jcode TUI refuses borrowed authority and explicit nonterminal options before configuring files (#464)", async () => {
  const borrowed = entry(); borrowed.context.person = false;
  await expect(runJcodeEntry(borrowed.context)).rejects.toThrow("person-only");
  expect(borrowed.requests).toHaveLength(0); expect(borrowed.configured()).toBe(0);
  const explicit = entry(["--mode", "tui"]);
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  try {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    await expect(runJcodeEntry(explicit.context)).rejects.toThrow("in a terminal");
    expect(explicit.configured()).toBe(0); expect(explicit.requests.some(row => row.t === "peer_start")).toBe(false);
  } finally { if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor); else delete (process.stdin as {isTTY?: boolean}).isTTY; }
});

test("Jcode opens a saved bound TUI with the owned native environment only after a fresh check, without a managed terminal record (#464, #564)", async () => {
  const fixture = entry(), events: string[] = [], binding = { launchId: "launch", sessionId: "session" };
  const launch = { cmd: "jcode-wrapper", args: ["prefix", "--socket", "/owned/socket", "--resume", "session"], env: { JCODE_HOME: "/native/home", JCODE_SOCKET: "/owned/socket", JCODE_NO_TELEMETRY: "1" } };
  fixture.context.connect = async () => ({ features: ["native_tui_launch"], close() {}, request: async (message: { t: string; binding?: unknown }) => {
    events.push(message.t);
    if (message.t === "status") return { status: { instanceId: "hub-instance", roster: [{ peer: "jcode", on: true }] } };
    if (message.t === "native_tui_launch") {
      if (events.filter(event => event === "native_tui_launch").length > 1) expect(message.binding).toEqual(binding);
      return { ok: true, state: "ready", binding, launch };
    }
    return { ok: true };
  } } as never);
  fixture.context.helpers.readControl = () => ({ instanceId: "hub-instance" } as never);
  // As the real helper does for a definition without session.launchRecord (#564): Jcode has no managed terminal recovery.
  fixture.context.helpers.recordTerminalLaunch = async () => { events.push("record"); throw new Error("jcode: no managed terminal recovery adapter"); };
  fixture.context.helpers.childEnv = () => ({ PATH: "/fixture/bin" });
  fixture.context.execWithEnv = (cmd, args, env): never => {
    events.push("exec"); expect(cmd).toBe(launch.cmd); expect(args).toEqual(launch.args);
    expect(env).toEqual({ PATH: "/fixture/bin", ...launch.env }); throw new Error("fixture exec");
  };
  const before = { input: Object.getOwnPropertyDescriptor(process.stdin, "isTTY"), output: Object.getOwnPropertyDescriptor(process.stdout, "isTTY") };
  try {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    await expect(runJcodeEntry(fixture.context)).rejects.toThrow("fixture exec");
    expect(events).toEqual(["status", "start", "native_tui_launch", "native_tui_launch", "exec"]);
  } finally {
    if (before.input) Object.defineProperty(process.stdin, "isTTY", before.input); else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (before.output) Object.defineProperty(process.stdout, "isTTY", before.output); else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
});


test("Jcode headless print-command stays a pure offline preview for a person (#464)", async () => {
  const fixture = entry(["--mode", "headless", "--print-command"]), lines: unknown[] = [], log = console.log;
  fixture.context.helpers.launcherPreview = () => ({ mode: "headless", cmd: "jcode", args: ["acp"] } as never);
  fixture.context.connect = async () => { throw new Error("preview must not connect"); };
  console.log = (...args) => { lines.push(args); };
  try {
    await runJcodeEntry(fixture.context);
    expect(fixture.requests).toHaveLength(0); expect(fixture.configured()).toBe(0);
    expect(lines).toHaveLength(1); expect(JSON.parse((lines[0] as string[])[0]!)).toMatchObject({ mode: "headless" });
  } finally { console.log = log; }
});

test("the running hub's accepted headless start mode beats a tui file or default in the launcher (#559 N4)", async () => {
  const fixture = entry();
  fixture.context.helpers.readControl = () => ({ startModes: { jcode: "headless" } } as never);
  fixture.context.projectConfig = () => ({ peers: { jcode: { start_mode: "tui" } } }) as never;
  const logs: unknown[][] = [], log = console.log; console.log = (...row: unknown[]) => { logs.push(row); };
  try { await runJcodeEntry(fixture.context); } finally { console.log = log; }
  expect(fixture.requests.find(row => row.t === "start")).toMatchObject({ peer: "jcode", args: { mode: "headless" } });
  expect(fixture.requests.some(row => row.t === "peer_start" || row.t === "native_tui_launch")).toBe(false);
  expect(fixture.configured()).toBe(1); expect(fixture.executed()).toBe(0);
  expect(String(logs[0]?.[0])).toContain("headless");
});

test("a mismatched model or provider profile is named in the refusal (#559)", async () => {
  const before = { input: Object.getOwnPropertyDescriptor(process.stdin, "isTTY"), output: Object.getOwnPropertyDescriptor(process.stdout, "isTTY") };
  try {
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    for (const [flag, option] of [["--model", "--model"], ["--provider-profile", "--provider-profile"]] as const) {
      const fixture = entry([flag, "other"]);
      fixture.context.connect = async () => ({ features: ["native_tui_launch"], close() {}, request: async (message: Record<string, unknown>) => {
        fixture.requests.push(message);
        return message.t === "status" ? { status: { instanceId: "i", roster: [{ peer: "jcode", on: true }] } }
          : message.t === "native_tui_launch" ? { ok: false, option, error: "differs" } : { ok: true };
      } }) as never;
      await expect(runJcodeEntry(fixture.context)).rejects.toThrow(option);
      expect(fixture.executed()).toBe(0);
    }
  } finally {
    if (before.input) Object.defineProperty(process.stdin, "isTTY", before.input); else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (before.output) Object.defineProperty(process.stdout, "isTTY", before.output); else delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
});

test("--print-command names a mismatched session option, as the launch does (#574)", async () => {
  for (const option of ["--model", "--provider-profile", "--session-id"] as const) {
    const fixture = entry(["--print-command", option, "other"]);
    fixture.context.helpers.readControl = () => ({ features: ["native_tui_launch"] } as never);
    fixture.context.connect = async () => ({ features: ["native_tui_launch"], close() {}, request: async (message: Record<string, unknown>) => {
      fixture.requests.push(message);
      return message.t === "status" ? { status: { instanceId: "i", roster: [{ peer: "jcode", on: true }] } }
        : message.t === "native_tui_launch" ? { ok: false, option, error: "differs" } : { ok: true };
    } }) as never;
    await expect(runJcodeEntry(fixture.context)).rejects.toThrow(`a different ${option}`);
    expect(fixture.requests.some(row => row.t === "native_tui_launch")).toBe(true);
    expect(fixture.executed()).toBe(0); expect(fixture.configured()).toBe(0);
  }
});

// #1085: the launcher names the cause the daemon returned, with the next step, and falls back to the generic sentence for an older daemon that returns no code.
test("each TUI launch cause class gets its own launcher message and next step (#1085 AC1)", async () => {
  const fail = (message: string): never => { throw new Error(message); };
  const messages = new Map<string, string>();
  for (const code of ["launch_changed", "server_not_running", "socket_changed", "session_unknown", "session_proof_refused", "hub_busy", "not_running", "mcp_stale"]) {
    const message = jcodeTuiCauseMessage(code)!;
    expect(message).toBeString();
    expect(message).toMatch(/run ahub (stop jcode|jcode)|wait for/);
    expect(message).not.toMatch(/[\\/]|[0-9a-f]{8}-[0-9a-f]{4}/); // no path, no id
    expect(messages.has(message)).toBe(false); messages.set(message, code);
    await expect(waitForJcodeTui({ request: async () => ({ ok: false, code }) } as never, fail, new AbortController().signal, {})).rejects.toThrow(message);
  }
  expect(jcodeTuiCauseMessage("something else")).toBeUndefined();
  expect(jcodeTuiCauseMessage(undefined)).toBeUndefined();
  // An older daemon sends no code: the old generic sentence stands.
  await expect(waitForJcodeTui({ request: async () => ({ ok: false, error: "owned Jcode launch or saved session could not be verified; details withheld" }) } as never, fail, new AbortController().signal, {}))
    .rejects.toThrow("Jcode launch changed or its native saved session is unavailable; retry from a terminal");
});

test("a restored headless Jcode gets the stop-and-start instruction instead of the generic failure (#1085 AC2)", async () => {
  const fail = (message: string): never => { throw new Error(message); };
  const instruction = "jcode is running headless after recovery; run ahub stop jcode, then ahub jcode to get its TUI back";
  for (const code of ["launch_changed", "server_not_running", "socket_changed", "session_unknown", "session_proof_refused"]) {
    expect(jcodeTuiCauseMessage(code, true)).toContain(instruction);
    await expect(waitForJcodeTui({ request: async () => ({ ok: false, code, resumed: true }) } as never, fail, new AbortController().signal, {})).rejects.toThrow(instruction);
  }
  // The same code without a resumed session keeps its own step.
  expect(jcodeTuiCauseMessage("session_proof_refused", false)).not.toContain("headless after recovery");
  // The confirm step and --print-command name the cause too.
  const entryFixture = entry(["--print-command"]);
  entryFixture.context.connect = async () => ({ features: ["native_tui_launch"], request: async (message: Record<string, unknown>) =>
    message.t === "status" ? { status: { roster: [{ peer: "jcode", on: true }] } } : { ok: false, code: "socket_changed" }, close() {} }) as never;
  entryFixture.context.helpers.readControl = (() => ({ features: ["native_tui_launch"], startModes: { jcode: "tui" } })) as never;
  await expect(runJcodeEntry(entryFixture.context)).rejects.toThrow(jcodeTuiCauseMessage("socket_changed")!);
});

test("Jcode headless uses the running hub's exact MCP entry with both scripts present (#2163)", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-jcode-target-")));
  const stateDir = join(cwd, "state"), home = join(cwd, "home"), file = join(cwd, JCODE_MCP_FILE);
  const plugin = join(cwd, "plugins/agent-hub"), pluginBundle = join(plugin, "server.js"), launcher = join(plugin, "relay-launcher.js");
  try {
    mkdirSync(plugin, { recursive: true }); writeFileSync(pluginBundle, ""); writeFileSync(launcher, "");
    mkdirSync(home); writeFileSync(join(home, "mcp.json"), "{}");
    mkdirSync(join(cwd, ".jcode")); writeFileSync(file, JSON.stringify({ servers: { other: { command: "keep" } } }));
    configureJcodeMcp(cwd, stateDir, pluginBundle); // A newer CLI already wrote the relay entry.
    const { context } = entry(["--mode", "headless"]);
    context.cwd = cwd; context.stateDir = stateDir; context.helpers.configureJcodeMcp = configureJcodeMcp;
    const status: { roster: { peer: string; on: boolean }[]; pluginBundle: string; version: string; mcpExecutable?: string } =
      { roster: [{ peer: "jcode", on: true }], pluginBundle, version: "0.61.0" };
    let starts = 0;
    context.connect = async () => ({ close() {}, request: async (message: { t: string }) => {
      if (message.t === "status") return { status };
      expect(message.t).toBe("start");
      const { servers } = JSON.parse(readFileSync(file, "utf8"));
      expect(servers.other).toEqual({ command: "keep" });
      // Independent of the writer: the 0.61.0 daemon checks even property order with JSON.stringify.
      const target = status.mcpExecutable
        ? { command: status.mcpExecutable, args: ["mcp-server"] }
        : { command: "bun", args: ["run", status.version === "0.61.0" ? pluginBundle : launcher] };
      const expected = { ...target, shared: false,
        env: { AGENTHUB_MODE: "tools", AGENTHUB_DELIVERY_ONLY: "true", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd } };
      expect(JSON.stringify(servers[JCODE_MCP_NAME])).toBe(JSON.stringify(expected));
      const peer = new JcodePeer({ command: [process.execPath, join(import.meta.dir, "fakes/jcode-agent.ts")], cwd, home });
      try { await peer.start(); expect(peer.state).toBe("idle"); starts++; }
      finally { await peer.stop(); }
      return { ok: true };
    } } as never);
    for (const version of ["0.61.0", "0.62.0", VERSION]) { status.version = version; await runJcodeEntry(context); }
    status.mcpExecutable = join(cwd, "retained hub");
    await runJcodeEntry(context);
    const before = readFileSync(file, "utf8");
    status.mcpExecutable = "relative/ahub";
    await expect(runJcodeEntry(context)).rejects.toThrow("cannot verify the running hub's MCP executable");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(starts).toBe(4);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 30_000);

test("Jcode refuses an unverified target or project override before rewriting a working entry or starting (#2163)", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-jcode-refusal-")));
  try {
    const { context } = entry(["--mode", "headless"]), pluginBundle = join(cwd, "plugins/agent-hub/server.js");
    context.cwd = cwd; context.stateDir = join(cwd, "state"); context.helpers.configureJcodeMcp = configureJcodeMcp;
    configureJcodeMcp(cwd, context.stateDir, pluginBundle);
    const file = join(cwd, JCODE_MCP_FILE), before = readFileSync(file, "utf8");
    let starts = 0;
    const run = (version: unknown, bundle: unknown) => {
      context.connect = async () => ({ close() {}, request: async (message: { t: string }) => {
        if (message.t === "status") return { status: { roster: [{ peer: "jcode", on: true }], version, pluginBundle: bundle } };
        starts++; return { ok: true };
      } } as never);
      return runJcodeEntry(context);
    };
    for (const version of [undefined, null, "bad", "0.62.0-rc.1", "99.0.0"]) {
      await expect(run(version, pluginBundle)).rejects.toThrow("CLI matching the daemon version");
    }
    for (const bundle of [undefined, "relative/server.js", "/tmp/other.js"]) {
      await expect(run("0.61.0", bundle)).rejects.toThrow("CLI matching the daemon version");
    }
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { [JCODE_MCP_NAME]: {} } }));
    await expect(run("0.61.0", pluginBundle)).rejects.toThrow("overrides");
    expect(starts).toBe(0); expect(readFileSync(file, "utf8")).toBe(before);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

// #2495: the caller kind is a parameter, so one process covers every caller and daemon pair.
test("a compiled or package CLI writes the entry a package daemon accepts, and refuses what it cannot verify (#2495)", async () => {
  const { jcodeMcpReady } = await import("../src/adapters/definitions/native-cli-jcode-mcp.ts");
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-jcode-2495-")));
  const stateDir = join(cwd, "state"), file = join(cwd, JCODE_MCP_FILE);
  const plugin = join(cwd, "plugins/agent-hub"), bundle = join(plugin, "server.js"), launcher = join(plugin, "relay-launcher.js");
  const noBun: { compiled: boolean; bun: () => string | undefined } = { compiled: true, bun: () => undefined };
  const compiled: typeof noBun = { compiled: true, bun: () => "/usr/bin/bun" }, pkg: typeof noBun = { compiled: false, bun: () => "/usr/bin/bun" };
  const run = (target: Record<string, unknown>, caller = compiled) =>
    configureJcodeMcp(cwd, stateDir, { version: VERSION, pluginBundle: bundle, fallback: "/nowhere/server.js", ...target }, false, caller);
  const reset = (servers: Record<string, unknown> = { other: { command: "keep" } }) => {
    mkdirSync(join(cwd, ".jcode"), { recursive: true }); writeFileSync(file, JSON.stringify({ servers }));
  };
  const refused = (target: Record<string, unknown>, text: string, caller = compiled) => {
    const before = readFileSync(file, "utf8");
    expect(() => run(target, caller)).toThrow(text);
    expect(readFileSync(file, "utf8")).toBe(before);
  };
  try {
    mkdirSync(plugin, { recursive: true }); writeFileSync(bundle, ""); writeFileSync(launcher, "");
    const wanted = (script: string) => ({ command: "bun", args: ["run", script], shared: false,
      env: { AGENTHUB_MODE: "tools", AGENTHUB_DELIVERY_ONLY: "true", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd } });
    // Both callers against a package daemon: the daemon's own ready check accepts the entry.
    for (const caller of [compiled, pkg]) {
      reset(); run({}, caller);
      const servers = JSON.parse(readFileSync(file, "utf8")).servers;
      expect(servers.other).toEqual({ command: "keep" });
      expect(JSON.stringify(servers[JCODE_MCP_NAME])).toBe(JSON.stringify(wanted(launcher)));
      expect(jcodeMcpReady(cwd, stateDir, bundle)).toBe(true);
    }
    // Before 0.62.0 the script is server.js.
    reset(); run({ version: "0.61.0" });
    expect(JSON.parse(readFileSync(file, "utf8")).servers[JCODE_MCP_NAME].args).toEqual(["run", bundle]);
    // A stale owned entry from 0.69.0 (the compiled caller's own executable) is rewritten.
    reset({ other: { command: "keep" }, [JCODE_MCP_NAME]: { ...wanted(launcher), command: "/old/ahub", args: ["mcp-server"] } });
    run({ version: "0.69.0" });
    expect(jcodeMcpReady(cwd, stateDir, bundle)).toBe(true);
    // A compiled daemon's advertised executable still wins for both callers.
    for (const caller of [compiled, pkg]) {
      reset(); run({ mcpExecutable: "/opt/ahub" }, caller);
      expect(JSON.parse(readFileSync(file, "utf8")).servers[JCODE_MCP_NAME].command).toBe("/opt/ahub");
    }
    // Negative controls leave the file byte-identical.
    reset();
    for (const caller of [compiled, pkg]) for (const bad of ["relative/ahub", null, 5, ""]) refused({ mcpExecutable: bad }, "MCP executable", caller);
    refused({ pluginBundle: "/$bunfs/plugins/agent-hub/server.js" }, "compiled executable");
    const gone = join(cwd, "gone/plugins/agent-hub/server.js");
    refused({ pluginBundle: gone }, "not a readable file");
    refused({}, "Bun was not found", noBun);
    for (const version of [null, "bad", "0.12.0", "99.0.0"]) refused({ version }, "CLI matching the daemon version");
    refused({ pluginBundle: undefined, version: undefined }, "no plugin files of its own"); // first-time path has no own copy to fall back on
    reset({ [JCODE_MCP_NAME]: { command: "x", env: { AGENTHUB_MODE: "other" } } });
    refused({}, "foreign MCP entry");
    // A package CLI keeps its first-time fallback.
    reset(); run({ version: undefined, pluginBundle: undefined }, pkg);
    expect(JSON.parse(readFileSync(file, "utf8")).servers[JCODE_MCP_NAME].args).toEqual(["run", join(dirname("/nowhere/server.js"), "relay-launcher.js")]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
