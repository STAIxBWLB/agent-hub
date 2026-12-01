import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfiguredAdapters } from "../src/adapters/configured-adapter-policy.ts";
import { pullDeclarationOf } from "../src/adapters/configured-pull.ts";
import { loadPresets, pullRegistrationChecks, registrationText, type AgentPreset } from "../src/adapters/presets.ts";
import { createProjectAdapterCatalog, KNOWN_PEERS } from "../src/adapters/registry.ts";
import { runAgentsAdd } from "../src/cli/agents-presets.ts";
import { configuredPullEnv, runConfiguredPullEntry } from "../src/adapters/configured-pull-entry.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon, type HubConfig } from "../src/hub/daemon.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [];
const savedPath = process.env.PATH, savedHome = process.env.HOME;
afterEach(() => { process.env.PATH = savedPath; if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const TUI = join(import.meta.dir, "fakes/pull-tui.ts");
const kinds = [...KNOWN_PEERS];
const pull = (extra: Record<string, unknown> = {}) => ({ fixture: { transport: "pull", command: process.execPath, args: [TUI, "/tmp/unused"], displayName: "Fixture TUI", roles: ["implementer"], versionArgs: ["--version"], ...extra } });

function scratch() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-pull-1809-")));
  roots.push(root);
  const project = join(root, "project"); mkdirSync(project);
  expect(hubGitSync(["init", "-q", project], { encoding: "utf8" }).status).toBe(0);
  return { root, project };
}

async function hub(project: string, root: string, adapters: unknown, roster = true) {
  const config: HubConfig = { ...DEFAULT_CONFIG, adapters: adapters as HubConfig["adapters"], roster: { fixture: roster }, roles: { ...DEFAULT_CONFIG.roles, fixture: ["implementer"] }, batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } };
  const stateDir = join(root, "state");
  const daemon = await startDaemon({ cwd: project, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  return { daemon, stateDir };
}

test("#1809 AC5 a pull declaration refuses a reviewer, tasks: true and every privileged field, and accepts tasks: false or none", () => {
  expect(() => readConfiguredAdapters(pull({ roles: ["reviewer"] }), kinds)).toThrow("cannot be a reviewer");
  expect(() => readConfiguredAdapters(pull({ roles: ["implementer", "reviewer"] }), kinds)).toThrow("reviewer");
  expect(() => readConfiguredAdapters(pull({ roles: ["conductor"] }), kinds)).toThrow();
  expect(() => readConfiguredAdapters(pull({ tasks: true }), kinds)).toThrow("#1809");
  expect(() => readConfiguredAdapters(pull({ tasks: "yes" }), kinds)).toThrow("#1809");
  expect(() => readConfiguredAdapters(pull({ trust: { onPrem: true } }), kinds)).toThrow("unknown or privileged");
  expect(() => readConfiguredAdapters(pull({ args: ["--attach"] }), kinds)).toThrow("selectors");
  expect(() => readConfiguredAdapters(pull({ versionArgs: [] }), kinds)).toThrow("versionArgs");
  const [accepted] = readConfiguredAdapters(pull({ tasks: false }), kinds);
  expect(accepted?.type).toBe("pull");
  expect(readConfiguredAdapters(pull(), kinds)[0]?.type).toBe("pull");
  const catalog = createProjectAdapterCatalog(pull());
  const definition = catalog.definitionOf("fixture")!;
  expect(definition).toMatchObject({ transport: "ws-pull", tasks: false, defaultOnRoster: false, trust: { onPrem: false, hubSandboxed: false } });
  expect(definition.attach?.pullOnlyForms).toEqual(["tui"]);
  expect(definition.start.conductorStartable).toBe(false);
  expect(pullDeclarationOf(definition)?.command).toBe(process.execPath);
  expect(pullDeclarationOf(catalog.definitionOf("codex"))).toBeUndefined();
});

test("#1809 AC5 a pull peer reads its inbox but cannot own a task, however the task names it", async () => {
  const { root, project } = scratch();
  const { daemon, stateDir } = await hub(project, root, pull());
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: project });
  let peer: ControlClient | undefined;
  try {
    peer = await ControlClient.connect(stateDir, { role: "peer", peer: "fixture", channel: false });
    for (let i = 0; i < 300 && daemon.bus.peers.get("fixture")?.state !== "idle"; i++) await Bun.sleep(10);
    expect(daemon.bus.peers.get("fixture")?.state).toBe("idle");
    daemon.bus.publish(newEnvelope("user", "pull-only delivery", { to: ["fixture"] }));
    expect((await peer.request({ t: "inbox" })).envs.some((env: any) => env.body === "pull-only delivery")).toBe(true);
    const op = async (client: ControlClient, name: string, args: unknown) => (await client.request({ t: "task", op: name, args }));
    const named = await op(person, "hub_task_propose", { title: "named a pull peer", class: "implement", owner: "fixture", refs: { paths: ["a.txt"] } });
    const claimed = await op(peer, "hub_task_propose", { title: "claimed by a pull peer", class: "implement", owner: "fixture", refs: { paths: ["b.txt"] } });
    for (const reply of [named, claimed]) { expect(String(reply.text)).toContain("owner none"); expect(String(reply.text)).toContain("fixture was not assigned (policy)"); }
    const assigned = await op(person, "hub_task_assign", { id: 1, peer: "fixture" });
    expect(JSON.stringify(assigned)).toContain("owns no task");
    const list = String((await op(person, "hub_task_list", {})).text);
    expect(list).not.toContain('"owner":"fixture"');
    const status = (await person.request({ t: "status" })).status;
    expect(status.configuredAdapters).toContain("fixture");
  } finally { peer?.close(); person.close(); await daemon.stop(); }
}, 30_000);

