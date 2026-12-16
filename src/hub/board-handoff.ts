// #1830 S7: the handoff methods of `Board`, moved whole. `Board` builds one `BoardHandoff` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { createHash } from "node:crypto";
import type { PeerId } from "./envelope.ts";
import { OUTBOUND_COLUMNS, handoffOutboundFromRow } from "./board-types.ts";
import type { HandoffOutboundRow, Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardHandoffHost = Pick<Board, "get" | "propose" | "handoffOriginByKey">;

export class BoardHandoff {
  constructor(private readonly store: BoardStore, private readonly host: BoardHandoffHost) {}

  /** #604: a handoff row exists in either direction, so a recovery target must know `task_handoff`. */
  hasHandoffState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM task_handoff_origin) OR EXISTS(SELECT 1 FROM task_handoff_outbound) AS present").get() as { present: number }).present === 1;
  }

  /** TARGET side: where one of this project's tasks came from. The origin peer is a record, never a roster peer or an actor. */
  handoffOrigin(taskId: number): { projectId: string; peer: string; originTask: number | null; at: number } | undefined {
    const row = this.store.db.query("SELECT project_id, peer, origin_task, at FROM task_handoff_origin WHERE task_id=?").get(taskId) as { project_id: string; peer: string; origin_task: number | null; at: number } | null;
    return row ? { projectId: row.project_id, peer: row.peer, originTask: row.origin_task, at: row.at } : undefined;
  }

  setHandoffOrigin(taskId: number, origin: { projectId: string; peer: string; originTask?: number }): void {
    this.store.db.query("INSERT INTO task_handoff_origin(task_id, project_id, peer, origin_task, at) VALUES(?,?,?,?,?) ON CONFLICT(task_id) DO NOTHING").run(taskId, origin.projectId, origin.peer, origin.originTask ?? null, Date.now());
  }

  /**
   * #731: the task a handoff key already made for this origin project, with the digest of the request that made it, or undefined. A read: a replayed key is answered from here.
   */

  handoffOriginByKey(projectId: string, key: string): { taskId: number; digest: string | null } | undefined {
    const row = this.store.db.query("SELECT task_id, request_digest FROM task_handoff_origin WHERE project_id=? AND handoff_key=?").get(projectId, key) as { task_id: number; request_digest: string | null } | null;
    return row ? { taskId: row.task_id, digest: row.request_digest } : undefined;
  }
  /**
   * #731 (H9): the proposal and its origin row in ONE transaction, so a crash or a failure between them can never leave a task with no origin (which the origin could then never be told about),
   * and a replayed key answers with the task it already made instead of filing a second one. The unique index is the last guard: even two writers of one key cannot both commit.
   * Observers (`onChange`) run after the commit, as for every other multi-row write.
   */

  proposeHandoff(by: PeerId, t: Parameters<Board["propose"]>[1], origin: { projectId: string; peer: string; originTask?: number; key?: string; digest?: string }): { task: Task; replayed: boolean } {
    return this.store.atomic(() => {
      if (origin.key !== undefined) {
        const existing = this.host.handoffOriginByKey(origin.projectId, origin.key);
        if (existing) { const task = this.host.get(existing.taskId); if (task) return { task, replayed: true }; }
      }
      const task = this.host.propose(by, t);
      this.store.db.query("INSERT INTO task_handoff_origin(task_id, project_id, peer, origin_task, at, handoff_key, request_digest) VALUES(?,?,?,?,?,?,?)")
        .run(task.id, origin.projectId, origin.peer, origin.originTask ?? null, Date.now(), origin.key ?? null, origin.digest ?? null);
      return { task, replayed: false };
    });
  }

  /**
   * ORIGIN side: what this project handed to another one, newest first, for the person's list (`ahub board --handoffs`). Keyed by the target project and its task id, so a repeated event updates
   * one row. Capped for display only: the catch-up never reads this (`handoffOutboundOpen`), so a row the list does not show is still caught up (#733).
   */

  handoffOutbound(): HandoffOutboundRow[] {
    return (this.store.db.query(`SELECT ${OUTBOUND_COLUMNS} FROM task_handoff_outbound ORDER BY updated_at DESC, remote_project, remote_task LIMIT 200`).all() as Record<string, unknown>[]).map(handoffOutboundFromRow);
  }

  /** #733 (H5): every row the catch-up still asks about, no cap, oldest first so a long backlog is worked through in the same order every pass. The caller filters with `handoffCatchUpRow`. */
  handoffOutboundOpen(): HandoffOutboundRow[] {
    return (this.store.db.query(`SELECT ${OUTBOUND_COLUMNS} FROM task_handoff_outbound WHERE last_state != 'cancelled' ORDER BY updated_at, remote_project, remote_task`).all() as Record<string, unknown>[]).map(handoffOutboundFromRow);
  }

  handoffOutboundFor(remoteProject: string, remoteTask: number): HandoffOutboundRow | undefined {
    const row = this.store.db.query(`SELECT ${OUTBOUND_COLUMNS} FROM task_handoff_outbound WHERE remote_project=? AND remote_task=?`).get(remoteProject, remoteTask) as Record<string, unknown> | null;
    return row ? handoffOutboundFromRow(row) : undefined;
  }
  /**
   * Record a state. With a `seq` the write applies only when it is newer than the stored one (#733 H4: events use a connection each and can arrive out of order), decided inside the one statement so
   * two events cannot both pass a check made before either wrote. Returns whether the row changed. An event with no `seq` (an older target, or the origin's own first write) behaves as before:
   * it applies, and keeps the highest `seq` already stored.
   */

  recordHandoffOutbound(row: { remoteProject: string; remoteTask: number; originPeer: string; localTask?: number; title: string; state: string; pr?: number; head?: string; seq?: number }): { applied: boolean } {
    const result = this.store.db.query(`INSERT INTO task_handoff_outbound(remote_project, remote_task, origin_peer, local_task, title, last_state, pr, head, updated_at, seq) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(remote_project, remote_task) DO UPDATE SET last_state=excluded.last_state, pr=COALESCE(excluded.pr, pr), head=COALESCE(excluded.head, head), updated_at=excluded.updated_at, seq=COALESCE(MAX(excluded.seq, seq), excluded.seq, seq)
      WHERE excluded.seq IS NULL OR seq IS NULL OR excluded.seq > seq`)
      .run(row.remoteProject, row.remoteTask, row.originPeer, row.localTask ?? null, row.title, row.state, row.pr ?? null, row.head ?? null, Date.now(), row.seq ?? null);
    return { applied: result.changes > 0 };
  }

  /** A digest over both tables, so a recovery that restores or loses a row is seen. */
  handoffIntegrity(): { origins: number; outbound: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.handoff-integrity/v1\n");
      let origins = 0, outbound = 0;
      for (const row of this.store.db.query("SELECT task_id, project_id, peer, origin_task, at, handoff_key, request_digest FROM task_handoff_origin ORDER BY task_id").iterate() as Iterable<Record<string, unknown>>) {
        // A row from before handoff keys has no key columns in its digest, so an upgrade does not change what a recovery compares (#731).
        if (row.handoff_key === null) { delete row.handoff_key; delete row.request_digest; }
        digest.update(JSON.stringify(row)).update("\n"); origins++;
      }
      for (const row of this.store.db.query(`SELECT ${OUTBOUND_COLUMNS} FROM task_handoff_outbound ORDER BY remote_project, remote_task`).iterate() as Iterable<Record<string, unknown>>) {
        if (row.seq === null) delete row.seq;   // a row from before sequences keeps its digest (#733)
        digest.update(JSON.stringify(row)).update("\n"); outbound++;
      }
      return { origins, outbound, digest: digest.digest("hex") };
    })();
  }
}
