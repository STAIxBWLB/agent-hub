import { isClosedTaskState, taskHasStarted, taskHasWorkEvidence, type Task } from "./board.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TasksDeps } from "./tasks-types.ts";

/** A first offer is not execution. Declining or returning work never erases its earlier evidence. */
export function requireCancellationRevision(task: Task, revision: number | undefined): void {
  if (revision !== undefined) return;
  const started = taskHasStarted(task) || !["proposed", "backlog"].includes(task.state);
  if (!started && !taskHasWorkEvidence(task)) return;
  const evidence = [started && "started", task.refs.branch && "branch", task.refs.commit && "commit",
    task.sdlc?.pr && "PR", task.sdlc?.localHead && "local head", task.sdlc?.localResult && "check",
    task.sdlc?.reviewedHead && "review", task.history.some(h => h.event.startsWith("check ")) && "check history",
    task.history.some(h => h.event.startsWith("done")) && "submission"].filter(Boolean);
  throw new PreEffectToolRefusal(`Task #${task.id} requires revision ${task.history.length} (state ${task.state}, owner ${task.owner ?? "none"}, evidence: ${evidence.join(", ") || "work history"}). Read hub_task_show and retry hub_task_cancel with that revision if still appropriate.`);
}

/** The cancellation response describes work left in place. Never enumerate private dependencies. */
export function cancellationRemainder(task: Task, deps: TasksDeps, privateTask: (task: Task) => boolean, safe: (text: string) => boolean) {
  const blocked = deps.board.list().filter(t => !isClosedTaskState(t.state) && t.deps?.includes(task.id) && !privateTask(t)).map(t => t.id);
  // Declining can leave a dirty worktree registered to a previous owner.
  const owners = new Set([task.owner]);
  for (const h of [...task.history].reverse()) {
    if (h.event === "accepted") owners.add(h.by);
    if (h.owner) owners.add(h.owner);
  }
  let tree;
  for (const owner of owners) {
    if (owner) tree = deps.taskWorktree?.describe(owner, task.id);
    if (tree) break;
  }
  const branch = task.refs.branch ?? tree?.branch;
  return {
    ...(branch && safe(branch) ? { branch } : {}),
    ...(task.refs.commit || task.sdlc?.localHead ? { commit: task.refs.commit ?? task.sdlc?.localHead } : {}),
    ...(task.sdlc?.pr ? { pr: task.sdlc.pr } : {}),
    ...(tree ? { worktree: safe(tree.path) ? tree.path : "withheld" } : {}),
    ...(task.owner ? { possibleRunningOwner: task.owner } : {}),
    blocked,
  };
}
