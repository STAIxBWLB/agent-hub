#!/usr/bin/env bun
// #2287. Loop-stall attribution. Run on macOS under admission: dot admit --project . -- bun scripts/benchmarks/loop-stalls-2287.ts ...
// The pure coverage checker and sanitizer (unit tested) come first. The isolated replay (parent driver and `--child` daemon) follows them.
import { captureLabels, captureProbe } from "./loop-stalls-capture.ts";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { readFileSync } from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, openSync, closeSync, ftruncateSync, statSync } from "node:fs";
import { trackGroup, stopOwnedProcess } from "../../src/hub/child-process.ts";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";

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
export interface EventCoverage { id: string; delayMs: number; coveredMs: number; coverage: number; /** The unrounded covered/delay ratio. The verdict reads this, never the rounded display value. */ exact: number; sites: SiteShare[]; residualMs: number; ambiguousMs: number; reason?: string }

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
    return { id: event.id, delayMs: 0, coveredMs: 0, coverage: 0, exact: 0, sites: [], residualMs: 0, ambiguousMs: 0, reason: "clock mismatch" };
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
  return { id: event.id, delayMs: round(delay), coveredMs: round(covered), coverage: round(covered / delay, 4), exact: covered / delay, sites, residualMs: round(delay - covered), ambiguousMs: round(ambiguous) };
}

export interface CoverageReport {
  schema: string;
  case: string;
  /** Stalls the probe saw, kept whole so a check can recompute coverage without trusting stored numbers. */
  events: StallEvent[];
  /** Loop-delay samples the daemon counted but could not log (rate limit, size) or that the harness lost. */
  lostEvents: number;
  clockMismatch?: boolean;
  /** Stalls seen before the first window opened. The daemon's span telemetry did not exist yet, so they are reported but not scored for coverage. */
  startedStalls?: number;
  /** Set by the driver when a cell failed, timed out or the matrix stopped early. A report with this set never passes. */
  incomplete?: string;
  cells?: { label?: string; ok?: boolean; reason?: string }[];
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
  const events = value.events.filter((row): row is StallEvent => !!row && typeof row === "object" && typeof row.id === "string" && Array.isArray(row.names)
    && row.names.every(name => typeof name === "string") && finite(row.expected) && finite(row.actual) && row.actual > row.expected
    && Array.isArray(row.intervals) && row.intervals.every(iv => iv && typeof iv.name === "string" && finite(iv.start) && finite(iv.end)
      && iv.end >= iv.start && (iv.depth === undefined || finite(iv.depth))));
  if (events.length !== value.events.length) reasons.push("malformed event rows");
  const qualifying = events.filter(row => finite(row.expected) && finite(row.actual) && row.actual - row.expected >= STALL_FLOOR_MS);
  if (!qualifying.length) { reasons.push("no qualifying observations"); return empty("incomplete"); }
  if (value.lostEvents !== 0) reasons.push(typeof value.lostEvents === "number" ? `${value.lostEvents} lost or unlogged stalls` : "lost event count missing");
  if (value.clockMismatch) reasons.push("clock mismatch");
  if (value.incomplete) reasons.push(`run incomplete: ${value.incomplete}`);
  if (value.cells !== undefined && (!Array.isArray(value.cells) || !value.cells.length)) reasons.push("missing cells");
  const failedCells = Array.isArray(value.cells) ? value.cells.filter(cell => !cell || cell.ok !== true) : [];
  if (failedCells.length) reasons.push(`${failedCells.length} cell(s) did not finish ok`);
  const rows = qualifying.map(eventCoverage);
  const truncated = qualifying.filter(row => row.truncated).map(row => row.id);
  if (truncated.length) reasons.push(`${truncated.length} truncated event(s)`);
  const mismatched = rows.filter(row => row.reason);
  if (mismatched.length) reasons.push(`${mismatched.length} clock-mismatched event(s)`);
  const coverages = rows.map(row => row.exact).sort((a, b) => a - b);
  const failing = rows.filter(row => row.exact < MIN_COVERAGE);
  const at = (p: number) => coverages[Math.min(coverages.length - 1, Math.max(0, Math.ceil(coverages.length * p) - 1))]!;
  const result: CheckResult = { status: "pass", minimum: round(coverages[0]!, 4), mean: round(coverages.reduce((a, b) => a + b, 0) / coverages.length, 4), distribution: { min: round(coverages[0]!, 4), p50: round(at(0.5), 4), p90: round(at(0.9), 4) }, failing, reasons, events: rows };
  if (failing.length) result.status = "fail";
  else if (reasons.length) result.status = "incomplete";
  return result;
}

/** A stall counts for AC1 only at the floor of 10 s. */
export const countsForAc1 = (event: Pick<StallEvent, "expected" | "actual">): boolean => event.actual - event.expected >= AC1_STALL_MS;

/** Stalls the daemon's own telemetry did not log, or spans it dropped: both leave a stall the checker cannot attribute. Counts only stalls at or above the floor, which equals the daemon's own loop-delay threshold. */
export function lostStallCount(probeStalls: number, status: Record<string, number>): number {
  const n = (key: string) => Number.isFinite(status[key]) ? Math.max(0, status[key]!) : 0;
  const unlogged = Math.abs(probeStalls - n("blockedLoopSamples"));
  return unlogged + n("droppedSpans") + n("droppedRecent") + n("droppedActive") + n("droppedLogs") + n("droppedMetadata") + n("clockFailures");
}

