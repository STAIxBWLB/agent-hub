// The machine and person inboxes of `RoomStore` (#1830 S7d), moved here from store.ts without behaviour changes.
import type { PersonInboxRow, RoomInboxEntry, RoomPersonInboxAdmission, RoomPersonInboxItem, RoomPersonInboxMeta, RoomStoreHost, RoomStoreState } from "./store-types.ts";
import type { RoomReceiptReason } from "./application.ts";
import { Database } from "bun:sqlite";
import { ROOM_PERSON_INBOX_LIMITS, ROOM_STORE_LIMITS, assertCurrent, copy, digest, fail, isTerminal, named, validDigest, validOutcome, validUuid } from "./store-types.ts";
import { USER } from "../hub/envelope.ts";
import { decodeRoomMessage, encodeRoomMessage } from "./application.ts";
import { roomMembers } from "./wire.ts";
import { sha256 } from "./crypto.ts";

/** The machine and person inboxes of `RoomStore`; shared fields live on `RoomStoreState`, everything else on `RoomStoreHost`. */
export class StoreInbox {
  constructor(private readonly state: RoomStoreState, private readonly host: RoomStoreHost) {}

  personMeta(row: PersonInboxRow): RoomPersonInboxMeta {
    const state = this.host.byRoom(row.room); if (!state) fail("corrupt");
    return { id: row.id, name: state.name, room: row.room, sender: row.sender, from: row.from_peer,
      receivedAt: row.received_at, expiresAt: row.expires_at, bytes: row.bytes, state: row.state };
  }
  prunePersonInbox(now: number): void {
    const expired = this.state.db.query("UPDATE person_inbox SET body=NULL,state='expired',settled_at=expires_at WHERE state='unread' AND expires_at<=?").run(now).changes;
    const removed = this.state.db.query("DELETE FROM person_inbox WHERE state!='unread' AND settled_at<=?").run(now - ROOM_PERSON_INBOX_LIMITS.ttlMs).changes;
    if (expired > 0 || removed > 0) this.state.pendingPersonPurge = true;
    for (const state of this.state.rooms.values()) {
      const capped = this.state.db.query("DELETE FROM person_inbox WHERE room=? AND state!='unread' AND id NOT IN (SELECT id FROM person_inbox WHERE room=? AND state!='unread' ORDER BY settled_at DESC,id DESC LIMIT ?)")
        .run(state.current.room, state.current.room, ROOM_PERSON_INBOX_LIMITS.stubsPerRoom).changes;
      if (capped > 0) this.state.pendingPersonPurge = true;
    }
  }
  expirePersonInbox(): boolean {
    const now = this.host.now();
    // Idle ticks inspect indexed metadata only, with no transaction or durable clock write.
    const due = this.state.db.query("SELECT 1 FROM person_inbox WHERE (state='unread' AND expires_at<=?) OR (state!='unread' AND settled_at<=?) LIMIT 1").get(now, now - ROOM_PERSON_INBOX_LIMITS.ttlMs);
    if (due || this.state.db.query("SELECT room FROM person_inbox WHERE state!='unread' GROUP BY room HAVING COUNT(*)>1000 LIMIT 1").get()) this.host.transaction(current => this.host.prunePersonInbox(current));
    // Indirect cleanup (show/admission/capacity) reports its committed wake once,
    // even when this tick has nothing left to prune. No body or clock write is needed.
    const purged = this.state.pendingPersonPurge; this.state.pendingPersonPurge = false;
    return purged;
  }
  /** A person inbox and its immutable admission receipt commit together. No Bus or network effect occurs here. */
  admitPersonInbox(name: string, digestValue: string, current?: () => boolean): RoomPersonInboxAdmission {
    const state = this.host.applicationRoom(name, current);
    if (!validDigest(digestValue)) fail("invalid");
    return this.host.transaction(now => {
      const latest = this.host.applicationRoom(name, current);
      if (latest.current.digest !== state.current.digest) fail("state_changed");
      this.host.prunePersonInbox(now);
      const row = this.host.applicationFor(state.current.room, digestValue);
      if (!row || row.peer !== USER) fail("untrusted");
      if (isTerminal(row.state)) {
        if (!validOutcome(row.state, row.reason, row.peer)) fail("corrupt");
        const existing = this.state.db.query<{ id: string }, [string, string, string]>("SELECT id FROM person_inbox WHERE room=? AND sender=? AND application=?").get(row.room, row.sender, row.application);
        return { state: row.reason === "inbox_admitted" ? "duplicate" : "refused", reason: row.reason!, ...(existing ? { id: existing.id } : {}) };
      }
      if (row.state !== "pending" || row.primary_digest !== digestValue) fail("state_changed");
      const entry = this.state.db.query<{ plaintext: Uint8Array; received_at: number | null }, [string, string, string]>("SELECT plaintext,received_at FROM inbox WHERE room=? AND digest=? AND sender=? AND plaintext IS NOT NULL").get(row.room, digestValue, row.sender);
      if (!entry) fail("untrusted");
      const message = decodeRoomMessage(entry.plaintext);
      if (message.type !== "chat" || message.envelope.to !== USER || message.envelope.id !== row.application || message.envelope.trace !== row.trace || message.envelope.hop !== row.hop
        || new Bun.CryptoHasher("sha256").update(encodeRoomMessage(message)).digest("base64url") !== row.content_hash) fail("untrusted");
      const member = roomMembers(latest.current).find(value => value.fingerprint === row.sender);
      if (!member || (message.envelope.from !== USER && !member.exposedPeers.includes(message.envelope.from))) fail("untrusted");
      const bytes = Buffer.byteLength(message.envelope.body, "utf8"), received = entry.received_at;
      let reason: RoomReceiptReason | undefined;
      if (received === null) reason = "inbox_age_unavailable";
      else if (!Number.isSafeInteger(received) || received <= 0 || received > now || !Number.isSafeInteger(received + ROOM_PERSON_INBOX_LIMITS.ttlMs)) fail("corrupt");
      else if (received + ROOM_PERSON_INBOX_LIMITS.ttlMs <= now) reason = "inbox_expired";
      else if (bytes > ROOM_PERSON_INBOX_LIMITS.bodyBytes) reason = "inbox_oversize";
      else {
        const unread = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM person_inbox WHERE room=? AND state='unread'").get(row.room)?.n ?? 0;
        const retained = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(body)),0) AS n FROM person_inbox WHERE body IS NOT NULL").get()?.n ?? 0;
        if (unread >= ROOM_PERSON_INBOX_LIMITS.unreadPerRoom || retained + entry.plaintext.byteLength > ROOM_PERSON_INBOX_LIMITS.globalBytes) reason = "inbox_full";
      }
      assertCurrent(current);
      if (reason) {
        this.host.finishApplication(name, digestValue, "failed_safe", reason, current);
        return { state: "refused", reason };
      }
      const id = crypto.randomUUID();
      this.state.db.query("INSERT INTO person_inbox(id,room,sender,application,primary_digest,from_peer,received_at,expires_at,bytes,body,state) VALUES(?,?,?,?,?,?,?,?,?,?,'unread')")
        .run(id, row.room, row.sender, row.application, digestValue, `${message.envelope.from}@${member.label}`, received!, received! + ROOM_PERSON_INBOX_LIMITS.ttlMs, bytes, entry.plaintext);
      this.state.db.query("UPDATE applications SET state='completed',reason='inbox_admitted',settled_at=? WHERE room=? AND sender=? AND application=?").run(now, row.room, row.sender, row.application);
      this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE room=? AND digest IN (SELECT digest FROM application_frames WHERE room=? AND sender=? AND application=?)").run(row.room, row.room, row.sender, row.application);
      this.host.pruneInbox(row.room);
      return { state: "admitted", reason: "inbox_admitted", id };
    });
  }
  listPersonInbox(name?: string): RoomPersonInboxMeta[] {
    this.host.assertOpen(); const now = this.host.now();
    const state = name === undefined ? undefined : this.host.get(named(name));
    if (name !== undefined && !state) return [];
    const rows = state ? this.state.db.query<PersonInboxRow, [string]>("SELECT id,room,sender,application,primary_digest,from_peer,received_at,expires_at,bytes,state,settled_at FROM person_inbox WHERE room=? ORDER BY received_at,id LIMIT 1101").all(state.current.room)
      : this.state.db.query<PersonInboxRow, []>("SELECT id,room,sender,application,primary_digest,from_peer,received_at,expires_at,bytes,state,settled_at FROM person_inbox ORDER BY received_at,id LIMIT 1101").all();
    // ponytail: one complete bounded room (1100 rows), no global truncation. Add versioned pagination if global inventory is required.
    if (rows.length > 1100) fail("inbox_list_limit");
    // Metadata projection never loads a body; callers cannot infer a fresh unread TTL from a stale row.
    return rows.map(row => this.personMeta(row.state === "unread" && row.expires_at <= now ? { ...row, state: "expired" } : row));
  }
  readPersonInbox(id: string, current: () => boolean): RoomPersonInboxItem | undefined {
    if (typeof current !== "function") fail("untrusted"); assertCurrent(current);
    if (!validUuid(id)) fail("invalid");
    return this.host.transaction(now => {
      assertCurrent(current); this.host.prunePersonInbox(now);
      const row = this.state.db.query<PersonInboxRow, [string]>("SELECT * FROM person_inbox WHERE id=?").get(id);
      if (!row) return undefined;
      const item: RoomPersonInboxItem = this.personMeta(row);
      if (row.body !== null) {
        const message = decodeRoomMessage(row.body); if (message.type !== "chat") fail("corrupt"); item.body = message.envelope.body;
      }
      assertCurrent(current); return item;
    });
  }
  disposePersonInbox(id: string, action: "done" | "discard", current: () => boolean): RoomPersonInboxMeta | undefined {
    if (typeof current !== "function") fail("untrusted"); assertCurrent(current);
    if (!validUuid(id) || action !== "done" && action !== "discard") fail("invalid");
    return this.host.transaction(now => {
      assertCurrent(current); this.host.prunePersonInbox(now);
      const row = this.state.db.query<PersonInboxRow, [string]>("SELECT id,room,sender,application,primary_digest,from_peer,received_at,expires_at,bytes,state,settled_at FROM person_inbox WHERE id=?").get(id);
      if (!row) return undefined;
      const next = action === "done" ? "done" : "discarded";
      if (row.state !== "unread") { if (row.state !== next && row.state !== "expired") fail("state_changed"); return this.personMeta(row); }
      assertCurrent(current);
      this.state.db.query("UPDATE person_inbox SET body=NULL,state=?,settled_at=? WHERE id=?").run(next, now, id);
      this.host.prunePersonInbox(now);
      return this.personMeta({ ...row, body: null, state: next, settled_at: now });
    });
  }
  pendingInbox(name: string): RoomInboxEntry[] {
    const room = this.host.get(name); if (!room) return [];
    return this.state.db.query<{ sender: string; seq: string; digest: string; plaintext: Uint8Array; gap: string }, [string]>("SELECT sender,seq,digest,plaintext,gap FROM inbox WHERE room=? AND plaintext IS NOT NULL ORDER BY rowid").all(room.current.room).map(x => ({ ...x, plaintext: copy(x.plaintext) }));
  }
  pruneInbox(room: string): void {
    this.state.db.query("DELETE FROM inbox WHERE room=? AND plaintext IS NULL AND rowid NOT IN (SELECT rowid FROM inbox WHERE room=? ORDER BY rowid DESC LIMIT ?)")
      .run(room, room, ROOM_STORE_LIMITS.receiptsPerRoom);
  }
  settleInbox(name: string, digestValue: string): void {
    const room = this.host.get(name); if (!room) fail("untrusted");
    this.host.transaction(() => {
      this.state.db.query("UPDATE inbox SET plaintext=NULL WHERE room=? AND digest=?").run(room.current.room, digestValue);
      this.host.pruneInbox(room.current.room);
    });
  }
}
