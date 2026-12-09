import type { ModelOverrideLatches } from "./model-overrides.ts";
import type { PermissionResult } from "./daemon-capability-runtime.ts";
import type { TextProjections } from "./text-projection.ts";
import type { ProjectProfile } from "./profiles.ts";
import type { ActionBudgets } from "./action-policy.ts";
import type { ActivityRing } from "./activity.ts";
import { jcodeToolCeilingCause, jcodeVersionAsync, type JcodePeer } from "../adapters/jcode.ts";
import { jcodeMcpReady } from "../cli/jcode-mcp.ts";
import { DAEMON_PORTS, isFixedBuiltinDefinition } from "../adapters/registry.ts";
import type { AcpPeer, PermissionRequest } from "../adapters/acp.ts";
import type { CodexPeer } from "../adapters/codex-appserver.ts";
import type { Board } from "./board.ts";
import { type DaemonProjectContext, realPath } from "./project.ts";
import type { Tasks } from "./tasks.ts";
import type { Routing } from "./routing.ts";
import type { Bus } from "./bus.ts";
import type { TaskAttribution } from "./attribution.ts";
import type { PeerId, Envelope } from "./envelope.ts";
import type { PeerAdapter, FrontendProxyPort } from "./peers.ts";
import { type PermissionMode, grantablePath, PI_EDIT_TOOLS } from "./permission-mode.ts";
import { readNativeContext, type ContextWindows } from "./context-window.ts";
import type { HubConfig } from "./config.ts";
import type { DaemonOptions, Sock } from "./daemon.ts";
import { type InstanceConfig, isPlannerOnly } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { HubEvent, RoleIdentity } from "./events.ts";
import type { actionGate } from "./action-enforce.ts";
import { type Budget, readNativeQuota } from "./budget.ts";
import type { OmniRoute } from "../omniroute/client.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { qwenDualVersionAsync, type QwenDualPeer } from "../adapters/qwen-dual.ts";
import { codexActivityServers } from "../adapters/definitions/native-activity.ts";
import { normalizeCodexObservation, type NativeToolObservation as ToolObservation } from "./progress.ts";
import { homedir } from "node:os";
import { isNativeModelToken } from "../adapters/model-token.ts";
import { Facts, FACTS_PREFIX, type Offered } from "./facts.ts";
import { Turns, type HeadMoveCursor } from "./snapshots.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { SdlcConfig } from "./sdlc.ts";
import { taskSweepConfig } from "./task-sweep.ts";
import { RunTracker } from "./completions.ts";
import { proxyEnv, type SandboxNetwork } from "../local/sandbox.ts";
import type { EgressProxy } from "../local/proxy.ts";
import type { ToolApproval, ApprovalObserver, ShellPermitPolicy } from "../local/tools.ts";
import { proveReadOnlyShell, ShellExecutionProofs } from "./read-only-shell-proof.ts";
import type { LocalPeer } from "../adapters/local-worker.ts";
import type { OwnedInputContext } from "../adapters/claude-print-child.ts";
import { Capture } from "../memory/capture.ts";
import { MemoryClient } from "../memory/client.ts";

interface DaemonPeerStartScope {
  readonly acpActionGate: (peer: PeerId) => ReturnType<typeof actionGate>;
  readonly acpModelSelection: (peer: string) => { model: string | undefined; applied: (nativeModel?: string) => void; rejected: () => void; } | undefined;
  readonly actionBudgets: ActionBudgets;
  readonly activeRouting: () => Routing;
  readonly activityRings: Record<string, ActivityRing>;
  readonly adapterTiming: { acpToolCeilingMs: () => number; acpActivityBatchMs: () => number; jcodeSteerTimeoutMs: () => number; };
  readonly bindRecordOwner: (owner: PeerAdapter, cwd: string, session: () => string | undefined) => void;
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly budget: Budget;
  readonly bus: Bus;
  readonly collectKimiUsage: (peer: PeerId, terminal?: boolean) => void;
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly contexts: ContextWindows;
  readonly contextSession: (peer: PeerId) => string | undefined;
  readonly ctx: DaemonProjectContext;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly ensurePreface: (peer: PeerId) => Promise<void>;
  readonly event: (e: HubEvent) => boolean;
  readonly HUB_TOOL_TITLES: Set<string>;
  readonly jcodeDetached: Map<string, { cause: string; command: string; }>;
  readonly jcodeHomeRefusal: (id: string, home: string) => string | undefined;
  readonly jcodeLaunches: Map<string, JcodePeer>;
  readonly jcodeRefusedHello: Map<string, { at: number; pid?: number; command?: string; }>;
  readonly log: (line: string) => void;
  readonly modelAcpOwners: WeakMap<PeerAdapter, AcpPeer>;
  readonly omni: OmniRoute;
  readonly onPermission: (req: PermissionRequest, signal?: AbortSignal) => Promise<string | undefined>;
  readonly opts: DaemonOptions;
  readonly permissionMode: (peer: string) => PermissionMode;
  readonly reconcileNativeStart: (peer: string, owner: AcpPeer | CodexPeer, startCurrent?: () => void) => Promise<void>;
  readonly recoveryTaskPreface: (peer: PeerId) => void;
  readonly registerModelOwner: (owner: PeerAdapter) => void;
  readonly runFailed: (peer: PeerId) => void;
  readonly runId: string;
  readonly SERVER_JS: string;
  readonly sessionRoleContract: (peer: string) => string;
  readonly startPeerBody: (peer: string, args: { model?: string; route?: string; mode?: "headless" | "tui"; backend?: "auto" | "dgx" | "mlx"; sessionId?: string; sessionFile?: string; replaceSession?: boolean; fresh?: boolean; unattended?: boolean; providerProfile?: string; }, mute: (p: PeerAdapter) => void, executionCwd: string, startCurrent?: () => void) => Promise<Record<string, unknown>>;
  readonly stopping: boolean;
  readonly supervisionTurns: Map<string, { id: string; at: number; tokens?: number; session?: string; nativeTurn?: string; }>;
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly tasks: Tasks;
  readonly toolEnv: (peer: PeerId, deliveryOnly?: boolean) => Record<string, string>;
  readonly turns: ReadonlyMap<string, { start: number; private?: boolean }>;
  readonly usageRuntime: { codexUsageSeq: number };
  readonly writeStatus: () => void;
}

