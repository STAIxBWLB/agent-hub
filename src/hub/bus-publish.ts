// The publishing, review provenance and roster fan-out of `Bus` (#1830 S7b), moved here from bus.ts without behaviour changes.
import { SEEN_CAP, remoteId, type BusHost, type BusState, type PublishResult } from "./bus-types.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import { HUB, MAX_HOP, type Envelope, type PeerId } from "./envelope.ts";
import { MAX_DEFERRED_HUB, RecoveryDeferredHubError } from "./deferred-hub.ts";

/** The publishing, review provenance and roster fan-out of `Bus`; shared fields live on `BusState`, everything else on `BusHost`. */
export class BusPublish {
  constructor(private readonly state: BusState, private readonly host: BusHost) {}

  /** Returns the peers the envelope was accepted for, including durable deferred notices. */
  publish(env: Envelope): PeerId[] {
    return this.publishResult(env).targets;
  }

  clearReviewProvenance(peer: PeerId): void {
    this.state.reviewParents.delete(peer);
    for (const [id, source] of this.state.reviewResponses) if (source.peer === peer) this.state.reviewResponses.delete(id);
  }

  /** Host-derived observer provenance. Caller-supplied response/package markers are stripped.
   * ponytail: active turns and 128 delivered parent IDs per peer are attributable; arbitrary later
   * native-session paraphrases need explicit session provenance, never content matching or PII authority.
   */
  reviewResponse(env: Envelope, parentId?: string): Envelope {
    if (env.from === HUB) return env;
    const pulled = this.state.lastPulled.get(env.from)?.originals ?? [], pushed = this.state.lastDelivery.get(env.from)?.originals ?? [];
    const active = pulled.length ? pulled : pushed;
    const parent = parentId
      ? pulled.find(item => item.id === parentId && isReviewObserverExcluded(item)) ?? pushed.find(item => item.id === parentId && isReviewObserverExcluded(item))
      : active.find(isReviewObserverExcluded);
    const known = this.state.reviewResponses.get(env.id);
    let durableScope: string | undefined;
    try { durableScope = this.host.opts.reviewObserverScope?.(env.from); }
    catch { durableScope = "review-scope-unavailable"; } // Unknown provenance cannot clear an observer exclusion.
    const source = parent?.refs?.reviewPackage ?? parent?.refs?.reviewResponse
      ?? (parentId ? this.state.reviewParents.get(env.from)?.get(parentId) : undefined)
      ?? (known?.peer === env.from ? known.source : undefined) ?? durableScope;
    const { reviewPackage: _package, reviewResponse: _response, ...refs } = env.refs ?? {};
    if (source && (env.kind === "chat" || env.kind === "status")) {
      this.state.reviewResponses.set(env.id, { peer: env.from, source });
      if (this.state.reviewResponses.size > SEEN_CAP) this.state.reviewResponses.delete(this.state.reviewResponses.keys().next().value!);
      return { ...env, refs: { ...refs, reviewResponse: source } };
    }
    return _package !== undefined || _response !== undefined ? { ...env, refs } : env;
  }

  /** Publication outcome distinguishes a policy drop from an empty audience. */
  publishResult(env: Envelope): PublishResult {
    if (this.state.closed) return { targets: [] };
    env = this.reviewResponse(env);
    if (this.host.storageError) throw new Error("delivery journal unavailable");
    if (this.state.seen.has(env.id) || this.state.deferredHub.has(env.id)) return { targets: [] };
    this.host.checkRemotePublication(env);
    if (this.state.recoveryHeld && (this.state.deferHub || this.state.replayingHub) && env.from === HUB && env.priority !== "fyi" && env.hop <= MAX_HOP) {
      if (this.state.deferredHub.size >= MAX_DEFERRED_HUB) throw new RecoveryDeferredHubError();
      const targets = this.audience(env);
      const copy = structuredClone({ ...env, to: targets });
      this.state.deferredHub.set(copy.id, copy);
      try { this.host.persist(); }
      catch (error) { this.state.deferredHub.delete(copy.id); throw error; }
      return { targets };
    }
    return this.publishNow(env);
  }

