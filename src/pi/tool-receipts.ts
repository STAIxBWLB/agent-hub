import { chmodSync } from "node:fs";
import type { Database } from "../hub/db-schema.ts";
import { openHubDatabase } from "../hub/db-schema.ts";
import { createHash, randomUUID } from "node:crypto";
import { abandonPiReceipts, pendingPiReceipts, preparePiReceipts, type PiReceiptPreview, type PiReceiptSummary } from "./receipt-abandonment.ts";
import { POST_EFFECT_CAUSE_TEXT, PostEffectFailure, PreEffectToolRefusal, type PostEffectCause } from "../hub/tool-refusal.ts";

/** #2002 S1a: prefix for an unsettled Pi receipt. A managed completion refusal appends its bounded hub explanation for the caller. */
const PI_UNSETTLED = "error: tool outcome is uncertain; stop and reconcile it, do not repeat the effect";
/** Where the hub logs one line about an unsettled Pi tool call: the tool name and, for a coded failure, its code. */
interface PiReceiptLog { warn(line: string): void }

function receiptFailureDetail(error: unknown): { label: string; text: string; cause?: PostEffectCause } {
  // #2002 S1a: both labels are fixed text. An error name is a writable property its thrower chooses, so neither sink renders it.
  if (error instanceof PostEffectFailure && Object.hasOwn(POST_EFFECT_CAUSE_TEXT, error.cause)) {
    const text = POST_EFFECT_CAUSE_TEXT[error.cause];
    const detail = error.cause === "completion-refused" ? error.receiptDetail : undefined;
    return { label: "PostEffectFailure", text: detail ? `${text}. ${detail}` : text, cause: error.cause };
  }
  return { label: "withheld", text: "its detail is not shown, because it can carry a subprocess output or a credential" };
}

// used-by: test/pi-tool-receipts.test.ts
export const PI_TOOL_RESULT_CAP = 100_000;
/** #1555 AC6: what a settled receipt of a closed session keeps. A replay inside that session never needs more than the outcome and, for a shell, its exit code. */
// used-by: test/terminal-compaction.test.ts
export const PI_CLOSED_RESULT_CAP = 2_000;
const COMPACTED = "\n[result compacted after the session closed]";
// used-by: test/terminal-compaction.test.ts
export function compactPiResult(result: string, cap = PI_CLOSED_RESULT_CAP): string {
  if (result.length <= cap) return result;
  try {
    const parsed = JSON.parse(result) as { kind?: unknown; text?: unknown; exitCode?: unknown };
    if (parsed && parsed.kind === "user-bash-result" && typeof parsed.text === "string") return JSON.stringify({ kind: parsed.kind, text: parsed.text.slice(0, Math.max(0, cap - 200)) + COMPACTED, exitCode: parsed.exitCode });
  } catch { /* plain text result */ }
  // bash and git results end with "(exit N)", which toolResultFailed reads to tell a failure from a success on a replay: keep that line.
  const exit = result.match(/\n\(exit [^\n)]+\)$/u)?.[0] ?? "";
  return result.slice(0, Math.max(0, cap - exit.length)) + COMPACTED + exit;
}
/** Bound encoded text before wrapping it so escaping never cuts off trusted exit metadata. */
export function packPiShellResult(text: string, exitCode: number | null): string {
  const pack = (value: string) => JSON.stringify({ kind: "user-bash-result", text: value, exitCode });
  const full = pack(text);
  if (full.length <= PI_TOOL_RESULT_CAP) return full;
  const suffix = "\n[output truncated]";
  let low = 0, high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (pack(text.slice(0, middle) + suffix).length <= PI_TOOL_RESULT_CAP) low = middle;
    else high = middle - 1;
  }
  return pack(text.slice(0, low) + suffix);
}

/** Private, session-scoped dedupe. An interrupted effect is never automatically repeated. */
export class PiToolReceipts {
  private readonly db: Database;
  // Each daemon keeps one ledger per project and peer. A different ledger requires a new preview.
  private readonly ledgerId = randomUUID();
  private closing = false;
  private closed = false;
  private readonly pending = new Map<string, Promise<string>>();
  private currentSession: string | undefined;
  private registered: (name: string) => boolean = () => false;
  constructor(file: string, private readonly log: PiReceiptLog = { warn: () => {} }) {
    this.db = openHubDatabase(file, { create: true });
    chmodSync(file, 0o600);
    try { preparePiReceipts(this.db); }
    catch (error) { this.db.close(); throw error; }
  }

  /**
   * #2002 S1a: a shared ledger outlives a re-launch, so the roster check is refreshed by every launch instead of being captured once.
   * The ledger itself keeps the dedupe rows; only the label lookup follows the current launch's registered tools.
   */
  setRegistered(check: (name: string) => boolean): void { this.registered = check; }

