import type { DeliveryFailureCause } from "./delivery-failure.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import { remoteEnvelope, DIGEST, HUB, isInvocationKind, newEnvelope, noteLine, parseMarker, type Envelope, type EnvelopeOpts, type PeerId, type PeerState, type Priority } from "./envelope.ts";
import type { PeerAdapter, DeliveryReceipt } from "./peers.ts";
import type { QueuePressure } from "./queue-backpressure.ts";
import { queueMetadata, type QueueMetadata } from "./queue-metadata.ts";
import { DeliveryJournal, type JournalDelivery, type JournalResolution } from "./delivery-journal.ts";
import { parseRemotePeerId } from "../rooms/application.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { stripRecordLines } from "../memory/records.ts";
import { BusState, DEFAULT_BUS, QUEUE_TIME_CAP, QUEUE_TIME_PEERS_CAP, QUEUE_TIME_TOTAL_CAP, capPriority, holdsPeerWide, remoteFingerprint, remoteId, resolveTo } from "./bus-types.ts";
import type { AcceptedDeliveryExpiry, BusEvent, BusHost, BusOptions, BusSnapshot, PublishResult } from "./bus-types.ts";
import { BusRecovery } from "./bus-recovery.ts";
import { BusQueue } from "./bus-queue.ts";
import { BusReceipts } from "./bus-receipts.ts";
import { BusRemote } from "./bus-remote.ts";
import { BusPublish } from "./bus-publish.ts";
import { BusDelivery } from "./bus-delivery.ts";
import { BusDrain } from "./bus-drain.ts";
export type { DeliveryReceipt } from "./peers.ts";

export type { PublishResult, AcceptedDeliveryExpiry, BusEvent, BusOptions, BusSnapshot } from "./bus-types.ts";
export { ReviewInputHandoffError, DEFAULT_BUS, MAX_ATTEMPTS, DIGEST_MAX, PULL_BUDGET_BYTES, NOTES_KEPT, ROOM_PROOF_UNAVAILABLE_REASON, ROOM_EPOCH_ROTATED_REASON } from "./bus-types.ts";

export class Bus implements BusHost {
  readonly peers = new Map<PeerId, PeerAdapter>();
  readonly opts: BusOptions;
  readonly journal?: DeliveryJournal;
  private readonly state = new BusState();
  private readonly modRecovery = new BusRecovery(this.state, this);
  private readonly modQueue = new BusQueue(this.state, this);
  private readonly modReceipts = new BusReceipts(this.state, this);
  private readonly modRemote = new BusRemote(this.state, this);
  private readonly modPublish = new BusPublish(this.state, this);
  private readonly modDelivery = new BusDelivery(this.state, this);
  private readonly modDrain = new BusDrain(this.state, this);

  // The four maps that moved into `BusState` stay readable as instance properties, the shape they had before the
  // split; tests reach some of them through a cast, which the compiler cannot check for us.
  get queues(): BusState["queues"] { return this.state.queues; }
  get prefaces(): BusState["prefaces"] { return this.state.prefaces; }
  get activeDeliveries(): BusState["activeDeliveries"] { return this.state.activeDeliveries; }
  get pendingOutcomes(): BusState["pendingOutcomes"] { return this.state.pendingOutcomes; }
  /**
   * The queue lengths changed. `publish` emits its envelope event *before* it enqueues, and a delivery emits
   * nothing at all, so anything that renders `queued` off a bus event records the count from before the change
   * and is never corrected once the queue empties (measured: status.json kept `queued 4` on an empty queue).
   */
  onQueues?: () => void;
  /** Host-only registration observation; never changes delivery or peer state. */
  onPeerAdded?: (peer: PeerId) => void;
  /**
   * #445 C2: a peer's answer to a delivery, offered BEFORE anything is built from it. The host returns true when the answer belongs to an invocation it
   * took over: the bus then publishes nothing, stores nothing, emits no event and lets no tap, queue, digest or memory path see it. `answers` is what the
   * peer was handed (the request is in it, never condensed), so a reply that answers an invocation is found by identity, not by addressing.
   */
  onAnswer?: (peer: PeerId, text: string, answers: readonly Envelope[]) => boolean;
  /** Completed adapter answers only, under the same public-input observer ceiling as memory delivery. */
  onFinalAnswer?: (peer: PeerId, text: string, context: { out: readonly Envelope[]; originals: readonly Envelope[] }) => void;
  /** Count-only forwarding telemetry; never emitted for a private, review-scoped or unbound answer. */
  onFinalAnswerBytes?: (peer: PeerId, counts: { before: number; after: number }) => void;
  /** Host ledger authority; absent or unknown never permits invocation replay. */
  canRetryInvocation?: (id: string) => boolean;
  onInvocationUncertain?: (id: string) => void;
  /** Validated transport receipts, ids only; application admission is not a capability result. */
  onInvocationReceipt?: (id: string, state: "completed" | "failed_safe" | "needs_review") => void;
  hasInvocationTurn(peer: PeerId): boolean { return this.invocationTurnOpen(peer); }

