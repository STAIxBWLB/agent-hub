import type { Database } from "./db-schema.ts";
import type { DeliveryJournal, JournalDelivery } from "./delivery-journal.ts";
import type { Envelope } from "./envelope.ts";

/** The public list needs neither body array, the reason text nor envelope references. */
export type QueueMetadata = Pick<JournalDelivery, "id" | "peer" | "state" | "revision" | "failureCause" | "createdAt" | "updatedAt"> & {
  envelopeIds: readonly string[];
  important: boolean;
  grouped: boolean;
};

export function queueMetadata(row: JournalDelivery): QueueMetadata {
  const { id, peer, state, revision, createdAt, updatedAt, failureCause } = row;
  return Object.freeze({ id, peer, state, revision, createdAt, updatedAt, failureCause,
    envelopeIds: Object.freeze(row.originals.map(env => env.id)), important: row.originals.some(env => env.priority === "important"),
    grouped: row.reason?.startsWith("grouped into delivery ") === true });
}

function stamp(db: Database, project: string) {
  const row = db.query("SELECT revision, total_changes() AS changes FROM delivery_meta WHERE project_id=?").get(project) as { revision: number; changes: number };
  const { data_version } = db.query("PRAGMA data_version").get() as { data_version: number };
  return { ...row, data_version };
}

/** The journal never edits either envelope array in place. After recoverInterrupted increments just
 * the row revision, the next transition can reuse that number. Compare the mutable list fields too. */
type DeliveryKey = Pick<QueueMetadata, "id" | "peer" | "revision" | "state" | "createdAt" | "updatedAt"> & {
  failureCause: string | null;
  grouped: number | null;
};

function matches(row: QueueMetadata, key: DeliveryKey): boolean {
  return row.revision === key.revision && row.peer === key.peer && row.state === key.state
    && row.createdAt === key.createdAt && row.updatedAt === key.updatedAt
    && row.failureCause === (key.failureCause ?? undefined) && row.grouped === (key.grouped === 1);
}

/** Only cache projections of fully decoded rows. Never publish a cache from a transaction that could roll back. */
export class QueueMetadataIndex {
  private rows: QueueMetadata[] = [];
  private seen?: ReturnType<typeof stamp>;
  private onlyPeer?: string;

  prime(db: Database, project: string, read: () => JournalDelivery[]): JournalDelivery[] {
    if (db.inTransaction) return read();
    const before = stamp(db, project);
    const rows = read();
    this.rows = rows.map(queueMetadata);
    this.seen = before;
    this.onlyPeer = undefined;
    return rows;
  }

  list(db: Database, journal: DeliveryJournal, peer?: string): QueueMetadata[] {
    if (db.inTransaction) return journal.list(peer).map(queueMetadata);
    const project = journal.projectId;
    return db.transaction(() => {
      const now = stamp(db, project), prior = this.seen;
      const covered = this.onlyPeer === undefined || this.onlyPeer === peer;
      if (covered && prior && now.data_version === prior.data_version && now.changes === prior.changes && now.revision === prior.revision) {
        return peer === undefined ? this.rows.slice() : this.rows.filter(row => row.peer === peer);
      }
      // data_version also changes on unrelated board and usage writes to hub.db. Reconcile keys
      // after a commit on either connection, decoding only new or changed rows in the requested scope.
      if (prior) {
        const saved = new Map(this.rows.map(row => [row.id, row]));
        const keys = db.query(`SELECT id,peer,revision,state,created_at AS createdAt,updated_at AS updatedAt,
          failure_cause AS failureCause,reason GLOB 'grouped into delivery *' AS grouped
          FROM deliveries WHERE project_id=? ORDER BY created_at,id`).all(project) as DeliveryKey[];
        const refreshed: QueueMetadata[] = [];
        for (const key of keys) {
          const known = saved.get(key.id);
          if (known && matches(known, key)) refreshed.push(known);
          else if (peer === undefined || key.peer === peer) refreshed.push(queueMetadata(journal.get(key.id)!));
        }
        this.rows = refreshed;
        this.onlyPeer = refreshed.length === keys.length ? undefined : peer;
      } else {
        this.rows = journal.list(peer).map(queueMetadata);
        this.onlyPeer = peer;
      }
      this.seen = now;
      return peer === undefined ? this.rows.slice() : this.rows.filter(row => row.peer === peer);
    })();
  }
}

type Queues = ReadonlyMap<string, readonly Envelope[]>;

export function mergeQueueMetadata(rows: QueueMetadata[], queues: Queues, revision: number, peer?: string): QueueMetadata[] {
  const visible = rows.filter(row => !row.grouped);
  const recorded = new Set<string>();
  for (const row of visible) {
    if (["queued", "dispatching", "accepted", "needs_review"].includes(row.state)) {
      for (const id of row.envelopeIds) recorded.add(row.peer + ":" + id);
    }
  }
  for (const p of peer ? [peer] : queues.keys()) for (const env of queues.get(p) ?? []) {
    if (!recorded.has(p + ":" + env.id)) visible.push({ id: "q:" + p + ":" + env.id, peer: p, state: "queued", revision,
      createdAt: env.ts, updatedAt: env.ts, envelopeIds: [env.id], important: env.priority === "important", grouped: false });
  }
  return visible.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** A missing stored id can only refer to pending work. Preserve colons inside envelope ids. */
export function queuedById(queues: Queues, id: string, journal?: DeliveryJournal): JournalDelivery | undefined {
  if (journal && !id.startsWith("q:")) return undefined;
  let match: JournalDelivery | undefined;
  for (const [peer, pending] of queues) {
    const prefix = journal ? "q:" + peer + ":" : "";
    if (!id.startsWith(prefix)) continue;
    for (const env of pending) {
      if (prefix + env.id !== id || match && match.createdAt <= env.ts) continue;
      match = { id, peer, state: "queued", revision: 0, createdAt: env.ts, updatedAt: env.ts, originals: [env], out: [env] };
      if (!journal) return match; // Volatile queues preserve insertion order.
    }
  }
  if (!match || !journal) return undefined;
  // Legacy peer keys can also contain colons. Match the exact peer:id dedupe key used by queueList.
  for (let end = id.indexOf(":", 2); end !== -1; end = id.indexOf(":", end + 1)) {
    const peer = id.slice(2, end), envelope = id.slice(end + 1);
    if (journal.unresolved(peer).some(row => !row.reason?.startsWith("grouped into delivery ") && row.originals.some(env => env.id === envelope))) return undefined;
  }
  match.revision = journal.revision();
  return match;
}
