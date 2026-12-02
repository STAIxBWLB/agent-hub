import { LIGHT_NATIVE_CLI_ENTRIES } from "./native-light-cli.ts";
import { CLAUDE_LAUNCH_POLICY, CODEX_LAUNCH_POLICY } from "./native-launch-policy.ts";
import { NATIVE_ADAPTER_POLICY, dualForms } from "./native-adapter-policy.ts";
import { KIMI_SETTER_VERSION } from "../compat.ts";
import { previewClaude } from "./native-cli-preview-claude.ts";
import { previewCodex } from "./native-cli-preview-codex.ts";
import { previewKimi } from "./native-cli-preview-kimi.ts";
import { previewPi } from "./native-cli-preview-pi.ts";
import { previewJcode } from "./native-cli-preview-jcode.ts";
import { claudeReviewerBackend, CODEX_REVIEWER_VARIANT, KIMI_REVIEWER_VARIANT } from "./reviewer-variants.ts";
import { kimiAcpCommand } from "./native-daemon-kimi.ts";
import { claudeRecoveryLaunch, kimiRecoveryLaunch, claudeRetainedTerminalNotice, piRetainedTerminalNotice, codexRetainedTerminalNotice, codexRosterReturnNotice, jcodeStartPreflight, claudeObservedVersion, codexObservedVersion } from "./native-daemon-policy.ts";
import { PI_CONFIGURATION, LOCAL_CONFIGURATION } from "./native-configuration.ts";
import { claudeCrashPlan, codexCrashPlan, kimiCrashPlan, piCrashPlan, localCrashPlan, jcodeCrashPlan, claudePluginInventory, codexPluginInventory, parsePiContinuity, codexToolSemantic } from "./native-policy-aux.ts";
import { piRecoveryContinuity } from "./native-recovery-continuity.ts";
import { piConductorStartArgs } from "./native-cli-pi.ts";
import { claudeNativeLaunch } from "./native-cli-claude-launch.ts";
import { codexNativeLaunch } from "./native-cli-codex-launch.ts";
import { createCodex, createKimi, createJcode, createPi, createLocal, createClaudeReviewer, createClaudeImplementer } from "./native-factories.ts";
import { CLAUDE_DISPLAY, CODEX_DISPLAY, KIMI_DISPLAY, PI_DISPLAY, LOCAL_DISPLAY, JCODE_DISPLAY } from "./native-display.ts";
import { CLAUDE_RECOVERY_SESSION, CODEX_RECOVERY_SESSION, KIMI_RECOVERY_SESSION, PI_RECOVERY_SESSION, LOCAL_RECOVERY_SESSION, JCODE_RECOVERY_SESSION } from "./native-recovery.ts";
import { claudeWindows, codexWindows } from "./native-quota.ts";
import { claudeContext, codexContext, acpContextValue, jcodeContextValue, piContext } from "./native-context.ts";
import { NATIVE_FACTS_HOOKS } from "../native-facts-hooks.ts";
import type { AdapterDefinition } from "../registry-types.ts";
import type { PeerAdapter } from "../../hub/peers.ts";

function sessionId(field: "sessionId" | "threadId"): (peer: PeerAdapter) => string | undefined {
  return peer => {
    const value = peer.recoveryMetadata?.()[field];
    return typeof value === "string" && value ? value : undefined;
  };
}

/**
 * #223: a declared `claude-*` instance with `start_mode: "headless"` and roles exactly ["reviewer"]. The hub runs one
 * fresh `claude -p` session per review request (src/adapters/claude-print.ts); it never owns a terminal or a session.
 */
