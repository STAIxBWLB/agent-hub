import { mcpServerCommand } from "../cli/self-command.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../cli/shell-quote.ts";
import presetsJson from "../../templates/presets/agents.json";

/** #1809 T1: a known agent CLI as data. A preset names no code; `ahub agents add` turns it into the same declaration a person could write by hand. */
export interface AgentPreset {
  id: string;
  displayName: string;
  executable: string;
  acp?: { args: string[]; identity: { name: string } };
  versionArgs: string[];
  mcp: { add: string[] | null; check: { file: string; key: string } };
  recorded: string;
  status: "verified" | "untested";
  receipt: string | null;
  /** A narrower, offline ACP receipt never confers general or resume verification. */
  freshOnlyVersion?: string;
}
interface PresetRow { id: string; displayName: string; executable: string; acp: boolean; status: "verified" | "untested"; receipt: string | null; recorded: string; freshOnlyVersion?: string }

const REPOSITORY_ROOT = new URL("../../", import.meta.url);
const KIND = /^[a-z][a-z0-9-]{0,31}$/;

function text(value: unknown, at: string): string {
  if (typeof value !== "string" || !value || value.length > 512) throw new Error(`presets: ${at} must be a short nonempty string`);
  return value;
}
function words(value: unknown, at: string): string[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error(`presets: ${at} must be a short list`);
  return value.map((item, index) => text(item, `${at}[${index}]`));
}

/** The presets file read strictly: an unknown field or a wrong type refuses the whole file, so a typo never becomes a launch line. */
export function loadPresets(raw: unknown = presetsJson): readonly AgentPreset[] {
  const file = raw as { schemaVersion?: unknown; presets?: unknown };
  if (file?.schemaVersion !== 1 || !Array.isArray(file.presets)) throw new Error("presets: unsupported file");
  const seen = new Set<string>();
  return Object.freeze(file.presets.map((entry: Record<string, unknown>, index): AgentPreset => {
    const at = `presets[${index}]`;
    const unknown = Object.keys(entry).filter(key => !["id", "displayName", "executable", "acp", "versionArgs", "mcp", "recorded", "status", "receipt", "freshOnlyVersion"].includes(key));
    if (unknown.length) throw new Error(`presets: ${at} has unknown field ${unknown[0]}`);
    const id = text(entry.id, `${at}.id`);
    if (!KIND.test(id) || seen.has(id)) throw new Error(`presets: ${at}.id is invalid or repeated`);
    seen.add(id);
    const acp = entry.acp as { args?: unknown; identity?: { name?: unknown } } | undefined;
    const mcp = entry.mcp as { add?: unknown; check?: { file?: unknown; key?: unknown } };
    if (entry.status !== "verified" && entry.status !== "untested") throw new Error(`presets: ${at}.status must be verified or untested`);
    if (entry.receipt !== null && typeof entry.receipt !== "string") throw new Error(`presets: ${at}.receipt must be a path or null`);
    const freshOnlyVersion = entry.freshOnlyVersion === undefined ? undefined : text(entry.freshOnlyVersion, `${at}.freshOnlyVersion`);
    if (freshOnlyVersion && (!acp || entry.status !== "untested" || !entry.receipt || parseProbeVersion(freshOnlyVersion) !== freshOnlyVersion))
      throw new Error(`presets: ${at}.freshOnlyVersion requires an exact version and an untested ACP preset with a receipt`);
    return {
      ...(freshOnlyVersion ? { freshOnlyVersion } : {}),
      id, displayName: text(entry.displayName, `${at}.displayName`), executable: text(entry.executable, `${at}.executable`),
      ...(acp ? { acp: { args: words(acp.args, `${at}.acp.args`), identity: { name: text(acp.identity?.name, `${at}.acp.identity.name`) } } } : {}),
      versionArgs: words(entry.versionArgs, `${at}.versionArgs`),
      mcp: { add: mcp?.add === null ? null : words(mcp?.add, `${at}.mcp.add`), check: { file: text(mcp?.check?.file, `${at}.mcp.check.file`), key: text(mcp?.check?.key, `${at}.mcp.check.key`) } },
      recorded: text(entry.recorded, `${at}.recorded`), status: entry.status, receipt: entry.receipt as string | null,
    };
  }));
}

function hasReceipt(preset: AgentPreset, root: URL = REPOSITORY_ROOT): boolean {
  return preset.receipt !== null && preset.receipt.startsWith("docs/verification/") && !preset.receipt.includes("..") && existsSync(new URL(preset.receipt, root));
}

function presetStatus(preset: AgentPreset, root?: URL): "verified" | "untested" {
  return !preset.freshOnlyVersion && preset.status === "verified" && hasReceipt(preset, root) ? "verified" : "untested";
}

/** The status word of a preset id; an id the presets file does not know is `untested`, never an error. */
export function presetStatusById(id: string, presets: readonly AgentPreset[] = loadPresets()): "verified" | "untested" {
  const row = presets.find(preset => preset.id === id);
  return row ? presetStatus(row) : "untested";
}