  releaseInvocation(id: string): void { return this.modDelivery.releaseInvocation(id); }
  invocationUncertain(id: string): boolean { return this.modDelivery.invocationUncertain(id); }

  holdInvocation(id: string, reason: string, target?: PeerId, failureCause?: DeliveryFailureCause): void { return this.modDelivery.holdInvocation(id, reason, target, failureCause); }

  /** Actual transport admission, using originals even when a digest was condensed. Never an enqueue metric. */
  onDelivered?: (peer: PeerId, originals: Envelope[], deliveryId?: string) => void;
  /** Metadata-only current-input observation after a successful inbox handout; never a transport ACK. */
  onPulled?: (peer: PeerId, originals: Envelope[]) => void;
  /** Metadata-only observation when an important message actually begins a steer; never a transport ACK. */
  onSteering?: (peer: PeerId, originals: Envelope[]) => void;
  /** Before deliver's synchronous busy transition, with originals rather than a condensed digest. */
  onDeliver?: (peer: PeerId, originals: Envelope[]) => void;
  /** Final rendered journal payload, and its first positive acknowledgement. Observation cannot alter settlement. */
  onMemoryDelivery?: (peer: PeerId, deliveryId: string, out: Envelope[], field: "rendered" | "delivered") => void;
  /** Synchronous native failure observation, before queue callbacks can finish turn metrics. */
  onDeliveryFailed?: (peer: PeerId) => void;
  storageError?: string;
  /** Verified durable-write recovery edge; observation never changes settlement. */
  onStorageRecovered?: () => void;

  constructor(opts: Partial<BusOptions> = {}) {
    this.opts = { ...DEFAULT_BUS, ...opts };
    this.onDeliver = opts.onDeliver;
    this.journal = opts.journal;
    this.trackingQueuePressure();
    if (this.journal) {
      const state = this.journal.transportSnapshot();
      const bus = state.bus as BusSnapshot;
      if (state.revision > 0 && bus && bus.schemaVersion === 1) this.loadSnapshot(bus);
      for (const id of state.manualPaused) { this.state.manualPaused.add(id); this.state.paused.add(id); }
      for (const row of this.journal.initialDeliveries()) {
        for (const env of row.originals) if (env.kind === "invocation") this.state.invocationDeliveries.set(env.id, row.id);
        if (row.state === "dispatching" || row.state === "accepted" || row.state === "needs_review" && holdsPeerWide(row.peer, row.originals, row.holdsSelf)) this.state.recoveryHeldPeers.add(row.peer); // #1946: a plain uncertainty row holds only itself, for a local peer as for a room peer
        if (row.state === "needs_review" && !remoteId(row.peer) && !holdsPeerWide(row.peer, row.originals, row.holdsSelf)) this.state.restoredPlainHolds.add(row.peer);
      }
    }
  }

  /** Apply future batching and admission limits without disturbing queued work or its existing deadline. */
  configureScheduling(config: Pick<BusOptions, "batchMax" | "batchMs" | "queueCap">): void {
    const { batchMax, batchMs, queueCap } = config;
    if (!Number.isSafeInteger(batchMax) || batchMax < 1 || batchMax > 2_147_483_647 ||
        !Number.isFinite(batchMs) || batchMs < 0 || batchMs > 2_147_483_647 ||
        !Number.isSafeInteger(queueCap) || queueCap < 1 || queueCap > 2_147_483_647) {
      throw new Error("invalid bus scheduling configuration");
    }
    Object.assign(this.opts, { batchMax, batchMs, queueCap });
  }

