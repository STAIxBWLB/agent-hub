import { types } from "node:util";
import { createHash } from "node:crypto";

/** Safe, process-local view of the most recent machine memory sync. */
export type MemorySyncCause = "declined" | "remote" | "binding" | "stopped" | "transport" | "writer" | "unknown"
  | "bound" | "policy" | "lock" | "unknown-outcome" | "unavailable" | "checkpoint-pending" | "checkpoint-refused";
const DEFAULT_MEMORY_SYNC_INTERVAL_MIN = 10;

const MEMORY_SYNC_CAUSES = ["bound", "refusal", "unknown-outcome", "writer-renewal", "remote", "stopped", "unavailable", "checkpoint-pending", "checkpoint-refused"] as const;
const MEMORY_SYNC_PLACEMENT_CATEGORIES = ["epoch", "source-selection", "policy", "remote", "writer-pin", "size-bound", "lock", "other"] as const;

export const LOCAL_SYNC_FAILURE = { cause: "unknown", category: "local", origin: "thrown" } as const;
export const MEMORY_SYNC_FAILURE_CATEGORIES = [...MEMORY_SYNC_CAUSES, ...MEMORY_SYNC_PLACEMENT_CATEGORIES,
  "lock-owner-unknown", "unknown", LOCAL_SYNC_FAILURE.category] as const;
export type MemorySyncFailureCategory = typeof MEMORY_SYNC_FAILURE_CATEGORIES[number];
export const MEMORY_SYNC_PHASES = ["writer-verification", "remote-verification", "source-capture", "policy-evaluation", "dependency-decisions",
  "artifact-construction", "publication-plan", "journal", "publication", "acknowledgment", "import", "receipt", "materialization"] as const;
export type MemorySyncPhase = typeof MEMORY_SYNC_PHASES[number];
export type MemorySyncFailureOrigin = "returned" | "thrown";
export interface MemorySyncProgressView {
  pushed?: true;
  entries?: number;
  withheldCount?: number;
  exportedCount?: number;
  publications?: number;
  completedPublications?: number;
  mayHavePublished?: true;
}
interface MemorySyncActivity {
  state: "running";
  startedAt: number;
}
interface MemorySyncLastSuccess { at: number; withheldCount?: number; exportedCount?: number }
export interface MemorySyncBoundView { kind: string; limit: number; observed: number }

/** Keep startup, periodic scheduling and availability on the same default while preserving an explicit zero. */
export function effectiveMemorySyncIntervalMin(configured: number | undefined): number {
  return configured ?? DEFAULT_MEMORY_SYNC_INTERVAL_MIN;
}

type MemorySyncSkipReason = "busy" | "recent-success" | "unknown";
/** Closed words of a refused writer attestation (agent-mem `PlacementWriterContextError`); never its message, a path or a version. */
interface MemorySyncWriterRefusal { writerCategory?: string; writerCauseClass?: string }
export const WRITER_CATEGORIES: readonly string[] = ["running CLI", "host package", "setup receipt", "declared writer", "active locator", "home floor", "writer renewal", "unknown"];
export const WRITER_CAUSE_CLASSES: readonly string[] = ["missing", "changed", "unavailable"];
const closedWriter = (value: unknown, allowed: readonly string[]): string | undefined => typeof value === "string" && allowed.includes(value) ? value : undefined;
interface MemorySyncPlacementCounts { withheldCount: number; exportedCount: number }
type MemorySyncOutcome =
  | { state: "notrun" }
  | { state: "not-configured"; at: number }
  | { state: "stopped"; at: number }
  | { state: "ok"; at: number; withheldCount?: number; exportedCount?: number }
  | { state: "failed"; at: number; cause: MemorySyncCause; category?: MemorySyncFailureCategory; phase?: MemorySyncPhase; origin?: MemorySyncFailureOrigin;
    bound?: MemorySyncBoundView; progress?: MemorySyncProgressView; declinedCount?: number; declinedIdsKnown?: false; placementActive?: false } & MemorySyncWriterRefusal;

