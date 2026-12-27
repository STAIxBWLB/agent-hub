// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { isWsPeer } from "../../adapters/channel-peer.ts";
import { SESSION_CONTRACT } from "../../version.ts";
import { configSourceTexts } from "../config-reload.ts";
import { CONFIG_FILES } from "../config.ts";
import { RecoveryAuthorityError } from "../recovery-authority.ts";
import { assertKeptRosterCurrent, readKeptRoster } from "../recovery-kept-roster.ts";
import { readOperation } from "../recovery-store.ts";
import { archiveRestartSnapshot, compactRestartBus, removeRestartSnapshot, writeRestartSnapshot } from "../restart.ts";
import { DEFAULT_REVIEW_GATE, DEFAULT_REVIEW_MAX_MINUTES, DEFAULT_REVIEW_UNKNOWN_QUOTA, reviewerAccountingIntegrity } from "../review-budget.ts";
import { createHash } from "node:crypto";
import type { Envelope, PeerId } from "../envelope.ts";
import type { ConductorRecoveryBinding } from "../recovery-authority.ts";
import type { RestartSnapshot } from "../restart.ts";
import type { DaemonScope } from "./scope.ts";

export async function recoveryOp(scope: DaemonScope, msg: any, checkCurrent: () => void = () => {}, approvedPrepare?: ConductorRecoveryBinding): Promise<Record<string, unknown>> {
  checkCurrent();
  if (typeof msg.op !== "string" || !["inspect", "prepare", "commit", "abort", "release"].includes(msg.op)) return recoveryError("unknown recovery operation");
  if (typeof msg.expectedInstanceId !== "string" || msg.expectedInstanceId !== scope.instanceId) return recoveryError("expected daemon instance does not match");
  const incompatibleCancellationTarget = () => {
    const ids = scope.board.list().filter(task => task.state === "cancelled").map(task => task.id);
    return ids.length && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("task_cancel"))
      ? `target lacks task_cancel; cancelled tasks: ${ids.map(id => `#${id}`).join(", ")}` : undefined;
  };
  const incompatibleRecoveryTarget = () => {
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("roadmap")) {
      try { if (scope.board.hasMilestoneState()) return "target lacks roadmap; retained milestones require a supporting daemon; choose a target advertising roadmap"; }
      catch { return "roadmap compatibility is unknown; inspect retained milestone state or choose a supporting target"; }
    }
    // #1622 family 4: a milestone history row that carries instructed provenance throws in a daemon that predates it, so the floor holds only while such a row exists.
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("roadmap_instructed")) {
      try { if (scope.board.hasInstructedMilestoneHistory()) return "target lacks roadmap_instructed; a retained instructed done or dropped verdict requires a supporting daemon; choose a target advertising roadmap_instructed"; }
      catch { return "roadmap instructed compatibility is unknown; inspect retained milestone history or choose a supporting target"; }
    }
    // #2254: every daemon that advertises roadmap_instructed for the verdict shape still throws on a created or linked instructed row, so those shapes carry their own floor.
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("roadmap_import_instructed")) {
      try { if (scope.board.hasInstructedImportHistory()) return "target lacks roadmap_import_instructed; a retained instructed milestone creation or link requires a supporting daemon; choose a target advertising roadmap_import_instructed"; }
      catch { return "roadmap instructed import compatibility is unknown; inspect retained milestone history or choose a supporting target"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("reviewer_quota")) {
      const proof = reviewerQuotaIntegrity(scope);
      let explicit = scope.config.review.gate !== undefined && scope.config.review.gate !== DEFAULT_REVIEW_GATE || scope.config.review.max_minutes !== undefined && scope.config.review.max_minutes !== DEFAULT_REVIEW_MAX_MINUTES || scope.config.review.unknown_quota !== undefined && scope.config.review.unknown_quota !== DEFAULT_REVIEW_UNKNOWN_QUOTA;
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        explicit ||= CONFIG_FILES.some(name => {
          if (texts[name] === null) return false;
          const review = JSON.parse(texts[name]!).review;
          return review && typeof review === "object" && (Object.hasOwn(review, "gate") || Object.hasOwn(review, "max_minutes") || Object.hasOwn(review, "unknown_quota"));
        });
      } catch { return "reviewer quota compatibility is unknown; configuration could not be read"; }
      if (proof.rows || !proof.complete || proof.waits || explicit)
        return "target lacks reviewer_quota; retained accounting, wait deadlines or explicit reviewer quota policy require a supporting daemon";
    }

    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("instructed_exact")) {
      try { if (scope.instructionReceipts.mode() === "off") return "target lacks instructed_exact; the retained person-disabled mode requires a supporting daemon"; }
      catch { return "instructed mode compatibility is unknown; choose a supporting daemon"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("instructed_intent")) {
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        const rawIntent = CONFIG_FILES.some(name => texts[name] !== null && JSON.parse(texts[name]!).instructed?.mode === "intent");
        if (scope.instructionReceipts.hasIntentWitness() || rawIntent) return "target lacks instructed_intent; the retained or configured intent mode requires a supporting daemon";
      }
      catch { return "instructed mode compatibility is unknown; choose a supporting daemon"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("guidance_probe_live")) {
      try { if (scope.guidanceProbeStore.hasLiveRecords()) return "target lacks guidance_probe_live; retained live guidance probe state requires a supporting daemon"; }
      catch { return "live guidance probe compatibility is unknown; inspect retained probe state or choose a supporting target"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("guidance_probe_served_model")) {
      try { if (scope.guidanceProbeStore.hasServedModelRecords()) return "target lacks guidance_probe_served_model; a retained probe declaration expects a served model name that target cannot read; choose a target advertising guidance_probe_served_model"; }
      catch { return "guidance probe served-model compatibility is unknown; inspect retained probe state or choose a supporting target"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("guidance_probes")) {
      try { if (scope.guidanceProbeStore.hasRecords()) return "target lacks guidance_probes; retained probe declarations or held work require a supporting daemon; choose a target advertising guidance_probes"; }
      catch { return "guidance probe compatibility is unknown; inspect retained probe state or choose a supporting target"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("guidance_variants")) {
      try { if (scope.board.hasGuidanceVariants()) return "target lacks guidance_variants; retained immutable variants require a supporting daemon; choose a target advertising guidance_variants"; }
      catch { return "guidance variant compatibility is unknown; inspect retained storage or choose a supporting target"; }
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("execution_lineage")) {
      try { if (scope.board.hasExecutionReferences()) return "target lacks execution_lineage; retained declared references require a supporting daemon; choose a target advertising execution_lineage"; }
      catch { return "execution reference compatibility is unknown; inspect the retained store or choose a supporting target"; }
    }
    // Older execution_lineage readers omit the turn from the integrity digest.
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("execution_lineage_turn")) {
      try { if (scope.board.hasExecutionReferenceTurns()) return "target lacks execution_lineage_turn. Retained execution links include observed turns. Choose a target advertising execution_lineage_turn."; }
      catch { return "execution link turn compatibility is unknown. Inspect the retained store or choose a target advertising execution_lineage_turn."; }
    }
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("model_overrides")) && scope.modelOverrides.hasRecords()) return "target lacks model_overrides; retained runtime model choices require a supporting daemon; clear them with ahub model clear or choose a supporting target";
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("visuals")) {
      try {
        if (scope.visuals.hasRecords()) return "target lacks visuals; retained visual records require a supporting daemon; choose a target with visuals";
        if (scope.rawVisualsPresent(scope.opts.cwd)) return "target lacks visuals; explicit visuals configuration requires a supporting daemon; choose a target with visuals or remove the explicit configuration";
      } catch { return "visuals compatibility is unknown; the store or configuration could not be read; inspect them or choose a target with visuals"; }
    }
    if (scope.config.specs.enabled && scope.config.specs.review === "require" && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("design_specs"))) return "target lacks design_specs; specs.enabled is on and specs.review is require; use a supporting release or explicitly change specs.enabled/specs.review";
    if (scope.board.hasConductorManualState() && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("conductor_recovery"))) return "target lacks conductor_recovery; open conductor manual-assignment intent cannot be preserved";
    if (scope.allExternalInstanceIds().length && (!Array.isArray(msg.targetFeatures) || !["external_adapter_instances", "external_adapter_modules", "peer_instances"].every(feature => msg.targetFeatures.includes(feature)))) return "target lacks external_adapter_instances or its module/instance prerequisites";
    if (!(msg.op === "inspect" && scope.recoveryPhase === "restored")) for (const id of scope.allExternalInstanceIds()) if (!scope.retainedExternalBinding(id, true)) return "external instance retained binding changed or unavailable";
    const cancelled = incompatibleCancellationTarget();
    if (cancelled) return cancelled;
    if (scope.invocations.countOpen() && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("invocation"))) return `target lacks invocation; open invocations: ${scope.invocations.countOpen()}`;
    // #1053: an older daemon ignores the `questions` table, so an open question or an answer still owed would be lost silently.
    if (scope.questionStore.hasPending() && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("questions"))) return "target lacks questions; open questions or owed answers cannot be kept by that daemon; answer or cancel them (ahub status), or use a target release that has the questions feature";
    // #1054: an older daemon ignores the completion tables, so an open run or a completion nobody has seen would be lost silently.
    if (scope.completionStore.hasPending() && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("completions"))) return `target lacks completions; ${scope.completionStore.openRuns().length ? "open runs cannot be kept by that daemon: let them settle (ahub status), then retry; " : ""}unread results cannot be kept by that daemon: read them (ahub results --read-all), or use a supporting release`;
    if (scope.externalIds.size && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("external_adapter_modules"))) return "target lacks external_adapter_modules; verified external definitions cannot be preserved by that daemon";
    if (scope.configuredIds.some(id => scope.definitionOf(id)?.start.daemonPort === "configured-print") && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("configured_print"))) return "target lacks configured_print; print adapter declarations cannot be preserved by that daemon";
    if (scope.configuredIds.length && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("configured_acp"))) return "target lacks configured_acp; project adapter definitions cannot be preserved by that daemon";
    if (scope.extraIds.length && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("peer_instances"))) return "target lacks peer_instances; declared instance identities cannot be restored by that daemon";
    if (scope.extraIds.some(id => scope.adapterCatalog.definitionOf(scope.declarations[id]!.kind)?.transport === "claude-channel" && scope.declarations[id]!.roles?.includes("implementer")) && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("role_stages"))) return "target lacks role_stages; declared Claude implementer authority cannot be restored by that daemon";
    if ((Array.isArray(scope.config.planner) || typeof scope.config.planner === "string" && scope.extraIds.includes(scope.config.planner) || scope.extraIds.some(id => scope.declarations[id]!.roles?.includes("planner")) || scope.board.hasPlannerState())
      && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("task_planners"))) return "target lacks task_planners; configured or persisted planner authority cannot be restored by that daemon";
    if (scope.board.releases().some(release => release.train && ["active", "frozen"].includes(release.state)) && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("release_trains"))) return "target lacks release_trains; active or frozen train safeguards cannot be preserved";
    if ((scope.extraIds.some(id => !!scope.definitionOf(id)?.reviewer) || scope.config.review.pool !== undefined) && (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("reviewer_pool"))) return "target lacks reviewer_pool; fresh review-only variants and pool policy cannot be preserved";
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_records")) {
      if (scope.board.hasResearchState()) return "target lacks research_records; persisted research campaign records require a supporting daemon";
      let namesRunners = false;
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        for (const name of CONFIG_FILES) {
          if (texts[name] === null) continue;
          const raw: unknown = JSON.parse(texts[name]!);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid configuration");
          const research = (raw as Record<string, unknown>).research;
          if (research !== undefined && (!research || typeof research !== "object" || Array.isArray(research))) throw new Error("invalid research configuration");
          namesRunners ||= research !== undefined && Object.hasOwn(research, "runners");
        }
      } catch { return "research_records compatibility is unknown; configuration could not be read"; }
      // Raw presence matters even for a disabled or ignored shared declaration: an older target parses the unknown key first.
      if (namesRunners) return "target lacks research_records; the project's research.runners cannot be loaded by that daemon";
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_runners")) {
      if (scope.board.hasRunnerReceipts()) return "target lacks research_runners; persisted runner attestations require a supporting daemon";
      try {
        if (scope.config.research.runners !== undefined || scope.rawResearchRunnersPresent(scope.opts.cwd)) return "target lacks research_runners; the project's research.runners requires a supporting daemon";
      } catch { return "research_runners compatibility is unknown; configuration could not be read"; }
    }
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_dispatch")) && scope.board.hasResearchDispatchState())
      return "target lacks research_dispatch; persisted campaign stop policies and handoffs require a supporting daemon";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_dropped_offers")) && scope.board.hasResearchDroppedOffers())
      return "target lacks research_dropped_offers; persisted study re-offers require a supporting daemon";
    // agent-hub#1036: an unsettled delivery that holds a distinct session's message is an envelope with `session: true` and a minted `<peer>~<id>` sender. A target without the feature
    // would read that sender as a peer it does not know and queue a reply to it; this is its own label, so a daemon that has the older floors but not this one is still refused.
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("session_identity")) && scope.bus.queueList(undefined, true).some(row => (row.originals as Envelope[]).some(env => env.session === true)))
      return "target lacks session_identity; unsettled deliveries hold messages from distinct sessions that require a supporting daemon";
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("accepted_delivery_settlement")) {
      let hasTimeoutHolds: boolean;
      try { hasTimeoutHolds = scope.bus.hasAcceptedTimeoutHolds(); }
      catch { return "accepted_delivery_settlement compatibility is unknown; inspect and resolve held rows with ahub queue list/resolve, or choose a target with accepted_delivery_settlement"; }
      if (hasTimeoutHolds) return "target lacks accepted_delivery_settlement; inspect and resolve held rows with ahub queue list/resolve, or choose a target with accepted_delivery_settlement";
    }
    // #604: a handoff row in either direction (a task another project handed us, or one we handed over) needs a target that knows `task_handoff`; without it the origin is silently lost.
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("task_handoff")) && scope.board.hasHandoffState())
      return "target lacks task_handoff; stored handoffs require a supporting daemon";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("review_comments")) && scope.board.hasReviewCommentsState())
      return "target lacks review_comments; stored anchored comments require a supporting daemon";
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("review_observer_input_state")) {
      let heldReviewInput = false;
      try { heldReviewInput = scope.journal.hasReviewInputState(); } catch { return "review observer input compatibility is unknown; retained privacy state could not be read"; }
      const readReviewInputState = (id: PeerId): "clean" | "held" | "unknown" => {
        scope.resetReviewObserverSessionIfChanged(id);
        const current = scope.currentReviewObserverInputs.get(id), pending = scope.pendingReviewObserverInputs.get(id);
        if (current?.held || current?.reviewInputScoped || pending?.held || pending?.reviewInputScoped) return "held";
        try { return scope.journal.reviewInputState(id, scope.reviewObserverStableSessionHash(id)).state; }
        catch { return "unknown"; }
      };
      const relevantPeers = new Set<PeerId>([
        ...[...scope.bus.peers].filter(([id, peer]) => !id.includes("@") && peer.state !== "offline" && !!scope.definitionOf(id)).map(([id]) => id),
        ...(scope.recoveryPeerSnapshot?.filter(saved => saved.state !== "offline" && !!scope.definitionOf(saved.id)).map(saved => saved.id) ?? []),
      ]);
      const states = [...relevantPeers].map(readReviewInputState);
      if (states.includes("unknown")) return "target lacks review_observer_input_state; review input compatibility is unknown and retained privacy state could not be confirmed";
      if (heldReviewInput || states.includes("held")) return "target lacks review_observer_input_state; held review input requires a supporting daemon";
    }
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_experiments")) && scope.board.hasResearchExperimentState())
      return "target lacks research_experiments; persisted experiment records require a supporting daemon";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_comparisons")) && scope.board.hasResearchComparisonState())
      return "target lacks research_comparisons; persisted comparison plans, approvals or protocol context require a supporting daemon";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_evidence")) && scope.board.hasResearchEvidenceState())
      return "target lacks research_evidence; choose a daemon advertising research_evidence to preserve persisted links and revisions";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("research_evidence_withdrawal")) && scope.board.hasWithdrawnEvidenceState())
      return "target lacks research_evidence_withdrawal; choose a supporting daemon to preserve withdrawal revisions";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("advisor_surveys")) && scope.board.hasSurveyState())
      return "target lacks advisor_surveys; persisted survey candidates and considered-finding history require a supporting daemon";
    if ((!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("spec_readbacks")) && scope.board.hasSpecReadbacksState())
      return "target lacks spec_readbacks; stored spec read-back requests and reports require a supporting daemon";
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("project_autonomy")) {
      let needsAutonomy = scope.autonomyConfirmed.size > 0;
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        needsAutonomy ||= CONFIG_FILES.some(name => texts[name] !== null && Object.hasOwn(JSON.parse(texts[name]!), "_autonomy"));
      } catch { return "project autonomy compatibility is unknown; configuration could not be read"; }
      if (needsAutonomy) return "target lacks project_autonomy; project preset metadata and retained mode consent require a supporting daemon";
    }
    // #999 T3: a target without the floor key rejects `action_policy.floor` as an unknown key, so the project would fail to load there. The check is the key's presence in the project's file, true or false:
    // `floor: false` is just as unknown to an older target, and a disabled policy still names it.
    // The raw files decide, not the effective config: a shared `config.json` that names `action_policy.floor` is ignored (the key is machine-local) but an older target's parser rejects it
    // before that rule runs, and a `floor: false` is normalized away. Unreadable files are unknown, never absent.
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("action_policy_floor")) {
      let namesFloor = scope.config.action_policy?.floor !== undefined;
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        namesFloor ||= CONFIG_FILES.some(name => {
          const policy = texts[name] === null ? undefined : (JSON.parse(texts[name]!) as Record<string, unknown>).action_policy;
          return !!policy && typeof policy === "object" && Object.hasOwn(policy, "floor");
        });
      } catch { return "action_policy_floor compatibility is unknown; configuration could not be read"; }
      if (namesFloor) return "target lacks action_policy_floor; the project's action_policy.floor cannot be loaded by that daemon";
    }
    // #1017: an older target refuses a `cron` or `tz` key in a `schedules` entry ("cron not supported yet"), so the project would not load there. The raw files decide, as for the floor: a calendar
    // entry in either file, even one an ordinary reload would reject, names the key; unreadable files are unknown, never absent.
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("calendar_schedules")) {
      let namesCalendar = scope.config.schedules.some(entry => entry.cron !== undefined || entry.tz !== undefined);
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        namesCalendar ||= CONFIG_FILES.some(name => {
          const list = texts[name] === null ? undefined : (JSON.parse(texts[name]!) as Record<string, unknown>).schedules;
          return Array.isArray(list) && list.some(entry => !!entry && typeof entry === "object" && (Object.hasOwn(entry, "cron") || Object.hasOwn(entry, "tz")));
        });
      } catch { return "calendar_schedules compatibility is unknown; configuration could not be read"; }
      if (namesCalendar) return "target lacks calendar_schedules; the project's schedules use cron or tz, which that daemon cannot load";
    }
    // An older parser rejects the raw key even when it is false or comes from a file whose machine-local settings are ignored.
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("task_auto_pull_unreserved")) {
      let namesUnreserved = scope.config.tasks.auto_pull_unreserved === true;
      try {
        const texts = configSourceTexts(scope.opts.cwd);
        namesUnreserved ||= CONFIG_FILES.some(name => {
          const tasks = texts[name] === null ? undefined : (JSON.parse(texts[name]!) as Record<string, unknown>).tasks;
          return !!tasks && typeof tasks === "object" && Object.hasOwn(tasks, "auto_pull_unreserved");
        });
      } catch { return "task_auto_pull_unreserved compatibility is unknown; configuration could not be read"; }
      if (namesUnreserved) return "target lacks task_auto_pull_unreserved; the project's tasks.auto_pull_unreserved cannot be loaded by that daemon";
    }
    if (!Array.isArray(msg.targetFeatures) || !msg.targetFeatures.includes("schema_guard"))
      return "target lacks schema_guard; controlled recovery requires a guard-aware runtime";
    return undefined;
  };
  // Preserve lifecycle fences before capability probes; the prepare branch rechecks them after resume capture awaits.
  if (msg.op === "prepare") {
    if (scope.rosterChanging) return recoveryError("roster change is in progress; wait for ahub status before preparing recovery");
    if (scope.requestedPeerStops.size) return recoveryError("peer stop is in progress; wait for ahub status before preparing recovery");
    if (scope.recoveryCommitted) return recoveryError("recovery commit is already in progress");
  }
  const checkTarget = msg.op === "prepare" || msg.op === "commit" || msg.op === "inspect" && msg.targetFeatures !== undefined;
  if (checkTarget) {
    const error = incompatibleRecoveryTarget(); if (error) return recoveryError(error);
  }

  if (msg.op === "inspect" || msg.op === "prepare" || msg.op === "commit") {
    for (const [id, peer] of scope.bus.peers) if (scope.isExternalInstance(id) && (peer.state !== "offline" || peer.pendingOwnedProcess !== false)) return recoveryError("external module has no verified controlled-recovery driver; stop it explicitly and restart with its recorded native session id");
    for (const peer of scope.bus.peers.values()) if (peer.captureResume && peer.state === "idle") {
      try { await peer.captureResume(); checkCurrent(); } catch (error) { return recoveryError((error as Error).message); }
      if (checkTarget) { const error = incompatibleRecoveryTarget(); if (error) return recoveryError(error); }
    }
  }
  if (msg.op === "inspect" && msg.operationId === undefined) return { t: "recovery", ok: true, recovery: recoveryView(scope) };
  if (typeof msg.operationId !== "string" || msg.operationId.length < 1 || msg.operationId.length > 128) return recoveryError("operationId is required");
  const op = msg.operationId as string;
  if (msg.op === "prepare") {
    if (scope.rosterChanging) return recoveryError("roster change is in progress; wait for ahub status before preparing recovery");
    if (scope.requestedPeerStops.size) return recoveryError("peer stop is in progress; wait for ahub status before preparing recovery");
    if (scope.recoveryCommitted) return recoveryError("recovery commit is already in progress");
    if (scope.recoveryPhase === "released" && scope.recoveryOperationId !== op) {
      scope.recoveryOperationId = undefined;
      scope.recoveryPhase = undefined;
      scope.recoveryPeerSnapshot = undefined;
      scope.keptRoster = undefined;
    }
    if (scope.recoveryOperationId && scope.recoveryOperationId !== op) return recoveryError("another recovery operation is active");
    { const error = incompatibleRecoveryTarget(); if (error) return recoveryError(error); }
    try {
      if (approvedPrepare) {
        const operation = readOperation<import("../../cli/upgrade.ts").RecoveryOperation>(op);
        const { fingerprint, ...body } = operation.plan;
        const { planFingerprint } = await import("../../cli/upgrade.ts");
        checkCurrent();
        if (scope.rosterChanging || scope.requestedPeerStops.size || scope.recoveryCommitted || scope.recoveryOperationId && scope.recoveryOperationId !== op)
          throw new RecoveryAuthorityError("operation-conflict");
        const row = operation.plan.projects.find(item => item.project.id === scope.projectId);
        if (fingerprint !== approvedPrepare.planFingerprint || planFingerprint(body) !== fingerprint ||
          !row || JSON.stringify(row.keptRoster) !== JSON.stringify(msg.keptRoster) ||
          JSON.stringify(operation.plan.targetSessionContract) !== JSON.stringify(msg.targetSessionContract))
          throw new RecoveryAuthorityError("prepare-plan");
      }
      const proposed = readKeptRoster(op, msg.keptRoster, msg.targetSessionContract, SESSION_CONTRACT, liveClaudeRecoverySession.bind(undefined, scope));
      if (scope.keptRoster?.operationId === op && (scope.keptRoster.sessions.size !== proposed.sessions.size ||
        [...scope.keptRoster.sessions].some(([id, row]) => proposed.sessions.get(id)?.sessionId !== row.sessionId)))
        return recoveryError("kept Claude roster changed during preparation; abort this operation and run ahub upgrade again");
      scope.keptRoster = proposed;
    } catch (error) { return recoveryError((error as Error).message); }
    scope.recoveryOperationId = op;
    if (!scope.recoveryPhase) scope.recoveryPhase = "preparing";
    armRecoveryLease(scope);
    scope.questionDesk.endWaits(); // #1053: a waiting hub_ask would hold taskOpsInFlight for its whole window; it answers `pending` now and its row stays open for the late path
    scope.recoveryPeerSnapshot ??= Object.values(scope.recoveryPeers());
    scope.budget.setRecoveryHold(true);
    scope.bus.setRecoveryHold(true, Array.isArray(msg.targetFeatures) && msg.targetFeatures.includes("recovery_deferred_hub"));
    await scope.bus.fenceRecovery();
    checkCurrent();
    { const error = incompatibleRecoveryTarget(); if (error) return recoveryError(error); }
    const blocked = [...scope.bus.peers].filter(([id, peer]) => !id.includes("@") && scope.recoveryBusy(peer)).map(([id]) => id);
    if (!blocked.length && scope.permissions.size === 0 && scope.recoveryReady()) {
      scope.recoveryPeerSnapshot ??= Object.values(scope.recoveryPeers());
      scope.recoveryPhase = "prepared";
    }
    scope.writeStatus();
    return { t: "recovery", ok: true, recovery: { ...recoveryView(scope), ...(blocked.length ? { blockedPeers: blocked } : {}), ...(scope.permissions.size ? { blocked: "pending approvals" } : {}) } };
  }
  if (!scope.recoveryOperationId || scope.recoveryOperationId !== op) return msg.op === "inspect"
    ? { t: "recovery", ok: true, recovery: recoveryView(scope) }
    : recoveryError("operation does not match this daemon");
  if (msg.op === "inspect") return { t: "recovery", ok: true, recovery: recoveryView(scope) };
  if (msg.op === "abort") {
    if (scope.recoveryCommitted) return recoveryError("a committed recovery cannot be aborted");
    if (scope.recoveryPhase === "released") return { t: "recovery", ok: true, recovery: recoveryView(scope) };
    scope.bus.setRecoveryHold(false);
    scope.recoveryOperationId = undefined;
    scope.recoveryPhase = undefined;
    scope.recoveryPeerSnapshot = undefined;
    scope.keptRoster = undefined;
    clearTimeout(scope.recoveryLeaseTimer);
    scope.budget.setRecoveryHold(false); scope.tasks.scheduleQueuePressureRecheck(); scope.tasks.refreshReviewerQuotaWaits();
    scope.writeStatus();
    return { t: "recovery", ok: true, aborted: true, recovery: recoveryView(scope) };
  }
  if (msg.op === "commit") {
    try { if (scope.keptRoster?.operationId === op) assertKeptRosterCurrent(scope.keptRoster, liveClaudeRecoverySession.bind(undefined, scope)); }
    catch (error) { return recoveryError((error as Error).message); }
    if ((scope.recoveryPhase !== "prepared" && scope.recoveryPhase !== "preparing") || !scope.recoveryReady()) return recoveryError("recovery is not ready; inspect until peers are idle, approvals are complete and completion checks have finished");
    // Person ruling 2026-10-19: upgrade is excluded from release resource gates; original readiness still binds.
    scope.recoveryPhase = "prepared";
    scope.bus.setRecoveryHold(true, Array.isArray(msg.targetFeatures) && msg.targetFeatures.includes("recovery_deferred_hub"));
    scope.recoveryPeerSnapshot ??= Object.values(scope.recoveryPeers());
    const currentPeers = scope.recoveryPeers();
    const peers = (scope.recoveryPeerSnapshot ?? Object.values(currentPeers)).map((saved) => ({
      ...saved,
      queueIds: scope.bus.queueIds(saved.id),
      // Recorded at commit, not prepare: a first turn landing in between flips it (#64).
      ...(scope.definitionOf(saved.id)?.session.missingEvidence === "transcript" && saved.sessionId ? { sessionPersisted: scope.claudeTranscriptPersisted(saved.id, saved.sessionId) } : {}),
    }));
    const snapshot: RestartSnapshot = {
      schemaVersion: 1,
      projectRoot: scope.opts.cwd,
      projectId: scope.projectId,
      sourceInstanceId: scope.instanceId,
      operationId: op,
      committedAt: Date.now(),
      bus: compactRestartBus(scope.bus.snapshot()),
      manualPaused: [...scope.manualPaused],
      peers,
      integrity: integrity(scope),
    };
    { const error = incompatibleRecoveryTarget(); if (error) return recoveryError(error); }
    try { writeRestartSnapshot(scope.opts.stateDir, snapshot); } catch { return recoveryError("could not persist restart state"); }
    scope.recoveryCommitted = true;
    clearTimeout(scope.recoveryLeaseTimer);
    scope.writeStatus();
    // Keep phase prepared in status until the replacement daemon reports restored.
    setTimeout(() => void scope.stop().catch((error) => scope.log(`recovery shutdown incomplete: ${(error as Error).message}`)), 0);
    return { t: "recovery", ok: true, committed: true, recovery: { ...recoveryView(scope), phase: "prepared" } };
  }
  if (msg.op === "release") {
    if (scope.recoveryPhase === "released") {
      scope.bus.setRecoveryHold(false); scope.budget.setRecoveryHold(false); scope.tasks.scheduleQueuePressureRecheck(); scope.tasks.refreshReviewerQuotaWaits();
      return { t: "recovery", ok: true, released: true, recovery: recoveryView(scope) };
    }
    if (scope.recoveryPhase !== "restored") return recoveryError("recovery is not restored");
    await scope.bus.fenceRecovery();
    checkCurrent();
    const current = scope.recoveryPeers();
    const missing = (scope.recoveryPeerSnapshot ?? []).filter((saved) => saved.state !== "offline" && !scope.manualPaused.has(saved.id) && !scope.budget.record(saved.id) && (!current[saved.id] || current[saved.id]!.state === "offline"));
    if (missing.length) return recoveryError(`required peers are not attached: ${missing.map((peer) => peer.id).join(", ")}`);
    if (!scope.recoveryReady()) return recoveryError("required peers or approvals are not ready");
    if (!scope.restored?.integrity || JSON.stringify(scope.restored.integrity) !== JSON.stringify(integrityAs(scope, scope.restored.integrity))) {
      return recoveryError("queue, pause, task board or budget integrity changed during recovery");
    }
    archiveRestartSnapshot(scope.opts.stateDir, op);
    scope.recoveryPhase = "released";
    scope.keptRoster = undefined;
    clearTimeout(scope.recoveryLeaseTimer);
    scope.reconcileGuidanceProbes();
    scope.bus.setRecoveryHold(false);
    scope.budget.setRecoveryHold(false); scope.tasks.scheduleQueuePressureRecheck(); scope.tasks.refreshReviewerQuotaWaits();
    scope.writeStatus();
    return { t: "recovery", ok: true, released: true, recovery: recoveryView(scope) };
  }
  return recoveryError("unknown recovery operation");
}