/** Runs the fixture TUI the way `ahub <kind>` does: the launcher's command, arguments and environment, with the TUI's output read from a file. */
async function launch(adapters: unknown, options: { roster?: boolean; raw?: string[]; message?: string } = {}) {
  const { root, project } = scratch();
  const out = join(root, "tui-out.json");
  const declared = (adapters as Record<string, { args: string[] }>).fixture!;
  declared.args = [TUI, out];
  const { daemon, stateDir } = await hub(project, root, adapters, options.roster ?? true);
  const catalog = createProjectAdapterCatalog(adapters);
  const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const printed: string[] = [], warned: string[] = [];
  const connect = async () => ControlClient.connect(stateDir, { role: "console", projectRoot: project });
  const log = console.log; console.log = (line?: unknown) => { printed.push(String(line)); };
  const result = await runConfiguredPullEntry({ kind: "fixture", raw: options.raw ?? [], catalog, projectRoot: project, stateDir, env: { ...process.env, AGENTHUB_MODE: "tools", AGENTHUB_CHANNEL: "1", AGENTHUB_PEER_ID: "claude", AGENTHUB_UNATTENDED: "1" },
    declared: pullDeclarationOf(catalog.definitionOf("fixture"))!, connect, warn: text => warned.push(text),
    run: async (command, args, env) => {
      calls.push({ command, args, env });
      if (options.message) void (async () => {
        for (let i = 0; i < 300 && daemon.bus.peers.get("fixture")?.state !== "idle"; i++) await Bun.sleep(10);
        daemon.bus.publish(newEnvelope("user", options.message!, { to: ["fixture"] }));
      })();
      // the daemon runs in this process, so the TUI is an asynchronous child
      const child = Bun.spawn([command, ...args], { cwd: project, env, stdout: "ignore", stderr: "ignore" });
      return await child.exited;
    } }).then(code => ({ code }), error => ({ error: (error as Error).message })).finally(() => { console.log = log; });
  return { root, project, out, daemon, calls, printed, warned, result, stop: () => daemon.stop() };
}

