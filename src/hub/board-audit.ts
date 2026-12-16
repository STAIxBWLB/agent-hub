// #1830 S7: the audit methods of `Board`, moved whole. `Board` builds one `BoardAudit` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import type { AuditFinding, AuditProfile, AuditUnit } from "./security-audit.ts";
import type { ReviewFinding } from "./review-findings.ts";
import { parse } from "./board-types.ts";
import type { StoredAudit } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";

export class BoardAudit {
  constructor(private readonly store: BoardStore) {}

  /** #1403 A4: a new audit with its seeded ledger, in one transaction. Only `Tasks.auditStart` calls this. */
  auditCreate(row: { task: number; taskCreated: number; ref: string; since?: string; profile: string; scoped: boolean; by: string; at: number; units: readonly AuditUnit[] }): number {
    return this.store.atomic(() => {
      const result = this.store.db.query("INSERT INTO security_audits(task_id,task_created,ref,since,profile,scoped,at,by_peer,units) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(row.task, row.taskCreated, row.ref, row.since ?? null, row.profile, row.scoped ? 1 : 0, row.at, row.by, JSON.stringify(row.units));
      return Number(result.lastInsertRowid);
    });
  }

  private auditRow(row: { id: number; task_id: number; task_created: number; ref: string; since: string | null; profile: string; scoped: number; at: number; by_peer: string; units: string } | null): StoredAudit | undefined {
    if (!row) return undefined;
    const units = JSON.parse(row.units) as AuditUnit[];
    if (!Array.isArray(units)) throw new Error("security audit storage is invalid");
    return { id: row.id, task: row.task_id, taskCreated: row.task_created, ref: row.ref, ...(row.since ? { since: row.since } : {}), profile: row.profile as AuditProfile, scoped: row.scoped === 1, at: row.at, by: row.by_peer, units };
  }

  audit(id: number): StoredAudit | undefined {
    return this.auditRow(this.store.db.query("SELECT * FROM security_audits WHERE id=?").get(id) as never);
  }

  auditOfTask(task: number, taskCreated: number): StoredAudit | undefined {
    return this.auditRow(this.store.db.query("SELECT * FROM security_audits WHERE task_id=? AND task_created=?").get(task, taskCreated) as never);
  }

  /** Newest first. `recorded` keeps only audits whose ledger holds at least one unit the auditor reported (the baseline carry-over and the default scope read these). */
  audits(limit = 32, recorded = false): StoredAudit[] {
    const rows = this.store.db.query("SELECT * FROM security_audits ORDER BY id DESC LIMIT ?").all(limit) as never[];
    const all = rows.map(row => this.auditRow(row)!);
    return recorded ? all.filter(row => row.units.some(unit => unit.reportedBy)) : all;
  }
  /**
   * One report in one transaction: the ledger, the filed findings, the verifications and the settlements land together or not at all. A finding id already verified or rejected is left as decided and returned
   * in the skipped list (the caller says so); a verification or settlement whose guard fails (decided or settled meanwhile, or by its own finder) rolls everything back and returns undefined. A settlement
   * needs the finding verified, not rejected and not yet settled.
   */

  auditApply(id: number, change: { units?: readonly AuditUnit[]; findings: readonly { finding: ReviewFinding; foundBy: string; at: number }[]; decisions: readonly { finding: string; verdict: "verified" | "rejected" }[]; settlements?: readonly { finding: string; disposition: "fixed" | "false_positive" }[]; by: string }): string[] | undefined {
    const skipped: string[] = [];
    try {
      this.store.atomic(() => {
        if (change.units) this.store.db.query("UPDATE security_audits SET units=? WHERE id=?").run(JSON.stringify(change.units), id);
        let seq = (this.store.db.query("SELECT COALESCE(MAX(seq),0) AS seq FROM security_audit_findings WHERE audit=?").get(id) as { seq: number }).seq;
        for (const item of change.findings) {
          const existing = this.store.db.query("SELECT seq FROM security_audit_findings WHERE audit=? AND finding_id=?").get(id, item.finding.id) as { seq: number } | null;
          if (!existing) { this.store.db.query("INSERT INTO security_audit_findings(audit,seq,finding_id,body,found_by,at) VALUES(?,?,?,?,?,?)").run(id, ++seq, item.finding.id, JSON.stringify(item.finding), item.foundBy, item.at); continue; }
          const changed = this.store.db.query("UPDATE security_audit_findings SET body=?,found_by=?,at=? WHERE audit=? AND seq=? AND verified_by IS NULL AND rejected_by IS NULL").run(JSON.stringify(item.finding), item.foundBy, item.at, id, existing.seq).changes;
          if (changed !== 1) skipped.push(item.finding.id);
        }
        for (const decision of change.decisions) {
          const column = decision.verdict === "verified" ? "verified_by" : "rejected_by";
          const done = this.store.db.query(`UPDATE security_audit_findings SET ${column}=? WHERE audit=? AND finding_id=? AND verified_by IS NULL AND rejected_by IS NULL AND found_by<>?`).run(change.by, id, decision.finding, change.by).changes;
          if (done !== 1) throw new Error("audit decision lost");
        }
        for (const settlement of change.settlements ?? []) {
          const done = this.store.db.query("UPDATE security_audit_findings SET settled_by=?,settled_as=? WHERE audit=? AND finding_id=? AND verified_by IS NOT NULL AND rejected_by IS NULL AND settled_by IS NULL AND found_by<>?").run(change.by, settlement.disposition, id, settlement.finding, change.by).changes;
          if (done !== 1) throw new Error("audit decision lost");
        }
      });
    } catch (error) {
      if (error instanceof Error && error.message === "audit decision lost") return undefined;
      throw error;
    }
    return skipped;
  }

  auditFindings(id: number): AuditFinding[] {
    const rows = this.store.db.query("SELECT body,found_by,at,verified_by,rejected_by,settled_by,settled_as FROM security_audit_findings WHERE audit=? ORDER BY seq").all(id) as { body: string; found_by: string; at: number; verified_by: string | null; rejected_by: string | null; settled_by: string | null; settled_as: string | null }[];
    // A settled finding reads with its settled disposition, so every reader that already shows a `fixed` or `false_positive` finding treats it as one.
    return rows.map(row => {
      const settled = row.settled_by && (row.settled_as === "fixed" || row.settled_as === "false_positive") ? row.settled_as : undefined;
      const body = JSON.parse(row.body) as ReviewFinding;
      return { finding: settled ? { ...body, disposition: settled } : body, foundBy: row.found_by, at: row.at, ...(row.verified_by ? { verifiedBy: row.verified_by } : {}), ...(row.rejected_by ? { rejectedBy: row.rejected_by } : {}), ...(settled ? { settledBy: row.settled_by!, settledAs: settled } : {}) };
    });
  }
}