  add(peer: PeerAdapter): void {
    const newAttachment = this.peers.get(peer.id) !== peer;
    if (peer.remoteRoom !== undefined && (!parseRemotePeerId(peer.id) || typeof peer.remoteRoom !== "string" || !peer.remoteRoom || peer.remoteRoom.length > 256 || !remoteFingerprint(peer.remoteMember))) throw new Error("invalid remote peer binding");
    const pendingRemote = peer.remoteRoom !== undefined && this.hasRemoteWork(peer.id);
    if (peer.remoteRoom !== undefined && pendingRemote) {
      const room = this.state.remoteQueueRooms.get(peer.id), member = this.state.remoteQueueMembers.get(peer.id);
      if (room === undefined || member === undefined) {
        this.expireRemoteQueues();
        if (this.hasRemoteWork(peer.id)) throw new Error("remote queued identity binding unavailable");
      } else if (room !== peer.remoteRoom) throw new Error("remote queued room binding changed");
      else if (member !== peer.remoteMember) throw new Error("remote queued member binding changed");
    }
    if (peer.remoteRoom !== undefined && !pendingRemote) { this.state.remoteQueueRooms.delete(peer.id); this.state.remoteQueueMembers.delete(peer.id); }
    this.clearReviewProvenance(peer.id);
    this.peers.set(peer.id, peer);
    if (this.state.restoredPlainHolds.delete(peer.id)) this.prefaceHeld(peer.id);
    if (!this.state.queues.has(peer.id)) this.state.queues.set(peer.id, []);
    peer.onDelivery = (receipt) => { if (this.peers.get(peer.id) === peer) this.deliveryReceipt(peer.id, receipt); };
    peer.onActivity = (kind, generation) => {
      if (!this.state.closed && this.peers.get(peer.id) === peer && (kind === undefined || peer.state === "busy"))
        this.opts.activity?.(peer.id, kind, generation ?? peer.busyGeneration);
    };
    peer.onDoing = (kind, text) => {
      if (kind === "reset") { this.clearReviewProvenance(peer.id); peer.onActivity?.(undefined); }
      if (!this.state.closed && this.peers.get(peer.id) === peer) this.opts.doing?.(peer.id, kind, text);
    };
    this.opts.activity?.(peer.id, undefined);
    this.opts.doing?.(peer.id, "reset"); // a new adapter never shows what the one it replaces was doing
    // A final still traverses the current onMessage observer exactly once. This one-shot
    // marker is host-local, never a caller-supplied envelope or wire field.
    let finalMessage: { body: string; options: EnvelopeOpts | undefined; complete: boolean } | undefined;
    const receive = (text: string, opts?: EnvelopeOpts, final = false, complete = true) => {
      if (!this.isRostered(peer.id)) return `off roster: ${peer.id}`;
      // #445 C2: an answer to an invocation is found by what the peer was handed, never by how the answer is addressed, so a headless agent whose final answer is
      // normally shared with every peer cannot leak it. It is the invocation's answer when it names the request itself (an adapter may report its delivery complete before
      // it answers, so the receipt cannot decide), or when it names nothing while that invocation's own pushed delivery is still the peer's open turn. A pull updates
      // current-input provenance separately, so it never replaces this answer parent; after the invocation turn ends, a later unnamed message is ordinary.
      const pushed = this.state.lastDelivery.get(peer.id), pulled = this.state.lastPulled.get(peer.id), parentId = opts?.inReplyTo?.id;
      const namedPush = parentId !== undefined && pushed?.out.some(e => e.id === parentId);
      const namedPull = parentId !== undefined && pulled?.out.some(e => e.id === parentId);
      const pushedInvocation = pushed?.out.some(e => e.kind === "invocation") === true;
      const pulledInvocation = pulled?.out.some(e => e.kind === "invocation") === true;
      const answerParent = namedPush && pushedInvocation ? pushed
        : namedPull && pulledInvocation ? pulled
          : parentId === undefined && this.invocationTurnOpen(peer.id)
            ? pushedInvocation ? pushed : pulledInvocation ? pulled : undefined
            : undefined;
      let finalPriority: Priority | undefined;
      if (final) {
        const context = parentId === undefined ? pulled ?? pushed : namedPush ? pushed : namedPull ? pulled : undefined;
        const raw = text;
        finalPriority = parseMarker(raw).priority;
        // Strip before invocation routing, publication, journaling, digests or the console event tap.
        text = stripRecordLines(raw);
        let observable = !this.state.closed && this.peers.get(peer.id) === peer && !!context && opts?.private !== true && !remoteId(peer.id) && !opts?.to?.some(remoteId) && !answerParent;
        try {
          observable &&= this.opts.reviewObserverInputExcluded?.(peer.id, context!.originals) !== true &&
            ![...context!.out, ...context!.originals].some(env => env.private || isReviewObserverExcluded(env) || isInvocationKind(env) || remoteId(env.from) || env.to?.some(remoteId));
        } catch { observable = false; }
        if (observable) {
          if (complete) try { this.onFinalAnswer?.(peer.id, raw, context!); } catch { /* capture is optional and never changes answer routing */ }
          try { this.onFinalAnswerBytes?.(peer.id, { before: Buffer.byteLength(parseMarker(raw).body), after: Buffer.byteLength(parseMarker(text).body) }); } catch { /* count-only observer */ }
        }
      }
      if (this.onAnswer && answerParent && (namedPush || namedPull || parentId === undefined && this.invocationTurnOpen(peer.id))) {
        let taken = false;
        try { taken = this.onAnswer(peer.id, text, answerParent.out) === true; } catch { taken = true; } // a throwing host never turns a callee's answer into a broadcast
        if (taken) return;
      }
      const parsed = parseMarker(text), priority = finalPriority ?? parsed.priority, body = parsed.body;
      if (!body) return;
      // What the peer was handed differs from what it stands for once a delivery was condensed; both the audience
      // and the priority ceiling are about what it stands for.
      const last = (parentId !== undefined && namedPush ? pushed : parentId !== undefined && namedPull ? pulled : pulled ?? pushed);
      const answers = opts?.inReplyTo?.id !== undefined && last?.out.some((e) => e.id === opts.inReplyTo!.id);
      const originals = answers ? last!.originals : undefined;
      // `digest` in the audience stands for the condensed delivery even when a steer, not the digest, is the parent.
      const condensed = !!last?.out.some((e) => e.from === DIGEST);
      const audienceOriginals = originals ?? (opts?.to?.includes(DIGEST) && condensed ? last?.originals : undefined);
      const to = opts?.to?.length ? resolveTo(opts.to, audienceOriginals) : undefined;
      let env = newEnvelope(peer.id, body, { ...opts, ...(to ? { to } : {}), priority: opts?.priority ?? capPriority(peer, priority, opts?.inReplyTo, originals) });
      env = this.reviewResponse(env, opts?.inReplyTo?.id);
      try { this.checkRemotePublication(env); }
      catch (error) {
        if (!(error instanceof PreEffectToolRefusal)) throw error;
        this.note(peer.id, noteLine(HUB, "decision", `your message was not delivered: ${error.message}`));
        return error.message;
      }
      const offRoster = this.offRosterRecipients(env);
      if (offRoster.length && offRoster.length === new Set(env.to?.filter(id => id !== env.from)).size) {
        const reason = `off roster: ${offRoster.join(", ")}`;
        this.note(peer.id, noteLine(HUB, "decision", `your message was not delivered: ${reason}`));
        return reason; // no publication and no limiter spend for an entirely refused audience
      }
      const admittedEnv = offRoster.length ? { ...env, to: env.to!.filter(id => !offRoster.includes(id)) } : env;
      // Limits count what is sent: the envelope as built (a reply goes to its parent's sender, `digest` is resolved,
      // the priority is capped), never the raw `to`.
      const parent = opts?.inReplyTo?.id;
      // Held back from every recipient (issue #107): nothing goes out, so nothing counts against the sender's limits.
      const hushed = this.hushed(env);
      const heldBack = hushed.length > 0 && hushed.length === this.audience(env).length;
      let refused = heldBack ? undefined : this.opts.admit?.(admittedEnv, parent);
      // A turn answer has no caller to refuse: over its important budget it goes out as status, not at all.
      if (refused && env.priority === "important" && !this.opts.admit?.({ ...admittedEnv, priority: "status" }, parent)) {
        // It went out, so the advice on how to send it does not apply.
        this.note(peer.id, noteLine(HUB, "decision", `your [IMPORTANT] message went out as status: ${refused.replace(/[;:] (retry after \d+ s, or )?send it without \[IMPORTANT\]$/, "")}`));
        env = { ...env, priority: "status" };
        refused = undefined;
      }
      if (refused) {
        this.note(peer.id, noteLine(HUB, "decision", `your message was not delivered: ${refused}`));
        return refused;
      }
      let published: PublishResult;
      try { published = this.publishResult(env); }
      catch (error) {
        if (!(error instanceof PreEffectToolRefusal)) throw error;
        this.note(peer.id, noteLine(HUB, "decision", `your message was not delivered: ${error.message}`));
        return error.message;
      }
      if (offRoster.length && published.dropped !== "hop") this.note(peer.id, noteLine(HUB, "decision", `your message is retained off roster for ${offRoster.join(", ")}; delivered to the other recipients`));
      // The sender's result (issue #107): a turn answer has no caller, so it hears it on its next delivery. It counts as
      // not sent only when nobody got it.
      if (hushed.length) this.note(peer.id, noteLine(HUB, "decision", `your message was not delivered to ${hushed.map((h) => h.peer).join(", ")}: ${hushed[0]!.reason}`));
      return heldBack ? hushed[0]!.reason : published.dropped === "hop" ? published : undefined;
    };
    peer.onMessage = (text, opts) => {
      if (this.peers.get(peer.id) !== peer) return;
      const marker = finalMessage?.body === text && finalMessage.options === opts ? finalMessage : undefined;
      if (marker) finalMessage = undefined; // Consume before observers can emit nested diagnostics.
      return receive(text, opts, marker !== undefined, marker?.complete ?? true);
    };
    peer.onFinalAnswer = (text, opts, complete = true) => {
      if (this.state.closed || this.peers.get(peer.id) !== peer) return;
      const previous = finalMessage;
      finalMessage = { body: text, options: opts, complete };
      try { return peer.onMessage?.(text, opts); }
      finally { finalMessage = previous; }
    };
    peer.onFailed = (envs, failure) => {
      // The adapter got the condensed list; what has to come back is what that list replaced.
      const last = this.state.lastDelivery.get(peer.id);
      const same = !!last && envs.length === last.out.length && envs.every((e, i) => e.id === last.out[i]!.id);
      if (this.journal) {
        for (const [deliveryId, owner] of this.state.activeDeliveries) {
          if (owner !== peer.id) continue;
          const row = this.journal.get(deliveryId);
          if (row && row.originals.some((e) => envs.some((incoming) => incoming.id === e.id))) {
            this.deliveryReceipt(peer.id, { id: deliveryId, state: "needs_review", reason: "adapter reported delivery failure without safe-failure evidence", failureCause: failure?.failureCause ?? "turn aborted" });
          }
        }
      } else if (!remoteId(peer.id) && envs.some(env => env.kind === "invocation")) {
        this.state.recoveryHeldPeers.add(peer.id);
        for (const env of envs) if (env.kind === "invocation") this.onInvocationUncertain?.(env.id);
      } else this.failed(peer.id, same ? last.originals : envs, undefined, failure?.quota === true);
    };
    peer.onState = () => {
      if (peer.state === "offline") this.clearReviewProvenance(peer.id);
      if (this.state.closed) return;
      if (this.peers.get(peer.id) !== peer) return;
      if (peer.state === "offline" && this.journal) {
        for (const [id, owner] of [...this.state.activeDeliveries]) if (owner === peer.id) this.uncertain(peer.id, id, "peer disconnected before delivery settlement", "peer offline");
      }
      if (peer.state !== "busy") this.opts.activity?.(peer.id, undefined);
      this.emit({ t: "state", peer: peer.id, state: this.stateOf(peer.id) });
      void this.drain(peer.id);
    };
    if (newAttachment) try { this.onPeerAdded?.(peer.id); } catch { /* observers cannot undo a registered peer */ }
  }

