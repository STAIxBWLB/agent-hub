import type { CapabilityManifest } from "./capabilities.ts";
import type { OmniRoute } from "../omniroute/client.ts";
import { type RoomChat, type RoomInvocationIngress } from "../rooms/service.ts";
import { roomInvocationHash } from "./room-invocations.ts";
import { parseRemotePeerId, roomInvocationArgs, encodeRoomInvocationBody, type RoomReadInvocationRequest } from "../rooms/application.ts";
import { type AsyncLocalStorage } from "node:async_hooks";
import { matchesPolicy } from "./path-policy.ts";
import { type HubEvent, type RoleIdentity } from "./events.ts";
import { type PermissionRequest } from "../adapters/acp.ts";
import { ensureMlx } from "../models/mlx.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type ApprovalObserver } from "../local/tools.ts";
import { type Board, isClosedTaskState } from "./board.ts";
import { HUB } from "./envelope.ts";
import { readShare, shareView } from "./capabilities.ts";
import { invocationApproval, checkArgs, type InvocationLedger, invocationRefusal, requestText, type InvocationOutcome, type InvocationRow } from "./invocations.ts";
import { type Tasks } from "./tasks.ts";
import { screenPii } from "./inference.ts";
import { type Routing } from "./routing.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { newEnvelope, type Envelope, type PeerId } from "./envelope.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { looksSecret } from "@staix/agent-mem";
import { type SourceMeta } from "./sources.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";

export type PermissionResult = { outcome: "answered" | "expired" | "cancelled"; optionId?: string; approvalId?: string };

interface DaemonCapabilityRuntimeScope {
  readonly activeRouting: () => Routing;
  readonly admit: (env: Envelope, parent?: string) => string | undefined;
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly connectionGeneration: (id: string) => string | undefined;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly event: (e: HubEvent) => boolean;
  readonly finishInvocation: (row: InvocationRow, outcome: InvocationOutcome, input?: { body?: string; reason?: string; quarantine?: true; }) => void;
  readonly invocationPaused: (target: PeerId) => boolean;
  readonly invocationRequestSignal: AsyncLocalStorage<{ signal: AbortSignal; current: () => boolean; }>;
  readonly invocations: InvocationLedger;
  readonly invocationTimeoutMs: () => number;
  readonly manifestOf: (id: PeerId) => Promise<CapabilityManifest | undefined>;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly omni: OmniRoute;
  readonly onCampus: () => Promise<boolean>;
  readonly opts: DaemonOptions;
  readonly peerArg: (v: unknown, name: string) => PeerId | undefined;
  readonly requestPermission: (req: PermissionRequest & { personOnly?: boolean; }, signal?: AbortSignal, observe?: ApprovalObserver, requirePerson?: boolean, lifecycle?: { registered(id: string): void; expired(id: string): void; }) => Promise<PermissionResult>;
  readonly roomChat: RoomChat;
  readonly stopping: boolean;
  readonly tasks: Tasks;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
}

