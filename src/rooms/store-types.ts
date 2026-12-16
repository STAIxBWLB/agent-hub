/** Machine-local X3 room identity, epoch pins and durable crypto ports. No network or bus effects. Shared leaf of the
 * store split (#1830 S7d): the row types, the limits and the helpers more than one store module needs. Nothing here
 * imports a store module, so the split stays a DAG; `store.ts` re-exports every name it used to export from here. */
import type { HubIdentity, LocalIdentityRecord } from "./crypto.ts";
import type { ReplayCommit, ReplayPort, RoomMember, SequenceBinding, SequencePort, VerifiedEpoch, VerifiedPublicRoster } from "./wire.ts";
import type { RoomChatEnvelope, RoomMessage, RoomReceiptReason } from "./application.ts";
import type { RoomHealth } from "./health.ts";
import { Database } from "bun:sqlite";
import { MAX_HOP, USER } from "../hub/envelope.ts";
import { acceptJoin, acceptRoomEpoch, brokerUrl, createRoomEpoch, decodeFrame, decodeInvite, decodeJoin, decodeRoster, openOwnFrame, positiveU64, roomMembers, verifyPublicFrame, verifyPublicRoster } from "./wire.ts";
import { assertRoomCryptoReady, decodeBase64url, encodeBase64url, exportHubIdentityForStorage, generateHubIdentity, importHubIdentity, sha256 } from "./crypto.ts";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { decodeRoomMessage, encodeRoomMessage, parseRemotePeerId } from "./application.ts";
import { join } from "node:path";
import { realPath } from "../hub/project.ts";


export const ROOM_STORE_LIMITS = Object.freeze({ rooms: 64, invites: 128, pendingJoins: 64, inboxPerRoom: 200, inboxBytes: 16 * 1024 * 1024, receiptsPerRoom: 1000, outboxPerRoom: 200, outboxBytes: 16 * 1024 * 1024, floorsPerRoom: 256, refusedPerRoom: 1000, receiptReservePerRoom: 8, receiptReserveBytes: 1024 });
type RoomStoreCode = "invalid" | "busy" | "corrupt" | "unsupported" | "limit" | "untrusted" | "state_changed" | "clock_rollback" | "closed" | "inbox_list_limit";
export class RoomStoreError extends Error {
  constructor(readonly code: RoomStoreCode) { super(`Room store: ${code}`); this.name = "RoomStoreError"; }
}
/** Fresh crypto receive reached a physical cap with a canonical receipt that has no outstanding target. */
export class RoomUnmatchedReceiptError extends RoomStoreError {
  constructor() { super("limit"); this.name = "RoomUnmatchedReceiptError"; }
}
/** A fresh authenticated chat reached the ordinary physical cap before any replay or admission write. */
export class RoomFreshChatCapacityError extends RoomStoreError {
  constructor() { super("limit"); this.name = "RoomFreshChatCapacityError"; }
}
export class RoomApplicationLimitError extends RoomStoreError {
  constructor(readonly room: string, readonly count: number) {
    super("limit"); this.name = "RoomApplicationLimitError";
    this.message = `room application cap reached: room ${room}, count ${count}`;
  }
}
export function fail(code: RoomStoreCode): never { throw new RoomStoreError(code); }
export const DB_NAME = "rooms.db", SCHEMA = 5, GRACE_MS = 60_000;
export const ROOM_DB_BUSY_TIMEOUT_MS = 1;
// ponytail: keep at most 256 historical sender floors per room; refuse new senders at the ceiling until versioned archival preserves replay proofs.
export const NAME = /^[a-z][a-z0-9-]{0,31}$/;
export interface Row { name: string; room: string; broker: string; owner: string; epoch: string; digest: string; wire: Uint8Array; previous_wire: Uint8Array | null; previous_digest: string | null; previous_epoch: string | null; previous_expires: number | null; left: number }
export interface InviteRow { name: string; id: string; wire: Uint8Array; digest: string; expires: number; request_digest: string | null }
export interface RoomState { name: string; broker: string; current: VerifiedEpoch; wire: Uint8Array; previous?: { epoch: VerifiedEpoch; expiresAt: number }; left: boolean }
export interface RoomStateMetadata { name: string; room: string; owner: string; member: string; epoch: string; members: number; left: boolean }
export interface RoomInboxEntry { sender: string; seq: string; digest: string; plaintext: Uint8Array; gap: string }
export interface RoomPersonInboxMeta {
  id: string; name: string; room: string; sender: string; from: string; receivedAt: number; expiresAt: number; bytes: number;
  state: "unread" | "done" | "discarded" | "expired";
}
export interface RoomPersonInboxItem extends RoomPersonInboxMeta { body?: string }
export interface RoomPersonInboxAdmission { state: "admitted" | "duplicate" | "refused"; reason: RoomReceiptReason; id?: string }
export interface PersonInboxRow {
  id: string; room: string; sender: string; application: string; primary_digest: string; from_peer: string;
  received_at: number; expires_at: number; bytes: number; body: Uint8Array | null;
  state: RoomPersonInboxMeta["state"]; settled_at: number | null;
}
// used-by: test/rooms-person-inbox-store.test.ts
export const ROOM_PERSON_INBOX_LIMITS = Object.freeze({ unreadPerRoom: 100, bodyBytes: 65536, globalBytes: 4 * 1024 * 1024, stubsPerRoom: 1000, ttlMs: 30 * 24 * 60 * 60 * 1000 });
export interface RoomOutgoingInput { deliveryId: string; application: string; remotePeer: string; recipient: string; peer: string; ackTimeoutMs: number; ttlMs: number }
export interface RoomOutgoing {
  digest: string; deliveryId: string; application: string; remotePeer: string; recipient: string; peer: string;
  frameDigest?: string;
  createdAt: number; expiresAt: number; ackTimeoutMs: number; ackDeadline?: number;
  state: "dispatching" | "accepted" | "completed" | "failed_safe" | "needs_review";
  disposition?: "completed" | "retry" | "discard";
  reason?: RoomReceiptReason; lateReceipt?: { outcome: "completed" | "failed_safe"; reason: RoomReceiptReason };
}
export interface RoomOutboxEntry { digest: string; wire: Uint8Array; state: "dispatching" | "accepted"; kind: "generic" | "application" | "receipt"; receiptFor?: string; expiresAt?: number }
// used-by: test/rooms-backpressure-732.test.ts
export type RoomStoredReceipt =
  | { digest: string; wire: Uint8Array; state: "dispatching"; kind: "receipt"; receiptFor: string; expiresAt: number }
  | { digest: string; state: "accepted"; kind: "receipt"; receiptFor: string; expiresAt: number };
