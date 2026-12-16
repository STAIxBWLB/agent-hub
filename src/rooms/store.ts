/** Machine-local X3 room identity, epoch pins and durable crypto ports. No network or bus effects. */
import type { ApplicationRow, ApplicationState, OutgoingRow, PersonInboxRow, RoomInboxEntry, RoomIncomingApplication, RoomOutboxEntry, RoomOutgoing, RoomOutgoingInput, RoomPersonInboxAdmission, RoomPersonInboxItem, RoomPersonInboxMeta, RoomRefusal, RoomRefusalReason, RoomState, RoomStateMetadata, RoomStoreHost, RoomStoredReceipt } from "./store-types.ts";
import type { HubIdentity } from "./crypto.ts";
import type { ReplayCommit, ReplayPort, RoomMember, SequenceBinding, SequencePort, VerifiedEpoch } from "./wire.ts";
import type { RoomChatEnvelope, RoomMessage, RoomReceiptReason } from "./application.ts";
import type { RoomHealth } from "./health.ts";
import { Database } from "bun:sqlite";
import { PERMANENT_OUTGOING_REFUSALS, ROOM_REFUSAL_REASONS, ROOM_STORE_LIMITS, RoomStoreError, RoomStoreState, assertCurrent, code, copy, digest, fail, named, validDigest } from "./store-types.ts";
import { StoreApplication } from "./store-application.ts";
import { StoreInbox } from "./store-inbox.ts";
import { StoreLifecycle } from "./store-lifecycle.ts";
import { StoreOutbox } from "./store-outbox.ts";
import { StoreValidate } from "./store-validate.ts";
import { decodeRoster, roomMembers } from "./wire.ts";
import { openRoomStore } from "./store-open.ts";
export { ROOM_STORE_LIMITS, ROOM_PERSON_INBOX_LIMITS, ROOM_APPLICATION_RETENTION, RoomStoreError, RoomUnmatchedReceiptError, RoomFreshChatCapacityError, RoomApplicationLimitError } from "./store-types.ts";
export type { RoomState, RoomPersonInboxMeta, RoomPersonInboxItem, RoomOutgoingInput, RoomOutgoing, RoomStoredReceipt, RoomRefusalReason } from "./store-types.ts";

export class RoomStore implements RoomStoreHost {
  readonly sequence: SequencePort;
  readonly replay: ReplayPort;
  private readonly state: RoomStoreState;
  private readonly modValidate: StoreValidate;
  private readonly modLifecycle: StoreLifecycle;
  private readonly modOutbox: StoreOutbox;
  private readonly modApplication: StoreApplication;
  private readonly modInbox: StoreInbox;

  private constructor(state: RoomStoreState) {
    this.state = state;
    this.modValidate = new StoreValidate(state, this);
    this.modLifecycle = new StoreLifecycle(state, this);
    this.modOutbox = new StoreOutbox(state, this);
    this.modApplication = new StoreApplication(state, this);
    this.modInbox = new StoreInbox(state, this);
    this.sequence = { reserve: async input => this.modLifecycle.reserve(input), isCurrent: input => this.modLifecycle.isCurrent(input) };
    this.replay = { accept: async input => this.modLifecycle.accept(input) };
  }

  // The shared state stays readable as instance properties, the shape they had before the split; the daemon and
  // tests reach rooms through a cast, which the compiler cannot check for us.
  get identity(): HubIdentity { return this.state.identity; }
  get rooms(): RoomStoreState["rooms"] { return this.state.rooms; }
  get db(): Database { return this.state.db; }

  static async open(input: { stateDir: string; clock?: () => number }): Promise<RoomStore> {
    return openRoomStore(input, state => new RoomStore(state));
  }

  async validateRows(): Promise<void> { return this.modValidate.validateRows(); }

  async validateApplications(): Promise<void> { return this.modValidate.validateApplications(); }

  lateReceiptProof(row: OutgoingRow): "missing" | "valid" | "invalid" { return this.modValidate.lateReceiptProof(row); }

  async validateReceiptOutbox(): Promise<void> { return this.modValidate.validateReceiptOutbox(); }

  async validatePersonInbox(): Promise<void> { return this.modValidate.validatePersonInbox(); }

