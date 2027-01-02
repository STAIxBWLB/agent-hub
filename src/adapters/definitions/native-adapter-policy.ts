import type { AdapterDefinition } from "../registry-types.ts";
import { compareNativeRank, isBuiltinAdapterKind, NATIVE_CLI_HELP } from "./native-help.ts";

const implementerRoles = Object.freeze(["implementer", "verifier"]);
export const dualForms = Object.freeze(["tui", "headless"] as const);
const headlessForms = Object.freeze(["headless"] as const);
const hubGrants = {
  ask: "every write, edit and shell command asks",
  "ask-when-needed": "write, edit and proven bounded read-only shell commands inside the project run without asking; other shell commands and git writes still ask",
  "never-ask": "every tool runs without asking, inside the hub sandbox and path guard",
};
type Policy = {
  headlessFactory: boolean;
  metadata: Pick<AdapterDefinition, "api" | "kind" | "projection" | "modelVendors" | "displayName" | "family" | "transport" | "roles"
    | "optional" | "defaultOnRoster" | "trust" | "enabledSwitchStartOnly" | "identity" | "instances" | "permission">;
  start?: Partial<Pick<AdapterDefinition["start"], "forms" | "defaultForm" | "daemonPort" | "conductorStartable"
    | "upStart" | "unattended" | "hubSwitches" | "ownedFlags" | "explicitHeadlessMode" | "refreshTools"
    | "reconfigureWhileAttached" | "autoStart" | "exclusiveStartRefusal">>;
  cli: Pick<AdapterDefinition["cli"], "command" | "usage" | "authority" | "personOnlyFlags"
    | "launchConfigKeys" | "previewArgs" | "startWords">;
};

