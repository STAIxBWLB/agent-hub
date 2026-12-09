import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processLiveness, processSignature } from "@staix/agent-mem/platform";
import { types } from "node:util";
import { MAX_PROJECTION_INPUT, MAX_PROJECTION_TEXT, type ProjectedText } from "./text-projection.ts";

/**
 * #508 (AC1, AC2, AC5): the source registry. A source is a snapshot of bytes a person registered, named by its content, kept under the hub state dir.
 * Pure over the filesystem: no daemon, no network (the URL fetch is a separate function the CLI calls), no model. Every refusal names its cap.
 */
export const MAX_SOURCE_BYTES = MAX_PROJECTION_INPUT;
// used-by: test/sources.test.ts
export const MAX_REDIRECTS = 5;
// used-by: test/sources.test.ts
export const MAX_SOURCES = 10_000;
export const MAX_ORIGINS = 256;
export const MAX_ORIGIN_CHARS = 2000;
/**
 * One cap per file, used by the writer AND the reader, so what `add` accepts can always be read back (a record the reader cannot read is treated as damaged,
 * and damage must never be mistaken for absence). `meta.json` holds at most MAX_ORIGINS origins of MAX_ORIGIN_CHARS characters, each up to 3 UTF-8 bytes
 * per UTF-16 unit, twice over (the first origin is also the record's own), plus indentation: under 1.7 MiB, so 2 MiB. Text is the projection of the bytes:
 * a converter's is at most 256 KiB, a plain file's is its own decoded bytes, at most the raw cap.
 */
// used-by: test/sources.test.ts
export const MAX_META_BYTES = 2 * 1024 * 1024;
// used-by: test/sources.test.ts
export const MAX_SOURCE_TEXT = MAX_SOURCE_BYTES;
/** How long a registration waits for another process's registration before it gives up. A lock is never taken from its holder. */
const LOCK_WAIT_MS = 10_000;
const ID = /^src:[0-9a-f]{16}$/;
type SourceKind = "file" | "url";
interface SourceOrigin { kind: SourceKind; origin: string; added_at: number; private: boolean }
/** `meta.json`: the spec's `{id, kind, origin, sha256, bytes, added_at, private}` for the first registration, plus every origin ever registered for these bytes. */
export interface SourceMeta { id: string; kind: SourceKind; origin: string; sha256: string; bytes: number; added_at: number; private: boolean; origins: SourceOrigin[]; projection?: SourceProjectionReceiptV1 }
interface SourceAdd { id: string; created: boolean; private: boolean; upgraded: boolean; text: boolean }
/** Full registered projection output, never a source-read presentation window. */
export interface SourceProjectionReceiptV1 {
  rawSha256: string; projectionSha256: string; projectionVersion: string; complete: true;
  converter?: { extension: string; configHash: string };
}
export const SOURCE_UTF8_PROJECTION_VERSION = "utf8-v1";
const SHA256 = /^[a-f0-9]{64}$/;
function receiptData(value: unknown, fields: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Object.keys(descriptors).some(key => !fields.includes(key)) || Object.values(descriptors).some(field => !Object.hasOwn(field, "value") || !field.enumerable) ? undefined : value as Record<string, unknown>;
}
export function parseSourceProjectionReceipt(value: unknown): SourceProjectionReceiptV1 | undefined {
  const row = receiptData(value, ["rawSha256", "projectionSha256", "projectionVersion", "complete", "converter"]);
  if (!row || typeof row.rawSha256 !== "string" || !SHA256.test(row.rawSha256) || typeof row.projectionSha256 !== "string" || !SHA256.test(row.projectionSha256) || row.complete !== true) return undefined;
  let converter: SourceProjectionReceiptV1["converter"];
  if (row.converter !== undefined) {
    const field = receiptData(row.converter, ["extension", "configHash"]);
    if (!field || typeof field.extension !== "string" || !/^\.[a-z0-9]{1,16}$/.test(field.extension) || typeof field.configHash !== "string" || !SHA256.test(field.configHash) || row.projectionVersion !== field.configHash) return undefined;
    converter = { extension: field.extension, configHash: field.configHash };
  } else if (row.projectionVersion !== SOURCE_UTF8_PROJECTION_VERSION) return undefined;
  return { rawSha256: row.rawSha256, projectionSha256: row.projectionSha256, projectionVersion: row.projectionVersion as string, complete: true, ...(converter ? { converter } : {}) };
}
/** Derive host provenance from the actual, once-produced converter value or the defined UTF-8 decoder. */
export function sourceProjectionReceipt(bytes: Buffer, text: string | undefined, converted?: { extension: string; value: ProjectedText }): SourceProjectionReceiptV1 | undefined {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_SOURCE_BYTES || typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text, "utf8") > MAX_SOURCE_TEXT
    || new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(text, "utf8")) !== text) return undefined;
  const rawSha256 = sha256Of(bytes), projectionSha256 = sha256Of(Buffer.from(text, "utf8"));
  if (converted) {
    if (converted.value.inputHash !== rawSha256 || converted.value.text !== text || Buffer.byteLength(text, "utf8") > MAX_PROJECTION_TEXT) return undefined;
    return parseSourceProjectionReceipt({ rawSha256, projectionSha256, projectionVersion: converted.value.configHash, complete: true, converter: { extension: converted.extension.toLowerCase(), configHash: converted.value.configHash } });
  }
  try {
    if (bytes.includes(0) || new TextDecoder("utf-8", { fatal: true }).decode(bytes) !== text) return undefined;
    return { rawSha256, projectionSha256, projectionVersion: SOURCE_UTF8_PROJECTION_VERSION, complete: true };
  } catch { return undefined; }
}

