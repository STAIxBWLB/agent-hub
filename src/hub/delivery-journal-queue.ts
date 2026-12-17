import type { BusSnapshot } from "./bus.ts";
import type { QueuePressure } from "./queue-backpressure.ts";
import type { Envelope, Kind } from "./envelope.ts";
import { HELD_DELIVERY_PAGE, heldDeliveryHints } from "./delivery-hints.ts";
import type { AcceptedDeliveryCandidate, JournalDelivery, JournalHost } from "./delivery-journal-types.ts";
import { fail, text, integer, list, checkedJSON, validateBus, validateDelivery, checkedFailureCause, validateEnvelope, parseDelivery } from "./delivery-journal-validation.ts";
import type { JournalReview } from "./delivery-journal-review.ts";

export const ACCEPTED_SETTLE_TIMEOUT_REASON = "channel delivery confirmation timed out; inspect effects before resolving";

/** Per-journal queue metadata and bounded inspection of pending deliveries. */
export class JournalQueue {
  constructor(private readonly host: JournalHost, private readonly review: JournalReview) {}
  private get db() { return this.host.db; }
  private get projectId() { return this.host.projectId; }

  queueMetadataInvalidated = false;

  /** Atomically accompanies the bus snapshot, never extracts body JSON on a periodic path. */
  writeQueueMetadata(bus: BusSnapshot, revision: number, tracking: boolean): void {
    if (!tracking) {
      // Invalidate once per disabled period; ordinary revisions already stale old summaries.
      if (!this.queueMetadataInvalidated) {
        this.db.query("UPDATE delivery_queue_meta_state SET revision=-1 WHERE project_id=? AND revision>=0").run(this.projectId);
        this.queueMetadataInvalidated = true;
      }
      return;
    }
    this.db.query("DELETE FROM delivery_queue_meta WHERE project_id=?").run(this.projectId);
    const put = this.db.query("INSERT INTO delivery_queue_meta(project_id,peer,queued,oldest_at,unknown_age) VALUES(?,?,?,?,?)");
    for (const [peer, queue] of Object.entries(bus.queues)) {
      const provenance = bus.queuedAt;
      const times = provenance && typeof provenance === "object" && !Array.isArray(provenance) && Object.hasOwn(provenance, peer) ? provenance[peer] : undefined;
      let oldest: number | undefined, unknown = false;
      for (const env of queue) {
        const at = times && typeof times === "object" && !Array.isArray(times) && Object.hasOwn(times, env.id) ? times[env.id] : null;
        if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0) unknown = true;
        else oldest = oldest === undefined ? at : Math.min(oldest, at);
      }
      put.run(this.projectId, peer, queue.length, oldest ?? null, unknown ? 1 : 0);
    }
    this.db.query("INSERT INTO delivery_queue_meta_state(project_id,revision) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision")
      .run(this.projectId, revision);
    this.queueMetadataInvalidated = false;
  }

  queueMetadataSnapshot(bus: BusSnapshot, tracking: boolean): BusSnapshot {
    if (tracking || bus.queuedAt === undefined) return bus;
    const legacy = { ...bus }; delete legacy.queuedAt;
    return legacy;
  }

  persistBus(bus: unknown, manualPaused: string[], trackQueuePressure = false): number {
    this.host.ensureOpen();
    let checkedBus = this.queueMetadataSnapshot(validateBus(bus), trackQueuePressure);
    let encodedBus: string;
    try { encodedBus = JSON.stringify(checkedJSON(checkedBus, "bus")); }
    catch (error) {
      if (checkedBus.queuedAt === undefined || !(error instanceof Error) || error.message !== "invalid delivery journal: bus is too large") throw error;
      checkedBus = { ...checkedBus }; delete checkedBus.queuedAt;
      encodedBus = JSON.stringify(checkedJSON(checkedBus, "bus"));
    }
    list(manualPaused, "manualPaused", 4096).forEach((id) =>
      text(id, "manualPaused[]", 256),
    );
    return this.host.queueMetadataTransaction(trackQueuePressure, () => {
      const revision = this.host.bump();
      this.db
        .query(
          "UPDATE delivery_meta SET bus_snapshot = ?, manual_paused = ? WHERE project_id = ?",
        )
        .run(
          encodedBus,
          JSON.stringify([...new Set(manualPaused)].sort()),
          this.projectId,
        );
      this.writeQueueMetadata(checkedBus, revision, trackQueuePressure);
      this.review.refreshReviewInputCoverage(true);
      this.host.harden();
      return revision;
    });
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
    this.host.ensureOpen();
    bus = this.queueMetadataSnapshot(validateBus(bus), trackQueuePressure);
    list(manualPaused, "manualPaused", 4096).forEach((id) =>
      text(id, "manualPaused[]", 256),
    );
    deliveries.forEach((d) =>
      validateDelivery({
        ...d,
        revision: 0,
        updatedAt: d.updatedAt ?? d.createdAt,
      }),
    );
    return this.host.queueMetadataTransaction(trackQueuePressure, () => {
      const revision = this.host.bump();
      this.db
        .query(
          "UPDATE delivery_meta SET bus_snapshot = ?, manual_paused = ? WHERE project_id = ?",
        )
        .run(
          JSON.stringify(bus),
          JSON.stringify([...new Set(manualPaused)].sort()),
          this.projectId,
        );
      this.writeQueueMetadata(bus, revision, trackQueuePressure);
      for (const d of deliveries)
        this.db
          .query(
            "INSERT INTO deliveries (id, project_id, peer, state, revision, created_at, updated_at, originals, out_json, reason, attempt, previous_id, failure_cause, holds_self) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            d.id,
            this.projectId,
            d.peer,
            d.state,
            revision,
            d.createdAt,
            d.updatedAt ?? Date.now(),
            JSON.stringify(d.originals),
            JSON.stringify(d.out),
            d.reason ?? null,
            d.attempt ?? null,
            d.previousId ?? null,
            checkedFailureCause(d.failureCause) ?? null,
            d.holdsSelf === true ? 1 : null,
          );
      this.review.refreshReviewInputCoverage(true);
      this.host.harden();
      return revision;
    });
  }

  /** Indexed per-peer pending counts/age only, independent of delivery history and payload columns. */
  pendingQueueMetadata(peer: string): QueuePressure | undefined {
    this.host.ensureOpen();
    const row = this.db.query("SELECT m.revision,s.revision AS metadata_revision,q.peer AS metadata_peer,q.queued,q.oldest_at,q.unknown_age FROM delivery_meta m LEFT JOIN delivery_queue_meta_state s ON s.project_id=m.project_id LEFT JOIN delivery_queue_meta q ON q.project_id=m.project_id AND q.peer=? WHERE m.project_id=?")
      .get(peer, this.projectId) as { revision: number; metadata_revision: number | null; metadata_peer: string | null; queued: number | null; oldest_at: number | null; unknown_age: number | null } | null;
    if (!row || !Number.isSafeInteger(row.revision) || row.revision < 0 || row.metadata_revision !== row.revision) return undefined;
    if (row.metadata_peer === null) return { queued: 0, oldestQueuedAt: null };
    if (typeof row.queued !== "number" || !Number.isSafeInteger(row.queued) || row.queued < 0 || row.queued > 2048 || ![0, 1].includes(row.unknown_age!)) return undefined;
    if (row.queued === 0) return row.oldest_at === null && row.unknown_age === 0 ? { queued: 0, oldestQueuedAt: null } : undefined;
    if (row.unknown_age === 1) return { queued: row.queued };
    if (!Number.isSafeInteger(row.oldest_at) || row.oldest_at! <= 0) return undefined;
    return { queued: row.queued, oldestQueuedAt: row.oldest_at! };
  }
  /** Hot roster reads never materialize completed envelope history. */
  pendingPeers(): string[] {
    this.host.ensureOpen();
    const rows = this.db.query("SELECT DISTINCT peer FROM deliveries WHERE project_id = ? AND state IN ('queued', 'dispatching', 'accepted', 'needs_review') ORDER BY peer").all(this.projectId) as { peer: unknown }[];
    return rows.map(row => text(row.peer, "delivery peer", 256));
  }
  /** Status counts unresolved failures without reading envelope payloads or terminal history. */
  unresolvedFailedCounts(): Record<string, number> {
    this.host.ensureOpen();
    const rows = this.db.query("SELECT d.peer,COUNT(*) AS n FROM deliveries d WHERE d.project_id=? AND d.state='failed' AND NOT EXISTS (SELECT 1 FROM resolution_history r WHERE r.project_id=d.project_id AND r.delivery_id=d.id) GROUP BY d.peer").all(this.projectId) as { peer: unknown; n: unknown }[];
    return Object.fromEntries(rows.map(row => [text(row.peer, "delivery peer", 256), integer(row.n, "unresolved failed count")]));
  }
  unresolved(peer?: string): JournalDelivery[] {
    this.host.ensureOpen();
    const rows = (peer === undefined
      ? this.db.query("SELECT * FROM deliveries WHERE project_id = ? AND state IN ('queued', 'dispatching', 'accepted', 'needs_review') ORDER BY created_at, id").all(this.projectId)
      : this.db.query("SELECT * FROM deliveries WHERE project_id = ? AND peer = ? AND state IN ('queued', 'dispatching', 'accepted', 'needs_review') ORDER BY created_at, id").all(this.projectId, peer)) as Record<string, unknown>[];
    return rows.map(parseDelivery);
  }
  heldDeliveryHints(peer: string, includeAccepted = false) {
    this.host.ensureOpen();
    const states = includeAccepted ? "('needs_review','accepted')" : "('needs_review')";
    const count = Number((this.db.query(`SELECT COUNT(*) AS n FROM deliveries WHERE project_id = ? AND peer = ? AND state IN ${states}`).get(this.projectId, peer) as { n: number }).n);
    const rows = this.db.query(`SELECT d.id, d.revision, d.created_at, d.state, (SELECT json_group_array(DISTINCT json_extract(env.value, '$.from')) FROM json_each(d.originals) env) AS senders, (SELECT json_group_array(DISTINCT json_extract(env.value, '$.kind')) FROM json_each(d.originals) env) AS kinds FROM deliveries d WHERE d.project_id = ? AND d.peer = ? AND d.state IN ${states} ORDER BY d.created_at, d.id LIMIT ?`).all(this.projectId, peer, HELD_DELIVERY_PAGE + 1) as { id: string; revision: number; created_at: number; state: "accepted" | "needs_review"; senders: string; kinds: string }[];
    return heldDeliveryHints(rows.map(row => ({ id: row.id, revision: row.revision, createdAt: row.created_at, ...(includeAccepted ? { state: row.state } : {}), senders: JSON.parse(row.senders) as string[], kinds: JSON.parse(row.kinds) as Kind[] })), count);
  }

  /** Read-only recipient view. Bound raw JSON bytes in SQL before hydrating originals. */
  heldInbox(peer: string, includeAccepted: boolean, byteBudget: number) {
    this.host.ensureOpen();
    text(peer, "held inbox peer", 256); integer(byteBudget, "held inbox byte budget", 1);
    const states = includeAccepted ? "('needs_review','accepted')" : "('needs_review')";
    const count = Number((this.db.query(`SELECT COUNT(*) AS n FROM deliveries WHERE project_id = ? AND peer = ? AND state IN ${states}`).get(this.projectId, peer) as { n: number }).n);
    const rows: Array<{ id: string; revision: number; state: "needs_review" | "accepted"; originals: Envelope[] }> = [];
    if (count === 0) return { count, rows, truncated: false };
    // This read deliberately does not refresh legacy coverage or persist an input receipt.
    const provenance = this.review.readReviewInputProvenance();
    if (!provenance.complete || !provenance.coverageComplete) return { count, rows, truncated: count > 0, unavailable: true };
    const candidates = this.db.query(`SELECT id,revision,state,length(CAST(originals AS BLOB)) AS bytes FROM deliveries WHERE project_id = ? AND peer = ? AND state IN ${states} ORDER BY created_at,id LIMIT ?`).all(this.projectId, peer, HELD_DELIVERY_PAGE + 1) as { id: string; revision: number; state: "needs_review" | "accepted"; bytes: number }[];
    let remaining = byteBudget, unavailable = false;
    for (const candidate of candidates.slice(0, HELD_DELIVERY_PAGE)) {
      if (!Number.isSafeInteger(candidate.bytes) || candidate.bytes < 0 || candidate.bytes > remaining) { unavailable = true; break; }
      const row = this.db.query(`SELECT originals FROM deliveries WHERE project_id = ? AND peer = ? AND id = ? AND revision = ? AND state IN ${states} AND length(CAST(originals AS BLOB)) <= ?`).get(this.projectId, peer, candidate.id, candidate.revision, remaining) as { originals: string } | null;
      if (!row) { unavailable = true; break; }
      const originals = list(JSON.parse(row.originals), "held inbox originals", 2048).map((env, i) => validateEnvelope(env, `held inbox original ${i}`));
      rows.push({ id: candidate.id, revision: candidate.revision, state: candidate.state, originals });
      remaining -= candidate.bytes;
    }
    return { count, rows, truncated: rows.length < count, ...(unavailable ? { unavailable: true } : {}) };
  }

  /** Bounded indexed scan; the caller performs a revision-fenced state transition. */
  expiredAccepted(cutoff: number, peers: readonly string[], limit: number): AcceptedDeliveryCandidate[] {
    this.host.ensureOpen(); integer(cutoff, "accepted cutoff"); integer(limit, "accepted expiry limit", 1, 1024);
    if (!peers.length) return [];
    if (peers.length > 4096) fail("accepted expiry peer set is too large");
    for (const peer of peers) text(peer, "accepted expiry peer", 256);
    const placeholders = peers.map(() => "?").join(",");
    const rows = this.db.query(`SELECT d.id,d.peer,d.revision,d.updated_at,EXISTS(SELECT 1 FROM json_each(d.originals) env WHERE json_extract(env.value,'$.priority')='important' OR json_extract(env.value,'$.kind') IN ('review','task')) AS notify_conductor FROM deliveries d WHERE d.project_id = ? AND d.state = 'accepted' AND d.updated_at <= ? AND d.peer IN (${placeholders}) ORDER BY d.updated_at,d.id LIMIT ?`).all(this.projectId, cutoff, ...peers, limit) as { id: unknown; peer: unknown; revision: unknown; updated_at: unknown; notify_conductor: unknown }[];
    return rows.map(row => ({ id: text(row.id, "accepted expiry id", 256), peer: text(row.peer, "accepted expiry peer", 256), revision: integer(row.revision, "accepted expiry revision"), updatedAt: integer(row.updated_at, "accepted expiry age"), notifyConductor: row.notify_conductor === 1 }));
  }

  /** Cheap recovery guard for timeout holds; reads no delivery payloads. */
  hasAcceptedTimeoutHolds(): boolean {
    this.host.ensureOpen();
    return !!this.db.query("SELECT 1 FROM deliveries WHERE project_id = ? AND state = 'needs_review' AND reason = ? LIMIT 1").get(this.projectId, ACCEPTED_SETTLE_TIMEOUT_REASON);
  }
}
