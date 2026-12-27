// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { attestedClaude } from "./conductor-session.ts";
import { recoveryDenial, recoveryProof } from "../recovery-refusal.ts";
import { isWsPeer } from "../../adapters/channel-peer.ts";
import { exactVersion, recoveryTargetDigest, verifyRecoveryTarget } from "../../cli/recovery-package.ts";
import { conductorTerminals } from "../../cli/conductor-recovery.ts";
import { launcherOf } from "../../cli/terminal-recovery.ts";
import { planFingerprint, registeredProjects } from "../../cli/upgrade.ts";
import { sbplString } from "../../local/deny.ts";
import { profile, proxyEnv, sandboxAvailable } from "../../local/sandbox.ts";
import { hostShellEnvironment } from "../../local/shell-environment.ts";
import { processLiveness } from "../../pi/process-signature.ts";
import { claudeActionClasses } from "../action-enforce.ts";
import { createHostShellWrapper } from "../claude-shell-wrapper.ts";
import { readControl } from "../control-client.ts";
import { RecoveryDeferredHubError } from "../deferred-hub.ts";
import { sanitize } from "../envelope.ts";
import { hubGitArgv, hubGitEnv } from "../git.ts";
import { hostShellPath } from "../host-executable.ts";
import { NATIVE_PERMISSION_PROBE_MAX_PER_LAUNCH, buildNativePermissionProbe, validateNativePermissionRequest } from "../native-permission-request.ts";
import { permissionPayload } from "../permission-payload.ts";
import { hubHome, realPath } from "../project.ts";
import { protocolWindow } from "../protocol-window.ts";
import { proveReadOnlyShell } from "../read-only-shell-proof.ts";
import { RecoveryAuthorityError, assertConductorRecovery, authorizeConductorRecovery, issueConductorRecoveryAuthority } from "../recovery-authority.ts";
import { RecoveryDatabaseBusy, databaseBusySite, isDatabaseBusy } from "../recovery-error.ts";
import { assertRecoveryConfiguration, assertRecoveryRouting, assertRecoverySourceInputs, captureRecoveryPolicy, readRecoveryPolicyInputs, readRecoveryTargetFeatures } from "../recovery-policy.ts";
import { operationPath, readOperation, recoveryLock } from "../recovery-store.ts";
import { proveTaskShell, readTaskShellBinding } from "../task-shell-proof.ts";
import { taskShellSandboxRestrictions } from "../task-shell-sandbox.ts";
import { recoveryError, recoveryOp, recoverySessionDigest } from "./recovery-operation.ts";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RecoveryOperation, UpgradePlan } from "../../cli/upgrade.ts";
import type { HostShellWrapper } from "../claude-shell-wrapper.ts";
import type { Sock } from "../daemon.ts";
import type { ConductorRecoveryBinding } from "../recovery-authority.ts";
import type { ImplementerFailureEntry } from "./scope.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

function currentImplementerFailure(scope: DaemonScope, c: Sock["data"], launch = scope.currentImplementerTools(c)): ImplementerFailureEntry | undefined {
  const owner = c.toolsOwner?.owner, entry = owner && scope.implementerFailures.get(owner);
  return launch && entry && entry.launchId === launch.launchId && entry.generation === launch.generation && entry.signal === launch.signal && !entry.signal.aborted ? entry : undefined;
}

