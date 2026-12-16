import { isDeepStrictEqual } from "node:util";
import { KINDS, type Envelope, type Kind } from "./envelope.ts";
import { HELD_DELIVERY_PAGE } from "./delivery-hints.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import type {
  JournalDeliveryState, ReviewInputHold, ReviewInputProvenance, ReviewInputState, ReviewInputEvidence,
  ReviewInputHealth, JournalHost,
} from "./delivery-journal-types.ts";
import {
  MAX_ROWS, MAX_REVIEW_INPUTS, REVIEW_INPUT_VERSION, fail, text, hashText, reviewInputHold,
  reviewInputDigest, integer, validateEnvelope,
} from "./delivery-journal-validation.ts";

/** Review input provenance and the candidate fence for pre-upgrade deliveries. */
export class JournalReview {
  constructor(private readonly host: JournalHost) {}
  private get db() { return this.host.db; }
  private get projectId() { return this.host.projectId; }

  legacyReviewCandidateIds = new Set<string>();
  legacyReviewCandidatesCaptured = false;
  legacyReviewCandidatesOverflow = false;
  legacyReviewCandidateFenceIds: string[] | undefined;
  legacyReviewCandidateCaptureRevision = -1;

  reviewInputRows(): ReviewInputHold[] {
    const rows = this.db.query("SELECT peer,session_hash,input_hash FROM review_input_sessions WHERE project_id=? ORDER BY peer,session_hash LIMIT ?")
      .all(this.projectId, MAX_REVIEW_INPUTS + 1) as Record<string, unknown>[];
    if (rows.length > MAX_REVIEW_INPUTS) fail(`too many review input provenance rows (limit ${MAX_REVIEW_INPUTS})`);
    return rows.map((row, index) => reviewInputHold({ peer: row.peer, sessionHash: row.session_hash, inputHash: row.input_hash }, `stored review input ${index}`));
  }
  reviewInputIncompletePeerRows(): string[] {
    const rows = this.db.query("SELECT peer FROM review_input_incomplete_peers WHERE project_id=? ORDER BY peer LIMIT ?")
      .all(this.projectId, MAX_REVIEW_INPUTS + 1) as { peer: unknown }[];
    if (rows.length > MAX_REVIEW_INPUTS) fail(`too many incomplete review input peers (limit ${MAX_REVIEW_INPUTS})`);
    return rows.map((row, index) => text(row.peer, `stored incomplete review input peer ${index}`, 256));
  }
  reviewInputIncompleteSessionRows(): Array<{ peer: string; sessionHash: string }> {
    const rows = this.db.query("SELECT peer,session_hash FROM review_input_incomplete_sessions WHERE project_id=? ORDER BY peer,session_hash LIMIT ?")
      .all(this.projectId, MAX_REVIEW_INPUTS + 1) as Record<string, unknown>[];
    if (rows.length > MAX_REVIEW_INPUTS) fail(`too many incomplete review input sessions (limit ${MAX_REVIEW_INPUTS})`);
    return rows.map((row, index) => ({ peer: text(row.peer, `stored incomplete review input session peer ${index}`, 256), sessionHash: hashText(row.session_hash, `stored incomplete review input session hash ${index}`) }));
  }
  readReviewInputProvenance(meta = this.host.readMeta()): ReviewInputProvenance {
    if (!meta) throw new Error("delivery journal metadata missing");
    const holds = this.reviewInputRows(), incompletePeers = this.reviewInputIncompletePeerRows(), incompleteSessions = this.reviewInputIncompleteSessionRows();
    if (holds.length + incompletePeers.length + incompleteSessions.length > MAX_REVIEW_INPUTS) fail(`too many review input provenance rows (limit ${MAX_REVIEW_INPUTS})`);
    const instanceId = text(String(meta.instance_id), "review input owner instance", 256), count = holds.length + incompletePeers.length + incompleteSessions.length;
    const version = Number(meta.review_input_version ?? 0), completeRaw = Number(meta.review_input_complete ?? 0), coverageRaw = Number(meta.review_input_coverage_complete ?? 0);
    if (version === 0 && completeRaw === 0 && coverageRaw === 0 && Number(meta.review_input_count ?? 0) === 0 && String(meta.review_input_digest ?? "") === "" && String(meta.review_input_instance_id ?? "") === "") {
      if (count) fail("legacy review input marker is missing for stored provenance rows");
      return { version: REVIEW_INPUT_VERSION, instanceId, complete: true, coverageComplete: false, count, digest: reviewInputDigest(instanceId, REVIEW_INPUT_VERSION, true, false, count, holds, incompletePeers, incompleteSessions), holds, incompletePeers, incompleteSessions };
    }
    if (version !== REVIEW_INPUT_VERSION || ![0, 1].includes(completeRaw)) fail("review input coverage metadata is invalid");
    if (![0, 1].includes(coverageRaw)) fail("review input coverage metadata is invalid");
    const storedInstance = text(String(meta.review_input_instance_id ?? ""), "review input coverage instance", 256);
    const storedCount = integer(Number(meta.review_input_count), "review input coverage count", 0, MAX_REVIEW_INPUTS);
    const storedDigest = hashText(meta.review_input_digest, "review input coverage digest");
    if (storedCount !== count || storedDigest !== reviewInputDigest(storedInstance, version, completeRaw === 1, coverageRaw === 1, storedCount, holds, incompletePeers, incompleteSessions)) fail("review input coverage integrity mismatch");
    const markerMatches = storedInstance === instanceId, complete = completeRaw === 1 && markerMatches, coverageComplete = coverageRaw === 1 && markerMatches;
    const digest = reviewInputDigest(instanceId, REVIEW_INPUT_VERSION, complete, coverageComplete, count, holds, incompletePeers, incompleteSessions);
    return { version: REVIEW_INPUT_VERSION, instanceId, complete, coverageComplete, count, digest, holds, incompletePeers, incompleteSessions };
  }
  /** Snapshot the pre-existing handed review rows once while legacy coverage is incomplete. */
  // ponytail: reopen/import recaptures conservatively; if measured restart timing makes guarded rows prolong coverage, persist a bounded IDs-only candidate fence in recovery snapshots, never envelope bodies or a metadata-version change.
  captureLegacyReviewCandidates(force = false, importedFenceIds?: readonly string[]): void {
    this.legacyReviewCandidateIds = new Set();
    this.legacyReviewCandidatesCaptured = true;
    this.legacyReviewCandidatesOverflow = false;
    const revision = Number(this.host.readMeta()?.revision ?? -1);
    this.legacyReviewCandidateCaptureRevision = revision;
    let provenance: ReviewInputProvenance;
    try {
      provenance = this.readReviewInputProvenance();
    } catch {
      // Corrupt provenance is not repaired by retrying a coverage read.
      this.legacyReviewCandidatesOverflow = true;
      return;
    }
    if (!provenance.complete) return;
    if (provenance.coverageComplete && !force) {
      this.legacyReviewCandidateFenceIds = undefined;
      return;
    }
    if (importedFenceIds !== undefined) {
      this.legacyReviewCandidateFenceIds = [...importedFenceIds];
    } else if (force || this.legacyReviewCandidateFenceIds === undefined) {
      try {
        const rows = this.db.query("SELECT id FROM deliveries WHERE project_id=? LIMIT ?").all(this.projectId, MAX_ROWS + 1) as { id: unknown }[];
        if (rows.length > MAX_ROWS) { this.legacyReviewCandidatesOverflow = true; return; }
        this.legacyReviewCandidateFenceIds = rows.map(row => text(row.id, "legacy delivery fence id", 256));
      } catch {
        // Without a frozen id fence, later reads cannot distinguish old rows from current writes.
        this.legacyReviewCandidatesOverflow = true;
        return;
      }
    }
    const candidateIds = new Set<string>();
    try {
      const fenceIds = this.legacyReviewCandidateFenceIds ?? [];
      for (let offset = 0; offset < fenceIds.length; offset += 256) {
        const batch = fenceIds.slice(offset, offset + 256);
        const rows = this.db.query(`WITH RECURSIVE roots(id) AS (
            SELECT d.id FROM json_each(?) fence
            JOIN deliveries d ON d.project_id=? AND d.id=fence.value
            WHERE (d.state IN ('dispatching','accepted','needs_review')
              OR (d.state='failed' AND EXISTS (SELECT 1 FROM deliveries c WHERE c.project_id=d.project_id AND c.previous_id=d.id)))
              AND EXISTS (SELECT 1 FROM json_each(d.originals) e
                WHERE (json_extract(e.value,'$.from')='hub' AND json_extract(e.value,'$.kind')='review')
                  OR (json_extract(e.value,'$.from') NOT IN ('hub','user') AND json_extract(e.value,'$.kind') IN ('chat','status')
                    AND json_type(e.value,'$.refs.reviewResponse')='text'))
          ), lineage(id) AS (
            SELECT id FROM roots
            UNION
            SELECT child.id FROM deliveries child JOIN lineage parent ON child.previous_id=parent.id
            WHERE child.project_id=? AND (child.state IN ('queued','dispatching','accepted','needs_review')
              OR (child.state='failed' AND EXISTS (SELECT 1 FROM deliveries c WHERE c.project_id=child.project_id AND c.previous_id=child.id)))
          )
          SELECT id FROM lineage LIMIT ?`).all(JSON.stringify(batch), this.projectId, this.projectId, MAX_REVIEW_INPUTS + 1) as { id: unknown }[];
        for (const row of rows) candidateIds.add(text(row.id, "legacy review delivery id", 256));
        if (candidateIds.size > MAX_REVIEW_INPUTS) { this.legacyReviewCandidatesOverflow = true; return; }
      }
    } catch {
      // Keep the frozen epoch fence and retry only after the journal advances.
      this.legacyReviewCandidatesOverflow = true;
      return;
    }
    this.legacyReviewCandidateIds = candidateIds;
    this.legacyReviewCandidateFenceIds = undefined;
  }
  /** Check only captured pre-upgrade rows; current guarded deliveries carry their own provenance. */
  private hasUnsettledReviewInput(): boolean {
    if (!this.legacyReviewCandidatesCaptured) this.captureLegacyReviewCandidates();
    if (this.legacyReviewCandidatesOverflow && Number(this.host.readMeta()?.revision ?? -1) !== this.legacyReviewCandidateCaptureRevision) this.captureLegacyReviewCandidates();
    if (this.legacyReviewCandidatesOverflow) return true;
    const ids = [...this.legacyReviewCandidateIds];
    for (let offset = 0; offset < ids.length; offset += 256) {
      const batch = ids.slice(offset, offset + 256);
      try {
        const rows = this.db.query(`SELECT d.state FROM json_each(?) candidate
          LEFT JOIN deliveries d ON d.project_id=? AND d.id=candidate.value`).all(JSON.stringify(batch), this.projectId) as { state: string | null }[];
        if (rows.length !== batch.length || rows.some(row => !row.state || !["completed", "failed", "discarded"].includes(row.state))) return true;
      } catch { return true; }
    }
    return false;
  }
  private markReviewInputCoverageIncomplete(prior: ReviewInputProvenance): void {
    if (prior.coverageComplete) this.captureLegacyReviewCandidates(true);
    this.host.transaction(() => {
      this.host.bump();
      this.host.writeReviewInputProvenance(prior.complete, false);
      this.host.harden();
    });
  }
  /** Complete legacy coverage after every handed review delivery is settled; then NULL means clean by absence. */
  refreshReviewInputCoverage(inTransaction = false): void {
    let prior: ReviewInputProvenance;
    try { prior = this.readReviewInputProvenance(); }
    catch { return; } // Corrupt provenance stays held without blocking unrelated journal work.
    if (!prior.complete) return;
    const unsettled = !prior.coverageComplete && this.hasUnsettledReviewInput();
    const cleanRows = prior.coverageComplete ? Number((this.db.query("SELECT COUNT(*) AS n FROM review_input_sessions WHERE project_id=? AND input_hash IS NULL").get(this.projectId) as { n: number }).n) : 0;
    if (unsettled) return;
    if (!prior.coverageComplete || cleanRows > 0) {
      const update = () => {
        this.host.bump();
        if (!prior.coverageComplete) this.db.query("UPDATE delivery_meta SET review_input_coverage_complete=1 WHERE project_id=?").run(this.projectId);
        if (!prior.coverageComplete || cleanRows > 0) this.db.query("DELETE FROM review_input_sessions WHERE project_id=? AND input_hash IS NULL").run(this.projectId);
        this.host.writeReviewInputProvenance(prior.complete, true);
        this.host.harden();
      };
      if (inTransaction) update(); else this.host.transaction(update);
    }
  }
  /** Persist the scoped unknown marker before changing this session's held/clear receipt. */
  private writePendingReviewInputSession(peer: string, sessionHash: string, complete: boolean, coverageComplete: boolean, clearIncompletePeer = false): void {
    this.host.transaction(() => {
      this.host.bump();
      this.db.query("INSERT OR IGNORE INTO review_input_incomplete_sessions(project_id,peer,session_hash) VALUES(?,?,?)")
        .run(this.projectId, peer, sessionHash);
      if (clearIncompletePeer) this.db.query("DELETE FROM review_input_incomplete_peers WHERE project_id=? AND peer=?").run(this.projectId, peer);
      this.host.writeReviewInputProvenance(complete, coverageComplete);
      this.host.harden();
    });
  }

