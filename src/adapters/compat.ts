import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubHome } from "../hub/project.ts";
import { readPiPin } from "../pi/pin.ts";

/**
 * #691: the one version policy for native agent CLIs. Every version gate asks `assessVersion`; no other file holds a
 * version constant. `verified` lists versions with a receipt in docs/verification; `line` is a semver window assumed
 * compatible (contract gates only); a person's trust lets an exact other version through on this machine. An isolation
 * gate keeps every runtime proof after trust: trust only lifts the version pin.
 * #1808: an `observe` entry is for a surface the hub only watches (a launch flag order, a handshake, an external CLI). It never
 * refuses: no launch decision reads it, the daily watch and `ahub doctor` report a drifted probe, and a version outside `verified`
 * is `observed` with a note.
 */
export type CompatGate = "contract" | "isolation" | "observe";
export interface CompatPolicy {
  label: string;
  verified: readonly string[];
  line?: { min: string; below: string };
  gate: CompatGate;
  /** The default executable and the argv `ahub agents` uses to read the version. */
  probe: readonly string[];
  /** Turns the probe's stdout into a plain semver, or undefined. */
  parse: (stdout: string) => string | undefined;
  /** What runtime checks still decide after trust (isolation) or what stays unverified (contract). */
  trustNote: string;
  /** The last receipt in docs/verification whose model-free procedure a new version repeats (#843). */
  receipt: string;
  /**
   * #1808: `verified` holds an install reference that no leg proved. The entry must be gate `observe`: `assessVersion` reports every version as `observed`, the reference included,
   * and `describe` says "reference ... (not verified)". The daily watch treats the reference as settled and a newer version as ahead; the publisher never adds a version to it.
   */
  referenceOnly?: true;
  /** The config key that selects this kind's executable, when one exists. */
  config?: "codex_bin" | "jcode_cmd" | "qwen_cmd" | "pi.cmd";
}