interface MemorySyncState {
  outcome: MemorySyncOutcome;
  /** The last completed success stays distinct from the current failure or activity. */
  lastSuccess?: MemorySyncLastSuccess;
  /** Latest busy stop after partial work. A failed pass keeps its own counts on the outcome. */
  partialProgress?: MemorySyncProgressView;
  activity?: MemorySyncActivity;
  /** Most recent automatic pass can be skipped without replacing its last completed outcome. */
  lastAttempt?: { state: "skipped"; at: number; reason: MemorySyncSkipReason };
  /** Private dedupe key: never include this in a status or log line. */
  failureSignature?: string;
}

type MemorySyncEvent =
  | { type: "started"; at: number }
  | { type: "success"; at: number; withheldCount?: number; exportedCount?: number }
  | { type: "skipped"; at: number; reason: MemorySyncSkipReason; progress?: MemorySyncProgressView }
  | { type: "quiet"; at: number; state: "not-configured" | "stopped" }
  | { type: "failure"; at: number; cause: MemorySyncCause; category?: MemorySyncFailureCategory; phase?: MemorySyncPhase; origin?: MemorySyncFailureOrigin;
    bound?: MemorySyncBoundView; progress?: MemorySyncProgressView; declinedCount?: number; declinedIdsFingerprint?: string; declinedIdsKnown?: false;
    failureDetailHash?: string; placementActive?: false } & MemorySyncWriterRefusal;

export const initialMemorySyncState = (): MemorySyncState => ({ outcome: { state: "notrun" } });
const MAX_DECLINED_ROWS = 20_000;
const MEMORY_SYNC_BOUND_KINDS = ["source-bytes", "source-rows", "journal-records", "journal-objects", "bytes", "rows", "source-files", "metadata-bytes", "row-bytes", "retained-identities"] as const;

function safeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function ownRecord(value: unknown): ((key: string) => unknown) | undefined {
  try {
    if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    return (key: string) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && "value" in field ? field.value : undefined;
    };
  } catch { return undefined; }
}

/** Only evaluate own data fields. Do not let a malformed result mask an already latched writer refusal. */
export function memorySyncResultFields(value: unknown) {
  const read = ownRecord(value);
  const error = read?.("error"), skipped = read?.("skipped");
  return {
    ok: read?.("ok") === true,
    error: typeof error === "string" ? error : undefined,
    skipped: skipped === undefined ? undefined : skipped === "busy" || skipped === "recent-success" ? skipped : "unknown",
    warning: !!read?.("warning"),
    placementPublication: read?.("placementPublication"),
  } as const;
}

export function memorySyncBound(value: unknown): MemorySyncBoundView | undefined {
  const read = ownRecord(value);
  if (!read) return undefined;
  const kind = read("kind"), limit = safeCount(read("limit")), observed = safeCount(read("observed"));
  return typeof kind === "string" && (MEMORY_SYNC_BOUND_KINDS as readonly string[]).includes(kind) && limit !== undefined && observed !== undefined
    ? { kind, limit, observed } : undefined;
}

/** A realm can commit without a push. An unknown outcome may also have reached the private remote. */
export function memorySyncRealmMayHavePublished(outcome: unknown): boolean {
  return outcome === "committed" || outcome === "unknown";
}