const CLAUDE_REVIEWER_VARIANT: AdapterDefinition = {
  ...NATIVE_ADAPTER_POLICY.claudeReviewer.metadata,
  start: { create: createClaudeReviewer, ...NATIVE_ADAPTER_POLICY.claudeReviewer.start },

  session: { idField: "sessionId", currentId: () => undefined, freshOnRestore: true, launchKind: "claude-print", crashPlan: () => ({ resume: {}, how: "claude reviewer: starts again; every review runs in a new session" }) },
  turnEnd: "adapter", budget: { account: "claude" }, routing: { reviewOnly: true }, reviewer: { backend: claudeReviewerBackend, defaultPool: true, declaration: "automatic" },
  cli: { ...NATIVE_ADAPTER_POLICY.claudeReviewer.cli }, display: CLAUDE_DISPLAY,
};

/** #525 R5a: no idle child; the host binds an owned worktree and one native session per task. */
const CLAUDE_IMPLEMENTER_VARIANT: AdapterDefinition = {
  ...NATIVE_ADAPTER_POLICY.claudeImplementer.metadata,
  modelOverride: { boundary: "turn" },

  start: { create: createClaudeImplementer, ...NATIVE_ADAPTER_POLICY.claudeImplementer.start },

  session: { idField: "sessionId", currentId: sessionId("sessionId"), freshOnRestore: false, launchKind: "claude-implementer", crashPlan: () => ({ resume: {}, how: "Claude implementer resumes its recorded per-task sessions" }) },
  turnEnd: "adapter", settle: { signal: "prompt-response" }, budget: { account: "claude" },
  cli: { ...NATIVE_ADAPTER_POLICY.claudeImplementer.cli }, display: CLAUDE_DISPLAY,
};