async function automaticImplementerShell(scope: DaemonScope, c: Sock["data"], tool: string, original: Record<string, unknown>, current: () => boolean, failure?: { entry: ImplementerFailureEntry; attempt: number }): Promise<{ command: string; timeout: number; description: string } | undefined> {
  const peer = c.peer, launch = scope.currentImplementerTools(c), root = peer && scope.ownerWriteRoot(peer), policy = scope.config;
  if (!peer || !launch || !root || launch.task === undefined || tool !== "Bash" || scope.permissionMode(peer) !== "ask-when-needed") return;
  if (Object.keys(original).some(key => !["command", "description", "timeout"].includes(key)) || typeof original.command !== "string"
    || original.description !== undefined && (typeof original.description !== "string" || original.description.length > 2000)
    || original.timeout !== undefined && (!Number.isSafeInteger(original.timeout) || Number(original.timeout) < 1 || Number(original.timeout) > 600_000)) return;
  const input = Object.freeze({ ...original }), serialized = JSON.stringify(input);
  if (serialized.length > 8000 || !scope.tasks.publicMetadataText(serialized)) return;
  const path = hostShellPath(scope.opts.cwd, root);
  if (!path) return;
  const taskId = launch.task, extra = Object.freeze({ ...proxyEnv(scope.sandboxNetwork), AGENTHUB_PEER_ID: peer, PATH: path });
  const env = hostShellEnvironment(extra), environment = JSON.stringify(env);
  const policyState = () => JSON.stringify([scope.config.local.deny, scope.config.local.read_allow, scope.config.data?.readonly, scope.config.protect_instruction_files]);
  const policyFingerprint = policyState();
  const authority = () => {
    const task = scope.board.get(taskId);
    return current() && scope.config === policy && policyState() === policyFingerprint && scope.permissionMode(peer) === "ask-when-needed" && !scope.contextPii(peer)
      && !!task && task.owner === peer && ["in_progress", "changes_requested"].includes(task.state) && !scope.tasks.isPii(task)
      && claudeActionClasses(scope.actionBudgets, tool, input, root).length === 0 && hostShellPath(scope.opts.cwd, root) === path && JSON.stringify(hostShellEnvironment(extra)) === environment;
  };
  if (!authority()) return;
  const binding = readTaskShellBinding(root, env, authority, scope.opts.cwd, scope.shellDefaultBranch);
  if (!binding) return;
  const shellOptions = { root, projectRoot: scope.opts.cwd, deny: scope.config.local.deny, readOnly: scope.config.data?.readonly, env: extra };
  const taskOptions = { ...shellOptions, env, binding, protectInstructions: scope.config.protect_instruction_files, repository: scope.shellProjectRepository, publicText: (text: string) => scope.tasks.publicMetadataText(text) };
  const readProof = proveReadOnlyShell(input, shellOptions, authority), taskProof = readProof ? undefined : proveTaskShell(input.command, taskOptions, authority);
  const confined = !!readProof || taskProof?.requiresSandbox === true;
  if (confined && !sandboxAvailable()) return;
  // The planner's fallback binds only on a task-gate request; read-only requests use an already recorded task branch.
  if (scope.board.get(taskId)?.refs.branch === undefined && !taskProof) return;
  if (!readProof && !taskProof || !scope.tasks.bindShellBranch(peer, taskId, { ...binding, worktree: root }, authority)) return;
  const fingerprint = (readProof ?? taskProof)!.fingerprint;
  const currentSandbox = () => {
    if (!confined) return undefined;
    const state = realPath(scope.opts.stateDir);
    const owner = c.toolsOwner!.owner, key = JSON.stringify([root, state, policyFingerprint]), cached = scope.implementerShellProfiles.get(owner);
    if (cached?.key === key) return cached.sandbox;
    // Cache only this synchronous proof burst: newly initialized submodules change concrete Git-directory protections.
    // ponytail: shared profile discovery is synchronous; move it to an asynchronous, deadline-bound inventory proof.
    // read_allow may include the canonical checkout. Its live control credentials remain denied independently of the worktree root.
    const restrictions = taskShellSandboxRestrictions(root, binding.branch, { projectRoot: scope.opts.cwd, env });
    if (!restrictions) return undefined;
    const sandbox = { profile: `${profile(root, scope.sandboxNetwork, scope.config.local.read_allow, scope.config.local.deny, scope.config.data?.readonly)}\n${restrictions}\n(deny file-read* file-write* (subpath ${sbplString(state)}))`, readOnlyData: !!scope.config.data?.readonly?.length };
    const entry = { key, sandbox };
    scope.implementerShellProfiles.set(owner, entry);
    queueMicrotask(() => { if (scope.implementerShellProfiles.get(owner) === entry) scope.implementerShellProfiles.delete(owner); });
    return sandbox;
  };
  let sandbox: { profile: string; readOnlyData: boolean } | undefined;
  try { sandbox = currentSandbox(); } catch { return; }
  if (confined && !sandbox) return;
  const recheck = () => {
    if (!authority() || !scope.tasks.bindShellBranch(peer, taskId, { ...binding, worktree: root }, authority)) return false;
    const observed = readTaskShellBinding(root, env, authority, scope.opts.cwd, scope.shellDefaultBranch);
    if (!observed || observed.branch !== binding.branch || observed.defaultBranch !== binding.defaultBranch) return false;
    const proof = readProof ? proveReadOnlyShell(input, shellOptions, authority) : proveTaskShell(input.command, taskOptions, authority);
    let observedSandbox: typeof sandbox;
    try { observedSandbox = currentSandbox(); } catch { return false; }
    return proof?.fingerprint === fingerprint && observedSandbox?.profile === sandbox?.profile && observedSandbox?.readOnlyData === sandbox?.readOnlyData && authority();
  };
  // A fixed capability on the channel request prevents an older plugin from ignoring updatedInput and running the original command.
  let wrapper: HostShellWrapper;
  try { wrapper = await (scope.implementerShellStart ??= createHostShellWrapper().catch(error => { scope.implementerShellStart = undefined; throw error; })); }
  catch { return; } // An unavailable host capability supplies no allow; the ordinary person path remains available.
  if (!recheck()) return;
  const proof = (readProof ?? taskProof)!, git = proof.program === "git";
  const argv = readProof?.program === "git" ? hubGitArgv([...proof.argv]).slice(1) : proof.argv;
  const command = wrapper.issue({ peer, task: taskId, generation: launch.generation, root, branch: binding.branch, executable: proof.executable, argv,
    env: taskProof?.env ?? (git ? Object.fromEntries(Object.entries(hubGitEnv(env, { repositoryIsolation: true })).filter((entry): entry is [string, string] => entry[1] !== undefined)) : env),
    signal: launch.signal, timeoutMs: Number(input.timeout ?? 120_000), current: recheck, activity: () => c.toolsOwner?.owner.keepApprovalAlive?.(),
    onRefused: () => { if (failure && failure.entry.permissionAttempt === failure.attempt) failure.entry.trace.record("wrapper_refused"); }, ...(sandbox ? { sandbox } : {}) });
  if (command) scope.log(`permission auto-allowed for ${peer}: bash (host wrapper ${readProof ? "read-only shell" : "task command"})`);
  return command && { command: command.command, timeout: Math.min(600_000, Number(input.timeout ?? 120_000) + 2000), description: "Hub-owned task command" };
}

