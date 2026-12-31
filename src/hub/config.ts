import { queueBackpressurePolicy, type QueueBackpressurePolicy } from "./queue-backpressure.ts";
import { actionPolicyConfig, type ActionPolicyConfig } from "./action-policy.ts";
import { type AdapterModuleDeclaration } from "../adapters/external-declarations.ts";
import { remoteRunnerConfig, type RemoteRunnerConfig } from "./check-runner.ts";
import { DEFAULT_WIP_LIMIT, planningWipDefault, planningWipLimits } from "./planning.ts";
import { PET_WINDOW_RETIRED_NOTICE, stripLegacyPetWindow } from "../pet/config.ts";
import { projectionConfig, type ProjectionConfig } from "./text-projection.ts";
import { policyPaths } from "./path-policy.ts";
import { profileName, resolveProfile, mergeProfileOverrides, type ProfileName } from "./profiles.ts";
import { catalogAssignments } from "./roles.ts";
import { peerRosterConfig, type PeerRoster } from "./roster.ts";
import { isBuiltinAdapterKind } from "../adapters/definitions/native-help.ts";
import { NATIVE_CONFIG_BLOCKS, nativeConfigurationDefaults, mergeNativeConfiguration } from "../adapters/definitions/native-config-defaults.ts";
import { effectiveInstanceRoles, type InstancesConfig } from "./instances.ts";
import { DEFAULT_BRIDGE_WINDOW, bridgeWindowSettings, type BridgeWindowSettings } from "./protocol-window.ts";
import { INSTANCE_CONFIG_FILES, readInstanceConfig, readStartupInstanceConfig, withoutInertInstancePolicy, readInstanceConfigLayers } from "./instance-config.ts";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_TASK_SWEEP, taskSweepConfig, type TaskSweepConfig } from "./task-sweep.ts";
import { CONTRADICTION_WINDOW_SETTING, DEMOTE_AT_SETTING, DEMOTION_HALF_LIFE_SETTING, GROOM_FYI_WINDOW_SETTING, RESCREEN_MAX_SETTING, SPLIT_FAILURE_SHARE_SETTING, SPLIT_MIN_SETTING } from "./operational-settings.ts";
import { CONSOLE_POLL_SETTING, CONSOLE_NOTICE_SETTING, CONSOLE_HISTORY_SETTING, CONSOLE_PENDING_STREAM_SETTING, CONSOLE_ATTENTION_SETTING, type ConsoleOperationalConfig } from "./operational-settings.ts";
import { MODEL_COOLDOWN_FAILURES_SETTING, MODEL_COOLDOWN_SETTING, MODEL_COOLDOWN_CAP_SETTING, MODEL_TERMINAL_HISTORY_SETTING, type ModelOperationalConfig } from "./operational-settings.ts";
import { ACP_TOOL_CEILING_SETTING, ACP_ACTIVITY_BATCH_SETTING, JCODE_STEER_TIMEOUT_SETTING, type AdapterTimingConfig } from "./operational-settings.ts";
import { BUS_ACCEPTED_SETTLE_MS_SETTING, BUS_DIGEST_MAX_SETTING, BUS_MAX_ATTEMPTS_SETTING, BUS_NOTES_KEPT_SETTING, BUS_PULL_BUDGET_BYTES_SETTING, BUS_TERMINAL_HISTORY_LIMIT_SETTING, RECOVERY_CONTROL_TIMEOUT_SETTING, RECOVERY_RECONNECT_WAIT_SETTING, RECOVERY_SHUTDOWN_WAIT_SETTING, RECOVERY_TERMINAL_IDLE_WAIT_SETTING, RECOVERY_UNMANAGED_RECONNECT_WAIT_SETTING } from "./operational-settings.ts";
import { foldersConfig, schedulesConfig, type FolderEntry, type ScheduleEntry } from "./schedules.ts";
import { MEMORY_REVIEW_DEFAULTS, memoryReviewConfig, type MemoryReviewConfig } from "./memory-review.ts";
import { corpusConfig } from "./corpus-config.ts";
import { roadmapConfig, type RoadmapConfig } from "./roadmap.ts";
import { mcpAllowNames } from "./instances.ts";
import { configTracked, stripUntrusted } from "./config-trust.ts";
import { instructedMode } from "./instructed-exact.ts";
import { validateOperationalConfig, validatePetConfig, validateToolGuidance, type GUIDE_TOOLS } from "./config-apply.ts";
import { type MlxOptions } from "../models/mlx.ts";
import { DEFAULT_NETWORK_ALLOW } from "../local/proxy.ts";
import { DEFAULT_REVIEW_GATE, DEFAULT_REVIEW_MAX_MINUTES, DEFAULT_REVIEW_UNKNOWN_QUOTA, type ReviewGate, type ReviewUnknownQuota } from "./review-budget.ts";
import { DEFAULT_OMNIROUTE, type OmniRouteConfig } from "../omniroute/client.ts";
import { DEFAULT_BUDGET, type BudgetConfig } from "./budget.ts";
import { isAbsolute } from "node:path";
import { DEFAULT_ROLES } from "../adapters/definitions/native-adapter-policy.ts";
import { conductorPeer } from "./conductor-peer.ts";
import { ESCALATE_AFTER } from "./operational-settings.ts";
import { DEFAULT_INFERENCE, type InferenceConfig } from "./inference.ts";
import { loadRouting } from "./routing.ts";
import { checkSettingValue, settingDef as instanceSettingDef } from "./settings.ts";
import { DEFAULT_WATCHDOG_MS } from "./peers.ts";
import { parseResearchRunners, type RegisteredRunnerV1 } from "./research-runner.ts";
import { parseEditGovernance, type EditGuardArm } from "./edit-guard.ts";
import { DEFAULT_LIMITS, PROJECT_LIMITS, type LimitsConfig } from "./limits.ts";
import { START_AGENTS_DEFAULT, checkStartAgents } from "./start-agents.ts";
import { adapterCeiling, applyRoleCeiling } from "../adapters/role-eligibility.ts";
import { peerStartConfig, terminalTemplate, type PeerStartConfig, type StartMode } from "./start-mode.ts";
import { instructionProtection, permissionDefaults, type PermissionMode } from "./permission-mode.ts";
import { DEFAULT_CONTEXT, type ContextConfig } from "./context-window.ts";
import { DEFAULT_SPECS_CONFIG, parseSpecsConfig, type SpecsConfig } from "./specs-config.ts";

