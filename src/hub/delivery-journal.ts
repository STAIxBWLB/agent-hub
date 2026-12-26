import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openHubDatabase, type Database } from "./db-schema.ts";
import type { BusSnapshot } from "./bus.ts";
import type { QueuePressure } from "./queue-backpressure.ts";
import { QueueMetadataIndex, type QueueMetadata } from "./queue-metadata.ts";
import { HUB, USER, type Envelope } from "./envelope.ts";
import { parseRemotePeerId } from "../rooms/application.ts";
import type { DeliveryFailureCause } from "./delivery-failure.ts";
import type {
  JournalDeliveryState, JournalResolution, JournalDelivery, ReviewInputProvenance, ReviewInputState,
  ReviewInputEvidence, ReviewInputHealth, AcceptedDeliveryCandidate, DeliveryJournalOptions,
  JournalSnapshot, JournalTransportSnapshot, JournalHost,
} from "./delivery-journal-types.ts";
import {
  MAX_ROWS, MAX_REVIEW_INPUTS, REVIEW_INPUT_VERSION, STATES, fail, text, reviewInputHold,
  reviewInputDigest, integer, validateBus, checkedFailureCause, validateDelivery,
  validateJournalSnapshot,
} from "./delivery-journal-validation.ts";
import { JournalStorage } from "./delivery-journal-storage.ts";
import { JournalQueue } from "./delivery-journal-queue.ts";
import { JournalReview } from "./delivery-journal-review.ts";

export type {
  JournalDeliveryState, JournalResolution, JournalDelivery, ReviewInputHold, ReviewInputProvenance, ReviewInputState,
  ReviewInputEvidence, ReviewInputHealthCause, ReviewInputHealth, AcceptedDeliveryCandidate,
  DeliveryJournalOptions, JournalSnapshot, JournalTransportSnapshot,
} from "./delivery-journal-types.ts";
export { ACCEPTED_SETTLE_TIMEOUT_REASON } from "./delivery-journal-queue.ts";
export { MAX_ENVELOPE_BODY, validateJournalSnapshot } from "./delivery-journal-validation.ts";

export const TERMINAL_CAP = 2048;
const ACTIONS = new Set<JournalResolution>(["completed", "retry", "discard"]);

// Hub presence ids survive context merges; they are not immutable attempted work.
const retryOriginals = (originals: readonly Envelope[]): Envelope[] => originals.filter(env => env.from !== HUB || env.kind !== "presence");

export class DeliveryJournal {
  readonly file: string;
  readonly projectRoot: string;
  readonly projectId: string;
  readonly instanceId: string;
  private readonly db: Database;
  private closed = false;
  private queueMetadataTracking = false;
  private pruningDeferred = 0;
  private readonly operationId?: string;
  private readonly terminalHistoryLimit?: () => number;
  private readonly storage: JournalStorage;
  private readonly review: JournalReview;
  private readonly queue: JournalQueue;

