import { shellQuote } from "../../primitives.ts";
import { parseHandoffArgs, splitHandoffPresentation } from "../../cli/handoff-args.ts";
import { registeredProjects } from "../registry.ts";
import { HandoffRefusal, handoffCatchUpRow, parseHandoff, resolveTarget } from "../handoff.ts";
import { canonicalPath, hubHome } from "../project.ts";
import { OperationalAuthorityError } from "../operational-authority.ts";
import type { Sock } from "../daemon.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";
import { conductorPeer } from "../conductor.ts";
import { CONVERSATION_ROUTE, sanitize } from "../envelope.ts";
import { isClosedTaskState } from "../board.ts";
import { MAX_PROMPT_BYTES } from "../instruction-receipt.ts";
import { SCREEN_MAX_BYTES } from "../inference.ts";
import { personOrConductor, personStepGrant } from "../sdlc-person-step.ts";
import { clearInstructionInput } from "./instructed-screen.ts";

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
export async function instructedHandoff(scope: DaemonScope, peer: string, handoff: Handoff, current: () => void, checkLookup?: () => void): Promise<string> {
  current();
  scope.taskOpsInFlight++;
  try {
    return await scope.operationalContext.run({ actor: peer, current, checkLookup }, () => scope.taskOp(peer, handoff.op, handoff.args));
  } finally { scope.taskOpsInFlight--; }
}

/** Only the CLI uses this admission. No denial of a typed instruction, including a
 * consumed receipt, can be retried here as a conversational grant. */
export function conversationalHandoff(scope: DaemonScope, m: ControlMessage, exact: (scope: DaemonScope, m: ControlMessage) => void): void {
  const { c, sock, msg, reply } = m;
  const refuse = (cause: string) => reply({ ok: false, error: CONVERSATION_ROUTE + " " + cause });
  if (c.role !== "tools" || !c.peer || c.toolsOwner || c.externalOwner || c.instructed
    || Object.keys(msg).some(k => !["t", "rid", "session", "handoff"].includes(k))
    || msg.session !== undefined && (typeof msg.session !== "string" || !msg.session || /\s/.test(msg.session))
    || !Array.isArray(msg.handoff) || !msg.handoff.every((a: unknown) => typeof a === "string")
    || Buffer.byteLength(JSON.stringify(msg.handoff)) > MAX_PROMPT_BYTES) return refuse("Invalid handoff request or delegated caller.");
  const peer = c.peer;
  const denied = "Handoff authority is unavailable. Check the selected project, conductor role and public turn.";
  const ports = {
    conductor: (by: string) => conductorPeer(scope.config.roles) === by,
    rostered: (by: string) => scope.bus.isRostered(by),
    privateTurn: (by: string) => scope.turns.get(by)?.private || scope.contextPii(by)
      || scope.board.peerTaskSignals(by).some(t => !isClosedTaskState(t.state) && (t.signals.includes("pii") || t.signals.includes("pii_path"))),
  };
  try {
    const step = "hand off work", command = "ahub task handoff --list";
    if (personOrConductor(peer, ports, step, command) !== "conductor") return refuse(denied);
    const live = scope.operationalCurrent(sock);
    live();
    if (msg.session && scope.instructionReceipts.requiresExactHandoff(msg.session))
      return exact(scope, { ...m, msg: { ...msg, t: "instruction_execute" } });
    const argv = ["task", "handoff", ...msg.handoff];
    const handoff = exactHandoff(argv);
    if (!handoff) return refuse("Use task handoff --project or --sync. Check ahub task handoff --list before retrying.");
    const grant = personStepGrant(peer, ports, step, command);
    const targets = bindHandoff(scope, handoff);
    const inputs = [argv.join(" "), JSON.stringify(argv)];
    const privacy = () => new HandoffRefusal("pii_task", "The handoff did not clear the privacy check. Review the source task and arguments, then check the origin with ahub status.");
    const current = () => {
      live();
      if (sock.data !== c || c.peer !== peer || c.toolsOwner || c.externalOwner || c.closed || !grant.current()
        || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld
        || msg.session && scope.instructionReceipts.requiresExactHandoff(msg.session)) throw new HandoffRefusal("no_authority", `${denied} Verify the conductor with ahub roles.`);
      targets();
      const task = handoff.taskId !== undefined ? scope.board.get(handoff.taskId) : undefined;
      if (inputs.some(text => Buffer.byteLength(text) > SCREEN_MAX_BYTES))
        throw new HandoffRefusal("invalid", `Handoff arguments exceed the ${SCREEN_MAX_BYTES}-byte privacy screen limit. Shorten the arguments and check ahub task handoff --list before retrying.`);
      if (handoff.taskId !== undefined && (!task || scope.tasks.isPii(task) || task.signals.includes("pii_path") || task.signals.includes("pii"))
        || inputs.some(text => !scope.tasks.publicMetadataText(text))) throw privacy();
    };
    const run = async () => {
      current();
      for (const text of inputs) {
        const clear = await clearInstructionInput(scope, text);
        current();
        if (clear === undefined) throw new HandoffRefusal("pii_task", "The privacy screen is unavailable or timed out. Check ahub status and restore screening before retrying.");
        if (!clear) throw privacy();
      }
      const admitted = scope.admitOperational(sock, handoff.command, true);
      const guard = () => { current(); admitted(); };
      return instructedHandoff(scope, peer, handoff, guard, guard);
    };
    void run().then(output => reply({ ok: true, output }),
      error => refuse(error instanceof HandoffRefusal ? sanitize(error.message) : "Handoff not confirmed. Check ahub task handoff --list before retrying."));
  } catch (error) {
    refuse(error instanceof HandoffRefusal ? sanitize(error.message) : denied);
  }
}
