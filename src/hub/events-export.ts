import { createHash } from "node:crypto";
import { scanEventLines, type StampedEvent } from "./events.ts";
import { safeModelLabel } from "../omniroute/usage.ts";
import { readEpoch, segmentsOf, streamEnd, type Segment } from "./log-rotation.ts";

/**
 * #1959: the versioned, read-only, incremental export of `events.jsonl`.
 *
 * It only opens the log's segments for reading (`segmentsOf` lists a directory, `scanEventLines` opens read-only): no lock, no migration, no write, and it needs no daemon.
 * A row's `seq` is the byte offset of its line in the one stream the rotated segments and the live file make (`log-rotation.ts`), so it is unique, increasing and keeps its meaning across a rotation.
 * The cursor is that stream offset after the last emitted row, wrapped so a consumer treats it as opaque. Content-free by construction: rows are built from an allowlist of ids, counts, flags and
 * closed names; a message body, a title or a path is never copied, whatever the event carries.
 */
const EXPORT_SCHEMA = "agent-hub.events-export/v1";
const EXPORT_DEFAULT_LIMIT = 1000;
const EXPORT_MAX_LIMIT = 10_000;

interface ExportUsage {
  tokens?: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens?: number; reasoningTokens?: number; model?: string;
}
interface ExportRow {
  schema: typeof EXPORT_SCHEMA;
  projectId: string;
  epoch: string;
  seq: number;
  at: string;
  kind: string;
  peer?: string;
  taskId?: number;
  turnId?: string;
  event?: string;
  state?: string;
  class?: string;
  usage?: ExportUsage;
  pii?: boolean;
  private?: boolean;
  chosenAlias?: string | null;
  margin?: number;
  fallbackApplied?: boolean;
  decider?: { provider: string; model: string; version?: string } | null;
  adecShadowId?: string;
}
interface ExportGap { from: number; to: number; reasons: ("rotated" | "unparsed" | "replaced")[]; unparsed?: number }
interface ExportTrailer { type: "trailer"; schema: typeof EXPORT_SCHEMA; exported: number; scanned: number; skipped: number; nextCursor: string; incomplete: boolean; gap?: ExportGap }

const CURSOR_PREFIX = "c3.";
const EPOCH_FIELD = /^(legacy|[0-9a-f]{32})$/;
/** The cursor is the log's epoch and a stream offset (#1959 redesign): identity is explicit, never inferred from bytes, inodes or fingerprints. Consumers treat it as opaque. */
const encodeCursor = (epoch: string, offset: number): string => CURSOR_PREFIX + Buffer.from(JSON.stringify({ e: epoch, o: offset }), "utf8").toString("base64url");
/** undefined for anything that is not a cursor this version wrote; the caller refuses it. */
function decodeCursor(text: string): { epoch: string; offset: number } | undefined {
  if (!text.startsWith(CURSOR_PREFIX) || text.length > 128) return undefined;
  try {
    const value = JSON.parse(Buffer.from(text.slice(CURSOR_PREFIX.length), "base64url").toString("utf8")) as { e?: unknown; o?: unknown };
    if (typeof value.o !== "number" || !Number.isSafeInteger(value.o) || value.o < 0 || typeof value.e !== "string" || !EPOCH_FIELD.test(value.e)) return undefined;
    return { epoch: value.e, offset: value.o };
  } catch { return undefined; }
}

/**
 * The project id every row carries. One canonical form is computed first (scheme and host lower-cased, credentials, query, fragment, `.git` and trailing slashes removed), then validated; a form outside
 * a short identifier grammar (IPv6 hosts, spaces) becomes a digest of the canonical form, never of the raw key, so every spelling of one origin has one id.
 */
