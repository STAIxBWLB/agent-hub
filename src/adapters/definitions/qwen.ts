import { NATIVE_WATCH_CAPABILITIES, NATIVE_ADAPTER_POLICY } from "./native-adapter-policy.ts";
import { runQwenEntry } from "./native-cli-entry-qwen.ts";
import { previewQwen } from "./native-cli-preview-qwen.ts";
import { QWEN_DISPLAY } from "./native-display.ts";
import { QWEN_RECOVERY_SESSION } from "./native-recovery.ts";
import { AcpPeer } from "../acp.ts";
import type { AdapterDefinition } from "../registry-types.ts";
import { buildQwenLaunch, qwenSessionId } from "./qwen-native.ts";
import { shellQuote } from "../../cli/shell-quote.ts";
import { createQwenDual } from "./native-factories.ts";

/** Production Qwen policy. Legacy AcpPeer callers opt in separately through qwen025. */
export const QWEN_DEFINITION: AdapterDefinition = {
  ...NATIVE_ADAPTER_POLICY.qwen.metadata,
  defaultOnRoster: false,

  start: {
    ...NATIVE_ADAPTER_POLICY.qwen.start,
    // The TUI (#286 Part 3) is explicit only: forms stays headless, so Qwen never becomes a start-mode peer and the hub never opens it by itself.
    preflight: request => request.form !== undefined && request.form !== "headless" && request.form !== "tui"
      ? "unknown Qwen mode; usage: ahub qwen [--mode headless|tui]" : undefined,
    createTui: createQwenDual,
    launch: context => {
      if (context.form !== "headless") throw new Error("the Qwen TUI is launched from the files the daemon prepares; use ahub qwen --mode tui");
      const launch = buildQwenLaunch(context.nativeCommand ?? ["qwen", "--acp"], context.model);
      const argv = [launch.cmd, ...launch.args];
      return { ...launch, metadata: { packageEntrypoint: context.entrypoint, argv, command: argv.map(shellQuote).join(" "), env: {} } };
    },
    create: context => {
      if (!("acp" in context.daemon)) throw new Error("Qwen requires its ACP transport options");
      if (context.permission === "read-only") throw new Error("Qwen has no verified read-only permission mapping");
      return new AcpPeer(context.instance, { ...context.daemon.acp, suiteProjectRoot: context.projectRoot, qwen025: true, permissionMode: context.permission, mcpServers: context.mcpServers });
    },
    conductorStartArgs: args => args.length ? new Error("conductor starts accept no launch overrides; use ahub qwen") : {},
  },
  session: {
    idField: "sessionId",
    currentId: peer => {
      const sessionId = peer.recoveryMetadata?.().sessionId;
      return typeof sessionId === "string" ? sessionId : undefined;
    },
    ...QWEN_RECOVERY_SESSION,
    launchKind: "acp",
    resumeById: true,
    crashIdentity: row => {
      const sessionId = row && typeof row === "object" ? (row as { sessionId?: unknown }).sessionId : undefined;
      return qwenSessionId(sessionId) ? { sessionId } : {};
    },
  },
  turnEnd: "adapter",
  settle: { signal: "message-stop" },
  budget: { account: "qwen" },
  capabilities: NATIVE_WATCH_CAPABILITIES,
  cli: { ...NATIVE_ADAPTER_POLICY.qwen.cli, entry: { lifecycleAdmission: true, execute: runQwenEntry }, preview: previewQwen },
  display: QWEN_DISPLAY,
  hooks: { recallPlatform: "qwen" },
};
