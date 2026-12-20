import { DECLINE_CLASSES, type DeclineClass, type DeclineRecord, type Task } from "./board-types.ts";
import { planFingerprint } from "./plan-conformance.ts";

export function countsAsAccepted(task: Task, peer: string): boolean {
  return task.owner === peer && ["in_progress", "in_review", "changes_requested"].includes(task.state);
}

export function isDeclineClass(value: unknown): value is DeclineClass {
  return typeof value === "string" && (DECLINE_CLASSES as readonly string[]).includes(value);
}

export function declineIncarnation(task: Pick<Task, "id" | "created">): string {
  return `${task.id}:${task.created}`;
}

export function declinePlanIdentity(task: Pick<Task, "class" | "plan" | "refs" | "sdlc" | "priority" | "rank" | "deps" | "release" | "plannedStart" | "due" | "pinned" | "needsPerson">): string {
  return planFingerprint({ class: task.class, plan: task.plan ?? {}, repo: task.refs.repo ?? task.sdlc?.repo ?? null,
    pr: task.sdlc?.pr ?? null, paths: task.refs.paths ?? null, priority: task.priority ?? null, rank: task.rank ?? null,
    deps: task.deps ?? [], release: task.release ?? null, plannedStart: task.plannedStart ?? null, due: task.due ?? null,
    pinned: task.pinned ?? false, needsPerson: task.needsPerson ?? false });
}

export function declineOrderIdentity(task: Pick<Task, "priority" | "rank" | "deps" | "plannedStart" | "due">): string {
  return planFingerprint({ priority: task.priority ?? null, rank: task.rank ?? null, deps: task.deps ?? [], plannedStart: task.plannedStart ?? null, due: task.due ?? null });
}

export function validDeclineRecord(value: unknown): value is DeclineRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<DeclineRecord>;
  return row.departures === undefined && isDeclineClass(row.class) && typeof row.incarnation === "string" && /^[1-9][0-9]*:[0-9]+$/.test(row.incarnation) && row.incarnation.length <= 64
    && typeof row.plan === "string" && /^[a-f0-9]{64}$/.test(row.plan)
    && (row.order === undefined || typeof row.order === "string" && /^[a-f0-9]{64}$/.test(row.order))
    && Array.isArray(row.accepted) && row.accepted.length <= 1000 && row.accepted.every(id => typeof id === "string" && /^[1-9][0-9]*:[0-9]+$/.test(id))
    && (row.class === "order" ? !!row.order && Array.isArray(row.waitsFor) && row.waitsFor.length > 0 && row.waitsFor.length <= 64
      && row.waitsFor.every(id => Number.isSafeInteger(id) && id > 0) : row.waitsFor === undefined && row.order === undefined);
}