// Sources: peer-catalog.ts roles, roster.ts defaults, start-mode.ts forms, permission-mode.ts grants,
// daemon.ts runtime mappings/stop policy, budget.ts exemptions, and ui/peer-palette.ts CSS foregrounds.
export const NATIVE_BUILTIN_DEFINITIONS_WITHOUT_QWEN: readonly AdapterDefinition[] = Object.freeze([
  {
    ...NATIVE_ADAPTER_POLICY.claude.metadata,
    questionWaitMs: 45000,

    start: { ...NATIVE_ADAPTER_POLICY.claude.start, launch: claudeNativeLaunch, version: claudeObservedVersion, ...CLAUDE_LAUNCH_POLICY },
    attach: { externalHello: true, recoveryLaunch: claudeRecoveryLaunch },
    // Approval enforcement belongs to the verified native transport and host permission gate.

    session: { idField: "sessionId", currentId: sessionId("sessionId"), configDirEnv: "CLAUDE_CONFIG_DIR", zeroTurnFresh: true, launchKind: "claude-channel", launchRecord: true, ...CLAUDE_RECOVERY_SESSION, crashPlan: claudeCrashPlan, unrecordedTerminal: "always" },
    turnEnd: "native-hook", settle: { signal: "native-stop" }, budget: { account: "claude", checkpoint: true, reader: { source: "claude status line", read: claudeWindows }, context: { source: "claude_statusline", read: claudeContext } },
    cli: { ...NATIVE_ADAPTER_POLICY.claude.cli, entry: { lifecycleAdmission: LIGHT_NATIVE_CLI_ENTRIES.claude.lifecycleAdmission, execute: LIGHT_NATIVE_CLI_ENTRIES.claude.execute }, preview: previewClaude, retainedTerminalNotice: claudeRetainedTerminalNotice, stopNotice: () => "this peer belongs to a native terminal; end it in its terminal" }, display: CLAUDE_DISPLAY, hooks: { recallPlatform: "claude", recallSource: "claude", recallInjected: true, pluginInventory: claudePluginInventory },
    reviewerVariant: CLAUDE_REVIEWER_VARIANT, headlessVariant: CLAUDE_IMPLEMENTER_VARIANT,
  },
  {
    reviewerVariant: CODEX_REVIEWER_VARIANT,
    ...NATIVE_ADAPTER_POLICY.codex.metadata,
    questionWaitMs: 45000,
    modelOverride: { boundary: "turn" },

    start: { create: createCodex, ...NATIVE_ADAPTER_POLICY.codex.start, launch: codexNativeLaunch, version: codexObservedVersion, ...CODEX_LAUNCH_POLICY },

    session: { nativeRevert: true, idField: "threadId", currentId: sessionId("threadId"), configDirEnv: "CODEX_HOME", zeroTurnFresh: true, launchKind: "codex", launchRecord: true, ...CODEX_RECOVERY_SESSION, crashPlan: codexCrashPlan, unrecordedTerminal: "always" },
    turnEnd: "adapter", settle: { signal: "turn-completed" }, budget: { account: "codex", checkpoint: true, reader: { source: "codex rateLimits", read: codexWindows }, context: { source: "codex_token_usage", read: codexContext } },
    cli: { ...NATIVE_ADAPTER_POLICY.codex.cli, entry: { lifecycleAdmission: LIGHT_NATIVE_CLI_ENTRIES.codex.lifecycleAdmission, execute: LIGHT_NATIVE_CLI_ENTRIES.codex.execute }, preview: previewCodex, retainedTerminalNotice: codexRetainedTerminalNotice, rosterReturnNotice: codexRosterReturnNotice, stopNotice: () => "this peer belongs to a native terminal; end it in its terminal" }, display: CODEX_DISPLAY, hooks: { recallPlatform: "codex", recallSource: "codex", recallInjected: true, pluginInventory: codexPluginInventory, classifyTool: codexToolSemantic },
  },
  {
    reviewerVariant: KIMI_REVIEWER_VARIANT,
    ...NATIVE_ADAPTER_POLICY.kimi.metadata,
    questionWaitMs: 45000,
    modelOverride: { boundary: "turn", acp: { admission: { nativeIdentity: true }, agentName: "Kimi Code CLI", version: KIMI_SETTER_VERSION,
      setter: "set_config_option", modelUpdate: "config_option_update", receipt: "docs/verification/2026-11-08-kimi-252-model-setter-1317.md" } },

    start: { create: createKimi, acpCommand: kimiAcpCommand, explicitHeadlessMode: true, planCommand: () => "ahub kimi", daemonPort: "acp", forms: dualForms, defaultForm: "tui", conductorStartable: true, upStart: { allowed: true }, hubSwitches: [], ownedFlags: [] },
    // ACP sessions carry headless identity; the existing CLI alone owns the TUI's project MCP entry.
    attach: { pullOnlyForms: Object.freeze(["tui"] as const), recoveryLaunch: kimiRecoveryLaunch,
      pullOnlyNotice: "pull-only: messages wait for hub_inbox; no push, steer, watchdog or automatic quota handoff",
      admission: { reservedRefusal: "Kimi attaches pull-only in TUI mode; run ahub kimi", watchRefusal: "Kimi is in pull-only TUI mode; use its native terminal or start headless" } },

    session: { idField: "sessionId", currentId: sessionId("sessionId"), freshOnRestore: true, launchKind: "acp", ...KIMI_RECOVERY_SESSION, crashPlan: kimiCrashPlan },
    turnEnd: "adapter", settle: { signal: "prompt-response" }, budget: { account: "kimi", resetSoftTokensOnResume: true, context: { source: "acp_usage_update", read: acpContextValue } }, capabilities: { watch: true }, hooks: { factsHook: NATIVE_FACTS_HOOKS.kimi, recallPlatform: "kimi", recallSource: "kimi" },
    cli: { ...NATIVE_ADAPTER_POLICY.kimi.cli, entry: { lifecycleAdmission: true, execute: async context => (await import("./native-cli-entry-kimi.ts")).runKimiEntry(context) }, preview: previewKimi, stopNotice: form => form === "tui" ? "Kimi belongs to its own TUI terminal; end it in that terminal" : "" }, display: KIMI_DISPLAY,
  },
  {
    ...NATIVE_ADAPTER_POLICY.pi.metadata,
    questionWaitMs: 300000, title: "hub", titlePersistence: "native",
    modelOverride: { boundary: "turn" },

    start: { create: createPi, ...NATIVE_ADAPTER_POLICY.pi.start, conductorStartArgs: piConductorStartArgs },

    // Approval enforcement belongs to the verified native transport and host permission gate.

    session: { idField: "sessionId", currentId: sessionId("sessionId"), restoreOnStart: true, launchKind: "pi", launchRecord: true, ...PI_RECOVERY_SESSION, crashPlan: piCrashPlan, unrecordedTerminal: "tui", continuityBookmark: piRecoveryContinuity, continuity: { key: "pi", parse: parsePiContinuity } },
    turnEnd: "adapter", settle: { signal: "agent-settled" }, budget: { account: "pi", instrumented: true, noQuotaReason: "on-prem backends have no provider quota", context: { source: "pi_usage", read: piContext } }, reporting: { tokensNotReported: true }, configuration: PI_CONFIGURATION,
    routing: { localAllowedRefusal: "local_allowed = false also excludes pi for this class", longContext: "backend-limit", preferredTier: true, handoffPriority: 0, trace: "backend", backendLabel: "pi" },
    cli: { ...NATIVE_ADAPTER_POLICY.pi.cli, entry: { lifecycleAdmission: false, execute: async context => (await import("./native-cli-entry-pi.ts")).runPiEntry(context) }, preview: previewPi, retainedTerminalNotice: piRetainedTerminalNotice }, display: PI_DISPLAY,
  },
  {
    ...NATIVE_ADAPTER_POLICY.local.metadata,
    questionWaitMs: 300000, title: "hub",
    modelOverride: { boundary: "turn" },

    start: { create: createLocal, ...NATIVE_ADAPTER_POLICY.local.start },

    // Approval enforcement belongs to the verified native transport and host permission gate.

    session: { idField: "sessionId", currentId: sessionId("sessionId"), freshOnRestore: true, launchKind: "local", ...LOCAL_RECOVERY_SESSION, crashPlan: localCrashPlan },
    turnEnd: "adapter", settle: { signal: "route-outcome" }, budget: { account: "local", quotaExempt: true, instrumented: true, noQuotaReason: "on-prem gateway has no provider quota" }, configuration: LOCAL_CONFIGURATION,
    routing: { localAllowedRefusal: "local_allowed = false for this class", longContext: "skip-owner", preferredTier: true, handoffPriority: 1, trace: "route" },
    cli: { ...NATIVE_ADAPTER_POLICY.local.cli, entry: { lifecycleAdmission: false, execute: async context => (await import("./native-cli-entry-local.ts")).runLocalEntry(context) } }, display: LOCAL_DISPLAY,
  },
  {
    ...NATIVE_ADAPTER_POLICY.jcode.metadata,
    questionWaitMs: 45000,

    start: { create: createJcode, preflight: jcodeStartPreflight, ...NATIVE_ADAPTER_POLICY.jcode.start },
    // #685: an extra Jcode is a headless instance with its own native home, socket and state (instances.<id>.jcode_home).

    session: { idField: "sessionId", currentId: sessionId("sessionId"), launchKind: "jcode", ...JCODE_RECOVERY_SESSION, crashPlan: jcodeCrashPlan }, turnEnd: "adapter", settle: { signal: "prompt-response" }, budget: { account: "jcode", context: { source: "jcode_usage_update", read: jcodeContextValue } },
    // Jcode has no dedicated CSS swatch today: retain peer-palette.ts's existing 'other' fallback.
    cli: { ...NATIVE_ADAPTER_POLICY.jcode.cli, entry: { lifecycleAdmission: LIGHT_NATIVE_CLI_ENTRIES.jcode.lifecycleAdmission, execute: LIGHT_NATIVE_CLI_ENTRIES.jcode.execute }, preview: previewJcode }, display: JCODE_DISPLAY, hooks: { recallPlatform: "jcode" },
  },
] satisfies AdapterDefinition[]);
