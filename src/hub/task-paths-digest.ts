import { createHash } from "node:crypto";
/** The two read calls this digest needs, so the module opens no database and takes no bun:sqlite import. */
interface BoardReader { query(sql: string): { get(): unknown; all(): unknown } }

const memo = new WeakMap<BoardReader, { key: string; digest: string }>();

/**
 * #2483: a content digest of every task's `refs.paths` and `plan.paths`, the board inputs of the memory sync screens, plus whether
 * either column is over the 64 KiB bound the CLI screen declines at (growing another field past it changes that verdict). It is built
 * from the stored rows, never from a revision counter, so a restart, a restored database or a rollback gives the digest of the
 * paths it holds. A handle re-reads the rows only after a commit it can observe (`total_changes()` for its own writes, `data_version`
 * for another connection's), so a slice-by-slice caller does not scan the board each time.
 */
export function taskPathsDigest(db: BoardReader): string {
  const own = (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
  const other = (db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
  const key = `${own}:${other}`;
  const known = memo.get(db);
  if (known?.key === key) return known.digest;
  const hash = createHash("sha256");
  const rows = db.query("SELECT id, created, json_extract(refs, '$.paths') AS refs, json_extract(plan, '$.paths') AS plan, length(refs) > 65536 AS refsBig, length(plan) > 65536 AS planBig FROM tasks ORDER BY id")
    .all() as { id: number; created: number; refs: string | null; plan: string | null; refsBig: number; planBig: number }[];
  for (const row of rows) hash.update(`${JSON.stringify([row.id, row.created, row.refs, row.plan, row.refsBig, row.planBig])}\n`);
  const digest = hash.digest("hex");
  memo.set(db, { key, digest });
  return digest;
}
