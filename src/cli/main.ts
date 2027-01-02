#!/usr/bin/env bun
import { conductorLocalOperation, conductorOperation, OPERATIONAL_PERSON_GUIDANCE } from "../hub/operational-authority.ts";
import { effectiveInstanceRoles } from "../hub/instances.ts";
import { resolveInstanceExecutionCwd } from "../hub/instance-execution.ts";
import { readStartupInstanceRoleConfig as readInstanceRoleConfig, readStartupInstanceConfig, type InstanceRoleConfig } from "../hub/instance-config.ts";
import { parseConfiguredAcpArguments, runConfiguredAcpEntry, requireActiveConfiguredAcp } from "./configured-acp-entry.ts";
import { builtinDeclarationOf as definitionOf, createProjectDeclarationCatalog } from "../adapters/declaration-catalog.ts";
import { isBuiltinAdapterKind } from "../adapters/definitions/native-help.ts";
import { DOCTOR_PLUGIN_PROBE, type MemorySetupReading } from "../adapters/definitions/native-cli-doctor.ts";
import { parsePiFlags } from "../adapters/definitions/native-cli-pi.ts";
import { terminalText } from "./console-state.ts";
import { configureJcodeMcp } from "./jcode-mcp.ts";
import { qwenSessionId } from "../adapters/definitions/qwen-native.ts";
import { startModeOf } from "../hub/start-mode.ts";
import { isRemotePeerId, OVERLAY_FILE, parseOverlay, parseRouting, routingText, type Routing, type RoutingOverlay } from "../hub/routing.ts";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { replaceProcess } from "./replace-process.ts";
import { personStepForm, personStepRequest, stepReplyLost } from "./sdlc-step.ts";
import { retryLaunchConnect, ControlClient, readControl } from "../hub/control-client.ts";
import { loadConfig } from "../hub/config.ts";
import { hubHome, projectContext, projectRoot, realPath, withDeclaredState } from "../hub/project.ts";
import { Registry, registeredProjects, type Project } from "../hub/registry.ts";
import { processLiveness, processSignature } from "../pi/process-signature.ts";
import { launcherPreview } from "./preview.ts";
import { instanceLaunchArguments, requirePeerInstances, requireActiveInstance, cleanupStaleClaudeSettings, cleanupClaudeSettings, buildLaunch, buildKimiTuiLaunch, claudeObservationHooks, nativeLaunchEnv, recordClaudeLaunch, runClaudeLaunch } from "./launch.ts";
import { configureKimiMcp } from "./kimi-mcp.ts";
import { VERSION } from "../version.ts";
import { createInterface } from "node:readline/promises";
import { createInterface as lineReader } from "node:readline";
import { activeOperation, assertLifecycleAvailable, operationIdPattern, readOperation, writeOperation, recoveryLock, recoveryRunner, signedRunner, stopSignedRunner } from "../hub/recovery-store.ts";
import { childEnv } from "../hub/child-process.ts";
import type { RecoveryOperation, Inspection } from "./upgrade.ts";
import { currentRuntimeRoot, isCompiledCli, selfCommand } from "./self-command.ts";
import { exactVersion, latestRelease, newerVersion } from "./recovery-package.ts";
import { awaitOperationEnd } from "./upgrade-wait.ts";
import { globalUpdateAdvice } from "./runtime-version-warning.ts";
import type { ScreenIO, UpgradeHost } from "./upgrade-interactive.ts";
import { readRecoveryPresentationFlags } from "./upgrade-presentation-flags.ts";
import type { RecoveryPresentationOptions } from "./upgrade-presentation.ts";
import { recordTerminalLaunch, prepareTerminalLaunch, registerTerminalLaunch, type TerminalPeer } from "./terminal-recovery.ts";
import { hubCheckRequester, takeStartResults, waitForHubCheck } from "./start-agents-run.ts";
import { HUB_CHECK_UNAVAILABLE, renderHubCheck, renderHubCheckUnavailable } from "../hub/hub-check.ts";

import { parseSince } from "../hub/events.ts";
import { MEMORY_MODES } from "../hub/bench.ts";
import { ADDONS, isAddon, type AddonName } from "../hub/addons.ts";
import { Turns } from "../hub/snapshots.ts";
import { agentShellCause, classifyPeerCommand, cliCommandLabel, detectCliIdentity, LIVE_TEST_PERSON_REFUSAL, liveTestRefusal, peerCommandRefusal, peerPreviewAlternative } from "./identity.ts";
import type { SdlcReceiptOutput } from "./command-context.ts";
import { publicSourceView } from "../hub/sources.ts";
import { commandLoader, selectCommand } from "./command-table.ts";
import { LIGHT_NATIVE_CLI_ENTRIES } from "../adapters/definitions/native-light-cli.ts";
import { refuseMissingFlagValue, refuseMissingProjectSelector, refuseRepeatedProjectSelector } from "./commands/shared-refusals.ts";
import { hasHookAuditProject, recordCliAudit, recordDelegatedCliAudit, recordPersonOpAudit } from "./identity-audit.ts";
import { installedVersions } from "./console-versions.ts";
import { projectNotice } from "./refusal-project.ts";
import { errorLines, failureExitCode } from "./error-format.ts";
import { warnLine } from "./warn-line.ts";
import { asciiMarkers, paint, resolveColor, streamEnv, wrap, type Span } from "./console-state.ts";
import { outputWidth, renderProjects, renderOrphans } from "./output.ts";
import { listsSubcommand } from "./help.ts";
import { renderSdlcReceipt } from "./sdlc-output.ts";

/** `--since 7d|24h|<iso>` for export and report; everything when absent. */
// Recovery and lifecycle implementations are loaded only when their commands use them.
const assertConductorOperationLocal: typeof import("./conductor-recovery.ts").assertConductorOperationLocal = (...args) => (require("./conductor-recovery.ts") as typeof import("./conductor-recovery.ts")).assertConductorOperationLocal(...args);
const authorizeConductorOperation: typeof import("./conductor-recovery.ts").authorizeConductorOperation = (...args) => (require("./conductor-recovery.ts") as typeof import("./conductor-recovery.ts")).authorizeConductorOperation(...args);
const authorizeConductorLaunch: typeof import("./conductor-recovery.ts").authorizeConductorLaunch = (...args) => (require("./conductor-recovery.ts") as typeof import("./conductor-recovery.ts")).authorizeConductorLaunch(...args);
const issueConductorOperation: typeof import("./conductor-recovery.ts").issueConductorOperation = (...args) => (require("./conductor-recovery.ts") as typeof import("./conductor-recovery.ts")).issueConductorOperation(...args);
const preflightConductorRecovery: typeof import("./conductor-recovery.ts").preflightConductorRecovery = (...args) => (require("./conductor-recovery.ts") as typeof import("./conductor-recovery.ts")).preflightConductorRecovery(...args);
const inspectProject: typeof import("../hub/lifecycle.ts").inspectProject = (...args) => (require("../hub/lifecycle.ts") as typeof import("../hub/lifecycle.ts")).inspectProject(...args);
const startProject: typeof import("../hub/lifecycle.ts").startProject = (...args) => (require("../hub/lifecycle.ts") as typeof import("../hub/lifecycle.ts")).startProject(...args);
const stopProject: typeof import("../hub/lifecycle.ts").stopProject = (...args) => (require("../hub/lifecycle.ts") as typeof import("../hub/lifecycle.ts")).stopProject(...args);
const planJcodeHomeInit: typeof import("../adapters/definitions/native-cli-jcode-home-init.ts").planJcodeHomeInit = (...args) => (require("../adapters/definitions/native-cli-jcode-home-init.ts") as typeof import("../adapters/definitions/native-cli-jcode-home-init.ts")).planJcodeHomeInit(...args);
const createOperation: typeof import("./upgrade.ts").createOperation = (...args) => (require("./upgrade.ts") as typeof import("./upgrade.ts")).createOperation(...args);
const liveProjects: typeof import("./upgrade.ts").liveProjects = (...args) => (require("./upgrade.ts") as typeof import("./upgrade.ts")).liveProjects(...args);
const nextActionsText: typeof import("./upgrade.ts").nextActionsText = (...args) => (require("./upgrade.ts") as typeof import("./upgrade.ts")).nextActionsText(...args);
const publicOperation: typeof import("./upgrade.ts").publicOperation = (...args) => (require("./upgrade.ts") as typeof import("./upgrade.ts")).publicOperation(...args);
const recoveryCommand: typeof import("./upgrade.ts").recoveryCommand = (...args) => (require("./upgrade.ts") as typeof import("./upgrade.ts")).recoveryCommand(...args);
const endPlannedPeer: typeof import("./upgrade-runtime.ts").endPlannedPeer = (...args) => (require("./upgrade-runtime.ts") as typeof import("./upgrade-runtime.ts")).endPlannedPeer(...args);
const makeRecoveryDriver: typeof import("./upgrade-runtime.ts").makeRecoveryDriver = (...args) => (require("./upgrade-runtime.ts") as typeof import("./upgrade-runtime.ts")).makeRecoveryDriver(...args);
const makeUpgradePlan: typeof import("./upgrade-runtime.ts").makeUpgradePlan = (...args) => (require("./upgrade-runtime.ts") as typeof import("./upgrade-runtime.ts")).makeUpgradePlan(...args);
const preserveSource: typeof import("./upgrade-runtime.ts").preserveSource = (...args) => (require("./upgrade-runtime.ts") as typeof import("./upgrade-runtime.ts")).preserveSource(...args);
const reattachPlannedTerminals: typeof import("./upgrade-runtime.ts").reattachPlannedTerminals = (...args) => (require("./upgrade-runtime.ts") as typeof import("./upgrade-runtime.ts")).reattachPlannedTerminals(...args);
const applyStoppedRetargets: typeof import("./upgrade-stopped.ts").applyStoppedRetargets = (...args) => (require("./upgrade-stopped.ts") as typeof import("./upgrade-stopped.ts")).applyStoppedRetargets(...args);
const planStoppedRetargets: typeof import("./upgrade-stopped.ts").planStoppedRetargets = (...args) => (require("./upgrade-stopped.ts") as typeof import("./upgrade-stopped.ts")).planStoppedRetargets(...args);
const planScreen: typeof import("./upgrade-interactive.ts").planScreen = (...args) => (require("./upgrade-interactive.ts") as typeof import("./upgrade-interactive.ts")).planScreen(...args);
const renderStoppedPlan: typeof import("./upgrade-output.ts").renderStoppedPlan = (...args) => (require("./upgrade-output.ts") as typeof import("./upgrade-output.ts")).renderStoppedPlan(...args);
const renderStoppedResults: typeof import("./upgrade-output.ts").renderStoppedResults = (...args) => (require("./upgrade-output.ts") as typeof import("./upgrade-output.ts")).renderStoppedResults(...args);
const renderUpgradePlan: typeof import("./upgrade-output.ts").renderUpgradePlan = (...args) => (require("./upgrade-output.ts") as typeof import("./upgrade-output.ts")).renderUpgradePlan(...args);

const since = (): number => {
  const at = args.indexOf("--since");
  if (at < 0) return 0;
  const t = parseSince(args[at + 1] ?? "");
  if (t === undefined) fail("--since takes 7d, 24h, 90m or an ISO date");
  return t;
};

const { argv, given, liveTest, selector: globalSelector } = selectCommand(
  process.argv.slice(2), fail, refuseRepeatedProjectSelector, refuseMissingProjectSelector,
);
if (argv[0] === "export" && argv.slice(1).some(arg => /^--(?:read-only|format|cursor|limit)(?:=|$)/.test(arg))) {
  const { runReadOnly } = await import("./events-export-command.ts");
  process.exit(await runReadOnly(argv.slice(1), {
    ...(globalSelector === undefined ? {} : { project: globalSelector }),
    liveTest,
    person: detectCliIdentity(process.env).role === "console",
    cwd: process.cwd(),
  }));
}
// Resolve an agent diagnosis only from its own checkout. A selector would enumerate the registry first.
const ownProfileCheck = argv[0] === "memory" && argv.slice(1).find(arg => arg !== "--json") === "profile-check"
  && detectCliIdentity(process.env).role !== "console";
