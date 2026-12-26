// #1830 S7: the status methods of `Board`, moved whole. `Board` builds one `BoardStatus` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.

import { QUEUE_PRESSURE_STALL, isClosedTaskState, parse, parseStall } from "./board-types.ts";
import type { QueuePressureStallPage, Task, TaskOffer, TaskStall, TaskState } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardStatusHost = Pick<Board, "get" | "worktreeOverrides" | "clearWorktreeOverride" | "stalls">;

export class BoardStatus {
  constructor(private readonly store: BoardStore, private readonly host: BoardStatusHost) {}

  /** Structural status facts only; avoid decoding text, plans and growing history on each status write. */
  statusTasks(): Pick<Task, "id" | "state" | "owner" | "reviewer">[] {
    return this.store.db.query("SELECT id, state, owner, reviewer FROM tasks WHERE state NOT IN ('approved','cancelled') ORDER BY id").all() as Pick<Task, "id" | "state" | "owner" | "reviewer">[];
  }

  /** Fresh privacy classification inputs only; no task history, title, detail or plan decoding. */
  peerTaskSignals(peer: string): Pick<Task, "state" | "signals">[] {
    const rows = this.store.db.query("SELECT state, signals FROM tasks WHERE owner=? OR reviewer=?").all(peer, peer) as { state: unknown; signals: unknown }[];
    return rows.map(row => {
      const signals: unknown = JSON.parse(String(row.signals));
      if (typeof row.state !== "string" || !Array.isArray(signals) || signals.some(signal => typeof signal !== "string")) throw new Error("invalid task privacy projection");
      return { state: row.state as TaskState, signals: signals as string[] };
    });
  }

