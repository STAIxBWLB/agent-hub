import { join } from "node:path";
import type { Bus } from "./bus.ts";
import { readClaudeLaunchProof } from "./claude-launch-proof.ts";
import { ConductorHolds } from "./conductor.ts";
import { DeliveryJournal, type JournalDelivery } from "./delivery-journal.ts";
import { HUB, USER, type Envelope, type PeerId } from "./envelope.ts";
import { DIGEST } from "./inference.ts";
import { Limiter, PROJECT_LIMITS, type LimitsConfig } from "./limits.ts";
import { existsSync } from "node:fs";
import { mlxLaunchProblem, type HubConfig } from "./config.ts";
import { readSessions, removeSessions } from "./crash.ts";
import type { DaemonOptions } from "./daemon.ts";
import { sameExternalInstanceBinding, type ExternalInstanceBinding } from "./external-instance.ts";
import type { readInstanceConfig } from "./instance-config.ts";
import { readRecoveryContinuity } from "./recovery-continuity.ts";
import { readRestartSnapshot, restartPath } from "./restart.ts";
import { isFixedBuiltinDefinition, type createProjectAdapterCatalog } from "../adapters/registry.ts";
import type { FrontendProxyPort, PeerAdapter } from "./peers.ts";

interface FrontendProxyScope {
  readonly definitionOf: ReturnType<typeof createProjectAdapterCatalog>["definitionOf"];
}

export function createFrontendProxyState({ definitionOf }: FrontendProxyScope) {
  function frontendProxyState(peer: string, owner: PeerAdapter | undefined): { present: boolean; port: FrontendProxyPort | undefined } {
    if (!owner || !isFixedBuiltinDefinition(definitionOf(peer)) || !("frontendProxy" in owner)) return { present: false, port: undefined };
    return { present: true, port: owner.frontendProxy };
  }
  return frontendProxyState;
}

type ExternalRefusalRow = NonNullable<ReturnType<typeof readInstanceConfig>["declaredExternalInstances"]>[number];

interface StartupRecoveryScope extends FrontendProxyScope {
  readonly opts: DaemonOptions;
  readonly projectId: string;
  readonly config: HubConfig;
  readonly isExternalInstance: (peer: string) => boolean;
  readonly captureExternalBinding: (peer: string) => ExternalInstanceBinding;
  readonly externalRefusedRows: Map<string, ExternalRefusalRow>;
  readonly externalBindings: Map<string, ExternalInstanceBinding>;
  readonly externalSessions: Map<string, string>;
}

