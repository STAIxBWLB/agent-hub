import type { ReleaseTrainData } from "./sdlc-release.ts";
import { planningIssueIdentity, type PlanningIssueIdentity } from "./sdlc.ts";
import type { Task } from "./board.ts";

// Read-only planning API. No new board fields, routing defaults or dispatch.
export { previewAttempts, replayAttempts } from "./attempt-plan.ts";

export const BACKLOG_SPLIT_SCREEN_TIMEOUT_MS = 8000;

const PLANNING_FIELDS = ["rank", "priority", "release", "plannedStart", "due", "pinned", "needsPerson", "deps", "reserved", "sdlc"] as const;
export interface PlanningFields {
  rank?: number | null;
  priority?: number | null;
  release?: number | null;
  plannedStart?: number | null;
  due?: number | null;
  pinned?: boolean;
  /** #1176: a leg only the person can run (live receipts, their accounts, machines or approvals). It keeps its reservation as the "who will run it" hint, but no agent is ever offered it. */
  needsPerson?: boolean;
  deps?: number[];
  reserved?: string | null;
  sdlc?: PlanningIssueIdentity;
}
interface PlanningPatch extends PlanningFields {}
/** #2096: the planner WIP limit of a peer without its own `tasks.wip_limits` entry; `tasks.wip_default` changes it. */
export const DEFAULT_WIP_LIMIT = 2;
/** `tasks.wip_default`: an integer capacity 0..32. */
export function planningWipDefault(input: unknown): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 || input > 32) throw new Error("tasks.wip_default needs an integer capacity 0..32");
  return input;
}
/** Machine-local capacity settings; ids never grant roster membership or authority. */
export function planningWipLimits(input: unknown): Record<string, number> {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length > 64) throw new Error("tasks.wip_limits must be a bounded peer map");
  const limits: Record<string, number> = Object.create(null);
  for (const [peer, value] of Object.entries(input)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(peer) || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 32) throw new Error("tasks.wip_limits needs peer ids and integer capacities 0..32");
    limits[peer] = value;
  }
  return limits;
}
const RELEASE_STATES = ["planning", "active", "frozen", "shipped", "dropped"] as const;
export type ReleaseState = (typeof RELEASE_STATES)[number];
export interface Release {
  /** Null for rows created before task-scoped planners; no inferred backfill. */
  planner?: string | null;
  train?: ReleaseTrainData;
  id: number; name: string; goal: string; order: number; state: ReleaseState;
  plannedStart: number | null; cut: number | null; ship: number | null;
  activatedAt: number | null; frozenAt: number | null; shippedAt: number | null;
  created: number; updated: number; revision: number;
}

/** Validate the entire planning input before a write; actual dates are never caller input. */
export function planningPatch(input: unknown = {}): PlanningPatch {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("planning fields must be an object");
  const fields = input as Record<string, unknown>;
  if (Object.keys(fields).some(key => !(PLANNING_FIELDS as readonly string[]).includes(key))) throw new Error("unknown planning fields");
  const result: PlanningPatch = {};
  for (const key of PLANNING_FIELDS) {
    if (!Object.hasOwn(fields, key)) continue;
    const value = fields[key];
    if (key === "sdlc") {
      result.sdlc = planningIssueIdentity(value);
    } else if (key === "deps") {
      if (!Array.isArray(value) || value.length > 64 || value.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(value).size !== value.length) throw new Error("deps must be at most 64 unique positive task ids");
      result.deps = [...value];
    } else if (key === "reserved") {
      const peer = typeof value === "string" ? value.trim().toLowerCase() : null;
      if (value !== null && (!peer || !/^[a-z][a-z0-9-]{0,31}$/.test(peer) || ["user", "hub", "digest"].includes(peer))) throw new Error("reserved must be a valid agent peer id or null");
      result.reserved = peer;
    } else if (key === "pinned") {
      if (typeof value !== "boolean") throw new Error("pinned must be a boolean");
      result.pinned = value;
    } else if (key === "needsPerson") {
      if (typeof value !== "boolean") throw new Error("needsPerson must be a boolean");
      result.needsPerson = value;
    } else {
      if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value) || value < (key === "release" || key === "plannedStart" || key === "due" ? 1 : 0) || (key === "priority" && value > 3) || (["plannedStart", "due"].includes(key) && value > 8_640_000_000_000_000))) throw new Error(`invalid planning field ${key}`);
      result[key] = value as number | null;
    }
  }
  return result;
}

/** Structured lifecycle events only, including reviewerless approval via done. */
export function actualTaskDates(task: Pick<Task, "history" | "state" | "reviewer">) {
  const first = (events: readonly string[]) => task.history.find(entry => events.includes(entry.event))?.at ?? null;
  const approved = first(["approved", "merged outside the hub"]), reviewed = task.reviewer !== null || task.history.some(entry => entry.event === "approved" || entry.event === "changes_requested");
  const reviewerlessDone = task.state === "approved" && !task.reviewer ? [...task.history].reverse().find(entry => entry.event === "done")?.at ?? null : null;
  return { startedAt: first(["accepted"]), reviewAt: reviewed ? first(["done"]) : null, doneAt: approved ?? reviewerlessDone };
}
