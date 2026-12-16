// The application ledger and delivery attempts of `RoomStore` (#1830 S7d), moved here from store.ts without behaviour changes.
import type { ApplicationRow, ApplicationState, OutgoingRow, RoomInboxEntry, RoomIncomingApplication, RoomOutgoing, RoomState, RoomStoreHost, RoomStoreState } from "./store-types.ts";
import type { RoomChatEnvelope, RoomMessage, RoomReceiptReason } from "./application.ts";
import { APPLICATION_HISTORY_CAP, PERMANENT_OUTGOING_REFUSALS, ROOM_APPLICATION_RETENTION, ROOM_STORE_LIMITS, RoomApplicationLimitError, assertCurrent, boundedId, copy, digest, fail, incomingMetadata, isSettledApplication, isTerminal, outgoing, validDigest, validOutcome, validUuid } from "./store-types.ts";
import { Database } from "bun:sqlite";
import { MAX_HOP } from "../hub/envelope.ts";
import { decodeFrame, roomMembers } from "./wire.ts";
import { decodeRoomMessage, encodeRoomMessage } from "./application.ts";

/** The application ledger and delivery attempts of `RoomStore`; shared fields live on `RoomStoreState`, everything else on `RoomStoreHost`. */
export class StoreApplication {
  constructor(private readonly state: RoomStoreState, private readonly host: RoomStoreHost) {}

