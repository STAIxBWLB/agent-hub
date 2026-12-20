import { join } from "node:path";
import { taskHasWorkEvidence, taskProposalAt, type Task } from "../board-types.ts";
import { USER } from "../envelope.ts";
import { readEvents } from "../events.ts";
import { instructedExecution, instructedHistory } from "../instructed-exact.ts";
import { Registry } from "../registry.ts";
import { appendRecords, labelTarget, projectKey, readStores, RESEARCH_SCHEMA } from "../research.ts";
import type { DaemonScope } from "./scope.ts";

export function canCancelInstructed(scope: DaemonScope, task: Task, peer: string): boolean {
  if (!task.owner || task.owner === USER || task.needsPerson || task.draft || task.pinned || taskHasWorkEvidence(task)
    || task.state !== "proposed" && task.state !== "in_progress") return false;
  if (task.release != null) {
    const release = scope.board.release(task.release);
    if (!release || release.state !== "planning" && release.state !== "active") return false;
  }
  for (const id of new Set([peer, task.owner, task.reserved])) {
    if (!id) continue;
    if (scope.manualPaused.has(id) || scope.conductorHolds.has(id) || scope.bus.isHeld(id)
      || scope.budget.record(scope.definitionOf(id)?.budget?.account ?? id)) return false;
  }
  return true;
}

/** No client-side grant. The verified host selects and appends the current task's label in one synchronous operation. */
export function appendInstructedLabel(scope: DaemonScope, task: Task): boolean {
  const binding = instructedExecution.getStore(), operation = binding?.taskOperation;
  if (!binding?.active || operation?.op !== "label" || operation.taskId !== task.id || operation.board !== scope.board) return false;
  binding.current();
  const project = scope.projectId, proposal = taskProposalAt(task);
  if (proposal === undefined) return false;
  const registry = new Registry();
  try {
    const registered = registry.get(project);
    if (!registered || registered.root !== scope.opts.cwd || registered.stateDir !== scope.opts.stateDir) return false;
  } finally { registry.close(); }
  const events = readEvents(join(scope.opts.stateDir, "events.jsonl"));
  const creation = events.findLast(e => e.type === "task" && e.id === task.id && (e.event === "proposed" || e.event === "backlogged"));
  // labelTarget also supports a person's historical fallback after reset. Never use that for an instructed peer.
  if (!creation || !(Date.parse(creation.at) >= task.created)) return false;
  let record;
  try { record = labelTarget(readStores(project), events, task.id); }
  catch { return false; }
  const key = projectKey(project);
  if (record.project !== key || record.pii !== false || record.owners.at(-1) !== task.owner
    || !record.createdAt || !(Date.parse(record.createdAt) >= proposal)
    || !record.approvedAt || !(Date.parse(record.approvedAt) >= Date.parse(record.createdAt))) return false;
  return appendRecords(project, [{ schema: RESEARCH_SCHEMA, kind: "label", project: key, task: task.id,
    createdAt: record.createdAt, label: operation.label, at: new Date().toISOString(), by: binding.peer,
    ...instructedHistory(binding.peer, "task", task.id) }], undefined, binding.current) === 1;
}
