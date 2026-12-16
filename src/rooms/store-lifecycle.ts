// Enrollment, epoch install and sequence reservation of `RoomStore` (#1830 S7d), moved here from store.ts without behaviour changes.
import type { InviteRow, RoomState, RoomStoreHost, RoomStoreState } from "./store-types.ts";
import type { ReplayCommit, ReplayPort, RoomMember, SequenceBinding, VerifiedEpoch } from "./wire.ts";
import type { RoomMessage } from "./application.ts";
import { Database } from "bun:sqlite";
import { GRACE_MS, ROOM_APPLICATION_RETENTION, ROOM_STORE_LIMITS, RoomFreshChatCapacityError, RoomUnmatchedReceiptError, assertCurrent, copy, digest, fail, named, validSelection } from "./store-types.ts";
import { acceptJoin, acceptRoomEpoch, brokerUrl, createRoomEpoch, decodeInvite, decodeJoin, decodeRoster, positiveU64, roomMembers } from "./wire.ts";
import { decodeRoomMessage } from "./application.ts";

/** Enrollment, epoch install and sequence reservation of `RoomStore`; shared fields live on `RoomStoreState`, everything else on `RoomStoreHost`. */
export class StoreLifecycle {
  constructor(private readonly state: RoomStoreState, private readonly host: RoomStoreHost) {}