export function exportProjectId(key: string): string {
  const noTail = key.replace(/[?#].*$/s, "");
  const canonical = noTail.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)(?:[^/@]*@)?(\[[^\]]*\]|[^/]*)/, (_m, scheme: string, host: string) => `${scheme.toLowerCase()}${host.toLowerCase()}`)
    .replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return /^[A-Za-z0-9][A-Za-z0-9._:/@~+-]{0,199}$/.test(canonical) ? canonical : `sha256:${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
}

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const id = (value: unknown, max = 128): string | undefined => typeof value === "string" && value.length > 0 && value.length <= max && !/[\s\0]/.test(value) ? value : undefined;
const closedName = (value: unknown): string | undefined => typeof value === "string" && /^[A-Za-z0-9_.:@-]{1,96}$/.test(value) ? value : undefined;

/** The kinds a consumer ingests. Everything else stays in the log and is counted as skipped, never copied. */
const KINDS = new Set(["task", "turn_start", "turn_end", "route", "route_outcome", "usage", "tokens"]);

/** undefined: not an ingested kind (skipped). "unparsed": an ingested kind that lacks its `at`, counted as an unparsable line so the page reads incomplete. */
function exportRow(e: StampedEvent, seq: number, projectId: string, epoch: string): ExportRow | "unparsed" | undefined {
  if (!KINDS.has(e.type)) return undefined;
  if (typeof e.at !== "string") return "unparsed";
  const raw = e as unknown as Record<string, unknown>;
  const row: ExportRow = { schema: EXPORT_SCHEMA, projectId, epoch, seq, at: e.at, kind: e.type };
  const peer = closedName(raw.peer); if (peer) row.peer = peer;
  const taskId = e.type === "task" ? num(raw.id) : num(raw.task); if (taskId !== undefined) row.taskId = taskId;
  const turnId = e.type === "turn_start" || e.type === "turn_end" ? id(raw.turn) : e.type === "route_outcome" ? id(raw.turnId) : e.type === "route" ? id(raw.turn) : undefined;
  if (turnId) row.turnId = turnId;
  if (e.type === "task") {
    const event = closedName(raw.event), state = closedName(raw.state), cls = closedName(raw.class);
    if (event) row.event = event; if (state) row.state = state; if (cls) row.class = cls;
  }
  if (typeof raw.pii === "boolean") row.pii = raw.pii;
  if (typeof raw.private === "boolean") row.private = raw.private;
  const usage: ExportUsage = {};
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens", "reasoningTokens"] as const) { const n = num(raw[key]); if (n !== undefined) usage[key] = n; }
  const tokens = e.type === "turn_end" ? num(raw.tokens) : e.type === "tokens" ? num(raw.n) : undefined; if (tokens !== undefined) usage.tokens = tokens;
  const model = safeModelLabel(raw.servedModel) ?? safeModelLabel(raw.model); if (model) usage.model = model;
  if (Object.keys(usage).length) row.usage = usage;
  if (e.type === "route") {
    if (raw.chosenAlias === null) row.chosenAlias = null; else { const alias = safeModelLabel(raw.chosenAlias); if (alias) row.chosenAlias = alias; }
    const margin = num(raw.margin); if (margin !== undefined) row.margin = margin;
    if (typeof raw.fallbackApplied === "boolean") row.fallbackApplied = raw.fallbackApplied;
    const decider = raw.decider as { provider?: unknown; model?: unknown; version?: unknown } | null | undefined;
    if (decider === null) row.decider = null;
    else if (decider && closedName(decider.provider) && safeModelLabel(decider.model)) row.decider = { provider: closedName(decider.provider)!, model: safeModelLabel(decider.model)!, ...(closedName(decider.version) ? { version: closedName(decider.version)! } : {}) };
    const shadow = id(raw.decision); if (shadow) row.adecShadowId = shadow;
  }
  if (e.type === "route_outcome") { const shadow = id(raw.decision); if (shadow) row.adecShadowId = shadow; }
  return row;
}

/** `afterList` is a test seam called after each listing of the log's segments, so a test can rotate the log between listing and reading. */
interface ExportInput { file: string; projectId: string; cursor?: string; limit?: number; afterList?: (attempt: number) => void }
interface ExportResult { rows: ExportRow[]; trailer: ExportTrailer }
export class ExportInputError extends Error {}
/** The log cannot be read (not merely absent): the command fails instead of printing a trailer that reads complete. */
export class ExportAccessError extends Error {}
/** The log kept changing under every read: the command exits 75 (retry) with no page and no trailer. */
export class ExportRetryError extends Error {}

/** One bounded read of the stream from `from`: whole lines only, at most `limit` emitted rows. */
function readWindow(file: string, from: number, limit: number, projectId: string, epoch: string): { rows: ExportRow[]; position: number; scanned: number; skipped: number; unparsed: { from: number; to: number; count: number } | undefined } {
  const rows: ExportRow[] = [];
  let scanned = 0, skipped = 0, position = from;
  const bad: { value?: { from: number; to: number; count: number } } = {};
  const markBad = (offset: number, line: string) => { const to = offset + Buffer.byteLength(line) + 1; bad.value = bad.value ? { from: bad.value.from, to, count: bad.value.count + 1 } : { from: offset, to, count: 1 }; };
  let window = 4 << 20;
  const end = streamEnd(segmentsOf(file));
  while (position < end && rows.length < limit) {
    let stopAt: number | undefined;
    const next = scanEventLines(file, position, (line, offset) => {
      if (stopAt !== undefined) return;
      if (rows.length >= limit) { stopAt = offset; return; }
      if (!line.trim()) { scanned++; skipped++; return; }
      scanned++;
      let event: StampedEvent | undefined;
      try { const parsed = JSON.parse(line) as unknown; event = parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as { type?: unknown }).type === "string" ? parsed as StampedEvent : undefined; } catch { event = undefined; }
      if (!event) { markBad(offset, line); return; }
      const row = exportRow(event, offset, projectId, epoch);
      if (row === "unparsed") markBad(offset, line); else if (row) rows.push(row); else skipped++;
    }, Math.min(end, position + window));
    if (stopAt !== undefined) { position = stopAt; break; }
    if (next === position) { if (position + window >= end) break; window *= 2; continue; } // a line longer than the window: widen it
    position = next;
  }
  return { rows, position, scanned, skipped, unparsed: bad.value };
}

/**
 * The next page after `cursor` (the start of the stream without one). Never writes. Outcomes by the cursor's explicit log identity (#1959): the same epoch with the offset in range continues; an offset below the
 * oldest kept byte is a `rotated` gap; an offset past the end, or another epoch, is a `replaced` gap that resumes from the oldest byte of the new stream. A log written before the sidecar existed is epoch `legacy`,
 * and `legacy` to a real epoch is a continuation. An unparsable line (or an ingested kind without `at`) is a gap too.
 */
export function exportEvents(input: ExportInput): ExportResult {
  const limit = input.limit ?? EXPORT_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > EXPORT_MAX_LIMIT) throw new ExportInputError(`--limit takes 1 to ${EXPORT_MAX_LIMIT}`);
  const parsed = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  if (input.cursor !== undefined && parsed === undefined) throw new ExportInputError("--cursor is not a cursor from this export; pass the nextCursor of the previous trailer unchanged");
  const unreadable = (error: unknown): ExportAccessError => new ExportAccessError(`the events log is not readable (${(error as NodeJS.ErrnoException).code ?? "error"}); fix its permissions and run the export again`);
  for (let attempt = 0; ; attempt++) {
    // Only a missing log reads as empty: an unreadable one (permissions, I/O) is an error, never a page that looks complete.
    let before: Segment[], epoch: string;
    try { before = segmentsOf(input.file, true); epoch = readEpoch(input.file); } catch (error) { throw unreadable(error); }
    input.afterList?.(attempt);
    const oldest = before[0]?.start ?? 0, end = streamEnd(before);
    const reasons: ExportGap["reasons"] = [];
    let from = parsed?.offset ?? oldest, gapFrom = Infinity, gapTo = 0;
    if (parsed) {
      const sameLog = parsed.epoch === epoch || parsed.epoch === "legacy";
      if (!sameLog || parsed.offset > end) { reasons.push("replaced"); gapFrom = parsed.offset; gapTo = oldest; from = oldest; }
      else if (before.length && parsed.offset < oldest) { reasons.push("rotated"); gapFrom = parsed.offset; gapTo = oldest; from = oldest; }
    }
    let read: ReturnType<typeof readWindow>;
    try { read = readWindow(input.file, from, limit, input.projectId, epoch); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unreadable(error);
      // A rotation can remove a segment between listing and opening it: read again.
      if (attempt < 3) continue;
      throw new ExportRetryError("the events log kept changing while it was read; run the export again in a moment");
    }
    let after: Segment[], epochAfter: string;
    try { after = segmentsOf(input.file, true); epochAfter = readEpoch(input.file); } catch (error) { throw unreadable(error); }
    const stable = epochAfter === epoch && after.length === before.length && after.every((segment, i) => segment.path === before[i]!.path && segment.start === before[i]!.start);
    if (!stable) {
      if (attempt < 3) continue; // a rotation or a reset moved a file while it was read: read again
      throw new ExportRetryError("the events log kept changing while it was read; run the export again in a moment");
    }
    let unparsed = 0;
    if (read.unparsed) { reasons.push("unparsed"); gapFrom = Math.min(gapFrom, read.unparsed.from); gapTo = Math.max(gapTo, read.unparsed.to); unparsed = read.unparsed.count; }
    const gap: ExportGap | undefined = reasons.length ? { from: gapFrom, to: gapTo, reasons, ...(unparsed ? { unparsed } : {}) } : undefined;
    const trailer: ExportTrailer = { type: "trailer", schema: EXPORT_SCHEMA, exported: read.rows.length, scanned: read.scanned, skipped: read.skipped, nextCursor: encodeCursor(epoch, read.position), incomplete: reasons.length > 0, ...(gap ? { gap } : {}) };
    return { rows: read.rows, trailer };
  }
}