/** A control reply the harness cannot treat as a success. `allowMiss` is the deliberate lookup of an id that does not exist: only the exact negative reply is expected. */
export function replyProblem(reply: unknown, allowMiss = false, statusInstance?: string): string | undefined {
  if (!reply || typeof reply !== "object") return "no reply";
  const row = reply as { ok?: unknown; error?: unknown };
  if (typeof row.error === "string" && /not open|timeout|closed|cancel/i.test(row.error)) return "transport";
  if (statusInstance) {
    const status = (row as { status?: { instanceId?: string } }).status;
    return row.ok !== false && status?.instanceId === statusInstance ? undefined : "wrong status";
  }
  if (allowMiss) return row.ok === false && row.error === "delivery not found" ? undefined : "unexpected miss reply";
  return row.ok === true ? undefined : "refused";
}

/** One window's record from the probe rows. Rows are matched by their window label. */
export function windowRecord(name: string, rows: { id: string; expected: number; actual: number }[], fromMs: number, toMs: number, ticks: number): { ms: number; stalls: number; maxStallMs: number; ticks: number } {
  const own = rows.filter(row => row.id.startsWith(`${name}#`) || (name === "startup" && row.id.startsWith("prestart#")));
  return { ms: round(toMs - fromMs), stalls: own.length, maxStallMs: round(Math.max(0, ...own.map(row => row.actual - row.expected))), ticks };
}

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

// ---------------------------------------------------------------------------------------------------------------------
// Isolated replay. Synthetic data only. Never attaches to a running hub, a registered project, a provider or a real peer.
// ---------------------------------------------------------------------------------------------------------------------
const SCRIPT = import.meta.path;
const REPO = resolve(import.meta.dir, "../..");
export const BASELINE_SCHEMA = "agent-hub.loop-stalls-2287.baseline/v1";
const SEED = 2287;
const CELL_MAX_MS = 10 * 60_000;
const TOTAL_MAX_MS = 2 * 60 * 60_000;

export interface Cell {
  case: "A" | "B";
  label: string;
  /** large = the issue's retained history; small = the same live queue with a short history. */
  size: "large" | "small";
  snapshots: boolean;
  /** Populate the ignored build tree (case B). */
  target: boolean;
  /** Install the JS-level fs call counter in the child. The unprofiled twin leaves it out. */
  counted: boolean;
  /** Finish synthetic turns with a large final answer inside the active window. */
  turnEnd: boolean;
  /** Open the daemon's native memory over a seeded synthetic store in the isolated memory home (the AC1 memory-enabled cell). */
  memory: boolean;
  capture?: typeof captureLabels[number];
  idleMs: number;
  activeMs: number;
}

export function cellMatrix(which: "A" | "B" | "all", windowMs: number): Cell[] {
  const base = { idleMs: windowMs, activeMs: windowMs };
  const cells: Cell[] = [];
  if (which !== "B") {
    for (const size of ["large", "small"] as const) cells.push({ ...base, case: "A", label: `A-${size}`, size, snapshots: false, target: false, counted: false, turnEnd: false, memory: false });
    cells.push({ ...base, case: "A", label: "A-turn-end", size: "large", snapshots: true, target: false, counted: false, turnEnd: true, memory: false });
    cells.push({ ...base, case: "A", label: "A-memory", size: "large", snapshots: true, target: false, counted: false, turnEnd: true, memory: true });
  }
  if (which !== "B") for (const capture of captureLabels) cells.push({ ...base, label: "A-capture-" + capture,
    case: "A", size: "large", snapshots: false, target: false, counted: false, turnEnd: true, memory: true, capture });
  if (which !== "A") {
    for (const snapshots of [true, false]) for (const target of [false, true]) {
      cells.push({ ...base, case: "B", label: `B-snap${snapshots ? "On" : "Off"}-target${target ? "Full" : "Empty"}`, size: "small", snapshots, target, counted: false, turnEnd: false, memory: false });
    }
  }
  return cells;
}

// ---- fixtures (parent) ----
export function seedCaseA(file: string, projectRoot: string, size: "large" | "small"): { deliveries: number; tasks: number; payloadBytes: number } {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
  const { Board } = require("../../src/hub/board.ts") as typeof import("../../src/hub/board.ts");
  const { DeliveryJournal } = require("../../src/hub/delivery-journal.ts") as typeof import("../../src/hub/delivery-journal.ts");
  const scale = size === "large" ? 1 : 0.1;
  const taskCount = size === "large" ? 715 : 715, deliveryCount = Math.round(2056 * scale);
  const board = new Board(file);
  try { for (let n = 0; n < taskCount; n++) board.propose("user", { title: `Synthetic task ${n}`, class: "implement", detail: "d".repeat(512), backlog: true }); }
  finally { board.close(); }
  const db = new Database(file);
  try {
    const update = db.query("UPDATE tasks SET history=? WHERE id=?");
    const historyBytes = Math.round(8_000 * scale);
    db.transaction(() => {
      for (let id = 1; id <= taskCount; id++) {
        const entries = Math.max(2, Math.round(10 * scale));
        const peak = id === 1 ? 43_000 : Math.floor(historyBytes / entries);
        update.run(JSON.stringify(Array.from({ length: entries }, (_, i) => ({ by: "user", at: 1_700_000_000_000 + i, event: i ? "fixture" : "proposed", note: `${id}-${i} ${"h".repeat(Math.max(0, i === 1 ? peak : Math.floor(historyBytes / entries)))}` }))), id);
      }
    })();
  } finally { db.close(); }
  const journal = new DeliveryJournal({ file, projectRoot, projectId: "synthetic-2287", instanceId: "seed" });
  let payloadBytes = 0;
  try {
    journal.transaction(() => {
      for (let i = 0; i < deliveryCount; i++) {
        const ts = 1_700_000_000_000 + i, bytes = i === 0 ? 55_000 : 4_096;
        const env = { id: `env${i}`, trace: `trace${i}`, from: "user", to: ["codex"], hop: 0, kind: "chat" as const, priority: "status" as const, ts, body: "x".repeat(bytes) };
        payloadBytes += bytes * 2;
        journal.createDelivery({ id: `del-${i}`, peer: "codex", state: "completed", createdAt: ts, updatedAt: ts, originals: [env], out: [env] });
      }
    });
  } finally { journal.close(); }
  return { deliveries: deliveryCount, tasks: taskCount, payloadBytes };
}

