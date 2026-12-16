// Restore-time row validation of `RoomStore` (#1830 S7d), moved here from store.ts without behaviour changes.
import type { ApplicationRow, InviteRow, OutgoingRow, PersonInboxRow, RoomInboxEntry, RoomRefusalReason, RoomState, RoomStoreHost, RoomStoreState } from "./store-types.ts";
import type { RoomMessage } from "./application.ts";
import type { VerifiedPublicRoster } from "./wire.ts";
import { APPLICATION_HISTORY_CAP, NAME, PERMANENT_OUTGOING_REFUSALS, ROOM_APPLICATION_RETENTION, ROOM_PERSON_INBOX_LIMITS, ROOM_REFUSAL_REASONS, ROOM_STORE_LIMITS, boundedId, digest, fail, isSettledApplication, isTerminal, named, outgoing, validDigest, validOutcome, validSelection, validUuid } from "./store-types.ts";
import { Database } from "bun:sqlite";
import { MAX_HOP, USER } from "../hub/envelope.ts";
import { decodeBase64url, encodeBase64url } from "./crypto.ts";
import { decodeFrame, decodeInvite, decodeJoin, decodeRoster, positiveU64, verifyPublicFrame, verifyPublicRoster } from "./wire.ts";
import { decodeRoomMessage, encodeRoomMessage, parseRemotePeerId } from "./application.ts";

/** Restore-time row validation of `RoomStore`; shared fields live on `RoomStoreState`, everything else on `RoomStoreHost`. */
export class StoreValidate {
  constructor(private readonly state: RoomStoreState, private readonly host: RoomStoreHost) {}

