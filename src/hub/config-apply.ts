import { DECLARATION_START_MODE_PEERS } from "../adapters/declaration-catalog.ts";
import { operationalNumber, OPERATIONAL_NUMBERS } from "./operational-settings.ts";
import { parseResearchRunners } from "./research-runner.ts";
import { QUEUE_BACKPRESSURE_LIMITS } from "./queue-backpressure.ts";
import { operationalSettingKey } from "./operational-authority.ts";
import { DEFAULT_BRIDGE_WINDOW, bridgeWindowSettings } from "./protocol-window.ts";
import { remoteRunnerConfig } from "./check-runner.ts";
import { ACTION_CLASSES } from "./action-class.ts";
import { actionPolicyConfig } from "./action-policy.ts";
import { adapterModuleDeclarations } from "../adapters/external-declarations.ts";
import { externalMetadataDefinitions, type ExternalAdapterMetadata } from "../adapters/external-metadata.ts";
import { reviewerPoolConfig } from "./reviewer-pool-config.ts";
import type { HubConfig } from "./config.ts";
import { ALL_MACHINE_LOCAL, configRepositoryPresent, configTracked } from "./config-trust.ts";
import { structuralLeaf } from "./config-tier.ts";
import { NATIVE_CONFIGURATION } from "../adapters/definitions/native-configuration.ts";
import { createProjectDeclarationCatalog, DECLARATION_DEFAULT_REVIEW_POOL as DEFAULT_REVIEW_POOL, DECLARATION_REVIEW_POOL_KINDS as REVIEW_POOL_KINDS, DECLARATION_SUPPORTED_PEERS as SUPPORTED_PEERS, DECLARATION_PLANNER_PEERS as PLANNER_PEERS } from "../adapters/declaration-catalog.ts";
import type { ProjectAdapterCatalog } from "../adapters/registry-types.ts";
import { CLASSES } from "./board.ts";
import { permissionDefaults } from "./permission-mode.ts";
import { roadmapConfig } from "./roadmap.ts";
import { peerStartConfig, terminalTemplate } from "./start-mode.ts";
import { checkStartAgents } from "./start-agents.ts";
import { catalogAssignments } from "./roles.ts";
import { resolveProfile } from "./profiles.ts";
import { foldersConfig, schedulesConfig } from "./schedules.ts";
import { MEMORY_REVIEW_CAP_MAX, MEMORY_REVIEW_MAX_NOTES, memoryReviewConfig } from "./memory-review.ts";
import { corpusConfig } from "./corpus-config.ts";
import { taskSweepConfig } from "./task-sweep.ts";
import { projectionConfig } from "./text-projection.ts";
import { validateInstances, type InstancesConfig } from "./instances.ts";
import { peerRosterConfig, staleInstanceKey } from "./roster.ts";
import { CHARACTER_IDS } from "../pet/characters.ts";
import { autonomyOwnership, checkSettingValue, settingDef } from "./settings.ts";
import { petPalette, stripLegacyPetWindow, PET_WINDOW_RETIRED_NOTICE } from "../pet/config.ts";
import { parseSpecsConfig } from "./specs-config.ts";

type ApplyClass = "live" | "next use" | "restart";
interface ApplyRule { applies: ApplyClass; reason?: string }
interface ConfigIdentityScope { catalog: ProjectAdapterCatalog; instances: InstancesConfig }
/** Plain captured metadata stays cloneable with ConfigSources; native callbacks are compiled outside it. */
export interface ConfigIdentitySnapshot { adapters?: HubConfig["adapters"]; externalAdapters?: readonly ExternalAdapterMetadata[]; instances: InstancesConfig }
export function configIdentityScope(snapshot: ConfigIdentitySnapshot): ConfigIdentityScope {
  return { catalog: createProjectDeclarationCatalog(snapshot.adapters, externalMetadataDefinitions(snapshot.externalAdapters)), instances: snapshot.instances };
}
interface ConfigChange extends ApplyRule { key: string; before: unknown; after: unknown }
export interface ConfigLayer { name: "config.json" | "config.local.json"; raw: Record<string, unknown> }
interface ReloadGuard { key: string; path: readonly string[]; risk: "safe" | "raises"; floor?: string | boolean | number; store: "runtime" | "config" | "routing" }
interface ConfigAuthorizationInput {
  key: string;
  before: unknown;
  after: unknown;
  source: "config" | "routing";
  /** Captured host filename, not the requested setting or a caller-provided authority. */
  sourceFile?: string;
  tracked: boolean | undefined;
  authority: "ordinary" | "settings" | "terminal" | "conductor";
  /** The daemon supplies this only for the selected setting or an explicitly confirmed reload key. */
  confirmed?: boolean;
  /** Root proved the destination equals an unchanged, effective startup declaration in this origin. */
  acceptedFallback?: boolean;
  /** The prospective settled planner/conductor holder sets change, even if the raw role list shrinks. */
  settledHolderChange?: boolean;
  /** #689: the daemon sets this only for a structural edit it validated and wrote itself; `structuralLeaf` still decides the key. */
  structural?: boolean;
  guard?: ReloadGuard;
}
interface ConfigAuthorizationDecision { key: string; allowed: boolean; guarded: boolean; reason: string }

