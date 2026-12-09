import type { OmniRoute } from "../omniroute/client.ts";
import { RoomCommands, type RoomPreview } from "../rooms/commands.ts";
import { RoomChat, type RoomInvocationIngress } from "../rooms/service.ts";
import { RoomInvocations } from "./room-invocations.ts";
import { type RoomReadInvocationRequest } from "../rooms/application.ts";
import { type RoleIdentity } from "./events.ts";
import { ensureMlx } from "../models/mlx.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type Board } from "./board.ts";
import { readShare } from "./capabilities.ts";
import { type InvocationLedger, type InvocationOutcome, type InvocationRow } from "./invocations.ts";
import { type Tasks } from "./tasks.ts";
import { screenPii } from "./inference.ts";
import { type Routing } from "./routing.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { USER, type PeerId } from "./envelope.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { Sock } from "./daemon.ts";

interface DaemonRoomRuntimeScope {
  readonly activeRouting: () => Routing;
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly configRevision: number;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly finishInvocation: (row: InvocationRow, outcome: InvocationOutcome, input?: { body?: string; reason?: string; quarantine?: true; }) => void;
  readonly intervals: NodeJS.Timeout[];
  readonly invocations: InvocationLedger;
  readonly invokeCapability: (by: PeerId, a: Record<string, any>, piiTurn: boolean, requireInvoke: () => void, room?: RoomInvocationIngress & { request: RoomReadInvocationRequest; }) => Promise<string>;
  readonly log: (line: string) => void;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly notify: (line: string) => void;
  readonly omni: OmniRoute;
  readonly onCampus: () => Promise<boolean>;
  readonly opts: DaemonOptions;
  readonly ready: boolean;
  readonly recoveryActive: () => boolean;
  remotePending: (_room: string) => readonly string[];
  remoteQueueChanged: () => void;
  readonly remoteRoster: Set<string>;
  readonly stopping: boolean;
  readonly tasks: Tasks;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
  readonly writeStatus: () => void;
}

export function createDaemonRoomRuntime(scope: DaemonRoomRuntimeScope) {
  const roomInvocations: RoomInvocations = new RoomInvocations({ bus: scope.bus, ledger: scope.invocations, shares: () => readShare(scope.config.invocation?.share), identity: (peer, sender) => roomChat.invocationIdentity(peer, sender),
    target: async (input, request) => { await scope.invokeCapability(input.remotePeer, { peer: input.envelope.to, capability: request.capability, args: request.args }, false, () => { if (!input.current()) throw new PreEffectToolRefusal("remote invocation authority changed"); }, { ...input, request }); },
    safeResult: async (body, current) => {
      const policy = JSON.stringify([scope.config.pii, scope.config.local.deny, scope.tasks.screenOn()]);
      if (!current() || !scope.boundedSafe(body)) return false;
      if (body && scope.tasks.screenOn()) {
        const verdict = await (scope.opts.piiScreen ?? ((text: string) => screenPii(text, { ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }), onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model })))(body).catch(() => undefined);
        if (verdict?.label !== "clear") return false;
      }
      return current() && scope.boundedSafe(body) && policy === JSON.stringify([scope.config.pii, scope.config.local.deny, scope.tasks.screenOn()]);
    }, quarantine: row => scope.finishInvocation(row, "needs_review", { reason: "remote invocation handoff is unconfirmed after restart", quarantine: true }), finish: scope.finishInvocation });
  scope.bus.onInvocationReceipt = (id, state) => roomInvocations.receipt(id, state);
  roomInvocations.reconcile();
  const roomChat: RoomChat = new RoomChat({ bus: scope.bus, cwd: scope.opts.cwd, routing: scope.activeRouting, piiPaths: () => scope.config.pii?.paths ?? [],
    senderPrivate: peer => peer === USER ? false : scope.bus.peers.has(peer) && !peer.includes("@") ? !!scope.turns.get(peer)?.private || scope.contextPii(peer) : undefined,
    taskPrivate: id => { const task = scope.board.get(id); return task ? scope.tasks.isPii(task) : undefined; },
    modelScreenOn: () => scope.tasks.screenOn(),
    screen: scope.opts.piiScreen ?? (text => screenPii(text, { ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }), onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model })),
    policyVersion: () => scope.configRevision,
    limits: () => scope.config.limits,
    notice: value => scope.notify(`room ${value.room}: application capacity reached (${value.count}); resolve incoming uncertainty with ahub room resolve`),
    invocationAuthorization: (env, identity) => roomInvocations.authorization(env, identity), invocation: input => roomInvocations.receive(input),
    roster: ids => { scope.remoteRoster.clear(); for (const id of ids) scope.remoteRoster.add(id); },
    changed: () => { if (scope.ready && !scope.stopping) scope.writeStatus(); },
  });
  scope.remotePending = room => roomChat.pendingIds(room);
  scope.remoteQueueChanged = () => roomChat.queueChanged();
  const roomCommands = new RoomCommands({ stateDir: scope.opts.stateDir, cwd: scope.opts.cwd,
    presence: () => [...scope.bus.peers].filter(([id]) => !id.includes("@") && scope.membershipAllowed(id)).map(([id, peer]) => ({ id, state: peer.state })), chat: roomChat,
    changed: () => { if (scope.ready && !scope.stopping) scope.writeStatus(); },
  });
  // Room crypto/state failure disables only this optional outbound service, never local work.
  scope.bus.onStorageRecovered = () => { if (!scope.stopping) void roomChat.retryPending().catch(() => undefined); };
  void roomCommands.start().catch(() => {
    const failure = roomCommands.unavailable();
    scope.log(`rooms unavailable (${failure?.code ?? "unavailable"}); ${failure?.nextStep ?? "check room storage and restart the hub"}`);
  });
  let roomInboxExpiryFailed = false;
  const roomInboxExpiry = setInterval(() => {
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) return;
    try { roomCommands.expireInbox(); roomInboxExpiryFailed = false; }
    catch { if (!roomInboxExpiryFailed) scope.log("room inbox expiry unavailable"); roomInboxExpiryFailed = true; }
  }, 30_000);
  roomInboxExpiry.unref?.(); scope.intervals.push(roomInboxExpiry);
  const roomTickets = new WeakMap<Sock, { id: string; expires: number; preview: RoomPreview }>();

  return {
    roomInvocations,
    roomChat,
    roomCommands,
    roomTickets,
  };
}
