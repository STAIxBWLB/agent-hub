import { mergeSkills, parseSkills, type SkillObservation } from "./skills-telemetry.ts";
import { readSync } from "node:fs";
import { Database } from "bun:sqlite";
import { isRecord, sha256Hex } from "../primitives.ts";
import type { SpecsFreshnessState } from "./specs.ts";

export interface SpecReadRow { id: string; sha256: string }
export interface SpecTelemetry {
  specsCoveringCount: number;
  specsCovering: string[];
  specsReadCount: number;
  specsRead: SpecReadRow[];
}

/** #2674: one spec's state when a public notice first named it. Log only, never in the ledger. */
export interface SpecFreshnessRow { id: string; state: SpecsFreshnessState }

export const MAX_SPECS = 64;
export const SPEC_FRESHNESS_STATES: ReadonlySet<unknown> = new Set<SpecsFreshnessState>(["fresh", "stale", "unverified", "nonancestor", "unknown"]);
const SPEC_ID_MAX = 160;
const TURN = /^[A-Za-z0-9][A-Za-z0-9.#_:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SHA256 = /^[a-f0-9]{64}$/;

// Markdown permits prose as an id. Never put it in the ledger or log, even when it passes the PII screen.
export function telemetryId(id: string): string {
  return id.length <= SPEC_ID_MAX && ID.test(id) ? id : "sha256:" + sha256Hex(id);
}

function storedId(id: unknown): id is string {
  return typeof id === "string" && id.length <= SPEC_ID_MAX && (ID.test(id) || /^sha256:[a-f0-9]{64}$/.test(id));
}

function snapshot(specsCovering: string[], specsRead: SpecReadRow[]): SpecTelemetry {
  return { specsCoveringCount: specsCovering.length, specsCovering, specsReadCount: specsRead.length, specsRead };
}

// Database rows and public events must agree on both counts and distinct ids. Project only known fields.
export function parseSpecTelemetry(value: unknown): SpecTelemetry | undefined {
  if (!isRecord(value)) return;
  const { specsCovering, specsRead } = value;
  if (!Array.isArray(specsCovering) || specsCovering.length > MAX_SPECS || specsCovering.length !== value.specsCoveringCount
    || !specsCovering.every(storedId) || new Set(specsCovering).size !== specsCovering.length
    || !Array.isArray(specsRead) || specsRead.length > MAX_SPECS || specsRead.length !== value.specsReadCount) return;
  const seen = new Set<string>(), rows: SpecReadRow[] = [];
  for (const row of specsRead) {
    if (!isRecord(row) || !storedId(row.id) || seen.has(row.id) || typeof row.sha256 !== "string" || !SHA256.test(row.sha256)) return;
    seen.add(row.id);
    rows.push({ id: row.id, sha256: row.sha256 });
  }
  return snapshot(specsCovering, rows);
}

/** All rows or none: a list that breaks the contract is dropped whole. The answer is in covering order. */
export function parseSpecFreshness(value: unknown, covering: readonly string[]): SpecFreshnessRow[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SPECS) return;
  const known = new Set(covering), states = new Map<string, SpecsFreshnessState>();
  for (const row of value) {
    if (!isRecord(row) || Object.keys(row).sort().join() !== "id,state" || typeof row.id !== "string" || !known.has(row.id)
      || states.has(row.id) || !SPEC_FRESHNESS_STATES.has(row.state)) return;
    states.set(row.id, row.state as SpecsFreshnessState);
  }
  return covering.flatMap(id => states.has(id) ? [{ id, state: states.get(id)! }] : []);
}

// Retain the latest digest and the most recent distinct ids, in observation order.
export function mergeSpecReads(previous: readonly SpecReadRow[], incoming: readonly SpecReadRow[]): SpecReadRow[] {
  const reads = new Map(previous.map(row => [row.id, row]));
  for (const row of incoming) {
    reads.delete(row.id);
    reads.set(row.id, row);
  }
  return [...reads.values()].slice(-MAX_SPECS);
}

export function mergeSpecIds(previous: readonly string[], incoming: readonly string[]): string[] {
  const ids = new Set(previous);
  for (const id of incoming) {
    ids.delete(id);
    ids.add(id);
  }
  return [...ids].slice(-MAX_SPECS);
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
  return sha256Hex(bytes);
}

export function publicSpecReadRows(value: unknown): SpecReadRow[] {
  if (!Array.isArray(value)) return [];
  const rows: SpecReadRow[] = [];
  for (const row of value) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id.trim() || typeof row.sha256 !== "string" || !SHA256.test(row.sha256)) continue;
    rows.push({ id: telemetryId(row.id), sha256: row.sha256 });
  }
  return mergeSpecReads([], rows);
}

// Neither key is a valid turn. A turn takes its own snapshot of the latest notice at its first read.
const NOTICE = "", SUMMARY = "@";