/** Builtin facts. Only the executable definitions bind launch ports and establish identity. */
export const NATIVE_ADAPTER_POLICY = {
  claudeReviewer: {
    headlessFactory: true,
    metadata: {
      api: 1,
      kind: "claude",
      displayName: "Claude Code reviewer",
      family: "claude",
      transport: "hub-native",
      roles: Object.freeze(["reviewer"]),
      defaultOnRoster: true,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "env" },
      instances: { mode: "headless" },
      permission: { unmanaged: "each review runs read-only (Read, Grep, Glob) and may call only hub_review and hub_task_show" },
    },
    start: {
      daemonPort: "claude-print",
      forms: headlessForms,
      defaultForm: "headless",
      conductorStartable: true,
      hubSwitches: [],
      ownedFlags: [],
    },
    cli: {
      command: "claude",
      startWords: () => ["claude"],
    },
  },
  claudeImplementer: {
    headlessFactory: true,
    metadata: {
      api: 1,
      kind: "claude",
      displayName: "Claude Code implementer",
      family: "claude",
      transport: "hub-native",
      roles: Object.freeze(["implementer"]),
      defaultOnRoster: true,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "env", currentChild: true },
      instances: { mode: "headless", roles: ["implementer", "verifier"], modelSelect: true },
      permission: { grants: { ask: "every write, edit and shell command asks", "ask-when-needed": "file tools, proven read-only shell commands and bound task commands inside the owned worktree may run automatically; protected paths and other commands ask" } },
    },
    start: {
      daemonPort: "claude-implementer",
      forms: headlessForms,
      defaultForm: "headless",
      conductorStartable: true,
      hubSwitches: [],
      ownedFlags: [],
    },
    cli: {
      command: "claude",
      startWords: () => ["claude"],
    },
  },
  claude: {
    headlessFactory: false,
    metadata: {
      projection: { roleRank: 0, helpRank: NATIVE_CLI_HELP.claude.projection.helpRank, plannerEligible: true, conductorEligible: true, reviewerEligible: true },
      modelVendors: ["anthropic"],
      api: 1,
      kind: NATIVE_CLI_HELP.claude.kind,
      displayName: "Claude Code",
      family: "claude",
      transport: "claude-channel",
      roles: Object.freeze(["planner", "reviewer"]),
      defaultOnRoster: true,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "channel-plugin" },
      instances: NATIVE_CLI_HELP.claude.instances,
      permission: { grants: { ask: "Claude's own permission rules decide",
      "ask-when-needed": "file tools on project files run without asking, outside .agenthub, .git and agent configuration; other tools keep Claude's own rules",
      "never-ask": "every tool runs without asking" } },
    },
    start: {
      forms: Object.freeze(["tui"] as const),
      defaultForm: "tui",
      conductorStartable: true,
      upStart: { allowed: true, default: true },
    },
    cli: {
      command: "claude",
      usage: NATIVE_CLI_HELP.claude.cli.usage,
      startWords: () => ["claude"],
    },
  },
  codex: {
    headlessFactory: true,
    metadata: {
      projection: { roleRank: 1, startRank: 1, helpRank: NATIVE_CLI_HELP.codex.projection.helpRank, plannerEligible: true, conductorEligible: true, reviewerEligible: true },
      modelVendors: ["openai", "gpt"],
      api: 1,
      kind: NATIVE_CLI_HELP.codex.kind,
      displayName: "Codex",
      family: "codex",
      transport: "codex-appserver",
      roles: Object.freeze(["implementer"]),
      defaultOnRoster: true,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "env" },
      instances: NATIVE_CLI_HELP.codex.instances,
      permission: { trackUnattended: true, grants: { ask: "the session's own approval policy applies again", "ask-when-needed": "approval policy on-request on every turn", "never-ask": "approval policy never on every turn: nothing asks" } },
    },
    start: {
      daemonPort: "codex-appserver",
      forms: dualForms,
      defaultForm: "tui",
      conductorStartable: true,
      upStart: { allowed: true, default: true },
    },
    cli: {
      command: "codex",
      usage: NATIVE_CLI_HELP.codex.cli.usage,
      launchConfigKeys: ["codex_bin"],
      startWords: () => ["codex"],
    },
  },
  kimi: {
    headlessFactory: true,
    metadata: {
      projection: { roleRank: 2, startRank: 2, helpRank: NATIVE_CLI_HELP.kimi.projection.helpRank, plannerEligible: true, conductorEligible: false, reviewerEligible: true },
      modelVendors: ["moonshot"],
      api: 1,
      kind: NATIVE_CLI_HELP.kimi.kind,
      displayName: "Kimi Code",
      family: "kimi",
      transport: "acp",
      roles: implementerRoles,
      defaultOnRoster: true,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "acp-session" },
      instances: NATIVE_CLI_HELP.kimi.instances,
      permission: { grants: { ask: "Kimi asks as it does on its own", "ask-when-needed": "Kimi's yolo mode: it asks only where it judges it must", "never-ask": "Kimi's auto mode: nothing asks" },
      unmanagedForms: Object.freeze(["tui"] as const), unmanagedStatusNote: "Kimi approves tools in its own TUI; no hub permission mode", unmanagedNote: "Kimi approves tools and selects its permission mode in its own TUI; no hub permission mode" },
    },
    start: {
      daemonPort: "acp", forms: dualForms, defaultForm: "tui", conductorStartable: true,
      upStart: { allowed: true }, hubSwitches: [], ownedFlags: [],
    },
    cli: {
      command: "kimi",
      usage: NATIVE_CLI_HELP.kimi.cli.usage,
      launchConfigKeys: ["kimi_cmd", "peers.kimi.start_mode"],
      startWords: form => ["kimi", "--mode", form],
    },
  },
  pi: {
    headlessFactory: true,
    metadata: {
      projection: { roleRank: 4, startRank: 0, helpRank: NATIVE_CLI_HELP.pi.projection.helpRank, plannerEligible: false, conductorEligible: true, reviewerEligible: true },
      api: 1,
      kind: NATIVE_CLI_HELP.pi.kind,
      enabledSwitchStartOnly: true,
      displayName: "Pi",
      family: "pi",
      transport: "hub-native",
      roles: implementerRoles,
      defaultOnRoster: false,
      trust: { onPrem: false, hubSandboxed: true },
      identity: { mcp: "env" },
      instances: NATIVE_CLI_HELP.pi.instances,
      permission: { grants: { ...hubGrants } },
    },
    start: {
      exclusiveStartRefusal: "Pi start is in progress; inspect status before retrying",
      refreshTools: true,
      explicitHeadlessMode: true,
      daemonPort: "pi-rpc",
      forms: dualForms,
      defaultForm: "tui",
      conductorStartable: true,
      upStart: { allowed: true },
      autoStart: "pi.auto_start",
      hubSwitches: [],
      ownedFlags: [],
    },
    cli: {
      command: "pi",
      usage: NATIVE_CLI_HELP.pi.cli.usage,
      launchConfigKeys: ["pi.cmd", "pi.backend", "pi.dgx_coding", "pi.dgx_fast", "pi.max_steps", "routing.pi", "peers.pi.start_mode"],
      previewArgs: ["--mode", "tui"],
      personOnlyFlags: ["--replace-session", "--abandon-receipts"],
      startWords: form => ["pi", "--mode", form],
    },
  },
  local: {
    headlessFactory: true,
    metadata: {
      projection: { roleRank: 3, helpRank: NATIVE_CLI_HELP.local.projection.helpRank, plannerEligible: false, conductorEligible: false, reviewerEligible: true },
      api: 1,
      kind: NATIVE_CLI_HELP.local.kind,
      displayName: "Local worker",
      family: "local",
      transport: "hub-native",
      roles: implementerRoles,
      defaultOnRoster: true,
      trust: { onPrem: true, hubSandboxed: true },
      identity: { mcp: "env" },
      instances: NATIVE_CLI_HELP.local.instances,
      permission: { grants: { ...hubGrants } },
    },
    start: {
      reconfigureWhileAttached: true,
      refreshTools: true,
      daemonPort: "local-worker",
      forms: headlessForms,
      defaultForm: "headless",
      conductorStartable: true,
      upStart: { allowed: true },
      hubSwitches: [],
      ownedFlags: [],
    },
    cli: {
      command: "local",
      usage: NATIVE_CLI_HELP.local.cli.usage,
      launchConfigKeys: ["local.deny", "local.bash_network", "local.network_allow", "local.max_steps", "local.read_allow", "routing.local"],
      startWords: () => ["local"],
    },
  },
  jcode: {
    headlessFactory: true,
    metadata: {
      projection: { roleRank: 6, startRank: 3, helpRank: NATIVE_CLI_HELP.jcode.projection.helpRank, plannerEligible: true, conductorEligible: true, reviewerEligible: true },
      api: 1,
      kind: NATIVE_CLI_HELP.jcode.kind,
      displayName: "Jcode",
      family: "jcode",
      transport: "acp",
      roles: implementerRoles,
      optional: true,
      defaultOnRoster: false,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "project-file" },
      instances: NATIVE_CLI_HELP.jcode.instances,
      permission: { unmanaged: "Jcode native policy is unmanaged; no hub mode mapping", grants: {
      ask: "no verified hub mode mapping; native policy only", "ask-when-needed": "no verified hub mode mapping; native policy only", "never-ask": "no verified hub mode mapping; native policy only" } },
    },
    start: {
      daemonPort: "owned-acp",
      forms: dualForms,
      defaultForm: "tui",
      explicitHeadlessMode: true,
      conductorStartable: true,
      upStart: { allowed: true },
      hubSwitches: [],
      ownedFlags: [],
    },
    cli: {
      command: "jcode",
      usage: NATIVE_CLI_HELP.jcode.cli.usage,
      authority: "person",
      launchConfigKeys: ["jcode_cmd", "jcode_home", "jcode_provider_profile"],
      startWords: mode => ["jcode", "--mode", mode],
    },
  },
  qwen: {
    headlessFactory: true,
    metadata: {
      api: 1,
      kind: NATIVE_CLI_HELP.qwen.kind,
      projection: { roleRank: 5, helpRank: NATIVE_CLI_HELP.qwen.projection.helpRank, plannerEligible: true, conductorEligible: false, reviewerEligible: true },
      modelVendors: ["alibaba"],
      displayName: "Qwen Code",
      family: "qwen",
      transport: "acp",
      roles: ["implementer", "verifier"],
      optional: true,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "acp-session" },
      instances: NATIVE_CLI_HELP.qwen.instances,
      permission: {
    grants: {
      ask: "every write, edit and shell command asks",
      "ask-when-needed": "Qwen auto-edit approves file edits; shell commands ask; NO hub sandbox",
      "never-ask": "Qwen yolo approves every tool; NO hub sandbox",
    },
  },
    },
    start: {
      daemonPort: "acp",
      forms: ["headless"],
      defaultForm: "headless",
      conductorStartable: true,
      // #608: Qwen TUI is explicit only, so ahub up never starts it from the start set.
      upStart: { allowed: false, refusal: "the hub never opens its TUI, and a Qwen is started only by ahub qwen" },
      hubSwitches: [],
      ownedFlags: [],
    },
    cli: {
      command: "qwen",
      usage: NATIVE_CLI_HELP.qwen.cli.usage,
      launchConfigKeys: ["qwen_cmd"],
      startWords: () => ["qwen"],
    },
  },
  agy: {
    headlessFactory: false,
    metadata: {
      api: 1,
      kind: NATIVE_CLI_HELP.agy.kind,
      projection: { roleRank: 7, helpRank: NATIVE_CLI_HELP.agy.projection.helpRank, plannerEligible: false, conductorEligible: false, reviewerEligible: false },
      displayName: "Antigravity",
      family: "agy",
      transport: "ws-pull",
      roles: ["implementer", "verifier"],
      optional: true,
      defaultOnRoster: false,
      trust: { onPrem: false, hubSandboxed: false },
      identity: { mcp: "channel-plugin" },
      permission: {
    unmanaged: "Antigravity selects its own permission mode in its TUI; no hub permission mode",
    unmanagedForms: ["tui"],
    unmanagedNote: "Antigravity approves tools in its own TUI; no hub permission mode",
    unmanagedStatusNote: "unmanaged native permission policy",
  },
    },
    start: {
      forms: ["tui"],
      defaultForm: "tui",
      conductorStartable: false,
      hubSwitches: [],
      ownedFlags: ["--new", "--continue", "--conversation", "--resume"],
    },
    cli: {
      command: "agy",
      usage: NATIVE_CLI_HELP.agy.cli.usage,
      authority: "person",
      startWords: () => ["agy"],
    },
  },
} satisfies Record<string, Policy>;

