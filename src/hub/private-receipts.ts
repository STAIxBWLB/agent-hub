// #1824 (issue #2597): optional private creation receipts for an explicit-class person proposal.
// Pure hashing, the owner-only scope key file, the receipt table and the per-operation challenge. Nothing here reads a task,
// calls a model or logs a value: a commitment, a scope key and a receipt never leave this module except as the reply to the
// authorized local caller. Default off: the scope key file is the opt-in.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "./db-schema.ts";

export const RECEIPT_VERSION = 1;
const SCOPE_KEY_FILE = "receipt-scope.key";
export const RECEIPT_REQUEST_LIMIT = 64 * 1024;
/** The refusal for a request over the byte limit. A fixed text: it names the limit and echoes no value. */
export const RECEIPT_TOO_LARGE = `The request is larger than ${RECEIPT_REQUEST_LIMIT} bytes of UTF-8 and nothing was sent: send a smaller JSON object. receipt-show needs only the commitment, and for receipt-propose shorten the title or detail (the detail may hold 8000 characters) or put the full text in a spec issue and keep a short detail.`;
const CHALLENGE_TTL_MS = 60_000;
export type ReceiptOperation = "receipt-propose" | "receipt-show";

const HEX64 = /^[0-9a-f]{64}$/;
const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export const isCommitment = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);

/** True when the text has a lone surrogate, which no UTF-8 encoding can carry. */
export function illFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) { const next = text.charCodeAt(i + 1); if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; } return true; }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/** The title exactly as `Tasks.propose` stores it. */
export const insertedTitle = (title: string): string => title.replace(/\s+/g, " ").trim().slice(0, 300);

export const stateSha256 = (title: string, detail: string): string => sha(JSON.stringify({ title, detail }));

export const receiptBinding = (scopeKey: string, commitment: string, createdMs: number, stateSha: string, explicitClass: string): string =>
  sha(JSON.stringify(["proposal-v1", scopeKey, commitment, createdMs, stateSha, explicitClass]));

export const scopeDigest = (scopeKey: string): string => sha(scopeKey);

/** The scope key, or undefined when the file is absent, unreadable or unsafe. Absent and unsafe are deliberately the same answer. */
export function loadScopeKey(stateDir: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(stateDir, SCOPE_KEY_FILE), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.() || stat.size !== 64) return undefined;
    const buffer = Buffer.alloc(65);
    const read = readSync(fd, buffer, 0, 65, 0);
    const text = buffer.subarray(0, read).toString("latin1");
    return HEX64.test(text) ? text : undefined;
  } catch { return undefined; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* the file was read or refused */ } }
}

export const requestSha = (bytes: string): string => createHash("sha256").update(Buffer.from(bytes, "utf8")).digest("hex");

export const authorizationMac = (scopeKey: string, operation: ReceiptOperation, challenge: string, requestDigest: string): string =>
  createHmac("sha256", scopeKey).update(JSON.stringify(["receipt-auth-v1", operation, challenge, requestDigest])).digest("hex");

/** Parse the exact request object: only the named keys, no more, no fewer. */
export function parseExact(bytes: string, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof bytes !== "string" || Buffer.byteLength(bytes, "utf8") > RECEIPT_REQUEST_LIMIT) return undefined;
  let value: unknown;
  try { value = JSON.parse(bytes); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every(key => own.includes(key)) ? value as Record<string, unknown> : undefined;
}

type ReceiptRow = { v: number; createdMs: number | null; binding: string | null };

export class ReceiptStore {
  constructor(private readonly db: Database) {}
  get(scope: string, commitment: string): ReceiptRow | undefined {
    const row = this.db.query("SELECT v, created_ms AS createdMs, binding FROM receipt_rows WHERE scope = ? AND commitment = ?").get(scope, commitment) as ReceiptRow | null;
    return row ?? undefined;
  }
  /** Called inside the task's insert transaction: a duplicate throws and the task rolls back with it. */
  insert(scope: string, commitment: string, row: ReceiptRow): void {
    this.db.query("INSERT INTO receipt_rows (scope, commitment, v, created_ms, binding) VALUES (?, ?, ?, ?, ?)").run(scope, commitment, row.v, row.createdMs, row.binding);
  }
  otherScopes(scope: string): boolean {
    return this.db.query("SELECT 1 AS one FROM receipt_rows WHERE scope <> ? LIMIT 1").get(scope) !== null;
  }
}

/** One challenge per connection and operation, single use, short lived. Consumed on first use, valid or not. */
export class ReceiptChallenges {
  private readonly open = new WeakMap<object, { operation: ReceiptOperation; challenge: string; expires: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  issue(connection: object, operation: ReceiptOperation): string {
    const challenge = randomBytes(32).toString("hex");
    this.open.set(connection, { operation, challenge, expires: this.now() + CHALLENGE_TTL_MS });
    return challenge;
  }
  verify(connection: object, operation: ReceiptOperation, scopeKey: string, requestBytes: string, challenge: unknown, mac: unknown): boolean {
    const held = this.open.get(connection);
    this.open.delete(connection);
    if (!held || held.operation !== operation || this.now() > held.expires || typeof challenge !== "string" || typeof mac !== "string" || challenge !== held.challenge || !HEX64.test(mac)) return false;
    const expected = Buffer.from(authorizationMac(scopeKey, operation, challenge, requestSha(requestBytes)), "hex");
    const given = Buffer.from(mac, "hex");
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}

/** What `Tasks.propose` tells a host creation hook about the task it just inserted. Never a value from the request. */
export type CreationContext = { screen: "clear" | "other" | "off"; isPii: boolean; explicitClass?: string; builtinDev: boolean };
