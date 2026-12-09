import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { eventEpochPath, isEventEpoch, readEventEpoch } from "./events-epoch.ts";
import { segmentStartOf } from "./log-rotation.ts";
import { projectEventRow, type EventExportFields } from "./events-export-row.ts";

const SCHEMA = "agent-hub.events-export/v1";
interface Cursor { epoch: string; offset: number }
interface EventExportOptions { projectId: string; cursor?: string; limit: number }
type EventRow = EventExportFields & Cursor & { schema: typeof SCHEMA; projectId: string };
interface Gap { epoch?: string; from: number; to?: number }
interface Unparsed { count: number; from: number; to: number }
interface Trailer {
  type: "trailer";
  schema: typeof SCHEMA;
  exported: number;
  nextCursor: string | null;
  complete: boolean;
  reason?: "rotated" | "replaced" | "unparsed" | "no-identity" | "unreadable" | "unstable";
  gap?: Gap;
  unparsed?: Unparsed;
}
interface EventExportResult { rows: EventRow[]; trailer: Trailer; exit: 0 | 1 | 75; diagnostic?: string }

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

export class InvalidEventCursor extends Error {}

function decodeCursor(input?: string): Cursor | undefined {
  if (input === undefined) return undefined;
  try {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(input)) throw new Error();
    const cursor = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Cursor;
    if (isEventEpoch(cursor?.epoch) && Number.isSafeInteger(cursor.offset) && cursor.offset >= 0 && encodeCursor(cursor) === input) return cursor;
  } catch { /* one fixed refusal for any malformed cursor */ }
  throw new InvalidEventCursor("invalid event cursor; pass nextCursor from a prior export or omit --cursor");
}

interface Segment { path: string; start: number; size: number; stat: Stats; live: boolean }
interface Snapshot { segments: Segment[]; epoch: string | undefined; signature: string }
class ReadFailure extends Error {
  constructor(readonly file: string) { super("cannot read event export input " + basename(file)); }
}
class StreamChanged extends Error {}

function checked<T>(file: string, read: () => T): T {
  try { return read(); } catch { throw new ReadFailure(file); }
}