if (ownProfileCheck && isRemotePeerId(process.env.AGENTHUB_PEER_ID))
  fail("Remote peers cannot inspect a local binding. Run ahub memory profile-check in a local project session.");
if (ownProfileCheck && globalSelector !== undefined)
  fail("Agent profile checks cannot select another project. Run ahub memory profile-check from your own project without a selector.");
let selector = globalSelector;
// Upgrade accepts its documented command-local selector as well as the leading global form.
if (argv[0] === "upgrade") {
  const at = argv.indexOf("--project", 1);
  if (at >= 0) {
    if (selector !== undefined || argv.indexOf("--project", at + 1) >= 0) refuseRepeatedProjectSelector(fail);
    selector = argv[at + 1];
    if (!selector || selector.startsWith("--")) refuseMissingProjectSelector(fail);
    argv.splice(at, 2);
  }
}
const [, ...rest] = argv;
let selected: { root: string; stateDir: string };
try {
  if (argv[0] === "launch-line") selected = (await import("./launch-line-project.ts")).launchLineProject(selector);
  else if (selector) {
    const projects = registeredProjects();
    const known = projects.find((p) => p.id === selector);
    const context = known ?? projectContext(selector, {});
    const registered = known ?? projects.find((p) => p.root === context.root);
    // #2313: the declaration outranks a registered row's state directory for either selector form, and `{}` keeps this
    // arm's own answer when no declaration is made (reading `process.env` here would let the legacy pair through).
    selected = withDeclaredState(registered ?? context);
  } else {
    const markedPeer = process.env.AGENTHUB_PEER_ID, markedRoot = process.env.AGENTHUB_PROJECT_DIR;
    const markedConfig = markedPeer && markedRoot && !isBuiltinAdapterKind(markedPeer) ? readStartupInstanceConfig(realPath(markedRoot)) : undefined;
    const declarations = markedConfig?.instances;
    if (markedPeer && markedRoot && markedConfig && declarations && Object.hasOwn(declarations, markedPeer)) {
      const canonicalRoot = realPath(markedRoot), config = loadConfig(canonicalRoot);
      const executionCwd = resolveInstanceExecutionCwd(canonicalRoot, markedPeer, declarations, effectiveInstanceRoles(markedPeer, declarations, config.roles, markedConfig.catalog), markedConfig.catalog);
      if (realPath(projectRoot(process.cwd())) !== realPath(executionCwd)) fail("native instance workspace does not match its declared checkout");
      selected = projectContext(canonicalRoot);
    } else selected = projectContext(process.cwd());
  }
  if (ownProfileCheck && process.env.AGENTHUB_PROJECT_DIR && realPath(process.env.AGENTHUB_PROJECT_DIR) !== selected.root)
    fail("Agent project mismatch. Run ahub memory profile-check from the original project.");
} catch (error) {
  if (ownProfileCheck) fail("Cannot resolve this agent's project. Run ahub memory profile-check from the original project.");
  fail(startupDiagnostic(error));
}
const cwd = selected.root;
let peerConfig: ReturnType<typeof readStartupInstanceConfig>;
const needsProjectDeclarations = cliCommandLabel(given, rest) === "unknown"
  || rest.some(arg => arg === "--as" || arg.startsWith("--as="))
  || !!process.env.AGENTHUB_PEER_ID && !isBuiltinAdapterKind(process.env.AGENTHUB_PEER_ID)
  || given === "help" && !!rest[0] && cliCommandLabel(rest[0], []) === "unknown";
try { peerConfig = needsProjectDeclarations ? readStartupInstanceConfig(cwd) : { catalog: createProjectDeclarationCatalog(), ignored: [] }; } catch (error) { fail(startupDiagnostic(error)); }
/** Local declarations for a command the running daemon answers. A config file that is mid-edit or invalid must not
 * block it (lowering a permission, listing or reloading settings): such a read falls back to builtins and keeps its
 * diagnostic for a key that only a declaration could define. */
function localDeclarations(): { scope: Pick<InstanceRoleConfig, "instances" | "catalog">; error?: string } {
  try { return { scope: readInstanceRoleConfig(cwd) }; }
  catch (error) { return { scope: { catalog: createProjectDeclarationCatalog() }, error: startupDiagnostic(error) }; }
}
const projectCatalog = peerConfig.catalog;
const configuredCommand = !isBuiltinAdapterKind(given) && (projectCatalog.definitionOf(given)?.permission.genericAcp !== undefined || projectCatalog.definitionOf(given)?.start.daemonPort === "configured-print" || peerConfig.declaredExternalInstances?.some(row => row.kind === given) === true);
// #1809: a configured pull kind (the definition declares `tasks: false`) is a person-run TUI, not a hub start; it has its own launcher below.
const configuredPull = !isBuiltinAdapterKind(given) && projectCatalog.definitionOf(given)?.tasks === false;
const unboundCaller = detectCliIdentity(process.env);
const markerNeedsDeclaration = unboundCaller.role === "invalid" && unboundCaller.reason === "AGENTHUB_PEER_ID conflicts with native agent marker"
  && process.env.AGENTHUB_PEER_ID !== undefined && !isBuiltinAdapterKind(process.env.AGENTHUB_PEER_ID);
const needsInstances = isBuiltinAdapterKind(given) && rest.some(arg => arg === "--as" || arg.startsWith("--as=")) || markerNeedsDeclaration;
let declaredInstances: ReturnType<typeof readStartupInstanceConfig>["instances"];
let nativeSelection: ReturnType<typeof instanceLaunchArguments>;
try {
  declaredInstances = needsInstances || configuredCommand ? peerConfig.instances : undefined;
  if (configuredCommand && !(rest.length === 1 && ["--help", "-h"].includes(rest[0]!))) {
    const selection = parseConfiguredAcpArguments(given, rest, projectCatalog, declaredInstances, peerConfig.declaredExternalInstances);
    nativeSelection = { ...(selection.peer !== given ? { instance: selection.peer } : {}), args: [...rest] };
  } else if (configuredPull) nativeSelection = { args: [...rest] };
  else nativeSelection = instanceLaunchArguments(given, rest, declaredInstances);
} catch (error) { fail(startupDiagnostic(error)); }
const selectedInstance = nativeSelection.instance;
// `ahub <command> -h` alone asks for that command's help instead of running it, and so does `ahub <command> <sub> -h` when the help lists that subcommand (#1433: `ahub task propose --help` once
// filed a task titled --help). Elsewhere `-h` may be message text (`ahub say try ls -h`), and claude and codex pass their arguments on to the agent.
const asksHelp = (a: string | undefined) => a === "--help" || a === "-h";
const subcommandHelp = !!given && nativeSelection.args.length === 2 && asksHelp(nativeSelection.args[1]) && listsSubcommand(given, nativeSelection.args[0]!);
const cmd = asksHelp(given) || (definitionOf(given)?.start.passthrough !== true && ((nativeSelection.args.length === 1 && asksHelp(nativeSelection.args[0])) || subcommandHelp)) ? "help" : given;
const args = cmd === "help" && given !== "help" && !asksHelp(given) ? [given] : nativeSelection.args;

/** Resolve a named peer only against this project's current trusted declarations. */
const peerDefinition = (peer: unknown) => {
  if (typeof peer !== "string") return undefined;
  const bound = projectCatalog.definitionOf(peer, peerConfig.instances);
  if (bound) return bound;
  const current = readStartupInstanceConfig(cwd);
  return current.catalog.definitionOf(peer, current.instances);
};
const requireNamedPeerFeature = (hub: ControlClient, peer: string | undefined) => {
  if (peer !== undefined && !isBuiltinAdapterKind(peer)) {
    const adapter = peerDefinition(peer);
    if (adapter?.permission.genericAcp !== undefined && !hub.features.includes("configured_acp")) throw new Error("running hub lacks configured_acp; upgrade and restart it first");
    if (adapter?.kind !== peer) requirePeerInstances(hub.features);
  }
};

/** The project config, saying on stderr which machine-local fields it had to ignore (issue #17). */
const projectConfig = () => {
  const config = loadConfig(cwd);
  for (const line of config.ignored ?? []) warn(`${line}: only a config file nobody committed may set it`);
  for (const line of config.releasePolicyNotices ?? []) warn(line);
  return config;
};
const stateDir = selected.stateDir;
var operationalAuditReady=false, operationalRefusalRecorded=false, jsonBlockers=false;
const caller = declaredInstances ? detectCliIdentity(process.env, declaredInstances) : unboundCaller;
const commandLabel = cmd === "guidance" && args[0] === "probe" && ["register", "start", "show", "receipts", "cancel"].includes(args[1] ?? "")
  ? `guidance probe ${args[1]}` : cliCommandLabel(cmd, args, projectCatalog);
let commandAccess = classifyPeerCommand(cmd, args, projectCatalog);
const continuationPeer = process.env.AGENTHUB_RECOVERY_CONDUCTOR;
const continuationId = process.env.AGENTHUB_RECOVERY_OPERATION;
let recoveryLauncher = false, recoveryRunnerContinuation = false;
let recoveryLauncherCurrent: (() => void) | undefined;
if (continuationPeer !== undefined) {
  if (caller.role !== "tools" || caller.peer !== continuationPeer || !continuationId || !operationIdPattern.test(continuationId) || liveTest) fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: continuation-caller]");
  let operation: RecoveryOperation;
  try { operation = readOperation<RecoveryOperation>(continuationId); }
  catch { fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: operation-read]"); }
  if (!operation || operation.id !== continuationId || typeof operation.sourceRoot !== "string") fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: operation-id]");
  (await import("./conductor-recovery.ts")).assertConductorContinuation(operation, cwd);
  if (cmd === "recovery-run" && args.length === 1 && args[0] === continuationId) {
    await authorizeConductorOperation(operation, continuationPeer);
    if (realPath(operation.sourceRoot) !== realPath(resolve(import.meta.dir, "../.."))) fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: source-root]");
    recoveryRunnerContinuation = true; commandAccess = "conductor";
  } else if (process.env.AGENTHUB_RECOVERY_CONTINUATION === continuationId) {
    await authorizeConductorLaunch(operation, continuationPeer, cwd, resolve(import.meta.dir, "../.."), cmd, args); recoveryLauncher = true; recoveryLauncherCurrent = () => assertConductorOperationLocal(operation, continuationPeer);
  } else fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: continuation-id]");
}
const conductorPeer = !liveTest && caller.role === "tools" && (recoveryRunnerContinuation || ["restart", "upgrade", "recovery"].includes(cmd) && commandAccess === "conductor") ? caller.peer : undefined;
// Agent-authored content keeps its peer. Operational starts/holds may borrow console authority for live verification.
const guidanceProbeDelegationRefused = liveTest && caller.role === "tools" && cmd === "guidance"
  && args[0] === "probe" && ["register", "start", "show", "receipts", "cancel"].includes(args[1] ?? "");
const delegationRefused = liveTest && caller.role === "tools" && commandAccess !== "allowed"
  && (liveTestRefusal(cmd, args) || guidanceProbeDelegationRefused);