  publishNow(env: Envelope): PublishResult {
    if (this.state.closed) return { targets: [] };
    if (this.host.storageError) throw new Error("delivery journal unavailable");
    if (this.state.seen.has(env.id)) return { targets: [] };
    const rooms = this.host.checkRemotePublication(env);
    for (const room of rooms) { const reserved = this.state.remoteReservations.get(room) ?? new Set<string>(); reserved.add(env.id); this.state.remoteReservations.set(room, reserved); }
    try {
      this.state.seen.set(env.id, env);
      if (this.state.seen.size > SEEN_CAP) this.state.seen.delete(this.state.seen.keys().next().value as string);

      // fyi is for the record (console now, task board from M4), never worth an agent's turn.
      const dropped = env.hop > MAX_HOP ? "hop" : env.priority === "fyi" ? "fyi" : undefined;
      this.host.emit({ t: "envelope", env, ...(dropped ? { dropped } : {}) });
      if (dropped) { this.host.persist(); return { targets: [], dropped }; }

      const hushed = this.hushed(env);
      if (hushed.length) this.host.emit({ t: "quiet", env, peers: hushed.map((h) => h.peer), reason: hushed[0]!.reason });
      const targets = this.audience(env).filter((id) => !hushed.some((h) => h.peer === id) || !this.host.isRostered(id));
      this.state.suppressDrain = !!this.host.journal;
      try { for (const id of targets) {
        const peer = this.host.peers.get(id);
        if (!peer) { this.host.enqueue(id, env); continue; }
        if (!this.host.journal && !this.host.held(id) && env.priority === "important" && !remoteId(id) && peer.steer && this.host.stateOf(id) === "busy" && !this.host.invocationTurnOpen(id)) {
          // Not queued while the steer is in flight, or an idle transition would deliver it a second time.
          try { this.host.beforeReviewInputHandoff(id, [env]); }
          catch { this.host.enqueue(id, env); continue; }
          this.state.steering++;
          const deliveryId = crypto.randomUUID();
          this.state.activeDeliveries.set(deliveryId, id);
          if (this.host.journal) this.host.durableHandoff(id, deliveryId, [env], [env]);
          this.host.noteSteering(id, [env]);
          const steerResult = this.host.journal ? peer.steer([env], deliveryId) : peer.steer([env]);
          steerResult.then(() => { this.host.delivered(id, [env]); }).catch(() => {
            this.host.deliveryFailed(id);
            if (this.host.journal) this.host.journal.transition(deliveryId, "needs_review", "adapter steering outcome is uncertain", undefined, "push error");
            this.state.activeDeliveries.delete(deliveryId);
            if (!this.host.journal) this.host.enqueue(id, env, true);
          }).finally(() => { this.state.steering--; });
        } else this.host.enqueue(id, env);
      } } finally { this.state.suppressDrain = false; }
      if (this.host.journal) {
        this.host.persist();
        if (!this.state.flushingHub) this.host.onQueues?.();
        for (const id of targets) {
          const peer = this.host.peers.get(id);
          if (!this.host.held(id) && env.priority === "important" && !remoteId(id) && peer?.steer && this.host.stateOf(id) === "busy") void this.host.steerQueued(id, env); // steerQueued itself refuses to join an invocation's turn
          else void this.host.drain(id);
        }
      }
      const offRoster = targets.filter(id => !this.host.isRostered(id));
      if (offRoster.length) this.host.emit({ t: "off_roster", env, peers: offRoster });
      return { targets };
    } finally { for (const room of rooms) { const reserved = this.state.remoteReservations.get(room); reserved?.delete(env.id); if (!reserved?.size) this.state.remoteReservations.delete(room); } }
  }

  /** Explicit off-roster recipients, including unattached retained targets; broadcasts have none. */
  offRosterRecipients(env: Envelope): PeerId[] {
    return [...new Set(env.to ?? [])].filter(peer => peer !== env.from && !this.host.isRostered(peer));
  }