  constructor(options: DeliveryJournalOptions) {
    this.file = options.file;
    this.projectRoot = text(options.projectRoot, "projectRoot", 4096);
    this.projectId = text(options.projectId, "projectId", 256);
    this.instanceId = text(options.instanceId, "instanceId", 256);
    this.operationId = options.operationId;
    this.terminalHistoryLimit = options.terminalHistoryLimit;
    mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
    this.db = openHubDatabase(options.file, { create: true });
    const journal = this;
    const host: JournalHost = {
      get db() { return journal.db; },
      get file() { return journal.file; },
      get projectRoot() { return journal.projectRoot; },
      get projectId() { return journal.projectId; },
      get instanceId() { return journal.instanceId; },
      ensureOpen: () => this.ensureOpen(),
      harden: () => this.harden(),
      readMeta: () => this.readMeta(),
      bump: () => this.bump(),
      transaction: fn => this.transaction(fn),
      queueMetadataTransaction: (tracking, fn) => this.queueMetadataTransaction(tracking, fn),
      markReviewInputIncomplete: (peer, sessionHash) => this.markReviewInputIncomplete(peer, sessionHash),
      reviewInputState: (peer, sessionHash) => this.reviewInputState(peer, sessionHash),
      reviewEnvelopeState: (id, expected) => this.reviewEnvelopeState(id, expected),
      writeReviewInputProvenance: (complete, coverageComplete) => this.writeReviewInputProvenance(complete, coverageComplete),
      revision: () => this.revision(),
    };
    this.review = new JournalReview(host);
    this.storage = new JournalStorage(host, this.review);
    this.queue = new JournalQueue(host, this.review);
    this.harden();
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA synchronous = FULL");
    this.storage.createSchema();
    const meta = this.readMeta();
    let openDeliveryFenceIds: string[] | undefined;
    if (!meta) {
      const holds = this.review.reviewInputRows(), incompletePeers = this.review.reviewInputIncompletePeerRows(), incompleteSessions = this.review.reviewInputIncompleteSessionRows();
      const legacyTable = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_input_holds'").get();
      const legacyCount = legacyTable ? Number((this.db.query("SELECT COUNT(*) AS n FROM review_input_holds WHERE project_id=?").get(this.projectId) as { n: number }).n) : 0;
      const provenanceCount = holds.length + incompletePeers.length + incompleteSessions.length;
      const complete = provenanceCount === 0 || legacyCount === provenanceCount, coverageComplete = complete && legacyCount === 0;
      this.db
        .query(
          "INSERT INTO delivery_meta (project_id, project_root, revision, instance_id, operation_id, retry_history_cursor, review_input_version, review_input_complete, review_input_coverage_complete, review_input_count, review_input_digest, review_input_instance_id) VALUES (?, ?, 0, ?, ?, 0, 2, ?, ?, ?, ?, ?)",
        )
        .run(
          this.projectId,
          this.projectRoot,
          this.instanceId,
          this.operationId ?? null,
          complete ? 1 : 0,
          coverageComplete ? 1 : 0,
          provenanceCount,
          reviewInputDigest(this.instanceId, REVIEW_INPUT_VERSION, true, coverageComplete, holds.length + incompletePeers.length + incompleteSessions.length, holds, incompletePeers, incompleteSessions),
          this.instanceId,
        );
    } else {
      openDeliveryFenceIds = this.storage.validateStored(meta, true);
      this.storage.rejectLiveOwner(meta);
      let reviewInput: ReviewInputProvenance | undefined;
      try {
        const prior = this.review.readReviewInputProvenance(meta);
        reviewInput = { ...prior, instanceId: this.instanceId, digest: reviewInputDigest(this.instanceId, REVIEW_INPUT_VERSION, prior.complete, prior.coverageComplete, prior.count, prior.holds, prior.incompletePeers, prior.incompleteSessions) };
      }
      catch { /* corrupt provenance remains unknown; ordinary delivery state stays available */ }
      this.db.transaction(() => {
        this.db
          .query(
            "UPDATE delivery_meta SET project_root = ?, instance_id = ?, operation_id = COALESCE(?, operation_id), review_input_version = ?, review_input_instance_id = ?, review_input_complete = ?, review_input_coverage_complete = ?, review_input_count = ?, review_input_digest = ? WHERE project_id = ?",
          )
          .run(
            this.projectRoot,
            this.instanceId,
            this.operationId ?? null,
            REVIEW_INPUT_VERSION,
            this.instanceId,
            reviewInput?.complete === true ? 1 : 0,
            reviewInput?.coverageComplete === true ? 1 : 0,
            reviewInput?.count ?? Number(meta.review_input_count ?? 0),
            reviewInput?.digest ?? String(meta.review_input_digest ?? ""),
            this.projectId,
          );
        // A new daemon cannot infer completion of an old process's handoffs, including
        // controlled restarts with silent native/bridge receipts still outstanding.
        for (const row of this.db.query("SELECT * FROM task_offer_reads WHERE project_id = ?").all(this.projectId) as Record<string, unknown>[]) this.storage.validateOfferRead(row);
        this.recoverRetryHistory(meta);
        this.recoverRetryEvidence();
        this.storage.recoverInterrupted(meta);
      })();
    }
    this.review.captureLegacyReviewCandidates(false, openDeliveryFenceIds);
  }
  private harden(): void {
    chmodSync(this.file, 0o600);
    for (const suffix of ["-wal", "-shm"])
      if (existsSync(`${this.file}${suffix}`))
        chmodSync(`${this.file}${suffix}`, 0o600);
    try {
      chmodSync(dirname(this.file), 0o700);
    } catch {
      /* caller may own parent */
    }
  }
  private recoverRetryHistory(meta: Record<string, unknown>): void {
    const cursor = Number(meta.retry_history_cursor ?? 0);
    const latest = Number((this.db.query("SELECT COALESCE(MAX(id), 0) AS n FROM resolution_history WHERE project_id = ?").get(this.projectId) as { n: number }).n);
    if (latest > cursor) {
      const legacy = this.db.query("SELECT r.id,d.peer,d.originals FROM resolution_history r LEFT JOIN deliveries d ON d.id = r.delivery_id AND d.project_id = r.project_id WHERE r.project_id = ? AND r.peer = '' AND r.id > ?").all(this.projectId, cursor) as { id: number; peer: string | null; originals: string | null }[];
      for (const row of legacy) if (row.peer && row.originals) this.db.query("UPDATE resolution_history SET peer = ?, original_ids = ? WHERE project_id = ? AND id = ?").run(row.peer, JSON.stringify(retryOriginals(JSON.parse(row.originals) as Envelope[]).map(env => env.id)), this.projectId, row.id);
      // A pruned pre-feature retry cannot be mapped back to its originals. Fence current legacy work only.
      if (this.db.query("SELECT 1 FROM resolution_history WHERE project_id = ? AND action = 'retry' AND peer = '' AND id > ? LIMIT 1").get(this.projectId, cursor)) {
        this.markRetryUnknown(this.list(), JSON.parse(String(meta.bus_snapshot || '{}')));
      }
      this.db.query("UPDATE delivery_meta SET retry_history_cursor = ? WHERE project_id = ?").run(latest, this.projectId);
    }
  }
  private validateRetryProof(row: Record<string, unknown>): void {
    text(row.peer, "retry proof peer", 256); text(row.original_id, "retry proof original", 256); text(row.proof_id, "retry proof id", 256);
    integer(row.warning, "retry proof warning", 0, 1);
  }
  private retryProof(peer: string, originals: readonly Envelope[]): { proof: string; warning: boolean } | undefined {
    originals = retryOriginals(originals);
    if (!originals.length) return undefined;
    const rows = this.db.query("SELECT peer,original_id,proof_id,warning FROM delivery_retry_evidence WHERE project_id = ? AND peer = ? AND original_id IN (SELECT value FROM json_each(?))").all(this.projectId, peer, JSON.stringify(originals.map(env => env.id))) as Record<string, unknown>[];
    for (const row of rows) this.validateRetryProof(row);
    return rows.length ? { proof: String(rows[0]!.proof_id), warning: rows.some(row => row.warning === 1) } : undefined;
  }
  private recordRetryEvidence(peer: string, originals: readonly Envelope[], proof: string, warning: boolean): void {
    const put = this.db.query("INSERT INTO delivery_retry_evidence (project_id,peer,original_id,proof_id,warning) VALUES (?,?,?,?,?) ON CONFLICT(project_id,peer,original_id) DO UPDATE SET warning = MAX(warning,excluded.warning)");
    for (const id of new Set(retryOriginals(originals).map(env => env.id))) put.run(this.projectId, peer, id, proof, warning ? 1 : 0);
  }
  private recoverRetryEvidence(): void {
    for (const row of this.db.query("SELECT peer,original_id,proof_id,warning FROM delivery_retry_evidence WHERE project_id = ?").all(this.projectId) as Record<string, unknown>[]) this.validateRetryProof(row);
    // An older writer can append attempt-bearing rows while this writer is absent.
    const rows = this.db.query("SELECT d.id,d.peer,d.originals FROM deliveries d WHERE d.project_id = ? AND d.attempt > 0 AND EXISTS (SELECT 1 FROM json_each(d.originals) env WHERE NOT EXISTS (SELECT 1 FROM delivery_retry_evidence e WHERE e.project_id = d.project_id AND e.peer = d.peer AND e.original_id = json_extract(env.value,'$.id')))").all(this.projectId) as { id: string; peer: string; originals: string }[];
    for (const row of rows) {
      const originals = retryOriginals(JSON.parse(row.originals) as Envelope[]);
      if (!originals.length) continue;
      const known = this.retryProof(row.peer, originals) || this.db.query("SELECT 1 FROM resolution_history r, json_each(r.original_ids) old, json_each(?) current WHERE r.project_id = ? AND r.peer = ? AND r.action = 'retry' AND old.value = current.value LIMIT 1").get(JSON.stringify(originals.map(env => env.id)), this.projectId, row.peer);
      this.recordRetryEvidence(row.peer, originals, row.id, this.retryWarning(row.peer, originals) || !known);
    }
  }
  private readMeta(): Record<string, unknown> | null {
    return this.db
      .query("SELECT * FROM delivery_meta WHERE project_id = ?")
      .get(this.projectId) as Record<string, unknown> | null;
  }
  private ensureOpen(): void {
    if (this.closed) throw new Error("delivery journal is closed");
  }
  private bump(): number {
    const row = this.readMeta();
    if (!row) throw new Error("delivery journal metadata missing");
    if (String(row.instance_id) !== this.instanceId)
      throw new Error("delivery journal instance fence lost");
    const revision = Number(row.revision) + 1;
    this.db
      .query(
        "UPDATE delivery_meta SET revision = ? WHERE project_id = ? AND instance_id = ?",
      )
      .run(revision, this.projectId, this.instanceId);
    if (
      Number(
        (this.db.query("SELECT changes() AS n").get() as { n: number }).n,
      ) !== 1
    )
      throw new Error("delivery journal instance fence lost");
    // New writers carry unchanged summary provenance across non-queue revisions.
    // An older writer does not, so its next revision makes these rows unknown.
    if (this.queueMetadataTracking) this.db.query("UPDATE delivery_queue_meta_state SET revision=? WHERE project_id=? AND revision=?")
      .run(revision, this.projectId, revision - 1);
    return revision;
  }