  persist(options: { deferOutcomeAck?: boolean } = {}): void { return this.modRecovery.persist(options); }

  durableHandoff(peer: PeerId, deliveryId: string, originals: Envelope[], out: Envelope[], observe = true): void { return this.modRecovery.durableHandoff(peer, deliveryId, originals, out, observe); }

  private snapshotWithoutJournal(): BusSnapshot { return this.modRecovery.snapshotWithoutJournal(); }

  setRecoveryHold(held: boolean, deferHub = false): void { return this.modRecovery.setRecoveryHold(held, deferHub); }

  private flushDeferredHub(): void { return this.modRecovery.flushDeferredHub(); }

  get isRecoveryHeld(): boolean { return this.modRecovery.isRecoveryHeld; }

  async fenceRecovery(timeoutMs = 5_000): Promise<void> { return this.modRecovery.fenceRecovery(timeoutMs); }

  snapshot(includeJournal = true): BusSnapshot { return this.modRecovery.snapshot(includeJournal); }

  restore(snapshot: BusSnapshot, _operationId?: string): void { return this.modRecovery.restore(snapshot, _operationId); }

  loadSnapshot(snapshot: BusSnapshot): void { return this.modRecovery.loadSnapshot(snapshot); }

  knownPeers(): string[] { return this.modQueue.knownPeers(); }