test("#1809 AC4 ahub <kind> starts the TUI with the kind's identity and the TUI reads its inbox and calls a hub tool through the bridge", async () => {
  const run = await launch(pull(), { message: "message for the pull kind" });
  try {
    expect(run.result).toEqual({ code: 0 });
    expect(run.calls).toHaveLength(1);
    const env = run.calls[0]!.env;
    // the person's own terminal env is scrubbed of other identities and of the tools socket mode, and carries the project
    expect(env.AGENTHUB_PEER_ID).toBe("fixture");
    expect(env.AGENTHUB_MODE).toBeUndefined(); expect(env.AGENTHUB_CHANNEL).toBeUndefined(); expect(env.AGENTHUB_UNATTENDED).toBeUndefined();
    expect(env.AGENTHUB_PROJECT_DIR).toBe(run.project);
    expect(run.warned.join("\n")).toContain("pull-only TUI");
    const seen = JSON.parse(readFileSync(run.out, "utf8"));
    if (seen.connected !== "fixture") throw new Error(`the bridge did not attach as fixture: ${seen.diagnostics}`);
    expect(seen.inbox.error).toBe(false);
    expect(seen.inbox.text).toContain("message for the pull kind");
    if (seen.status.error) throw new Error(`hub_task_list failed: ${seen.status.text}`);
  } finally { await run.stop(); }
}, 40_000);

