import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPresets, presetRows, type AgentPreset } from "../src/adapters/presets.ts";
import { readConfiguredAdapters } from "../src/adapters/configured-adapter-policy.ts";
import { KNOWN_PEERS } from "../src/adapters/registry.ts";
import { ADAPTER_API } from "../src/adapters/adapter-api.ts";
import { validateExternalDefinition } from "../src/adapters/external-modules.ts";
import { runAgentsAdd, runAgentsPresets } from "../src/cli/agents-presets.ts";
import { DEFAULT_CONFIG, startDaemon, type HubConfig } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import type { Envelope } from "../src/hub/envelope.ts";

const roots: string[] = [];
const savedPath = process.env.PATH;
afterEach(() => { process.env.PATH = savedPath; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A scratch git project plus a bin directory on PATH that holds `fixture-acp`: a launcher for the repository's fake ACP server that prints a version for `--version`. */
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-presets-1809-")));
  roots.push(root);
  const bin = join(root, "bin"), project = join(root, "project");
  mkdirSync(bin); mkdirSync(project);
  expect(hubGitSync(["init", "-q", project], { encoding: "utf8" }).status).toBe(0);
  const launcher = join(bin, "fixture-acp");
  writeFileSync(launcher, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "fixture-acp 1.0.0"; exit 0; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, "fakes/acp-server.ts"))} "$@"\n`);
  chmodSync(launcher, 0o755);
  process.env.PATH = `${bin}:${savedPath}`;
  const preset: AgentPreset = { id: "fixture", displayName: "Fixture ACP", executable: "fixture-acp", acp: { args: ["--agent-name", "Fixture ACP", "--agent-version", "1.0.0"], identity: { name: "Fixture ACP" } },
    versionArgs: ["--version"], mcp: { add: null, check: { file: "~/x.json", key: "mcpServers" } }, recorded: "fixture", status: "untested", receipt: null };
  const localFile = join(project, ".agenthub", "config.local.json");
  const add = (args: string[], presets: readonly AgentPreset[] = [preset]) => {
    const failures: string[] = [];
    const out: string[] = [];
    const log = console.log; console.log = (line?: unknown) => { out.push(String(line)); };
    try { runAgentsAdd(args, project, (message: string): never => { failures.push(message); throw new Error(message); }, presets); }
    catch (error) { if (!failures.length) throw error; }
    finally { console.log = log; }
    return { failures, out: out.join("\n") };
  };
  return { root, bin, project, preset, localFile, add };
}

test("#1809 AC1 the shipped presets list every preset with a status, and a preset without a receipt file is untested", () => {
  const presets = loadPresets();
  expect(presets.map(preset => preset.id)).toEqual(["gemini", "opencode", "kiro", "copilot"]);
  const rows = presetRows(presets);
  expect(rows.map(row => row.status)).toEqual(["untested", "untested", "untested", "untested"]);
  expect(rows.find(row => row.id === "copilot")?.acp).toBe(false);
  // a row that says verified is untested unless its receipt file exists; with the file it is verified
  const claimed: AgentPreset = { ...presets[0]!, status: "verified", receipt: "docs/verification/does-not-exist-1809.md" };
  expect(presetRows([claimed])[0]?.status).toBe("untested");
  expect(presetRows([{ ...claimed, receipt: "docs/verification/2026-10-02-0.12.3.md" }])[0]?.status).toBe("verified");
  expect(presetRows([{ ...claimed, receipt: "../package.json" }])[0]?.status).toBe("untested");
  expect(presetRows([{ ...claimed, receipt: "/etc/hosts" }])[0]?.status).toBe("untested");
  expect(presetRows([{ ...claimed, receipt: "package.json" }])[0]?.status).toBe("untested");
  // the loader refuses an unknown field and a repeated id, so a typo never becomes a launch line
  expect(() => loadPresets({ schemaVersion: 1, presets: [{ ...presets[0], surprise: 1 }] })).toThrow("unknown field");
  expect(() => loadPresets({ schemaVersion: 1, presets: [presets[0], presets[0]] })).toThrow("repeated");
});

test("#1809 AC2 add writes a declaration the configured-kind validation accepts unchanged", () => {
  const f = fixture();
  const result = f.add(["fixture"]);
  expect(result.failures).toEqual([]);
  const written = JSON.parse(readFileSync(f.localFile, "utf8")) as { adapters: Record<string, unknown> };
  expect(written.adapters.fixture).toEqual({ transport: "acp", command: join(f.bin, "fixture-acp"), args: ["--agent-name", "Fixture ACP", "--agent-version", "1.0.0"], displayName: "Fixture ACP", roles: ["implementer", "verifier"], identity: { name: "Fixture ACP", version: "1.0.0" }, preset: "fixture" });
  expect(() => readConfiguredAdapters(written.adapters, [...KNOWN_PEERS])).not.toThrow();
  // another kind name next to it keeps the first and other keys of the file
  writeFileSync(f.localFile, JSON.stringify({ ...written, roster: { fixture: true } }));
  expect(f.add(["fixture", "--as", "fixture-two"]).failures).toEqual([]);
  const again = JSON.parse(readFileSync(f.localFile, "utf8")) as { adapters: Record<string, unknown>; roster: unknown };
  expect(Object.keys(again.adapters).sort()).toEqual(["fixture", "fixture-two"]);
  expect(again.roster).toEqual({ fixture: true });
});

test("#1809 AC2 add refuses an existing kind, a missing executable, no launch line, a reserved kind and an unreadable file, and writes nothing", () => {
  const f = fixture();
  expect(f.add(["fixture"]).failures).toEqual([]);
  const before = readFileSync(f.localFile, "utf8");
  expect(f.add(["fixture"]).failures[0]).toContain("already exists");
  expect(f.add(["fixture", "--as", "codex"]).failures[0]).toContain("collides with a builtin");
  expect(f.add(["nope"]).failures[0]).toContain("unknown preset");
  // --pull (hub task 1225) writes a pull kind; it refuses an existing kind like any add
  expect(f.add(["fixture", "--pull"]).failures[0]).toContain("already exists");
  expect(f.add([]).failures[0]).toContain("usage");
  expect(readFileSync(f.localFile, "utf8")).toBe(before);
  const missing = { ...f.preset, id: "ghost", executable: "ahub-no-such-agent-1809" };
  const ghost = f.add(["ghost"], [missing]);
  expect(ghost.failures[0]).toContain("not found on PATH");
  const noAcp: AgentPreset = { ...f.preset, id: "plain" }; delete noAcp.acp;
  expect(f.add(["plain"], [noAcp]).failures[0]).toContain("no headless launch line");
  expect(readFileSync(f.localFile, "utf8")).toBe(before);
  // a file that is not JSON is never replaced
  writeFileSync(f.localFile, "{ not json");
  expect(f.add(["fixture", "--as", "third"]).failures[0]).toContain("nothing was written");
  expect(readFileSync(f.localFile, "utf8")).toBe("{ not json");
  // a project git cannot confirm as untracked gets no write
  const plain = join(f.root, "plain-folder"); mkdirSync(plain);
  const failures: string[] = [];
  try { runAgentsAdd(["fixture"], plain, (message: string): never => { failures.push(message); throw new Error(message); }, [f.preset]); } catch { /* the failure is recorded */ }
  expect(failures[0]).toContain("untracked");
  expect(existsSync(join(plain, ".agenthub"))).toBe(false);
});

test("#1809 AC2 an agent shell is refused by the real CLI and nothing is written", async () => {
  const f = fixture();
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.js"), "agents", "add", "gemini"], { cwd: f.project, env: { PATH: process.env.PATH!, HOME: f.root, AGENTHUB_HOME: join(f.root, "hub"), AGENTHUB_PEER_ID: "codex" }, stdout: "pipe", stderr: "pipe" });
  expect(run.exitCode).not.toBe(0);
  expect(run.stderr.toString()).toContain("cannot run ahub agents");
  expect(existsSync(f.localFile)).toBe(false);
});

test("#1809 AC3 a fixture ACP agent added from a preset starts headless, answers a message and shows as untested in status", async () => {
  const f = fixture();
  expect(f.add(["fixture"]).failures).toEqual([]);
  const local = JSON.parse(readFileSync(f.localFile, "utf8")) as { adapters: NonNullable<HubConfig["adapters"]> };
  const config: HubConfig = { ...DEFAULT_CONFIG, adapters: local.adapters, roster: { fixture: true }, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } };
  const stateDir = join(f.root, "state");
  const daemon = await startDaemon({ cwd: f.project, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  const client = await ControlClient.connect(stateDir, { role: "console", projectRoot: f.project });
  const answers: Envelope[] = [], untap = daemon.bus.tap(event => { if (event.t === "envelope" && event.env.from === "fixture") answers.push(event.env); });
  try {
    expect(await client.request({ t: "start", peer: "fixture" })).toMatchObject({ ok: true });
    expect((await client.request({ t: "send", to: ["fixture"], body: "preset-delivery-proof" })).ok).toBe(true);
    for (let attempt = 0; attempt < 500 && !(answers.some(env => env.body.includes("preset-delivery-proof")) && daemon.bus.stateOf("fixture") === "idle"); attempt++) await Bun.sleep(10);
    expect(answers.some(env => env.body.includes("preset-delivery-proof"))).toBe(true);
    const status = (await client.request({ t: "status" })).status;
    expect(status.peers.fixture.preset).toEqual({ id: "fixture", status: "untested" });
    expect((await client.request({ t: "peer_stop", peer: "fixture" })).ok).toBe(true);
  } finally { untap(); client.close(); await daemon.stop(); }
}, 30_000);

/** The cells of one row of the "Four ways" table in docs/adding-an-ai-tool.md, by column name. */
function wayRow(name: string): Record<string, string> {
  const lines = readFileSync(join(import.meta.dir, "../docs/adding-an-ai-tool.md"), "utf8").split("\n").filter(line => line.startsWith("|"));
  const cells = (line: string) => line.split("|").slice(1, -1).map(cell => cell.trim());
  const head = cells(lines.find(line => line.startsWith("| Way |"))!);
  const row = cells(lines.find(line => line.startsWith(`| ${name} |`))!);
  return Object.fromEntries(head.map((column, index) => [column, row[index]!]));
}

const acp = (extra: Record<string, unknown>) => ({ a: { transport: "acp", command: "x", args: [], displayName: "X", roles: ["implementer"], ...extra } });
const print = (extra: Record<string, unknown>) => ({ a: { transport: "print", command: "x", args: ["{prompt}"], versionArgs: ["--version"], versionPin: "1", timeoutS: 5, displayName: "X", roles: ["reviewer"], ...extra } });
const external = (extra: Record<string, unknown>) => ({ api: ADAPTER_API, kind: "xmod", family: "xmod", displayName: "X", roles: ["implementer"], optional: true, defaultOnRoster: false, trust: { onPrem: false, hubSandboxed: false }, ...extra });

test("#1809 AC7 every forbidden combination is refused by the loader and the table row says the same", () => {
  const kinds = [...KNOWN_PEERS];
  const acpRows = [wayRow("Preset"), wayRow("Config-only ACP")];
  for (const row of acpRows) {
    expect(() => readConfiguredAdapters(acp({ roles: ["conductor"] }), kinds)).toThrow(); expect(row.Roles).toContain("no conductor");
    expect(() => readConfiguredAdapters(acp({ args: ["--attach"] }), kinds)).toThrow(); expect(row.Transport).toContain("no attach or leader selector");
    expect(() => readConfiguredAdapters(acp({ instances: { mode: "tui" } }), kinds)).toThrow(); expect(row.Surface).toContain("headless only");
    expect(() => readConfiguredAdapters(acp({ trust: { onPrem: true } }), kinds)).toThrow(); expect(row.PII).toContain("no PII");
    expect(row.Quota).toContain("quota unknown"); expect(row.Instances).toContain("headless instances");
  }
  const printRow = wayRow("Config-only print");
  expect(() => readConfiguredAdapters(print({ roles: ["implementer"] }), kinds)).toThrow(); expect(printRow.Roles).toContain("reviewer and advisor only");
  expect(() => readConfiguredAdapters(print({ instances: { mode: "headless" } }), kinds)).toThrow(); expect(printRow.Instances).toContain("no instances");
  expect(() => readConfiguredAdapters(print({ trust: { onPrem: true } }), kinds)).toThrow(); expect(printRow.PII).toContain("no PII");
  expect(printRow.Surface).toContain("headless only"); expect(printRow.Quota).toContain("quota unknown");
  const pullRow = wayRow("Config-only pull");
  const pullDeclaration = (extra: Record<string, unknown>) => ({ a: { transport: "pull", command: "x", args: [], displayName: "X", roles: ["implementer"], versionArgs: ["--version"], ...extra } });
  expect(() => readConfiguredAdapters(pullDeclaration({ roles: ["reviewer"] }), kinds)).toThrow(); expect(pullRow.Roles).toContain("no reviewer");
  expect(() => readConfiguredAdapters(pullDeclaration({ tasks: true }), kinds)).toThrow("#1809"); expect(pullRow.Roles).toContain("owns no task");
  expect(() => readConfiguredAdapters(pullDeclaration({ trust: { onPrem: true } }), kinds)).toThrow(); expect(pullRow.PII).toContain("no PII");
  expect(() => readConfiguredAdapters(pullDeclaration({ instances: { mode: "headless" } }), kinds)).toThrow(); expect(pullRow.Instances).toContain("no instances");
  expect(pullRow.Surface).toContain("pull-only, never pushed to"); expect(pullRow.Quota).toContain("quota unknown");
  const moduleRow = wayRow("External module");
  expect(() => validateExternalDefinition(external({ trust: { onPrem: true, hubSandboxed: false } }))).toThrow(); expect(moduleRow.PII).toContain("no PII");
  expect(() => validateExternalDefinition(external({ instances: { mode: "headless" } }))).toThrow("headlessInstances"); expect(moduleRow.Instances).toContain("headlessInstances only");
  expect(() => validateExternalDefinition(external({ roles: ["conductor"] }))).toThrow(); expect(moduleRow.Roles).toContain("no conductor");
  expect(() => validateExternalDefinition(external({ budget: { reader: {} } }))).toThrow(); expect(moduleRow.Quota).toContain("quota unknown");
  expect(() => validateExternalDefinition(external({ transport: "own-protocol" }))).toThrow(); expect(moduleRow.Transport).toContain("headless ACP host port only");
});

test("#2270 fresh-only evidence needs the receipt and exactly the tested version, and never verifies resume", () => {
  const f = fixture();
  const preset = loadPresets().find(row => row.id === "opencode")!;
  expect(presetRows([preset])[0]).toMatchObject({ freshOnlyVersion: "1.19.6", status: "untested" });
  expect(presetRows([preset], new URL("file://" + f.root + "/"))[0]).not.toHaveProperty("freshOnlyVersion");
  for (const invalid of [{ status: "verified" }, { receipt: null }, { freshOnlyVersion: "1.19.x" }, { acp: undefined }]) {
    expect(() => loadPresets({ schemaVersion: 1, presets: [{ ...preset, ...invalid }] })).toThrow("freshOnlyVersion");
  }
  process.env.PATH = f.bin;
  const list = (version: string, args: string[]) => {
    const cli = join(f.bin, preset.executable);
    writeFileSync(cli, "#!/bin/sh\necho " + version + "\n", { mode: 0o700 });
    const output: string[] = [], log = console.log;
    console.log = line => { output.push(String(line)); };
    try { runAgentsPresets(args, message => { throw new Error(message); }); }
    finally { console.log = log; }
    return output.join("\n");
  };
  const row = (version: string) => JSON.parse(list(version, ["--json"])).find((entry: { id: string }) => entry.id === preset.id);
  expect(row("1.19.6")).toMatchObject({ status: "untested", receipt: preset.receipt, evidence: { version: "1.19.6", fresh: "tested-offline", resume: "unverified" } });
  expect(list("1.19.6", [])).toMatch(/fresh session offline.*Resume is unverified/s);
  for (const version of ["1.19.5", "1.19.7", "1.19.6-beta", "unknown"]) {
    const other = row(version);
    expect(other.status).toBe("untested");
    expect(other.evidence).toBeUndefined();
  }
  expect(list("1.19.7", [])).not.toContain("fresh session offline");
});