  ensureKnownRecipientQueue(peer: PeerId): void { return this.modQueue.ensureKnownRecipientQueue(peer); }

  queueMetadata(peer?: string): QueueMetadata[] { return this.modQueue.queueMetadata(peer); }

  queueList(peer?: string, unresolvedOnly = false): JournalDelivery[] { return this.modQueue.queueList(peer, unresolvedOnly); }

  failedDeliveryCounts(): Record<string, number> | undefined { return this.modQueue.failedDeliveryCounts(); }

  queueShow(id: string): JournalDelivery | undefined { return this.modQueue.queueShow(id); }

  heldDeliveryHints(peer: string, includeAccepted = false) { return this.modQueue.heldDeliveryHints(peer, includeAccepted); }

  heldInbox(peer: PeerId) { return this.modQueue.heldInbox(peer); }

  hasHeldReviewScope(peer: PeerId): boolean { return this.modQueue.hasHeldReviewScope(peer); }

  hasAcceptedTimeoutHolds(): boolean { return this.modQueue.hasAcceptedTimeoutHolds(); }

  expireAcceptedDeliveries(now = Date.now()): AcceptedDeliveryExpiry[] { return this.modQueue.expireAcceptedDeliveries(now); }

  retryDelivery(peer: string, id: string): void { return this.modQueue.retryDelivery(peer, id); }

  resolveOwnDelivery(peer: string, id: string, revision: number, action: "completed" | "discard", reason: string): void { return this.modQueue.resolveOwnDelivery(peer, id, revision, action, reason); }

  retryOut(peer: string, originals: Envelope[], out: Envelope[]): Envelope[] { return this.modQueue.retryOut(peer, originals, out); }

  deliveryResolution(id: string): JournalResolution | undefined { return this.modQueue.deliveryResolution(id); }
  settledIds(): Set<string> { return this.modQueue.settledIds(); }

  resolveDelivery(id: string, revision: number, action: "completed" | "retry" | "discard", reason: string, actor: string = "user"): void { return this.modQueue.resolveDelivery(id, revision, action, reason, actor); }

  hasUnsettledDelivery(peer: PeerId): boolean { return this.modQueue.hasUnsettledDelivery(peer); }

  queueSummary(peer: string): { needsReview: number; heldBy?: string; liveAccepted?: string[]; oldestQueuedAt?: number } { return this.modQueue.queueSummary(peer); }

