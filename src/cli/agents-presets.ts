import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BRIDGE_BUNDLE, loadPresets, parseProbeVersion, presetDeclaration, presetPullDeclaration, presetRows, readJsonFile, registrationText, type AgentPreset } from "../adapters/presets.ts";
import { readConfiguredAdapters } from "../adapters/configured-adapter-policy.ts";
import { KNOWN_PEERS } from "../adapters/registry.ts";
import { childEnv } from "../hub/child-process.ts";
import { configTracked } from "../hub/config-trust.ts";
import { withoutOrcaEnv } from "../hub/orca-env.ts";
import { atomicPrivateJSON } from "../hub/recovery-store.ts";
import { Report, asciiMarkers, resolveColor, streamEnv } from "./console-state.ts";
import { outputWidth } from "./output.ts";
import { grid, s } from "./sdlc-output.ts";

type Fail = (message: string) => never;

/** The installed executable and its version, read with one bounded probe in a scrubbed environment; undefined for either when the CLI is not there or prints none. */
function installed(preset: AgentPreset): { path?: string; version?: string } {
  const path = Bun.which(preset.executable, { PATH: process.env.PATH ?? "" }) ?? undefined;
  if (!path) return {};
  const run = spawnSync(path, preset.versionArgs, { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024, env: withoutOrcaEnv(childEnv(process.env)) });
  return { path, ...(run.status === 0 ? { version: parseProbeVersion(run.stdout ?? "") } : {}) };
}

function printer(): { print: (report: Report) => void; columns: number | undefined; ascii: boolean } {
  const isTTY = !!process.stdout.isTTY;
  const columns = outputWidth({ isTTY, columns: process.stdout.columns, COLUMNS: process.env.COLUMNS });
  const ascii = asciiMarkers(process.env), color = resolveColor(undefined, streamEnv(isTTY), "ahub") === true;
  return { print: (report) => console.log(report.render(color).join("\n")), columns, ascii };
}

/** `ahub agents presets [--json]`: each preset with the version installed here and its status. Reads and runs a version probe; changes nothing. */
export function runAgentsPresets(args: string[], fail: Fail): void {
  if (args.some(arg => arg !== "--json")) fail("usage: ahub agents presets [--json]");
  const presets = loadPresets();
  const rows = presetRows(presets).map(row => {
    const found = installed(presets.find(preset => preset.id === row.id)!);
    const evidence = row.freshOnlyVersion && found.version === row.freshOnlyVersion
      ? { version: row.freshOnlyVersion, fresh: "tested-offline", resume: "unverified" } : undefined;
    return { ...row, installed: found.path !== undefined, version: found.version ?? null, evidence };
  });
  if (args.includes("--json")) return console.log(JSON.stringify(rows.map(row => ({ id: row.id, displayName: row.displayName, executable: row.executable, installed: row.installed, version: row.version, headless: row.acp, status: row.status, receipt: row.receipt, evidence: row.evidence })), null, 2));
  const { print, columns, ascii } = printer();
  const items = rows.map(row => [s(row.id, "info"), s(row.installed ? row.version ?? "installed" : "not installed"), s(row.acp ? "headless" : "no headless line"), s(row.status, row.status === "verified" ? "success" : "attention")]);
  const report = new Report(columns, ascii).titled("ahub", "Agent presets").section("Presets", String(rows.length)).append(grid(["PRESET", "VERSION", "HEADLESS", "STATUS"], items, columns));
  for (const row of rows) if (row.evidence) report.note(`${row.displayName} ${row.version} passed a fresh session offline. Resume is unverified. See ${row.receipt}.`);
  print(report.note("An untested preset lacks full verification. The same limits apply as for a hand-written kind.").next("ahub agents add <preset> [--as <kind>]"));
}

/**
 * `ahub agents add <preset> [--as <kind>]` (person only: src/cli/identity.ts refuses every `agents` form but a bare listing to an agent shell and to
 * `--live-test`). It writes `adapters.<kind>` to the untracked `.agenthub/config.local.json` and nothing else, after the same validation a hand-written
 * declaration gets, and writes nothing when any check fails. The hub reads the declaration at start, so the person restarts it.
 */
