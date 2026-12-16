// The remote room queues and late receipts of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { REMOTE_QUEUE_TTL_MS, REMOTE_ROOM_CAP, ROOM_EPOCH_ROTATED_REASON, ROOM_PROOF_UNAVAILABLE_REASON, remoteFingerprint, remoteId, type BusHost, type BusState } from "./bus-types.ts";
import type { DeliveryFailureCause } from "./delivery-failure.ts";
import { isInvocationKind, type Envelope, type PeerId } from "./envelope.ts";
import type { PeerAdapter } from "./peers.ts";
import type { JournalDelivery } from "./delivery-journal.ts";
import { parseRemotePeerId } from "../rooms/application.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";

/** The remote room queues and late receipts of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusRemote {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  /** Accepted pending work, including notices withheld from the recovery integrity view. */
  pendingEnvelopes(peer: PeerId): Envelope[] {
    return [...(this.state.queues.get(peer) ?? []), ...[...this.state.deferredHub.values()].filter(e => e.to?.includes(peer))];
  }

  /** Own accepted queue/preparation/active ids, without consulting the host callback. */
  remotePendingIds(room: string): string[] {
    const ids = new Set<string>();
    for (const [peer, queue] of this.state.queues) if ((this.state.remoteQueueRooms.get(peer) ?? this.host.peers.get(peer)?.remoteRoom) === room) for (const env of queue) ids.add(env.id);
    for (const [peer, batch] of this.state.preparing) if ((this.state.remoteQueueRooms.get(peer) ?? this.host.peers.get(peer)?.remoteRoom) === room) for (const env of batch) ids.add(env.id);
    for (const { peer, originals } of this.state.remoteTransport.values()) if ((this.state.remoteQueueRooms.get(peer) ?? this.host.peers.get(peer)?.remoteRoom) === room) for (const env of originals) ids.add(env.id);
    for (const [id, peer] of this.state.activeDeliveries) if ((this.state.remoteQueueRooms.get(peer) ?? this.host.peers.get(peer)?.remoteRoom) === room) for (const env of this.host.journal?.get(id)?.originals ?? []) ids.add(env.id);
    return [...ids];
  }

  /** Remote preflight precedes limiter admission; publication rechecks before effects. */
  checkRemotePublication(env: Envelope): string[] {
    if (env.to?.some(remoteId) && this.host.opts.remotePrivate) {
      try { if (this.host.opts.remotePrivate(env) !== false) env.private = true; }
      catch { env.private = true; }
    }
    const rooms = new Set<string>(), targets = [...new Set((env.to ?? []).filter(remoteId))];
    if (remoteId(env.from) && !parseRemotePeerId(env.from)) throw new PreEffectToolRefusal("invalid remote sender");
    for (const target of targets) {
      const peer = this.host.peers.get(target);
      if (!parseRemotePeerId(target) || !peer?.remoteRoom || !remoteFingerprint(peer.remoteMember)) throw new PreEffectToolRefusal("remote recipient unavailable");
      const bound = this.state.remoteQueueRooms.get(target), member = this.state.remoteQueueMembers.get(target);
      if (this.hasRemoteWork(target) && (!bound || !member || bound !== peer.remoteRoom || member !== peer.remoteMember)) throw new PreEffectToolRefusal("remote queued identity binding changed");
      const ttl = peer.remoteQueueTtlMs ?? REMOTE_QUEUE_TTL_MS;
      if (!Number.isSafeInteger(ttl) || ttl <= 0 || !Number.isSafeInteger(Date.now() + ttl)) throw new PreEffectToolRefusal("remote queue TTL unavailable");
      rooms.add(peer.remoteRoom);
    }
    // ponytail: one original has one stable wire identity. A follow-up may derive
    // stable per-target wire ids and account each delivery separately before fan-out.
    if (targets.length > 1) throw new PreEffectToolRefusal(`remote targets ${targets.slice(0, 64).join(", ")}${targets.length > 64 ? ` and ${targets.length - 64} more` : ""}: send to each remote peer separately`);
    for (const room of rooms) {
      const pending = new Set([...this.remotePendingIds(room), ...(this.state.remoteReservations.get(room) ?? [])]);
      let external: readonly string[];
      try { external = this.host.opts.remotePending?.(room) ?? []; } catch { throw new PreEffectToolRefusal("remote queue unavailable"); }
      if (!Array.isArray(external) || external.length > REMOTE_ROOM_CAP || external.some(id => typeof id !== "string" || id.length < 1 || id.length > 256)) throw new PreEffectToolRefusal("remote queue unavailable");
      for (const id of external) pending.add(id);
      pending.add(env.id);
      if (pending.size > REMOTE_ROOM_CAP) throw new PreEffectToolRefusal("remote room queue is full");
    }
    return [...rooms];
  }

  hasRemoteWork(peer: string, pending?: ReadonlySet<string>): boolean {
    return (this.state.queues.get(peer)?.length ?? 0) > 0 || this.state.preparing.has(peer) || [...this.state.activeDeliveries.values()].includes(peer) || [...this.state.remoteTransport.values()].some(value => value.peer === peer) || (pending ?? new Set(this.host.journal?.pendingPeers() ?? [])).has(peer);
  }

  remoteBindingSnapshot(values: ReadonlyMap<string, string>): Record<string, string> {
    if (!values.size) return {};
    const pending = new Set(this.host.journal?.pendingPeers() ?? []);
    return Object.fromEntries([...values].filter(([peer]) => this.hasRemoteWork(peer, pending)));
  }

  remoteMemberSnapshot(): Record<string, string> { return this.remoteBindingSnapshot(this.state.remoteQueueMembers); }

  remoteRoomSnapshot(): Record<string, string> { return this.remoteBindingSnapshot(this.state.remoteQueueRooms); }

  remoteExpirySnapshot(): Record<string, Record<string, number>> {
    const snapshot: Record<string, Record<string, number>> = {};
    for (const [peer, expiries] of this.state.remoteQueueExpires) {
      const pending = new Set([...(this.state.queues.get(peer) ?? []), ...(this.state.preparing.get(peer) ?? [])].map(env => env.id));
      for (const { peer: target, originals } of this.state.remoteTransport.values()) if (target === peer) for (const env of originals) pending.add(env.id);
      for (const [id, target] of this.state.activeDeliveries) if (target === peer) for (const env of this.host.journal?.get(id)?.originals ?? []) pending.add(env.id);
      // Uncertainty is still pending work. Keep its known TTL through checkpoints,
      // using unresolved rows only, never completed delivery history.
      for (const row of this.host.journal?.unresolved(peer) ?? []) for (const env of row.originals) pending.add(env.id);
      for (const id of expiries.keys()) if (!pending.has(id)) expiries.delete(id);
      if (expiries.size) snapshot[peer] = Object.fromEntries(expiries);
      else this.state.remoteQueueExpires.delete(peer);
    }
    return snapshot;
  }

  /** Metadata-only timer hint; an unknown retained deadline/binding is due immediately. */
  nextRemoteExpiry(): number | undefined {
    let next: number | undefined;
    for (const [peer, queue] of this.state.queues) {
      if (!remoteId(peer) || !queue.length) continue;
      if (!this.state.remoteQueueRooms.has(peer) || !this.state.remoteQueueMembers.has(peer)) return Date.now();
      const expiries = this.state.remoteQueueExpires.get(peer);
      for (const env of queue) {
        const expiry = expiries?.get(env.id);
        if (expiry === undefined) return Date.now();
        next = next === undefined ? expiry : Math.min(next, expiry);
      }
    }
    return next;
  }

  /** Expiry is a durable uncertain outcome, never a silent retry/drop or a fresh timestamp. */
  expireRemoteQueues(now = Date.now()): number {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid remote queue clock");
    if (!this.host.journal || this.state.closed) return 0; // Without a journal there is no durable sink for uncertain work.
    const expired = [...this.state.queues].filter(([peer]) => remoteId(peer)).flatMap(([peer, queue]) => queue.filter(env => {
      const expiry = this.state.remoteQueueExpires.get(peer)?.get(env.id);
      return this.state.remoteQueueRooms.get(peer) === undefined || this.state.remoteQueueMembers.get(peer) === undefined || expiry === undefined || expiry <= now;
    }).map(env => ({ peer, env })));
    if (!expired.length) return 0;
    const queues = new Map([...this.state.queues].map(([peer, queue]) => [peer, [...queue]]));
    const expiries = new Map([...this.state.remoteQueueExpires].map(([peer, values]) => [peer, new Map(values)]));
    const held = [...this.state.recoveryHeldPeers], outcomes = this.state.pendingOutcomes.length;
    try {
      for (const { peer, env } of expired) {
        const queue = this.state.queues.get(peer)!;
        const index = queue.findIndex(item => item.id === env.id);
        if (index >= 0) queue.splice(index, 1);
        const known = this.state.remoteQueueExpires.get(peer)?.has(env.id);
        const failureCause: DeliveryFailureCause = known && this.state.remoteQueueRooms.has(peer) && this.state.remoteQueueMembers.has(peer) ? "timeout" : "push error";
        this.state.remoteQueueExpires.get(peer)?.delete(env.id);
        this.state.pendingOutcomes.push({ id: crypto.randomUUID(), peer, state: "needs_review", createdAt: now, originals: [env], out: [env], failureCause, reason: !known ? "remote queue expiry unavailable after restore" : !this.state.remoteQueueRooms.has(peer) ? "remote queue room binding unavailable after restore" : !this.state.remoteQueueMembers.has(peer) ? "remote queue member binding unavailable after restore" : "remote queue expired before recipient admission" });
      }
      this.host.persist();
    } catch (error) {
      for (const [peer, before] of queues) this.state.queues.get(peer)!.splice(0, this.state.queues.get(peer)!.length, ...before);
      this.state.remoteQueueExpires.clear(); for (const [peer, values] of expiries) this.state.remoteQueueExpires.set(peer, values);
      this.state.recoveryHeldPeers.clear(); for (const peer of held) this.state.recoveryHeldPeers.add(peer);
      this.state.pendingOutcomes.length = outcomes;
      throw error;
    }
    this.host.onQueues?.();
    return expired.length;
  }

  /** A room may acknowledge local admission only with a live, known-available journal. */
  deliveryJournalAvailable(): boolean { return this.host.journal !== undefined && !this.host.storageError && !this.state.closed; }

  /** Explicit person disposition metadata only, never inferred from transport completion. */
  remoteDisposition(deliveryId: string): "completed" | "retry" | "discard" | undefined {
    const resolution = this.host.journal?.resolution(deliveryId);
    return resolution?.actor === "user" ? resolution.action : undefined;
  }

  /** A late signed queue receipt is evidence for the person; it never auto-settles uncertainty. */
  noteLateRemoteReceipt(peer: string, deliveryId: string, outcome: "completed" | "failed_safe"): boolean {
    if ((outcome !== "completed" && outcome !== "failed_safe") || !parseRemotePeerId(peer) || !this.host.peers.get(peer)?.remoteRoom || !this.host.journal || this.host.storageError || this.state.closed) return false;
    const row = this.host.journal.get(deliveryId), adapter = this.host.peers.get(peer)!;
    if (!row || row.peer !== peer || row.state !== "needs_review" || this.state.remoteQueueRooms.get(peer) !== adapter.remoteRoom || this.state.remoteQueueMembers.get(peer) !== adapter.remoteMember) return false;
    const reason = outcome === "completed" ? "late signed completed receipt: remote queue admitted; remains needs_review" : "late signed failed_safe receipt; remains needs_review";
    if (row.reason !== reason) this.host.journal.transition(row.id, "needs_review", reason, row.revision);
    this.host.onQueues?.();
    return true;
  }

  /** Settle an active or held remote row only when the current room adapter owns this receipt path. */
  settleRemoteReceipt(source: PeerAdapter, deliveryId: string, outcome: "completed" | "failed_safe", reason: string, currentGuard: () => boolean): boolean {
    const peer = source.id;
    if ((outcome !== "completed" && outcome !== "failed_safe") || !parseRemotePeerId(peer) || this.host.peers.get(peer) !== source ||
        !source.remoteRoom || !remoteFingerprint(source.remoteMember) || !this.host.journal || this.host.storageError || this.state.closed) return false;
    if (this.state.remoteQueueRooms.get(peer) !== source.remoteRoom || this.state.remoteQueueMembers.get(peer) !== source.remoteMember) return false;
    const row = this.host.journal.get(deliveryId);
    if (!row || row.peer !== peer || !["needs_review", "dispatching", "accepted"].includes(row.state) || row.originals.length !== 1 || row.originals[0]?.to?.includes(peer) !== true || this.host.journal.resolution(deliveryId)) return false;
    if (row.state === "needs_review" && row.originals.some(isInvocationKind)) return false;
    const activeOwner = this.state.activeDeliveries.get(deliveryId);
    if (activeOwner !== undefined && activeOwner !== peer) return false;
    try { if (currentGuard() !== true) return false; } catch { return false; }
    try {
      if (outcome === "completed") this.host.journal.completeRemoteReceipt(row.id, peer, row.revision, reason);
      else this.host.journal.failRemoteReceipt(row.id, peer, row.revision, reason);
    } catch (error) {
      if (error instanceof Error && /stale delivery revision|already has a person disposition|not unresolved/.test(error.message)) return false;
      this.host.storageError = "delivery journal unavailable";
      this.host.onQueues?.();
      return false;
    }
    this.state.activeDeliveries.delete(row.id);
    this.state.remoteTransport.delete(row.id);
    for (const env of row.originals) {
      this.state.attempts.delete(`${peer}:${env.id}`);
      this.state.remoteQueueExpires.get(peer)?.delete(env.id);
    }
    if (row.state !== "needs_review") for (const env of row.originals) if (isInvocationKind(env)) {
      try { this.host.onInvocationReceipt?.(env.id, outcome); } catch { /* the durable room receipt remains settled */ }
    }
    this.host.refreshRecoveryHold(peer);
    this.host.emit({ t: "remote_delivery_settled", peer, deliveryId: row.id, outcome });
    this.host.onQueues?.();
    void this.host.drain(peer);
    return true;
  }

  /** A typed room refusal before durable queue admission is safe to retry without failure accounting. */
  requeueRemoteNotSent(source: PeerAdapter, deliveryId: string): boolean {
    const peer = source.id;
    if (!parseRemotePeerId(peer) || this.host.peers.get(peer) !== source || !source.remoteRoom ||
        !remoteFingerprint(source.remoteMember) || !this.host.journal || this.host.storageError || this.state.closed ||
        this.state.remoteQueueRooms.get(peer) !== source.remoteRoom || this.state.remoteQueueMembers.get(peer) !== source.remoteMember ||
        this.state.activeDeliveries.get(deliveryId) !== peer) return false;
    const row = this.host.journal.get(deliveryId);
    if (!row || row.peer !== peer || row.state !== "dispatching" || row.originals.length !== 1) return false;
    const env = row.originals[0]!;
    if (env.to?.includes(peer) !== true) return false;
    const expiry = this.state.remoteQueueExpires.get(peer)?.get(env.id);
    if (expiry === undefined || expiry <= Date.now()) {
      this.host.deliveryReceipt(peer, { id: deliveryId, state: "needs_review", failureCause: expiry === undefined ? "push error" : "timeout", reason: expiry === undefined ? "remote queue expiry unavailable after restore" : "remote queue expired before recipient admission" });
      return true;
    }
    const queue = this.state.queues.get(peer) ?? [], beforeQueue = [...queue];
    if (queue.some(item => item.id === env.id)) return false;
    try {
      this.host.journal.transaction(() => {
        this.host.journal!.transition(deliveryId, "queued", "room transport confirmed not sent", row.revision);
        queue.unshift(env);
        this.state.queues.set(peer, queue);
        this.host.persist();
      });
    } catch {
      queue.splice(0, queue.length, ...beforeQueue);
      if (!beforeQueue.length && !this.state.queues.has(peer)) this.state.queues.delete(peer);
      this.host.storageError = "delivery journal unavailable";
      this.host.onQueues?.();
      return false;
    }
    this.state.activeDeliveries.delete(deliveryId);
    this.state.remoteTransport.delete(deliveryId);
    this.host.refreshRecoveryHold(peer);
    this.host.onQueues?.();
    return true;
  }

  /** Host-only recovery port: expose one matching room original for proof revalidation. */
  remoteDeliveryEnvelope(source: PeerAdapter, deliveryId: string): Envelope | undefined {
    const peer = source.id;
    if (this.host.peers.get(peer) !== source || !parseRemotePeerId(peer) || !source.remoteRoom || !remoteFingerprint(source.remoteMember) ||
        this.state.remoteQueueRooms.get(peer) !== source.remoteRoom || this.state.remoteQueueMembers.get(peer) !== source.remoteMember ||
        !this.host.journal || this.host.storageError || this.state.closed) return undefined;
    const row = this.host.journal.get(deliveryId), original = row?.originals[0];
    if (!row || row.peer !== peer || !["needs_review", "dispatching", "accepted"].includes(row.state) || this.host.journal.resolution(deliveryId) || row.originals.length !== 1 || original?.to?.includes(peer) !== true) return undefined;
    return structuredClone(original);
  }

  /** Current host admission for sending remote work, separate from immutable room trust proof. */
  remoteSendAllowed(source: PeerAdapter): boolean {
    const peer = source.id;
    if (!parseRemotePeerId(peer) || this.host.peers.get(peer) !== source || !source.remoteRoom || !remoteFingerprint(source.remoteMember) ||
        !this.host.journal || this.host.storageError || this.state.closed || this.state.recoveryHeld ||
        this.state.remoteQueueRooms.get(peer) !== source.remoteRoom || this.state.remoteQueueMembers.get(peer) !== source.remoteMember) return false;
    try {
      return this.host.isRostered(peer) && !this.state.paused.has(peer) && !this.state.manualPaused.has(peer) && this.host.opts.deliveryHeld?.(peer) !== true;
    } catch { return false; }
  }

  holdRemoteDeliveryMetadata(peer: PeerId, row: JournalDelivery, reason: string): boolean {
    try { this.host.journal!.transition(row.id, "needs_review", reason, row.revision, row.failureCause ?? "push error"); }
    catch (error) {
      if (error instanceof Error && /stale delivery revision|unknown delivery|already has a person disposition/.test(error.message)) return false;
      this.host.storageError = "delivery journal unavailable";
      this.host.onQueues?.();
      return false;
    }
    this.state.activeDeliveries.delete(row.id);
    if (this.state.remoteTransport.get(row.id)?.peer === peer) this.state.remoteTransport.delete(row.id);
    this.host.refreshRecoveryHold(peer);
    this.host.onQueues?.();
    void this.host.drain(peer);
    return true;
  }

  /** Hold a remote row for human inspection when its durable intent or delivery proof is unavailable. */
  holdRemoteMissingIntent(source: PeerAdapter, deliveryId: string, currentGuard: () => boolean, origin: "restored" | "known-not-sent" | "proof-unavailable" = "restored"): boolean {
    if (origin !== "restored" && origin !== "known-not-sent" && origin !== "proof-unavailable") return false;
    const peer = source.id;
    if (!parseRemotePeerId(peer) || this.host.peers.get(peer) !== source || !source.remoteRoom || !remoteFingerprint(source.remoteMember) ||
        !this.host.journal || this.host.storageError || this.state.closed ||
        this.state.remoteQueueRooms.get(peer) !== source.remoteRoom || this.state.remoteQueueMembers.get(peer) !== source.remoteMember) return false;
    const row = this.host.journal.get(deliveryId);
    if (!row || row.peer !== peer || !["dispatching", "accepted", ...(origin === "proof-unavailable" ? ["needs_review"] : [])].includes(row.state) || row.originals.length !== 1 ||
        row.originals[0]?.to?.includes(peer) !== true || this.host.journal.resolution(deliveryId)) return false;
    if (origin === "proof-unavailable" && row.originals.some(isInvocationKind)) return false;
    if (origin === "known-not-sent") {
      if (this.state.activeDeliveries.get(deliveryId) !== peer) return false;
    } else if (origin === "restored") {
      if (this.state.activeDeliveries.has(deliveryId) || this.state.remoteTransport.has(deliveryId)) return false;
    } else {
      const activeOwner = this.state.activeDeliveries.get(deliveryId), transportOwner = this.state.remoteTransport.get(deliveryId)?.peer;
      if (activeOwner !== undefined && activeOwner !== peer || transportOwner !== undefined && transportOwner !== peer) return false;
    }
    try { if (currentGuard() !== true) return false; } catch { return false; }
    if (origin === "proof-unavailable" && row.state === "needs_review") return true;
    const reason = origin === "restored"
      ? `room durable intent unavailable after restart; inspect ahub queue show ${deliveryId}`
      : origin === "known-not-sent"
        ? `room not-sent checkpoint unavailable; inspect ahub queue show ${deliveryId}`
        : `${ROOM_PROOF_UNAVAILABLE_REASON} ${deliveryId}`;
    return this.holdRemoteDeliveryMetadata(peer, row, reason);
  }

  /** Host-only quarantine when a signed room outcome belongs to an invalidated recipient tuple. */
  holdInvalidatedRemoteOutcome(peerId: string, deliveryId: string, expectedRoom: string, expectedMember: string, currentGuard: () => boolean): boolean {
    // Exact equality below inherits the room bound enforced at add/loadSnapshot.
    if (!parseRemotePeerId(peerId) || typeof expectedRoom !== "string" || !expectedRoom ||
        !remoteFingerprint(expectedMember) || !this.host.journal || this.host.storageError || this.state.closed ||
        this.state.remoteQueueRooms.get(peerId) !== expectedRoom || this.state.remoteQueueMembers.get(peerId) !== expectedMember) return false;
    const row = this.host.journal.get(deliveryId);
    if (!row || row.peer !== peerId || !["dispatching", "accepted"].includes(row.state) || row.originals.length !== 1 ||
        row.originals[0]?.to?.includes(peerId) !== true || this.host.journal.resolution(deliveryId) ||
        this.state.activeDeliveries.has(deliveryId) || this.state.remoteTransport.has(deliveryId)) return false;
    try { if (currentGuard() !== true) return false; } catch { return false; }
    return this.holdRemoteDeliveryMetadata(peerId, row, `room recipient proof no longer current after restart; inspect ahub queue show ${deliveryId}`);
  }

  /** Person-authorized epoch change: hold metadata only, without cancellation, replay or completion. */
  holdRemoteEpochRotated(peerId: string, deliveryId: string, expectedRoom: string, expectedMember: string, currentGuard: () => boolean): boolean {
    if (!parseRemotePeerId(peerId) || typeof expectedRoom !== "string" || !expectedRoom || !remoteFingerprint(expectedMember)
      || !this.host.journal || this.host.storageError || this.state.closed
      || this.state.remoteQueueRooms.get(peerId) !== expectedRoom || this.state.remoteQueueMembers.get(peerId) !== expectedMember) return false;
    const row = this.host.journal.get(deliveryId), reason = `${ROOM_EPOCH_ROTATED_REASON} ${deliveryId}`;
    if (!row || row.peer !== peerId || row.originals.length !== 1 || row.originals[0]?.to?.includes(peerId) !== true
      || this.host.journal.resolution(deliveryId)) return false;
    const active = this.state.activeDeliveries.get(deliveryId), transport = this.state.remoteTransport.get(deliveryId)?.peer;
    if (active !== undefined && active !== peerId || transport !== undefined && transport !== peerId) return false;
    if (!["dispatching", "accepted", "needs_review"].includes(row.state)) return false;
    if (row.state === "needs_review" && row.reason !== reason && row.reason !== `${ROOM_PROOF_UNAVAILABLE_REASON} ${deliveryId}`) return false;
    try { if (currentGuard() !== true) return false; } catch { return false; }
    if (row.state === "needs_review" && row.reason === reason) return true;
    return this.holdRemoteDeliveryMetadata(peerId, row, reason);
  }

  /** Resume the same delivery after the host revalidates its durable outbox proof. */
  resumeRemotePending(source: PeerAdapter, deliveryId: string, state: "dispatching" | "accepted" | "needs_review", currentGuard: () => boolean): boolean {
    const peer = source.id;
    const journal = this.host.journal;
    if (!journal || !this.remoteSendAllowed(source)) return false;
    const row = journal.get(deliveryId), env = row?.originals[0], expiry = env && this.state.remoteQueueExpires.get(peer)?.get(env.id);
    if (!row || row.peer !== peer || !["dispatching", "accepted", "needs_review"].includes(row.state) || row.originals.length !== 1 || env?.to?.includes(peer) !== true || journal.resolution(deliveryId) || !env || expiry === undefined || expiry <= Date.now()) return false;
    if (row.state === "needs_review" && row.originals.some(isInvocationKind)) return false;
    if (state === "needs_review") return false;
    if ([...(this.state.queues.get(peer) ?? [])].some(item => item.id === env.id)) return false;
    if ([...this.state.activeDeliveries].some(([id, owner]) => owner === peer && id !== deliveryId)) return false;
    if ([...this.state.remoteTransport].some(([id, active]) => active.peer === peer && id !== deliveryId)) return false;
    try { if (currentGuard() !== true) return false; } catch { return false; }
    try {
      // Store and journal commit independently. An already-active journal row is
      // authoritative; a different Store state must not strand or downgrade it.
      if (row.state === "needs_review") journal.transition(deliveryId, state, "room outbox proof confirmed pending", row.revision);
    }
    catch {
      this.host.storageError = "delivery journal unavailable";
      this.host.onQueues?.();
      return false;
    }
    this.state.activeDeliveries.set(deliveryId, peer);
    this.state.remoteTransport.set(deliveryId, { peer, originals: row.originals });
    this.host.refreshRecoveryHold(peer);
    this.host.onQueues?.();
    void this.host.drain(peer);
    return true;
  }
}
