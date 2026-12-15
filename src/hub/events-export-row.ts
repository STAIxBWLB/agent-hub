import { createHash } from "node:crypto";
import { safeModelLabel } from "../omniroute/usage.ts";
import type { TaskState } from "./board.ts";
import { EVENTS_SCHEMA, type HubEvent } from "./events.ts";
import { CLASSES, type TaskClass } from "./task-classes.ts";
import { MAX_SPECS, SPEC_ID_MAX } from "./specs-telemetry.ts";

/** Required event fields are checked for presence. Only the export fields below can leave the log. */
const REQUIRED_FIELDS = {
  reviewer_accounting: ["peer", "attempt", "outcome"],
  model_change: ["peer", "previousModel", "model", "by", "source", "appliesFrom"],
  release_authorization: ["by", "authorization", "commit", "version"],
  permission_mode: ["peer", "from", "to"],
  role: ["actor", "stage", "roles"],
  settings: ["key", "from", "to", "source"],
  config_edit: ["file", "paths", "fileBefore", "fileAfter", "tier", "by", "source"],
  sdlc_config_instruction: ["by", "paths", "instructionClaim"],
  invocation: ["id", "caller", "target", "capability", "class", "outcome"],
  envelope: ["id", "from", "priority", "hop"],
  attach: ["role"],
  visual: ["id", "kind", "bytes", "files"],
  overflow: ["id", "from", "peer"],
  undeliverable: ["id", "from", "peer"],
  stale: ["id", "from", "peer"],
  quiet: ["id", "from", "peers"],
  fact: ["peer", "id", "files", "plans", "unknown", "named", "bytes", "via"],
  fact_ack: ["peer", "id", "via", "ms"],
  route: ["peer", "route", "tier", "source", "score", "ms"],
  cooldown: ["peer", "alias", "event", "failures"],
  route_outcome: ["peer", "decision", "turnId", "turn", "pii", "latched"],
  advisor: ["peer", "route", "trigger", "verdict", "discardedChars"],
  progress: ["peer", "task", "severity", "spinning", "exploring", "production"],
  stuck: ["peer", "task", "category", "streak", "latched"],
  capability: ["peer", "state"],
  hub_start: ["instance"],
  tooling: ["peer", "addons"],
  memory_brief: ["peer", "task", "native", "fails", "claudeMem"],
  budget_handoff: ["from", "to", "fromLabel", "toLabel", "role"],
  preface: ["peer", "bytes", "lines", "ordered"],
  split: ["task", "verdict"],
  state: ["peer", "state"],
  turn_start: ["peer", "turn"],
  native_thread: ["peer", "thread", "fresh"],
  turn_end: ["peer", "turn", "ms"],
  native_turn_end: ["peer"],
  conduct: ["peer", "action"],
  agent_cli: ["peer", "command", "refused"],
  permission: ["id", "peer", "event"],
  question: ["set", "peer", "event"],
  supervision_turn: ["peer", "turn"],
  completion_seen: ["id", "surface"],
  completion: ["id", "peer", "outcome", "ms"],
  hook_stats: ["peer", "n", "startupMs", "hubMs", "maxStartupMs"],
  cohort: ["id", "event", "silent", "tasks", "owners"],
  tokens: ["peer", "n"],
  usage: ["peer", "source", "id"],
  planning: ["by", "fields", "revision"],
  task: ["id", "event", "by", "state", "owner", "reviewer", "class", "pii"],
  spec_read: ["peer", "task", "turn", "specsCoveringCount", "specsCovering", "specsReadCount", "specsRead", "pii"],
  overlap: ["task", "owner", "others"],
  pii_screen: ["item", "label", "source"],
  conflict: ["peer", "other", "owner", "paths", "concurrent"],
  context_pressure: ["peer", "source", "measuredAt", "used", "window"],
  checkpoint: ["peer", "reason", "fields"],
  quota: ["peer", "windows", "hard"],
  budget_pause: ["peer", "reason", "window", "resetsAt", "by"],
  budget_renew: ["peer", "mode", "by"],
  budget_resume: ["peer", "reason", "window", "resetsAt", "by"],
  quota_reset: ["peer", "window", "cause", "used", "previousUsed"],
} satisfies Record<HubEvent["type"], readonly string[]>;

const USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens", "reasoningTokens"] as const;
type Usage = Partial<Record<(typeof USAGE_FIELDS)[number] | "tokens", number>>;
/** The closed sets `docs/events.md` lists (#2129). A board event outside them leaves the row without `event`, never as text. */
const EXPORT_TASK_EVENTS = [
  "proposed", "backlogged", "backlog pulled", "backlog returned", "backlog returned untouched", "planned", "reserved", "released",
  "ready", "ready held", "blocked", "assigned", "reassigned", "unassigned", "escalated", "accepted", "declined", "idle sweep",
  "done", "done (checking)", "check passed", "check failed", "check interrupted", "check run passed", "check run failed",
  "integration requested", "integration unresolved", "integrated", "reviewer changed", "reviewer unavailable", "arev retry", "wait recorded",
  "approved", "changes_requested", "reopened", "cancelled", "merge observed", "merged outside the hub",
] as const;
type ExportTaskEvent = (typeof EXPORT_TASK_EVENTS)[number];
const TASK_STATES = { backlog: true, proposed: true, in_progress: true, in_review: true, approved: true, changes_requested: true, cancelled: true } satisfies Record<TaskState, true>;

export interface EventExportFields {
  at: string;
  kind: HubEvent["type"];
  taskId?: number;
  turnId?: string;
  event?: ExportTaskEvent;
  state?: TaskState;
  class?: TaskClass;
  usage?: Usage;
  provider?: string;
  servedModel?: string;
  adecId?: string;
  adecApplied?: boolean;
  specsCoveringCount?: number;
  specsReadCount?: number;
  specsReadRatio?: number | null;
  specsRead?: { id: string; sha256: string }[];
  pii: boolean;
  private: boolean;
}

function nonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function member<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find(known => known === value);
}

/** The optional fields of a row that is not PII; a value outside its set or bound is left out and the row stays (#2129). */
function labels(kind: HubEvent["type"], raw: Record<string, unknown>): Pick<EventExportFields, "event" | "state" | "class" | "provider" | "servedModel"> {
  if (kind === "task") {
    const event = member(EXPORT_TASK_EVENTS, raw.event), state = member(Object.keys(TASK_STATES) as TaskState[], raw.state), taskClass = member(CLASSES, raw.class);
    return { ...(event ? { event } : {}), ...(state ? { state } : {}), ...(taskClass ? { class: taskClass } : {}) };
  }
  if (kind !== "usage") return {};
  const provider = safeModelLabel(raw.provider), servedModel = safeModelLabel(raw.servedModel);
  return { ...(provider ? { provider } : {}), ...(servedModel ? { servedModel } : {}) };
}

/** ADEc route metadata is a closed optional pair; invalid ids do not invalidate the event row. */
function adecRouteFields(
  kind: HubEvent["type"],
  raw: Record<string, unknown>,
): Pick<EventExportFields, "adecId" | "adecApplied"> {
  if (kind !== "route" || typeof raw.adecId !== "string" || !/^[a-f0-9]{32}$/.test(raw.adecId)) return {};
  return {
    adecId: raw.adecId,
    ...(typeof raw.adecApplied === "boolean" ? { adecApplied: raw.adecApplied } : {}),
  };
}

