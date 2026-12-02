import { builtinDeclarationOf } from "../adapters/declaration-catalog.ts";
import { previewClaude } from "../adapters/definitions/native-cli-preview-claude.ts";
import { previewCodex } from "../adapters/definitions/native-cli-preview-codex.ts";
import { previewJcode } from "../adapters/definitions/native-cli-preview-jcode.ts";
import type { NativePreviewBuilder } from "../adapters/definitions/native-cli-preview-common.ts";
import { loadConfig } from "../hub/config.ts";
import { childEnv } from "../hub/child-process.ts";
import { startModeOf } from "../hub/start-mode.ts";
import { instanceLaunchArguments, buildLaunch, buildKimiLaunch, buildKimiTuiLaunch, nativeLaunchEnv, claudeObservationHooks } from "./launch.ts";
import { kimiMcpPlan } from "./kimi-mcp.ts";
import { jcodeCommand, jcodeTuiCommand } from "../adapters/definitions/jcode-launch.ts";
import { qwenSessionId } from "../adapters/definitions/qwen-native.ts";
import { relayModelIds } from "../models/relay.ts";
const buildPiLaunch: typeof import("../pi/launch.ts").buildPiLaunch =
  (...args) => (require("../pi/launch.ts") as typeof import("../pi/launch.ts")).buildPiLaunch(...args);

const lightPreviews: Readonly<Partial<Record<string, NativePreviewBuilder>>> = Object.freeze({ claude: previewClaude, codex: previewCodex, jcode: previewJcode });

/** Read-only builtin preview. Native redaction uses the same launch builders as actual startup. */
export function launcherPreview(tool: string, raw: string[], cwd: string, stateDir: string, unattended: boolean, requestedInstance?: string) {
  const config = loadConfig(cwd);
  const selected = instanceLaunchArguments(tool, requestedInstance ? ["--as", requestedInstance, ...raw] : raw, config.instances);
  const args = selected.args.filter(arg => !["--print-command", "--dry-run", "--json"].includes(arg));
  const light = Object.hasOwn(lightPreviews, tool) ? lightPreviews[tool] : undefined;
  const runtime = light ? undefined : require("../adapters/registry.ts") as typeof import("../adapters/registry.ts");
  const definition = light ? builtinDeclarationOf(tool) : runtime?.definitionOf(tool), preview = light ?? runtime?.builtinPreviewOf(tool);
  if (!definition || !preview) throw new Error("native preview definition unavailable");
  if (selected.instance && definition.start.explicitHeadlessMode) {
    const mode = args.indexOf("--mode");
    if (mode >= 0 && args[mode + 1] !== "headless") throw new Error("extra instances require headless mode");
    if (mode < 0 && !args.includes("--headless")) args.push("--mode", "headless");
  }
  const result = preview({ tool, args, cwd, stateDir, cliDir: import.meta.dir, unattended, config, definition, ...(selected.instance ? { instance: selected.instance } : {}),
    baseEnvNames: Object.keys(childEnv()).concat(["AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR"]),
    helpers: { buildLaunch: (native, argv, ctx) => buildLaunch(native, argv, { ...ctx, ...(selected.instance ? { instance: selected.instance } : {}) }), claudeObservationHooks, buildKimiLaunch, buildKimiTuiLaunch, nativeLaunchEnv, childEnv,
      startModeOf, kimiMcpPlan, jcodeCommand, jcodeTuiCommand, qwenSessionId, relayModelIds, buildPiLaunch },
  });
  if (!selected.instance) return result;
  return { ...result, instance: selected.instance,
    ...(result.mcp ? { mcp: { ...result.mcp, action: "session-scoped MCP identity; shared project file unchanged", changed: false } } : {}),
    unresolved: [...result.unresolved, { field: "executionCwd", reason: "verified by the daemon at instance start; preview does not start or authorize a worktree" }],
  };
}

/** Configured commands are arbitrary machine-local argv; preview never displays their values or starts a child. */
export function configuredAcpPreview(kind: string, peer: string, resumed: boolean) {
  return { tool: kind, peer, mode: "headless", cmd: "[redacted]", args: ["[redacted]"],
    ...(resumed ? { sessionId: "[redacted]" } : {}),
    envNames: [], redaction: "Configured executable, argv and session values are withheld.",
    unresolved: [{ field: "runtime", reason: "Native identity, owned process group, accounts and daemon catalog are checked at start; preview runs nothing." }],
    needs: ["A trusted config.local.json declaration and a running hub with configured_acp support."] };
}