async function confirmPermissionDefault(scope: DaemonScope, peer: unknown, confirmed: unknown): Promise<Record<string, unknown>> {
  if (typeof peer === "string" && scope.readOnlyPeer(peer)) return { ok: false, error: "read-only ceiling is locked for this instance" };
  if (typeof peer !== "string" || !scope.pendingPermissionDefaults.has(peer)) return { ok: false, error: "no pending permission default for this peer" };
  const source = scope.pendingPermissionDefaults.get(peer)!;
  if (confirmed !== true) {
    scope.pendingPermissionDefaults.delete(peer);
    scope.log(`permission default ${peer}: never-ask from ${source} declined; effective ask`);
    scope.writeStatus(); return { ok: true, peer, permissionMode: scope.permissionMode(peer) };
  }
  const owner = scope.bus.peers.get(peer);
  const proxy = scope.frontendProxyState(peer, owner);
  if (proxy.present && proxy.port === undefined) return { ok: false, error: "frontend proxy state unknown" };
  if (scope.definitionOf(peer)?.permission.trackUnattended && scope.nativeUnattended(peer)) return { ok: false, error: "Codex started --unattended cannot confirm a permission default; run ahub permission codex ask after it stops, or restart without --unattended" };
  if (!scope.starting.has(peer) && proxy.port && owner?.state === "offline") return { ok: false, error: "connect the Codex TUI through the hub proxy before confirming its default" };
  if (!scope.starting.has(peer) && owner && owner.state !== "offline") {
    const result = await scope.changePermission(peer, "never-ask", true);
    if (!result.ok) return result;
  } else {
    const from = scope.permissionMode(peer);
    scope.permissionModes.set(peer, "never-ask");
    scope.event({ type: "permission_mode", peer, from, to: "never-ask" });
  }
  scope.pendingPermissionDefaults.delete(peer);
  scope.permissionModeSources.set(peer, `console confirmation of ${source}`);
  scope.log(`permission default ${peer}: never-ask from ${source} confirmed by the console`);
  scope.writeStatus(); return { ok: true, peer, permissionMode: "never-ask" };
}

function currentRecoveryPolicy(scope: DaemonScope, peer: string) {
  const inputs = readRecoveryPolicyInputs(scope.opts.cwd, scope.runningRoutingDefault);
  const candidate = recoveryProof("policy-read", () => scope.loadConfig(scope.opts.cwd, inputs.layers, inputs.routing.retired ?? [], []));
  assertRecoverySourceInputs(scope.acceptedSources.trustLayers, inputs);
  // Compare accepted declarations; config.roles also contains the settled planner projection.
  assertRecoveryConfiguration({ ...scope.config, roles: scope.policyRoles }, candidate);
  assertRecoveryRouting(scope.activeRouting(), inputs.routing);
  return captureRecoveryPolicy({ root: scope.opts.cwd, id: scope.projectId, stateDir: scope.opts.stateDir }, peer, candidate, inputs);
}

/** The receipt can revoke a launch, never authorize one. Only the daemon calls its phase restored. */
function currentTerminalOperation(bound: Readonly<ConductorRecoveryBinding>, instanceId: string, claude: boolean): void {
  const op = recoveryProof("operation-read", () => readOperation<RecoveryOperation>(bound.operationId));
  const project = Array.isArray(op?.projects) && op.projects.length === 1 ? op.projects[0] : undefined;
  if (op?.id !== bound.operationId || op.phase !== "running" || op.schema !== 3
    || !project || project.id !== bound.projectId || project.instanceId !== instanceId || project.releaseRequested
    || project.phase !== (claude ? "peers-restored" : "started")
    || op.step !== (claude ? "restore-claude:" : "restore:") + bound.projectId) throw new RecoveryAuthorityError("restore-phase");
  const initiator = Array.isArray(op.delegatedAudits) && op.delegatedAudits[0];
  if (!initiator || initiator.peer !== bound.peer || initiator.command !== bound.kind || initiator.operationId !== bound.operationId)
    throw new RecoveryAuthorityError("caller-authority");
  if (!op.plan || op.targetRoot !== bound.targetRoot || op.targetDigest !== bound.targetDigest
    || op.disposition || op.audit?.length || op.freshOverride) throw new RecoveryAuthorityError("restore-binding");
  const { fingerprint, ...body } = op.plan;
  if (fingerprint !== bound.planFingerprint || recoveryProof("plan-fingerprint", () => planFingerprint(body)) !== fingerprint)
    throw new RecoveryAuthorityError("plan-fingerprint");
}

