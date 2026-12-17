import { createHash } from "node:crypto";
import type { BusSnapshot } from "./bus.ts";
import { KINDS, type Envelope } from "./envelope.ts";
import { parseRemotePeerId } from "../rooms/application.ts";
import { validateDeferredHub } from "./deferred-hub.ts";
import { isDeliveryFailureCause, type DeliveryFailureCause } from "./delivery-failure.ts";
import type { JournalDeliveryState, JournalDelivery, ReviewInputHold, ReviewInputProvenance, JournalSnapshot } from "./delivery-journal-types.ts";

export const MAX_ENVELOPE_BODY = 1_000_000;
export const SCHEMA_VERSION = 1,
  MAX_ROWS = 100_000,
  MAX_REVIEW_INPUTS = 4096,
  REVIEW_INPUT_VERSION = 2;
const MAX_JSON = 20 * 1024 * 1024;
export const STATES: ReadonlySet<JournalDeliveryState> = new Set<JournalDeliveryState>([
  "queued",
  "dispatching",
  "accepted",
  "completed",
  "needs_review",
  "failed",
  "discarded",
]);

export function fail(message: string): never {
  throw new Error(`invalid delivery journal: ${message}`);
}
function obj(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${name} must be an object`);
  return value as Record<string, unknown>;
}
export function text(value: unknown, name: string, max = 4096): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max)
    fail(`${name} must be a non-empty string`);
  return value;
}
export function hashText(value: unknown, name: string): string {
  const hash = text(value, name, 64);
  if (!/^[a-f0-9]{64}$/.test(hash)) fail(`${name} is invalid`);
  return hash;
}
function closedOwnDataFields(value: unknown, name: string, expected: readonly string[]): Record<string, unknown> {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) fail(`${name} must be a plain object`);
    const keys = Reflect.ownKeys(value);
    if (keys.length !== expected.length || !expected.every(key => keys.includes(key))) fail(`${name} has unexpected fields`);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (keys.some(key => typeof key !== "string" || !descriptors[key]?.enumerable || !("value" in descriptors[key]!))) fail(`${name} must contain own data fields`);
    return Object.fromEntries(keys.map(key => [key as string, descriptors[key as string]!.value]));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("invalid delivery journal:")) throw error;
    fail(`${name} is unreadable`);
  }
}
export function reviewInputHold(value: unknown, name: string): ReviewInputHold {
  const fields = closedOwnDataFields(value, name, ["peer", "sessionHash", "inputHash"]);
  const peer = text(fields.peer, `${name}.peer`, 256);
  const sessionHash = hashText(fields.sessionHash, `${name}.sessionHash`);
  const inputHash = fields.inputHash === null ? null : hashText(fields.inputHash, `${name}.inputHash`);
  return { peer, sessionHash, inputHash };
}
export function reviewInputDigest(instanceId: string, version: number, complete: boolean, coverageComplete: boolean, count: number, holds: readonly ReviewInputHold[], incompletePeers: readonly string[], incompleteSessions: readonly { peer: string; sessionHash: string }[]): string {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const normalizedHolds = [...holds].map(hold => ({ peer: hold.peer, sessionHash: hold.sessionHash, inputHash: hold.inputHash }))
    .sort((a, b) => compare(a.peer, b.peer) || compare(a.sessionHash, b.sessionHash));
  const normalizedPeers = [...incompletePeers].sort();
  const normalizedSessions = [...incompleteSessions].map(row => ({ peer: row.peer, sessionHash: row.sessionHash }))
    .sort((a, b) => compare(a.peer, b.peer) || compare(a.sessionHash, b.sessionHash));
  return createHash("sha256").update(JSON.stringify({ instanceId, version, complete, coverageComplete, count, holds: normalizedHolds, incompletePeers: normalizedPeers, incompleteSessions: normalizedSessions })).digest("hex");
}
export function legacyReviewInputMarkerAbsent(meta: Record<string, unknown>): boolean {
  return Number(meta.review_input_version ?? 0) === 0 && Number(meta.review_input_complete ?? 0) === 0
    && Number(meta.review_input_coverage_complete ?? 0) === 0 && Number(meta.review_input_count ?? 0) === 0
    && String(meta.review_input_digest ?? "") === "" && String(meta.review_input_instance_id ?? "") === "";
}
function validateReviewInputProvenance(value: unknown, name = "review input provenance"): ReviewInputProvenance {
  const fields = closedOwnDataFields(value, name, ["version", "instanceId", "complete", "coverageComplete", "count", "digest", "holds", "incompletePeers", "incompleteSessions"]);
  if (fields.version !== REVIEW_INPUT_VERSION || typeof fields.complete !== "boolean" || typeof fields.coverageComplete !== "boolean") fail(`${name} version or completeness is invalid`);
  const instanceId = text(fields.instanceId, `${name}.instanceId`, 256);
  if (Array.isArray(fields.holds) && fields.holds.length > MAX_REVIEW_INPUTS || Array.isArray(fields.incompletePeers) && fields.incompletePeers.length > MAX_REVIEW_INPUTS || Array.isArray(fields.incompleteSessions) && fields.incompleteSessions.length > MAX_REVIEW_INPUTS) fail(`${name} exceeds ${MAX_REVIEW_INPUTS}`);
  const holds = list(fields.holds, `${name}.holds`, MAX_REVIEW_INPUTS).map((row, index) => reviewInputHold(row, `${name}.holds[${index}]`));
  const incompletePeers = list(fields.incompletePeers, `${name}.incompletePeers`, MAX_REVIEW_INPUTS).map((peer, index) => text(peer, `${name}.incompletePeers[${index}]`, 256));
  const incompleteSessions = list(fields.incompleteSessions, `${name}.incompleteSessions`, MAX_REVIEW_INPUTS).map((raw, index) => {
    const row = closedOwnDataFields(raw, `${name}.incompleteSessions[${index}]`, ["peer", "sessionHash"]);
    return { peer: text(row.peer, `${name}.incompleteSessions[${index}].peer`, 256), sessionHash: hashText(row.sessionHash, `${name}.incompleteSessions[${index}].sessionHash`) };
  });
  if (holds.length + incompletePeers.length + incompleteSessions.length > MAX_REVIEW_INPUTS) fail(`${name} exceeds ${MAX_REVIEW_INPUTS}`);
  const keys = new Set<string>();
  for (const hold of holds) {
    const key = JSON.stringify([hold.peer, hold.sessionHash]);
    if (keys.has(key)) fail(`${name} has duplicate sessions`);
    keys.add(key);
  }
  if (new Set(incompletePeers).size !== incompletePeers.length) fail(`${name} has duplicate incomplete peers`);
  const incompleteKeys = new Set(incompleteSessions.map(row => JSON.stringify([row.peer, row.sessionHash])));
  if (incompleteKeys.size !== incompleteSessions.length) fail(`${name} has duplicate incomplete sessions`);
  const count = integer(fields.count, `${name}.count`, 0, MAX_REVIEW_INPUTS);
  const digest = hashText(fields.digest, `${name}.digest`);
  if (count !== holds.length + incompletePeers.length + incompleteSessions.length || digest !== reviewInputDigest(instanceId, REVIEW_INPUT_VERSION, fields.complete, fields.coverageComplete, count, holds, incompletePeers, incompleteSessions)) fail(`${name} integrity does not match its rows`);
  return { version: REVIEW_INPUT_VERSION, instanceId, complete: fields.complete, coverageComplete: fields.coverageComplete, count, digest, holds, incompletePeers, incompleteSessions };
}
export function integer(
  value: unknown,
  name: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  )
    fail(`${name} is out of range`);
  return value as number;
}
export function list(value: unknown, name: string, max = MAX_ROWS): unknown[] {
  if (!Array.isArray(value) || value.length > max)
    fail(`${name} must be an array`);
  return value;
}
export function checkedJSON(value: unknown, name: string): unknown {
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    fail(`${name} is not serializable`);
  }
  if (encoded.length > MAX_JSON) fail(`${name} is too large`);
  return value;
}

export function validateEnvelope(value: unknown, name: string, seen = false): Envelope {
  const e = obj(value, name);
  text(e.id, `${name}.id`, 256);
  text(e.trace, `${name}.trace`, 256);
  text(e.from, `${name}.from`, 256);
  integer(e.hop, `${name}.hop`, 0, seen ? Number.MAX_SAFE_INTEGER : 3);
  if (typeof e.body !== "string" || e.body.length > MAX_ENVELOPE_BODY) fail(`${name}.body is invalid`);
  integer(e.ts, `${name}.ts`);
  if (
    !(KINDS as readonly string[]).includes(e.kind as string)
  )
    fail(`${name}.kind is invalid`);
  if (!new Set(["important", "status", "fyi"]).has(e.priority as string))
    fail(`${name}.priority is invalid`);
  if (e.to !== undefined)
    for (const p of list(e.to, `${name}.to`, 256)) text(p, `${name}.to[]`, 256);
  if (e.private !== undefined && typeof e.private !== "boolean")
    fail(`${name}.private is invalid`);
  if (e.refs !== undefined) {
    const refs = obj(e.refs, `${name}.refs`);
    for (const k of ["repo", "branch", "commit", "task"])
      if (refs[k] !== undefined) text(refs[k], `${name}.refs.${k}`);
    if (refs.paths !== undefined)
      for (const p of list(refs.paths, `${name}.refs.paths`, 256))
        text(p, `${name}.refs.paths[]`);
  }
  return e as unknown as Envelope;
}
export function validateBus(value: unknown, name = "bus"): BusSnapshot {
  const b = obj(value, name);
  if (b.schemaVersion !== 1) fail(`${name}.schemaVersion is unsupported`);
  const queues = obj(b.queues, `${name}.queues`);
  if (Object.keys(queues).length > 4096) fail(`${name}.queues is too large`);
  for (const [peer, items] of Object.entries(queues)) {
    text(peer, `${name}.queues key`, 256);
    list(items, `${name}.queues.${peer}`, 2048).forEach((e, i) =>
      validateEnvelope(e, `${name}.queues.${peer}[${i}]`),
    );
  }
  const prefaces = obj(b.prefaces, `${name}.prefaces`);
  for (const [peer, e] of Object.entries(prefaces)) {
    text(peer, `${name}.prefaces key`, 256);
    validateEnvelope(e, `${name}.prefaces.${peer}`);
  }
  list(b.seen, `${name}.seen`, 2048).forEach((e, i) =>
    validateEnvelope(e, `${name}.seen[${i}]`, true),
  );
  const attempts = obj(b.attempts, `${name}.attempts`);
  for (const [k, n] of Object.entries(attempts)) {
    text(k, `${name}.attempts key`);
    integer(n, `${name}.attempts.${k}`, 1, 100);
  }
  list(b.withdrawn, `${name}.withdrawn`, 100_000).forEach((id) =>
    text(id, `${name}.withdrawn[]`, 256),
  );
  if (b.manualPaused !== undefined)
    list(b.manualPaused, `${name}.manualPaused`, 4096).forEach((id) =>
      text(id, `${name}.manualPaused[]`, 256),
    );
  if (b.remoteQueueMembers !== undefined) {
    const members = obj(b.remoteQueueMembers, `${name}.remoteQueueMembers`);
    if (Object.keys(members).length > 12800) fail(`${name}.remoteQueueMembers is too large`);
    for (const [peer, member] of Object.entries(members)) {
      if (!parseRemotePeerId(peer) || !Array.isArray(queues[peer]) || typeof member !== "string" || !/^[0-9a-f]{64}$/.test(member)) fail(`${name}.remoteQueueMembers is invalid`);
    }
  }
  if (b.remoteQueueRooms !== undefined) {
    const rooms = obj(b.remoteQueueRooms, `${name}.remoteQueueRooms`);
    if (Object.keys(rooms).length > 12800) fail(`${name}.remoteQueueRooms is too large`);
    for (const [peer, room] of Object.entries(rooms)) {
      if (!parseRemotePeerId(peer) || !Array.isArray(queues[peer])) fail(`${name}.remoteQueueRooms key is invalid`);
      text(room, `${name}.remoteQueueRooms room`, 256);
    }
  }
  if (b.remoteQueueExpires !== undefined) {
    const expiries = obj(b.remoteQueueExpires, `${name}.remoteQueueExpires`);
    if (Object.keys(expiries).length > 4096) fail(`${name}.remoteQueueExpires is too large`);
    let count = 0;
    for (const [peer, values] of Object.entries(expiries)) {
      if (!parseRemotePeerId(peer)) fail(`${name}.remoteQueueExpires key is invalid`);
      const entries = Object.entries(obj(values, `${name}.remoteQueueExpires.${peer}`));
      if (entries.length > 200 || (count += entries.length) > 12800) fail(`${name}.remoteQueueExpires is too large`);
      for (const [id, expiry] of entries) { text(id, `${name}.remoteQueueExpires id`, 256); integer(expiry, `${name}.remoteQueueExpires expiry`); }
    }
  }
  const occupied = new Set<string>([
    ...(b.seen as Envelope[]).map(env => env.id),
    ...Object.values(queues).flatMap(items => (items as Envelope[]).map(env => env.id)),
  ]);
  validateDeferredHub(b.deferredHub, validateEnvelope, occupied, `${name}.deferredHub`);
  if (b.journal !== undefined) fail("nested journal snapshot is invalid");
  return b as unknown as BusSnapshot;
}
export function checkedFailureCause(value: unknown): DeliveryFailureCause | undefined {
  if (value === undefined) return undefined;
  if (!isDeliveryFailureCause(value)) fail("delivery.failureCause is invalid");
  return value;
}
export function validateDelivery(value: unknown, name = "delivery"): JournalDelivery {
  const d = obj(value, name);
  text(d.id, `${name}.id`, 256);
  text(d.peer, `${name}.peer`, 256);
  if (!STATES.has(d.state as JournalDeliveryState))
    fail(`${name}.state is invalid`);
  integer(d.revision, `${name}.revision`);
  integer(d.createdAt, `${name}.createdAt`);
  integer(d.updatedAt, `${name}.updatedAt`);
  const originals = list(d.originals, `${name}.originals`, 2048).map((e, i) =>
    validateEnvelope(e, `${name}.originals[${i}]`),
  );
  const out = list(d.out, `${name}.out`, 2048).map((e, i) =>
    validateEnvelope(e, `${name}.out[${i}]`),
  );
  if (d.reason !== undefined) text(d.reason, `${name}.reason`, 1_000_000);
  const failureCause = checkedFailureCause(d.failureCause);
  if (d.holdsSelf !== undefined && d.holdsSelf !== true) fail(`${name}.holdsSelf is invalid`);
  if (d.attempt !== undefined) integer(d.attempt, `${name}.attempt`, 0, 100);
  if (d.previousId !== undefined) text(d.previousId, `${name}.previousId`, 256);
  return {
    id: d.id as string,
    peer: d.peer as string,
    state: d.state as JournalDeliveryState,
    revision: d.revision as number,
    createdAt: d.createdAt as number,
    updatedAt: d.updatedAt as number,
    originals,
    out,
    ...(d.reason === undefined ? {} : { reason: d.reason as string }),
    ...(failureCause === undefined ? {} : { failureCause }),
    ...(d.holdsSelf === true ? { holdsSelf: true as const } : {}),
    ...(d.attempt === undefined ? {} : { attempt: d.attempt as number }),
    ...(d.previousId === undefined
      ? {}
      : { previousId: d.previousId as string }),
  };
}
/** Validate an externally supplied restart journal before it can affect a database. */
export function validateJournalSnapshot(
  value: unknown,
): value is JournalSnapshot {
  const s = obj(value, "snapshot");
  if (s.schemaVersion !== SCHEMA_VERSION)
    fail("snapshot.schemaVersion is unsupported");
  integer(s.revision, "snapshot.revision");
  text(s.instanceId, "snapshot.instanceId", 256);
  validateBus(s.bus);
  list(s.manualPaused, "snapshot.manualPaused", 4096).forEach((id) =>
    text(id, "snapshot.manualPaused[]", 256),
  );
  const deliveries = list(s.deliveries, "snapshot.deliveries").map((d, i) =>
    validateDelivery(d, `snapshot.deliveries[${i}]`),
  );
  const ids = new Set<string>();
  for (const d of deliveries) {
    if (ids.has(d.id)) fail(`duplicate delivery ${d.id}`);
    ids.add(d.id);
  }
  if (Object.hasOwn(s, "reviewInputProvenance")) {
    const provenance = validateReviewInputProvenance(s.reviewInputProvenance, "snapshot.reviewInputProvenance");
    if (provenance.instanceId !== s.instanceId) fail("snapshot review input instance binding is invalid");
  }
  return true;
}

export function parseDelivery(row: Record<string, unknown>): JournalDelivery {
  return validateDelivery({
    id: String(row.id),
    peer: String(row.peer),
    state: String(row.state),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    originals: JSON.parse(String(row.originals)),
    out: JSON.parse(String(row.out_json)),
    ...(row.reason == null ? {} : { reason: String(row.reason) }),
    ...(row.failure_cause == null ? {} : { failureCause: row.failure_cause }),
    ...(row.holds_self === 1 ? { holdsSelf: true } : {}),
    ...(row.attempt == null ? {} : { attempt: Number(row.attempt) }),
    ...(row.previous_id == null ? {} : { previousId: String(row.previous_id) }),
  });
}
