// The pull, drains and relevance screening of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { DIGEST_MAX, MAX_ATTEMPTS, PULL_BUDGET_BYTES, ReviewInputHandoffError, remoteId, type BusHost, type BusState } from "./bus-types.ts";
import { frame, HUB, isInvocationKind, type Envelope, type PeerId } from "./envelope.ts";

/** The pull, drains and relevance screening of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusDrain {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  /**
   * What one push delivery would take (the preface, then `take`'s batch), explicitly pulled by its attached session and recorded as
   * completed: the tool result that returns it is the readback, so nothing waits for settlement and nothing is ever
   * `accepted` (issue #205). It is checkpointed like a push, so queued rows of the same envelopes (an operator retry)
   * are grouped into it, and registered for `reply_to` like a push. Undefined while held. A failed journal write puts
   * back only this peer's queue and preface (every pause stays) and stops the bus like any other journal failure.
   * ponytail: recorded completed at hand-out, before anything shows the model saw it: a reply lost on the way, a tool
   * call cancelled (Esc) or a plugin that dies loses the batch, and `ahub queue resolve --action retry` refuses a
   * terminal row. The completed row keeps the envelopes (`ahub queue show <id>`) to resend by hand; take/confirm in two
   * steps if loss is ever observed.
   */
  pull(id: PeerId, options: { allowNeedsReviewHold?: boolean } = {}): Envelope[] | undefined {
    if (remoteId(id)) return undefined; // A local inbox read is not signed remote queue admission.
    if (this.host.storageError) throw new Error("delivery journal unavailable");
    if (this.host.held(id) && !(options.allowNeedsReviewHold === true && this.pullMayReadBehindNeedsReview(id))) return undefined;
    const queue = this.state.queues.get(id) ?? [];
    this.dropIrrelevant(id, queue);
    const preface = this.state.prefaces.get(id);
    if (!preface && !queue.length) return [];
    const queued = [...queue];
    // A pull-only peer drains within a byte budget (oldest first, important ones marked as they always were); an attached channel session that pulls keeps one push's worth (#493).
    const batch = [...(preface ? [preface] : []), ...(this.host.peers.get(id)?.pullOnly ? this.takeBudget(id, queue) : this.take(id, queue))];
    let out: Envelope[] = [];
    const deliveryId = crypto.randomUUID();
    try {
      out = this.host.retryOut(id, batch, batch);
      this.host.beforeReviewInputHandoff(id, batch);
      this.state.prefaces.delete(id);
      // Before the checkpoint, as in a drain, so the persisted snapshot carries it; a failed policy read rolls back too.
      this.host.remember(out);
      this.host.journal?.transaction(() => {
        this.host.durableHandoff(id, deliveryId, batch, out, false); // observe only after this outer transaction commits
        this.host.journal!.completeDelivered(deliveryId, id, "pull", "read through hub_inbox");
      });
    } catch (error) {
      queue.splice(0, queue.length, ...queued);
      if (preface) this.state.prefaces.set(id, preface);
      if (!(error instanceof ReviewInputHandoffError)) this.host.storageError = "delivery journal unavailable";
      throw error;
    }
    if (this.host.journal) {
      this.host.memoryDelivery(id, deliveryId, out, "rendered", batch);
      this.host.memoryDelivery(id, deliveryId, out, "delivered", batch);
    }
    this.state.lastPulled.set(id, { out, originals: batch });
    this.host.rememberReviewParents(id, batch, false);
    if (batch.length) { try { this.host.onPulled?.(id, batch); } catch { /* metadata observation cannot change a committed inbox result */ } }
    this.state.failureStreak.delete(id); this.state.lastFailure.delete(id); // read, as a completed push receipt clears them
    try { this.host.onQueues?.(); } catch { /* a committed inbox result must still reach its caller */ }
    return out;
  }

  /** Explicit inbox reads may pass only a needs_review hold; every other recovery fence still blocks. */
  pullMayReadBehindNeedsReview(id: PeerId): boolean {
    if (!this.host.journal || this.state.closed || this.host.storageError || !this.host.isRostered(id) || this.state.recoveryHeld || this.state.paused.has(id) || this.host.opts.deliveryHeld?.(id) === true) return false;
    if (this.state.pendingOutcomes.some(row => row.peer === id)) return false;
    const unresolved = this.host.journal.unresolved(id);
    return unresolved.some(row => row.state === "needs_review") &&
      unresolved.every(row => row.state === "needs_review" || row.state === "queued");
  }

  async drain(id: PeerId): Promise<void> {
    if (this.host.storageError || this.state.draining.has(id) || !this.host.peers.has(id)) return;
    if (remoteId(id)) this.host.expireRemoteQueues();
    this.state.draining.add(id);
    try {
      const peer = this.host.peers.get(id)!;
      const queue = this.state.queues.get(id)!;
      while (!this.host.storageError && queue.length && this.host.deliverable(id)) {
        if (this.dropIrrelevant(id, queue) && !queue.length) break;
        const delay = remoteId(id) ? 0 : this.host.wait(queue);
        if (delay > 0) { this.arm(id, delay); break; }
        const preface = remoteId(id) ? undefined : this.state.prefaces.get(id);
        // Durable queues retain the batch while asynchronous condensation runs. Another publish
        // may checkpoint during that wait; it must not checkpoint the batch out of existence.
        if (!this.host.journal) this.state.prefaces.delete(id);
        const batch = this.take(id, queue, !this.host.journal);
        this.state.preparing.set(id, batch);
        const delivery = preface ? [preface, ...batch] : batch;
        const mayCondense = this.host.opts.condense && !remoteId(id) && !delivery.some((e) => e.priority === "important" || remoteId(e.from));
        this.state.condensing += mayCondense ? 1 : 0;
        let out: Envelope[];
        try {
          const condensed = mayCondense ? await this.host.opts.condense!(delivery).catch(() => delivery) : delivery;
          out = this.host.retryOut(id, delivery, condensed);
        } finally { this.state.condensing -= mayCondense ? 1 : 0; }
        // #1447: the batch is still preparation, not a started native turn. Urgent work
        // queued during condensation must participate in the next take, ahead of chat.
        if (mayCondense && queue.some(env => env.priority === "important")) {
          if (!this.host.journal) {
            if (preface) this.host.restorePreface(id, preface);
            queue.unshift(...batch.filter(env => !this.state.withdrawn.has(env.id)));
          }
          continue;
        }
        // A session that cannot show pushes may have taken the peer while this was condensed (issue #205).
        if (!this.host.deliverable(id)) {
          if (!this.host.journal) { if (preface) this.host.restorePreface(id, preface); queue.unshift(...batch.filter((e) => !this.state.withdrawn.has(e.id))); }
          break;
        }
        // The final recheck (issue #106): a task can close while the delivery was condensed or prepared.
        if (batch.some((e) => !this.isRelevant(id, e))) {
          if (!this.host.journal) { if (preface) this.host.restorePreface(id, preface); queue.unshift(...batch.filter((e) => !this.state.withdrawn.has(e.id))); }
          this.dropIrrelevant(id, queue);
          continue;
        }
        const deliveryId = crypto.randomUUID();
        if (this.host.journal) {
          if ((!remoteId(id) && this.state.prefaces.get(id) !== preface) || batch.some((e) => !queue.some((item) => item.id === e.id))) continue;
          this.host.beforeReviewInputHandoff(id, delivery);
          const queued = [...queue], seen = [...this.state.seen];
          for (const env of batch) queue.splice(queue.findIndex((item) => item.id === env.id), 1);
          this.state.prefaces.delete(id);
          this.host.remember(out); // the checkpoint must retain rendered reply ids across a restart
          try { this.host.durableHandoff(id, deliveryId, delivery, out); }
          catch (error) {
            queue.splice(0, queue.length, ...queued);
            if (preface) this.state.prefaces.set(id, preface);
            this.state.seen.clear();
            for (const [key, env] of seen) this.state.seen.set(key, env);
            throw error;
          }
          this.state.activeDeliveries.set(deliveryId, id);
        } else {
          try { this.host.beforeReviewInputHandoff(id, delivery); }
          catch (error) {
            if (preface) this.host.restorePreface(id, preface);
            queue.unshift(...batch.filter(e => !this.state.withdrawn.has(e.id)));
            throw error;
          }
          this.host.remember(out);
        }
        this.state.lastPulled.delete(id);
        this.state.lastDelivery.set(id, { out, originals: delivery });
        for (const env of delivery) if (env.kind === "invocation") this.state.invocationDeliveries.set(env.id, deliveryId);
        if (remoteId(id)) this.state.remoteTransport.set(deliveryId, { peer: id, originals: delivery });
        this.state.preparing.delete(id); // from here on the transport/journal owns settlement
        try {
          if (remoteId(id)) {
            const env = delivery[0], expiry = env && this.state.remoteQueueExpires.get(id)?.get(env.id);
            if (!env || delivery.length !== 1 || expiry === undefined || expiry <= Date.now() || !peer.setRemoteDeadline) throw new Error("remote queue deadline unavailable");
            peer.setRemoteDeadline(env.id, expiry);
          }
          try { this.host.onDeliver?.(id, delivery); } catch { /* observation must never affect delivery */ }
          if (this.host.journal) await peer.deliver(out, deliveryId);
          else { await peer.deliver(out); this.host.delivered(id, delivery); }
        } catch {
          if (this.host.journal) this.host.uncertain(id, deliveryId, "adapter delivery outcome is uncertain");
          else if (delivery.some(env => env.kind === "invocation")) {
            this.state.recoveryHeldPeers.add(id);
            for (const env of delivery) if (env.kind === "invocation") this.host.onInvocationUncertain?.(env.id);
          } else this.failed(id, delivery);
          break;
        } finally { this.state.remoteTransport.delete(deliveryId); }
      }
    } catch (error) { if (!(error instanceof ReviewInputHandoffError)) this.host.storageError = "delivery journal unavailable"; }
    finally { this.state.preparing.delete(id); this.state.draining.delete(id); this.host.onQueues?.(); }
  }

  isRelevant(id: PeerId, env: Envelope): boolean {
    return this.irrelevance(id, env) === undefined;
  }

  /** Why a queued envelope no longer goes to `id`, or undefined when it still does. */
  irrelevance(id: PeerId, env: Envelope): string | undefined {
    const verdict = this.state.withdrawn.has(env.id) ? false : this.host.opts.relevant?.(id, env) ?? true;
    return verdict === true ? undefined : typeof verdict === "string" ? verdict : `stale: task #${env.refs?.task ?? "?"} is no longer open for ${id}`;
  }

  /**
   * A notice about the recipient's open task can wait out a whole Codex turn; once the task is closed it would only
   * start a turn of its own (issue #106). Checked when the delivery is built, not when the notice was published. Only
   * this recipient's copy goes: the other queues keep theirs, and no other delivery record changes.
   */
  dropIrrelevant(id: PeerId, queue: Envelope[]): boolean {
    if (!this.host.opts.relevant && !this.state.withdrawn.size) return false;
    let dropped = false;
    for (let i = queue.length - 1; i >= 0; i--) {
      const env = queue[i]!;
      const reason = this.irrelevance(id, env);
      if (reason === undefined) continue;
      queue.splice(i, 1);
      dropped = true;
      if (this.host.journal) this.state.pendingOutcomes.push({ id: crypto.randomUUID(), peer: id, state: "discarded", createdAt: Date.now(), originals: [env], out: [], reason });
      this.host.emit({ t: "stale", env, peer: id, reason });
    }
    if (dropped) {
      this.host.persist();
      this.host.onQueues?.();
    }
    return dropped;
  }

  /**
   * The next delivery: important envelopes first (they are why the queue is ready), then the rest in order.
   * An envelope that already failed once goes alone, so a poison one cannot take a digest down with it.
   */
  take(id: PeerId, queue: Envelope[], remove = true): Envelope[] {
    const digestMax = this.host.opts.digestMax?.() ?? DIGEST_MAX;
    const ordered = [...queue.filter((e) => e.priority === "important"), ...queue.filter((e) => e.priority !== "important")];
    const batch: Envelope[] = [];
    for (const env of ordered) {
      const failedBefore = this.state.attempts.has(`${id}:${env.id}`);
      if (failedBefore && batch.length) break;
      // #445 C2: an invocation or its result goes alone, so the reply to the turn answers exactly one of them.
      if (isInvocationKind(env) && batch.length) break;
      batch.push(env);
      if (failedBefore || remoteId(id) || batch.length === digestMax || isInvocationKind(env)) break;
    }
    if (remove) for (const env of batch) queue.splice(queue.indexOf(env), 1);
    return batch;
  }

  /**
   * #713: what one pull hands a pull-only peer. Oldest first, so the oldest ordinary item is never kept behind newer important ones (the push order is important
   * first; a pull is a catch-up). The budget counts each item's rendered bytes as the peer will read them (`frame`), and the first item always goes, so one huge
   * envelope cannot stall the queue. An envelope that already failed once still goes alone, as in `take`.
   */
  takeBudget(id: PeerId, queue: Envelope[]): Envelope[] {
    const pullBudgetBytes = this.host.opts.pullBudgetBytes?.() ?? PULL_BUDGET_BYTES;
    const batch: Envelope[] = [];
    let bytes = 0;
    for (const env of queue) {
      const failedBefore = this.state.attempts.has(`${id}:${env.id}`);
      if (failedBefore && batch.length) break;
      const size = Buffer.byteLength(frame(env)) + 2;
      if (batch.length && bytes + size > pullBudgetBytes) break;
      if (isInvocationKind(env) && batch.length) break; // #445 C2: alone, as in `take`
      batch.push(env); bytes += size;
      if (failedBefore || isInvocationKind(env)) break;
    }
    for (const env of batch) queue.splice(queue.indexOf(env), 1);
    return batch;
  }

  arm(id: PeerId, ms: number): void {
    clearTimeout(this.state.timers.get(id));
    const timer = setTimeout(() => void this.drain(id), ms);
    timer.unref?.();
    this.state.timers.set(id, timer);
  }

  /** At-least-once: back to the queue head and retried after a pause; given up after MAX_ATTEMPTS so one poison envelope cannot block the peer. */
  /** Delivery health is independent of task outcome: only a completed delivery clears the streak. */
  failingPeers(): Record<PeerId, string> {
    return Object.fromEntries([...this.state.failureStreak].filter(([, n]) => n >= 3).map(([peer]) => [peer, this.state.lastFailure.get(peer) ?? "delivery retries exhausted"]));
  }

  hasInFlight(peer: PeerId): boolean {
    return [...this.state.activeDeliveries.values()].includes(peer) || this.state.draining.has(peer);
  }

  failed(id: PeerId, envs: Envelope[], reason = "delivery failed without an error detail", quota = false): void {
    const maxAttempts = this.host.opts.maxAttempts?.() ?? MAX_ATTEMPTS;
    if (!this.host.journal) this.host.deliveryFailed(id);
    // A quota refusal ran no work. The budget pause fences retries until reset; it is not a poison attempt.
    const quotaPaused = quota && this.state.paused.has(id);
    this.state.lastFailure.set(id, reason.replace(/\s+/g, " ").slice(0, 300));
    if (!quotaPaused && envs.some((env) => !(env.from === HUB && env.kind === "presence") && (this.state.attempts.get(`${id}:${env.id}`) ?? 0) + 1 >= maxAttempts)) {
      this.state.failureStreak.set(id, (this.state.failureStreak.get(id) ?? 0) + 1);
    }
    const keep = envs.filter((env) => {
      // Only the recall block is a preface. The hub also sends task and review envelopes, and those are retried like any other.
      if (env.from === HUB && env.kind === "presence") {
        this.host.restorePreface(id, env); // rides again on the next delivery, without counting as a failed envelope
        return false;
      }
      if (env.kind === "invocation") {
        const key = `${id}:${env.id}`, n = (this.state.attempts.get(key) ?? 0) + 1;
        let read = false;
        try { read = this.host.canRetryInvocation?.(env.id) === true; } catch { /* Unknown refuses replay. */ }
        if (read && n < 2) { this.state.attempts.set(key, n); return true; }
        this.state.attempts.delete(key);
        this.host.emit({ t: "undeliverable", env, peer: id, reason: "invocation safe delivery refusal; no further automatic retry" });
        return false;
      }
      if (quotaPaused) return true;
      const key = `${id}:${env.id}`;
      const n = (this.state.attempts.get(key) ?? 0) + 1;
      if (n < maxAttempts) return this.state.attempts.set(key, n);
      this.state.attempts.delete(key);
      this.host.emit({ t: "undeliverable", env, peer: id, reason: this.state.lastFailure.get(id) });
      return false;
    });
    this.state.queues.get(id)!.unshift(...keep);
    this.host.persist();
    // The idle transition caused by the failure itself may have been swallowed by the `draining` guard.
    this.arm(id, this.host.opts.retryMs);
  }
}