/** A console launcher carries no conductor credential. Recheck the target's pinned grant instead. */
export function conductorTerminalRestore(scope: DaemonScope, operationId: unknown, peer: string, caller?: string) {
  const restore = scope.conductorRestore;
  if (!restore || !scope.recoveryActive() && operationId !== restore.operationId) return;
  const { proof, terminals } = restore;
  if (!proof) throw new RecoveryAuthorityError("restore-phase");
  const bound = proof.binding;
  if (caller !== undefined && caller !== bound.peer) throw new RecoveryAuthorityError("caller-authority");
  const terminal = terminals.find(row => row.peer === peer);
  const saved = scope.restored?.peers.find(row => row.id === peer);
  const definition = scope.definitionOf(peer);
  if (!terminal || !saved || saved.state === "offline" || !definition?.session.launchRecord
    || definition.session.restoreArgs && saved.launch?.mode !== "tui"
    || peer === bound.peer || terminal.sessionId !== saved[definition.session.idField ?? "sessionId"])
    throw new RecoveryAuthorityError("restore-peer");
  const actor = scope.bus.peers.get(bound.peer), generation = actor?.sessionGeneration;
  const claude = definition.transport === "claude-channel";
  const current = () => {
    if (restore.proof !== proof || scope.stopping || !scope.recoveryActive() || scope.recoveryPhase !== "restored"
      || operationId !== bound.operationId || scope.recoveryOperationId !== operationId) throw new RecoveryAuthorityError("restore-phase");
    if (scope.restored?.operationId !== operationId || scope.restored.sourceInstanceId !== bound.sourceInstanceId
      || scope.instanceId === bound.sourceInstanceId || scope.sourcePackageDigest !== bound.targetDigest
      || scope.projectId !== bound.projectId || scope.opts.cwd !== bound.projectRoot || scope.opts.stateDir !== bound.stateDir)
      throw new RecoveryAuthorityError("restore-binding");
    const definition = scope.definitionOf(bound.peer);
    if (!actor || !definition || scope.bus.peers.get(bound.peer) !== actor || actor.sessionGeneration !== generation
      || actor.state === "offline" || scope.readOnlyPeer(bound.peer) || !scope.membershipAllowed(bound.peer)
      || scope.contextPii(bound.peer)) throw new RecoveryAuthorityError("caller-authority");
    if (definition.transport === "claude-channel" || actor.acceptedSettlement === "explicit") {
      const owner = scope.claudeLaunchProof.owner(bound.peer);
      if (owner !== actor || !owner.attached) throw new RecoveryAuthorityError("caller-authority");
    }
    currentTerminalOperation(bound, scope.instanceId, claude);
    const policy = currentRecoveryPolicy(scope, bound.peer);
    if (policy.policyDigest !== bound.policyDigest) throw new RecoveryAuthorityError("policy-changed");
    if (policy.boardDigest !== bound.boardDigest) throw new RecoveryAuthorityError("board-changed");
    assertConductorRecovery(proof);
  };
  current();
  return { current, env: terminal.launch.env, args: restoreArgs(saved, "tui", terminal.sessionId) };
}

function restoreArgs(saved: NonNullable<DaemonScope["restored"]>["peers"][number], mode: "tui" | "headless", sessionId?: string): Parameters<DaemonScope["startPeer"]>[1] {
  const launch = saved.launch ?? {};
  return { mode,
    ...(typeof launch.model === "string" ? { model: launch.model } : {}), ...(typeof launch.route === "string" ? { route: launch.route } : {}),
    ...(launch.backend === "auto" || launch.backend === "dgx" || launch.backend === "mlx" ? { backend: launch.backend } : {}),
    ...(sessionId ? { sessionId } : {}), ...(typeof launch.sessionFile === "string" ? { sessionFile: launch.sessionFile } : {}),
    ...(typeof launch.providerProfile === "string" ? { providerProfile: launch.providerProfile } : {}) };
}

export function requestCancelMessage(_scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (!Number.isSafeInteger(msg.request) || msg.request < 1) return void reply({ t: "request_cancel", ok: false, error: "invalid request id" });
  const request = c.invocationRequests?.get(msg.request);
  request?.abort();
  return void reply({ t: "request_cancel", ok: true, cancelled: !!request });
}

export function permissionFailureProbeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const launch = scope.currentImplementerTools(c), entry = currentImplementerFailure(scope, c, launch);
  if (!entry || ++entry.probeCount > NATIVE_PERMISSION_PROBE_MAX_PER_LAUNCH) return void reply({ ok: false, error: "permission diagnostic unavailable" });
  // Validation input is temporary. No caller-selected stage, native id or body is retained or echoed.
  const probe = buildNativePermissionProbe(msg.request);
  if (!probe || validateNativePermissionRequest(probe.request)) return void reply({ ok: false, error: "permission diagnostic unavailable" });
  entry.permissionAttempt++;
  const recorded = entry.trace.record("invalid_permission_request");
  return void reply(recorded ? { ok: true } : { ok: false, error: "permission diagnostic unavailable" });
}