function safePlacementProgress(value: unknown): MemorySyncProgressView | undefined {
  const read = ownRecord(value);
  if (!read) return undefined;
  const entries = safeCount(read("entries")), pushed = read("pushed") === true;
  const publication = ownRecord(read("placementPublication"));
  const withheldCount = publication ? safeCount(publication("withheld")) : undefined;
  const exportedCount = publication ? safeCount(publication("exported")) : undefined;
  const outcome = publication?.("outcome");
  const realms = read("placementRealms");
  let realmMayHavePublished = false;
  const publications = new Set<number>(), completed = new Set<number>();
  if (Array.isArray(realms) && !types.isProxy(realms)) {
    try {
      for (const index of Object.keys(realms)) {
        if (!/^(0|[1-9][0-9]*)$/.test(index) || Number(index) >= realms.length) continue;
        const item = ownRecord(Object.getOwnPropertyDescriptor(realms, index)?.value);
        const publicationNumber = item ? safeCount(item("publication")) : undefined;
        const realmOutcome = item?.("outcome");
        realmMayHavePublished ||= memorySyncRealmMayHavePublished(realmOutcome);
        if (publicationNumber !== undefined && publicationNumber > 0) {
          publications.add(publicationNumber);
          if (realmOutcome === "committed" || realmOutcome === "not-needed") completed.add(publicationNumber);
        }
      }
    } catch { /* An invalid row is simply not counted. */ }
  }
  const mayHavePublished = realmMayHavePublished || pushed || outcome === "unknown" || (read("skipped") === "busy" && !!entries) || (exportedCount !== undefined && exportedCount > 0);
  if (!pushed && !entries && !withheldCount && !exportedCount && !publications.size && !mayHavePublished) return undefined;
  return {
    ...(pushed ? { pushed: true as const } : {}), ...(entries !== undefined ? { entries } : {}),
    ...(withheldCount !== undefined ? { withheldCount } : {}), ...(exportedCount !== undefined ? { exportedCount } : {}),
    ...(publications.size ? { publications: publications.size, completedPublications: completed.size } : {}),
    ...(mayHavePublished ? { mayHavePublished: true as const } : {}),
  };
}

/** Safe aggregate progress from a result: realm labels, ids, paths and arbitrary text are never copied. */
export function memorySyncProgress(value: unknown): MemorySyncProgressView | undefined {
  try { return safePlacementProgress(value); } catch { return undefined; }
}

function structuredCause(cause: typeof MEMORY_SYNC_CAUSES[number], category?: MemorySyncFailureCategory): Exclude<MemorySyncCause, "declined"> {
  if (cause === "refusal") {
    if (category === "policy") return "policy";
    if (category === "lock") return "lock";
    if (category === "size-bound") return "bound";
    if (category === "remote") return "remote";
    if (category === "writer-pin") return "writer";
    if (category === "epoch" || category === "source-selection") return "binding";
    return "unknown";
  }
  return cause === "writer-renewal" ? "writer" : cause;
}

/** Prefer agent-mem's closed failure receipt and refusal phase; malformed or future values fall back safely. */
export function memorySyncStructuredFailure(value: unknown): { cause: Exclude<MemorySyncCause, "declined">; category: MemorySyncFailureCategory; phase?: MemorySyncPhase; bound?: MemorySyncBoundView } | undefined {
  try {
    const result = ownRecord(value), failure = result && ownRecord(result("failure"));
    if (!failure) return undefined;
    const rawCause = failure("cause");
    if (typeof rawCause !== "string" || !(MEMORY_SYNC_CAUSES as readonly string[]).includes(rawCause)) return undefined;
    const publication = result && ownRecord(result("placementPublication"));
    const refusal = publication ? ownRecord(publication("refusal")) : undefined;
    const bound = publication ? memorySyncBound(publication("bound")) : undefined;
    const rawCategory = failure("category") ?? refusal?.("category");
    const category = rawCause === "unknown-outcome" && rawCategory === "lock" ? "lock-owner-unknown"
      : typeof rawCategory === "string" && (MEMORY_SYNC_PLACEMENT_CATEGORIES as readonly string[]).includes(rawCategory)
        ? rawCategory as MemorySyncFailureCategory : rawCause as MemorySyncFailureCategory;
    const rawPhase = refusal?.("phase") ?? (publication ? ownRecord(publication("bound"))?.("phase") : undefined);
    const phase = typeof rawPhase === "string" && (MEMORY_SYNC_PHASES as readonly string[]).includes(rawPhase)
      ? rawPhase as MemorySyncPhase : undefined;
    return { cause: structuredCause(rawCause as typeof MEMORY_SYNC_CAUSES[number], category), category, ...(phase ? { phase } : {}), ...(bound ? { bound } : {}) };
  } catch { return undefined; }
}

function placementCounts(withheldCount: unknown, exportedCount: unknown): MemorySyncPlacementCounts | undefined {
  if (typeof withheldCount !== "number" || !Number.isSafeInteger(withheldCount) || withheldCount < 0
    || typeof exportedCount !== "number" || !Number.isSafeInteger(exportedCount) || exportedCount < 0) return undefined;
  return { withheldCount, exportedCount };
}