export function createDaemonPeerStart(scope: DaemonPeerStartScope) {
  async function validateLocalChoice(route: string | undefined, fixedModel: string): Promise<void> {
    const routing = scope.activeRouting();
    if (route && route.startsWith("hub/") && !routing.hub_routes?.[route]) throw new Error(`routing.toml has no route "${route}"`);
    const models = await scope.omni.models();
    const required = new Set([fixedModel]);
    if (route?.startsWith("hub/")) {
      const policy = routing.hub_routes![route]!;
      required.add(policy.efficient ?? "fast"); required.add(policy.capable ?? "coding");
      if (policy.judge) required.add(policy.judge);
    }
    for (const model of required) await scope.omni.checkModel(model, models);
  }

  async function startOwnedAcp(adapter: AdapterDefinition, peer: string, args: Parameters<typeof scope.startPeerBody>[1], executionCwd: string, startCurrent: (() => void) | undefined, tuiHintContext: () => { tui: boolean; afterCrash: boolean }): Promise<Record<string, unknown>> {
    if (!jcodeMcpReady(scope.opts.cwd, scope.opts.stateDir, scope.SERVER_JS)) return { ok: false, error: "Jcode project MCP entry missing or stale; the person runs ahub jcode to configure it" };
    // #691: name a version refusal before the owned daemon starts; the ACP identity check stays the binding one.
    const jcodeVerdict = await jcodeVersionAsync(scope.config.jcode_cmd, executionCwd);
    startCurrent?.();
    if (!jcodeVerdict.ok) return { ok: false, error: jcodeVerdict.reason };
    if (jcodeVerdict.note) scope.log(jcodeVerdict.note);
    // #685: an extra instance runs its own native home and model fields; the base peer keeps jcode_home and the global provider profile.
    const instance = scope.declarations[peer];
    // #685 scope update 2: the person authenticates inside Jcode against that home. The hub passes -p, -m and --provider-profile as
    // written and reads or writes no credential; the only preflight is that the declared home is a directory the person owns.
    if (instance?.jcode_home) { const refusal = scope.jcodeHomeRefusal(peer, instance.jcode_home); if (refusal) return { ok: false, error: refusal }; }
    startCurrent?.();
    const jcode: JcodePeer = adapter!.start.create!({ instance: peer, projectRoot: scope.opts.cwd, stateDir: scope.opts.stateDir, kindConfig: scope.config, permission: scope.permissionMode(peer), mcpServers: [], daemon: DAEMON_PORTS["owned-acp"]({ peer, command: scope.config.jcode_cmd, home: instance?.jcode_home ?? scope.config.jcode_home,
      getModelOverride: () => scope.acpModelSelection(peer),
      ...(isFixedBuiltinDefinition(adapter) && adapter.modelOverride?.acp ? { modelPolicy: adapter.modelOverride.acp } : {}),
      providerProfile: (args.providerProfile ?? instance?.provider_profile ?? scope.config.jcode_provider_profile) || undefined,
      ...(instance?.provider ? { provider: instance.provider } : {}),
      ...(args.model ?? instance?.model ? { launchModel: (args.model ?? instance?.model)! } : {}), ...(args.sessionId ? { resumeSessionId: args.sessionId } : {}), cwd: executionCwd, env: scope.ctx.env, watchdogMs: scope.config.watchdog_ms,
      toolCeilingMs: scope.adapterTiming.acpToolCeilingMs(), activityBatchMs: scope.adapterTiming.acpActivityBatchMs(), steerTimeoutMs: scope.adapterTiming.jcodeSteerTimeoutMs(),
      tuiHintContext,
      preamble: scope.sessionRoleContract(peer), log: () => scope.log("Jcode native diagnostic: details withheld"),
      // #1601: the one cause a configured kind may name in hub.log, because the line above replaces every adapter log of this peer.
      // The sentence comes from the kind's own module and carries the ceiling's minutes, this peer's own launch and the row the
      // person settles, never a tool title.
      onToolCeiling: ({ ceilingMs }) => scope.log(jcodeToolCeilingCause(ceilingMs, peer)),
      // #801: Jcode 0.99.1's usage_update is `{ used, size }`, the live session's context occupancy: a context reading bound to the adapter's own session id, never a tokens event
      // or a quota window. An invalid shape reports a null reading (unknown, not the previous value).
      onUsageDiagnostic: (observation, sessionId) => {
        if (observation.source !== "usage_update" || observation.shape !== "context-used") return;
        const current = scope.contextSession(peer); if (!current) return;
        const reading = readNativeContext(adapter, { used: observation.contextUsed, size: observation.contextCapacity }, sessionId, Date.now());
        if (reading) scope.contexts.report(peer, reading, current);
      },
      // One prompt's own counters (a sum over its provider calls), recorded as a usage event and never as a running total: `tokens` events and the hub token window stay as they were.
      onTurnUsage: (usage) => {
        if (scope.bus.peers.get(peer) !== jcode) return;   // a replaced adapter's late result is not this peer's
        scope.event({ type: "usage", peer, source: "jcode_acp", id: `jcode:${scope.runId}:${peer}:${++scope.usageRuntime.codexUsageSeq}`, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
          ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}), ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}), ...scope.taskAttribution(peer) });
      } }) }) as JcodePeer;
    if (isFixedBuiltinDefinition(adapter)) scope.modelAcpOwners.set(jcode, jcode);
    scope.jcodeLaunches.set(peer, jcode);
    scope.recoveryTaskPreface(peer); await scope.ensurePreface(peer); startCurrent?.();
    try { startCurrent?.(); await jcode.start(); startCurrent?.(); scope.registerModelOwner(jcode); scope.bindRecordOwner(jcode, executionCwd, () => jcode.nativeSession); await scope.reconcileNativeStart(peer, jcode, startCurrent); }
    catch { await jcode.stop().catch(() => {}); if (scope.jcodeLaunches.get(peer) === jcode) scope.jcodeLaunches.delete(peer); throw new Error("Jcode startup not verified; check native version, provider profile, MCP store and owned daemon (details withheld)"); }
    // #1668: this peer is under the hub again, so it is no longer detached. A start that failed above keeps the record.
    const clearedDetached = scope.jcodeDetached.delete(peer), clearedRefused = scope.jcodeRefusedHello.delete(peer);
    if ((clearedDetached || clearedRefused) && !scope.stopping) scope.writeStatus();
    return { ok: true, policy: "unmanaged" };
  }
  async function startBuiltinAcp(adapter: AdapterDefinition, peer: string, args: Parameters<typeof scope.startPeerBody>[1], executionCwd: string, startCurrent: (() => void) | undefined): Promise<Record<string, unknown>> {
    const cmd = adapter.start.acpCommand!(scope.config.kimi_cmd, args.model);
    scope.actionBudgets.revoke(peer); // a new owner never inherits the allowance of the one it replaces, even for the same session id
    startCurrent?.();
    const kimi: AcpPeer = adapter!.start.create!({ instance: peer, projectRoot: scope.opts.cwd, stateDir: scope.opts.stateDir, kindConfig: scope.config, permission: scope.permissionMode(peer), mcpServers: [], daemon: DAEMON_PORTS["acp"]({
      onActivity: item => scope.activityRings[peer]?.append(item),
      isPrivateTurn: () => !!scope.turns.get(peer)?.private || scope.contextPii(peer),
      actionGate: scope.acpActionGate(peer),
      cmd, kind: adapter.kind,
      getModelOverride: () => scope.acpModelSelection(peer),
      ...(isFixedBuiltinDefinition(adapter) && adapter.modelOverride?.acp ? { modelPolicy: adapter.modelOverride.acp } : {}),
      toolCeilingMs: scope.adapterTiming.acpToolCeilingMs(), activityBatchMs: scope.adapterTiming.acpActivityBatchMs(),
      permissionMode: scope.permissionMode(peer),
      ...(args.model ? { launchModel: args.model } : {}),
      ...(args.sessionId ? { resumeSessionId: args.sessionId } : {}),
      cwd: executionCwd, env: scope.ctx.env,
      watchdogMs: scope.config.watchdog_ms,
      onPermission: scope.onPermission,
      // The hub's own tools pass without a console prompt, as Codex's do (approval_mode below; issue #72).
      // Identity is the request title (Kimi names the canonical tool there) or, for an agent like Qwen that
      // titles the request with the argument JSON, the announced tool_call title resolved against this
      // session's configured MCP servers (issue #138). Exact names only; a stopping hub approves nothing.
      autoApprove: (title) => !scope.stopping && scope.HUB_TOOL_TITLES.has(title),
      log: scope.log,
      // Pause synchronously before the adapter requeues a provider-refused prompt (#306).
      onQuotaRefusal: (window) => {
        scope.budget.report(peer, [window], true, Date.now(), undefined, { turnStartedAt: scope.turns.get(peer)?.start });
        return !!scope.budget.record(peer) && scope.bus.isPaused(peer);
      },
      // Kimi's usage_update is context occupancy ({used, size}), not consumption (#167): it becomes the peer's
      // context reading (#285 phase 1), never a tokens event or a budget window. The reading is bound to the
      // adapter's own session id; report() drops it when that is not the daemon's current session. An invalid
      // shape reports a null reading: unknown, not the previous value (#285).
      onUsageDiagnostic: (observation, sessionId) => {
        if (observation.source === "usage_update") scope.collectKimiUsage(peer); // phase 2: the update is the cue to read the wire log, never a token total
        if (observation.source !== "usage_update" || observation.shape !== "context-used") return;
        const current = scope.contextSession(peer);
        if (!current) return;
        const reading = readNativeContext(adapter,
          { used: observation.contextUsed, size: observation.contextCapacity }, sessionId, Date.now());
        if (reading) scope.contexts.report(peer, reading, current);
      },
      onTurnFailure: () => { scope.supervisionTurns.delete(peer); scope.runFailed(peer); },
      mcpServers: [{ name: "agent-hub", command: "bun", args: ["run", scope.SERVER_JS], env: Object.entries(scope.toolEnv(peer, true)).map(([name, value]) => ({ name, value })) }],
      preamble: scope.sessionRoleContract(peer),
    }) }) as AcpPeer;
    if (isFixedBuiltinDefinition(adapter)) scope.modelAcpOwners.set(kimi, kimi);
    scope.recoveryTaskPreface(peer);
    await scope.ensurePreface(peer); startCurrent?.();
    try {
      startCurrent?.(); await kimi.start(); startCurrent?.(); scope.registerModelOwner(kimi);
      scope.bindRecordOwner(kimi, executionCwd, () => kimi.nativeSession);
      await scope.reconcileNativeStart(peer, kimi, startCurrent);
    } catch (error) { await kimi.stop().catch(stop => scope.log(`kimi stop after a failed start: ${(stop as Error).message}`)); throw error; }
    return { ok: true };
  }
  async function startConfiguredPrint(adapter: AdapterDefinition, peer: string, args: Parameters<typeof scope.startPeerBody>[1], executionCwd: string, startCurrent: (() => void) | undefined, retainedOwner: PeerAdapter | undefined): Promise<Record<string, unknown>> {
    if (Object.entries(args).some(([key, value]) => key !== "mode" && value !== undefined))
      return { ok: false, error: "configured print accepts no launch overrides or resume options" };
    if (retainedOwner?.pendingOwnedProcess) return { ok: false, error: "configured print cleanup is unconfirmed; stop the peer before starting it again" };
    const print = adapter.start.create!({ instance: peer, projectRoot: scope.opts.cwd, stateDir: scope.opts.stateDir, kindConfig: scope.config,
      permission: "read-only", mcpServers: [], daemon: DAEMON_PORTS["configured-print"]({
        cwd: executionCwd, stateDir: scope.opts.stateDir,
        deny: () => [...scope.config.local.deny, ...(scope.config.pii?.paths ?? [])],
        privateTurn: envs => scope.contextPii(peer) || scope.turns.get(peer)?.private === true || envs.some(env => {
          const task = env.refs?.task ? scope.board.get(Number(env.refs.task)) : undefined;
          return task ? scope.tasks.isPii(task) : false;
        }),
        publicText: scope.boundedSafe,
      }) });
    try {
      startCurrent?.(); await print.start(); startCurrent?.();
      scope.bus.add(print);
      print.onState?.(print.state);
    } catch (error) {
      await print.stop().catch(() => { scope.bus.add(print); });
      throw error;
    }
    return { ok: true, policy: "unmanaged" };
  }

  return {
    startOwnedAcp,
    startBuiltinAcp,
    startConfiguredPrint,
    validateLocalChoice,
  };
}