/** Pure per-leaf authority. Schema validation and named-key selection precede this decision. */
export function authorizeConfigLeaf(input: ConfigAuthorizationInput): ConfigAuthorizationDecision {
  const { key, before, after } = input;
  const result = (allowed: boolean, guarded: boolean, reason: string): ConfigAuthorizationDecision => ({ key, allowed, guarded, reason });
  const runners = key === "research.runners" || key.startsWith("research.runners.") || key === "research"
    && [before, after].some(value => !!value && typeof value === "object" && Object.hasOwn(value, "runners"));
  if (input.source === "config" && key === "pet.window") return result(false, false, PET_WINDOW_RETIRED_NOTICE);
  if (runners) {
    if (input.source !== "config" || input.sourceFile !== "config.local.json" || input.tracked !== false) return result(false, true, "research.runners requires untracked config.local.json");
    if (input.authority === "conductor") return result(false, true, "runner registration is person only");
  }
  if (key === "action_policy" || key.startsWith("action_policy.")) {
    if (input.sourceFile !== "config.local.json") return result(false, true, "action policy requires .agenthub/config.local.json");
    if (input.tracked !== false) return result(false, true, "action policy requires an untracked machine-local source");
  }
  const remote = key === "checks.remote" || key.startsWith("checks.remote.") || key === "checks.runner" && after === "remote"
    || key === "checks" && !!after && typeof after === "object" && ((after as Record<string, unknown>).runner === "remote" || (after as Record<string, unknown>).remote !== undefined);
  if (remote && after !== undefined && (input.sourceFile !== "config.local.json" || input.tracked !== false)) return result(false, true, "remote checks require untracked config.local.json");
  if (same(before, after)) return result(true, false, "unchanged");
  const supplied = input.guard;
  const guard = supplied && (key === supplied.key || key === `${supplied.store === "routing" ? "routing." : ""}${supplied.path.join(".")}`) ? supplied : undefined;
  if (input.authority === "conductor" && (!guard || input.source !== "config" || guard.store !== "config" || input.structural
    || !(operationalSettingKey(key) || /^roster\.[a-z][a-z0-9-]{0,31}$/.test(key)))) return result(false, true, "conductor changes require one selected operational registry setting");
  const machine = input.source === "config" && ALL_MACHINE_LOCAL.some(path => key === path || key.startsWith(`${path}.`));
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
  const subset = (smaller: unknown, larger: unknown) => strings(larger) && (smaller === undefined || strings(smaller) && smaller.every(item => larger.includes(item)));
  const numeric = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  let tightening = false;
  if (guard?.floor !== undefined && same(after, guard.floor)) tightening = true;
  if ((key.startsWith("tasks.wip_limits.") || key === "tasks.wip_default") && numeric(before) && numeric(after) && after <= before) tightening = true;
  if (key === "routing.constraints.pii" && before === "off" && after === "local_only") tightening = true;
  if (key === "routing.signals.pii_screen" && before === "off" && after === "local") tightening = true;
  if (key === "routing.signals.pii_patterns" && strings(after) && (before === undefined || strings(before) && before.every(pattern => after.includes(pattern)))) tightening = true;
  if (key.startsWith("roles.") && subset(after, before)) tightening = true;
  if (key.startsWith("capabilities.") && strings(after) && (before === undefined || subset(after, before))) tightening = true;
  if (["limits.sender_per_min", "limits.pair_per_min", "limits.important_per_hour"].includes(key)
    && numeric(before) && numeric(after) && after > 0 && (before === 0 || after <= before)) tightening = true;
  if (key === "limits.repeat_window_s" && numeric(before) && numeric(after) && after >= before) tightening = true;
  if (key === "conductor.feed") {
    const levels = ["off", "own", "all"];
    if (typeof before === "string" && typeof after === "string" && levels.includes(before) && levels.includes(after) && levels.indexOf(after) < levels.indexOf(before)) tightening = true;
  }
  if (["inference.enabled", "inference.triage", "review.adaptive"].includes(key) && before === true && after === false) tightening = true;
  if (key === "review.min_reviews" && numeric(before) && numeric(after) && after >= before) tightening = true;
  if (tightening && !input.settledHolderChange) return result(true, false, "semantic tightening");
  // Only init writes these guides. Their validated choices have no daemon authority.
  if (input.source === "config" && typeof after === "boolean" && (key === "tools.alean.enabled" || key === "tools.arev.enabled")) return result(true, false, "init guide selection");
  if (input.source === "config" && (key === "pet" || key.startsWith("pet."))) return result(true, false, "console-local presentation");
  if (guard?.risk === "safe" && !machine) return result(true, false, "safe registered setting");
  if (input.acceptedFallback && !machine) {
    const person = input.authority === "terminal" || (input.authority === "settings" || input.authority === "conductor") && !!guard;
    return result(person && input.confirmed === true, true, "restoring an unchanged effective startup value needs this key to be explicitly confirmed");
  }
  // Every other policy change is conservative: person intent never turns tracked or unknown code into host authority.
  if (input.tracked !== false) return result(false, true, input.tracked ? "guarded source is tracked; retain the running value" : "guarded source trust is unknown; retain the running value");
  if (input.authority === "ordinary") return result(false, true, "guarded change needs a selected setting or a confirmed terminal reload");
  // #689: a structural key (never an executable or secret one) written by the daemon's own validated edit, from a settings session.
  if (input.authority === "settings" && !guard && input.structural === true && input.confirmed === true && input.source === "config" && input.sourceFile === "config.local.json" && structuralLeaf(key)) return result(true, true, "confirmed structural edit");
  if (input.authority === "settings" && !guard) return result(false, true, "nonregistered policy requires a confirmed terminal reload");
  if (input.confirmed !== true) return result(false, true, "guarded change needs explicit confirmation for this key");
  return result(true, true, guard ? "confirmed registered setting" : "confirmed terminal reload");
}
type TrustLayer = ConfigLayer | { name: "routing.toml" | "routing.local.toml"; raw: Record<string, unknown> };
type Authority = "ordinary" | "settings" | "terminal" | "conductor";
type Check = (value: unknown, key: string) => void;
const fail = (key: string, reason = "invalid value"): never => { throw new Error(`${key}: ${reason}`); };
const object = (value: unknown, key: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(key, "must be an object");
  return value as Record<string, unknown>;
};
const bool: Check = (v, k) => { if (typeof v !== "boolean") fail(k, "must be a boolean"); };
const text: Check = (v, k) => { if (typeof v !== "string" || v.length > 16_384 || /[\x00-\x1f\x7f]/.test(v)) fail(k, "must be bounded text"); };
const number = (min = 0, max = Number.MAX_SAFE_INTEGER, integer = false): Check => (v, k) => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || integer && !Number.isSafeInteger(v)) fail(k, "number outside bounds");
};
/** Reuse the existing numeric schema validator with the operational row's one set of bounds. */
const operationalNumberCheck = (key: string): Check => {
  const def = operationalNumber(key);
  if (!def) return fail(key, "unknown operational setting");
  return number(def.min, def.max, def.type === "integer");
};
/** Startup and reload share the same fixed descriptors and numeric schema checks. */
export function validateOperationalConfig(raw: unknown): void {
  for (const def of OPERATIONAL_NUMBERS) {
    let value: unknown = raw;
    for (const part of def.path) {
      if (value === undefined) break;
      if (!value || typeof value !== "object" || Array.isArray(value)) return fail(def.key, "parent must be an object");
      value = Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined;
    }
    if (value !== undefined) operationalNumberCheck(def.key)(value, def.key);
  }
}
const words = (values: readonly string[]): Check => (v, k) => { if (typeof v !== "string" || !values.includes(v)) fail(k, "unknown choice"); };
const strings: Check = (v, k) => { if (!Array.isArray(v) || v.length > 1024) return fail(k, "must be a bounded string list"); for (const x of v) text(x, k); };
const argv: Check = (v, k) => { strings(v, k); if (!(v as string[]).length || (v as string[]).some(x => !x)) fail(k, "must be a nonempty argv"); };
const shapes = new WeakMap<Check, { fields?: Record<string, Check>; item?: Check; keys?: readonly string[] }>();
const map = (check: Check, keys?: readonly string[]): Check => {
  const fn: Check = (v, k) => { for (const [key, value] of Object.entries(object(v, k))) {
    if (["__proto__", "constructor", "prototype"].includes(key) || keys && !keys.includes(key)) fail(`${k}.${key}`, "unknown key"); check(value, `${k}.${key}`);
  } };
  shapes.set(fn, { item: check, keys }); return fn;
};
const block = (schema: Record<string, Check>): Check => {
  const fn: Check = (v, k) => { for (const [key, value] of Object.entries(object(v, k))) {
    if (!Object.hasOwn(schema, key)) fail(`${k}.${key}`, "unknown key"); if (value !== undefined) schema[key]!(value, `${k}.${key}`);
  } };
  shapes.set(fn, { fields: schema }); return fn;
};
const peerMap = (check: Check) => map(check, SUPPORTED_PEERS);
export const GUIDE_TOOLS = ["alean", "arev"] as const;
export const validateToolGuidance = map(block({ enabled: bool }), GUIDE_TOOLS);
const timerSeconds = number(1, 2_147_483_647 / 1000), timerMinutes = number(1, 2_147_483_647 / 60_000);
const petFields: Record<string, Check> = {
  character: words(CHARACTER_IDS),
  size: words(["line", "mini", "full"]),
  glyphs: words(["auto", "ascii", "blocks"]),
  blink: bool,
  bell: bool,
  palette: (v, k) => { if (!petPalette(v)) fail(k, "unknown choice"); },
};
export const validatePetConfig: Check = (v, k) => {
  if (v === false) return;
  block(petFields)(stripLegacyPetWindow(v), k);
};
shapes.set(validatePetConfig, { fields: petFields });
// #1329: memory.review is a block inside the memory block, so the key walk needs its own shape, and its whole-block rule
// (an enable without both caps is refused) runs after the leaf types.
const memoryReviewFields: Record<string, Check> = {
  enabled: bool, every: text, projects: strings, peer: text, max_notes: number(1, MEMORY_REVIEW_MAX_NOTES, true),
  max_tokens_run: number(1, MEMORY_REVIEW_CAP_MAX, true), max_tokens_week: number(1, MEMORY_REVIEW_CAP_MAX, true),
};
const memoryReviewCheck: Check = (v, k) => { if (v === undefined) return; block(memoryReviewFields)(v, k); memoryReviewConfig(v); };
shapes.set(memoryReviewCheck, { fields: memoryReviewFields });
const nativeValidators = { bool, text, strings, argv, number, words, block };
const researchRunners: Check = value => { parseResearchRunners(value); };
shapes.set(researchRunners, { item: block({ publicKey: text, projects: strings, revoked: bool }) });
const schema: Record<string, Check> = {
  _autonomy: v => { autonomyOwnership(v); },
  ...Object.assign({}, ...NATIVE_CONFIGURATION.map(policy => policy.schema?.(nativeValidators) ?? {})),
  watchdog_ms: number(1, 2_147_483_647), kimi_cmd: argv, qwen_cmd: argv, jcode_cmd: argv, codex_bin: text, jcode_home: text, jcode_home_auto: bool, jcode_mcp_allow: strings, jcode_provider_profile: text,
  action_policy: block({ enabled: bool, floor: bool, always_ask: (v, k) => { actionPolicyConfig({ always_ask: v }); }, budgets: map(number(0, 1000, true), ACTION_CLASSES) }),
  permission_modes: v => { permissionDefaults(v); }, protect_instruction_files: bool,
  instructed: block({ mode: words(["off", "exact", "intent"]) }),
  adapter_modules: v => { adapterModuleDeclarations(v); },
  adapters: v => { createProjectDeclarationCatalog(v); }, instances: v => { validateInstances(v, createProjectDeclarationCatalog()); }, pet: validatePetConfig,
  batch_max: number(1, 100_000, true), batch_ms: number(0, 2_147_483_647), queue_cap: number(1, 1_000_000, true),
  memory: block({ enabled: bool, worker_url: text, inject_tokens: number(0, 1_000_000, true), brief_items: number(0, 10_000, true), native: bool,
    short_ttl_days: number(1, 3650, true), sync_interval_min: number(0, 1440, true), suggest_edges: bool, preface_unused_after: number(0, 100_000, true),
    review: memoryReviewCheck }),
  roster: peerMap(bool), roles: map(strings), planner: words(PLANNER_PEERS), profile: words(["dev", "research", "writing", "general"]),
  profile_overrides: (v, k) => { map(() => {})(v, k); const fields = object(v, k); for (const name of ["classes", "role_text", "catalog_roles"]) if (fields[name] !== undefined) map(() => {})(fields[name], `${k}.${name}`); resolveProfile("dev", v); },
  catalog_roles: (v, k) => { map(() => {})(v, k); catalogAssignments(v); },
  pii: block({ paths: strings }), data: block({ readonly: strings }),
  text_projection: v => { projectionConfig(v); },
  corpus: v => { corpusConfig(v); },
  specs: (v, k) => { block({ enabled: bool, review: words(["off", "report", "require"]), roots: strings, stamps_file: text })(v, k); parseSpecsConfig(v); },
  tools: validateToolGuidance,
  // S6 owns this closed schema at the committed candidate boundary; config.local is ignored before runtime publication.
  release: () => {},
  conductor: block({ feed: words(["own", "all", "off"]), approval_wait_s: number(0, 2_147_483_647 / 1000) }),
  budget: block({ gate: number(0, 1), stale_min: timerMinutes, poll_min: timerMinutes, checkpoint_timeout_s: timerSeconds, kimi_tokens_5h: number(0), wait_max_min: number(0), cross_account_handoff: bool, rotate: block({ mode: words(["off", "shadow", "enforce"]), at_tokens: number(1), after_calls: number(1, Number.MAX_SAFE_INTEGER, true), after_idle_min: number(1, Number.MAX_SAFE_INTEGER / 60_000) }) }),
  context: block({ gate: number(0, 1), stale_min: timerMinutes, max_assignment_used: number(0, 1) }),
  supervision: block({ mode: words(["off", "shadow", "advisory"]) }),
  compat_local: block({ enabled: bool }),
  edit_governance: block({ arm: words(["baseline", "route_guard", "occ_guard", "combined_guard"]) }),
  // #2118: roadmap.spec_ack_since is validated by the same owner that reads it, so a reload accepts exactly what roadmapConfig accepts.
  roadmap: block({ github_mirror: bool, github_write: words(["off", "conductor"]), spec_ack_since: value => { roadmapConfig({ spec_ack_since: value }); } }),
  bus: block({ max_attempts: operationalNumberCheck("bus.max_attempts"), digest_max: operationalNumberCheck("bus.digest_max"), pull_budget_bytes: operationalNumberCheck("bus.pull_budget_bytes"), notes_kept: operationalNumberCheck("bus.notes_kept"), terminal_history_limit: operationalNumberCheck("bus.terminal_history_limit"), accepted_settle_ms: operationalNumberCheck("bus.accepted_settle_ms"), hold_notice_ms: number(0, 86_400_000, true) }),
  adapter_timing: block({ acp_tool_ceiling_min: operationalNumberCheck("adapter_timing.acp_tool_ceiling_min"), acp_activity_batch_ms: operationalNumberCheck("adapter_timing.acp_activity_batch_ms"), jcode_steer_timeout_s: operationalNumberCheck("adapter_timing.jcode_steer_timeout_s") }),
  model_relay: block({ cooldown_failures: operationalNumberCheck("model_relay.cooldown_failures"), cooldown_s: operationalNumberCheck("model_relay.cooldown_s"), cooldown_cap_s: operationalNumberCheck("model_relay.cooldown_cap_s"), terminal_history_limit: operationalNumberCheck("model_relay.terminal_history_limit") }),
  console: block({ poll_ms: operationalNumberCheck("console.poll_ms"), notice_ms: operationalNumberCheck("console.notice_ms"), history_limit: operationalNumberCheck("console.history_limit"), pending_stream_limit: operationalNumberCheck("console.pending_stream_limit"), attention_limit: operationalNumberCheck("console.attention_limit") }),
  inference: block({ enabled: bool, digest_min_items: operationalNumberCheck("inference.digest_min_items"), digest_min_chars: operationalNumberCheck("inference.digest_min_chars"), triage: bool, backoff_min: operationalNumberCheck("inference.backoff_min") }),
  omniroute: block({ urls: strings, api_key_file: text, access_hosts: strings, cf_client_id_file: text, cf_client_secret_file: text }),
  mlx: block({ enabled: bool, provider: words(["legacy", "ollama"]), host: text, runtimeDir: text, modelPath: text, bin: text, port: number(1, 65535, true), model: text, sourceModel: text,
    contextWindow: number(1), maxInputTokens: number(1), maxTokens: number(1), maxConcurrency: number(1, 1024, true) }),
  approvals: block({ timeout_s: timerSeconds, notify: bool }), tasks: block({ groom_fyi_window_min: operationalNumberCheck("tasks.groom_fyi_window_min"), demote_at: operationalNumberCheck("tasks.demote_at"), demotion_half_life_h: operationalNumberCheck("tasks.demotion_half_life_h"), contradiction_window_days: operationalNumberCheck("tasks.contradiction_window_days"), rescreen_max: operationalNumberCheck("tasks.rescreen_max"), split_min_observations: operationalNumberCheck("tasks.split_min_observations"), split_max_failure_share: operationalNumberCheck("tasks.split_max_failure_share"), release_after_min: number(0), wip_limits: map(number(0, 32, true)), wip_default: number(0, 32, true), escalate_after: number(1, 10, true), auto_pull: bool, auto_pull_unreserved: bool, queue_backpressure: block({ max_queued: number(0, QUEUE_BACKPRESSURE_LIMITS.max_queued, true), max_oldest_s: number(0, QUEUE_BACKPRESSURE_LIMITS.max_oldest_s, true) }) }),
  schedules: v => { schedulesConfig(v); },
  folder_triggers: v => { foldersConfig(v); },
  task_sweep: (v, k) => { block({ enabled: bool, auto_reassign: bool, no_writes_turns: number(0, Number.MAX_SAFE_INTEGER, true), interval_s: timerSeconds, unaccepted_min: timerMinutes, idle_min: timerMinutes, review_min: timerMinutes, ready_min: timerMinutes, ladder_min: timerMinutes, person_owner_min: timerMinutes })(v, k); taskSweepConfig(v); },
  checks: (v, k) => { for (const [key, value] of Object.entries(object(v, k))) {
    if (value === undefined) continue;
    if (key === "timeout_s") timerSeconds(value, `${k}.${key}`);
    else if (key === "runner") words(["container", "remote"])(value, `${k}.${key}`);
    else if (key === "remote") remoteRunnerConfig(value);
    else if (/^[a-z][a-z0-9_]{0,47}$/.test(key)) text(value, `${k}.${key}`); else fail(`${k}.${key}`, "unknown key");
  } },
  visuals: block({ retention_days: number(1, 3650, true) }),
  snapshots: block({ enabled: bool, keep: number(1, 1_000_000, true) }), research: block({ enabled: bool, runners: researchRunners }), bench: block({ enabled: bool }), host: block({ shared: bool }),
  worktrees: block({ quiet_days: number(0, 3650, true), alert_over: number(0, 100_000, true) }),
  // #1053: how long an unanswered question waits (`ttl_s`, 1 minute to 30 days) and, per adapter kind, how long a `hub_ask` call waits for the person before it answers `pending`.
  questions: block({ ttl_s: number(60, 2_592_000, true), wait_ms: map(number(1000, 600_000, true)) }),
  peers: (v, k) => { map(block({ start_mode: words(["tui", "headless"]) }), DECLARATION_START_MODE_PEERS)(v, k); peerStartConfig(v); },
  terminal: (v, k) => { block({ open: strings })(v, k); terminalTemplate(object(v, k).open); },
  start: (v, k) => { block({ agents: strings })(v, k); if (object(v, k).agents !== undefined) checkStartAgents(object(v, k).agents, `${k}.agents`); },
  limits: block({ sender_per_min: number(0), pair_per_min: number(0), important_per_hour: number(0), repeat_window_s: number(0) }),
  review: block({ adaptive: bool, min_reviews: number(1, Number.MAX_SAFE_INTEGER, true), pool: v => { reviewerPoolConfig({ pool: v }, DEFAULT_REVIEW_POOL, REVIEW_POOL_KINDS); }, rerotate: bool, same_family: words(["fallback", "never"]),
    gate: value => { reviewerPoolConfig({ gate: value }, DEFAULT_REVIEW_POOL, REVIEW_POOL_KINDS); }, unknown_quota: value => { reviewerPoolConfig({ unknown_quota: value }, DEFAULT_REVIEW_POOL, REVIEW_POOL_KINDS); }, max_minutes: value => { reviewerPoolConfig({ max_minutes: value }, DEFAULT_REVIEW_POOL, REVIEW_POOL_KINDS); } }), recovery: block({ auto_resume_after_crash: bool, reconnect_wait_s: operationalNumberCheck("recovery.reconnect_wait_s"), unmanaged_reconnect_wait_s: operationalNumberCheck("recovery.unmanaged_reconnect_wait_s"), control_timeout_s: operationalNumberCheck("recovery.control_timeout_s"), shutdown_wait_s: operationalNumberCheck("recovery.shutdown_wait_s"), terminal_idle_wait_s: operationalNumberCheck("recovery.terminal_idle_wait_s") }),
  upgrade: value => { bridgeWindowSettings(value); },
  capabilities: map(strings), invocation: block({ share: map(map(() => {})), timeout_s: number(10, 86_400, true) }), coordination: words(["advisory", "turn-free"]), experiments: block({ stale_notices: words(["drop", "deliver"]) }),
};
// used-by: test/config-apply.test.ts
export const SCHEMA_KEYS: readonly string[] = Object.freeze(Object.keys(schema));
export function validateRawConfig(raw: unknown, declarations?: InstancesConfig, context?: ProjectAdapterCatalog, inertModuleRoster = false): asserts raw is Record<string, unknown> {
  const value = object(raw, "config");
  const catalog = value.adapters !== undefined
    ? context?.externalDefinitions.some(row => row.start.create !== undefined)
      ? (require("../adapters/registry.ts") as typeof import("../adapters/registry.ts")).createProjectAdapterCatalog(value.adapters, context.externalDefinitions)
      : createProjectDeclarationCatalog(value.adapters, context?.externalDefinitions)
    : context ?? createProjectDeclarationCatalog();
  const instances = validateInstances(value.instances ?? declarations, catalog);
  block({ ...schema,
    instances: v => { validateInstances(v, catalog); },
    planner: v => {
      if (v === null) fail("config.planner", "takes a peer id or a nonempty list");
      const def = settingDef("planner", instances, catalog);
      if (typeof def === "string") return fail("config.planner", def);
      checkSettingValue(def, v);
    },
    permission_modes: v => { permissionDefaults(v, instances, catalog); },
    roster: v => { peerRosterConfig(v, instances, catalog, inertModuleRoster); },
    peers: v => { peerStartConfig(v, instances, catalog); },
  })(raw, "config");
}
export function validateEffectiveConfig(value: unknown, catalog?: ProjectAdapterCatalog): asserts value is HubConfig {
  const raw = { ...object(value, "config") };
  delete raw.ignored; delete raw.retired; delete raw.releasePolicyNotices; delete raw.permission_default_sources;
  validateRawConfig(raw, undefined, catalog);
  const profile = resolveProfile(raw.profile, raw.profile_overrides);
  for (const key of Object.keys(object(raw.checks, "checks"))) if (!["timeout_s", "runner", "remote", ...CLASSES, ...Object.keys(profile.classes)].includes(key)) fail(`checks.${key}`, "unknown task class");
  for (const policy of NATIVE_CONFIGURATION) policy.validateEffective?.(raw, fail);
}