export const recoveryError = (error: string) => ({ t: "recovery", ok: false, error });

const recoveryView = (scope: DaemonScope) => ({
  operationId: scope.recoveryOperationId,
  phase: scope.recoveryPhase,
  ready: scope.recoveryReady(),
  pendingApprovals: scope.permissions.size,
  capabilities: { controlledRestart: true, snapshotSchemaVersion: 1, maxLeaseMs: 10 * 60_000 },
  blockers: [
    ...(scope.starting.size ? ["peer startup in progress"] : []),
    ...(!scope.budget.recoverySettled ? ["budget transition in progress"] : []),
    ...([...scope.bus.peers].filter(([id, peer]) => !id.includes("@") && scope.recoveryBusy(peer)).map(([id]) => `${id} is busy`)),
    ...(scope.permissions.size ? ["pending approvals"] : []),
    // #272: the rest of what recoveryReady() waits for, so the upgrade screen can name the wait. Display only.
    ...(scope.taskOpsInFlight !== 0 ? ["a task command in flight"] : []),
    ...(scope.tasks.checksPending() !== 0 ? ["completion checks queued or running"] : []),
    ...(scope.tasks.guidanceProbesPending() !== 0 ? ["guidance probe work in flight"] : []),
    ...(scope.mergeReadbackPass ? ["an external merge readback in flight"] : []),
    ...(scope.tasks.autoPullsPending() !== 0 ? ["an automatic backlog pull in flight"] : []),
    ...(scope.tasks.queuePressureRechecksPending() !== 0 ? ["a queue-pressure assignment recheck in flight"] : []),
    ...(scope.tasks.schedulesPending() !== 0 ? ["a scheduled task proposal in flight"] : []),
    ...(scope.tasks.studiesPending() !== 0 ? ["a research campaign admission in flight"] : []),
    ...(scope.tasks.reviewCommentsPending() !== 0 ? ["a review comment write in flight"] : []),
    ...(scope.checkPending.size !== 0 ? ["isolated checks queued or running"] : []),
    ...(scope.piCallsInFlight() !== 0 ? ["Pi tool calls in flight"] : []),
    ...(scope.releasing ? ["ready tasks being released"] : []),
    ...([...scope.bus.peers].filter(([id, peer]) => !id.includes("@") && peer.state !== "busy" && "recoveryReady" in peer && peer.recoveryReady !== true).map(([id, peer]) => !scope.membershipAllowed(id) && peer.form === "tui" ? `${id} is not settled; end the retained ${scope.definitionOf(id)?.displayName ?? id} TUI, then prepare again` : `${id} is not settled`)),
  ],
  integrity: { current: integrityAs(scope, scope.restored?.integrity), ...(scope.restored?.integrity ? { expected: scope.restored.integrity } : {}) },
  peers: Object.fromEntries([...(scope.recoveryPeerSnapshot ?? []), ...Object.values(scope.recoveryPeers()).filter((peer) => !(scope.recoveryPeerSnapshot ?? []).some((saved) => saved.id === peer.id))].map((peer) => {
    const now = scope.recoveryPeers()[peer.id];
    const owner = scope.bus.peers.get(peer.id), definition = scope.definitionOf(peer.id);
    const channel = definition?.transport === "claude-channel" && isWsPeer(owner) ? owner : undefined;
    const observation = channel && definition
      ? { kind: definition.kind, attached: channel.attached, ...(now?.sessionId === undefined ? {} : { sessionDigest: recoverySessionDigest(now.sessionId) }) } : undefined;
    const visible = scope.recoveryPhase === "restored" || scope.recoveryPhase === "released" ? now ?? { id: peer.id, state: "offline", queueIds: scope.bus.queueIds(peer.id) }
      : now ? { ...peer, ...now, queueIds: now.queueIds } : peer;
    const reported = channel?.reportedClaudeSessionId;
    return [peer.id, { ...visible, ...(observation === undefined ? {} : { observation }),
      ...(reported ? { reportedClaudeSessionId: reported } : {}), ...(reported && channel?.claudeRelay ? { claudeRelay: true } : {}) }];
  })),
});