interface QwenTerminalScope {
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly onRoster: (peer: string) => boolean;
  readonly config: HubConfig;
  readonly ctx: DaemonProjectContext;
  readonly log: (line: string) => void;
  readonly actionBudgets: ActionBudgets;
  readonly nativeStateDir: (peer: string) => string;
  readonly opts: DaemonOptions;
  readonly permissionMode: (peer: string) => PermissionMode;
  readonly SERVER_JS: string;
  readonly toolEnv: (peer: PeerId, deliveryOnly?: boolean) => { AGENTHUB_STATE_DIR: string; AGENTHUB_PROJECT_DIR: string; AGENTHUB_MODE: string; AGENTHUB_PEER_ID: string; AGENTHUB_DELIVERY_ONLY?: string | undefined; };
  readonly sessionRoleContract: (peer: string) => string;
  readonly stopping: boolean;
  readonly HUB_TOOL_TITLES: Set<string>;
  readonly onPermission: (req: PermissionRequest, signal?: AbortSignal) => Promise<string | undefined>;
  readonly acpActionGate: (peer: PeerId) => ReturnType<typeof actionGate>;
  readonly writeStatus: () => void;
  readonly notify: (line: string) => void;
  readonly recoveryTaskPreface: (peer: PeerId) => void;
  readonly ensurePreface: (peer: PeerId) => Promise<void>;
  readonly executionOwners: Map<string, { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; }>;
  readonly bus: Bus;
}

