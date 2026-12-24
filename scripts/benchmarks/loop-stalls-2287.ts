#!/usr/bin/env bun
// #2287. Loop-stall attribution. Run on macOS under admission: dot admit --project . -- bun scripts/benchmarks/loop-stalls-2287.ts ...
// This file holds the pure coverage checker and the sanitizer (unit tested). The isolated replay lives in loop-stalls-2287-replay.ts.
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { readFileSync } from "node:fs";

export const REPORT_SCHEMA = "agent-hub.loop-stalls-2287/v1";
export const MIN_COVERAGE = 0.9;
/** A section of main-thread work is a gap only above this length (the plan's 100 ms). */
export const GAP_MS = 100;
export const STALL_FLOOR_MS = 250;
export const AC1_STALL_MS = 10_000;

/** One synchronous interval on the single monotonic clock, before any rounding. `depth` is the nesting level (deeper = more specific). */
export interface Interval { name: string; start: number; end: number; async?: boolean; open?: boolean; depth?: number }
/** One logged stall: the probe's expected and actual tick on the same clock, and the span names the log line carried. */
export interface StallEvent { id: string; expected: number; actual: number; names: string[]; intervals: Interval[]; truncated?: boolean }
export interface SiteShare { name: string; ms: number; share: number }
export interface EventCoverage { id: string; delayMs: number; coveredMs: number; coverage: number; sites: SiteShare[]; residualMs: number; ambiguousMs: number; reason?: string }

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Eligible = synchronous, closed, named in the event, with sane bounds. Open async waits and unnamed intervals never count. */
function eligible(event: StallEvent): Interval[] {
  const names = new Set(event.names);
  return event.intervals.filter(row => row.async !== true && row.open !== true && names.has(row.name) && finite(row.start) && finite(row.end) && row.end > row.start);
}

/**
 * Coverage of one stall: the union of eligible intervals clipped to [expected, actual), over the delay.
 * Nested time is assigned once to the deepest interval; equal-depth overlap of different names stays ambiguous (counted as covered, never attributed).
 */
export function eventCoverage(event: StallEvent): EventCoverage {
  const delay = event.actual - event.expected;
  if (!finite(event.expected) || !finite(event.actual) || delay <= 0) {
    return { id: event.id, delayMs: 0, coveredMs: 0, coverage: 0, sites: [], residualMs: 0, ambiguousMs: 0, reason: "clock mismatch" };
  }
  const clipped = eligible(event).map(row => ({ ...row, start: Math.max(row.start, event.expected), end: Math.min(row.end, event.actual), depth: row.depth ?? 0 })).filter(row => row.end > row.start);
  const points = [...new Set([event.expected, event.actual, ...clipped.flatMap(row => [row.start, row.end])])].sort((a, b) => a - b);
  const totals = new Map<string, number>();
  let covered = 0, ambiguous = 0;
  for (let index = 0; index + 1 < points.length; index++) {
    const from = points[index]!, to = points[index + 1]!, width = to - from;
    const live = clipped.filter(row => row.start <= from && row.end >= to);
    if (!live.length) continue;
    covered += width;
    const top = Math.max(...live.map(row => row.depth));
    const winners = [...new Set(live.filter(row => row.depth === top).map(row => row.name))];
    if (winners.length === 1) totals.set(winners[0]!, (totals.get(winners[0]!) ?? 0) + width);
    else ambiguous += width;
  }
  const sites = [...totals].map(([name, ms]) => ({ name, ms: round(ms), share: round(ms / delay, 4) })).sort((a, b) => b.ms - a.ms);
  return { id: event.id, delayMs: round(delay), coveredMs: round(covered), coverage: round(covered / delay, 4), sites, residualMs: round(delay - covered), ambiguousMs: round(ambiguous) };
}

export interface CoverageReport {
  schema: string;
  case: string;
  /** Stalls the probe saw, kept whole so a check can recompute coverage without trusting stored numbers. */
  events: StallEvent[];
  /** Loop-delay samples the daemon counted but could not log (rate limit, size) or that the harness lost. */
  lostEvents: number;
  clockMismatch?: boolean;
  startedStalls?: number;
}
export type CheckStatus = "pass" | "fail" | "incomplete";
export interface CheckResult { status: CheckStatus; minimum: number | null; mean: number | null; distribution: { p50: number; p90: number; min: number } | null; failing: EventCoverage[]; reasons: string[]; events: EventCoverage[] }