// used-by: test/sources.test.ts
export const sourceId = (sha256: string): string => {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("source id needs a SHA-256 hex digest");
  return `src:${sha256.slice(0, 16)}`;
};
export const sha256Of = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
export const validSourceId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
/** `src:` is not a safe path segment on every filesystem, so the directory drops the colon. */
const dirName = (id: string): string => id.replace(":", "-");

function atomic(path: string, data: string | Buffer, mode = 0o600): void {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try { writeFileSync(temporary, data, { mode, flag: "wx" }); chmodSync(temporary, mode); renameSync(temporary, path); }
  catch (error) { rmSync(temporary, { force: true }); throw error; }
}
/** A regular, single-link file read through one descriptor with a hard size cap; anything else is no record. */
function boundedRead(path: string, cap: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > cap) throw new Error("not a bounded regular file");
    const bytes = Buffer.alloc(st.size); let got = 0;
    while (got < bytes.length) { const n = readSync(fd, bytes, got, bytes.length - got, got); if (!n) break; got += n; }
    if (got !== st.size) throw new Error("file changed while read");
    return bytes;
  } finally { closeSync(fd); }
}
const cleanOrigin = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_ORIGIN_CHARS && !/[\x00-\x1f\x7f]/.test(value);
function parseMeta(text: string, id: string): SourceMeta | undefined {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const origins = raw.origins;
    if (raw.id !== id || !["file", "url"].includes(raw.kind as string) || !cleanOrigin(raw.origin) || typeof raw.sha256 !== "string" || sourceId(raw.sha256) !== id
      || !Number.isSafeInteger(raw.bytes) || (raw.bytes as number) < 0 || (raw.bytes as number) > MAX_SOURCE_BYTES || !Number.isSafeInteger(raw.added_at) || typeof raw.private !== "boolean"
      || !Array.isArray(origins) || !origins.length || origins.length > MAX_ORIGINS) return undefined;
    const kept: SourceOrigin[] = [];
    for (const item of origins as Record<string, unknown>[]) {
      if (!item || !["file", "url"].includes(item.kind as string) || !cleanOrigin(item.origin) || !Number.isSafeInteger(item.added_at) || typeof item.private !== "boolean") return undefined;
      kept.push({ kind: item.kind as SourceKind, origin: item.origin as string, added_at: item.added_at as number, private: item.private });
    }
    // The flag is the OR of every registration; a record whose flag is lower than one of its origins is damaged, not trusted.
    if (kept.some(item => item.private) && raw.private !== true) return undefined;
    const projection = raw.projection === undefined ? undefined : parseSourceProjectionReceipt(raw.projection);
    if (raw.projection !== undefined && (!projection || projection.rawSha256 !== raw.sha256)) return undefined;
    return { id, kind: raw.kind as SourceKind, origin: raw.origin as string, sha256: raw.sha256, bytes: raw.bytes as number, added_at: raw.added_at as number, private: raw.private, origins: kept, ...(projection ? { projection } : {}) };
  } catch { return undefined; }
}