function specFields(raw: Record<string, unknown>, pii: boolean): Pick<EventExportFields, "specsCoveringCount" | "specsReadCount" | "specsReadRatio" | "specsRead"> | undefined {
  const covering = raw.specsCoveringCount, read = raw.specsReadCount;
  if (!nonnegative(covering) || covering > MAX_SPECS || !nonnegative(read) || read > MAX_SPECS) return undefined;
  const counts = { specsCoveringCount: covering, specsReadCount: read, specsReadRatio: null };
  if (pii) return counts;
  if (!Array.isArray(raw.specsCovering) || raw.specsCovering.length > MAX_SPECS || !Array.isArray(raw.specsRead) || raw.specsRead.length > MAX_SPECS) return counts;
  const coveringIds = new Set<string>(), rows: { id: string; sha256: string }[] = [];
  for (const id of raw.specsCovering) if (typeof id !== "string" || !id || id.length > SPEC_ID_MAX) return counts; else coveringIds.add(id);
  for (const value of raw.specsRead) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return counts;
    const row = value as Record<string, unknown>;
    if (typeof row.id !== "string" || !row.id || row.id.length > SPEC_ID_MAX || typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256)) return counts;
    rows.push({ id: row.id, sha256: row.sha256 });
  }
  const readCovering = rows.filter(row => coveringIds.has(row.id)).length;
  return { specsCoveringCount: covering, specsReadCount: read,
    specsReadRatio: covering ? readCovering / covering : null,
    specsRead: rows.map(row => ({ id: createHash("sha256").update(row.id).digest("hex"), sha256: row.sha256 })) };
}

export function projectEventRow(line: string): EventExportFields | undefined {
  let raw: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    raw = value as Record<string, unknown>;
  } catch { return undefined; }
  if (raw.v !== EVENTS_SCHEMA || typeof raw.type !== "string" || !Object.hasOwn(REQUIRED_FIELDS, raw.type) || typeof raw.at !== "string") return undefined;
  const at = Date.parse(raw.at);
  if (!Number.isFinite(at)) return undefined;
  const kind = raw.type as HubEvent["type"];
  if (REQUIRED_FIELDS[kind].some(field => !Object.hasOwn(raw, field))) return undefined;
  if (kind === "release_authorization" && raw.docs !== "none"
    && (typeof raw.docsDigest !== "string" || !nonnegative(raw.documents))) return undefined;

  const task = kind === "task" ? raw.id : (kind === "envelope" || kind === "stale") && typeof raw.task === "string" && /^[1-9][0-9]*$/.test(raw.task) ? Number(raw.task) : raw.task;
  if (kind === "task" && (!nonnegative(task) || task === 0)) return undefined;
  const pii = raw.pii === true || kind === "pii_screen" && raw.label === "pii";
  const attributed = kind === "spec_read" || kind === "permission" || kind === "question" || kind === "agent_cli" || kind === "tokens" || kind === "usage";
  const turn = attributed || kind === "turn_start" || kind === "turn_end" || kind === "supervision_turn" || kind === "route" ? raw.turn : kind === "route_outcome" ? raw.turnId : undefined;
  if (turn !== undefined && (typeof turn !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.#_:-]{0,127}$/.test(turn))) return undefined;
  // #1732: the kinds that gained turnId there leave it off a PII or private row, which keeps taskId and usage counts.
  const turnId = attributed && (pii || raw.private === true) ? undefined : turn;
  const usage: Usage = {};
  if (kind === "tokens") {
    if (!nonnegative(raw.n)) return undefined;
    usage.tokens = raw.n;
  } else if (kind === "turn_end" || kind === "supervision_turn") {
    if (nonnegative(raw.tokens)) usage.tokens = raw.tokens;
  } else if (kind === "usage") {
    for (const key of USAGE_FIELDS) {
      const count = raw[key];
      if (nonnegative(count)) usage[key] = count;
    }
  }
  return {
    at: new Date(at).toISOString(), kind,
    ...(nonnegative(task) && task > 0 ? { taskId: task } : {}),
    ...(typeof turnId === "string" ? { turnId } : {}),
    ...(Object.keys(usage).length ? { usage } : {}),
    ...(pii ? {} : { ...labels(kind, raw), ...adecRouteFields(kind, raw) }),
    ...(kind === "spec_read" ? specFields(raw, pii || raw.private === true) ?? {} : {}),
    pii,
    private: raw.private === true,
  };
}