/** Every logged stall must reach 90%. A mean never rescues one event; an empty or lossy run is incomplete, never a pass. */
export function checkReport(report: unknown): CheckResult {
  const reasons: string[] = [];
  const empty = (status: CheckStatus): CheckResult => ({ status, minimum: null, mean: null, distribution: null, failing: [], reasons, events: [] });
  if (!report || typeof report !== "object") { reasons.push("not a report"); return empty("incomplete"); }
  const value = report as Partial<CoverageReport>;
  if (value.schema !== REPORT_SCHEMA) { reasons.push("unknown schema"); return empty("incomplete"); }
  if (!Array.isArray(value.events)) { reasons.push("no events array"); return empty("incomplete"); }
  const events = value.events.filter((row): row is StallEvent => !!row && typeof row === "object" && Array.isArray(row.names) && Array.isArray(row.intervals));
  if (events.length !== value.events.length) reasons.push("malformed event rows");
  const qualifying = events.filter(row => finite(row.expected) && finite(row.actual) && row.actual - row.expected >= STALL_FLOOR_MS);
  if (!qualifying.length) { reasons.push("no qualifying observations"); return empty("incomplete"); }
  if (value.lostEvents !== 0) reasons.push(typeof value.lostEvents === "number" ? `${value.lostEvents} lost or unlogged stalls` : "lost event count missing");
  if (value.clockMismatch) reasons.push("clock mismatch");
  const rows = qualifying.map(eventCoverage);
  const truncated = qualifying.filter(row => row.truncated).map(row => row.id);
  if (truncated.length) reasons.push(`${truncated.length} truncated event(s)`);
  const mismatched = rows.filter(row => row.reason);
  if (mismatched.length) reasons.push(`${mismatched.length} clock-mismatched event(s)`);
  const coverages = rows.map(row => row.coverage).sort((a, b) => a - b);
  const failing = rows.filter(row => row.coverage < MIN_COVERAGE);
  const at = (p: number) => coverages[Math.min(coverages.length - 1, Math.max(0, Math.ceil(coverages.length * p) - 1))]!;
  const result: CheckResult = { status: "pass", minimum: coverages[0]!, mean: round(coverages.reduce((a, b) => a + b, 0) / coverages.length, 4), distribution: { min: coverages[0]!, p50: at(0.5), p90: at(0.9) }, failing, reasons, events: rows };
  if (failing.length) result.status = "fail";
  else if (reasons.length) result.status = "incomplete";
  return result;
}

/** A stall counts for AC1 only at the floor of 10 s. */
export const countsForAc1 = (event: Pick<StallEvent, "expected" | "actual">): boolean => event.actual - event.expected >= AC1_STALL_MS;

/** Aggregates only: reject a string that carries a host, account, absolute home path or scratch path. Returns the offending kinds. */
export function privacyFindings(text: string, extra: readonly string[] = []): string[] {
  const found: string[] = [];
  const probes: [string, string | undefined][] = [["home", homedir()], ["tmp", tmpdir()], ["host", safe(() => hostname())], ["user", safe(() => userInfo().username)]];
  for (const [kind, needle] of probes) if (needle && needle.length > 2 && text.includes(needle)) found.push(kind);
  for (const needle of extra) if (needle && text.includes(needle)) found.push("extra");
  if (/\/(?:Users|home)\/[^/\s"']+/.test(text)) found.push("absolute-home-path");
  if (/\/(?:private\/)?var\/folders\//.test(text)) found.push("scratch-path");
  return [...new Set(found)];
}
function safe<T>(fn: () => T): T | undefined { try { return fn(); } catch { return undefined; } }

export function round(value: number, digits = 2): number { const f = 10 ** digits; return Math.round(value * f) / f; }

function main(argv: string[]): number {
  const flag = argv.indexOf("--check");
  if (flag >= 0) {
    const file = argv[flag + 1];
    if (!file) { process.stderr.write("usage: --check FILE\n"); return 2; }
    let report: unknown;
    try { report = JSON.parse(readFileSync(file, "utf8")); } catch { process.stderr.write("unreadable report\n"); return 2; }
    const result = checkReport(report);
    const { events: _events, ...summary } = result;
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return result.status === "pass" ? 0 : result.status === "fail" ? 1 : 3;
  }
  process.stderr.write("usage: --check FILE | --baseline | --case A|B (replay: see loop-stalls-2287-replay.ts)\n");
  return 2;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