export function permissionRequestMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  const peer = c.peer, launch = scope.currentImplementerTools(c), current = scope.captureImplementerTools(c);
  if (!peer || !launch || c.role !== "tools" || typeof msg.tool !== "string" || !msg.input || typeof msg.input !== "object" || Array.isArray(msg.input)) return void reply({ ok: false, behavior: "deny", message: "permission unavailable" });
  const failure = currentImplementerFailure(scope, c, launch), attempt = failure ? ++failure.permissionAttempt : 0;
  failure?.trace.permissionObserved();
  const failureCurrent = () => !!failure && failure.permissionAttempt === attempt && currentImplementerFailure(scope, c) === failure;
  const shown = permissionPayload(msg.tool, msg.input, scope.tasks.publicMetadataText);
  const pending = new AbortController(), abortPending = () => pending.abort();
  launch.signal.addEventListener("abort", abortPending, { once: true });
  // Heartbeats keep an approval alive; they grant nothing. Admission and the final
  // answer still revalidate native root evidence, without synchronous Git on every tick.
  const heartbeat = setInterval(() => { if (scope.currentImplementerTools(c, false) === launch) c.toolsOwner?.owner.keepApprovalAlive?.(); else pending.abort(); }, Math.max(10, Math.min(1000, Math.floor(scope.config.watchdog_ms / 3)))); heartbeat.unref();
  c.toolsOwner?.owner.keepApprovalAlive?.();
  void (async () => {
    const updatedInput = msg.wrapperProtocol === 1 ? await automaticImplementerShell(scope, c, msg.tool, msg.input, () => sock.readyState === WebSocket.OPEN && current(), failure ? { entry: failure, attempt } : undefined) : undefined;
    if (updatedInput && current()) return void reply({ ok: true, behavior: "allow", wrapperProtocol: 1, updatedInput });
    if (!current()) return void reply({ ok: true, behavior: "deny", message: "permission denied" });
    const result = await scope.requestPermission({ peer, title: shown.title, tool: shown.tool, classed: true, options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] }, pending.signal, undefined, false, {
      registered: id => { if (failureCurrent()) failure!.trace.permissionObserved(id); },
      expired: id => { if (failureCurrent()) failure!.trace.record("manual_queue_expired", id); },
    });
    const allowed = current() && result.outcome === "answered" && result.optionId === "allow";
    reply({ ok: true, behavior: allowed ? "allow" : "deny", ...(allowed ? {} : { message: result.outcome === "expired" ? "no person answered" : "permission denied" }) });
  })().catch(() => reply({ ok: true, behavior: "deny", message: "hub permission unavailable" })).finally(() => { clearInterval(heartbeat); launch.signal.removeEventListener("abort", abortPending); }).catch(() => {});
  return;
}

export function permissionDefaultMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (typeof msg.peer === "string" && scope.rosterChanging === msg.peer) return void reply({ ok: false, error: `${msg.peer} roster change is in progress` });
  if (c.role !== "console") return void reply({ ok: false, error: "permission default confirmation is a human console action" });
  if (typeof msg.peer === "string" && scope.requestedPeerStops.has(msg.peer)) return void reply({ ok: false, error: "peer stop is in progress; wait for ahub status before changing its mode" });
  void scope.permissionChange(msg.peer, () => confirmPermissionDefault(scope, msg.peer, msg.confirmed)).then(reply).catch(() => reply({ ok: false, error: "permission default confirmation failed; inspect status" }));
  return;
}

export function permissionMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (typeof msg.peer === "string" && scope.rosterChanging === msg.peer) return void reply({ ok: false, error: `${msg.peer} roster change is in progress` });
  if (c.role !== "console") return void reply({ ok: false, error: "permission modes are human console commands" });
  if (typeof msg.peer === "string" && scope.requestedPeerStops.has(msg.peer)) return void reply({ ok: false, error: "peer stop is in progress; wait for ahub status before changing its mode" });
  if (msg.peer === undefined) return void reply({ ok: true, peers: Object.fromEntries([...scope.bus.peers].filter(([, p]) => p.state !== "offline").map(([id]) => [id, scope.permissionDisplay(id, scope.bus.peers.get(id))])) });
  void scope.permissionChange(msg.peer, () => scope.changePermission(msg.peer, msg.mode, msg.confirmed)).then(reply).catch(() => reply({ ok: false, error: "permission mode change failed; inspect status" }));
  return;
}

export function executionBudgetMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "execution budgets are console-only" });
  if (msg.op === "status") return void reply({ ok: true, budgets: scope.tasks.executionBudgetStatus(msg.id) });
  if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding budget mutations" });
  try {
    if (msg.op === "configure") {
      const cfg = msg.config;
      if (!cfg || !Array.isArray(cfg.peers) || cfg.peers.some((p: unknown) => (typeof p !== "string" || scope.definitionOf(p)?.budget?.instrumented !== true))) throw new Error("strict execution budgets support local and Pi only; native Codex/Claude calls are not instrumented");
      if (cfg.kind === "task" && !scope.board.get(cfg.taskId)) throw new Error("task not found");
      // #1513 AC3: the reason is a person's, bounded, and kept with the actor and the time. Never task text.
      if (msg.reason !== undefined && (typeof msg.reason !== "string" || msg.reason.length > 280)) throw new Error("execution budget reason is at most 280 characters");
      return void reply({ ok: true, budget: scope.tasks.configureExecutionBudget(cfg, { ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}), by: "person" }) });
    }
    if (msg.op === "disable" && typeof msg.id === "string") return void reply({ ok: true, disabled: scope.tasks.disableExecutionBudget(msg.id) });
    return void reply({ ok: false, error: "unknown execution budget operation" });
  } catch (error) { return void reply({ ok: false, error: (error as Error).message }); }
}