  /** Membership changed externally: reconsider delivery, keeping every independent hold intact. */
  rosterChanged(peer: PeerId): void {
    if (this.state.closed) return;
    this.host.onQueues?.();
    void this.host.drain(peer);
  }

  /** Who an envelope is queued for: its `to`, or every peer but its sender. */
  audience(env: Envelope): PeerId[] {
    const known = new Set(this.host.peers.keys());
    // Probe each unresolved name once, keeping the original order and duplicates in the result.
    for (const id of new Set(env.to)) {
      if (id === env.from || known.has(id)) continue;
      if (this.state.queues.has(id) || (this.host.isRostered(id) && this.host.journal?.hasPeer(id))) known.add(id);
    }
    return (env.to ?? [...this.host.peers.keys()]).filter((id) => id !== env.from && (known.has(id) || !this.host.isRostered(id)) && (env.to !== undefined || this.host.isRostered(id)) && (env.to !== undefined || !remoteId(id)));
  }

  /** The recipients of `env` that the silence policy holds it back from, each with why (issue #107). */
  hushed(env: Envelope): { peer: PeerId; reason: string }[] {
    if (!this.host.opts.silence || env.hop > MAX_HOP || env.priority === "fyi") return [];
    return this.audience(env).filter(peer => this.host.isRostered(peer)).flatMap((peer) => {
      const reason = this.host.opts.silence!(env, peer);
      return reason ? [{ peer, reason }] : [];
    });
  }

  /** A recently published envelope, for resolving `reply_to`. */
  get(id: string): Envelope | undefined {
    return this.state.seen.get(id) ?? this.state.deferredHub.get(id);
  }

  /** Only newly saved versioned review packages may interpret absent as permission for explicit publication. */
  reviewEnvelopeStatus(id: string): "published" | "absent" | "unknown" | "failed" | "discarded" {
    if (this.state.closed || this.host.storageError || !this.host.journal) return "unknown";
    try {
      const state = this.host.journal.reviewEnvelopeState(id);
      if (state === "failed" || state === "discarded") return state;
      return state ? "published" : "absent";
    }
    catch { return "unknown"; }
  }

  hasUnsettledReviewScope(peer: PeerId, task?: number): boolean {
    if (this.state.closed || this.host.storageError) return true;
    if (!this.host.journal) return false; // Ephemeral test buses retain the existing delivered-parent scope.
    try {
      const revision = this.host.journal.revision();
      if (revision !== this.state.reviewScopeRevision) { this.state.reviewScopeCache.clear(); this.state.reviewScopeRevision = revision; }
      const key = JSON.stringify([peer, task ?? null]), cached = this.state.reviewScopeCache.get(key);
      if (cached !== undefined) return cached;
      const held = this.host.journal.hasUnsettledReviewScope(peer, task);
      this.state.reviewScopeCache.set(key, held);
      if (this.state.reviewScopeCache.size > 512) this.state.reviewScopeCache.delete(this.state.reviewScopeCache.keys().next().value!);
      return held;
    } catch { return true; }
  }

  /** Explicit recovery reuses the immutable package envelope; a durable publication is never replayed. */
  publishReviewEnvelope(env: Envelope): PeerId[] {
    if (env.from !== HUB || env.kind !== "review" || !env.refs?.reviewPackage || !env.to?.length) throw new Error("review package envelope is invalid; refresh the saved package before retrying");
    const status = this.reviewEnvelopeStatus(env.id);
    if (status === "published") {
      this.host.journal!.reviewEnvelopePublished(env.id, env);
      return [...env.to];
    }
    if (status === "failed" || status === "discarded")
      throw new Error(`saved review package delivery is ${status}; inspect ahub queue list --peer ${env.to[0]} and ahub queue show <delivery-id> before retrying`);
    if (status !== "absent") throw new Error("review package publication evidence is unavailable; inspect ahub queue list before retrying");
    // A pre-checkpoint observer may have thrown after remembering the id but before any durable enqueue or native effect.
    this.state.seen.delete(env.id);
    return this.publish(env);
  }
}