/**
 * `sources/<id>/` under the hub state dir: `meta.json`, `raw` (the exact bytes) and `text` (the projection, only when one exists).
 * The raw cap is the text-projection input cap, and nothing is truncated: an input over it is refused with the cap in the reason.
 */
export class SourceRegistry {
  readonly root: string;
  private readonly lockWaitMs: number;
  constructor(stateDir: string, options: { lockWaitMs?: number } = {}) { this.root = join(stateDir, "sources"); this.lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS; }

  private dir(id: string): string { return join(this.root, dirName(id)); }

  get(id: string): SourceMeta | undefined {
    if (!validSourceId(id)) return undefined;
    try { return parseMeta(boundedRead(join(this.dir(id), "meta.json"), MAX_META_BYTES).toString("utf8"), id); } catch { return undefined; }
  }

  list(): SourceMeta[] {
    let names: string[];
    try { names = readdirSync(this.root); } catch { return []; }
    const rows: SourceMeta[] = [];
    for (const name of names) {
      const match = /^src-([0-9a-f]{16})$/.exec(name);
      const meta = match ? this.get(`src:${match[1]}`) : undefined;
      if (meta) {
        if (rows.length === MAX_SOURCES) throw new Error(`the registry exceeds ${MAX_SOURCES} sources; nothing was omitted silently (inspect ${this.root})`);
        rows.push(meta);
      }
    }
    return rows.sort((a, b) => a.added_at - b.added_at || a.id.localeCompare(b.id));
  }

  /** The stored bytes of a source, re-hashed: a snapshot that no longer matches its id is no source. */
  readRaw(id: string): Buffer | undefined {
    const meta = this.get(id);
    if (!meta) return undefined;
    try { const bytes = boundedRead(join(this.dir(id), "raw"), MAX_SOURCE_BYTES); return sha256Of(bytes) === meta.sha256 ? bytes : undefined; } catch { return undefined; }
  }
  readText(id: string): string | undefined {
    if (!this.get(id)) return undefined;
    try { return boundedRead(join(this.dir(id), "text"), MAX_SOURCE_TEXT).toString("utf8"); } catch { return undefined; }
  }

  /**
   * The registry-wide lock, and the only way a registration is serialized. It is published whole by `link(2)` of a fully written temp file (atomic, fails with
   * EEXIST when held), so a lock file never exists without its owner's pid and process signature. It is removed only by its own holder, when the registration ends.
   * It is NEVER removed on someone else's behalf: "check that the holder is gone, then unlink" is two steps, and a second recoverer that already passed the check
   * would delete the first recoverer's fresh lock and run beside it, so a stale public write could overwrite a private upgrade. No filesystem call removes a file only
   * if it is still the one that was inspected, so a lock whose holder is gone fails closed and the person repairs it (the error says how).
   */
  private locked<T>(action: () => T): T {
    const lock = join(this.root, ".lock"), temp = `${lock}.${crypto.randomUUID()}.tmp`;
    const deadline = Date.now() + this.lockWaitMs;
    writeFileSync(temp, JSON.stringify({ pid: process.pid, signature: processSignature(process.pid) ?? null }), { mode: 0o600, flag: "wx" });
    let held = false;
    try {
      for (;;) {
        try { linkSync(temp, lock); held = true; break; }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          let owner: { pid?: unknown; signature?: unknown } | undefined;
          let observed: { dev: number; ino: number } | undefined, ownerText: string | undefined;
          try {
            const st = lstatSync(lock); observed = { dev: st.dev, ino: st.ino };
            ownerText = readFileSync(lock, "utf8"); owner = JSON.parse(ownerText);
          } catch { owner = undefined; }
          const state = owner ? processLiveness(owner.pid, typeof owner.signature === "string" ? owner.signature : null) : "unknown";
          if (state === "gone") {
            // The normal holder may have released/replaced this lock while its
            // process was inspected. Refuse only the same still-present record.
            let unchanged = false;
            try {
              const current = lstatSync(lock);
              unchanged = current.dev === observed?.dev && current.ino === observed?.ino && readFileSync(lock, "utf8") === ownerText;
            } catch { /* released: retry acquisition without removing anything */ }
            if (unchanged) throw new Error(`${lock} was left by a registration that is gone (pid ${String(owner?.pid)}); it is never removed automatically. Once no \`ahub source\` runs, delete that file and try again`);
          }
          if (Date.now() >= deadline) throw new Error(`another ahub source registration holds ${lock}${owner ? ` (pid ${String(owner.pid)})` : ""}; try again in a moment`);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
      }
    } finally { try { unlinkSync(temp); } catch { /* the temp name is ours alone */ } }
    try { return action(); }
    finally { if (held) { try { unlinkSync(lock); } catch { /* already gone */ } } }
  }