export function recoveryRestoreMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  try {
    const current = recoveryProof("audit", () => scope.admitOperational(sock, "recovery restore")); current();
    const raw = msg.authority as ConductorRecoveryBinding;
    if (!raw || raw.peer !== c.peer || raw.projectRoot !== scope.opts.cwd || raw.projectId !== scope.projectId || raw.stateDir !== scope.opts.stateDir
      || !scope.restored || scope.restored.operationId !== raw.operationId || scope.restored.sourceInstanceId !== raw.sourceInstanceId
      || scope.recoveryPhase !== "restored" || scope.recoveryOperationId !== raw.operationId || scope.instanceId === raw.sourceInstanceId
      || recoveryTargetDigest(raw.kind, resolve(import.meta.dir, "../../..")) !== raw.targetDigest) throw new RecoveryAuthorityError("restore-binding");
    const proof = authorizeConductorRecovery(scope.opts.stateDir, raw, () => { current(); const value = currentRecoveryPolicy(scope, c.peer!); return value.policyDigest === raw.policyDigest && value.boardDigest === raw.boardDigest; });
    const fence = () => { current(); assertConductorRecovery(proof); if (scope.recoveryPhase !== "restored" || scope.recoveryOperationId !== raw.operationId) throw new RecoveryAuthorityError("restore-phase"); };
    const saved = scope.restored.peers.find(row => row.id === msg.peer);
    if (!saved || saved.state === "offline" || saved.launch?.mode === "tui" || scope.definitionOf(saved.id)?.transport === "claude-channel" || !scope.definitionOf(saved.id)?.session.restoreArgs) throw new RecoveryAuthorityError("restore-peer");
    // Host snapshot only. No argv, model, session or launch field supplied by the tools caller is used.
    const args = restoreArgs(saved, "headless", saved.sessionId);
    fence();
    void scope.startPeer(saved.id, args, undefined, fence).then(result => { try { fence(); reply(result); } catch (error) { reply(recoveryDenial(error)); } }, error => reply(recoveryDenial(error, "restore-peer")));
  } catch (error) { reply(recoveryDenial(error)); }
  return;
}