  async execute(session: string, callId: string, name: string, args: unknown, run: () => Promise<string>): Promise<string> {
    if (this.closing) return "error: Pi tool ledger is shutting down; no new operation was executed";
    if (!session || !callId || session.length > 512 || callId.length > 512) return "error: invalid Pi session/tool call identity";
    this.closeOthers(session);
    const fingerprint = createHash("sha256").update(JSON.stringify({ name, args })).digest("hex");
    const key = JSON.stringify([session, callId]);
    const row = this.db.query("SELECT fingerprint,state,result FROM pi_tool_receipts WHERE session=? AND call_id=?").get(session, callId) as { fingerprint: string; state: string; result: string | null } | null;
    if (row) {
      if (row.state === "abandoned") return "error: Pi tool call abandoned by the person";
      if (row.fingerprint !== fingerprint) return "error: Pi tool call ID was reused with different arguments";
      if (row.state === "done") return row.result ?? "";
      const active = this.pending.get(key);
      return active ?? PI_UNSETTLED.replace("tool outcome", "previous tool outcome");
    }
    const label = this.registered(name) ? name : null;
    const claim = this.db.query("INSERT OR IGNORE INTO pi_tool_receipts(session,call_id,fingerprint,state,tool_name) VALUES(?,?,?,'pending',?)").run(session, callId, fingerprint, label);
    if (!claim.changes) return this.execute(session, callId, name, args, run);
    const settle = (result: string): string => {
      const text = result.slice(0, PI_TOOL_RESULT_CAP);
      this.db.query("UPDATE pi_tool_receipts SET state='done',result=? WHERE session=? AND call_id=? AND state='pending'").run(text, session, callId);
      return text;
    };
    // Legacy pending rows have no refusal proof: neither the current board nor an error's text can settle them.
    const work = Promise.resolve().then(run).then(settle, (error: unknown) => {
      if (error instanceof PreEffectToolRefusal) return settle(`error: ${error.message}`);
      throw error;
    }).catch((error: unknown) => {
      // A coded failure supplies fixed wording. Only a managed completion refusal adds sanitized, capped detail
      // to the caller's receipt. The log uses the cause code and registered tool name.
      const failure = receiptFailureDetail(error);
      // #2002 S1a: the log names the tool only when the hub-owned registry knows that name, and "unknown" otherwise. A Pi request carries a
      // tool name even when no such tool was registered, so the request's own string is never echoed into a log line.
      const tool = this.registered(name) ? name : "unknown";
      try { this.log.warn(failure.cause ? `pi tool ${tool} stayed unsettled: ${failure.cause}` : `pi tool ${tool} stayed unsettled: withheld`); } catch { /* the log is never why a receipt fails */ }
      return `${PI_UNSETTLED} (${failure.label}: ${failure.text})`;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  /** A call from a new session closes the previous one: its settled results shrink, while the active session's receipts are never touched. */
  private closeOthers(session: string): void {
    if (this.currentSession === session) return;
    this.currentSession = session;
    try {
      const rows = this.db.query("SELECT session,call_id,result FROM pi_tool_receipts WHERE state='done' AND session != ? AND length(result) > ?").all(session, PI_CLOSED_RESULT_CAP) as { session: string; call_id: string; result: string }[];
      const update = this.db.query("UPDATE pi_tool_receipts SET result=? WHERE session=? AND call_id=? AND state='done'");
      this.db.transaction(() => { for (const row of rows) update.run(compactPiResult(row.result), row.session, row.call_id); })();
    } catch { /* retention only: a failed pass leaves every receipt as it was */ }
  }

  get unsettledCount(): number {
    const row = this.db.query("SELECT count(*) AS count FROM pi_tool_receipts WHERE state NOT IN ('done','abandoned')").get() as { count: number };
    return row.count;
  }
  get unsettled(): boolean { return this.inFlight > 0 || this.unsettledCount !== 0; }

  /** Only the bridge knows which pending call is answering an inspection request. */
  otherUnsettled(session: string, callId: string): boolean {
    const key = JSON.stringify([session, callId]);
    if (this.closing || !this.pending.has(key)) return true;
    for (const active of this.pending.keys()) if (active !== key) return true;
    return !!this.db.query("SELECT 1 FROM pi_tool_receipts WHERE state NOT IN ('done','abandoned') AND NOT (session=? AND call_id=?) LIMIT 1").get(session, callId);
  }

  private requireQuiescent(): void {
    if (this.closing || this.inFlight) throw new Error("Pi tool ledger is busy or shutting down");
  }

  previewAbandonment(): PiReceiptPreview {
    this.requireQuiescent();
    return pendingPiReceipts(this.db, this.ledgerId);
  }

  abandon(fingerprint: string, actor: "user", now: number): PiReceiptSummary[] {
    this.requireQuiescent();
    const sessions = abandonPiReceipts(this.db, this.ledgerId, fingerprint, actor, now);
    for (const { session, count } of sessions) {
      try { this.log.warn(`Pi tool receipts abandoned ${JSON.stringify({ actor, at: now, session, count })}`); }
      catch { /* the audit and the abandonment are already durable */ }
    }
    return sessions;
  }

  get inFlight(): number { return this.pending.size; }
  async drain(): Promise<void> { await Promise.allSettled(this.pending.values()); }

  async close(): Promise<void> {
    this.closing = true;
    await this.drain();
    if (!this.closed) { this.closed = true; this.db.close(); }
  }
}
