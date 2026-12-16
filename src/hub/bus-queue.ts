// The queue inspection, holds and retry accounting of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { HELD_HINT_HEADER, PULL_BUDGET_BYTES, holdsPeerWide, remoteFingerprint, remoteId, type AcceptedDeliveryExpiry, type BusHost, type BusState } from "./bus-types.ts";
import { DIGEST, HUB, USER, isInvocationKind, type Envelope, type PeerId } from "./envelope.ts";
import { mergeQueueMetadata, queuedById, queueMetadata, type QueueMetadata } from "./queue-metadata.ts";
import { ACCEPTED_SETTLE_TIMEOUT_REASON, MAX_ENVELOPE_BODY, type JournalDelivery, type JournalResolution } from "./delivery-journal.ts";
import { DELIVERY_RETRY_WARNING } from "./delivery-hints.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";

/** The queue inspection, holds and retry accounting of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusQueue {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  knownPeers(): string[] {
    const pending = this.host.storageError ? [] : this.host.journal?.pendingPeers() ?? [];
    return [...new Set([...this.host.peers.keys(), ...[...this.state.queues].filter(([, queue]) => queue.length).map(([id]) => id), ...pending])].sort();
  }

  /** Declare an already-rostered local destination whose adapter is not instantiated yet. */
  ensureKnownRecipientQueue(peer: PeerId): void {
    if (this.state.closed || this.state.recoveryHeld || this.host.storageError) throw new Error("delivery recipient queue unavailable");
    if (typeof peer !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(peer) || peer === HUB || peer === USER || peer === DIGEST || remoteId(peer) || !this.host.isRostered(peer)) throw new Error("invalid configured local recipient");
    if (!this.state.queues.has(peer)) this.state.queues.set(peer, []);
  }

  queueMetadata(peer?: string): QueueMetadata[] {
    if (!this.host.journal) return this.queueList(peer).map(queueMetadata);
    return mergeQueueMetadata(this.host.journal.listMetadata(peer), this.state.queues, this.host.journal.revision(), peer);
  }

  queueList(peer?: string, unresolvedOnly = false): JournalDelivery[] {
    if (this.host.journal) {
      const rows = (unresolvedOnly ? this.host.journal.unresolved(peer) : this.host.journal.list(peer)).filter((row) => !row.reason?.startsWith("grouped into delivery "));
      const revision = this.host.journal.revision();
      const recorded = new Set(rows.filter((r) => ["queued", "dispatching", "accepted", "needs_review"].includes(r.state)).flatMap((r) => (r.originals as Envelope[]).map((e) => `${r.peer}:${e.id}`)));
      const ids = peer ? [peer] : [...this.state.queues.keys()];
      for (const p of ids) for (const e of this.state.queues.get(p) ?? []) if (!recorded.has(`${p}:${e.id}`)) rows.push({ id: `q:${p}:${e.id}`, peer: p, state: "queued", revision, createdAt: e.ts, updatedAt: e.ts, originals: [e], out: [e] });
      return rows.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }
    const ids = peer ? [peer] : [...this.state.queues.keys()];
    return ids.flatMap((p) => (this.state.queues.get(p) ?? []).map((e) => ({ id: e.id, peer: p, state: "queued" as const, revision: 0, createdAt: e.ts, updatedAt: e.ts, originals: [e], out: [e] })));
  }

  /** Metadata only: status must not hydrate or sort retained delivery payloads. */
  failedDeliveryCounts(): Record<string, number> | undefined {
    if (this.state.closed || this.host.storageError || !this.host.journal) return undefined;
    try { return this.host.journal.unresolvedFailedCounts(); }
    catch { this.host.storageError = "delivery journal unavailable"; return undefined; }
  }

  queueShow(id: string): JournalDelivery | undefined {
    return this.host.journal?.get(id) ?? queuedById(this.state.queues, id, this.host.journal);
  }

  heldDeliveryHints(peer: string, includeAccepted = false) {
    const adapter = this.host.peers.get(peer);
    const canExposeAccepted = includeAccepted && adapter?.acceptedSettlement === "explicit";
    return this.host.storageError ? undefined : this.host.journal?.heldDeliveryHints(peer, canExposeAccepted);
  }

  /** Read held originals without changing transport, retry or task evidence. */
  heldInbox(peer: PeerId) {
    if (this.state.closed || this.host.storageError || !this.host.journal) throw new Error("held inbox unavailable");
    return this.host.journal.heldInbox(peer, this.host.peers.get(peer)?.acceptedSettlement === "explicit", this.host.opts.pullBudgetBytes?.() ?? PULL_BUDGET_BYTES);
  }

  hasHeldReviewScope(peer: PeerId): boolean {
    if (this.state.closed || this.host.storageError) return true;
    try { return this.host.journal?.hasHeldReviewScope(peer, this.host.peers.get(peer)?.acceptedSettlement === "explicit", this.host.opts.pullBudgetBytes?.() ?? PULL_BUDGET_BYTES) ?? false; }
    catch { return true; } // Unknown provenance excludes observers without failing the caller.
  }

  /** Whether timeout-originated holds still protect the recovery cause from supersession. */
  hasAcceptedTimeoutHolds(): boolean {
    if (this.state.closed || this.host.storageError || !this.host.journal) throw new Error("delivery timeout hold state unavailable");
    return this.host.journal.hasAcceptedTimeoutHolds();
  }

  /** Expire only accepted channel notifications, without replaying or settling their effects. */
  expireAcceptedDeliveries(now = Date.now()): AcceptedDeliveryExpiry[] {
    if (this.state.closed || this.state.recoveryHeld || !this.host.journal || this.host.storageError) return [];
    const settleMs = this.host.opts.acceptedSettleMs?.();
    if (!Number.isSafeInteger(settleMs) || settleMs! < 1) return [];
    if (!Number.isSafeInteger(now) || now < 0) return [];
    if (now < settleMs!) return [];
    const expired: AcceptedDeliveryExpiry[] = [];
    const notify = () => { try { this.host.onQueues?.(); } catch { /* observers cannot consume a durable timeout notice */ } };
    const eligiblePeers = [...this.host.peers.values()].filter(peer => peer.acceptedSettlement === "explicit").map(peer => peer.id);
    try {
      for (const row of this.host.journal.expiredAccepted(now - settleMs!, eligiblePeers)) {
        // The synchronous read/transition pair is revision fenced; no await allows a confirmation to interleave.
        const current = this.host.journal.get(row.id);
        if (!current || current.peer !== row.peer || current.state !== "accepted" || current.revision !== row.revision) continue;
        let updated: JournalDelivery;
        try {
          updated = this.host.journal.transition(row.id, "needs_review", ACCEPTED_SETTLE_TIMEOUT_REASON, row.revision, "timeout");
        } catch (error) {
          if (error instanceof Error && /stale delivery revision/.test(error.message)) continue;
          this.host.storageError = "delivery journal unavailable";
          notify();
          return expired;
        }
        this.state.activeDeliveries.delete(row.id);
        if (!remoteId(row.peer)) this.state.recoveryHeldPeers.add(row.peer);
        expired.push({ id: row.id, peer: row.peer, revision: updated.revision, notifyConductor: row.notifyConductor });
        this.host.deliveryFailed(current.peer);
        for (const env of current.originals) if (isInvocationKind(env)) {
          try { this.host.onInvocationReceipt?.(env.id, "needs_review"); } catch { /* an observer cannot suppress timeout metadata */ }
          if (env.kind === "invocation") try { this.host.onInvocationUncertain?.(env.id); } catch { /* preserve uncertain invocation handling for other ids */ }
        }
      }
    } catch {
      this.host.storageError = "delivery journal unavailable";
      notify();
      return expired;
    }
    if (expired.length) notify();
    return expired;
  }

  /** Consent is for this peer's held row only, never authority to complete/discard or release a pause. */
  retryDelivery(peer: string, id: string): void {
    const refuse = () => { throw new PreEffectToolRefusal("recipient retry unavailable; inspect the held delivery or ask the person"); };
    if (this.state.closed || this.state.recoveryHeld || this.host.storageError || peer === "user" || peer === HUB) return refuse();
    const row = this.queueShow(id);
    if (!row || row.peer !== peer || row.state !== "needs_review" || !this.host.journal || this.host.journal.retryEvidence(peer, row.originals) !== "unused") return refuse();
    if (row.originals.some(env => env.kind === "invocation")) return refuse();
    this.resolveDelivery(id, row.revision, "retry", "recipient requested one uncertain redelivery", `peer:${peer}`);
  }

  /** Settle only this peer's own uncertain receipt; this never replays its originals or changes task state. */
  resolveOwnDelivery(peer: string, id: string, revision: number, action: "completed" | "discard", reason: string): void {
    const refuse = (message: string): never => { throw new PreEffectToolRefusal(message); };
    // One message per cause class, each naming its next step. An unknown id, another peer's row and a row that is not needs_review share one message so a refusal never confirms another peer's row.
    if (peer === USER || peer === HUB || remoteId(peer)) return refuse(`hub_delivery_resolve settles a local agent's own held delivery; the person settles any other row with ahub queue resolve (ahub queue show ${id} prints the full command)`);
    if (this.state.closed || this.state.recoveryHeld || this.host.storageError || !this.host.journal) return refuse("the hub is not accepting delivery changes now (recovery, shutdown or delivery storage); run ahub status, then call hub_delivery_resolve again after it recovers");
    if (this.state.paused.has(peer) || this.host.opts.deliveryHeld?.(peer) === true) return refuse("your deliveries are paused or held, so this row cannot be settled now; run ahub status to see which, and call hub_delivery_resolve again once it is released");
    if (!Number.isSafeInteger(revision) || revision < 0 || (action !== "completed" && action !== "discard") || typeof reason !== "string" || !reason.trim() || reason.trim().length > 1000) return refuse("hub_delivery_resolve needs the revision hub_inbox showed (a whole number), action completed or discard, and a reason of 1 to 1000 characters");
    const row = this.queueShow(id), actor = `peer:${peer}`, cleanReason = reason.trim();
    const notYours = "no needs_review delivery with this id is held for you; call hub_inbox to list your held deliveries and their revisions";
    if (!row || row.peer !== peer) return refuse(notYours);
    if (this.state.activeDeliveries.has(id) && this.state.activeDeliveries.get(id) !== peer) return refuse(notYours);
    // An uncertain invocation may still be running: a peer claiming it completed would make the caller wait for a result that may never come. Only the person settles it.
    if (row.originals.some(env => isInvocationKind(env))) return refuse(`delivery ${id} carries an invocation whose outcome is uncertain; only the person settles it (ahub queue show ${id} prints the full ahub queue resolve ${id} command; pass it on as printed)`);
    if (row.state === "accepted") {
      if (this.host.peers.get(peer)?.acceptedSettlement !== "explicit") return refuse("only an explicit push channel session can settle its accepted delivery; ask the person to resolve it");
      if (row.revision !== revision) return refuse("held delivery revision changed; read hub_inbox again for the current revision");
      try { this.resolveDelivery(id, revision, action, cleanReason, actor); }
      catch (error) {
        if (error instanceof Error && /stale delivery revision/.test(error.message)) return refuse("held delivery revision changed; read hub_inbox again for the current revision");
        return refuse("delivery storage refused this disposition; inspect ahub status and ask the person to resolve it");
      }
      return;
    }
    const previous = this.host.journal.resolution(id);
    if (previous) {
      if (previous.actor !== actor || previous.action !== action || previous.reason !== cleanReason) return refuse(`delivery ${id} was already settled with a different action or reason; the person can inspect it with ahub queue show ${id}`);
      if (revision !== previous.observedRevision && revision !== row.revision) return refuse("held delivery revision changed; read hub_inbox again for the current revision");
      this.resolveDelivery(id, revision, action, cleanReason, actor);
      return;
    }
    if (row.state !== "needs_review") return refuse(notYours);
    if (row.revision !== revision) return refuse("held delivery revision changed; read hub_inbox again for the current revision");
    this.resolveDelivery(id, revision, action, cleanReason, actor);
  }

  retryOut(peer: string, originals: Envelope[], out: Envelope[]): Envelope[] {
    if (remoteId(peer)) return out;
    if (!out.length || !this.host.journal || !this.host.journal.retryWarning(peer, originals)) return out;
    return out.map((env, index) => {
      if (index !== 0) return env;
      const prefix = `${DELIVERY_RETRY_WARNING}\n\n`, marker = "\n[cut: rendered body exceeds delivery limit]";
      if (prefix.length + env.body.length <= MAX_ENVELOPE_BODY) return { ...env, body: prefix + env.body };
      let end = MAX_ENVELOPE_BODY - prefix.length - marker.length;
      // The journal cap uses UTF-16 length; never cut between a Unicode surrogate pair.
      if (Array.from(env.body.slice(end - 1, end + 1))[0]?.length === 2) end--;
      return { ...env, body: prefix + env.body.slice(0, end) + marker };
    });
  }

  /** #1096: the operator action that settled this delivery, when one did (`queue show` reads it to say what is left to do). */
  deliveryResolution(id: string): JournalResolution | undefined { return this.host.journal && !this.host.storageError ? this.host.journal.resolution(id)?.action : undefined; }

  /** #1096: ids of the deliveries an operator action already settled, in one read; empty without a journal. `queue list` hides them unless asked for all. */
  settledIds(): Set<string> { return this.host.journal && !this.host.storageError ? this.host.journal.resolvedIds() : new Set(); }

  resolveDelivery(id: string, revision: number, action: "completed" | "retry" | "discard", reason: string, actor: string = "user"): void {
    if (!this.host.journal || this.host.storageError) throw new Error("delivery journal unavailable");
    this.host.trackingQueuePressure();
    const record = this.queueShow(id);
    if (!record) throw new Error("unknown delivery");
    const previous = this.host.journal.resolution(id);
    if (previous) {
      // #1096: a row that already carries a resolution is settled. The same request again is idempotent (the journal verifies it); any other request is not a
      // stale read, and `retry` in particular leaves its parent in `failed` for good, because the redelivery is a new row. Say so instead of "stale revision".
      try { this.host.journal.resolve(id, revision, action, reason, revision, actor); }
      catch (error) {
        if (/stale delivery revision or conflicting operator resolution/.test(error instanceof Error ? error.message : "")) throw new Error(`delivery already resolved by ${previous.action}`);
        throw error;
      }
      return;
    }
    if (action === "retry" && remoteId(record.peer)) {
      const peer = this.host.peers.get(record.peer), room = this.state.remoteQueueRooms.get(record.peer), member = this.state.remoteQueueMembers.get(record.peer);
      if (record.state !== "needs_review" || record.originals.length !== 1 || !room || !remoteFingerprint(member) || peer?.remoteRoom !== room || peer.remoteMember !== member) throw new Error("remote original identity unavailable or changed; discard it or send a new message explicitly");
      const deadline = this.state.remoteQueueExpires.get(record.peer)?.get(record.originals[0]!.id);
      if (!Number.isSafeInteger(deadline) || deadline! <= Date.now()) throw new PreEffectToolRefusal("remote original deadline unavailable or expired; discard it or send a new message explicitly");
      this.host.checkRemotePublication(record.originals[0]!);
    }
    const explicitAcceptedDisposition = actor === `peer:${record.peer}` && record.state === "accepted" && this.host.peers.get(record.peer)?.acceptedSettlement === "explicit" && (action === "completed" || action === "discard");
    const recipientConsent = actor === `peer:${record.peer}` && (record.state === "needs_review" && (action === "retry" || action === "completed" || action === "discard") || explicitAcceptedDisposition);
    // #713: a `queued` delivery was never handed to the peer, so nothing is in flight and a busy peer (a pull-only TUI is busy most of the time) does not block
    // discarding it. `dispatching` stays refused; `accepted` permits only its explicit channel owner's completed/discard disposition.
    if (record.state === "dispatching" || record.state === "accepted" && !explicitAcceptedDisposition) throw new Error("active delivery cannot be resolved");
    const queuedDiscard = record.state === "queued" && action === "discard";
    // #1096: a `failed` row was refused before it ran and discarding it touches no queue, so a busy peer has nothing in flight to protect either.
    const failedDiscard = record.state === "failed" && action === "discard";
    if (this.host.peers.get(record.peer)?.state === "busy" && !recipientConsent && !queuedDiscard && !failedDiscard) throw new Error("peer busy: its delivery cannot be resolved while it works");
    if (record.revision !== revision) throw new Error("stale delivery revision");
    if (record.state === "queued" && action === "retry") throw new Error("queued delivery is already scheduled");
    if (action === "retry" && !remoteId(record.peer) && (this.state.queues.get(record.peer)?.length ?? 0) + record.originals.length > this.host.opts.queueCap) throw new Error("recipient queue is full");
    const queue = this.state.queues.get(record.peer) ?? [];
    const hadQueue = this.state.queues.has(record.peer);
    const before = [...queue];
    const preface = this.state.prefaces.get(record.peer);
    try {
      this.host.journal.transaction(() => {
        if (!this.host.journal!.get(id)) this.host.journal!.createDelivery({ ...record });
        const current = this.host.journal!.get(id)!;
        this.host.journal!.resolve(id, current.revision, action, reason, revision, actor, explicitAcceptedDisposition);
        if (record.state === "queued") {
          const ids = new Set(record.originals.map((env) => env.id));
          queue.splice(0, queue.length, ...queue.filter((env) => !ids.has(env.id)));
        }
        if (action === "retry" || action === "completed" && actor === "hub") {
          for (const env of record.originals) {
            if (env.from === HUB && env.kind === "presence") this.host.restorePreface(record.peer, env);
            else if (action === "retry" && !queue.some((old) => old.id === env.id)) queue.push(env);
          }
          if (action === "retry") this.state.queues.set(record.peer, queue);
        }
        // #1946: commit the refreshed pending held hint together with the resolution.
        if (record.state === "needs_review" && !remoteId(record.peer)
          && this.state.prefaces.get(record.peer)?.body.split("\n\n").some(block => HELD_HINT_HEADER.test(block))) {
          this.host.rebuildHeldPreface(record.peer);
        }
        this.host.persist({ deferOutcomeAck: true });
      });
      // The outer transaction owns the outcome rows and can still roll back the snapshot.
      this.state.pendingOutcomes.length = 0;
    } catch (error) {
      queue.splice(0, queue.length, ...before);
      if (!hadQueue) this.state.queues.delete(record.peer);
      if (preface) this.state.prefaces.set(record.peer, preface);
      else this.state.prefaces.delete(record.peer);
      throw error;
    }
    if (explicitAcceptedDisposition) this.state.activeDeliveries.delete(id);
    this.host.refreshRecoveryHold(record.peer);
    this.host.onQueues?.();
    void this.host.drain(record.peer);
  }

  /** Include queued, draining and durably unresolved deliveries. Unknown storage stays occupied. */
  hasUnsettledDelivery(peer: PeerId): boolean {
    return this.state.closed || this.state.recoveryHeld || !!this.host.storageError || this.host.hasInFlight(peer)
      || this.host.pendingEnvelopes(peer).length > 0 || this.host.journal?.pendingPeers().includes(peer) === true;
  }

  queueSummary(peer: string): { needsReview: number; heldBy?: string; liveAccepted?: string[]; oldestQueuedAt?: number } {
    const rows = this.host.storageError ? [] : this.queueList(peer, true);
    const queued = this.state.queues.get(peer) ?? [];
    const review = rows.filter((r) => r.state === "needs_review");
    const needsReview = review.length;
    const blocked = rows.find((r) => (r.state === "needs_review" && holdsPeerWide(peer, r.originals, r.holdsSelf)) || (["dispatching", "accepted"].includes(r.state) && !this.state.activeDeliveries.has(r.id)));
    const liveAccepted = rows.filter((r) => r.state === "accepted" && this.state.activeDeliveries.get(r.id) === peer).map((r) => r.id);
    const hold = { ...(blocked ? { heldBy: blocked.id } : {}), ...(liveAccepted.length ? { liveAccepted } : {}) };
    const oldest = queued.reduce<number | undefined>((a, r) => a === undefined ? r.ts : Math.min(a, r.ts), undefined);
    return oldest === undefined ? { needsReview, ...hold } : { needsReview, ...hold, oldestQueuedAt: oldest };
  }

  manualPausedPeers(): string[] { return [...this.state.manualPaused].sort(); }

  setManualPaused(ids: string[]): void { this.state.manualPaused.clear(); for (const id of ids) this.state.manualPaused.add(id); this.host.persist(); }

  closeJournal(): void {
    this.state.reviewParents.clear(); this.state.reviewResponses.clear();
    this.state.closed = true;
    this.state.recoveryHeld = true;
    for (const timer of this.state.timers.values()) clearTimeout(timer);
    this.host.journal?.close();
  }
}