/** Project only public counts from a completed placement publication, never its retained hashes or policy metadata. */
export function memorySyncPlacementCounts(value: unknown): MemorySyncPlacementCounts | undefined {
  const read = ownRecord(value);
  const outcome = read?.("outcome");
  return read && (outcome === "committed" || outcome === "not-needed") ? placementCounts(read("withheld"), read("exported")) : undefined;
}

/** Reduces sync activity and terminal events. The boolean says whether this failure is a new loggable episode. */
export function reduceMemorySync(state: MemorySyncState, event: MemorySyncEvent): { state: MemorySyncState; logFailure: boolean } {
  if (event.type === "started") {
    return { state: { ...state, activity: { state: "running", startedAt: event.at }, lastAttempt: undefined }, logFailure: false };
  }
  if (event.type === "success") {
    const counts = placementCounts(event.withheldCount, event.exportedCount);
    return { state: { outcome: { state: "ok", at: event.at, ...counts }, lastSuccess: { at: event.at, ...counts } }, logFailure: false };
  }
  if (event.type === "skipped") {
    const { activity: _activity, ...completed } = state;
    return { state: { ...completed, lastAttempt: { state: "skipped", at: event.at, reason: event.reason },
      ...(event.reason === "busy" && (event.progress?.pushed || event.progress?.entries) ? { partialProgress: event.progress } : {}) }, logFailure: false };
  }
  if (event.type === "quiet") {
    const { activity: _activity, lastAttempt: _lastAttempt, failureSignature: _failureSignature, ...completed } = state;
    return { state: { ...completed, outcome: { state: event.state, at: event.at } }, logFailure: false };
  }
  const signature = [event.cause, event.category ?? "", event.phase ?? "", event.cause === "writer" ? "" : event.origin ?? "", event.bound?.kind ?? "", event.bound?.limit ?? "", event.bound?.observed ?? "",
    JSON.stringify(event.progress ?? null), event.declinedCount ?? "", event.declinedIdsFingerprint ?? (event.declinedIdsKnown === false ? "ids-unknown" : ""), event.failureDetailHash ?? "",
    event.cause === "writer" ? closedWriter(event.writerCategory, WRITER_CATEGORIES) ?? "" : "", event.cause === "writer" ? closedWriter(event.writerCauseClass, WRITER_CAUSE_CLASSES) ?? "" : ""].join("\0");
  const changed = state.failureSignature !== signature;
  const { activity: _activity, lastAttempt: _lastAttempt, ...completed } = state;
  return {
    state: { ...completed, outcome: { state: "failed", at: event.at, cause: event.cause, ...(event.category ? { category: event.category } : {}), ...(event.phase ? { phase: event.phase } : {}),
      ...(event.origin ? { origin: event.origin } : {}), ...(event.bound ? { bound: event.bound } : {}), ...(event.progress ? { progress: event.progress } : {}),
      ...(event.declinedCount === undefined ? {} : { declinedCount: event.declinedCount }), ...(event.declinedIdsKnown === false ? { declinedIdsKnown: false as const } : {}),
      ...(event.cause === "declined" && event.placementActive === false ? { placementActive: false as const } : {}), ...writerFields(event) },
      failureSignature: signature },
    logFailure: changed,
  };
}

function writerFields(value: { cause?: string } & MemorySyncWriterRefusal): MemorySyncWriterRefusal {
  if (value.cause !== "writer") return {};
  const writerCategory = closedWriter(value.writerCategory, WRITER_CATEGORIES), writerCauseClass = closedWriter(value.writerCauseClass, WRITER_CAUSE_CLASSES);
  return { ...(writerCategory ? { writerCategory } : {}), ...(writerCauseClass ? { writerCauseClass } : {}) };
}

