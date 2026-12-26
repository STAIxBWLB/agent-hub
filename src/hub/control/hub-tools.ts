// #1830 S2a: the `hub_*` tool dispatch moved out of startDaemon. Every name it read from the daemon's scope is a field of `scope` (src/hub/control/scope.ts).
import { attestedClaude } from "./conductor-session.ts";
import { probeSessionGeneration } from "../guidance-probes.ts";
import { EXECUTION_REFERENCE_LIMITS, executionText } from "../execution-reference.ts";
import { conductorPeer } from "../conductor.ts";
import { USER, type PeerId } from "../envelope.ts";
import { parseGuidanceCreateInput, parseGuidanceIdQuery } from "../guidance-variants.ts";
import { BOUNDED_TASK_TOOLS, CONDUCTOR_TOOL_NAMES, GUIDANCE_TOOL_NAMES, LINEAGE_TOOL_NAMES } from "../hub-tools.ts";
import { correctionInput } from "../memory-candidates.ts";
import { isReviewObserverExcluded, reviewCaptureExcluded } from "../memory-policy.ts";
import { memoryReviewScope } from "../memory-review.ts";
import { MEMORY_READ_TOOLS, validateMemoryRead } from "../read-tools.ts";
import { unboundAcpDecision } from "../review-stop.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import type { Sock } from "../daemon.ts";
import type { DaemonScope } from "./scope.ts";
import { briefField, reviewTurnCard, reviewerView, specRoutingOps, visualTool } from "./hub-tool-helpers.ts";
import { taskOpPart1 } from "./task-ops.ts";

