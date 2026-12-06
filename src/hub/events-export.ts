import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { scanEventLines, type StampedEvent } from "./events.ts";
import { safeModelLabel } from "../omniroute/usage.ts";
import { segmentsOf, streamEnd, type Segment } from "./log-rotation.ts";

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
interface ExportGap { from: number; to: number; reasons: ("rotated" | "unparsed" | "cursor-ahead" | "replaced" | "unstable")[]; unparsed?: number }
interface ExportTrailer { type: "trailer"; schema: typeof EXPORT_SCHEMA; exported: number; scanned: number; skipped: number; nextCursor: string; incomplete: boolean; gap?: ExportGap }

const CURSOR_PREFIX = "c2.";
const TAIL_BYTES = 32;
/** The cursor is the stream offset plus a short fingerprint of the bytes just before it, so a log that was replaced (not rotated) is told apart from the stream the cursor was read from. */
const encodeCursor = (offset: number, tail?: string, identity?: string): string => CURSOR_PREFIX + Buffer.from(JSON.stringify({ o: offset, ...(tail ? { t: tail } : {}), ...(identity ? { i: identity } : {}) }), "utf8").toString("base64url");
/** undefined for anything that is not a cursor this version wrote; the caller refuses it. */
function decodeCursor(text: string): { offset: number; tail?: string; identity?: string } | undefined {
  if (!text.startsWith(CURSOR_PREFIX) || text.length > 128) return undefined;
  try {
    const value = JSON.parse(Buffer.from(text.slice(CURSOR_PREFIX.length), "base64url").toString("utf8")) as { o?: unknown; t?: unknown; i?: unknown };
    if (typeof value.o !== "number" || !Number.isSafeInteger(value.o) || value.o < 0) return undefined;
    if (value.t !== undefined && (typeof value.t !== "string" || !/^[0-9a-f]{16}$/.test(value.t))) return undefined;
    if (value.i !== undefined && (typeof value.i !== "string" || !/^[0-9a-f]{16}$/.test(value.i))) return undefined;
    return { offset: value.o, ...(typeof value.t === "string" ? { tail: value.t } : {}), ...(typeof value.i === "string" ? { identity: value.i } : {}) };
  } catch { return undefined; }
}
/** The fingerprint of the TAIL_BYTES before `offset`, or undefined when those bytes are not (or no longer) in the stream: nothing is then claimed about them. */
function tailOf(segments: readonly Segment[], offset: number): string | undefined {
  const from = offset - TAIL_BYTES;
  if (from < (segments[0]?.start ?? 0) || offset > streamEnd(segments)) return undefined;
  const out = Buffer.alloc(TAIL_BYTES);
  let filled = 0;
  for (const segment of segments) {
    if (segment.start + segment.size <= from || segment.start >= offset) continue;
    const fd = openSync(segment.path, "r");
    try {
      const start = Math.max(from, segment.start), want = Math.min(offset, segment.start + segment.size) - start;
      const n = readSync(fd, out, start - from, want, start - segment.start);
      if (n !== want) return undefined;
      filled += n;
    } finally { closeSync(fd); }
  }
  return filled === TAIL_BYTES ? createHash("sha256").update(out).digest("hex").slice(0, 16) : undefined;
}

/**
 * The identity of the file holding the byte just before `offset`: its device, inode and the stream offset it starts at, hashed. A rotation renames that file (same inode, same start); a log that was deleted and
 * written again is another file, so a cursor from the old one never silently skips the new one's bytes. Undefined when the offset is 0 or no listed segment holds it.
 */
function identityOf(segments: readonly Segment[], offset: number): string | undefined {
  const segment = segments.find(s => s.start < offset && offset <= s.start + s.size);
  if (!segment) return undefined;
  const stat = statSync(segment.path);
  return createHash("sha256").update(`${stat.dev}:${stat.ino}:${segment.start}`).digest("hex").slice(0, 16);
}

/** The project id every row carries: a remote URL's credentials, query and fragment are dropped, and anything outside a short identifier grammar becomes a digest of the raw key. */
export function exportProjectId(key: string): string {
  // The query and fragment go first, then the `.git` suffix and trailing slashes memoryProjectKey only removes at the very end, so one origin has one id however it is spelled.
  const stripped = key.replace(/[?#].*$/s, "").replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@]*@/, "$1").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return /^[A-Za-z0-9][A-Za-z0-9._:/@~+-]{0,199}$/.test(stripped) && !/\/\/[^/]*@/.test(stripped) ? stripped : `sha256:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
}

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const id = (value: unknown, max = 128): string | undefined => typeof value === "string" && value.length > 0 && value.length <= max && !/[\s\0]/.test(value) ? value : undefined;
const closedName = (value: unknown): string | undefined => typeof value === "string" && /^[A-Za-z0-9_.:@-]{1,96}$/.test(value) ? value : undefined;

/** The kinds a consumer ingests. Everything else stays in the log and is counted as skipped, never copied. */
const KINDS = new Set(["task", "turn_start", "turn_end", "route", "route_outcome", "usage", "tokens"]);

function exportRow(e: StampedEvent, seq: number, projectId: string): ExportRow | undefined {
  if (!KINDS.has(e.type) || typeof e.at !== "string") return undefined;
  const raw = e as unknown as Record<string, unknown>;
  const row: ExportRow = { schema: EXPORT_SCHEMA, projectId, seq, at: e.at, kind: e.type };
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

/** One bounded read of the stream from `from`: whole lines only, at most `limit` emitted rows. */
function readWindow(file: string, from: number, limit: number, projectId: string): { rows: ExportRow[]; position: number; scanned: number; skipped: number; unparsed: { from: number; to: number; count: number } | undefined } {
  const rows: ExportRow[] = [];
  let scanned = 0, skipped = 0, position = from;
  const bad: { value?: { from: number; to: number; count: number } } = {};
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
      if (!event) { const to = offset + Buffer.byteLength(line) + 1; bad.value = bad.value ? { from: bad.value.from, to, count: bad.value.count + 1 } : { from: offset, to, count: 1 }; return; }
      const row = exportRow(event, offset, projectId);
      if (row) rows.push(row); else skipped++;
    }, Math.min(end, position + window));
    if (stopAt !== undefined) { position = stopAt; break; }
    if (next === position) { if (position + window >= end) break; window *= 2; continue; } // a line longer than the window: widen it
    position = next;
  }
  return { rows, position, scanned, skipped, unparsed: bad.value };
}

