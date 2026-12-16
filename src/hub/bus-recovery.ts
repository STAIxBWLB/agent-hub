// The durable handoff, recovery fences and snapshots of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { QUEUE_TIME_SNAPSHOT_BYTES, holdsPeerWide, remoteFingerprint, remoteId, type BusHost, type BusSnapshot, type BusState } from "./bus-types.ts";
import { uniqueMemoryLines, type Envelope, type PeerId } from "./envelope.ts";
import { RecoveryDeferredHubError, validateDeferredHub } from "./deferred-hub.ts";
import { parseRemotePeerId } from "../rooms/application.ts";

/** The durable handoff, recovery fences and snapshots of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusRecovery {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  persist({ deferOutcomeAck = false } = {}): void {
    if (!this.host.journal) return;
    const tracking = this.host.trackingQueuePressure();
    const wasUnavailable = this.host.storageError !== undefined;
    try {
      this.host.journal.transaction(() => {
        for (const outcome of this.state.pendingOutcomes) this.host.journal!.createDelivery(outcome);
        this.host.journal!.persistBus(this.snapshotWithoutJournal(), [...this.state.manualPaused], tracking);
      });
      if (!deferOutcomeAck) this.state.pendingOutcomes.length = 0;
      this.host.storageError = undefined;
      if (wasUnavailable) queueMicrotask(() => {
        if (this.state.closed || this.host.storageError) return;
        try { this.host.onStorageRecovered?.(); } catch { /* Recovery observers cannot undo the durable write. */ }
      });
    }
    catch { this.host.storageError = "delivery journal unavailable"; throw new Error("delivery journal unavailable"); }
  }

  durableHandoff(peer: PeerId, deliveryId: string, originals: Envelope[], out: Envelope[], observe = true): void {
    if (!this.host.journal) return;
    const delivery = { id: deliveryId, peer, state: "dispatching" as const, createdAt: Date.now(), originals, out };
    this.host.journal.checkpointDelivery(this.snapshotWithoutJournal(), delivery, this.host.trackingQueuePressure());
    if (observe) this.host.memoryDelivery(peer, deliveryId, out, "rendered", originals);
  }

  snapshotWithoutJournal(): BusSnapshot {
    return this.snapshot(false);
  }

  /** Stop new deliveries while a coordinator takes a stable snapshot. Existing adapter turns are left alone. */
  setRecoveryHold(held: boolean, deferHub = false): void {
    if (this.state.replayingHub) throw new RecoveryDeferredHubError("recovery notice release is already in progress");
    if (held) {
      this.state.recoveryHeld = true;
      this.state.deferHub = deferHub;
      // An older target cannot carry this additive field: materialize before commit's expected integrity.
      if (!deferHub) this.flushDeferredHub();
      return;
    }
    // Persist each deferred -> queued transition while deliveries are still fenced. A failed checkpoint
    // leaves the hold and the original pending head intact; a crash after it resumes from the journal.
    this.flushDeferredHub();
    this.state.deferHub = false;
    this.state.recoveryHeld = false;
    this.host.onQueues?.();
    for (const id of this.host.peers.keys()) void this.host.drain(id);
  }

  flushDeferredHub(): void {
    if (this.state.flushingHub) return;
    if (this.host.storageError) this.persist();
    this.state.replayingHub = true;
    try { while (this.state.deferredHub.size) {
      const env = this.state.deferredHub.values().next().value!;
      const beforeDeferred = [...this.state.deferredHub], beforeSeen = [...this.state.seen], beforeWithdrawn = [...this.state.withdrawn];
      const affected = new Map(this.host.audience(env).map(peer => {
        const queue = this.state.queues.get(peer);
        return [peer, queue ? { queue, contents: [...queue] } : undefined] as const;
      }));
      const outcomes = this.state.pendingOutcomes.length;
      this.state.flushingHub = true;
      this.state.deferredEvents = []; this.state.deferredNudges = [];
      try {
        this.state.deferredHub.delete(env.id);
        this.host.publishNow(env);
      } catch {
        // Only publication state is transactional. A live peer's preface, pauses, attempts and
        // recovery mode are independent state, not something a failed checkpoint may reload.
        this.state.deferredHub.clear(); for (const [id, pending] of beforeDeferred) this.state.deferredHub.set(id, pending);
        this.state.seen.clear(); for (const [id, seen] of beforeSeen) this.state.seen.set(id, seen);
        this.state.withdrawn.clear(); for (const id of beforeWithdrawn) this.state.withdrawn.add(id);
        for (const [peer, queue] of affected) {
          if (queue) { queue.queue.splice(0, queue.queue.length, ...queue.contents); this.state.queues.set(peer, queue.queue); }
          else this.state.queues.delete(peer);
        }
        this.state.pendingOutcomes.length = outcomes;
        this.state.deferredEvents = []; this.state.deferredNudges = [];
        throw new RecoveryDeferredHubError("deferred hub notice checkpoint failed; recovery remains held; restore delivery storage, then retry release or abort");
      } finally { this.state.flushingHub = false; }
      // Publication observers run only after the durable transition. Reentrant notices join the FIFO tail.
      const events = this.state.deferredEvents; this.state.deferredEvents = [];
      for (const event of events) this.host.emit(event);
      const nudges = this.state.deferredNudges; this.state.deferredNudges = [];
      for (const nudge of nudges) nudge();
      this.host.onQueues?.();
    } } finally { this.state.replayingHub = false; }
  }

  get isRecoveryHeld(): boolean {
    return this.state.recoveryHeld;
  }

  /**
   * Wait until a hold has fenced condensation, steering and queue drains already in flight.
   * A drain stuck on a peer that never settles must not spin a core forever (issue #56):
   * the wait backs off and gives up, leaving queues, in-flight deliveries and a hold the
   * caller did not set exactly as they were.
   */
  async fenceRecovery(timeoutMs = 5_000): Promise<void> {
    const heldBefore = this.state.recoveryHeld;
    this.state.recoveryHeld = true;
    const deadline = Date.now() + timeoutMs;
    let delay = 1;
    while (this.state.draining.size || this.state.steering || this.state.condensing) {
      if (Date.now() >= deadline) {
        if (!heldBefore) this.setRecoveryHold(false);
        throw new Error(`recovery fence timed out after ${timeoutMs} ms with ${this.state.draining.size + this.state.steering + this.state.condensing} deliveries still in flight; retry the operation`);
      }
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, 50);
    }
  }

  /** A bounded, JSON-safe representation of queued work and retry/dedupe state. */
  snapshot(includeJournal = true): BusSnapshot {
    const rooms = this.host.remoteRoomSnapshot(), members = this.host.remoteMemberSnapshot();
    const queues = Object.fromEntries([...this.state.queues].map(([id, queue]) => [id, queue.map((e) => ({ ...e, ...(e.to ? { to: [...e.to] } : {}) }))]));
    for (const peer of new Set([...Object.keys(rooms), ...Object.keys(members)])) queues[peer] ??= [];
    const out: BusSnapshot = {
      schemaVersion: 1,
      queues,
      prefaces: Object.fromEntries([...this.state.prefaces].map(([id, e]) => [id, { ...e, ...(e.to ? { to: [...e.to] } : {}) }])),
      seen: [...this.state.seen.values()].map((e) => ({ ...e, ...(e.to ? { to: [...e.to] } : {}) })),
      attempts: Object.fromEntries(this.state.attempts),
      withdrawn: [...this.state.withdrawn],
      manualPaused: [...this.state.manualPaused],
      ...(this.state.deferredHub.size ? { deferredHub: structuredClone([...this.state.deferredHub.values()]) } : {}),
      ...(this.state.remoteQueueExpires.size ? { remoteQueueExpires: this.host.remoteExpirySnapshot() } : {}),
      ...(Object.keys(rooms).length ? { remoteQueueRooms: rooms } : {}),
      ...(Object.keys(members).length ? { remoteQueueMembers: members } : {}),
    };
    if (this.host.trackingQueuePressure()) {
      // Metadata is advisory: omit capped or unknown entries rather than enlarge a delivery without bound.
      const queuedAt = Object.create(null) as NonNullable<BusSnapshot["queuedAt"]>;
      let bytes = 32;
      for (const [peer, queue] of this.state.queues) {
        const times = Object.create(null) as Record<string, number>;
        const peerBytes = Buffer.byteLength(JSON.stringify(peer)) + 4;
        for (const env of queue) {
          const at = this.state.queueTimes.get(peer)?.get(env.id);
          const entryBytes = Buffer.byteLength(JSON.stringify(env.id)) + 20;
          if (typeof at !== "number" || bytes + peerBytes + entryBytes > QUEUE_TIME_SNAPSHOT_BYTES) continue;
          times[env.id] = at; bytes += entryBytes;
        }
        if (Object.keys(times).length) { queuedAt[peer] = times; bytes += peerBytes; }
      }
      if (Object.keys(queuedAt).length) out.queuedAt = queuedAt;
    }
    if (includeJournal && this.host.journal) out.journal = this.host.journal.snapshot();
    return out;
  }

  /** Restore state before peers attach. Queues remain held until the coordinator calls setRecoveryHold(false). */
  restore(snapshot: BusSnapshot, _operationId?: string): void {
    if (snapshot.schemaVersion !== 1) throw new Error("unsupported bus recovery snapshot");
    if (_operationId && this.host.journal) {
      const current = this.host.journal.snapshot();
      if (current.revision === 0) {
        this.host.journal.importSnapshot(snapshot.journal ?? { schemaVersion: 1, revision: 1, instanceId: this.host.journal.instanceId, bus: snapshot, deliveries: [], manualPaused: snapshot.manualPaused ?? [] }, _operationId, this.host.trackingQueuePressure());
      }
      const committedQueues = snapshot.queues;
      snapshot = this.host.journal.snapshot().bus;
      // Offline peers need not reattach. Their empty queue keys still belong to the
      // committed integrity view, even when no delivery ever persisted those keys (#234).
      // The journal remains authoritative for work: never resurrect a non-empty queue.
      for (const [id, queue] of Object.entries(committedQueues)) {
        if (queue.length === 0 && !Object.hasOwn(snapshot.queues, id)) snapshot.queues[id] = [];
      }
    }
    this.loadSnapshot(snapshot);
    if (this.host.journal) for (const row of this.host.journal.list()) for (const env of row.originals) if (env.kind === "invocation") this.state.invocationDeliveries.set(env.id, row.id);
    if (this.host.journal) for (const row of this.host.journal.list()) if (row.state === "needs_review" && !remoteId(row.peer) && !holdsPeerWide(row.peer, row.originals, row.holdsSelf)) this.state.restoredPlainHolds.add(row.peer); // #1946: a controlled recovery names a self-held row too
    this.persist();
  }

  loadSnapshot(snapshot: BusSnapshot): void {
    const deferred = validateDeferredHub(snapshot.deferredHub, undefined, new Set([...snapshot.seen.map(e => e.id), ...Object.values(snapshot.queues).flat().map(e => e.id)]));
    if (deferred.length) { this.state.recoveryHeld = true; this.state.deferHub = true; }
    this.state.deferredHub.clear();
    for (const env of deferred) this.state.deferredHub.set(env.id, structuredClone(env));
    this.state.queues.clear();
    for (const [id, queue] of Object.entries(snapshot.queues ?? {})) this.state.queues.set(id, queue.map((e) => ({ ...e, ...(e.to ? { to: [...e.to] } : {}) })));
    this.state.queueTimes.clear(); this.state.queueTimeEntries = 0;
    if (this.host.trackingQueuePressure()) for (const [peer, queue] of this.state.queues) {
      const provenance = snapshot.queuedAt;
      const times = provenance && typeof provenance === "object" && !Array.isArray(provenance) && Object.hasOwn(provenance, peer) ? provenance[peer] : undefined;
      for (const env of queue) {
        const at = times && typeof times === "object" && !Array.isArray(times) && Object.hasOwn(times, env.id) ? times[env.id] : null;
        this.host.recordQueueTime(peer, env.id, typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : null);
      }
    }
    this.state.remoteQueueMembers.clear();
    for (const [peer, member] of Object.entries(snapshot.remoteQueueMembers ?? {})) if (parseRemotePeerId(peer) && remoteFingerprint(member)) this.state.remoteQueueMembers.set(peer, member);
    this.state.remoteQueueRooms.clear();
    for (const [peer, room] of Object.entries(snapshot.remoteQueueRooms ?? {})) if (parseRemotePeerId(peer) && typeof room === "string" && room.length > 0 && room.length <= 256) this.state.remoteQueueRooms.set(peer, room);
    this.state.remoteQueueExpires.clear();
    for (const [peer, values] of Object.entries(snapshot.remoteQueueExpires ?? {})) {
      if (!remoteId(peer)) continue;
      this.state.remoteQueueExpires.set(peer, new Map(Object.entries(values).filter(([, expiry]) => Number.isSafeInteger(expiry) && expiry >= 0)));
    }
    this.state.prefaces.clear();
    for (const [id, e] of Object.entries(snapshot.prefaces ?? {})) this.state.prefaces.set(id, { ...e, body: uniqueMemoryLines(e.body), ...(e.to ? { to: [...e.to] } : {}) });
    this.state.seen.clear();
    for (const e of snapshot.seen ?? []) this.state.seen.set(e.id, { ...e, ...(e.to ? { to: [...e.to] } : {}) });
    this.state.attempts.clear();
    for (const [key, n] of Object.entries(snapshot.attempts ?? {})) if (Number.isInteger(n) && n > 0) this.state.attempts.set(key, n);
    this.state.withdrawn.clear();
    for (const id of snapshot.withdrawn ?? []) this.state.withdrawn.add(id);
    if (snapshot.manualPaused) { this.state.manualPaused.clear(); this.state.paused.clear(); for (const id of snapshot.manualPaused) { this.state.manualPaused.add(id); this.state.paused.add(id); } }
  }

  /**
   * Reset only: audit every deferred recipient without publishing or releasing work. The guard below is what it
   * checks: no attached peers, no flush or replay in progress and a readable journal. It cannot see a running
   * daemon, so the caller (`resetRuntime`) must hold the stopped-hub proof; a bare Bus has none.
   */
  discardDeferredHub(reason: string): string[] {
    if (this.host.peers.size || this.state.flushingHub || this.state.replayingHub || !this.host.journal || this.host.storageError) throw new Error("deferred reset requires a stopped, readable delivery journal");
    this.host.trackingQueuePressure();
    const pending = [...this.state.deferredHub];
    const settled: string[] = [];
    try {
      this.host.journal.transaction(() => {
        for (const [, env] of pending) for (const peer of new Set(env.to ?? [])) {
          const id = `q:${peer}:${env.id}`;
          this.host.journal!.createDelivery({ id, peer, state: "queued", createdAt: env.ts, originals: [env], out: [env] });
          const row = this.host.journal!.get(id)!;
          this.host.journal!.resolve(id, row.revision, "discard", reason, row.revision, "user");
          settled.push(id);
        }
        this.state.deferredHub.clear();
        this.persist();
      });
    } catch (error) {
      this.state.deferredHub.clear(); for (const [id, env] of pending) this.state.deferredHub.set(id, env);
      throw error;
    }
    return settled;
  }
}
