import { instanceAccountEnv } from "../../hub/accounts.ts";
import { claudeSuiteAccount, type ClaudeSuiteAccount } from "../../hub/claude-suite-account.ts";
import { applySuiteLaunchPlan } from "./native-suite-launch.ts";
import { classifyClaudeParentCommand } from "../claude-channel-evidence.ts";
import { retainedLaunchWarning } from "./native-cli-retained.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ClaudeLaunchRecord } from "../../cli/launch.ts";
import type { NativeCliEntryContext } from "./native-cli-entry-types.ts";
import { claudeStateFile, isClaudeSessionUuid } from "../../hub/claude-state.ts";
import { claudeArgvNextStep, printLaunchCheck, readLaunchCheck } from "../../cli/launch-check.ts";

/** Preserve native selectors. A picker, continuation or fork without an explicit id stays unattested. */
function managedSession(nativeArgs: string[]): string | undefined {
  const separator = nativeArgs.indexOf("--");
  const options = separator < 0 ? nativeArgs : nativeArgs.slice(0, separator);
  const values = (names: readonly string[]) => options.flatMap((arg, index) => {
    if (names.includes(arg)) return [options[index + 1]];
    const name = names.find(value => arg.startsWith(value + "="));
    return name ? [arg.slice(name.length + 1)] : [];
  });
  const explicit = values(["--session-id"]);
  const resume = values(["--resume", "-r"]);
  if (explicit.length) return explicit.length === 1 && isClaudeSessionUuid(explicit[0]) ? explicit[0] : undefined;
  if (options.some(arg => ["-c", "--continue", "--from-pr", "--teleport", "--fork-session"].some(flag => arg === flag || arg.startsWith(flag + "=")))) return;
  if (resume.length) return resume.length === 1 && isClaudeSessionUuid(resume[0]) ? resume[0] : undefined;
  const id = randomUUID();
  nativeArgs.splice(options.length, 0, "--session-id", id);
  return id;
}

// used-by: test/suite-launch-plan.test.ts
export async function prepareClaudeTerminalLaunch(
  cwd: string, args: string[], env: NodeJS.ProcessEnv, log: (message: string) => void,
): Promise<{ args: string[]; env: NodeJS.ProcessEnv; account?: ClaudeSuiteAccount }> {
  const plan = await applySuiteLaunchPlan("claude", cwd, args, env, log, true);
  const account = claudeSuiteAccount(plan.account, plan.env.CLAUDE_CONFIG_DIR);
  if (plan.account && !account) {
    delete plan.env.CLAUDE_CONFIG_DIR;
    log("Suite Claude home could not be verified. Using the current account. Check the suite account home before relaunching.");
  }
  return { args: [...plan.args, ...args], env: { ...env, ...plan.env }, ...(account ? { account } : {}) };
}