export const GIT_ENV = { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("/usr/bin/git", ["-C", cwd, ...args], { env: GIT_ENV, timeout: 30_000, encoding: "utf8" });
  if (r.status !== 0) throw new Error("fixture git failed");
}

/** The ignored build tree: 12,657 sparse files of 2.1 GB logical size. Allocated bytes are read back and reported. */
function populateTarget(project: string): { files: number; logicalBytes: number; allocatedBytes: number } {
  const files = 12_657, logical = Math.floor(2.1e9 / files), dirs = 40;
  for (let d = 0; d < dirs; d++) mkdirSync(join(project, "target", "debug", `deps${d}`), { recursive: true });
  let allocated = 0;
  for (let n = 0; n < files; n++) {
    const file = join(project, "target", "debug", `deps${n % dirs}`, `artifact-${n}.o`), fd = openSync(file, "w", 0o600);
    try { ftruncateSync(fd, logical); } finally { closeSync(fd); }
    allocated += statSync(file).blocks * 512;
  }
  return { files, logicalBytes: files * logical, allocatedBytes: allocated };
}

// ---- child: the daemon under measurement ----
type StallRow = StallEvent;
interface LoopEvent { tick: number; names: string[]; truncated?: boolean }

/** A tick belongs to exactly one daemon sample. Neither side can hide an unmatched row. */
export function matchLoopEvents(probes: (StallRow & { tick: number })[], emitted: LoopEvent[]) {
  const byTick = new Map(emitted.map(row => [row.tick, row]));
  const stalls: StallRow[] = [];
  for (const { tick, ...probe } of probes) {
    const line = byTick.get(tick);
    if (!line) continue;
    byTick.delete(tick);
    stalls.push({ ...probe, names: line.names, truncated: line.truncated });
  }
  return { stalls, lost: probes.length + emitted.length - 2 * stalls.length };
}
async function runChild(): Promise<void> {
  const cell = JSON.parse(process.env.AHUB_LS_CELL ?? "null") as Cell;
  const root = dirname(process.cwd()), cwd = join(root, "project"), stateDir = join(root, "state");
  if (process.env.AHUB_LS_CHILD !== "1" || process.cwd() !== cwd || process.env.HOME !== join(root, "home") || process.env.AGENTHUB_HOME !== join(root, "agenthub_home")) throw new Error("child isolation");
  const counts = new Map<string, number>();
  let countingOn = false, window = "startup";
  const measurement = cell.capture && captureProbe(cell.capture, cell.counted);
  if (cell.counted && !measurement) {
    const { mock } = await import("bun:test");
    const names = ["readdirSync", "opendirSync", "lstatSync", "statSync", "openSync", "readFileSync", "existsSync", "accessSync", "readlinkSync", "realpathSync"] as const;
    const repoPrefix = REPO + "/";
    const bucket = (arg: unknown): string => {
      if (typeof arg !== "string") return "(fd)";
      const abs = resolve(arg), rel = relative(cwd, abs);
      if (rel.startsWith("..")) return abs.startsWith(root) ? "(state)" : "(outside)";
      return rel.split("/").slice(0, 2).join("/") || ".";
    };
    const site = (): string => {
      for (const line of (new Error().stack ?? "").split("\n").slice(2)) {
        const at = line.indexOf(repoPrefix);
        if (at < 0 || line.includes("loop-stalls-2287")) continue;
        return line.slice(at + repoPrefix.length).replace(/\)$/, "");
      }
      return "(runtime)";
    };
    const count = (fn: string, arg: unknown) => {
      if (!countingOn) return;
      const key = [window, fn, site(), bucket(arg)].join("\t");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    };
    Bun.file = new Proxy(Bun.file, { apply(target, receiver, args) {
      count("Bun.file", args[0]);
      return Reflect.apply(target, receiver, args);
    } });
    for (const specifier of ["node:fs"]) {
      const real = { ...await import(specifier) } as Record<string, any>;
      const source = real.default ?? real, descriptors = Object.getOwnPropertyDescriptors(source), replacements: Record<string, unknown> = {};
      for (const name of names) {
        const original = real[name];
        if (typeof original !== "function") continue;
        replacements[name] = (...args: any[]) => {
          count(name, args[0]);
          return original(...args);
        };
      }
      for (const [name, value] of Object.entries(replacements)) descriptors[name] = { value, writable: true, configurable: true, enumerable: true };
      const forwarded = { ...real, ...replacements, default: Object.create(Object.getPrototypeOf(source), descriptors) };
      mock.module(specifier, () => forwarded);
    }
  }
  const { startDaemon, DEFAULT_CONFIG } = await import("../../src/hub/daemon.ts");
  const { BasePeer } = await import("../../src/hub/peers.ts");
  const { newEnvelope, USER } = await import("../../src/hub/envelope.ts");
  const { ADAPTERS } = await import("../../src/adapters/registry.ts");
  const deny = (): never => { throw new Error("disabled benchmark effect"); };
  let turnPeer: InstanceType<typeof TurnPeerBase> | undefined;
  class TurnPeerBase extends BasePeer {
    constructor() { super("codex"); }
    async start(): Promise<void> { this.setState("idle"); }
    async stop(): Promise<void> { this.setState("offline"); }
    answerBytes = 0;
    armed = false;
    async deliver(_envs: unknown[], id?: string): Promise<void> {
      if (id) this.delivery({ id, state: "accepted" });
      this.setState("busy");
      if (measurement && this.armed) {
        this.armed = false;
        if (!this.recordInstruction?.()) throw new Error("capture not armed");
        measurement.finish(() => this.finalAnswer(measurement.answer));
      } else if (!measurement && this.answerBytes) this.finalAnswer(`synthetic final answer\n${"y".repeat(this.answerBytes)}`);
      if (id) this.delivery({ id, state: "completed" });
      this.setState("idle");
    }
  }
  // The memory-enabled cell resolves its home from the isolated AGENTHUB_HOME, as the native-memory tests do, so a fresh store opens without a selector.
  if (cell.memory) delete process.env.AMEM_HOME;
  if (cell.memory) {
    // Seed before starting the observed daemon. Fixture construction is not a daemon stall.
    const { memoryProjectKey } = await import("@staix/agent-mem");
    const { openProfileMemory, memoryProjectFor } = await import("../../src/hub/memory-profile.ts");
    const project = memoryProjectFor(cwd);
    let seed: ReturnType<typeof openProfileMemory> | undefined;
    try { seed = openProfileMemory({ project, projectKey: memoryProjectKey(cwd) }); } catch (error) { process.stderr.write(`memory seed store: ${(error instanceof Error ? error.message : "failed").slice(0, 120)}`); process.exit(3); }
    for (let i = 0; i < 2000; i++) seed.store.note({ op: "note", project, scope: "project", tier: "long", kind: "decision", peer: "synthetic-owner", source: "hub", title: `synthetic note ${i}`, text: `synthetic memory body ${i} ${"m".repeat(300)}`, about: [`path:synthetic/file-${i % 50}.ts`] });
    seed.store.close();
  }
  // Capture the daemon's own telemetry instance at start, then restore the prototype: no source seam is added for the benchmark.
  const { ControlWriteTelemetry } = await import("../../src/hub/control-write-trace.ts");
  let captured: InstanceType<typeof ControlWriteTelemetry> | undefined;
  const realStart = ControlWriteTelemetry.prototype.start;
  const probes: (StallRow & { tick: number })[] = [], emitted: LoopEvent[] = [];
  let tick = 0;
  const ticks: Record<string, number> = {};
  // Only a startup diagnostic until telemetry starts. Never combine different timers for scoring.
  let due = performance.now() + GAP_MS;
  const startup: StallRow[] = [];
  const observeStartup = (actual: number) => {
    if (actual - due >= STALL_FLOOR_MS) startup.push({ id: `prestart#${startup.length}`, expected: due, actual, names: [], intervals: [] });
    due = actual + GAP_MS;
  };
  const probe = setInterval(() => {
    observeStartup(performance.now());
    ticks.startup = (ticks.startup ?? 0) + 1;
  }, GAP_MS);
  ControlWriteTelemetry.prototype.start = function () {
    clearInterval(probe);
    // A synchronous start can finish before an overdue timer is dispatched.
    observeStartup(performance.now());
    captured = this;
    const state = this as unknown as { nextSampleAt: number; options: { emit(line: string): void };
      recent: { kind: string; phase: string; startedAt: number; endedAt: number; async: boolean }[] };
    const write = state.options.emit, sample = this.sample.bind(this);
    state.options.emit = line => {
      const row = JSON.parse(line) as { type: string; truncated?: boolean; spans?: { kind: string; phase: string; open?: boolean }[] };
      if (row.type === "control_write_loop_delay") emitted.push({ tick, truncated: row.truncated,
        names: (row.spans ?? []).filter(span => !span.open).map(span => `${span.kind}:${span.phase}`) });
      return write(line);
    };
    this.sample = () => {
      tick++;
      ticks[window] = (ticks[window] ?? 0) + 1;
      const expected = state.nextSampleAt;
      sample();
      const actual = state.nextSampleAt - GAP_MS;
      if (actual - expected < STALL_FLOOR_MS) return;
      const intervals = state.recent.filter(row => !row.async && row.endedAt >= expected && row.startedAt < actual)
        .map(row => ({ name: `${row.kind}:${row.phase}`, start: row.startedAt, end: row.endedAt }));
      probes.push({ tick, id: `${window}#${tick}`, expected, actual, names: [], intervals });
    };
    return realStart.call(this);
  };
  const daemon = await startDaemon({ cwd, stateDir, projectId: "synthetic-2287", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    configWatch: false, agentDrift: false, arevReview: false, bandsHeld: () => true, memorySync: deny, webFetchTransport: deny, notifier: () => {}, piiScreen: async () => ({ label: "clear", ms: 0 }),
    terminal: () => ({ available: () => ({ ok: false, why: "offline fixture" }), open: deny }),
    config: { ...DEFAULT_CONFIG, batch_ms: 0, roster: Object.fromEntries(ADAPTERS.map(d => [d.kind, cell.turnEnd && d.kind === "codex"])),
      memory: { ...DEFAULT_CONFIG.memory, native: cell.memory, enabled: !!measurement, sync_interval_min: 0 },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false, triage: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: cell.snapshots }, specs: { ...DEFAULT_CONFIG.specs, enabled: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
      recovery: { ...DEFAULT_CONFIG.recovery, auto_resume_after_crash: false }, schedules: [], folder_triggers: [], start: { agents: [] } } });
  ControlWriteTelemetry.prototype.start = realStart;
  if (cell.turnEnd) { turnPeer = new TurnPeerBase(); turnPeer.answerBytes = 400_000; daemon.bus.add(turnPeer); measurement?.bind(turnPeer, cwd); await turnPeer.start(); }

  const reply = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const turns = daemon.bus as unknown as { publish(env: unknown): void };
  reply({ ready: 1 });
  for await (const line of createInterface({ input: process.stdin })) {
    const [op, arg] = line.split(" ");
    if (op === "stop") break;
    if (op === "window") { await Bun.sleep(GAP_MS); window = arg ?? "window"; countingOn = window === "idle" || window === "active"; reply({ ok: 1, at: performance.now() }); }
    else if (op === "turn" && turnPeer) {
      turnPeer.armed = true;
      turns.publish(newEnvelope(USER, `synthetic turn ${arg}`, { to: ["codex"], kind: "task" }));
      reply({ ok: 1 });
    } else if (op === "dump") {
      const rows = [...counts].map(([key, calls]) => { const [window, fn, at, dir] = key.split("\t"); return { window, fn, site: at, dir, calls }; }).sort((a, b) => b.calls - a.calls);
      const matched = matchLoopEvents(probes, emitted);
      reply({ capture: measurement?.totals, stalls: [...startup, ...matched.stalls], ticks, calls: rows, status: { ...captured?.status(), unmatched: matched.lost, sampled: probes.length, startupLost: startup.length } });
    } else if (op === "reset") { counts.clear(); reply({ ok: 1 }); }
    else reply({ ok: 0 });
  }
  clearInterval(probe);
  await daemon.stop();
}