export type ApplicationState = "pending" | "dispatching" | "completed" | "failed_safe" | "needs_review" | "disposed";
export interface ApplicationRow { room: string; sender: string; application: string; content_hash: string; primary_digest: string; peer: string; trace: string; hop: number; state: ApplicationState; reason: RoomReceiptReason | null; created_at: number; settled_at: number | null; disposition: "accept" | "discard" | null; disposed_at: number | null; disposed_by: "user" | null }
export interface RoomIncomingApplication { sender: string; application: string; peer: string; state: ApplicationState; digest: string; disposition?: "accept" | "discard"; disposedAt?: number; disposedBy?: "user" }
export interface OutgoingRow {
  room: string; digest: string; delivery_id: string; application: string; remote_peer: string; recipient: string; peer: string;
  created_at: number; expires_at: number; ack_timeout: number; ack_deadline: number | null; state: RoomOutgoing["state"];
  reason: RoomReceiptReason | null; late_outcome: "completed" | "failed_safe" | null; late_reason: RoomReceiptReason | null; receipt_digest: string | null;
  disposition: "completed" | "retry" | "discard" | null; content_hash: string | null;
}
const APPLICATION_REASONS: readonly RoomReceiptReason[] = ["admitted", "not_exposed", "boundary_refused", "invalid_message", "rate_limited", "hop", "person_inbox_unsupported", "inbox_admitted", "inbox_full", "inbox_oversize", "inbox_expired", "inbox_age_unavailable"];
export const PERMANENT_OUTGOING_REFUSALS: readonly RoomReceiptReason[] = ["not_exposed", "boundary_refused", "invalid_message"];
export const APPLICATION_HISTORY_CAP = 1000;
// used-by: test/rooms-delivery.test.ts
export const ROOM_APPLICATION_RETENTION = Object.freeze({ identitiesPerRoom: 10_000, aliasesPerRoom: 10_000, settledMs: 30 * 24 * 60 * 60 * 1000 });
export const isTerminal = (state: string): boolean => state === "completed" || state === "failed_safe";
export const isSettledApplication = (state: string): boolean => isTerminal(state) || state === "disposed";
export function validOutcome(outcome: unknown, reason: unknown, peer?: string): boolean {
  if (!APPLICATION_REASONS.includes(reason as RoomReceiptReason)) return false;
  if (outcome === "completed") return reason === "inbox_admitted" ? peer === undefined || peer === USER : reason === "admitted" && peer !== USER;
  return outcome === "failed_safe" && reason !== "admitted" && reason !== "inbox_admitted"
    && (!(typeof reason === "string" && reason.startsWith("inbox_")) || peer === undefined || peer === USER);
}
export function boundedId(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s|]/.test(value); }
export function validUuid(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value); }
export function outgoing(row: OutgoingRow): RoomOutgoing {
  return { digest: row.digest, deliveryId: row.delivery_id, application: row.application, remotePeer: row.remote_peer, recipient: row.recipient, peer: row.peer,
    createdAt: row.created_at, expiresAt: row.expires_at, ackTimeoutMs: row.ack_timeout, ...(row.ack_deadline !== null ? { ackDeadline: row.ack_deadline } : {}), state: row.state,
    ...(row.reason !== null ? { reason: row.reason } : {}), ...(row.disposition !== null ? { disposition: row.disposition } : {}), ...(row.late_outcome !== null ? { lateReceipt: { outcome: row.late_outcome, reason: row.late_reason! } } : {}) };
}
export function incomingMetadata(row: ApplicationRow, digestValue = row.primary_digest): RoomIncomingApplication {
  return { sender: row.sender, application: row.application, peer: row.peer, state: row.state, digest: digestValue,
    ...(row.disposition !== null ? { disposition: row.disposition, disposedAt: row.disposed_at!, disposedBy: row.disposed_by! } : {}) };
}
export const ROOM_REFUSAL_REASONS = ["invalid_presence", "wrong_epoch", "trust_changed", "stale", "invalid_frame"] as const;
export type RoomRefusalReason = typeof ROOM_REFUSAL_REASONS[number];
export interface RoomRefusal { digest: string; reason: RoomRefusalReason; at: number }
export function validDigest(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 43) return false;
  try { return encodeBase64url(decodeBase64url(value, 32)) === value; } catch { return false; }
}
export function code(error: unknown): RoomStoreCode {
  const value = String(error).toLowerCase();
  return value.includes("locked") || value.includes("busy") ? "busy" : "corrupt";
}
export function named(value: string): string { if (!NAME.test(value)) fail("invalid"); return value; }
export function assertCurrent(current?: () => boolean): void {
  if (!current) return;
  try { if (current() === true) return; } catch { /* host fence is fail-closed */ }
  fail("state_changed");
}
export const copy = (wire: Uint8Array): Uint8Array => Uint8Array.from(wire);
export const digest = async (wire: Uint8Array) => encodeBase64url(await sha256(wire));

