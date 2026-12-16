// The delivery lifecycle, invocation rows and queueing of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { REMOTE_QUEUE_TTL_MS, ReviewInputHandoffError, SEEN_CAP, remoteId, type BusHost, type BusState } from "./bus-types.ts";
import type { DeliveryFailureCause } from "./delivery-failure.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import { HUB, type Envelope, type PeerId } from "./envelope.ts";
import type { QueuePressure } from "./queue-backpressure.ts";

/** The delivery lifecycle, invocation rows and queueing of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusDelivery {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  /**
   * #445 C2: whether the peer's current turn is one that holds an invocation request. With a journal that is a delivery of the peer's own that has not reached a
   * terminal receipt and whose payload holds the request (the receipt paths delete it from `activeDeliveries`); without one it is the peer being busy, which is the
   * best the bus can know (the daemon always has a journal). A steer is never sent into such a turn (the two steer sites and `steerQueued` ask this first): an adapter answers the highest-hop envelope of
   * everything its turn holds, and a steered one would become what the answer names instead of the request.
   */
  invocationTurnOpen(peer: PeerId): boolean {
    if (!this.host.journal) return this.host.stateOf(peer) === "busy" && [...(this.state.lastDelivery.get(peer)?.out ?? []), ...(this.state.lastPulled.get(peer)?.out ?? [])].some((e) => e.kind === "invocation");
    for (const [deliveryId, owner] of this.state.activeDeliveries) {
      if (owner === peer && this.host.journal.get(deliveryId)?.out.some((e) => e.kind === "invocation")) return true;
    }
    return false;
  }

  releaseInvocation(id: string): void { this.state.invocationDeliveries.delete(id); }

  invocationUncertain(id: string): boolean {
    const delivery = this.state.invocationDeliveries.get(id), row = delivery && this.host.journal?.get(delivery);
    return !!row && (row.state === "needs_review" || ["dispatching", "accepted"].includes(row.state) && !this.state.activeDeliveries.has(row.id));
  }

  /** Hold the existing delivery rather than cancelling native work or replaying an uncertain effect. */
  holdInvocation(id: string, reason: string, target?: PeerId, failureCause?: DeliveryFailureCause): void {
    const delivery = this.state.invocationDeliveries.get(id), row = delivery && this.host.journal?.get(delivery);
    if (!row || !this.host.journal) {
      this.host.storageError = "uncertain invocation delivery evidence unavailable; inspect the invocation ledger before recovery";
      if (target) this.state.recoveryHeldPeers.add(target);
      this.host.onQueues?.();
      return;
    }
    this.host.journal.transition(row.id, "needs_review", reason, undefined, failureCause ?? row.failureCause ?? "turn aborted");
    this.state.activeDeliveries.delete(row.id);
    this.state.recoveryHeldPeers.add(row.peer);
    this.host.onQueues?.();
  }

  /** The envelopes most recently handed to a peer, used to distinguish a received request from an unread queue. */
  lastDeliveredTo(peer: PeerId): Envelope[] {
    return this.state.lastPulled.get(peer)?.out ?? this.state.lastDelivery.get(peer)?.out ?? [];
  }

  /** A confirmed new native session invalidates only this session's current-input cache; durable named-parent rows remain. */
  resetLastDelivery(peer: PeerId): void { this.state.lastDelivery.delete(peer); this.state.lastPulled.delete(peer); this.host.opts.activity?.(peer, undefined); }

  /**
   * Take back an envelope that has not been delivered yet (a request that has expired). True when it was removed from a
   * queue now; an envelope whose steer is still in flight is not in any queue, so its id is remembered and it is
   * dropped if the refused steer tries to queue it later.
   */
  withdraw(envelopeId: string): boolean {
    this.markWithdrawn(envelopeId);
    let removed = this.state.deferredHub.delete(envelopeId);
    for (const queue of this.state.queues.values()) {
      const i = queue.findIndex((e) => e.id === envelopeId);
      if (i !== -1) { queue.splice(i, 1); removed = true; }
    }
    if (removed) this.host.onQueues?.();
    this.host.persist();
    return removed;
  }

  /** Revoke pending feed copies only; accepted/dispatching journal records and native turns are untouched. */
  revokeSupervision(peer: PeerId): number {
    const queue = this.state.queues.get(peer);
    let removed = 0;
    for (const [id, env] of this.state.deferredHub) {
      if (!env.refs?.supervision || !env.to?.includes(peer)) continue;
      const remaining = env.to.filter(target => target !== peer);
      if (remaining.length) this.state.deferredHub.set(id, { ...env, to: remaining });
      else this.state.deferredHub.delete(id);
      removed++;
    }
    if (!queue && !this.state.preparing.has(peer)) { if (removed) this.host.persist(); return removed; }
    const discarded = new Set<string>();
    for (let i = (queue?.length ?? 0) - 1; i >= 0; i--) {
      const env = queue![i]!;
      if (env.from !== HUB || !env.refs?.supervision) continue;
      queue!.splice(i, 1);
      removed++;
      discarded.add(env.id);
      this.markWithdrawn(env.id);
      this.discardQueued(peer, env, "supervision role or feed revoked");
    }
    for (const env of this.state.preparing.get(peer) ?? []) {
      if (env.from !== HUB || !env.refs?.supervision || discarded.has(env.id)) continue;
      this.markWithdrawn(env.id);
      this.discardQueued(peer, env, "supervision role or feed revoked during preparation");
      removed++;
    }
    if (removed) { this.host.persist(); this.host.onQueues?.(); }
    return removed;
  }

  discardQueued(peer: PeerId, env: Envelope, reason: string): void {
    if (this.host.journal) this.state.pendingOutcomes.push({ id: crypto.randomUUID(), peer, state: "discarded", createdAt: Date.now(), originals: [env], out: [], reason });
    this.host.emit({ t: "stale", env, peer, reason });
  }

  memoryDelivery(peer: PeerId, id: string, out: Envelope[], field: "rendered" | "delivered", originals: Envelope[] = out): void {
    if (remoteId(peer) || this.host.opts.reviewObserverInputExcluded?.(peer, originals) === true || [...out, ...originals].some(env => isReviewObserverExcluded(env) || env.private || remoteId(env.from) || env.to?.some(remoteId))) return;
    try { this.host.onMemoryDelivery?.(peer, id, out, field); } catch { /* optional telemetry never alters delivery */ }
  }

  rememberReviewParents(peer: PeerId, originals: Envelope[], requireAttached = true): void {
    for (const env of originals) if ((!requireAttached || !this.state.closed && this.host.peers.has(peer) && this.host.stateOf(peer) !== "offline") && isReviewObserverExcluded(env)) {
      const parents = this.state.reviewParents.get(peer) ?? new Map<string, string>();
      parents.set(env.id, (env.refs?.reviewPackage ?? env.refs?.reviewResponse)!);
      if (parents.size > 128) parents.delete(parents.keys().next().value!);
      this.state.reviewParents.set(peer, parents);
    }
  }

  delivered(peer: PeerId, originals: Envelope[], deliveryId?: string): void {
    this.rememberReviewParents(peer, originals);
    try { this.host.onDelivered?.(peer, originals, deliveryId); } catch { /* observation must never affect delivery settlement */ }
  }

  deliveryFailed(peer: PeerId): void {
    try { this.host.onDeliveryFailed?.(peer); } catch { /* observation must never affect delivery settlement */ }
  }

  noteSteering(peer: PeerId, originals: Envelope[]): void {
    try { this.host.onSteering?.(peer, originals); } catch { /* metadata observation cannot alter the steer attempt */ }
  }

  beforeReviewInputHandoff(peer: PeerId, originals: Envelope[]): void {
    try { this.host.opts.beforeReviewInputHandoff?.(peer, originals); }
    catch { throw new ReviewInputHandoffError(); }
  }

  markWithdrawn(id: string): void {
    this.state.withdrawn.add(id);
    if (this.state.withdrawn.size > 256) this.state.withdrawn.delete(this.state.withdrawn.values().next().value as string);
  }

  queued(id: PeerId): number {
    return this.state.queues.get(id)?.length ?? 0;
  }

  /** New automatic offers use only bounded pending metadata, never queue/history bodies. */
  assignmentQueue(peer: PeerId): QueuePressure {
    const queued = this.queued(peer), tracking = this.host.trackingQueuePressure();
    if (this.host.storageError) return { queued };
    if (queued === 0) return { queued: 0, oldestQueuedAt: null };
    if (!tracking) return { queued };
    // A durable summary cannot revive provenance that this host discarded while tracking was off.
    const times = this.state.queueTimes.get(peer);
    let oldest: number | undefined;
    for (const env of this.state.queues.get(peer) ?? []) {
      const at = times?.get(env.id);
      if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0) return { queued };
      oldest = oldest === undefined ? at : Math.min(oldest, at);
    }
    if (this.host.journal) {
      try {
        const saved = this.host.journal.pendingQueueMetadata(peer);
        return saved?.queued === queued ? saved : { queued };
      } catch { return { queued }; }
    }
    return oldest === undefined ? { queued } : { queued, oldestQueuedAt: oldest };
  }

  /**
   * Queued envelopes that skip the batch window (issue #41: `queued 3` hid which ones the peer still waits out).
   * An `important` envelope that is in a queue is one that could not be steered, so it does not interrupt a
   * running turn; it is why the queue is delivered the moment the peer goes idle.
   */
  queuedImportant(id: PeerId): number {
    return (this.state.queues.get(id) ?? []).filter((e) => e.priority === "important").length;
  }

  /** The oldest `important` envelope still waiting in a queue, for the busy-peer notice (#572 AC1); a read, never a delivery. */
  oldestQueuedImportantAt(id: PeerId): number | undefined {
    return (this.state.queues.get(id) ?? []).reduce<number | undefined>((oldest, e) => e.priority !== "important" ? oldest : oldest === undefined ? e.ts : Math.min(oldest, e.ts), undefined);
  }

  enqueue(id: PeerId, env: Envelope, front = false): void {
    if (this.state.withdrawn.has(env.id)) return;
    const queue = this.state.queues.get(id) ?? [];
    this.state.queues.set(id, queue);
    // #713: a newer "task T is done, check your work" notice for this recipient replaces an earlier queued one for the same T: only the newest is useful, and the older
    // one is discarded through the same stale/discard path with a journal outcome. Never one that already failed once or is being prepared, as for supervision.
    const completedFor = env.from === HUB && env.kind === "task" && Number.isSafeInteger(env.refs?.completedFor) ? env.refs!.completedFor : undefined;
    if (!front && completedFor !== undefined) {
      for (let i = queue.length - 1; i >= 0; i--) {
        const old = queue[i]!;
        if (old.from !== HUB || old.refs?.completedFor !== completedFor || this.state.attempts.has(`${id}:${old.id}`)) continue;
        queue.splice(i, 1);
        this.markWithdrawn(old.id);
        this.discardQueued(id, old, `superseded completed-change notice for task #${completedFor}`);
      }
    }
    const key = env.from === HUB && env.refs?.supervision ? env.refs.supervisionKey : undefined;
    const replace = !front && key ? queue.findIndex((old) => old.from === HUB && old.refs?.supervision && old.refs.supervisionKey === key && !this.state.attempts.has(`${id}:${old.id}`)) : -1;
    const preparing = !front && key ? this.state.preparing.get(id)?.find((old) => old.from === HUB && old.refs?.supervision && old.refs.supervisionKey === key && !this.state.attempts.has(`${id}:${old.id}`) && !this.state.withdrawn.has(old.id)) : undefined;
    let queuedEnv = preparing ? { ...env, ts: Math.min(preparing.ts, env.ts) } : env;
    const clock = this.host.trackingQueuePressure() ? Date.now() : 0;
    let enteredAt = this.state.queueTimes.get(id)?.has(env.id) ? this.state.queueTimes.get(id)!.get(env.id)!
      : front || this.state.flushingHub || !Number.isSafeInteger(clock) || clock <= 0 ? null : clock;
    if (this.host.trackingQueuePressure() && !this.state.queueTimes.get(id)?.has(env.id) && queue.some(old => old.id === env.id)) enteredAt = null;
    if (preparing) enteredAt = this.state.queueTimes.get(id)?.get(preparing.id) ?? null;
    if (replace >= 0) {
      const old = queue[replace]!;
      enteredAt = this.state.queueTimes.get(id)?.get(old.id) ?? null;
      // Keep the first milestone's deadline, so continuous updates cannot create another batching window.
      queuedEnv = { ...queuedEnv, ts: Math.min(old.ts, queuedEnv.ts) };
      queue[replace] = queuedEnv;
      this.markWithdrawn(old.id);
      this.discardQueued(id, old, "superseded supervision milestone");
    } else if (front) queue.unshift(queuedEnv);
    else queue.push(queuedEnv);
    this.host.recordQueueTime(id, queuedEnv.id, enteredAt);
    if (preparing && !this.state.withdrawn.has(preparing.id)) {
      this.markWithdrawn(preparing.id);
      this.discardQueued(id, preparing, "superseded supervision milestone during preparation");
    }
    if (!remoteId(id) && queue.length > this.host.opts.queueCap) {
      const victim = queue.findIndex((e) => e.priority !== "important");
      const [lost] = queue.splice(victim === -1 ? 0 : victim, 1);
      if (this.host.journal) this.state.pendingOutcomes.push({ id: crypto.randomUUID(), peer: id, state: "failed", createdAt: Date.now(), originals: [lost!], out: [], reason: "queue capacity exceeded", failureCause: "adapter refused" });
      this.host.emit({ t: "overflow", env: lost!, peer: id });
    }
    if (remoteId(id) && !front) {
      const room = this.host.peers.get(id)?.remoteRoom;
      if (room !== undefined) this.state.remoteQueueRooms.set(id, room);
      const member = this.host.peers.get(id)?.remoteMember;
      if (member !== undefined) this.state.remoteQueueMembers.set(id, member);
      const expiries = this.state.remoteQueueExpires.get(id) ?? new Map<string, number>();
      if (!expiries.has(env.id)) expiries.set(env.id, Date.now() + (this.host.peers.get(id)?.remoteQueueTtlMs ?? REMOTE_QUEUE_TTL_MS));
      this.state.remoteQueueExpires.set(id, expiries);
    }
    if (queuedEnv.priority === "important" && this.host.peers.get(id)?.pullOnly) {
      // Advisory only (issue #398): the envelope stays queued for `pull`; the hook must never affect it.
      const counts = { queued: queue.length, important: queue.filter((e) => e.priority === "important").length };
      const nudge = () => { try { this.host.opts.onImportantQueued?.(id, counts); } catch { /* a nudge never stops an enqueue */ } };
      if (this.state.flushingHub) this.state.deferredNudges.push(nudge); else nudge();
    }
    if (!this.state.flushingHub) this.host.onQueues?.();
    if (!this.state.suppressDrain) this.host.persist();
    if (!this.state.suppressDrain) void this.host.drain(id);
  }

  uncertain(peer: PeerId, deliveryId: string, reason: string, failureCause: DeliveryFailureCause = "push error"): void {
    const row = this.host.journal?.get(deliveryId);
    if (row && ["dispatching", "accepted"].includes(row.state)) this.host.deliveryReceipt(peer, { id: deliveryId, state: "needs_review", reason, failureCause });
  }

  async steerQueued(id: PeerId, env: Envelope): Promise<void> {
    const peer = this.host.peers.get(id);
    const queue = this.state.queues.get(id);
    if (!this.host.journal || !peer?.steer || !queue || this.host.storageError) return;
    // #445 C2: an invocation's turn answers the request alone. Joining it with a steer would change what its answer names, so the envelope waits in the queue for the next delivery.
    if (this.invocationTurnOpen(id)) { void this.host.drain(id); return; }
    const index = queue.findIndex((item) => item.id === env.id);
    if (index < 0) return;
    this.state.steering++;
    const deliveryId = crypto.randomUUID();
    let removed = false, handedOff = false;
    try {
      const out = this.host.retryOut(id, [env], [env]);
      this.beforeReviewInputHandoff(id, [env]);
      queue.splice(index, 1);
      removed = true;
      this.host.durableHandoff(id, deliveryId, [env], out);
      handedOff = true;
      this.state.activeDeliveries.set(deliveryId, id);
      this.noteSteering(id, [env]);
      try { await peer.steer(out, deliveryId); }
      catch { this.uncertain(id, deliveryId, "steering outcome is uncertain"); }
    } catch (error) {
      if (removed && !handedOff) queue.splice(index, 0, env);
      if (!(error instanceof ReviewInputHandoffError)) this.host.storageError = "delivery journal unavailable";
    } finally { this.state.steering--; this.host.onQueues?.(); }
  }

  /** Holds on a peer's queue, for a drain and a pull alike: off roster, recovery, an uncertain delivery, a pause (console, budget, conductor). */
  /** #445 C2: whether a delivery to this peer would wait on a hold (roster, recovery, pause or a lifecycle fence). */
  isHeld(id: PeerId): boolean { return this.held(id); }

  held(id: PeerId): boolean {
    return !this.host.isRostered(id) || this.state.recoveryHeld || this.state.recoveryHeldPeers.has(id) || this.state.paused.has(id) || this.host.opts.deliveryHeld?.(id) === true;
  }

  /** What a peer was just handed stays resolvable for `reply_to`: moved to the newest end, the stored envelope kept. */
  remember(envs: Envelope[]): void {
    for (const e of envs) { const kept = this.state.seen.get(e.id) ?? e; this.state.seen.delete(e.id); this.state.seen.set(e.id, kept); }
    while (this.state.seen.size > SEEN_CAP) this.state.seen.delete(this.state.seen.keys().next().value as string);
  }

  /** A push may go out now: nothing holds the queue, the peer is idle, and its session shows pushes (issue #205). */
  deliverable(id: PeerId): boolean {
    const peer = this.host.peers.get(id);
    const remoteBinding = !remoteId(id) || !!peer?.remoteRoom && this.state.remoteQueueRooms.get(id) === peer.remoteRoom && this.state.remoteQueueMembers.get(id) === peer.remoteMember;
    return remoteBinding && !this.held(id) && this.host.stateOf(id) === "idle" && !peer?.pullOnly;
  }
}
