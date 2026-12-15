import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { Database } from "bun:sqlite";

export interface SpecReadRow { id: string; sha256: string }
export interface SpecTelemetry {
  specsCoveringCount: number;
  specsCovering: string[];
  specsReadCount: number;
  specsRead: SpecReadRow[];
}

export const MAX_SPECS = 64;
export const SPEC_ID_MAX = 160;
const TURN = /^[A-Za-z0-9][A-Za-z0-9.#_:-]{0,127}$/;

function identifiers(value: readonly string[]): string[] {
  return [...new Set(value.filter(id => typeof id === "string" && id.trim() && id.length <= SPEC_ID_MAX))].slice(0, MAX_SPECS);
}

function rows(value: unknown): SpecReadRow[] {
  if (!Array.isArray(value)) throw new Error("spec read ledger is invalid");
  const byId = new Map<string, SpecReadRow>();
  for (const raw of value.slice(0, MAX_SPECS)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("spec read ledger is invalid");
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== "string" || !row.id.trim() || row.id.length > SPEC_ID_MAX || typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error("spec read ledger is invalid");
    byId.set(row.id, { id: row.id, sha256: row.sha256 });
  }
  return [...byId.values()].slice(0, MAX_SPECS);
}

function taskId(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("spec read ledger task is invalid");
  return value;
}

export function openSpecSha256(fd: number, size: number, maxBytes: number): string | undefined {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) return undefined;
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (!count) return undefined;
    offset += count;
  }
  return createHash("sha256").update(bytes).digest("hex");
}

export function publicSpecReadRows(value: unknown): SpecReadRow[] {
  if (!Array.isArray(value)) return [];
  try { return rows(value.slice(0, MAX_SPECS)); } catch { return []; }
}

export class SpecTelemetryStore {
  constructor(private readonly db: Database) {
    this.db.run(`CREATE TABLE IF NOT EXISTS spec_read_ledger (
      task INTEGER NOT NULL, turn TEXT NOT NULL, covering INTEGER NOT NULL DEFAULT 0,
      covering_ids TEXT NOT NULL DEFAULT '[]', reads TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(task,turn))`);
  }

  recordCovering(task: number, input: readonly string[]): void {
    taskId(task);
    const ids = identifiers(input);
    this.db.query(`INSERT INTO spec_read_ledger(task,turn,covering,covering_ids,reads) VALUES(?,'',?,?,'[]')
      ON CONFLICT(task,turn) DO UPDATE SET covering=excluded.covering,covering_ids=excluded.covering_ids`).run(task, ids.length, JSON.stringify(ids));
  }

  recordRead(task: number, turn: string, input: readonly SpecReadRow[]): SpecTelemetry {
    taskId(task);
    if (!TURN.test(turn)) throw new Error("spec read ledger turn is invalid");
    const read = rows([...input]);
    const write = this.db.transaction(() => {
      const current = this.db.query("SELECT reads FROM spec_read_ledger WHERE task=? AND turn=?").get(task, turn) as { reads: string } | null;
      const merged = current ? rows([...rows(JSON.parse(current.reads)), ...read].slice(-MAX_SPECS)) : read;
      const covering = this.covering(task);
      this.db.query(`INSERT INTO spec_read_ledger(task,turn,covering,covering_ids,reads) VALUES(?,?,?,?,?)
        ON CONFLICT(task,turn) DO UPDATE SET covering=excluded.covering,covering_ids=excluded.covering_ids,reads=excluded.reads`)
        .run(task, turn, covering.count, JSON.stringify(covering.ids), JSON.stringify(merged));
    });
    write();
    return this.get(task, turn);
  }

  private covering(task: number): { count: number; ids: string[] } {
    const row = this.db.query("SELECT covering,covering_ids FROM spec_read_ledger WHERE task=? AND turn=''").get(task) as { covering: number; covering_ids: string } | null;
    if (!row) return { count: 0, ids: [] };
    const ids = identifiers(JSON.parse(row.covering_ids));
    return { count: row.covering, ids };
  }

  private parse(row: { reads: string } | null, covering: { count: number; ids: string[] }): SpecTelemetry {
    const read = row ? rows(JSON.parse(row.reads)) : [];
    return { specsCoveringCount: covering.count, specsCovering: covering.ids, specsReadCount: read.length, specsRead: read };
  }

  get(task: number, turn?: string): SpecTelemetry {
    taskId(task);
    const covering = this.covering(task);
    if (turn !== undefined) {
      if (!TURN.test(turn)) throw new Error("spec read ledger turn is invalid");
      return this.parse(this.db.query("SELECT covering,reads FROM spec_read_ledger WHERE task=? AND turn=?").get(task, turn) as { covering: number; reads: string } | null, covering);
    }
    const stored = this.db.query("SELECT reads FROM spec_read_ledger WHERE task=? AND turn<>'' ORDER BY turn").all(task) as { reads: string }[];
    const byId = new Map<string, SpecReadRow>();
    for (const row of stored) {
      for (const read of rows(JSON.parse(row.reads))) {
        byId.set(read.id, read);
        if (byId.size === MAX_SPECS) break;
      }
      if (byId.size === MAX_SPECS) break;
    }
    const read = [...byId.values()];
    return { specsCoveringCount: covering.count, specsCovering: covering.ids, specsReadCount: read.length, specsRead: read };
  }
}