const liveClaudeRecoverySession = (scope: DaemonScope, id: string): string | undefined => scope.claudeLaunchProof.owner(id)?.reportedClaudeSessionId;

const armRecoveryLease = (scope: DaemonScope, delayMs = 10 * 60_000, retrying = false): void => {
  if (!retrying) scope.recoveryLeaseRetryLogged = false;
  clearTimeout(scope.recoveryLeaseTimer);
  scope.recoveryLeaseTimer = setTimeout(() => {
    if (!scope.recoveryOperationId || scope.recoveryCommitted || (scope.recoveryPhase !== "preparing" && scope.recoveryPhase !== "prepared")) { scope.recoveryLeaseRetryLogged = false; return; }
    try { scope.bus.setRecoveryHold(false); } catch {
      if (!scope.recoveryLeaseRetryLogged) { scope.recoveryLeaseRetryLogged = true; scope.log("recovery lease release deferred; delivery storage must be restored before abort (retrying every second)"); }
      armRecoveryLease(scope, 1000, true); return;
    }
    scope.recoveryLeaseRetryLogged = false;
    scope.log(`recovery lease expired for ${scope.recoveryOperationId}; hold aborted`);
    scope.recoveryOperationId = undefined;
    scope.recoveryPhase = undefined;
    scope.recoveryPeerSnapshot = undefined;
    scope.keptRoster = undefined;
    scope.budget.setRecoveryHold(false);
    removeRestartSnapshot(scope.opts.stateDir);
    scope.writeStatus();
  }, delayMs);
  scope.recoveryLeaseTimer.unref?.();
};