  manualPausedPeers(): string[] { return this.modQueue.manualPausedPeers(); }
  setManualPaused(ids: string[]): void { return this.modQueue.setManualPaused(ids); }
  closeJournal(): void { return this.modQueue.closeJournal(); }

  deliveryReceipt(peer: PeerId, receipt: DeliveryReceipt): void { return this.modReceipts.deliveryReceipt(peer, receipt); }

  prefaceHeld(peer: PeerId): void { return this.modReceipts.prefaceHeld(peer); }

  rebuildHeldPreface(peer: PeerId): boolean { return this.modReceipts.rebuildHeldPreface(peer); }

  refreshRecoveryHold(peer: PeerId): void { return this.modReceipts.refreshRecoveryHold(peer); }

  completeReply(peer: PeerId, envelopeId: string): void { return this.modReceipts.completeReply(peer, envelopeId); }

  completeDelivery(peer: PeerId, deliveryId: string): boolean { return this.modReceipts.completeDelivery(peer, deliveryId); }

  queueIds(id: PeerId): string[] { return this.modReceipts.queueIds(id); }

  queuedBacklogIds(id: PeerId): Set<number> { return this.modReceipts.queuedBacklogIds(id); }

  attemptState(): Record<string, number> { return this.modReceipts.attemptState(); }

  tap(fn: (e: BusEvent) => void): () => void { return this.modReceipts.tap(fn); }

  isPaused(id: PeerId): boolean { return this.modReceipts.isPaused(id); }

  /** The adapter's state, or `paused` while the peer is held by `pause()`. */
  stateOf(id: PeerId): PeerState {
    const state = this.peers.get(id)?.state ?? "offline";
    return this.state.paused.has(id) && state !== "offline" ? "paused" : state;
  }

  pause(id: PeerId): void { return this.modReceipts.pause(id); }

  resume(id: PeerId): void { return this.modReceipts.resume(id); }

  preface(id: PeerId, text: string): void { return this.modReceipts.preface(id, text); }

  private stagePreface(id: PeerId, text: string): void { return this.modReceipts.stagePreface(id, text); }

  note(id: PeerId, line: string): void { return this.modReceipts.note(id, line); }

  restorePreface(id: PeerId, env: Envelope): void { return this.modReceipts.restorePreface(id, env); }

  discardDeferredHub(reason: string): string[] { return this.modRecovery.discardDeferredHub(reason); }

  pendingEnvelopes(peer: PeerId): Envelope[] { return this.modRemote.pendingEnvelopes(peer); }

  remotePendingIds(room: string): string[] { return this.modRemote.remotePendingIds(room); }
  checkRemotePublication(env: Envelope): string[] { return this.modRemote.checkRemotePublication(env); }
  hasRemoteWork(peer: string, pending?: ReadonlySet<string>): boolean { return this.modRemote.hasRemoteWork(peer, pending); }
  private remoteBindingSnapshot(values: ReadonlyMap<string, string>): Record<string, string> { return this.modRemote.remoteBindingSnapshot(values); }
  remoteMemberSnapshot(): Record<string, string> { return this.modRemote.remoteMemberSnapshot(); }
  remoteRoomSnapshot(): Record<string, string> { return this.modRemote.remoteRoomSnapshot(); }
  remoteExpirySnapshot(): Record<string, Record<string, number>> { return this.modRemote.remoteExpirySnapshot(); }
  nextRemoteExpiry(): number | undefined { return this.modRemote.nextRemoteExpiry(); }
  expireRemoteQueues(now = Date.now()): number { return this.modRemote.expireRemoteQueues(now); }
  deliveryJournalAvailable(): boolean { return this.modRemote.deliveryJournalAvailable(); }
  remoteDisposition(deliveryId: string): "completed" | "retry" | "discard" | undefined { return this.modRemote.remoteDisposition(deliveryId); }
  noteLateRemoteReceipt(peer: string, deliveryId: string, outcome: "completed" | "failed_safe"): boolean { return this.modRemote.noteLateRemoteReceipt(peer, deliveryId, outcome); }

  settleRemoteReceipt(source: PeerAdapter, deliveryId: string, outcome: "completed" | "failed_safe", reason: string, currentGuard: () => boolean): boolean { return this.modRemote.settleRemoteReceipt(source, deliveryId, outcome, reason, currentGuard); }

  requeueRemoteNotSent(source: PeerAdapter, deliveryId: string): boolean { return this.modRemote.requeueRemoteNotSent(source, deliveryId); }

  remoteDeliveryEnvelope(source: PeerAdapter, deliveryId: string): Envelope | undefined { return this.modRemote.remoteDeliveryEnvelope(source, deliveryId); }

  remoteSendAllowed(source: PeerAdapter): boolean { return this.modRemote.remoteSendAllowed(source); }