  /** Host classification is monotonic and does not register a new origin or consume its cap. */
  markPrivate(id: string): SourceMeta {
    if (!validSourceId(id)) throw new Error("source classification unavailable");
    return this.locked(() => {
      const meta = this.get(id);
      if (!meta) throw new Error("source classification unavailable");
      if (meta.private) return meta;
      const next = { ...meta, private: true };
      atomic(join(this.dir(id), "meta.json"), JSON.stringify(next, null, 2) + "\n");
      return next;
    });
  }

  /**
   * Register bytes. Equal bytes share one id, so a second registration returns the existing id. `private` is the OR over every registration of
   * those bytes: re-adding from a private path, or with text the PII screen flags, upgrades the record; re-adding from a public path never
   * downgrades it. Every origin is kept. `text` is the projection of the bytes (undefined when no converter handles them).
   */
  add(input: { bytes: Buffer; kind: SourceKind; origin: string; private: boolean; text?: string; projection?: SourceProjectionReceiptV1; now?: number }): SourceAdd {
    if (!Buffer.isBuffer(input.bytes)) throw new Error("a source is bytes");
    if (input.text !== undefined && Buffer.byteLength(input.text) > MAX_SOURCE_TEXT) throw new Error(`the text is over the ${MAX_SOURCE_TEXT} byte cap; nothing was stored`);
    if (input.bytes.length > MAX_SOURCE_BYTES) throw new Error(`source is ${input.bytes.length} bytes, over the ${MAX_SOURCE_BYTES} byte cap (MAX_PROJECTION_INPUT); nothing was stored`);
    if (!cleanOrigin(input.origin)) throw new Error(`source origin must be 1 to ${MAX_ORIGIN_CHARS} printable characters`);
    const sha256 = sha256Of(input.bytes), id = sourceId(sha256), now = input.now ?? Date.now(), directory = this.dir(id);
    const projection = input.projection === undefined ? undefined : parseSourceProjectionReceipt(input.projection);
    if (input.projection !== undefined && (!projection || projection.rawSha256 !== sha256 || typeof input.text !== "string" || projection.projectionSha256 !== sha256Of(Buffer.from(input.text, "utf8")))) throw new Error("source projection receipt is invalid; register the full source again with the current converter");
    if (projection && !projection.converter && sourceProjectionReceipt(input.bytes, input.text)?.projectionSha256 !== projection.projectionSha256) throw new Error("source projection receipt is invalid; register the full source again with the current converter");
    if (projection?.converter && Buffer.byteLength(input.text!, "utf8") > MAX_PROJECTION_TEXT) throw new Error("source projection receipt is invalid; register the full source again with the current converter");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    // One registration at a time per registry, across processes: the read of the record, the decision and the write are one step, so two CLIs adding the
    // same bytes (one private, one public) can never each read the old flag and the later write lose the other's upgrade.
    return this.locked(() => this.addLocked({ ...input, projection }, sha256, id, now, directory));
  }