function snapshot(file: string): Snapshot {
  const dir = dirname(file);
  const names = checked(dir, () => {
    try { return readdirSync(dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
  const segments: Segment[] = [];
  for (const name of names) {
    const start = segmentStartOf(name, file);
    if (start === undefined) continue;
    const path = join(dir, name);
    const stat = checked(path, () => statSync(path, { throwIfNoEntry: false }));
    if (!stat) throw new StreamChanged();
    if (!stat.isFile()) throw new ReadFailure(path);
    segments.push({ path, start, size: stat.size, stat, live: false });
  }
  segments.sort((a, b) => a.start - b.start);
  const last = segments.at(-1);
  const stat = checked(file, () => statSync(file, { throwIfNoEntry: false }));
  if (stat) {
    if (!stat.isFile()) throw new ReadFailure(file);
    segments.push({ path: file, start: last ? last.start + last.size : 0, size: stat.size, stat, live: true });
  }
  const epoch = checked(eventEpochPath(file), () => readEventEpoch(file));
  // Ordinary append does not invalidate a bounded read of the old live prefix.
  const signature = JSON.stringify(segments.map(s => [s.path, s.start, s.stat.dev, s.stat.ino, s.live ? null : s.size]));
  return { segments, epoch, signature };
}

function matches(before: Snapshot, after: Snapshot): boolean {
  return before.epoch === after.epoch && before.signature === after.signature
    && before.segments.every((s, i) => after.segments[i]!.size >= s.size);
}

/** Chunks preserve byte offsets even for a multibyte row. A live partial line waits for its newline. */
function scan(segment: Segment, from: number, consume: (line: string, at: number, next: number) => boolean): void {
  const fd = checked(segment.path, () => openSync(segment.path, "r"));
  try {
    const stat = checked(segment.path, () => fstatSync(fd));
    if (stat.dev !== segment.stat.dev || stat.ino !== segment.stat.ino || stat.size < segment.size) throw new StreamChanged();
    const chunk = Buffer.alloc(64 * 1024);
    let at = from - segment.start, lineStart = from, pending: Buffer[] = [];
    while (at < segment.size) {
      const count = checked(segment.path, () => readSync(fd, chunk, 0, Math.min(chunk.length, segment.size - at), at));
      if (count === 0) throw new StreamChanged();
      const data = chunk.subarray(0, count);
      let start = 0;
      for (let nl = data.indexOf(10); nl >= 0; nl = data.indexOf(10, start)) {
        const bytes = data.subarray(start, nl);
        const line = pending.length ? Buffer.concat([...pending, bytes]).toString("utf8") : bytes.toString("utf8");
        const next = segment.start + at + nl + 1;
        if (!consume(line, lineStart, next)) return;
        pending = [];
        lineStart = next;
        start = nl + 1;
      }
      if (start < count) pending.push(Buffer.from(data.subarray(start)));
      at += count;
    }
  } finally { closeSync(fd); }
}

function result(rows: EventRow[], nextCursor: string | null, extra: Partial<Trailer> = {}, exit: EventExportResult["exit"] = 0, diagnostic?: string): EventExportResult {
  return { rows, trailer: { type: "trailer", schema: SCHEMA, exported: rows.length, nextCursor, complete: !extra.reason, ...extra }, exit, ...(diagnostic ? { diagnostic } : {}) };
}

function readPage(before: Snapshot, cursor: Cursor | undefined, options: EventExportOptions): EventExportResult {
  const { epoch, segments } = before;
  const input = options.cursor ?? null;
  const first = segments[0], last = segments.at(-1);
  if (!epoch && last && segments.some(s => s.size > 0)) {
    return result([], input, { reason: "no-identity" }, 75, "event log has no identity yet; rerun with the same cursor after the hub writes its next event");
  }
  if (!epoch) {
    // Even an empty live file must be readable.
    if (last?.live) scan(last, last.start, () => false);
    return result([], input);
  }
  const oldest = first?.start ?? 0, end = last ? last.start + last.size : 0;
  const replaced = cursor && (cursor.epoch !== epoch || cursor.offset > end);
  const offset = replaced ? oldest : cursor?.offset ?? 0;
  const rotated = !replaced && offset < oldest;
  const gap: Gap | undefined = replaced ? { epoch: cursor.epoch, from: cursor.offset } : rotated ? { from: offset, to: oldest } : undefined;
  const rows: EventRow[] = [];
  let next = Math.max(offset, oldest);
  let unparsed: Unparsed | undefined;
  for (const segment of segments) {
    if (segment.start + segment.size <= next && !(segment.live && next === end)) continue;
    scan(segment, Math.max(next, segment.start), (line, rowOffset, after) => {
      next = after;
      const fields = projectEventRow(line);
      if (fields) rows.push({ schema: SCHEMA, projectId: options.projectId, epoch, offset: rowOffset, ...fields });
      else unparsed = { count: (unparsed?.count ?? 0) + 1, from: unparsed?.from ?? rowOffset, to: after };
      return rows.length < options.limit;
    });
    if (rows.length >= options.limit) break;
  }
  const reason = replaced ? "replaced" : rotated ? "rotated" : unparsed ? "unparsed" : undefined;
  return result(rows, encodeCursor({ epoch, offset: next }), { ...(reason ? { reason } : {}), ...(gap ? { gap } : {}), ...(unparsed ? { unparsed } : {}) });
}

export function exportEvents(file: string, options: EventExportOptions, afterSnapshot?: () => void): EventExportResult {
  const cursor = decodeCursor(options.cursor);
  if (!Number.isSafeInteger(options.limit) || options.limit < 1) throw new Error("invalid export limit; pass a positive integer");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = snapshot(file);
      afterSnapshot?.();
      let page: EventExportResult;
      try { page = readPage(before, cursor, options); }
      catch (error) {
        if (!matches(before, snapshot(file))) continue;
        throw error;
      }
      if (matches(before, snapshot(file))) return page;
    } catch (error) {
      if (error instanceof StreamChanged) continue;
      if (!(error instanceof ReadFailure)) throw error;
      return result([], options.cursor ?? null, { reason: "unreadable" }, 1, error.message + "; fix its permissions or restore it, then rerun with the same cursor");
    }
  }
  return result([], options.cursor ?? null, { reason: "unstable" }, 75, "the event log changed while reading; retry later with the same cursor");
}