const plain = (text: string) => text.length <= 64 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(text) ? text : undefined;
export const COMPAT = {
  // Receipts: docs/verification/2026-10-26-pi-140-compat.md (1.4.0); docs/verification/2026-11-03-pi-150-compat.md (1.5.0); docs/verification/2026-11-14-pi-152-compat.md (1.5.2); docs/verification/2026-11-25-pi-160-compat.md (1.6.0); docs/verification/2026-11-26-compat-pi-1.6.1.md (1.6.1); docs/verification/2026-12-06-compat-pi-1.8.0.md (1.8.0); docs/verification/2026-12-10-compat-pi-1.9.0.md (1.9.0); docs/verification/2026-12-10-compat-pi-1.9.1.md (1.9.1); docs/verification/2026-12-12-compat-pi-1.10.0.md (1.10.0); docs/verification/2026-12-22-compat-pi-1.11.0.md (1.11.0); docs/verification/2026-12-26-compat-pi-1.12.0.md (1.12.0)
  pi: { label: "Pi", verified: ["1.4.0", "1.5.0", "1.5.2", "1.6.0", "1.6.1", "1.8.0", "1.9.0", "1.9.1", "1.10.0", "1.11.0", "1.12.0"], gate: "contract", probe: ["pi", "--version"], config: "pi.cmd",
    parse: out => plain(out.trim()),
    trustNote: "The model-free extension load, RPC session identity and managed tool receipt path were checked on 1.4.0, 1.5.0, 1.5.2, 1.6.0, 1.6.1, 1.8.0, 1.9.0, 1.9.1, 1.10.0, 1.11.0 and 1.12.0. Permissions remain host-owned; account-backed inference and another version's extension contract are unverified.",
    receipt: "docs/verification/2026-12-26-compat-pi-1.12.0.md" },
  // Transport receipts: docs/verification/2026-10-23-headless-claude-permissions.md; 2.1.310: docs/verification/2026-10-26-claude-implementer-2.1.310.md; 2.1.314 (transport and wrapper): docs/verification/2026-10-31-claude-implementer-2.1.314.md; 2.1.316: docs/verification/2026-10-31-claude-implementer-2.1.316.md; 2.1.318: docs/verification/2026-11-05-claude-implementer-2.1.318.md; 2.1.319: docs/verification/2026-11-06-claude-implementer-2.1.319.md; 2.1.322: docs/verification/2026-11-10-claude-implementer-2.1.322.md; 2.1.323: docs/verification/2026-11-13-claude-implementer-2.1.323.md; 2.1.328: docs/verification/2026-11-19-claude-implementer-2.1.328.md; 2.1.329: docs/verification/2026-11-20-claude-implementer-2.1.329.md; 2.1.332: docs/verification/2026-11-25-claude-implementer-2.1.332.md; 2.1.334: docs/verification/2026-12-02-claude-implementer-2.1.334.md; 2.1.337: docs/verification/2026-12-05-claude-implementer-2.1.337.md; 2.1.341: docs/verification/2026-12-10-claude-implementer-2.1.341.md; 2.1.345: docs/verification/2026-12-11-claude-implementer-2.1.345.md; host-wrapper receipt below repeats with them.
  "claude-implementer": { label: "Claude headless implementer", verified: ["2.1.309", "2.1.310", "2.1.314", "2.1.316", "2.1.318", "2.1.319", "2.1.322", "2.1.323", "2.1.328", "2.1.329", "2.1.332", "2.1.334", "2.1.337", "2.1.341", "2.1.345"], gate: "contract", probe: ["claude", "--version"],
    parse: out => plain(out.trim().replace(/ \(Claude Code\)$/, "")),
    trustNote: "The native prompt-tool transport and host-wrapper rewrite, environment isolation and replay contract have isolated receipts. No dontAsk/bypass fallback exists; another version's permission or rewrite behavior is unverified.",
    receipt: "docs/verification/2026-12-11-claude-implementer-2.1.345.md" },
  // 0.163.0 receipt: docs/verification/2026-10-22-codex-reviewer-isolation.md; 0.164.0 receipt: docs/verification/2026-10-24-codex-0164-reviewer-isolation.md; 0.166.0: docs/verification/2026-10-31-codex-0166-reviewer-isolation.md; 0.167.0 model-free only, not verified until its model-backed run: docs/verification/2026-11-06-codex-0167-reviewer-isolation.md; 0.167.2 model-free only, not verified until its model-backed run: docs/verification/2026-11-13-codex-01672-reviewer-isolation.md; 0.169.0 (model-free and one model-backed review): docs/verification/2026-11-14-codex-0169-reviewer-isolation.md and docs/verification/2026-11-14-codex-0169-reviewer-tool-call.md; 0.172.0 remains unverified: docs/verification/2026-11-25-codex-0172-reviewer-isolation.md and docs/verification/2026-11-26-codex-0172-reviewer-tool-call.md; 0.173.0 model-free and one model-backed review, failed the served-model check: docs/verification/2026-12-03-codex-0173-reviewer-isolation.md and docs/verification/2026-12-03-codex-0173-reviewer-tool-call.md; 0.174.0 model-free pass outside the harness containment contract (disposable gate bypassed, unauthorized) and one model-backed review that produced no verdict: docs/verification/2026-12-06-codex-0174-reviewer-isolation.md and docs/verification/2026-12-06-codex-0174-reviewer-tool-call.md; 0.177.3 (model-free and one model-backed review): docs/verification/2026-12-12-codex-0177-reviewer-isolation.md and docs/verification/2026-12-12-codex-0177-reviewer-tool-call.md
  "codex-review": { label: "Codex reviewer (codex-cli)", verified: ["0.146.0", "0.163.0", "0.164.0", "0.166.0", "0.169.0", "0.177.3"], gate: "isolation", probe: ["codex", "--version"], config: "codex_bin",
    parse: out => plain(out.trim().replace(/^codex-cli /, "")),
    trustNote: "Every launch still proves the MCP inventory, Apps/plugins/hooks disabled, sandbox read/write denial and the binary fence; a failed leg still refuses. Trust covers only the source-level claims those probes cannot see (docs/verification/2026-10-19-reviewer-isolation.md).",
    receipt: "docs/verification/2026-12-12-codex-0177-reviewer-isolation.md" },
  // Kimi 2.3.0 / Qwen 0.26.0 receipt: docs/verification/2026-10-22-kimi-qwen-compat.md; Kimi 2.3.1: docs/verification/2026-10-25-kimi-231-reviewer-compat.md; Kimi 2.3.2: docs/verification/2026-10-26-kimi-232-reviewer-compat.md; Kimi 2.4.1: docs/verification/2026-10-31-kimi-241-reviewer-compat.md; Kimi 2.5.1: docs/verification/2026-11-06-kimi-251-reviewer-compat.md; 2.7.2: docs/verification/2026-11-25-kimi-272-reviewer-compat.md; 2.8.1: docs/verification/2026-11-29-kimi-281-reviewer-compat.md
  "kimi-review": { label: "Kimi reviewer (kimi-code)", verified: ["2.2.0", "2.3.0", "2.3.1", "2.3.2", "2.4.1", "2.5.1", "2.7.2", "2.8.1"], gate: "isolation", probe: ["kimi", "--version"],
    parse: out => plain(out.trim()),
    trustNote: "Every launch still builds the private config, exact two-tool agent file and task-bound MCP; the native tool allowlist behaviour of an untested version is not re-proven. Measured on 2.11.0: the CLI puts the signed-in account's organization instructions into the reviewer's system prompt, and no setting was found that stops it; trusting that version accepts this (docs/verification/2026-12-26-kimi-2110-client-configs.md). Policy files that Kimi reads from a fixed operating system directory are a separate source the hub does not bind.",
    receipt: "docs/verification/2026-11-29-kimi-281-reviewer-compat.md" },
  // The interactive TUI's native-turn and background readbacks are a separate contract from headless ACP and reviewer isolation.
  // 2.7.2 model-free checks and pending live TUI legs: docs/verification/2026-11-25-kimi-tui-272.md
  // 2.8.1 host checks and pending live TUI legs: docs/verification/2026-11-29-kimi-tui-281.md
  "kimi-tui": { label: "Kimi TUI completion facts", verified: ["2.5.2"], gate: "contract", probe: ["kimi", "--version"],
    parse: out => plain(out.trim()),
    trustNote: "Only 2.5.2 has a live receipt for turn.prompt/turn.ended/prompt completion rows, background task inventory and launcher-bound plugin hooks. Another version keeps completion receipts disabled.",
    receipt: "docs/verification/2026-11-08-kimi-tui-completion-1282.md" },
  // #1808 T2: C0 (docs/verification/2026-10-30-445-capability-probes.md) verified one exact listing version per CLI.
  // Codex 0.174.0 and 0.177.3 add hosted live skills/list receipts. Listing admission remains exact-version, with no line.
  "kimi-capabilities": { label: "Kimi capability listing", verified: ["2.3.2", "2.9.0", "2.10.0"], gate: "contract", probe: ["kimi", "--version"],
    parse: out => plain(out.trim()),
    trustNote: "The available_commands_update shape was verified on 2.3.2, 2.9.0 and 2.10.0 (fixture model, no account). Another version lists nothing unless you trust it. An untested listing of this version may miss or misclassify entries. A capability you shared earlier can be invoked again without a new share if its digest still matches, because the digest covers neither the CLI version nor the skill content.",
    receipt: "docs/verification/2026-12-14-kimi-2100-compat.md" },
  "qwen-capabilities": { label: "Qwen capability listing", verified: ["0.26.1"], gate: "contract", probe: ["qwen", "--version"], config: "qwen_cmd",
    parse: out => plain(out.trim()),
    trustNote: "Only the available_commands_update shape and the _meta.source field of 0.26.1 were probed (fixture auth, no account). Another version lists nothing unless you trust it. An untested listing of this version may miss or misclassify entries. A capability you shared earlier can be invoked again without a new share if its digest still matches, because the digest covers neither the CLI version nor the skill content.",
    receipt: "docs/verification/2026-11-30-capability-listing-shape-1808.md" },
  "codex-capabilities": { label: "Codex capability listing", verified: ["0.166.0", "0.174.0", "0.177.3"], gate: "contract", probe: ["codex", "--version"], config: "codex_bin",
    parse: out => plain(out.trim().replace(/^codex-cli /, "")),
    trustNote: "Only the skills/list answers of 0.166.0, 0.174.0 and 0.177.3 were probed live (no account). Another version lists nothing unless you trust it. An untested listing of this version may miss or misclassify entries. A capability you shared earlier can be invoked again without a new share if its digest still matches, because the digest covers neither the CLI version nor the skill content.",
    receipt: "docs/verification/2026-12-12-compat-codex-capabilities-0.177.3.md" },
  // #1808 T3: surfaces the hub only WATCHES. An `observe` entry never refuses and no launch, start or restore path reads it; the daily watch, `ahub agents` and `ahub doctor` report it.
  // Receipt: docs/verification/2026-10-30-445-capability-probes.md (C0 `initialize` of Codex 0.166.0 and Kimi 2.3.2). The legs run a handshake without a model. See docs/verification/2027-01-02-kimi-acp-stability-2473.md for hosted Kimi runs.
  "codex-appserver": { label: "Codex app-server handshake", verified: ["0.166.0", "0.174.0", "0.177.3"], gate: "observe", probe: ["codex", "--version"], config: "codex_bin",
    parse: out => plain(out.trim().replace(/^codex-cli /, "")),
    trustNote: "Only the app-server initialize answer of 0.166.0, 0.174.0 and 0.177.3 was probed (no account; 0.174.0 and 0.177.3 on a hosted disposable runner). This entry is watched, never a gate: another version is reported and nothing is refused.",
    receipt: "docs/verification/2026-12-12-codex-appserver-0.177.3.md" },
  "kimi-acp": { label: "Kimi ACP handshake", verified: ["2.3.2"], gate: "observe", probe: ["kimi", "--version"],
    parse: out => plain(out.trim()),
    trustNote: "Verification covers ACP initialize and session/new with a fixture model and no account. An unknown version is reported and never blocks launch. Capability listing has its own version check.",
    receipt: "docs/verification/2026-11-30-capability-listing-shape-1808.md" },
  // ponytail: for this entry `verified` holds an unproven install reference (2.1.332), not a verified version. The upgrade path is allowing an empty `verified` for observe entries, which needs the
  // step-list and verified-length tests changed with the person's permission (test/compat.test.ts "every gated kind declares its verified set", the publisher patcher test and the watch test).
  "claude-channel": { label: "Claude Code channel flag", verified: ["2.1.332"], referenceOnly: true, gate: "observe", probe: ["claude", "--version"],
    parse: out => plain(out.trim().replace(/ \(Claude Code\)$/, "")),
    trustNote: "Watched only, never a gate, and no version is verified (2.1.332 is only the install reference, not something this leg proved). The leg checks that the installed parser still takes the launcher's development-channel flag (it is not named as an unknown option); it does not prove that a live session accepts channel messages. No real Claude parse error is recorded, so a real candidate may always come back not-run.",
    receipt: "docs/verification/2026-11-30-capability-listing-shape-1808.md" },
  // #1808 T4: the Orca CLI is an external contract the upgrade recovery depends on (src/cli/terminal-recovery.ts). It is watched, never a gate: no start or restore path reads this entry to refuse anything. `ahub doctor` and the upgrade
  // preflight run a local shape probe (src/cli/orca-probe.ts) and the daily watch lists a newer public release. Receipts: docs/verification/2026-11-02-orca-1.4.245-cli-contract.md and docs/verification/2026-11-06-orca-1.4.250-cli-contract.md.
  "orca-cli": { label: "Orca CLI", verified: ["1.4.245", "1.4.250"], gate: "observe", probe: ["orca", "--version"],
    parse: out => plain(out.trim()),
    trustNote: "Only read-only commands were checked on 1.4.245 and 1.4.250: terminal list, show and wait, and worktree current. Create, close and switch commands stay unchecked. This entry is watched, never a gate: another version is reported and nothing is refused.",
    receipt: "docs/verification/2026-11-06-orca-1.4.250-cli-contract.md" },
  jcode: { label: "Jcode", verified: ["0.98.1", "0.99.0", "0.99.1", "1.0.3", "1.5.0"], line: { min: "0.98.0", below: "1.1.0" }, gate: "contract", probe: ["jcode", "--quiet", "version", "--json"], config: "jcode_cmd",
    parse: out => { try { const v = JSON.parse(out).semver; return typeof v === "string" ? plain(v) : undefined; } catch { return undefined; } },
    trustNote: "The ACP, serve and MCP contract was verified on 0.98.1, 0.99.1 and 1.0.3, steering on 0.99.0, 0.99.1 and 1.0.3, and a hub delivery was acknowledged on 1.0.3. Exact 1.5.0 independently passed ACP, serve, MCP, active-turn steering, telemetry opt-out and production-peer delivery; an untested version inside the line may change those contracts. A real account, provider or model, the TUI form and Linux builds stay unverified.",
    receipt: "docs/verification/2026-12-10-jcode-1.5.0-followup.md" },
  agy: { label: "agy", verified: ["1.4.2", "1.4.7", "1.4.12", "1.5.3", "1.5.21", "1.5.24", "1.5.25", "1.5.27", "1.5.30"], line: { min: "1.4.0", below: "1.5.0" }, gate: "contract", probe: ["agy", "--version"],
    parse: out => plain(out.trim()),
    trustNote: "Exact 1.5.3, 1.5.21, 1.5.24, 1.5.25, 1.5.27 and 1.5.30 repeat the account-free CLI/plugin MCP, hooks, normal close and actual-launcher nonce legs; 1.5.21-1.5.30 also show that the provider declarations run_workflow, swarm and update_steps reach the PreToolUse hook before any effect (1.5.21-1.5.27 refused natively; 1.5.30 reached PostToolUse with no file effect or extra process). Existing 1.4.x verified receipts remain unchanged. Other 1.5.x versions, real model/account behavior, headless ACP and native permission mappings remain unverified.",
    receipt: "docs/verification/2026-12-15-agy-1.5.30.md" },
  // Receipt: docs/verification/2026-11-22-qwen-0283-acp.md (0.27.1 and 0.28.3).
  qwen: { label: "Qwen Code", verified: ["0.25.0", "0.26.0", "0.26.1", "0.26.4", "0.26.5", "0.26.8", "0.26.9", "0.27.0", "0.27.1", "0.28.3", "0.29.8"], gate: "contract", probe: ["qwen", "--version"], config: "qwen_cmd",
    parse: out => plain(out.trim()),
    trustNote: "Native ACP identity, mode ids and permission callbacks were re-checked without inference on 0.26.4, 0.26.5 and 0.26.8 (macOS arm64 and Linux x86_64); exact 0.26.9, 0.27.0, 0.27.1, 0.28.3 and 0.29.8 repeat those account-free probes on macOS arm64. Real model turns and Linux repetition of those versions remain unverified. The historical A/B/B setter result did not identify the third request's purpose. Exact 0.26.9 and 0.27.0 pass isolated suggestions-off A/B/clear/A probes; production live-setter admission stays unavailable pending a separate decision. Another version may change those contracts.",
    receipt: "docs/verification/2026-12-10-qwen-0298-acp.md" },
  // Receipt: docs/verification/2026-11-22-qwen-0283-dual-output.md. The dual-output contract (input file, event file, can_use_tool control requests) is its own entry:
  // the ACP receipts of the headless `qwen` entry say nothing about it, so this entry carries its own exact versions and no `line`.
  "qwen-dual": { label: "Qwen Code dual-output TUI", verified: ["0.26.1", "0.27.0", "0.27.1", "0.28.3", "0.29.8"], gate: "contract", probe: ["qwen", "--version"], config: "qwen_cmd",
    parse: out => plain(out.trim()),
    trustNote: "Exact 0.27.0, 0.27.1, 0.28.3 and 0.29.8 each repeat normal-Bus Q2 and account-free normal-mode Q3/Q5/Q6/Q7 on macOS arm64 against a matched control. Existing deny and external-stop limits remain. Real model/account turns, Linux and lifetime containment remain unverified; direct busy-submit characterization is separate from normal-Bus Q2.",
    receipt: "docs/verification/2026-12-10-qwen-0298-dual-output.md" },
} as const satisfies Record<string, CompatPolicy>;
export type CompatId = keyof typeof COMPAT;
/** #1808: a `referenceOnly` entry must be gate `observe`. Run once over the table below, and by the test over a bad one. */
export function referenceOnlyProblems(table: Record<string, CompatPolicy>): string[] {
  return Object.entries(table).filter(([, policy]) => policy.referenceOnly === true && policy.gate !== "observe").map(([id]) => id);
}
const referenceOnlyBad = referenceOnlyProblems(COMPAT);
if (referenceOnlyBad.length) throw new Error(`COMPAT referenceOnly needs gate observe: ${referenceOnlyBad.join(", ")}`);