export async function runClaudeEntry(ctx: NativeCliEntryContext): Promise<void> {
  const { args, cwd, stateDir, cliDir, unattendedEnv, projectConfig, fail } = ctx;
  // Each terminal instance keeps its canonical hub identity and its separately validated execution root.
  const peer = ctx.instance ?? "claude";
  if (ctx.hubStarted) {
    // Both builtin headless variants are hub-owned; nothing runs in this terminal.
    const declaration = ctx.instance ? projectConfig().instances?.[ctx.instance] : undefined;
    const writer = declaration?.roles?.includes("implementer") && declaration.start_mode === "headless";
    const description = writer ? "a headless implementer the hub runs per task" : "a headless reviewer the hub runs per review";
    if (args.includes("--print-command") || args.includes("--dry-run")) return console.log(JSON.stringify({ peer, start: "hub", note: description }, null, 2));
    const hub = await ctx.connect();
    try {
      const snapshot = (await hub.request({ t: "status" })).status;
      const warning = retainedLaunchWarning(snapshot, peer, ctx.definition); if (warning) console.error(warning);
      const res = await hub.request({ t: "start", peer, operationId: process.env.AGENTHUB_RECOVERY_OPERATION });
      if (res.ok !== true) fail(String(res.error ?? `${peer} was not started`));
    } finally { hub.close(); }
    return console.log(`${peer} started: ${description} (stop it with ahub stop ${peer})`);
  }
  const { launcherPreview, readControl, prepareTerminalLaunch, registerTerminalLaunch, claudeObservationHooks, buildLaunch, runClaudeLaunch, processSignature, recordClaudeLaunch, cleanupStaleClaudeSettings, nativeLaunchEnv, childEnv, cleanupClaudeSettings } = ctx.helpers;
  if (args.includes("--print-command") || args.includes("--dry-run")) {
    try { return console.log(JSON.stringify(launcherPreview("claude", args, cwd, stateDir, unattendedEnv), null, 2)); }
    catch { fail("cannot preview launch: invalid arguments or configuration (details withheld to protect credentials)"); }
  }
  const executionCwd = ctx.instance ? ctx.helpers.resolveExecutionCwd(peer) : cwd;
  ctx.executionCwd = executionCwd;
  const control = readControl(stateDir);
  if (control?.instanceId) {
    process.env.AGENTHUB_INSTANCE_ID = control.instanceId;
    const terminal = await prepareTerminalLaunch(peer, cwd, stateDir, control.instanceId, ctx.instance ? { executionCwd } : undefined);
    if (!terminal) process.env.AGENTHUB_LAUNCH_ID = randomUUID();
    else {
      const hub = await ctx.connect();
      try { await registerTerminalLaunch(hub, terminal, process.env.AGENTHUB_RECOVERY_OPERATION); }
      finally { hub.close(); }
    }
  }
  // `--settings` outranks project and user settings, so the tee has to wrap whichever status line would have won:
  // project local, then project, then user.
  let original: { command?: string; refreshInterval?: number; padding?: number } | undefined;
  for (const file of [join(executionCwd, ".claude", "settings.local.json"), join(executionCwd, ".claude", "settings.json"), join(process.env.HOME ?? "", ".claude", "settings.json")]) {
    try {
      original ??= JSON.parse(readFileSync(file, "utf8")).statusLine;
    } catch {
      // no such file, or no status line in it
    }
  }
  // Turn-free facts and opted-in task sweeps share native PreToolUse/PostToolUse/Stop observations.
  const config = projectConfig();
  const facts = claudeObservationHooks(config, { script: join(cliDir, "facts-hook.ts"), stateDir });
  if (facts) facts.startCheck = true; // #1798 T3: the interactive entry alone opts in to the session-start Hub check
  let previousLaunch: unknown;
  try { previousLaunch = JSON.parse(readFileSync(join(stateDir, claudeStateFile("claude-launch", peer)), "utf8")); } catch { /* no previous managed launch */ }
  const accountEnv = instanceAccountEnv(ctx.instance ? config.instances?.[ctx.instance]?.account : undefined, config.accounts, "CLAUDE_CONFIG_DIR");
  const planned = await prepareClaudeTerminalLaunch(cwd, args, nativeLaunchEnv("claude", { ...childEnv(), ...accountEnv }), console.warn);
  const launch = buildLaunch("claude", planned.args, { unattended: unattendedEnv, statusLine: { script: join(cliDir, "statusline-tee.ts"), stateDir, ...(original ? { original } : {}) }, ...(facts ? { facts } : {}) });
  let result: Awaited<ReturnType<typeof runClaudeLaunch>>;
  try {
    let launchRecord: ClaudeLaunchRecord | undefined;
    if (control?.instanceId) {
      // Publish only the final launch's installed hook and effective permission flags.
      launchRecord = { ...(ctx.instance ? { peer, executionCwd } : {}), instanceId: control.instanceId, launchId: process.env.AGENTHUB_LAUNCH_ID!, permissionHook: launch.permissionHook === true, hookPurpose: launch.hookPurpose, settingsFile: launch.settingsFile, launcherPid: process.pid, launcherSignature: processSignature(process.pid), unattended: launch.unattended === true };
      if (planned.account) launchRecord.suiteAccount = planned.account;
      const nativeSessionId = managedSession(launch.args);
      if (nativeSessionId) launchRecord.nativeSessionId = nativeSessionId;
      recordClaudeLaunch(stateDir, launchRecord);
      cleanupStaleClaudeSettings(stateDir, previousLaunch);
    }
    // This foreground path always requests the development channel. Check the final argv after attestation.
    let rejectedPosition: number | undefined;
    const evidence = classifyClaudeParentCommand([launch.cmd, ...launch.args].join(" "), position => { rejectedPosition = position; });
    if (evidence !== "development-channel-launch") {
      const cause = rejectedPosition === undefined ? "command length or control characters" : `argv[${rejectedPosition}]`;
      console.error(`Hub check failed for Claude channel (${evidence} at ${cause}). ${claudeArgvNextStep([launch.cmd, ...launch.args].join(" "), rejectedPosition)}`);
    }
    if (launch.warning) console.error(launch.warning);
    // #1798 T3: the pre-launch Hub check runs inside runClaudeLaunch, just before the spawn. One read, one 3 s total deadline, no retry.
    const beforeSpawn = async () => {
      if (process.stderr.isTTY !== true) return; // nothing would print, so make no connection
      printLaunchCheck({ hubCheck: await readLaunchCheck(timeoutMs => ctx.connectOnce(timeoutMs)) }, peer, ctx.definition, "tui");
    };
    const { env } = planned;
    if (ctx.instance) env.AGENTHUB_PEER_ID = peer; // the channel plugin and the statusline tee write for this instance
    result = await runClaudeLaunch(launch, { cwd: executionCwd, stateDir, env: { ...env, AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd }, ...(launchRecord ? { record: launchRecord } : {}), beforeSpawn });
  } finally {
    cleanupClaudeSettings(stateDir, launch.settingsFile);
  }
  if (result.error) fail(`cannot run ${launch.cmd}: ${result.error.message}`);
  process.exit(result.status ?? 1);
}