// ---- parent: one cell ----
interface CellResult {
  label: string; counted: boolean; repeat: number; order: number; ok: boolean; reason?: string;
  fixture: Record<string, number>; startupMs: number; elapsedMs: number; cpuSeconds: number | null;
  windows: Record<string, { ms: number; stalls: number; maxStallMs: number; ticks: number }>;
  stalls: StallRow[]; calls: { window: string; fn: string; site: string; dir: string; calls: number }[]; status: Record<string, number>; request: { count: number; maxMs: number; p95Ms: number };
}

const bounded = <T>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timeout`)), ms); })]).finally(() => clearTimeout(timer));
};

export class CleanupFailed extends Error {}

export function spawnReplay(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const child = spawn(file, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  trackGroup(child);
  // Abort and finally must share one tree walk, even if the leader has already exited.
  let stopping: Promise<boolean> | undefined;
  const stop = () => stopping ??= stopOwnedProcess(child, { group: true }).then(() => true, () => {
    child.unref();
    return false;
  });
  const killOnAbort = () => { void stop(); };
  signal.addEventListener("abort", killOnAbort, { once: true });
  if (signal.aborted) killOnAbort();
  return { child, cleanup() {
    signal.removeEventListener("abort", killOnAbort);
    return stop();
  } };
}

async function runCell(cell: Cell, repeat: number, order: number, signal: AbortSignal): Promise<CellResult> {
  const { isolatedStartupEnvironment } = await import("./startup-1232.ts");
  const { ControlClient, readControl } = await import("../../src/hub/control-client.ts");
  const { realPath } = await import("../../src/hub/project.ts");
  const { sbplString } = await import("../../src/local/deny.ts");
  const { processLiveness, processSignature } = await import("../../src/pi/process-signature.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-ls2287-")));
  chmodSync(root, 0o700);
  const project = join(root, "project"), stateDir = join(root, "state");
  const started = performance.now();
  let groupStopped = true, active = false, stderrTail = "";
  const out: CellResult = { label: cell.label, counted: cell.counted, repeat, order, ok: false, fixture: {}, startupMs: 0, elapsedMs: 0, cpuSeconds: null, windows: {}, stalls: [], calls: [], status: {}, request: { count: 0, maxMs: 0, p95Ms: 0 } };
  try {
    for (let d = root; d !== dirname(d); d = dirname(d)) if (existsSync(join(d, ".git"))) throw new Error("scratch inside a repository");
    mkdirSync(project, { mode: 0o700 }); mkdirSync(stateDir, { mode: 0o700 });
    mkdirSync(join(project, "src"), { recursive: true }); writeFileSync(join(project, "src", "a.ts"), "export const a = 1;\n"); writeFileSync(join(project, ".gitignore"), "target/\n"); writeFileSync(join(project, "AGENTS.md"), "# synthetic\n");
    git(project, "init", "--quiet"); git(project, "config", "user.name", "fixture"); git(project, "config", "user.email", "fixture@example.invalid"); git(project, "config", "core.hooksPath", "/dev/null");
    git(project, "add", "-A"); git(project, "commit", "--quiet", "-m", "synthetic base");
    if (cell.target) { git(project, "check-ignore", "target/"); const t = populateTarget(project); out.fixture.targetFiles = t.files; out.fixture.targetLogicalBytes = t.logicalBytes; out.fixture.targetAllocatedBytes = t.allocatedBytes; }
    const seeded = cell.capture ? { deliveries: 0, tasks: 0, payloadBytes: 0 } : seedCaseA(join(stateDir, "hub.db"), project, cell.size);
    out.fixture.deliveries = seeded.deliveries; out.fixture.tasks = seeded.tasks; out.fixture.payloadBytes = seeded.payloadBytes; out.fixture.hubDbBytes = cell.capture ? 0 : statSync(join(stateDir, "hub.db")).size;
    const env = isolatedStartupEnvironment(root); env.AHUB_LS_CHILD = "1"; env.AHUB_LS_CELL = JSON.stringify(cell);
    const rules = ["(version 1)", "(allow default)", "(deny network-outbound)", `(deny file-write* (require-not (require-any (subpath ${sbplString(root)}) (literal "/dev/null"))))`];
    // ponytail: the memory-enabled cell runs without sandbox-exec because agent-mem's reader lease needs `ps`, which macOS refuses to start inside it. It keeps the isolated HOME, state and memory homes and no remote, sync or inference is configured; ceiling: no kernel-enforced write or network fence for that one cell. Upgrade path: an agent-mem lease identity that does not spawn ps.
    const { child, cleanup } = cell.memory
      ? spawnReplay(process.execPath, [SCRIPT, "--child"], project, env, signal)
      : spawnReplay("/usr/bin/sandbox-exec", ["-p", rules.join("\n"), process.execPath, SCRIPT, "--child"], project, env, signal);
    groupStopped = false;
    active = child.pid !== undefined;
    const exited = new Promise<number | null>(done => { child.once("exit", code => { active = false; done(code); }); child.on("error", () => { if (child.pid === undefined) done(null); }); });
    const pid = child.pid!;
    let signature: string | undefined;
    const owned = () => active && child.exitCode === null && child.signalCode === null && (signature === undefined || processLiveness(pid, signature) === "live");
    let client: Awaited<ReturnType<typeof ControlClient.connect>> | undefined;
    try {
      child.stderr.on("data", (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString("utf8")).slice(-160); });
      child.stdin.on("error", () => child.stdin.destroy());
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const read = async (ms: number) => { const line = await bounded(lines.next(), ms, "child"); if (line.done) throw new Error("child ended"); return JSON.parse(line.value as string); };
      const command = async (text: string, ms = 60_000) => {
        signal.throwIfAborted(); child.stdin.write(text + "\n");
        const answer = await read(ms);
        // Every control line but the final dump answers { ok: 1 }. An unknown or refused line would otherwise pass as a clean run.
        if (!text.startsWith("dump") && answer?.ok !== 1) throw new Error(`child refused "${text.split(" ")[0]}"`);
        return answer;
      };
      if ((await read(120_000)).ready !== 1) throw new Error("child readiness");
      signature = processSignature(pid);
      out.startupMs = performance.now() - started;
      const descriptor = readControl(stateDir);
      if (!owned() || descriptor?.pid !== pid || descriptor.cwd !== project) throw new Error("child identity");
      client = await ControlClient.connect(stateDir, { role: "console", instanceId: descriptor.instanceId, projectRoot: project }, 120_000);
      const cpu0 = cpuSeconds(pid);
      const latencies: number[] = [];
      let replyFailures = 0;
      const timed = async (message: Record<string, unknown>, allowMiss = false) => {
        const t = performance.now();
        try {
          const response = await bounded(client!.request(message, 120_000, signal), 120_000, "request");
          if (replyProblem(response, allowMiss, message.t === "status" ? descriptor.instanceId : undefined)) replyFailures++;
        }
        finally { latencies.push(performance.now() - t); }
      };
      const windowStall = (name: string, from: number, to: number, dump: { stalls: StallRow[]; ticks: Record<string, number> }) => { out.windows[name] = windowRecord(name, dump.stalls, from, to, dump.ticks[name] ?? 0); };
      const startupEnd = performance.now();
      const from = (await command("window idle")).at;
      await bounded(new Promise<void>(done => { const timer = setTimeout(done, cell.idleMs); signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true }); }), cell.idleMs + 5_000, "idle");
      signal.throwIfAborted();
      const idleEnd = (await command("window active")).at;
      const activeStart = performance.now();
      const plan: (() => Promise<void>)[] = [];
      for (let i = 0; i < 27; i++) {
        const kind = i % 9;
        plan.push(async () => {
          if (kind === 0 || kind === 1) await timed({ t: "queue", op: "list" });
          else if (kind === 2 || kind === 3) await timed({ t: "queue", op: "show", id: `del-${(i * 7) % Math.max(1, seeded.deliveries)}` });
          else if (kind === 4) await timed({ t: "queue", op: "show", id: `missing-${i}` }, true);
          else if (kind === 5) await timed({ t: "task", op: "hub_task_list", args: { limit: 50 } });
          else if (kind === 6) await timed({ t: "task", op: "task_show", args: { id: 1 + (i % 50) } });
          else if (kind === 7) await timed({ t: "task", op: "hub_task_propose", args: { title: `synthetic backlog ${i}`, class: "implement", backlog: true } });
          else if (cell.turnEnd) await command(`turn ${i}`, 120_000).then(() => undefined);
          else await timed({ t: "status" });
        });
      }
      // Each call keeps its wall-clock slot, and a late call never makes the next one catch up: the next waits for the later of its own slot and one full slot after the late call ended.
      if (cell.capture) plan.splice(0, plan.length, async () => { await command("turn 1", CELL_MAX_MS); });
      const slot = cell.activeMs / plan.length;
      let notBefore = activeStart;
      for (let i = 0; i < plan.length; i++) {
        const due = Math.max(activeStart + slot * i, notBefore), wait = due - performance.now();
        if (wait > 0) await new Promise<void>(done => setTimeout(done, wait));
        signal.throwIfAborted();
        await plan[i]!();
        // Only a call that ran past its successor's slot delays it, by one full slot after the late call ended.
        notBefore = performance.now() > activeStart + slot * (i + 1) ? performance.now() + slot : 0;
      }
      const rest = activeStart + cell.activeMs - performance.now();
      if (rest > 0) await new Promise<void>(done => setTimeout(done, rest));
      const activeEnd = (await command("window done", CELL_MAX_MS)).at;
      const dump = await command("dump", 60_000);
      windowStall("idle", from, idleEnd, dump); windowStall("active", idleEnd, activeEnd, dump); windowStall("startup", started, startupEnd, dump);
      if (cell.capture) {
        Object.assign(out.fixture, dump.capture);
        if (out.fixture.finalAnswerCalls !== 1 || (cell.counted && !out.fixture.recordPolicyCalls)) throw new Error("missing capture measurement");
      }
      out.stalls = dump.stalls; out.calls = dump.calls; out.status = dump.status;
      const sorted = [...latencies].sort((a, b) => a - b);
      out.request = { count: sorted.length, maxMs: round(sorted.at(-1) ?? 0), p95Ms: round(sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0) };
      if (replyFailures) throw new Error(`${replyFailures} control repl${replyFailures === 1 ? "y" : "ies"} failed or refused`);
      const cpu1 = cpuSeconds(pid);
      out.cpuSeconds = cpu0 !== null && cpu1 !== null ? round(cpu1 - cpu0, 2) : null;
      client.close(); client = undefined;
      child.stdin.end("stop\n");
      if (await bounded(exited, 60_000, "shutdown") !== 0) throw new Error("daemon shutdown");
      out.ok = true;
    } finally {
      try { client?.close(); } finally { groupStopped = await cleanup(); }
    }
  } catch (error) {
    out.reason = (error instanceof Error ? error.message : "failed").concat(stderrTail ? ` | child: ${stderrTail}` : "").replaceAll(root, "<scratch>").replaceAll(homedir(), "~").slice(0, 400);
  } finally {
    if (!groupStopped) throw new CleanupFailed("child group exit unconfirmed");
    rmSync(root, { recursive: true, force: true });
    if (existsSync(root)) throw new CleanupFailed("scratch cleanup failed");
    out.elapsedMs = round(performance.now() - started);
  }
  return out;
}

function cpuSeconds(pid: number): number | null {
  const r = spawnSync("/bin/ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 });
  if (r.status !== 0) return null;
  const m = /^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(r.stdout.trim());
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

function environmentRecord(): Record<string, unknown> {
  const git = spawnSync("/usr/bin/git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" });
  const sw = spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" });
  const cpu = spawnSync("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string"], { encoding: "utf8" });
  const mem = spawnSync("/usr/sbin/sysctl", ["-n", "hw.memsize"], { encoding: "utf8" });
  return { head: git.stdout.trim(), bun: Bun.version, bunPin: readFileSync(join(REPO, ".bun-version"), "utf8").trim(), platform: process.platform, arch: process.arch, macos: sw.stdout.trim(), cpu: cpu.stdout.trim(), memoryBytes: Number(mem.stdout.trim()) || null, seed: SEED };
}

interface Args { mode: "baseline" | "case" | "check" | "child" | "help"; which?: "A" | "B"; file?: string; baselineFile?: string; output?: string; only?: string; repeat: number; windowMs: number }
function parseArgs(argv: string[]): Args {
  const args: Args = { mode: "help", repeat: 3, windowMs: 60_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!, next = () => { const v = argv[++i]; if (!v || v.startsWith("--")) throw new Error("missing value for " + arg); return v; };
    if (arg === "--baseline") args.mode = "baseline";
    else if (arg === "--child") args.mode = "child";
    else if (arg === "--check") { args.mode = "check"; args.file = next(); }
    else if (arg === "--case") { args.mode = "case"; const v = next(); if (v !== "A" && v !== "B") throw new Error("case must be A or B"); args.which = v; }
    else if (arg === "--baseline-file") args.baselineFile = next();
    else if (arg === "--only") args.only = next();
    else if (arg === "--output") args.output = next();
    else if (arg === "--seed") { if (Number(next()) !== SEED) throw new Error("only seed 2287 is defined"); }
    else if (arg === "--repeat") args.repeat = Number(next());
    else if (arg === "--window-s") args.windowMs = Number(next()) * 1000;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!Number.isSafeInteger(args.repeat) || args.repeat < 1 || args.repeat > 3 || !(args.windowMs >= 1_000 && args.windowMs <= 60_000)) throw new Error("repeat 1..3 and window 1..60 s");
  return args;
}

export function selectCells(args: Pick<Args, "mode" | "which" | "windowMs" | "only" | "repeat" | "baselineFile">): Cell[] {
  const cells = cellMatrix(args.mode === "baseline" ? "all" : args.which!, args.windowMs).filter(cell => !args.only || cell.label === args.only || cell.case === args.only || (args.only === "A-capture" && !!cell.capture));
  if (!cells.length) throw new Error("empty cell selection");
  if (args.mode === "case") {
    if (!args.baselineFile) throw new Error("missing baseline");
    const base = JSON.parse(readFileSync(args.baselineFile, "utf8"));
    if (base?.schema !== BASELINE_SCHEMA || base.incomplete || base.environment?.seed !== SEED || base.repeat !== args.repeat ||
        base.windowMs !== args.windowMs || !Array.isArray(base.cells) || base.cells.some((row: CellResult) => !row?.ok)) throw new Error("invalid baseline");
    for (const cell of cells) for (let repeat = 1; repeat <= args.repeat; repeat++)
      for (const counted of cell.case === "B" || cell.capture ? [false, true] : [false])
        if (!base.cells.some((row: CellResult) => row.label === cell.label && row.repeat === repeat && row.counted === counted)) throw new Error("baseline cell missing");
  }
  return cells;
}

async function runMatrix(args: Args): Promise<unknown> {
  const cells = selectCells(args);
  if (process.platform !== "darwin" || process.env.AGENTHUB_INSTRUCTED_IPC) throw new Error("macOS only");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  const results: CellResult[] = [], begin = performance.now();
  let incomplete: string | undefined;
  try {
    for (let repeat = 1; repeat <= args.repeat && !incomplete; repeat++) {
      for (const cell of cells) {
        // Unprofiled control and counted twin run on identical inputs, order alternating per repeat.
        const pair = cell.case === "B" || cell.capture ? [false, true] : [false];
        const ordered = repeat % 2 ? pair : [...pair].reverse();
        for (const counted of ordered) {
          if (controller.signal.aborted || performance.now() - begin > TOTAL_MAX_MS - CELL_MAX_MS) { incomplete = "total time bound reached"; break; }
          // The cell bound aborts the cell and waits for its own cleanup (child stopped, scratch removed) before anything else runs.
          const own = new AbortController(), forward = () => own.abort();
          controller.signal.addEventListener("abort", forward, { once: true });
          let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; own.abort(); }, CELL_MAX_MS);
          const r = await runCell({ ...cell, counted }, repeat, results.length, own.signal).catch(error => {
            if (error instanceof CleanupFailed) throw error;
            incomplete = `cell ${cell.label} ${timedOut ? "timed out" : "failed"}`;
            return undefined;
          }).finally(() => { clearTimeout(timer); controller.signal.removeEventListener("abort", forward); });
          if (r && timedOut && !r.ok) r.reason = `cell bound reached: ${r.reason ?? "aborted"}`.slice(0, 400);
          if (r) { results.push(r); if (!r.ok) incomplete = failedCellNote(r); }
          if (incomplete) break;
        }
        if (incomplete) break;
      }
    }
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
  return { environment: environmentRecord(), repeat: args.repeat, windowMs: args.windowMs, totalMs: round(performance.now() - begin), incomplete, cells: results };
}

const NOTE_MAX_CHARS = 200;
/** The one-line reason a failed cell makes the whole matrix incomplete. */
function failedCellNote(cell: CellResult): string { return `cell ${cell.label} failed: ${cell.reason ?? "unknown"}`.slice(0, NOTE_MAX_CHARS); }
function startupStallCount(cells: CellResult[]): number { return cells.map(cell => cell.windows.startup?.stalls).filter((n): n is number => typeof n === "number").reduce((a, b) => a + b, Number()); }

function writeOutput(file: string, value: unknown): void {
  const text = JSON.stringify(value);
  const findings = privacyFindings(text);
  if (findings.length) throw new Error(`refusing to write output with private text: ${findings.join(",")}`);
  writeFileSync(file, text + "\n", { mode: 0o600 });
}

async function main(argv: string[]): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--background" || argv[0] === "--roadmap")) {
    const replay: import("./loop-stalls-background.ts").Replay = { git, GIT_ENV, seedCaseA, GAP_MS, STALL_FLOOR_MS, lostStallCount, spawnReplay, CleanupFailed, privacyFindings, REPORT_SCHEMA, checkReport, round };
    if (argv[0] === "--roadmap") return (await import("./loop-stalls-roadmap.ts")).runRoadmapCells(replay);
    return (await import("./loop-stalls-background.ts")).runBackgroundCells(replay);
  }
  const args = parseArgs(argv);
  if (args.mode === "child") { await runChild(); return 0; }
  if (args.mode === "check") {
    if (!args.file) { process.stderr.write("usage: --check FILE\n"); return 2; }
    let report: unknown;
    try { report = JSON.parse(readFileSync(args.file, "utf8")); } catch { process.stderr.write("unreadable report\n"); return 2; }
    const { events: _events, ...summary } = checkReport(report);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return summary.status === "pass" ? 0 : summary.status === "fail" ? 1 : 3;
  }
  if (args.mode === "baseline" || args.mode === "case") {
    if (!args.output) throw new Error("--output FILE is required");
    if (args.mode === "case" && !args.baselineFile) throw new Error("--baseline-file FILE is required");
    const run = await runMatrix(args) as { cells: CellResult[]; incomplete?: string };
    if (args.mode === "baseline") { writeOutput(args.output, { schema: BASELINE_SCHEMA, ...run }); return run.incomplete ? 3 : 0; }
    const scored = (cell: CellResult) => cell.stalls.filter(row => !row.id.startsWith("prestart#"));
    const events: StallEvent[] = run.cells.flatMap(cell => scored(cell).map(row => ({ ...row, id: `${cell.label}/r${cell.repeat}/${cell.counted ? "counted" : "plain"}/${row.id}` })));
    const lostEvents = run.cells.reduce((sum, cell) => sum + lostStallCount(cell.status.sampled ?? 0, cell.status) + (cell.status.unmatched ?? 0) + (cell.status.startupLost ?? 0), 0);
    const startedStalls = startupStallCount(run.cells);
    writeOutput(args.output, { schema: REPORT_SCHEMA, case: args.which, environment: (run as { environment?: unknown }).environment, events, lostEvents, startedStalls, cells: run.cells.map(({ stalls: _s, ...cell }) => cell), incomplete: run.incomplete });
    return run.incomplete ? 3 : 0;
  }
  process.stderr.write("usage: --background | --roadmap | --baseline [--repeat N --window-s S] --output FILE | --case A|B --baseline-file FILE --output FILE | --check FILE\n");
  return 2;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message.replaceAll(homedir(), "~") : "failed"}\n`); process.exitCode = error instanceof CleanupFailed ? 4 : 2; }
  finally { if (process.argv.includes("--child")) process.stdin.destroy(); }
}