/**
 * #1808: exact versions that decide something other than a launch gate. They live here so no other file holds a native CLI version, and they are
 * deliberately NOT `COMPAT` entries: a person's trust, a `line` or an `observe` gate would widen a model setter and an instruction receipt.
 * Each check is an exact `includes` or `===` on the observed version and never goes through `assessVersion`.
 */
/** The Kimi version whose `set_config_option` model setter has a receipt (docs/verification/2026-11-08-kimi-252-model-setter-1317.md). */
export const KIMI_SETTER_VERSION = "2.5.2";
/** The Claude versions whose transcript record shape the instruction receipt was probed on. */
export const INSTRUCTION_PROBED_VERSIONS: readonly string[] = Object.freeze(["2.1.328", "2.1.329"]);
export function piCommand(explicit?: readonly string[]): string[] {
  if (explicit?.length) return [...explicit];
  const pin = readPiPin(COMPAT.pi.verified);
  return pin ? [pin.command] : ["pi"];
}
type CommandConfig = { codex_bin: string; jcode_cmd: string[]; qwen_cmd: string[]; pi?: { cmd?: string[] } };
/** Config keys that select a gated CLI executable (`COMPAT[id].config`). */
export const COMPAT_COMMAND_KEYS: readonly string[] = Object.freeze(
  [...new Set((Object.values(COMPAT) as readonly CompatPolicy[]).map(policy => policy.config).filter((key): key is NonNullable<CompatPolicy["config"]> => key !== undefined))],
);
/**
 * True when `id` currently resolves to a verified hub-owned install rather than an explicit project command or PATH
 * executable. Checked synchronously on read (no subprocess), matching `readTrust()` (#2141).
 */