  /** Host policy only, refreshed before receipt/reply mutations as well as snapshot writes. No SQL. */
  setQueueMetadataTracking(tracking: boolean): void { this.queueMetadataTracking = tracking === true; }

  private queueMetadataTransaction<T>(tracking: boolean, fn: () => T): T {
    return this.transaction(() => { this.setQueueMetadataTracking(tracking); return fn(); });
  }
  transaction<T>(fn: () => T): T {
    this.ensureOpen();
    const invalidated = this.queue.queueMetadataInvalidated;
    const legacyReviewCandidateIds = this.review.legacyReviewCandidateIds;
    const legacyReviewCandidatesCaptured = this.review.legacyReviewCandidatesCaptured;
    const legacyReviewCandidatesOverflow = this.review.legacyReviewCandidatesOverflow;
    const legacyReviewCandidateFenceIds = this.review.legacyReviewCandidateFenceIds;
    const legacyReviewCandidateCaptureRevision = this.review.legacyReviewCandidateCaptureRevision;
    try { return this.db.transaction(fn)(); }
    catch (error) {
      this.queue.queueMetadataInvalidated = invalidated;
      this.review.legacyReviewCandidateIds = legacyReviewCandidateIds;
      this.review.legacyReviewCandidatesCaptured = legacyReviewCandidatesCaptured;
      this.review.legacyReviewCandidatesOverflow = legacyReviewCandidatesOverflow;
      this.review.legacyReviewCandidateFenceIds = legacyReviewCandidateFenceIds;
      this.review.legacyReviewCandidateCaptureRevision = legacyReviewCandidateCaptureRevision;
      throw error;
    }
  }

  private writeReviewInputProvenance(complete: boolean, coverageComplete: boolean): void {
    const holds = this.review.reviewInputRows(), incompletePeers = this.review.reviewInputIncompletePeerRows(), incompleteSessions = this.review.reviewInputIncompleteSessionRows();
    if (holds.length + incompletePeers.length + incompleteSessions.length > MAX_REVIEW_INPUTS) fail(`too many review input provenance rows (limit ${MAX_REVIEW_INPUTS})`);
    const count = holds.length + incompletePeers.length + incompleteSessions.length;
    this.db.query("UPDATE delivery_meta SET review_input_version=?,review_input_complete=?,review_input_coverage_complete=?,review_input_count=?,review_input_digest=?,review_input_instance_id=? WHERE project_id=?")
      .run(REVIEW_INPUT_VERSION, complete ? 1 : 0, coverageComplete ? 1 : 0, count, reviewInputDigest(this.instanceId, REVIEW_INPUT_VERSION, complete, coverageComplete, count, holds, incompletePeers, incompleteSessions), this.instanceId, this.projectId);
  }