export function presetRows(presets: readonly AgentPreset[] = loadPresets(), root?: URL): PresetRow[] {
  return presets.map(preset => ({
    id: preset.id, displayName: preset.displayName, executable: preset.executable, acp: preset.acp !== undefined,
    status: presetStatus(preset, root), receipt: preset.receipt, recorded: preset.recorded,
    ...(preset.freshOnlyVersion && hasReceipt(preset, root) ? { freshOnlyVersion: preset.freshOnlyVersion } : {}),
  }));
}

/** The first dotted-number token of a version probe's output, or undefined: the pin a start checks `initialize` against. */
export function parseProbeVersion(output: string): string | undefined {
  return /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/.exec(output)?.[0];
}

/** The `adapters.<kind>` declaration for a preset: exactly the fields a hand-written ACP declaration has, so it passes the same validation. */
export function presetDeclaration(preset: AgentPreset, resolvedExecutable: string, version: string): Record<string, unknown> {
  if (!preset.acp) throw new Error(`${preset.id} has no headless launch line`);
  return {
    transport: "acp", command: resolvedExecutable, args: [...preset.acp.args], displayName: preset.displayName,
    roles: ["implementer", "verifier"], identity: { name: preset.acp.identity.name, version }, preset: preset.id,
  };
}

/** The bridge bundle a pull CLI registers, in the installed package; `agents add --pull` and `ahub doctor` print the same path. */
export const BRIDGE_BUNDLE = fileURLToPath(new URL("../../plugins/agent-hub/server.js", import.meta.url));

/** The name the hub's bridge is registered under in a pull CLI's MCP settings. */
const BRIDGE_NAME = "agent-hub";

/** The `adapters.<kind>` declaration of a pull kind for a preset: the person's own TUI, `tasks: false`, the same fields a hand-written one has. */
export function presetPullDeclaration(preset: AgentPreset, resolvedExecutable: string): Record<string, unknown> {
  return { transport: "pull", command: resolvedExecutable, args: [], displayName: preset.displayName, roles: ["implementer", "verifier"], versionArgs: [...preset.versionArgs], tasks: false, preset: preset.id };
}

/**
 * What the person runs to register the hub's bridge in the CLI, printed and never run. `{name}`, `{command}` and `{args}` of the preset's template take
 * the bridge name, the Bun that runs it and the bundle path; a preset with no scripted form (`add: null`) says where to put the entry instead.
 */
export function registrationText(preset: AgentPreset, bun: string, bridge: string): string {
  const target = mcpServerCommand(bun, [bridge]);
  if (preset.mcp.add === null) return `${preset.displayName} has no scripted registration: add an MCP server named ${BRIDGE_NAME} that runs ${[target.command, ...target.args].map(shellQuote).join(" ")} to ${preset.mcp.check.file} under ${preset.mcp.check.key}`;
  const words = preset.mcp.add.flatMap(word => word === "{args}" ? target.args : [word.replace("{name}", BRIDGE_NAME).replace("{command}", target.command)]);
  return words.map(shellQuote).join(" ");
}

/** Whether the CLI's settings file names the bridge: `present`, `missing` (a readable file without it, or no file) or `unknown` (a file this check cannot read). Reads one file, writes nothing. */
function registrationState(preset: AgentPreset, home: string): "present" | "missing" | "unknown" {
  const file = preset.mcp.check.file.startsWith("~/") ? join(home, preset.mcp.check.file.slice(2)) : preset.mcp.check.file;
  if (!existsSync(file)) return "missing";
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const block = parsed?.[preset.mcp.check.key];
    return block && typeof block === "object" && !Array.isArray(block) ? (Object.hasOwn(block, BRIDGE_NAME) ? "present" : "missing") : "missing";
  } catch { return "unknown"; }
}

/** One doctor row for each configured pull kind written from a known preset. */
export function pullRegistrationChecks(adapters: unknown, home: string, presets: readonly AgentPreset[] = loadPresets()): { kind: string; preset: string; state: "present" | "missing" | "unknown"; command: string }[] {
  if (!adapters || typeof adapters !== "object") return [];
  return Object.entries(adapters as Record<string, unknown>).flatMap(([kind, raw]) => {
    const declared = raw as { transport?: unknown; preset?: unknown } | null;
    const preset = declared?.transport === "pull" && typeof declared.preset === "string" ? presets.find(row => row.id === declared.preset) : undefined;
    return preset ? [{ kind, preset: preset.id, state: registrationState(preset, home), command: registrationText(preset, process.execPath, BRIDGE_BUNDLE) }] : [];
  });
}

/** Reads a JSON file that may not exist: absent is undefined; a file that is not valid JSON throws, so a write never replaces what it cannot read. */
export function readJsonFile(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file} is not a JSON object`);
  return value as Record<string, unknown>;
}