export function hubPinnedVerified(id: CompatId, config?: Pick<CommandConfig, "pi">, home?: string): boolean {
  return id === "pi" && !config?.pi?.cmd?.length && !!readPiPin(COMPAT.pi.verified, home);
}
/** The configured executables the native gates use; the rest probe their PATH default. */
export function configuredCommands(config: CommandConfig): Partial<Record<CompatId, readonly string[]>> {
  const out: Partial<Record<CompatId, readonly string[]>> = {};
  for (const [id, policy] of Object.entries(COMPAT) as [CompatId, CompatPolicy][]) {
    if (!policy.config) continue;
    const value = policy.config === "pi.cmd" ? config.pi && piCommand(config.pi.cmd) : config[policy.config];
    if (value !== undefined) out[id] = typeof value === "string" ? [value] : value;
  }
  return out;
}
export const isCompatId = (id: unknown): id is CompatId => typeof id === "string" && Object.hasOwn(COMPAT, id);

export type CompatVerdict =
  | { ok: true; state: "verified" | "in-line" | "trusted" | "observed"; version: string; note?: string }
  | { ok: false; state: "refused" | "unknown"; version?: string; reason: string };

const parts = (v: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
const compare = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
/** Receipt publication appends entries, including receipts for older versions. */
export function newestVerifiedPiVersion(): string {
  return COMPAT.pi.verified.reduce((newest, version) => compare(parts(version)!, parts(newest)!) > 0 ? version : newest);
}
function inLine(version: string, line?: { min: string; below: string }): boolean {
  const v = parts(version);
  return !!line && !!v && compare(v, parts(line.min)!) >= 0 && compare(v, parts(line.below)!) < 0;
}

/** A refusal the daemon may show as is: it names only versions and a command. */
export const VERSION_REFUSAL = "Version not verified: ";
/** A window of one minor (1.4.0 up to 1.5.0) reads as "the 1.4.x line". */
function lineText(line: { min: string; below: string }): string {
  const [a, b] = [parts(line.min)!, parts(line.below)!];
  return a[2] === 0 && b[2] === 0 && a[0] === b[0] && b[1] === a[1]! + 1 ? `the ${a[0]}.${a[1]}.x line` : `the line ${line.min} up to ${line.below}`;
}
export function describe(id: CompatId): string {
  const p: CompatPolicy = COMPAT[id];
  return `${p.referenceOnly ? `reference ${p.verified.join(", ")} (not verified)` : `verified ${p.verified.join(", ")}`}${p.line ? `; compatible: ${lineText(p.line)}` : ""}`;
}

/** `trusted` defaults to this machine's record; tests and the CLI pass their own. */
export function assessVersion(id: CompatId, observed: unknown, trusted: readonly TrustEntry[] = readTrust()): CompatVerdict {
  const policy: CompatPolicy = COMPAT[id];
  const version = typeof observed === "string" ? plain(observed) : undefined;
  if (!version && policy.gate === "observe") return { ok: true, state: "observed", version: "unknown", note: `${policy.label} version could not be read; nothing is refused` };
  if (!version) return { ok: false, state: "unknown", reason: `${VERSION_REFUSAL}${policy.label} version unknown (${describe(id)}); check that the executable runs` };
  if (policy.referenceOnly) return { ok: true, state: "observed", version, note: `${policy.label} ${version} is watched; ${policy.verified.join(", ")} is only a reference version, not verified; nothing is refused` };
  if (policy.verified.includes(version)) return { ok: true, state: "verified", version };
  if (policy.gate === "observe") return { ok: true, state: "observed", version, note: `${policy.label} ${version} is watched, not verified (${describe(id)}); nothing is refused` };
  if (trusted.some(entry => entry.id === id && entry.version === version)) return { ok: true, state: "trusted", version, note: `${policy.label} ${version} is untested; trusted on this machine by the person` };
  if (policy.gate === "contract" && inLine(version, policy.line)) return { ok: true, state: "in-line", version, note: `${policy.label} ${version} is untested (${describe(id)}); launching on the compatible line` };
  return { ok: false, state: "refused", version, reason: `${VERSION_REFUSAL}${policy.label} ${version} (${describe(id)}). Install a verified version, or accept this one on this machine with: ahub agents trust ${id} ${version} (ahub agents --latest says which release verifies it)` };
}

export interface TrustEntry { id: CompatId; version: string; at: number }
const MAX_TRUST = 64;
export const trustFile = (home = hubHome()) => join(home, "agent-compat.json");

const MAX_BYTES = 64 * 1024;
/** An unreadable, linked, oversized or invalid record trusts nothing. */
export function readTrust(file = trustFile()): TrustEntry[] {
  let fd: number | undefined;
  try {
    // O_NONBLOCK: a FIFO planted at the record path must not stall a synchronous version gate; fstat refuses it.
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BYTES) return [];
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes, 0, info.size, 0) !== info.size) return [];
    const raw = JSON.parse(bytes.toString("utf8"));
    if (raw?.schemaVersion !== 1 || !Array.isArray(raw.trusted) || raw.trusted.length > MAX_TRUST) return [];
    const rows = raw.trusted.filter((row: unknown): row is TrustEntry => {
      const r = row as TrustEntry;
      return !!r && isCompatId(r.id) && typeof r.version === "string" && plain(r.version) === r.version && Number.isSafeInteger(r.at);
    });
    return rows.length === raw.trusted.length ? rows : [];
  } catch { return []; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Person-only (the CLI classifier refuses agent shells). Writes atomically; returns the new record. */
export function writeTrust(id: CompatId, version: string, revoke: boolean, file = trustFile(), now = Date.now()): TrustEntry[] {
  if (plain(version) !== version) throw new Error("trust needs an exact version such as 1.2.3");
  const rows = readTrust(file).filter(row => !(row.id === id && row.version === version));
  if (!revoke) rows.push({ id, version, at: now });
  if (rows.length > MAX_TRUST) throw new Error(`at most ${MAX_TRUST} trusted versions; revoke some first`);
  const parent = dirname(file);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = lstatSync(parent);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("the hub home is not a plain directory; trust not written");
  const target = lstatSync(file, { throwIfNoEntry: false });
  if (target && !target.isFile()) throw new Error("the trust record is not a regular file; trust not written");
  // A unique, exclusively created temporary file: an existing name or a planted link fails instead of being followed.
  const temporary = join(parent, `.agent-compat.${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, trusted: rows }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try { renameSync(temporary, file); }
  catch (error) { unlinkSync(temporary); throw error; }
  return rows;
}
