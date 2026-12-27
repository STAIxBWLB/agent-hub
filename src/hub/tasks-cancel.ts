import { isClosedTaskState, taskHasStarted, taskHasWorkEvidence, type Task } from "./board-types.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TasksDeps } from "./tasks-types.ts";

/** #2464 D3: only the current assignment and mark matter. Tasks checks privacy separately. */
export function personCancellation(task: Pick<Task, "owner" | "reserved" | "needsPerson">): string | undefined {
  if (task.owner === USER) return "person-owned";
  if (task.reserved === USER) return "person-reserved";
  if (task.needsPerson) return "person-run";
}

/** A refusal can name the person's command using just the task id, even on private work. */
export function plannerCancellationHint(task: Task, hint: string, proposer?: PeerId): string {
  if (hint) return hint;
  const command = `ahub task cancel ${task.id} --reason <text>`;
  if (proposer === HUB) return `; task #${task.id} was created by the hub, so only the person can cancel it: ${command} (a recurring-finding card that matched unrelated findings is a false recurrence)`;
  return `. The person can run ${command}`;
}

/** D3a: do not let an agent remove the person's assignment to make a card cancellable. */
export function requirePersonOwnerDecision(task: Task, by: PeerId, patch: Partial<Pick<Task, "owner" | "reserved">>): void {
  if (by === USER || by === HUB) return;
  if ((task.owner === USER && "owner" in patch && patch.owner !== USER)
    || (task.reserved === USER && "reserved" in patch && patch.reserved !== USER)) {
    throw new PreEffectToolRefusal(`task #${task.id} belongs to the person. Ask the person to change the owner or reservation after checking ahub task show ${task.id}`);
  }
}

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
  const worktrees = [];
  for (const owner of owners) {
    const entry = owner && deps.taskWorktree?.describe(owner, task.id);
    if (entry) worktrees.push({ path: safe(entry.path) ? entry.path : "withheld", branch: safe(entry.branch) ? entry.branch : "withheld" });
  }
  const tree = worktrees[0];
  const branch = task.refs.branch ?? tree?.branch;
  return {
    ...(branch && safe(branch) ? { branch } : {}),
    ...(task.refs.commit || task.sdlc?.localHead ? { commit: task.refs.commit ?? task.sdlc?.localHead } : {}),
    ...(task.sdlc?.pr ? { pr: task.sdlc.pr } : {}),
    ...(tree ? { worktree: tree.path } : {}),
    ...(worktrees.length > 1 ? { worktrees } : {}),
    ...(task.owner && task.owner !== USER ? { possibleRunningOwner: task.owner } : {}),
    blocked,
  };
}
