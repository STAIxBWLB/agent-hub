import { safeModelLabel } from "../omniroute/usage.ts";
import { sha256Hex } from "../primitives.ts";
import type { TaskState } from "./board.ts";
import { EVENTS_SCHEMA, type HubEvent } from "./events.ts";
import { CLASSES, type TaskClass } from "./task-classes.ts";
import { parseSkills, skillFields } from "./skills-telemetry.ts";
import { MAX_SPECS, parseSpecFreshness, parseSpecTelemetry, type SpecFreshnessRow, type SpecTelemetry } from "./specs-telemetry.ts";

/** Required event fields are checked for presence. Only the export fields below can leave the log. */
const REQUIRED_FIELDS = {
  lean_evidence: ["query", "state"],
  reviewer_accounting: ["peer", "attempt", "outcome"],
  // Presence only: actor, target and count remain local to the event log.
  person_op: ["op", "actor"],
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
  skill_read: ["peer", "task", "skillsAvailableCount", "skillsReadCount", "pii"],
  spec_read: ["peer", "task", "specsCoveringCount", "specsCovering", "specsReadCount", "specsRead", "pii"],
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
  skillsAvailableCount?: number | "unobserved";
  skillsReadCount?: number | "unobserved";
  skillsReadRatio?: number | null;
  skillsAvailable?: string[];
  skillsRead?: { id: string; sha256: string }[];
  specsCoveringCount?: number;
  specsReadCount?: number;
  specsReadRatio?: number | null;
  specsRead?: { id: string; sha256: string }[];
  /** Public event export only. Each id is hashed like `specsRead[].id`. */
  specsCovering?: string[];
  /** #2674, public event export only. Each id is one of `specsCovering`, in its order; absent when nothing was measured. */
  specsFreshness?: SpecFreshnessRow[];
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

const validTurn = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9.#_:-]{0,127}$/.test(value);

export function parseSkillEvent(raw: Record<string, unknown>) {
  if (raw.v !== EVENTS_SCHEMA || typeof raw.at !== "string" || !Number.isFinite(Date.parse(raw.at))
    || !nonnegative(raw.task) || !raw.task || typeof raw.peer !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(raw.peer)
    || typeof raw.pii !== "boolean" || raw.private !== undefined && typeof raw.private !== "boolean") return;
  const hidden = raw.pii || raw.private === true;
  if (!hidden && !validTurn(raw.turn)) return;
  return parseSkills(raw, hidden);
}

/** Both exporters validate the same log rows. A public read needs a turn, while an unread notice has none. */
export function parseSpecEvent(raw: Record<string, unknown>): SpecTelemetry | undefined {
  if (raw.v !== EVENTS_SCHEMA || typeof raw.at !== "string" || !Number.isFinite(Date.parse(raw.at))
    || !nonnegative(raw.task) || !raw.task || typeof raw.peer !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(raw.peer)
    || typeof raw.pii !== "boolean" || raw.private !== undefined && typeof raw.private !== "boolean") return undefined;
  const { specsCoveringCount, specsReadCount, specsCovering, specsRead } = raw;
  if (raw.pii || raw.private) {
    if (!Array.isArray(specsCovering) || !Array.isArray(specsRead) || !nonnegative(specsCoveringCount)
      || specsCoveringCount > MAX_SPECS || !nonnegative(specsReadCount) || specsReadCount > MAX_SPECS) return undefined;
    return { specsCoveringCount, specsReadCount, specsCovering: [], specsRead: [] };
  }
  if (raw.turn === undefined ? specsReadCount !== 0 : !validTurn(raw.turn)) return undefined;
  if (raw.batchSize !== undefined && (!nonnegative(raw.batchSize) || !raw.batchSize || !nonnegative(specsReadCount) || raw.batchSize > specsReadCount)) return undefined;
  return parseSpecTelemetry({ specsCoveringCount, specsReadCount, specsCovering, specsRead });
}

export function specFields(snapshot: SpecTelemetry, pii: boolean): Pick<EventExportFields, "specsCoveringCount" | "specsReadCount" | "specsReadRatio" | "specsRead"> {
  const { specsCoveringCount, specsReadCount, specsCovering, specsRead } = snapshot;
  if (pii) return { specsCoveringCount, specsReadCount, specsReadRatio: null };
  const covering = new Set(specsCovering);
  return { specsCoveringCount, specsReadCount,
    specsReadRatio: covering.size ? specsRead.filter(row => covering.has(row.id)).length / covering.size : null,
    specsRead: specsRead.map(row => ({ id: sha256Hex(row.id), sha256: row.sha256 })) };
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
  const skills = kind === "skill_read" ? parseSkillEvent(raw) : undefined;
  if (kind === "skill_read" && !skills) return undefined;
  const specs = kind === "spec_read" ? parseSpecEvent(raw) : undefined;
  if (kind === "spec_read" && !specs) return undefined;
  if (kind === "release_authorization" && raw.docs !== "none"
    && (typeof raw.docsDigest !== "string" || !nonnegative(raw.documents))) return undefined;
  if (kind === "person_op" && (typeof raw.op !== "string" || !["restart", "trust", "queue-discard", "queue-resolve", "takeover", "peer-release"].includes(raw.op)
    || raw.actor !== "user" && raw.actor !== "conductor"
    || raw.pii !== undefined && typeof raw.pii !== "boolean"
    || raw.private !== undefined && typeof raw.private !== "boolean"
    || raw.target !== undefined && (typeof raw.target !== "string" || !/^[a-z][a-z0-9@._-]{0,95}$/.test(raw.target))
    || raw.count !== undefined && !nonnegative(raw.count))) return undefined;

  if (kind === "person_op") return { at: new Date(at).toISOString(), kind, pii: raw.pii === true, private: raw.private === true };

  const task = kind === "task" ? raw.id : (kind === "envelope" || kind === "stale") && typeof raw.task === "string" && /^[1-9][0-9]*$/.test(raw.task) ? Number(raw.task) : raw.task;
  if (kind === "task" && (!nonnegative(task) || task === 0)) return undefined;
  const pii = raw.pii === true || kind === "pii_screen" && raw.label === "pii";
  const attributed = kind === "skill_read" || kind === "spec_read" || kind === "permission" || kind === "question" || kind === "agent_cli" || kind === "tokens" || kind === "usage";
  const turn = attributed || kind === "turn_start" || kind === "turn_end" || kind === "supervision_turn" || kind === "route" ? raw.turn : kind === "route_outcome" ? raw.turnId : undefined;
  if (turn !== undefined && !validTurn(turn)) return undefined;
  // #1732: the kinds that gained turnId there leave it off a PII or private row, which keeps taskId and usage counts.
  const hidden = pii || raw.private === true;
  const turnId = attributed && hidden ? undefined : turn;
  const freshness = specs && !hidden ? parseSpecFreshness(raw.specsFreshness, specs.specsCovering) : undefined;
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
    ...(skills ? skillFields(skills, hidden) : {}),
    ...(specs ? specFields(specs, hidden) : {}),
    ...(specs && !hidden ? { specsCovering: specs.specsCovering.map(sha256Hex) } : {}),
    ...(freshness ? { specsFreshness: freshness.map(row => ({ id: sha256Hex(row.id), state: row.state })) } : {}),
    pii,
    private: raw.private === true,
  };
}
