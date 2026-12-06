import { scanEventLines, type StampedEvent } from "./events.ts";
import { segmentsOf, streamEnd } from "./log-rotation.ts";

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
interface ExportGap { from: number; to: number; reasons: ("rotated" | "unparsed" | "cursor-ahead" | "unstable")[]; unparsed?: number }
interface ExportTrailer { type: "trailer"; schema: typeof EXPORT_SCHEMA; exported: number; scanned: number; skipped: number; nextCursor: string; incomplete: boolean; gap?: ExportGap }

const CURSOR_PREFIX = "c1.";
const encodeCursor = (offset: number): string => CURSOR_PREFIX + Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url");
/** undefined for anything that is not a cursor this version wrote; the caller refuses it. */
function decodeCursor(text: string): number | undefined {
  if (!text.startsWith(CURSOR_PREFIX) || text.length > 64) return undefined;
  try {
    const value = JSON.parse(Buffer.from(text.slice(CURSOR_PREFIX.length), "base64url").toString("utf8")) as { o?: unknown };
    return typeof value.o === "number" && Number.isSafeInteger(value.o) && value.o >= 0 ? value.o : undefined;
  } catch { return undefined; }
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
  const model = closedName(raw.servedModel) ?? closedName(raw.model); if (model) usage.model = model;
  if (Object.keys(usage).length) row.usage = usage;
  if (e.type === "route") {
    if (raw.chosenAlias === null) row.chosenAlias = null; else { const alias = closedName(raw.chosenAlias); if (alias) row.chosenAlias = alias; }
    const margin = num(raw.margin); if (margin !== undefined) row.margin = margin;
    if (typeof raw.fallbackApplied === "boolean") row.fallbackApplied = raw.fallbackApplied;
    const decider = raw.decider as { provider?: unknown; model?: unknown; version?: unknown } | null | undefined;
    if (decider === null) row.decider = null;
    else if (decider && closedName(decider.provider) && closedName(decider.model)) row.decider = { provider: closedName(decider.provider)!, model: closedName(decider.model)!, ...(closedName(decider.version) ? { version: closedName(decider.version)! } : {}) };
    const shadow = id(raw.decision); if (shadow) row.adecShadowId = shadow;
  }
  if (e.type === "route_outcome") { const shadow = id(raw.decision); if (shadow) row.adecShadowId = shadow; }
  return row;
}

interface ExportInput { file: string; projectId: string; cursor?: string; limit?: number }
interface ExportResult { rows: ExportRow[]; trailer: ExportTrailer }
export class ExportInputError extends Error {}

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
      if (!line.trim()) { scanned++; return; }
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
  const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  if (input.cursor !== undefined && cursor === undefined) throw new ExportInputError("--cursor is not a cursor from this export; pass the nextCursor of the previous trailer unchanged");
  for (let attempt = 0; ; attempt++) {
    const before = segmentsOf(input.file);
    const oldest = before[0]?.start ?? 0, end = streamEnd(before);
    const reasons: ExportGap["reasons"] = [];
    let from = cursor ?? oldest, gapFrom = Infinity, gapTo = 0;
    if (cursor !== undefined && before.length && cursor < oldest) { reasons.push("rotated"); gapFrom = Math.min(gapFrom, cursor); gapTo = Math.max(gapTo, oldest); from = oldest; }
    else if (cursor !== undefined && cursor > end) { reasons.push("cursor-ahead"); gapFrom = Math.min(gapFrom, oldest); gapTo = Math.max(gapTo, cursor); from = oldest; }
    else if (cursor !== undefined && !before.length && cursor > 0) { reasons.push("cursor-ahead"); gapFrom = 0; gapTo = cursor; from = 0; }
    const read = readWindow(input.file, from, limit, input.projectId);
    const after = segmentsOf(input.file);
    const stable = after.length === before.length && after.every((segment, i) => segment.path === before[i]!.path && segment.start === before[i]!.start);
    if (!stable && attempt < 3) continue; // a rotation moved a file while it was read: read again
    let unparsed = 0;
    if (read.unparsed) { reasons.push("unparsed"); gapFrom = Math.min(gapFrom, read.unparsed.from); gapTo = Math.max(gapTo, read.unparsed.to); unparsed = read.unparsed.count; }
    if (!stable) { reasons.push("unstable"); gapFrom = Math.min(gapFrom, read.position); gapTo = Math.max(gapTo, streamEnd(after)); } // the log kept rotating under three reads: say so, never claim a complete page
    const incomplete = reasons.length > 0;
    const gap: ExportGap | undefined = reasons.length ? { from: gapFrom, to: gapTo, reasons, ...(unparsed ? { unparsed } : {}) } : undefined;
    const trailer: ExportTrailer = { type: "trailer", schema: EXPORT_SCHEMA, exported: read.rows.length, scanned: read.scanned, skipped: read.skipped, nextCursor: encodeCursor(read.position), incomplete, ...(gap ? { gap } : {}) };
    return { rows: read.rows, trailer };
  }
}
