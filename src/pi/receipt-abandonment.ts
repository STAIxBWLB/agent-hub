import { createHash } from "node:crypto";
import type { Database } from "../hub/db-schema.ts";

export interface PiReceiptSummary { session: string; count: number; tools: string[] }
export interface PiReceiptPreview { count: number; sessions: PiReceiptSummary[]; fingerprint?: string }

export function preparePiReceipts(db: Database): void {
  db.transaction(() => {
    db.run(`CREATE TABLE IF NOT EXISTS pi_tool_receipts (
      session TEXT NOT NULL, call_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      state TEXT NOT NULL, result TEXT, tool_name TEXT, PRIMARY KEY(session, call_id))`);
    // Pre-#2247 fingerprints cannot recover the registered name. Leave those labels NULL.
    if (!db.query("SELECT 1 FROM pragma_table_info('pi_tool_receipts') WHERE name='tool_name'").get()) {
      db.run("ALTER TABLE pi_tool_receipts ADD COLUMN tool_name TEXT");
    }
    db.run(`CREATE TABLE IF NOT EXISTS pi_receipt_abandonments (
      actor TEXT NOT NULL, at INTEGER NOT NULL, session TEXT NOT NULL, count INTEGER NOT NULL)`);
  }).immediate();
}

/** Hash private call identities in stable order. Only the aggregate and the per-session summaries leave the ledger. */
export function pendingPiReceipts(db: Database, ledger: string): PiReceiptPreview {
  const rows = db.query(`SELECT session,call_id,fingerprint,state,tool_name FROM pi_tool_receipts
    WHERE state NOT IN ('done','abandoned') ORDER BY session,call_id`).all() as {
      session: string; call_id: string; fingerprint: string; state: string; tool_name: string | null;
    }[];
  const sessions: PiReceiptSummary[] = [];
  if (!rows.length) return { count: 0, sessions };
  const hash = createHash("sha256").update(ledger);
  for (const row of rows) {
    if (row.state !== "pending") throw new Error("unrecognized Pi receipt state");
    hash.update(JSON.stringify([row.session, row.call_id, row.fingerprint, row.tool_name]));
    let group = sessions.at(-1);
    if (group?.session !== row.session) {
      group = { session: row.session, count: 0, tools: [] };
      sessions.push(group);
    }
    group.count++;
    const label = row.tool_name ?? "unknown";
    if (!group.tools.includes(label)) group.tools.push(label);
  }
  return { count: rows.length, sessions, fingerprint: hash.digest("hex") };
}

export function abandonPiReceipts(db: Database, ledger: string, fingerprint: string, actor: "user", at: number): PiReceiptSummary[] {
  // Reserve the writer before selecting. No other connection can add a pending call between the comparison and update.
  return db.transaction(() => {
    const snapshot = pendingPiReceipts(db, ledger);
    if (!snapshot.fingerprint || snapshot.fingerprint !== fingerprint) throw new Error("Pi receipt selection changed");
    const change = db.query("UPDATE pi_tool_receipts SET state='abandoned' WHERE state='pending' AND session=?");
    const audit = db.query("INSERT INTO pi_receipt_abandonments(actor,at,session,count) VALUES(?,?,?,?)");
    for (const { session, count } of snapshot.sessions) {
      if (change.run(session).changes !== count || audit.run(actor, at, session, count).changes !== 1) {
        throw new Error("Pi receipt abandonment incomplete");
      }
    }
    return snapshot.sessions;
  }).immediate();
}
