// The outgoing and receipt outboxes of `RoomStore` (#1830 S7d), moved here from store.ts without behaviour changes.
import type { OutgoingRow, RoomOutboxEntry, RoomOutgoing, RoomOutgoingInput, RoomStoreHost, RoomStoreState, RoomStoredReceipt } from "./store-types.ts";
import type { RoomMessage } from "./application.ts";
import { Database } from "bun:sqlite";
import { NAME, PERMANENT_OUTGOING_REFUSALS, ROOM_APPLICATION_RETENTION, ROOM_STORE_LIMITS, assertCurrent, boundedId, copy, digest, fail, isTerminal, outgoing, validDigest, validUuid } from "./store-types.ts";
import { acceptRoomEpoch, decodeFrame, decodeRoster, openOwnFrame, roomMembers, verifyPublicFrame, verifyPublicRoster } from "./wire.ts";
import { decodeRoomMessage, encodeRoomMessage } from "./application.ts";

/** The outgoing and receipt outboxes of `RoomStore`; shared fields live on `RoomStoreState`, everything else on `RoomStoreHost`. */
export class StoreOutbox {
  constructor(private readonly state: RoomStoreState, private readonly host: RoomStoreHost) {}

  async enqueue(name: string, wire: Uint8Array, current?: () => boolean): Promise<void> {
    await this.putOutbox(name, wire, current);
  }
  async queueApplication(name: string, wire: Uint8Array, input: RoomOutgoingInput, current?: () => boolean): Promise<RoomOutgoing> {
    const selected = { ...input };
    if (!boundedId(selected.deliveryId) || !boundedId(selected.application) || !NAME.test(selected.peer)
      || !/^[a-f0-9]{64}$/.test(selected.recipient) || typeof selected.remotePeer !== "string"
      || !new RegExp(`^${selected.peer}@[a-z][a-z0-9-]{0,31}$`).test(selected.remotePeer)
      || !Number.isSafeInteger(selected.ackTimeoutMs) || selected.ackTimeoutMs < 1 || selected.ackTimeoutMs > 86_400_000
      || !Number.isSafeInteger(selected.ttlMs) || selected.ttlMs < 1 || selected.ttlMs > 604_800_000) fail("invalid");
    const result = await this.putOutbox(name, wire, current, selected);
    if (!result) fail("state_changed");
    return result;
  }
  async putOutbox(name: string, wire: Uint8Array, current?: () => boolean, application?: RoomOutgoingInput): Promise<RoomOutgoing | undefined> {
    wire = copy(wire);
    const state = this.host.get(name); if (!state || state.left) fail("untrusted");
    const roster = decodeRoster(state.wire);
    const publicRoster = await verifyPublicRoster({ wire: state.wire, pin: { room: state.current.room, owner: roster.owner, minEpoch: state.current.epoch, digest: state.current.digest } });
    const frame = await verifyPublicFrame({ wire, roster: publicRoster });
    if (frame.sender !== this.state.identity.public.fingerprint) fail("untrusted");
    let contentHash: string | undefined;
    let legacyContentHash: string | undefined;
    let legacyDeliveryId: string | undefined;
    let legacyAttemptDigest: string | undefined;
    if (application) {
      const plaintext = await openOwnFrame({ wire, identity: this.state.identity, epoch: state.current });
      let message: RoomMessage; try { message = decodeRoomMessage(plaintext); } catch { fail("invalid"); }
      if (message.type !== "chat" || message.envelope.id !== application.application || message.envelope.to !== application.peer) fail("state_changed");
      contentHash = await digest(encodeRoomMessage(message));
      const saved = this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND application=? ORDER BY rowid").all(frame.room, application.application);
      const legacy = saved.filter(row => row.content_hash === null);
      if (legacy.length) {
        if (saved.length !== 1 || legacy[0]!.delivery_id !== application.deliveryId
          || legacy[0]!.state !== "dispatching" && legacy[0]!.state !== "accepted" || legacy[0]!.disposition !== null
          || legacy[0]!.reason !== null || legacy[0]!.expires_at <= this.host.now()) fail("state_changed");
        legacyDeliveryId = legacy[0]!.delivery_id;
        legacyAttemptDigest = this.state.db.query<{ digest: string }, [string, string]>("SELECT t.digest FROM application_attempts t JOIN outbox o ON o.room=t.room AND o.digest=t.digest WHERE t.room=? AND t.delivery_id=? ORDER BY t.created_at DESC,o.rowid DESC LIMIT 1").get(frame.room, legacyDeliveryId)?.digest;
        if (!legacyAttemptDigest) fail("state_changed");
        const previous = await this.outgoingMessage(name, application.application, current);
        if (!previous || previous.type !== "chat") fail("state_changed");
        legacyContentHash = await digest(encodeRoomMessage(previous));
        if (legacyContentHash !== contentHash) fail("state_changed");
        const afterReadDigest = this.state.db.query<{ digest: string }, [string, string]>("SELECT t.digest FROM application_attempts t JOIN outbox o ON o.room=t.room AND o.digest=t.digest WHERE t.room=? AND t.delivery_id=? ORDER BY t.created_at DESC,o.rowid DESC LIMIT 1").get(frame.room, legacyDeliveryId)?.digest;
        if (afterReadDigest !== legacyAttemptDigest) fail("state_changed");
      }
    }
    return this.host.transaction(now => {
      assertCurrent(current);
      if (!this.host.isCurrent({ room: frame.room, sender: frame.sender, epoch: frame.epoch, rosterDigest: frame.rosterDigest })) fail("state_changed");
      if (application) {
        const recipient = roomMembers(state.current).find(member => member.fingerprint === application.recipient);
        if (!recipient || application.recipient === this.state.identity.public.fingerprint || frame.recipients.length !== 1
          || frame.recipients[0] !== application.recipient || application.remotePeer !== `${application.peer}@${recipient.label}`) fail("untrusted");
      }
      const applicationRows = application ? this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND application=? ORDER BY created_at,rowid").all(frame.room, application.application) : [];
      if (application) {
        if (contentHash === undefined) fail("corrupt");
        for (const prior of applicationRows) {
          if (prior.remote_peer !== application.remotePeer || prior.recipient !== application.recipient || prior.peer !== application.peer
            || prior.ack_timeout !== application.ackTimeoutMs || prior.expires_at - prior.created_at !== application.ttlMs
            || prior.expires_at <= now || prior.disposition !== null || prior.state === "needs_review"
            || prior.reason !== null && PERMANENT_OUTGOING_REFUSALS.includes(prior.reason)) fail("state_changed");
          if (prior.content_hash !== null && prior.content_hash !== contentHash) fail("state_changed");
          if (prior.content_hash === null && (legacyContentHash !== contentHash || prior.delivery_id !== legacyDeliveryId)) fail("state_changed");
        }
        if (legacyContentHash === contentHash && legacyDeliveryId) {
          const attempt = this.state.db.query<{ digest: string }, [string, string]>("SELECT t.digest FROM application_attempts t JOIN outbox o ON o.room=t.room AND o.digest=t.digest WHERE t.room=? AND t.delivery_id=? ORDER BY t.created_at DESC,o.rowid DESC LIMIT 1").get(frame.room, legacyDeliveryId);
          if (attempt?.digest !== legacyAttemptDigest) fail("state_changed");
          const update = this.state.db.query("UPDATE application_outbox SET content_hash=? WHERE room=? AND delivery_id=? AND content_hash IS NULL").run(contentHash, frame.room, legacyDeliveryId);
          if (update.changes !== 1) {
            const currentHash = this.state.db.query<{ content_hash: string | null }, [string, string]>("SELECT content_hash FROM application_outbox WHERE room=? AND delivery_id=?").get(frame.room, legacyDeliveryId)?.content_hash;
            if (currentHash !== contentHash) fail("state_changed");
          }
        }
      }
      const existing = this.state.db.query<{ wire: Uint8Array }, [string]>("SELECT wire FROM outbox WHERE digest=?").get(frame.digest);
      const saved = this.state.db.query<OutgoingRow, [string]>("SELECT * FROM application_outbox WHERE digest=?").get(frame.digest);
      if (existing || saved) {
        if (!existing) fail("state_changed");
        if (existing && Buffer.compare(Buffer.from(wire), Buffer.from(existing.wire))) fail("state_changed");
        if (!application) { if (saved) fail("state_changed"); return undefined; }
        const alias = this.state.db.query<{ delivery_id: string }, [string, string]>("SELECT delivery_id FROM application_attempts WHERE room=? AND digest=?").get(frame.room, frame.digest);
        const row = saved ?? (alias ? this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(frame.room, alias.delivery_id) : undefined);
        if (!row || row.delivery_id !== application.deliveryId || row.application !== application.application
          || row.remote_peer !== application.remotePeer || row.recipient !== application.recipient || row.peer !== application.peer
          || row.ack_timeout !== application.ackTimeoutMs || row.expires_at - row.created_at !== application.ttlMs || row.content_hash !== contentHash) fail("state_changed");
        return { ...outgoing(row), frameDigest: frame.digest };
      }
      const row = application ? this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(frame.room, application.deliveryId) : undefined;
      if (application && this.state.db.query("SELECT 1 FROM application_attempts WHERE room=? AND digest=?").get(frame.room, frame.digest)) fail("state_changed");
      if (row && (row.application !== application!.application || row.remote_peer !== application!.remotePeer || row.recipient !== application!.recipient || row.peer !== application!.peer
        || row.ack_timeout !== application!.ackTimeoutMs || row.expires_at - row.created_at !== application!.ttlMs || row.disposition !== null
        || row.state !== "dispatching" && row.state !== "accepted" || now >= row.expires_at || row.content_hash !== contentHash)) fail("state_changed");
      const aliasCount = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM application_attempts WHERE room=?").get(frame.room)?.n ?? 0;
      if (application && aliasCount >= ROOM_APPLICATION_RETENTION.aliasesPerRoom) fail("limit");
      if (row) this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT digest FROM application_attempts WHERE room=? AND delivery_id=?)").run(frame.room, frame.room, row.delivery_id);
      const count = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM outbox WHERE room=?").get(frame.room)?.n ?? 0;
      const bytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(wire)+length(roster)),0) AS n FROM outbox").get()?.n ?? 0;
      if (count >= ROOM_STORE_LIMITS.outboxPerRoom || bytes + wire.length + state.wire.length > ROOM_STORE_LIMITS.outboxBytes) fail("limit");
      this.state.db.query("INSERT INTO outbox(room,digest,wire,roster,state) VALUES(?,?,?,?,'dispatching')").run(frame.room, frame.digest, wire, state.wire);
      if (!application) return undefined;
      if (row) {
        const deadline = Math.min(now + application.ackTimeoutMs, row.expires_at);
        if (!Number.isSafeInteger(deadline)) fail("invalid");
        this.state.db.query("INSERT INTO application_attempts(room,digest,delivery_id,application,created_at) VALUES(?,?,?,?,?)").run(frame.room, frame.digest, row.delivery_id, row.application, now);
        this.state.db.query("UPDATE application_outbox SET ack_deadline=?,state='dispatching' WHERE room=? AND delivery_id=?").run(deadline, frame.room, row.delivery_id);
        const updated = this.state.db.query<OutgoingRow, [string, string]>("SELECT * FROM application_outbox WHERE room=? AND delivery_id=?").get(frame.room, row.delivery_id)!;
        return { ...outgoing(updated), frameDigest: frame.digest };
      }
      const canonical = applicationRows[0];
      const expires = canonical?.expires_at ?? now + application.ttlMs, deadline = Math.min(now + application.ackTimeoutMs, expires);
      if (!Number.isSafeInteger(expires) || !Number.isSafeInteger(deadline)) fail("invalid");
      this.state.db.query("INSERT INTO application_outbox(room,digest,delivery_id,application,remote_peer,recipient,peer,created_at,expires_at,ack_timeout,ack_deadline,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,'dispatching')")
        .run(frame.room, frame.digest, application.deliveryId, application.application, application.remotePeer, application.recipient, application.peer, now, expires, application.ackTimeoutMs, deadline);
      this.state.db.query("UPDATE application_outbox SET created_at=?,content_hash=? WHERE room=? AND delivery_id=?").run(canonical?.created_at ?? now, contentHash!, frame.room, application.deliveryId);
      this.state.db.query("INSERT INTO application_attempts(room,digest,delivery_id,application,created_at) VALUES(?,?,?,?,?)").run(frame.room, frame.digest, application.deliveryId, application.application, now);
      return { ...outgoing(this.state.db.query<OutgoingRow, [string]>("SELECT * FROM application_outbox WHERE digest=?").get(frame.digest)!), frameDigest: frame.digest };
    });
  }
  outbox(name: string): RoomOutboxEntry[] {
    const room = this.host.get(name); if (!room || room.left) return [];
    const now = this.host.now();
    return this.state.db.query<{ digest: string; wire: Uint8Array; state: "dispatching" | "accepted"; kind: RoomOutboxEntry["kind"]; receiptFor: string | null; expiresAt: number | null }, [string, number]>("SELECT o.digest,o.wire,o.state,CASE WHEN r.receipt_digest IS NOT NULL THEN 'receipt' WHEN a.digest IS NOT NULL THEN 'application' ELSE 'generic' END AS kind,r.inbound_digest AS receiptFor,COALESCE(r.expires_at,a.expires_at) AS expiresAt FROM outbox o LEFT JOIN application_attempts t ON t.room=o.room AND t.digest=o.digest LEFT JOIN application_outbox a ON a.room=t.room AND a.delivery_id=t.delivery_id LEFT JOIN receipt_outbox r ON r.room=o.room AND r.receipt_digest=o.digest WHERE o.room=? AND (t.digest IS NULL OR a.state IN ('dispatching','accepted')) AND (r.receipt_digest IS NULL OR r.state='dispatching' AND r.expires_at>?) ORDER BY CASE WHEN r.receipt_digest IS NOT NULL THEN 0 ELSE 1 END,o.rowid").all(room.current.room, now).map(row => ({ digest: row.digest, wire: copy(row.wire), state: row.state, kind: row.kind, ...(row.receiptFor ? { receiptFor: row.receiptFor } : {}), ...(row.expiresAt !== null ? { expiresAt: row.expiresAt } : {}) }))
      .filter(row => row.kind !== "receipt" || this.receiptSendable(name, row.digest));
  }
  markStored(name: string, digestValue: string, seq?: string): void {
    const room = this.host.get(name); if (!room || room.left) fail("untrusted");
    if (this.state.db.query("SELECT 1 FROM application_attempts WHERE room=? AND digest=?").get(room.current.room, digestValue)) fail("invalid");
    this.host.transaction(now => {
      if (seq !== undefined) {
        if (!/^[1-9][0-9]{0,19}$/.test(seq)) fail("invalid");
        const sealed = this.state.db.query<{ wire: Uint8Array }, [string, string]>("SELECT wire FROM outbox WHERE room=? AND digest=?").get(room.current.room, digestValue);
        if (!sealed || decodeFrame(sealed.wire).seq !== seq) return;
      }
      const receipt = this.state.db.query<{ expires_at: number }, [string, string]>("SELECT expires_at FROM receipt_outbox WHERE room=? AND receipt_digest=?").get(room.current.room, digestValue);
      if (receipt && receipt.expires_at <= now) return;
      this.state.db.query("UPDATE outbox SET state='accepted' WHERE room=? AND digest=?").run(room.current.room, digestValue);
      if (receipt) {
        this.state.db.query("UPDATE receipt_outbox SET state='accepted' WHERE room=? AND receipt_digest=?").run(room.current.room, digestValue);
        this.state.db.query("DELETE FROM outbox WHERE room=? AND digest=?").run(room.current.room, digestValue);
      }
    });
  }
  receiptStored(name: string, inboundDigest: string): RoomStoredReceipt | undefined {
    const state = this.host.get(name); if (!state || state.left) return undefined;
    if (!validDigest(inboundDigest)) fail("invalid");
    const row = this.state.db.query<{ receipt_digest: string; expires_at: number; state: "dispatching" | "accepted"; wire: Uint8Array | null }, [string, string]>("SELECT r.receipt_digest,r.expires_at,r.state,o.wire FROM receipt_outbox r LEFT JOIN outbox o ON o.room=r.room AND o.digest=r.receipt_digest WHERE r.room=? AND r.inbound_digest=? ORDER BY CASE WHEN r.state='accepted' THEN 0 ELSE 1 END,r.created_at DESC LIMIT 1").get(state.current.room, inboundDigest);
    if (!row) return undefined;
    if (row.state === "dispatching") {
      if (!row.wire) fail("corrupt");
      return { digest: row.receipt_digest, wire: copy(row.wire), state: "dispatching", kind: "receipt", receiptFor: inboundDigest, expiresAt: row.expires_at };
    }
    return { digest: row.receipt_digest, state: "accepted", kind: "receipt", receiptFor: inboundDigest, expiresAt: row.expires_at };
  }
  receiptSendable(name: string, receiptDigest: string): boolean {
    const state = this.host.get(name); if (!state || state.left || !validDigest(receiptDigest)) return false;
    const row = this.state.db.query<{ wire: Uint8Array; expires_at: number; epoch: string; roster_digest: string }, [string, string, number]>("SELECT o.wire,r.expires_at,r.epoch,r.roster_digest FROM receipt_outbox r JOIN outbox o ON o.room=r.room AND o.digest=r.receipt_digest WHERE r.room=? AND r.receipt_digest=? AND r.state='dispatching' AND r.expires_at>? AND o.state='dispatching'")
      .get(state.current.room, receiptDigest, this.host.now());
    if (!row) return false;
    const frame = decodeFrame(row.wire), recipient = frame.recipients[0], now = this.host.now();
    const members = roomMembers(state.current);
    const currentMember = recipient && members.some(member => member.fingerprint === recipient);
    const senderCurrent = members.some(member => member.fingerprint === this.state.identity.public.fingerprint);
    const currentEpoch = row.epoch === state.current.epoch && row.roster_digest === state.current.digest;
    const previousEpoch = state.previous && now < state.previous.expiresAt && row.epoch === state.previous.epoch.epoch && row.roster_digest === state.previous.epoch.digest;
    return row.epoch === frame.epoch && validDigest(row.roster_digest) && frame.room === state.current.room && frame.sender === this.state.identity.public.fingerprint
      && frame.recipients.length === 1 && currentMember === true && senderCurrent && (currentEpoch || previousEpoch === true);
  }
  async queueReceipt(name: string, inboundDigest: string, wire: Uint8Array, options: { ttlMs: number; replaceExisting?: boolean }, current?: () => boolean): Promise<RoomStoredReceipt> {
    if (!validDigest(inboundDigest) || !options || !Number.isSafeInteger(options.ttlMs) || options.ttlMs < 1 || options.ttlMs > 604_800_000) fail("invalid");
    wire = copy(wire);
    const state = this.host.get(name); if (!state || state.left) fail("untrusted");
    const roster = decodeRoster(state.wire);
    const publicRoster = await verifyPublicRoster({ wire: state.wire, pin: { room: state.current.room, owner: roster.owner, minEpoch: state.current.epoch, digest: state.current.digest } });
    const frame = await verifyPublicFrame({ wire, roster: publicRoster });
    if (frame.sender !== this.state.identity.public.fingerprint || frame.recipients.length !== 1) fail("untrusted");
    const plaintext = await openOwnFrame({ wire, identity: this.state.identity, epoch: state.current });
    let decoded: RoomMessage; try { decoded = decodeRoomMessage(plaintext); } catch { fail("untrusted"); }
    const expected = this.host.applicationReceipt(name, inboundDigest);
    if (!expected || Buffer.compare(Buffer.from(encodeRoomMessage(decoded)), Buffer.from(encodeRoomMessage(expected))) !== 0) fail("untrusted");
    assertCurrent(current);
    if (this.host.get(name)?.current.digest !== state.current.digest) fail("state_changed");
    return this.host.transaction(now => {
      assertCurrent(current);
      if (!this.host.isCurrent({ room: frame.room, sender: frame.sender, epoch: frame.epoch, rosterDigest: frame.rosterDigest })) fail("state_changed");
      const incoming = this.host.applicationFor(state.current.room, inboundDigest);
      if (!incoming || !isTerminal(incoming.state) || incoming.sender !== frame.recipients[0]) fail("untrusted");
      this.state.db.query("DELETE FROM outbox WHERE EXISTS (SELECT 1 FROM receipt_outbox r WHERE r.room=outbox.room AND r.receipt_digest=outbox.digest AND r.expires_at<=?)").run(now);
      this.state.db.query("DELETE FROM receipt_outbox WHERE expires_at<=?").run(now);
      const rows = this.state.db.query<{ receipt_digest: string; expires_at: number; state: "dispatching" | "accepted"; wire: Uint8Array | null }, [string, string]>("SELECT r.receipt_digest,r.expires_at,r.state,o.wire FROM receipt_outbox r LEFT JOIN outbox o ON o.room=r.room AND o.digest=r.receipt_digest WHERE r.room=? AND r.inbound_digest=? ORDER BY r.created_at,o.rowid").all(state.current.room, inboundDigest);
      const first = rows[0];
      if (first && rows.some(row => row.expires_at !== first.expires_at)) fail("corrupt");
      const acceptedProof = [...rows].reverse().find(row => row.state === "accepted");
      const same = rows.find(row => row.receipt_digest === frame.digest);
      if (same) {
        if (same.state === "accepted") return { digest: same.receipt_digest, state: "accepted", kind: "receipt", receiptFor: inboundDigest, expiresAt: same.expires_at };
        if (!same.wire || Buffer.compare(Buffer.from(wire), Buffer.from(same.wire))) fail("state_changed");
        return { digest: same.receipt_digest, wire: copy(same.wire), state: "dispatching", kind: "receipt", receiptFor: inboundDigest, expiresAt: same.expires_at };
      }
      const pending = rows.filter(row => row.state === "dispatching" && row.wire);
      if (rows.length && (!options.replaceExisting || first!.expires_at <= now)) {
        const selected = pending[pending.length - 1] ?? rows[rows.length - 1]!;
        if (selected.state === "dispatching") {
          if (!selected.wire) fail("corrupt");
          return { digest: selected.receipt_digest, wire: copy(selected.wire), state: "dispatching", kind: "receipt", receiptFor: inboundDigest, expiresAt: selected.expires_at };
        }
        return { digest: selected.receipt_digest, state: "accepted", kind: "receipt", receiptFor: inboundDigest, expiresAt: selected.expires_at };
      }
      if (options.replaceExisting && pending.length) {
        for (const row of pending) {
          this.state.db.query("DELETE FROM outbox WHERE room=? AND digest=?").run(state.current.room, row.receipt_digest);
          this.state.db.query("DELETE FROM receipt_outbox WHERE room=? AND receipt_digest=?").run(state.current.room, row.receipt_digest);
        }
      }
      const proofCount = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM receipt_outbox WHERE room=?").get(state.current.room)?.n ?? 0;
      if (proofCount >= ROOM_APPLICATION_RETENTION.aliasesPerRoom) {
        if (acceptedProof) return { digest: acceptedProof.receipt_digest, state: "accepted", kind: "receipt", receiptFor: inboundDigest, expiresAt: acceptedProof.expires_at };
        fail("limit");
      }
      const count = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM outbox WHERE room=?").get(state.current.room)?.n ?? 0;
      const bytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(wire)+length(roster)),0) AS n FROM outbox").get()?.n ?? 0;
      if (count >= ROOM_STORE_LIMITS.outboxPerRoom || bytes + wire.length + state.wire.length > ROOM_STORE_LIMITS.outboxBytes) {
        if (acceptedProof) return { digest: acceptedProof.receipt_digest, state: "accepted", kind: "receipt", receiptFor: inboundDigest, expiresAt: acceptedProof.expires_at };
        fail("limit");
      }
      const expires = first?.expires_at ?? now + options.ttlMs;
      if (!Number.isSafeInteger(expires)) fail("invalid");
      this.state.db.query("INSERT INTO outbox(room,digest,wire,roster,state) VALUES(?,?,?,?,'dispatching')").run(frame.room, frame.digest, wire, state.wire);
      this.state.db.query("INSERT INTO receipt_outbox(room,inbound_digest,receipt_digest,created_at,expires_at,state,recipient,epoch,roster_digest) VALUES(?,?,?,?,?,'dispatching',?,?,?)").run(frame.room, inboundDigest, frame.digest, now, expires, frame.recipients[0]!, frame.epoch, frame.rosterDigest);
      return { digest: frame.digest, wire: copy(wire), state: "dispatching", kind: "receipt", receiptFor: inboundDigest, expiresAt: expires };
    });
  }
  retireReceiptFor(name: string, inboundDigest: string): boolean {
    const state = this.host.get(name); if (!state || state.left) return false;
    if (!validDigest(inboundDigest)) fail("invalid");
    return this.host.transaction(() => {
      const receipt = this.state.db.query("SELECT 1 FROM receipt_outbox WHERE room=? AND inbound_digest=? LIMIT 1").get(state.current.room, inboundDigest);
      if (!receipt) return false;
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT receipt_digest FROM receipt_outbox WHERE room=? AND inbound_digest=?)").run(state.current.room, state.current.room, inboundDigest);
      this.state.db.query("DELETE FROM receipt_outbox WHERE room=? AND inbound_digest=?").run(state.current.room, inboundDigest);
      return true;
    });
  }
  /** Broker storage ends this receipt attempt's local replay responsibility. */
  retireStoredReceipt(name: string, receiptDigest: string): boolean {
    const state = this.host.get(name); if (!state || state.left) return false;
    if (!validDigest(receiptDigest)) fail("invalid");
    return this.host.transaction(() => {
      const row = this.state.db.query("SELECT 1 FROM receipt_outbox WHERE room=? AND receipt_digest=? AND state='accepted'").get(state.current.room, receiptDigest);
      if (!row) return false;
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest=?").run(state.current.room, receiptDigest);
      this.state.db.query("DELETE FROM receipt_outbox WHERE room=? AND receipt_digest=?").run(state.current.room, receiptDigest);
      return true;
    });
  }
  expireReceipts(name: string): string[] {
    const state = this.host.get(name); if (!state || state.left) return [];
    return this.host.transaction(now => {
      const rows = this.state.db.query<{ inbound_digest: string }, [string, number]>("SELECT DISTINCT inbound_digest FROM receipt_outbox WHERE room=? AND expires_at<=? ORDER BY inbound_digest").all(state.current.room, now);
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT receipt_digest FROM receipt_outbox WHERE room=? AND expires_at<=?)").run(state.current.room, state.current.room, now);
      this.state.db.query("DELETE FROM receipt_outbox WHERE room=? AND expires_at<=?").run(state.current.room, now);
      return rows.map(row => row.inbound_digest);
    });
  }
  /** Recheck retained intent immediately before a delayed transport send. */
  applicationSendable(name: string, frameDigest: string): boolean {
    const state = this.host.get(name); if (!state || state.left || !validDigest(frameDigest)) return false;
    const now = this.host.now();
    return !!this.state.db.query("SELECT 1 FROM application_attempts t JOIN application_outbox a ON a.room=t.room AND a.delivery_id=t.delivery_id JOIN outbox o ON o.room=t.room AND o.digest=t.digest WHERE t.room=? AND t.digest=? AND a.state IN ('dispatching','accepted') AND a.disposition IS NULL AND a.expires_at>?")
      .get(state.current.room, frameDigest, now);
  }
  async outgoingMessage(name: string, application: string, current?: () => boolean): Promise<RoomMessage | undefined> {
    if (!validUuid(application)) fail("invalid");
    assertCurrent(current);
    const state = this.host.applicationRoom(name, current), now = this.host.now();
    const row = this.state.db.query<OutgoingRow, [string, string, number]>("SELECT * FROM application_outbox WHERE room=? AND application=? AND state IN ('dispatching','accepted') AND disposition IS NULL AND expires_at>? ORDER BY rowid DESC LIMIT 1").get(state.current.room, application, now);
    if (!row || row.disposition !== null || row.state !== "dispatching" && row.state !== "accepted" || now >= row.expires_at) return undefined;
    const sealed = this.state.db.query<{ digest: string; wire: Uint8Array; roster: Uint8Array }, [string, string]>("SELECT a.digest,o.wire,o.roster FROM application_attempts a JOIN outbox o ON o.room=a.room AND o.digest=a.digest WHERE a.room=? AND a.delivery_id=? ORDER BY a.created_at DESC,o.rowid DESC LIMIT 1").get(row.room, row.delivery_id);
    if (!sealed) return undefined;
    const frame = decodeFrame(sealed.wire), installed = decodeRoster(state.wire);
    if (await digest(sealed.wire) !== sealed.digest || frame.room !== state.current.room || frame.sender !== this.state.identity.public.fingerprint
      || frame.recipients.length !== 1 || frame.recipients[0] !== row.recipient) fail("corrupt");
    const selected = frame.epoch === state.current.epoch ? state.current
      : state.previous && now < state.previous.expiresAt && frame.epoch === state.previous.epoch.epoch ? state.previous.epoch : undefined;
    if (!selected) fail("state_changed");
    const epoch = await acceptRoomEpoch({ wire: sealed.roster, identity: this.state.identity, pin: { room: state.current.room, owner: installed.owner, minEpoch: selected.epoch, digest: selected.digest } });
    if (epoch.epoch !== selected.epoch || epoch.digest !== selected.digest) fail("state_changed");
    const plaintext = await openOwnFrame({ wire: sealed.wire, identity: this.state.identity, epoch });
    let message: RoomMessage; try { message = decodeRoomMessage(plaintext); } catch { fail("corrupt"); }
    if (message.type !== "chat" || message.envelope.id !== row.application || message.envelope.to !== row.peer) fail("corrupt");
    if (row.content_hash !== null && await digest(encodeRoomMessage(message)) !== row.content_hash) fail("corrupt");
    assertCurrent(current);
    const latest = this.host.get(name), latestRow = this.state.db.query<{ state: RoomOutgoing["state"]; disposition: string | null; expires_at: number }, [string, string, string]>("SELECT state,disposition,expires_at FROM application_outbox WHERE room=? AND delivery_id=? AND application=?").get(row.room, row.delivery_id, application);
    if (!latest || latest.left || latest.current.digest !== state.current.digest || !latestRow
      || latestRow.disposition !== null || latestRow.state !== "dispatching" && latestRow.state !== "accepted" || this.host.now() >= latestRow.expires_at
      || !this.state.db.query("SELECT 1 FROM outbox WHERE room=? AND digest=?").get(row.room, sealed.digest)) return undefined;
    return message;
  }
  applicationOutbox(name: string, activeOnly = false): RoomOutgoing[] {
    const state = this.host.get(name); if (!state) return [];
    const filter = activeOnly ? " AND state IN ('dispatching','accepted','needs_review') AND disposition IS NULL" : "";
    return this.state.db.query<OutgoingRow, [string]>(`SELECT * FROM application_outbox WHERE room=?${filter} ORDER BY rowid`).all(state.current.room).map(outgoing);
  }
  /** Sealed, unresolved intents that a person must see before changing the epoch. */
  rotationPending(name: string): RoomOutgoing[] {
    return this.applicationOutbox(name, true).filter(row => row.state === "dispatching" || row.state === "accepted");
  }
}
