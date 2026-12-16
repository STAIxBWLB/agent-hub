// #1830 S7: the review methods of `Board`, moved whole. `Board` builds one `BoardReview` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { parseStoredReviewComment, reviewCommentIds, emptyReviewCommentCounts, REVIEW_COMMENT_LIMIT, type ReviewCommentRecord, type ReviewCommentFence, type ReviewCommentCounts, type ReviewCommentPackage, type ReviewCommentPackageView } from "./review-comments.ts";
import { createHash } from "node:crypto";
import { parse } from "./board-types.ts";
import type { Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardReviewHost = Pick<Board, "get" | "update" | "reviewComments" | "reviewCommentPackage" | "hasOpenReviewCommentsFor">;

export class BoardReview {
  constructor(private readonly store: BoardStore, private readonly host: BoardReviewHost) {}

  private reviewObserverCacheStamp = "";

  private readonly reviewObserverScopeCache = new Map<string, boolean>();

  reviewComments(task: number, created: number): ReviewCommentRecord[] {
    const rows = this.store.db.query(`SELECT id,lifecycle,revision,CASE WHEN length(CAST(body AS BLOB))<=32768 THEN body END AS body FROM review_comments WHERE task_id=? AND task_created=? ORDER BY id LIMIT ${REVIEW_COMMENT_LIMIT + 1}`).all(task, created) as { id: string; lifecycle: string; revision: number; body: string | null }[];
    if (rows.length > REVIEW_COMMENT_LIMIT) throw new Error("review comment storage limit invalid; restore a trusted hub.db backup before retrying");
    return rows.map(row => {
      try {
        if (typeof row.body !== "string") throw new Error("missing body");
        const record = parseStoredReviewComment(JSON.parse(row.body));
        if (record.task !== task || record.taskCreated !== created || record.thread.id !== row.id || record.lifecycle !== row.lifecycle || record.revision !== row.revision) throw new Error("binding differs");
        return record;
      } catch { throw new Error("review comment storage invalid; stop the hub and restore a trusted hub.db backup, then restart and retry"); }
    });
  }

  reviewCommentCounts(task: number, created: number): ReviewCommentCounts {
    const counts = emptyReviewCommentCounts();
    for (const row of this.store.db.query("SELECT lifecycle,COUNT(*) AS n FROM review_comments WHERE task_id=? AND task_created=? GROUP BY lifecycle").all(task, created) as { lifecycle: string; n: number }[]) {
      if (!Object.hasOwn(counts, row.lifecycle)) throw new Error("review comment storage invalid; restore a trusted hub.db backup before retrying");
      counts[row.lifecycle as keyof ReviewCommentCounts] = row.n;
    }
    return counts;
  }

  private reviewCommentFence(fence: ReviewCommentFence): Task {
    const task = this.host.get(fence.task);
    if (!task || task.created !== fence.taskCreated || task.history.length !== fence.flow || task.owner !== fence.owner || (task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead) !== fence.head) throw new Error("review task changed; refresh the task review before retrying");
    return task;
  }

  putReviewComment(input: ReviewCommentRecord, fence: ReviewCommentFence, expected?: number): ReviewCommentRecord {
    const record = parseStoredReviewComment(input);
    return this.store.atomic(() => {
      this.reviewCommentFence(fence);
      if (record.task !== fence.task || record.taskCreated !== fence.taskCreated || record.lifecycle !== "draft") throw new Error("review comment binding changed; refresh the draft before retrying");
      const comments = this.host.reviewComments(record.task, record.taskCreated), previous = comments.find(row => row.thread.id === record.thread.id);
      if (previous ? previous.lifecycle !== "draft" || previous.revision !== expected || record.revision !== previous.revision + 1 : expected !== undefined || record.revision !== 1 || comments.length >= REVIEW_COMMENT_LIMIT) throw new Error("review draft changed or the comment limit is full; refresh the draft list before retrying");
      this.store.taskWrite(() => this.store.db.query("INSERT INTO review_comments(task_id,task_created,id,body,lifecycle,revision) VALUES(?,?,?,?,?,?) ON CONFLICT(task_id,task_created,id) DO UPDATE SET body=excluded.body,lifecycle=excluded.lifecycle,revision=excluded.revision")
        .run(record.task, record.taskCreated, record.thread.id, JSON.stringify(record), record.lifecycle, record.revision));
      return this.host.reviewComments(record.task, record.taskCreated).find(row => row.thread.id === record.thread.id)!;
    });
  }

  deleteReviewComment(id: string, revision: number, fence: ReviewCommentFence): { deleted: boolean; record: ReviewCommentRecord } {
    return this.store.atomic(() => {
      this.reviewCommentFence(fence);
      const record = this.host.reviewComments(fence.task, fence.taskCreated).find(row => row.thread.id === id);
      if (!record) throw new Error("review comment is unavailable; refresh the draft list before retrying");
      if (record.lifecycle === "dismissed") return { deleted: false, record };
      if (record.revision !== revision) throw new Error("review comment revision changed; refresh the list before retrying");
      if (record.lifecycle === "draft") {
        this.store.taskWrite(() => this.store.db.query("DELETE FROM review_comments WHERE task_id=? AND task_created=? AND id=?").run(fence.task, fence.taskCreated, id));
        return { deleted: true, record };
      }
      const dismissed: ReviewCommentRecord = { ...record, lifecycle: "dismissed", revision: record.revision + 1 };
      this.store.taskWrite(() => this.store.db.query("UPDATE review_comments SET body=?,lifecycle=?,revision=? WHERE task_id=? AND task_created=? AND id=?").run(JSON.stringify(dismissed), dismissed.lifecycle, dismissed.revision, fence.task, fence.taskCreated, id));
      return { deleted: false, record: dismissed };
    });
  }

  sendReviewComments(selected: readonly ReviewCommentRecord[], packet: ReviewCommentPackage, fence: ReviewCommentFence): Task {
    return this.store.atomic(() => {
      const task = this.reviewCommentFence(fence), rows = this.host.reviewComments(task.id, task.created);
      if (!selected.length || selected.length > REVIEW_COMMENT_LIMIT || new Set(selected.map(row => row.thread.id)).size !== selected.length || selected.length !== packet.ids.length
        || task.id !== packet.task || task.created !== packet.taskCreated || task.owner !== packet.owner || selected.some(row => !packet.ids.includes(row.thread.id))) throw new Error("review package binding changed; refresh the selected drafts before sending");
      const encodedPacket = JSON.stringify(packet);
      if (typeof encodedPacket !== "string" || Buffer.byteLength(encodedPacket, "utf8") > 32768) throw new Error("review package storage exceeds 32768 UTF-8 bytes; select fewer ids before sending");
      for (const expected of selected) {
        const record = rows.find(row => row.thread.id === expected.thread.id);
        if (!record || record.lifecycle !== "draft" || record.revision !== expected.revision) throw new Error("review drafts changed; refresh the list before sending");
        const sent: ReviewCommentRecord = { ...record, lifecycle: "sent", sentAt: packet.at, revision: record.revision + 1 };
        this.store.taskWrite(() => this.store.db.query("UPDATE review_comments SET body=?,lifecycle=?,revision=? WHERE task_id=? AND task_created=? AND id=?").run(JSON.stringify(sent), sent.lifecycle, sent.revision, task.id, task.created, record.thread.id));
      }
      this.store.taskWrite(() => this.store.db.query("INSERT INTO review_comment_packages(id,task_id,task_created,body) VALUES(?,?,?,?)").run(packet.id, task.id, task.created, encodedPacket));
      return this.host.update(task.id, "user", `person review comments sent (${selected.length})`, {}, undefined, {}, task.history.length);
    });
  }

  reviewCommentPackages(task: number, created: number): ReviewCommentPackageView[] {
    const rows = this.store.db.query("SELECT id,CASE WHEN length(CAST(body AS BLOB))<=32768 THEN body END AS body FROM review_comment_packages WHERE task_id=? AND task_created=? ORDER BY id LIMIT 65").all(task, created) as { id: string; body: string | null }[];
    if (rows.length > 64) throw new Error("review comment package storage limit invalid; restore a trusted hub.db backup before retrying");
    return rows.map(row => {
      try {
        if (typeof row.body !== "string") throw new Error();
        const packet = JSON.parse(row.body) as ReviewCommentPackage;
        if (!packet || packet.id !== row.id || packet.task !== task || packet.taskCreated !== created || !Array.isArray(packet.ids) || packet.ids.length < 1 || packet.ids.length > REVIEW_COMMENT_LIMIT) throw new Error();
        const ids = reviewCommentIds(packet.ids);
        if (packet.visibleIds !== undefined && (reviewCommentIds(packet.visibleIds).some(id => !ids.includes(id)))) throw new Error();
        const delivery = packet.delivery ?? "unconfirmed";
        if (delivery !== "queued" && delivery !== "unconfirmed") throw new Error();
        return { id: row.id, count: packet.ids.length, delivery: packet.body && packet.envelopeId && packet.trace && packet.ts !== undefined && packet.publicationEvidenceVersion === 1 ? delivery : "unavailable" };
      } catch { throw new Error("review comment package storage invalid; stop the hub and restore a trusted hub.db backup, then restart and retry"); }
    });
  }

  reviewCommentPackage(id: string): ReviewCommentPackage | undefined {
    const row = this.store.db.query("SELECT CASE WHEN length(CAST(body AS BLOB))<=32768 THEN body END AS body FROM review_comment_packages WHERE id=?").get(id) as { body: string | null } | null;
    if (!row) return undefined;
    try {
      if (typeof row.body !== "string") throw new Error();
      const packet = JSON.parse(row.body) as ReviewCommentPackage;
      if (!packet || packet.id !== id || !Number.isSafeInteger(packet.task) || !Number.isSafeInteger(packet.taskCreated) || !Array.isArray(packet.ids)
        || packet.ids.length < 1 || packet.ids.length > REVIEW_COMMENT_LIMIT || reviewCommentIds(packet.ids).length !== packet.ids.length
        || typeof packet.owner !== "string" || typeof packet.head !== "string" || typeof packet.at !== "string"
        || packet.delivery !== undefined && packet.delivery !== "queued" && packet.delivery !== "unconfirmed"
        || packet.publicationEvidenceVersion !== undefined && packet.publicationEvidenceVersion !== 1
        || packet.visibleIds !== undefined && (reviewCommentIds(packet.visibleIds).some(value => !packet.ids.includes(value)))
        || packet.body !== undefined && (typeof packet.body !== "string" || Buffer.byteLength(packet.body, "utf8") > 12000)
        || packet.envelopeId !== undefined && !/^[a-f0-9-]{36}$/.test(packet.envelopeId)
        || packet.trace !== undefined && !/^[a-f0-9-]{36}$/.test(packet.trace)
        || packet.ts !== undefined && (!Number.isSafeInteger(packet.ts) || packet.ts < 0)) throw new Error();
      return packet;
    } catch { throw new Error("review comment package storage invalid; stop the hub and restore a trusted hub.db backup, then restart and retry"); }
  }

  markReviewCommentPackageQueued(id: string): void {
    this.store.taskWrite(() => {
      const packet = this.host.reviewCommentPackage(id);
      if (!packet || !packet.body || !packet.envelopeId || !packet.trace || packet.ts === undefined) throw new Error("review comment package is unavailable for retry; inspect the task review before sending a new comment");
      return this.store.db.query("UPDATE review_comment_packages SET body=? WHERE id=?").run(JSON.stringify({ ...packet, delivery: "queued" }), id);
    });
  }

  hasOpenReviewCommentsFor(owner: string, taskId?: number): boolean {
    const taskScope = taskId === undefined ? "" : " AND task.id=?", packetScope = taskId === undefined ? "" : " AND packet.task_id=?";
    const currentOwner = this.store.db.query(`SELECT EXISTS(SELECT 1 FROM review_comments AS comment JOIN tasks AS task ON task.id=comment.task_id AND task.created=comment.task_created
      WHERE task.owner=? AND comment.lifecycle='sent'${taskScope}) AS present`).get(...(taskId === undefined ? [owner] : [owner, taskId])) as { present: number };
    if (currentOwner.present === 1) return true;
    const savedOwner = this.store.db.query(`WITH candidates AS (
        SELECT packet.id,packet.task_id,packet.task_created FROM review_comment_packages AS packet
        WHERE CASE WHEN json_valid(packet.body)=1 THEN json_extract(packet.body,'$.owner') END=?${packetScope}
          AND EXISTS(SELECT 1 FROM json_each(packet.body,'$.ids') AS package_id
            JOIN review_comments AS comment ON comment.task_id=packet.task_id AND comment.task_created=packet.task_created AND comment.id=package_id.value
            WHERE comment.lifecycle='sent')
        LIMIT 501
      ) SELECT COUNT(*) AS count FROM candidates`).get(...(taskId === undefined ? [owner] : [owner, taskId])) as { count: number };
    return savedOwner.count > 0;
  }
  /**
   * Durable task-scoped exclusion for sent person comments and anchored findings; resolved/dismissed comments no longer hold memory.
   * ponytail: anchored-finding scope is conservative until task close; upgrade to a persisted review-package epoch for precise closure. Scans cap at 500
   * tasks and 16 MiB aggregate history; corrupt or over-limit state fails closed. A stamp over local total_changes and cross-connection
   * data_version makes repeated progress reads O(1) until the board changes.
   */

  hasReviewObserverScope(peer: string, taskId: number): boolean {
    try {
      const dataVersion = this.store.db.query("PRAGMA data_version").get() as { data_version: number };
      const totalChanges = this.store.db.query("SELECT total_changes() AS changes").get() as { changes: number };
      const stamp = `${dataVersion.data_version}:${totalChanges.changes}`;
      if (stamp !== this.reviewObserverCacheStamp) { this.reviewObserverScopeCache.clear(); this.reviewObserverCacheStamp = stamp; }
      const cacheKey = JSON.stringify([peer, taskId]), cached = this.reviewObserverScopeCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const scope = " AND id=?";
      const params = [peer, peer, taskId];
      const counts = this.store.db.query(`WITH candidate AS (
          SELECT history FROM tasks WHERE state NOT IN ('approved','cancelled') AND (owner=? OR reviewer=?)${scope} LIMIT 501
        )
        SELECT COUNT(*) AS tasks, COALESCE(SUM(length(CAST(history AS BLOB))),0) AS bytes,
          SUM(CASE WHEN json_valid(history)<>1 THEN 1 ELSE 0 END) AS invalid FROM candidate`).get(...params) as { tasks: number; bytes: number; invalid: number };
      let scoped = counts.tasks > 500 || counts.bytes > 16 * 1024 * 1024 || counts.invalid > 0;
      if (!scoped) {
        const comments = this.host.hasOpenReviewCommentsFor(peer, taskId);
        const reviewerCommentScope = this.store.db.query(`WITH candidate AS (
            SELECT id,created FROM tasks WHERE state='in_review' AND reviewer=?${scope} LIMIT 501
          ) SELECT EXISTS(SELECT 1 FROM candidate JOIN review_comments AS comment ON comment.task_id=candidate.id AND comment.task_created=candidate.created
            WHERE comment.lifecycle='sent') AS present`).get(peer, taskId) as { present: number };
        const findings = this.store.db.query(`WITH candidate AS (
            SELECT id,history FROM tasks WHERE state NOT IN ('approved','cancelled') AND (owner=? OR reviewer=?)${scope} LIMIT 501
          )
          SELECT EXISTS(SELECT 1 FROM candidate, json_each(candidate.history) AS history,
            json_each(json_extract(history.value,'$.reviewFindings.items')) AS item
            WHERE json_type(history.value,'$.reviewFindings.items')='array'
              AND json_type(item.value,'$.anchor')='object') AS present`).get(...params) as { present: number };
        scoped = comments || reviewerCommentScope.present === 1 || findings.present === 1;
      }
      this.reviewObserverScopeCache.set(cacheKey, scoped);
      if (this.reviewObserverScopeCache.size > 512) this.reviewObserverScopeCache.delete(this.reviewObserverScopeCache.keys().next().value as string);
      return scoped;
    } catch { return true; }
  }

  reviewCommentResolution(task: Task, ids: readonly string[]): string[] {
    const parsed = reviewCommentIds(ids), records = this.host.reviewComments(task.id, task.created);
    return parsed.flatMap(id => {
      const record = records.find(row => row.thread.id === id);
      if (!record || record.lifecycle === "draft") throw new Error("only sent comments can be resolved; refresh the task review and use sent comment ids");
      return record.lifecycle === "sent" ? [id] : []; // Dismissal is terminal and can never be reopened by the owner.
    });
  }

  hasReviewCommentsState(): boolean {
    return (this.store.db.query(`SELECT EXISTS(SELECT 1 FROM review_comments) OR EXISTS(SELECT 1 FROM review_comment_packages)
      OR EXISTS(SELECT 1 FROM tasks AS task,json_each(task.history) AS history,json_each(json_extract(history.value,'$.reviewFindings.items')) AS finding
        WHERE json_type(finding.value,'$.anchor')='object') AS present`).get() as { present: number }).present === 1;
  }

  reviewCommentsIntegrity(): { comments: number; packages: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.review-comments/v1\n"); let comments = 0, packages = 0;
      for (const row of this.store.db.query("SELECT DISTINCT task_id,task_created FROM review_comments ORDER BY task_id,task_created").iterate() as Iterable<{ task_id: number; task_created: number }>) for (const record of this.host.reviewComments(row.task_id, row.task_created)) { digest.update(JSON.stringify(record)).update("\n"); comments++; }
      for (const row of this.store.db.query("SELECT id,task_id,task_created,body FROM review_comment_packages ORDER BY id").iterate()) { digest.update(JSON.stringify(row)).update("\n"); packages++; }
      return { comments, packages, digest: digest.digest("hex") };
    })();
  }
}