const delegatedPeer = liveTest && caller.role === "tools" && commandAccess !== "allowed" && !delegationRefused ? caller.peer : undefined;
const identity = delegatedPeer || recoveryLauncher ? { role: "console" as const } : caller;
operationalAuditReady=identity.role==="tools" && commandAccess==="conductor" && conductorOperation(cmd,args)!==undefined;
function audit(outcome: "run" | "refused" | "invalid"): void {
  if (caller.role === "console" || (cmd === "instruction-hook" && !hasHookAuditProject(selected))) return;
  if(outcome==="refused" && operationalAuditReady){if(operationalRefusalRecorded)return;operationalRefusalRecorded=true;}
  try { recordCliAudit(stateDir, caller.role === "tools" ? caller.peer : "unknown", commandLabel, outcome, cmd === "answer" && args.includes("--instructed")); }
  catch {
    if (delegatedPeer) fail("live-test delegation audit unavailable; nothing was executed");
    warn("CLI audit could not be recorded: outbox unavailable or full");
  }
}
if (identity.role === "invalid") { audit("invalid"); fail(`${identity.reason}; use ahub console or a terminal with no agent markers`); }
if (liveTest && caller.role === "tools" && commandAccess === "conductor" && (cmd === "restart" || cmd === "upgrade")) {
  audit("refused");
  fail("conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: caller-authority]");
}
if (delegationRefused && cmd === "answer" && args.includes("--instructed")) { audit("refused"); fail(`${LIVE_TEST_PERSON_REFUSAL}; the person can answer with ahub console`); }
if (delegationRefused) { audit("refused"); fail(LIVE_TEST_PERSON_REFUSAL); }
const restartRoute = isCompiledCli && cmd === "restart"
  ? (await import("./upgrade-coordinator.ts")).compiledRestartRoute(cwd, identity.role, liveTest, args, conductorPeer) : undefined;
if (restartRoute && restartRoute !== "delegate" && restartRoute !== "prove") {
  audit("refused");
  fail(`ahub restart refused. ${restartRoute}`, true);
}
if (identity.role === "tools" && commandAccess === "console") { audit("refused"); fail(peerCommandRefusal(identity.peer, commandLabel, process.env, peerPreviewAlternative(cmd, args))); }
// Recovery keeps its authoritative delegation audit in the operation receipt, independent of an old source drain.
// With no daemon manifest, local bootstrap commands have no consumer to negotiate with; use the compatible outcome.
const recoveryAudit = ["upgrade", "restart", "recovery", "recovery-run"].includes(cmd);
const noAuditConsumer = !existsSync(join(stateDir, "status.json")) && !existsSync(join(stateDir, "hub.pid"));
let delegatedAuditHub: ControlClient | undefined;
let delegatedConnectionTaken = false;
let releaseAuditInstance: (() => void) | undefined;
if (delegatedPeer && !recoveryAudit && !noAuditConsumer) {
  let published = false;
  try {
    const auditId = await recordDelegatedCliAudit(stateDir, delegatedPeer, commandLabel, async () => {
      // The validated invocation already has operational console authority; a tools hello would add a roster gate.
      delegatedAuditHub = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
      return delegatedAuditHub.instanceId ? delegatedAuditHub.features : [];
    });
    published = true;
    releaseAuditInstance = ControlClient.pinInstance(stateDir, delegatedAuditHub!.instanceId!);
    assertDelegatedAuditConsumer();
    const retained = await delegatedAuditHub!.request({ t: "cli_audit_ack", auditId }, 3000);
    if (retained.ok !== true || retained.auditId !== auditId || retained.instanceId !== delegatedAuditHub!.instanceId) {
      throw new Error("live-test audit retention was not confirmed; nothing was executed; inspect the hub or upgrade it before retrying");
    }
  } catch (error) {
    releaseAuditInstance?.(); delegatedAuditHub?.close();
    if (published) {
      try { recordCliAudit(stateDir, delegatedPeer, commandLabel, "refused"); }
      catch { fail("live-test delegation audit unavailable; nothing was executed"); }
    }
    fail((error as Error).message);
  }
} else if ((identity.role === "tools" || delegatedPeer) && !operationalAuditReady && restartRoute !== "delegate") audit("run");
function assertDelegatedAuditConsumer(): void {
  if (delegatedAuditHub && ((!delegatedConnectionTaken && !delegatedAuditHub.isOpen) || readControl(stateDir)?.instanceId !== delegatedAuditHub.instanceId)) {
    throw new Error("delegated audit consumer changed; refusing further actions; inspect the result before retrying");
  }
}
// Forward only to ahub's own continuation commands, never to native agent argv or an environment flag.
const liveTestArgs = liveTest ? ["--live-test"] : [];
const invokedFrom = process.cwd(); // relative paths a person types (a bench suite) are theirs, not the project's
try { process.chdir(cwd); } catch { fail(`project directory is unavailable: ${cwd}`); }
/** One-shot output flags do not alter the fetched JSON document. */
function outputOptions(source: readonly string[] = args) {
  const flags = source.filter(arg => arg.startsWith("--color="));
  if (flags.length > 1 || source.includes("--color")) fail(`usage: ahub ${cmd} [--color=auto|always|never] [--json] [--full]`);
  const color = resolveColor(flags[0]?.slice("--color=".length), streamEnv(!!process.stdout.isTTY), "ahub");
  if (color instanceof Error) fail(`usage: ahub ${cmd} [--color=auto|always|never] [--json] [--full]`);
  return { color: color === true, json: source.includes("--json"), full: source.includes("--full"), verbose: source.includes("--verbose"),
    columns: outputWidth({ isTTY: !!process.stdout.isTTY, columns: process.stdout.columns, COLUMNS: process.env.COLUMNS }) };
}
/**
 * #814 T2: split `--json`, `--full` and `--color=` from a command that also takes free text. A value flag's value is never a
 * presentation flag (`task cancel --reason --json` records the reason `--json`), and with `edges` only a leading or trailing run
 * counts, so a reason that mentions `--json` in the middle of a sentence keeps its words. A reason that ENDS in a bare
 * presentation flag loses it: the documented cost of accepting the flag after the reason.
 */
function splitPresentation(argv: readonly string[], opts: { valueFlags?: readonly string[]; edges?: boolean } = {}): { operands: string[]; flags: string[] } {
  const isFlag = (arg: string) => arg === "--json" || arg === "--full" || arg === "--ascii" || arg.startsWith("--color=");
  const operands: string[] = [], flags: string[] = [], value = new Set(opts.valueFlags ?? []);
  let lead = true;
  const middle: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (value.has(arg)) { (opts.edges ? middle : operands).push(arg); if (i + 1 < argv.length) (opts.edges ? middle : operands).push(argv[++i]!); lead = false; continue; }
    if (!isFlag(arg)) { (opts.edges ? middle : operands).push(arg); lead = false; continue; }
    if (!opts.edges || lead) flags.push(arg); else middle.push(arg);
  }
  if (!opts.edges) return { operands, flags };
  // a trailing run of presentation flags moves out of the middle; anything earlier stays operand text
  let end = middle.length;
  const trailing: string[] = [];
  while (end > 0 && isFlag(middle[end - 1]!) && !value.has(middle[end - 2] ?? "")) trailing.unshift(middle[--end]!);
  return { operands: middle.slice(0, end), flags: [...flags, ...trailing] };
}
/** Remove only presentation flags from read-only command positional arguments. */
function outputArguments(): string[] {
  return args.filter(arg => arg !== "--json" && arg !== "--full" && arg !== "--ascii" && !arg.startsWith("--color="));
}
/** `sdlc` operands: the read subcommands that print for a person (#814) drop `--json`, `--full` and `--color=`; every other subcommand keeps its argv exactly. */
/** The daemon answers a missing task id with a JSON string (`"no task #N"`), a found task with an object: the sentence for a missing one, otherwise undefined. */
function missingTaskText(text: string): string | undefined {
  try { const value: unknown = JSON.parse(text); return typeof value === "string" && /^no task #\d+$/.test(value) ? value : undefined; } catch { return undefined; }
}
/** A hub tool answers JSON text. Text that does not parse is printed as it came: a renderer never sees it, so it cannot read as an empty report. */
function showToolText(render: (data: any, columns?: number, now?: number, ascii?: boolean) => Span[][], text: string, present: ReturnType<typeof outputOptions>): void {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return console.log(text); }
  if (present.json) return console.log(text);
  printOutput(render(data, present.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), present.color);
}
const SDLC_READ = ["status", "explain", "queue", "release", "metrics", "costs", "authorize-release", "audit", "configure", "survey", "check", "sync"];
function sdlcOperands(): string[] { return SDLC_READ.includes(args[0] ?? "") ? outputArguments() : args; }
function printOutput(lines: Span[][], color: boolean): void {
  for (const line of lines) console.log(paint(line, color));
}
const unattendedEnv = process.env.AGENTHUB_UNATTENDED === "1";
const lifecycle = { inspectProject, startProject, stopProject };
const connect = async (timeoutMs = 3000) => {
  assertDelegatedAuditConsumer();
  if (delegatedAuditHub && !delegatedConnectionTaken) { delegatedConnectionTaken = true; return delegatedAuditHub; }
  return ControlClient.connect(stateDir, identity.role === "tools" ? { role: "tools", peer: identity.peer, projectRoot: cwd,
      ...(process.env.CLAUDECODE === "1" && process.env.CLAUDE_CODE_SESSION_ID ? { claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID } : {}) }
    : { role: "console", projectRoot: cwd, ...(delegatedAuditHub ? { instanceId: delegatedAuditHub.instanceId } : {}) }, timeoutMs);
};

const connectLaunch = () => retryLaunchConnect(connect, () => warn("hub busy: retrying"));
/** #1798 T3: one attempt with the caller's normal identity: no retry, no retry message, and never the delegated audit connection (it is neither taken nor closed). */
const connectOnce = (timeoutMs: number) => {
  assertDelegatedAuditConsumer();
  return ControlClient.connect(stateDir, identity.role === "tools" ? { role: "tools", peer: identity.peer, projectRoot: cwd,
      ...(process.env.CLAUDECODE === "1" && process.env.CLAUDE_CODE_SESSION_ID ? { claudeSessionId: process.env.CLAUDE_CODE_SESSION_ID } : {}) }
    : { role: "console", projectRoot: cwd, ...(delegatedAuditHub ? { instanceId: delegatedAuditHub.instanceId } : {}) }, timeoutMs);
};

/** #1627 A: what init does for the hub-owned jcode home, read-only. */
function initJcodeHome() {
  const config = loadConfig(cwd);
  return planJcodeHomeInit({ cwd, stateDir, bundle: join(import.meta.dir, "..", "..", "plugins", "agent-hub", "server.js"), hubHome: hubHome(), config, env: process.env, installed: !!Bun.which(config.jcode_cmd[0] ?? "jcode") });
}
function registeredProject(): Project {
  const registry = new Registry();
  try { return registry.register(cwd, stateDir); }
  finally { registry.close(); }
}

/** #247: this project's registration for its research records; writing needs `research.enabled` in its config. */
function researchProject(writes = true): Project {
  const project = matchingProject() ?? fail("this project has no hub registration; run ahub up here once first");
  if (writes && !loadConfig(cwd).research.enabled) fail('research records are off for this project; set "research": { "enabled": true } in .agenthub/config.json first');
  return project;
}

/** The registration of exactly this root and state directory, the only one kill and reset act on; never registers. */
function matchingProject(): Project | undefined {
  const registry = new Registry();
  try { return registry.list().find((p) => p.root === cwd && p.stateDir === stateDir); }
  finally { registry.close(); }
}
const hubManifest = () => !!readControl(stateDir) || existsSync(join(stateDir, "hub.pid"));
/** A reset is never part of an upgrade or recovery: this project's or a legacy machine hold refuses it, whatever
 *  AGENTHUB_RECOVERY_OPERATION says (assertLifecycleAvailable lets that operation's own processes through). */
function resetLockFree(): void {
  const owner = recoveryLock(undefined, cwd);
  if (owner) throw new Error(`${activeOperation(owner)}; nothing was changed`);
}
/** A manifest whose daemon is alive or uncertain, by inspectProject's rule; a crashed daemon's leftovers do not count. */
function liveManifest(): boolean {
  const control = readControl(stateDir);
  if (control && processLiveness(control.pid, control.pidSignature) !== "gone") return true;
  // A signed manifest is this release's daemon, which writes no hub.pid: one beside it is an older run's leftover.
  if (control?.pidSignature) return false;
  let text: string;
  // Only daemons up to 0.12.20 wrote hub.pid (#226): an unsigned legacy record.
  try { text = readFileSync(join(stateDir, "hub.pid"), "utf8").trim(); } catch { return false; }
  if (/^\d+$/.test(text)) return processLiveness(Number(text)) !== "gone";
  // Empty or garbled: beside a dead daemon's status it is that daemon's leftover too; alone it proves nothing.
  return !control;
}