test("#1809 AC4 the same binary without the launcher has no identity and every hub tool is refused", async () => {
  const run = await launch(pull());
  try {
    // A TUI whose registered bridge runs in tools mode and was not started by ahub has no AGENTHUB_PEER_ID: the refusal that exists today.
    const out = join(run.root, "unlaunched.json");
    const env: NodeJS.ProcessEnv = { ...process.env, AGENTHUB_STATE_DIR: join(run.root, "state"), AGENTHUB_PROJECT_DIR: run.project, AGENTHUB_MODE: "tools" };
    delete env.AGENTHUB_PEER_ID; delete env.AGENTHUB_CHANNEL;
    expect(await Bun.spawn([process.execPath, TUI, out], { cwd: run.project, env, stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
    const seen = JSON.parse(readFileSync(out, "utf8"));
    expect(seen.connected).toBeNull();
    expect(seen.inbox.error).toBe(true); expect(seen.status.error).toBe(true);
    expect(seen.inbox.text + seen.status.text).toContain("not started by the hub");
    expect(run.daemon.bus.peers.get("fixture")?.state ?? "offline").not.toBe("idle");
  } finally { await run.stop(); }
}, 40_000);

test("#1809 AC4 the launcher refuses an off-roster kind, a kind the hub has not loaded and a missing binary, and a preview launches nothing", async () => {
  const off = await launch(pull(), { roster: false });
  try { expect(off.result).toEqual({ error: expect.stringContaining("off roster") }); expect(off.calls).toEqual([]); } finally { await off.stop(); }
  const preview = await launch(pull(), { raw: ["--print-command", "--model", "x"] });
  try {
    expect(preview.result).toEqual({ code: 0 }); expect(preview.calls).toEqual([]);
    const shown = JSON.parse(preview.printed[0]!);
    expect(shown).toMatchObject({ mode: "tui", peer: "fixture", writes: false }); expect(shown.args).toContain("--model");
  } finally { await preview.stop(); }
  const missing = await launch({ fixture: { ...pull().fixture, command: join(tmpdir(), "ahub-no-such-tui-1809") } });
  try { expect(missing.result).toEqual({ error: expect.stringContaining("version probe") }); expect(missing.calls).toEqual([]); } finally { await missing.stop(); }
  const env = configuredPullEnv("fixture", { PATH: "/bin", AGENTHUB_PEER_ID: "codex", CODEX_THREAD_ID: "t" }, "/state", "/project");
  expect(env).toMatchObject({ AGENTHUB_PEER_ID: "fixture", AGENTHUB_STATE_DIR: "/state", AGENTHUB_PROJECT_DIR: "/project" });
  expect(env.CODEX_THREAD_ID).toBeUndefined();
}, 60_000);

const presetFixture = (home: string): AgentPreset => ({ id: "fixture", displayName: "Fixture CLI", executable: "fixture-tui", versionArgs: ["--version"],
  mcp: { add: ["fixture-tui", "mcp", "add", "{name}", "{command}", "{args}"], check: { file: "~/.fixture/settings.json", key: "mcpServers" } }, recorded: "fixture", status: "untested", receipt: null });

test("#1809 AC6 agents add --pull writes a pull declaration inside .agenthub, prints the registration and changes nothing else", () => {
  const { root, project } = scratch();
  const home = join(root, "home"); mkdirSync(home);
  const bin = join(root, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "fixture-tui"), "#!/bin/sh\necho fixture-tui 2.0.0\n", { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`; process.env.HOME = home;
  const preset = presetFixture(home);
  const before = readdirSync(root).sort();
  const failures: string[] = [], out: string[] = [], log = console.log;
  console.log = (line?: unknown) => { out.push(String(line)); };
  try { runAgentsAdd(["fixture", "--pull"], project, (message: string): never => { failures.push(message); throw new Error(message); }, [preset]); } finally { console.log = log; }
  expect(failures).toEqual([]);
  expect(readdirSync(root).sort()).toEqual(before);
  expect(readdirSync(home)).toEqual([]);
  expect(readdirSync(project).sort()).toEqual([".agenthub", ".git"]);
  const written = JSON.parse(readFileSync(join(project, ".agenthub/config.local.json"), "utf8")).adapters.fixture;
  expect(written).toEqual({ transport: "pull", command: join(bin, "fixture-tui"), args: [], displayName: "Fixture CLI", roles: ["implementer", "verifier"], versionArgs: ["--version"], tasks: false, preset: "fixture" });
  expect(() => readConfiguredAdapters({ fixture: written }, kinds)).not.toThrow();
  const text = out.join("\n");
  expect(text).toContain(registrationText(preset, process.execPath, join(import.meta.dir, "../plugins/agent-hub/server.js")));
  expect(text).toContain("wrote nothing outside .agenthub");
});

test("#1809 AC6 doctor reports a missing registration and is satisfied by a present one", () => {
  const { root } = scratch();
  const home = join(root, "home"); mkdirSync(join(home, ".fixture"), { recursive: true });
  const preset = presetFixture(home);
  const adapters = { fixture: { transport: "pull", preset: "fixture" }, acp: { transport: "acp", preset: "fixture" }, plain: { transport: "pull" } };
  const missing = pullRegistrationChecks(adapters, home, [preset]);
  expect(missing).toEqual([{ kind: "fixture", preset: "fixture", state: "missing", command: registrationText(preset, process.execPath, join(import.meta.dir, "../plugins/agent-hub/server.js")) }]);
  expect(missing[0]!.command).toContain("'mcp' 'add' 'agent-hub'");
  writeFileSync(join(home, ".fixture/settings.json"), JSON.stringify({ mcpServers: { other: {} } }));
  expect(pullRegistrationChecks(adapters, home, [preset])[0]?.state).toBe("missing");
  writeFileSync(join(home, ".fixture/settings.json"), JSON.stringify({ mcpServers: { "agent-hub": {} } }));
  expect(pullRegistrationChecks(adapters, home, [preset])[0]?.state).toBe("present");
  writeFileSync(join(home, ".fixture/settings.json"), "{ not json");
  expect(pullRegistrationChecks(adapters, home, [preset])[0]?.state).toBe("unknown");
  // the shipped presets: copilot-style add:null prints where the entry goes, others fill every placeholder
  for (const shipped of loadPresets()) {
    const text = registrationText(shipped, "/bun", "/bridge.js");
    expect(text).not.toContain("{"); expect(text).toContain("/bridge.js");
  }
  expect(registrationText(loadPresets().find(row => row.id === "opencode")!, "/bun", "/bridge.js")).toContain("opencode.json");
});