export function createDaemonCapabilityRuntime(scope: DaemonCapabilityRuntimeScope) {
  async function screenSourceText(text: string, meta: SourceMeta): Promise<boolean> {
    if (meta.origins.some(origin => origin.kind === "file" && matchesPolicy(scope.opts.cwd, origin.origin, scope.config.pii?.paths ?? []))) return false;
    try { if (looksSecret(text) || scope.activeRouting().signals.pii_patterns.some(pattern => new RegExp(pattern).test(text))) return false; }
    catch { return false; }
    if (!scope.tasks.screenOn()) return true;
    // Reuse the bounded host screen. Oversized/unknown is private, never an unscreened excerpt.
    const verdict = await (scope.opts.piiScreen ?? ((value: string) => screenPii(value, { ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }), onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model })))(text).catch(() => undefined);
    return verdict?.label === "clear";
  }
  const answeringInvocation = (peer: PeerId): boolean => {
    if (scope.invocations.answering(peer)) return true;
    if (!scope.bus.hasInvocationTurn(peer)) return false;
    const request = scope.bus.lastDeliveredTo(peer).find(env => env.kind === "invocation" && env.refs?.invocation === env.id);
    const row = request && scope.invocations.get(request.id);
    return !!row && ["queued", "delivered", "timeout", "needs_review"].includes(row.outcome);
  };
  async function invokeCapability(by: PeerId, a: Record<string, any>, piiTurn: boolean, requireInvoke: () => void, room?: RoomInvocationIngress & { request: RoomReadInvocationRequest }): Promise<string> {
        const invocationRequest = scope.invocationRequestSignal.getStore(), invocationSignal = invocationRequest?.signal;
        if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["peer", "capability", "args", "task"].includes(key))) throw new PreEffectToolRefusal("hub_invoke takes peer, capability, optional args and optional task");
        requireInvoke();
        const remoteTarget = parseRemotePeerId(a.peer);
        if (remoteTarget && room) throw new PreEffectToolRefusal("remote invocations cannot relay another invocation");
        const target = remoteTarget ? a.peer as string : scope.peerArg(a.peer, "peer");
        if (!target) throw new PreEffectToolRefusal("peer is required");
        if (typeof a.capability !== "string" || !/^(command|skill|mcp_tool):[A-Za-z0-9_.:-]{1,64}$/.test(a.capability)) throw new PreEffectToolRefusal("capability must be an id from hub_capabilities, like command:skill:review");
        if (a.task !== undefined && (!Number.isSafeInteger(a.task) || (a.task as number) < 1)) throw new PreEffectToolRefusal("task must be a task id");
        const callerPeer = scope.bus.peers.get(by), callerGeneration = scope.connectionGeneration(by);
        const targetPeer = scope.bus.peers.get(target), targetGeneration = scope.connectionGeneration(target);
        const remoteIdentity = remoteTarget ? scope.roomChat.invocationIdentity(target, by) : undefined;
        if (!room && (!callerPeer || !callerGeneration)) throw new PreEffectToolRefusal("only an attached peer invokes capabilities");
        const boundTask = a.task === undefined ? undefined : scope.board.get(a.task as number);
        const taskBinding = (task: typeof boundTask) => task ? JSON.stringify([task.owner, task.reviewer, task.state, scope.tasks.isPii(task)]) : "";
        const initialTask = taskBinding(boundTask);
        const initialPolicy = JSON.stringify([scope.config.pii, scope.config.local.deny, scope.tasks.screenOn()]);
        const readFacts = (view: { id: string; state: "listed" | "unshared" | "digest-changed"; class: import("./capabilities.ts").SideEffect } | undefined) => {
          const peer = scope.bus.peers.get(target), task = a.task === undefined ? undefined : scope.board.get(a.task as number);
          return {
            caller: by, target, capabilityId: a.capability as string, unattended: !!scope.opts.unattended,
            piiContext: piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by),
            attached: !!peer && peer.state !== "offline", onRoster: !!peer && scope.membershipAllowed(target), paused: scope.invocationPaused(target), held: scope.bus.isHeld(target), pullOnly: peer?.pullOnly === true,
            capability: view ? { id: view.id, state: view.state, class: view.class } : undefined,
            depth: answeringInvocation(by), openByCaller: scope.invocations.countOpenBy("caller", by), openByTarget: scope.invocations.countOpenBy("target", target),
            ...(a.task === undefined ? {} : { task: { id: a.task as number, ok: !!task && (task.owner === by || task.reviewer === by) && !isClosedTaskState(task.state) && task.state !== "backlog", pii: !!task && scope.tasks.isPii(task), reason: `task #${a.task} is not open work of yours` } }),
          };
        };
        const current = () => {
          requireInvoke();
          if (invocationSignal?.aborted || invocationRequest && !invocationRequest.current()) throw new PreEffectToolRefusal("invocation request was abandoned; nothing ran");
          if (room && !room.current()) throw new PreEffectToolRefusal("remote invocation authority changed");
          if (remoteTarget && (!remoteIdentity || !remoteIdentity.current())) throw new PreEffectToolRefusal("remote invocation route changed");
          if (scope.stopping) throw new PreEffectToolRefusal("the hub is stopping; ask again afterwards");
          if (JSON.stringify([scope.config.pii, scope.config.local.deny, scope.tasks.screenOn()]) !== initialPolicy) throw new PreEffectToolRefusal("invocation privacy policy changed while the call was checked; ask again");
          if ((!room && (scope.bus.peers.get(by) !== callerPeer || scope.connectionGeneration(by) !== callerGeneration)) || scope.bus.peers.get(target) !== targetPeer || scope.connectionGeneration(target) !== targetGeneration || taskBinding(a.task === undefined ? undefined : scope.board.get(a.task as number)) !== initialTask) throw new PreEffectToolRefusal("your session, the target session or task scope changed while the call was checked; ask again");
        };
        const lookup = async () => {
          if (!remoteTarget) return (await scope.manifestOf(target))?.capabilities.find(c => c.id === a.capability);
          const pin = readShare(scope.config.invocation?.share)[target]?.[a.capability as string];
          return pin?.class === "read" ? { id: a.capability as string, digest: pin.digest, name: (a.capability as string).slice((a.capability as string).indexOf(":") + 1),
            kind: (a.capability as string).split(":")[0] as "command" | "skill" | "mcp_tool", invoke: "prompt" as const, source: "manual" as const, inputSchema: undefined } : undefined;
        };
        const found = await lookup();
        current();
        const shared = (capability: Awaited<ReturnType<typeof lookup>>) => {
          if (!capability) return undefined;
          if (capability.source !== "manual") return shareView(target, { capabilities: [capability], observedAt: 0 }, readShare(scope.config.invocation?.share))[0];
          const pin = readShare(scope.config.invocation?.share)[target]?.[capability.id];
          return { id: capability.id, state: !pin ? "unshared" as const : pin.digest === capability.digest ? "listed" as const : "digest-changed" as const, class: pin?.class ?? "destructive" as const };
        };
        const view = shared(found);
        const refusal = invocationRefusal(readFacts(view));
        if (refusal) throw new PreEffectToolRefusal(refusal);
        const pinnedDigest = found!.digest, pinnedClass = view!.class;
        if (room && (pinnedClass !== "read" || pinnedDigest !== room.request.digest)) throw new PreEffectToolRefusal("target read capability pin does not match");
        let checked: ReturnType<typeof checkArgs>;
        try { checked = remoteTarget ? { ok: true, args: roomInvocationArgs(a.args ?? {}) } : checkArgs(found!.inputSchema, a.args, found!.invoke === "native"); }
        catch { throw new PreEffectToolRefusal("remote invocation arguments must be bounded flat scalar values"); }
        if (!checked.ok) throw new PreEffectToolRefusal(checked.reason);
        const argText = Object.values(checked.args).filter((v): v is string => typeof v === "string").join("\n");
        const revalidate = async () => {
          current();
          const capability = await lookup();
          current();
          const live = shared(capability), rejected = invocationRefusal(readFacts(live));
          if (rejected) throw new PreEffectToolRefusal(rejected);
          if (!capability || capability.digest !== pinnedDigest || live?.class !== pinnedClass) throw new PreEffectToolRefusal("the capability digest or class changed while the call was checked; ask again");
          if (argText && !scope.boundedSafe(argText)) throw new PreEffectToolRefusal("the arguments match a PII or secret pattern, so they are not sent to another peer");
        };
        if (argText) {
          if (!scope.boundedSafe(argText)) throw new PreEffectToolRefusal("the arguments match a PII or secret pattern, so they are not sent to another peer");
          if (scope.tasks.screenOn()) {
            const verdict = await (scope.opts.piiScreen ?? ((value: string) => screenPii(value, { ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }), onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model })))(argText).catch(() => undefined);
            if (verdict?.label !== "clear") throw new PreEffectToolRefusal("the PII screen did not clear the arguments, so they are not sent to another peer");
          }
        }
        await revalidate();
        current();
        const finalRefusal = () => invocationRefusal(readFacts(shared(found)));
        if (finalRefusal()) throw new PreEffectToolRefusal(finalRefusal()!);
        let approval: string | undefined;
        if (pinnedClass !== "read") {
          const picked = await scope.requestPermission({ peer: by, personOnly: true, tool: "hub_invoke", title: invocationApproval({ caller: by, target, capability: found!.id, digest: pinnedDigest, class: pinnedClass, task: a.task as number, args: checked.args }), options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] }, invocationSignal);
          await revalidate();
          current();
          if (finalRefusal()) throw new PreEffectToolRefusal(finalRefusal()!);
          if (shared(found)?.class !== pinnedClass) throw new PreEffectToolRefusal("the capability class changed during approval; ask again");
          if (picked.outcome !== "answered" || picked.optionId !== "allow" || !picked.approvalId) throw new PreEffectToolRefusal(`invocation approval ${picked.outcome === "expired" ? "expired" : "was denied or cancelled"}; nothing ran`);
          approval = picked.approvalId;
        }
        // The request is sent by the hub, which no limit applies to, so the CALLER is charged: the same per-sender and per-pair limits as a message from it to the target (priority status, never important).
        const limited = room ? undefined : scope.admit(newEnvelope(by, `invoke ${found!.id} ${JSON.stringify(checked.args)}`, { to: [target], kind: "invocation", priority: "status" }));
        if (limited) throw new PreEffectToolRefusal(limited);
        if (room) {
          const prior = scope.invocations.relayByRemote(room.room, room.member, room.request.invocation, "inbound");
          if (prior) {
            if (prior.hash !== room.hash || prior.epoch !== room.epoch || prior.remotePeer !== room.remotePeer || prior.target !== target || prior.capability !== found!.id || prior.digest !== pinnedDigest) throw new PreEffectToolRefusal("remote invocation identity conflicts with its retained binding");
            if (!room.claim()) throw new Error("room: invocation claim unavailable");
            return JSON.stringify({ invocation: prior.local, state: "queued" });
          }
          if (!room.claim()) throw new Error("room: invocation claim unavailable");
        }
        const request = newEnvelope(HUB, "", { to: [target], kind: "invocation", priority: "status" });
        if (room) { request.trace = room.envelope.trace; request.hop = room.envelope.hop; }
        request.body = remoteTarget ? encodeRoomInvocationBody("invocation", { invocation: request.id, capability: found!.id, digest: pinnedDigest, class: "read", depth: 1, args: checked.args })
          : requestText({ caller: by, capabilityId: found!.id, name: found!.name, kind: found!.kind, args: checked.args, id: request.id });
        request.refs = { invocation: request.id, ...(room || remoteTarget ? { invocationRemote: true as const } : {}), ...(a.task === undefined ? {} : { task: String(a.task) }) };
        const input = { id: request.id, trace: request.trace, caller: by, target, capability: found!.id, digest: found!.digest, class: pinnedClass, ...(a.task === undefined ? {} : { task: a.task as number }), args: checked.args, timeoutMs: scope.invocationTimeoutMs(), ...(approval ? { approval } : {}) };
        const row = room ? scope.invocations.openRelay(input, { request: room.request.invocation, direction: "inbound", room: room.room, member: room.member, epoch: room.epoch,
          remotePeer: room.remotePeer, caller: room.envelope.from, target, capability: found!.id, digest: pinnedDigest, hash: room.hash, hop: room.envelope.hop, state: "admitted" })
          : remoteTarget && remoteIdentity ? scope.invocations.openRelay(input, { request: request.id, direction: "outbound", room: remoteIdentity.room, member: remoteIdentity.member, epoch: remoteIdentity.epoch,
            remotePeer: target, caller: by, target: remoteTarget.peer, capability: found!.id, digest: pinnedDigest,
            hash: roomInvocationHash({ id: request.id, trace: request.trace, hop: request.hop, from: by, to: remoteTarget.peer, kind: request.kind, priority: request.priority, body: request.body, ts: request.ts }), hop: request.hop, state: "prepared" })
          : scope.invocations.open(input);
        if (row.task !== null) {
          try { scope.tasks.recordInvocation(row.task, row); }
          catch { scope.invocations.settle(row.id, "refused"); throw new PreEffectToolRefusal("invocation audit unavailable; nothing ran"); }
        }
        scope.event({ type: "invocation", id: row.id, caller: by, target, capability: row.capability, class: row.class, outcome: "queued", ...(row.task === null ? {} : { task: row.task }) });
        try { scope.bus.publish(request); }
        catch (error) { scope.finishInvocation(row, "refused", { reason: "the hub could not queue the request; nothing ran" }); throw new PreEffectToolRefusal(error instanceof Error ? error.message : "the request could not be queued"); }
        return JSON.stringify({ invocation: row.id, state: "queued", note: "the result arrives later as one message from the hub, addressed to you only; do not wait for it in this turn" });
  }

  const invokeRoomCapability = async (input: RoomInvocationIngress, request: RoomReadInvocationRequest) => { await invokeCapability(input.remotePeer, { peer: input.envelope.to, capability: request.capability, args: request.args }, false, () => { if (!input.current()) throw new PreEffectToolRefusal("remote invocation authority changed"); }, { ...input, request }); };

  return {
    invokeRoomCapability,
    screenSourceText,
    invokeCapability,
  };
}