async function healthy(): Promise<boolean> {
  let hub: ControlClient | undefined;
  try { hub = await connect(); const reply = await hub.request({ t: "status" }, 3000); return reply.status?.cwd === cwd; }
  catch { return false; }
  finally { hub?.close(); }
}

function exec(bin: string, argv: string[], tool?: "claude" | "codex" | "kimi", executionCwd = cwd): never {
  const env = tool ? nativeLaunchEnv(selectedInstance ?? tool, childEnv(), declaredInstances) : childEnv();
  const res = spawnSync(bin, argv, { cwd: executionCwd, stdio: "inherit", env: { ...env, AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd } });
  if (res.error) fail(`cannot run ${bin}: ${res.error.message}`);
  process.exit(res.status ?? 1);
}

/** `replace` (the jcode TUI only, #1778 T6a): the wrapper becomes the agent when the runtime can, see replaceProcess. */
function execWithEnv(bin: string, argv: string[], extra: NodeJS.ProcessEnv, peer: string, executionCwd = cwd, replace = false): never {
  const env: NodeJS.ProcessEnv = { ...nativeLaunchEnv(peer, extra, declaredInstances), AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd };
  delete env.AGENTHUB_RECOVERY_OPERATION;
  delete env.AGENTHUB_UNATTENDED;
  if (replace) replaceProcess(bin, argv, env, executionCwd, fail);
  const res = spawnSync(bin, argv, { cwd: executionCwd, stdio: "inherit", env });
  if (res.error) fail(`cannot run ${bin}: ${res.error.message}`);
  process.exit(res.status ?? 1);
}

/** `mode` is absent when no flag chose one: the caller takes the configured start mode (#269). `--headless` is `--mode headless`. */
const piFlags = () => parsePiFlags(args, fail);

async function projectRows() {
  const registry = new Registry();
  try { return await Promise.all(registry.list().map(async (project) => ({ ...project, ...await inspectProject(project) }))); }
  finally { registry.close(); }
}

async function printProjects(options: ReturnType<typeof outputOptions>) {
  const projects = await projectRows();
  if (options.json) return console.log(JSON.stringify(projects, null, 2));
  printOutput(renderProjects(projects, options.columns, Date.now()), options.color);
}

/** Full command line of a live process, undefined once it is gone. */
function processCommandLine(pid: number): string | undefined {
  const res = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  if (res.status !== 0) return undefined;
  return res.stdout.trim() || undefined;
}

/**
 * A bare PID is never enough to kill on: it must belong to this project's hub daemon.
 * The daemon argv is `<bun> .../cli/main.ts --project <root> daemon [--unattended]`, built by
 * startProject from the registry row. ps joins argv with spaces and drops quoting, so the
 * token after `--project` must equal the root exactly: a substring check would let an orphan
 * rooted at /tmp/foo match a healthy hub launched with --project /tmp/foo2, and a root whose
 * path contains a space simply can never be verified this way and is refused (issue #56).
 */
function hubDaemonCommand(pid: number, root: string): string | undefined {
  const command = processCommandLine(pid);
  if (!command) return undefined;
  const tokens = command.split(/\s+/);
  const project = tokens.indexOf("--project");
  if (project < 1 || tokens[project + 1] !== root || tokens[project + 2] !== "daemon") return undefined;
  return command;
}

/** Live PID candidates for a registration whose project root is gone: the claim, the manifest, the legacy pid file. */
function orphanPids(project: Project): number[] {
  // #226: a recorded pid counts only while its signature (when one was recorded) still names its process.
  const candidates = new Set<number>();
  if (typeof project.pid === "number" && processLiveness(project.pid, project.pidSignature) === "live") candidates.add(project.pid);
  const control = readControl(project.stateDir);
  if (control && Number.isSafeInteger(control.pid) && processLiveness(control.pid, control.pidSignature) === "live") candidates.add(control.pid!);
  try {
    const pid = Number(readFileSync(join(project.stateDir, "hub.pid"), "utf8").trim());
    if (Number.isSafeInteger(pid) && pid > 0) candidates.add(pid);
  } catch { /* no legacy pid file */ }
  return [...candidates].filter((pid) => processLiveness(pid) === "live");
}

const processGone = (pid: number): boolean => !processCommandLine(pid);

async function killOrphan(pid: number, root: string, diagnostic: (text: string) => void = text => console.log(text)): Promise<boolean> {
  if (!hubDaemonCommand(pid, root)) {
    diagnostic(`    pid ${pid}: command line is not this project's hub daemon; refusing to kill`);
    return false;
  }
  try { process.kill(pid, "SIGTERM"); } catch { return true; } // exited meanwhile
  const graceful = Date.now() + 3_000;
  while (Date.now() < graceful && !processGone(pid)) await Bun.sleep(100);
  if (processGone(pid)) { diagnostic(`    pid ${pid}: stopped with SIGTERM`); return true; }
  // The PID may have been reused since SIGTERM; verify identity again before escalating.
  if (!hubDaemonCommand(pid, root)) {
    diagnostic(`    pid ${pid}: identity changed after SIGTERM; refusing SIGKILL`);
    return false;
  }
  try { process.kill(pid, "SIGKILL"); } catch { return true; }
  const hard = Date.now() + 2_000;
  while (Date.now() < hard && !processGone(pid)) await Bun.sleep(100);
  if (!processGone(pid)) {
    diagnostic(`    pid ${pid}: still alive after SIGKILL`);
    return false;
  }
  diagnostic(`    pid ${pid}: killed with SIGKILL`);
  return true;
}

async function orphanDoctor(kill: boolean, options: ReturnType<typeof outputOptions>, readProcesses = true): Promise<void> {
  // #2245: reading the pids runs `ps`, and a preview starts no process, so an agent shell's `--orphans` lists the registrations and discloses
  // that it did not probe them rather than claiming no live process. `--kill` is the conductor's and always probes.
  const orphans = registeredProjects().filter(project => !existsSync(project.root))
    .map(project => readProcesses ? { project, pids: orphanPids(project) } : { project, pids: undefined });
  if (options.json) console.log(JSON.stringify(orphans.map(({ project, pids }) => pids === undefined ? { project, pids: null, pidsRead: false } : { project, pids }), null, 2));
  else printOutput(renderOrphans(orphans, options.columns, Date.now(), kill), options.color);
  let failed = 0;
  const diagnostic = (text: string) => options.json
    ? warn(text)
    : printOutput(wrap(text, options.columns ?? Infinity).map(text => [{ text }]), options.color);
  if (kill) for (const { project, pids } of orphans) for (const pid of pids ?? []) if (!(await killOrphan(pid, project.root, diagnostic))) failed++;
  if (failed) fail(`${failed} orphaned hub process(es) could not be stopped`);
}

/** Startup refusals remain single-line and bounded even for malformed local declarations. */
function startupDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : "invalid startup configuration";
  return message.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 512) || "invalid startup configuration";
}

/** A stderr warning that does not end the command (standard v1, Messages). */
function warn(message: string, next?: string): void { warnLine(message, next); }
/** The hub check after `ahub up` asked for its agents: the per-agent outcomes of that start, a bounded wait, then the printed block (text mode only). */
async function upHubCheck(agents: readonly string[], waitS: number, json: boolean): Promise<unknown> {
  const results = takeStartResults();
  if (!results.length) return undefined;
  const check = await waitForHubCheck(hubCheckRequester(connect), results, waitS);
  if (!json) for (const line of check ? renderHubCheck(check, agents) : renderHubCheckUnavailable()) console.log(terminalText(line));
  return check ?? null;
}
/** `ahub up --json`: exactly one JSON document, read once when no agent was started. */
async function upJsonDocument(check: unknown): Promise<void> {
  let value = check;
  if (value === undefined) value = await waitForHubCheck(hubCheckRequester(connect), [], 0);
  if (args.includes("--json")) console.log(JSON.stringify({ hubCheck: value ?? HUB_CHECK_UNAVAILABLE }, null, 2));
}

/**
 * CLI output standard v1, Messages: `ahub: <what failed>: <why>` on stderr; with a terminal on stderr it leads with the fail marker, and a piped line
 * keeps the plain `ahub: ` form so a script or agent matching it still works. `next` is a complete, copyable command printed on a second line (ASCII
 * `->` when the locale is not UTF-8); a caller passes it only where the fix is known, and a daemon refusal is passed through without one.
 * A usage error exits 2, any other failure 1; a usage error is one whose text starts with `usage:` (the form every call site already uses) or names an unknown command.
 */
function fail(message: string, refusalAudited=false, authorityRefused?:boolean, next?: string, notice = ""): never {
  if(operationalAuditReady && authorityRefused!==false){if(refusalAudited)operationalRefusalRecorded=true;if(!operationalRefusalRecorded)audit("refused");}
  if (jsonBlockers) console.error(errorLines(`blocker: ${terminalText(message)}`, undefined, false, false).join("\n") + notice);
  else console.error(errorLines(message, next, !!process.stderr.isTTY, asciiMarkers(process.env, process.argv.includes("--ascii"))).join("\n") + notice);
  process.exit(failureExitCode(message));
}
function operationalIncomplete(result: {complete?:boolean;incompleteReason?:unknown;truncated?:boolean}, history: "log"|"event"): void {
  if(result.complete===false)warn(`operational output is incomplete: ${typeof result.incompleteReason==="string"?terminalText(result.incompleteReason).replace(/[\r\n]+/g," ").slice(0,200):"public privacy or history coverage unavailable"}`);
  else if(result.truncated)warn(`operational ${history} history is truncated`);
}

/** #2248: the hub tools behind `ahub sdlc record`, `release-assign`, `train` and `plan-review`. From `ahub sdlc` they go to the daemon as one person-step message, so the configured conductor can run them on the person's instruction. Never as the bare tool call, which keeps every planner's own rules. */
const SDLC_STEP_TOOLS = new Set(["hub_sdlc_record", "hub_release_assign", "hub_release_configure", "hub_release_cut", "hub_plan_review"]);

/**
 * #2279: what a step prints when it did not report success. The daemon's own sentence comes first, then one plain sentence that names the record
 * the form writes (`personStepForm`) and no command: the read that shows it depends on the project the caller selected and on what that caller may
 * run, and a printed command that drops either one sends the reader to another task or into a refusal. `upgrade` is a tools caller on a hub
 * without the step op, `lost` a reply that never arrived, `refused` every other failure.
 */
function stepFailed(op: string, error: string, how: "refused" | "upgrade" | "lost", person: boolean): never {
  const form = personStepForm(op), record = form === "release" ? "the release train" : form === "task" ? "the task" : "the task's lifecycle receipt and history";
  if (how === "upgrade")
    // refusal:by-design human-authority: only the person can upgrade the hub or run the step from their own terminal.
    fail(`${error}; ask the person to upgrade the hub or to run this step in their own terminal`);
  // #2279 review: the step has no replay key and `plan-review` writes before it reports, so a lost reply is not a refusal: read first, retry only if absent.
  if (how === "lost")
    // refusal:by-design operator-knowledge: the read depends on the selected project and on the caller's own command access.
    fail(`${error}; the step may already be recorded: read ${record} before any retry and retry only if the step is absent${person ? "" : ", or ask the person if you cannot read it"}`);
  // refusal:by-design operator-knowledge: the read depends on the selected project and on the caller's own command access.
  fail(`${error}; see where ${record} stands before any retry`, false, undefined, undefined, selector ? projectNotice(invokedFrom, cwd) : "");
}