export function recoveryAuthorityMessage(ds: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  void (async () => { try {
    const settlingSource = msg.op === "verify" && ds.recoveryCommitted && msg.binding?.operationId === ds.recoveryOperationId && msg.binding?.sourceInstanceId === ds.instanceId;
    const admitted = ds.operationalCurrent(sock, false, settlingSource);
    const current = () => {
      if (c.role === "tools" && c.peer && ds.contextPii(c.peer)) throw new RecoveryAuthorityError("actor-privacy");
      admitted();
      // Continuations use the sealed grant. An initial Claude request must still own the launching session.
      if ((msg.op === "authorize" || msg.op === "issue") && ds.definitionOf(c.peer!)?.transport === "claude-channel"
        && (!c.claudeSessionId || attestedClaude(ds, c.peer!, ds.bus.peers.get(c.peer!), c.claudeSessionId) !== c.claudeSessionId))
        throw new RecoveryAuthorityError("attestation");
    };
    current();
    if (msg.op === "authorize" && ["restart", "upgrade"].includes(msg.command)) { currentRecoveryPolicy(ds, c.peer!); const inputs = readRecoveryPolicyInputs(ds.opts.cwd, ds.runningRoutingDefault); current(); return void reply({ ok: true, instanceId: ds.instanceId, ...(inputs.routingFallback === undefined ? {} : { routingDefault: inputs.routingFallback }) }); }
    if (!["issue", "verify"].includes(msg.op)) throw new RecoveryAuthorityError("request-kind");
    const raw = msg.binding as ConductorRecoveryBinding;
    if (!raw || raw.peer !== c.peer || raw.projectRoot !== ds.opts.cwd || raw.projectId !== ds.projectId || raw.stateDir !== ds.opts.stateDir) throw new RecoveryAuthorityError("binding");
    const project = { root: ds.opts.cwd, id: ds.projectId, stateDir: ds.opts.stateDir };
    const expected = { ...raw, ...currentRecoveryPolicy(ds, c.peer!) };
    const fresh = () => { current(); return JSON.stringify(currentRecoveryPolicy(ds, c.peer!)) === JSON.stringify({ policyDigest: raw.policyDigest, boardDigest: raw.boardDigest }); };
    if (msg.op === "issue") {
      const plan = msg.plan as UpgradePlan;
      const { fingerprint, ...body } = plan ?? {} as UpgradePlan;
      if (!plan || !["restart", "upgrade"].includes(plan.kind)) throw new RecoveryAuthorityError("operation-plan");
      conductorTerminals(plan, raw.peer);
      if (planFingerprint(body) !== fingerprint || fingerprint !== raw.planFingerprint || plan.kind !== raw.kind) throw new RecoveryAuthorityError("plan-fingerprint");
      if (existsSync(operationPath(raw.operationId))) throw new RecoveryAuthorityError("operation-exists");
      if (raw.sourceInstanceId !== ds.instanceId) throw new RecoveryAuthorityError("source-instance");
      if (ds.recoveryActive() || recoveryLock(undefined, ds.opts.cwd)) throw new RecoveryAuthorityError("recovery-busy");
      if (!plan.projects.some(row => row.project.id === ds.projectId && row.project.root === ds.opts.cwd && row.project.stateDir === ds.opts.stateDir && row.source.instanceId === ds.instanceId)) throw new RecoveryAuthorityError("project-scope");
      const { recoveryScope } = await import("../../cli/upgrade.ts"); current();
      const scope = recoveryScope(plan);
      if (scope !== undefined && scope !== ds.opts.cwd) throw new RecoveryAuthorityError("project-scope");
      if (plan.kind === "restart" && plan.projects.length !== 1) throw new RecoveryAuthorityError("project-scope");
      if (plan.kind === "upgrade") {
        // Scoped upgrades bind the source's one registered project; retained shared upgrades still cover every affected project.
        const affected = recoveryProof("registry", () => registeredProjects()).filter(project => {
          if (scope !== undefined) return project.root === scope;
          const control = readControl(project.stateDir);
          return control ? processLiveness(control.pid, control.pidSignature) !== "gone" : project.pid !== null && processLiveness(project.pid, project.pidSignature) !== "gone";
        });
        if (affected.length !== plan.projects.length || affected.some(project => !plan.projects.some(row => row.project.id === project.id && row.project.root === project.root && row.project.stateDir === project.stateDir))) throw new RecoveryAuthorityError("project-scope");
      }
      const selected = plan.projects.find(row => row.project.id === ds.projectId)!;
      const reconnect = new Map<string, import("../../cli/upgrade.ts").RecoveryPeer["observation"]>();
      const reconnectCurrent: Array<() => boolean> = [];
      if (selected.reconnectOnly !== undefined) {
        if (!Array.isArray(selected.reconnectOnly) || new Set(selected.reconnectOnly).size !== selected.reconnectOnly.length) throw new RecoveryAuthorityError("reconnect-list");
        for (const id of selected.reconnectOnly) {
          const row = selected.source.peers.find(peer => peer.id === id), owner = ds.bus.peers.get(id), definition = ds.definitionOf(id);
          if (!row || selected.freshStart?.includes(id) || Object.keys(row).some(key => !["id", "state", "observation", "controlProtocol"].includes(key)) || !row.observation
            || Object.keys(row.observation).some(key => !["kind", "attached", "sessionDigest"].includes(key))
            || !isWsPeer(owner) || definition?.transport !== "claude-channel" || !owner.attached || owner.managedLaunchId || ds.claudeLaunchProof.verified(id)
            || !protocolWindow(row.controlProtocol) || owner.recoveryMetadata().controlProtocol !== row.controlProtocol
            || row.observation.kind !== definition.kind || row.observation.attached !== owner.attached || row.observation.sessionDigest !== recoverySessionDigest(ds.claudeSession(id).sessionId)) throw new RecoveryAuthorityError("reconnect-session");
          const generation = owner.sessionGeneration;
          const launcher = await launcherOf(id, ds.opts.cwd, { stateDir: ds.opts.stateDir, instanceId: ds.instanceId }); current();
          if (launcher && launcher.state !== "gone" || ds.bus.peers.get(id) !== owner || owner.sessionGeneration !== generation || !owner.attached || owner.managedLaunchId || ds.claudeLaunchProof.verified(id)
            || owner.recoveryMetadata().controlProtocol !== row.controlProtocol) throw new RecoveryAuthorityError("reconnect-changed");
          reconnectCurrent.push(() => ds.bus.peers.get(id) === owner && owner.sessionGeneration === generation && owner.attached && !owner.managedLaunchId && !ds.claudeLaunchProof.verified(id)
            && owner.recoveryMetadata().controlProtocol === row.controlProtocol
            && ds.definitionOf(id)?.kind === row.observation!.kind && owner.attached === row.observation!.attached && recoverySessionDigest(ds.claudeSession(id).sessionId) === row.observation!.sessionDigest);
          reconnect.set(id, row.observation);
        }
      }
      if (reconnectCurrent.some(check => !check())) throw new RecoveryAuthorityError("reconnect-changed");
      const normalize = (row: { id: string; state: string; controlProtocol?: number; observation?: { kind: string; attached: boolean; sessionDigest?: string }; threadId?: string; sessionId?: string; sessionFile?: string; args?: Record<string, string>; launch?: Record<string, unknown> }) => {
        const launch = row.args ?? row.launch ?? {};
        const observed = reconnect.get(row.id);
        return { id: row.id, active: row.state !== "offline", controlProtocol: row.controlProtocol, threadId: row.threadId, sessionId: observed ? undefined : row.sessionId,
          ...(observed ? { sessionDigest: row.observation?.sessionDigest ?? recoverySessionDigest(row.sessionId) } : {}),
          ...(observed ? { kind: row.observation?.kind ?? ds.definitionOf(row.id)?.kind, attached: row.observation?.attached ?? (isWsPeer(ds.bus.peers.get(row.id)) && (ds.bus.peers.get(row.id) as import("../../adapters/channel-peer.ts").WsPeer).attached) } : {}),
          sessionFile: row.sessionFile ?? (typeof launch.sessionFile === "string" ? launch.sessionFile : undefined),
          args: Object.fromEntries(Object.entries(launch).filter(([key, value]) => ["model", "route", "sessionFile", "mode", "backend"].includes(key) && typeof value === "string").sort(([a], [b]) => a.localeCompare(b))) };
      };
      const ordered = (rows: Parameters<typeof normalize>[0][]) => rows.map(normalize).sort((a, b) => a.id.localeCompare(b.id));
      if (JSON.stringify(ordered(selected.source.peers)) !== JSON.stringify(ordered(Object.values(ds.recoveryPeers())))) throw new RecoveryAuthorityError("peer-snapshot");
      recoveryProof("target-version", () => exactVersion(plan.version));
      if (recoveryProof("target-package", () => verifyRecoveryTarget(raw.kind, raw.targetRoot, plan.version)) !== raw.targetDigest) throw new RecoveryAuthorityError("target-digest");
      const features = readRecoveryTargetFeatures(raw.targetRoot);
      if (scope !== undefined && !features.includes("conductor_project_lifecycle")) throw new RecoveryAuthorityError("target-feature");
      if (raw.kind === "restart") {
        if (!ds.sourcePackageDigest || raw.targetDigest !== ds.sourcePackageDigest) throw new RecoveryAuthorityError("target-digest");
      } else {
        const staged = join(scope === undefined ? hubHome() : realPath(hubHome()), "releases", plan.version);
        const expectedTarget = scope === undefined ? join(staged, "node_modules/@staix/agent-hub") : join(staged, `source-${raw.targetDigest}`);
        if (raw.targetRoot !== expectedTarget) throw new RecoveryAuthorityError("target-root");
        // A new/expired grant still needs registry proof; verification of an already issued grant below uses only retained target bytes.
        const verified = recoveryProof("target-integrity", () => JSON.parse(readFileSync(join(scope === undefined ? staged : join(staged, "registry"), "verified.json"), "utf8")));
        if (verified.digest !== raw.targetDigest || verified.integrity !== plan.integrity) throw new RecoveryAuthorityError("target-integrity");
      }
      if (!ds.sourcePackageDigest || plan.sourceDigest !== ds.sourcePackageDigest && (scope === undefined || plan.kind !== "upgrade" || plan.sourceDigest !== raw.targetDigest)) throw new RecoveryAuthorityError("source-digest");
      current();
      if (!recoveryProof("audit", () => ds.event({ type: "agent_cli", peer: c.peer!, command: raw.kind, refused: false, ...ds.taskAttribution(c.peer!) }))) throw new RecoveryAuthorityError("audit");
      current();
      issueConductorRecoveryAuthority(ds.opts.stateDir, expected, fresh);
    } else {
      if (ds.instanceId !== raw.sourceInstanceId && (ds.restored?.operationId !== raw.operationId || ds.restored.sourceInstanceId !== raw.sourceInstanceId || recoveryTargetDigest(raw.kind, resolve(import.meta.dir, "../../..")) !== raw.targetDigest)) throw new RecoveryAuthorityError("replacement");
      assertConductorRecovery(authorizeConductorRecovery(ds.opts.stateDir, expected, fresh));
    }
    current(); return void reply({ ok: true, instanceId: ds.instanceId, target: ds.restored?.operationId === raw.operationId && ds.instanceId !== raw.sourceInstanceId, operationId: ds.recoveryOperationId, phase: ds.recoveryPhase });
  } catch (error) { return void reply(recoveryDenial(error)); }
  })().catch(error => reply(recoveryDenial(error)));
  return;
}

