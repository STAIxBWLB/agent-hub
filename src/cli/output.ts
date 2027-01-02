import type { NeedItem } from "../ui/needs.ts";
import { attentionCommand, stallAdvice } from "./attention.ts";
import type { ReviewGate, ReviewUnknownQuota } from "../hub/review-budget.ts";
import { projectionText } from "../hub/budget-projection.ts";
import { quotaAccountReading } from "../hub/quota-account.ts";
import { projectModelStatus } from "./model.ts";
import type { RuntimeModelStatus } from "../hub/model-overrides.ts";
import type { QueueBackpressureStatus } from "../hub/queue-backpressure.ts";
import { builtinDeclarationOf as definitionOf } from "../adapters/declaration-catalog.ts";
import { windowKind } from "../hub/window-kind.ts";
import { boardColumns, type BoardPeerInput } from "../ui/task-board.ts";
import { peerStyle } from "../ui/peer-palette.ts";
import { cells, TABLES, table, fitLine, wrap, duration, relative, plural, terminalText, initialConsoleState, stateTone, Report as LayoutReport, type EvidenceRead, type MarkerName, type Span, type Tone } from "./console-state.ts";
import { taskProgress } from "../ui/task-progress.ts";
import { backendLabel, memorySyncLine, permissionLine, reviewInputHealthLine, roomsUnavailableLine } from "./status-lines.ts";
import { roleDetails, roleExplanation } from "./role-readback.ts";
import { ownerIsolationText } from "./role-holders.ts";
import { schedulePeriodText, scheduleWhen } from "../hub/schedules.ts";
import { formatReport, formatTaskReport, type Report, type TaskReport } from "../hub/report.ts";
import type { Counter, LimitsResult, TotalResult, UsageResult } from "../hub/usage-rollup.ts";
import type { SpecsStatus } from "../hub/specs-task.ts";
import { queueResolveChoices, queueResolveCommand } from "../hub/person-command.ts";

export interface DoctorCheck { section: "Tools" | "Hub" | "Config" | "Models" | "Memory"; level: "ok" | "warn" | "fail" | "unknown"; name: string; detail: string }