async function taskOp(op: string, a: Record<string, unknown>, throwOnError = false, connection?: ControlClient, timeoutMs?: number): Promise<string> {
  const hub = connection ?? await connect();
  try {
    if (cmd === "sdlc" && SDLC_STEP_TOOLS.has(op)) {
      const request = personStepRequest(op, a, hub.features, identity.role === "console");
      // #2279: without `sdlc_person_steps` the only wire left is the bare task op, which the hub authorizes as the task owner and never as a person
      // step. Only the console person keeps it; a tools caller is refused before anything is sent, because that write would run with its own authority.
      // A hub that implements `step` yet announces nothing (0.66.0) lands here too, so a conductor keeps its grant only on a hub that announces the op.
      if (!request) stepFailed(op, "this hub does not announce the SDLC step op, and the older form would run with your own authority instead of the person's", "upgrade", false);
      const reply = await hub.request(request, timeoutMs);
      if (!reply.ok) {
        if (throwOnError) throw new Error(reply.error);
        // #2279 review: `ControlClient` reports a timeout or a lost connection as a failed reply and the step carries no replay key, so that outcome is
        // unknown rather than refused: the daemon may have written the receipt (or, for `plan-review`, the review) before the reply was lost.
        const lost = String(reply.error);
        stepFailed(op, lost, stepReplyLost(lost) ? "lost" : "refused", identity.role === "console");
      }
      return String(reply.text);
    }
    if (op === "hub_task_cancel" && !hub.features.includes("task_cancel")) fail("this daemon does not support task cancellation; upgrade it first");
    if ((op === "study_evidence" || op === "study_check" || op === "claim_verdict" && a.synthesis !== undefined) && !hub.features.includes("research_synthesis"))
      fail("running hub lacks research_synthesis; upgrade and restart the hub before requesting synthesis evidence or recording a manifest-bound verdict");
    const res = await hub.request({ t: "task", op, args: a }, timeoutMs ?? (op === "github_import" ? 60_000 : 30_000));
    if (!res.ok) {
      if (throwOnError) throw new Error(res.error);
      if(res.refusalAudited===true)operationalRefusalRecorded=true;
      if(operationalAuditReady ? res.authorityRefused!==false : res.authorityRefused===true)audit("refused"); // a domain error is not a refusal (#1547)
      // #711: an agent shell refused something only the person may do is told why it counts as an agent. The refusal and the authority stay as they were.
      const cause = agentShellCause(identity, String(res.error));
      const notice = selector ? projectNotice(invokedFrom, cwd) : "";
      if (cause) {
        console.error(errorLines(`${res.error}\n${cause}`, undefined, !!process.stderr.isTTY, asciiMarkers(process.env, process.argv.includes("--ascii"))).join("\n") + notice);
        process.exit(1);
      }
      fail(res.error, res.refusalAudited === true, res.authorityRefused, undefined, notice);
    }
    return res.text;
  } finally { if (!connection) hub.close(); }
}

/** Reads hub.db's turn records; `none` when the hub never kept one (snapshots off, no git work tree, an older hub). */
function turnRecords<T>(read: (turns: Turns) => T, none: T): T {
  const db = join(stateDir, "hub.db");
  if (!existsSync(db)) return none;
  let turns: Turns | undefined;
  try {
    turns = new Turns(db, true);
    return read(turns);
  } catch (error) {
    if (/no such table/.test((error as Error).message)) return none;
    throw error;
  } finally {
    turns?.close();
  }
}

/** `--flag value` pairs pulled out of an argument list; the rest keeps its order. */
function takeFlags(argv: string[], single: string[], repeated: string[]) {
  const one: Record<string, string> = {};
  const many: Record<string, string[]> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (single.includes(a)) one[a] = argv[++i] ?? refuseMissingFlagValue(fail, a);
    else if (repeated.includes(a)) (many[a] ??= []).push(argv[++i] ?? refuseMissingFlagValue(fail, a));
    else rest.push(a);
  }
  return { one, many, rest };
}

async function hold(t: "pause" | "resume"): Promise<void> {
  if (!args[0]) fail(`usage: hub ${t} <peer>`);
  const hub = await connect();
  const res = await hub.request({ t, peer: args[0] });
  hub.close();
  if (!res.ok) fail(res.error);
  console.log(`${args[0]} is ${res.state}`);
}

function recoveryDisplay() {
  // A terminal gives its own width; a pipe gives COLUMNS when set, else 80 (#814: a person reads a pipe too).
  const width = process.stdout.columns ?? outputWidth({ isTTY: false, COLUMNS: process.env.COLUMNS }) ?? 80;
  return readRecoveryPresentationFlags(args, { ...streamEnv(!!process.stdout.isTTY), columns: width });
}
const humanRecovery = (json: boolean) => !json && !!process.stdin.isTTY && !!process.stdout.isTTY;
const printRecovery = (lines: readonly string[]) => { for (const line of lines) console.log(line); };
function recoveryFormatting(entry: string, presentation: RecoveryPresentationOptions): string[] {
  // ponytail: old retained coordinators have no presentation parser; capability metadata can replace this display-only module-presence check.
  return existsSync(join(dirname(entry), "upgrade-presentation-flags.ts"))
    ? [`--color=${presentation.color ? "always" : "never"}`, ...(presentation.verbose ? ["--verbose"] : [])] : [];
}
function printRecoveryStatus(op: RecoveryOperation, message: string, presentation: RecoveryPresentationOptions): void {
  printRecovery(wrap(message, presentation.columns));
  printRecovery(wrap(`ahub recovery status ${op.id}`, presentation.columns));
  if (presentation.verbose) {
    printRecovery(wrap("Retained bun coordinator (main.js), wrapped command:", presentation.columns));
    printRecovery(wrap(recoveryCommand(op, "status"), presentation.columns));
  }
}
async function recoveryEndInspection(op: RecoveryOperation): Promise<Record<string, Inspection | undefined>> {
  const driver = makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer);
  return Object.fromEntries(await Promise.all(op.plan.projects.map(async planned => [planned.project.id, await driver.inspect(planned.project).catch(() => undefined)] as const)));
}

function spawnRecovery(operation: RecoveryOperation, quiet = false, presentation?: RecoveryPresentationOptions): void {
  const runnerArgs = [...liveTestArgs, "recovery-run", operation.id];
  const retained = operation.plan.sourceExecutable ? preserveSource(operation.plan) : undefined;
  if (retained && retained !== operation.sourceRoot) fail("compiled coordinator does not match the planned path; inspect ahub recovery status");
  if (!retained && isCompiledCli) fail("this recovery operation needs the npm package coordinator; run ahub recovery resume with the matching npm CLI");
  const [command, ...argv] = retained ? [retained, ...runnerArgs] : selfCommand(runnerArgs, join(operation.sourceRoot, "src/cli/main.js"));
  const child = spawn(command!, argv, {
    cwd, detached: true, stdio: "ignore", env: { ...process.env, AGENTHUB_RECOVERY_OPERATION: operation.id, ...(conductorPeer ? { AGENTHUB_PEER_ID: conductorPeer, AGENTHUB_RECOVERY_CONDUCTOR: conductorPeer } : {}) },
  });
  child.on("error", () => warn("runner launch failed", recoveryCommand(operation, "resume")));
  child.unref();
  // Count the scheduling decision once, whether it came from the plan screen or --yes.
  if (operation.plan.kind === "restart" && !liveTest && !delegatedPeer) recordPersonOpAudit(stateDir, "restart", conductorPeer ? "conductor" : "user");
  // #215: the operation's own coordinator, which has every recovery command; the global ahub may be older mid-upgrade.
  if (!quiet) {
    if (presentation) {
      printRecovery(wrap(`Recovery operation ${operation.id} scheduled.`, presentation.columns));
      printRecovery(wrap(`ahub recovery status ${operation.id}`, presentation.columns));
      if (presentation.verbose) printRecovery(wrap(recoveryCommand(operation, "status"), presentation.columns));
    } else console.log(`Recovery operation ${operation.id} scheduled.\n${recoveryCommand(operation, "status")}`);
  }
}

/** #272: a terminal session for the interactive screens. One line reader for the whole session, in the terminal's own
 *  line mode, so Ctrl+C stays a signal: from then on every question answers null and the screens leave. The terminal
 *  is not read again after it (a parent that died on the same Ctrl+C may have handed it back to the shell), and no
 *  runner is ever stopped by it. */
async function onTerminal(screens: (io: ScreenIO) => Promise<void>, presentation?: RecoveryPresentationOptions): Promise<void> {
  const rl = lineReader({ input: process.stdin, terminal: false });
  const lines: string[] = [], waiters: ((line: string | null) => void)[] = [];
  let ended = false, interrupted = false;
  rl.on("line", (line) => { const next = waiters.shift(); if (next) next(line.trim()); else lines.push(line.trim()); });
  rl.on("close", () => { ended = true; for (const waiter of waiters.splice(0)) waiter(null); });
  const onInterrupt = () => { interrupted = true; for (const waiter of waiters.splice(0)) waiter(null); };
  process.on("SIGINT", onInterrupt);
  try {
    await screens({
      ...(presentation ? { presentation: { ...presentation, get columns() { return process.stdout.columns ?? presentation.columns; } } } : {}),
      ask: (question) => {
        if (interrupted) return Promise.resolve(null);
        process.stdout.write(question);
        const typed = lines.shift();
        return typed !== undefined ? Promise.resolve(typed) : ended ? Promise.resolve(null) : new Promise((resolve) => waiters.push(resolve));
      },
      out: (line) => console.log(line),
      run: (argv) => new Promise((resolve) => {
        // The command owns the terminal while it runs; a reader whose input already ended has nothing to pause.
        if (!ended) rl.pause();
        const done = (code: number) => { if (!ended) rl.resume(); resolve(code); };
        const formatting = presentation && argv[1] === "recovery" && !isCompiledCli ? recoveryFormatting(argv[0]!, presentation) : [];
        // A capable screen child updates the receipt; its parent owns the human view after the action.
        // Older coordinators keep their existing terminal contract and receive no unsupported JSON flag.
        const quiet = formatting.length > 0;
        const [command, ...words] = isCompiledCli ? [argv[0]!, ...argv.slice(1)]
          : selfCommand([...liveTestArgs, ...argv.slice(1), ...formatting, ...(quiet ? ["--json"] : [])], argv[0]!);
        const child = spawn(command!, words, {
          cwd, stdio: quiet ? ["inherit", "ignore", "inherit"] : "inherit",
        });
        child.on("error", () => done(1));
        child.on("close", (code) => done(code ?? 1));
      }),
      sleep: (ms) => Bun.sleep(ms),
      interrupted: () => interrupted,
      // Scripted input (a pipe) is answers typed ahead for the next question; only a terminal's line is a key press.
      typed: () => !ended && lines.splice(0).length > 0,
    });
  } finally { process.off("SIGINT", onInterrupt); rl.close(); }
}

function upgradeHost(kind: "restart" | "upgrade", version: string, recreate = false): UpgradeHost {
  const scope = cwd;
  return {
    plan: () => makeUpgradePlan(kind, version, scope, undefined, undefined, recreate),
    apply: async (plan, interrupted) => {
      assertLifecycleAvailable(cwd);
      const current = await makeUpgradePlan(kind, plan.version, scope, undefined, undefined, recreate);
      if (current.fingerprint !== plan.fingerprint) throw new Error("the plan changed during review; review it again");
      // The check above takes seconds: a Ctrl+C in that time is still a no.
      if (interrupted()) throw new Error("interrupted; nothing was started");
      const operation = createOperation(plan, preserveSource(plan), undefined, delegatedPeer ? { peer: delegatedPeer, command: kind } : undefined);
      spawnRecovery(operation, true);
      return operation;
    },
    lock: (projectRoot = cwd) => recoveryLock(undefined, projectRoot),
    read: (id) => readOperation<RecoveryOperation>(id),
    runner: recoveryRunner,
    live: (op) => liveProjects(op, makeRecoveryDriver(undefined, delegatedPeer, undefined, conductorPeer).inspect),
    endInspection: recoveryEndInspection,
    afterCompleted: (op) => globalUpdateLines(op.plan.version),
    endPeer: (planned, peer) => endPlannedPeer(planned, peer),
    reattachTerminals: (planned, terminals) => reattachPlannedTerminals(planned, terminals),
    runnerStoppable: (id) => signedRunner(id) !== undefined,
    stopRunner: (id) => stopSignedRunner(id),
    entry: currentRuntimeRoot(join(import.meta.dir, "main.js")),
    version: VERSION,
  };
}

