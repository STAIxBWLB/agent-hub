import { Database } from "bun:sqlite";
import { join } from "node:path";
import { HUB_DB_BUSY_TIMEOUT_MS } from "./db-timeout.ts";
import { parseEventLine, scanEventLines, type StampedEvent } from "./events.ts";
import { segmentsOf, streamEnd } from "./log-rotation.ts";
import type { PersonStepInput, StepTask } from "./person-steps.ts";

// A single read snapshot per command. Never open the writable Board or project a current
// receipt onto an earlier decision. Old open holds may precede the entire reporting interval.
// Stream at most 512 MiB of retained segments. The frozen 30-day window has 408,844 rows (about 67 MiB).
const MAX_SCAN = 536_870_912, MAX_EVENT_BYTES = 134_217_728, MAX_EVENT_ROWS = 500_000;
const MAX_TASKS = 4096, MAX_HISTORY = 1_048_576, MAX_BYTES = 67_108_864, MAX_EVENTS = 250_000;

function histories(file: string, until: number, unknown: string[]) {
  const db = new Database(file, { readonly: true });
  try {
    db.run(`PRAGMA busy_timeout = ${HUB_DB_BUSY_TIMEOUT_MS}`);
    db.run("BEGIN");
    const tasks: StepTask[] = [], releases: StepTask["history"] = [];
    let bytes = 0, entries = 0, scanned = 0;
    const rows = db.query(`SELECT id, created,
      CASE WHEN length(CAST(signals AS BLOB)) <= 65536 THEN signals END AS signals,
      CASE WHEN length(CAST(history AS BLOB)) <= ? THEN history END AS history
      FROM tasks WHERE created <= ? ORDER BY id LIMIT ?`);
    for (const row of rows.iterate(MAX_HISTORY, until, MAX_TASKS + 1) as Iterable<{ id: number; created: number; signals: string; history: string }>) {
      if (++scanned > MAX_TASKS || !Number.isSafeInteger(row.id) || row.id < 1 || !Number.isSafeInteger(row.created)) throw new Error();
      if (typeof row.signals !== "string" || (bytes += Buffer.byteLength(row.signals)) > MAX_BYTES) throw new Error();
      const signals: unknown = JSON.parse(row.signals);
      if (!Array.isArray(signals) || !signals.every(s => typeof s === "string")) throw new Error();
      if (signals.includes("pii") || signals.includes("pii_path")) { unknown.push("private rows excluded"); continue; }
      if (typeof row.history !== "string" || (bytes += Buffer.byteLength(row.history)) > MAX_BYTES) throw new Error();
      const history: StepTask["history"] = JSON.parse(row.history);
      if (!Array.isArray(history) || (entries += history.length) > MAX_EVENTS) throw new Error();
      for (const h of history) {
        if (!h || !Number.isSafeInteger(h.at) || typeof h.event !== "string" || typeof h.by !== "string") throw new Error();
      }
      tasks.push({ id: row.id, created: row.created, history, incomplete: !["proposed", "backlogged"].includes(history[0]?.event ?? "") });
    }
    try {
      const trains = db.query("SELECT id, CASE WHEN length(CAST(train AS BLOB)) <= ? THEN train END AS train FROM releases WHERE train IS NOT NULL LIMIT 513");
      let n = 0;
      for (const row of trains.iterate(MAX_HISTORY) as Iterable<{ id: number; train: string }>) {
        if (++n > 512 || typeof row.train !== "string" || (bytes += Buffer.byteLength(row.train)) > MAX_BYTES) throw new Error();
        const history = JSON.parse(row.train)?.history;
        if (!Array.isArray(history) || (entries += history.length) > MAX_EVENTS) throw new Error();
        for (const h of history) {
          if (!h || !Number.isSafeInteger(h.at) || typeof h.by !== "string") throw new Error();
          if (h.event === "configured" || h.event === "cut") releases.push({
            at: h.at, by: h.by, event: "release " + h.event, release: row.id, personStep: h.personStep,
          });
        }
      }
    } catch { releases.length = 0; unknown.push("release history unavailable"); }
    return { tasks, releases };
  } finally { db.close(); }
}

function periodEvents(file: string, from: number, to: number) {
  const segments = segmentsOf(file), end = streamEnd(segments);
  const start = segments[0]?.start;
  if (start === undefined || !segments.at(-1)?.live || !Number.isSafeInteger(end) || end - start > MAX_SCAN) throw new Error();
  let offset = start;
  for (const s of segments) {
    if (s.start !== offset) throw new Error();
    offset += s.size;
  }
  const events: StampedEvent[] = [];
  let bytes = 0, coverage = false;
  let covered = start === 0;
  let firstRow = true;
  const stopped = scanEventLines(file, start, line => {
    const row = parseEventLine(line);
    if (!row || row.v !== 1 || typeof row.type !== "string" || !Number.isFinite(Date.parse(row.at))) throw new Error();
    const at = Date.parse(row.type === "usage" && row.measuredAt ? row.measuredAt : row.at);
    // A pruned prefix is harmless only when a retained observation covers the requested start.
    if (!covered) {
      if (Date.parse(row.at) > from) throw new Error();
      covered = true;
    }
    if (row.type === "hub_start") {
      // A complete stream may start with the first capable launch inside the requested window.
      if (at <= from || firstRow && start === 0 && at <= to) coverage = row.personOperations === true;
      else if (at <= to && !row.personOperations) coverage = false;
    }
    if (at >= from && at <= to) {
      if (events.length >= MAX_EVENT_ROWS || (bytes += Buffer.byteLength(line)) > MAX_EVENT_BYTES) throw new Error();
      events.push(row);
    }
    firstRow = false;
  }, end);
  const after = segmentsOf(file);
  if (!covered || stopped !== end || after.length !== segments.length || after.some((s,i) => s.start !== segments[i]!.start || s.path !== segments[i]!.path || s.size < segments[i]!.size)) throw new Error();
  return { events, operationCoverage: coverage };
}

export function readPersonSteps(stateDir: string, from: number, to: number): PersonStepInput {
  const unknown: string[] = [];
  const input: PersonStepInput = { from, to, unknown };
  try { Object.assign(input, histories(join(stateDir, "hub.db"), to, unknown)); }
  catch { unknown.push("board missing, unreadable or over limit"); }
  try { Object.assign(input, periodEvents(join(stateDir, "events.jsonl"), from, to)); }
  catch { unknown.push("events missing, incomplete or over limit"); }
  return input;
}