export function createDaemonQwenTerminal(scope: QwenTerminalScope) {
  return async function qwenTerminalStart(peer: string, existing: PeerAdapter | undefined, executionCwd: string, startCurrent: (() => void) | undefined, args: { model?: string; route?: string; mode?: "headless" | "tui"; backend?: "auto" | "dgx" | "mlx"; sessionId?: string; sessionFile?: string; replaceSession?: boolean; fresh?: boolean; unattended?: boolean; providerProfile?: string; }, adapter: AdapterDefinition): Promise<Record<string, unknown>> {
    // #286 Part 3: Qwen's own TUI, driven through its dual-output files. The person's terminal runs it; the hub prepares the files and returns the launch.
    if (scope.declarations[peer]) return { ok: false, error: "declared instances support headless starts only" };
    if (!scope.onRoster(peer)) return { ok: false, error: "qwen is off roster; a person can add it with ahub roster add qwen" };
    if (existing && existing.state !== "offline") return { ok: false, error: "Qwen is running headless; run ahub stop qwen before starting its TUI" };
    // The compat entry of the dual-output contract, not the headless ACP entry: 0.26.1 only.
    const verdict = await qwenDualVersionAsync(scope.config.qwen_cmd, executionCwd, scope.ctx.env);
    startCurrent?.();
    if (!verdict.ok) return { ok: false, error: verdict.reason };
    if (verdict.note) scope.log(verdict.note);
    if (args.sessionId !== undefined && !adapter.session.crashIdentity?.({ sessionId: args.sessionId }).sessionId) return { ok: false, error: "invalid Qwen session identity" };
    scope.actionBudgets.revoke(peer);
    const nativeRoot = scope.nativeStateDir(peer);
    mkdirSync(nativeRoot, { recursive: true });
    const qwenState = join(nativeRoot, "qwen");
    startCurrent?.();
    const tui: QwenDualPeer = adapter.start.createTui!({ instance: peer, projectRoot: scope.opts.cwd, stateDir: scope.opts.stateDir, kindConfig: scope.config, permission: scope.permissionMode(peer), mcpServers: [], daemon: DAEMON_PORTS["qwen-dual"]({
      cwd: executionCwd, stateDir: qwenState, cmd: scope.config.qwen_cmd, ...(args.model ? { model: args.model } : {}), ...(args.sessionId ? { sessionId: args.sessionId } : {}),
      mcpServers: [{ name: "agent-hub", command: "bun", args: ["run", scope.SERVER_JS], env: scope.toolEnv(peer, true) }],
      watchdogMs: scope.config.watchdog_ms, preamble: scope.sessionRoleContract(peer),
      // The hub's own tools only, by their exact `mcp__agent-hub__<name>`; everything else asks the console. Never a prefix, never a title.
      autoApprove: name => !scope.stopping && scope.HUB_TOOL_TITLES.has(name),
      // `stateDir` is the hub's own state dir: the adapter refuses any Qwen write or command that names it (the input file is a prompt channel).
      guardDir: scope.opts.stateDir,
      onPermission: scope.onPermission, actionGate: (call, session) => scope.acpActionGate(peer)({ names: call.names, input: call.input }, session),
      onStalled: () => scope.writeStatus(),
      onNotice: text => { try { scope.notify(text); } catch { /* the notice is advisory */ } },
      onExit: () => { scope.notify(`Qwen's terminal ended; start it again with ahub qwen --mode tui`); scope.writeStatus(); },
      log: scope.log,
    }) }) as QwenDualPeer;
    scope.recoveryTaskPreface(peer); await scope.ensurePreface(peer); startCurrent?.();
    scope.executionOwners.set(peer, { owner: tui, cwd: executionCwd });
    try {
      startCurrent?.(); await tui.start(); startCurrent?.();
      scope.bus.add(tui);
      if (tui.state !== "offline") tui.onState?.(tui.state);
    } catch (error) { await tui.stop().catch(stop => scope.log(`qwen tui stop after a failed start: ${(stop as Error).message}`)); throw error; }
    return { ok: true, mode: "tui", ...(tui.adopted ? { adopted: true } : { launch: tui.launch }) };
  };
}

