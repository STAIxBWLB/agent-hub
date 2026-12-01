import { existsSync, readFileSync } from "node:fs";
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
}
interface PresetRow { id: string; displayName: string; executable: string; acp: boolean; status: "verified" | "untested"; receipt: string | null; recorded: string }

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
    const unknown = Object.keys(entry).filter(key => !["id", "displayName", "executable", "acp", "versionArgs", "mcp", "recorded", "status", "receipt"].includes(key));
    if (unknown.length) throw new Error(`presets: ${at} has unknown field ${unknown[0]}`);
    const id = text(entry.id, `${at}.id`);
    if (!KIND.test(id) || seen.has(id)) throw new Error(`presets: ${at}.id is invalid or repeated`);
    seen.add(id);
    const acp = entry.acp as { args?: unknown; identity?: { name?: unknown } } | undefined;
    const mcp = entry.mcp as { add?: unknown; check?: { file?: unknown; key?: unknown } };
    if (entry.status !== "verified" && entry.status !== "untested") throw new Error(`presets: ${at}.status must be verified or untested`);
    if (entry.receipt !== null && typeof entry.receipt !== "string") throw new Error(`presets: ${at}.receipt must be a path or null`);
    return {
      id, displayName: text(entry.displayName, `${at}.displayName`), executable: text(entry.executable, `${at}.executable`),
      ...(acp ? { acp: { args: words(acp.args, `${at}.acp.args`), identity: { name: text(acp.identity?.name, `${at}.acp.identity.name`) } } } : {}),
      versionArgs: words(entry.versionArgs, `${at}.versionArgs`),
      mcp: { add: mcp?.add === null ? null : words(mcp?.add, `${at}.mcp.add`), check: { file: text(mcp?.check?.file, `${at}.mcp.check.file`), key: text(mcp?.check?.key, `${at}.mcp.check.key`) } },
      recorded: text(entry.recorded, `${at}.recorded`), status: entry.status, receipt: entry.receipt as string | null,
    };
  }));
}

/** `verified` only when the row says so and its receipt file is there; every other preset is `untested`, whatever the row claims. */
function presetStatus(preset: AgentPreset, root: URL = REPOSITORY_ROOT): "verified" | "untested" {
  return preset.status === "verified" && preset.receipt !== null && preset.receipt.startsWith("docs/verification/") && !preset.receipt.includes("..") && existsSync(new URL(preset.receipt, root)) ? "verified" : "untested";
}

/** The status word of a preset id; an id the presets file does not know is `untested`, never an error. */
export function presetStatusById(id: string, presets: readonly AgentPreset[] = loadPresets()): "verified" | "untested" {
  const row = presets.find(preset => preset.id === id);
  return row ? presetStatus(row) : "untested";
}

export function presetRows(presets: readonly AgentPreset[] = loadPresets(), root?: URL): PresetRow[] {
  return presets.map(preset => ({ id: preset.id, displayName: preset.displayName, executable: preset.executable, acp: preset.acp !== undefined, status: presetStatus(preset, root), receipt: preset.receipt, recorded: preset.recorded }));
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

/** Reads a JSON file that may not exist: absent is undefined; a file that is not valid JSON throws, so a write never replaces what it cannot read. */
export function readJsonFile(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file} is not a JSON object`);
  return value as Record<string, unknown>;
}
