import { registeredProjects } from "../cli/upgrade.ts";
import { processLiveness } from "../pi/process-signature.ts";
import { processSignatureAsync } from "@staix/agent-mem/platform";
import { type Board, type Task } from "./board.ts";
import { hubHome } from "./project.ts";
import { handoffCatchUpRow, handoffChunks, handoffConnectFailure, handoffStateGate, handoffTargetStopped, handoffEventFor, type HandoffEvent } from "./handoff.ts";
import { type Tasks } from "./tasks.ts";
import { ControlClient, HANDOFF_LOOKUP_CONNECT_MS, HANDOFF_LOOKUP_REQUEST_MS, readControl } from "./control-client.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonHandoffRuntimeScope {
  readonly board: Board;
  readonly handoffCatchUpState: Map<string, string>;
  readonly handoffFailures: Map<string, { cause: string; at: number; }>;
  readonly handoffLog: (target: string, cause: string, line: string) => void;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly projectId: string;
  readonly stopping: boolean;
  readonly tasks: Tasks;
}

export function createDaemonHandoffRuntime(scope: DaemonHandoffRuntimeScope) {
  async function handoffStateByKey(target: { id: string; stateDir: string; root: string }, projectRoot: string, key: string | undefined, current?: () => void): Promise<{ task: number; state: string; pr?: number; head?: string; seq?: number } | undefined> {
    if (key === undefined) return undefined;
    try {
      current?.();
      const client = await ControlClient.connect(target.stateDir, { role: "console", projectRoot }, HANDOFF_LOOKUP_CONNECT_MS);
      try {
        current?.();
        const reply = await client.request({ t: "task_handoff_by_key", projectId: scope.projectId, key }, HANDOFF_LOOKUP_REQUEST_MS);
        return reply.ok === true && reply.found === true && Number.isSafeInteger(reply.task) && typeof reply.state === "string" ? { task: reply.task, state: reply.state, ...(Number.isSafeInteger(reply.pr) ? { pr: reply.pr } : {}), ...(typeof reply.head === "string" ? { head: reply.head } : {}), ...(Number.isSafeInteger(reply.seq) ? { seq: reply.seq } : {}) } : undefined;
      } finally { client.close(); }
    } catch { return undefined; }
  }
  /** The head a handoff reports: the owner's `refs.commit`, else the receipt's verified head. Only a full 40-hex SHA crosses; anything else is dropped. */
  const handoffHead = (task: Task): string | undefined => { const head = task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead; return typeof head === "string" && /^[0-9a-f]{40}$/.test(head) ? head : undefined; };
  /**
   * #604 TARGET side: tell the origin project's daemon about a state change of a task it handed us. Best effort and never blocking a board write: an origin that is down, or a notice that fails, is
   * read by the origin's periodic catch-up (#733), so a missed event stays missed for at most one period. #733: the event carries `seq`, the task's flow revision, to an origin that advertises
   * `task_handoff_seq`, so it can order events that arrive out of order; the two new events (`changes_requested`, `reopened`) go only to such an origin, which is the one that knows them.
   */
  const handoffNotifyOrigin = (task: Task, entry: { event: string }): void => {
    const event: HandoffEvent | undefined = handoffEventFor(entry.event, task.state);
    const origin = event ? scope.board.handoffOrigin(task.id) : undefined;
    if (!event || !origin) return;
    const seq = Math.max(1, task.history.length);
    void (async () => {
      try {
        const project = registeredProjects(hubHome()).find(candidate => candidate.id === origin.projectId);
        const descriptor = project && readControl(project.stateDir);
        if (!project) { scope.handoffLog(origin.projectId, "project not registered (moved?)", `handoff follow-back to ${origin.projectId} not sent: project not registered (moved?)`); return; }
        if (!descriptor) { scope.handoffLog(origin.projectId, "not running", `handoff follow-back to ${origin.projectId} not sent: its hub is not running (its next catch-up reads the state)`); return; }
        if (!descriptor.features?.includes("task_handoff")) { scope.handoffLog(origin.projectId, "too old for handoffs", `handoff follow-back to ${origin.projectId} not sent: its hub is too old for handoffs`); return; }
        const sequenced = descriptor.features.includes("task_handoff_seq");
        if (!sequenced && (event === "changes_requested" || event === "reopened")) return;
        const client = await ControlClient.connect(project.stateDir, { role: "console", projectRoot: descriptor.cwd ?? project.root }, 3000);
        try { await client.request({ t: "task_handoff_event", event: { projectId: scope.projectId, remoteTask: task.id, state: event, ...(sequenced ? { seq } : {}), ...(typeof task.sdlc?.pr === "number" ? { pr: task.sdlc.pr } : {}), ...(handoffHead(task) ? { head: handoffHead(task) } : {}) } }, 5000); }
        finally { client.close(); }
      } catch (error) { scope.handoffLog(origin.projectId, handoffConnectFailure(error, { id: origin.projectId, root: origin.projectId }).cause, `handoff follow-back to ${origin.projectId} failed: ${handoffConnectFailure(error, { id: origin.projectId, root: origin.projectId }).cause} (its next catch-up reads the state)`); }
    })();
  };
  /**
   * #604 ORIGIN side: for every handoff this project made that is still open, ask the target (if it is running) where the task stands now, and record the answer. #733 (H2, H5): it runs at start,
   * every `handoffCatchUpMs` (5 minutes), and when a target's control descriptor changes (`handoffWatch`), over every row `handoffCatchUpRow` keeps (no 200 cap), asked in chunks of 200 over one
   * connection per target. One pass at a time, in the background, never holding a board write; a request that arrives while a pass runs is queued and drained when it ends, never dropped; a target that is down or refused is asked again at the next pass. `only` limits a pass to a set of targets.
   */
  let handoffCatchUpRunning = false;
  // A request that arrives while a pass runs is not dropped: the targets it names (or "all") are queued and the pass that is running drains them when it ends, so a watcher that already recorded a
  // new descriptor never loses its catch-up to the guard (it would otherwise wait for the next period, which is the delay this exists to remove).
  let handoffQueuedAll = false;
  const handoffQueued = new Set<string>();
  /** The pass that is running, so an awaited sync (`ahub task handoff --sync`, #734) can wait for it and then run its own: a sync answers with the state AFTER a pass that began when it was asked. */
  let handoffRunning: Promise<void> | undefined;
  const handoffCatchUp = async (only?: ReadonlySet<string>, wait = false, guard?: () => void): Promise<void> => {
    guard?.();
    if (scope.stopping) return;
    if (handoffCatchUpRunning) {
      if (wait) { await handoffRunning?.catch(() => {}); return handoffCatchUp(only, wait, guard); }
      if (only === undefined) handoffQueuedAll = true; else for (const remote of only) handoffQueued.add(remote);
      return;
    }
    handoffCatchUpRunning = true;
    let targets = only;
    const run = (async () => {
      // Only the first pass belongs to this caller. Drain independently queued watcher work even on revocation.
      let failed = false, failure: unknown;
      for (;;) {
        try { await handoffCatchUpPass(targets, guard); }
        catch (error) { failed = true; failure = error; }
        guard = undefined;
        if (scope.stopping || !handoffQueuedAll && !handoffQueued.size) {
          if (failed) throw failure;
          return;
        }
        targets = handoffQueuedAll ? undefined : new Set(handoffQueued);
        handoffQueuedAll = false; handoffQueued.clear();
      }
    })();
    handoffRunning = run;
    try { await run; } finally { handoffCatchUpRunning = false; handoffRunning = undefined; }
  };
  const handoffCatchUpPass = async (only?: ReadonlySet<string>, guard?: () => void): Promise<void> => {
    const now = Date.now();
    const byProject = new Map<string, number[]>();
    for (const row of scope.board.handoffOutboundOpen()) {
      if (!handoffCatchUpRow(row, now) || only !== undefined && !only.has(row.remoteProject)) continue;
      byProject.set(row.remoteProject, [...(byProject.get(row.remoteProject) ?? []), row.remoteTask]);
    }
    await scope.opts.handoffCatchUpHold?.();   // after the pass chose its targets, so a test can hold a pass that has committed to a set
    guard?.();
    for (const [remote, ids] of byProject) {
      guard?.();
      if (scope.stopping) return;
      try {
        const project = registeredProjects(hubHome()).find(candidate => candidate.id === remote);
        if (!project) { handoffStateGate(scope.handoffCatchUpState, remote, "moved"); scope.handoffLog(remote, "project not registered (moved?)", `handoff catch-up of ${remote} skipped: project not registered (moved?)`); continue; }
        const before = readControl(project.stateDir);
        const signature = before?.pidSignature && Number.isSafeInteger(before.pid) && before.pid! > 0
          ? await processSignatureAsync(before.pid!).catch(() => undefined) : undefined;
        if (scope.stopping) return;
        const currentProject = registeredProjects(hubHome()).find(candidate => candidate.id === remote);
        if (!currentProject || currentProject.root !== project.root || currentProject.stateDir !== project.stateDir) {
          handoffStateGate(scope.handoffCatchUpState, remote, "moved");
          scope.handoffLog(remote, "project not registered (moved?)", `handoff catch-up of ${remote} skipped: project not registered (moved?)`);
          continue;
        }
        const descriptor = readControl(project.stateDir);
        const sameIdentity = before?.pid === descriptor?.pid && before?.pidSignature === descriptor?.pidSignature;
        if (handoffTargetStopped(descriptor, (pid, expected) => processLiveness(pid, expected, () => sameIdentity ? signature : undefined))) {
          scope.handoffFailures.set(remote, { cause: "not running", at: Date.now() });
          if (handoffStateGate(scope.handoffCatchUpState, remote, "stopped")) scope.log(`handoff catch-up of ${remote} skipped: its hub is not running`);
          continue;
        }
        handoffStateGate(scope.handoffCatchUpState, remote, "available");
        if (!descriptor) continue; // handoffTargetStopped handles absence above
        if (!descriptor.features?.includes("task_handoff")) { scope.handoffLog(remote, "too old for handoffs", `handoff catch-up of ${remote} skipped: its hub is too old for handoffs`); continue; }
        guard?.();
        const client = await ControlClient.connect(project.stateDir, { role: "console", projectRoot: descriptor.cwd ?? project.root }, 3000);
        let answered = true;
        try {
          for (const chunk of handoffChunks(ids)) {
            if (scope.stopping) return;
            guard?.();
            const reply = await client.request({ t: "task_handoff_states", projectId: scope.projectId, tasks: chunk }, 5000);
            // `request` resolves {ok: false} on a timeout or a dropped connection, and a target may refuse: neither throws, and neither is an answer. Name it (fixed phrase, never the target's text) and stop this target's chunks.
            if (!reply.ok || !Array.isArray(reply.states)) { answered = false; break; }
            scope.tasks.handoffCaughtUp(remote, reply.states);
          }
        } finally { client.close(); }
        if (!answered) { scope.handoffLog(remote, "no answer to the state request: check `ahub status` in that project", `handoff catch-up of ${remote} failed: no answer to the state request (asked again at the next pass; check \`ahub status\` in that project)`); continue; }
        scope.handoffFailures.delete(remote);   // this target answered: whatever failed before is over
      } catch (error) { guard?.(); const failure = handoffConnectFailure(error, { id: remote, root: remote }); scope.handoffLog(remote, failure.cause, `handoff catch-up of ${remote} failed: ${failure.cause} (asked again at the next pass)`); }
    }
  };
  /** #733: a target that restarted, or moved to a new control port, is caught up at once instead of at the next period. The first reading of a target only records it (the start-up pass covers it). */
  const handoffDescriptors = new Map<string, string>();
  const handoffWatch = (): void => {
    const changed = new Set<string>();
    const targets = new Set(scope.board.handoffOutboundOpen().filter(row => handoffCatchUpRow(row, Date.now())).map(row => row.remoteProject));
    for (const target of scope.handoffCatchUpState.keys()) if (!targets.has(target)) scope.handoffCatchUpState.delete(target);
    for (const target of handoffDescriptors.keys()) if (!targets.has(target)) handoffDescriptors.delete(target);
    for (const remote of targets) {
      const project = registeredProjects(hubHome()).find(candidate => candidate.id === remote);
      const descriptor = project && readControl(project.stateDir);
      const seen = descriptor ? `${descriptor.instanceId ?? ""}|${descriptor.url}|${descriptor.pid ?? ""}|${descriptor.pidSignature ?? ""}` : "";
      const before = handoffDescriptors.get(remote);
      handoffDescriptors.set(remote, seen);
      if (before !== undefined && before !== seen && seen) changed.add(remote);
    }
    if (changed.size) void handoffCatchUp(changed);   // one request for the whole changed set: none of them waits for another to finish
  };

  return {
    handoffCatchUp,
    handoffStateByKey,
    handoffNotifyOrigin,
    handoffWatch,
  };
}