/** The integrity in the shape `expected` was recorded in: the current one unless only an older shape matches. */
const integrityAs = (scope: DaemonScope, expected: unknown) => {
  const now = integrity(scope);
  if (!expected || JSON.stringify(expected) === JSON.stringify(now)) return now;
  for (let older = 1; older <= scope.ADDED_COLUMNS.length; older++) {
    const then = integrity(scope, older);
    if (JSON.stringify(expected) === JSON.stringify(then)) return then;
  }
  return now;
};

export const recoverySessionDigest = (id: string | undefined) => id === undefined ? undefined : createHash("sha256").update(id).digest("hex");

const integrity = (scope: DaemonScope, older = 0) => {
  const roadmap = scope.board.roadmapIntegrity();
  const queues = Object.fromEntries(Object.keys(scope.bus.snapshot(false).queues).sort().map((id) => [id, scope.bus.queueIds(id)]));
  const boardState = scope.board.list().sort((a, b) => a.id - b.id).map((t) => {
    const row: Record<string, unknown> = { ...t };
    for (const [col, empty] of scope.ADDED_COLUMNS.slice(0, older)) if (JSON.stringify(row[col]) === empty) delete row[col];
    return row;
  });
  const budgetState = scope.budget.persistedPauseDigestRows().sort((a, b) => a.peer.localeCompare(b.peer));
  const research = scope.board.researchIntegrity();
  const researchDispatch = scope.board.researchDispatchIntegrity();
  const researchExperiments = scope.board.researchExperimentsIntegrity();
  const researchComparisons = scope.board.researchComparisonIntegrity();
  const researchRunners = scope.board.runnerReceiptIntegrity();
  const researchEvidence = scope.board.researchEvidenceIntegrity();
  const reviewerQuota = reviewerQuotaIntegrity(scope);
  const advisorSurveys = scope.board.surveyIntegrity();
  const specReadbacks = scope.board.specReadbackIntegrity();
  const guidanceVariants = scope.board.guidanceVariantsIntegrity();
  const guidanceProbes = scope.guidanceProbeStore.integrity();
  const executionReferences = scope.board.executionReferencesIntegrity();
  const reviewComments = scope.board.reviewCommentsIntegrity();
  const modelState = scope.modelOverrides.integrity();
  const visualIntegrity = scope.visuals.integrity();
  if (!Number.isSafeInteger(visualIntegrity.count) || visualIntegrity.count < 0 || !/^[a-f0-9]{64}$/.test(visualIntegrity.digest))
    throw new Error("visual recovery integrity unavailable; inspect the retained store before recovery");
  return { ...(roadmap.milestones || roadmap.links ? { roadmap } : {}), ...(reviewerQuota.rows || !reviewerQuota.complete || reviewerQuota.waits ? { reviewerQuota } : {}), queues, manualPaused: [...scope.manualPaused].sort(), boardDigest: scope.digest(boardState), budgetDigest: scope.digest(budgetState), ...(modelState.count ? { modelOverrides: modelState } : {}), ...(research.campaigns || research.units ? { research } : {}), ...(researchDispatch.activations || researchDispatch.handoffs ? { researchDispatch } : {}), ...(researchExperiments.protocols || researchExperiments.attempts || researchExperiments.events || researchExperiments.observations ? { researchExperiments } : {}), ...(researchComparisons.plans || researchComparisons.approvals || researchComparisons.contexts ? { researchComparisons } : {}), ...(researchRunners.count ? { researchRunners } : {}), ...(researchEvidence.links || researchEvidence.revisions ? { researchEvidence } : {}), ...(advisorSurveys.surveys || advisorSurveys.findings || advisorSurveys.considered ? { advisorSurveys } : {}), ...(specReadbacks.readbacks ? { specReadbacks } : {}), ...(guidanceVariants.experiments || guidanceVariants.variants ? { guidanceVariants } : {}), ...(guidanceProbes.experiments || guidanceProbes.sessions ? { guidanceProbes } : {}), ...(executionReferences.count ? { executionReferences } : {}), ...(reviewComments.comments || reviewComments.packages ? { reviewComments } : {}), ...(visualIntegrity.count ? { visuals: visualIntegrity } : {}), ...(scope.allExternalInstanceIds().length ? { externalBindingsDigest: scope.digest(scope.allExternalInstanceIds().sort().map(id => [id, (scope.externalRefusedRows.has(id) ? scope.externalBindings.get(id) : scope.retainedExternalBinding(id)) ?? null])) } : {}) };
};

const reviewerQuotaIntegrity = (scope: DaemonScope) => ({ ...reviewerAccountingIntegrity(scope.reviewerJournalRows, scope.reviewerJournalComplete),
  waits: scope.board.list().filter(task => task.history.some(row => row.reviewerQuotaWait !== undefined)).length });