const restart: Record<string, string> = {
  adapter_modules: "External adapter modules are verified and imported only at daemon startup",
  adapters: "Configured adapter identity, commands and capability policy are fixed at daemon startup",
  instances: "Native instance identity, worktree, ports and account bindings are fixed at daemon startup",
  // The store belongs to the daemon and outlives each native session.
  "pi.continuation_recovery": "The daemon restores continuation slots before delivering queued work",
  ...Object.assign({}, ...NATIVE_CONFIGURATION.map(policy => policy.restartReasons ?? {})),
  memory: "Open memory consumers, selected profile, client and sync timer must be quiesced together",
  omniroute: "Credentials and gateway clients are bound to relay ownership", mlx: "Model runtime ownership and device resources belong to this daemon",
  checks: "Bounded runner and completion-check contracts are constructed together",
  upgrade: "Restart to apply the accepted bridge protocol range, bounded by the implementation floor",
  pii: "Existing native sessions retain their startup privacy boundary", data: "Existing native sessions retain their startup read-only policy",
  profile: "Session tool schemas and profile contracts are bound at startup", profile_overrides: "Session tool schemas and profile contracts are bound at startup",
  text_projection: "Converter and cache ownership are bound at startup", corpus: "The corpus index is bound to its roots at startup", roadmap: "GitHub mirror authority is bound at startup", terminal: "Terminal provider is supplied by the daemon lifecycle", bench: "Benchmark execution environment is selected before work starts", host: "The process a project runs in is chosen when it starts",
};
const live = new Set(["instructed", "visuals", "action_policy", "permission", "roster", "roles", "planner", "conductor", "protect_instruction_files", "task_sweep", "capabilities", "invocation", "research", "snapshots", "worktrees", "tasks.wip_limits", "tasks.wip_default", "tasks.escalate_after", "tasks.auto_pull", "tasks.auto_pull_unreserved", "tasks.queue_backpressure", "schedules", "approvals.notify", "questions", "pet", "specs", "supervision", "compat_local", "edit_governance"]);
const nextMemory = new Set(["memory.inject_tokens", "memory.brief_items", "memory.suggest_edges", "memory.preface_unused_after"]);
/** Closed top-level schema; leaf overrides retain the existing session/runtime boundaries. */
export function configApply(key: string, scopes: readonly ConfigIdentityScope[] = []): ApplyRule {
  const top = key.split(".")[0]!;
  if (!(Object.hasOwn(schema, top) || top === "permission" || top === "routing")) return fail(key, "unknown configuration key");
  if (top !== "routing" && top !== "permission" && key.includes(".")) {
    const special: Record<string, readonly string[]> = {
      specs: ["enabled", "review", "roots", "stamps_file"],
      upgrade: Object.keys(DEFAULT_BRIDGE_WINDOW),
      task_sweep: ["enabled", "auto_reassign", "no_writes_turns", "interval_s", "unaccepted_min", "idle_min", "review_min", "ready_min", "ladder_min", "person_owner_min"],
      checks: ["timeout_s", "runner", "remote", ...CLASSES], terminal: ["open"], start: ["agents"],
    };
    let check = schema[top];
    for (const [index, part] of key.split(".").slice(1).entries()) {
      const shape = check && shapes.get(check);
      if (shape?.fields) { if (!Object.hasOwn(shape.fields, part)) return fail(key, "unknown configuration key"); check = shape.fields[part]; }
      else if (shape?.item) { if (shape.keys && !shape.keys.includes(part) && !(top === "roster" && scopes.some(scope => scope.catalog.definitionOf(part, scope.instances)))) return fail(key, "unknown configuration key"); check = shape.item; }
      else if (index === 0 && (special[top]?.includes(part) || top === "checks" && /^[a-z][a-z0-9_]{0,47}$/.test(part))) break;
      else if (["permission_modes", "catalog_roles", "profile_overrides", "text_projection", "schedules", "folder_triggers", "peers", "instances", "adapters", "adapter_modules"].includes(top)) break;
      else return fail(key, "unknown configuration key");
    }
  }
  if (top === "routing" && !NATIVE_CONFIGURATION.some(policy => Object.keys(policy.restartReasons ?? {}).some(prefix => prefix.startsWith("routing.") && key.startsWith(prefix))) && key !== "routing") {
    return { applies: ["classes", "stay_switch", "signals", "constraints", "hub_routes", "max_switch_prefill_tokens"].includes(key.split(".")[1]!) ? "live" : "next use" };
  }
  const operational = operationalNumber(key);
  if (operational) return { applies: operational.applies, ...(operational.restartReason ? { reason: operational.restartReason } : {}) };
  if (key === "memory.sync_interval_min") return { applies: "live" };
  // #1329: the rest of `memory` quiesces consumers and a profile, but the review block has none: it only decides whether a
  // schedule entry exists, and the daemon reads it at every schedule path, so the switch takes effect on the reload itself.
  if (key === "memory.review" || key.startsWith("memory.review.")) return { applies: "live" };
  // #2118: the cutoff decides only which merged tasks rule 5 reads at the next check, and the daemon reads the roadmap block on every
  // check, so it takes effect on the reload itself; the mirror flags beside it stay bound at startup.
  if (key === "roadmap.spec_ack_since") return { applies: "live" };
  if (nextMemory.has(key)) return { applies: "next use" };
  for (const [path, reason] of Object.entries(restart)) if (key === path || key.startsWith(`${path}.`)) return { applies: "restart", reason };
  if ([...live].some(path => key === path || key.startsWith(`${path}.`))) return { applies: "live" };
  return { applies: "next use" };
}
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const at = (raw: unknown, path: readonly string[]): unknown => path.reduce<unknown>((v, k) => v && typeof v === "object" && Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined, raw);
export function configChanges(running: HubConfig, next: HubConfig, scopes: readonly ConfigIdentityScope[]): ConfigChange[] {
  const changes: ConfigChange[] = [];
  // Scopes are captured/validated by the host. Their union classifies removed/added keys only; it cannot
  // authorize a declaration or turn a restart-retained hybrid into a fresh startup configuration.
  const walk = (before: unknown, after: unknown, key: string) => {
    if (same(before, after)) return;
    if (before && after && typeof before === "object" && typeof after === "object" && !Array.isArray(before) && !Array.isArray(after)) {
      for (const child of new Set([...Object.keys(before), ...Object.keys(after)])) walk(at(before, [child]), at(after, [child]), key ? `${key}.${child}` : child);
    } else {
      // #225: deleting a roster key whose instance was undeclared is live and needs no identity; adding or setting one stays an unknown key.
      const stale = after === undefined && /^roster\.[^.]+$/.test(key) && scopes.some(scope => staleInstanceKey(key.slice("roster.".length), scope.catalog));
      changes.push({ key, before, after, ...(stale ? { applies: "live" as const } : configApply(key, scopes)) });
    }
  };
  const clean = (v: HubConfig) => Object.fromEntries(Object.entries(v).filter(([key]) => !["ignored", "retired", "releasePolicyNotices", "permission_default_sources"].includes(key)));
  walk(clean(running), clean(next), ""); return changes.sort((a, b) => a.key.localeCompare(b.key));
}