export interface HubConfig {
  adapter_modules?: readonly AdapterModuleDeclaration[];
  adapters?: Readonly<Record<string, import("../adapters/configured-acp.ts").ConfiguredAdapterConfig>>;
  /** #1810: declared accounts. The home paths stay in this object and in `config.local.json`; settings, status and logs show labels only. */
  accounts?: import("./accounts.ts").Accounts;
  /** Person-owned declarations, read only from an untracked machine-local file. Bound for this daemon lifetime. */
  instances?: InstancesConfig;
  watchdog_ms: number;
  kimi_cmd: string[];
  qwen_cmd: string[];
  jcode_cmd: string[];
  jcode_home: string;
  jcode_home_auto?: boolean;
  /** Machine-local names of jcode MCP servers `ahub doctor` accepts for the hub-owned jcode (#1621). Names only; launch is unchanged. */
  jcode_mcp_allow?: string[];
  jcode_provider_profile: string;
  action_policy?: ActionPolicyConfig;
  permission_modes: Record<string, PermissionMode>;
  protect_instruction_files: boolean;
  instructed?: { mode: "off" | "exact" | "intent" };
  /** Loader-owned provenance of requested defaults, before machine-local filtering. */
  permission_default_sources?: Record<string, { mode: PermissionMode; source: string }>;
  codex_bin: string;
  batch_max: number;
  batch_ms: number;
  queue_cap: number;
  /** #489 H3: accepted delivery policy, read at the next delivery operation without rewriting queued work. */
  bus?: { max_attempts?: number; digest_max?: number; pull_budget_bytes?: number; notes_kept?: number; terminal_history_limit?: number; accepted_settle_ms?: number; hold_notice_ms?: number };
  /** #489 H5: accepted timing captured only when a new native adapter is constructed. */
  adapter_timing?: AdapterTimingConfig["adapter_timing"];
  /** #489 H6: relay policy is captured from restart-bound accepted configuration. */
  model_relay?: ModelOperationalConfig["model_relay"];
  /** #489 H7: accepted presentation preferences read by a new console through settings_get. */
  console?: ConsoleOperationalConfig["console"];
  /** `native` (#258): the hub's own store in ~/.agenthub/memory, on with any project config; `short_ttl_days`: short-term lifetime after approval; `sync_interval_min`: machine sync while a remote is set (default 10, 0 off); `preface_unused_after` (#1330): a long-term preface line delivered at least this many times and never cited moves to the end of its section, so the cap cuts it first (default 20, 0 keeps the store order). */
  memory: { enabled: boolean; worker_url?: string; inject_tokens: number; brief_items: number; native?: boolean; short_ttl_days?: number; sync_interval_min?: number; suggest_edges?: boolean; preface_unused_after?: number; review?: MemoryReviewConfig };
  roster: PeerRoster;
  roles: Record<string, string[]>;
  /** #455: the one peer that holds the planner role; unset, the `roles` planners stand, or the hub assigns one. */
  planner?: string | string[];
  profile?: ProfileName;
  profile_overrides?: Record<string, unknown>;
  pii?: { paths: string[] };
  data?: { readonly: string[] };
  text_projection?: ProjectionConfig;
  /** #510: machine-local folders of plain notes the hub may index, read-only; vault folders are refused when the index reads them. */
  corpus: { paths: string[] };
  roadmap?: RoadmapConfig;
  specs: SpecsConfig;
  tools: Record<typeof GUIDE_TOOLS[number], { enabled: boolean }>;
  catalog_roles?: Record<string, string[]>;
  conductor: { feed: "own" | "all" | "off"; approval_wait_s: number };
  /** #1221 T2: what the supervision queue may do. `off` evaluates nothing, `shadow` stores bounded proposals with no inbox row or notice, `advisory` may also show a pending one in the console inbox. Machine-local and off by default. */
  supervision: { mode: "off" | "shadow" | "advisory" };
  /** #2473 E5: the person's opt-in to `scripts/compat-local.ts` (local account and desktop checks). Machine-local only; the hub never reads it and nothing schedules the script. */
  compat_local: { enabled: boolean };
  edit_governance?: { arm: EditGuardArm };
  budget: BudgetConfig;
  context: ContextConfig;
  inference: InferenceConfig;
  omniroute: OmniRouteConfig;
  pi: { enabled: boolean; auto_start: boolean; cmd?: string[]; backend: "auto" | "dgx" | "mlx"; dgx_coding: string; dgx_fast: string; max_steps: number; max_continuations: number; continuation_recovery?: boolean };
  mlx: { enabled: boolean } & Pick<MlxOptions, "provider" | "host" | "runtimeDir" | "modelPath" | "port" | "model" | "sourceModel" | "contextWindow" | "maxInputTokens" | "maxTokens" | "maxConcurrency">;
  /** `bash_network`: true is network through the egress proxy to `network_allow` (#65); "direct" is everything, until 0.13.0 (#83). */
  local: { deny: string[]; bash_network: boolean | "direct"; network_allow: string[]; max_steps: number; read_allow: string[]; /** #515: offer the local worker `doc_read` (PDF, DOCX, HWPX through `text_projection`); off by default, machine-local. */ doc_read: boolean; /** #515b: the hosts the local worker's `web_fetch` may read; empty (the default) means the tool does not exist. Machine-local. */ web_fetch: { allow: string[] } };
  /** Pending permission requests: how long they wait, and whether the desktop is told (issue #5). */
  approvals: { timeout_s: number; notify: boolean };
  /** An owner offline this long loses its open tasks back to routing; 0 turns it off (issue #6). */
  tasks: { release_after_min: number; wip_limits?: Record<string, number>; wip_default?: number; escalate_after: number; groom_fyi_window_min?: number; demote_at?: number; demotion_half_life_h?: number; contradiction_window_days?: number; rescreen_max?: number; split_min_observations?: number; split_max_failure_share?: number; /** #785 P1c: pull the top explicitly reserved ready card when a slot frees; machine-local, default off. */ auto_pull?: boolean; auto_pull_unreserved?: boolean; queue_backpressure?: Partial<QueueBackpressurePolicy> };
  /** Between-turn task escalation, disabled unless explicitly enabled (#186). */
  task_sweep: TaskSweepConfig;
  /** #512a: machine-local schedules; checked by `schedulesConfig`, never set from a committed file. */
  schedules: ScheduleEntry[];
  /** #512c: machine-local folder triggers, polled on the schedules timer; checked by `foldersConfig`, never set from a committed file. */
  folder_triggers: FolderEntry[];
  /** A command per task class run when the owner marks the task done, and its timeout (issue #7). */
  checks: { timeout_s: number; runner?: "container" | "remote"; remote?: RemoteRunnerConfig; [cls: string]: string | number | RemoteRunnerConfig | undefined };
  /** A git tree at each turn boundary for `ahub turns` and `ahub undo`, the last `keep` per peer (issue #33). */
  snapshots: { enabled: boolean; keep: number };
  /** Unbound visuals expire; task-bound records retain the task lifetime. */
  visuals: { retention_days: number };
  /** #1057: the worktree shelf. `quiet_days` shelves a worktree idle that long (0 = never); `alert_over` is the settled count that raises one inbox alert (0 = never). */
  worktrees: { quiet_days: number; alert_over: number };
  /** #1053: `ttl_s` expires an unanswered question (default 86400); `wait_ms` overrides an adapter definition's `questionWaitMs` per kind. */
  questions: { ttl_s: number; wait_ms: Record<string, number> };
  /** #247: opt-in research records of each approved task in ~/.agenthub/research (ids, counts and tokens only). */
  research: { enabled: boolean; runners?: Record<string, RegisteredRunnerV1> };
  /** #251: a project kept for benchmarks: `ahub bench run` resets its work tree between attempts. */
  bench: { enabled: boolean };
  /** #1779: `shared` lets a project run inside the host of its runtime instead of its own process. Off by default. */
  host: { shared: boolean };
  /** #269: per peer, how a start comes up when nothing more specific was asked: `tui` (the default) or `headless`. Pi and Codex only. */
  peers: PeerStartConfig;
  /** #269: a machine-local argv that opens a terminal for a hub-made TUI start; `{command}` in one element is the command to run. */
  terminal: { open: string[] };
  /** #608: the peers `ahub up` asks the hub to start, machine-local. Read by the CLI at a person's `ahub up` and by the dashboard manager's start; the daemon itself never starts one from it. */
  start: { agents: string[] };
  /** Per-sender rate limits and repeat suppression for what agents send (issue #38). */
  limits: LimitsConfig;
  /** Reviewer choice from recorded review outcomes, once a reviewer has `min_reviews` of an implementer (issue #35). */
  review: { adaptive: boolean; min_reviews: number; pool?: string[]; rerotate?: boolean; same_family?: "fallback" | "never"; gate?: ReviewGate; unknown_quota?: ReviewUnknownQuota; max_minutes?: number };
  /** Candidate bridge window for the next daemon once bridge admission supports it. */
  upgrade: BridgeWindowSettings;
  /** After an unplanned stop, start Kimi, Pi and the local worker again with their recorded sessions (issue #37). */
  /** #489 H4: the five waits the upgrade coordinator reads from this project's config at the start of each wait; the daemon itself only validates and carries them. */
  recovery: { auto_resume_after_crash: boolean; reconnect_wait_s?: number; unmanaged_reconnect_wait_s?: number; control_timeout_s?: number; shutdown_wait_s?: number; terminal_idle_wait_s?: number };
  /** Per peer, the hub-tool capabilities it has (issue #39); a peer not listed has all of them. */
  capabilities: Record<string, string[]>;
  /** #445 C1: machine-local invocation settings. `share` is the person's allowlist of native capabilities by peer id, each pinned by digest (`src/hub/capabilities.ts`). */
  invocation?: { share?: Record<string, Record<string, { digest: string; class?: string }>>; /** Seconds a request may wait for its result, 10 to 86400, default 600 (#445 C2). */ timeout_s?: number };
  /**
   * How owners of overlapping tasks coordinate (issue #107): "advisory" lets them message each other; "turn-free" has
   * them work without messages while the hub derives what they need to know. Anything else is advisory.
   */
  coordination: "advisory" | "turn-free";
  /** Switches for controlled ablations only (issue #110): `stale_notices: "deliver"` turns #106's dropping off. */
  experiments?: { stale_notices?: "drop" | "deliver" };
  /** Console-local terminal presentation (#280, #483); grants no authority. */
  pet?: false | Record<string, unknown>;
  /** Machine-local fields a config file set but git could not vouch for, and why (issue #17). */
  ignored?: string[];
  /** Reporting-only notice that machine-local release policy was ignored; never part of accepted policy authority. */
  releasePolicyNotices?: string[];
  /** Settings that were removed or are about to be (issue #83): what each does now, for `hub.log` and `ahub doctor`. */
  retired?: string[];
}
const nativeDefaults = nativeConfigurationDefaults({ home: homedir(), env: process.env, networkAllow: DEFAULT_NETWORK_ALLOW });
export const DEFAULT_CONFIG: HubConfig = {
  watchdog_ms: DEFAULT_WATCHDOG_MS,
  ...nativeDefaults.commands,
  action_policy: actionPolicyConfig(),
  permission_modes: {},
  protect_instruction_files: false,
  instructed: { mode: "intent" },
  ...nativeDefaults.proxy,
  batch_max: 3,
  batch_ms: 15_000,
  queue_cap: 200,
  bus: { max_attempts: BUS_MAX_ATTEMPTS_SETTING.defaultValue, digest_max: BUS_DIGEST_MAX_SETTING.defaultValue, pull_budget_bytes: BUS_PULL_BUDGET_BYTES_SETTING.defaultValue, notes_kept: BUS_NOTES_KEPT_SETTING.defaultValue, terminal_history_limit: BUS_TERMINAL_HISTORY_LIMIT_SETTING.defaultValue, accepted_settle_ms: BUS_ACCEPTED_SETTLE_MS_SETTING.defaultValue },
  adapter_timing: { acp_tool_ceiling_min: ACP_TOOL_CEILING_SETTING.defaultValue, acp_activity_batch_ms: ACP_ACTIVITY_BATCH_SETTING.defaultValue, jcode_steer_timeout_s: JCODE_STEER_TIMEOUT_SETTING.defaultValue },
  memory: { enabled: true, inject_tokens: 2000, brief_items: 8, preface_unused_after: 20, review: MEMORY_REVIEW_DEFAULTS },
  roster: {},
  roles: DEFAULT_ROLES,
  conductor: { feed: "own", approval_wait_s: 30 },
  supervision: { mode: "off" },
  compat_local: { enabled: false },
  edit_governance: { arm: "baseline" },
  budget: DEFAULT_BUDGET,
  context: DEFAULT_CONTEXT,
  model_relay: { cooldown_failures: MODEL_COOLDOWN_FAILURES_SETTING.defaultValue, cooldown_s: MODEL_COOLDOWN_SETTING.defaultValue, cooldown_cap_s: MODEL_COOLDOWN_CAP_SETTING.defaultValue, terminal_history_limit: MODEL_TERMINAL_HISTORY_SETTING.defaultValue },
  console: { poll_ms: CONSOLE_POLL_SETTING.defaultValue, notice_ms: CONSOLE_NOTICE_SETTING.defaultValue, history_limit: CONSOLE_HISTORY_SETTING.defaultValue, pending_stream_limit: CONSOLE_PENDING_STREAM_SETTING.defaultValue, attention_limit: CONSOLE_ATTENTION_SETTING.defaultValue },
  inference: DEFAULT_INFERENCE,
  omniroute: DEFAULT_OMNIROUTE,
  ...nativeDefaults.rpc,
  mlx: { enabled: true, provider: "ollama", model: "agenthub-fast-mlx:4b-8k", sourceModel: "qwen3.5:4b-mlx", contextWindow: 8192, maxInputTokens: 6000, maxTokens: 2048, maxConcurrency: 1 },
  ...nativeDefaults.sandbox,
  // Off here, so tests and a hub without a config file stay silent; a project's config defaults it on for macOS.
  approvals: { timeout_s: 120, notify: false },
  tasks: { release_after_min: 30, escalate_after: ESCALATE_AFTER, groom_fyi_window_min: GROOM_FYI_WINDOW_SETTING.defaultValue, demote_at: DEMOTE_AT_SETTING.defaultValue, demotion_half_life_h: DEMOTION_HALF_LIFE_SETTING.defaultValue, contradiction_window_days: CONTRADICTION_WINDOW_SETTING.defaultValue, rescreen_max: RESCREEN_MAX_SETTING.defaultValue, split_min_observations: SPLIT_MIN_SETTING.defaultValue, split_max_failure_share: SPLIT_FAILURE_SHARE_SETTING.defaultValue, auto_pull: false, auto_pull_unreserved: false, wip_default: DEFAULT_WIP_LIMIT },
  task_sweep: DEFAULT_TASK_SWEEP,
  schedules: [],
  folder_triggers: [],
  corpus: { paths: [] },
  roadmap: roadmapConfig(undefined),
  specs: { ...DEFAULT_SPECS_CONFIG, roots: [] },
  tools: { alean: { enabled: false }, arev: { enabled: false } },
  checks: { timeout_s: 600 },
  // Off here like approvals.notify, so tests (whose cwd is this repository) write no objects; a project's config turns it on.
  snapshots: { enabled: false, keep: 20 },
  worktrees: { quiet_days: 7, alert_over: 10 },
  questions: { ttl_s: 86_400, wait_ms: {} },
  visuals: { retention_days: 30 },
  research: { enabled: false },
  bench: { enabled: false },
  host: { shared: false },
  peers: {},
  terminal: { open: [] },
  start: { agents: [...START_AGENTS_DEFAULT] },
  limits: DEFAULT_LIMITS,
  review: { adaptive: false, min_reviews: 5, gate: DEFAULT_REVIEW_GATE, unknown_quota: DEFAULT_REVIEW_UNKNOWN_QUOTA, max_minutes: DEFAULT_REVIEW_MAX_MINUTES },
  upgrade: { ...DEFAULT_BRIDGE_WINDOW },
  recovery: { auto_resume_after_crash: false, reconnect_wait_s: RECOVERY_RECONNECT_WAIT_SETTING.defaultValue, unmanaged_reconnect_wait_s: RECOVERY_UNMANAGED_RECONNECT_WAIT_SETTING.defaultValue, control_timeout_s: RECOVERY_CONTROL_TIMEOUT_SETTING.defaultValue, shutdown_wait_s: RECOVERY_SHUTDOWN_WAIT_SETTING.defaultValue, terminal_idle_wait_s: RECOVERY_TERMINAL_IDLE_WAIT_SETTING.defaultValue },
  capabilities: {},
  coordination: "advisory",
};

