import { type ActionBudgets } from "./action-policy.ts";
import { type ActivityRing } from "./activity.ts";
import { jcodeToolCeilingCause, jcodeVersionAsync, type JcodePeer } from "../adapters/jcode.ts";
import { jcodeMcpReady } from "../cli/jcode-mcp.ts";
import { DAEMON_PORTS, isFixedBuiltinDefinition } from "../adapters/registry.ts";
import { type AcpPeer } from "../adapters/acp.ts";
import { type CodexPeer } from "../adapters/codex-appserver.ts";
import { type Board } from "./board.ts";
import { type DaemonProjectContext } from "./project.ts";
import { type Tasks } from "./tasks.ts";
import { type Routing } from "./routing.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { type PermissionMode } from "./permission-mode.ts";
import { readNativeContext } from "./context-window.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { HubEvent } from "./events.ts";
import type { actionGate } from "./action-enforce.ts";
import type { Budget } from "./budget.ts";
import type { ContextWindows } from "./context-window.ts";
import type { OmniRoute } from "../omniroute/client.ts";
import type { PermissionRequest } from "../adapters/acp.ts";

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
  readonly toolEnv: (peer: PeerId, deliveryOnly?: boolean) => { AGENTHUB_STATE_DIR: string; AGENTHUB_PROJECT_DIR: string; AGENTHUB_MODE: string; AGENTHUB_PEER_ID: string; AGENTHUB_DELIVERY_ONLY?: string | undefined; };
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
