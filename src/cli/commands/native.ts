import type { BUILTIN_CLI_ENTRIES } from "../../adapters/registry.ts";
import type { NativeCliEntryContext } from "../../adapters/definitions/native-cli-entry-types.ts";
import type { CommandContext } from "../command-context.ts";

export async function runNative(commandContext: CommandContext, entry: typeof BUILTIN_CLI_ENTRIES[number]): Promise<void> {
  const { args, assertLifecycleAvailable, buildKimiTuiLaunch, buildLaunch, caller, childEnv,
    claudeObservationHooks, cleanupClaudeSettings, cleanupStaleClaudeSettings, cliDir,
    configureJcodeMcp, configureKimiMcp, connectLaunch, connectOnce, cwd, effectiveInstanceRoles, exec,
    execWithEnv, launcherPreview, nativeLaunchEnv, nativeSelection, prepareTerminalLaunch,
    processSignature, projectConfig, qwenSessionId, readControl, readInstanceRoleConfig,
    recordClaudeLaunch, recordTerminalLaunch, recoveryLock, registerTerminalLaunch,
    requireActiveInstance, requirePeerInstances, resolveInstanceExecutionCwd, runClaudeLaunch,
    selectedInstance, startModeOf, stateDir, takeFlags, unattendedEnv } = commandContext;
  const fail: CommandContext["fail"] = commandContext.fail;

  // Preserve the original guard before native effects; previews remain read-only and precede this guard.
  if (entry.lifecycleAdmission && !args.includes("--print-command") && !args.includes("--dry-run")) assertLifecycleAvailable(cwd);
  const nativeConnect = async () => {
    const hub = await connectLaunch();
    try { if (selectedInstance) { requirePeerInstances(hub.features); requireActiveInstance((await hub.request({ t: "status" })).status, selectedInstance); } return hub; }
    catch (error) { hub.close(); throw error; }
  };
  if (selectedInstance && !args.includes("--print-command") && !args.includes("--dry-run")) {
    const hub = await nativeConnect(); hub.close();
  }
  const context: NativeCliEntryContext = { args, cwd, stateDir, cliDir, unattendedEnv, person: caller.role === "console", definition: entry.definition,
    ...(selectedInstance ? { instance: selectedInstance } : {}), ...(nativeSelection.hubStarted ? { hubStarted: true as const } : {}),
    projectConfig, connect: nativeConnect, connectOnce, fail,
    exec: (bin, argv, tool) => exec(bin, argv, tool, context.executionCwd),
    execWithEnv: (bin, argv, env) => execWithEnv(bin, argv, env, selectedInstance ?? entry.command, context.executionCwd), takeFlags,
    helpers: { resolveExecutionCwd: peer => {
      const current = readInstanceRoleConfig(cwd);
      return resolveInstanceExecutionCwd(cwd, peer, current.instances, effectiveInstanceRoles(peer, current.instances, current.roles, current.catalog), current.catalog);
    }, launcherPreview: (tool, raw, projectRoot, state, unattended) => launcherPreview(tool, raw, projectRoot, state, unattended, selectedInstance), readControl, recordTerminalLaunch, prepareTerminalLaunch, registerTerminalLaunch, recoveryLock, processSignature,
      buildLaunch, claudeObservationHooks, recordClaudeLaunch, cleanupStaleClaudeSettings, cleanupClaudeSettings,
      nativeLaunchEnv, runClaudeLaunch, childEnv, qwenSessionId, configureJcodeMcp, configureKimiMcp,
      buildKimiTuiLaunch, startModeOf },
  };
  return entry.execute(context);
}