export function validSelection(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string" || value.length > 4096) return false;
  try {
    const selected: unknown = JSON.parse(value);
    if (!selected || typeof selected !== "object" || Array.isArray(selected)) return false;
    const row = selected as Record<string, unknown>;
    if (Object.keys(row).sort().join(",") !== "label,peers" || typeof row.label !== "string" || !NAME.test(row.label)
      || !Array.isArray(row.peers) || row.peers.length > 64) return false;
    const peers: unknown[] = row.peers;
    return peers.every((peer, index) => typeof peer === "string" && NAME.test(peer) && (index === 0 || String(peers[index - 1]) < peer));
  } catch { return false; }
}


/** Shared mutable state of the store split (#1830 S7d); every module reads it through this object. */
export class RoomStoreState {
  readonly rooms = new Map<string, RoomState>();
  readonly statusEpochs = new WeakMap<VerifiedEpoch, { owner: string; members: number }>();
  closed = false;
  pendingPersonPurge = false;
  constructor(readonly db: Database, readonly identity: HubIdentity, readonly clock: () => number) {}
}

/**
 * The port a store module uses on its owner: the members that stay on `RoomStore` because another module,
 * the daemon or a test calls them. `RoomStore` implements it, so visibility and signatures are checked.
 */
export interface RoomStoreHost {
  applicationFor(room: string, digestValue: string): ApplicationRow | undefined;
  applicationReceipt(name: string, digestValue: string): RoomMessage | undefined;
  applicationRoom(name: string, current?: () => boolean): RoomState;
  assertOpen(): void;
  byRoom(room: string): RoomState | undefined;
  finishApplication(name: string, digestValue: string, outcome: "completed" | "failed_safe", reason: RoomReceiptReason, current?: () => boolean): void;
  get(name: string): RoomState | undefined;
  isCurrent(binding: SequenceBinding): boolean;
  lateReceiptProof(row: OutgoingRow): "missing" | "valid" | "invalid";
  now(): number;
  pruneInbox(room: string): void;
  prunePersonInbox(now: number): void;
  snapshot(value: RoomState): RoomState;
  transaction<T>(fn: (now: number) => T): T;
}