interface CodexAppserverScope {
  readonly permissionMode: (peer: string) => PermissionMode;
  readonly actionBudgets: ActionBudgets;
  readonly opts: DaemonOptions;
  readonly config: HubConfig;
  readonly instanceAccountEnv: (peer: string) => NodeJS.ProcessEnv | undefined;
  readonly modelSelection: (peer: string) => { model: string | undefined; applied: (nativeModel?: string) => void; rejected: () => void; };
  readonly stopping: boolean;
  readonly bus: Bus;
  readonly modelLatches: ModelOverrideLatches;
  readonly writeStatus: () => void;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly acpActionGate: (peer: PeerId) => ReturnType<typeof actionGate>;
  readonly onPermission: (req: PermissionRequest, signal?: AbortSignal) => Promise<string | undefined>;
  readonly addTokens: (peer: PeerId, n: number, task?: number) => number;
  readonly event: (e: HubEvent) => boolean;
  readonly runId: string;
  readonly usageRuntime: { codexUsageSeq: number };
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly contexts: ContextWindows;
  readonly contextSession: (peer: PeerId) => string | undefined;
  readonly lastCodexThreads: Map<string, string>;
  readonly modelBoundaries: Map<string, { owner: PeerAdapter; token: object; turn?: object; nativeStarted?: true; }>;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
  readonly turnLog: Turns | undefined;
  readonly factsOn: () => boolean;
  readonly factSession: (peer: PeerId, id: string | undefined) => void;
  readonly observeProgress: (peer: PeerId, observation: ToolObservation | undefined, taskId?: string) => void;
  readonly editObservationOn: (peer: PeerId) => boolean;
  readonly factsFor: (peer: string) => Facts;
  readonly acked: (peer: PeerId, id: string, via: string) => void;
  readonly checkCapability: (peer: PeerId) => void;
  readonly offerFor: (peer: PeerId, toolUseId?: string) => Offered | undefined;
  readonly instanceAppPort: (peer: string) => number;
  readonly SERVER_JS: string;
  readonly toolEnv: (peer: PeerId, deliveryOnly?: boolean) => { AGENTHUB_STATE_DIR: string; AGENTHUB_PROJECT_DIR: string; AGENTHUB_MODE: string; AGENTHUB_PEER_ID: string; AGENTHUB_DELIVERY_ONLY?: string | undefined; };
  readonly HUB_TOOLS: string[];
  readonly sessionRoleContract: (peer: string) => string;
  readonly budget: Budget;
  readonly ctx: DaemonProjectContext;
  readonly log: (line: string) => void;
  readonly registerModelOwner: (owner: PeerAdapter) => void;
  readonly recoveryTaskPreface: (peer: PeerId) => void;
  readonly ensurePreface: (peer: PeerId) => Promise<void>;
  readonly bindRecordOwner: (owner: PeerAdapter, cwd: string, session: () => string | undefined) => void;
  readonly reconcileNativeStart: (peer: string, owner: AcpPeer | CodexPeer, startCurrent?: () => void) => Promise<void>;
  readonly frontendProxyState: (peer: string, owner: PeerAdapter | undefined) => { present: boolean; port: FrontendProxyPort | undefined; };
}

