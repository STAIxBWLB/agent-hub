/**
 * #2373 T1: paired layout measurement for `rollup_seen`. Compares the current rowid table (`key TEXT PRIMARY KEY`, so a table b-tree plus a
 * unique autoindex) with `WITHOUT ROWID` on the same synthetic keys. Reports dbstat pages including indexes, file size, the ingest and lookup
 * cost of the exact statements `UsageRollup.foldUsage` runs, and the cost and temporary space of an in-place SQL copy.
 *
 * Usage: bun scripts/benchmarks/rollup-seen-layout.ts [keys=148000] [--json]
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const count = Number(process.argv.slice(2).find(arg => /^\d+$/.test(arg)) ?? 148_000);
const json = process.argv.includes("--json");
if (!Number.isSafeInteger(count) || count < 1) { console.error("usage: bun scripts/benchmarks/rollup-seen-layout.ts [keys=148000] [--json]"); process.exit(2); }

const PEERS = ["claude", "codex", "kimi", "qwen", "jcode", "pi", "local"];
const SOURCES = ["claude_transcript", "codex_rollout", "gateway", "kimi_wire", "jcode_acp"];
const uuid = (n: number): string => {
  const hex = (Math.imul(n, 2654435761) >>> 0).toString(16).padStart(8, "0") + (Math.imul(n + 7, 40503) >>> 0).toString(16).padStart(8, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(12, 15)}-a${hex.slice(13, 16)}-${(n >>> 0).toString(16).padStart(12, "0")}`;
};
/** The exact key `foldUsage` builds: peer, source and id joined by NUL. */
const keyOf = (n: number): string => `${PEERS[n % PEERS.length]}\0${SOURCES[n % SOURCES.length]}\0${uuid(n)}`;

const dir = mkdtempSync(join(tmpdir(), "rollup-seen-"));
const ms = (from: number) => Math.round((performance.now() - from) * 100) / 100;
const MiB = (bytes: number) => Math.round(bytes / 1048.576) / 1000;

type Layout = "rowid" | "without_rowid";
const DDL: Record<Layout, string> = {
  rowid: "CREATE TABLE rollup_seen (key TEXT PRIMARY KEY)",
  without_rowid: "CREATE TABLE rollup_seen (key TEXT PRIMARY KEY) WITHOUT ROWID",
};

function pages(db: Database): { bytes: number; pages: number; byObject: Record<string, number> } {
  const rows = db.query("SELECT name, SUM(pgsize) AS bytes, COUNT(*) AS pages FROM dbstat GROUP BY name").all() as { name: string; bytes: number; pages: number }[];
  const byObject: Record<string, number> = {};
  for (const row of rows) byObject[row.name] = row.bytes;
  return { bytes: rows.filter(row => /rollup_seen/.test(row.name) || row.name.startsWith("sqlite_autoindex_rollup_seen")).reduce((sum, row) => sum + row.bytes, 0),
    pages: rows.filter(row => /rollup_seen/.test(row.name) || row.name.startsWith("sqlite_autoindex_rollup_seen")).reduce((sum, row) => sum + row.pages, 0), byObject };
}

function ingest(layout: Layout): { path: string; db: Database; ingestMs: number; lookupHitMs: number; lookupMissMs: number } {
  const path = join(dir, `${layout}.db`);
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run(DDL[layout]);
  const probe = db.prepare("SELECT 1 FROM rollup_seen WHERE key = ?");
  const insert = db.prepare("INSERT INTO rollup_seen (key) VALUES (?)");
  const start = performance.now();
  // foldUsage inserts one key at a time: a SELECT then an INSERT inside the pass transaction. Batches of 1,000 approximate a pass.
  for (let from = 0; from < count; from += 1000) {
    db.transaction(() => { for (let n = from; n < Math.min(count, from + 1000); n++) { const key = keyOf(n); if (!probe.get(key)) insert.run(key); } })();
  }
  const ingestMs = ms(start);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const hitStart = performance.now();
  for (let n = 0; n < count; n += 7) probe.get(keyOf(n));
  const lookupHitMs = ms(hitStart);
  const missStart = performance.now();
  for (let n = 0; n < count; n += 7) probe.get(keyOf(n + count));
  const lookupMissMs = ms(missStart);
  return { path, db, ingestMs, lookupHitMs, lookupMissMs };
}

const result: Record<string, unknown> = { keys: count, sqlite: (new Database(":memory:").query("select sqlite_version() as v").get() as { v: string }).v };
const measured = {} as Record<Layout, ReturnType<typeof ingest>>;
for (const layout of ["rowid", "without_rowid"] as Layout[]) {
  const run = ingest(layout);
  measured[layout] = run;
  const stat = pages(run.db);
  result[layout] = { pages: stat.pages, tableAndIndexMiB: MiB(stat.bytes), objects: stat.byObject, fileMiB: MiB(statSync(run.path).size),
    ingestMs: run.ingestMs, lookupHitMs: run.lookupHitMs, lookupMissMs: run.lookupMissMs, rowsLookedUp: Math.ceil(count / 7) };
}