/** Legacy all-or-nothing authority helper; daemon reload uses authorizeConfigLeaf for scoped publication. */
// used-by: test/config-apply.test.ts
export function assertReloadTrust(cwd: string, layers: readonly TrustLayer[], previousLayers: readonly TrustLayer[], guardedRules: readonly ReloadGuard[], authority: Authority, defaults?: object): void {
  const complete = [...layers, ...previousLayers.filter(prior => !layers.some(layer => layer.name === prior.name)).map(prior => ({ ...prior, raw: {} }))];
  for (const layer of complete) {
    const prior = previousLayers.find(p => p.name === layer.name)?.raw;
    const routing = layer.name.endsWith(".toml");
    const paths = new Map<string, { path: readonly string[]; floor?: unknown; machine: boolean; registered?: boolean }>();
    if (!routing) for (const key of ALL_MACHINE_LOCAL) {
      const path = key.split("."), value = at(layer.raw, path), old = at(prior, path);
      const children = new Set([...(value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : []), ...(old && typeof old === "object" && !Array.isArray(old) ? Object.keys(old) : [])]);
      if (children.size) for (const child of children) paths.set(`${key}.${child}`, { path: [...path, child], machine: true });
      else paths.set(key, { path, machine: true });
    }
    for (const rule of guardedRules) if (rule.risk === "raises" && rule.store === (routing ? "routing" : "config")) {
      const key = rule.path.join(".");
      paths.set(key, { path: rule.path, floor: rule.floor, registered: true, machine: !routing && ALL_MACHINE_LOCAL.some(p => key === p || key.startsWith(`${p}.`)) });
    }
    for (const [key, guard] of paths) {
      const value = at(layer.raw, guard.path), old = at(prior, guard.path);
      if (same(value, old)) continue;
      const inherit = guard.registered && value === undefined && old !== undefined;
      if (!inherit && guard.machine && defaults && same(value, at(defaults, guard.path))) continue;
      // Removal can expose a lower layer: registry inherit is guarded just like a direct raise.
      if (!guard.machine && value !== undefined && same(value, guard.floor)) continue;
      // Empty machine-local declarations choose no program/path and are stripped at startup.
      if (!inherit && guard.machine && (value === undefined || value === null || value === "" || Array.isArray(value) && !value.length)) continue;
      if (authority === "conductor" && (!guard.registered || !(operationalSettingKey(key) || /^roster\.[a-z][a-z0-9-]{0,31}$/.test(key)))) fail(`${layer.name}:${key}`, "conductor changes require an operational registry setting");
      let tracked = configTracked(cwd, layer.name);
      if (!guard.machine && tracked === undefined && !configRepositoryPresent(cwd)) tracked = false;
      if (tracked !== false) fail(`${layer.name}:${key}`, tracked ? "guarded change is tracked" : "guarded source trust is unknown");
      if (guard.machine && authority === "settings" && !guard.registered) fail(`${layer.name}:${key}`, "non-editable machine policy requires terminal authority");
      if (value !== undefined && guard.floor !== undefined && same(value, guard.floor)) continue;
      if (authority === "ordinary") fail(`${layer.name}:${key}`, "guarded change requires settings or terminal authority");
    }
  }
}