export function createDaemonCodexAppserver(scope: CodexAppserverScope) {
  return async function codexAppserverStart(args: { model?: string; route?: string; mode?: "headless" | "tui"; backend?: "auto" | "dgx" | "mlx"; sessionId?: string; sessionFile?: string; replaceSession?: boolean; fresh?: boolean; unattended?: boolean; providerProfile?: string; }, peer: string, startCurrent: (() => void) | undefined, adapter: AdapterDefinition, executionCwd: string): Promise<Record<string, unknown>> {
    if (args.unattended && scope.permissionMode(peer) !== "ask") return { ok: false, error: "Codex --unattended cannot take a non-ask mode; run ahub permission codex ask first, or restart without --unattended" };
    let codexSteering = false;
    scope.actionBudgets.revoke(peer);
    startCurrent?.();
    const codex: CodexPeer = adapter!.start.create!({ instance: peer, projectRoot: scope.opts.cwd, stateDir: scope.opts.stateDir, kindConfig: scope.config, permission: scope.permissionMode(peer), mcpServers: [], daemon: DAEMON_PORTS["codex-appserver"]({
      activityServers: codexActivityServers(scope.instanceAccountEnv(peer)?.CODEX_HOME || process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"), executionCwd),
      getModelOverride: () => scope.modelSelection(peer),
      onNativeModelApplied: model => { if (!scope.stopping && scope.bus.peers.get(peer) === codex && isNativeModelToken(model)) {
        try { scope.modelLatches.observeNative(peer, codex, model); } catch { scope.modelLatches.forget(peer); }
        scope.writeStatus();
      } },
      admitAttach: () => scope.membershipAllowed(peer),
      permissionMode: scope.permissionMode(peer),
      ...(scope.declarations[peer] ? { threadSandbox: () => isPlannerOnly(scope.config.roles[peer] ?? []) ? scope.declarations[peer]?.worktree ? "unavailable" as const : "read-only" as const : undefined } : {}),
      actionGate: scope.acpActionGate(peer), onPermission: scope.onPermission,
      onTokens: (added) => void scope.addTokens(peer, added),
      // #683 U1: the same update split into Codex's own kinds, next to the unchanged `tokens` event. One record per update:
      // the id names the hub run, peer and a per-run sequence, so it is unique across restarts. It never carries the native thread: usage telemetry has no session id (docs/events.md).
      onTokenBreakdown: delta => {
        scope.event({ type: "usage", peer, source: "codex_appserver", id: `codex:${scope.runId}:${peer}:${++scope.usageRuntime.codexUsageSeq}`, inputTokens: delta.input, cacheReadTokens: delta.cachedInput,
          outputTokens: delta.output, reasoningTokens: delta.reasoning, totalTokens: delta.total, ...scope.taskAttribution(peer) });
      },
      contextReader: adapter.budget?.context,
      onContext: adapter.budget?.context ? (reading) => scope.contexts.report(peer, reading, scope.contextSession(peer)) : undefined,
      // #215: before the thread's first turn_start, so the planner can tell which turns belong to which thread.
      onThread: (thread, fresh) => { scope.lastCodexThreads.set(peer, thread); scope.event({ type: "native_thread", peer, thread, fresh }); },
      onTurn: (native) => {
        const modelBoundary = scope.modelBoundaries.get(peer);
        if (modelBoundary && modelBoundary.owner === codex) modelBoundary.nativeStarted = true;
        const open = scope.turns.get(peer);
        if (open) scope.turnLog?.native(open.id, native);
        if (scope.factsOn()) scope.factSession(peer, codex.thread); // a new thread is unverified before its first item
      },
      // Turn-free facts (issue #108): its items are the boundaries; a fact goes into the running turn by steer, and
      // the steered input coming back as a user message item is its readback.
      onItem: (item, nativeTurn) => {
        const observation = normalizeCodexObservation(item);
        if (nativeTurn && observation) scope.observeProgress(peer, { ...observation, turn: nativeTurn });
        if (!scope.factsOn()) {
          if (scope.editObservationOn(peer) && item.type === "fileChange") { scope.factSession(peer, codex.thread); scope.factsFor(peer).codexItem(peer, item); }
          return;
        }
        scope.factSession(peer, codex.thread);
        if (item.type === "userMessage") {
          const text = JSON.stringify(item.content ?? "");
          if (text.includes(FACTS_PREFIX)) for (const o of scope.factsFor(peer).pending(peer)) if (text.includes(`[${o.id}]`)) scope.acked(peer, o.id, "steer");
          return;
        }
        scope.factsFor(peer).codexItem(peer, item);
        scope.checkCapability(peer);
        if (codexSteering) return; // one at a time: the next boundary offers what this one could not
        const started = performance.now();
        const offered = scope.offerFor(peer);
        if (!offered) return;
        const ms = Math.round(performance.now() - started);
        codexSteering = true;
        const sent = performance.now();
        void codex.steerText(offered.text).then((outcome) => {
          codexSteering = false;
          // Refused, it never went in: not an unread offer, and the next boundary offers it again. Unanswered, it may
          // have: its readback can still come.
          if (outcome === "refused") scope.factsFor(peer).drop(peer, offered.id);
          scope.event({ type: "fact", peer, id: offered.id, files: offered.files, plans: offered.plans, unknown: offered.unknown, named: offered.named, bytes: offered.bytes, via: "steer", ms, ...(outcome === "accepted" ? { rttMs: Math.round(performance.now() - sent) } : {}), accepted: outcome === "accepted", ...(outcome === "unanswered" ? { unanswered: true } : {}), ...(offered.probe ? { probe: true } : {}), ...(offered.coverage ? { coverage: true } : {}) });
        });
      },
      appPort: scope.declarations[peer] ? scope.instanceAppPort(peer) : scope.opts.codexAppPort,
      proxyPort: scope.declarations[peer] ? 0 : scope.opts.codexProxyPort,
      bin: scope.config.codex_bin,
      // The hub spawns this app-server, so it can give Codex the task tools without touching ~/.codex/config.toml
      // (verified: app-server honours -c mcp_servers.* and the server reaches "ready").
      extraArgs: [
        ["command", '"bun"'],
        ["args", JSON.stringify(["run", scope.SERVER_JS])],
        ["env", `{${Object.entries(scope.toolEnv(peer)).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}}`],
        ...scope.HUB_TOOLS.map((name) => [`tools.${name}.approval_mode`, '"approve"']),
      ].flatMap(([k, v]) => ["-c", `mcp_servers.agent-hub.${k}=${v}`]),
      preamble: scope.sessionRoleContract(peer),
      onUsage: (rateLimits, hard, accountUsage, origin) => { const windows = readNativeQuota(adapter, rateLimits); if (windows) scope.budget.report(peer, windows, hard, Date.now(), accountUsage, origin); },
      usagePause: { current: () => scope.budget.record(peer) !== undefined, subscribe: changed => scope.budget.watchPause(peer, changed) },
      usagePollMs: scope.config.budget.poll_min * 60_000,
      cwd: executionCwd,
      env: { ...scope.ctx.env, ...(scope.instanceAccountEnv(peer) ?? {}) },
      watchdogMs: scope.config.watchdog_ms,
      log: scope.log,
    }) }) as CodexPeer;
    scope.registerModelOwner(codex);
    scope.recoveryTaskPreface(peer);
    await scope.ensurePreface(peer); startCurrent?.();
    try {
      startCurrent?.(); await codex.start(); startCurrent?.();
      scope.bindRecordOwner(codex, executionCwd, () => codex.nativeSession);
      await scope.reconcileNativeStart(peer, codex, startCurrent);
    } catch (error) { await codex.stop().catch(stop => scope.log(`codex stop after a failed start: ${(stop as Error).message}`)); throw error; }
    const proxy = scope.frontendProxyState(peer, codex);
    if (proxy.present && proxy.port === undefined) return { ok: false, error: "frontend proxy state unknown" };
    return { ok: true, ...(proxy.port ? { proxyUrl: proxy.port.url } : {}) };
  };
}

interface LocalWorkerScope {
  readonly activeRouting: () => Routing;
  readonly recoveryActive: () => boolean;
  readonly manualPaused: Set<string>;
  readonly log: (line: string) => void;
  readonly validateLocalChoice: (route: string | undefined, fixedModel: string) => Promise<void>;
  readonly config: HubConfig;
  readonly memory: MemoryClient;
  readonly memoryProject: string;
  readonly actionBudgets: ActionBudgets;
  readonly opts: DaemonOptions;
  readonly sandboxNetwork: SandboxNetwork;
  readonly stopping: boolean;
  readonly bus: Bus;
  readonly classedToolPermission: (peer: string, root: string, title: string, tool: string | undefined, input: unknown, signal: AbortSignal | undefined, current: () => boolean, observe?: ApprovalObserver) => Promise<ToolApproval | undefined>;
  readonly permissionMode: (peer: string) => PermissionMode;
  readonly permissionAnswerEpoch: (peer: string) => number;
  readonly requestPermission: (req: PermissionRequest & { personOnly?: boolean; }, signal?: AbortSignal, observe?: ApprovalObserver, requirePerson?: boolean, lifecycle?: { registered(id: string): void; expired(id: string): void; }) => Promise<PermissionResult>;
  readonly modelSelection: (peer: string) => { model: string | undefined; applied: (nativeModel?: string) => void; rejected: () => void; };
  readonly omni: OmniRoute;
  readonly event: (e: HubEvent) => boolean;
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly tasks: Tasks;
  readonly boundedSafe: (text: string) => boolean;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
  readonly reviewObserverHeld: (peer: PeerId) => boolean;
  readonly runs: RunTracker;
  readonly observeProgress: (peer: PeerId, observation: ToolObservation | undefined, taskId?: string) => void;
  readonly editGuardFor: (peer: PeerId, taskText: string | undefined, turnCurrent: () => boolean) => { read: (file: string, bytes: Buffer<ArrayBufferLike>, full: boolean) => void; write: (file: string) => boolean | undefined; written: (file: string, unverified: boolean | undefined) => void; shell: (command: string) => (() => void) | undefined; } | undefined;
  readonly webEgress: EgressProxy | undefined;
  readonly webAllow: () => string[];
  readonly projectionsFor: (peer: string) => TextProjections;
  readonly runFailed: (peer: PeerId) => void;
  readonly notify: (line: string) => void;
  readonly resolvedProfile: ProjectProfile;
  readonly lifecycleConfig: SdlcConfig;
  readonly invocationRequestSignal: AsyncLocalStorage<{ signal: AbortSignal; current: () => boolean; }>;
  readonly taskOp: (by: string, op: string, a: Record<string, any>, inProcess?: boolean | undefined, piiTurn?: boolean | undefined, toolSocket?: Sock | undefined) => Promise<string>;
  readonly beforeOwnedObserverInput: (peer: PeerId, owner: PeerAdapter, context: OwnedInputContext, envs: readonly Envelope[], reviewerEphemeral?: boolean) => void;
  readonly ownedObserverInputReleased: (peer: PeerId, owner: PeerAdapter, context: OwnedInputContext, envs: readonly Envelope[]) => void;
  readonly titlePreface: (peer: PeerId) => string | undefined;
  readonly scheduledTask: (taskId: number) => boolean | undefined;
  readonly sessionRoleContract: (peer: string) => string;
  readonly registerModelOwner: (owner: PeerAdapter) => void;
  readonly localObserverSessionIds: WeakMap<object, () => string>;
  readonly ownedReviewInputReleasePeers: WeakSet<object>;
  readonly recoveryTaskPreface: (peer: PeerId) => void;
  readonly ensurePreface: (peer: PeerId) => Promise<void>;
  readonly executionOwners: Map<string, { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; }>;
  readonly bindRecordOwner: (owner: PeerAdapter, cwd: string, session: () => string | undefined) => void;
}

export function createDaemonLocalWorker(scope: LocalWorkerScope) {
  return async function localWorkerStart(args: { model?: string; route?: string; mode?: "headless" | "tui"; backend?: "auto" | "dgx" | "mlx"; sessionId?: string; sessionFile?: string; replaceSession?: boolean; fresh?: boolean; unattended?: boolean; providerProfile?: string; }, existing: PeerAdapter | undefined, peer: string, startCurrent: (() => void) | undefined, mute: (p: PeerAdapter) => void, executionCwd: string, adapter: AdapterDefinition): Promise<Record<string, unknown>> {
    const routing = scope.activeRouting();
    // `--model` pins a gateway alias; `--route` selects an in-process policy or a legacy fixed fallback.
    const route = args.model ? undefined : (args.route ?? routing.local.route);
    if (route && route.startsWith("hub/") && !routing.hub_routes?.[route]) return { ok: false, ...(existing && existing.state !== "offline" ? { already: true } : {}), error: `routing.toml has no route "${route}"` };
    const fixedModel = args.model ?? routing.local.fixed_model;
    // A manually paused recovery roster must be reconstructible while its gateway is unavailable.
    // It stays held; holdPeer validates the restored choice before an operator can resume it.
    if (scope.recoveryActive() && scope.manualPaused.has(peer)) scope.log("local: availability deferred while controlled recovery retains its manual pause");
    else await scope.validateLocalChoice(route, fixedModel);
    startCurrent?.();
    // Validation can await network: a queued delivery may have started meanwhile.
    if (existing?.state === "busy") return { ok: false, error: "local is busy; retry when it is idle" };
    if (existing) { mute(existing); await existing.stop(); startCurrent?.(); }
    const capture = scope.config.memory.enabled
      ? new Capture(scope.memory, { project: scope.memoryProject, cwd: executionCwd, deny: scope.config.local.deny })
      : undefined;
    scope.actionBudgets.revoke(peer);
    const shellOptions = { root: executionCwd, projectRoot: scope.opts.cwd, deny: scope.config.local.deny, readOnly: scope.config.data?.readonly, env: { ...proxyEnv(scope.sandboxNetwork), AGENTHUB_PEER_ID: peer } };
    const shellProofs = new ShellExecutionProofs(shellOptions);
    const permit = async (title: string, tool?: string, signal?: AbortSignal, path?: string, observe?: ApprovalObserver, originalPath?: string, input?: unknown, policy?: ShellPermitPolicy): Promise<ToolApproval> => {
      const current = () => !scope.stopping && !signal?.aborted && scope.bus.peers.get(peer) === local;
      if (!current()) return "aborted";
      const classed = await scope.classedToolPermission(peer, executionCwd, title, tool, input, signal, () => scope.bus.peers.get(peer) === local, observe);
      if (classed !== undefined) {
        if (classed !== true) return classed;
        if (!current()) return "aborted";
        shellProofs.ordinary(input, current);
        return true;
      }
      if (scope.stopping || signal?.aborted || scope.bus.peers.get(peer) !== local) return "aborted";
      const proof = tool === "bash" && !policy?.forceAsk ? proveReadOnlyShell(input, shellOptions, current) : undefined;
      if (!current()) return "aborted";
      const selected = scope.permissionMode(peer);
      if (selected === "ask-when-needed" && proof && !policy?.forceAsk) {
        shellProofs.readonly(input, proof, current);
        scope.log(`permission auto-allowed for ${peer}: bash (read-only shell)`);
        observe?.({ source: "automatic", answerEpoch: scope.permissionAnswerEpoch(peer) });
        return current() ? true : "aborted";
      }
      if (!policy?.forceAsk && (selected === "never-ask" || (selected === "ask-when-needed" && !!tool && PI_EDIT_TOOLS.has(tool) && !!path && grantablePath(realPath(executionCwd), path, originalPath, scope.config.protect_instruction_files)))) {
        shellProofs.ordinary(input, current);
        observe?.({ source: "automatic", answerEpoch: scope.permissionAnswerEpoch(peer) });
        return current() ? true : "aborted";
      }
      const picked = await scope.requestPermission({ peer, title, tool, options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" },
      ] }, signal, observe, policy?.forceAsk);
      if (picked.outcome === "expired") return "expired";
      if (scope.stopping || signal?.aborted || scope.bus.peers.get(peer) !== local) return "aborted";
      if (picked.outcome === "cancelled") return false;
      if (picked.optionId !== "allow") return false;
      shellProofs.ordinary(input, current);
      return current() ? true : "aborted";
    };
    startCurrent?.();
    const local: LocalPeer = adapter!.start.create!({ instance: peer, projectRoot: scope.opts.cwd, stateDir: scope.opts.stateDir, kindConfig: scope.config, permission: scope.permissionMode(peer), mcpServers: [], daemon: DAEMON_PORTS["local-worker"]({
      getModelOverride: () => scope.modelSelection(peer),
      cwd: executionCwd,
      omni: scope.omni,
      onUsage: record => scope.event({ type: "usage", peer, source: "omniroute", id: record.id, ...record.usage, ...scope.taskAttribution(peer, record.task), requestedModel: record.requestedModel, ...(record.servedModel ? { servedModel: record.servedModel } : {}), ...(record.provider ? { provider: record.provider } : {}), measuredAt: record.at }),
      admitBudget: async (envs, unit) => scope.tasks.admitExecutionEnvelopes(envs, peer, unit),
      ...(route ? { route } : {}),
      hubRoutes: () => scope.activeRouting().hub_routes ?? {},
      routeEvidencePublic: scope.boundedSafe,
      routeDecisionContext: () => ({ pii: scope.contextPii(peer), private: scope.turns.get(peer)?.private === true, excluded: scope.reviewObserverHeld(peer) }),
      staySwitch: () => scope.activeRouting(),
      onRoute: record => scope.event({ type: "route", peer, ...record }),
      onAdvisor: record => scope.event({ type: "advisor", peer, ...record }),
      onRouteOutcome: record => scope.event({ type: "route_outcome", peer, ...record }),
      onLimit: () => { try { scope.runs.note(peer, { limit: true }); } catch { /* advisory */ } }, // #1054: the worker stopped at its own step or budget ceiling: the run ends `limit`, never `done`
      turnId: () => scope.turns.get(peer)?.id,
      onTool: (observation, task) => scope.observeProgress(peer, observation, task),
      fixedModel: args.model ?? routing.local.fixed_model,
      tools: { deny: scope.config.local.deny, bashNetwork: scope.sandboxNetwork, readAllow: scope.config.local.read_allow, readOnly: scope.config.data?.readonly, permit, shellExecutionCheck: input => shellProofs.check(input),
        editGuard: (task, current) => scope.editGuardFor(peer, task, () => current() && scope.bus.peers.get(peer) === local),
        // #515: `doc_read` exists only when the project opted in. The projections are this worker's execution root's (the hub's own facts and review use the same ones).
        // #515b: `web_fetch` exists only when the project listed a host. A PII turn is refused inside the tool, so the port carries no PII logic of its own.
        ...(scope.webEgress ? { webFetch: { allow: scope.webAllow, proxyUrl: () => scope.webEgress?.url, ...(scope.opts.webFetchTransport ? { fetch: scope.opts.webFetchTransport } : {}) } } : {}),
        ...(scope.config.local.doc_read === true ? { docRead: { projections: () => scope.projectionsFor(peer), piiPaths: () => scope.config.pii?.paths ?? [], piiPatterns: () => scope.activeRouting().signals.pii_patterns } } : {}) },
      // #1054: a turn stopped after two unanswered approvals settles its delivery `completed` (so nothing replays), but the work was not done: it is `failed` evidence, recorded before the idle transition.
      onApprovalStop: reason => { scope.runFailed(peer); scope.notify(reason); },
      ...(capture ? { capture } : {}),
      profile: scope.resolvedProfile,
      sdlcStages: scope.lifecycleConfig.stages,
      sdlcCriteria: scope.lifecycleConfig.mode !== "off",
      sdlcAudit: scope.lifecycleConfig.mode !== "off" && scope.lifecycleConfig.security !== undefined,
      sdlcSurvey: scope.lifecycleConfig.mode !== "off",
      taskWait: taskSweepConfig(scope.config.task_sweep).enabled,
      taskTool: (name, a, turn) => name === "hub_ask" && turn.signal ? scope.invocationRequestSignal.run({ signal: turn.signal, current: () => !turn.signal!.aborted }, () => scope.taskOp(peer, name, a, true, turn.pii)) : scope.taskOp(peer, name, a, true, turn.pii),
      beforeInput: (context, envs) => scope.beforeOwnedObserverInput(peer, local, context, envs),
      inputReleased: (context, envs) => scope.ownedObserverInputReleased(peer, local, context, envs),
      titlePreface: () => scope.titlePreface(peer),
      scheduledTask: scope.scheduledTask,
      turnPolicy: (envs) => {
        const policy = scope.tasks.turnPolicy(envs);
        if (!policy) return undefined;
        return { ...policy, ...(args.model ? { fixedModel: args.model, route: undefined } : args.route ? { route: args.route } : {}) };
      },
      preamble: scope.sessionRoleContract(peer),
      watchdogMs: scope.config.watchdog_ms,
      maxSteps: scope.config.local.max_steps,
      log: scope.log,
    }) }) as LocalPeer;
    scope.registerModelOwner(local);
    scope.localObserverSessionIds.set(local, () => local.observerSessionId);
    scope.ownedReviewInputReleasePeers.add(local);
    scope.recoveryTaskPreface(peer);
    await scope.ensurePreface(peer); startCurrent?.();
    scope.executionOwners.set(peer, { owner: local, cwd: executionCwd });
    scope.bindRecordOwner(local, executionCwd, () => local.observerSessionId);
    scope.bus.add(local);
    startCurrent?.(); await local.start();
    return { ok: true, model: route ? `${route} (fallback ${routing.local.fixed_model})` : (args.model ?? routing.local.fixed_model) };
  };
}