  /** Compatibility no-op for retryable rows; only original TTL expiry creates needs_review. */
  quarantineOutgoing(name: string, deliveryId: string): RoomOutgoing | undefined {
    const state = this.host.get(name); if (!state) return undefined;
    if (!boundedId(deliveryId)) fail("invalid");
    return this.host.transaction(now => {
      const row = this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(state.current.room, deliveryId);
      if (!row) return undefined;
      if (row.state !== "dispatching" && row.state !== "accepted") return outgoing(row);
      if (now < row.expires_at) return outgoing(row);
      this.state.db.query("UPDATE application_outbox SET state='needs_review' WHERE room=? AND delivery_id=?").run(row.room, row.delivery_id);
      return outgoing({ ...row, state: "needs_review" });
    });
  }
  quarantineOutgoingPermanent(name: string, deliveryId: string, reason: (typeof PERMANENT_OUTGOING_REFUSALS)[number] = "boundary_refused", current?: () => boolean): RoomOutgoing | undefined {
    assertCurrent(current);
    const state = this.host.get(name); if (!state) return undefined;
    if (!boundedId(deliveryId) || !PERMANENT_OUTGOING_REFUSALS.includes(reason)) fail("invalid");
    return this.host.transaction(() => {
      assertCurrent(current);
      const row = this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(state.current.room, deliveryId);
      if (!row) return undefined;
      if (row.state !== "dispatching" && row.state !== "accepted") return outgoing(row);
      this.state.db.query("UPDATE application_outbox SET state='needs_review',reason=? WHERE room=? AND delivery_id=?").run(reason, row.room, row.delivery_id);
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT digest FROM application_attempts WHERE room=? AND delivery_id=?)").run(row.room, row.room, row.delivery_id);
      return outgoing({ ...row, state: "needs_review", reason });
    });
  }
  dueApplicationRetries(name: string): RoomOutgoing[] {
    const state = this.host.applicationRoom(name);
    return this.host.transaction(now => {
      const rows = this.state.db.query<OutgoingRow, [string, number, number]>("SELECT * FROM application_outbox WHERE room=? AND state IN ('dispatching','accepted') AND disposition IS NULL AND ack_deadline<=? AND expires_at>? ORDER BY created_at,rowid")
        .all(state.current.room, now, now);
      for (const row of rows) {
        const next = Math.min(now + row.ack_timeout, row.expires_at);
        this.state.db.query("UPDATE application_outbox SET ack_deadline=? WHERE room=? AND delivery_id=?").run(next, row.room, row.delivery_id);
      }
      return rows.map(row => outgoing({ ...row, ack_deadline: Math.min(now + row.ack_timeout, row.expires_at) }));
    });
  }
  markApplicationStored(name: string, digestValue: string, seq: string): RoomOutgoing | undefined {
    const state = this.host.applicationRoom(name);
    return this.host.transaction(now => {
      const attempt = this.state.db.query<{ delivery_id: string }, [string, string]>("SELECT delivery_id FROM application_attempts WHERE room=? AND digest=?").get(state.current.room, digestValue);
      const row = attempt ? this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(state.current.room, attempt.delivery_id) : undefined;
      const sealed = this.state.db.query<{ wire: Uint8Array }, [string]>("SELECT wire FROM outbox WHERE digest=?").get(digestValue);
      if (!row || !sealed || decodeFrame(sealed.wire).seq !== seq) return undefined;
      if (row.state !== "dispatching" && row.state !== "accepted") return outgoing(row);
      if (!Number.isSafeInteger(row.ack_deadline)) fail("corrupt");
      if (now >= row.expires_at) {
        this.state.db.query("UPDATE application_outbox SET state='needs_review' WHERE room=? AND delivery_id=?").run(row.room, row.delivery_id);
        return outgoing({ ...row, state: "needs_review" });
      }
      if (row.state === "accepted") return outgoing(row);
      this.state.db.query("UPDATE application_outbox SET state='accepted' WHERE room=? AND delivery_id=?").run(row.room, row.delivery_id);
      this.state.db.query("UPDATE outbox SET state='accepted' WHERE digest=?").run(digestValue);
      return outgoing({ ...row, state: "accepted" });
    });
  }
  applicationRoom(name: string, current?: () => boolean): RoomState {
    assertCurrent(current);
    const state = this.host.get(name), own = this.state.identity.public;
    const member = state && roomMembers(state.current).find(row => row.fingerprint === own.fingerprint);
    if (!state || state.left || !member || member.signingKey !== own.signingKey || member.agreementKey !== own.agreementKey) fail("untrusted");
    return state;
  }
  applyApplicationReceipt(name: string, receiptFrameDigest: string, current?: () => boolean): RoomOutgoing | undefined {
    const state = this.host.applicationRoom(name, current);
    if (!validDigest(receiptFrameDigest)) fail("invalid");
    return this.host.transaction(now => {
      this.host.applicationRoom(name, current);
      const entry = this.state.db.query<RoomInboxEntry, [string, string]>("SELECT sender,seq,digest,plaintext,gap FROM inbox WHERE room=? AND digest=? AND plaintext IS NOT NULL").get(state.current.room, receiptFrameDigest);
      if (!entry) return undefined;
      let message: RoomMessage; try { message = decodeRoomMessage(entry.plaintext); } catch { fail("invalid"); }
      if (message.type !== "receipt") return undefined;
      const attempt = this.state.db.query<{ delivery_id: string }, [string, string]>("SELECT delivery_id FROM application_attempts WHERE room=? AND digest=?").get(state.current.room, message.frame);
      const row = attempt ? this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(state.current.room, attempt.delivery_id) : undefined;
      if (!row || row.application !== message.application || row.peer !== message.peer || row.recipient !== entry.sender
        || !roomMembers(state.current).some(member => member.fingerprint === entry.sender) || !validOutcome(message.outcome, message.reason, row.peer)) return undefined;
      if (isTerminal(row.state) || row.state === "needs_review" && row.late_outcome !== null) return outgoing(row);
      const expired = now >= row.expires_at;
      if (row.state === "needs_review" || expired) {
        const settledLate = row.disposition === null && row.reason === null;
        this.state.db.query("UPDATE application_outbox SET state=CASE WHEN ? THEN ? ELSE state END,reason=CASE WHEN ? THEN ? ELSE reason END,late_outcome=?,late_reason=?,receipt_digest=? WHERE room=? AND delivery_id=?")
          .run(settledLate, message.outcome, settledLate, message.reason, message.outcome, message.reason, receiptFrameDigest, row.room, row.delivery_id);
        this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT digest FROM application_attempts WHERE room=? AND delivery_id=?)").run(row.room, row.room, row.delivery_id);
        this.pruneOutgoingHistory(state.current.room);
        return outgoing({ ...row, state: settledLate ? message.outcome : row.state, reason: settledLate ? message.reason : row.reason, late_outcome: message.outcome, late_reason: message.reason, receipt_digest: receiptFrameDigest });
      }
      this.state.db.query("UPDATE application_outbox SET state=?,reason=?,receipt_digest=? WHERE room=? AND delivery_id=?").run(message.outcome, message.reason, receiptFrameDigest, row.room, row.delivery_id);
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT digest FROM application_attempts WHERE room=? AND delivery_id=?)").run(row.room, row.room, row.delivery_id);
      this.pruneOutgoingHistory(state.current.room);
      return outgoing({ ...row, state: message.outcome, reason: message.reason, receipt_digest: receiptFrameDigest });
    });
  }
  pruneOutgoingHistory(room: string): void {
    this.state.db.query("DELETE FROM application_outbox WHERE room=? AND (state IN ('completed','failed_safe') OR disposition IS NOT NULL) AND rowid NOT IN (SELECT rowid FROM application_outbox WHERE room=? AND (state IN ('completed','failed_safe') OR disposition IS NOT NULL) ORDER BY rowid DESC LIMIT ?)")
      .run(room, room, APPLICATION_HISTORY_CAP);
    this.state.db.query("DELETE FROM application_attempts WHERE room=? AND delivery_id NOT IN (SELECT delivery_id FROM application_outbox WHERE room=?)").run(room, room);
  }
  /** Local disposition follows a successful person Bus resolution; it is never remote completion proof. */
  disposeApplication(name: string, deliveryId: string, action: "completed" | "retry" | "discard", authoritative: true, current: () => boolean): RoomOutgoing | undefined {
    assertCurrent(current);
    const state = this.host.get(name); if (!state) return undefined;
    if (authoritative !== true) fail("untrusted");
    if (!boundedId(deliveryId) || !["completed", "retry", "discard"].includes(action)) fail("invalid");
    return this.host.transaction(() => {
      assertCurrent(current);
      const row = this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(state.current.room, deliveryId);
      if (!row || !["dispatching", "accepted", "needs_review", "completed", "failed_safe"].includes(row.state)) return undefined;
      if (row.disposition !== null) { if (row.disposition !== action) fail("state_changed"); return outgoing(row); }
      const nextState = row.state === "dispatching" || row.state === "accepted" ? "needs_review" : row.state;
      this.state.db.query("UPDATE application_outbox SET state=?,disposition=? WHERE room=? AND delivery_id=?").run(nextState, action, row.room, row.delivery_id);
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT digest FROM application_attempts WHERE room=? AND delivery_id=?)").run(row.room, row.room, row.delivery_id);
      this.pruneOutgoingHistory(state.current.room);
      return outgoing({ ...row, state: nextState, disposition: action });
    });
  }
  expireApplications(name: string): RoomOutgoing[] {
    const state = this.host.applicationRoom(name);
    return this.host.transaction(now => {
      const rows = this.state.db.query<OutgoingRow, [string, number]>("SELECT * FROM application_outbox WHERE room=? AND state IN ('dispatching','accepted') AND expires_at<=? ORDER BY rowid").all(state.current.room, now);
      for (const row of rows) {
        this.state.db.query("UPDATE application_outbox SET state='needs_review' WHERE room=? AND delivery_id=?").run(row.room, row.delivery_id);
      }
      return rows.map(row => outgoing({ ...row, state: "needs_review" }));
    });
  }
  applicationFor(room: string, digestValue: string): ApplicationRow | undefined {
    return this.state.db.query<ApplicationRow, [string, string]>("SELECT a.* FROM applications a JOIN application_frames f ON f.room=a.room AND f.sender=a.sender AND f.application=a.application WHERE f.room=? AND f.digest=?").get(room, digestValue) ?? undefined;
  }
  personIdentityRetained(row: Pick<ApplicationRow, "room" | "sender" | "application">, now = this.host.now()): boolean {
    return !!this.state.db.query("SELECT 1 FROM person_inbox WHERE room=? AND sender=? AND application=?").get(row.room, row.sender, row.application)
      || !!this.state.db.query("SELECT 1 FROM receipt_outbox r JOIN application_frames f ON f.room=r.room AND f.digest=r.inbound_digest WHERE f.room=? AND f.sender=? AND f.application=? AND r.state='dispatching' AND r.expires_at>?").get(row.room, row.sender, row.application, now);
  }
  deleteSettledApplication(row: ApplicationRow, now = this.host.now()): void {
    if (this.state.db.query("SELECT 1 FROM person_inbox WHERE room=? AND sender=? AND application=? AND state='unread'").get(row.room, row.sender, row.application)
      || this.state.db.query("SELECT 1 FROM receipt_outbox r JOIN application_frames f ON f.room=r.room AND f.digest=r.inbound_digest WHERE f.room=? AND f.sender=? AND f.application=? AND r.state='dispatching' AND r.expires_at>?").get(row.room, row.sender, row.application, now)) return;
    this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT r.receipt_digest FROM receipt_outbox r JOIN application_frames f ON f.room=r.room AND f.digest=r.inbound_digest WHERE f.room=? AND f.sender=? AND f.application=?)")
      .run(row.room, row.room, row.sender, row.application);
    this.state.db.query("DELETE FROM receipt_outbox WHERE room=? AND inbound_digest IN (SELECT digest FROM application_frames WHERE room=? AND sender=? AND application=?)")
      .run(row.room, row.room, row.sender, row.application);
    this.state.db.query("DELETE FROM person_inbox WHERE room=? AND sender=? AND application=?").run(row.room, row.sender, row.application);
    this.state.db.query("DELETE FROM inbox WHERE room=? AND plaintext IS NULL AND digest IN (SELECT digest FROM application_frames WHERE room=? AND sender=? AND application=?)")
      .run(row.room, row.room, row.sender, row.application);
    this.state.db.query("DELETE FROM application_frames WHERE room=? AND sender=? AND application=?").run(row.room, row.sender, row.application);
    this.state.db.query("DELETE FROM applications WHERE room=? AND sender=? AND application=?").run(row.room, row.sender, row.application);
  }
  applicationCapacity(room: string, now: number, freshIdentity: boolean, retained?: Pick<ApplicationRow, "sender" | "application">): void {
    this.host.prunePersonInbox(now);
    // Person stubs have their own disposition/expiry horizon. Only the cap walk
    // below may evict a settled stub early; unread identities are never candidates.
    const expired = this.state.db.query<ApplicationRow, [string, number, string, string, number]>("SELECT * FROM applications WHERE room=? AND state IN ('completed','failed_safe','disposed') AND settled_at<=? AND NOT (sender=? AND application=?) AND NOT EXISTS (SELECT 1 FROM person_inbox p WHERE p.room=applications.room AND p.sender=applications.sender AND p.application=applications.application) AND NOT EXISTS (SELECT 1 FROM receipt_outbox r JOIN application_frames f ON f.room=r.room AND f.digest=r.inbound_digest WHERE f.room=applications.room AND f.sender=applications.sender AND f.application=applications.application AND r.state='dispatching' AND r.expires_at>?)").all(room, now - ROOM_APPLICATION_RETENTION.settledMs, retained?.sender ?? "", retained?.application ?? "", now);
    for (const row of expired) this.deleteSettledApplication(row, now);
    for (;;) {
      const identities = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM applications WHERE room=?").get(room)?.n ?? 0;
      const aliases = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM application_frames WHERE room=?").get(room)?.n ?? 0;
      if ((!freshIdentity || identities < ROOM_APPLICATION_RETENTION.identitiesPerRoom) && aliases < ROOM_APPLICATION_RETENTION.aliasesPerRoom) return;
      // ponytail: automatic resend can reach this settled-identity eviction and admit an old application again. Pin retryable identities or add #737 receipt confirmation before claiming dedupe beyond this ceiling.
      // A person identity becomes settled at done/discard/expiry, not at its earlier admission.
      const settled = this.state.db.query<ApplicationRow, [string, string, string, number]>("SELECT * FROM applications WHERE room=? AND state IN ('completed','failed_safe','disposed') AND NOT (sender=? AND application=?) AND NOT EXISTS (SELECT 1 FROM person_inbox p WHERE p.room=applications.room AND p.sender=applications.sender AND p.application=applications.application AND p.state='unread') AND NOT EXISTS (SELECT 1 FROM receipt_outbox r JOIN application_frames f ON f.room=r.room AND f.digest=r.inbound_digest WHERE f.room=applications.room AND f.sender=applications.sender AND f.application=applications.application AND r.state='dispatching' AND r.expires_at>?) ORDER BY COALESCE((SELECT p.settled_at FROM person_inbox p WHERE p.room=applications.room AND p.sender=applications.sender AND p.application=applications.application),settled_at),created_at,sender,application LIMIT 1").get(room, retained?.sender ?? "", retained?.application ?? "", now);
      if (!settled) throw new RoomApplicationLimitError(room, Math.max(identities, aliases));
      this.deleteSettledApplication(settled, now);
    }
  }
  async applicationIncoming(name: string, digestValue: string, current?: () => boolean): Promise<{ sender: string; chat: RoomChatEnvelope; contentHash: string; primary: boolean; state: ApplicationState }> {
    const state = this.host.applicationRoom(name, current);
    if (!validDigest(digestValue)) fail("invalid");
    const original = this.state.db.query<RoomInboxEntry, [string, string]>("SELECT sender,seq,digest,plaintext,gap FROM inbox WHERE room=? AND digest=? AND plaintext IS NOT NULL").get(state.current.room, digestValue);
    if (!original) fail("untrusted");
    const plaintext = copy(original.plaintext);
    let message: RoomMessage; try { message = decodeRoomMessage(plaintext); } catch { fail("invalid"); }
    if (message.type !== "chat") fail("invalid");
    const chat = message.envelope, contentHash = await digest(encodeRoomMessage(message));
    return this.host.transaction(now => {
      const latest = this.host.applicationRoom(name, current);
      if (latest.current.digest !== state.current.digest || !roomMembers(latest.current).some(member => member.fingerprint === original.sender)) fail("state_changed");
      const entry = this.state.db.query<RoomInboxEntry, [string, string]>("SELECT sender,seq,digest,plaintext,gap FROM inbox WHERE room=? AND digest=? AND plaintext IS NOT NULL").get(state.current.room, digestValue);
      if (!entry || entry.sender !== original.sender || Buffer.compare(Buffer.from(entry.plaintext), Buffer.from(plaintext))) fail("state_changed");
      const key = [state.current.room, original.sender, chat.id] as [string, string, string];
      let saved = this.state.db.query<ApplicationRow, [string, string, string]>("SELECT * FROM applications WHERE room=? AND sender=? AND application=?").get(...key);
      if (saved && saved.settled_at !== null && saved.settled_at <= now - ROOM_APPLICATION_RETENTION.settledMs && isSettledApplication(saved.state)) {
        this.host.prunePersonInbox(now);
        if (!this.personIdentityRetained(saved)) { this.deleteSettledApplication(saved); saved = null; }
      }
      if (saved && (saved.content_hash !== contentHash || saved.peer !== chat.to)) fail("invalid");
      const alias = this.host.applicationFor(state.current.room, digestValue);
      if (alias && (alias.sender !== original.sender || alias.application !== chat.id)) fail("invalid");
      if (!alias) {
        this.applicationCapacity(state.current.room, now, !saved, saved ?? undefined);
        // The matching retained identity is protected while capacity evicts other settled work.
        saved = this.state.db.query<ApplicationRow, [string, string, string]>("SELECT * FROM applications WHERE room=? AND sender=? AND application=?").get(...key);
        if (!saved) {
          const pending = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM applications WHERE room=? AND state='pending'").get(state.current.room)?.n ?? 0;
          if (pending >= ROOM_STORE_LIMITS.inboxPerRoom) fail("limit");
          this.state.db.query("INSERT INTO applications(room,sender,application,content_hash,primary_digest,peer,trace,hop,state,created_at) VALUES(?,?,?,?,?,?,?,?,'pending',?)")
            .run(...key, contentHash, digestValue, chat.to, chat.trace, chat.hop, now);
          saved = this.state.db.query<ApplicationRow, [string, string, string]>("SELECT * FROM applications WHERE room=? AND sender=? AND application=?").get(...key)!;
        }
        this.state.db.query("INSERT INTO application_frames(room,digest,sender,application) VALUES(?,?,?,?)").run(state.current.room, digestValue, original.sender, chat.id);
      }
      if (!saved) fail("corrupt");
      const primary = saved.primary_digest === digestValue;
      if (!primary || isSettledApplication(saved.state) || saved.state === "needs_review") {
        this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE room=? AND digest=?").run(state.current.room, digestValue);
        this.host.pruneInbox(state.current.room);
      }
      return { sender: original.sender, chat, contentHash, primary, state: saved.state };
    });
  }
  claimApplication(name: string, digestValue: string, current?: () => boolean): boolean {
    const state = this.host.applicationRoom(name, current);
    return this.host.transaction(() => {
      this.host.applicationRoom(name, current);
      const row = this.host.applicationFor(state.current.room, digestValue);
      if (!row || row.primary_digest !== digestValue || row.state !== "pending") return false;
      if (!roomMembers(state.current).some(member => member.fingerprint === row.sender)) fail("untrusted");
      this.state.db.query("UPDATE applications SET state='dispatching' WHERE room=? AND sender=? AND application=?").run(row.room, row.sender, row.application);
      return true;
    });
  }
  finishApplication(name: string, digestValue: string, outcome: "completed" | "failed_safe", reason: RoomReceiptReason, current?: () => boolean): void {
    const state = this.host.applicationRoom(name, current);
    if (!validOutcome(outcome, reason)) fail("invalid");
    this.host.transaction(now => {
      this.host.applicationRoom(name, current);
      const row = this.host.applicationFor(state.current.room, digestValue);
      if (!row || row.primary_digest !== digestValue || row.state === "needs_review" || row.state === "disposed") fail("state_changed");
      if (!validOutcome(outcome, reason, row.peer) || reason === "inbox_admitted") fail("invalid");
      if (isTerminal(row.state)) { if (row.state !== outcome || row.reason !== reason) fail("state_changed"); return; }
      if (outcome === "completed" && row.state !== "dispatching") fail("state_changed");
      this.state.db.query("UPDATE applications SET state=?,reason=?,settled_at=? WHERE room=? AND sender=? AND application=?").run(outcome, reason, now, row.room, row.sender, row.application);
      this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE room=? AND digest IN (SELECT digest FROM application_frames WHERE room=? AND sender=? AND application=?)")
        .run(row.room, row.room, row.sender, row.application);
      this.host.pruneInbox(row.room);
    });
  }
  applicationReceipt(name: string, digestValue: string): RoomMessage | undefined {
    const state = this.host.applicationRoom(name), row = this.host.applicationFor(state.current.room, digestValue);
    if (!row || !isTerminal(row.state) || !validOutcome(row.state, row.reason, row.peer) || row.settled_at === null || row.settled_at <= this.host.now() - ROOM_APPLICATION_RETENTION.settledMs && !this.personIdentityRetained(row)) return undefined;
    return { v: 1, type: "receipt", frame: digestValue, application: row.application, peer: row.peer, outcome: row.state as "completed" | "failed_safe", reason: row.reason! };
  }
  pendingApplications(name: string): { digest: string }[] {
    const state = this.host.applicationRoom(name);
    return this.state.db.query<{ digest: string }, [string]>("SELECT primary_digest AS digest FROM applications WHERE room=? AND state='pending' ORDER BY created_at,primary_digest").all(state.current.room);
  }
  quarantineApplication(name: string, digestValue: string, current?: () => boolean): void {
    const state = this.host.applicationRoom(name, current);
    this.host.transaction(() => {
      this.host.applicationRoom(name, current);
      const row = this.host.applicationFor(state.current.room, digestValue);
      if (!row || isSettledApplication(row.state)) fail("state_changed");
      this.state.db.query("UPDATE applications SET state='needs_review' WHERE room=? AND sender=? AND application=?").run(row.room, row.sender, row.application);
      this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE room=? AND digest IN (SELECT digest FROM application_frames WHERE room=? AND sender=? AND application=?)")
        .run(row.room, row.room, row.sender, row.application);
      this.host.pruneInbox(row.room);
    });
  }
  incomingApplication(name: string, digestValue: string): RoomIncomingApplication | undefined {
    const state = this.host.get(name); if (!state) return undefined;
    if (!validDigest(digestValue)) fail("invalid");
    const row = this.host.applicationFor(state.current.room, digestValue);
    if (!row || isSettledApplication(row.state) && row.settled_at! <= this.host.now() - ROOM_APPLICATION_RETENTION.settledMs && !this.personIdentityRetained(row)) return undefined;
    return incomingMetadata(row, digestValue);
  }
  /** A person disposes uncertainty locally; accept is not Bus admission or signed remote completion. */
  disposeIncoming(name: string, digestValue: string, action: "accept" | "discard", current?: () => boolean): void {
    assertCurrent(current);
    const state = this.host.get(name); if (!state) fail("untrusted");
    if (!validDigest(digestValue) || !["accept", "discard"].includes(action)) fail("invalid");
    this.host.transaction(now => {
      assertCurrent(current);
      const row = this.host.applicationFor(state.current.room, digestValue);
      if (!row || row.state !== "needs_review") fail("state_changed");
      this.state.db.query("UPDATE applications SET state='disposed',disposition=?,disposed_at=?,disposed_by='user',settled_at=? WHERE room=? AND sender=? AND application=?")
        .run(action, now, now, row.room, row.sender, row.application);
      this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE room=? AND digest IN (SELECT digest FROM application_frames WHERE room=? AND sender=? AND application=?)")
        .run(row.room, row.room, row.sender, row.application);
      this.host.pruneInbox(row.room);
    });
  }
  applicationStatus(name: string): { pending: number; needsReview: number; rows: RoomIncomingApplication[]; truncated: boolean } {
    const state = this.host.get(name);
    if (!state) return { pending: 0, needsReview: 0, rows: [], truncated: false };
    const cutoff = this.host.now() - ROOM_APPLICATION_RETENTION.settledMs;
    const counts = this.state.db.query<{ pending: number; needsReview: number; disposed: number }, [number, string]>("SELECT COALESCE(SUM(CASE WHEN state IN ('pending','dispatching') THEN 1 ELSE 0 END),0) AS pending,COALESCE(SUM(CASE WHEN state='needs_review' THEN 1 ELSE 0 END),0) AS needsReview,COALESCE(SUM(CASE WHEN state='disposed' AND disposed_at>? THEN 1 ELSE 0 END),0) AS disposed FROM applications WHERE room=?").get(cutoff, state.current.room)!;
    const rows: RoomIncomingApplication[] = [];
    for (const selected of ["needs_review", "dispatching", "pending"]) {
      if (rows.length === 200) break;
      rows.push(...this.state.db.query<RoomIncomingApplication, [string, string, number]>("SELECT application,sender,peer,state,primary_digest AS digest FROM applications WHERE room=? AND state=? ORDER BY created_at,primary_digest LIMIT ?").all(state.current.room, selected, 200 - rows.length));
    }
    if (rows.length < 200) rows.push(...this.state.db.query<ApplicationRow, [string, number, number]>("SELECT * FROM applications WHERE room=? AND state='disposed' AND disposed_at>? ORDER BY disposed_at DESC,primary_digest LIMIT ?").all(state.current.room, cutoff, 200 - rows.length).map(row => incomingMetadata(row)));
    return { pending: counts.pending, needsReview: counts.needsReview, rows, truncated: counts.pending + counts.needsReview + counts.disposed > rows.length };
  }
  /** Same bounded application tombstones, never a separate unbounded trace history. */
  applicationTraceHop(trace: string): number | undefined {
    if (!validUuid(trace)) fail("invalid");
    const now = this.host.now();
    const row = this.state.db.query<{ hop: number | null }, [string, number]>("SELECT MAX(hop) AS hop FROM applications WHERE trace=? AND (state NOT IN ('completed','failed_safe','disposed') OR settled_at>? OR EXISTS (SELECT 1 FROM person_inbox p WHERE p.room=applications.room AND p.sender=applications.sender AND p.application=applications.application))").get(trace, now - ROOM_APPLICATION_RETENTION.settledMs);
    if (row?.hop === null || row === null) return undefined;
    if (!Number.isSafeInteger(row.hop) || row.hop! < 0 || row.hop! > MAX_HOP) fail("corrupt");
    return row.hop!;
  }
  recoverApplications(): void {
    this.host.transaction(now => {
      this.state.db.query("UPDATE application_outbox SET state='dispatching',ack_deadline=MIN(?+ack_timeout,expires_at) WHERE state='needs_review' AND disposition IS NULL AND late_outcome IS NULL AND reason IS NULL AND expires_at>?").run(now, now);
      this.state.db.query("UPDATE application_outbox SET state='needs_review' WHERE state IN ('dispatching','accepted') AND expires_at<=?").run(now);
      const lateRows = this.state.db.query<OutgoingRow, []>("SELECT * FROM application_outbox WHERE state='needs_review' AND late_outcome IS NOT NULL AND disposition IS NULL AND reason IS NULL").all();
      for (const row of lateRows) if (this.host.lateReceiptProof(row) === "valid") {
        this.state.db.query("UPDATE application_outbox SET state=late_outcome,reason=late_reason WHERE room=? AND delivery_id=? AND disposition IS NULL AND reason IS NULL").run(row.room, row.delivery_id);
      }
      this.state.db.query("DELETE FROM outbox WHERE EXISTS (SELECT 1 FROM application_attempts t JOIN application_outbox a ON a.room=t.room AND a.delivery_id=t.delivery_id WHERE t.room=outbox.room AND t.digest=outbox.digest AND (a.state IN ('completed','failed_safe') OR a.state='needs_review' AND (a.reason IS NOT NULL OR a.disposition IS NOT NULL OR a.late_outcome IS NOT NULL)))").run();
      this.state.db.query("UPDATE applications SET state='needs_review' WHERE state='dispatching'").run();
      this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE EXISTS (SELECT 1 FROM application_frames f JOIN applications a ON a.room=f.room AND a.sender=f.sender AND a.application=f.application WHERE f.room=inbox.room AND f.digest=inbox.digest AND a.state='needs_review')").run();
      for (const state of this.state.rooms.values()) this.host.pruneInbox(state.current.room);
    });
  }
}