  private addLocked(input: { bytes: Buffer; kind: SourceKind; origin: string; private: boolean; text?: string; projection?: SourceProjectionReceiptV1 }, sha256: string, id: string, now: number, directory: string): SourceAdd {
    const existing = this.get(id);
    // A directory that exists but whose record cannot be read is DAMAGED, not absent: replacing it could erase a private record and the bytes with it,
    // so a damaged record is refused and left for the person, never silently rebuilt as public.
    if (!existing && existsSync(join(directory, "meta.json"))) throw new Error(`the record for ${id} exists but cannot be read; it was left as it is (inspect ${directory})`);
    if (existing) {
      const origin: SourceOrigin = { kind: input.kind, origin: input.origin, added_at: now, private: input.private };
      const known = existing.origins.some(item => item.kind === origin.kind && item.origin === origin.origin && item.private === origin.private);
      if (!known && existing.origins.length >= MAX_ORIGINS) throw new Error(`the source holds ${MAX_ORIGINS} origins already; this registration was refused and the record was left unchanged`);
      const privateNow = existing.private || input.private;
      const origins = known ? existing.origins : [...existing.origins, origin];
      // An explicit fresh registration may bind legacy text only when it is byte-for-byte the stored projection.
      // ponytail: a bound projection stays immutable, so converter drift remains stale; versioned projection retention is the upgrade path.
      const projection = existing.projection ?? (input.projection && input.text === this.readText(id) ? input.projection : undefined);
      if (privateNow === existing.private && origins === existing.origins && projection === existing.projection) return { id, created: false, private: existing.private, upgraded: false, text: this.readText(id) !== undefined };
      atomic(join(directory, "meta.json"), JSON.stringify({ ...existing, private: privateNow, origins, ...(projection ? { projection } : {}) }, null, 2) + "\n");
      return { id, created: false, private: privateNow, upgraded: privateNow && !existing.private, text: this.readText(id) !== undefined };
    }
    // Count validated records, not directory entries or a target's mere existence.
    // A crash partial at this id is still a NEW source and cannot bypass capacity.
    if (this.list().length >= MAX_SOURCES) throw new Error(`the registry holds ${MAX_SOURCES} sources already; nothing was stored`);
    if (existsSync(directory)) rmSync(directory, { recursive: true, force: true }); // no meta.json (checked above): a half-written directory of an earlier crash, never a record
    const staging = `${directory}.${crypto.randomUUID()}.partial`;
    try {
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      writeFileSync(join(staging, "raw"), input.bytes, { mode: 0o600 });
      if (input.text !== undefined) writeFileSync(join(staging, "text"), input.text, { mode: 0o600 });
      const meta: SourceMeta = { id, kind: input.kind, origin: input.origin, sha256, bytes: input.bytes.length, added_at: now, private: input.private, origins: [{ kind: input.kind, origin: input.origin, added_at: now, private: input.private }], ...(input.projection ? { projection: input.projection } : {}) };
      writeFileSync(join(staging, "meta.json"), JSON.stringify(meta, null, 2) + "\n", { mode: 0o600 });
      // The directory appears whole or not at all: a reader never sees raw without its meta.
      renameSync(staging, directory);
    } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error; }
    return { id, created: true, private: input.private, upgraded: false, text: input.text !== undefined };
  }
}

/** Anything a person could paste that is not a plain https URL is refused before a connection is made. */
// used-by: test/sources.test.ts
export function checkSourceUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("not a URL"); }
  if (url.protocol !== "https:") throw new Error("only https URLs can be registered");
  if (url.username || url.password) throw new Error("a URL with credentials is refused");
  if (!url.hostname) throw new Error("a URL needs a host");
  return url;
}

type FetchLike = (input: string, init: { redirect: "manual"; signal: AbortSignal; headers: Record<string, string> }) => Promise<Response>;
/**
 * Fetched once, by the person's CLI process (never a hub tool, agent or sandbox): https only, at most MAX_REDIRECTS redirects followed by hand (each one
 * re-checked as https without credentials), and a running byte cap on the body, so a huge or endless response is cut off at the cap with the cap in the
 * reason, never buffered whole and never truncated silently.
 */