/**
 * #718 (#1179): the step for the global CLI and the shared Claude plugin, when either is older than the daemon `target` installs. The plugin version comes from the same `claude plugin list`
 * probe `ahub doctor` reads (10 s, no shell); a missing `claude`, a failure or an unreadable list is an unknown plugin, which is never a claim. The CLI is this process, or, when an older CLI handed the
 * upgrade to this release's own coordinator (`AGENTHUB_UPGRADE_HANDOVER=1`), the older one that started it. Advice only: nothing here can fail an upgrade.
 */
function globalUpdateLines(target: string): string[] {
  return globalUpdateAdvice({ target, cli: VERSION, handedOver: process.env.AGENTHUB_UPGRADE_HANDOVER === "1", packageRoot: join(import.meta.dir, "..", ".."),
    probe: () => spawnSync(DOCTOR_PLUGIN_PROBE.command, [...DOCTOR_PLUGIN_PROBE.argv], { encoding: "utf8", timeout: 10_000 }) });
}

/**
 * #1540: `ahub upgrade` for a project whose hub is stopped (this one, or every registered one with `--all-stopped`): the runtime selection is rewritten and nothing else is started or recorded.
 * True when it handled the command. A single project whose hub is running, or that is not registered, is left to the ordinary recovery plan.
 */
async function stoppedUpgrade(to: string, all: boolean, display: ReturnType<typeof recoveryDisplay>, yes: boolean, dry: boolean): Promise<boolean> {
  let plan: Awaited<ReturnType<typeof planStoppedRetargets>>;
  try { plan = await planStoppedRetargets(to, all ? "all" : { root: cwd }); } catch (error) { return fail((error as Error).message); }
  // One project whose hub is not positively stopped (or missing) keeps the ordinary plan, with its own blockers; "unknown" is never read as stopped.
  if (!all && !plan.rows.some((row) => row.inspected === "stopped" || row.inspected === "missing")) return false;
  if (display.json) {
    if (!yes || dry) console.log(JSON.stringify(plan, null, 2));
    for (const blocker of plan.blockers) console.error(`ahub: blocker: ${blocker}`);
  } else printRecovery(renderStoppedPlan(plan, VERSION, display.options, yes && !dry));
  if (dry) return true;
  if (plan.blockers.length) fail("plan has blockers; no runtime was changed");
  const retargets = plan.rows.filter((row) => row.outcome === "retarget");
  // Nothing to retarget is still an outcome: a JSON consumer of an idempotent `--yes` run gets the same results document the apply path prints, with no results.
  if (!retargets.length) { if (display.json && yes) console.log(JSON.stringify({ version: plan.version, results: [] }, null, 2)); return true; }
  // The runtime selection decides which code runs a project next: that is the person's choice, as the plan of a running hub is for a conductor only with its source-issued proof.
  if (conductorPeer || delegatedPeer) fail("retargeting a stopped project's runtime is the person's: run it in ahub console or a terminal; no runtime was changed");
  if (!yes) {
    if (!process.stdin.isTTY) fail("review --dry-run and use --yes in non-interactive sessions");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!/^(y|yes)$/i.test((await rl.question(`Retarget ${retargets.length} stopped project${retargets.length === 1 ? "" : "s"} without starting ${retargets.length === 1 ? "its hub" : "their hubs"}? [y/N] `)).trim())) return true;
    } finally { rl.close(); }
    const current = await planStoppedRetargets(to, all ? "all" : { root: cwd });
    if (current.fingerprint !== plan.fingerprint) fail("plan changed during review; run the command again");
  }
  const results = await applyStoppedRetargets(plan);
  const failed = results.filter((result) => result.outcome === "failed");
  if (display.json) console.log(JSON.stringify({ version: plan.version, results }, null, 2));
  else {
    printRecovery(renderStoppedResults(results, display.options));
    if (!failed.length) printRecovery(globalUpdateLines(plan.version));
  }
  if (failed.length) fail(`${failed.length} of ${results.length} planned retarget${results.length === 1 ? "" : "s"} failed (${failed.map((result) => result.id).join(", ")}); the others stay retargeted`);
  return true;
}

async function upgrade(kind: "restart" | "upgrade"): Promise<void> {
  if (isCompiledCli) {
    if (kind === "restart" && liveTest) fail("compiled restart does not support live-test delegation; run ahub restart with the npm CLI");
    const { delegateUpgrade, packageRestart } = await import("./upgrade-coordinator.ts");
    if (conductorPeer) {
      const { handOverCompiled } = await import("./recovery-handover.ts");
      process.exit(await handOverCompiled(cwd, stateDir, conductorPeer, kind, invokedFrom, restartRoute));
    }
    if (kind === "upgrade" || (caller.role === "console" && packageRestart(cwd)) || (restartRoute === "delegate" && commandAccess === "allowed")) {
      try { process.exit(await delegateUpgrade(process.execPath, process.argv.slice(2), invokedFrom)); }
      catch (error) {
        const { shellQuote } = await import("../primitives.ts");
        const { one, rest } = takeFlags(args, ["--to"], []);
        const all = kind === "upgrade" && rest.includes("--all-stopped");
        if (all && selector !== undefined) fail("--all-stopped and --project are conflicting selectors: --all-stopped covers every registered stopped project");
        const scope = all ? "upgrade --all-stopped" : `--project ${shellQuote(cwd)} ${kind}`;
        const target = kind === "upgrade" && one["--to"] !== undefined ? ` --to ${exactVersion(one["--to"])}` : "";
        const recreate = kind === "upgrade" && rest.includes("--recreate") ? " --recreate" : "";
        const preview = `bun x --package @staix/agent-hub@${VERSION} ahub ${scope}${target}${recreate} --dry-run`;
        fail(`${(error as Error).message}. On Suite installations, only the CLI is updated by asuite update ahub. See ahub help ${kind} for options. Preview the ${kind} with the npm CLI: ${preview}`);
      }
    }
  }
  const display = recoveryDisplay();
  const { one, rest } = takeFlags(display.args, ["--to"], []);
  if (rest.some((a) => !["--dry-run", "--yes", ...(kind === "upgrade" ? ["--all-stopped", "--recreate"] : [])].includes(a)) || (kind === "restart" && one["--to"])) fail("usage: ahub upgrade [--project <path|id> | --all-stopped] [--to <version>] [--recreate] [--dry-run] [--yes] | ahub restart [--dry-run] [--yes]");
  const yes = rest.includes("--yes"), dry = rest.includes("--dry-run") || (display.json && !yes);
  const allStopped = rest.includes("--all-stopped"), recreate = rest.includes("--recreate");
  if (allStopped && selector !== undefined) fail("--all-stopped and --project are conflicting selectors: --all-stopped covers every registered stopped project");
  // #272: on a terminal, with neither flag, the plan is reviewed, applied and followed in one session.
  const interactive = !dry && !yes && humanRecovery(display.json);
  let to = one["--to"];
  if (kind === "upgrade" && !to) {
    if (yes || (!dry && !interactive)) fail("upgrade requires --to <exact-version>");
    to = await latestRelease();
    console.error(`ahub: the latest release is ${to}`);
  }
  // Before the value reaches a package spec or the registry: a range such as 0.13 would resolve to whatever matches.
  if (to !== undefined) { try { exactVersion(to); } catch (error) { fail((error as Error).message); } }
  // An older CLI must not coordinate a newer target (docs/operations.md): the target's own coordinator takes over.
  if (conductorPeer && kind === "upgrade" && newerVersion(to!, VERSION))
    process.exit(await (await import("./recovery-handover.ts")).handOverNewer(cwd, stateDir, conductorPeer, to!, args));
  if (kind === "upgrade" && newerVersion(to!, VERSION) && process.env.AGENTHUB_UPGRADE_HANDOVER !== "1") {
    const argv = ["x", "--package", `@staix/agent-hub@${to}`, "ahub", ...(allStopped ? [] : ["--project", cwd]), ...liveTestArgs, "upgrade", "--to", to!, ...rest, ...display.flags, ...(dry && !rest.includes("--dry-run") ? ["--dry-run"] : [])];
    console.error(`ahub: ${to} is newer than this CLI (${VERSION}), so its own coordinator runs the upgrade: bun ${argv.join(" ")}`);
    if (interactive) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { if (!/^(|y|yes)$/i.test((await rl.question("Continue? [Y/n] ")).trim())) return; } finally { rl.close(); }
    }
    // The coordinator owns the terminal from here. This process only waits, and a Ctrl+C meant for that session must not
    // end it first and hand the terminal back to the shell under it.
    process.on("SIGINT", () => {});
    const code = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, argv, { cwd, stdio: "inherit", env: { ...process.env, AGENTHUB_UPGRADE_HANDOVER: "1" } });
      child.on("error", (error) => { warn(`cannot run bun x: ${error.message}`); resolve(1); });
      child.on("close", (status) => resolve(status ?? 1));
    });
    process.exit(code);
  }
  if (kind === "upgrade" && await stoppedUpgrade(to!, allStopped, display, yes, dry)) return;
  if (kind === "upgrade") warn("Kimi now defaults to its own TUI (pull-only) in projects without peers.kimi.start_mode; to keep ACP, run the next command", "ahub settings set peers.kimi.start_mode headless");
  if (interactive) return onTerminal((io) => planScreen(upgradeHost(kind, to ?? VERSION, recreate), io), display.options);
  const plan = await makeUpgradePlan(kind, to ?? VERSION, cwd, undefined, conductorPeer, recreate);
  if (conductorPeer) {
    (await import("./conductor-recovery.ts")).assertConductorProject(plan, cwd);
    await preflightConductorRecovery(plan, conductorPeer);
  }
  const jsonApply = display.json && yes && !dry;
  // #814: a person reading a pipe or a dry run gets the plan screen's rows, with every blocker, reconnect-only session and
  // fresh start in them. `--json` keeps the document and the stderr lines (#206) exactly as they were.
  if (display.json) {
    if (!jsonApply) console.log(JSON.stringify(plan, null, 2));
    for (const p of plan.projects) for (const peer of p.reconnectOnly ?? []) warn(`${p.project.id}: ${peer} is reconnect-only (unmanaged session): its plugin reattaches to the new hub; no terminal is closed or relaunched`);
    for (const p of plan.projects) for (const peer of p.freshStart ?? []) warn(`${p.project.id}: ${peer} restarts as a new session: its thread has no rollout and the hub recorded no turn on it, so nothing is lost`);
  } else printRecovery(renderUpgradePlan(plan, VERSION, display.options, yes && !dry));
  const blockers = [...plan.blockers, ...plan.projects.flatMap((p) => p.blockers.map((b) => `${p.project.id}: ${b}`))];
  if (display.json) for (const blocker of blockers) console.error(`ahub: blocker: ${blocker}`);
  if (dry) return;
  if (blockers.length) { if (jsonApply) console.log(JSON.stringify(plan, null, 2)); fail(conductorPeer ? "conductor recovery cannot prove this plan; no runtime was changed; the person runs it in ahub console or a terminal" : "plan has blockers; no runtime was changed"); }
  assertLifecycleAvailable(cwd);
  if (!yes) {
    if (!process.stdin.isTTY) fail("review --dry-run and use --yes in non-interactive sessions");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!/^(y|yes)$/i.test((await rl.question("Apply this project list and restore its sessions? [y/N] ")).trim())) return;
    } finally { rl.close(); }
  }
  const current = await makeUpgradePlan(kind, plan.version, cwd, undefined, conductorPeer, recreate);
  if (current.fingerprint !== plan.fingerprint) fail("plan changed during review; run the command again");
  const routingDefaults = conductorPeer ? await preflightConductorRecovery(plan, conductorPeer) : undefined;
  const sourceRoot = preserveSource(plan);
  let operation: RecoveryOperation;
  if (conductorPeer) {
    const id = randomUUID();
    const pending: RecoveryOperation = { schema: 3, id, plan, sourceRoot, createdAt: Date.now(), updatedAt: Date.now(), phase: "pending", step: "stage", ...(routingDefaults ? { conductorRoutingDefaults: routingDefaults } : {}), projects: plan.projects.map(row => ({ id: row.project.id, phase: "pending", terminals: {} })) };
    const target = await makeRecoveryDriver().stage(pending);
    pending.targetRoot = target.root; pending.targetDigest = target.digest; pending.targetFeatures = target.targetFeatures;
    await issueConductorOperation(pending, conductorPeer);
    operation = createOperation(plan, sourceRoot, undefined, { peer: conductorPeer, command: kind }, id);
    operation.targetRoot = target.root; operation.targetDigest = target.digest; operation.targetFeatures = target.targetFeatures; operation.conductorRoutingDefaults = routingDefaults;
    writeOperation(id, operation);
  } else operation = createOperation(plan, sourceRoot, undefined, delegatedPeer ? { peer: delegatedPeer, command: kind } : undefined);
  if (display.json) { spawnRecovery(operation, true); console.log(JSON.stringify(publicOperation(operation), null, 2)); }
  else {
    spawnRecovery(operation, false, humanRecovery(false) ? display.options : undefined);
    // #718: the upgrade is only scheduled here, but the step is already known: the CLI and the plugin are compared with the daemon this upgrade installs. Never in --json, which stays the raw document.
    if (kind === "upgrade") printRecovery(globalUpdateLines(plan.version));
  }
  if (kind === "upgrade" && yes && !process.stdout.isTTY) {
    const ended = await awaitOperationEnd(operation, { read: (id) => readOperation<RecoveryOperation>(id), runner: (id) => recoveryRunner(id), now: Date.now, sleep: Bun.sleep });
    if (ended.phase === "completed") { if (!display.json) console.log(`${kind} to ${plan.version} completed`); return; }
    fail(ended.phase === "blocked" || ended.phase === "cancelled"
      ? `${kind} operation ${operation.id} is ${ended.phase}${ended.error ? `: ${ended.error.split("; next actions: ")[0]}` : ""}; ${nextActionsText(ended)}`
      : `operation ${operation.id} did not finish (its runner stopped, or is still working after the wait limit); ${recoveryCommand(operation, "status")}`);
  }
}