/**
 * The next page after `cursor` (the start of the stream without one). Never writes. A rotation that dropped bytes the cursor still needed, a cursor past the end of the log (a replaced log) and a line that
 * cannot be parsed all set `incomplete` with the gap's byte bounds; the cursor then still moves forward, so a consumer reports the gap and resumes.
 */
export function exportEvents(input: ExportInput): ExportResult {
  const limit = input.limit ?? EXPORT_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > EXPORT_MAX_LIMIT) throw new ExportInputError(`--limit takes 1 to ${EXPORT_MAX_LIMIT}`);
  const parsed = input.cursor === undefined ? undefined : decodeCursor(input.cursor), cursor = parsed?.offset;
  if (input.cursor !== undefined && parsed === undefined) throw new ExportInputError("--cursor is not a cursor from this export; pass the nextCursor of the previous trailer unchanged");
  for (let attempt = 0; ; attempt++) {
    // Only a missing log reads as empty: an unreadable one (permissions, I/O) is an error, never a page that looks complete.
    let before: Segment[];
    try { before = segmentsOf(input.file, true); } catch (error) { throw new ExportAccessError(`the events log is not readable (${(error as NodeJS.ErrnoException).code ?? "error"})`); }
    input.afterList?.(attempt);
    const oldest = before[0]?.start ?? 0, end = streamEnd(before);
    const reasons: ExportGap["reasons"] = [];
    let from = cursor ?? oldest, gapFrom = Infinity, gapTo = 0;
    if (cursor !== undefined && before.length && cursor < oldest) { reasons.push("rotated"); gapFrom = Math.min(gapFrom, cursor); gapTo = Math.max(gapTo, oldest); from = oldest; }
    else if (cursor !== undefined && cursor > end) { reasons.push("cursor-ahead"); gapFrom = Math.min(gapFrom, oldest); gapTo = Math.max(gapTo, cursor); from = oldest; }
    else if (cursor !== undefined && !before.length && cursor > 0) { reasons.push("cursor-ahead"); gapFrom = 0; gapTo = cursor; from = 0; }
    // A rotation can remove a segment between listing and opening it: read again, and after three tries say so instead of exiting without a trailer.
    let read: ReturnType<typeof readWindow>, tail: string | undefined, identity: string | undefined, vanished = false;
    try {
      if (cursor !== undefined && !reasons.length && cursor <= end && (parsed?.tail || parsed?.identity)) {
        // The same bytes before the cursor are not enough (two logs can share a suffix), and neither is the same file alone (an inode can be reused): either differing means another log.
        const nowIdentity = identityOf(before, cursor), nowTail = tailOf(before, cursor);
        if (parsed.identity !== undefined && nowIdentity !== undefined && nowIdentity !== parsed.identity || parsed.tail !== undefined && nowTail !== undefined && nowTail !== parsed.tail) { reasons.push("replaced"); gapFrom = Math.min(gapFrom, cursor); gapTo = Math.max(gapTo, end); from = oldest; }
      }
      read = readWindow(input.file, from, limit, input.projectId);
      const listed = segmentsOf(input.file);
      tail = tailOf(listed, read.position); identity = identityOf(listed, read.position);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (attempt < 3) continue;
      vanished = true; read = { rows: [], position: from, scanned: 0, skipped: 0, unparsed: undefined }; tail = undefined; identity = undefined;
    }
    const after = segmentsOf(input.file);
    const stable = !vanished && after.length === before.length && after.every((segment, i) => segment.path === before[i]!.path && segment.start === before[i]!.start);
    if (!stable && attempt < 3) continue; // a rotation moved a file while it was read: read again
    if (!stable) {
      // The log kept rotating under three reads: no row is returned and the cursor stays where the caller had it, so the next call reads this span again instead of skipping it.
      const gap: ExportGap = { from: cursor ?? oldest, to: Math.max(streamEnd(after), end), reasons: [...reasons, "unstable"] };
      return { rows: [], trailer: { type: "trailer", schema: EXPORT_SCHEMA, exported: 0, scanned: 0, skipped: 0, nextCursor: input.cursor ?? encodeCursor(oldest), incomplete: true, gap } };
    }
    let unparsed = 0;
    if (read.unparsed) { reasons.push("unparsed"); gapFrom = Math.min(gapFrom, read.unparsed.from); gapTo = Math.max(gapTo, read.unparsed.to); unparsed = read.unparsed.count; }
    const incomplete = reasons.length > 0;
    const gap: ExportGap | undefined = reasons.length ? { from: gapFrom, to: gapTo, reasons, ...(unparsed ? { unparsed } : {}) } : undefined;
    const trailer: ExportTrailer = { type: "trailer", schema: EXPORT_SCHEMA, exported: read.rows.length, scanned: read.scanned, skipped: read.skipped, nextCursor: encodeCursor(read.position, tail, identity), incomplete, ...(gap ? { gap } : {}) };
    return { rows: read.rows, trailer };
  }
}
