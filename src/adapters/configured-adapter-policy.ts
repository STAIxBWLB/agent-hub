import { basename } from "node:path";
import { types } from "node:util";
import type { ConfiguredPrintAdapterConfig } from "./configured-print.ts";
import type { PermissionMode } from "../hub/permission-mode.ts";

interface ConfiguredAcpAdapterConfig {
  transport: "acp";
  command: string;
  args?: readonly string[];
  displayName: string;
  roles: readonly string[];
  identity?: { name: string; version: string };
  /** #1809: the preset this declaration was written from; the status word shown beside the kind comes from it. */
  preset?: string;
  permission?: Partial<Record<PermissionMode, string>>;
  readOnly?: string;
}
/** #1809: a pull kind runs the person's own TUI; it reads its inbox through the bridge and is never pushed to. `tasks` only ever reads `false`. */
export interface ConfiguredPullAdapterConfig {
  transport: "pull";
  command: string;
  args: readonly string[];
  displayName: string;
  roles: readonly string[];
  versionArgs: readonly string[];
  tasks: false;
  preset?: string;
}
export type ConfiguredAdapterConfig = ConfiguredAcpAdapterConfig | ConfiguredPrintAdapterConfig | ConfiguredPullAdapterConfig;

type ConfiguredPolicy =
  | { type: "print"; kind: string; declaration: ConfiguredPrintAdapterConfig }
  | { type: "pull"; kind: string; declaration: ConfiguredPullAdapterConfig }
  | { type: "acp"; kind: string; command: string; args: string[]; argv: string[]; displayName: string; roles: string[];
      identity: ConfiguredAcpAdapterConfig["identity"]; preset: string | undefined; modes: ConfiguredAcpAdapterConfig["permission"]; readOnly: string | undefined;
      nativePolicy: { modes?: ConfiguredAcpAdapterConfig["permission"]; readOnly?: string } };

const fail = (field: string, reason: string): never => { throw new Error(`${field}: ${reason}`); };
/** Core command namespace is reserved; configured kinds cannot shadow operational CLI actions. */
export const CONFIGURED_ACP_RESERVED_COMMANDS = Object.freeze(["help", "version", "completion", "projects", "ui", "manager", "setup", "init", "daemon", "up", "console", "recovery-run", "upgrade", "restart", "recovery", "models", "say", "queue", "watch", "tail", "budget", "backlog", "release", "board", "sdlc", "task", "review", "remember", "ask", "route", "pause", "resume", "stop", "permission", "roster", "settings", "permit", "pet", "status", "logs", "export", "bench", "memory", "goal", "research", "report", "facts", "check-path", "turns", "undo", "kill", "reset", "role", "doctor"]);
export const MODES = ["ask", "ask-when-needed", "never-ask"];
const ROLES = ["planner", "implementer", "verifier", "reviewer"];
function fields(raw: unknown, at: string): Record<string, PropertyDescriptor> {
  if (!raw || typeof raw !== "object" || types.isProxy(raw) || Array.isArray(raw) || ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) || Object.getOwnPropertySymbols(raw).length) return fail(at, "must be a plain own-data object");
  const result: Record<string, PropertyDescriptor> = Object.assign(Object.create(null), Object.getOwnPropertyDescriptors(raw));
  if (Object.values(result).some(d => !Object.hasOwn(d, "value") || !d.enumerable)) return fail(at, "enumerable data fields required");
  return result;
}
function text(raw: unknown, at: string, max = 4096): string {
  if (typeof raw !== "string" || !raw.trim() || Buffer.byteLength(raw) > max || /[\p{Cc}\p{Cf}]/u.test(raw)) return fail(at, `must be nonempty control-free text of at most ${max} bytes`);
  return raw;
}
function list(raw: unknown, at: string, max: number): string[] {
  if (!Array.isArray(raw) || types.isProxy(raw) || Object.getPrototypeOf(raw) !== Array.prototype || Object.getOwnPropertySymbols(raw).length) return fail(at, "must be a string array");
  const descriptors: Record<string, PropertyDescriptor> = Object.assign(Object.create(null), Object.getOwnPropertyDescriptors(raw));
  const length = descriptors.length?.value;
  if (!Number.isSafeInteger(length) || length > max || Object.keys(descriptors).length !== length + 1) return fail(at, "array is sparse or too large");
  return Array.from({ length }, (_, index) => {
    const d = descriptors[String(index)];
    if (!d || !Object.hasOwn(d, "value") || !d.enumerable) return fail(at, "array data fields required");
    return text(d.value, `${at}.${index}`);
  });
}
export function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}