export function recoveryMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  let recoveryMessage = msg;
  let recoveryCurrent: () => void = () => {};
  let approvedPrepare: ConductorRecoveryBinding | undefined;
  if (c.role !== "console") {
    try {
      if (!["inspect", "prepare", "commit", "abort", "release"].includes(msg.op)) throw new RecoveryAuthorityError("request-kind");
      const current = msg.op === "inspect" ? scope.operationalCurrent(sock) : recoveryProof("audit", () => scope.admitOperational(sock, `recovery ${msg.op}`)); current();
      if (msg.op !== "inspect" || msg.operationId !== undefined) {
        const raw = msg.authority as ConductorRecoveryBinding;
        if (!raw || raw.peer !== c.peer || raw.operationId !== msg.operationId || raw.projectRoot !== scope.opts.cwd || raw.projectId !== scope.projectId || raw.stateDir !== scope.opts.stateDir) throw new RecoveryAuthorityError("binding");
        if (scope.instanceId !== raw.sourceInstanceId && (scope.restored?.operationId !== raw.operationId || scope.restored.sourceInstanceId !== raw.sourceInstanceId || recoveryTargetDigest(raw.kind, resolve(import.meta.dir, "../../..")) !== raw.targetDigest)) throw new RecoveryAuthorityError("replacement");
        const proof = authorizeConductorRecovery(scope.opts.stateDir, raw, () => { current(); const value = currentRecoveryPolicy(scope, c.peer!); return value.policyDigest === raw.policyDigest && value.boardDigest === raw.boardDigest; });
        recoveryCurrent = () => { current(); assertConductorRecovery(proof); if (recoveryTargetDigest(raw.kind, raw.targetRoot) !== raw.targetDigest) throw new RecoveryAuthorityError("target-digest"); };
        recoveryCurrent();
        recoveryMessage = { ...msg, targetFeatures: readRecoveryTargetFeatures(raw.targetRoot) };
        if (msg.op === "prepare" && msg.keptRoster !== undefined) approvedPrepare = raw;
      } else recoveryCurrent = current;
      recoveryCurrent();
    } catch (error) { return void reply({ t: "recovery", ...recoveryDenial(error) }); }
  }
  void recoveryOp(scope, recoveryMessage, recoveryCurrent, approvedPrepare).then(reply, (error) => {
    if (isDatabaseBusy(error)) {
      try { scope.log(`recovery ${sanitize(String(msg.op))} database contention: ${databaseBusySite(error).join("\n")}`); } catch { /* the reply still settles its rid */ }
      const busy = new RecoveryDatabaseBusy();
      reply({ ...recoveryError(busy.message), code: busy.code, retryable: busy.retryable });
    } else if (error instanceof RecoveryAuthorityError) reply({ t: "recovery", ...recoveryDenial(error) });
    else if (error instanceof RecoveryDeferredHubError) reply({ ...recoveryError(error.message), code: error.code });
    else reply(recoveryError((error as Error)?.message ?? "recovery operation failed"));
  });
  return;
}