/** Strict person command: recorded identity only, no session or terminal overrides. */
function parseRecoveryReattach(argv: readonly string[]): { id: string; peer: TerminalPeer } | undefined {
  if (argv.length !== 3 || argv[0] !== "reattach" || !operationIdPattern.test(argv[1]!) || !/^[a-z][a-z0-9-]{0,31}$/.test(argv[2]!)) return undefined;
  const builtin = definitionOf(argv[2]!);
  if (builtin && builtin.session.launchRecord !== true) return undefined;
  // Extra peers are resolved against the operation's canonical project by the recovery core, never by suffix.
  return { id: argv[1]!, peer: argv[2] as TerminalPeer };
}

/** #248: `ahub bench run` arguments, checked before anything runs (#933: also before the conductor's admission writes its audit row). */
function benchRunArgs(rest: string[]) {
  const { one, many, rest: positional } = takeFlags(rest, ["--arm", "--repeat", "--tasks", "--memory"], ["--addon"]);
  if (one["--memory"] !== undefined && !(MEMORY_MODES as readonly string[]).includes(one["--memory"])) fail(`--memory takes ${MEMORY_MODES.join(", ")}`);
  // #248: `--addon ripwire=off` declares the arm's add-on state; the run refuses peers that do not match it.
  const addons: Partial<Record<AddonName, "on" | "off">> = {};
  for (const spec of many["--addon"] ?? []) {
    const [name, state] = spec.split("=");
    if (!name || !isAddon(name) || (state !== "on" && state !== "off") || addons[name]) fail(`--addon takes <name>=on|off once per add-on, name one of ${ADDONS.join(", ")}`);
    addons[name] = state;
  }
  const suite = positional[0];
  const repeat = one["--repeat"] === undefined ? 1 : Number(one["--repeat"]);
  if (!suite || positional.length !== 1 || !one["--arm"]?.trim() || !Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    fail("usage: ahub bench run <suite.json> --arm <label> [--repeat 1..100] [--tasks a,b] [--addon <name>=on|off]... [--memory off|claude-mem|native|both]");
  }
  return { one, addons, suite, repeat };
}
/** Another project is `ahub --project <dir> research`; anything unknown is refused rather than ignored. */
function researchArgs(): void {
  const sub = args[0], flags = new Set(["--all", "--json", "--since", "--format", "--dataset"]), valued = new Set(["--since", "--format", "--dataset"]);
  for (let i = sub === "export" || sub === "backfill" || sub === "addons" ? 1 : 0; i < args.length; i++) {
    if (!flags.has(args[i]!)) fail(`ahub research: unknown argument ${args[i]} (another project: ahub --project <dir> research)`);
    if (valued.has(args[i]!)) i++;
  }
  if (args.includes("--dataset") && (sub !== "export" || args.includes("--format"))) fail("ahub research: --dataset belongs to export and replaces --format (usage: ahub research export --dataset <dir> [--since] [--all])");
  const at = args.indexOf("--dataset");
  if (at >= 0 && (args[at + 1] === undefined || args[at + 1]!.startsWith("--"))) fail("ahub research: --dataset takes a directory");
}
const SOURCE_USAGE = "usage: ahub source add <path|url> [--json] [--color=auto|always|never] | list [--json] [--color=auto|always|never]";
/** #933: a local conductor form's argument check, run before the `admit` handshake so a usage error leaves no admitted row. */
const LOCAL_OPERATION_ARGS: Record<string, () => void> = {
  "bench run": () => { benchRunArgs(args.filter(arg => arg !== "--json").slice(1)); },
  "research backfill": researchArgs,
  "source add": () => { const operands = args.filter(arg => arg !== "--json" && arg !== "--full" && !arg.startsWith("--color=")); if (operands[0] !== "add" || operands.length !== 2 || !operands[1]) fail(SOURCE_USAGE); },
};