function parsePrint(input: Record<string, PropertyDescriptor>, at: string): ConfiguredPrintAdapterConfig {
  if (Object.keys(input).some(key => !["transport", "command", "args", "stdin", "versionArgs", "versionPin", "timeoutS", "displayName", "roles"].includes(key)))
    return fail(at, "unknown or privileged print field");
  const command = text(input.command?.value, `${at}.command`);
  const args = input.args ? list(input.args.value, `${at}.args`, 128) : [];
  const stdin = input.stdin?.value;
  const placeholders = args.reduce((count, arg) => count + arg.split("{prompt}").length - 1, 0);
  if (input.stdin && stdin !== true || (stdin === true ? placeholders !== 0 : placeholders !== 1))
    return fail(at, "choose stdin: true or exactly one {prompt} placeholder");
  const versionArgs = list(input.versionArgs?.value, `${at}.versionArgs`, 128);
  if (!versionArgs.length || versionArgs.some(arg => arg.includes("{prompt}"))) return fail(`${at}.versionArgs`, "requires fixed version probe arguments");
  const versionPin = text(input.versionPin?.value, `${at}.versionPin`, 256).trim();
  const timeoutS = input.timeoutS?.value;
  if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 300) return fail(`${at}.timeoutS`, "must be an integer from 1 to 300");
  const displayName = text(input.displayName?.value, `${at}.displayName`, 256);
  const roles = list(input.roles?.value, `${at}.roles`, 2);
  const advisory = roles.filter((role): role is "reviewer" | "advisor" => role === "reviewer" || role === "advisor");
  if (!roles.length || advisory.length !== roles.length || new Set(roles).size !== roles.length) return fail(`${at}.roles`, "only unique reviewer and advisor roles are supported");
  return freeze<ConfiguredPrintAdapterConfig>({ transport: "print", command, args, ...(stdin === true ? { stdin } : {}), versionArgs, versionPin, timeoutS, displayName, roles: advisory });
}

function parsePull(input: Record<string, PropertyDescriptor>, at: string): ConfiguredPullAdapterConfig {
  if (Object.keys(input).some(key => !["transport", "command", "args", "displayName", "roles", "versionArgs", "tasks", "preset"].includes(key))) return fail(at, "unknown or privileged pull field");
  // The way to let a pull peer own tasks later stays open (#1809): every ownership check reads this field, so allowing it is a validation change.
  if (input.tasks && input.tasks.value !== false) return fail(`${at}.tasks`, "a pull peer cannot own tasks; only false is accepted (spec #1809, decision on pull ownership)");
  const command = text(input.command?.value, `${at}.command`), args = input.args ? list(input.args.value, `${at}.args`, 128) : [];
  if ([command, ...args].some(arg => /^--(?:leader|attach|connect|remote)(?:-|=|$)/.test(arg))) return fail(`${at}.args`, "attach/leader selectors are unsupported");
  const versionArgs = list(input.versionArgs?.value, `${at}.versionArgs`, 128);
  if (!versionArgs.length) return fail(`${at}.versionArgs`, "requires fixed version probe arguments");
  const displayName = text(input.displayName?.value, `${at}.displayName`, 256), roles = list(input.roles?.value, `${at}.roles`, 3);
  if (roles.includes("reviewer")) return fail(`${at}.roles`, "a pull kind cannot be a reviewer (spec #1809): it reads only when it asks, so it cannot meet a review deadline");
  if (!roles.length || new Set(roles).size !== roles.length || roles.some(role => !["planner", "implementer", "verifier"].includes(role))) return fail(`${at}.roles`, "pull roles must be unique planner, implementer or verifier");
  const preset = input.preset ? text(input.preset.value, `${at}.preset`, 32) : undefined;
  if (preset !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(preset)) return fail(`${at}.preset`, "must be a preset id");
  return freeze<ConfiguredPullAdapterConfig>({ transport: "pull", command, args, displayName, roles, versionArgs, tasks: false, ...(preset ? { preset } : {}) });
}

/** Pure local declaration compiler; file provenance and runtime process ownership remain host checks. */
/** A configured print or ACP declaration can bind a headless factory. Pull declarations never do. */
export function configuredHeadlessFactory(policy: { type: "acp" | "print" | "pull" }): boolean {
  return policy.type !== "pull";
}