export async function fetchSourceUrl(value: string, options: { fetch?: FetchLike; timeoutMs?: number; maxBytes?: number } = {}): Promise<{ bytes: Buffer; finalUrl: string; redirects: number }> {
  const cap = options.maxBytes ?? MAX_SOURCE_BYTES, doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  let url = checkSourceUrl(value), redirects = 0;
  for (;;) {
    const response = await doFetch(url.toString(), { redirect: "manual", signal, headers: { accept: "*/*", "user-agent": "agent-hub-source/1" } });
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      if (++redirects > MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
      try { url = checkSourceUrl(new URL(response.headers.get("location")!, url).toString()); }
      catch (error) { throw new Error(`redirect refused: ${(error as Error).message}`); }
      await response.body?.cancel().catch(() => {});
      continue;
    }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error(`HTTP ${response.status}`); }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > cap) { await response.body?.cancel().catch(() => {}); throw new Error(`the response is ${declared} bytes, over the ${cap} byte cap (MAX_PROJECTION_INPUT); nothing was stored`); }
    const chunks: Uint8Array[] = []; let total = 0;
    const reader = response.body?.getReader();
    if (!reader) throw new Error("the response has no body");
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      total += chunk.byteLength;
      if (total > cap) { await reader.cancel().catch(() => {}); throw new Error(`the response is over the ${cap} byte cap (MAX_PROJECTION_INPUT); nothing was stored`); }
      chunks.push(chunk);
    }
    return { bytes: Buffer.concat(chunks, total), finalUrl: url.toString(), redirects };
  }
}

/** Why a registration is private, in fixed words: the reason a person reads, never the matched text. */
type PrivateReason = "path under pii.paths" | "text matches signals.pii_patterns" | "text could not be screened";
interface RegisterPolicy {
  /** `pii.paths` of the project config. */
  piiPaths: readonly string[];
  /** `routing.signals.pii_patterns`: the same regular expressions the hub applies to task text. */
  piiPatterns: readonly string[];
  /** Project root the pii.paths are relative to. */
  cwd: string;
  /** The in-memory projection of the bytes (the existing text_projection converters), or undefined when none handles them. */
  project?: (bytes: Buffer) => string | undefined;
  matchesPolicy: (cwd: string, path: string, paths: string[]) => boolean;
}
/**
 * One decision, one place: whether a registration is private and what its text is. A path under `pii.paths` is private; so is bytes whose projected
 * (or, for a plain text file, decoded) text matches a configured PII pattern. A pattern that cannot be evaluated counts as flagged, never as clear.
 */
export function screenRegistration(input: { bytes: Buffer; kind: SourceKind; path?: string; typedPath?: string }, policy: RegisterPolicy): { private: boolean; reasons: PrivateReason[]; text?: string } {
  const reasons: PrivateReason[] = [];
  // `path` is the resolved name and `typedPath` the one the person gave (#552, the #541 class): Bun's realpath can name another hardlink of the same file, so a name under pii.paths counts on either.
  const named = [input.path, input.typedPath].filter((name): name is string => name !== undefined);
  if (input.kind === "file" && named.some(name => policy.matchesPolicy(policy.cwd, name, [...policy.piiPaths]))) reasons.push("path under pii.paths");
  let text: string | undefined;
  try { text = policy.project?.(input.bytes); } catch { text = undefined; }
  // A plain text file is its own text when no converter handles it and it is valid UTF-8 without NUL bytes; anything else has no text to screen.
  if (text === undefined && !input.bytes.includes(0)) {
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
    if (!decoded.includes("\uFFFD")) text = decoded;
  }
  if (text !== undefined && text.length) {
    try { if (policy.piiPatterns.some(pattern => new RegExp(pattern).test(text!))) reasons.push("text matches signals.pii_patterns"); }
    catch { reasons.push("text could not be screened"); }
  }
  return { private: reasons.length > 0, reasons, ...(text !== undefined ? { text } : {}) };
}

/** The origin a registration is shown with: a private record shows none to anyone but the person (the CLI is the person). */
export const publicSourceView = (meta: SourceMeta): { id: string; kind: SourceKind; private: true } | SourceMeta => meta.private ? { id: meta.id, kind: meta.kind, private: true } : meta;
/** Existence check that never throws: used to tell a fixture from a corrupt directory. */
const sourceDirExists = (stateDir: string, id: string): boolean => { try { return lstatSync(join(stateDir, "sources", dirName(id))).isDirectory(); } catch { return false; } };