interface MemorySyncView {
  state: "disabled" | "unavailable" | "notrun" | "not-configured" | "stopped" | "ok" | "failed" | "unknown";
  at?: number;
  cause?: MemorySyncCause;
  declinedCount?: number;
  declinedIdsKnown?: false;
  withheldCount?: number;
  exportedCount?: number;
  placementActive?: false;
  writerCategory?: string;
  writerCauseClass?: string;
  category?: MemorySyncFailureCategory;
  phase?: MemorySyncPhase;
  origin?: MemorySyncFailureOrigin;
  bound?: MemorySyncBoundView;
  progress?: MemorySyncProgressView;
  partialProgress?: MemorySyncProgressView;
  lastSuccess?: MemorySyncLastSuccess;
  activity?: MemorySyncActivity;
  nextStep?: string;
  lastAttempt?: { state: "skipped"; at: number; reason: MemorySyncSkipReason };
}

export function memorySyncNextStep(cause: MemorySyncCause, category?: MemorySyncFailureCategory): string {
  if (cause === "remote" && category === "remote") return "check that the sync remote is configured, private and reachable, then retry ahub memory sync";
  if (cause === "binding" && category === "source-selection") return "close other memory writers, then rerun ahub memory sync";
  if (category === "policy" || cause === "policy") return "check the current memory privacy policy, then retry ahub memory sync as a person";
  if (category === "lock-owner-unknown") return "inspect the lock with amem sync --status; verify its owner or repair the lock before retrying";
  if (category === "lock" || cause === "lock") return "inspect the lock with amem sync --status; wait for its owner or repair the lock before retrying";
  if (category === "size-bound" || cause === "bound") return "retain the inputs and review the reported memory sync bound before retrying";
  if (cause === "unknown-outcome") return "recheck amem sync --status and the private remote before retrying";
  if (cause === "checkpoint-pending" || cause === "checkpoint-refused") return "review amem migrate --sync-placement --dry-run before continuing the placement checkpoint";
  if (cause === "unavailable") return "inspect the active placement and writer inventory with amem migrate --sync-placement --dry-run";
  return cause === "declined" ? "ahub memory declined"
    : cause === "remote" ? "configure a private sync remote"
    : cause === "binding" ? "ahub memory profile-check"
    : cause === "stopped" ? "retry after hub restart"
    : cause === "writer" ? "repair the amem install and its host pin, then a person runs amem migrate --sync-placement --dry-run"
    : "run ahub memory sync as a person";
}

/** Public status projection. It never includes an id, error string, path, home or fingerprint. */
export function memorySyncView(state: MemorySyncState, availability: "enabled" | "disabled" | "unavailable" | "unknown"): MemorySyncView {
  if (availability !== "enabled") return { state: availability };
  const outcome = state.outcome;
  const lastAttempt = state.lastAttempt;
  const withHistory = <T extends MemorySyncView>(view: T): T => ({
    ...view,
    ...(state.activity ? { activity: state.activity } : {}),
    ...(state.partialProgress ? { partialProgress: state.partialProgress } : {}),
    ...(state.lastSuccess && outcome.state !== "ok" ? { lastSuccess: state.lastSuccess } : {}),
    ...(lastAttempt ? { lastAttempt } : {}),
  });
  if (outcome.state === "notrun") return withHistory({ state: "notrun" });
  if (outcome.state === "not-configured") return withHistory({ state: "not-configured", at: outcome.at, nextStep: memorySyncNextStep("remote") });
  if (outcome.state === "stopped") return withHistory({ state: "stopped", at: outcome.at, nextStep: memorySyncNextStep("stopped") });
  if (outcome.state === "ok") return withHistory({ state: "ok", at: outcome.at, ...placementCounts(outcome.withheldCount, outcome.exportedCount) });
  return withHistory({
    state: "failed", at: outcome.at, cause: outcome.cause,
    ...(outcome.category ? { category: outcome.category } : {}), ...(outcome.phase ? { phase: outcome.phase } : {}), ...(outcome.origin ? { origin: outcome.origin } : {}),
    ...(outcome.bound ? { bound: outcome.bound } : {}), ...(outcome.progress ? { progress: outcome.progress } : {}),
    ...(outcome.declinedCount === undefined ? {} : { declinedCount: outcome.declinedCount }),
    ...(outcome.declinedIdsKnown === false ? { declinedIdsKnown: false } : {}),
    ...(outcome.cause === "declined" && outcome.placementActive === false ? { placementActive: false } : {}),
    ...writerFields(outcome),
    nextStep: memorySyncNextStep(outcome.cause, outcome.category),
  });
}