// used-by: test/reviewer-admission-daemon.test.ts
export interface StatusOutput {
  attentionItems?: readonly NeedItem[];
  /** #1807: a new hub reports its startup-bound range and whether settings reach below its floor. */
  protocolMin?: number;
  protocolMax?: number;
  bridgeProtocolFloorLimited?: boolean;
  /** #1798: the daemon's one hub check; every surface renders it and none recomputes it. */
  hubCheck?: import("../hub/hub-check.ts").HubCheck;
  runtimeModels?: RuntimeModelStatus[];
  runtimeModelsUnavailable?: boolean;
  roomsUnavailable?: unknown;
  roomsOpening?: boolean;
  controlWriteTiming?: { active: number; slowRequests: number; blockedLoopSamples: number; droppedActive: number; droppedRecent: number; droppedLogs: number; droppedSpans?: number; droppedMetadata?: number; expiredRequests?: number };
  specs?: SpecsStatus & { missingBlockHint?: boolean };
  specsUnavailable?: string;
  queueBackpressure?: QueueBackpressureStatus;
  /** Unresolved failed delivery counts, absent when an older hub or storage cannot answer. */
  deliveryFailures?: Record<string, number>;
  pendingRestart?: readonly { key: string; reason: string }[];
  /** #2109: set by the CLI, not the daemon, when the daemon is older than the global install. */
  daemonRestart?: import("./console-versions.ts").DaemonRestart;
  retainedConfig?: readonly { key: string; reason: string }[];
  /** #572 AC3: advisory, present while the project root checkout is on a branch other than the default. */
  mainCheckout?: string;
  /** #843 AC3: installed agent CLIs not on a verified version; ids, version, state and a receipt path only. */
  agentDrift?: readonly { id: string; version: string; state: string; receipt: string }[];
  /** #512a: one row per machine-local schedule; ids, times and a state only, never task text. */
  schedules?: readonly { id: string; every?: string; cron?: string; zone?: string; class: string; queue: string; next: number; last?: number; task?: number; state: string; coalesced?: number; error?: string }[];
  taskStalls?: readonly { task: number; cause: { kind: string; peer?: string; dependency?: number; code: string } }[];
  pendingTaskOffers?: readonly { task: number; peer: string }[];
  isolatedChecks?: { pending?: number; orphans?: string[]; unknownReceipts?: readonly string[]; maintenanceUnavailable?: boolean };
  piContinuations?: { unavailable: boolean; failure?: "unreadable" | "malformed" | "failed write"; held: { task: number; used: number }[] };
  memoryRead?: { truncated: boolean; scanned: number; limit: number };
  /** #2371: the deferred settlement queue: counts, and the task numbers still pending, failed or unresolved. Absent from an older hub. */
  memorySettlement?: { pending: number; settled: number; failed: number; unresolved: number; dropped: number; tasks: readonly { task: number; state: string; attempts: number }[] };
  memoryProfile?: { profile?: string; generation?: string; state?: string; agentMemVersion?: string; skippedRows?: number; error?: string; sync?: { state: "disabled" | "unavailable" | "notrun" | "not-configured" | "stopped" | "ok" | "failed" | "unknown"; at?: number; cause?: string; declinedCount?: number; declinedIdsKnown?: false; withheldCount?: number; exportedCount?: number; placementActive?: false; writerCategory?: string; writerCauseClass?: string; nextStep?: string } };
  /** #784 AC3: `active`, `reviewWait` and `reserved` add up to `wip`; absent from an older hub. */
  taskWip?: Record<string, { wip: number; wipLimit: number; active?: number; reviewWait?: number; reserved?: number }>;
  pid?: number; controlPort?: number; cwd?: string; version?: string; peers: Record<string, any>; roleInfo?: Record<string, any>; actionPolicyInfo?: Record<string, { note: string; enforceable: boolean }>; budget?: Record<string, any>; planner?: { peers?: string[]; source?: string };
  ownerIsolation?: Record<string, boolean>; ownerIsolationNotes?: Record<string, string>;
  tasks?: Record<string, number>; personRun?: number[]; models?: { backends?: any[] }; permissionDefaults?: any[]; deliveryError?: string; reviewInputHealth?: { state?: string; cause?: string | null }; crash?: string[];
}
/** `peers`: one note per peer that shows no number, and why (no quota, nothing read yet); absent from an older hub. */
interface BudgetOutput { budget: Record<string, any>; gate?: number; review?: { gate: ReviewGate; unknown_quota: ReviewUnknownQuota; rule: string }; peers?: { peer: string; kind?: string; note: string }[] }
interface RosterRow { peer: string; on: boolean; startMode: string; state: string; queued: number; tasks: number }
function piRecoveryWarning(view: NonNullable<StatusOutput["piContinuations"]>): string {
  return `held (${view.failure ?? "state unavailable"}). Inspect earlier effects, repair pi-continuations.json in the hub state directory, then restart the daemon.`;
}
function settlementLine(view: NonNullable<StatusOutput["memorySettlement"]>): string {
  const open = view.tasks.filter(row => row.state !== "settled").map(row => `#${row.task} ${row.state}`).join(", ");
  return `${view.pending} pending, ${view.failed} failed, ${view.unresolved} unresolved, ${view.settled} settled${open ? `: ${open}` : ""}${view.unresolved ? "; an unresolved settlement is never replayed" : ""}`;
}
export function renderRuntimeModels(models: readonly RuntimeModelStatus[], columns?: number): Span[][] {
  const out = rows(["PEER", "EFFECTIVE MODEL", "SOURCE", "STATE"], models.map(row => [span(row.peer, "info", true), span(row.effectiveModel ?? "not reported"), span(row.source), span(row.pendingNextTurn ? "pending next turn" : "current")]), columns);
  for (const row of models) {
    if (row.pendingNextTurn) out.push(...lines(`${row.peer}: next turn ${row.desiredModel ?? "native default"}; the active turn is unchanged.`, columns, "attention"));
    if (row.unsupported) out.push(...lines(`${row.peer}: ${row.unsupported.reason}; ${row.unsupported.nextStep}`, columns, "attention"));
  }
  return out;
}
export function renderRoster(data: RosterRow[], columns?: number): Span[][] {
  return rows(["PEER", "ROSTER", "START", "STATE", "Q", "TASKS"], data.map(row => [span(row.peer, "info", true), span(row.on ? "on" : "off", row.on ? "success" : "muted", true), span(row.startMode, undefined, true), span(row.state, stateTone(row.state), true), span(row.queued, undefined, true), span(row.tasks, undefined, true)]), columns);
}
/** #1411 T2: who holds which flow role as the running hub settled them, from its status reply. */
interface RolesView {
  peers: ({ peer: string; roles: string[]; rolesKnown?: boolean; rostered?: boolean | null } & Partial<ReturnType<typeof roleDetails>>)[];
  planner: { peers: string[]; source: string } | null;
  reviewFallback: { required: boolean; sameFamily: string } | null;
}
export function rolesView(status: any): RolesView {
  const roster = new Map<string, boolean>();
  for (const row of Array.isArray(status?.roster) ? status.roster : [])
    if (typeof row?.peer === "string" && typeof row.on === "boolean") roster.set(row.peer, row.on);
  const info = status?.roleInfo && typeof status.roleInfo === "object" ? status.roleInfo : {};
  const planner = Array.isArray(status?.planner?.peers) ? { peers: status.planner.peers.map(String) as string[], source: String(status.planner.source ?? "unknown") } : null;
  const ids = new Set([...Object.keys(info), ...roster.keys(), ...(planner?.peers ?? [])]);
  const peers = [...ids].filter(peer => roster.get(peer) !== false || planner?.peers.includes(peer) || (Array.isArray(info[peer]?.flowRoles) && info[peer].flowRoles.includes("conductor"))).sort()
    .map(peer => {
      const rolesKnown = Array.isArray(info[peer]?.flowRoles);
      const roles: string[] = rolesKnown ? info[peer].flowRoles.map(String) : [];
      const rostered = roster.get(peer) ?? null;
      return { peer, roles, rolesKnown, rostered, ...roleDetails(info[peer]), ...(rostered === false ? { readiness: "off roster" } : {}) };
    });
  const fallback = status?.reviewFallback;
  const reviewFallback = fallback && typeof fallback.required === "boolean" ? { required: fallback.required, sameFamily: String(fallback.sameFamily ?? "fallback") } : null;
  return { peers, planner, reviewFallback };
}
/** Pair the retained review settings with the hub version before naming the PR-review path. */
function reviewPolicyLine(view: RolesView, hubVersion?: string): string {
  if (!view.reviewFallback) return "unknown: this hub does not report it; upgrade the running hub";
  let arevReview = false;
  try { arevReview = !!hubVersion && Bun.semver.satisfies(hubVersion, ">=0.58.0"); } catch { arevReview = false; }
  return arevReview ? "AREV; no peer reviewer is assigned automatically" : "unknown: upgrade the running hub to confirm PR-review routing";
}
export function renderRoles(view: RolesView, columns?: number, hubVersion?: string): Span[][] {
  return [
    ...rows(["PEER", "ROLES"], view.peers.map(row => [span(row.peer, peerTone(row.peer), true), span(row.rolesKnown === false ? "unknown" : row.roles.length ? row.roles.join(", ") : "-", row.roles.length ? undefined : "muted")]), columns),
    [],
    ...view.peers.flatMap(row => lines(`${row.peer}: ${roleExplanation(roleDetails(row))}`, columns)),
    ...(view.peers.some(row => row.worker) ? lines("Worker previews leave sessions unchanged. Task eligibility is not evaluated.", columns) : []),
    ...lines("Reviewer is audit-only. Availability does not determine task admission.", columns),
    ...lines(`planner: ${view.planner ? `${view.planner.peers.join(", ") || "nobody"} (${view.planner.source})` : "unknown"}`, columns),
    ...lines(`PR review: ${reviewPolicyLine(view, hubVersion)}`, columns),
  ];
}
export function outputWidth(env: { isTTY: boolean; columns?: number; COLUMNS?: string }): number | undefined {
  if (env.isTTY) return Math.max(80, Number.isFinite(env.columns) ? env.columns! : 80);
  return env.COLUMNS && /^[1-9][0-9]*$/.test(env.COLUMNS) && Number.isSafeInteger(Number(env.COLUMNS)) ? Number(env.COLUMNS) : undefined;
}
interface OutputCell extends Span { atomic?: boolean; items?: string[]; pathItems?: boolean; prefix?: string }
const span = (text: unknown, tone?: Tone, atomic = false): OutputCell => ({ text: String(text ?? ""), ...(tone ? { tone } : {}), ...(atomic ? { atomic: true } : {}) });
const flat = (value: unknown) => terminalText(value).replace(/[\n\t]/g, " ");
const width = (value: string) => Bun.stringWidth(value);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const characters = (value: string) => [...graphemes.segment(value)].map(unit => unit.segment);
const peerTone = (id: string): Tone => peerStyle(id).tone;
const shortId = (id: unknown, columns?: number, full = false) => full || columns === undefined ? String(id) : String(id).slice(0, 8);
function lines(text: string, columns?: number, tone?: Tone, indent = ""): Span[][] {
  return (columns === undefined ? [flat(indent + text)] : wrap(flat(indent + text), columns)).map(text => [span(text, tone)]);
}
/** Prefer path separators while retaining every character; only oversized individual segments use ordinary wrapping, with a cell reserved so the segment's trailing slash rides its last piece. */
function pathChunks(text: string, columns: number): string[] {
  const chunks: string[] = []; let line = "";
  for (const part of text.match(/[^/]+\/?|\//g) ?? []) {
    if (line && width(line + part) > columns) { chunks.push(line); line = ""; }
    if (width(part) > columns) {
      const slash = part.endsWith("/");
      const split = wrap(slash ? part.slice(0, -1) : part, slash ? columns - 1 : columns, 0);
      chunks.push(...split.slice(0, -1)); line = split.at(-1)! + (slash ? "/" : "");
    } else line += part;
  }
  if (line || !chunks.length) chunks.push(line);
  return chunks.flatMap(chunk => wrap(chunk, columns, 0));
}
/** Keep logical list items together before breaking oversized paths or words. A separator trails the item it follows: when an item and its separator do not fit, the item moves to the next line whole (or breaks after a slash, reserving a cell for the separator); the separator never gives, never leads a line, never holds one alone. */
function itemChunks(cell: OutputCell, columns: number): string[] {
  if (!cell.items?.length) return wrap(cell.text, columns, 0);
  const chunks: string[] = []; let line = cell.prefix ?? "";
  for (const [index, item] of cell.items!.entries()) {
    const last = index === cell.items!.length - 1;
    const unit = item + (last ? "" : ",");
    const glue = line && (index || cell.prefix) ? " " : "";
    if (width(line + glue + unit) <= columns) { line += glue + unit; continue; }
    if (line) chunks.push(line);
    const room = last ? columns : columns - 1;
    const split = width(item) <= room ? [item] : cell.pathItems ? pathChunks(item, room) : wrap(item, room, 0);
    // A slashless split keeps three visible graphemes beside its comma when they fit.
    // Rebalance complete units, including combining marks/ZWJ sequences, never UTF-16 halves.
    if (!last && split.length > 1 && !item.includes("/") && characters(split.at(-1)!).filter(unit => width(unit) > 0).length < 3 && split.join("") === item) {
      const units = characters(split.slice(-2).join(""));
      let cut = units.length, visible = 0;
      while (cut > 0 && visible < 3) if (width(units[--cut]!) > 0) visible++;
      const prefix = units.slice(0, cut).join(""), tail = units.slice(cut).join("");
      if (visible === 3 && prefix && width(prefix) <= room && width(tail) <= room) split.splice(-2, 2, prefix, tail);
    }
    if (!last) split[split.length - 1] += ",";
    chunks.push(...split.slice(0, -1)); line = split.at(-1)!;
  }
  if (line || !chunks.length) chunks.push(line);
  return chunks.flatMap(chunk => wrap(chunk, columns, 0));
}
/** Wrap complete cells before handing canonical headers and explicit widths to the shared console table. A column that is "-" on every row is dropped at the top level; a band keeps it, so a narrow render carries the same cells as the unbounded one (#284 round 4). */
function rows(head: string[], data: OutputCell[][], columns?: number, details?: Span[][][], keepDash = false): Span[][] {
  if (!data.length) return [];
  const keep = head.map((_, i) => i).filter(i => keepDash || !data.every(row => flat(row[i]?.text) === "-"));
  head = keep.map(i => head[i]!); data = data.map(row => fitLine(keep.map(i => ({ ...row[i]!, text: flat(row[i]?.text), ...(row[i]?.items ? { items: row[i]!.items!.map(flat), prefix: row[i]!.prefix === undefined ? undefined : flat(row[i]!.prefix) } : {}) })), Infinity));
  const natural = head.map((h, i) => Math.max(width(h), ...data.map(row => width(row[i]!.text))));
  const interleave = (rendered: Span[][], lengths: number[], headerHeight = 1) => {
    if (!details) return rendered;
    let at = headerHeight;
    return [...rendered.slice(0, headerHeight), ...lengths.flatMap((length, i) => { const group = rendered.slice(at, at + length); at += length; return [...group, ...(details[i] ?? [])]; })];
  };
  const renderAtWidths = (widths: number[]) => {
    const lengths: number[] = [];
    const physical = data.flatMap(row => {
      const chunks = row.map((cell, i) => cell.items ? itemChunks(cell, widths[i]!) : head[i] === "ROOT" ? pathChunks(cell.text, widths[i]!) : wrap(cell.text, widths[i]!, 0));
      const length = Math.max(...chunks.map(c => c.length)); lengths.push(length);
      return Array.from({ length }, (_, n) => row.map((cell, i) => ({ ...cell, text: chunks[i]![n] ?? "" })));
    });
    return interleave(table(head, physical, columns ?? Infinity, widths), lengths);
  };
  if (columns === undefined) return interleave(table(head, data, Infinity, natural), data.map(() => 1));
  if (head.length === 1) {
    const size = Math.min(columns, natural[0]!);
    const chunk = (cell: OutputCell) => cell.items ? itemChunks(cell, size) : head[0] === "ROOT" ? pathChunks(cell.text, size) : wrap(cell.text, size, 0);
    const lengths = data.map(row => chunk(row[0]!).length);
    const physical = data.flatMap(row => chunk(row[0]!).map(text => [{ ...row[0]!, text }]));
    return interleave(table(head, physical, columns, [size]), lengths, wrap(head[0]!, size, 0).length);
  }
  const flexible = head.includes("TITLE") ? head.indexOf("TITLE") : head.length - 1;
  // TASKS is not protected: its items stay whole at any width (itemChunks breaks between them), so it wraps
  // before ROOT floors (#284 round 3).
  const protectedColumns = new Set(head.map((h, i) => ["ID", "PROJECT", "TURN", "TASK", "OWNER", "REVIEWER", "AGE", "STAGE", "Q", "!", "REVIEW", "REV", "PEER", "PEERS", "PIDS", "TURNS", "BUSY", "TOKENS", "COUNT", "FIELD", "STATE", "MODE", "LEVEL", "LINK", "CLASS"].includes(h) ? i : -1));
  const words = head.map((_, i) => Math.max(...data.flatMap(row => row[i]!.text.split(/\s+/).map(width))));
  const minimum = head.map((h, i) => Math.max(width(h), protectedColumns.has(i) ? words[i]! : 0,
    Math.max(0, ...data.filter(row => row[i]!.atomic).map(row => width(row[i]!.text))),
    h === "TASKS" ? Math.max(0, ...data.flatMap(row => row[i]!.items?.map((item, j, all) => width(item) + (j < all.length - 1 ? 1 : 0)) ?? [])) : 0));
  // Reserve readable flexible text before a multi-word state consumes the space; atomic words still win.
  // A ROOT column keeps a quarter of a wide table: an item list (TASKS) wraps between its items instead (#284 round 3).
  const pathFloor = head[flexible] === "ROOT" && columns !== undefined && columns > 80 ? Math.floor(columns / 4) : 12;
  if (["TITLE", "CONTEXT", "ROOT", "FILES"].includes(head[flexible]!)) minimum[flexible] = Math.max(minimum[flexible]!, Math.min(natural[flexible]!, pathFloor));
  // A FILES column has no floor of its own: a floor is paid by the time and state cells before the shorter-only
  // comparison below looks at anything, so it would wrap them without the listing getting shorter (#284 round 5).
  // Label/value pairs never become unrelated lists. Narrow values wrap beside their own label.
  if (head[0] === "FIELD" && head[1] === "VALUE" && natural[0]! + minimum[1]! + 2 > columns) {
    if (columns < 12) return [...lines("FIELD  VALUE", columns), ...data.flatMap(row => lines(`${row[0]!.text}: ${row[1]!.text}`, columns, row[1]!.tone))];
    const label = Math.min(natural[0]!, columns - 2 - width(head[1]!));
    return renderAtWidths([label, columns - 2 - label]);
  }
  // Narrow tables become linked bands before an id, peer, age, counter or state word would split.
  if (minimum.reduce((sum, n) => sum + n, 0) + 2 * (head.length - 1) > columns) {
    const bands: number[][] = []; let band = [0];
    for (let i = 1; i < head.length; i++) {
      // Keep a board title with its stage meter: if both cannot fit here, give the title the next band's room.
      const stage = head.indexOf("STAGE");
      const trial = [...band, i, ...(i === flexible && stage > i ? [stage] : [])];
      if (trial.reduce((sum, index) => sum + minimum[index]!, 0) + 2 * (trial.length - 1) > columns) {
        bands.push(band);
        band = minimum[0]! + minimum[i]! + 2 <= columns ? [0] : [];
      }
      band.push(i);
    }
    bands.push(band);
    return bands.flatMap((indices, i) => {
      const part = indices.includes(0)
        ? rows(indices.map(index => head[index]!), data.map(row => indices.map(index => row[index]!)), columns, i === bands.length - 1 ? details : undefined, true)
        : data.flatMap((row, n) => [...rows([head[0]!], [[row[0]!]], columns, undefined, true),
          ...rows(indices.map(index => head[index]!), [indices.map(index => row[index]!)], columns, i === bands.length - 1 && details ? [details[n]!] : undefined, true)]);
      return [...(i ? [[]] : []), ...part];
    });
  }
  const available = columns - 2 * (head.length - 1);
  const widths = natural.map((n, i) => i === flexible ? Math.max(minimum[i]!, Math.min(n, 12)) : Math.max(minimum[i]!, Math.min(n, Math.max(24, Math.floor(columns / 3)))));
  // Whole state phrases have priority too: they shrink to word boundaries only if the other columns need the room.
  for (const i of protectedColumns) if (i >= 0) widths[i] = natural[i]!;
  while (widths.reduce((sum, n) => sum + n, 0) > available) {
    const choices = widths.map((n, i) => ({ i, excess: n - minimum[i]! })).filter(item => item.excess > 0);
    if (!choices.length) break;
    choices.sort((a, b) => Number(b.i === flexible) - Number(a.i === flexible) ||
      Number(protectedColumns.has(a.i)) - Number(protectedColumns.has(b.i)) || b.excess - a.excess);
    widths[choices[0]!.i]!--;
  }
  widths[flexible] = Math.max(minimum[flexible]!, Math.min(natural[flexible]!, available - widths.reduce((sum, n, i) => sum + (i === flexible ? 0 : n), 0)));
  // A flexible FILES column grows toward natural while protected columns give down to their longest word, but only
  // when that makes the listing shorter: both layouts are rendered and the taller one is dropped (#284 round 4).
  if (head[flexible] === "FILES") {
    const grown = [...widths];
    while (grown[flexible]! < natural[flexible]!) {
      const donors = grown.map((n, i) => ({ i, room: i === flexible ? 0 : n - Math.max(minimum[i]!, protectedColumns.has(i) ? words[i]! : 0) })).filter(d => d.room > 0);
      if (!donors.length) break;
      donors.sort((a, b) => b.room - a.room);
      grown[donors[0]!.i]!--; grown[flexible]!++;
    }
    if (grown[flexible]! > widths[flexible]!) {
      const grownRender = renderAtWidths(grown);
      const plainRender = renderAtWidths(widths);
      return grownRender.length < plainRender.length ? grownRender : plainRender;
    }
  }
  return renderAtWidths(widths);
}
/** #784 AC3: ` (active 1, review-wait 2, reserved 0)`; nothing from an older hub that sends no breakdown. */
function wipSplit(value: { active?: number; reviewWait?: number; reserved?: number }): string {
  return [value.active, value.reviewWait, value.reserved].every(n => Number.isSafeInteger(n)) ? ` (active ${value.active}, review-wait ${value.reviewWait}, reserved ${value.reserved})` : "";
}
function detail(label: string, text: unknown, columns?: number, tone?: Tone): Span[][] {
  return lines(`${label}  ${flat(text)}`, columns, tone, "  ");
}
function contextText(p: any, now: number): string {
  const c = p.context;
  if (!c) return "unknown";
  return `${c.used === null || c.used === undefined ? "unknown" : `${Math.round(c.used * 100)}%`}${c.freshness === "stale" ? " stale" : ""}${typeof c.measuredAt === "number" ? ` ${relative(c.measuredAt, now)}` : ""}${c.source ? ` ${c.source}` : ""}`;
}
/**
 * #2274 AC1/AC2: an active turn's own clock beside its last observed activity. The hub's timers say how long a turn has run and what it was
 * last seen doing; neither is progress, so a silent turn reads as unknown instead of as a proved stall, and a queued wait keeps its own row.
 */
function turnProgressText(row: Record<string, any>, now: number): string {
  const { kind, since } = row.activity ?? {};
  const last = typeof kind === "string" && typeof since === "number" ? `last observed ${kind} ${relative(since, now)}` : "last activity unknown";
  return `${relative(row.turnStartedAt, now)}; ${last}`;
}
function bridgeProtocolStatus(data: StatusOutput): string | undefined {
  const { bridgeProtocolFloorLimited, protocolMin, protocolMax } = data;
  if (typeof bridgeProtocolFloorLimited !== "boolean" || !Number.isSafeInteger(protocolMin) || !Number.isSafeInteger(protocolMax)) return;
  return `${protocolMin} to ${protocolMax}${bridgeProtocolFloorLimited ? ` (settings stop at the implemented floor ${protocolMin})` : ""}`;
}
export function renderStatus(data: StatusOutput, columns?: number, now = Date.now(), full = false, ascii = false): Span[][] {
  if (data.roleInfo) data = { ...data, peers: Object.fromEntries(Object.entries(data.peers).map(([peer, value]) => [peer, { ...value, ...data.roleInfo?.[peer] }])) };
  // #1654 T3: the shared header, then a section mark per group. Every detail line below keeps its text, so a search for one still finds it.
  const out: Span[][] = new LayoutReport(columns, ascii).titled("ahub", "Status", [`agent-hub${data.version ? ` ${data.version}` : ""}`, `pid ${data.pid ?? "unknown"}`, `127.0.0.1:${data.controlPort ?? "unknown"}`].filter(Boolean).join("  ")).lines();
  const mark = (name: string, count?: string) => { out.push(...(out.length && out.at(-1)!.length ? [[]] : []), ...new LayoutReport(columns, ascii).section(name, count).lines()); };
  const hubStart = out.length; // the Hub section opens here only if a row below lands in it
  if (data.cwd) out.push(...detail("project", data.cwd, columns));
  const bridgeProtocol = bridgeProtocolStatus(data);
  if (bridgeProtocol) out.push(...detail("bridge protocols", bridgeProtocol, columns));
  if (data.runtimeModelsUnavailable === true) out.push(...lines("Runtime models unavailable: could not read a bounded model catalog; run ahub model list for the cause. For a known peer, use ahub model set <peer> <model> or ahub model clear <peer>; repair storage or reduce the retained peer catalog as indicated before listing again.", columns, "attention"));
  else if (Array.isArray(data.runtimeModels)) out.push(...renderRuntimeModels(data.runtimeModels.map(projectModelStatus).filter((row): row is RuntimeModelStatus => row !== null), columns));
  const timing = data.controlWriteTiming;
  if (full && timing && Object.values(timing).every(value => Number.isSafeInteger(value) && value >= 0)) {
    out.push(...lines(`control writes: active ${timing.active}, slow ${timing.slowRequests}, loop delays ${timing.blockedLoopSamples}, dropped ${timing.droppedActive + timing.droppedLogs + (timing.droppedSpans ?? 0) + (timing.droppedMetadata ?? 0)}, expired ${timing.expiredRequests ?? 0}; timings in hub.log`, columns, timing.slowRequests || timing.blockedLoopSamples ? "attention" : undefined));
  }
  const specs = data.specs;
  if (typeof data.specsUnavailable === "string" && data.specsUnavailable) out.push(...detail("specs", data.specsUnavailable, columns, "attention"));
  else if (specs && [specs.specCount, specs.documents, specs.errors, specs.stale].every(value => Number.isSafeInteger(value) && value >= 0)
    && (specs.specCount > 0 || specs.documents > 0 || specs.errors > 0)) {
    out.push(...lines(`specs: ${specs.specCount} (errors ${specs.errors}, stale ${specs.stale})`, columns, specs.errors || specs.stale ? "attention" : undefined));
    if (specs.truncated) out.push(...lines("specs: report truncated; narrow specs.roots and run ahub specs check", columns, "attention"));
    if (specs.missingBlockHint) out.push(...lines("specs: AGENTS.md has no specs instruction block; read the covering specs before changing their paths", columns, "attention"));
  }
  if (data.daemonRestart) out.push(...detail("daemon version", `${data.daemonRestart.text}: ${data.daemonRestart.next}`, columns, "attention"));
  for (const pending of data.pendingRestart ?? []) out.push(...detail("pending restart", `${pending.key}: ${pending.reason}`, columns, "attention"));
  if (data.mainCheckout) out.push(...detail("main checkout", data.mainCheckout, columns, "attention"));
  for (const drift of data.agentDrift ?? []) out.push(...detail("agent CLI drift", `${drift.id} ${drift.version} ${drift.state}; last receipt ${drift.receipt}`, columns, "attention"));
  if (data.retainedConfig?.length) {
    out.push(...detail("config retained", `${data.retainedConfig.map(row => row.key).join(", ")}; run ahub settings reload`, columns, "attention"));
    for (const pending of data.retainedConfig) out.push(...detail("retained reason", `${pending.key}: ${pending.reason}`, columns, "attention"));
  }
  for (const row of data.schedules ?? []) {
    const when = (at: number) => row.zone ? scheduleWhen(row, at) : new Date(at).toISOString().replace("T", " ").slice(0, 16) + "Z";
    const text = `${row.state === "paused" ? `paused (ahub schedule resume ${row.id}); would be next ${when(row.next)}` : row.state === "scheduled" ? `next ${when(row.next)}` : row.state === "due" ? "due now" : row.state === "waiting" ? `due, waiting for task #${row.task} to close` : "due, held (the hub is stopping or recovering)"}; ${schedulePeriodText(row)}; ${row.class} to ${row.queue}${row.last ? `; last ${when(row.last)}${row.task ? ` as task #${row.task}` : ""}` : "; never run"}${row.coalesced ? `; ${row.coalesced} skipped run${row.coalesced === 1 ? "" : "s"} coalesced` : ""}${row.error ? `; last error: ${row.error}` : ""}`;
    out.push(...detail(`schedule ${row.id}`, text, columns, row.error ? "attention" : undefined));
  }
  if (data.queueBackpressure) {
    const pressure = data.queueBackpressure, policy = pressure.policy;
    out.push(...detail("queue backpressure", `max queued ${policy.max_queued || "disabled"}; max oldest age ${policy.max_oldest_s ? `${policy.max_oldest_s}s` : "disabled"}; explicit assignment overrides only that role`, columns));
    for (const [peer, row] of Object.entries(pressure.peers)) {
      if (row.queued === 0 && !row.blocked) continue;
      const age = typeof row.oldestAgeMs === "number" && Number.isFinite(row.oldestAgeMs) && row.oldestAgeMs >= 0 ? duration(row.oldestAgeMs) : "unknown";
      out.push(...detail(`${peer} queue pressure`, `queued ${row.queued ?? "unknown"}; oldest ${age}${row.blocked ? `; automatic offers held: ${row.reason ?? row.code ?? "unknown"}` : ""}`, columns, row.blocked ? "attention" : undefined));
    }
  }
  for (const stall of data.taskStalls ?? []) out.push(...detail(`task #${stall.task} stalled`, `${stall.cause.kind}${stall.cause.peer ? ` ${stall.cause.peer}` : ""}${stall.cause.dependency ? ` #${stall.cause.dependency}` : ""}: ${stall.cause.code}; ${stallAdvice(stall.task)}`, columns, "attention"));
  for (const offer of data.pendingTaskOffers ?? []) out.push(...detail("task offer", `open ${offer.peer}: task #${offer.task} is waiting for it`, columns, "attention"));
  if (data.memoryProfile) {
    const memory = data.memoryProfile;
    const profile = memory.profile === "generation" ? `generation ${memory.generation?.slice(0, 8) ?? "unknown"}` : memory.profile ?? "unbound";
    out.push(...detail("memory", `${profile}; ${memory.state ?? "unknown"}; agent-mem ${memory.agentMemVersion ?? "unknown"}${memory.skippedRows ? `; malformed legacy rows skipped: ${memory.skippedRows}` : ""}${memory.error ? `; ${memory.error}` : ""}`, columns, memory.state === "unavailable" ? "attention" : undefined));
    const sync = memory.sync;
    out.push(...detail("memory sync", memorySyncLine(sync ?? { state: "unknown" }), columns, sync?.state === "failed" ? "attention" : undefined));
  }
  if (data.memorySettlement && (data.memorySettlement.pending || data.memorySettlement.failed || data.memorySettlement.unresolved)) out.push(...detail("memory settlement", settlementLine(data.memorySettlement), columns, data.memorySettlement.failed || data.memorySettlement.unresolved ? "attention" : undefined));
  if (data.memoryRead?.truncated) out.push(...detail("memory view", `truncated: newest ${data.memoryRead.limit} project candidates considered`, columns, "attention"));
  if (data.planner) out.push(...detail("planner", `${data.planner.peers?.join(", ") || "nobody"} (${data.planner.source ?? "unknown"})${data.planner.source === "automatic" || data.planner.source === "none" ? "; pin it with ahub settings set planner <peer>" : ""}`, columns, data.planner.source === "none" ? "attention" : undefined));
  for (const [id, isolated] of Object.entries(data.ownerIsolation ?? {})) {
    const text = ownerIsolationText(isolated, data.ownerIsolationNotes?.[id]);
    if (text) out.push(...detail(`${id} owner isolation`, text, columns, isolated ? undefined : "attention"));
  }
  if (data.roomsOpening === true) out.push(...lines("rooms: opening; wait for local room storage initialization", columns, "muted"));
  if (data.roomsUnavailable !== undefined) out.push(...lines(roomsUnavailableLine(data.roomsUnavailable), columns, "failure"));
  if (data.deliveryError) out.push(...detail("delivery storage", `${data.deliveryError}; dispatch is stopped`, columns, "failure"));
  for (const [peer, count] of Object.entries(data.deliveryFailures ?? {})) {
    if (Number.isSafeInteger(count) && count > 0) out.push(...detail(`${peer} failed deliveries`, `${count}; next: ahub queue discard --peer ${peer} --state failed`, columns, "attention"));
  }
  if (data.reviewInputHealth) {
    const health = reviewInputHealthLine(data.reviewInputHealth);
    if (health) out.push(...detail("review input provenance", health, columns, data.reviewInputHealth.state === "corrupt" ? "failure" : "attention"));
  }
  for (const pending of data.permissionDefaults ?? []) out.push(...detail("permission default", `${pending.peer}: never-ask from ${pending.source}, stays ask until a person confirms in ahub console`, columns, "attention"));
  for (const crash of data.crash ?? []) out.push(...detail("crash recovery", crash, columns, "attention"));
  for (const warning of data.isolatedChecks?.orphans ?? []) out.push(...detail("isolated check warning", warning, columns, "attention"));
  if (data.piContinuations?.unavailable) out.push(...detail("Pi continuations", piRecoveryWarning(data.piContinuations), columns, "attention"));
  for (const row of data.piContinuations?.held ?? []) out.push(...detail("Pi continuation held", `task #${row.task}, ${row.used} used. Awaiting owner inspection.`, columns, "attention"));
  for (const id of data.isolatedChecks?.unknownReceipts ?? []) out.push(...detail("check receipt", `${id}: unknown; receipt storage unavailable`, columns, "attention"));
  if (data.isolatedChecks?.maintenanceUnavailable) out.push(...detail("check maintenance", "unavailable; saved run outcomes are unchanged", columns, "attention"));
  const s = initialConsoleState(); s.panel = 1; s.peers = data.peers; s.budget = data.budget ?? {};
  const head = Object.values(data.peers).some(p => p.permissionMode && p.permissionMode !== "ask") ? ["PEER", "STATE", "MODE", ...TABLES[1]!.slice(2)] : [...TABLES[1]!];
  head.push("CONTEXT");
  const peerRows = Object.entries(data.peers).map(([id, p]) => {
    const result = cells(s, { id, ...p }, false, now); result[0] = span(id, peerTone(id));
    result.push(span(contextText(p, now))); return result;
  });
  let settling = false;
  const peerDetails = Object.entries(data.peers).map(([id, p]) => {
    const out: Span[][] = [];
    // #1310: the current owner, when the hub reported one. Shown before the standby rows so the owner is never inferred from them. Every value is re-checked here: a pid is a positive integer, a time is
    // finite, and a native session id is shown only when it is a short plain token; anything else is left out rather than cleaned up.
    const owner = p.ownerAttachment;
    if (owner && typeof owner === "object" && Number.isFinite(owner.attachedAt)) {
      const pid = Number.isSafeInteger(owner.ownerPid) && owner.ownerPid > 0 ? `pid ${owner.ownerPid}` : "pid unknown";
      const native = typeof owner.nativeSessionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(owner.nativeSessionId) ? `native session ${owner.nativeSessionId}` : "native session unverified";
      out.push(...detail(`${id} owner`, `${pid}; attached ${relative(owner.attachedAt, now)}; ${native}`, columns, "muted"));
    }
    for (const session of Array.isArray(p.standbySessions) ? p.standbySessions : []) {
      if (!session || typeof session.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session.id)) continue;
      const pid = Number.isSafeInteger(session.pid) && session.pid > 0 ? String(session.pid) : "unknown";
      const since = Number.isFinite(session.since) ? `; waiting ${relative(session.since, now)}` : "";
      out.push(...detail(`${id} standby`, `pid ${pid}; session ${session.id}${since}; ahub peer takeover ${id} ${session.id}`, columns, "attention"));
    }
    if (typeof p.form === "string") out.push(...detail(`${id} form`, p.form, columns));
    if (Array.isArray(p.capableRoles)) out.push(...detail(`${id} capable roles (static ceiling)`, p.capableRoles.join(", ") || "none", columns));
    if (p.capableRoles || p.roleSource) out.push(...detail(`${id} eligibility`, roleExplanation(roleDetails(p)), columns));
    if (p.flowRoles) out.push(...detail(`${id} flow roles`, p.flowRoles.join(", ") || "none", columns));
    if (p.catalogRoles) { out.push(...detail(`${id} catalog roles`, Array.isArray(p.catalogRoles.value) ? p.catalogRoles.value.join(", ") || "none" : "unconfirmed", columns)); if (p.catalogRoles.pending !== undefined) out.push(...detail(`${id} pending roles`, p.catalogRoles.pending.join(", ") || "none", columns, "attention")); }
    if (p.liveAccepted?.length) { settling = true; out.push(...detail("settling", p.liveAccepted.map((v: string) => shortId(v, columns, full)).join(", "), columns, "attention")); }
    if (typeof p.reviewObserverHoldNote === "string" && p.reviewObserverHoldNote) out.push(...detail(`${id} review input`, p.reviewObserverHoldNote, columns, "attention"));
    if (p.heldRows?.length) {
      for (const row of p.heldRows) out.push(...detail("held", `${id}: needs_review ${shortId(row.id, columns, full)}; from ${row.senders.join(",")}; kind ${row.kinds.join(",")}; age ${duration(Math.max(0, now - row.createdAt))}${row.context ? `; ${row.context}` : ""}; ahub queue show ${row.id}`, columns, "failure"));
    } else if (p.heldBy) {
      const note = flat(p.holdNote ?? "");
      const command = `${queueResolveCommand({ id: p.heldBy, peer: id, state: "needs_review" })} (${queueResolveChoices("needs_review")})`;
      const normalized = note.startsWith(`held by needs_review ${p.heldBy}`)
        ? note.replace(`held by needs_review ${p.heldBy}`, `by needs_review ${shortId(p.heldBy, columns, full)}`)
        : `${shortId(p.heldBy, columns, full)}${note ? `: ${note}` : ""}`;
      out.push(...detail("held", `${normalized}${note.includes(`ahub queue resolve ${p.heldBy}`) ? "" : `; ${command}`}`, columns, "failure"));
    }
    if (p.paused) {
      const budgetPause = s.budget[id]?.paused;
      const pauseText = budgetPause ? `budget: ${budgetPause.reason ?? "threshold"}${typeof budgetPause.resetsAt === "number" ? `; resets ${relative(budgetPause.resetsAt, now)}` : "; reset unknown"}`
        : typeof p.paused === "object" ? `${p.paused.by ?? "paused"}${p.paused.reason ? `: ${p.paused.reason}` : ""}${typeof p.paused.at === "number" ? ` ${relative(p.paused.at, now)}` : ""}`
        : flat(p.paused).replace(/^(budget: .*), resets .+$/, "$1; reset unknown");
      out.push(...detail("paused", pauseText, columns, "attention"));
    }
    if (p.attachMode === "channel" || p.attachMode === "tools-only") out.push(...detail("attach", `${p.attachMode}; evidence: ${flat(p.attachEvidence ?? "unknown")}`, columns, p.attachMode === "channel" ? "muted" : "attention"));
    if (p.toolsOnly) out.push(...detail(definitionOf(id)?.attach?.pullOnlyForms?.includes("tui") && p.pullOnly ? "pull-only" : "tools-only", flat(p.toolsOnly).replace(/^(?:tools-only|pull-only):\s*/, ""), columns, "attention"));
    if (p.pullOnly && definitionOf(id)?.attach?.pullOnlyForms?.includes("tui")) out.push(...detail(`${id} last read`, typeof p.lastInboxAt === "number" ? relative(p.lastInboxAt, now) : "never", columns, "muted"));
    const actionPolicy = data.actionPolicyInfo?.[id];
    if (actionPolicy?.note) out.push(...detail(`${id} action policy`, actionPolicy.note, columns, actionPolicy.enforceable ? "muted" : "attention"));
    if (typeof p.reviewerUnavailable === "string" && p.reviewerUnavailable) out.push(...detail("reviewer", flat(p.reviewerUnavailable), columns, "failure")); // #722: the cause class, never a path
    if (p.ownerIsolationNote) out.push(...detail("owner isolation", p.ownerIsolationNote, columns, "attention"));
    if (p.permissionNote || p.permissionSource) out.push(...detail("permission", permissionLine(p), columns, "muted"));
    if (typeof p.preset?.id === "string" && (p.preset.status === "verified" || p.preset.status === "untested")) out.push(...detail("preset", `${p.preset.id} (${p.preset.status})`, columns, p.preset.status === "verified" ? "muted" : "attention")); // #1809
    if (typeof p.recoveryReadiness?.reason === "string") out.push(...detail("recovery", `${p.recoveryReadiness.state === "blocked" ? "blocked" : "no recovery claim"}: ${flat(p.recoveryReadiness.reason)}; crash: ${flat(p.recoveryReadiness.crash)}; planned restart: ${flat(p.recoveryReadiness.planned)}`, columns, "attention"));
    if (typeof p.statusNotice?.message === "string" && p.statusNotice.message) out.push(...detail("status notice", p.statusNotice.message, columns, "attention"));
    if (p.refusedHello && typeof p.refusedHello.at === "number") out.push(...detail("refused hello", `${refusedHelloText(p.refusedHello)}; the owned launch is serving, so ${id} is not detached`, columns, "attention")); // #1795
    if (typeof p.detached?.cause === "string" && p.detached.cause) out.push(...detail("detached", `${p.detached.cause}${typeof p.detached.command === "string" && p.detached.command ? `; relaunch it with ${p.detached.command}` : ""}`, columns, "attention"));
    if (p.requestedModel && p.servedBy && p.requestedModel !== p.servedBy) out.push(...detail("requested model", p.requestedModel, columns));
    if (p.reviewScope === "code" || p.reviewScope === "full") out.push(...detail("review scope", p.reviewScope === "code" ? "code only (cannot run tests or read CI; the merger gates on exact-head CI)" : "full", columns, "muted")); // #852
    if (typeof p.modelSource === "string" && p.modelSource) out.push(...detail("model source", flat(p.modelSource), columns, "muted")); // an extra Jcode instance (#685): names only, never a URL or token
    if (typeof p.importantWaitingSince === "number" && p.importantWaitingNote) out.push(...detail("important waiting", `${p.importantWaitingNote.replace(/^\d+ important messages? waiting/, "important messages waiting")}`, columns, "attention"));
    if (typeof p.oldestQueuedAt === "number") out.push(...detail(`${id} oldest queued`, relative(p.oldestQueuedAt, now), columns, "muted"));
    // #2274 AC1/AC2: an active turn's own clock beside its last observed activity, and a queued wait on its own row, so neither is read as the other and a silent turn is not a proved stall.
    if (typeof p.turnStartedAt === "number") out.push(...detail(`${id} active turn`, turnProgressText(p, now), columns, "muted"));
    if (typeof p.approvalWaitingSince === "number") out.push(...detail(`${id} approval waiting`, relative(p.approvalWaitingSince, now), columns, "attention"));
    return out;
  });
  if (out.length > hubStart) out.splice(hubStart, 0, [], ...new LayoutReport(columns, ascii).section("Hub").lines());
  mark("Peers", peerRows.length ? String(peerRows.length) : undefined);
  if (peerRows.length) out.push(...rows(head, peerRows, columns, peerDetails));
  else out.push(...lines("no peers attached yet (ahub claude | ahub codex | ahub kimi)", columns));
  if (settling) out.push([], ...lines("settling: the adapter has not confirmed these deliveries yet (Claude: reply or hub_delivery_done). Task state is independent.", columns, "muted"));
  if (data.taskWip) for (const [peer, value] of Object.entries(data.taskWip)) out.push(...detail(`${peer} planner WIP`, `${value.wip}/${value.wipLimit}${wipSplit(value)}`, columns));
  if (data.models?.backends?.length) {
    mark("Models", String(data.models.backends.length));
    out.push(...rows(["MODEL", "STATE", "ACTIVE", "REQUESTED", "ACTUAL", "PROVIDER"], data.models.backends.map(b => [span(backendLabel(b)), span(b.state ?? "unknown", stateTone(b.state ?? "")), span(b.active || "-"), span(b.requestedModel ?? "-"), span(b.actualModel ?? "-"), span(b.provider ?? "-")]), columns));
    for (const b of data.models.backends) for (const [key, label] of [["coolingUntil", "cooling"], ["failingUntil", "dispatch held"]]) if (b[key!]) { const at = Date.parse(b[key!]); out.push(...detail(`${backendLabel(b)} ${label}`, `${Number.isFinite(at) ? relative(at, now) : "unknown"}${key === "coolingUntil" && typeof b.failures === "number" ? ` after ${b.failures} failures` : key === "failingUntil" ? "; no load moves until then" : ""}`, columns, "attention")); }
  }
  const counts = Object.entries(data.tasks ?? {}).map(([state, count]) => `${count} ${state}`).join(", ");
  if (counts) { mark("Tasks"); out.push(...lines(`TASKS  ${counts} (ahub board)`, columns)); }
  if (data.personRun?.length) out.push(...lines(`WAITING ON YOU  ${data.personRun.map(id => `#${id}`).join(", ")} (person-run: no agent is offered it; ahub backlog list)`, columns, "attention"));
  return out;
}
/** One thing on `ahub status` that needs action: a marker, the finding, and the exact next command when the fix is known. */
interface AttentionItem { marker: "fail" | "warn"; text: string; next?: string }
/**
 * CLI output standard v1: every item of the status data that needs a person or an agent to act, in one list. Facts stay out; a row that is only information
 * is not here. A next step is given only where the command is complete and copyable (no placeholder), never invented.
 */
// used-by: test/status-default-view.test.ts
export function statusAttention(data: StatusOutput, now = Date.now()): AttentionItem[] {
  const items: AttentionItem[] = [];
  const add = (marker: AttentionItem["marker"], text: string, next?: string) => { items.push({ marker, text: flat(text), ...(next ? { next } : {}) }); };
  if (data.runtimeModelsUnavailable === true) add("warn", "runtime models unavailable: could not read a bounded model catalog", "ahub model list");
  const specs = data.specs;
  if (specs && [specs.errors, specs.stale].every(value => Number.isSafeInteger(value) && value >= 0) && (specs.errors || specs.stale)) add("warn", `specs: ${specs.errors} errors, ${specs.stale} stale`, "ahub specs check");
  if (specs?.truncated) add("warn", "specs: report truncated; narrow specs.roots", "ahub specs check");
  if (specs?.missingBlockHint) add("warn", "specs: AGENTS.md has no specs instruction block");
  if (data.daemonRestart) add("warn", data.daemonRestart.text, data.daemonRestart.next);
  for (const pending of data.pendingRestart ?? []) add("warn", `restart pending: ${pending.key}: ${pending.reason}`, "ahub restart --dry-run");
  if (data.mainCheckout) add("warn", `main checkout: ${data.mainCheckout}`);
  // Only a refused version needs action. A trusted one is already accepted (the command would repeat what was done) and an in-line one is within policy: both are facts, shown as a count on the Hub row.
  for (const drift of data.agentDrift ?? []) if (drift.state === "refused") add("warn", `agent CLI ${drift.id} ${drift.version} is refused`, `ahub agents trust ${drift.id} ${drift.version}`);
  if (data.retainedConfig?.length) add("warn", `config retained: ${data.retainedConfig.map(row => row.key).join(", ")}`, "ahub settings reload");
  for (const row of data.schedules ?? []) if (row.error) add("warn", `schedule ${row.id}: ${row.error}`, "ahub schedule list");
  for (const [peer, row] of Object.entries(data.queueBackpressure?.peers ?? {})) if (row.blocked) add("warn", `${peer} queue pressure: automatic offers held: ${row.reason ?? row.code ?? "unknown"}`, `ahub queue list --peer ${peer}`);
  for (const stall of data.taskStalls ?? []) add("warn", `task #${stall.task} stalled: ${stall.cause.kind}${stall.cause.peer ? ` ${stall.cause.peer}` : ""}${stall.cause.dependency ? ` #${stall.cause.dependency}` : ""}: ${stall.cause.code}`, `ahub task show ${stall.task}`);
  for (const offer of data.pendingTaskOffers ?? []) add("warn", `task #${offer.task} is waiting for ${offer.peer}`, `ahub task show ${offer.task}`);
  if (data.memoryProfile?.state === "unavailable") add("warn", `memory unavailable${data.memoryProfile.error ? `: ${data.memoryProfile.error}` : ""}`, "ahub doctor");
  if (data.memoryProfile?.sync?.state === "failed") add("warn", `memory sync failed: ${memorySyncLine(data.memoryProfile.sync)}`, "ahub doctor");
  if (data.memorySettlement?.unresolved) add("warn", `memory settlement unresolved for ${data.memorySettlement.unresolved} task${data.memorySettlement.unresolved === 1 ? "" : "s"}: ${settlementLine(data.memorySettlement)}`, "ahub status");
  if (data.memoryRead?.truncated) add("warn", `memory view truncated: newest ${data.memoryRead.limit} project candidates considered`);
  if (data.planner?.source === "none") add("warn", "no planner is configured", "ahub roles");
  for (const [id, isolated] of Object.entries(data.ownerIsolation ?? {})) { const text = ownerIsolationText(isolated, data.ownerIsolationNotes?.[id]); if (text && !isolated) add("warn", `${id} owner isolation: ${text}`); }
  if (data.roomsUnavailable !== undefined) add("fail", roomsUnavailableLine(data.roomsUnavailable));
  if (data.deliveryError) add("fail", `delivery storage: ${data.deliveryError}; dispatch is stopped`, "ahub doctor");
  for (const [peer, count] of Object.entries(data.deliveryFailures ?? {})) if (Number.isSafeInteger(count) && count > 0) add("warn", `${peer} has ${count} failed deliver${count === 1 ? "y" : "ies"}`, `ahub queue discard --peer ${peer} --state failed`);
  if (data.reviewInputHealth) { const health = reviewInputHealthLine(data.reviewInputHealth); if (health) add(data.reviewInputHealth.state === "corrupt" ? "fail" : "warn", `review input provenance: ${health}`); }
  for (const pending of data.permissionDefaults ?? []) add("warn", `permission default: ${pending.peer} never-ask from ${pending.source} stays ask until a person confirms`, "ahub console");
  for (const crash of data.crash ?? []) add("warn", `crash recovery: ${crash}`);
  for (const warning of data.isolatedChecks?.orphans ?? []) add("warn", `isolated check: ${warning}`);
  if (data.piContinuations?.unavailable) add("warn", "Pi continuations " + piRecoveryWarning(data.piContinuations));
  for (const row of data.piContinuations?.held ?? []) add("warn", `Pi continuation held for task #${row.task}, ${row.used} used. Awaiting owner inspection.`);
  for (const id of data.isolatedChecks?.unknownReceipts ?? []) add("warn", `check receipt ${id}: unknown; receipt storage unavailable`);
  if (data.isolatedChecks?.maintenanceUnavailable) add("warn", "check maintenance unavailable; saved run outcomes are unchanged");
  for (const warning of data.attentionItems ?? []) {
    if (warning.kind !== "budget" || warning.level !== "watch" || typeof warning.peer !== "string"
      || !/^[a-z0-9][a-z0-9-]*$/.test(warning.peer) || typeof warning.id !== "string"
      || !["5h", "week", "tokens"].includes(warning.id) || typeof warning.until !== "number" || warning.until < now) continue;
    add("warn", `${warning.peer} ${warning.id} quota is projected to run out ${relative(warning.until, now)}`, attentionCommand(warning));
  }
  for (const [id, p] of Object.entries(data.peers)) {
    for (const session of Array.isArray(p.standbySessions) ? p.standbySessions : []) {
      if (!session || typeof session.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(session.id)) continue;
      add("warn", `${id} has a standby session waiting${Number.isFinite(session.since) ? ` ${relative(session.since, now)}` : ""}`, `ahub peer takeover ${id} ${session.id}`);
    }
    if (typeof p.reviewObserverHoldNote === "string" && p.reviewObserverHoldNote) add("warn", `${id} review input: ${p.reviewObserverHoldNote}`);
    if (p.heldRows?.length) for (const row of p.heldRows) add("fail", `${id}: a delivery is held for review (from ${row.senders.join(",")}; ${duration(Math.max(0, now - row.createdAt))} old)`, `ahub queue show ${row.id}`);
    else if (p.heldBy) add("fail", `${id}: a delivery is held for review${p.holdNote ? `: ${flat(p.holdNote)}` : ""}`, `${queueResolveCommand({ id: p.heldBy, peer: id, state: "needs_review" })}`);
    if (p.paused) {
      const budgetPause = data.budget?.[id]?.paused;
      const text = budgetPause ? `budget: ${budgetPause.reason ?? "threshold"}${typeof budgetPause.resetsAt === "number" ? `; resets ${relative(budgetPause.resetsAt, now)}` : "; reset unknown"}`
        : typeof p.paused === "object" ? `${p.paused.by ?? "paused"}${p.paused.reason ? `: ${p.paused.reason}` : ""}` : flat(p.paused);
      add("warn", `${id} is paused (${text})`, budgetPause ? attentionCommand({ kind: "budget", level: "watch", peer: id }) : `ahub resume ${id}`);
    }
    if (typeof p.reviewerUnavailable === "string" && p.reviewerUnavailable) add("fail", `${id} reviewer unavailable: ${flat(p.reviewerUnavailable)}`);
    if (p.ownerIsolationNote) add("warn", `${id} owner isolation: ${p.ownerIsolationNote}`);
    if (typeof p.statusNotice?.message === "string" && p.statusNotice.message) add("warn", `${id}: ${p.statusNotice.message}`);
    // #1668: the hub refused a hub-tools hello because a server the hub did not start is serving that peer's socket; the hub already knows the launch that ends it.
    // #1795: a stray process, not a detached peer. #1798: a read-only next step, the process row when its pid is known.
    if (p.refusedHello && typeof p.refusedHello.at === "number") add("warn", `${id}: ${refusedHelloText(p.refusedHello)}`, typeof p.refusedHello.pid === "number" && Number.isSafeInteger(p.refusedHello.pid) ? `ps -p ${p.refusedHello.pid} -o pid,command` : "ahub status");
    const hubPeer = data.hubCheck?.peers?.find((row: { id: string }) => row.id === id);
    const queuedText = hubPeer && Number(hubPeer.queued) > 0 ? `; ${hubPeer.queued} queued` : "";
    if (typeof p.detached?.cause === "string" && p.detached.cause) add("warn", `${id} is detached: ${p.detached.cause}${queuedText}`, typeof p.detached.command === "string" ? p.detached.command : undefined);
    // #1798: a link weaker than expected is Attention, with its evidence value, the queued count and the full next step (detached has its own item above).
    else if (hubPeer && hubPeer.ok === false && hubPeer.observed !== "pending" && hubPeer.observed !== "detached") add("warn", `${id}: ${flat(String(hubPeer.observed))} link (evidence: ${flat(String(hubPeer.evidence))})${queuedText}`, typeof hubPeer.nextStep === "string" ? hubPeer.nextStep : undefined);
    if (typeof p.importantWaitingSince === "number" && p.importantWaitingNote) add("warn", `${id}: ${String(p.importantWaitingNote)}`, `ahub queue list --peer ${id}`);
    const actionPolicy = data.actionPolicyInfo?.[id];
    if (actionPolicy?.note && !actionPolicy.enforceable) add("warn", `${id} action policy: ${actionPolicy.note}`);
  }
  for (const b of data.models?.backends ?? []) for (const [key, label] of [["coolingUntil", "cooling"], ["failingUntil", "dispatch held"]] as const) {
    if (!b[key]) continue; const at = Date.parse(b[key]);
    add("warn", `${backendLabel(b)} ${label}${Number.isFinite(at) ? ` until ${relative(at, now)}` : ""}`);
  }
  // The documented line (docs/operations.md, person-run legs): its words are kept so a person searching status for it still finds it.
  if (data.personRun?.length) add("warn", `WAITING ON YOU  ${data.personRun.map(id => `#${id}`).join(", ")} (person-run: no agent is offered it)`, "ahub backlog list");
  return items;
}
/**
 * `ahub status` as CLI output standard v1 reads it: a header, an Attention section (every item that needs action, marked, with its next command), then the hub,
 * the peers and the tasks. Everything else the older view printed stays in `renderStatus`, behind `--verbose` and `--full`. `columns` undefined is a pipe: no wrap.
 */
export function renderStatusDefault(data: StatusOutput, columns?: number, now = Date.now(), ascii = false): Span[][] {
  if (data.roleInfo) data = { ...data, peers: Object.fromEntries(Object.entries(data.peers).map(([peer, value]) => [peer, { ...value, ...data.roleInfo?.[peer] }])) };
  const report = new LayoutReport(columns, ascii).titled("ahub", "Status", [data.version, data.pid !== undefined ? `pid ${data.pid}` : undefined, data.controlPort !== undefined ? `127.0.0.1:${data.controlPort}` : undefined].filter(Boolean).join("  "));
  const attention = statusAttention(data, now);
  report.section("Attention", attention.length ? plural(attention.length, "item") : undefined);
  if (!attention.length) report.bullet("ok", "nothing needs attention");
  for (const item of attention) { report.bullet(item.marker, item.text); if (item.next) report.next(item.next); }
  const hub: [string, unknown][] = [["version", data.version ?? "unknown"], ["pid", data.pid ?? "unknown"], ["control", `127.0.0.1:${data.controlPort ?? "unknown"}`], ["project", data.cwd ?? ""]];
  const bridgeProtocol = bridgeProtocolStatus(data);
  if (bridgeProtocol) hub.push(["bridge protocols", bridgeProtocol]);
  if (data.planner) hub.push(["planner", `${data.planner.peers?.join(", ") || "nobody"} (${data.planner.source ?? "unknown"})`]);
  if (data.memoryProfile) hub.push(["memory", `${data.memoryProfile.profile === "generation" ? `generation ${data.memoryProfile.generation?.slice(0, 8) ?? "unknown"}` : data.memoryProfile.profile ?? "unbound"}; ${data.memoryProfile.state ?? "unknown"}`]);
  const specs = data.specs;
  if (typeof data.specsUnavailable === "string" && data.specsUnavailable) hub.push(["specs", data.specsUnavailable]);
  else if (specs && [specs.specCount, specs.documents, specs.errors, specs.stale].every(value => Number.isSafeInteger(value) && value >= 0) && (specs.specCount > 0 || specs.documents > 0 || specs.errors > 0)) hub.push(["specs", `${specs.specCount} (errors ${specs.errors}, stale ${specs.stale})`]);
  const outside = (data.agentDrift ?? []).filter(row => row.state !== "refused");
  if (outside.length) hub.push(["agent CLIs", `${outside.length} outside the verified version, already accepted (ahub agents)`]);
  if (data.schedules?.length) hub.push(["schedules", plural(data.schedules.length, "schedule")]);
  report.section("Hub").kv(hub);
  const peers = Object.entries(data.peers);
  const s = initialConsoleState(); s.panel = 1; s.peers = data.peers; s.budget = data.budget ?? {};
  const head = peers.some(([, p]) => p.permissionMode && p.permissionMode !== "ask") ? ["PEER", "STATE", "MODE", ...TABLES[1]!.slice(2)] : [...TABLES[1]!];
  head.push("CONTEXT");
  const peerRows = peers.map(([id, p]) => { const result = cells(s, { id, ...p }, false, now); result[0] = span(id, peerTone(id)); result.push(span(contextText(p, now))); return result; });
  report.section("Peers", peers.length ? `${peers.length}` : undefined);
  if (peerRows.length) report.append(rows(head, peerRows, columns));
  else report.note("no peers attached yet (ahub claude | ahub codex | ahub kimi)");
  // Plain keys under each peer: the peer is the heading, so a key never repeats its name (`form`, not `claude form`).
  for (const [id, p] of peers) {
    const facts: [string, unknown][] = [];
    if (typeof p.form === "string") facts.push(["form", p.form]);
    if (p.flowRoles) facts.push(["flow roles", p.flowRoles.join(", ") || "none"]);
    if (Array.isArray(p.capableRoles)) facts.push([p.roleSource ? "static ceiling" : "capable roles", p.capableRoles.join(", ") || "none"]);
    if (p.roleSource || p.eligibleRoles) facts.push(["eligibility", roleExplanation(roleDetails(p))]);
    else if (p.capableRoles) facts.push(["eligibility", "unknown (capable roles show the static ceiling only)"]);
    if (p.catalogRoles && Array.isArray(p.catalogRoles.value) && p.catalogRoles.value.length) facts.push(["catalog roles", p.catalogRoles.value.join(", ")]);
    // #2339: the same declared reading the full view names, so the terse view cannot state a different boundary.
    if (p.permissionNote || p.permissionSource) facts.push(["permission", permissionLine(p)]);
    if (typeof p.oldestQueuedAt === "number") facts.push(["oldest queued", relative(p.oldestQueuedAt, now)]);
    // #2274 AC1: the turn's clock beside its last observed activity, and its approval wait, so an operator reads a long active turn apart from a silent one.
    if (typeof p.turnStartedAt === "number") facts.push(["active turn", turnProgressText(p, now)]);
    if (typeof p.approvalWaitingSince === "number") facts.push(["approval waiting", relative(p.approvalWaitingSince, now)]);
    if (!facts.length) continue;
    report.append([[{ text: `  ${id}`, tone: peerTone(id) }]]).kv(facts, 4);
  }
  const counts = Object.entries(data.tasks ?? {});
  report.section("Tasks", counts.length ? `${counts.reduce((sum, [, n]) => sum + n, 0)}` : undefined);
  if (counts.length) report.kv(counts.map(([state, n]) => [state, n] as const));
  else report.note("no tasks");
  if (data.taskWip && Object.keys(data.taskWip).length) report.kv([["planner WIP", Object.entries(data.taskWip).map(([peer, value]) => `${peer} ${value.wip}/${value.wipLimit}${wipSplit(value)}`).join("; ")]]);
  report.note("ahub board lists them; ahub status --verbose shows every detail", "hint");
  return report.lines();
}
// #724: short next-step codes for the compact board, keyed on the blocker texts of src/hub/sdlc.ts; the full advice stays in --full and ahub task show.
const STAGE_CODES: [string, string][] = [["issue identity missing", "issue?"], ["PR identity missing", "PR?"], ["PR is not open", "PR closed"], ["current PR evidence unknown", "PR state?"],
  ["required check", "CI?"], ["local gate", "gate?"], ["current head has not been reviewed", "review?"], ["GitHub review approval", "approval?"], ["review requests", "requests?"],
  ["review threads", "threads?"], ["open important review findings", "findings"], ["person may inspect merge readiness", "ready"]];
// used-by: test/board-compact.test.ts
// #2395: a list row's blocker text is not evidence about the PR, so the code says which read it was: not read here, or the read failed. An observed read keeps the gate's own code.
export function stageCode(next: string, evidenceRead?: EvidenceRead): string {
  if (evidenceRead !== "observed" && next.startsWith("current PR evidence unknown")) return evidenceRead === "unavailable" ? "PR failed" : "PR unread";
  const known = STAGE_CODES.find(([prefix]) => next.startsWith(prefix));
  return known ? known[1] : width(next) <= 12 ? next : characters(next).slice(0, 9).join("") + "...";
}
const BOARD_LEGEND = "STAGE: [#---] SDLC progress, stage: next step. issue? no issue, PR? no PR, PR unread PR not read here (ahub sdlc status <id> reads it), PR failed PR read failed, CI? checks, review? not reviewed, threads? open threads. Full advice: ahub board --full.";
const ellipsis = (text: string, room: number) => width(text) <= room ? text : room <= 3 ? ".".repeat(Math.max(0, room)) : (() => { let out = ""; for (const unit of characters(text)) { if (width(out + unit) > room - 3) break; out += unit; } return out + "..."; })();
/**
 * #399: `ahub backlog list` as a table: one line per card, by rank (unranked last) then id. With a width, TITLE goes last and is
 * cut like the compact board, and AGE then CLASS give way first on a narrow terminal; without one (piped) or with full, titles are whole.
 */
export function renderBacklog(cards: any[], columns?: number, now = Date.now(), full = false): Span[][] {
  if (!cards.length) return [[span("no backlog cards")]];
  const sorted = [...cards].sort((a, b) => (typeof a.rank === "number" ? a.rank : Infinity) - (typeof b.rank === "number" ? b.rank : Infinity) || a.id - b.id);
  let names = ["RANK", "ID", "PRI", "RESERVED", "AFTER", "CLASS", "AGE", "TITLE"];
  let table: OutputCell[][] = sorted.map(card => {
    const deps: number[] = Array.isArray(card.deps) ? card.deps : [];
    return [span(typeof card.rank === "number" ? card.rank : "-", "muted", true), span(`#${card.id}`, "info", true), span(typeof card.priority === "number" ? `P${card.priority}` : "-", undefined, true),
      span(card.needsPerson === true ? `${card.reserved ?? ""}${card.reserved ? " " : ""}(person)` : card.reserved ?? "-", card.needsPerson === true ? "attention" : peerTone(card.reserved ?? ""), true), span(deps.length ? (full || columns === undefined ? deps.map(id => `#${id}`).join(",") : `#${deps[0]}${deps.length > 1 ? `,+${deps.length - 1}` : ""}`) : "-", undefined, true), span(card.class ?? "-", undefined, true),
      span(typeof card.created === "number" ? duration(now - card.created) : "-", "muted", true), span(flat(card.title))];
  });
  if (!full && columns !== undefined) {
    const drop = (name: string) => { const at = names.indexOf(name); if (at < 0) return; names = names.filter((_, i) => i !== at); table = table.map(row => row.filter((_, i) => i !== at)); };
    const room = () => columns - names.reduce((sum, name, i) => name === "TITLE" ? sum : sum + Math.max(width(name), ...table.map(row => width(flat(row[i]!.text)))), 0) - 2 * (names.length - 1);
    const want = Math.min(30, Math.max(...table.map(row => width(row[row.length - 1]!.text))));
    for (const name of ["AGE", "CLASS", "PRI"]) if (room() < want) drop(name);
    const titleRoom = Math.max(5, room());
    table = table.map(row => [...row.slice(0, -1), { ...row[row.length - 1]!, text: ellipsis(row[row.length - 1]!.text, titleRoom) }]);
  }
  const owners = new Map<string, number>();
  const person = sorted.filter(card => card.needsPerson === true);
  for (const card of sorted.filter(card => card.needsPerson !== true)) owners.set(card.reserved ?? "unreserved", (owners.get(card.reserved ?? "unreserved") ?? 0) + 1);
  const summary = `${plural(sorted.length, "backlog card")}; reserved: ${[...owners].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([owner, n]) => `${owner} ${n}`).join(", ") || "none"}`
    + (person.length ? `; waiting on you: ${person.map(card => `#${card.id}`).join(", ")} (a person-run leg; no agent is offered it)` : "");
  return [...rows(names, table, columns), [], ...lines(summary, columns)];
}
/** #724: one line per task. TITLE goes last and is cut to the room left; at a narrow width REVIEWER, CLASS and AGE give way first. */
/** #604: a task another project handed over says so on the board: the project id and the peer, both ids and nothing a handoff wrote. */
const handoffMark = (task: any): string => task?.handoffOrigin ? `  (handed off from ${String(task.handoffOrigin.projectId).slice(0, 24)} by ${String(task.handoffOrigin.peer).slice(0, 32)})` : "";
function compactBoard(tasks: any[], data: OutputCell[][], columns: number, staged: boolean): Span[][] {
  const head = ["ID", "STATE", "OWNER", "REVIEWER", "CLASS", "AGE", "AFTER", ...(staged ? ["STAGE"] : []), "TITLE"];
  let table = tasks.map((task, i) => {
    const row = data[i]!, deps: number[] = task.deps ?? [];
    const after = deps.length ? `#${deps[0]}${deps.length > 1 ? `,+${deps.length - 1}` : ""}` : "-";
    const meter = /^\[[^\]]*\](?: cancelled)?/.exec(row[7]?.text ?? "")?.[0] ?? "[----]";
    const displayStage = task.lifecycle?.display?.stage ?? task.lifecycle?.stage;
    const displayNext = task.lifecycle?.display?.next ?? task.lifecycle?.next;
    const evidenceRead = task.lifecycle?.display?.evidenceRead;
    const stage = task.lifecycle ? `${meter} ${displayStage}: ${stageCode(String(displayNext ?? ""), evidenceRead)}` : meter;
    const short = task.lifecycle ? `${meter} ${stageCode(String(displayNext ?? ""), evidenceRead)}` : meter;
    return [row[0]!, row[1]!, row[2]!, row[3]!, row[4]!, row[5]!, span(after, undefined, true), ...(staged ? [{ ...span(stage, row[7]!.tone, true), short }] : []), span(`${flat(task.title)}${handoffMark(task)}`)];
  });
  let names = [...head];
  const drop = (name: string) => { const at = names.indexOf(name); if (at < 0) return; names = names.filter((_, i) => i !== at); table = table.map(row => row.filter((_, i) => i !== at)); };
  for (const name of [...names]) if (name !== "TITLE" && table.every(row => flat(row[names.indexOf(name)]?.text) === "-")) drop(name);
  const room = () => { const t = names.indexOf("TITLE"); return columns - names.reduce((sum, name, i) => i === t ? sum : sum + Math.max(width(name), ...table.map(row => width(flat(row[i]!.text)))), 0) - 2 * (names.length - 1); };
  const want = Math.min(30, Math.max(...table.map(row => width(row[row.length - 1]!.text))));
  for (const name of ["REVIEWER", "CLASS", "AGE", "STAGE"]) if (room() < want) {
    // STAGE is never dropped: it falls back to the meter and the code, the stage name being the meter's position.
    if (name !== "STAGE") drop(name);
    else { const at = names.indexOf("STAGE"); if (at >= 0) table = table.map(row => row.map((cell, i) => i === at ? { ...cell, text: (cell as OutputCell & { short?: string }).short ?? cell.text } : cell)); }
  }
  // Still too narrow (a long instance id as OWNER): AFTER gives way, then OWNER is cut, so the row never becomes linked bands.
  if (room() < 8) drop("AFTER");
  const owner = names.indexOf("OWNER");
  if (room() < 8 && owner >= 0) { const cut = Math.max(5, Math.max(...table.map(row => width(flat(row[owner]!.text)))) - (8 - room())); table = table.map(row => row.map((cell, i) => i === owner ? { ...cell, text: ellipsis(flat(cell.text), cut) } : cell)); }
  const titleRoom = Math.max(5, room());
  // A PII row keeps its whole "ahub task show" hint when 8 columns of title remain; the cut title is never wrapped.
  table = table.map((row, i) => { const pii = `  (ahub task show ${tasks[i].id})`, hint = tasks[i].signals?.includes("pii") && titleRoom - width(pii) >= 8 ? pii : ""; return [...row.slice(0, -1), { ...row[row.length - 1]!, text: ellipsis(row[row.length - 1]!.text, Math.max(4, titleRoom - width(hint))) + hint }]; });
  return rows(names, table, columns);
}
export function renderBoard(tasks: any[], columns?: number, now = Date.now(), full = false, allTasks: any[] | null = tasks): Span[][] {
  if (!tasks.length) return [[span("no tasks")]];
  const s = initialConsoleState(); s.panel = 3; s.tasks = tasks;
  // A clipped title must not hide the reason there is no owner.
  const holds = tasks.flatMap(task => task.handoffTriage ? lines(`#${task.id} ${task.handoffTriage}`, columns, "attention") : []);
  const stages = allTasks === null ? undefined : new Map(taskProgress(boardColumnContext(tasks, allTasks)).stages.map(stage => [stage.id, stage]));
  const counts = [...new Set(tasks.map(task => task.state))].map(state => `${tasks.filter(task => task.state === state).length} ${state}`).join(", ");
  if (!full && columns !== undefined) {
    const data = tasks.map(task => { const row = cells(s, task, false, now, stages); row[2] = span(row[2]!.text, peerTone(task.owner ?? "")); row[3] = span(row[3]!.text, peerTone(task.reviewer ?? "")); return row; });
    return [...compactBoard(tasks, data, columns, allTasks !== null), ...holds, [], ...lines(`${plural(tasks.length, "task")}: ${counts}`, columns), ...(allTasks !== null ? lines(BOARD_LEGEND, columns, "muted") : [])];
  }
  const data = tasks.map(task => {
    // #2395: this row wraps at the width, so its next step may name the command a clipped cell would cut in half.
    const row = cells(s, task, false, now, stages, true);
    row[2] = span(row[2]!.text, peerTone(task.owner ?? ""));
    row[3] = span(row[3]!.text, peerTone(task.reviewer ?? ""));
    row[6] = span(`${task.title}${handoffMark(task)}${task.deps?.length ? `  after ${task.deps.map((id: number) => `#${id}`).join(", ")}` : ""}${task.signals?.includes("pii") ? `  (ahub task show ${task.id})` : ""}`);
    if (allTasks === null) row.pop();
    return row;
  });
  return [...rows(allTasks === null ? TABLES[3]!.slice(0, -1) : [...TABLES[3]!], data, columns), ...holds, [], ...lines(`${plural(tasks.length, "task")}: ${counts}`, columns)];
}
export function renderBudget(data: BudgetOutput, columns?: number, now = Date.now(), _full = false): Span[][] {
  const out: Span[][] = [];
  if (data.review) out.push(...detail("Reviewer admission", data.review.rule, columns));
  // KIND names what the number is (#285): the provider's own (native), tokens the hub counted against a ceiling (count), or a person's (manual).
  // A window without a kind, from an older hub, is classified by `windowKind`. A fresh window that does not gate says so in STATE.
  // #1513 AC2: LEFT and REACHES are the same fields the dashboard and the console render, from the same window view.
  const windows = Object.entries(data.budget).flatMap(([peer, b]) => (b.windows ?? []).map((w: any) => [span(peer, peerTone(peer)), span(w.id), span(`${Math.round(w.used * 100)}%`, "number"),
    span(typeof w.left === "number" ? `${Math.round(w.left * 100)}%` : "unknown", typeof w.left === "number" ? "number" : "muted"),
    span(typeof w.resetsAt === "number" ? relative(w.resetsAt, now) : "-", "muted"),
    span(w.projection ? projectionText(w.projection, at => relative(at, now)) : "unknown", w.projection?.state === "projected" ? undefined : "muted"),
    span(windowKind({ id: w.id, source: w.source ?? "", kind: w.kind }), "muted"), span(w.source ?? "unknown", "muted"), span(typeof w.at === "number" ? relative(w.at, now) : "unknown", "muted"), span(w.stale ? "stale" : w.superseded ? "info only" : "fresh", w.stale ? "attention" : undefined)]));
  if (windows.length) out.push(...rows(["PEER", "WINDOW", "USED", "LEFT", "RESETS", "REACHES", "KIND", "SOURCE", "MEASURED", "STATE"], windows, columns));
  else if (!data.peers?.length) out.push(...lines(`no quota readings yet (gate ${data.gate ?? "unknown"}). Sources: Codex rate limits, Claude's status line (ahub claude), ahub budget set.`, columns));
  // A peer with no number says why, in its own line, so a peer without quota is not mistaken for one that has not reported.
  for (const note of data.peers ?? []) out.push(...detail(note.peer, note.note, columns, peerTone(note.peer)));
  for (const [peer, b] of Object.entries(data.budget)) if (b.paused) out.push(...detail(`paused ${peer}`, `${b.paused.reason ?? "budget"}${typeof b.paused.resetsAt === "number" ? `; resumes ${relative(b.paused.resetsAt, now)}` : ""}`, columns, "attention"));
  for (const [peer, b] of Object.entries(data.budget)) {
    // An account key (`claude:default`) is not a peer id: the hub names a member peer of that account in `renewPeer` (#1952).
    const target = /^[a-z0-9][a-z0-9-]*$/.test(peer) ? peer : typeof b.renewPeer === "string" && /^[a-z0-9][a-z0-9-]*$/.test(b.renewPeer) ? b.renewPeer : undefined;
    if (b.renewable !== true || !target || !(b.paused || b.warnings?.length)) continue;
    out.push(...detail("Same account after resetting its quota", `ahub budget renew ${target} --reset`, columns));
    out.push(...detail("After switching accounts", `ahub budget renew ${target} --switched`, columns));
  }
  for (const [peer, b] of Object.entries(data.budget)) {
    const info = b.paused ? quotaAccountReading(b.accountUsage) : undefined;
    if (!info) continue;
    const parts: string[] = [];
    if (info.resetCreditsAvailable !== undefined) {
      const expiry = info.resetCreditsExpireAt !== undefined ? `expires ${new Date(info.resetCreditsExpireAt).toISOString().split("T")[0]}`
        : info.resetCreditsExpiryKnown ? "no expiry" : "expiry unknown";
      parts.push(`${plural(info.resetCreditsAvailable, "reset credit")} available${info.resetCreditsAvailable ? ` (${expiry})` : ""}`);
    }
    parts.push(info.ordinaryUsageAllowed === undefined ? "ordinary usage unknown" : info.ordinaryUsageAllowed ? "ordinary usage allowed" : "ordinary usage not allowed");
    const flag = (value: boolean | undefined) => value === undefined ? "unknown" : value ? "yes" : "no";
    parts.push(`credits available: ${flag(info.hasCredits)}`, `unlimited credits: ${flag(info.unlimited)}`);
    if (info.stale) parts.push("stale snapshot");
    else if (info.ordinaryUsageAllowed === false && (info.hasCredits === true || info.unlimited === true)) parts.push("turns would use paid credits");
    out.push(...detail(peer, parts.join("; "), columns, "attention"));
  }

  return out;
}
function boardColumnContext(tasks: any[], allTasks: any[] | null): any[] {
  if (allTasks === null) throw new Error("board column dependency context unavailable; retry with a complete snapshot");
  const first = new Map(tasks.map(task => [task.id, task])), context = allTasks.map(task => first.get(task.id) ?? task);
  const included = new Set(context.map(task => task.id));
  for (const task of tasks) if (!included.has(task.id)) context.push(task);
  return context;
}
export function boardColumnModel(tasks: any[], peers: Record<string, BoardPeerInput>, allTasks: any[] | null = tasks) {
  const visible = new Set(tasks.map(task => task.id)), context = boardColumnContext(tasks, allTasks);
  const model = boardColumns(context.map(task => ({ ...task, urgent: task.signals?.includes("urgent") === true })), peers);
  return { columns: model.columns.map(column => ({ ...column, ready: column.ready.filter(card => visible.has(card.id)), waiting: column.waiting.filter(card => visible.has(card.id)) })), unknown: model.unknown.filter(id => visible.has(id)) };
}
export function renderBoardColumns(tasks: any[], peers: Record<string, BoardPeerInput>, columns?: number, now = Date.now(), full = false, allTasks: any[] | null = tasks): Span[][] {
  const visible = new Set(tasks.map(task => task.id)), byId = new Map(tasks.map(task => [task.id, task]));
  const context = boardColumnContext(tasks, allTasks), model = boardColumnModel(tasks, peers, context), out: Span[][] = [];
  for (const column of model.columns) {
    const ready = column.ready.filter(card => visible.has(card.id)), waiting = column.waiting.filter(card => visible.has(card.id));
    if (out.length) out.push([]); out.push([span(column.label, "strong")]);
    if (!ready.length && !waiting.length) { out.push([span("(empty)", "muted")]); continue; }
    if (column.id === "todo") out.push([span("Ready", "strong")]);
    if (ready.length) out.push(...renderBoard(ready.map(card => byId.get(card.id)), columns, now, full, context));
    if (waiting.length) { out.push([span("Waiting", "strong")]); out.push(...renderBoard(waiting.map(card => byId.get(card.id)), columns, now, full, context)); for (const card of waiting) out.push(...lines(`#${card.id}: ${card.waiting.join("; ")}`, columns)); }
  }
  const unknown = model.unknown.filter(id => visible.has(id));
  if (unknown.length) out.push([], [span("Unknown state", "strong")], ...renderBoard(unknown.map(id => byId.get(id)), columns, now, full, context));
  return out;
}

/** The standard's cap for every non-flexible text column (docs/design/cli-output.md, Layout grammar: Table). */
const COLUMN_CAP = 32;
/** A text longer than `cells` keeps its start and its end and drops the middle: `~/Library/.../home`. Never cuts inside a grapheme. */
function shortenMiddle(text: string, cells: number): string {
  const value = flat(text);
  if (width(value) <= cells || cells < 5) return value;
  const units = [...graphemes.segment(value)].map(part => part.segment), room = cells - 3;
  let head = "", tail = "", front = 0, back = units.length;
  const headRoom = Math.ceil(room / 2), tailRoom = room - headRoom;
  for (; front < units.length && width(head + units[front]!) <= headRoom; front++) head += units[front]!;
  for (; back > front && width(units[back - 1]! + tail) <= tailRoom; back--) tail = units[back - 1]! + tail;
  return `${head}...${tail}`;
}
const DOCTOR_ORDER: Record<DoctorCheck["level"], number> = { fail: 0, warn: 1, unknown: 2, ok: 3 };
const DOCTOR_MARKER: Record<DoctorCheck["level"], MarkerName> = { fail: "fail", warn: "warn", unknown: "unknown", ok: "ok" };
/**
 * `ahub doctor` as standard v1 reads: per section a marker, the check (capped at 32 cells, a long path shortened in the middle) and its finding;
 * failures first, then warnings, unknowns and oks; one summary line last. The word of each state stays in the row, so it reads without color.
 */
export function renderDoctor(checks: DoctorCheck[], columns?: number, _now = Date.now(), _full = false, ascii = false): Span[][] {
  const report = new LayoutReport(columns, ascii);
  for (const section of ["Tools", "Hub", "Config", "Models", "Memory"] as const) {
    const group = checks.filter(check => check.section === section); if (!group.length) continue;
    const worst = group.filter(check => check.level !== "ok").length;
    report.section(section, worst ? `${worst} of ${group.length} need a look` : `${group.length} ok`);
    for (const check of [...group].sort((x, y) => DOCTOR_ORDER[x.level] - DOCTOR_ORDER[y.level])) {
      const name = shortenMiddle(check.name, COLUMN_CAP), finding = flat(check.detail) || "finding unknown";
      report.bullet(DOCTOR_MARKER[check.level], `${check.level === "ok" ? "" : `${check.level} `}${name}: ${finding}`);
    }
  }
  const count = (level: DoctorCheck["level"]) => checks.filter(c => c.level === level).length;
  report.summary({ failed: count("fail"), warnings: count("warn"), unknown: count("unknown"), ok: count("ok") });
  return report.lines();
}

/** #1654 T3: a list view is ` ahub <Name>` and one `▸` section holding its table. An empty list prints only its one-line empty state, as `ahub board` does (`test/reset.test.ts` pins `no retained deliveries`). */
function listReport(name: string, columns: number | undefined, ascii: boolean, context?: string): LayoutReport {
  return new LayoutReport(columns, ascii).header("ahub", name, context);
}
export function renderProjects(projects: any[], columns?: number, _now = Date.now(), ascii = false): Span[][] {
  if (!projects.length) return lines("No registered projects. Run ahub init in a project directory.", columns);
  const report = listReport("Projects", columns, ascii);
  return report.section("Projects", String(projects.length)).append(rows(["PROJECT", "STATE", "PEERS", "TASKS", "ROOT"], projects.map(project => {
    const tasks = Object.entries(project.status?.tasks ?? {}).map(([state, n]) => `${n} ${state}`).join(", ");
    return [span(project.id, "info"), span(project.state ?? "unknown", stateTone(project.state ?? "")),
      span(project.status ? Object.keys(project.status.peers ?? {}).length : "unknown", "number"), { ...span(tasks || "-"), items: Object.entries(project.status?.tasks ?? {}).map(([state, n]) => `${n} ${state}`) }, span(project.root)];
  }), columns, projects.map(project => project.error ? detail("error", project.error, columns, "failure") : []))).lines();
}
export function renderQueue(deliveries: any[], columns?: number, now = Date.now(), ascii = false): Span[][] {
  if (!deliveries.length) return lines("no retained deliveries", columns);
  const report = listReport("Queue", columns, ascii);
  const s = initialConsoleState(); s.panel = 4;
  const data = deliveries.map(delivery => {
    const row = cells(s, { ...delivery, id: String(delivery.id) }, false, now);
    row[1] = span(row[1]!.text, peerTone(delivery.peer)); return row;
  });
  const table = rows([...TABLES[4]!], data, columns, deliveries.map(delivery => delivery.important ? detail("priority", "important", columns, "attention") : []));
  return report.section("Queue", String(deliveries.length)).append(table).lines();
}
const moment = (value: unknown, now: number) => {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? relative(at, now) : "unknown";
};
export function renderTurns(turns: any[], columns?: number, now = Date.now(), ascii = false): Span[][] {
  if (!turns.length) return lines("no turns recorded (they need a git work tree and snapshots.enabled)", columns);
  const report = listReport("Turns", columns, ascii);
  return report.section("Turns", String(turns.length)).append(rows(["TURN", "PEER", "STARTED", "STATE", "FILES"], turns.map(turn => {
    const state = !turn.ended ? "running" : !turn.end_tree ? "no end snapshot" : "completed";
    const files = turn.changed ?? [];
    // #798 D2: a dirty submodule is listed beside the files, tagged, so a turn that edited only a submodule never reads "0 files".
    const unobserved: string[] = Array.isArray(turn.unobserved) ? turn.unobserved.filter((path: unknown): path is string => typeof path === "string") : [];
    const shown = [...files, ...unobserved.map(path => `${path} (changed, contents unobserved)`)];
    return [span(turn.id, "info"), span(turn.peer ?? "unknown", peerTone(turn.peer)), span(moment(turn.started, now), "muted"),
      span(state, state === "running" ? "attention" : state === "no end snapshot" ? "failure" : "success"), { ...span(`${plural(files.length, "file")}${shown.length ? `: ${shown.join(", ")}` : ""}`), ...(shown.length ? { items: shown, pathItems: true, prefix: `${plural(files.length, "file")}:` } : {}) }];
  }), columns)).lines();
}
/** `pids` absent: the preview started no process and did not read the process table, so the row says so instead of claiming no live process (#2245). */
export function renderOrphans(orphans: { project: any; pids?: number[] }[], columns?: number, _now = Date.now(), killing = false, ascii = false): Span[][] {
  if (!orphans.length) return lines("no orphaned hub registrations", columns);
  const report = listReport("Orphans", columns, ascii, "orphaned hub registrations (the project root is gone)");
  report.section("Orphans", String(orphans.length)).append(
    rows(["PROJECT", "STATE", "PIDS", "ROOT"], orphans.map(({ project, pids }) => [span(project.id, "info"),
      span(pids === undefined ? "not read" : pids.length ? "live" : "no live process", pids?.length ? "attention" : "muted"),
      span(pids?.length ? pids.join(", ") : "-", "number"), span(project.root)]), columns));
  if (orphans.some(({ pids }) => pids === undefined)) report.note("the process table was not read; run the command in ahub console to see live pids");
  else if (!killing && orphans.some(({ pids }) => (pids?.length ?? 0) > 0)) report.section("Next").next("ahub doctor --orphans --kill");
  for (const { project } of orphans) report.next(`ahub projects remove ${project.id}`);
  return report.lines();
}
/** `ahub doctor --orphans --kill` from the conductor's shell (#812, #899): the hub inspects and stops only its own positively identified process; the shell prints what it answered. */
export function renderOrphanCleanup(result: unknown, columns?: number, _now = Date.now(), ascii = false): Span[][] {
  const r = result as any;
  const stopped: number[] | undefined = Array.isArray(r?.stopped) ? r.stopped.filter((pid: unknown) => typeof pid === "number") : undefined;
  const report = listReport("Orphan cleanup", columns, ascii).section("Cleanup");
  if (stopped === undefined) report.bullet("unknown", "stopped processes unknown");
  else if (stopped.length) report.bullet("ok", `stopped ${stopped.length} orphaned hub process${stopped.length === 1 ? "" : "es"}: ${stopped.join(", ")}`);
  else report.note("no orphaned hub process to stop");
  if (r?.self === true) report.bullet("warn", "this hub was itself an orphan and is stopping");
  if (r?.unknown === true) report.bullet("warn", "a candidate could not be confirmed stopped").next("ahub doctor --orphans");
  return report.lines();
}
const TIME_FIELD = /^(?:at|ts|started|ended|created|updated|expires)$|(?:At|Until)$/;
const ID_FIELD = /^(?:id|trace|previousId|sessionId|threadId|operationId|turnId|envelopeIds)$/;
/** Labelled scalar leaves preserve the daemon's public view without a raw document or inferred privacy changes. */
function fields(value: unknown, columns: number | undefined, now: number, prefix = ""): Span[][] {
  const leaves: OutputCell[][] = [];
  const visit = (current: unknown, label: string, key: string) => {
    if (Array.isArray(current)) {
      if (!current.length) leaves.push([span(label), span("none", "muted")]);
      else current.forEach((item, index) => visit(item, `${label}${label ? " " : ""}${index + 1}`, key));
      return;
    }
    if (current && typeof current === "object") {
      const entries = Object.entries(current);
      if (!entries.length) leaves.push([span(label), span("none", "muted")]);
      else for (const [child, item] of entries) visit(item, `${label}${label ? " " : ""}${child}`, child);
      return;
    }
    let text: string;
    if (current === null || current === undefined) text = "unknown";
    else if (TIME_FIELD.test(key)) text = moment(current, now);
    else if (/(?:^| )elapsed_ms(?: |$)/.test(label) && typeof current === "number") text = duration(current);
    else text = flat(current);
    leaves.push([span(label || "value"), span(text, ID_FIELD.test(key) ? "info" : key === "state" ? stateTone(text) : typeof current === "number" ? "number" : TIME_FIELD.test(key) ? "muted" : undefined, ID_FIELD.test(key))]);
  };
  visit(value, prefix, prefix);
  return rows(["FIELD", "VALUE"], leaves, columns);
}
/** #1795: what a refused hub-tools hello names. The pid and command are display text from the hello and one bounded process read. */
function refusedHelloText(hello: { at: number; pid?: number; command?: string }): string {
  return `a process that is not this peer's owned launch was refused${typeof hello.pid === "number" ? ` (pid ${hello.pid}${hello.command ? `: ${flat(hello.command)}` : ""})` : ""}`;
}
export function renderQueueShow(delivery: any, columns?: number, now = Date.now(), project?: string): Span[][] {
  // #1399: the resolve line runs as printed: id, revision, a suggested action, a prefilled reason and the project that hosts the hub.
  const messages: any[] = Array.isArray(delivery?.messages) ? delivery.messages : [];
  const hint = () => queueResolveCommand({ id: delivery.id, revision: delivery.revision, state: delivery.state, peer: delivery.peer, senders: messages.map(m => String(m?.from ?? "")), kinds: messages.map(m => String(m?.kind ?? "")) }, project);
  const out = [...lines("Delivery", columns, "strong"), ...fields(delivery, columns, now)];
  if (delivery?.state === "failed" && delivery.failureCause === undefined) out.push(...detail("failure cause", "unknown (not recorded by this hub version)", columns, "muted"));
  if (delivery?.state === "needs_review" && delivery.id) out.push([], ...detail("resolve", `${hint()}  (${queueResolveChoices("needs_review")})`, columns, "failure"));
  // #1096: a failed row that no one has settled can be cleared by the person or the conductor; one a resolution already settled says what is left (nothing).
  else if (delivery?.state === "failed" && delivery.id) {
    if (delivery.resolvedBy) out.push([], ...detail("resolve", `already resolved by ${delivery.resolvedBy}; nothing is left to do for this row${delivery.resolvedBy === "retry" ? " (its redelivery is a separate delivery: ahub queue list)" : ""}`, columns, "muted"));
    else out.push([], ...detail("resolve", `${hint()}  (${queueResolveChoices("failed")}; the person or the conductor)`, columns, "failure"));
  }
  return out;
}
export function renderModelsStatus(status: unknown, columns?: number, now = Date.now()): Span[][] {
  return [...lines("Models", columns, "strong"), ...fields(status, columns, now)];
}
export function renderExecutionBudgetStatus(budgets: unknown, columns?: number, now = Date.now()): Span[][] {
  return [...lines("Execution budget", columns, "strong"), ...(Array.isArray(budgets) && !budgets.length ? lines("No execution budgets configured.", columns) : budgets === undefined ? lines("No matching execution budget.", columns) : fields(budgets, columns, now))];
}
/** Retain the report's coverage and attribution sentences; add sections and aligned counters for scanning. */
export function renderReport(report: Report | TaskReport, columns?: number, now = Date.now(), byTask = false, ascii = false): Span[][] {
  // #1654 T3: the shared header and `▸` section marks; the period line and every sentence keep their words.
  const out: Span[][] = new LayoutReport(columns, ascii).header("ahub", byTask ? "Report by task" : "Report").lines();
  out.push(...lines(`period: ${report.from ? moment(report.from, now) : "-"} .. ${report.to ? moment(report.to, now) : "-"}`, columns, "muted"));
  const mark = (name: string) => { out.push(...new LayoutReport(columns, ascii).section(name).lines()); };
  const formatted = byTask ? formatTaskReport(report as TaskReport) : formatReport(report as Report);
  if (!byTask) {
    const r = report as Report;
    out.push([]); mark("Counters"); out.push(...rows(["METRIC", "COUNT"], [
      [span("messages"), span(r.messages.total, "number")], [span("overflow"), span(r.messages.overflow, "number")],
      [span("undeliverable"), span(r.messages.undeliverable, "number")], [span("messages per task"), span(r.messages.perTask, "number")],
      [span("overlap warnings"), span(r.overlaps.warnings, "number")], [span("task pairs"), span(r.overlaps.pairs, "number")],
      [span("edit conflicts"), span(r.conflicts, "number")], [span("quota rows"), span(r.quota.readings, "number")], [span("hard rows"), span(r.quota.hard, "number")],
    ], columns));
  }
  let previous = "";
  const section = (line: string) => byTask
    ? line.startsWith("task #") ? "Tasks" : line.startsWith("class ") ? "Classes" : line.startsWith("unattributed:") ? "Unattributed" : line.startsWith("before attribution:") ? "Before attribution" : previous
    : line.startsWith("peer ") ? "Peers" : line.startsWith("usage ") ? "Usage" : line.startsWith("supervision ") ? "Supervision" : line.startsWith("conductor ") ? "Conductor" : line.startsWith("messages:") ? "Messages" : line.startsWith("overlap warnings:") ? "Coordination" : line.startsWith("task events:") ? "Tasks" : line.startsWith("quota rows:") ? "Quota" : line.startsWith("route ") ? "Routes" : "Report";
  for (const sentence of formatted.slice(1)) {
    const name = section(sentence);
    if (name !== previous) {
      out.push([]); mark(name); previous = name;
      if (name === "Peers" && !byTask) out.push(...rows(["PEER", "TURNS", "BUSY", "TOKENS"], Object.entries((report as Report).peers).map(([peer, p]) => [span(peer, peerTone(peer)), span(p.turns ?? "unknown", "number"), span(`${p.busyMinutes}m`, "muted"), span(p.tokens || "unknown", "number")]), columns));
      if (name === "Tasks" && byTask) out.push(...rows(["TASK", "CLASS", "OUTCOME", "TURNS", "WALL"], Object.entries((report as TaskReport).tasks).map(([id, task]) => [span(`#${id}${task.pii ? " [pii]" : ""}`, "taskRef"), span(task.class ?? "unknown"), span(task.outcome ?? "unknown", stateTone(task.outcome ?? "")), span(task.turns, "number"), span(task.wallMs === null ? "unknown" : duration(task.wallMs), "muted")]), columns));
    }
    out.push(...lines(sentence, columns, undefined, "  "));
  }
  return out;
}

// ---- ahub usage (#683 U2): every number names its source; an unknown number prints `unknown`, never 0 ----------------------------------------------
const SOURCE_NAME: Record<Counter["source"], string> = { native: "native", count: "hub count", manual: "manual", partial: "partial, at least", unknown: "unknown" };
/** `1234 (native)`, `1234 (hub count)`, or `unknown`: a missing counter is never shown as zero. */
const usageNumber = (c: Counter): string => c.value === null ? "unknown" : `${c.value} (${SOURCE_NAME[c.source]})`;
const usageCell = (c: Counter): OutputCell => c.value === null ? span("unknown", "muted") : span(usageNumber(c), "number");

export function renderUsage(result: UsageResult, columns?: number): Span[][] {
  const out = lines(`usage by ${result.by}: ${result.coverage.records} records, ${result.coverage.withUsage} with provider counters, ${result.coverage.withoutUsage} without`, columns, "muted");
  const header = ["KEY", "TOTAL", "WITHOUT CACHE", "CACHE READ", "INPUT", "OUTPUT", "REASONING", "HUB COUNT"];
  const row = (r: UsageResult["rows"][number]) => [span(r.pii ? `${r.key} [pii]` : r.key), usageCell(r.total), usageCell(r.totalWithoutCache), usageCell(r.cacheRead), usageCell(r.input), usageCell(r.output), usageCell(r.reasoning), usageCell(r.counted)];
  const all = [...result.rows, ...(result.unattributed ? [result.unattributed] : [])];
  if (!all.length) return [...out, ...lines("no usage recorded in this period", columns)];
  return [...out, [], ...rows(header, all.map(row), columns, undefined, true),
    ...lines("TOTAL is the provider's own total, cache reads included; WITHOUT CACHE removes them. HUB COUNT is what the hub counted itself and covers peers that report no usage record. unknown is never zero.", columns, "muted")];
}

export function renderLimits(result: LimitsResult, current: unknown, columns?: number): Span[][] {
  const out = lines(`limit history: ${result.truncated ? `the newest ${result.shown} of ${result.total}` : `${result.total}`} events, ${result.open.length} open pause${result.open.length === 1 ? "" : "s"}`, columns, "muted");
  if (result.truncated) out.push(...lines(`${result.omitted} older events are not shown: use --limit <n> (up to ${result.maxLimit}) for more`, columns, "attention"));
  for (const o of result.open) out.push(...lines(`open pause: ${o.peer} ${o.window} since ${o.since}, resets ${new Date(o.resetsAt).toISOString()}`, columns, "attention"));
  for (const o of result.endedUnknown) out.push(...lines(`pause ended, end unknown: ${o.peer} ${o.window} since ${o.since} (the hub no longer holds it, for example after ahub reset; no resume was recorded)`, columns, "muted"));
  const windows = current && typeof current === "object" ? Object.entries(current as Record<string, { windows?: { id: string; used: number; resetsAt?: number }[] }>) : [];
  const live = windows.flatMap(([peer, b]) => (b?.windows ?? []).map(w => [span(peer), span(w.id), span(`${Math.round(w.used * 100)}%`, "number"), span(w.resetsAt ? new Date(w.resetsAt).toISOString() : "unknown", w.resetsAt ? undefined : "muted")]));
  if (live.length) out.push([], ...lines("current windows", columns, "strong"), ...rows(["PEER", "WINDOW", "USED", "RESETS"], live, columns, undefined, true));
  const hist = result.history.map(h => [span(h.at), span(h.type.replace("budget_", "").replace("quota_reset", "reset")), span(h.peer), span(h.window), span(Object.entries(h.detail).map(([k, v]) => `${k} ${v}`).join(", "), "muted")]);
  if (hist.length) out.push([], ...lines("history", columns, "strong"), ...rows(["AT", "EVENT", "PEER", "WINDOW", "DETAIL"], hist, columns, undefined, true));
  return out;
}

export function renderTotal(result: TotalResult, columns?: number): Span[][] {
  const out = lines(`lifetime development tokens since ${result.since ?? "the first event"}`, columns, "muted");
  const table = result.peers.map(p => [span(p.peer), usageCell(p.tokens), usageCell(p.withoutCache), usageCell(p.cacheRead)]);
  table.push([span("ALL PEERS", "strong"), usageCell(result.overall.tokens), usageCell(result.overall.withoutCache), usageCell(result.overall.cacheRead)]);
  const left = (label: string, peers: string[]) => peers.length ? lines(`${label} leaves out ${peers.join(", ")} (unknown, not counted as 0): a lower bound`, columns, "attention") : [];
  return [...out, [], ...rows(["PEER", "TOTAL", "WITHOUT CACHE", "CACHE READ"], table, columns, undefined, true),
    ...left("ALL PEERS TOTAL", result.overall.tokens.source === "partial" ? result.unknownPeers.tokens : []), ...left("ALL PEERS CACHE READ", result.overall.cacheRead.source === "partial" ? result.unknownPeers.cacheRead : []),
    ...lines("A peer with no provider counters (for example jcode, kimi) shows the hub's own count where one exists, otherwise unknown. The overall WITHOUT CACHE is unknown unless every peer's cache split is known.", columns, "muted")];
}
