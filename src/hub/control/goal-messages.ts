import { cliAttribution, type GoalView } from "@staix/agent-mem";
import { withAgentAttribution } from "../../cli/agent-attribution.ts";
import { shellQuote } from "../../cli/shell-quote.ts";
import type { Sock } from "../daemon.ts";
import type { ExactForm, GoalOperation } from "../instructed-exact.ts";
import { withoutPii } from "../memory-policy.ts";
import { InstructionRefusal } from "./instructed-screen.ts";
import type { taskInstructionOrigin } from "./instructed-task.ts";
import type { DaemonScope } from "./scope.ts";

type Origin = ReturnType<typeof taskInstructionOrigin>;
const unavailable = "Goal unavailable. Check ahub goal list, native memory and the configured conductor, then type a fresh exact instruction.";

// The board notification for the memory reference precedes the link, so renew after the store write.
export function linkBoardGoal(scope: DaemonScope, peer: string, taskId: unknown, goal: unknown, current?: () => void) {
  const text = scope.tasks.linkGoal(peer, taskId, goal, current);
  const linked = scope.board.get(Number(taskId));
  if (linked?.state === "in_progress" && !scope.tasks.isPii(linked)) scope.renewLeases(linked);
  return text;
}

export function bindGoal(scope: DaemonScope, sock: Sock, peer: string, origin: Origin,
  receipt: { args: string; id: string }, typedExact: boolean, argv: string[] | undefined, form: ExactForm | undefined) {
  if (argv?.[0] !== "goal" && !/^\s*run\s+goal(?:\s|$)/u.test(receipt.args)) return;
  const operation = typedExact ? form?.goal : undefined;
  if (!operation) throw new InstructionRefusal("Invalid goal instruction. Check ahub goal --help and type an exact project-local change without --shared or --force.");
  const receipts = scope.instructionReceipts;
  const audit = (goalId?: string) => scope.event({ type: "agent_cli", peer, command: "goal " + operation.op,
    instructed: true, instructionReceipt: receipt.id, refused: !goalId, ...(goalId ? { goalId } : {}) });
  return {
    screenRefusal: "Goal text did not clear privacy screening. Review it in a terminal.",
    refuse() {
      if (!receipts.consumeExact(receipt.id, Date.now())) return;
      receipts.finishExact(receipt.id);
      audit();
    },
    async execute(guarded: () => void) {
      if (!receipts.consumeExact(receipt.id, Date.now())) return { ok: false, error: unavailable };
      try {
        const authorized = scope.operationalCurrent(sock);
        const current = () => {
          guarded();
          authorized();
          scope.checkMemory();
          if (!scope.config.memory.native || origin.board !== scope.board || origin.conductor !== peer
            || origin.project !== scope.projectId || origin.root !== scope.opts.cwd || origin.stateDir !== scope.opts.stateDir
            || scope.reviewObserverInput(peer) || sock.data.externalOwner || sock.data.toolsOwner
            || scope.instructionReceipts !== receipts || !receipts.exactCurrent(receipt.id, Date.now())) throw new InstructionRefusal(unavailable);
        };
        current();
        return await withAgentAttribution(peer, origin.root, async () => {
          const id = goalWrite(scope, operation, current);
          if (typeof id !== "string") {
            audit();
            return { ok: false, error: `The goal lease is held by another machine. Wait for it to expire. Only the person can override the lease in a terminal with cd ${shellQuote(origin.root)} && ahub goal take ${id.held} --force` };
          }
          if (!audit(id)) return { ok: false, error: "Goal saved but audit unavailable. Inspect ahub goal list before retrying." };
          return { ok: true, exitCode: 0, output: `goal ${operation.op} ${id} by ${peer}\n` };
        });
      } catch {
        audit();
        return { ok: false, error: unavailable };
      } finally { receipts.finishExact(receipt.id); }
    },
  };
}

// All lookups and the final lease check run synchronously on the daemon's live store.
function goalWrite(scope: DaemonScope, operation: GoalOperation, current: () => void): string | { held: string } {
  const { memoryStore: store, memoryProject: project, tasks } = scope;
  const identity = cliAttribution();
  if (!store || identity?.actor !== "agent") throw new InstructionRefusal(unavailable);
  const visible = (title: string, milestones: string[]) => {
    const text = milestones.join("\n");
    if (!tasks.publicMetadataText(title + "\n" + text)
      || !withoutPii([{ title, text, project }], scope.activeRouting(), scope.opts.cwd, scope.config.pii?.paths).length)
      throw new InstructionRefusal(unavailable);
  };
  // Read one projection, including shared goals, so a prefix cannot silently select
  // a different local goal when a foreign match is withheld.
  const goals = new Map(store.goals(project).map(goal => [goal.id, goal]));
  const checked = new Set<string>();
  const resolve = (ref: string): GoalView => {
    const matches = [...goals.values()].filter(goal => goal.id.startsWith(ref));
    if (matches.length !== 1) throw new InstructionRefusal(unavailable);
    const target = matches[0]!, pending = [target.id];
    while (pending.length) {
      const id = pending.pop()!;
      if (checked.has(id)) continue;
      const goal = goals.get(id);
      if (!goal || goal.project !== project) throw new InstructionRefusal(unavailable);
      checked.add(id);
      visible(goal.title, goal.milestones);
      for (const dependency of goal.dependsOn) pending.push(dependency);
    }
    return target;
  };
  const actor = identity.actor;
  if (operation.op === "new") {
    const { title, milestones } = operation;
    visible(title, milestones);
    const dependsOn = operation.dependencies.map(ref => resolve(ref).id);
    if (new Set(dependsOn).size !== dependsOn.length) throw new InstructionRefusal(unavailable);
    current();
    return store.goal({ title, milestones, dependsOn, scope: "project", project, actor });
  }
  const { id } = resolve(operation.id);
  current();
  if (operation.op === "link") {
    linkBoardGoal(scope, identity.peer, operation.task, id, current);
  } else if (operation.op === "take") {
    if (!store.take(id, actor).ok) return { held: id };
  } else store.goalState(id, operation.op === "state" ? operation.state : "done", actor);
  return id;
}