export async function taskOpBody(scope: DaemonScope, by: PeerId, op: string, a: Record<string, any>, inProcess = false, piiTurn = false, toolSocket?: Sock, lineageTurns?: boolean): Promise<string> {
  if (scope.startupSpecPending() && specRoutingOps.has(op)) {
    await scope.firstSpecProbe;
    // refusal:by-design world-action: routing is held by the hub until it finishes stopping or recovering.
    if (scope.stopping || scope.recoveryActive()) throw new PreEffectToolRefusal("task routing is held by recovery or shutdown");
  }
  if (op === "hub_visual" || op === "hub_visual_show") return visualTool(scope, by, op, a, piiTurn);
  // #1646 T3: a brief file read is the reviewer's read of the commit it approves. A PII or private turn reads none: its words
  // may carry the PII, and the file body would be a second carrier of it.
  if (op === "hub_review_file") {
    // refusal:by-design operator-knowledge: whether this turn is private or PII is the console operator's setting, so no command the caller runs lifts it.
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("review brief files are unavailable during a PII or private turn; read them in a turn without the private task");
    return await scope.tasks.reviewFile(by, a);
  }
  const reviewTurn = scope.reviewObserverHeld(by) || scope.bus.lastDeliveredTo(by).some(isReviewObserverExcluded);
  if (reviewTurn || op === "hub_review" && reviewCaptureExcluded(op, JSON.stringify(a))) scope.progress.clearPeer(by);
  if (op === "hub_readback_report") {
    // #1658 T4: the report is the bound reader's; a private, PII or review-observer turn writes none.
    // refusal:by-design operator-knowledge: whether a turn is private, PII or a review observer's is the console operator's setting, so no command the caller runs lifts it.
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || reviewTurn || scope.reviewObserverInput(by)) throw new PreEffectToolRefusal("read-back reports are unavailable in private or review input; retry in a public reader turn");
    // refusal:by-design world-action: recovery and shutdown are the hub's own state, released by the hub, so the write waits for that release rather than a caller command.
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) throw new PreEffectToolRefusal("recovery or shutdown holds read-back writes; wait for release and retry");
    return JSON.stringify(await scope.tasks.specReadbackReport(by, a, () => scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld ? "read-back write held by recovery or shutdown" : undefined));
  }
  if (op === "hub_survey_report") {
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || reviewTurn || scope.reviewObserverInput(by)) throw new PreEffectToolRefusal("survey reports are unavailable in private or review input; retry in a public current-owner context");
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) throw new PreEffectToolRefusal("recovery or shutdown holds survey writes; wait for release and retry");
    return JSON.stringify(await scope.tasks.surveyReport(by, a, () => scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld ? "survey write held by recovery or shutdown" : undefined));
  }
  if (op === "hub_audit_report") {
    // #1403 A4, A5: finding text of an open important security finding is the auditor's and a reviewer's to read, never a PII turn's, a review observer's or memory's.
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || reviewTurn || scope.reviewObserverInput(by)) throw new PreEffectToolRefusal("audit reports are unavailable in private or review input; retry in a public current-owner context");
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) throw new PreEffectToolRefusal("recovery or shutdown is holding audit writes; wait for release and read the audit before retrying");
    return JSON.stringify(await scope.tasks.auditReport(by, a));
  }
  if (GUIDANCE_TOOL_NAMES.has(op)) {
    if (op === "hub_guidance_list" || op === "hub_guidance_show") return JSON.stringify(scope.guidanceRead(by, op === "hub_guidance_list" ? "list" : "show", a, piiTurn));
    const excluded = piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by) || reviewTurn || scope.reviewObserverInput(by);
    if (excluded) throw new PreEffectToolRefusal("guidance writes are unavailable in private or review input; retry in a public current-owner context");
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) throw new PreEffectToolRefusal("recovery or shutdown is holding guidance writes; wait for release and inspect the task before retrying");
    if (op === "hub_guidance_create") {
      let variant; try { variant = parseGuidanceCreateInput(a); } catch { throw new PreEffectToolRefusal("guidance create accepts only a complete bounded V1 variant; remove unknown wrapper fields before retrying"); }
      return JSON.stringify({ ok: true, receipt: await scope.tasks.guidanceVariantCreate(by, variant) });
    }
    let selector; try { selector = parseGuidanceIdQuery(a, true); } catch { throw new PreEffectToolRefusal("guidance withdrawal needs task epoch, current flow and variant id only; refresh the selected task before retrying"); }
    return JSON.stringify({ ok: true, receipt: await scope.tasks.guidanceVariantWithdraw(by, selector) });
  }
  if (LINEAGE_TOOL_NAMES.has(op)) {
    const excluded = piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by) || reviewTurn || scope.reviewObserverInput(by);
    if (op === "hub_lineage_show") return JSON.stringify(scope.executionLineageRead(by, a, piiTurn, lineageTurns));
    if (excluded) throw new PreEffectToolRefusal("execution reference linking is unavailable in a private or review-observer context; retry only in a public task context");
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) throw new PreEffectToolRefusal("recovery or shutdown is holding execution reference links; wait for release and retry");
    // Screening may outlive this turn. Never borrow a replacement turn, even for the same task.
    const origin = by === USER ? undefined : scope.turns.get(by);
    const observed = (taskId: number) => {
      if (!origin || scope.turns.get(by) !== origin) return;
      const seen = origin.attribution;
      if (seen.task === taskId && (seen.attribution === "delivery" || seen.attribution === "launch_env")) return origin.id;
    };
    return JSON.stringify({ ok: true, link: await scope.tasks.linkExecutionReference(by, a, observed) });
  }
  if (op === "hub_review_decide") {
    const turn = scope.turns.get(by), adapter = scope.bus.peers.get(by);
    const client = toolSocket?.data, role = client?.role;
    const generation = adapter?.sessionGeneration, session = adapter?.nativeSession;
    const definition = scope.definitionOf(by);
    const claude = definition?.transport === "claude-channel";
    const launchId = client?.launchId;
    const boundSocket = () => {
      if (!toolSocket || !client || client !== toolSocket.data || client.role !== role || client.closed
        || client.peer !== by || client.detachedByPerson || client.externalOwner || client.toolsOwner
        || toolSocket.readyState !== WebSocket.OPEN || !adapter) return false;
      if (definition?.start?.daemonPort === "owned-acp") {
        // Jcode has no sessionGeneration. Recheck the tools hello against the live ACP owner.
        if (role !== "tools" || !launchId || client.launchId !== launchId || !("ownsLaunch" in adapter)
          || typeof adapter.ownsLaunch !== "function" || !adapter.ownsLaunch(launchId)
          || !executionText(session, EXECUTION_REFERENCE_LIMITS.id) || adapter.nativeSession !== session)
          throw new PreEffectToolRefusal("The Jcode launch or session changed. Retry hub_review_decide in the current hub-owned session.");
        return true;
      }
      if (unboundAcpDecision(definition, adapter))
        throw new PreEffectToolRefusal("This ACP session cannot bind a review decision. Ask the person to use ahub task escalate for a board hold and arev decide for an AREV stop in a terminal.");
      if (!probeSessionGeneration(generation) || adapter.sessionGeneration !== generation || adapter.nativeSession !== session)
        throw new PreEffectToolRefusal("Conductor session generation unavailable or changed. Reconnect the current native session and retry hub_review_decide there.");
      const owner = claude ? scope.claudeLaunchProof.owner(by) : undefined;
      if (claude && (owner !== adapter || !owner.attached)) return false;
      if (role === "peer") return claude
        && client.peerGeneration === generation && adapter.ownsSocket?.(toolSocket) === true;
      if (role !== "tools") return false;
      if (!executionText(session, EXECUTION_REFERENCE_LIMITS.id))
        throw new PreEffectToolRefusal("Conductor shell has no native session binding. Reconnect the current native session and retry hub_review_decide there.");
      if (!claude) return true;
      return attestedClaude(scope, by, adapter, client.claudeSessionId) === session;
    };
    const current = () => {
      const direct = inProcess ? !!turn && scope.turns.get(by) === turn : boundSocket();
      if (!direct || !adapter || scope.bus.peers.get(by) !== adapter || adapter.state === "offline"
        || !scope.membershipAllowed(by) || conductorPeer(scope.config.roles) !== by || scope.childToolAuthority.getStore()
        || piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || reviewTurn || scope.reviewObserverHeld(by)
        || scope.reviewObserverInput(by) || scope.recoveryActive() || scope.stopping)
        throw new PreEffectToolRefusal("Use hub_review_decide only in the configured conductor's own public session outside recovery.");
    };
    current();
    return scope.tasks.reviewDecide(by, a, current);
  }
  if (op === "hub_ask_answer") {
    if (by === USER || conductorPeer(scope.config.roles) !== by) throw new PreEffectToolRefusal("only the configured conductor may record an instructed answer; the person can use ahub console");
    if (scope.childToolAuthority.getStore()) throw new PreEffectToolRefusal("delegated runs cannot record person answers; use ahub console");
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || scope.reviewObserverInput(by)) throw new PreEffectToolRefusal("private or observer context cannot record person answers; use ahub console");
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["set", "answers", "instruction"].includes(key))) throw new PreEffectToolRefusal("answer takes set, answers and instruction only; correct the fields or use ahub console");
    const result = scope.questionDesk.instructedAnswer(a.set, a.answers, a.instruction, by);
    if (!result.ok) throw new PreEffectToolRefusal(result.error);
    return JSON.stringify({ ok: true, questionSet: result.row.set, state: result.row.state, actor: by, instructed: true });
  }
  if (op === "hub_ask") {
    // #1053: a structured question for the person. Refused before any row for a read-only instance, a PII turn's own words are marked private by the desk's `isPrivate`.
    if (by === USER) throw new PreEffectToolRefusal("hub_ask is for the agents of this project; the person answers with the console (ahub status shows open questions)");
    if (scope.recoveryActive() || scope.stopping) throw new PreEffectToolRefusal("recovery or shutdown is holding questions; ask again once the hub is back");
    const signal = scope.invocationRequestSignal.getStore()?.signal;
    const result = await scope.questionDesk.ask(by, a, { ...(signal ? { signal } : {}), piiTurn });
    return JSON.stringify(result);
  }
  if (op === "hub_set_title") {
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "title")) return JSON.stringify({ ok: false, reason: "invalid", error: "hub_set_title accepts only title; provide a public name of 1-80 normalized characters" });
    return JSON.stringify(await scope.setSessionTitle(by, a.title, true, piiTurn));
  }
  if (op === "hub_supervision_list" || op === "hub_supervision_accept" || op === "hub_supervision_dismiss") {
    // #1221 T2: the queue carries public board facts only, so a private turn neither reads nor decides one.
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("supervision proposals are unavailable during a private or PII turn");
    if (op === "hub_supervision_list") {
      if (a && (typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "task") || a.task !== undefined && (!Number.isSafeInteger(a.task) || a.task < 1)))
        throw new PreEffectToolRefusal("hub_supervision_list takes only an optional task id");
      const rows = await scope.supervisionProposals.read(by, a?.task);
      // `refused` is the queue's own count of readings a bound refused instead of storing: a full queue is visible here.
      return JSON.stringify({ mode: scope.supervisionMode(), proposals: rows.map(scope.proposalView), refused: scope.supervisionProposals.refusedReadings(),
        ...(rows.length ? {} : { note: scope.supervisionMode() === "off" ? "supervision is off; a person turns it on with `ahub settings set supervision.mode advisory`" : "no supervision proposal is pending on your tasks" }) });
    }
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "id") || typeof a.id !== "string")
      throw new PreEffectToolRefusal(`${op} takes only a proposal id`);
    if (scope.stopping || scope.recoveryActive()) throw new PreEffectToolRefusal("recovery or shutdown is holding supervision decisions");
    const decision = await scope.supervisionProposals.decide(by, a.id, op === "hub_supervision_accept" ? "accept" : "dismiss");
    if (!decision.ok) throw new PreEffectToolRefusal(decision.error);
    return JSON.stringify({ ok: true, proposal: scope.proposalView(decision.proposal), ...(decision.receipt ? { receipt: decision.receipt } : {}) });
  }
  if (inProcess && (op === "hub_task_propose" || op === "hub_review" || op === "hub_task_pr_reply") && a && typeof a === "object" && Object.hasOwn(a, "request_id")) throw new PreEffectToolRefusal("request_id replay keys require the control-protocol task transport");
  if (BOUNDED_TASK_TOOLS.has(op)) {
    const keys = op === "hub_task_spec" ? ["id"] : op === "hub_check_start" ? ["id", "check", "files"] : ["run"];
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !keys.includes(key))
      || (keys.includes("id") ? !Number.isSafeInteger(a.id) || a.id < 1 : typeof a.run !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(a.run))) throw new PreEffectToolRefusal("invalid bounded task request");
    if (by !== USER && (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by))) throw new PreEffectToolRefusal("bounded task tools unavailable during a PII turn");
  }
  if (op === "hub_specs" && (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by))) throw new PreEffectToolRefusal("spec inspection unavailable during a private turn");
  // #1329 part 2 (AC3): while a turn is bound to a memory-review card its owner holds, the card's tool scope is enforced
  // here, on every call, before anything is written. The scope is a name rule in `memory-review.ts`; this only decides
  // whether this call runs in the review's turn, and an ordinary turn resolves no card at all.
  if (by !== USER) {
    const reviewCard = reviewTurnCard(scope, by), refused = reviewCard && memoryReviewScope(op);
    if (reviewCard && refused) throw new PreEffectToolRefusal(`task #${reviewCard.id}: ${refused}; read the card with ahub task show ${reviewCard.id}, and run that work in a turn outside this review`);
  }
  if (MEMORY_READ_TOOLS.has(op)) validateMemoryRead(op, a);
  if (op === "hub_memory_correct") correctionInput(a);
  if (op === "hub_task_propose" && by !== USER && (piiTurn || scope.turns.get(by)?.private)) {
    throw new PreEffectToolRefusal("hub_task_propose is not available while working on a PII task: its text must not leave this machine");
  }
  if (CONDUCTOR_TOOL_NAMES.has(op)) {
    if ((piiTurn || scope.turns.get(by)?.private) && ["hub_task_assign", "hub_task_escalate", "hub_peer_start"].includes(op)) throw new PreEffectToolRefusal("conductor mutations are unavailable during a PII turn");
    const result = await scope.conductor.execute(by, op, a);
    const shown = op === "hub_task_show" && result && typeof result === "object" ? scope.board.get(Number(a.id)) : undefined;
    return JSON.stringify(shown ? { ...reviewerView(scope, by, result as Record<string, unknown>), ...briefField(scope, shown) } : result);
  }
  // Inside a PII turn the worker's words may carry the PII whatever they are attached to: a note would go to
  // shared memory and a new task could be routed to a cloud peer without matching any pattern.
  if (op === "hub_experiment_record" && (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by))) throw new PreEffectToolRefusal(`${op} is not available while working on a PII task: its text must not leave this machine`);
  if (op === "hub_evidence_record" && (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by))) throw new PreEffectToolRefusal("evidence recording is unavailable in a private or PII context; keep private work on-prem and record only public evidence outside that context");
  if (piiTurn && (MEMORY_READ_TOOLS.has(op) || op === "hub_memory_correct" || op === "hub_remember" || op === "hub_task_propose" || op === "hub_sdlc_record" || op === "hub_plan_review" || op === "hub_sdlc_costs" || op === "hub_sdlc_metrics" || op.startsWith("hub_release_") || op === "hub_roadmap_edit" || op === "hub_roadmap_triage" || op === "hub_roadmap_decompose" || op === "hub_backlog_return_untouched" || op === "hub_task_wait" || op === "hub_backlog_plan" || op === "hub_backlog_undo" || op === "hub_backlog_pull" || op === "hub_backlog_split" || op === "release_new" || op === "hub_study_draft" || op === "hub_study_revise")) throw new PreEffectToolRefusal(`${op} is not available while working on a PII task: its text must not leave this machine`);
  // The same words attached to an ordinary task would reach its reviewer, its owner, overlapping owners (a plan, the
  // completed-change notice) and shared memory. A turn that holds a PII task acts on ordinary tasks in a turn of its own.
  if (piiTurn && (op === "hub_task_done" || op === "hub_review" || (op === "hub_task_accept" && (a.plan != null || a.refs != null)))) {
    const target = scope.board.get(Number(a.id));
    if (target && !scope.tasks.isPii(target)) throw new PreEffectToolRefusal(`${op} on task #${target.id} is not available while working on a PII task: its text would reach other peers; do it in a turn without the PII task`);
  }
  return taskOpPart1(scope, by, op, a, inProcess, piiTurn, toolSocket, reviewTurn);
}