// In-place migration through SQL, as a guarded migration would run it: copy into a new WITHOUT ROWID table in key order, verify, swap.
{
  const path = join(dir, "migrate.db");
  const { copyFileSync } = await import("node:fs");
  copyFileSync(measured.rowid.path, path);
  const db = new Database(path);
  db.run("PRAGMA journal_mode = WAL");
  const before = statSync(path).size;
  const start = performance.now();
  let walPeak = 0;
  db.transaction(() => {
    db.run("CREATE TABLE rollup_seen_new (key TEXT PRIMARY KEY) WITHOUT ROWID");
    db.run("INSERT INTO rollup_seen_new (key) SELECT key FROM rollup_seen ORDER BY key");
    const a = db.query("SELECT COUNT(*) AS n FROM rollup_seen").get() as { n: number }, b = db.query("SELECT COUNT(*) AS n FROM rollup_seen_new").get() as { n: number };
    const diff = db.query("SELECT COUNT(*) AS n FROM rollup_seen o LEFT JOIN rollup_seen_new n ON n.key = o.key WHERE n.key IS NULL").get() as { n: number };
    if (a.n !== b.n || diff.n !== 0) throw new Error(`migration copy mismatch ${a.n} ${b.n} ${diff.n}`);
    db.run("DROP TABLE rollup_seen");
    db.run("ALTER TABLE rollup_seen_new RENAME TO rollup_seen");
    try { walPeak = statSync(`${path}-wal`).size; } catch {}
  })();
  const migrateMs = ms(start);
  const walAfter = (() => { try { return statSync(`${path}-wal`).size; } catch { return 0; } })();
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const afterFile = statSync(path).size;
  const freelist = (db.query("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
  const pageSize = (db.query("PRAGMA page_size").get() as { page_size: number }).page_size;
  const layout = (db.query("SELECT sql FROM sqlite_master WHERE name = 'rollup_seen'").get() as { sql: string }).sql;
  const live = pages(db);
  result.migration = { migrateMs, walBytesDuringCopy: Math.max(walPeak, walAfter), walMiBDuringCopy: MiB(Math.max(walPeak, walAfter)), fileMiBBefore: MiB(before), fileMiBAfter: MiB(afterFile),
    reusableFreelistMiB: MiB(freelist * pageSize), liveTableMiB: MiB(live.bytes), layoutSql: layout };
  db.close();
}

// Reader compatibility: the same statements foldUsage runs must work on the converted table, including NUL-suffix inequality.
{
  const db = new Database(join(dir, "without_rowid.db"));
  const base = keyOf(1);
  db.run("INSERT INTO rollup_seen (key) VALUES (?)", [`${base}\0`]);
  const exact = db.query("SELECT COUNT(*) AS n FROM rollup_seen WHERE key = ?").get(base) as { n: number };
  const suffixed = db.query("SELECT COUNT(*) AS n FROM rollup_seen WHERE key = ?").get(`${base}\0`) as { n: number };
  const dup = (() => { try { db.run("INSERT INTO rollup_seen (key) VALUES (?)", [base]); return "inserted"; } catch (error) { return String((error as Error).message).slice(0, 60); } })();
  const ordinary = new Database(join(dir, "without_rowid.db"), { readonly: true }).query("SELECT key FROM rollup_seen LIMIT 1").get() !== null;
  result.compatibility = { exactKeyFound: exact.n === 1, nulSuffixDistinct: suffixed.n === 1 && exact.n === 1, duplicateInsert: dup, plainSelectOnConvertedTable: ordinary,
    withoutRowidMinSqlite: "3.8.2 (2013)", note: "a reader or writer using only SELECT/INSERT by key is unaffected by the layout" };
}

const a = result.rowid as { tableAndIndexMiB: number; ingestMs: number; lookupHitMs: number }, b = result.without_rowid as { tableAndIndexMiB: number; ingestMs: number; lookupHitMs: number };
result.netReduction = { MiB: Math.round((a.tableAndIndexMiB - b.tableAndIndexMiB) * 1000) / 1000, percent: Math.round((1 - b.tableAndIndexMiB / a.tableAndIndexMiB) * 1000) / 10 };
for (const run of Object.values(measured)) run.db.close();
rmSync(dir, { recursive: true, force: true });
console.log(json ? JSON.stringify(result) : JSON.stringify(result, null, 2));