export function readConfiguredAdapters(raw: unknown, builtinKinds: readonly string[]): readonly ConfiguredPolicy[] {
  if (raw === undefined) return Object.freeze([]);
  const declarations = fields(raw, "adapters");
  if (Object.keys(declarations).length > 64) return fail("adapters", "at most 64 configured kinds supported");
  const reserved = new Set([...builtinKinds, ...CONFIGURED_ACP_RESERVED_COMMANDS, "user", "hub", "digest", "constructor", "prototype", "__proto__"]);
  return Object.freeze(Object.entries(declarations).map<ConfiguredPolicy>(([kind, descriptor]) => {
    const at = `adapters.${kind}`;
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(kind) || reserved.has(kind)) return fail(at, "kind is invalid, reserved or collides with a builtin");
    const input = fields(descriptor.value, at);
    if (input.transport?.value === "print") return { type: "print", kind, declaration: parsePrint(input, at) };
    if (input.transport?.value === "pull") return { type: "pull", kind, declaration: parsePull(input, at) };
    if (Object.keys(input).some(key => !["transport", "command", "args", "displayName", "roles", "identity", "permission", "readOnly", "preset"].includes(key))) return fail(at, "unknown or privileged field");
    if (input.transport?.value !== "acp") return fail(`${at}.transport`, "must be acp, print or pull");
    const command = text(input.command?.value, `${at}.command`), args = input.args ? list(input.args.value, `${at}.args`, 128) : [];
    // The supported contract is a foreground owned stdio process, never an attachment/proxy selector.
    if ([command, ...args].some(arg => /^--(?:leader|attach|connect|remote)(?:-|=|$)/.test(arg))) return fail(`${at}.args`, "attach/leader selectors are unsupported; command must run foreground owned ACP stdio");
    const displayName = text(input.displayName?.value, `${at}.displayName`, 256), roles = list(input.roles?.value, `${at}.roles`, ROLES.length);
    if (roles.includes("conductor")) return fail(`${at}.roles`, "conductor requires explicit project role policy, not adapter defaults");
    if (!roles.length || new Set(roles).size !== roles.length || roles.some(role => !ROLES.includes(role))) return fail(`${at}.roles`, "roles must be nonempty, known and unique");
    let identity: ConfiguredAcpAdapterConfig["identity"];
    if (input.identity) {
      const value = fields(input.identity.value, `${at}.identity`);
      if (Object.keys(value).some(key => !["name", "version"].includes(key))) return fail(`${at}.identity`, "unknown identity field");
      identity = { name: text(value.name?.value, `${at}.identity.name`, 256), version: text(value.version?.value, `${at}.identity.version`, 256) };
    }
    const grokContract = kind === "grok" || /^grok(?:\.exe)?$/i.test(basename(command)) || identity?.name.toLowerCase() === "grok";
    const noLeader = args.indexOf("--no-leader"), endOptions = args.indexOf("--");
    if (grokContract && (noLeader < 0 || (endOptions >= 0 && noLeader > endOptions) || args.some(arg => arg.startsWith("--no-leader=")))) {
      return fail(`${at}.args`, "Grok requires explicit --no-leader before argv termination; valued opt-outs are unsupported");
    }
    let modes: ConfiguredAcpAdapterConfig["permission"];
    if (input.permission) {
      const value = fields(input.permission.value, `${at}.permission`);
      modes = {};
      for (const [mode, d] of Object.entries(value)) {
        if (!MODES.includes(mode)) return fail(`${at}.permission.${mode}`, "unknown hub mode");
        modes[mode as PermissionMode] = text(d.value, `${at}.permission.${mode}`, 256);
      }
      if (!Object.keys(modes).length) modes = undefined; // `permission: {}` maps nothing: unmanaged, exactly like an omitted map
    }
    const readOnly = input.readOnly ? text(input.readOnly.value, `${at}.readOnly`, 256) : undefined;
    const preset = input.preset ? text(input.preset.value, `${at}.preset`, 32) : undefined;
    if (preset !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(preset)) return fail(`${at}.preset`, "must be a preset id");
    const nativePolicy = freeze({ ...(modes ? { modes } : {}), ...(readOnly ? { readOnly } : {}) });
    const argv = freeze([command, ...args]);
    identity = identity && freeze(identity);
    return { type: "acp", kind, command, args, argv, displayName, roles, identity, preset, modes, readOnly, nativePolicy };
  }));
}