  private holdRemoteDeliveryMetadata(peer: PeerId, row: JournalDelivery, reason: string): boolean { return this.modRemote.holdRemoteDeliveryMetadata(peer, row, reason); }

  holdRemoteMissingIntent(source: PeerAdapter, deliveryId: string, currentGuard: () => boolean, origin: "restored" | "known-not-sent" | "proof-unavailable" = "restored"): boolean { return this.modRemote.holdRemoteMissingIntent(source, deliveryId, currentGuard, origin); }

  holdInvalidatedRemoteOutcome(peerId: string, deliveryId: string, expectedRoom: string, expectedMember: string, currentGuard: () => boolean): boolean { return this.modRemote.holdInvalidatedRemoteOutcome(peerId, deliveryId, expectedRoom, expectedMember, currentGuard); }

  holdRemoteEpochRotated(peerId: string, deliveryId: string, expectedRoom: string, expectedMember: string, currentGuard: () => boolean): boolean { return this.modRemote.holdRemoteEpochRotated(peerId, deliveryId, expectedRoom, expectedMember, currentGuard); }

  resumeRemotePending(source: PeerAdapter, deliveryId: string, state: "dispatching" | "accepted" | "needs_review", currentGuard: () => boolean): boolean { return this.modRemote.resumeRemotePending(source, deliveryId, state, currentGuard); }

  publish(env: Envelope): PeerId[] { return this.modPublish.publish(env); }

  clearReviewProvenance(peer: PeerId): void { return this.modPublish.clearReviewProvenance(peer); }

  reviewResponse(env: Envelope, parentId?: string): Envelope { return this.modPublish.reviewResponse(env, parentId); }

  publishResult(env: Envelope): PublishResult { return this.modPublish.publishResult(env); }

  publishNow(env: Envelope): PublishResult { return this.modPublish.publishNow(env); }

  isRostered(peer: PeerId): boolean { return this.opts.rostered?.(peer) ?? true; }

  offRosterRecipients(env: Envelope): PeerId[] { return this.modPublish.offRosterRecipients(env); }

  rosterChanged(peer: PeerId): void { return this.modPublish.rosterChanged(peer); }

  audience(env: Envelope): PeerId[] { return this.modPublish.audience(env); }

  hushed(env: Envelope): { peer: PeerId; reason: string }[] { return this.modPublish.hushed(env); }

  get(id: string): Envelope | undefined { return this.modPublish.get(id); }
  reviewEnvelopeStatus(id: string): "published" | "absent" | "unknown" | "failed" | "discarded" { return this.modPublish.reviewEnvelopeStatus(id); }
  hasUnsettledReviewScope(peer: PeerId, task?: number): boolean { return this.modPublish.hasUnsettledReviewScope(peer, task); }
  publishReviewEnvelope(env: Envelope): PeerId[] { return this.modPublish.publishReviewEnvelope(env); }

  invocationTurnOpen(peer: PeerId): boolean { return this.modDelivery.invocationTurnOpen(peer); }

  lastDeliveredTo(peer: PeerId): Envelope[] { return this.modDelivery.lastDeliveredTo(peer); }

  resetLastDelivery(peer: PeerId): void { return this.modDelivery.resetLastDelivery(peer); }

  withdraw(envelopeId: string): boolean { return this.modDelivery.withdraw(envelopeId); }

  revokeSupervision(peer: PeerId): number { return this.modDelivery.revokeSupervision(peer); }

  private discardQueued(peer: PeerId, env: Envelope, reason: string): void { return this.modDelivery.discardQueued(peer, env, reason); }

  memoryDelivery(peer: PeerId, id: string, out: Envelope[], field: "rendered" | "delivered", originals: Envelope[] = out): void { return this.modDelivery.memoryDelivery(peer, id, out, field, originals); }

  rememberReviewParents(peer: PeerId, originals: Envelope[], requireAttached = true): void { return this.modDelivery.rememberReviewParents(peer, originals, requireAttached); }

  delivered(peer: PeerId, originals: Envelope[], deliveryId?: string): void { return this.modDelivery.delivered(peer, originals, deliveryId); }

  deliveryFailed(peer: PeerId): void { return this.modDelivery.deliveryFailed(peer); }

  noteSteering(peer: PeerId, originals: Envelope[]): void { return this.modDelivery.noteSteering(peer, originals); }

  beforeReviewInputHandoff(peer: PeerId, originals: Envelope[]): void { return this.modDelivery.beforeReviewInputHandoff(peer, originals); }

  private markWithdrawn(id: string): void { return this.modDelivery.markWithdrawn(id); }

  queued(id: PeerId): number { return this.modDelivery.queued(id); }

  assignmentQueue(peer: PeerId): QueuePressure { return this.modDelivery.assignmentQueue(peer); }