export function restoreDaemonStartup(scope: StartupRecoveryScope) {
  const {
    opts, projectId, config, definitionOf, isExternalInstance, captureExternalBinding,
    externalRefusedRows, externalBindings, externalSessions,
  } = scope;
  const recoveryOperation = process.env.AGENTHUB_RECOVERY_OPERATION;
  const restartFilePresent = existsSync(restartPath(opts.stateDir));
  const restored = recoveryOperation
    ? readRestartSnapshot(opts.stateDir, { projectRoot: opts.cwd, projectId, operationId: recoveryOperation })
    : undefined;
  if ((restartFilePresent && !restored) || (recoveryOperation && !restored)) throw new Error("restart state is unreadable, missing, or does not match this project and recovery operation");
  for (const peer of restored?.peers ?? []) if (peer.externalInstance) {
    try {
      if (!isExternalInstance(peer.id) || !sameExternalInstanceBinding(peer.externalInstance, captureExternalBinding(peer.id))) throw new Error("external instance retained binding is unavailable");
    } catch {
      // Preserve historical correlation/integrity while refusing this instance alone. Builtins still restore.
      externalRefusedRows.set(peer.id, { id: peer.id, kind: peer.externalInstance.kind, availability: "refused", refusalCode: "module-refused" });
    }
    externalBindings.set(peer.id, peer.externalInstance);
    if (peer.sessionId) externalSessions.set(peer.id, peer.sessionId);
  }

  // A session record left by a run that never shut down means it crashed (issue #37). A controlled restart has its own.
  const crashed = !recoveryOperation && !restartFilePresent ? readSessions(opts.stateDir) : undefined;
  const piContinuity = readRecoveryContinuity(opts.stateDir, { projectId, projectRoot: opts.cwd });
  // A disposed operation's exact session takes precedence over a stale crash record for this whole startup.
  const archivedPiContinuity = piContinuity.state !== "absent";
  if (config.mlx.enabled === false) {
    const launches = [...(restored?.peers ?? []).filter(peer => definitionOf(peer.id)?.session.restoreOnStart).map(peer => peer.launch), ...(crashed?.peers ?? []).filter(peer => definitionOf(peer.peer)?.session.restoreOnStart && !archivedPiContinuity).map(peer => peer.meta.launch)];
    for (const launch of launches) {
      const problem = mlxLaunchProblem(config, (launch ?? {}) as { backend?: unknown; model?: unknown });
      if (problem) throw new Error(`recorded Pi recovery: ${problem}`);
    }
  }
  // A controlled restart's source may have been cut short before it removed its record: this run is not a crash, and
  // a record left now would make the next ordinary start look like one.
  if (recoveryOperation || restartFilePresent) try { removeSessions(opts.stateDir); } catch { /* nothing to remove */ }
  return { recoveryOperation, restored, crashed, piContinuity, archivedPiContinuity };
}

interface StartupPolicyScope {
  readonly config: HubConfig;
  readonly log: (line: string) => void;
}

export function startupCapabilities({ config, log, peerIdPattern }: StartupPolicyScope & { readonly peerIdPattern: RegExp }) {
  const may = (peer: PeerId, cap: "propose" | "assign" | "remember" | "memory_correct" | "memory_read" | "important" | "spec_read" | "check_run" | "invoke"): boolean => {
    if (peer === USER || peer === HUB || !Object.hasOwn(config.capabilities, peer)) return true;
    const list = config.capabilities[peer];
    return Array.isArray(list) && list.includes(cap);
  };
  const CAPABILITIES = ["propose", "assign", "remember", "memory_correct", "memory_read", "important", "spec_read", "check_run", "invoke"];
  for (const [peer, list] of Object.entries(config.capabilities)) {
    if (!peerIdPattern.test(peer)) log(`capabilities.${peer} is not a peer id; ignored (capabilities is an object of lists, one per peer)`);
    else if (!Array.isArray(list)) log(`capabilities.${peer} is not a list: ${peer} gets no capabilities`);
    else for (const c of list) if (!CAPABILITIES.includes(c)) log(`capabilities.${peer}: ${JSON.stringify(c)} is not a capability (${CAPABILITIES.join(", ")}); it grants nothing`);
  }
  return may;
}

export function startupLimits({ config, log }: StartupPolicyScope) {
  for (const k of Object.keys(config.limits)) if (!(k in PROJECT_LIMITS)) log(`limits.${k} is not a known limit; ignored`);
  const limits = Object.fromEntries(Object.entries(PROJECT_LIMITS).map(([k, fallback]) => {
    const v = config.limits[k as keyof LimitsConfig];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return [k, v];
    log(`limits.${k}: ${JSON.stringify(v)} is not a number of 0 or more; using ${fallback}`);
    return [k, fallback];
  })) as unknown as LimitsConfig;
  const limiter = new Limiter(limits);
  return { limits, limiter };
}

interface StartupAdmissionScope {
  readonly may: ReturnType<typeof startupCapabilities>;
  readonly limiter: Limiter;
  readonly log: StartupPolicyScope["log"];
}