  holdReviewInput(value: unknown): void { return this.review.holdReviewInput(value); }
  reviewInputState(peerValue: string, sessionHashValue?: string): ReviewInputState { return this.review.reviewInputState(peerValue, sessionHashValue); }
  reviewInputEvidence(peerValue: string, sessionHashValue?: string): ReviewInputEvidence { return this.review.reviewInputEvidence(peerValue, sessionHashValue); }
  reviewInputHealth(): ReviewInputHealth { return this.review.reviewInputHealth(); }
  readReviewInput(peerValue: string, sessionHashValue: string): string | undefined { return this.review.readReviewInput(peerValue, sessionHashValue); }
  clearReviewInput(peerValue: string, sessionHashValue: string): void { return this.review.clearReviewInput(peerValue, sessionHashValue); }
  clearReviewInputIncomplete(peerValue: string): void { return this.review.clearReviewInputIncomplete(peerValue); }
  forgetClosedObserverInput(peerValue: string, sessionHashValue: string, expectedInputHash: string | null): boolean { return this.review.forgetClosedObserverInput(peerValue, sessionHashValue, expectedInputHash); }
  markReviewInputIncomplete(peerValue: string, sessionHashValue?: string): void { return this.review.markReviewInputIncomplete(peerValue, sessionHashValue); }
  hasReviewInputState(): boolean { return this.review.hasReviewInputState(); }
  reviewEnvelopeState(id: string, expected?: Envelope): JournalDeliveryState | undefined { return this.review.reviewEnvelopeState(id, expected); }
  reviewEnvelopePublished(id: string, expected?: Envelope): boolean { return this.review.reviewEnvelopePublished(id, expected); }
  hasUnsettledReviewScope(peer: string, task?: number): boolean { return this.review.hasUnsettledReviewScope(peer, task); }
  hasHeldReviewScope(peer: string, includeAccepted: boolean, byteBudget: number): boolean { return this.review.hasHeldReviewScope(peer, includeAccepted, byteBudget); }

  pendingQueueMetadata(peer: string): QueuePressure | undefined { return this.queue.pendingQueueMetadata(peer); }
  pendingPeers(): string[] { return this.queue.pendingPeers(); }
  unresolvedFailedCounts(): Record<string, number> { return this.queue.unresolvedFailedCounts(); }
  unresolved(peer?: string): JournalDelivery[] { return this.queue.unresolved(peer); }
  heldDeliveryHints(peer: string, includeAccepted = false) { return this.queue.heldDeliveryHints(peer, includeAccepted); }
  heldInbox(peer: string, includeAccepted: boolean, byteBudget: number) { return this.queue.heldInbox(peer, includeAccepted, byteBudget); }
  hasAcceptedTimeoutHolds(): boolean { return this.queue.hasAcceptedTimeoutHolds(); }

  transportSnapshot(): JournalTransportSnapshot { return this.storage.transportSnapshot(); }
  snapshot(): JournalSnapshot { return this.storage.snapshot(); }
  offerRead(peer: string, envelopeId: string): boolean { return this.storage.offerRead(peer, envelopeId); }
  get(id: string): JournalDelivery | undefined { return this.storage.get(id); }
  hasPeer(peer: string): boolean { return this.storage.hasPeer(peer); }
  list(peer?: string): JournalDelivery[] { return this.storage.list(peer); }
  resolvedIds(): Set<string> { return this.storage.resolvedIds(); }
  resolution(id: string): { action: JournalResolution; reason: string; observedRevision: number; actor: string } | undefined { return this.storage.resolution(id); }

