import type { ClaudeLaunchProof } from "./claude-launch-proof.ts";
import type { createDaemonTaskPorts } from "./daemon-task-ports.ts";
import { join } from "node:path";
import { QuestionStore, questionView } from "./questions.ts";
import { QuestionDesk } from "./question-desk.ts";
import { type HubEvent } from "./events.ts";
import { type Board } from "./board.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonQuestionRuntimeScope {
  readonly board: Board;
  readonly bus: Bus;
  readonly claudeLaunchProof: ClaudeLaunchProof;
  readonly claudeSession: (peer: string) => { sessionId?: string; transcriptPath?: string; launchId?: string; };
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly event: (e: HubEvent) => boolean;
  readonly intervals: NodeJS.Timeout[];
  readonly log: (line: string) => void;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly nativeUnattended: (peer: string) => boolean;
  readonly opts: DaemonOptions;
  readonly recoveryActive: () => boolean;
  readonly settleCheck: (peer: PeerId) => void;
  readonly startupCleanup: (() => void | Promise<void>)[];
  readonly stopping: boolean;
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly taskPortsRuntime: Pick<ReturnType<typeof createDaemonTaskPorts>, "questionStore">;
  readonly tasks: Tasks;
}

export function createDaemonQuestionRuntime(scope: DaemonQuestionRuntimeScope) {
  // #1053: questions a peer asks the person. The store is the one record; the desk owns the waiting calls, supersede, cancel, expiry and the late-answer envelope.
  // Question text lives in hub.db and the envelope to the asking peer only: never a log line, an event, a notice or memory capture.
  scope.taskPortsRuntime.questionStore = new QuestionStore(join(scope.opts.stateDir, "hub.db"));
  scope.startupCleanup.push(() => scope.taskPortsRuntime.questionStore.close());
  const questionAttributions = new Map<string, TaskAttribution>();
  /**
   * The attribution of a question event. It is resolved ONLY when the question opens (`asked`, or `unavailable`, which has no set), by the rule `turn_end` uses, and cached by set. Every later event
   * of a set repeats the cached answer. A set with no cached answer (the hub restarted while the question was open, which `QuestionDesk.repair` leaves answerable, or the bounded map evicted it)
   * is `unattributed`: re-resolving it would put the person's answer, with its full latency, on whatever task the peer works on NOW, which is the read-time attribution this exists to prevent.
   */
  const withQuestionAttribution = (e: Extract<HubEvent, { type: "question" }>): HubEvent => {
    let attribution = questionAttributions.get(e.set);
    if (!attribution) {
      if (e.event === "asked" || e.event === "unavailable") {
        attribution = scope.taskAttribution(e.peer);
        if (e.set !== "-") { questionAttributions.set(e.set, attribution); if (questionAttributions.size > 512) questionAttributions.delete(questionAttributions.keys().next().value!); }
      } else attribution = { attribution: "unattributed" };
    }
    // A closed question's entry is released; a pending one keeps it for its answer.
    if (e.event === "answered" || e.event === "superseded" || e.event === "cancelled" || e.event === "expired") questionAttributions.delete(e.set);
    return { ...e, ...attribution };
  };
  const questionDesk = new QuestionDesk({
    store: scope.taskPortsRuntime.questionStore, now: () => Date.now(),
    waitMs: peer => scope.config.questions.wait_ms[scope.definitionOf(peer)?.kind ?? peer] ?? scope.definitionOf(peer)?.questionWaitMs ?? 45_000,
    ttlMs: () => scope.config.questions.ttl_s * 1000,
    // A peer that reports no native session (or is offline) is "": unknown never cancels a question. Claude's id comes from its facts hook, the others from `nativeSession`; never `sessionGeneration`, which a reconnect changes.
    session: peer => { const owner = scope.bus.peers.get(peer); return owner && owner.state !== "offline" ? String(scope.definitionOf(peer)?.transport === "claude-channel" ? scope.claudeSession(peer).sessionId ?? "" : owner.nativeSession ?? "") : ""; },
    unattended: peer => scope.opts.unattended === true || scope.nativeUnattended(peer) || (scope.definitionOf(peer)?.transport === "claude-channel" && scope.claudeLaunchProof.permissionLaunch(peer)?.unattended === true),
    isPrivate: (peer, task, piiTurn) => piiTurn === true || scope.contextPii(peer) || (task !== undefined && (() => { const row = scope.board.get(task); return !row || scope.tasks.isPii(row); })()),
    held: () => scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld,
    publish: env => { scope.bus.publish(env); },
    // #1278: a question is attributed once, when it is asked, by the rule `turn_end` uses (the task of the delivery the peer is working on, else its single open task, else unattributed), and
    // every later event of the same set carries that same answer: the person answers minutes later, when the peer's open tasks may have changed. The task a question names for itself is the
    // peer's claim and is not used. An `unavailable` question has no set and is attributed on the spot.
    event: e => { scope.event(e.type === "question" ? withQuestionAttribution(e) : e); if (e.type === "question" && e.event !== "asked" && e.event !== "pending" && e.event !== "unavailable") queueMicrotask(() => scope.settleCheck(e.peer)); }, // #1054: a closed question may be the last thing a run waited on
    peerKnown: peer => scope.bus.peers.has(peer) || (scope.bus.knownPeers().includes(peer) && scope.membershipAllowed(peer)),
  });
  const instructedQuestionViews = () => scope.taskPortsRuntime.questionStore.instructedAnswers().filter(row => !row.private && !scope.contextPii(row.peer) && (row.task === undefined || (() => { const task = scope.board.get(row.task); return !!task && !scope.tasks.isPii(task); })())).map(questionView);
  // #1053: expiry (`questions.ttl_s`), a changed native session, an envelope a refused publish still owes, and old settled rows. Pushed here, after the desk exists, like the other late timers.
  const questionTimer = setInterval(() => { try { if (!scope.stopping && !scope.recoveryActive()) questionDesk.sweep(); } catch { scope.log("question sweep failed; the rows keep their state"); } }, scope.opts.questionSweepMs ?? 5_000);
  questionTimer.unref?.(); scope.intervals.push(questionTimer);

  return {
    questionDesk,
    instructedQuestionViews,
  };
}