  /** Pending enrollment is explicit local person authority; a roster can never establish its own owner pin. */
  savePendingJoin(name: string, input: { invite: Uint8Array; request: Uint8Array; selection?: string }): void {
    named(name); if (!validSelection(input.selection)) fail("invalid");
    const invite = decodeInvite(input.invite), request = decodeJoin(input.request);
    if (request.member.fingerprint !== this.state.identity.public.fingerprint || request.member.signingKey !== this.state.identity.public.signingKey || request.member.agreementKey !== this.state.identity.public.agreementKey || request.room !== invite.room || request.owner !== invite.owner || request.inviteId !== invite.inviteId || this.state.rooms.has(name)) fail("untrusted");
    this.host.transaction(now => {
      if (now > invite.expiresAt + 600000) fail("untrusted");
      for (const row of this.state.db.query<{ name: string; invite: Uint8Array }, []>("SELECT name,invite FROM pending_joins LIMIT 65").all()) {
        if (now > decodeInvite(row.invite).expiresAt + 600000) this.state.db.query("DELETE FROM pending_joins WHERE name=?").run(row.name);
      }
      const old = this.state.db.query<{ invite: Uint8Array; request: Uint8Array }, [string]>("SELECT invite,request FROM pending_joins WHERE name=?").get(name);
      if (old) {
        if (Buffer.compare(Buffer.from(old.invite), Buffer.from(input.invite)) || Buffer.compare(Buffer.from(old.request), Buffer.from(input.request))) fail("state_changed");
        return;
      }
      if ((this.state.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM pending_joins").get()?.n ?? 0) >= ROOM_STORE_LIMITS.pendingJoins) fail("limit");
      this.state.db.query("INSERT INTO pending_joins(name,invite,request,selection) VALUES(?,?,?,?)").run(name, input.invite, input.request, input.selection ?? null);
    });
  }
  cancelPendingJoin(name: string): void {
    named(name);
    this.host.transaction(() => { this.state.db.query("DELETE FROM pending_joins WHERE name=?").run(name); });
  }
  pendingJoin(name: string): { invite: Uint8Array; request: Uint8Array; selection?: string } | undefined {
    this.host.now(); named(name);
    const row = this.state.db.query<{ invite: Uint8Array; request: Uint8Array; selection: string | null }, [string]>("SELECT invite,request,selection FROM pending_joins WHERE name=?").get(name);
    return row ? { invite: copy(row.invite), request: copy(row.request), ...(row.selection !== null ? { selection: row.selection } : {}) } : undefined;
  }
  prepareInstall(name: string, broker: string, wire: Uint8Array, expectedDigest: string | null): { previous?: RoomState; pin: { room: string; owner: string; minEpoch: string; digest?: string } } {
    named(name); if (brokerUrl(broker) !== broker) fail("invalid");
    const previous = this.state.rooms.get(name), roster = decodeRoster(wire);
    if ((previous?.current.digest ?? null) !== expectedDigest || (previous && (previous.current.room !== roster.room || previous.broker !== broker))) fail("state_changed");
    if (previous) return { previous, pin: { room: previous.current.room, owner: decodeRoster(previous.wire).owner, minEpoch: previous.current.epoch, digest: previous.current.digest } };
    if (roster.owner !== this.state.identity.public.fingerprint) {
      const pending = this.pendingJoin(name); if (!pending) fail("untrusted");
      const invite = decodeInvite(pending.invite);
      if (invite.room !== roster.room || invite.owner !== roster.owner || invite.broker !== broker) fail("untrusted");
    }
    if (this.host.byRoom(roster.room)) fail("untrusted");
    return { pin: { room: roster.room, owner: roster.owner, minEpoch: "0" } };
  }
  commitInstall(name: string, broker: string, wire: Uint8Array, current: VerifiedEpoch, previous: RoomState | undefined, now: number): RoomState {
    const live = this.state.rooms.get(name);
    if ((live?.current.digest ?? null) !== (previous?.current.digest ?? null) || (live?.left ?? false) !== (previous?.left ?? false)) fail("state_changed");
    if (!previous && this.state.rooms.size >= ROOM_STORE_LIMITS.rooms) fail("limit");
    const same = previous?.current.digest === current.digest;
    const prior = same ? previous?.previous : previous && BigInt(previous.current.epoch) + 1n === BigInt(current.epoch) ? { epoch: previous.current, expiresAt: now + GRACE_MS } : undefined;
    if (prior && !Number.isSafeInteger(prior.expiresAt)) fail("invalid");
    const priorWire = same ? this.state.db.query<{ previous_wire: Uint8Array | null }, [string]>("SELECT previous_wire FROM rooms WHERE name=?").get(name)?.previous_wire : previous?.wire;
    const next: RoomState = { name, broker, current, wire: copy(wire), ...(prior ? { previous: prior } : {}), left: false };
    this.state.db.query(`INSERT INTO rooms(name,room,broker,owner,epoch,digest,wire,previous_wire,previous_digest,previous_epoch,previous_expires,left) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)
      ON CONFLICT(name) DO UPDATE SET epoch=excluded.epoch,digest=excluded.digest,wire=excluded.wire,previous_wire=excluded.previous_wire,previous_digest=excluded.previous_digest,previous_epoch=excluded.previous_epoch,previous_expires=excluded.previous_expires,left=0`)
      .run(name, current.room, broker, decodeRoster(wire).owner, current.epoch, current.digest, wire, prior ? priorWire! : null, prior?.epoch.digest ?? null, prior?.epoch.epoch ?? null, prior?.expiresAt ?? null);
    this.state.db.query("DELETE FROM pending_joins WHERE name=?").run(name);
    if (previous && !same) {
      // Epoch adoption and the old sealed intents' send fence commit together.
      // The local Bus names the rotation; no new signed receipt reason is introduced.
      this.state.db.query("UPDATE application_outbox SET state='needs_review',reason='boundary_refused' WHERE room=? AND state IN ('dispatching','accepted') AND disposition IS NULL").run(current.room);
      this.state.db.query("DELETE FROM outbox WHERE room=? AND digest IN (SELECT t.digest FROM application_attempts t JOIN application_outbox a ON a.room=t.room AND a.delivery_id=t.delivery_id WHERE t.room=? AND a.state='needs_review' AND a.reason='boundary_refused')").run(current.room, current.room);
    }
    return next;
  }
  async install(input: { name: string; broker: string; wire: Uint8Array; expectedDigest: string | null; current?: () => boolean; reactivate?: boolean }): Promise<RoomState> {
    const wire = copy(input.wire), { previous, pin } = this.prepareInstall(input.name, input.broker, wire, input.expectedDigest);
    if (previous?.left && input.reactivate !== true) fail("state_changed");
    const current = await acceptRoomEpoch({ wire, identity: this.state.identity, pin });
    const next = this.host.transaction(now => {
      assertCurrent(input.current);
      if (this.state.rooms.get(input.name)?.left && input.reactivate !== true) fail("state_changed");
      return this.commitInstall(input.name, input.broker, wire, current, previous, now);
    });
    this.state.rooms.set(input.name, next); return this.host.snapshot(next);
  }
  async rotate(name: string, members: RoomMember[], expectedDigest: string, current?: () => boolean): Promise<RoomState> {
    const previous = this.host.get(name);
    if (!previous || previous.left || previous.current.digest !== expectedDigest || decodeRoster(previous.wire).owner !== this.state.identity.public.fingerprint) fail("untrusted");
    const candidate = await createRoomEpoch({ owner: this.state.identity, members: structuredClone(members), previous: previous.current });
    return this.install({ name, broker: previous.broker, wire: candidate.wire, expectedDigest, ...(current ? { current } : {}) });
  }
  leave(name: string): void {
    const previous = this.host.get(name); if (!previous) fail("untrusted");
    this.host.transaction(() => this.state.db.query("UPDATE rooms SET left=1 WHERE name=?").run(name));
    this.state.rooms.set(name, { ...previous, left: true });
  }
  async saveInvite(name: string, wire: Uint8Array, current?: () => boolean): Promise<void> {
    const state = this.host.get(name), invite = decodeInvite(wire);
    if (!state || state.left || decodeRoster(state.wire).owner !== this.state.identity.public.fingerprint || invite.owner !== this.state.identity.public.fingerprint || invite.room !== state.current.room || invite.broker !== state.broker) fail("untrusted");
    wire = copy(wire);
    const hash = await digest(wire);
    this.host.transaction(now => {
      assertCurrent(current);
      if (invite.expiresAt <= now || this.state.rooms.get(name)?.current.digest !== state.current.digest || this.state.rooms.get(name)?.left) fail("untrusted");
      this.state.db.query("DELETE FROM invites WHERE expires<=?").run(now);
      if ((this.state.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM invites").get()?.n ?? 0) >= ROOM_STORE_LIMITS.invites) fail("limit");
      this.state.db.query("INSERT INTO invites(name,id,wire,digest,expires) VALUES(?,?,?,?,?)").run(name, invite.inviteId, wire, hash, invite.expiresAt);
    });
  }
  async enroll(name: string, request: Uint8Array, current?: () => boolean): Promise<RoomState> {
    const previous = this.host.get(name), joinRequest = decodeJoin(request);
    const invite = this.state.db.query<InviteRow, [string, string]>("SELECT * FROM invites WHERE name=? AND id=?").get(name, joinRequest.inviteId);
    if (!previous || previous.left || !invite || decodeRoster(previous.wire).owner !== this.state.identity.public.fingerprint) fail("untrusted");
    let next: RoomState | undefined;
    await acceptJoin({ issuedInvite: copy(invite.wire), wire: copy(request), owner: this.state.identity, nowMs: this.host.now(), enrollment: { consume: async claim => {
      const members = roomMembers(previous.current);
      if (members.some(x => x.fingerprint === claim.member.fingerprint)) {
        assertCurrent(current);
        const stored = this.state.db.query<{ request_digest: string | null }, [string]>("SELECT request_digest FROM invites WHERE id=?").get(claim.inviteId);
        return stored?.request_digest === claim.requestDigest ? "duplicate" : "refused";
      }
      // A consumed invitation never re-enrolls a subsequently revoked member.
      if (invite.request_digest !== null || claim.room !== previous.current.room || claim.owner !== this.state.identity.public.fingerprint) return "refused";
      const candidate = await createRoomEpoch({ owner: this.state.identity, members: [...members, claim.member], previous: previous.current });
      next = this.host.transaction(now => {
        assertCurrent(current);
        const stored = this.state.db.query<InviteRow, [string]>("SELECT * FROM invites WHERE id=?").get(claim.inviteId);
        if (!stored || stored.name !== name || stored.digest !== claim.inviteDigest || stored.expires !== claim.expiresAt || now >= stored.expires || stored.request_digest !== null) fail("state_changed");
        const state = this.commitInstall(name, previous.broker, candidate.wire, candidate.epoch, previous, now);
        this.state.db.query("UPDATE invites SET request_digest=? WHERE id=?").run(claim.requestDigest, claim.inviteId);
        return state;
      });
      this.state.rooms.set(name, next); return "accepted";
    } } });
    return this.host.snapshot(next ?? this.state.rooms.get(name)!);
  }
  isCurrent(binding: SequenceBinding): boolean {
    this.host.now(); const state = this.host.byRoom(binding.room);
    return !!state && !state.left && binding.sender === this.state.identity.public.fingerprint && state.current.epoch === binding.epoch && state.current.digest === binding.rosterDigest;
  }
  reserve(binding: SequenceBinding): string {
    return this.host.transaction(() => {
      if (!this.host.isCurrent(binding)) fail("state_changed");
      const row = this.state.db.query<{ seq: string }, [string]>("SELECT seq FROM counters WHERE room=?").get(binding.room);
      const seq = positiveU64(String(BigInt(row?.seq ?? "0") + 1n));
      this.state.db.query("INSERT INTO counters(room,seq) VALUES(?,?) ON CONFLICT(room) DO UPDATE SET seq=excluded.seq").run(binding.room, seq);
      return seq;
    });
  }
  accept(input: ReplayCommit): Awaited<ReturnType<ReplayPort["accept"]>> {
    return this.host.transaction<Awaited<ReturnType<ReplayPort["accept"]>>>(now => {
      const state = this.host.byRoom(input.room);
      if (!state || state.left || input.recipient !== this.state.identity.public.fingerprint || state.current.epoch !== input.expectedCurrentEpoch || state.current.digest !== input.expectedCurrentDigest) return { status: "trust_changed" };
      const selected = input.frameEpoch === state.current.epoch ? state.current : state.previous?.epoch;
      if (!selected || selected.epoch !== input.frameEpoch || selected.digest !== input.selectedRosterDigest) return { status: "trust_changed" };
      if (selected !== state.current && (!state.previous || state.previous.expiresAt !== input.previousExpiresAt || now >= state.previous.expiresAt)) return { status: "trust_changed" };
      const currentMembers = roomMembers(state.current), oldMembers = roomMembers(selected);
      for (const fp of [input.sender, input.recipient]) {
        const current = currentMembers.find(x => x.fingerprint === fp), old = oldMembers.find(x => x.fingerprint === fp);
        if (!current || !old || current.signingKey !== old.signingKey || current.agreementKey !== old.agreementKey) return { status: "trust_changed" };
      }
      positiveU64(input.seq);
      const known = this.state.db.query<{ digest: string }, [string, string, string]>("SELECT digest FROM inbox WHERE room=? AND sender=? AND seq=?").get(input.room, input.sender, input.seq);
      if (known) return { status: known.digest === input.frameDigest ? "duplicate" : "conflict" };
      // An application alias was committed only after crypto replay accepted these exact bytes.
      // Keep its duplicate proof after bounded inbox pruning, without advancing the sender floor.
      const alias = this.state.db.query("SELECT 1 FROM application_frames f JOIN applications a ON a.room=f.room AND a.sender=f.sender AND a.application=f.application WHERE f.room=? AND f.sender=? AND f.digest=? AND (a.state NOT IN ('completed','failed_safe','disposed') OR a.settled_at>? OR EXISTS (SELECT 1 FROM person_inbox p WHERE p.room=a.room AND p.sender=a.sender AND p.application=a.application))")
        .get(input.room, input.sender, input.frameDigest, now - ROOM_APPLICATION_RETENTION.settledMs);
      if (alias) return { status: "duplicate" };
      const floor = this.state.db.query<{ seq: string; digest: string }, [string, string]>("SELECT seq,digest FROM floors WHERE room=? AND sender=?").get(input.room, input.sender);
      if (floor && BigInt(input.seq) <= BigInt(floor.seq)) return { status: input.seq === floor.seq ? floor.digest === input.frameDigest ? "duplicate" : "conflict" : "stale" };
      if (!floor && (this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM floors WHERE room=?").get(input.room)?.n ?? 0) >= ROOM_STORE_LIMITS.floorsPerRoom) fail("limit");
      if (!(input.plaintext instanceof Uint8Array) || input.plaintext.length > 65536) fail("limit");
      const count = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM inbox WHERE room=? AND plaintext IS NOT NULL AND receipt_reserve=0").get(input.room)?.n ?? 0;
      const size = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(plaintext)),0) AS n FROM inbox WHERE receipt_reserve=0").get()?.n ?? 0;
      let reserved = false;
      if (count >= ROOM_STORE_LIMITS.inboxPerRoom || size + input.plaintext.length > ROOM_STORE_LIMITS.inboxBytes) {
        let message: RoomMessage | undefined;
        try { message = decodeRoomMessage(input.plaintext); } catch { /* Malformed or non-application payloads get no capacity retirement proof. */ }
        if (message?.type === "chat") throw new RoomFreshChatCapacityError();
        const receipt = input.plaintext.length <= ROOM_STORE_LIMITS.receiptReserveBytes && message?.type === "receipt" ? message : undefined;
        if (!receipt) fail("limit");
        const matched = this.state.db.query("SELECT 1 FROM application_outbox WHERE room=? AND digest=? AND application=? AND peer=? AND recipient=? AND state IN ('dispatching','accepted','needs_review') AND disposition IS NULL")
          .get(input.room, receipt.frame, receipt.application, receipt.peer, input.sender);
        if (!matched) throw new RoomUnmatchedReceiptError();
        const pending = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM inbox WHERE room=? AND plaintext IS NOT NULL AND receipt_reserve=1").get(input.room)?.n ?? 0;
        const bytes = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(plaintext)),0) AS n FROM inbox WHERE receipt_reserve=1").get()?.n ?? 0;
        if (pending >= ROOM_STORE_LIMITS.receiptReservePerRoom || bytes + input.plaintext.length > ROOM_STORE_LIMITS.rooms * ROOM_STORE_LIMITS.receiptReservePerRoom * ROOM_STORE_LIMITS.receiptReserveBytes) fail("limit");
        reserved = true;
      }
      const gap = String(BigInt(input.seq) - BigInt(floor?.seq ?? "0") - 1n);
      this.state.db.query("INSERT INTO inbox(room,sender,seq,digest,plaintext,gap,receipt_reserve,received_at) VALUES(?,?,?,?,?,?,?,?)").run(input.room, input.sender, input.seq, input.frameDigest, input.plaintext, gap, reserved ? 1 : 0, now);
      this.state.db.query("INSERT INTO floors(room,sender,seq,digest) VALUES(?,?,?,?) ON CONFLICT(room,sender) DO UPDATE SET seq=excluded.seq,digest=excluded.digest").run(input.room, input.sender, input.seq, input.frameDigest);
      return { status: "accepted", gap };
    });
  }
}