export function runAgentsAdd(args: string[], cwd: string, fail: Fail, presets: readonly AgentPreset[] = loadPresets()): void {
  const usage = "usage: ahub agents add <preset> [--as <kind>] [--pull]";
  let id: string | undefined, as: string | undefined, pull = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--as") { as = args[++index]; if (!as) fail(usage); }
    else if (arg.startsWith("--as=")) as = arg.slice(5);
    else if (arg === "--pull") pull = true;
    else if (arg.startsWith("-") || id !== undefined) fail(usage);
    else id = arg;
  }
  const preset = presets.find(row => row.id === id);
  if (!id) fail(usage);
  if (!preset) return fail(`unknown preset ${id}: the presets are ${presets.map(row => row.id).join(", ")} (ahub agents presets)`);
  if (!preset.acp && !pull) return fail(`${preset.id} has no headless launch line: ${preset.displayName} lists no ACP mode, so it can only join as a pull peer (ahub agents add ${preset.id} --pull)`);
  const found = installed(preset);
  if (!found.path) return fail(`${preset.executable} was not found on PATH, so nothing was written; install ${preset.displayName} first`);
  if (!found.version && !pull) return fail(`${preset.executable} printed no version this command could read, so no identity pin can be written and nothing was written`);
  const kind = as ?? preset.id;
  const file = join(cwd, ".agenthub", "config.local.json");
  // The hub ignores `adapters` in any file git does not confirm as untracked, so a write it would ignore is refused, never made.
  if (configTracked(cwd, "config.local.json") !== false) return fail("git cannot confirm that .agenthub/config.local.json is untracked here, and the hub ignores adapters in a file it cannot confirm, so nothing was written; run this in a git repository that does not track that file");
  let existing: Record<string, unknown> | undefined;
  try { existing = readJsonFile(file); } catch (error) { return fail(`${(error as Error).message}; fix or move it, nothing was written`); }
  const adapters = (existing?.adapters ?? {}) as Record<string, unknown>;
  if (!adapters || typeof adapters !== "object" || Array.isArray(adapters)) return fail("adapters in .agenthub/config.local.json is not an object, so nothing was written");
  if (Object.hasOwn(adapters, kind)) return fail(`adapters.${kind} already exists in .agenthub/config.local.json; nothing was changed (use --as <kind> for another name)`);
  const merged = { ...adapters, [kind]: pull ? presetPullDeclaration(preset, found.path) : presetDeclaration(preset, found.path, found.version!) };
  try { readConfiguredAdapters(merged, [...KNOWN_PEERS]); } catch (error) { return fail(`${(error as Error).message}; nothing was written`); }
  mkdirSync(join(cwd, ".agenthub"), { recursive: true });
  atomicPrivateJSON(file, { ...(existing ?? {}), adapters: merged });
  const { print, columns, ascii } = printer();
  if (pull) {
    // The hub never writes another tool's configuration: the registration is printed for the person to run (#1809 AC6).
    print(new Report(columns, ascii).titled("ahub", "Agent preset (pull)")
      .section("Result").bullet("ok", `wrote adapters.${kind} as a pull kind from the ${preset.id} preset (${preset.status === "verified" ? "verified" : "untested"})`)
      .kv([["file", ".agenthub/config.local.json"], ["command", found.path]])
      .note(`Register the hub's bridge in ${preset.displayName} yourself; this command ran nothing and wrote nothing outside .agenthub: ${registrationText(preset, process.execPath, BRIDGE_BUNDLE)}`)
      .note("Restart the hub (ahub restart) to load the kind. It starts off roster, as a cloud peer that owns no task and is never pushed to.")
      .next(`ahub roster add ${kind}`));
    return;
  }
  if (!preset.acp) return fail(`${preset.id} has no headless launch line`);
  print(new Report(columns, ascii).titled("ahub", "Agent preset")
    .section("Result").bullet("ok", `wrote adapters.${kind} from the ${preset.id} preset (${preset.status === "verified" ? "verified" : "untested"})`)
    .kv([["file", ".agenthub/config.local.json"], ["command", found.path], ["pinned identity", `${preset.acp.identity.name} ${found.version}`]])
    .note("The hub reads declarations at start: restart it (ahub restart) to load the kind. It starts off roster, headless, as a cloud peer that gets no PII work.")
    .next(`ahub roster add ${kind}`));
}