  trackingQueuePressure(): boolean {
    let tracking = false;
    try { tracking = this.opts.trackQueuePressure?.() === true; } catch { /* unknown policy is not enabled */ }
    if (!tracking && this.state.queuePressureWasTracked) { this.state.queueTimes.clear(); this.state.queueTimeEntries = 0; }
    this.state.queuePressureWasTracked = tracking;
    this.journal?.setQueueMetadataTracking(tracking);
    return tracking;
  }

  recordQueueTime(peer: PeerId, id: string, at: number | null): void {
    if (!this.trackingQueuePressure()) return;
    let times = this.state.queueTimes.get(peer);
    if (!times) {
      if (this.state.queueTimes.size >= QUEUE_TIME_PEERS_CAP) this.dropQueueTimes(this.state.queueTimes.keys().next().value!);
      this.state.queueTimes.set(peer, times = new Map());
    }
    if (!times.has(id)) { times.set(id, at); this.state.queueTimeEntries++; }
    while (times.size > QUEUE_TIME_CAP) { times.delete(times.keys().next().value!); this.state.queueTimeEntries--; }
    while (this.state.queueTimeEntries > QUEUE_TIME_TOTAL_CAP) this.dropQueueTimes(this.state.queueTimes.keys().next().value!);
  }
  private dropQueueTimes(peer: PeerId): void {
    this.state.queueTimeEntries -= this.state.queueTimes.get(peer)?.size ?? 0;
    this.state.queueTimes.delete(peer);
  }

  queuedImportant(id: PeerId): number { return this.modDelivery.queuedImportant(id); }

  oldestQueuedImportantAt(id: PeerId): number | undefined { return this.modDelivery.oldestQueuedImportantAt(id); }

  enqueue(id: PeerId, env: Envelope, front = false): void { return this.modDelivery.enqueue(id, env, front); }

  /** 0 = deliver now; otherwise how long the oldest envelope still has to wait for company. */
  wait(queue: Envelope[]): number {
    const supervisionOnly = queue.every((e) => e.from === HUB && e.refs?.supervision && e.priority === "status");
    if ((!supervisionOnly && queue.length >= this.opts.batchMax) || queue.some((e) => e.priority === "important")) return 0;
    return Math.max(0, queue[0]!.ts + this.opts.batchMs - Date.now());
  }

  uncertain(peer: PeerId, deliveryId: string, reason: string, failureCause: DeliveryFailureCause = "push error"): void { return this.modDelivery.uncertain(peer, deliveryId, reason, failureCause); }

  async steerQueued(id: PeerId, env: Envelope): Promise<void> { return this.modDelivery.steerQueued(id, env); }

  isHeld(id: PeerId): boolean { return this.modDelivery.isHeld(id); }

  held(id: PeerId): boolean { return this.modDelivery.held(id); }

  remember(envs: Envelope[]): void { return this.modDelivery.remember(envs); }

  deliverable(id: PeerId): boolean { return this.modDelivery.deliverable(id); }

  pull(id: PeerId, options: { allowNeedsReviewHold?: boolean } = {}): Envelope[] | undefined { return this.modDrain.pull(id, options); }

  private pullMayReadBehindNeedsReview(id: PeerId): boolean { return this.modDrain.pullMayReadBehindNeedsReview(id); }

  async drain(id: PeerId): Promise<void> { return this.modDrain.drain(id); }

  private isRelevant(id: PeerId, env: Envelope): boolean { return this.modDrain.isRelevant(id, env); }

  private irrelevance(id: PeerId, env: Envelope): string | undefined { return this.modDrain.irrelevance(id, env); }

  private dropIrrelevant(id: PeerId, queue: Envelope[]): boolean { return this.modDrain.dropIrrelevant(id, queue); }

  private take(id: PeerId, queue: Envelope[], remove = true): Envelope[] { return this.modDrain.take(id, queue, remove); }

  private takeBudget(id: PeerId, queue: Envelope[]): Envelope[] { return this.modDrain.takeBudget(id, queue); }

  private arm(id: PeerId, ms: number): void { return this.modDrain.arm(id, ms); }

  failingPeers(): Record<PeerId, string> { return this.modDrain.failingPeers(); }

  hasInFlight(peer: PeerId): boolean { return this.modDrain.hasInFlight(peer); }

  failed(id: PeerId, envs: Envelope[], reason = "delivery failed without an error detail", quota = false): void { return this.modDrain.failed(id, envs, reason, quota); }

  emit(e: BusEvent): void {
    if (this.state.flushingHub) { this.state.deferredEvents.push(e); return; }
    if ("env" in e && (remoteEnvelope(e.env) || e.env.to?.some(remoteId) || ("peer" in e && remoteId(e.peer)))) {
      const { refs: _, ...env } = e.env;
      e = { ...e, env: { ...env, body: "[remote room message withheld]", ...(env.to ? { to: env.to.filter(id => /^[a-z][a-z0-9-]{0,31}$/.test(id) || !!parseRemotePeerId(id)) } : {}) }, ...("reason" in e ? { reason: "remote room delivery" } : {}) };
    }
    for (const tap of this.state.taps) tap(e);
  }
}