/** Callers own their role arrays, independent of immutable native policy. */
export function defaultPeerRoles(includeOptional = false): Record<string, string[]> {
  const rows = Object.keys(NATIVE_ADAPTER_POLICY).filter(isBuiltinAdapterKind)
    .map(kind => NATIVE_ADAPTER_POLICY[kind].metadata as Policy["metadata"]);
  return Object.fromEntries(rows.filter(row => includeOptional || !row.optional)
    .sort((left, right) => compareNativeRank(left.projection?.roleRank, right.projection?.roleRank))
    .map(row => [row.kind, [...row.roles]]));
}

export const DEFAULT_ROLES: Record<string, string[]> = defaultPeerRoles(true);

export const NATIVE_FRESH_REVIEWER_FACTORY = Object.freeze({
  codex: true,
  kimi: true,
  agy: false,
});

/** Fresh reviewer metadata does not carry its backend or a live factory. */
export function freshReviewerPolicy(kind: string, displayName: string, hasBackend: boolean) {
  return {
    api: 1, kind, family: kind, displayName, transport: "hub-native", roles: ["reviewer"],
    defaultOnRoster: false, trust: { onPrem: false, hubSandboxed: false },
    start: { ...(hasBackend ? { daemonPort: "reviewer-print" as const } : {}), forms: ["headless"], defaultForm: "headless",
      conductorStartable: true, hubSwitches: [], ownedFlags: [] },
    identity: { mcp: "env" }, instances: { mode: "headless" },
    permission: { unmanaged: "fresh read-only reviewer; an isolation receipt is required before startup" },
    cli: { command: kind, startWords: () => [] },
  } satisfies Pick<AdapterDefinition, "api" | "kind" | "family" | "displayName" | "transport"
    | "roles" | "defaultOnRoster" | "trust" | "start" | "identity" | "instances" | "permission" | "cli">;
}

export const NATIVE_WATCH_CAPABILITIES = Object.freeze({ watch: true });
export const NATIVE_ROUTING_POLICY = {
  agy: { allowedRoles: NATIVE_ADAPTER_POLICY.agy.metadata.roles },
  pi: { localAllowedRefusal: "local_allowed = false also excludes pi for this class", longContext: "backend-limit", preferredTier: true, handoffPriority: 0, trace: "backend", backendLabel: "pi" },
  local: { localAllowedRefusal: "local_allowed = false for this class", longContext: "skip-owner", preferredTier: true, handoffPriority: 1, trace: "route" },
} satisfies Record<string, NonNullable<AdapterDefinition["routing"]>>;