/** The shared project config, then the machine's own file, which overrides it block by block (issue #17). */
export const CONFIG_FILES = INSTANCE_CONFIG_FILES;
export interface ConfigLayer { name: typeof CONFIG_FILES[number]; raw: Record<string, any> }
const CONFIG_BLOCKS = ["instructed", "action_policy", "memory", "roster", "roles", "catalog_roles", "pii", "data", "conductor", "budget", "context", "inference", "omniroute", ...NATIVE_CONFIG_BLOCKS, "approvals", "tasks", "task_sweep", "bus", "adapter_timing", "model_relay", "console", "corpus", "specs", "checks", "snapshots", "worktrees", "visuals", "research", "bench", "host", "limits", "review", "recovery", "upgrade", "capabilities", "mlx", "permission_modes", "peers", "terminal", "start", "pet", "questions"];

/** Connection-time policy refresh reads role/feed fields only, never launches or machine-local configuration. */
export function loadConductorPolicy(cwd: string, layers?: readonly ConfigLayer[], scope: Pick<ReturnType<typeof readInstanceConfig>, "instances" | "catalog"> = readInstanceConfig(cwd, layers), defaultRoles = DEFAULT_ROLES): { roles: Record<string, string[]>; conductor: HubConfig["conductor"]; planner?: string | string[]; notices?: string[] } {
  const roles: Record<string, string[]> = { ...defaultRoles };
  const conductor = { ...DEFAULT_CONFIG.conductor };
  const notices: string[] = [];
  // #1063: what the layers declare after the adapter ceiling and before the #1408 eligibility drop. At most one conductor is checked on this map (as on main), so an eligible-ceiling kind that cannot conduct is refused, never ignored, and a conductor the ceiling never allowed does not count.
  const declaredRoles: Record<string, string[]> = { ...defaultRoles };
  let planner: string | string[] | undefined;
  // #1408 R2: the conductor role needs an interactive session, so the loader reads each peer's effective start mode (config.local.json wins per peer) before it reads roles.
  const startModes: Record<string, StartMode> = {};
  for (const name of CONFIG_FILES) {
    const raw = layers ? layers.find(layer => layer.name === name)?.raw : (() => { try { return JSON.parse(readFileSync(join(cwd, ".agenthub", name), "utf8")) as Record<string, unknown>; } catch { return undefined; } })();
    const peers = raw?.peers;
    if (peers && typeof peers === "object" && !Array.isArray(peers)) for (const [peer, block] of Object.entries(peers)) {
      const mode = block && typeof block === "object" ? (block as { start_mode?: unknown }).start_mode : undefined;
      if (mode === "tui" || mode === "headless") startModes[peer] = mode;
    }
  }
  for (const name of CONFIG_FILES) {
    let file: Record<string, unknown>;
    if (layers && !layers.some(layer => layer.name === name)) continue;
    try { file = layers ? structuredClone(layers.find(layer => layer.name === name)!.raw) : JSON.parse(readFileSync(join(cwd, ".agenthub", name), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (file.roles !== undefined) {
      if (!file.roles || typeof file.roles !== "object" || Array.isArray(file.roles)) throw new Error("roles must be an object of peer role lists");
      for (const [peer, assigned] of Object.entries(file.roles)) {
        conductorPeer({ [peer]: assigned });
        const declared = assigned as string[];
        declaredRoles[peer] = adapterCeiling(peer, declared);
        // #525 R1: planner needs a kind that can plan; #1408 R2: conductor needs an eligible kind in an interactive form. Such an entry is dropped with a notice, never thrown, and nobody else gains it.
        // The builtin registry only, exactly as before: a project-configured ACP kind keeps the roles it is given (#525, #735).
        const kept = applyRoleCeiling(peer, declared, startModes[peer]);
        roles[peer] = kept.roles;
        notices.push(...kept.notices);
      }
    }
    if (file.planner !== undefined) {
      if (file.planner === null) throw new Error("planner takes a peer id or a nonempty list of up to eight ids");
      const def = instanceSettingDef("planner", scope.instances, scope.catalog);
      if (typeof def === "string") throw new Error(def);
      const normalized = checkSettingValue(def, file.planner) as string | string[];
      planner = Array.isArray(file.planner) ? [...file.planner] as string[] : normalized;
    }
    if (file.conductor !== undefined) {
      if (!file.conductor || typeof file.conductor !== "object" || Array.isArray(file.conductor)) throw new Error("conductor must be an object");
      const block = file.conductor as Record<string, unknown>;
      if (block.feed !== undefined) {
        if (!["own", "all", "off"].includes(String(block.feed))) throw new Error("conductor.feed must be own, all or off");
        conductor.feed = block.feed as "own" | "all" | "off";
      }
      if (block.approval_wait_s !== undefined) {
        if (typeof block.approval_wait_s !== "number" || !Number.isFinite(block.approval_wait_s) || block.approval_wait_s < 0) throw new Error("conductor.approval_wait_s must be a nonnegative number");
        conductor.approval_wait_s = block.approval_wait_s;
      }
    }
  }
  conductorPeer(declaredRoles);
  conductorPeer(roles);
  return { roles, conductor, ...(planner ? { planner } : {}), ...(notices.length ? { notices } : {}) };
}

/** `memory.short_ttl_days`: a whole number of days from 1 to 3650; anything else would make every short-term deadline invalid. */
function ttlDays(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 3650) throw new Error("memory.short_ttl_days must be a whole number of days from 1 to 3650");
  return v;
}
/** `memory.sync_interval_min`: 0 (off) or a whole number of minutes up to a day. */
function syncMinutes(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1440) throw new Error("memory.sync_interval_min must be 0 (off) or a whole number of minutes up to 1440");
  return v;
}

/** Routing diagnostics must not make independent config reads depend on valid routing. */
function retiredRoutingSettings(cwd: string): readonly string[] {
  try { return loadRouting(cwd).retired ?? []; }
  catch { return []; } // Routing admission and reload report parse errors using their own last-good state.
}

/** #1057: a whole non-negative number of days or alert count; anything else (a negative, a fraction, a string) is the default, so a bad value never changes the shelf. The reload schema refuses it by name. */
const wholeDays = (value: unknown, fallback: number): number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100_000 ? value : fallback;
/** #1053: `questions.ttl_s` (60 s to 30 days) and a per-kind `wait_ms` (1 s to 10 min); anything else keeps the default, so a bad value never changes what the person is asked. */
const questionsConfig = (value: unknown): HubConfig["questions"] => {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const ttl = typeof raw.ttl_s === "number" && Number.isSafeInteger(raw.ttl_s) && raw.ttl_s >= 60 && raw.ttl_s <= 2_592_000 ? raw.ttl_s : DEFAULT_CONFIG.questions.ttl_s;
  const wait: Record<string, number> = {};
  if (raw.wait_ms && typeof raw.wait_ms === "object" && !Array.isArray(raw.wait_ms)) for (const [kind, ms] of Object.entries(raw.wait_ms as Record<string, unknown>)) if (/^[a-z][a-z0-9-]{0,31}$/.test(kind) && typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 1000 && ms <= 600_000) wait[kind] = ms;
  return { ttl_s: ttl, wait_ms: wait };
};
/** The shared template omits both opt-ins. A local choice overrides only that tool. */
export function parseToolGuidance(raw: unknown, prior = DEFAULT_CONFIG.tools): HubConfig["tools"] {
  if (raw === undefined) return prior;
  validateToolGuidance(raw, "tools");
  const layer = raw as Partial<HubConfig["tools"]>;
  return { alean: { ...prior.alean, ...layer.alean }, arev: { ...prior.arev, ...layer.arev } };
}

export function loadConfig(cwd: string, layers?: readonly ConfigLayer[], routingRetired: readonly string[] = retiredRoutingSettings(cwd), externalDefinitions?: readonly import("../adapters/registry-types.ts").AdapterDefinition[], defaultRoles = DEFAULT_ROLES): HubConfig {
  const captured = layers ?? readInstanceConfigLayers(cwd);
  const defaults = () => routingRetired.length ? { ...DEFAULT_CONFIG, retired: [...routingRetired] } : DEFAULT_CONFIG;
  // Without layers the running adapter catalog cannot affect the result. Discovering it runs Git
  // on every memory sync policy check (#1260). Explicit runtime definitions still need validation.
  if (!captured.length && externalDefinitions === undefined) return defaults();
  const instanceConfig = externalDefinitions === undefined
    ? readStartupInstanceConfig(cwd, captured)
    : readInstanceConfig(cwd, captured, externalDefinitions);
  const instances = instanceConfig.instances;
  const adapterCatalog = instanceConfig.catalog;
  const ignored: string[] = [...instanceConfig.ignored];
  const releasePolicyNotices: string[] = [];
  const inertModuleRoster = !!instanceConfig.adapter_modules?.length;
  const appliedPermissionSources: NonNullable<HubConfig["permission_default_sources"]> = {};
  let retiredPetWindow = false;
  let tools = DEFAULT_CONFIG.tools;
  const files = CONFIG_FILES.flatMap((name) => {
    let file: Record<string, any>; // parsed JSON, checked field by field below
    if (!captured.some(layer => layer.name === name)) return [];
    try {
      file = withoutInertInstancePolicy(structuredClone(captured.find(layer => layer.name === name)!.raw), instanceConfig.declaredExternalInstances);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    delete file.adapter_modules; // Code provenance is captured separately and never evaluated by configuration reads.
    delete file.adapters; // Adapter provenance is compiled by the same project-local loader.
    delete file.accounts; // #1810: declared accounts come only from the trusted loader, never from a file spread.
    delete file.instances; // Declaration authority was checked against its exact captured origin above.
    peerRosterConfig(file.roster, instances, adapterCatalog, inertModuleRoster);
    catalogAssignments(file.catalog_roles);
    profileName(file.profile);
    resolveProfile(file.profile, file.profile_overrides);
    projectionConfig(file.text_projection);
    corpusConfig(file.corpus);
    roadmapConfig(file.roadmap);
    if (file.specs !== undefined) parseSpecsConfig(file.specs);
    tools = parseToolGuidance(file.tools, tools);
    queueBackpressurePolicy(file.tasks?.queue_backpressure);
    validateOperationalConfig(file);
    if (file.upgrade !== undefined) bridgeWindowSettings(file.upgrade);
    for (const [block, key] of [["pii", "paths"], ["data", "readonly"]] as const) {
      const raw = file[block];
      if (raw !== undefined && (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(k => k !== key))) throw new Error(block + " must be a bounded path policy block");
      policyPaths(raw?.[key], block + "." + key);
    }
    if (file.jcode_cmd !== undefined && (!Array.isArray(file.jcode_cmd) || !file.jcode_cmd.length || file.jcode_cmd.some((word: unknown) => typeof word !== "string" || !word))) throw new Error("jcode_cmd must be a nonempty executable argv");
    if (file.jcode_home_auto !== undefined && typeof file.jcode_home_auto !== "boolean") throw new Error("jcode_home_auto must be a boolean");
    if (file.jcode_home !== undefined && (typeof file.jcode_home !== "string" || !isAbsolute(file.jcode_home))) throw new Error("jcode_home must be an absolute path");
    if (file.jcode_mcp_allow !== undefined) mcpAllowNames(file.jcode_mcp_allow, "jcode_mcp_allow");
    for (const key of ["jcode_home", "jcode_provider_profile"]) if (file[key] !== undefined && typeof file[key] !== "string") throw new Error(`${key} must be a string`);
    if (file.qwen_cmd !== undefined && (!Array.isArray(file.qwen_cmd) || !file.qwen_cmd.length || file.qwen_cmd.some((word: unknown) => typeof word !== "string" || !word))) throw new Error("qwen_cmd must be a nonempty executable argv");
    actionPolicyConfig(file.action_policy);
    if (file.edit_governance !== undefined) parseEditGovernance(file.edit_governance);
    instructionProtection(file.protect_instruction_files);
    if (file.instructed !== undefined) {
      if (!file.instructed || typeof file.instructed !== "object" || Array.isArray(file.instructed) || Object.keys(file.instructed).some(key => key !== "mode")) throw new Error("instructed must contain only mode");
      instructedMode(file.instructed.mode);
    }
    permissionDefaults(file.permission_modes, instances, adapterCatalog); // malformed declarations fail even when trust would drop them
    peerStartConfig(file.peers, instances, adapterCatalog);
    if (file.terminal != null && (typeof file.terminal !== "object" || Array.isArray(file.terminal))) throw new Error("terminal must be an object");
    terminalTemplate(file.terminal?.open);
    if (file.start != null && (typeof file.start !== "object" || Array.isArray(file.start) || Object.keys(file.start).some((key: string) => key !== "agents"))) throw new Error("start must be an object with an agents list");
    if (file.start?.agents !== undefined) checkStartAgents(file.start.agents);
    const pet = stripLegacyPetWindow(file.pet);
    if (pet !== file.pet) { retiredPetWindow = true; if (pet && typeof pet === "object" && !Object.keys(pet).length) delete file.pet; else file.pet = pet; }
    if (file.pet !== undefined) validatePetConfig(file.pet, "config.pet");
    if (file.pet && typeof file.pet === "object" && !Object.keys(file.pet).length) delete file.pet;
    delete file.declaredExternalInstances; // host-derived refusal rows, never a file claim
    delete file.permission_default_sources; // provenance is loader-owned, never a file claim
    delete file._autonomy; // Inert restoration metadata, never policy or approval provenance.
    if (file.checks?.runner === "remote" || file.checks?.remote !== undefined) {
      if (name !== "config.local.json" || configTracked(cwd, name) !== false) throw new Error("remote checks require untracked config.local.json");
      if (file.checks.remote !== undefined) remoteRunnerConfig(file.checks.remote);
    }
    if (file.research !== undefined && (!file.research || typeof file.research !== "object" || Array.isArray(file.research))) throw new Error("research must be an object");
    const hasRunners = file.research && Object.hasOwn(file.research, "runners"), runnerDeclarations: unknown = hasRunners ? file.research.runners : undefined;
    const why = stripUntrusted(file, DEFAULT_CONFIG, cwd, name);
    if (why) {
      const notices = why.split("; ");
      releasePolicyNotices.push(...notices.filter(notice => notice.startsWith("release in .agenthub/config.local.json ignored:")));
      const existingNotices = notices.filter(notice => !notice.startsWith("release in .agenthub/config.local.json ignored:"));
      if (existingNotices.length) ignored.push(existingNotices.join("; "));
    }
    if (file.edit_governance && !Object.keys(file.edit_governance).length) delete file.edit_governance;
    // Release policy is read directly from the candidate commit by the S6 host reader, never runtime config.
    delete file.release;
    if (hasRunners) file.research.runners = parseResearchRunners(runnerDeclarations);
    for (const [peer, mode] of Object.entries(permissionDefaults(file.permission_modes, instances, adapterCatalog))) appliedPermissionSources[peer] = { mode, source: `.agenthub/${name}` };
    return [file];
  });
  if (!files.length) return defaults();
  const file = files.reduce((a, b) => ({ ...a, ...b, ...Object.fromEntries(CONFIG_BLOCKS.filter((k) => a[k] !== undefined && b[k] !== undefined).map((k) => [k, { ...a[k], ...b[k] }])) }));
  const pressureLayers = files.filter(layer => layer.tasks?.queue_backpressure !== undefined);
  if (pressureLayers.length) file.tasks = { ...file.tasks, queue_backpressure: pressureLayers.reduce((prior, layer) => ({ ...prior, ...layer.tasks.queue_backpressure }), {}) };
  const wipLayers = files.filter(layer => layer.tasks?.wip_limits !== undefined);
  if (wipLayers.length) file.tasks = { ...file.tasks, wip_limits: wipLayers.reduce((prior, layer) => ({ ...prior, ...planningWipLimits(layer.tasks.wip_limits) }), {} as Record<string, number>) };
  const overrides = files.reduce<unknown>((prior, layer) => mergeProfileOverrides(prior, layer.profile_overrides), undefined);
  if (overrides !== undefined) file.profile_overrides = overrides;
  resolveProfile(file.profile, file.profile_overrides);
  delete file.ignored; // the hub's own record, never a file's
  delete file.retired;
  // Escape hatches with a stated end (issue #83). A removed one is ignored, never an error: an old config.local.json
  // must not stop a hub from starting.
  const retired: string[] = [...routingRetired];
  if (retiredPetWindow && !retired.includes(PET_WINDOW_RETIRED_NOTICE)) retired.push(PET_WINDOW_RETIRED_NOTICE);
  if (file.local?.sandbox !== undefined) {
    if (file.local.sandbox === "allow-default") retired.push('local.sandbox "allow-default" was removed in 0.12.0: the deny-default sandbox applies (local.read_allow adds paths)');
    file.local = { ...file.local };
    delete file.local.sandbox;
  }
  if (file.local?.bash_network === "direct") retired.push('local.bash_network "direct" (the open network) goes in 0.13.0: set it to true and list the hosts in local.network_allow');
  if (file.mlx != null && (typeof file.mlx !== "object" || Array.isArray(file.mlx))) throw new Error("mlx configuration must be an object");
  if (file.mlx?.enabled !== undefined && typeof file.mlx.enabled !== "boolean") throw new Error("mlx.enabled must be a boolean");
  if (file.mlx?.provider !== undefined && !["ollama", "legacy"].includes(file.mlx.provider)) throw new Error("mlx.provider must be ollama or legacy");
  if (file.mlx?.provider === undefined && (file.mlx?.modelPath || file.mlx?.runtimeDir || file.mlx?.bin || file.mlx?.port)) {
    throw new Error("legacy MLX configuration requires explicit mlx.provider=legacy; migrate to provider=ollama to avoid Python serving");
  }
  const mlx = { ...(file.mlx?.provider === "legacy" ? { enabled: true, provider: "legacy" as const, maxInputTokens: 16_000, maxTokens: 2048 } : DEFAULT_CONFIG.mlx), ...file.mlx };
  const conductorPolicy = loadConductorPolicy(cwd, captured, instanceConfig, defaultRoles);
  retired.push(...conductorPolicy.notices ?? []);
  const configuredRoles = Object.fromEntries(adapterCatalog.definitions.filter(d => !isBuiltinAdapterKind(d.kind)).map(d => [d.kind, [...d.roles]]));
  const extraRoles = Object.fromEntries(Object.keys(instances ?? {}).map(id => [id, effectiveInstanceRoles(id, instances, conductorPolicy.roles, adapterCatalog)]));
  const instancePermissions: Record<string, PermissionMode> = {};
  const instanceModes: PeerStartConfig = {};
  for (const [id, declaration] of Object.entries(instances ?? {})) {
    instanceModes[id] = { start_mode: declaration.start_mode ?? "headless" };
    if (declaration.permission_mode !== undefined) {
      instancePermissions[id] = declaration.permission_mode;
      appliedPermissionSources[id] = { mode: declaration.permission_mode, source: ".agenthub/config.local.json" };
    }
  }
  if (!mlx.enabled && file.pi?.backend === "mlx") throw new Error("Pi backend mlx conflicts with mlx.enabled=false");
  if (typeof mlx.runtimeDir === "string" && mlx.runtimeDir) mlx.runtimeDir = resolve(cwd, mlx.runtimeDir);
  if (typeof mlx.modelPath === "string" && mlx.modelPath) mlx.modelPath = resolve(cwd, mlx.modelPath);
  // #1329 part 1: the scheduled memory review is derived from `memory.review` at every read (`scheduleEntries` below)
  // rather than copied into `config.schedules`, because a config reload applies per-key deltas to this live object: a copy
  // would go stale the moment a person flips the switch.
  const memoryReview = memoryReviewConfig(file.memory?.review);
  return {
    ...DEFAULT_CONFIG,
    ...file,
    ...(instanceConfig.adapters ? { adapters: instanceConfig.adapters } : {}),
    ...(instanceConfig.accounts ? { accounts: instanceConfig.accounts } : {}),
    ...(instanceConfig.adapter_modules ? { adapter_modules: instanceConfig.adapter_modules } : {}),
    ...(instances ? { instances } : {}),
    ...(file.text_projection !== undefined ? { text_projection: projectionConfig(file.text_projection) } : {}),
    ...(file.pii !== undefined ? { pii: { paths: policyPaths(file.pii.paths, "pii.paths") } } : {}),
    ...(file.data !== undefined ? { data: { readonly: policyPaths(file.data.readonly, "data.readonly") } } : {}),
    action_policy: actionPolicyConfig(file.action_policy),
    ...(file.edit_governance !== undefined ? { edit_governance: parseEditGovernance(file.edit_governance) } : {}),
    permission_modes: { ...instancePermissions, ...permissionDefaults(file.permission_modes, instances, adapterCatalog) },
    protect_instruction_files: instructionProtection(file.protect_instruction_files),
    instructed: { mode: instructedMode(file.instructed?.mode) },
    permission_default_sources: appliedPermissionSources,
    memory: { ...DEFAULT_CONFIG.memory, native: true, ...file.memory, ...(file.memory?.short_ttl_days !== undefined ? { short_ttl_days: ttlDays(file.memory.short_ttl_days) } : {}),
      ...(file.memory?.sync_interval_min !== undefined ? { sync_interval_min: syncMinutes(file.memory.sync_interval_min) } : {}), review: memoryReview }, // the native store is on with any project config (#258)
    roster: peerRosterConfig(file.roster, instances, adapterCatalog, inertModuleRoster),
    roles: Object.fromEntries(Object.entries({ ...configuredRoles, ...conductorPolicy.roles, ...extraRoles }).filter(([id]) => !instanceConfig.declaredExternalInstances?.some(row => row.id === id || row.kind === id))),
    planner: conductorPolicy.planner,
    conductor: conductorPolicy.conductor,
    budget: { ...DEFAULT_CONFIG.budget, wait_max_min: 30, ...file.budget }, // on with any project config (issue #36)
    context: { ...DEFAULT_CONTEXT, ...file.context },
    inference: { ...DEFAULT_CONFIG.inference, ...file.inference },
    omniroute: { ...DEFAULT_CONFIG.omniroute, ...file.omniroute },
    ...mergeNativeConfiguration(file, DEFAULT_CONFIG),
    approvals: {
      timeout_s: file.approvals?.timeout_s ?? DEFAULT_CONFIG.approvals.timeout_s,
      notify: typeof file.approvals?.notify === "boolean" ? file.approvals.notify : process.platform === "darwin",
    },
    tasks: { ...DEFAULT_CONFIG.tasks, ...file.tasks, ...(file.tasks?.wip_limits !== undefined ? { wip_limits: planningWipLimits(file.tasks.wip_limits) } : {}), ...(file.tasks?.wip_default !== undefined ? { wip_default: planningWipDefault(file.tasks.wip_default) } : {}) },
    bus: { ...DEFAULT_CONFIG.bus, ...file.bus },
    adapter_timing: { ...DEFAULT_CONFIG.adapter_timing, ...file.adapter_timing },
    model_relay: { ...DEFAULT_CONFIG.model_relay, ...file.model_relay },
    console: { ...DEFAULT_CONFIG.console, ...file.console },
    task_sweep: taskSweepConfig(file.task_sweep),
    schedules: schedulesConfig(file.schedules),
    folder_triggers: foldersConfig(file.folder_triggers),
    corpus: corpusConfig(file.corpus),
    roadmap: roadmapConfig(file.roadmap),
    specs: parseSpecsConfig(file.specs),
    tools,
    checks: { ...DEFAULT_CONFIG.checks, ...file.checks, runner: file.checks?.runner === "remote" ? "remote" : file.checks?.runner === "container" ? "container" : undefined,
      ...(file.checks?.remote !== undefined || file.checks?.runner === "remote" ? { remote: remoteRunnerConfig(file.checks?.remote) } : {}) },
    snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: true, ...file.snapshots },
    worktrees: { quiet_days: wholeDays(file.worktrees?.quiet_days, DEFAULT_CONFIG.worktrees.quiet_days), alert_over: wholeDays(file.worktrees?.alert_over, DEFAULT_CONFIG.worktrees.alert_over) },
    questions: questionsConfig(file.questions),
    visuals: { retention_days: typeof file.visuals?.retention_days === "number" && Number.isSafeInteger(file.visuals.retention_days) && file.visuals.retention_days >= 1 && file.visuals.retention_days <= 3650 ? file.visuals.retention_days : DEFAULT_CONFIG.visuals.retention_days },
    research: { enabled: file.research?.enabled === true, ...(file.research?.runners !== undefined ? { runners: parseResearchRunners(file.research.runners) } : {}) }, // opt-in: anything but true is off
    host: { shared: file.host?.shared === true },
    bench: { enabled: file.bench?.enabled === true }, // opt-in: a run resets this project's work tree
    peers: { ...instanceModes, ...peerStartConfig(file.peers, instances, adapterCatalog) },
    terminal: { open: terminalTemplate(file.terminal?.open) },
    start: { agents: file.start?.agents === undefined ? [...START_AGENTS_DEFAULT] : checkStartAgents(file.start.agents) },
    limits: { ...PROJECT_LIMITS, ...file.limits }, // on with any project config (issue #38)
    review: { ...DEFAULT_CONFIG.review, ...file.review },
    recovery: { ...DEFAULT_CONFIG.recovery, ...file.recovery },
    upgrade: bridgeWindowSettings(file.upgrade),
    capabilities: { ...file.capabilities },
    mlx,
    ...(ignored.length ? { ignored } : {}),
    ...(releasePolicyNotices.length ? { releasePolicyNotices } : {}),
    ...(retired.length ? { retired } : {}),
  };
}

/** Explicit launch choices are never replaced when the local capability is disabled. */
export function mlxLaunchProblem(config: HubConfig, args: { backend?: unknown; model?: unknown }): string | undefined {
  if (config.mlx.enabled !== false) return undefined;
  if (args.backend === "mlx" || args.model === "mlx/fast") return "Pi MLX launch conflicts with mlx.enabled=false; select auto or a DGX alias";
  return undefined;
}