const contract = (file: string, kind: "contract" | "manifest" = "contract"): unknown => {
  // One descriptor decides everything: opened non-blocking and without following a final symlink (a FIFO would otherwise block the open), checked to be a regular file with fstat, and
  // read for at most the cap plus one byte, so a file that grows or is replaced after the check, or a device that reports size zero, cannot exhaust memory or hang this process.
  const cap = 64 * 1024;
  let text: string;
  try {
    const fd = openSync(resolve(invokedFrom, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return fail(`the ${kind} file is not a regular file`);
      const bytes = Buffer.alloc(cap + 1); let got = 0;
      while (got < bytes.length) { const n = readSync(fd, bytes, got, bytes.length - got, null); if (!n) break; got += n; }
      if (got > cap) return fail(`the ${kind} file is over 64 KiB`);
      text = bytes.subarray(0, got).toString("utf8");
    } finally { closeSync(fd); }
  }
  catch { return fail(`cannot read the ${kind} file`); }
  try { return JSON.parse(text); } catch { return fail(`the ${kind} file is not valid JSON`); }
};

// Outside the command bodies: test/lifecycle-starting-1232.test.ts runs the `up` body as a plain function, where import.meta does not parse.
const consoleInstalled = () => installedVersions(join(import.meta.dir, "..", ".."));
/** `ahub goal new` options: those that take a value, and all it knows. The words they leave are the title. */
const GOAL_NEW_VALUE_FLAGS = ["--milestone", "--depends"], GOAL_NEW_FLAGS = [...GOAL_NEW_VALUE_FLAGS, "--shared", "--json"];
/** `ahub doctor` exits 1 on a failed row; `ahub setup` runs the same function and keeps its own exit behavior. */
let doctorSetsExit = true;
function setDoctorExit(enabled: boolean): void { doctorSetsExit = enabled; }
function setJsonBlockers(enabled: boolean): void { jsonBlockers = enabled; }
function printSdlcReceipt(title: string, ...lines: string[]): void {
  const display = outputOptions([]);
  printOutput(renderSdlcReceipt({ title, lines }, display.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), display.color);
}

const cliDir = import.meta.dir;

export function createCommandContext() {
  return {
    startModeOf,
    selectedInstance,
    runClaudeLaunch,
    resolveInstanceExecutionCwd,
    requirePeerInstances,
    requireActiveInstance,
    registerTerminalLaunch,
    recoveryLock,
    recordTerminalLaunch,
    recordClaudeLaunch,
    readInstanceRoleConfig,
    readControl,
    qwenSessionId,
    processSignature,
    prepareTerminalLaunch,
    nativeSelection,
    nativeLaunchEnv,
    launcherPreview,
    execWithEnv,
    effectiveInstanceRoles,
    connectLaunch,
    connectOnce,
    configureKimiMcp,
    configureJcodeMcp,
    cleanupStaleClaudeSettings,
    cleanupClaudeSettings,
    claudeObservationHooks,
    childEnv,
    buildLaunch,
    buildKimiTuiLaunch,
    assertLifecycleAvailable,
    GOAL_NEW_FLAGS,
    GOAL_NEW_VALUE_FLAGS,
    SDLC_READ,
    SOURCE_USAGE,
    args,
    asksHelp,
    assertDelegatedAuditConsumer,
    audit,
    benchRunArgs,
    caller,
    cliDir,
    commandLabel,
    conductorPeer,
    connect,
    consoleInstalled,
    continuationId,
    continuationPeer,
    contract,
    cwd,
    delegatedPeer,
    dispatchCommand,
    doctorSetsExit,
    exec,
    fail,
    healthy,
    hold,
    hubManifest,
    humanRecovery,
    identity,
    initJcodeHome,
    inspectDoctorRouting,
    invokedFrom,
    lifecycle,
    liveManifest,
    liveTest,
    localDeclarations,
    matchingProject,
    missingTaskText,
    onTerminal,
    operationalIncomplete,
    orphanDoctor,
    outputArguments,
    outputOptions,
    parseRecoveryReattach,
    peerDefinition,
    printOutput,
    printProjects,
    printRecovery,
    printRecoveryStatus,
    projectCatalog,
    projectConfig,
    readMemorySetup,
    recoveryDisplay,
    recoveryEndInspection,
    recoveryFormatting,
    recoveryLauncherCurrent,
    registeredProject,
    requireNamedPeerFeature,
    researchArgs,
    researchProject,
    resetLockFree,
    sdlcOperands,
    selector,
    setDoctorExit,
    setJsonBlockers,
    showToolText,
    since,
    spawnRecovery,
    splitPresentation,
    startupDiagnostic,
    stateDir,
    takeFlags,
    taskOp,
    turnRecords,
    unattendedEnv,
    upHubCheck,
    upJsonDocument,
    upgrade,
    upgradeHost,
    warn,
  };
}

async function dispatchCommand(name: string, receiptOutput?: SdlcReceiptOutput): Promise<void> {
  const load = commandLoader(name, Object.values(LIGHT_NATIVE_CLI_ENTRIES))
    ?? (isBuiltinAdapterKind(name) ? commandLoader(name, (await import("../adapters/registry.ts")).BUILTIN_CLI_ENTRIES) : undefined);
  if (!load) fail(`unknown command "${name}"; run ahub help`);
  await (await load()).run(createCommandContext(), receiptOutput);
}


/**
 * One bounded read of agent-mem's setup state for a tool: `amem setup <tool> --json` with no mode flag is a preview and writes nothing. No shell, a 10 s timeout, a 256 KiB output cap,
 * and the answer is parsed as JSON here and judged by `nativeMemoryCaptureRow`; anything that does not parse, exits non-zero or times out is "unavailable", never a guess.
 * ponytail: runs the `amem` found on PATH (the hub pins @staix/agent-mem exactly, but the person's own `amem` may be another version); the upgrade is to call `planSetup` from the pinned
 * library in-process once it is exported from its public entry.
 */
function readMemorySetup(tool: string): MemorySetupReading {
  const found = spawnSync("amem", ["setup", tool, "--json"], { encoding: "utf8", timeout: 10_000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  if (found.error) return { kind: "unavailable", reason: (found.error as NodeJS.ErrnoException).code === "ENOENT" ? "`amem` is not on PATH" : "`amem setup` could not be run" };
  if (found.status !== 0 || typeof found.stdout !== "string") return { kind: "unavailable", reason: found.status === null ? "`amem setup` timed out" : `\`amem setup ${tool}\` refused or failed` };
  try { return { kind: "read", plan: JSON.parse(found.stdout) }; } catch { return { kind: "unavailable", reason: "`amem setup --json` did not print JSON" }; }
}

function sanitizeRoutingParseError(file: "routing.toml" | "routing.local.toml", error: unknown): string {
  const raw = ((error as Error)?.message || "invalid TOML").split("\n")[0]!.trim();
  const cleaned = raw
    .replace(/^(TOML Parse error: Strings must be quoted): ".*"$/, "$1")
    .replace(/^(TOML Parse error: Cannot redefine (?:key|table)) '.*'$/, "$1")
    .replace(/^Invalid regular expression: \/.*\/[a-z]*: /, "Invalid regular expression: ");
  return cleaned.startsWith(`${file}:`) ? `.agenthub/${cleaned}`
    : cleaned.startsWith(`.agenthub/${file}:`) ? cleaned
    : `.agenthub/${file}: ${cleaned}`;
}

function inspectDoctorRouting(cwd: string): { routing?: Routing; errors: string[] } {
  const errors: string[] = [];
  let baseText: string | undefined;
  try {
    baseText = readFileSync(join(cwd, ".agenthub", "routing.toml"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") baseText = routingText(cwd);
    else errors.push(sanitizeRoutingParseError("routing.toml", error));
  }
  let baseRouting: Routing | undefined;
  if (baseText !== undefined) {
    try {
      baseRouting = parseRouting(baseText);
    } catch (error) {
      errors.push(sanitizeRoutingParseError("routing.toml", error));
    }
  }
  let overlayText: string | undefined;
  try {
    overlayText = readFileSync(join(cwd, ".agenthub", OVERLAY_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      errors.push(sanitizeRoutingParseError("routing.local.toml", error));
    }
  }
  let overlay: RoutingOverlay | undefined;
  if (overlayText !== undefined) {
    try {
      overlay = parseOverlay(overlayText);
    } catch (error) {
      errors.push(sanitizeRoutingParseError("routing.local.toml", error));
    }
  }
  if (errors.length || !baseText) return { errors };
  if (overlay === undefined) return { routing: baseRouting, errors };
  try {
    return { routing: parseRouting(baseText, overlay), errors };
  } catch (error) {
    errors.push(sanitizeRoutingParseError("routing.local.toml", error));
    return { errors };
  }
}

const runSdlcCommand = () => dispatchCommand("sdlc", printSdlcReceipt);

async function runConductorCommand(): Promise<void> {
  if (recoveryRunnerContinuation) return dispatchCommand(cmd);
  const operation=conductorOperation(cmd,args);
  if(operation) {
    if (conductorPeer && (cmd === "restart" || cmd === "upgrade" || cmd === "recovery"))
      (await import("./recovery-handover.ts")).assertRecoveryOrigin(cwd, invokedFrom);
    const unavailable=`conductor authorization unavailable; nothing was executed; ${OPERATIONAL_PERSON_GUIDANCE}`;
    // #2245: when the apply form has a preview the same caller may run, the refusal names it, so the agent is not left to guess.
    const preview=peerPreviewAlternative(cmd,args);
    const descriptor=readControl(stateDir);
    // Offline resume proves the source-issued local continuation inside the command; no console connection is borrowed.
    if (conductorPeer && cmd === "recovery" && (!descriptor?.pid || !descriptor.pidSignature || processLiveness(descriptor.pid, descriptor.pidSignature) !== "live")) return dispatchCommand("recovery");
    if(!descriptor?.instanceId || !descriptor.projectId || !descriptor.pid || !descriptor.pidSignature || processLiveness(descriptor.pid,descriptor.pidSignature)!=="live")fail(unavailable,false,undefined,preview);
    let hub:ControlClient;
    try {hub=await connect(3000);} catch {fail(unavailable,false,undefined,preview);}
    let release:(()=>void)|undefined;
    try {
      let result:any;
      // #933: a form that runs in this process is admitted and audited once here (`admit`), after its arguments pass; any other form's own request admits it.
      if(conductorLocalOperation(operation))LOCAL_OPERATION_ARGS[operation]?.();
      try {result=await hub.request({t:"conductor_operational",op:conductorLocalOperation(operation)?"admit":"authorize",command:operation},3000);} catch {fail(unavailable,false,undefined,preview);}
      if (result.ok !== true) {
        const { shellQuote } = await import("../primitives.ts");
        // The role check runs before a create request can be screened. Never echo its free text or source task.
        const next = result.authorityScope === "conductor" && (operation === "task handoff" || operation === "task handoff sync")
          ? `cd ${shellQuote(cwd)} && ahub task handoff ${operation === "task handoff sync" ? "--sync" : "--list"}` : preview;
        fail(result.authorityRefused===true || result.authorityRefused===false?String(result.error??unavailable):unavailable,result.refusalAudited===true,result.authorityRefused,next);
      }
      if(!hub.instanceId)fail(unavailable,false,undefined,preview);
      // Recovery replaces its source instance. Its own per-project proofs fence every later connection.
      if (!conductorPeer || !["restart", "upgrade", "recovery"].includes(cmd)) release=ControlClient.pinInstance(stateDir,hub.instanceId);
      await dispatchCommand(cmd);
    } finally {release?.();hub.close();}
    return;
  }
  let op: string;
  let input: Record<string, unknown>;
  if (cmd === "task" && args[0] === "review-decide") return dispatchCommand("task");
  if (cmd === "answer") return dispatchCommand("answer"); // The daemon checks instructed answer authority.
  if (cmd === "sdlc") return runSdlcCommand(); // SDLC operational subcommands are role-checked by the daemon.
  if (cmd === "task") {
    op = args[0] === "assign" ? "hub_task_assign" : "hub_task_escalate";
    const { one, rest: positional } = takeFlags(args.slice(1), args[0] === "assign" ? ["--role"] : [], []);
    const role = one["--role"] ?? "owner";
    if (!positional[0] || positional.length !== (args[0] === "assign" ? 2 : 1) || !["owner", "reviewer", "planner"].includes(role)) fail("usage: ahub task assign <id> <peer> [--role owner|reviewer|planner] | escalate <id>");
    if (role === "planner") fail("only the person may name a task planner");
    input = { id: Number(positional[0]), ...(args[0] === "assign" ? { peer: positional[1], ...(role === "reviewer" ? { role } : {}) } : {}) };
  } else if (cmd === "pause" || cmd === "resume") {
    if (args.length !== 1) fail(`usage: ahub ${cmd} <peer>`);
    op = cmd === "pause" ? "hub_peer_hold" : "hub_peer_release";
    input = { peer: args[0] };
  } else {
    // Native TUIs return a human launch command through the daemon; an agent shell never executes it.
    // refusal:by-design human-authority: a pull session is the person's own terminal program, so no command an agent runs can start it.
    if (configuredPull) fail(`${cmd} is a pull-only TUI: a person starts it in their own terminal with ahub ${cmd}`);
    if (configuredCommand) {
      const selection = parseConfiguredAcpArguments(cmd, args, projectCatalog, declaredInstances, peerConfig.declaredExternalInstances);
      if (selection.preview) return runConfiguredAcpEntry({ kind: cmd, raw: args, catalog: projectCatalog, instances: declaredInstances, declaredExternalInstances: peerConfig.declaredExternalInstances, projectRoot: cwd, connect, print: text => console.log(text) });
      if (selection.sessionId) fail("conductor starts accept no session override; a person starts a configured ACP session");
      const hub = await connect();
      try {
        const external = selection.peer !== cmd && (peerConfig.declaredExternalInstances?.some(row => row.id === selection.peer && row.kind === cmd)
          || projectCatalog.externalDefinitions.some(definition => definition.kind === cmd));
        if (external) fail("external module instances require an explicit person start");
        await requireActiveConfiguredAcp(hub, cmd, selection.peer, text => warn(text));
        console.log(await taskOp("hub_peer_start", { peer: selection.peer, mode: "headless" }, false, hub, 70_000));
      } finally { hub.close(); }
      return;
    }
    const parseStart = projectCatalog.definitionOf(cmd)?.start.conductorStartArgs
      ?? (isBuiltinAdapterKind(cmd) && !Object.hasOwn(LIGHT_NATIVE_CLI_ENTRIES, cmd)
        ? (await import("../adapters/registry.ts")).definitionOf(cmd)?.start.conductorStartArgs : undefined);
    const parsed = parseStart ? parseStart(args) : args.length ? new Error(`conductor starts accept no launch overrides; use ahub ${cmd}`) : {};
    if (parsed instanceof Error) fail(parsed.message);
    op = "hub_peer_start";
    // #269: a mode may only repeat the peer's start mode, which a person sets; without one the hub takes that mode.
    input = { peer: selectedInstance ?? cmd, ...parsed };
  }
  if (selectedInstance) { const hub = await connect(); try { requirePeerInstances(hub.features); } finally { hub.close(); } }
  console.log(await taskOp(op, input));
}
const runConfiguredPull = configuredPull ? async () => {
  const { pullDeclarationOf } = await import("../adapters/configured-pull.ts");
  const declared = pullDeclarationOf(projectCatalog.definitionOf(cmd));
  if (!declared) fail(`${cmd} has no pull declaration; run ahub agents presets to see what can be added`);
  const preview = args.includes("--print-command") || args.includes("--dry-run");
  if (!preview) assertLifecycleAvailable(cwd);
  const { runConfiguredPullEntry } = await import("../adapters/configured-pull-entry.ts");
  const code = await runConfiguredPullEntry({ kind: cmd, raw: args, catalog: projectCatalog, projectRoot: cwd, stateDir, env: process.env, declared: declared!, connect: connectLaunch, warn,
    run: (command, argv, env) => { const res = spawnSync(command, argv, { cwd, stdio: "inherit", env }); if (res.error) fail(`cannot run ${command}: ${res.error.message}`); return res.status ?? 1; } });
  if (code !== 0) process.exitCode = code;
} : undefined;
const runConfigured = configuredCommand ? async () => {
  const selection = parseConfiguredAcpArguments(cmd, args, projectCatalog, declaredInstances, peerConfig.declaredExternalInstances);
  if (!selection.preview) assertLifecycleAvailable(cwd);
  await runConfiguredAcpEntry({ kind: cmd, raw: args, catalog: projectCatalog, instances: declaredInstances, declaredExternalInstances: peerConfig.declaredExternalInstances, projectRoot: cwd, connect: connectLaunch, print: text => console.log(text), operationId: process.env.AGENTHUB_RECOVERY_OPERATION });
} : undefined;
const run = identity.role === "tools" && commandAccess === "conductor" ? runConductorCommand : (cmd === "sdlc" ? runSdlcCommand : (commandLoader(cmd, []) || isBuiltinAdapterKind(cmd)) ? () => dispatchCommand(cmd) : undefined) ?? runConfiguredPull ?? runConfigured ?? (() => fail(`unknown command "${cmd}"; run ahub help`));
try {
  assertDelegatedAuditConsumer(); // Local command paths must not begin after the authenticated consumer was replaced either.
  await run();
} catch (e) {
  audit("refused");
  fail((e as Error).message);
} finally { releaseAuditInstance?.(); delegatedAuditHub?.close(); }
