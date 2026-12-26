import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isInvocationKind } from "./envelope.ts";
import { processLiveness } from "../pi/process-signature.ts";
import { parseRemotePeerId } from "../rooms/application.ts";
import type { JournalResolution, JournalDelivery, JournalSnapshot, JournalTransportSnapshot, JournalHost } from "./delivery-journal-types.ts";
import {
  SCHEMA_VERSION, MAX_ROWS, MAX_REVIEW_INPUTS, REVIEW_INPUT_VERSION, fail, text, reviewInputHold,
  reviewInputDigest, legacyReviewInputMarkerAbsent, integer, list, validateBus, validateDelivery,
  validateJournalSnapshot, parseDelivery,
} from "./delivery-journal-validation.ts";
import type { JournalReview } from "./delivery-journal-review.ts";

export class JournalStorage {
  constructor(private readonly host: JournalHost, private readonly review: JournalReview) {}
  private get db() { return this.host.db; }
  private get projectId() { return this.host.projectId; }

  createSchema(): void {
    this.db.run(
      `CREATE TABLE IF NOT EXISTS delivery_meta (project_id TEXT PRIMARY KEY, project_root TEXT, schema_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL, instance_id TEXT NOT NULL, operation_id TEXT, manual_paused TEXT NOT NULL DEFAULT '[]', bus_snapshot TEXT NOT NULL DEFAULT '{}', review_input_version INTEGER NOT NULL DEFAULT 0, review_input_complete INTEGER NOT NULL DEFAULT 0, review_input_coverage_complete INTEGER NOT NULL DEFAULT 0, review_input_count INTEGER NOT NULL DEFAULT 0, review_input_digest TEXT NOT NULL DEFAULT '', review_input_instance_id TEXT NOT NULL DEFAULT '')`,
    );
    for (const [column, definition] of [
      ["project_root", "TEXT"],
      ["schema_version", "INTEGER NOT NULL DEFAULT 1"],
      ["operation_id", "TEXT"],
      ["retry_unknown_ids", "TEXT NOT NULL DEFAULT '{}'"],
      ["retry_history_cursor", "INTEGER NOT NULL DEFAULT 0"],
      ["review_input_version", "INTEGER NOT NULL DEFAULT 0"],
      ["review_input_complete", "INTEGER NOT NULL DEFAULT 0"],
      ["review_input_coverage_complete", "INTEGER NOT NULL DEFAULT 0"],
      ["review_input_count", "INTEGER NOT NULL DEFAULT 0"],
      ["review_input_digest", "TEXT NOT NULL DEFAULT ''"],
      ["review_input_instance_id", "TEXT NOT NULL DEFAULT ''"],
    ] as const) {
      const columns = this.db
        .query("PRAGMA table_info(delivery_meta)")
        .all() as { name: string }[];
      if (!columns.some((c) => c.name === column))
        this.db.run(
          `ALTER TABLE delivery_meta ADD COLUMN ${column} ${definition}`,
        );
    }
    this.db.run(
      `CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, peer TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, originals TEXT NOT NULL, out_json TEXT NOT NULL, reason TEXT, attempt INTEGER, previous_id TEXT)`,
    );
    const deliveryColumns = this.db.query("PRAGMA table_info(deliveries)").all() as { name: string }[];
    if (!deliveryColumns.some(column => column.name === "failure_cause")) this.db.run("ALTER TABLE deliveries ADD COLUMN failure_cause TEXT");
    if (!deliveryColumns.some(column => column.name === "holds_self")) this.db.run("ALTER TABLE deliveries ADD COLUMN holds_self INTEGER");
    this.db.run("CREATE TABLE IF NOT EXISTS review_input_sessions (project_id TEXT NOT NULL, peer TEXT NOT NULL, session_hash TEXT NOT NULL, input_hash TEXT, PRIMARY KEY(project_id,peer,session_hash))");
    this.db.run("CREATE TABLE IF NOT EXISTS review_input_incomplete_peers (project_id TEXT NOT NULL, peer TEXT NOT NULL, PRIMARY KEY(project_id,peer))");
    this.db.run("CREATE TABLE IF NOT EXISTS review_input_incomplete_sessions (project_id TEXT NOT NULL, peer TEXT NOT NULL, session_hash TEXT NOT NULL, PRIMARY KEY(project_id,peer,session_hash))");
    const legacyColumns = this.db.query("PRAGMA table_info(review_input_holds)").all() as { name: string }[];
    const meta = this.host.readMeta();
    const hasCurrentProvenance = !!this.db.query("SELECT 1 FROM review_input_sessions WHERE project_id=? UNION ALL SELECT 1 FROM review_input_incomplete_peers WHERE project_id=? UNION ALL SELECT 1 FROM review_input_incomplete_sessions WHERE project_id=? LIMIT 1")
      .get(this.projectId, this.projectId, this.projectId);
    if (legacyColumns.length && (!meta || legacyReviewInputMarkerAbsent(meta) && !hasCurrentProvenance)) {
      this.db.transaction(() => {
        const hasSession = legacyColumns.some(column => column.name === "session_hash"), hasHash = legacyColumns.some(column => column.name === "input_hash");
        if (hasSession && hasHash) {
          const legacy = this.db.query("SELECT project_id,peer,session_hash,input_hash FROM review_input_holds WHERE project_id=? ORDER BY peer LIMIT ?").all(this.projectId, MAX_REVIEW_INPUTS) as Record<string, unknown>[];
          for (const row of legacy) {
            const project = this.projectId;
            try {
              const hold = reviewInputHold({ peer: row.peer, sessionHash: row.session_hash, inputHash: row.input_hash }, "legacy review input");
              this.db.query("INSERT OR IGNORE INTO review_input_sessions(project_id,peer,session_hash,input_hash) VALUES(?,?,?,?)").run(project, hold.peer, hold.sessionHash, hold.inputHash);
            } catch {
              if (typeof row.peer === "string" && row.peer.length > 0 && row.peer.length <= 256) {
                if (typeof row.session_hash === "string" && /^[a-f0-9]{64}$/.test(row.session_hash)) this.db.query("INSERT OR IGNORE INTO review_input_incomplete_sessions(project_id,peer,session_hash) VALUES(?,?,?)").run(project, row.peer, row.session_hash);
                else this.db.query("INSERT OR IGNORE INTO review_input_incomplete_peers(project_id,peer) VALUES(?,?)").run(project, row.peer);
              }
            }
          }
        }
        const holds = this.db.query("SELECT peer,session_hash,input_hash FROM review_input_sessions WHERE project_id=?").all(this.projectId) as Record<string, unknown>[];
        const normalized = holds.map((row, index) => reviewInputHold({ peer: row.peer, sessionHash: row.session_hash, inputHash: row.input_hash }, `migrated review input ${index}`));
        const incompletePeers = this.review.reviewInputIncompletePeerRows(), incompleteSessions = this.review.reviewInputIncompleteSessionRows();
        if (meta) {
          const instance = String(meta.instance_id), count = normalized.length + incompletePeers.length + incompleteSessions.length, digest = reviewInputDigest(instance, REVIEW_INPUT_VERSION, true, false, count, normalized, incompletePeers, incompleteSessions);
          this.db.query("UPDATE delivery_meta SET review_input_version=?,review_input_complete=1,review_input_coverage_complete=0,review_input_count=?,review_input_digest=?,review_input_instance_id=? WHERE project_id=?")
            .run(REVIEW_INPUT_VERSION, count, digest, instance, this.projectId);
        }
      })();
    }
    this.db.run("CREATE TABLE IF NOT EXISTS delivery_queue_meta_state (project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)");
    this.db.run("CREATE TABLE IF NOT EXISTS delivery_queue_meta (project_id TEXT NOT NULL, peer TEXT NOT NULL, queued INTEGER NOT NULL, oldest_at INTEGER, unknown_age INTEGER NOT NULL, PRIMARY KEY(project_id,peer))");
    this.db.run("CREATE TABLE IF NOT EXISTS task_offer_reads (project_id TEXT NOT NULL, peer TEXT NOT NULL, envelope_id TEXT NOT NULL, delivery_id TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('adapter','reply','pull')), offer_revision INTEGER NOT NULL CHECK(offer_revision >= 1), PRIMARY KEY(project_id,peer,envelope_id))");
    this.db.run(
      `CREATE TABLE IF NOT EXISTS resolution_history (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, delivery_id TEXT NOT NULL, observed_revision INTEGER NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL, result_revision INTEGER NOT NULL, result_state TEXT NOT NULL, UNIQUE(project_id, delivery_id, observed_revision, action, reason))`,
    );
    this.db.run("CREATE TABLE IF NOT EXISTS delivery_retry_evidence (project_id TEXT NOT NULL, peer TEXT NOT NULL, original_id TEXT NOT NULL, proof_id TEXT NOT NULL, warning INTEGER NOT NULL CHECK(warning IN (0,1)), PRIMARY KEY(project_id, peer, original_id))");
    this.db.transaction(() => {
      const resolutionColumns = this.db.query("PRAGMA table_info(resolution_history)").all() as { name: string }[];
      if (!resolutionColumns.some((column) => column.name === "actor")) this.db.run("ALTER TABLE resolution_history ADD COLUMN actor TEXT NOT NULL DEFAULT 'user'");
      if (!resolutionColumns.some((column) => column.name === "peer")) this.db.run("ALTER TABLE resolution_history ADD COLUMN peer TEXT NOT NULL DEFAULT ''");
      if (!resolutionColumns.some((column) => column.name === "original_ids")) this.db.run("ALTER TABLE resolution_history ADD COLUMN original_ids TEXT NOT NULL DEFAULT '[]'");
      this.db.run("CREATE INDEX IF NOT EXISTS resolution_retry_peer ON resolution_history(project_id, peer, action)");
      this.db.run("CREATE INDEX IF NOT EXISTS deliveries_peer ON deliveries(project_id, peer, state)");
      this.db.run("CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(project_id, created_at, id, peer) WHERE state IN ('queued', 'dispatching', 'accepted', 'needs_review')");
    })();
  }
  rejectLiveOwner(meta: Record<string, unknown>): void {
    if (String(meta.instance_id) === this.host.instanceId)
      return;
    const statusPath = dirname(this.host.file) + "/status.json";
    try {
      const status = JSON.parse(readFileSync(statusPath, "utf8")) as Record<
        string,
        unknown
      >;
      if (
        status.projectId === this.projectId &&
        status.cwd === this.host.projectRoot &&
        status.instanceId === meta.instance_id &&
        Number.isInteger(status.pid) &&
        Number(status.pid) > 0
      ) {
        // #226: a signed manifest whose pid was reused is gone; with a signature, an owner that cannot be identified is
        // refused like a live one. Unsigned, a pid that cannot be probed (EPERM) never refused here, as before.
        const signature = typeof status.pidSignature === "string" ? status.pidSignature : undefined;
        const owner = processLiveness(Number(status.pid), signature);
        if (owner === "live" || (signature && owner === "unknown"))
          throw new Error("delivery journal is owned by a live instance");
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes("owned by a live")) throw e;
    }
  }
  validateStored(meta: Record<string, unknown>, returnDeliveryIds = false): string[] | undefined {
    if (
      meta.project_root != null &&
      String(meta.project_root) !== this.host.projectRoot
    )
      fail("project root does not match database");
    if (
      Number(meta.schema_version) !== SCHEMA_VERSION ||
      !Number.isSafeInteger(Number(meta.revision)) ||
      Number(meta.revision) < 0
    )
      fail("metadata is corrupt");
    try {
      const bus = JSON.parse(String(meta.bus_snapshot || "{}"));
      if (!(bus && typeof bus === "object" && Object.keys(bus).length === 0))
        validateBus(bus);
      list(
        JSON.parse(String(meta.manual_paused || "[]")),
        "stored manualPaused",
      );
    } catch (e) {
      throw e instanceof Error &&
        e.message.startsWith("invalid delivery journal")
        ? e
        : new Error("invalid delivery journal: corrupt metadata JSON");
    }
    const rows = this.db
      .query("SELECT * FROM deliveries WHERE project_id = ? LIMIT ?")
      .all(this.projectId, MAX_ROWS) as Record<string, unknown>[];
    for (const row of rows) validateDelivery(parseDelivery(row));
    if (
      rows.length === MAX_ROWS &&
      this.db
        .query("SELECT 1 FROM deliveries WHERE project_id = ? LIMIT 1 OFFSET ?")
        .get(this.projectId, MAX_ROWS)
    )
      fail("too many delivery rows");
    return returnDeliveryIds ? rows.map(row => text(row.id, "stored delivery id", 256)) : undefined;
  }
  recoverInterrupted(meta: Record<string, unknown>): void {
    const resumable = new Set<string>();
    try {
      const raw = JSON.parse(String(meta.bus_snapshot || "{}"));
      const bus = raw && typeof raw === "object" && Object.keys(raw).length > 0 ? validateBus(raw) : undefined;
      if (bus) {
        const now = Date.now();
        const active = this.db.query("SELECT * FROM deliveries WHERE project_id = ? AND state IN ('dispatching', 'accepted')").all(this.projectId) as Record<string, unknown>[];
        for (const stored of active) {
          const row = parseDelivery(stored), peer = row.peer;
          if (!parseRemotePeerId(peer) || row.originals.length !== 1) continue;
          const original = row.originals[0]!;
          const room = bus.remoteQueueRooms?.[peer], member = bus.remoteQueueMembers?.[peer];
          const expiry = bus.remoteQueueExpires?.[peer]?.[original.id];
          if (isInvocationKind(original) || original.to?.includes(peer) !== true ||
              typeof room !== "string" ||
              typeof member !== "string" || !/^[0-9a-f]{64}$/.test(member) ||
              !Number.isSafeInteger(expiry) || expiry! <= now) continue;
          resumable.add(row.id);
        }
      }
    } catch { /* Unreadable or unknown binding metadata keeps the conservative interruption rule. */ }

    const now = Date.now();
    const update = this.db.query(
      "UPDATE deliveries SET state = 'needs_review', revision = revision + 1, updated_at = ?, reason = COALESCE(reason, 'daemon stopped during delivery'), failure_cause = COALESCE(failure_cause, 'turn aborted') WHERE project_id = ? AND id = ? AND state IN ('dispatching', 'accepted')",
    );
    const active = this.db.query("SELECT id FROM deliveries WHERE project_id = ? AND state IN ('dispatching', 'accepted')").all(this.projectId) as { id: string }[];
    for (const row of active) if (!resumable.has(row.id)) update.run(now, this.projectId, row.id);
  }
  validateOfferRead(row: Record<string, unknown>): void {
    text(row.peer, "offer read peer", 256); text(row.envelope_id, "offer read envelope", 256); text(row.delivery_id, "offer read delivery", 256);
    integer(row.offer_revision, "offer read revision", 1);
    if (!["adapter", "reply", "pull"].includes(String(row.source))) fail("offer read source is invalid");
  }
  private snapshotTransportBase(meta: Record<string, unknown>): JournalTransportSnapshot {
    this.validateStored(meta);
    const rows = this.db
      .query(
        "SELECT * FROM deliveries WHERE project_id = ? ORDER BY created_at, id",
      )
      .all(this.projectId) as Record<string, unknown>[];
    const storedBus = JSON.parse(String(meta.bus_snapshot || "{}"));
    const bus =
      Object.keys(storedBus).length === 0
        ? {
            schemaVersion: 1,
            queues: {},
            prefaces: {},
            seen: [],
            attempts: {},
            withdrawn: [],
          }
        : storedBus;
    const result: JournalTransportSnapshot = {
      schemaVersion: SCHEMA_VERSION,
      revision: Number(meta.revision),
      instanceId: String(meta.instance_id),
      bus,
      manualPaused: JSON.parse(String(meta.manual_paused || "[]")),
      deliveries: rows.map(parseDelivery),
    };
    validateJournalSnapshot(result);
    return result;
  }
  /** Transport restoration may proceed from the validated bus/delivery projection while review provenance remains unknown. */
  transportSnapshot(): JournalTransportSnapshot {
    this.host.ensureOpen();
    const meta = this.host.readMeta();
    if (!meta) throw new Error("delivery journal metadata missing");
    return this.snapshotTransportBase(meta);
  }
  /** Strict recovery snapshot: malformed or incomplete review provenance refuses recovery. */
  snapshot(): JournalSnapshot {
    this.host.ensureOpen();
    const meta = this.host.readMeta();
    if (!meta) throw new Error("delivery journal metadata missing");
    const base = this.snapshotTransportBase(meta);
    const result: JournalSnapshot = { ...base, reviewInputProvenance: this.review.readReviewInputProvenance(meta) };
    validateJournalSnapshot(result);
    return result;
  }
  /** Exact immutable offer id, independent of queue snapshots or generic completed rows. */
  offerRead(peer: string, envelopeId: string): boolean {
    this.host.ensureOpen(); text(peer, "offer read peer", 256); text(envelopeId, "offer read envelope", 256);
    const row = this.db.query("SELECT * FROM task_offer_reads WHERE project_id = ? AND peer = ? AND envelope_id = ?").get(this.projectId, peer, envelopeId) as Record<string, unknown> | null;
    if (!row) return false;
    this.validateOfferRead(row); return true;
  }
  get(id: string): JournalDelivery | undefined {
    this.host.ensureOpen();
    const row = this.db
      .query("SELECT * FROM deliveries WHERE id = ? AND project_id = ?")
      .get(id, this.projectId) as Record<string, unknown> | null;
    return row ? parseDelivery(row) : undefined;
  }
  list(peer?: string): JournalDelivery[] {
    this.host.ensureOpen();
    const rows = (
      peer === undefined
        ? this.db
            .query(
              "SELECT * FROM deliveries WHERE project_id = ? ORDER BY created_at, id",
            )
            .all(this.projectId)
        : this.db
            .query(
              "SELECT * FROM deliveries WHERE project_id = ? AND peer = ? ORDER BY created_at, id",
            )
            .all(this.projectId, peer)
    ) as Record<string, unknown>[];
    return rows.map(parseDelivery);
  }
  /** A completed delivery still identifies a known recipient. Payloads are irrelevant here. */
  hasPeer(peer: string): boolean {
    this.host.ensureOpen();
    return !!this.db.query("SELECT 1 FROM deliveries WHERE project_id = ? AND peer = ? LIMIT 1").get(this.projectId, peer);
  }
  /** #1096: the ids of every delivery an operator action (completed, retry, discard) already settled. One query, so a list of any length costs one read. */
  resolvedIds(): Set<string> {
    this.host.ensureOpen();
    const rows = this.db.query("SELECT DISTINCT delivery_id FROM resolution_history WHERE project_id=?").all(this.projectId) as { delivery_id: string }[];
    return new Set(rows.map(row => row.delivery_id));
  }
  resolution(id: string): { action: JournalResolution; reason: string; observedRevision: number; actor: string } | undefined {
    const row = this.db.query("SELECT action,reason,observed_revision,actor FROM resolution_history WHERE project_id=? AND delivery_id=? ORDER BY id DESC LIMIT 1").get(this.projectId, id) as { action: JournalResolution; reason: string; observed_revision: number; actor: string } | null;
    return row ? { action: row.action, reason: row.reason, observedRevision: row.observed_revision, actor: row.actor } : undefined;
  }
}
