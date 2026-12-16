// The delivery receipts, prefaces and pause state of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { HELD_HINT_HEADER, NOTES_KEPT, holdsPeerWide, remoteId, type BusEvent, type BusHost, type BusSnapshot, type BusState } from "./bus-types.ts";
import { isDeliveryFailureCause, type DeliveryFailureCause } from "./delivery-failure.ts";
import { appendNote, HUB, isInvocationKind, keepNotes, mergePrefaces, newEnvelope, quoteNotes, uniqueMemoryLines, type Envelope, type PeerId } from "./envelope.ts";
import type { DeliveryReceipt } from "./peers.ts";
import type { JournalDeliveryState } from "./delivery-journal.ts";
import { renderHeldHint } from "./delivery-hints.ts";

/** The delivery receipts, prefaces and pause state of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusReceipts {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  deliveryReceipt(peer: PeerId, receipt: DeliveryReceipt): void {
    if (this.state.closed) return;
    const owner = this.state.activeDeliveries.get(receipt.id);
    if (!owner || owner !== peer || !this.host.journal) return;
    this.host.trackingQueuePressure();
    const id = receipt.id;
    const before = this.host.journal.get(id);
    if (this.host.peers.get(peer)?.remoteRoom !== undefined && receipt.state === "failed_safe") {
      // A signed recipient NACK is a terminal known refusal, not a failed native
      // turn eligible for poison retries. It records no recipient read evidence.
      this.host.journal.transition(id, "failed", receipt.reason ?? "remote recipient refused safely", undefined, "adapter refused");
      this.state.activeDeliveries.delete(id);
      if (this.state.remoteTransport.get(id)?.peer === peer) this.state.remoteTransport.delete(id);
      for (const env of before?.originals ?? []) { this.state.attempts.delete(`${peer}:${env.id}`); this.state.remoteQueueExpires.get(peer)?.delete(env.id); }
      const last = this.state.lastDelivery.get(peer);
      if (before && last && last.out.length === before.out.length && last.out.every((env, index) => env.id === before.out[index]!.id)) this.state.lastDelivery.delete(peer);
      this.refreshRecoveryHold(peer);
      for (const env of before?.originals ?? []) if (isInvocationKind(env)) {
        try { this.host.onInvocationReceipt?.(env.id, "failed_safe"); } catch { /* a ledger observer cannot undo a durable signed refusal */ }
      }
      this.host.onQueues?.();
      void this.host.drain(peer);
      return;
    }
    const state: JournalDeliveryState = receipt.state === "accepted" ? "accepted" : receipt.state === "completed" ? "completed" : receipt.state === "failed_safe" ? "failed" : "needs_review";
    if (!remoteId(peer) && (state === "failed" || state === "needs_review")) this.host.deliveryFailed(peer);
    if (state === "completed" && !remoteId(peer)) this.host.journal.completeDelivered(id, peer, "adapter", receipt.reason);
    else {
      let cause: DeliveryFailureCause | undefined;
      if (state === "failed" || state === "needs_review") {
        cause = isDeliveryFailureCause(receipt.failureCause) ? receipt.failureCause : undefined;
        if (!cause && state === "failed") cause = this.host.stateOf(peer) === "offline" ? "peer offline" : "adapter refused";
        if (!cause) cause = "turn aborted";
      }
      this.host.journal.transition(id, state, receipt.reason, undefined, cause, state === "needs_review" ? receipt.holdsSelf === true : false);
    }
    if (!remoteId(peer) && before?.state === "dispatching" && (state === "accepted" || state === "completed")) {
      this.host.memoryDelivery(peer, id, before.out, "delivered", before.originals);
      this.host.delivered(peer, before.originals, id);
    }
    if (state === "failed") {
      if (before) this.host.failed(peer, before.originals, before.originals.some((e) => e.private) ? "private delivery failed" : receipt.reason, receipt.quota === true && before.state === "dispatching");
    }
    if (state === "completed") { this.state.failureStreak.delete(peer); this.state.lastFailure.delete(peer); }
    if (state === "completed" || state === "failed" || state === "needs_review") {
      this.state.activeDeliveries.delete(id);
      if (remoteId(peer) && this.state.remoteTransport.get(id)?.peer === peer) this.state.remoteTransport.delete(id);
    }
    for (const env of before?.originals ?? []) if (isInvocationKind(env) && (receipt.state === "completed" || receipt.state === "needs_review")) {
      try { this.host.onInvocationReceipt?.(env.id, receipt.state); } catch { /* a ledger observer cannot undo a durable transport receipt */ }
    }
    if (state === "needs_review" && holdsPeerWide(peer, before?.originals ?? [], receipt.holdsSelf)) {
      this.state.recoveryHeldPeers.add(peer);
      for (const env of before?.originals ?? []) if (env.kind === "invocation") {
        try { this.host.onInvocationUncertain?.(env.id); } catch { /* uncertainty hold remains durable */ }
      }
    }
    if (state === "needs_review" && !remoteId(peer) && !holdsPeerWide(peer, before?.originals ?? [], receipt.holdsSelf)) this.prefaceHeld(peer);
    if (state === "completed" || state === "failed" || state === "needs_review" && (remoteId(peer) || !holdsPeerWide(peer, before?.originals ?? [], receipt.holdsSelf))) { this.refreshRecoveryHold(peer); void this.host.drain(peer); }
    this.host.onQueues?.();
  }

  /** #1946: a plain local needs_review row no longer stops later work, so the next delivery names it once through the bounded, body-free held hint. */
  prefaceHeld(peer: PeerId): void {
    try { if (this.rebuildHeldPreface(peer)) this.host.persist(); }
    catch { /* a missing hint is not a delivery failure */ }
  }

  rebuildHeldPreface(peer: PeerId): boolean {
    if (remoteId(peer)) return false;
    const adapter = this.host.peers.get(peer) as { deliveryOnly?: boolean } | undefined;
    const rows = this.host.heldDeliveryHints(peer);
    if (rows === undefined) return false; // storage outage: keep any pending hint rather than erase it
    const hint = renderHeldHint(rows, Date.now(), !adapter || !("deliveryOnly" in adapter) || adapter.deliveryOnly === false);
    // Replace the pending held hint on reattach or resolution and drop it when no row is held.
    const pending = this.state.prefaces.get(peer);
    if (pending) {
      const kept = pending.body.split("\n\n").filter(block => !HELD_HINT_HEADER.test(block)).join("\n\n");
      if (kept !== pending.body) { if (kept) this.state.prefaces.set(peer, { ...pending, body: kept }); else this.state.prefaces.delete(peer); }
    }
    if (hint) this.stagePreface(peer, hint);
    return !!hint;
  }

  refreshRecoveryHold(peer: PeerId): void {
    if (!this.host.journal) return;
    // Live accepted notifications are awaiting explicit correlation, not crash recovery.
    const blocked = this.host.journal.list(peer).some((r) => (r.state === "needs_review" && holdsPeerWide(peer, r.originals, r.holdsSelf)) || (["dispatching", "accepted"].includes(r.state) && this.state.activeDeliveries.get(r.id) !== peer));
    if (blocked) this.state.recoveryHeldPeers.add(peer); else this.state.recoveryHeldPeers.delete(peer);
  }

  completeReply(peer: PeerId, envelopeId: string): void {
    if (!this.host.journal) return;
    this.host.trackingQueuePressure();
    for (const [id, owner] of this.state.activeDeliveries) {
      if (owner !== peer) continue;
      const row = this.host.journal.get(id);
      if (row?.peer === peer && ["dispatching", "accepted"].includes(row.state) && row.out.some((e) => e.id === envelopeId)) {
        this.host.journal.completeDelivered(id, peer, "reply", "correlated reply");
        if (row.state === "dispatching") this.host.memoryDelivery(peer, id, row.out, "delivered", row.originals);
        this.state.activeDeliveries.delete(id);
        this.refreshRecoveryHold(peer);
        this.host.onQueues?.();
        void this.host.drain(peer);
        break;
      }
    }
  }

  /** Explicit completion never resolves recovered, unrelated or already uncertain work. */
  completeDelivery(peer: PeerId, deliveryId: string): boolean {
    const row = this.host.journal?.get(deliveryId);
    // The bridge separately fences socket/generation/handed IDs. Retrying a completed
    // acknowledgement (or acknowledging after a correlated reply) changes nothing.
    if (row?.peer === peer && row.state === "completed") return true;
    if (this.state.activeDeliveries.get(deliveryId) !== peer || row?.state !== "accepted") return false;
    this.deliveryReceipt(peer, { id: deliveryId, state: "completed", reason: "explicit correlated completion" });
    return true;
  }

  queueIds(id: PeerId): string[] {
    return (this.state.queues.get(id) ?? []).map((e) => e.id);
  }

  queuedBacklogIds(id: PeerId): Set<number> {
    const ids = new Set<number>();
    const retained = [...this.host.pendingEnvelopes(id), ...(this.host.journal?.unresolved(id).filter(row => row.state !== "queued").flatMap(row => row.originals) ?? [])];
    for (const env of retained) {
      const backlog = env.refs?.backlog;
      if (env.from !== HUB || env.kind !== "task" || !Array.isArray(backlog) || backlog.length > 64) continue;
      for (const task of backlog) if (Number.isSafeInteger(task) && task > 0) ids.add(task);
    }
    return ids;
  }

  attemptState(): Record<string, number> {
    return Object.fromEntries(this.state.attempts);
  }

  tap(fn: (e: BusEvent) => void): () => void {
    this.state.taps.add(fn);
    return () => this.state.taps.delete(fn);
  }

  /** Paused by the console or the budget relay, whatever the adapter's own state. */
  isPaused(id: PeerId): boolean {
    return this.state.paused.has(id);
  }

  pause(id: PeerId): void {
    // Transient holds are not in BusSnapshot; their owners persist durable policy.
    this.state.paused.add(id);
    this.host.emit({ t: "state", peer: id, state: this.host.stateOf(id) });
  }

  resume(id: PeerId): void {
    if (!this.state.paused.delete(id)) return;
    this.host.emit({ t: "state", peer: id, state: this.host.stateOf(id) });
    void this.host.drain(id);
  }

  /** Context the hub wants the peer to see once: it rides in front of the next delivery instead of costing a turn of its own. */
  preface(id: PeerId, text: string): void {
    if (remoteId(id)) return;
    this.stagePreface(id, text);
    this.host.persist();
  }

  stagePreface(id: PeerId, text: string): void {
    const body = uniqueMemoryLines(quoteNotes(text));
    const existing = this.state.prefaces.get(id);
    if (existing) {
      // A fresh daemon recalls again after restoring queued context. Merge repeated blocks,
      // retain distinct context and keep the original envelope id/hop for retry bookkeeping.
      this.state.prefaces.set(id, { ...existing, body: mergePrefaces(existing.body, body) });
      return;
    }
    this.state.prefaces.set(id, newEnvelope(HUB, body, { to: [id], kind: "presence" }));
  }

  /** Another peer's shared note: rides in the preface like recall. The newest NOTES_KEPT stay; older ones remain in amem. */
  note(id: PeerId, line: string): void {
    if (remoteId(id)) return;
    const existing = this.state.prefaces.get(id);
    this.state.prefaces.set(id, existing ? { ...existing, body: keepNotes(uniqueMemoryLines(appendNote(existing.body, line)), this.host.opts.notesKept?.() ?? NOTES_KEPT) } : newEnvelope(HUB, uniqueMemoryLines(line), { to: [id], kind: "presence" }));
    this.host.persist();
  }

  /** A preface that went out with a failed delivery comes back ahead of whatever was prefaced meanwhile, instead of replacing it. */
  restorePreface(id: PeerId, env: Envelope): void {
    if (remoteId(id)) return;
    const now = this.state.prefaces.get(id);
    this.state.prefaces.set(id, !now ? { ...env, body: uniqueMemoryLines(env.body) } : now.id === env.id ? { ...now, body: uniqueMemoryLines(now.body) } : { ...env, body: keepNotes(mergePrefaces(env.body, now.body), this.host.opts.notesKept?.() ?? NOTES_KEPT) });
  }
}