/** Map the upstream free-form reason into a closed, non-sensitive status cause. */
export function classifyMemorySyncFailure(error: unknown): { cause: "declined"; declinedCount: number } | { cause: Exclude<MemorySyncCause, "declined">; category?: MemorySyncFailureCategory; declinedCount?: never } {
  const text = typeof error === "string" ? error : "";
  const declined = /^the configured privacy policy declines (\d+) long-term entr(y|ies) \([^()\r\n]*\); fix the entry or the policy, then sync again$/.exec(text);
  if (declined) {
    const count = Number(declined[1]);
    const singular = declined[2] === "y";
    if (Number.isSafeInteger(count) && count > 0 && count <= MAX_DECLINED_ROWS && (count === 1) === singular)
      return { cause: "declined", declinedCount: count };
    return { cause: "unknown" };
  }
  if (text === "stopped") return { cause: "stopped" };
  if (text === "no sync remote: a person sets one with `amem sync --remote <private git url>`"
    || text === "no generation sync remote configured"
    || text === "no shard sync remote configured"
    || text === "the sync remote is public; memory syncs only to a private remote"
    || text === "generation sync remote is invalid"
    || text === "generation sync requires positively verified private remote visibility"
    || text === "generation remote lookup failed"
    || text === "generation remote branch identity mismatch") return { cause: "remote" };
  // agent-mem 0.62.0 (#911) distinguishes these two errors from a proven live holder's typed busy skip.
  if (text === "the sync lock could not be read or its owner could not be verified; check that no amem sync is running, then inspect sync.lock in the memory directory or its shard-sync folder")
    return { cause: "lock", category: "lock-owner-unknown" };
  if (text === "the memory mutation lock could not be opened or checked; check that no amem command is running, then inspect mutation-lock.db in the memory directory or its shard-sync folder"
    || text === "shard sync unavailable" || text === "generation sync unavailable"
    || text === "sharded sync binding or policy unavailable or changed") return { cause: "lock", category: "lock" };
  if (text === "binding changed" || text === "generation profile unavailable") return { cause: "binding" };
  if (["git init failed: ", "the remote could not be set: ", "git add failed: ", "commit failed: ", "fetch failed: ", "checkout failed: ", "merge failed: ", "push failed: ",
    "generation staging failed", "generation commit failed", "generation fetch failed", "generation push failed"].some(prefix => text.startsWith(prefix))) return { cause: "transport" };
  return { cause: "unknown" };
}
export function memorySyncFailureDetailHash(error: unknown): string {
  const canonical = typeof error === "string" ? error : "<missing-or-non-string-error>";
  return createHash("sha256").update(canonical).digest("hex");
}

interface DeclinedMemoryInspection {
  rows: readonly { id: string }[];
  declinedIdsFingerprint: string;
  complete: boolean;
}

/** Use complete all-target inspection when available; otherwise keep the package's first-target count and say ids are unknown. */
export function memorySyncDeclinedDetails(
  canonical: { cause: "declined"; declinedCount: number },
  inspection?: DeclinedMemoryInspection,
): { cause: "declined"; declinedCount: number; declinedIdsFingerprint?: string; declinedIdsKnown?: false } {
  const fingerprintValid = /^[a-f0-9]{64}$/.test(inspection?.declinedIdsFingerprint ?? "");
  const idsAvailable = !!inspection && inspection.rows.every(row => typeof row.id === "string" && row.id !== "(no id)");
  if (inspection?.complete && inspection.rows.length > 0 && inspection.rows.length <= MAX_DECLINED_ROWS && fingerprintValid && idsAvailable) {
    return { cause: "declined", declinedCount: inspection.rows.length, declinedIdsFingerprint: inspection.declinedIdsFingerprint };
  }
  return { ...canonical, declinedIdsKnown: false };
}