export class SpecTelemetryStore {
  constructor(private readonly db: Database) {
    this.db.run(`CREATE TABLE IF NOT EXISTS spec_read_ledger (
      task INTEGER NOT NULL, turn TEXT NOT NULL, covering INTEGER NOT NULL DEFAULT 0,
      covering_ids TEXT NOT NULL DEFAULT '[]', reads TEXT NOT NULL DEFAULT '[]', skills TEXT, PRIMARY KEY(task,turn))`);
    const hasSkills = () => !!this.db.query("SELECT 1 FROM pragma_table_info('spec_read_ledger') WHERE name='skills'").get();
    if (!hasSkills()) this.db.transaction(() => {
      if (!hasSkills()) this.db.run("ALTER TABLE spec_read_ledger ADD COLUMN skills TEXT");
    }).immediate();
  }

  skills(task: number, turn?: string): SkillObservation | undefined {
    if (turn !== undefined && !TURN.test(turn)) throw new Error("invalid skill turn");
    const row = this.db.query("SELECT skills FROM spec_read_ledger WHERE task=? AND turn=?").get(taskId(task), turn ?? SUMMARY) as { skills: string | null } | null;
    if (row?.skills == null) return;
    const value = JSON.parse(row.skills);
    const parsed = parseSkills(value, value?.skillsAvailable === undefined);
    if (!parsed) throw new Error("invalid skill observation");
    return parsed;
  }

  recordSkills(task: number, turn: string, input: SkillObservation): void {
    if (!TURN.test(turn)) throw new Error("invalid skill turn");
    const row = parseSkills(input, input.skillsAvailable === undefined);
    if (!row) throw new Error("invalid skill observation");
    this.db.transaction(() => {
      const summary = mergeSkills(this.skills(task), row);
      const save = this.db.query(`INSERT INTO spec_read_ledger(task,turn,skills) VALUES(?,?,?)
        ON CONFLICT(task,turn) DO UPDATE SET skills=excluded.skills`);
      save.run(task, turn, JSON.stringify(row));
      save.run(task, SUMMARY, JSON.stringify(summary));
    })();
  }

  private load(task: number, key: string): SpecTelemetry | undefined {
    const row = this.db.query("SELECT covering,covering_ids,reads FROM spec_read_ledger WHERE task=? AND turn=?").get(task, key) as
      { covering: number; covering_ids: string; reads: string } | null;
    if (!row) return;
    const reads = JSON.parse(row.reads);
    const parsed = parseSpecTelemetry({ specsCoveringCount: row.covering, specsCovering: JSON.parse(row.covering_ids), specsReadCount: reads?.length, specsRead: reads });
    if (!parsed) throw new Error("spec read ledger is invalid");
    return parsed;
  }

  private save(task: number, key: string, row: SpecTelemetry): void {
    this.db.query(`INSERT INTO spec_read_ledger(task,turn,covering,covering_ids,reads) VALUES(?,?,?,?,?)
      ON CONFLICT(task,turn) DO UPDATE SET covering=excluded.covering,covering_ids=excluded.covering_ids,reads=excluded.reads`)
      .run(task, key, row.specsCoveringCount, JSON.stringify(row.specsCovering), JSON.stringify(row.specsRead));
  }

  private record(task: number, key: string, row: SpecTelemetry, batch: SpecReadRow[] = []): SpecTelemetry {
    const prior = this.load(task, SUMMARY);
    this.save(task, key, row);
    // Interleaved turns may still carry an older digest for a spec read by another peer.
    const covering = key === NOTICE ? mergeSpecIds(prior?.specsCovering ?? [], row.specsCovering) : prior?.specsCovering ?? row.specsCovering;
    this.save(task, SUMMARY, snapshot(covering, mergeSpecReads(prior?.specsRead ?? [], batch)));
    return row;
  }

  recordCovering(task: number, input: readonly string[]): SpecTelemetry {
    taskId(task);
    const ids = mergeSpecIds([], input.filter(id => id.trim()).map(telemetryId));
    return this.db.transaction(() => this.record(task, NOTICE, snapshot(ids, [])))();
  }

  recordRead(task: number, turn: string, input: readonly SpecReadRow[]): SpecTelemetry {
    taskId(task);
    if (!TURN.test(turn)) throw new Error("spec read ledger turn is invalid");
    const read = parseSpecTelemetry(snapshot([], mergeSpecReads([], input)));
    if (!read) throw new Error("spec read ledger is invalid");
    return this.db.transaction(() => {
      const prior = this.load(task, turn);
      // Skill exposure may have created this row before the first hub_specs call.
      const ids = prior?.specsRead.length ? prior.specsCovering : this.load(task, NOTICE)?.specsCovering ?? [];
      return this.record(task, turn, snapshot(ids, mergeSpecReads(prior?.specsRead ?? [], read.specsRead)), read.specsRead);
    })();
  }

  coveringCount(task: number): number {
    const row = this.db.query("SELECT covering FROM spec_read_ledger WHERE task=? AND turn=?").get(taskId(task), NOTICE) as { covering: number } | null;
    if (!row) return 0;
    if (!Number.isSafeInteger(row.covering) || row.covering < 0 || row.covering > MAX_SPECS) throw new Error("spec read ledger is invalid");
    return row.covering;
  }

  get(task: number, turn?: string): SpecTelemetry {
    if (turn !== undefined && !TURN.test(turn)) throw new Error("spec read ledger turn is invalid");
    return this.load(taskId(task), turn ?? SUMMARY) ?? snapshot([], []);
  }
}