  holdReviewInput(value: unknown): void {
    this.host.ensureOpen();
    const hold = reviewInputHold(value, "review input hold");
    if (hold.inputHash === null) fail("review input hold requires a positive input hash");
    const prior = this.readReviewInputProvenance();
    if (!prior.complete) fail("review input provenance is incomplete");
    const existing = prior.holds.find(row => row.peer === hold.peer && row.sessionHash === hold.sessionHash);
    const pending = prior.incompleteSessions.some(row => row.peer === hold.peer && row.sessionHash === hold.sessionHash);
    if (existing?.inputHash === hold.inputHash) return;
    if (!existing && !pending && prior.count >= MAX_REVIEW_INPUTS) {
      this.markReviewInputCoverageIncomplete(prior);
      fail(`too many review input provenance rows (limit ${MAX_REVIEW_INPUTS})`);
    }
    try {
      this.writePendingReviewInputSession(hold.peer, hold.sessionHash, prior.complete, prior.coverageComplete);
    } catch (error) {
      try { this.host.markReviewInputIncomplete(hold.peer, hold.sessionHash); } catch { /* a failed marker write still prevents the host handout */ }
      throw error;
    }
    this.host.transaction(() => {
      this.host.bump();
      this.db.query("INSERT INTO review_input_sessions(project_id,peer,session_hash,input_hash) VALUES(?,?,?,?) ON CONFLICT(project_id,peer,session_hash) DO UPDATE SET input_hash=excluded.input_hash")
        .run(this.projectId, hold.peer, hold.sessionHash, hold.inputHash);
      this.db.query("DELETE FROM review_input_incomplete_sessions WHERE project_id=? AND peer=? AND session_hash=?")
        .run(this.projectId, hold.peer, hold.sessionHash);
      this.host.writeReviewInputProvenance(prior.complete, prior.coverageComplete);
      this.host.harden();
    });
  }
  reviewInputState(peerValue: string, sessionHashValue?: string): ReviewInputState {
    try {
      const peer = text(peerValue, "review input peer", 256);
      const sessionHash = sessionHashValue === undefined ? undefined : hashText(sessionHashValue, "review input session hash");
      const provenance = this.readReviewInputProvenance();
      if (!provenance.complete || provenance.incompletePeers.includes(peer)) return { state: "unknown" };
      const peerRows = provenance.holds.filter(row => row.peer === peer);
      const incompleteSessions = provenance.incompleteSessions.filter(row => row.peer === peer);
      if (sessionHash === undefined) return peerRows.length || incompleteSessions.length || !provenance.coverageComplete ? { state: "unknown" } : { state: "clean" };
      const row = peerRows.find(value => value.sessionHash === sessionHash);
      if (row?.inputHash !== null && row?.inputHash !== undefined) return { state: "held", inputHash: row.inputHash };
      if (incompleteSessions.some(value => value.sessionHash === sessionHash)) return { state: "unknown" };
      if (row?.inputHash === null) return { state: "clean" };
      if (!provenance.coverageComplete) return { state: "unknown" };
      if (!row) return { state: "clean" };
      return { state: "unknown" };
    } catch { return { state: "unknown" }; }
  }
  /** Cause projection for host admission; preserves reviewInputState's stable public shape. */
  reviewInputEvidence(peerValue: string, sessionHashValue?: string): ReviewInputEvidence {
    this.host.ensureOpen();
    try {
      this.refreshReviewInputCoverage();
      const peer = text(peerValue, "review input peer", 256), sessionHash = sessionHashValue === undefined ? undefined : hashText(sessionHashValue, "review input session hash");
      const provenance = this.readReviewInputProvenance();
      if (!provenance.complete) return { provenance: "corrupt", coverageComplete: false, incompletePeer: false, incompleteSession: false, sessionState: "unknown", retainedSessionHold: false, retainedPeerSessionHold: false };
      const sessionState = this.host.reviewInputState(peer, sessionHash).state;
      return {
        provenance: "available",
        coverageComplete: provenance.coverageComplete,
        incompletePeer: provenance.incompletePeers.includes(peer),
        incompleteSession: sessionHash !== undefined && provenance.incompleteSessions.some(row => row.peer === peer && row.sessionHash === sessionHash),
        sessionState,
        retainedSessionHold: sessionHash !== undefined && provenance.holds.some(row => row.peer === peer && row.sessionHash === sessionHash && row.inputHash !== null),
        retainedPeerSessionHold: provenance.holds.some(row => row.peer === peer && row.inputHash !== null) || provenance.incompleteSessions.some(row => row.peer === peer),
      };
    } catch {
      return { provenance: "corrupt", coverageComplete: false, incompletePeer: false, incompleteSession: false, sessionState: "unknown", retainedSessionHold: false, retainedPeerSessionHold: false };
    }
  }
  /** Public-safe journal health; positive held receipts are normal, expected state. */
  reviewInputHealth(): ReviewInputHealth {
    this.host.ensureOpen();
    try {
      this.refreshReviewInputCoverage();
      const provenance = this.readReviewInputProvenance();
      if (!provenance.complete) return { state: "corrupt", cause: "provenance_incomplete", nextStep: "Keep affected peers held and inspect or repair only review-input provenance, preserving delivery and task state." };
      if (provenance.incompletePeers.length || provenance.incompleteSessions.length) return { state: "incomplete", cause: "incomplete_markers", nextStep: "Verify the peer's next ordinary input or confirmed session change to clear its incomplete marker." };
      if (!provenance.coverageComplete) return { state: "incomplete", cause: "legacy_coverage", nextStep: "Allow existing review-marked deliveries to settle; coverage clears when the journal confirms none remain." };
      return { state: "healthy", cause: null, nextStep: "No action required." };
    } catch {
      return { state: "corrupt", cause: "provenance_corrupt", nextStep: "Keep affected peers held and inspect or repair only review-input provenance, preserving delivery and task state." };
    }
  }
  /** Compatibility reader: only positive held hashes are returned; clean and unknown stay absent. */
  readReviewInput(peerValue: string, sessionHashValue: string): string | undefined {
    const state = this.host.reviewInputState(peerValue, sessionHashValue);
    return state.state === "held" ? state.inputHash : undefined;
  }
  clearReviewInput(peerValue: string, sessionHashValue: string): void {
    this.host.ensureOpen();
    const peer = text(peerValue, "review input peer", 256), sessionHash = hashText(sessionHashValue, "review input session hash");
    const prior = this.readReviewInputProvenance(), existing = prior.holds.find(row => row.peer === peer && row.sessionHash === sessionHash);
    if (!prior.complete) fail("review input provenance is incomplete");
    const pending = prior.incompleteSessions.some(row => row.peer === peer && row.sessionHash === sessionHash);
    const incompletePeer = prior.incompletePeers.includes(peer);
    const legacyConfirmation = !prior.coverageComplete && !existing && !pending;
    if ((!existing || existing.inputHash === null) && !pending && !legacyConfirmation && !incompletePeer) return;
    if (!existing && !pending && !incompletePeer && prior.count >= MAX_REVIEW_INPUTS) {
      this.markReviewInputCoverageIncomplete(prior);
      fail(`too many review input provenance rows (limit ${MAX_REVIEW_INPUTS})`);
    }
    this.writePendingReviewInputSession(peer, sessionHash, prior.complete, prior.coverageComplete, true);
    this.host.transaction(() => {
      this.host.bump();
      this.db.query("INSERT INTO review_input_sessions(project_id,peer,session_hash,input_hash) VALUES(?,?,?,NULL) ON CONFLICT(project_id,peer,session_hash) DO UPDATE SET input_hash=NULL")
        .run(this.projectId, peer, sessionHash);
      this.db.query("DELETE FROM review_input_incomplete_sessions WHERE project_id=? AND peer=? AND session_hash=?")
        .run(this.projectId, peer, sessionHash);
      this.db.query("DELETE FROM review_input_incomplete_peers WHERE project_id=? AND peer=?")
        .run(this.projectId, peer);
      this.host.writeReviewInputProvenance(prior.complete, prior.coverageComplete);
      this.host.harden();
    });
    this.refreshReviewInputCoverage();
  }
  /** A verified ordinary input or confirmed SID change clears only this peer-level incomplete marker. */
  clearReviewInputIncomplete(peerValue: string): void {
    this.host.ensureOpen();
    const peer = text(peerValue, "incomplete review input peer", 256), prior = this.readReviewInputProvenance();
    if (!prior.complete) fail("review input provenance is incomplete");
    if (!prior.incompletePeers.includes(peer)) return;
    this.host.transaction(() => {
      const current = this.readReviewInputProvenance();
      if (!current.incompletePeers.includes(peer)) return;
      this.host.bump();
      this.db.query("DELETE FROM review_input_incomplete_peers WHERE project_id=? AND peer=?").run(this.projectId, peer);
      this.host.writeReviewInputProvenance(current.complete, current.coverageComplete);
      this.host.harden();
    });
  }
  /** Forget one closed ephemeral observer receipt only if its exact positive/clear hash still matches. */
  forgetClosedObserverInput(peerValue: string, sessionHashValue: string, expectedInputHash: string | null): boolean {
    this.host.ensureOpen();
    try {
      const peer = text(peerValue, "review input peer", 256), sessionHash = hashText(sessionHashValue, "review input session hash");
      if (expectedInputHash !== null) hashText(expectedInputHash, "expected review input hash");
      const prior = this.readReviewInputProvenance();
      if (!prior.complete || prior.incompletePeers.includes(peer) || prior.incompleteSessions.some(row => row.peer === peer && row.sessionHash === sessionHash)) return false;
      if (!prior.holds.some(row => row.peer === peer && row.sessionHash === sessionHash && row.inputHash === expectedInputHash)) return false;
      return this.host.transaction(() => {
        const current = this.readReviewInputProvenance();
        if (!current.complete || current.incompletePeers.includes(peer) || current.incompleteSessions.some(row => row.peer === peer && row.sessionHash === sessionHash)
          || !current.holds.some(row => row.peer === peer && row.sessionHash === sessionHash && row.inputHash === expectedInputHash)) return false;
        this.host.bump();
        this.db.query("DELETE FROM review_input_sessions WHERE project_id=? AND peer=? AND session_hash=? AND input_hash IS ?")
          .run(this.projectId, peer, sessionHash, expectedInputHash);
        if (Number((this.db.query("SELECT changes() AS n").get() as { n: number }).n) !== 1) throw new Error("review input receipt changed during closed-session cleanup");
        this.host.writeReviewInputProvenance(current.complete, current.coverageComplete);
        this.host.harden();
        return true;
      });
    } catch { return false; }
  }
  markReviewInputIncomplete(peerValue: string, sessionHashValue?: string): void {
    this.host.ensureOpen();
    const peer = text(peerValue, "incomplete review input peer", 256);
    const prior = this.readReviewInputProvenance();
    if (!prior.complete) fail("review input provenance is incomplete");
    const sessionHash = sessionHashValue === undefined ? undefined : hashText(sessionHashValue, "incomplete review input session hash");
    if (sessionHash !== undefined && prior.incompleteSessions.some(row => row.peer === peer && row.sessionHash === sessionHash)) return;
    if (sessionHash === undefined && prior.incompletePeers.includes(peer)) return;
    if (prior.count >= MAX_REVIEW_INPUTS) {
      this.markReviewInputCoverageIncomplete(prior);
      fail(`too many review input provenance rows (limit ${MAX_REVIEW_INPUTS})`);
    }
    this.host.transaction(() => {
      this.host.bump();
      if (sessionHash === undefined) this.db.query("INSERT OR IGNORE INTO review_input_incomplete_peers(project_id,peer) VALUES(?,?)").run(this.projectId, peer);
      else this.db.query("INSERT OR IGNORE INTO review_input_incomplete_sessions(project_id,peer,session_hash) VALUES(?,?,?)").run(this.projectId, peer, sessionHash);
      this.host.writeReviewInputProvenance(prior.complete, prior.coverageComplete);
      this.host.harden();
    });
  }
  hasReviewInputState(): boolean {
    this.host.ensureOpen();
    try {
      this.refreshReviewInputCoverage();
      const provenance = this.readReviewInputProvenance();
      return !provenance.complete || !provenance.coverageComplete || provenance.holds.some(row => row.inputHash !== null) || provenance.incompletePeers.length > 0 || provenance.incompleteSessions.length > 0;
    } catch { return true; }
  }
  /** Explicit package recovery reads durable publication evidence, not the bounded in-memory reply cache. */
  reviewEnvelopeState(id: string, expected?: Envelope): JournalDeliveryState | undefined {
    this.host.ensureOpen();
    const published = this.db.query(`SELECT d.state AS state, e.value AS envelope FROM deliveries d, json_each(d.originals) e
      WHERE d.project_id=? AND json_extract(e.value,'$.id')=? AND json_extract(e.value,'$.from')='hub'
      AND json_extract(e.value,'$.kind')='review' AND json_extract(e.value,'$.refs.reviewPackage') GLOB 'review-*'
      ORDER BY d.updated_at DESC, d.revision DESC LIMIT 1`).get(this.projectId, id) as { state: JournalDeliveryState; envelope: string } | null;
    // A queued/deferred publication can precede its first physical delivery row.
    const saved = published ?? this.db.query(`SELECT e.value AS envelope FROM delivery_meta m, json_tree(m.bus_snapshot) e
      WHERE m.project_id=? AND e.type='object' AND json_extract(e.value,'$.id')=?
      AND json_extract(e.value,'$.from')='hub' AND json_extract(e.value,'$.kind')='review'
      AND json_extract(e.value,'$.refs.reviewPackage') GLOB 'review-*' LIMIT 1`).get(this.projectId, id) as { envelope: string } | null;
    if (saved && expected && !isDeepStrictEqual(validateEnvelope(JSON.parse(saved.envelope), "saved review package"), validateEnvelope(expected, "review package")))
      throw new Error("saved review envelope differs from its publication evidence; inspect the package and queue before retrying");
    return published?.state ?? (saved ? "queued" : undefined);
  }
  reviewEnvelopePublished(id: string, expected?: Envelope): boolean {
    return this.host.reviewEnvelopeState(id, expected) !== undefined;
  }
  /** Pending review recipients remain quote-bearing even when the task's current roles have moved. */
  hasUnsettledReviewScope(peer: string, task?: number): boolean {
    this.host.ensureOpen();
    const taskId = task === undefined ? null : String(task);
    return !!this.db.query(`SELECT 1 FROM deliveries d, json_each(d.originals) e
        WHERE d.project_id=?1 AND d.peer=?2 AND d.state IN ('queued','dispatching','accepted','needs_review')
          AND json_extract(e.value,'$.from')='hub' AND json_extract(e.value,'$.kind')='review'
          AND json_type(e.value,'$.refs.reviewPackage')='text' AND (?3 IS NULL OR json_extract(e.value,'$.refs.task')=?3)
      UNION ALL SELECT 1 FROM delivery_meta m, json_each(m.bus_snapshot,'$.queues') q, json_each(q.value) e
        WHERE m.project_id=?1 AND q.key=?2 AND json_extract(e.value,'$.from')='hub' AND json_extract(e.value,'$.kind')='review'
          AND json_type(e.value,'$.refs.reviewPackage')='text' AND (?3 IS NULL OR json_extract(e.value,'$.refs.task')=?3)
      UNION ALL SELECT 1 FROM delivery_meta m, json_each(m.bus_snapshot,'$.deferredHub') e, json_each(e.value,'$.to') recipient
        WHERE m.project_id=?1 AND recipient.value=?2 AND json_extract(e.value,'$.from')='hub' AND json_extract(e.value,'$.kind')='review'
          AND json_type(e.value,'$.refs.reviewPackage')='text' AND (?3 IS NULL OR json_extract(e.value,'$.refs.task')=?3)
      LIMIT 1`).get(this.projectId, peer, taskId);
  }
  /** Observer-only bridge for read-only held inspection; no refresh or delivery receipt. */
  hasHeldReviewScope(peer: string, includeAccepted: boolean, byteBudget: number): boolean {
    this.host.ensureOpen();
    const states = includeAccepted ? "('needs_review','accepted')" : "('needs_review')";
    const revision = this.host.revision();
    const window = this.db.query(`SELECT length(CAST(originals AS BLOB)) AS bytes FROM deliveries WHERE project_id=? AND peer=? AND state IN ${states} ORDER BY created_at,id LIMIT ?`).all(this.projectId, peer, HELD_DELIVERY_PAGE + 1) as { bytes: number }[];
    // No durable view receipt exists. A bounded-away row may have been read before
    // the window shifted, so overflow is unknown/excluded, never proof of absence.
    let remaining = byteBudget;
    if (window.length > HELD_DELIVERY_PAGE || window.some(row => { if (row.bytes > remaining) return true; remaining -= row.bytes; return false; })) return true;
    const metadata = this.db.query(`WITH candidates AS MATERIALIZED (SELECT originals FROM deliveries WHERE project_id=? AND peer=? AND state IN ${states} ORDER BY created_at,id LIMIT ?) SELECT CASE WHEN json_type(d.originals)='array' AND length(CAST(d.originals AS BLOB)) <= ? THEN 1 ELSE 0 END AS readable,e.key AS envelope_key,json_extract(e.value,'$.from') AS sender,json_extract(e.value,'$.kind') AS kind,json_extract(e.value,'$.refs.reviewPackage') AS review_package,json_extract(e.value,'$.refs.reviewResponse') AS review_response FROM candidates d LEFT JOIN json_each(CASE WHEN json_type(d.originals)='array' AND length(CAST(d.originals AS BLOB)) <= ? THEN d.originals ELSE '[]' END) e`).all(this.projectId, peer, HELD_DELIVERY_PAGE, byteBudget, byteBudget) as { readable: number; envelope_key: unknown; sender: unknown; kind: unknown; review_package: unknown; review_response: unknown }[];
    const excluded = metadata.some(row => {
      if (row.readable !== 1) return true;
      if (row.envelope_key === null) return false; // A readable empty original list carries no review input.
      if (typeof row.sender !== "string" || !KINDS.includes(row.kind as Kind)) return true;
      return isReviewObserverExcluded({ from: row.sender, kind: row.kind as Kind, refs: {
        ...(typeof row.review_package === "string" ? { reviewPackage: row.review_package } : {}),
        ...(typeof row.review_response === "string" ? { reviewResponse: row.review_response } : {}),
      } });
    });
    return excluded || this.host.revision() !== revision;
  }
}
