import { shellQuote } from "../../primitives.ts";
import { parseHandoffArgs, splitHandoffPresentation } from "../../cli/handoff-args.ts";
import { registeredProjects } from "../registry.ts";
import { HandoffRefusal, handoffCatchUpRow, parseHandoff, resolveTarget } from "../handoff.ts";
import { canonicalPath, hubHome } from "../project.ts";
import { OperationalAuthorityError } from "../operational-authority.ts";
import type { Sock } from "../daemon.ts";
import type { DaemonScope } from "./scope.ts";

/** Only the transcript supplies execution data. CLI arguments are an optional additional constraint. */
export function exactHandoff(argv: readonly string[], requested?: string[]) {
  if (argv[0] !== "task" || argv[1] !== "handoff") return;
  const { operands, flags } = splitHandoffPresentation(argv.slice(2));
  const colors = flags.filter(flag => flag.startsWith("--color="));
  if (colors.length > 1 || colors.some(flag => !/^--color=(auto|always|never)$/.test(flag))) return;
  const parsed = parseHandoffArgs(operands);
  if ("usage" in parsed || requested && JSON.stringify(parseHandoffArgs(requested)) !== JSON.stringify(parsed)) return;
  if ("view" in parsed) {
    if (parsed.view !== "sync") return;
    return { command: "task handoff sync", op: "hub_task_handoff_sync", args: {}, taskId: undefined } as const;
  }
  return { command: "task handoff", op: "hub_task_handoff", args: parseHandoff(parsed), taskId: parsed.task } as const;
}

type Handoff = NonNullable<ReturnType<typeof exactHandoff>>;

/** Map only checks of the conductor grant and audit into actionable, bounded refusals. */
export function handoffAuthority(scope: DaemonScope, sock: Sock, handoff: Handoff, argv: readonly string[]) {
  let consumed = false;
  const check = <T>(run: () => T, admission = false): T => {
    try { return run(); }
    catch (error) {
      const role = error instanceof OperationalAuthorityError;
      if (!role && !admission) throw error;
      const reason = role ? "a current conductor role is required for instructed handoff" : "the hub could not confirm conductor admission and audit";
      const status = consumed ? "receipt was consumed" : "receipt was not consumed";
      // Never render a private source or its operands in a recovery command.
      const task = handoff.taskId === undefined ? undefined : scope.board.get(handoff.taskId);
      const safe = (handoff.taskId === undefined || task && !scope.tasks.isPii(task) && !task.signals.includes("pii_path") && !task.signals.includes("pii"))
        && scope.tasks.publicMetadataText(JSON.stringify(argv));
      const command = handoff.op === "hub_task_handoff_sync" ? "--sync" : safe ? argv.slice(2).map(shellQuote).join(" ") : "--list";
      throw new HandoffRefusal("no_authority", `${reason}. The ${status}. Check the handoff list before retrying. The person can run this in a terminal:\n\ncd ${shellQuote(scope.opts.cwd)} && ahub task handoff ${command}`);
    }
  };
  const current = check(() => scope.operationalCurrent(sock));
  return {
    current: () => check(current),
    admit(receipt: string) {
      consumed = true;
      const admitted = check(() => scope.admitOperational(sock, handoff.command, receipt), true);
      return () => check(admitted);
    },
  };
}

/** Bind before screening. A moved registration, a changed path alias or new sync work needs a fresh instruction. */
export function bindHandoff(scope: DaemonScope, handoff: Handoff): () => void {
  const origin = { id: scope.projectId, root: scope.opts.cwd };
  const changed = () => { throw new HandoffRefusal("mismatch", "handoff targets changed, inspect ahub task handoff --list and issue a fresh instruction"); };
  if (handoff.op === "hub_task_handoff") {
    const resolve = () => resolveTarget(handoff.args.project, registeredProjects(hubHome()), origin, canonicalPath);
    const target = resolve();
    return () => {
      const now = resolve();
      if (scope.projectId !== origin.id || scope.opts.cwd !== origin.root || target.id !== now.id || target.root !== now.root || target.stateDir !== now.stateDir) changed();
    };
  }
  // --sync covers only eligible outgoing rows present at admission. A pass may itself close rows.
  const snapshot = () => {
    const projects = new Map(registeredProjects(hubHome()).map(project => [project.id, project]));
    const now = Date.now();
    return scope.board.handoffOutboundOpen().filter(row => handoffCatchUpRow(row, now)).map(row => {
      const project = projects.get(row.remoteProject);
      if (row.localTask !== null) {
        const task = scope.board.get(row.localTask);
        if (!task || scope.tasks.isPii(task) || task.signals.includes("pii") || task.signals.includes("pii_path")) {
          throw new HandoffRefusal("pii_task", `a private or missing source task prevents instructed sync. The person can sync in a terminal with cd ${shellQuote(origin.root)} && ahub task handoff --sync`);
        }
      }
      return JSON.stringify([row.remoteProject, project?.root, project?.stateDir, row.remoteTask, row.localTask]);
    });
  };
  const accepted = new Set(snapshot());
  return () => {
    if (scope.projectId !== origin.id || scope.opts.cwd !== origin.root || snapshot().some(key => !accepted.has(key))) changed();
  };
}

/** Stay on the originating tools identity. No child process and no console authorization. */
export async function instructedHandoff(scope: DaemonScope, peer: string, handoff: Handoff, current: () => void): Promise<string> {
  current();
  scope.taskOpsInFlight++;
  try {
    return await scope.operationalContext.run({ actor: peer, current }, () => scope.taskOp(peer, handoff.op, handoff.args));
  } finally { scope.taskOpsInFlight--; }
}