  /** Restore validates bounded rows before any sequence, replay or transport port is published. */
  async validateRows(): Promise<void> {
    const limits = ROOM_STORE_LIMITS;
    const cap = (table: string, maximum: number) => {
      const count = this.state.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
      if (!Number.isSafeInteger(count) || count > maximum) fail("corrupt");
    };
    cap("counters", limits.rooms); cap("floors", limits.rooms * limits.floorsPerRoom);
    cap("inbox", limits.rooms * (limits.receiptsPerRoom + limits.inboxPerRoom + limits.receiptReservePerRoom));
    cap("outbox", limits.rooms * limits.outboxPerRoom); cap("invites", limits.invites); cap("pending_joins", limits.pendingJoins); cap("refusals", limits.rooms * limits.refusedPerRoom);
    cap("application_attempts", limits.rooms * ROOM_APPLICATION_RETENTION.aliasesPerRoom);
    cap("receipt_outbox", limits.rooms * ROOM_APPLICATION_RETENTION.aliasesPerRoom);
    const groupCap = (table: string, filter: string, maximum: number) => {
      if (this.state.db.query<{ room: string }, [number]>(`SELECT room FROM ${table} ${filter} GROUP BY room HAVING COUNT(*)>? LIMIT 1`).get(maximum)) fail("corrupt");
    };
    groupCap("floors", "", limits.floorsPerRoom);
    groupCap("inbox", "WHERE plaintext IS NOT NULL AND receipt_reserve=0", limits.inboxPerRoom);
    groupCap("inbox", "WHERE plaintext IS NOT NULL AND receipt_reserve=1", limits.receiptReservePerRoom);
    groupCap("inbox", "WHERE plaintext IS NULL", limits.receiptsPerRoom);
    groupCap("outbox", "", limits.outboxPerRoom);
    groupCap("refusals", "", limits.refusedPerRoom);
    groupCap("application_attempts", "", ROOM_APPLICATION_RETENTION.aliasesPerRoom);
    groupCap("receipt_outbox", "", ROOM_APPLICATION_RETENTION.aliasesPerRoom);
    const metadataBounds: Record<string, string> = {
      counters: "length(room)>43 OR length(seq)>20",
      floors: "length(room)>43 OR length(sender)>64 OR length(seq)>20 OR length(digest)>43",
      inbox: "length(room)>43 OR length(sender)>64 OR length(seq)>20 OR length(digest)>43 OR length(gap)>20",
      invites: "length(name)>32 OR length(id)>43 OR length(digest)>43 OR length(request_digest)>43",
      outbox: "length(room)>43 OR length(digest)>43 OR length(state)>16",
      application_attempts: "length(room)>43 OR length(digest)>43 OR length(delivery_id)>256 OR length(application)>256",
      receipt_outbox: "length(room)>43 OR length(inbound_digest)>43 OR length(receipt_digest)>43 OR length(state)>16 OR length(recipient)>64 OR length(epoch)>20 OR length(roster_digest)>43",
      pending_joins: "length(name)>32",
      refusals: "length(room)>43 OR length(digest)>43 OR length(reason)>32",
    };
    for (const [table, condition] of Object.entries(metadataBounds)) {
      if (this.state.db.query(`SELECT 1 FROM ${table} WHERE ${condition} LIMIT 1`).get()) fail("corrupt");
    }
    const blob = (value: unknown, maximum: number): Uint8Array => {
      if (!(value instanceof Uint8Array) || value.byteLength > maximum || value.byteLength === 0) fail("corrupt");
      return value;
    };
    const fp = (value: unknown): string => {
      if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) fail("corrupt");
      return value;
    };
    const hash = (value: unknown): string => {
      if (typeof value !== "string" || encodeBase64url(decodeBase64url(value, 32)) !== value) fail("corrupt");
      return value;
    };
    const room = (value: string): RoomState => this.host.byRoom(value) ?? fail("corrupt");
    const bodyBytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(plaintext)),0) AS n FROM inbox WHERE receipt_reserve=0").get()?.n ?? 0;
    const reservedBytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(plaintext)),0) AS n FROM inbox WHERE receipt_reserve=1").get()?.n ?? 0;
    const outboxBytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(wire)+length(roster)),0) AS n FROM outbox").get()?.n ?? 0;
    if (bodyBytes > limits.inboxBytes || reservedBytes > limits.rooms * limits.receiptReservePerRoom * limits.receiptReserveBytes || outboxBytes > limits.outboxBytes) fail("corrupt");
    if (this.state.db.query("SELECT 1 FROM inbox WHERE typeof(receipt_reserve)!='integer' OR receipt_reserve NOT IN (0,1) OR length(plaintext)>65536 OR (receipt_reserve=1 AND length(plaintext)>1024) LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM outbox WHERE length(wire)>131072 OR length(roster)>524288 LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM invites WHERE length(wire)>16384 LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM pending_joins WHERE length(invite)>16384 OR length(request)>16384 OR length(selection)>4096 LIMIT 1").get()) fail("corrupt");
    const counters = new Map<string, string>();
    for (const row of this.state.db.query<{ room: string; seq: string }, []>("SELECT room,seq FROM counters LIMIT 65").all()) {
      room(row.room); counters.set(row.room, positiveU64(row.seq));
    }
    const floors = new Map<string, { seq: string; digest: string }>();
    for (const row of this.state.db.query<{ room: string; sender: string; seq: string; digest: string }, []>(`SELECT room,sender,seq,digest FROM floors LIMIT ${limits.rooms * limits.floorsPerRoom + 1}`).all()) {
      room(row.room); fp(row.sender); positiveU64(row.seq); hash(row.digest);
      // Removed senders keep their floor. Current membership is checked at acceptance, not retroactively imposed on history.
      floors.set(`${row.room}|${row.sender}`, { seq: row.seq, digest: row.digest });
    }
    for (const row of this.state.db.query<{ room: string; sender: string; seq: string; digest: string; plaintext: Uint8Array | null; gap: string; receipt_reserve: number; received_at: number | null }, []>(`SELECT room,sender,seq,digest,plaintext,gap,receipt_reserve,received_at FROM inbox LIMIT ${limits.rooms * (limits.receiptsPerRoom + limits.inboxPerRoom + limits.receiptReservePerRoom) + 1}`).all()) {
      room(row.room); fp(row.sender); positiveU64(row.seq); hash(row.digest);
      if (row.received_at !== null && (!Number.isSafeInteger(row.received_at) || row.received_at <= 0 || row.received_at > this.host.now())) fail("corrupt");
      if (typeof row.gap !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(row.gap) || BigInt(row.gap) >= BigInt(row.seq)) fail("corrupt");
      if (row.plaintext !== null && (!(row.plaintext instanceof Uint8Array) || row.plaintext.length > 65536)) fail("corrupt");
      // This private host-issued marker is preserved across completion; never reconstruct it from JSON or current outbox state.
      if (row.receipt_reserve === 1 && row.plaintext !== null && decodeRoomMessage(row.plaintext).type !== "receipt") fail("corrupt");
      const floor = floors.get(`${row.room}|${row.sender}`);
      if (!floor || BigInt(floor.seq) < BigInt(row.seq) || (floor.seq === row.seq && floor.digest !== row.digest)) fail("corrupt");
    }
    const proofs = new Map<string, VerifiedPublicRoster>();
    for (const row of this.state.db.query<{ room: string; digest: string; wire: Uint8Array; roster: Uint8Array; state: string }, []>(`SELECT room,digest,wire,roster,state FROM outbox LIMIT ${limits.rooms * limits.outboxPerRoom + 1}`).all()) {
      const installed = room(row.room), own = this.state.identity.public;
      hash(row.digest); blob(row.wire, 131072); blob(row.roster, 524288);
      if (!["dispatching", "accepted"].includes(row.state)) fail("corrupt");
      const rosterHash = await digest(row.roster);
      let proof = proofs.get(rosterHash);
      if (!proof) {
        proof = await verifyPublicRoster({ wire: row.roster, pin: { room: row.room, owner: decodeRoster(installed.wire).owner, minEpoch: "0" } });
        proofs.set(rosterHash, proof);
      }
      if (proof.room !== row.room || BigInt(proof.epoch) > BigInt(installed.current.epoch)
        || (proof.epoch === installed.current.epoch && proof.digest !== installed.current.digest)
        || (proof.epoch === installed.previous?.epoch.epoch && proof.digest !== installed.previous.epoch.digest)) fail("corrupt");
      const sender = proof.members.find(member => member.fingerprint === own.fingerprint);
      if (!sender || sender.signingKey !== own.signingKey || sender.agreementKey !== own.agreementKey) fail("corrupt");
      const frame = await verifyPublicFrame({ wire: row.wire, roster: proof });
      const reserved = counters.get(row.room);
      if (frame.digest !== row.digest || frame.sender !== own.fingerprint || !reserved || BigInt(frame.seq) > BigInt(reserved)) fail("corrupt");
    }
    for (const row of this.state.db.query<InviteRow, []>(`SELECT * FROM invites LIMIT ${limits.invites + 1}`).all()) {
      const installed = this.state.rooms.get(row.name); if (!installed) fail("corrupt");
      const invite = decodeInvite(blob(row.wire, 16384));
      if (invite.owner !== this.state.identity.public.fingerprint || invite.owner !== decodeRoster(installed.wire).owner
        || invite.room !== installed.current.room || invite.broker !== installed.broker || invite.inviteId !== row.id || invite.expiresAt !== row.expires || await digest(row.wire) !== hash(row.digest)) fail("corrupt");
      if (row.request_digest !== null) hash(row.request_digest);
    }
    for (const row of this.state.db.query<{ room: string; digest: string; reason: RoomRefusalReason; at: number }, []>(`SELECT room,digest,reason,at FROM refusals LIMIT ${limits.rooms * limits.refusedPerRoom + 1}`).all()) {
      room(row.room); hash(row.digest);
      if (!ROOM_REFUSAL_REASONS.includes(row.reason) || !Number.isSafeInteger(row.at) || row.at <= 0 || row.at > this.host.now()) fail("corrupt");
    }
    for (const row of this.state.db.query<{ name: string; invite: Uint8Array; request: Uint8Array; selection: string | null }, []>(`SELECT * FROM pending_joins LIMIT ${limits.pendingJoins + 1}`).all()) {
      named(row.name); if (this.state.rooms.has(row.name)) fail("corrupt");
      const invite = decodeInvite(blob(row.invite, 16384)), request = decodeJoin(blob(row.request, 16384)), own = this.state.identity.public;
      if (request.room !== invite.room || request.owner !== invite.owner || request.inviteId !== invite.inviteId
        || request.member.fingerprint !== own.fingerprint || request.member.signingKey !== own.signingKey || request.member.agreementKey !== own.agreementKey) fail("corrupt");
      if (!validSelection(row.selection)) fail("corrupt");
    }
    await this.validateApplications();
    await this.validateReceiptOutbox();
    await this.validatePersonInbox();
  }
  async validateApplications(): Promise<void> {
    const maximum = ROOM_STORE_LIMITS.rooms, now = this.host.now();
    const caps = { application_outbox: maximum * (ROOM_STORE_LIMITS.outboxPerRoom + APPLICATION_HISTORY_CAP), applications: maximum * ROOM_APPLICATION_RETENTION.identitiesPerRoom, application_frames: maximum * ROOM_APPLICATION_RETENTION.aliasesPerRoom };
    for (const [table, cap] of Object.entries(caps)) {
      const count = this.state.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0;
      if (!Number.isSafeInteger(count) || count > cap) fail("corrupt");
    }
    for (const [table, maximumPerRoom] of [["application_outbox", ROOM_STORE_LIMITS.outboxPerRoom + APPLICATION_HISTORY_CAP], ["applications", ROOM_APPLICATION_RETENTION.identitiesPerRoom], ["application_frames", ROOM_APPLICATION_RETENTION.aliasesPerRoom]] as const) {
      if (this.state.db.query<{ room: string }, [number]>(`SELECT room FROM ${table} GROUP BY room HAVING COUNT(*)>? LIMIT 1`).get(maximumPerRoom)) fail("corrupt");
    }
    if (this.state.db.query("SELECT room FROM application_outbox WHERE state IN ('completed','failed_safe') OR disposition IS NOT NULL GROUP BY room HAVING COUNT(*)>1000 LIMIT 1").get()
      || this.state.db.query("SELECT room FROM applications WHERE state IN ('pending','dispatching') GROUP BY room HAVING COUNT(*)>200 LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM application_outbox WHERE length(room)>43 OR length(digest)>43 OR length(delivery_id)>256 OR length(application)>256 OR length(remote_peer)>65 OR length(recipient)>64 OR length(peer)>32 OR length(state)>16 OR length(reason)>32 OR length(late_outcome)>16 OR length(late_reason)>32 OR length(receipt_digest)>43 OR length(disposition)>16 OR length(content_hash)>43 LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM applications WHERE length(room)>43 OR length(sender)>64 OR length(application)>256 OR length(content_hash)>43 OR length(primary_digest)>43 OR length(peer)>32 OR length(trace)>36 OR length(state)>16 OR length(reason)>32 OR length(disposition)>8 OR length(disposed_by)>4 LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM application_frames WHERE length(room)>43 OR length(digest)>43 OR length(sender)>64 OR length(application)>256 LIMIT 1").get()) fail("corrupt");
    const applications = new Map<string, ApplicationRow>();
    for (const row of this.state.db.query<ApplicationRow, []>(`SELECT * FROM applications LIMIT ${caps.applications + 1}`).all()) {
      if (!this.host.byRoom(row.room) || !/^[a-f0-9]{64}$/.test(row.sender) || !validUuid(row.application) || !validDigest(row.content_hash) || !validDigest(row.primary_digest) || !NAME.test(row.peer)
        || !validUuid(row.trace) || !Number.isSafeInteger(row.hop) || row.hop < 0 || row.hop > MAX_HOP
        || !["pending", "dispatching", "completed", "failed_safe", "needs_review", "disposed"].includes(row.state)
        || !Number.isSafeInteger(row.created_at) || row.created_at <= 0 || row.created_at > now) fail("corrupt");
      if (!this.state.db.query("SELECT 1 FROM floors WHERE room=? AND sender=?").get(row.room, row.sender)) fail("corrupt");
      if (row.state === "disposed") {
        if (!["accept", "discard"].includes(row.disposition!) || row.disposed_by !== "user" || row.reason !== null || !Number.isSafeInteger(row.disposed_at)
          || row.disposed_at! < row.created_at || row.disposed_at! > now || row.settled_at !== row.disposed_at) fail("corrupt");
      } else if (row.disposition !== null || row.disposed_at !== null || row.disposed_by !== null) fail("corrupt");
      if (isTerminal(row.state)) {
        if (!validOutcome(row.state, row.reason, row.peer) || !Number.isSafeInteger(row.settled_at) || row.settled_at! < row.created_at || row.settled_at! > now) fail("corrupt");
      } else if (row.state !== "disposed" && (row.reason !== null || row.settled_at !== null)) fail("corrupt");
      const entry = this.state.db.query<RoomInboxEntry, [string, string]>("SELECT sender,seq,digest,plaintext,gap FROM inbox WHERE room=? AND digest=?").get(row.room, row.primary_digest);
      if (row.state === "pending" || row.state === "dispatching") {
        if (!entry || entry.sender !== row.sender || !(entry.plaintext instanceof Uint8Array)) fail("corrupt");
        const message = decodeRoomMessage(entry.plaintext);
        if (message.type !== "chat" || message.envelope.id !== row.application || message.envelope.to !== row.peer || message.envelope.trace !== row.trace || message.envelope.hop !== row.hop || await digest(encodeRoomMessage(message)) !== row.content_hash) fail("corrupt");
      } else if (entry && entry.plaintext !== null) fail("corrupt");
      applications.set(`${row.room}|${row.sender}|${row.application}`, row);
    }
    const primary = new Set<string>();
    for (const row of this.state.db.query<{ room: string; digest: string; sender: string; application: string }, []>(`SELECT * FROM application_frames LIMIT ${caps.application_frames + 1}`).all()) {
      const app = applications.get(`${row.room}|${row.sender}|${row.application}`);
      if (!app || !validDigest(row.digest)) fail("corrupt");
      const entry = this.state.db.query<{ sender: string; plaintext: Uint8Array | null }, [string, string]>("SELECT sender,plaintext FROM inbox WHERE room=? AND digest=?").get(row.room, row.digest);
      if (entry && (entry.sender !== row.sender || (isSettledApplication(app.state) || app.state === "needs_review") && entry.plaintext !== null)) fail("corrupt");
      if (app.primary_digest === row.digest) primary.add(`${row.room}|${row.sender}|${row.application}`);
    }
    if (primary.size !== applications.size) fail("corrupt");
    for (const row of this.state.db.query<OutgoingRow, []>(`SELECT * FROM application_outbox LIMIT ${caps.application_outbox + 1}`).all()) {
      if (!this.host.byRoom(row.room) || !validDigest(row.digest) || !boundedId(row.delivery_id) || !boundedId(row.application) || !NAME.test(row.peer)
        || typeof row.remote_peer !== "string" || !new RegExp(`^${row.peer}@[a-z][a-z0-9-]{0,31}$`).test(row.remote_peer) || !/^[a-f0-9]{64}$/.test(row.recipient)
        || !["dispatching", "accepted", "completed", "failed_safe", "needs_review"].includes(row.state)
        || !Number.isSafeInteger(row.created_at) || row.created_at <= 0 || row.created_at > now || !Number.isSafeInteger(row.expires_at)
        || row.expires_at <= row.created_at || row.expires_at - row.created_at > 604_800_000
        || !Number.isSafeInteger(row.ack_timeout) || row.ack_timeout < 1 || row.ack_timeout > 86_400_000
        || row.content_hash !== null && !validDigest(row.content_hash)) fail("corrupt");
      if (!Number.isSafeInteger(row.ack_deadline) || row.ack_deadline! < row.created_at || row.ack_deadline! > row.expires_at) fail("corrupt");
      if (isTerminal(row.state) ? !validOutcome(row.state, row.reason, row.peer)
        : row.state === "needs_review" && row.reason !== null ? !PERMANENT_OUTGOING_REFUSALS.includes(row.reason)
          : row.reason !== null) fail("corrupt");
      if (row.disposition !== null && (row.state !== "needs_review" && !isTerminal(row.state) || !["completed", "retry", "discard"].includes(row.disposition))) fail("corrupt");
      if (row.late_outcome !== null
        ? !validOutcome(row.late_outcome, row.late_reason, row.peer)
          || row.state !== "needs_review" && (row.state !== row.late_outcome || row.reason !== row.late_reason)
        : row.late_reason !== null) fail("corrupt");
      if ((isTerminal(row.state) || row.late_outcome !== null) ? !validDigest(row.receipt_digest) : row.receipt_digest !== null) fail("corrupt");
      if (row.late_outcome !== null && this.host.lateReceiptProof(row) === "invalid") fail("corrupt");
      const attempts = this.state.db.query<{ digest: string }, [string, string]>("SELECT digest FROM application_attempts WHERE room=? AND delivery_id=?").all(row.room, row.delivery_id);
      if (!attempts.some(attempt => attempt.digest === row.digest)) fail("corrupt");
      const sealedAttempts = this.state.db.query<{ wire: Uint8Array; room: string }, [string, string]>("SELECT o.wire,o.room FROM outbox o JOIN application_attempts a ON a.room=o.room AND a.digest=o.digest WHERE a.room=? AND a.delivery_id=?").all(row.room, row.delivery_id);
      if (isTerminal(row.state) || row.disposition !== null) { if (sealedAttempts.length) fail("corrupt"); }
      else if ((row.state === "dispatching" || row.state === "accepted" || row.state === "needs_review" && row.reason === null && row.disposition === null && row.late_outcome === null && row.expires_at > now) && !sealedAttempts.length) fail("corrupt");
      if (sealedAttempts.some(sealed => {
        const frame = decodeFrame(sealed.wire);
        return sealed.room !== row.room || frame.recipients.length !== 1 || frame.recipients[0] !== row.recipient;
      })) fail("corrupt");
    }
    const outgoingRows = new Map<string, OutgoingRow>();
    for (const row of this.state.db.query<OutgoingRow, []>("SELECT * FROM application_outbox").all()) outgoingRows.set(`${row.room}|${row.delivery_id}`, row);
    for (const row of this.state.db.query<{ room: string; digest: string; delivery_id: string; application: string; created_at: number }, []>("SELECT * FROM application_attempts").all()) {
      const saved = outgoingRows.get(`${row.room}|${row.delivery_id}`);
      if (!saved || saved.application !== row.application || !validDigest(row.digest) || !Number.isSafeInteger(row.created_at) || row.created_at < saved.created_at || row.created_at > now) fail("corrupt");
    }
  }
  lateReceiptProof(row: OutgoingRow): "missing" | "valid" | "invalid" {
    if (!row.receipt_digest || !row.late_outcome) return "missing";
    const entry = this.state.db.query<{ sender: string; plaintext: Uint8Array | null }, [string, string]>("SELECT sender,plaintext FROM inbox WHERE room=? AND digest=?").get(row.room, row.receipt_digest);
    if (!entry) return "missing";
    if (entry.sender !== row.recipient) return "invalid";
    if (entry.plaintext === null) return "valid";
    let message: RoomMessage;
    try { message = decodeRoomMessage(entry.plaintext); } catch { return "invalid"; }
    if (message.type !== "receipt" || message.application !== row.application || message.peer !== row.peer
      || message.outcome !== row.late_outcome || message.reason !== row.late_reason) return "invalid";
    const attempt = this.state.db.query<{ delivery_id: string }, [string, string]>("SELECT delivery_id FROM application_attempts WHERE room=? AND digest=?").get(row.room, message.frame);
    return attempt?.delivery_id === row.delivery_id ? "valid" : "invalid";
  }
  async validateReceiptOutbox(): Promise<void> {
    const maximum = ROOM_STORE_LIMITS.rooms * ROOM_APPLICATION_RETENTION.aliasesPerRoom;
    if (this.state.db.query("SELECT room,inbound_digest FROM receipt_outbox GROUP BY room,inbound_digest HAVING SUM(state='dispatching')>1 LIMIT 1").get()) fail("corrupt");
    for (const row of this.state.db.query<{ room: string; inbound_digest: string; receipt_digest: string; created_at: number; expires_at: number; state: string; recipient: string; epoch: string; roster_digest: string }, []>(`SELECT * FROM receipt_outbox LIMIT ${maximum + 1}`).all()) {
      if (!this.host.byRoom(row.room) || !validDigest(row.inbound_digest) || !validDigest(row.receipt_digest) || !Number.isSafeInteger(row.created_at) || row.created_at <= 0 || row.created_at > this.host.now()
        || !Number.isSafeInteger(row.expires_at) || row.expires_at <= row.created_at || row.expires_at - row.created_at > 604_800_000 || !["dispatching", "accepted"].includes(row.state)
        || !/^[a-f0-9]{64}$/.test(row.recipient) || positiveU64(row.epoch) !== row.epoch || !validDigest(row.roster_digest)) fail("corrupt");
      const incoming = this.host.applicationFor(row.room, row.inbound_digest);
      const outgoing = this.state.db.query<{ wire: Uint8Array; roster: Uint8Array; room: string; state: string }, [string, string]>("SELECT wire,roster,room,state FROM outbox WHERE room=? AND digest=?").get(row.room, row.receipt_digest);
      if (!incoming || !isTerminal(incoming.state) || incoming.sender !== row.recipient) fail("corrupt");
      if (row.state === "dispatching" && (!outgoing || outgoing.room !== row.room || outgoing.state !== "dispatching")) fail("corrupt");
      if (row.state === "accepted" && outgoing && (outgoing.room !== row.room || outgoing.state !== "accepted")) fail("corrupt");
      if (outgoing) {
        const installed = this.host.byRoom(row.room)!, owner = decodeRoster(installed.wire).owner;
        const roster = await verifyPublicRoster({ wire: outgoing.roster, pin: { room: row.room, owner, minEpoch: "0" } });
        const frame = await verifyPublicFrame({ wire: outgoing.wire, roster });
        if (frame.digest !== row.receipt_digest || frame.room !== row.room || frame.epoch !== row.epoch || frame.rosterDigest !== row.roster_digest
          || frame.sender !== this.state.identity.public.fingerprint || frame.recipients.length !== 1 || frame.recipients[0] !== incoming.sender) fail("corrupt");
      }
    }
  }
  async validatePersonInbox(): Promise<void> {
    const limits = ROOM_PERSON_INBOX_LIMITS, now = this.host.now(), maximum = ROOM_STORE_LIMITS.rooms * (limits.unreadPerRoom + limits.stubsPerRoom);
    const count = this.state.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM person_inbox").get()?.n ?? 0;
    const bytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(body)),0) AS n FROM person_inbox WHERE body IS NOT NULL").get()?.n ?? 0;
    if (!Number.isSafeInteger(count) || count > maximum || !Number.isSafeInteger(bytes) || bytes > limits.globalBytes
      || this.state.db.query("SELECT room FROM person_inbox WHERE state='unread' GROUP BY room HAVING COUNT(*)>100 LIMIT 1").get()
      || this.state.db.query("SELECT room FROM person_inbox WHERE state!='unread' GROUP BY room HAVING COUNT(*)>1000 LIMIT 1").get()
      || this.state.db.query("SELECT 1 FROM person_inbox WHERE length(id)>36 OR length(room)>43 OR length(sender)>64 OR length(application)>36 OR length(primary_digest)>43 OR length(from_peer)>65 OR length(body)>65536 OR length(state)>9 LIMIT 1").get()) fail("corrupt");
    const ids = new Set<string>(), keys = new Set<string>();
    for (const row of this.state.db.query<PersonInboxRow, []>(`SELECT * FROM person_inbox LIMIT ${maximum + 1}`).all()) {
      const room = this.host.byRoom(row.room), from = parseRemotePeerId(row.from_peer), key = `${row.room}|${row.sender}|${row.application}`;
      if (!room || !validUuid(row.id) || ids.has(row.id) || keys.has(key) || !/^[a-f0-9]{64}$/.test(row.sender) || !validUuid(row.application) || !validDigest(row.primary_digest) || !from
        || !Number.isSafeInteger(row.received_at) || row.received_at <= 0 || row.received_at > now || !Number.isSafeInteger(row.expires_at) || row.expires_at !== row.received_at + limits.ttlMs
        || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || row.bytes > limits.bodyBytes || !["unread", "done", "discarded", "expired"].includes(row.state)) fail("corrupt");
      ids.add(row.id); keys.add(key);
      const app = this.host.applicationFor(row.room, row.primary_digest);
      if (!app || app.primary_digest !== row.primary_digest || app.sender !== row.sender || app.application !== row.application || app.peer !== USER || app.state !== "completed" || app.reason !== "inbox_admitted"
        || row.received_at > app.created_at || app.settled_at === null || app.settled_at >= row.expires_at) fail("corrupt");
      if (row.state === "unread") {
        if (row.settled_at !== null || !(row.body instanceof Uint8Array)) fail("corrupt");
        const message = decodeRoomMessage(row.body);
        if (message.type !== "chat" || message.envelope.to !== USER || message.envelope.id !== app.application || message.envelope.from !== from.peer
          || message.envelope.trace !== app.trace || message.envelope.hop !== app.hop || Buffer.byteLength(message.envelope.body, "utf8") !== row.bytes
          || await digest(encodeRoomMessage(message)) !== app.content_hash) fail("corrupt");
      } else if (row.body !== null || !Number.isSafeInteger(row.settled_at) || row.settled_at! < app.settled_at || row.settled_at! > now
        || (row.state === "expired" ? row.settled_at !== row.expires_at : row.settled_at! >= row.expires_at)) fail("corrupt");
    }
  }
}