  persistBus(bus: unknown, manualPaused: string[], trackQueuePressure = false): number {
    return this.queue.persistBus(bus, manualPaused, trackQueuePressure);
  }
  /** Atomically persist a bus snapshot and any fan-out rows created for that snapshot. */
  persistBusAndDeliveries(
    bus: BusSnapshot,
    manualPaused: string[],
    deliveries: Array<
      Omit<JournalDelivery, "revision" | "updatedAt"> & { updatedAt?: number }
    >,
    trackQueuePressure = false,
  ): number {
    return this.queue.persistBusAndDeliveries(bus, manualPaused, deliveries, trackQueuePressure);
  }
  checkpointDelivery(
    bus: BusSnapshot,
    delivery: Omit<JournalDelivery, "revision" | "updatedAt"> & {
      state: "dispatching";
    },
    trackQueuePressure = false,
  ): JournalDelivery {
    bus = this.queue.queueMetadataSnapshot(validateBus(bus), trackQueuePressure);
    validateDelivery({
      ...delivery,
      revision: 0,
      updatedAt: delivery.createdAt,
    });
    return this.queueMetadataTransaction(trackQueuePressure, () => {
      // Grouped parents are not linked until the handoff INSERT.
      return this.withPruningDeferred(() => {
        const evidence = this.retryEvidence(delivery.peer, delivery.originals);
        if (evidence === "used") {
          // Inheritance commits with the handoff, before safe failure or pruning can erase a grouped parent.
          this.recordRetryEvidence(delivery.peer, delivery.originals, delivery.id, this.retryWarning(delivery.peer, delivery.originals));
          delivery = { ...delivery, attempt: Math.max(1, delivery.attempt ?? 0) };
        } else if (evidence === "unknown") this.markRetryUnknown([{ ...delivery, revision: 0, updatedAt: delivery.createdAt }], {});
        const ids = new Set(delivery.originals.map((env) => env.id)), immutableIds = new Set(retryOriginals(delivery.originals).map(env => env.id));
        for (const row of this.list(delivery.peer)) {
          if (row.state !== "queued" || !row.originals.some((env) => ids.has(env.id))) continue;
          this.transition(row.id, "discarded", `grouped into delivery ${delivery.id}`);
          if (retryOriginals(row.originals).some(env => immutableIds.has(env.id))) {
            delivery = { ...delivery, previousId: delivery.previousId ?? row.id };
            if ((row.attempt ?? 0) > 0) delivery = { ...delivery, attempt: Math.max(delivery.attempt ?? 0, row.attempt!) };
          }
        }
        const revision = this.bump();
        const now = Date.now();
        this.db
          .query(
            "UPDATE delivery_meta SET bus_snapshot = ?, manual_paused = ? WHERE project_id = ?",
          )
          .run(
            JSON.stringify(bus),
            JSON.stringify(bus.manualPaused ?? []),
            this.projectId,
          );
        this.queue.writeQueueMetadata(bus, revision, trackQueuePressure);
        this.db
          .query(
            "INSERT INTO deliveries (id, project_id, peer, state, revision, created_at, updated_at, originals, out_json, reason, attempt, previous_id, failure_cause, holds_self) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            delivery.id,
            this.projectId,
            delivery.peer,
            delivery.state,
            revision,
            delivery.createdAt,
            now,
            JSON.stringify(delivery.originals),
            JSON.stringify(delivery.out),
            delivery.reason ?? null,
            delivery.attempt ?? null,
            delivery.previousId ?? null,
            checkedFailureCause(delivery.failureCause) ?? null,
            delivery.holdsSelf === true ? 1 : null,
          );
        this.harden();
        return { ...delivery, revision, updatedAt: now };
      });
    });
  }
  createDelivery(
    input: Omit<JournalDelivery, "revision" | "updatedAt"> & {
      updatedAt?: number;
    },
  ): JournalDelivery {
    this.ensureOpen();
    validateDelivery({
      ...input,
      revision: 0,
      updatedAt: input.updatedAt ?? input.createdAt,
    });
    return this.db.transaction(() => {
      const revision = this.bump();
      const updatedAt = input.updatedAt ?? Date.now();
      this.db
        .query(
          "INSERT INTO deliveries (id, project_id, peer, state, revision, created_at, updated_at, originals, out_json, reason, attempt, previous_id, failure_cause, holds_self) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.id,
          this.projectId,
          input.peer,
          input.state,
          revision,
          input.createdAt,
          updatedAt,
          JSON.stringify(input.originals),
          JSON.stringify(input.out),
          input.reason ?? null,
          input.attempt ?? null,
          input.previousId ?? null,
          checkedFailureCause(input.failureCause) ?? null,
          input.holdsSelf === true ? 1 : null,
        );
      this.pruneTerminal(input.state, input.id);
      return { ...input, revision, updatedAt };
    })();
  }
  /** Positive delivery provenance only; generic transitions and operator resolutions never call this. */
  completeDelivered(deliveryId: string, peer: string, source: "adapter" | "reply" | "pull", reason?: string): JournalDelivery {
    this.ensureOpen(); text(deliveryId, "delivery id", 256); text(peer, "delivery peer", 256);
    if (peer === HUB || peer === USER || !["adapter", "reply", "pull"].includes(source)) throw new Error("invalid delivered completion source");
    if (reason !== undefined) text(reason, "delivery completion reason", 1_000_000);
    return this.transaction((): JournalDelivery => {
      const row = this.get(deliveryId);
      if (!row || row.peer !== peer || !["dispatching", "accepted"].includes(row.state)) throw new Error("delivery is not active for this peer");
      const completed = this.withPruningDeferred(() => {
        const result = this.transition(deliveryId, "completed", reason, row.revision);
        const put = this.db.query("INSERT OR IGNORE INTO task_offer_reads (project_id,peer,envelope_id,delivery_id,source,offer_revision) VALUES (?,?,?,?,?,?)");
        for (const env of row.originals) if (env.from === HUB && env.kind === "task" && Number.isSafeInteger(env.refs?.taskOffer) && env.refs!.taskOffer! >= 1) put.run(this.projectId, peer, env.id, deliveryId, source, env.refs!.taskOffer!);
        return result;
      });
      // Proof is now durable in this transaction, and the return receipt is captured.
      this.pruneTerminal("completed", "");
      return completed;
    });
  }
  /** A signed room receipt settles its matching remote row without native read evidence. */
  completeRemoteReceipt(deliveryId: string, peer: string, expectedRevision: number, reason: string): JournalDelivery {
    this.ensureOpen(); text(deliveryId, "delivery id", 256); text(peer, "delivery peer", 256);
    integer(expectedRevision, "observed revision"); text(reason, "delivery completion reason", 1_000_000);
    if (!parseRemotePeerId(peer)) throw new Error("invalid remote receipt peer");
    return this.transaction(() => {
      const row = this.get(deliveryId);
      if (!row || row.peer !== peer || !["needs_review", "dispatching", "accepted"].includes(row.state) || row.originals.length !== 1 || row.originals[0]?.to?.includes(peer) !== true) throw new Error("remote delivery is not unresolved for this peer");
      if (row.revision !== expectedRevision) throw new Error(`stale delivery revision for ${deliveryId}`);
      if (this.db.query("SELECT 1 FROM resolution_history WHERE project_id=? AND delivery_id=? LIMIT 1").get(this.projectId, deliveryId)) throw new Error("remote delivery already has a person disposition");
      const completed = this.transition(deliveryId, "completed", reason, expectedRevision);
      this.pruneTerminal("completed", "");
      return completed;
    });
  }
  /** A signed room refusal is terminal transport evidence, not a person or native retry. */
  failRemoteReceipt(deliveryId: string, peer: string, expectedRevision: number, reason: string): JournalDelivery {
    this.ensureOpen(); text(deliveryId, "delivery id", 256); text(peer, "delivery peer", 256);
    integer(expectedRevision, "observed revision"); text(reason, "delivery refusal reason", 1_000_000);
    if (!parseRemotePeerId(peer)) throw new Error("invalid remote receipt peer");
    return this.transaction(() => {
      const row = this.get(deliveryId);
      if (!row || row.peer !== peer || !["needs_review", "dispatching", "accepted"].includes(row.state) || row.originals.length !== 1 || row.originals[0]?.to?.includes(peer) !== true) throw new Error("remote delivery is not unresolved for this peer");
      if (row.revision !== expectedRevision) throw new Error(`stale delivery revision for ${deliveryId}`);
      if (this.db.query("SELECT 1 FROM resolution_history WHERE project_id=? AND delivery_id=? LIMIT 1").get(this.projectId, deliveryId)) throw new Error("remote delivery already has a person disposition");
      const failed = this.transition(deliveryId, "failed", reason, expectedRevision, "adapter refused");
      this.pruneTerminal("failed", "");
      return failed;
    });
  }
  transition(
    id: string,
    state: JournalDeliveryState,
    reason?: string,
    expectedRevision?: number,
    failureCause?: DeliveryFailureCause,
    holdsSelf?: boolean,
  ): JournalDelivery {
    this.ensureOpen();
    if (!STATES.has(state)) throw new Error("invalid delivery state");
    checkedFailureCause(failureCause);
    return this.transaction(() => {
      const old = this.get(id);
      if (!old) throw new Error(`unknown delivery ${id}`);
      if (expectedRevision !== undefined && old.revision !== expectedRevision)
        throw new Error(`stale delivery revision for ${id}`);
      // A repeated accepted receipt is not fresh evidence and must not renew the settle deadline.
      if (old.state === state && state === "accepted") return old;
      const revision = this.bump();
      this.db
        .query(
          "UPDATE deliveries SET state = ?, revision = ?, updated_at = ?, reason = ?, failure_cause = ?, holds_self = ? WHERE id = ? AND project_id = ?",
        )
        .run(state, revision, Date.now(), reason ?? null, failureCause ?? old.failureCause ?? null, holdsSelf === undefined ? (old.holdsSelf ? 1 : null) : holdsSelf ? 1 : null, id, this.projectId);
      this.review.refreshReviewInputCoverage(true);
      this.pruneTerminal(state, id);
      return this.get(id)!;
    });
  }
  /** The queue needs a current revision, not the recovery snapshot's payloads. */
  revision(): number {
    this.ensureOpen();
    const row = this.db.query("SELECT revision FROM delivery_meta WHERE project_id = ?").get(this.projectId) as { revision: unknown } | null;
    if (!row) throw new Error("delivery journal metadata missing");
    return integer(row.revision, "revision");
  }
  private readonly queueIndex = new QueueMetadataIndex();
  listMetadata(peer?: string): QueueMetadata[] {
    this.ensureOpen();
    return this.queueIndex.list(this.db, this, peer);
  }
  /** The bus already validates the retained rows at startup. Keep just their list fields. */
  initialDeliveries(): JournalDelivery[] {
    return this.queueIndex.prime(this.db, this.projectId, () => this.list());
  }
  expiredAccepted(cutoff: number, peers: readonly string[], limit = 256): AcceptedDeliveryCandidate[] {
    return this.queue.expiredAccepted(cutoff, peers, limit);
  }
  /** Explicit resolutions, not automatic safe failures, consume the immutable originals' retry lineage. */
  retryEvidence(peer: string, originals: readonly Envelope[]): "unused" | "used" | "unknown" {
    this.ensureOpen();
    originals = retryOriginals(originals);
    if (!originals.length) return "unused";
    const ids = JSON.stringify([...new Set(originals.map(env => env.id))]);
    const proof = this.retryProof(peer, originals);
    if (this.retryUnknown(peer, new Set(originals.map(env => env.id)))) return "unknown";
    if (proof) return "used";
    if (this.db.query("SELECT 1 FROM resolution_history r, json_each(r.original_ids) old, json_each(?) current WHERE r.project_id = ? AND r.peer = ? AND r.action = 'retry' AND old.value = current.value LIMIT 1").get(ids, this.projectId, peer)) return "used";
    const wanted = new Set(originals.map(env => env.id));
    type Ancestor = { id: string; peer: string; attempt: number | null; previous_id: string | null; originals: string };
    const related = this.db.query("SELECT d.id, d.peer, d.attempt, d.previous_id, d.originals FROM deliveries d WHERE d.project_id = ? AND d.peer = ? AND d.state IN ('queued','dispatching','accepted','needs_review') AND EXISTS (SELECT 1 FROM json_each(d.originals) env, json_each(?) ids WHERE json_extract(env.value, '$.id') = ids.value)").all(this.projectId, peer, ids) as Ancestor[];
    const retried = (id: string) => !!this.db.query("SELECT 1 FROM resolution_history WHERE project_id = ? AND delivery_id = ? AND action = 'retry' LIMIT 1").get(this.projectId, id);
    const inspected = new Set<string>();
    let unknown = false;
    for (const row of related) {
      const chain = new Set<string>();
      let current: Ancestor | undefined = row;
      while (current) {
        if (!retryOriginals(JSON.parse(current.originals) as Envelope[]).some(env => wanted.has(env.id))) break;
        if (chain.has(current.id)) { unknown = true; break; }
        if (inspected.has(current.id)) break;
        chain.add(current.id); inspected.add(current.id);
        if ((current.attempt ?? 0) > 0 || retried(current.id)) return "used";
        if (!current.previous_id) break;
        const parent = current.previous_id;
        current = this.db.query("SELECT id, peer, attempt, previous_id, originals FROM deliveries WHERE project_id = ? AND id = ?").get(this.projectId, parent) as Ancestor | undefined;
        if (!current || current.peer !== peer) { unknown = true; break; }
      }
    }
    return unknown || this.retryUnknown(peer, wanted) ? "unknown" : "unused";
  }
  /** Console retries consume the allowance too, but only recipient-requested/unknown lineage adds a warning. */
  retryWarning(peer: string, originals: readonly Envelope[]): boolean {
    this.ensureOpen();
    originals = retryOriginals(originals);
    if (!originals.length) return false;
    const wanted = new Set(originals.map(env => env.id));
    const ids = JSON.stringify([...wanted]);
    if (this.retryProof(peer, originals)?.warning) return true;
    if (this.db.query("SELECT 1 FROM resolution_history r, json_each(r.original_ids) old, json_each(?) current WHERE r.project_id = ? AND r.peer = ? AND r.action = 'retry' AND r.actor = ? AND old.value = current.value LIMIT 1").get(ids, this.projectId, peer, `peer:${peer}`)) return true;
    return this.retryUnknown(peer, wanted) || this.retryEvidence(peer, originals) === "unknown";
  }
  private retryUnknown(peer: string, wanted: ReadonlySet<string>): boolean {
    try {
      const map = JSON.parse(String(this.readMeta()?.retry_unknown_ids ?? '{}')) as Record<string, string[]>;
      if (!map || typeof map !== "object" || Array.isArray(map)) return true;
      const own = Object.hasOwn(map, peer) ? map[peer] : [];
      return !Array.isArray(own) || own.some(id => wanted.has(id));
    } catch { return true; }
  }
  private markRetryUnknown(deliveries: readonly JournalDelivery[], bus: Partial<BusSnapshot>): void {
    const map: Record<string, Set<string>> = Object.create(null);
    const existing = JSON.parse(String(this.readMeta()?.retry_unknown_ids ?? '{}')) as Record<string, unknown>;
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) throw new Error("retry lineage metadata unavailable");
    for (const [peer, ids] of Object.entries(existing)) {
      if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("retry lineage metadata unavailable");
      map[peer] = new Set(ids as string[]);
    }
    const add = (peer: string, envs: readonly Envelope[]) => { for (const env of retryOriginals(envs)) (map[peer] ??= new Set()).add(env.id); };
    for (const row of deliveries) add(row.peer, row.originals);
    for (const [peer, envs] of Object.entries(bus.queues ?? {})) add(peer, envs);
    for (const [peer, env] of Object.entries(bus.prefaces ?? {})) add(peer, [env]);
    this.db.query("UPDATE delivery_meta SET retry_unknown_ids = ? WHERE project_id = ?").run(JSON.stringify(Object.fromEntries(Object.entries(map).map(([peer, ids]) => [peer, [...ids]]))), this.projectId);
  }
  resolve(
    id: string,
    revision: number,
    action: JournalResolution,
    reason: string,
    requestRevision = revision,
    actor: string = "user",
    allowAcceptedPeerDisposition = false,
  ): JournalDelivery {
    this.ensureOpen();
    text(reason, "resolution reason", 1_000_000);
    integer(revision, "observed revision");
    if (!ACTIONS.has(action)) throw new Error("invalid resolution action");
    return this.transaction(() => {
      const resolved = this.resolution(id);
      if (resolved) {
        const current = this.get(id);
        if (current && resolved.action === action && resolved.reason === reason && resolved.actor === actor && (requestRevision === resolved.observedRevision || requestRevision === current.revision)) return current;
        throw new Error("stale delivery revision or conflicting operator resolution");
      }
      const prior = this.db
        .query(
          "SELECT result_revision FROM resolution_history WHERE project_id = ? AND delivery_id = ? AND observed_revision = ? AND action = ? AND reason = ? AND actor = ?",
        )
        .get(this.projectId, id, requestRevision, action, reason, actor) as {
        result_revision: number;
      } | null;
      if (prior) return this.get(id)!;
      const current = this.get(id);
      if (!current) throw new Error(`unknown delivery ${id}`);
      if (actor.startsWith("peer:")) {
        const peer = actor.slice(5);
        const recipientRetry = action === "retry" && current.peer === peer && current.state === "needs_review" && this.retryEvidence(current.peer, current.originals) === "unused";
        const ownerDisposition = (action === "completed" || action === "discard") && current.peer === peer && (current.state === "needs_review" || current.state === "accepted" && allowAcceptedPeerDisposition === true);
        if (!recipientRetry && !ownerDisposition) throw new Error("recipient delivery resolution unavailable; inspect the held delivery or ask the person");
      }
      if (current.revision !== revision)
        throw new Error(`stale delivery revision for ${id}`);
      if (
        ["completed", "discarded"].includes(current.state) &&
        actionState(action) !== current.state
      )
        throw new Error(`delivery ${id} is already terminal`);
      const retryChildId = action === "retry" ? `${id}:retry:${(current.attempt ?? 0) + 1}` : undefined;
      if (retryChildId && (this.review.legacyReviewCandidateIds.has(id) || this.review.legacyReviewCandidateFenceIds?.includes(id))
        && !this.review.legacyReviewCandidateIds.has(retryChildId) && !this.review.legacyReviewCandidateFenceIds?.includes(retryChildId)) {
        if (this.review.legacyReviewCandidatesOverflow || this.review.legacyReviewCandidateIds.size >= MAX_REVIEW_INPUTS) {
          const fence = this.review.legacyReviewCandidateFenceIds ?? [...this.review.legacyReviewCandidateIds];
          if (fence.length < MAX_ROWS) this.review.legacyReviewCandidateFenceIds = [...fence, retryChildId];
          this.review.legacyReviewCandidatesOverflow = true;
        } else this.review.legacyReviewCandidateIds = new Set([...this.review.legacyReviewCandidateIds, retryChildId]);
      }
      const result = this.transition(id, actionState(action), reason, revision);
      if (action === "retry") {
        const childId = retryChildId!;
        if (!this.get(childId))
          this.createDelivery({
            id: childId,
            peer: current.peer,
            state: "queued",
            createdAt: Date.now(),
            originals: current.originals,
            out: current.out,
            attempt: (current.attempt ?? 0) + 1,
            previousId: id,
          });
      }
      this.db
        .query(
          "INSERT INTO resolution_history (project_id, delivery_id, observed_revision, action, reason, result_revision, result_state, actor, peer, original_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          this.projectId,
          id,
          requestRevision,
          action,
          reason,
          result.revision,
          result.state,
          actor,
          current.peer,
          JSON.stringify(retryOriginals(current.originals).map(env => env.id)),
        );
      if (action === "retry") this.recordRetryEvidence(current.peer, current.originals, id, actor === `peer:${current.peer}`);
      this.pruneTerminal(result.state, result.id);
      return result;
    });
  }
  private withPruningDeferred<T>(body: () => T): T {
    this.pruningDeferred++;
    try { return body(); } finally { this.pruningDeferred--; }
  }
  private pruneTerminal(state: JournalDeliveryState, currentId: string): void {
    if (this.pruningDeferred) return;
    const terminal = state === "completed" || state === "discarded" || state === "failed";
    const terminalCap = terminal ? this.terminalHistoryLimit?.() ?? TERMINAL_CAP : TERMINAL_CAP;
    let protectedReviewCandidates: string[] = [];
    try {
      if (!this.review.readReviewInputProvenance().coverageComplete) protectedReviewCandidates = [...this.review.legacyReviewCandidateIds];
    } catch { protectedReviewCandidates = [...this.review.legacyReviewCandidateIds]; }
    // Never delete the receipt this mutation/resolve is still using, at any target.
    const count = Number(
      (
        this.db
          .query(
            "SELECT COUNT(*) AS n FROM deliveries WHERE project_id = ? AND state IN ('completed','discarded','failed')",
          )
          .get(this.projectId) as { n: number }
      ).n,
    );
    if (count <= terminalCap) return;
    // ponytail: person-package receipts retain their terminal payload alongside the saved board package.
    // A future package archival transaction can replace both with an IDs-only publication tombstone.
    this.db
      .query(
        "DELETE FROM deliveries WHERE id IN (SELECT d.id FROM deliveries d WHERE d.project_id = ? AND d.state IN ('completed','discarded','failed') AND d.id != ? AND NOT EXISTS (SELECT 1 FROM json_each(?) protected WHERE protected.value=d.id) AND NOT EXISTS (SELECT 1 FROM json_each(d.originals) e WHERE json_extract(e.value,'$.from')='hub' AND json_extract(e.value,'$.kind')='review' AND json_extract(e.value,'$.refs.reviewPackage') GLOB 'review-*') AND NOT EXISTS (SELECT 1 FROM deliveries c WHERE c.project_id = d.project_id AND c.previous_id = d.id) ORDER BY d.updated_at, d.id LIMIT ?)",
      )
      .run(this.projectId, currentId, JSON.stringify(protectedReviewCandidates), count - terminalCap);
  }
  importSnapshot(snapshot: JournalSnapshot, operationId: string, trackQueuePressure = false): boolean {
    this.ensureOpen();
    validateJournalSnapshot(snapshot);
    const bus = this.queue.queueMetadataSnapshot(snapshot.bus, trackQueuePressure);
    const importedReviewInput = snapshot.reviewInputProvenance ?? { version: REVIEW_INPUT_VERSION, instanceId: snapshot.instanceId, complete: true, coverageComplete: false, count: 0, digest: reviewInputDigest(snapshot.instanceId, REVIEW_INPUT_VERSION, true, false, 0, [], [], []), holds: [], incompletePeers: [], incompleteSessions: [] };
    const reviewInputProvenance: ReviewInputProvenance = { ...importedReviewInput, instanceId: this.instanceId, digest: reviewInputDigest(this.instanceId, REVIEW_INPUT_VERSION, importedReviewInput.complete, importedReviewInput.coverageComplete, importedReviewInput.count, importedReviewInput.holds, importedReviewInput.incompletePeers, importedReviewInput.incompleteSessions) };
    text(operationId, "operationId", 256);
    if (this.operationId !== undefined && this.operationId !== operationId)
      throw new Error("recovery operation does not own delivery journal");
    const meta = this.readMeta();
    if (!meta) throw new Error("delivery journal metadata missing");
    this.storage.validateStored(meta);
    const deliveries = this.db
      .query("SELECT 1 FROM deliveries WHERE project_id = ? LIMIT 1")
      .get(this.projectId);
    const storedBus = JSON.parse(String(meta.bus_snapshot || "{}"));
    if (
      Number(meta.revision) !== 0 ||
      deliveries ||
      Object.keys(storedBus).length !== 0
    )
      return false;
    const imported = this.queueMetadataTransaction(trackQueuePressure, () => {
      this.db
        .query(
          "UPDATE delivery_meta SET revision = ?, bus_snapshot = ?, manual_paused = ?, operation_id = ?, review_input_version=?,review_input_complete=?,review_input_coverage_complete=?,review_input_count=?,review_input_digest=?,review_input_instance_id=? WHERE project_id = ?",
        )
        .run(
          snapshot.revision,
          JSON.stringify(bus),
          JSON.stringify(snapshot.manualPaused),
          operationId,
          REVIEW_INPUT_VERSION,
          reviewInputProvenance.complete ? 1 : 0,
          reviewInputProvenance.coverageComplete ? 1 : 0,
          reviewInputProvenance.count,
          reviewInputProvenance.digest,
          this.instanceId,
          this.projectId,
        );
      this.queue.writeQueueMetadata(bus, snapshot.revision, trackQueuePressure);
      for (const row of snapshot.deliveries)
        this.db
          .query(
            "INSERT INTO deliveries (id, project_id, peer, state, revision, created_at, updated_at, originals, out_json, reason, attempt, previous_id, failure_cause, holds_self) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            row.id,
            this.projectId,
            row.peer,
            row.state,
            row.revision,
            row.createdAt,
            row.updatedAt,
            JSON.stringify(row.originals),
            JSON.stringify(row.out),
            row.reason ?? null,
            row.attempt ?? null,
            row.previousId ?? null,
            checkedFailureCause(row.failureCause) ?? null,
            row.holdsSelf === true ? 1 : null,
          );
      for (const raw of reviewInputProvenance.holds) {
        const hold = reviewInputHold(raw, "snapshot review input");
        this.db.query("INSERT INTO review_input_sessions(project_id,peer,session_hash,input_hash) VALUES(?,?,?,?)")
          .run(this.projectId, hold.peer, hold.sessionHash, hold.inputHash);
      }
      for (const peer of reviewInputProvenance.incompletePeers) this.db.query("INSERT INTO review_input_incomplete_peers(project_id,peer) VALUES(?,?)").run(this.projectId, peer);
      for (const row of reviewInputProvenance.incompleteSessions) this.db.query("INSERT INTO review_input_incomplete_sessions(project_id,peer,session_hash) VALUES(?,?,?)").run(this.projectId, row.peer, row.sessionHash);
      // Snapshots deliberately omit resolution history; only these imported originals have unknown retry rights.
      this.markRetryUnknown(snapshot.deliveries, bus);
      return true;
    });
    if (imported) this.review.captureLegacyReviewCandidates(false, snapshot.deliveries.map(row => row.id));
    return imported;
  }
  close(): void {
    if (!this.closed) {
      this.harden();
      this.db.close();
      this.closed = true;
    }
  }
}
function actionState(action: JournalResolution): JournalDeliveryState {
  return action === "completed"
    ? "completed"
    : action === "discard"
      ? "discarded"
      : "failed";
}