  /** Fresh privacy facts for a bounded explicit reference set; no task history or text decoding. */
  taskPrivacySignals(ids: readonly number[]): Pick<Task, "id" | "signals">[] {
    if (!Array.isArray(ids) || ids.length > 64 || ids.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(ids).size !== ids.length) throw new Error("invalid task privacy reference set");
    if (!ids.length) return [];
    const rows = this.store.db.query(`SELECT id, signals FROM tasks WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: unknown; signals: unknown }[];
    return rows.map(row => {
      const signals: unknown = JSON.parse(String(row.signals));
      if (!Number.isSafeInteger(row.id) || !Array.isArray(signals) || signals.some(signal => typeof signal !== "string")) throw new Error("invalid task privacy projection");
      return { id: row.id as number, signals: signals as string[] };
    });
  }

  statusReservations(): string[] {
    return (this.store.db.query("SELECT DISTINCT reserved FROM tasks WHERE state NOT IN ('approved', 'cancelled', 'backlog') AND reserved IS NOT NULL ORDER BY reserved").all() as { reserved: string }[]).map(row => row.reserved);
  }

  plannerWip(peer: string, except?: number): number {
    const row = this.store.db.query(`SELECT COUNT(*) AS n FROM tasks WHERE state NOT IN ('approved', 'cancelled', 'backlog') AND (? IS NULL OR id != ?) AND
      (owner = ? OR (owner IS NULL AND state = 'proposed' AND reserved = ? AND needs_person = 0 AND
        json_extract((SELECT value FROM json_each(tasks.history) WHERE json_extract(value, '$.event') IN ('backlog pulled', 'backlog returned') ORDER BY CAST(key AS INTEGER) DESC LIMIT 1), '$.planning.pull') = 1))`).get(except ?? null, except ?? null, peer, peer) as { n: number };
    return row.n;
  }

  /**
   * #784 AC3: what `plannerWip` counts, split per peer in ONE grouped query (no per-peer or per-task reads on the status hot path). `active` is owned work that is not
   * waiting for review, `reviewWait` is owned work in `in_review`, `reserved` is unowned proposed work a planner pull reserved. For every peer the three add up to
   * `plannerWip(peer)`: this is a read-only view, admission keeps using `plannerWip` unchanged.
   */

  plannerWipBreakdown(): Record<string, { active: number; reviewWait: number; reserved: number }> {
    const rows = this.store.db.query(`SELECT peer, kind, COUNT(*) AS n FROM (
      SELECT owner AS peer, CASE WHEN state = 'in_review' THEN 'reviewWait' ELSE 'active' END AS kind FROM tasks WHERE state NOT IN ('approved', 'cancelled', 'backlog') AND owner IS NOT NULL
      UNION ALL
      SELECT reserved AS peer, 'reserved' AS kind FROM tasks WHERE state = 'proposed' AND owner IS NULL AND reserved IS NOT NULL AND needs_person = 0 AND
        json_extract((SELECT value FROM json_each(tasks.history) WHERE json_extract(value, '$.event') IN ('backlog pulled', 'backlog returned') ORDER BY CAST(key AS INTEGER) DESC LIMIT 1), '$.planning.pull') = 1
    ) GROUP BY peer, kind`).all() as { peer: string; kind: "active" | "reviewWait" | "reserved"; n: number }[];
    const result: Record<string, { active: number; reviewWait: number; reserved: number }> = {};
    for (const row of rows) (result[row.peer] ??= { active: 0, reviewWait: 0, reserved: 0 })[row.kind] = row.n;
    return result;
  }

  recordTaskOffer(id: number, offer: TaskOffer, expectedFlowRevision: number): void {
    const task = this.host.get(id);
    if (!task || task.owner !== offer.owner || isClosedTaskState(task.state) || task.history.length !== expectedFlowRevision || offer.assignmentFlowRevision !== expectedFlowRevision) throw new Error("task offer changed");
    const changed = this.store.taskWrite(() => this.store.db.query("UPDATE tasks SET offer=? WHERE id=? AND owner=? AND history=?").run(JSON.stringify(offer), id, offer.owner, JSON.stringify(task.history)));
    if (!changed.changes) throw new Error("task offer changed");
  }

  counts(): Record<string, number> {
    const rows = this.store.db.query("SELECT state, COUNT(*) AS n FROM tasks GROUP BY state").all() as { state: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }

  /** Tasks per state, without parsing a single row: `status.json` is rewritten on every bus event and the board only grows. */
  /** #1176: ids of open cards only the person can run, for status and the board (ids only, never text). Backlog first, then the rest, by id. */
  personRunIds(): number[] {
    return (this.store.db.query("SELECT id FROM tasks WHERE needs_person = 1 AND state NOT IN ('approved', 'cancelled') ORDER BY id").all() as { id: number }[]).map(row => row.id);
  }

  /** Current human-review candidates, by indexed state/role/id metadata without opening task history. */
  humanReviewPage(afterId = 0, limit = 64): number[] {
    if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new Error("invalid human review page");
    return this.store.db.query<{ id: number }, [number, number]>("SELECT id FROM tasks WHERE id>? AND state='in_review' AND reviewer='user' ORDER BY id LIMIT ?").all(afterId, limit).map(row => row.id);
  }

  /** Bounded ids/hold metadata only; a corrupt skipped payload still advances the cursor. */
  queuePressureStallPage(afterTask = 0, limit = 64): QueuePressureStallPage {
    if (!Number.isSafeInteger(afterTask) || afterTask < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw new Error("invalid queue pressure stall page");
    const saved = this.store.db.query<{ task: number; payload: string }, [number, number]>(`SELECT task,payload FROM task_stalls WHERE task>? AND ${QUEUE_PRESSURE_STALL} ORDER BY task LIMIT ?`).all(afterTask, limit);
    return { rows: saved.flatMap(row => { const value = parseStall(row.payload, row.task); return value ? [value] : []; }), afterTask: saved.at(-1)?.task ?? afterTask, done: saved.length < limit };
  }

  /** #481 S7: the scan history of one repository and source set, oldest first. Counts and times only. */
  /** `knownOnly` filters unknown totals in SQL, before the limit, so rows with no total never use up the rows a series needs. */
  securityScans(repo: string, sources: string, limit = 200, knownOnly = false): { id: number; at: number; total: number | null }[] {
    const rows = this.store.db.query(`SELECT id, at, total FROM security_scans WHERE repo=? AND sources=?${knownOnly ? " AND total IS NOT NULL" : ""} ORDER BY id DESC LIMIT ?`).all(repo.toLowerCase(), sources, Math.max(1, Math.min(1000, limit))) as { id: number; at: number; total: number | null }[];
    return rows.reverse();
  }

  /** The latest recorded per-source scan counts, with unreadable values kept unknown. */
  latestSecurityScanCounts(repo: string, sources: string): Record<string, number | null> | undefined {
    const row = this.store.db.query("SELECT counts FROM security_scans WHERE repo=? AND sources=? ORDER BY id DESC LIMIT 1").get(repo.toLowerCase(), sources) as { counts: string } | null;
    if (!row) return undefined;
    let counts: unknown;
    try { counts = JSON.parse(row.counts); } catch { counts = undefined; }
    const raw = counts && typeof counts === "object" && !Array.isArray(counts) ? counts as Record<string, unknown> : {};
    return Object.fromEntries(sources.split(",").filter(source => ["dependabot", "secret_scanning", "code_scanning"].includes(source)).map(source => {
      const value = raw[source];
      return [source, typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null];
    }));
  }

  recordSecurityScan(row: { repo: string; sources: string; counts: Record<string, number | null>; total: number | null }): number {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(row.repo) || !/^[a-z_,]{1,80}$/.test(row.sources) || (row.total !== null && (!Number.isSafeInteger(row.total) || row.total < 0))) throw new Error("invalid security scan row");
    return Number(this.store.db.query("INSERT INTO security_scans(at, repo, sources, counts, total) VALUES(?,?,?,?,?)").run(Date.now(), row.repo.toLowerCase(), row.sources, JSON.stringify(row.counts), row.total).lastInsertRowid);
  }

  /** True when the marker was new (and is now recorded), false when it was announced before. Ids, metric names and task numbers only. */
  recordBandNotice(marker: string): boolean {
    if (!/^[a-z_]{1,64}:#[1-9][0-9]{0,9}:log$/.test(marker)) throw new Error("invalid band notice marker");
    return this.store.db.query("INSERT OR IGNORE INTO band_notices(marker, at) VALUES(?, ?)").run(marker, Date.now()).changes > 0;
  }

  hasRoadmapNotice(marker: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(marker)) throw new Error("invalid roadmap notice marker");
    return !!this.store.db.query("SELECT 1 FROM roadmap_notices WHERE marker=?").get(marker);
  }

  recordRoadmapNotice(marker: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(marker)) throw new Error("invalid roadmap notice marker");
    return this.store.db.query("INSERT OR IGNORE INTO roadmap_notices(marker,at) VALUES(?,?)").run(marker, Date.now()).changes > 0;
  }

  hasAgentDriftNotice(marker: string): boolean {
    return !!this.store.db.query("SELECT 1 FROM agent_drift_notices WHERE marker=?").get(marker);
  }

  /** True when the (id, version, planner) marker was new and is now recorded; false when it was announced before. */
  recordAgentDriftNotice(marker: string): boolean {
    if (!/^[a-z][a-z0-9-]{0,31}:[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}@[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(marker)) throw new Error("invalid agent drift marker");
    return this.store.db.query("INSERT OR IGNORE INTO agent_drift_notices(marker, at) VALUES(?, ?)").run(marker, Date.now()).changes > 0;
  }

  forgetAgentDriftNotice(marker: string): void { this.store.db.query("DELETE FROM agent_drift_notices WHERE marker=?").run(marker); }

  /** #1057 D2: every override, newest first, bounded. Rows made inert by later activity are removed lazily by the next write (`setWorktreeOverride`). */
  worktreeOverrides(): { path: string; value: "settled" | "active"; at: number }[] {
    return this.store.db.query("SELECT path, value, at FROM worktree_override ORDER BY at DESC LIMIT 1024").all() as { path: string; value: "settled" | "active"; at: number }[];
  }

  /** One override per path; a new write replaces the old. `path` is the absolute host path the shelf listed, never a name a request invented. */
  setWorktreeOverride(path: string, value: "settled" | "active", at: number): void {
    if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096 || path.includes("\0")) throw new Error("invalid worktree path");
    if (value !== "settled" && value !== "active") throw new Error("invalid worktree override");
    if (!Number.isFinite(at) || at <= 0) throw new Error("invalid worktree override time");
    this.store.db.query("INSERT INTO worktree_override(path, value, at) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET value=excluded.value, at=excluded.at").run(path, value, at);
  }

  clearWorktreeOverride(path: string): boolean {
    return this.store.db.query("DELETE FROM worktree_override WHERE path=?").run(path).changes > 0;
  }

  /** The lazy removal D2 names: an override whose worktree has newer activity is inert, so a write deletes it. `active` maps path to its lastActiveAt. */
  pruneInertWorktreeOverrides(activity: ReadonlyMap<string, number>): number {
    let removed = 0;
    for (const row of this.host.worktreeOverrides()) { const last = activity.get(row.path); if (last !== undefined && last > row.at) removed += this.host.clearWorktreeOverride(row.path) ? 1 : 0; }
    return removed;
  }

  recordStall(stall: TaskStall): boolean {
    const old = this.host.stalls().find(row => row.task === stall.task);
    if (old?.signature === stall.signature && old.replanRevision === stall.replanRevision) return false;
    this.store.taskWrite(() => this.store.db.query("INSERT INTO task_stalls(task,payload) VALUES(?,?) ON CONFLICT(task) DO UPDATE SET payload=excluded.payload").run(stall.task, JSON.stringify(stall)));
    return true;
  }

  clearStall(task: number): void { this.store.taskWrite(() => this.store.db.query("DELETE FROM task_stalls WHERE task=?").run(task)); }

  /** One bounded primary-key metadata read for a retry's saved replacement cause. */
  stall(task: number): TaskStall | undefined {
    if (!Number.isSafeInteger(task) || task < 1) return undefined;
    const saved = this.store.db.query<{ payload: string | null }, [number]>("SELECT CASE WHEN length(CAST(payload AS BLOB)) <= 65536 THEN payload END AS payload FROM task_stalls WHERE task=?").get(task);
    return saved?.payload == null ? undefined : parseStall(saved.payload, task);
  }

  stalls(): TaskStall[] {
    return (this.store.db.query("SELECT task,payload FROM task_stalls ORDER BY task").all() as { task: number; payload: string }[]).flatMap(row => {
      const value = parseStall(row.payload, row.task); return value ? [value] : [];
    });
  }
}