export function startupAdmission({ may, limiter, log }: StartupAdmissionScope) {
  const admit = (env: Envelope, parent?: string): string | undefined => {
    // [FYI] is recorded and costs nobody a turn: nothing to limit.
    if (env.from === USER || env.from === HUB || env.from === DIGEST || env.priority === "fyi") return undefined;
    if (env.priority === "important" && !may(env.from, "important")) {
      log(`capabilities: ${env.from} may not send important messages`);
      return `${env.from} may not send important messages (no "important" in capabilities.${env.from}): send it without [IMPORTANT]`;
    }
    const refused = limiter.admit(env.from, env.to, env.priority, env.body, parent);
    if (refused) log(`limits: ${env.from}: ${refused}`);
    return refused;
  };
  return admit;
}

interface StartupJournalScope {
  readonly opts: DaemonOptions;
  readonly projectId: string;
  readonly instanceId: string;
  readonly recoveryOperation: string | undefined;
  readonly terminalHistoryLimit: ConstructorParameters<typeof DeliveryJournal>[0]["terminalHistoryLimit"];
  readonly crashed: ReturnType<typeof readSessions>;
  readonly startedAt: number;
  readonly crashLostIds: Set<string>;
}

export function openStartupJournal(scope: StartupJournalScope) {
  const { opts, projectId, instanceId, recoveryOperation, terminalHistoryLimit, crashed, startedAt, crashLostIds } = scope;
  const journal = new DeliveryJournal({ file: join(opts.stateDir, "hub.db"), projectRoot: opts.cwd, projectId, instanceId, operationId: recoveryOperation, terminalHistoryLimit });
  // What the crash left in flight, per recipient: opening the journal just marked these needs_review.
  const lost = new Map<PeerId, JournalDelivery[]>();
  if (crashed) for (const d of journal.list()) if (d.state === "needs_review" && d.reason === "daemon stopped during delivery" && d.updatedAt >= startedAt) { lost.set(d.peer, [...(lost.get(d.peer) ?? []), d]); crashLostIds.add(d.id); }
  return { journal, lost };
}

interface StartupSessionHelloScope extends FrontendProxyScope {
  readonly opts: DaemonOptions;
  readonly instanceId: string;
}

export function createStartupSessionHello({ opts, instanceId, definitionOf }: StartupSessionHelloScope) {
  /**
   * agent-hub#1036: whether a tools hello is a distinct session instead of the peer it names. True when the plugin asked for it (`session`: it has no project of its own and inherited this hub's
   * state), or when the name is a Claude channel peer and the hello PRESENTS a launch id that is not the current launch record's. An ABSENT id is never enough: the facts hook, a native
   * helper or a person's own shell connects as the peer with none, and it must keep working (agent-hub#1036 AC4). Everything else keeps its admission as before: codex, kimi, qwen, agent
   * shells without an inherited id, owned ACP peers and the Claude implementer child are not affected.
   */
  const sessionHello = (msg: Record<string, any>): boolean => {
    if (typeof msg.session === "string") return true;
    const peer = String(msg.peer ?? "");
    if (definitionOf(peer)?.transport !== "claude-channel" || definitionOf(peer)?.start.daemonPort === "claude-implementer") return false;
    try { const launch = readClaudeLaunchProof(opts.stateDir, peer, instanceId); return !!launch && typeof msg.launchId === "string" && msg.launchId !== launch.launchId; } catch { return false; }
  };
  return sessionHello;
}

interface StartupHoldsScope {
  readonly opts: DaemonOptions;
  readonly bus: Bus;
  readonly startupCleanup: (() => void | Promise<void>)[];
}

export function restoreStartupHolds({ opts, bus, startupCleanup }: StartupHoldsScope) {
  const manualPaused = new Set<PeerId>(bus.manualPausedPeers()); // recovery never lifts an operator's pause
  const conductorHolds = new ConductorHolds(join(opts.stateDir, "hub.db"));
  startupCleanup.push(() => conductorHolds.close());
  for (const hold of conductorHolds.list()) bus.pause(hold.peer);
  return { manualPaused, conductorHolds };
}