  assertOpen(): void { if (this.state.closed) fail("closed"); }
  now(): number {
    this.assertOpen();
    const now = this.state.clock();
    const rawLast = this.state.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key='clock'").get()?.value;
    if (rawLast !== undefined && (typeof rawLast !== "string" || !/^[1-9][0-9]{0,15}$/.test(rawLast))) fail("corrupt");
    const last = Number(rawLast ?? "0");
    if (!Number.isSafeInteger(now) || now < 1 || !Number.isSafeInteger(last)) fail("invalid");
    if (now < last) fail("clock_rollback");
    return now;
  }
  transaction<T>(fn: (now: number) => T): T {
    this.assertOpen();
    const priorPersonPurge = this.state.pendingPersonPurge;
    try { return this.state.db.transaction(() => {
      const now = this.now();
      const result = fn(now);
      this.state.db.query("INSERT INTO meta(key,value) VALUES('clock',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(now));
      return result;
    })(); } catch (e) {
      this.state.pendingPersonPurge = priorPersonPurge; // Includes a successful nested savepoint rolled back by its outer transaction.
      if (e instanceof RoomStoreError) throw e; throw new RoomStoreError(code(e));
    }
  }
  snapshot(value: RoomState): RoomState {
    return { ...value, wire: copy(value.wire), ...(value.previous ? { previous: { ...value.previous } } : {}) };
  }
  /** Loaded identity metadata only. Repeated polling never clones a wire or opens application history. */
  statusMetadata(): RoomStateMetadata[] {
    this.now();
    return [...this.state.rooms.values()].map(value => {
      let epoch = this.state.statusEpochs.get(value.current);
      if (!epoch) {
        epoch = { owner: decodeRoster(value.wire).owner, members: roomMembers(value.current).length };
        this.state.statusEpochs.set(value.current, epoch);
      }
      return { name: value.name, room: value.current.room, owner: epoch.owner, member: this.state.identity.public.fingerprint,
        epoch: value.current.epoch, members: epoch.members, left: value.left };
    });
  }
  list(): RoomState[] { this.now(); return [...this.state.rooms.values()].map(x => this.snapshot(x)); }
  get(name: string): RoomState | undefined { this.now(); const state = this.state.rooms.get(named(name)); return state && this.snapshot(state); }
  byRoom(room: string): RoomState | undefined { return [...this.state.rooms.values()].find(x => x.current.room === room); }
  savePendingJoin(name: string, input: { invite: Uint8Array; request: Uint8Array; selection?: string }): void { return this.modLifecycle.savePendingJoin(name, input); }

  cancelPendingJoin(name: string): void { return this.modLifecycle.cancelPendingJoin(name); }

  pendingJoin(name: string): { invite: Uint8Array; request: Uint8Array; selection?: string } | undefined { return this.modLifecycle.pendingJoin(name); }

  prepareInstall(name: string, broker: string, wire: Uint8Array, expectedDigest: string | null): { previous?: RoomState; pin: { room: string; owner: string; minEpoch: string; digest?: string } } { return this.modLifecycle.prepareInstall(name, broker, wire, expectedDigest); }

  commitInstall(name: string, broker: string, wire: Uint8Array, current: VerifiedEpoch, previous: RoomState | undefined, now: number): RoomState { return this.modLifecycle.commitInstall(name, broker, wire, current, previous, now); }

  async install(input: { name: string; broker: string; wire: Uint8Array; expectedDigest: string | null; current?: () => boolean; reactivate?: boolean }): Promise<RoomState> { return this.modLifecycle.install(input); }

  async rotate(name: string, members: RoomMember[], expectedDigest: string, current?: () => boolean): Promise<RoomState> { return this.modLifecycle.rotate(name, members, expectedDigest, current); }

  leave(name: string): void { return this.modLifecycle.leave(name); }

  async saveInvite(name: string, wire: Uint8Array, current?: () => boolean): Promise<void> { return this.modLifecycle.saveInvite(name, wire, current); }

  async enroll(name: string, request: Uint8Array, current?: () => boolean): Promise<RoomState> { return this.modLifecycle.enroll(name, request, current); }

  isCurrent(binding: SequenceBinding): boolean { return this.modLifecycle.isCurrent(binding); }

  reserve(binding: SequenceBinding): string { return this.modLifecycle.reserve(binding); }

  accept(input: ReplayCommit): Awaited<ReturnType<ReplayPort["accept"]>> { return this.modLifecycle.accept(input); }

  async enqueue(name: string, wire: Uint8Array, current?: () => boolean): Promise<void> { return this.modOutbox.enqueue(name, wire, current); }

  async queueApplication(name: string, wire: Uint8Array, input: RoomOutgoingInput, current?: () => boolean): Promise<RoomOutgoing> { return this.modOutbox.queueApplication(name, wire, input, current); }

  async putOutbox(name: string, wire: Uint8Array, current?: () => boolean, application?: RoomOutgoingInput): Promise<RoomOutgoing | undefined> { return this.modOutbox.putOutbox(name, wire, current, application); }

  outbox(name: string): RoomOutboxEntry[] { return this.modOutbox.outbox(name); }

  markStored(name: string, digestValue: string, seq?: string): void { return this.modOutbox.markStored(name, digestValue, seq); }

  receiptStored(name: string, inboundDigest: string): RoomStoredReceipt | undefined { return this.modOutbox.receiptStored(name, inboundDigest); }

  receiptSendable(name: string, receiptDigest: string): boolean { return this.modOutbox.receiptSendable(name, receiptDigest); }

  async queueReceipt(name: string, inboundDigest: string, wire: Uint8Array, options: { ttlMs: number; replaceExisting?: boolean }, current?: () => boolean): Promise<RoomStoredReceipt> { return this.modOutbox.queueReceipt(name, inboundDigest, wire, options, current); }

  retireReceiptFor(name: string, inboundDigest: string): boolean { return this.modOutbox.retireReceiptFor(name, inboundDigest); }

  retireStoredReceipt(name: string, receiptDigest: string): boolean { return this.modOutbox.retireStoredReceipt(name, receiptDigest); }

  expireReceipts(name: string): string[] { return this.modOutbox.expireReceipts(name); }

  applicationSendable(name: string, frameDigest: string): boolean { return this.modOutbox.applicationSendable(name, frameDigest); }

  async outgoingMessage(name: string, application: string, current?: () => boolean): Promise<RoomMessage | undefined> { return this.modOutbox.outgoingMessage(name, application, current); }

  applicationOutbox(name: string, activeOnly = false): RoomOutgoing[] { return this.modOutbox.applicationOutbox(name, activeOnly); }

  rotationPending(name: string): RoomOutgoing[] { return this.modOutbox.rotationPending(name); }

  quarantineOutgoing(name: string, deliveryId: string): RoomOutgoing | undefined { return this.modApplication.quarantineOutgoing(name, deliveryId); }

  quarantineOutgoingPermanent(name: string, deliveryId: string, reason: (typeof PERMANENT_OUTGOING_REFUSALS)[number] = "boundary_refused", current?: () => boolean): RoomOutgoing | undefined { return this.modApplication.quarantineOutgoingPermanent(name, deliveryId, reason, current); }

  dueApplicationRetries(name: string): RoomOutgoing[] { return this.modApplication.dueApplicationRetries(name); }

  markApplicationStored(name: string, digestValue: string, seq: string): RoomOutgoing | undefined { return this.modApplication.markApplicationStored(name, digestValue, seq); }

  applicationRoom(name: string, current?: () => boolean): RoomState { return this.modApplication.applicationRoom(name, current); }

  applyApplicationReceipt(name: string, receiptFrameDigest: string, current?: () => boolean): RoomOutgoing | undefined { return this.modApplication.applyApplicationReceipt(name, receiptFrameDigest, current); }

  pruneOutgoingHistory(room: string): void { return this.modApplication.pruneOutgoingHistory(room); }

  disposeApplication(name: string, deliveryId: string, action: "completed" | "retry" | "discard", authoritative: true, current: () => boolean): RoomOutgoing | undefined { return this.modApplication.disposeApplication(name, deliveryId, action, authoritative, current); }

  expireApplications(name: string): RoomOutgoing[] { return this.modApplication.expireApplications(name); }

  applicationFor(room: string, digestValue: string): ApplicationRow | undefined { return this.modApplication.applicationFor(room, digestValue); }

  personIdentityRetained(row: Pick<ApplicationRow, "room" | "sender" | "application">, now = this.now()): boolean { return this.modApplication.personIdentityRetained(row, now); }

  deleteSettledApplication(row: ApplicationRow, now = this.now()): void { return this.modApplication.deleteSettledApplication(row, now); }

  applicationCapacity(room: string, now: number, freshIdentity: boolean, retained?: Pick<ApplicationRow, "sender" | "application">): void { return this.modApplication.applicationCapacity(room, now, freshIdentity, retained); }

  async applicationIncoming(name: string, digestValue: string, current?: () => boolean): Promise<{ sender: string; chat: RoomChatEnvelope; contentHash: string; primary: boolean; state: ApplicationState }> { return this.modApplication.applicationIncoming(name, digestValue, current); }

  personMeta(row: PersonInboxRow): RoomPersonInboxMeta { return this.modInbox.personMeta(row); }

  prunePersonInbox(now: number): void { return this.modInbox.prunePersonInbox(now); }

  expirePersonInbox(): boolean { return this.modInbox.expirePersonInbox(); }

  admitPersonInbox(name: string, digestValue: string, current?: () => boolean): RoomPersonInboxAdmission { return this.modInbox.admitPersonInbox(name, digestValue, current); }

  listPersonInbox(name?: string): RoomPersonInboxMeta[] { return this.modInbox.listPersonInbox(name); }

  readPersonInbox(id: string, current: () => boolean): RoomPersonInboxItem | undefined { return this.modInbox.readPersonInbox(id, current); }

  disposePersonInbox(id: string, action: "done" | "discard", current: () => boolean): RoomPersonInboxMeta | undefined { return this.modInbox.disposePersonInbox(id, action, current); }

  claimApplication(name: string, digestValue: string, current?: () => boolean): boolean { return this.modApplication.claimApplication(name, digestValue, current); }

  finishApplication(name: string, digestValue: string, outcome: "completed" | "failed_safe", reason: RoomReceiptReason, current?: () => boolean): void { return this.modApplication.finishApplication(name, digestValue, outcome, reason, current); }

  applicationReceipt(name: string, digestValue: string): RoomMessage | undefined { return this.modApplication.applicationReceipt(name, digestValue); }

  pendingApplications(name: string): { digest: string }[] { return this.modApplication.pendingApplications(name); }

  quarantineApplication(name: string, digestValue: string, current?: () => boolean): void { return this.modApplication.quarantineApplication(name, digestValue, current); }

  incomingApplication(name: string, digestValue: string): RoomIncomingApplication | undefined { return this.modApplication.incomingApplication(name, digestValue); }

  disposeIncoming(name: string, digestValue: string, action: "accept" | "discard", current?: () => boolean): void { return this.modApplication.disposeIncoming(name, digestValue, action, current); }

  applicationStatus(name: string): { pending: number; needsReview: number; rows: RoomIncomingApplication[]; truncated: boolean } { return this.modApplication.applicationStatus(name); }

  applicationTraceHop(trace: string): number | undefined { return this.modApplication.applicationTraceHop(trace); }

  recoverApplications(): void { return this.modApplication.recoverApplications(); }

  /** Diagnostic transport-drop receipt only. It never advances crypto replay or application-delivery state. */
  recordRefused(name: string, digestValue: string, reason: RoomRefusalReason, current?: () => boolean): void {
    const state = this.get(name);
    if (!state || state.left) fail("untrusted");
    if (!validDigest(digestValue) || !ROOM_REFUSAL_REASONS.includes(reason)) fail("invalid");
    this.transaction(now => {
      assertCurrent(current);
      const latest = this.state.rooms.get(name);
      if (!latest || latest.left || latest.current.digest !== state.current.digest) fail("state_changed");
      this.state.db.query("INSERT INTO refusals(room,digest,reason,at) VALUES(?,?,?,?) ON CONFLICT(room,digest) DO NOTHING")
        .run(state.current.room, digestValue, reason, now);
      // These are non-authority diagnostics; evicting them never forgets a replay floor or accepted receipt.
      this.state.db.query("DELETE FROM refusals WHERE room=? AND rowid NOT IN (SELECT rowid FROM refusals WHERE room=? ORDER BY rowid DESC LIMIT ?)")
        .run(state.current.room, state.current.room, ROOM_STORE_LIMITS.refusedPerRoom);
    });
  }
  refused(name: string): RoomRefusal[] {
    this.now(); named(name); const state = this.state.rooms.get(name); if (!state) return [];
    return this.state.db.query<RoomRefusal, [string]>("SELECT digest,reason,at FROM refusals WHERE room=? ORDER BY rowid").all(state.current.room);
  }
  /** Metadata-only diagnostics. No durable clock write, sealed frame or plaintext read. */
  health(name: string): RoomHealth {
    const now = this.now(); named(name); const state = this.state.rooms.get(name);
    if (!state) fail("untrusted");
    const refused: RoomHealth["refused"] = { invalid_presence: 0, wrong_epoch: 0, trust_changed: 0, stale: 0, invalid_frame: 0 };
    for (const row of this.state.db.query<{ reason: RoomRefusalReason; count: number }, [string]>("SELECT reason,COUNT(*) AS count FROM refusals WHERE room=? GROUP BY reason").all(state.current.room)) refused[row.reason] = row.count;
    const pending = this.state.db.query<{ depth: number; dated: number; oldest: number | null }, [string, number]>(`SELECT COUNT(*) AS depth, COUNT(COALESCE(r.created_at,a.created_at)) AS dated, MIN(COALESCE(r.created_at,a.created_at)) AS oldest
      FROM outbox o LEFT JOIN application_attempts t ON t.room=o.room AND t.digest=o.digest
      LEFT JOIN application_outbox a ON a.room=t.room AND a.delivery_id=t.delivery_id
      LEFT JOIN receipt_outbox r ON r.room=o.room AND r.receipt_digest=o.digest
      WHERE o.room=? AND (t.digest IS NULL OR a.state IN ('dispatching','accepted'))
      AND (r.receipt_digest IS NULL OR r.state='dispatching' AND r.expires_at>?)`).get(state.current.room, now)!;
    const receipt = this.state.db.query<{ at: number | null }, [string]>(`SELECT MAX(i.received_at) AS at FROM inbox i
      JOIN application_outbox a ON a.room=i.room AND a.receipt_digest=i.digest WHERE i.room=?`).get(state.current.room)?.at;
    return { refused, outboxDepth: pending.depth,
      oldestOutboxAgeMs: pending.depth > 0 && pending.dated === pending.depth && pending.oldest !== null ? now - pending.oldest : null,
      lastReceiptAgeMs: receipt != null ? now - receipt : null };
  }
  /** Read-only physical-cap hint for a validated host payload; no body is loaded and no replay/clock row is written. */
  ordinaryInboxAvailable(name: string, bytes: number): boolean {
    this.now(); named(name);
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 65536) fail("invalid");
    const state = this.state.rooms.get(name); if (!state || state.left) fail("untrusted");
    try {
      const pending = this.state.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM inbox WHERE room=? AND plaintext IS NOT NULL AND receipt_reserve=0").get(state.current.room);
      const total = this.state.db.query<{ n: number }, []>("SELECT COALESCE(SUM(length(plaintext)),0) AS n FROM inbox WHERE receipt_reserve=0").get();
      if (!pending || !total || !Number.isSafeInteger(pending.n) || pending.n < 0 || !Number.isSafeInteger(total.n) || total.n < 0) fail("corrupt");
      return pending.n < ROOM_STORE_LIMITS.inboxPerRoom && total.n + bytes <= ROOM_STORE_LIMITS.inboxBytes;
    } catch (error) { if (error instanceof RoomStoreError) throw error; throw new RoomStoreError(code(error)); }
  }
  pendingInbox(name: string): RoomInboxEntry[] { return this.modInbox.pendingInbox(name); }

  pruneInbox(room: string): void { return this.modInbox.pruneInbox(room); }

  settleInbox(name: string, digestValue: string): void { return this.modInbox.settleInbox(name, digestValue); }

  close(): void { if (!this.state.closed) { this.state.closed = true; this.state.db.close(); this.state.rooms.clear(); } }

}
