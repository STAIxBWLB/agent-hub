import type { CreationContext } from "./private-receipts.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { shellQuote } from "../primitives.ts";
import { assignmentInstruction, instructedExecution } from "./instructed-exact.ts";
import type { TriageClaim } from "./adec-triage.ts";
import { decisionCapable, filedDecisionHead, reportDecision } from "./review-decision.ts";
import { activeReviewStop, HOST_REVIEW_CONTROL, roundsAction, stopDecision, reviewDecisionRefusal, waitingEscalation } from "./review-stop.ts";
import { escalationEligibility, type EscalationCandidateEvidence, type EscalationEligibility } from "./escalation.ts";
import { ESCALATE_AFTER } from "./operational-settings.ts";
import { conductorPeer } from "./conductor-peer.ts";
import { requireConductor, taskShowAllowed } from "./conductor-access.ts";
import { managedTaskPullRequest, postTaskPullRequestReply, readTaskPullRequest, type TaskPullRequestView } from "./task-pr.ts";
import { type Milestone, type MilestoneLinkKind, type MilestonePatch, type MilestoneState, type MilestoneSuggestion, type DecomposePart, type DecomposeIntake, type MilestoneDecomposition } from "./roadmap.ts";
import { type MilestoneView, type RoadmapSnapshot } from "./roadmap-view.ts";
import { roadmapExport } from "./roadmap-export.ts";
import { checkRoadmap, type RoadmapDrift } from "./roadmap-check.ts";
import type { RoadmapConfig } from "./roadmap.ts";
import { type ReadyToClose, type TreeRollup, type UnplacedResult } from "./roadmap-unplaced.ts";
import { type PublishPlanPart } from "./roadmap-decompose.ts";
import { type GuidanceProbeStore } from "./guidance-probe-store.ts";
import { type ProbeStoredState, type ProbeSlot, type GuidanceProbeFakePorts, type ProbeWorkerFramePreparer } from "./guidance-probes.ts";
import { buildEntryDiagnostic, entryHold, heldEntry, planRevisionChanged, releasedEntry, type EntryHold } from "./build-entry.ts";
import { EntryHolds } from "./tasks-entry.ts";
import type { JournalDelivery } from "./delivery-journal.ts";
import { inventoryBinding, parseSynthesisManifest, synthesisManifestHash, type SynthesisManifestV1, type SynthesisCurrent, type SynthesisReadiness } from "./synthesis-readiness.ts";
import { parseEvidenceRecord, parseEvidenceLink, evidenceLinkId, evidenceLinkCanonical, type EvidenceRecordInput, type EvidenceReceipt, type EvidenceLinkV1 } from "./research-evidence.ts";
import type { ActionMeta } from "@staix/agent-console/contract";
import { parseReviewAnchor, reviewAnchorErrorMessage, anchorStatus, type ReviewAnchor, type ReviewAnchorStatus } from "./review-anchor.ts";
import type { ReviewMaterialBatch } from "./review-material.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import { renderFindingAnchor } from "./review-brief.ts";
import { reviewCommentFields, reviewCommentNumber, reviewCommentId, reviewCommentIds, reviewCommentHead, reviewCommentBody, reviewCommentAuthor, privateReviewAnchor, reviewThreadProjection, renderReviewComment, REVIEW_PACKAGE_BYTES, REVIEW_COMMENT_LIMIT,
  type ReviewCommentRecord, type ReviewCommentFence, type ReviewCommentMutation, type ReviewCommentCounts, type ReviewCommentView } from "./review-comments.ts";
import { evidenceOriginKeys, type EvidenceSourceRead } from "./source-read.ts";
import type { SourceMeta } from "./sources.ts";
import { approvalBinding, approvalText } from "./task-approval.ts";
import type { InvocationRow } from "./invocations.ts";
import type { ContextAdmission } from "./context-window.ts";
import { queueBackpressure, queueBackpressurePolicy, type QueueBackpressureCode, type QueueBackpressurePolicy, type QueueBackpressureStatus, type QueuePressure } from "./queue-backpressure.ts";
import { generatedRecordAnchors, type GeneratedNoteProof } from "../memory/record-provenance.ts";
import { canonicalMemorySymbolNode, normalizeMemorySymbolInput, MEMORY_SYMBOL_LIMIT, type MemorySymbolNodes } from "./memory-symbols.ts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { studyProjection, type ResearchCampaignStatus } from "./research-campaign.ts";
import type { ResearchCampaignRecord, ResearchUnitBinding, HandoffOutboundRow } from "./board.ts";
import { HANDOFF_EVENTS, HANDOFF_KEY, HandoffRefusal, handoffRequestDigest, duplicateIssueTasks, duplicateRefusalText, followBackLine, handoffEventFor, parseHandoff, type HandoffEvent } from "./handoff.ts";
import { taskShellBindingValid, type TaskShellBinding } from "./task-shell-command.ts";
import { buildTaskCodeSymbols, publicTaskCodeSymbols, taskCodeSymbolsDisjoint, HOST_CODE_SYMBOLS } from "./task-code-symbols.ts";
import { normalizePlanSymbol, symbolsOverlap } from "./symbol-normalizer.ts";
import { publicTestIntegrity, readTestIntegrity, testIntegrityBlockers, type TestIntegrity } from "./test-integrity.ts";
import { evalAdvice, evalGapBlockers, evalRequiredChecks, readEvalFor } from "./eval-gate.ts";
import { parseSecurityPass, securityPassBlockers, securityPassView, securityRequestLine, SECURITY_CHECKLIST, type SecurityPassRecord, type SecurityPassView } from "./security-pass.ts";
import { deriveRiskTier, isVerifierFiling, riskLine, riskMinimum, riskPlanFloor, riskView, verifiesHighChange, withoutRisk, type RiskCard, type RiskRecord, type RiskView } from "./risk-tier.ts";
import { AUDIT_PROFILES, applyUnitReports, auditBrief, auditFindingView, auditIsPartial, auditSummary, needsVerification, parseUnitReports, seedLedger, settlementRefusal, SETTLEMENTS, unitId, verificationRefusal, type AuditProfile, type AuditSummary, type CarryLookup, type PublicAuditFinding } from "./security-audit.ts";
import type { AuditSource } from "./audit-source.ts";
import { surveyPath, surveyInputProblem, type SurveyFinding, type SurveyFocus, type SurveyPass } from "./advisor-survey.ts";
import { filingFact } from "./filing-fact.ts";
import { consideredFindingMatch, parseConsideredEntry, type ConsideredEntry } from "./considered-findings.ts";
import { matchConfigPath } from "./eval-gate.ts";
import { departureAuthority, PlanDepartures } from "./plan-departure.ts";
import { completePlanInventory, planDrift, planConformance, planConformanceBlockers, planFingerprint, type PlanConformance } from "./plan-conformance.ts";
import { countsAsAccepted, declineIncarnation, declineOrderIdentity, declinePlanIdentity, isDeclineClass } from "./decline.ts";
import { cleanCostPlan, costMetrics, CostScopeError, type CostPlan, type ReviewCost } from "./cost-governance.ts";
import { qualifiedTitleRepos, siblingTitleRefs, specRefs } from "./spec-read.ts";
import { folderDetail, MAX_NEW_PER_POLL, scheduleNext, SOURCE_ID, scheduledDetail, scheduleKeyOf, type FolderEntry, type FolderRunResult, type FolderScan, type FolderStorePort, type ScannedFile, type ScheduleEntry, type ScheduleRunResult, type ScheduleStore } from "./schedules.ts";
import { INTAKE_MAX_SOURCES, INTAKE_MAX_TEXT, intakeDetail, intakeSystemPrompt, intakeUserMessage, parseIntakeDetail, parseIntakeSplit, plannerRequestBody } from "./intake.ts";
import type { OverviewInput, OverviewTask } from "../ui/overview-model.ts";
import { DEFAULT_BAND, EPISODE_LOOKBACK, sdlcMetrics, taskSample, type BandMetric, type BandResult, type MetricTask, type MetricsReport, type SeriesPoint } from "./sdlc-metrics.ts";
import { readSecurityScan } from "./security-baseline.ts";
import { cleanMergeCost, mergeCostFrom } from "./cost-governance.ts";
import type { InstancesConfig } from "./instances.ts";
import { composeRememberText } from "./memory-fail.ts";
import { VERSION } from "../version.ts";
import { NoWriteTurns } from "./no-writes.ts";
import { readGitHubImport, type GitHubSource, type GitHubImportSelection } from "./github-import.ts";
import { BACKLOG_SPLIT_SCREEN_TIMEOUT_MS, DEFAULT_WIP_LIMIT, actualTaskDates, planningPatch, type PlanningFields, type Release, type ReleaseState } from "./planning.ts";
import { readMergeQueue, type DeliveryTask, type MergeQueue } from "./sdlc-queue.ts";
import { INLINE_MERGE_READBACK_DEADLINE_MS, MERGE_READBACK_DEADLINE_MS, adoptMergeGates, guardedMerge, mergeModeFor, mergeView, readAdoptMergeEvidence, requiredChecksFor, type MergeView } from "./sdlc-merge.ts";
import { mirrorVerdict as mirrorToGitHub, type MirrorVerdict } from "./sdlc-mirror.ts";
import { CODE_SCOPE_LINE, evidenceOnlyNotice, type ReviewScope } from "./review-scope.ts";
import { LedgerRefusal, type HubReviewRecord, type HubRounds } from "./review-ledger.ts";
import { personOrConductor, personStepGrant, CONDUCTOR_RUN, type PersonStepGrant, type PersonStepPorts } from "./sdlc-person-step.ts";
import { AREV_REVIEWER, arevApproval, arevVerdictNote, carriedReviewCurrent, commitArevReview, type ArevVerdict } from "./arev-review.ts";
import { HOST_AREV_CARRIED } from "./board.ts";
import { DEFAULT_MAX_NITS, parseReviewFindings, findingsForHead, findingHead as resolveFindingHead, findingTally, findingFollowUps, positionalFindingId, type ReviewFinding, type ReviewFindingSet } from "./review-findings.ts";
import type { ReleaseReportPolicy } from "./sdlc-release.ts";
import { loadRoleCatalog, taskRole, taskRoleText, type RoleCatalog } from "./roles.ts";
import { matchesPolicy, policyRealPath, insideRoot } from "./path-policy.ts";
import { isDenied } from "../local/deny.ts";
import { foldSegment, isHubWritePath } from "./permission-mode.ts";
import { correctionInput, resolveVisibleMemory } from "./memory-candidates.ts";
import { MEMORY_REVIEW_SCHEDULE_ID, memoryReviewCandidate, memoryReviewTask } from "./memory-review.ts";
import type { MemoryScreen } from "./read-tools.ts";
import { withoutPii, mentionsPrivatePath } from "./memory-policy.ts";
import { memoryRepairs, reconcileMemoryBatches, type RecoveryOptions } from "./reconcile-memory-batches.ts";
import { createMemorySyncPolicy } from "./memory-sync-policy.ts";
import { createMemorySettlement, SWEEP_MAX, type MemorySettlement, type SettlementSnapshot } from "./memory-settlement.ts";
import { profileClass, profileData, profileTaskLabel, projectProfile, type ProfileName, type ProfileSelection, type ProjectProfile } from "./profiles.ts";
import { criteriaView, unmetCriteriaIds, workflowHash } from "./workflow.ts";
import { candidateCard, CHECKLIST_MAX_LINES, checklistLineMarker, criterionKey, groupUnmetCriteria, LEARNING_DEFAULTS, overridesDiff, parseCandidateCard, parseRemovalCard, removalCard, removalKey, selectGroups, type CriterionGroup } from "./learning.ts";
import { acceptanceSuffix, FOLLOWUP_DEFAULTS, outcomeOf, rateIn, readAcceptance, removalDue, weakest, type AcceptanceRecord, type OutcomeView, type Rate } from "./learn-followup.ts";
/** #514b: how a closed candidate card says what the person decided; `learnCandidates` reads them back. */
const LEARN_ACCEPTED = "candidate accepted", LEARN_REJECTED = "candidate rejected";
/** What the person decided on a candidate card, read from its cancellation: only an entry the person wrote counts, so no other note can pass for a verdict. Undefined while it is open or closed for another reason. */
const learnVerdict = (card: Pick<Task, "state" | "history">): "accepted" | "rejected" | undefined => {
  if (card.state !== "cancelled") return undefined;
  const closed = card.history.findLast(entry => entry.event === "cancelled");
  if (!closed || closed.by !== USER) return undefined;
  return closed.note?.startsWith(LEARN_ACCEPTED) ? "accepted" : closed.note?.startsWith(LEARN_REJECTED) ? "rejected" : undefined;
};
import { approvedDeliverables, latestDeliverables, parseDeliverableClaims, publicDeliverables, type DeliverableRecord, type DeliverableStatus } from "./deliverables.ts";
import { checkDeliverables, DeliverableRefusal, hashDeliverables, vetDeliverables, type DeliverablePorts } from "./deliverable-files.ts";
import { isAbsolute, relative, resolve } from "node:path";
import type { Briefs, NativeItem } from "../memory/brief.ts";
import type { MemoryClient } from "../memory/client.ts";
import { captureSessionKey, candidateTargetRevision, type CandidateInput, type CandidateStore, extractNodes, looksSecret, PROMOTED_KINDS, taskKey, type GoalView, type Kind, type MemoryStore, type NoteInput, type Scope, type Tier } from "@staix/agent-mem";
import { driftCardOf, driftCardUntouched, driftCards, withdrawUntouchedDriftCards, type AgentOwnership, type DriftedAgent } from "./agent-drift.ts";
import { cancellationRemainder, personCancellation, plannerCancellationHint, requireCancellationRevision, requirePersonOwnerDecision } from "./tasks-cancel.ts";
import { HOST_MERGE_ADOPTION, HOST_ROADMAP_DRAFT, parseClaimVerdict, taskClaimIdentity, CLASSES, OUTCOMES_KEPT_MS, ALL_PLAN_KEYS, TASK_MOVE_REASONS, type TaskReason, taskCanPlan, taskHasWorkEvidence, taskHasStarted, planningUndoEntry, isClosedTaskState, type TaskStall, type HistoryEntry, type ReviewerHistory, type Board, type Task, type TaskClass, type TaskMoveReason, type TaskPlan, type TaskRefs, type PlannerBinding, type SpecAck, type SpecTaskReport } from "./board.ts";
import type { Bus } from "./bus.ts";
import { HUB, newEnvelope, NOTE_KINDS, noteLine, sanitize, USER, type Envelope, type PeerId, type PeerState } from "./envelope.ts";
import type { PiiVerdict, ScreenItem, ScreenRecord } from "./inference.ts";
import { assign, classPolicy, expandClassPeers, isRemotePeerId, detectSignals, localAllowedRefusal, peerEntry, predictSplit, relayCandidates, writesRepository, ownerRoleOfClass, type Assignment, type InstanceRoutingOptions, type PeerCapabilities, type Routing, type SplitObservation, type SplitPrediction } from "./routing.ts";
import { reviewOwnerAdmission } from "./review-owner-admission.ts";
import { ExecutionBudget, type ExecutionBudgetConfig, type ExecutionBudgetDecision, type ExecutionBudgetStatus, type ExecutionUnit } from "./execution-budget.ts";
import { Cohorts, MAX_REQUESTS, type Cohort, type Completion } from "./cohorts.ts";
import { realPath } from "./project.ts";
import { TaskRepositories, githubOriginRepository } from "./task-repository.ts";
import { mainCheckoutWarning } from "./main-checkout.ts";
import { HubGuardRefusal, POST_EFFECT_CAUSE_TEXT, PostEffectFailure, PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TaskWorktreePort } from "./task-worktree.ts";
import { coverageGap, renderReviewBrief, renderSpecTaskReport, type BriefFile, type ReviewBrief } from "./review-brief.ts";
import type { ReviewCheckoutEvidence } from "./review-checkout.ts";
import { DEFAULT_SPECS_CONFIG, type SpecsConfig } from "./specs-config.ts";
import type { SpecsCheckReport, SpecsCoverReport } from "./specs.ts";
import { definitionOf as builtinDefinitionOf } from "../adapters/registry.ts";
import { ADAPTERS, definitionOf, familyOf, type ProjectAdapterCatalog } from "../adapters/registry.ts";
import { nextSweep, ownerPinnedUntil, plannedStartPending, sweepRowCurrent, taskSweepConfig, taskWait, TASK_WAIT_MAX_MS, TASK_WAIT_REASON_MAX, type TaskSweepConfig, type SweepRecord, type OfflineEpisode } from "./task-sweep.ts";
import { CiWatchers, ciWatchStatusKey, pollCi, type CiOutcome, type CiRetryDecision, type CiShardRetry, type CiSnapshot, type CiWatch } from "./ci-watch.ts";
import { acceptedSpecEdit, linkedReceipt, requiredCheckNames, openPrFor, readPrCostHistory, readReviewReadiness, reviewReadinessFromEvidence, type PrEvidence, type ReviewReadiness, readPlanIssueMetadata, canonicalStage, checklistOf, readSdlcPr, readSdlcPrHead, readSpecEdit, sdlcConfig, sdlcReceipt, sdlcStatus, specState, stageDefinition, lifecycleStage, type SdlcConfig, type MergeRecord, type ReadbackMergeRecord, sdlcGh, type SdlcGh, type SdlcReceipt, type SdlcStatus, type SpecState } from "./sdlc.ts";
import { lifecycleDisplay } from "./lifecycle-display.ts";
import { SkillObserver } from "./skill-observer.ts";
import { parseSpecReadbackReport, type ReadbackView, type SpecReadbackReport } from "./spec-readback.ts";
import { StudyDomain, type StudyHost } from "./tasks-study.ts";
import { RoadmapDomain, type RoadmapHost } from "./tasks-roadmap.ts";
import { RoadmapPlanDomain, type RoadmapPlanHost } from "./tasks-roadmap-plan.ts";
import { GuidanceDomain, type GuidanceHost } from "./tasks-guidance.ts";
import { BacklogDomain } from "./tasks-backlog.ts";
import { ReleaseDomain } from "./tasks-release.ts";
import { AuditDomain } from "./tasks-audit.ts";
import { HandoffDomain } from "./tasks-handoff.ts";
import { handoffTriage, pendingTriage, TRIAGE_WAIT } from "./handoff-triage.ts";
import { SpecDomain, type PreparedSpecInspection, type SpecGateRead } from "./tasks-specs.ts";
import { ExperimentDomain, type ExperimentHost, type ComparisonPlanReceipt, type ExperimentReceipt } from "./tasks-experiment.ts";
import type { TaskAssignmentRole, EvidenceReadOrigins, EvidenceReadResult, RememberInput, ReleaseWindow, AuditView, TasksDeps, QueuePressurePass, ResearchCampaignReceipt, CompletionRefresh, RefileHeadGuard, IdentityLink, ManagedHandoffRefs, DeliverableResult, DeliverableRow } from "./tasks-types.ts";
export type { TaskAssignmentRole, EvidenceReadOrigins, EvidenceReadResult, RememberInput, ReleaseWindow, AuditView, TasksDeps, ResearchCampaignReceipt, DeliverableResult, DeliverableRow } from "./tasks-types.ts";
import { SurveyDomain, type SurveyHost } from "./tasks-survey.ts";

/** #1176: refusals for an agent that reaches a person-run card by a path other than the pull gate. */
const PERSON_RUN_SPLIT = "a person-run card is the person's to split: its children would be unmarked cards an agent could take (the person's own split marks every child person-run)";
const PERSON_RUN_ACCEPT = (id: number) => `task #${id} is a person-run leg: no agent accepts it (it waits on the person: live receipts, their accounts or approvals). The person runs it or clears the mark with ahub backlog plan`;

function requireLocalTaskPeer(peer: unknown): void {
  if (isRemotePeerId(peer)) throw new PreEffectToolRefusal("remote peers have no local task authority");
}







/** The `tasks.escalate_after` default (#488): the third consecutive changes_requested escalates. */
export { ESCALATE_AFTER } from "./operational-settings.ts";
// Demotion (issue #36): a failure counts half after a day. A peer is demoted for a class once its decayed failures
// reach 1.5 (two within about half a day, three within two days) and outweigh its decayed successes there.
// #489 H2: `tasks.demotion_half_life_h` and `tasks.demote_at` set these; unset they are exactly the constants below (pinned in test/operational-settings.test.ts).
// used-by: test/operational-settings-tasks.test.ts
export const DEMOTION_HALF_LIFE_MS = 24 * 3_600_000;
// used-by: test/operational-settings-tasks.test.ts
export const DEMOTE_AT = 1.5;
/** An approval counts as contradicted when work on the same places fails within this window (issue #35); `tasks.contradiction_window_days` sets it. */
// used-by: test/operational-settings-tasks.test.ts
export const CONTRADICTION_WINDOW_MS = 7 * 86_400_000;
const OPEN: Task["state"][] = ["proposed", "in_progress", "changes_requested"];
const QUEUE_PRESSURE_CODES: readonly QueueBackpressureCode[] = ["queue-count", "queue-age", "queue-age-unknown"];
const isQueuePressureCode = (code: string): code is QueueBackpressureCode => (QUEUE_PRESSURE_CODES as readonly string[]).includes(code);
/** Causes that clear without a planner: a proposal that named its owner stays bound to that peer while one holds it. */
const isNamedRetryCode = (code: string): boolean => code === "route_unavailable" || isQueuePressureCode(code);
const QUEUE_RECHECK_PAGE = 32;
/** #2002 S5: the append-only note file at the project root; a collision on it alone is not worth a notice. */
const CHANGELOG_ONLY = /^CHANGELOG\.md$/;
/** Board events that leave a task where its completion check found it; any other event means it moved on meanwhile. */
const QUIET_EVENTS = new Set(["answer", "reviewer changed", "idle sweep", "memory reference started"]);
QUIET_EVENTS.add("ready held"); // #655: the hub's note that a ready task waits for its reserved owner's WIP slot.
QUIET_EVENTS.add("plan observed"); // Host observation does not move the task or replace completion intent.
QUIET_EVENTS.add("planner changed"); // Planning authority does not move the execution owner or revoke its handoff.
QUIET_EVENTS.add("claim verdict"); // #901: a person's bookkeeping on a plan claim moves nothing, so it must not turn a running check into "check finished late".
QUIET_EVENTS.add("invocation");
QUIET_EVENTS.add("check run passed"); // Isolated check bookkeeping does not invalidate an in-flight completion check.
QUIET_EVENTS.add("check run failed");
QUIET_EVENTS.add("PR thread reply"); // A GitHub reply receipt does not invalidate an in-flight completion check.
QUIET_EVENTS.add("wait recorded"); // #1454: a recorded wait moves nothing; it only suspends the idle-owner ladder, so it must not turn a running check into "check finished late".
QUIET_EVENTS.add("shell branch bound"); // #880: the hub's host-observed branch binding (#845) is bookkeeping; it neither moves nor settles the task.
QUIET_EVENTS.add("arev retry"); // #2124: a requested review run moves nothing; its verdict does.
/** The records of the `done (checking)` entry a passed check now completes: what the owner delivered then (#509a). */
const latestPendingDeliverables = (task: Task): DeliverableRecord[] | undefined => {
  const checking = task.history.findLastIndex(entry => entry.event === "done (checking)");
  return checking >= 0 && !task.history.slice(checking + 1).some(entry => entry.event === "done") ? task.history[checking]!.deliverables : undefined;
};

/**
 * Thrown when an assignment's board write is saved but a publish or notify after it failed (#297): the move is
 * fact, the delivery is unconfirmed. Callers decide by this type, never by comparing owners or reading history.
 * It stays a plain Error subclass, so the preEffect rule and the #231 ready-offer contract are unchanged.
 * `task` and `cause` are non-enumerable: a PII task's title and detail must not reach a JSON.stringify of the error.
 */
export class AssignmentUndeliveredError extends Error {
  /** The task as the board has it after the write. */
  declare readonly task: Task;
  declare readonly cause: unknown;
  declare readonly escalationAccountingIncomplete?: true;
  constructor(task: Task, cause: unknown, escalationAccountingIncomplete?: true) {
    super(`task #${task.id}: the assignment to ${task.owner} is saved, but its delivery is not confirmed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "AssignmentUndeliveredError";
    Object.defineProperty(this, "task", { value: task, enumerable: false });
    Object.defineProperty(this, "cause", { value: cause, enumerable: false });
    Object.defineProperty(this, "escalationAccountingIncomplete", { value: escalationAccountingIncomplete });
  }
}

/** The instructed owner move landed, but its outcome or review evidence could not be recorded. */
export class EscalationAccountingError extends Error {
  declare readonly task: Task;
  constructor(task: Task) {
    super(`task #${task.id}: the escalation is saved, but escalation accounting is incomplete`);
    Object.defineProperty(this, "task", { value: task });
  }
}

/** A later task-flow event won before the assignment could be published, so the stale envelope is suppressed. */
// used-by: test/tasks.test.ts
export class AssignmentSupersededError extends Error {
  constructor(task: Task) {
    super(`task #${task.id}: assignment was superseded before publication`);
    this.name = "AssignmentSupersededError";
  }
}

/** A project path as one spelling (#67): no leading `./`, no repeated or trailing `/`; the root is `.`. */
const normPath = (p: string) => p.replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "") || ".";

/** Same path, or one is a directory of the other; the project root (`.`) holds everything. */
export const samePlace = (a: string, b: string) => {
  const [x, y] = [normPath(a), normPath(b)];
  return x === "." || y === "." || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

/** Events that hand a task to an owner (or take it away); newer history records that owner on them (#67). */
export const OWNERSHIP_EVENTS = new Set(["assigned", "escalated", "reassigned", "unassigned"]);
/** The note on an accept recorded by the done call itself: its stages are unknown to the split prediction (issue #109). */
const WITH_DONE = "with its done";
/** How many times a task changed hands: a cohort member's generation (issue #107). */
const ownerGen = (t: Task) => t.history.filter((h) => OWNERSHIP_EVENTS.has(h.event)).length;
/** One hand-over of a task to an owner: a task handed back to a peer that had it before is a new one (#115). */
const handOver = (t: Task, owner: PeerId) => `${t.id}@${owner}#${ownerGen(t)}`;
/** When the task was handed to its current owner (its creation, if it never changed hands). */
const handedAt = (t: Task) => [...t.history].reverse().find((h) => OWNERSHIP_EVENTS.has(h.event) && h.event !== "unassigned")?.at ?? t.history[0]?.at ?? Date.now();

/** One line of model-written text: whitespace (newlines included) collapses, so it can never start a forged log line. */
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.replace(/\s+/g, " ").trim().slice(0, 300) : undefined);
/** A list of short strings; a lone string counts as a list of one. */
const textList = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map(text).filter((p): p is string => !!p).slice(0, 50);
const fields = (input: unknown) => (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;

/** Tool callers are models: inputSchema is not enforced on the way in, so refs are normalized before they reach the board. */
function cleanRefs(input: unknown): TaskRefs {
  const r = fields(input);
  const paths = [...new Set(textList(r.paths).map(normPath))];
  const out: TaskRefs = {};
  for (const k of ["repo", "branch", "commit"] as const) if (text(r[k])) out[k] = text(r[k])!;
  if (paths.length) out.paths = paths;
  return out;
}

/** Acceptance may correct repository metadata, never file intent or work evidence. */
function acceptRefs(input: unknown): TaskRefs | undefined {
  if (input == null) return undefined;
  if (typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "repo")) throw new PreEffectToolRefusal("accept refs may contain only repo");
  const raw = input as Record<string, unknown>;
  if (!Object.hasOwn(raw, "repo")) return undefined;
  if (typeof raw.repo !== "string" || !raw.repo.trim() || raw.repo.length > 300) throw new PreEffectToolRefusal("accept refs.repo must be a bounded repository slug or path");
  return { repo: text(raw.repo)! };
}

/** Normalize plan intent at the boundary; lifecycle-off ignores the additive cold-plan fields. */
function cleanPlan(input: unknown, profile: ProfileSelection = "dev", lifecycle = false): TaskPlan {
  const r = fields(input);
  const evidence: Pick<TaskPlan, "proof" | "risks"> = {};
  for (const key of ["proof", "risks"] as const) {
    const value = r[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 32 || value.some(item => typeof item !== "string" || item.length > 512)) throw new PreEffectToolRefusal(`plan.${key}: expected at most 32 strings of at most 512 characters`);
    const items = value.map(item => item.replace(/\s+/g, " ").trim()).filter(Boolean);
    if (items.length) evidence[key] = items;
  }
  const intent: import("./board.ts").ColdPlanIntent = {};
  if (lifecycle) {
    if (r.base !== undefined) {
      if (typeof r.base !== "string" || !/^[a-f0-9]{40}$/.test(r.base)) throw new PreEffectToolRefusal("plan.base: expected a full lowercase commit SHA");
      intent.base = r.base;
    }
    for (const key of ["out_of_scope", "stop_if"] as const) {
      const value = r[key];
      if (value === undefined) continue;
      if (!Array.isArray(value) || value.length > 32 || value.some(item => typeof item !== "string" || item.length > 512)) throw new PreEffectToolRefusal(`plan.${key}: expected at most 32 strings of at most 512 characters`);
      const items = value.map(item => item.replace(/\s+/g, " ").trim()).filter(Boolean);
      if (items.length) intent[key] = [...new Set(key === "out_of_scope" ? items.map(normPath) : items)];
    }
    if (r.steps !== undefined) {
      if (!Array.isArray(r.steps) || r.steps.length > 32) throw new PreEffectToolRefusal("plan.steps: expected at most 32 steps");
      intent.steps = r.steps.map(raw => {
        const row = fields(raw);
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(row).some(key => key !== "description" && key !== "verify")
          || typeof row.description !== "string" || !row.description.trim() || row.description.length > 512
          || row.verify !== undefined && (typeof row.verify !== "string" || !row.verify.trim() || row.verify.length > 512)) throw new PreEffectToolRefusal("plan.steps: each step needs a bounded description and optional verify command and expected result");
        return { description: row.description.replace(/\s+/g, " ").trim(), ...(typeof row.verify === "string" ? { verify: row.verify.replace(/\s+/g, " ").trim() } : {}) };
      });
    }
  }
  let scope: CostPlan;
  try { scope = cleanCostPlan(r); } catch (error) { throw new PreEffectToolRefusal(error instanceof CostScopeError ? error.message : "invalid review or CI cost scope"); }
  return { ...Object.fromEntries((profileData(profile).plan_keys as (keyof TaskPlan)[]).map((k) => [k, k === "paths" ? [...new Set(textList(r[k]).map(normPath))] : textList(r[k])] as const).filter(([, v]) => v.length)), ...evidence, ...scope, ...intent };
}

/** A plan as one line for other owners; the whole plan is on the board. */
const planText = (plan: TaskPlan = {}) => [
  ...ALL_PLAN_KEYS.filter((k) => plan[k]?.length).map((k) => `${k.replace("_", " ")}: ${plan[k]!.join("; ")}`),
  ...(plan.base ? [`base: ${plan.base}`] : []),
  ...(["out_of_scope", "stop_if"] as const).filter(key => plan[key]?.length).map(key => `${key}: ${plan[key]!.join("; ")}`),
  ...(plan.steps?.length ? [`steps: ${plan.steps.map(step => `${step.description}${step.verify ? `; verify: ${step.verify}` : ""}`).join("; ")}`] : []),
].join(" | ");
/** What the PII screen reads of a task (#198): the text the patterns are checked against. */
const screenText = (t: { title: string; detail: string; plan?: TaskPlan; external?: Task["external"] }) => [t.title, t.detail, planText(t.plan), t.external?.repo, t.external?.url].filter(value => value !== undefined).join("\n");
/** Re-screens of one task whose verdict was unknown, per hub run (#198). */
// used-by: test/pii-screen.test.ts
export const RESCREEN_MAX = 10;
export { GROOM_FYI_WINDOW_MS } from "./tasks-backlog.ts";

/**
 * The task flow. Adapters and tools never touch the board: every change comes through here, where assignment,
 * PII handling, envelopes, briefs and memory notes are decided in one place.
 */
export type { ExperimentReceipt, ComparisonPlanReceipt, ProtocolApprovalReceipt, ExperimentAttemptView, ExperimentView } from "./tasks-experiment.ts";
const HOST_AREV_VERDICT = Symbol("host AREV verdict");
const MANAGED_HANDOFF = Symbol("managed worktree handoff");

const deliverableResult = (states: readonly DeliverableStatus["state"][]): DeliverableResult =>
  states.includes("changed") ? "changed" : states.includes("missing") ? "missing" : states.includes("unknown") || !states.length ? "unknown" : "unchanged";


/** Detect an own anchor field without invoking model-provided accessors or proxy traps. */
function hasReviewAnchorInput(raw: unknown): boolean {
  if (raw === undefined || !Array.isArray(raw)) return false;
  if (types.isProxy(raw)) return true;
  try {
    if (Object.getPrototypeOf(raw) !== Array.prototype || Object.getOwnPropertySymbols(raw).length || raw.length > 64) return true;
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    for (let index = 0; index < raw.length; index++) {
      const entry = descriptors[String(index)];
      if (!entry || !Object.hasOwn(entry, "value") || !entry.enumerable) return true;
      const item: unknown = entry.value;
      if (!item || typeof item !== "object") continue;
      if (types.isProxy(item)) return true;
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) return true;
      if (Object.getOwnPropertyDescriptor(item, "anchor")) return true;
    }
    return false;
  } catch { return true; }
}

/** #1874 V4: shown on a private task's view, which has no AREV record by design. */
const PRIVATE_AREV_NOTE = "no AREV record: a private task writes nothing under the review home, so arev gate will not pass its head";

export class Tasks {
  private readonly findingPlacements = new WeakMap<ReviewReadiness, { binding: string; placements: Map<string, ReviewAnchorStatus>; placementOnly: boolean }>();
  private findingPlacementBinding(task: Task): string {
    return JSON.stringify([task.id, task.created, this.reviewHead(task), task.refs.paths, task.plan, this.reviewFindingSets(task)]);
  }
  private async prepareFindingPlacements(task: Task, refs: TaskRefs | undefined, guard: () => unknown): Promise<Map<string, ReviewAnchorStatus>> {
    const staged = { ...task, refs: { ...task.refs, ...cleanRefs(refs) } }, placements = new Map<string, ReviewAnchorStatus>();
    const findings = findingsForHead(this.reviewFindingSets(staged), this.findingHead(staged)).filter(item => item.anchor && !this.reviewPathPrivate(item.anchor.path) && this.findingTextAllowed(staged, [item]));
    if (this.isPii(staged) || !findings.length || !this.d.reviewMaterials) return placements;
    try {
      const batch = await this.reviewBatch(staged, findings.map(item => item.anchor!));
      guard();
      if (batch.head === this.reviewHead(staged)) for (const item of findings) placements.set(item.id, this.reviewPlacement(item.anchor!, batch));
    } catch { guard(); } // Optional placement failure is unavailable, never invented coordinates.
    return placements;
  }
  readonly skillReads = new SkillObserver({
    privacy: (peer, task) => {
      if (this.reviewObserverTurn(peer, task)) return "held";
      const row = this.d.board.get(task);
      if (!row) return "held";
      return this.reviewTaskPrivate(row) || this.d.privateTurn?.(peer) ? "private" : "public";
    },
    permitted: (id, file) => this.publicMetadataText(id) && !this.reviewPathPrivate(file),
    save: (task, turn, row) => this.d.board.recordSkills(task, turn, row),
  });

  private reviewObserverTurn(by: PeerId, task?: number): boolean {
    try {
      if (this.d.reviewObserverInput?.(by) === true || this.d.bus.lastDeliveredTo(by).some(isReviewObserverExcluded)) return true;
      if (task === undefined) return false;
      return this.d.board.hasReviewObserverScope(by, task) || this.d.bus.hasUnsettledReviewScope(by, task);
    } catch { return true; }
  }
  async reviewCommentPut(by: PeerId, input: unknown, meta?: ActionMeta): Promise<ReviewCommentMutation> {
    const author = this.reviewPerson(by, meta), check = this.requestCheck(by, () => this.reviewCommentHold());
    const fields = this.reviewInput(input, ["task", "id", "revision", "commit", "anchor", "body"]);
    let taskId: number, id: string, expected: number | undefined, commit: string, anchor: ReviewAnchor, body: string;
    try {
      taskId = reviewCommentNumber(fields.task, "task"); id = fields.id === undefined ? `comment-${crypto.randomUUID()}` : reviewCommentId(fields.id);
      expected = fields.id === undefined ? undefined : reviewCommentNumber(fields.revision, "revision");
      if (fields.id === undefined && fields.revision !== undefined) throw new Error("unexpected revision");
    } catch { throw new PreEffectToolRefusal("review task, comment id or revision is invalid; refresh the task review and use its current id and revision, or omit both for a new draft"); }
    try { commit = reviewCommentHead(fields.commit); }
    catch { throw new PreEffectToolRefusal("review commit must be a current full lowercase SHA; refresh the task review before saving"); }
    try { anchor = parseReviewAnchor(fields.anchor); }
    catch (error) { throw new PreEffectToolRefusal(`${reviewAnchorErrorMessage(error)}; refresh the review and recreate the draft`); }
    try { body = reviewCommentBody(fields.body); }
    catch { throw new PreEffectToolRefusal("review comment body must be nonempty and at most 2048 UTF-8 bytes; edit the body before saving"); }
    return this.commentWrite(async () => {
      check(); const before = this.reviewContext(taskId), rows = this.d.board.reviewComments(taskId, before.task.created), old = rows.find(row => row.thread.id === id);
      if (expected !== undefined && (!old || old.lifecycle !== "draft" || old.revision !== expected)) throw new PreEffectToolRefusal("review draft changed or was sent; refresh the draft list before editing");
      if (old && old.commit !== commit) throw new PreEffectToolRefusal("draft is anchored to an earlier head; delete it and create a new draft against the current task head");
      if (expected === undefined && rows.length >= REVIEW_COMMENT_LIMIT) throw new PreEffectToolRefusal("task review already has 64 comments; remove an unused draft before adding another");
      const strip = () => { if (this.reviewPathPrivate(anchor.path)) { try { anchor = privateReviewAnchor(anchor); } catch { throw new PreEffectToolRefusal("private review path needs an existing lineRange or structural selector; select a safe anchor before retrying"); } } };
      strip(); const privateRecord = this.reviewTaskPrivate(before.task) || this.reviewPathPrivate(anchor.path), batch = privateRecord ? undefined : await this.reviewBatch(before.task, [anchor]);
      if (batch && batch.head !== commit) throw new PreEffectToolRefusal("review task head moved; delete this draft and recreate it against the current full commit");
      if (!privateRecord) {
        const material = batch!.materials.find(row => row.path === anchor.path && row.side === (anchor.side ?? "head"));
        if (!material || material.state !== "available") throw new PreEffectToolRefusal("review anchor material is unavailable; refresh the task review and choose a currently available file before saving");
        if (anchor.contentHash !== material.contentHash || JSON.stringify(anchor.projection ?? null) !== JSON.stringify(material.projection ?? null)) throw new PreEffectToolRefusal("review anchor content hash or projection differs from the immutable file; refresh the review and recreate the draft on the current material");
      }
      check(); const current = this.reviewContext(taskId);
      if (current.key !== before.key || this.reviewHead(current.task) !== commit || batch && batch.head !== commit) throw new PreEffectToolRefusal("review task head changed; delete this draft and recreate it against the current head before saving");
      strip(); const record: ReviewCommentRecord = { task: taskId, taskCreated: current.task.created, commit, lifecycle: "draft", revision: (old?.revision ?? 0) + 1, private: false,
        thread: { id, anchor, body, author, at: new Date(this.d.now?.() ?? Date.now()).toISOString() } };
      record.private = this.reviewRecordPrivate(current.task, record);
      check(); const saved = this.d.board.putReviewComment(record, current.fence, expected);
      return { task: taskId, id, revision: saved.revision, lifecycle: saved.lifecycle };
    });
  }
  async reviewCommentDelete(by: PeerId, input: unknown, meta?: ActionMeta): Promise<ReviewCommentMutation> {
    this.reviewPerson(by, meta); const check = this.requestCheck(by, () => this.reviewCommentHold()), fields = this.reviewInput(input, ["task", "id", "revision"]);
    let task: number, id: string, revision: number;
    try { task = reviewCommentNumber(fields.task, "task"); id = reviewCommentId(fields.id); revision = reviewCommentNumber(fields.revision, "revision"); }
    catch { throw new PreEffectToolRefusal("review delete identity is invalid; refresh the list and use its current id and revision"); }
    return this.commentWrite(async () => {
      check(); const context = this.reviewContext(task), record = this.d.board.reviewComments(task, context.task.created).find(row => row.thread.id === id);
      if (!record || record.lifecycle !== "dismissed" && record.revision !== revision) throw new PreEffectToolRefusal("review comment changed; refresh its current revision before deleting or dismissing");
      const result = this.d.board.deleteReviewComment(id, revision, context.fence);
      return { task, id, revision: result.record.revision, ...(result.deleted ? { deleted: true as const } : { lifecycle: result.record.lifecycle }) };
    });
  }
  async reviewCommentList(by: PeerId, input: unknown): Promise<{ task: number; counts: ReviewCommentCounts; comments: ReviewCommentView[]; packages: import("./review-comments.ts").ReviewCommentPackageView[] }> {
    if (this.commentsStopped) throw new PreEffectToolRefusal("review comments are stopping; reopen the task review after the hub restarts");
    this.reviewPerson(by); const fields = this.reviewInput(input, ["task"]), taskId = reviewCommentNumber(fields.task, "task"), before = this.reviewContext(taskId);
    const counts = this.d.board.reviewCommentCounts(taskId, before.task.created), records = this.d.board.reviewComments(taskId, before.task.created);
    const packages = this.d.board.reviewCommentPackages(taskId, before.task.created);
    if (this.reviewTaskPrivate(before.task)) return { task: taskId, counts, comments: [], packages };
    const candidates = records.filter(row => !this.reviewRecordPrivate(before.task, row));
    if (!candidates.length) return { task: taskId, counts, comments: [], packages };
    let batch: ReviewMaterialBatch;
    try { batch = await this.reviewBatch(before.task, candidates.map(row => row.thread.anchor)); } catch { batch = { head: "", materials: [] }; }
    if (this.commentsStopped) return { task: taskId, counts, comments: [], packages };
    const current = this.reviewContext(taskId);
    if (current.key !== before.key) throw new PreEffectToolRefusal("review task changed while reading; refresh the task review");
    const latest = this.d.board.reviewComments(taskId, current.task.created);
    if (latest.length !== records.length || records.some(row => !latest.some(fresh => fresh.thread.id === row.thread.id && fresh.revision === row.revision))) throw new PreEffectToolRefusal("review comments changed while reading; refresh the task review");
    const comments = candidates.flatMap<ReviewCommentView>(record => {
      const placement = this.reviewPlacement(record.thread.anchor, batch);
      if (this.reviewRecordPrivate(current.task, record)) return [];
      if (placement.status === "unavailable") return [{ thread: reviewThreadProjection(record), task: taskId, commit: record.commit, lifecycle: record.lifecycle, revision: record.revision, ...(record.sentAt ? { sentAt: record.sentAt } : {}), placement: { status: "unavailable" } }];
      return [{ thread: reviewThreadProjection(record), task: taskId, commit: record.commit, lifecycle: record.lifecycle, revision: record.revision, ...(record.sentAt ? { sentAt: record.sentAt } : {}), placement }];
    });
    return { task: taskId, counts, comments, packages };
  }
  async reviewCommentSend(by: PeerId, input: unknown, meta?: ActionMeta): Promise<{ task: number; packageId: string; count: number; delivery: "queued" | "unconfirmed" }> {
    this.reviewPerson(by, meta); const check = this.requestCheck(by, () => this.reviewCommentHold()), fields = this.reviewInput(input, ["task", "ids", "packageId"]), taskId = reviewCommentNumber(fields.task, "task");
    if (fields.packageId !== undefined) {
      if (fields.ids !== undefined) throw new PreEffectToolRefusal("choose either saved packageId or draft ids; refresh the person review and retry one operation");
      let packageId: string;
      try { if (typeof fields.packageId !== "string" || !/^review-[a-f0-9-]{36}$/.test(fields.packageId)) throw new Error(); packageId = fields.packageId; }
      catch { throw new PreEffectToolRefusal("review package id is invalid; select a saved package from the current person review list"); }
      return this.commentWrite(async () => {
        check(); const context = this.reviewContext(taskId), packet = this.d.board.reviewCommentPackage(packageId);
        if (!packet || packet.task !== taskId || packet.taskCreated !== context.task.created || packet.owner !== context.task.owner) throw new PreEffectToolRefusal("saved review package is unavailable for this task owner; refresh the task review and inspect the existing package history");
        if (!packet.body || !packet.envelopeId || !packet.trace || packet.ts === undefined) throw new PreEffectToolRefusal(`saved review package ${packageId} predates recoverable delivery; inspect the owner's queue and sent comments before drafting a new package`);
        if (!context.task.owner || context.task.owner === USER || context.task.owner === HUB) throw new PreEffectToolRefusal("saved review package has no current agent owner; assign the open task before retrying");
        if (isClosedTaskState(context.task.state)) throw new PreEffectToolRefusal("review package cannot be sent because the task is closed; reopen the task review before sending");
        const env = { id: packet.envelopeId, trace: packet.trace, hop: 0, from: HUB, to: [packet.owner], kind: "review" as const, priority: "important" as const, body: packet.body,
          refs: { task: String(taskId), taskRecipient: "owner" as const, reviewPackage: packageId }, ts: packet.ts };
        check();
        const status = this.d.bus.reviewEnvelopeStatus(env.id);
        if (status === "unknown") throw new PreEffectToolRefusal("saved review package delivery history is unavailable; inspect ahub queue list --peer " + packet.owner + " and sent comments before retrying");
        if (status === "failed" || status === "discarded") throw new PreEffectToolRefusal(`saved review package delivery is ${status}; inspect ahub queue list --peer ${packet.owner} and ahub queue show <delivery-id> before retrying`);
        if (status === "absent") {
          if (packet.publicationEvidenceVersion !== 1) throw new PreEffectToolRefusal(`saved review package ${packageId} has no retained delivery proof; inspect the owner's queue and sent comments before retrying`);
          if (packet.visibleIds === undefined) throw new PreEffectToolRefusal("saved review package has no privacy binding; inspect the owner's queue and sent comments, then dismiss or recreate the package");
          const records = this.d.board.reviewComments(taskId, context.task.created);
          if (packet.ids.some(id => records.find(row => row.thread.id === id)?.lifecycle !== "sent")) throw new PreEffectToolRefusal("saved review package comments are no longer all sent; inspect the owner's queue and dismiss or recreate the package");
          if (packet.visibleIds.length && (this.reviewTaskPrivate(context.task)
            || packet.visibleIds.some(id => { const record = records.find(row => row.thread.id === id); return !record || this.reviewRecordPrivate(context.task, record); }))) {
            throw new PreEffectToolRefusal("saved review package is private under current policy; inspect the owner's queue, dismiss the old comments, and create a new package only after review privacy is clear");
          }
        }
        try {
          const targets = this.d.bus.publishReviewEnvelope(env);
          if (!targets.includes(packet.owner)) throw new Error("owner not queued");
        } catch {
          const current = this.d.bus.reviewEnvelopeStatus(env.id);
          if (current === "failed" || current === "discarded") throw new PreEffectToolRefusal(`saved review package delivery is ${current}; inspect ahub queue list --peer ${packet.owner} and ahub queue show <delivery-id> before retrying`);
          throw new PreEffectToolRefusal("saved review package delivery history is unavailable or publication failed; inspect ahub queue list --peer " + packet.owner + " and sent comments before retrying");
        }
        this.d.board.markReviewCommentPackageQueued(packageId);
        return { task: taskId, packageId, count: packet.ids.length, delivery: "queued" };
      });
    }
    let ids: string[] | undefined;
    try { ids = fields.ids === undefined ? undefined : reviewCommentIds(fields.ids); } catch { throw new PreEffectToolRefusal("review send ids are invalid; select current distinct draft ids"); }
    return this.commentWrite(async () => {
      check(); const before = this.reviewContext(taskId), owner = before.task.owner;
      if (!owner || owner === USER || owner === HUB) throw new PreEffectToolRefusal("review package needs an agent owner; assign the task before sending comments");
      if (isClosedTaskState(before.task.state)) throw new PreEffectToolRefusal("review comments can only be sent while the task is open; reopen the task review before sending");
      const records = this.d.board.reviewComments(taskId, before.task.created), selected = ids === undefined ? records.filter(row => row.lifecycle === "draft") : ids.map(id => records.find(row => row.thread.id === id));
      if (!selected.length || selected.some(row => !row || row.lifecycle !== "draft")) throw new PreEffectToolRefusal("review send needs current draft comments; refresh the list and select draft ids");
      const drafts = selected as ReviewCommentRecord[], privateTask = this.reviewTaskPrivate(before.task), publicDrafts = drafts.filter(row => !this.reviewRecordPrivate(before.task, row));
      const batch = privateTask || !publicDrafts.length ? undefined : await this.reviewBatch(before.task, publicDrafts.map(row => row.thread.anchor));
      check(); const current = this.reviewContext(taskId);
      if (current.key !== before.key) throw new PreEffectToolRefusal("review task or owner changed; refresh the review before sending");
      const latest = this.d.board.reviewComments(taskId, current.task.created);
      if (drafts.some(row => { const fresh = latest.find(value => value.thread.id === row.thread.id); return !fresh || fresh.lifecycle !== "draft" || fresh.revision !== row.revision; })) throw new PreEffectToolRefusal("review drafts changed; refresh the list before sending");
      const unavailable = privateTask ? [] : publicDrafts.filter(row => this.reviewPlacement(row.thread.anchor, batch!).status === "unavailable");
      if (unavailable.length) throw new PreEffectToolRefusal(`review material is unavailable for ${unavailable.map(row => row.thread.id).join(", ")}; refresh the task review and retry after the anchored file is available`);
      const packageId = `review-${crypto.randomUUID()}`, envelopeId = crypto.randomUUID(), trace = crypto.randomUUID(), ts = Date.now();
      const body = privateTask ? `Task #${taskId}: ${drafts.length} person review comments are kept on the board; private text is withheld.`
        : [`Person review comments for task #${taskId} (${drafts.length}). Address these comments; report resolved ids in hub_task_done.`, ...drafts.map(row => {
          if (this.reviewRecordPrivate(current.task, row)) return renderReviewComment(row, { status: "unavailable" }, false);
          return renderReviewComment(row, this.reviewPlacement(row.thread.anchor, batch!), true);
        })].join("\n\n");
      if (Buffer.byteLength(body, "utf8") > REVIEW_PACKAGE_BYTES) throw new PreEffectToolRefusal("review package exceeds 12000 presentation bytes; select fewer ids before sending");
      let packageHead: string;
      try { packageHead = reviewCommentHead(batch?.head ?? this.reviewHead(current.task)); }
      catch { throw new PreEffectToolRefusal("review package has no current immutable head; refresh the task review before sending"); }
      check(); this.d.board.sendReviewComments(drafts, { id: packageId, task: taskId, taskCreated: current.task.created, ids: drafts.map(row => row.thread.id),
        visibleIds: privateTask ? [] : publicDrafts.map(row => row.thread.id), owner, head: packageHead, at: new Date(this.d.now?.() ?? Date.now()).toISOString(), body,
        envelopeId, trace, ts, delivery: "unconfirmed", publicationEvidenceVersion: 1 }, current.fence);
      let delivery: "queued" | "unconfirmed" = "unconfirmed";
      this.releaseNotice(`task #${taskId}: review package ${packageId} publication unconfirmed; inspect ahub queue list --peer ${owner} before any retry`, () => {
        try { const targets = this.d.bus.publishResult({ id: envelopeId, trace, hop: 0, from: HUB, to: [owner], kind: "review", priority: "important", body,
          refs: { task: String(taskId), taskRecipient: "owner", reviewPackage: packageId }, ts }); if (!targets.targets.includes(owner)) throw new Error("not queued"); this.d.board.markReviewCommentPackageQueued(packageId); delivery = "queued"; }
        catch { throw new Error("publication may be unconfirmed; inspect the saved queue before any explicit retry"); }
      });
      return { task: taskId, packageId, count: drafts.length, delivery };
    });
  }
  private commentWrites = 0;
  private commentsStopped = false;
  private readonly commentDrain = new Set<() => void>();
  reviewCommentsPending = (): number => this.commentWrites;
  async stopReviewComments(): Promise<void> { this.commentsStopped = true; if (this.commentWrites) await new Promise<void>(resolve => this.commentDrain.add(resolve)); }
  private reviewCommentHold(): string | undefined {
    try { if (this.commentsStopped || this.d.cancellationHeld?.() || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) return "review comment writes are held; wait for recovery or shutdown to settle before retrying"; }
    catch { return "review comment admission is unavailable; inspect ahub status before retrying"; }
    return undefined;
  }
  private async commentWrite<T>(write: () => Promise<T>): Promise<T> {
    this.commentWrites++;
    try { return await write(); } finally { if (--this.commentWrites === 0) { for (const resolve of this.commentDrain) resolve(); this.commentDrain.clear(); } }
  }
  private reviewPerson(by: PeerId, meta?: ActionMeta): string {
    if (by !== USER) throw new PreEffectToolRefusal("only the console person may change review comments; use the person's task review surface");
    try { return reviewCommentAuthor(meta); } catch { throw new PreEffectToolRefusal("verified person identity is unavailable; reopen the authenticated console review before retrying"); }
  }
  private reviewTaskPrivate(task: Task): boolean {
    try { return task.signals.includes("pii") || task.signals.includes("pii_path") || this.isPii(task); } catch { return true; }
  }
  private reviewPathPrivate(path: string): boolean {
    try { return isDenied(path, this.d.deny) || matchesPolicy(this.d.cwd, path, this.d.piiPaths ?? [], true) || this.publicMetadataText(path) !== true; } catch { return true; }
  }
  private reviewRecordPrivate(task: Task, record: ReviewCommentRecord): boolean {
    try { return record.private || this.reviewTaskPrivate(task) || this.reviewPathPrivate(record.thread.anchor.path) || this.publicMetadataText(JSON.stringify(record.thread)) !== true; } catch { return true; }
  }
  private reviewContext(id: unknown): { task: Task; fence: ReviewCommentFence; key: string } {
    const task = this.need(id, false, true, true), fence: ReviewCommentFence = { task: task.id, taskCreated: task.created, flow: task.history.length, owner: task.owner, ...(this.reviewHead(task) ? { head: this.reviewHead(task) } : {}) };
    return { task, fence, key: JSON.stringify([fence, this.reviewTaskPrivate(task)]) };
  }
  private reviewInput(input: unknown, keys: readonly string[]): Record<string, unknown> {
    try { return reviewCommentFields(input, keys); } catch { throw new PreEffectToolRefusal("review comment input is invalid; use only the operation's current task, ids, revision and bounded comment fields"); }
  }
  private async reviewBatch(task: Task, anchors: readonly ReviewAnchor[]): Promise<ReviewMaterialBatch> {
    if (!this.d.reviewMaterials) throw new PreEffectToolRefusal("review material reader is unavailable; reopen the task review with the current hub before retrying");
    const requests = [...new Map(anchors.map(anchor => [JSON.stringify([anchor.path, anchor.side ?? "head"]), { path: anchor.path, ...(anchor.side ? { side: anchor.side } : {}) }])).values()];
    try { const batch = await this.d.reviewMaterials(task, requests); reviewCommentHead(batch.head); return batch; }
    catch { throw new PreEffectToolRefusal("review material or immutable head is unavailable; refresh the task review before retrying"); }
  }
  private reviewPlacement(anchor: ReviewAnchor, batch: ReviewMaterialBatch): ReviewAnchorStatus {
    const material = batch.materials.find(row => row.path === anchor.path && row.side === (anchor.side ?? "head"));
    if (!material) return { status: "unavailable" };
    try { return anchorStatus(anchor, material); } catch { return { status: "unavailable" }; }
  }
  /**
   * #1646 T3: one file of a task's own review brief, read at the reviewed head from the repository's Git objects, so a reviewer
   * reads the commit it approves even when the checkout it works in stands elsewhere. The task's owner and reviewer may ask, the
   * path must be one the brief lists, and the shared reader's caps bound the bytes; a path outside the brief is refused rather
   * than served from an enlarged scope.
   */
  async reviewFile(by: PeerId, input: unknown): Promise<string> {
    const asked = input && typeof input === "object" && !Array.isArray(input) ? input as { id?: unknown; path?: unknown } : {};
    const task = this.need(asked.id, false, true, true);
    // refusal:by-design human-authority: who owns and who reviews a task are board assignments a person or the planner sets, so a peer the board did not name has nothing it can run to gain the read.
    if (by !== task.owner && by !== task.reviewer) throw new PreEffectToolRefusal(`task #${task.id}: only its owner or reviewer may read its review brief files`);
    // refusal:by-design human-authority: a private task's brief files stay unread outside its readers; a person decides that task's privacy on the board.
    if (this.reviewTaskPrivate(task)) throw new PreEffectToolRefusal(`task #${task.id}: review brief files stay unread for a private task`);
    const path = asked.path;
    if (typeof path !== "string" || !path || path.length > 1024 || /[\p{Cc}]/u.test(path)) throw new PreEffectToolRefusal("review file needs a task id and one repository-relative path (1024 bytes at most, no control characters); hub_task_show lists the reviewable paths");
    const brief = this.d.reviewBrief?.(task);
    if (!brief || "unavailable" in brief) throw new PreEffectToolRefusal(`task #${task.id}: the review brief is unavailable (${brief?.unavailable ?? "no brief provider"}), so there is no reviewed file to read; its owner files the reviewed head with hub_task_done`);
    if (!brief.reviewable.some(file => file.path === path)) throw new PreEffectToolRefusal(`task #${task.id}: ${path} is not one of the ${brief.reviewable.length} reviewable path(s) of the review brief at ${brief.head}; hub_task_show lists the reviewable paths`);
    if (!this.d.reviewMaterials) throw new PreEffectToolRefusal("review material reader is unavailable; reopen the task review with the current hub before retrying");
    let batch: ReviewMaterialBatch;
    try { batch = await this.d.reviewMaterials(task, [{ path, side: "head" }], "brief"); }
    catch { throw new PreEffectToolRefusal("review material or immutable head is unavailable; refresh the task review before retrying"); }
    const material = batch.materials.find(row => row.path === path && row.side === "head");
    if (!material || material.state !== "available") throw new PreEffectToolRefusal(`task #${task.id}: ${path} is unavailable at the reviewed head ${batch.head || "unknown"}; read it in the repository, or its owner re-files the head with hub_task_done`);
    return JSON.stringify({ task: task.id, head: batch.head, path: material.path, text: material.text, contentHash: material.contentHash, ...(material.projection ? { projection: material.projection } : {}) });
  }
  private reviewCommentResolve(by: PeerId, task: Task, input: unknown): string[] | undefined {
    if (input === undefined) return undefined;
    try { const ids = reviewCommentIds(input); if (ids.length && by !== task.owner) throw new Error("not owner"); this.d.board.reviewCommentResolution(task, ids); return ids; }
    catch { throw new PreEffectToolRefusal("comment resolution requires the task owner and sent comment ids; refresh the task review before hub_task_done"); }
  }
  private readonly planReviewRequests = new Map<number, string>();
  /** #1936, #2187: every approval posts the settled class as the outcome label of adec's triage decision; a down adec never blocks it. */
  private settleTriage(task: Task): void {
    void this.d.triage?.adec?.settled(task.title, task.detail, task.class, task.id).catch(() => {});
  }
  private readonly repositories: TaskRepositories;
  private get incomingBacklog() { return this.backlog.incomingBacklog; }
  private get knownPlanners() { return this.backlog.knownPlanners; }
  private get plannerBlockedQueue() { return this.backlog.plannerBlockedQueue; }
  /** Turn-free cohorts (issue #107): who works without messages, and who integrates. */
  readonly cohorts: Cohorts;
  private readonly coordinationModes = new Map<number, boolean>();
  private sweepConfig: TaskSweepConfig;
  private readonly noWriteTurns = new NoWriteTurns();
  private sweeping = false;
  /** #785 P1b: one bounded CI watcher per exact PR head, and the reviews the hub held as premature, by task id. */
  private readonly ciWatchers: CiWatchers;
  private readonly heldReviews = new Map<number, { head: string; reviewer: PeerId; revision: number }>();
  private get autoPullAttached() { return this.backlog.autoPullAttached; }

  private readonly study: StudyDomain;
  private readonly survey: SurveyDomain;
  private readonly roadmap: RoadmapDomain;
  private readonly roadmapPlan: RoadmapPlanDomain;
  private readonly guidance: GuidanceDomain;
  private readonly experiment: ExperimentDomain;
  private readonly backlog: BacklogDomain;
  private readonly entries: EntryHolds;
  private readonly release: ReleaseDomain;
  private readonly audit: AuditDomain;
  private readonly handoff: HandoffDomain;
  private readonly specs: SpecDomain;
  private readonly memorySettlement: MemorySettlement;
  private unresolvedAtStart: Set<string> | undefined;

  constructor(private readonly d: TasksDeps) {
    // #1830 S4a: a host property is read through a getter so it is the value at the call, never one captured here.
    const host = this;
    this.study = new StudyDomain(d, {
      cleanRefs: input => cleanRefs(input),
      taskShowAllowed: (actor, task, roles, planner) => taskShowAllowed(actor, task, roles, planner),
      get coordinationModes() { return host.coordinationModes; },
      deliverablePorts: (...args: Parameters<StudyHost["deliverablePorts"]>) => host.deliverablePorts(...args),
      experimentOutputPrivate: (...args: Parameters<StudyHost["experimentOutputPrivate"]>) => host.experimentOutputPrivate(...args),
      get incomingBacklog() { return host.incomingBacklog; },
      isConfiguredPlanner: (...args: Parameters<StudyHost["isConfiguredPlanner"]>) => host.isConfiguredPlanner(...args),
      get isPii() { return host.isPii; },
      get nameable() { return host.nameable; },
      need: (...args: Parameters<StudyHost["need"]>) => host.need(...args),
      places: (...args: Parameters<StudyHost["places"]>) => host.places(...args),
      plannerWriteAuthority: (...args: Parameters<StudyHost["plannerWriteAuthority"]>) => host.plannerWriteAuthority(...args),
      proposalPlanner: (...args: Parameters<StudyHost["proposalPlanner"]>) => host.proposalPlanner(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      get publicTitle() { return host.publicTitle; },
      releaseNotice: (...args: Parameters<StudyHost["releaseNotice"]>) => host.releaseNotice(...args),
      get repositories() { return host.repositories; },
      requestCheck: (...args: Parameters<StudyHost["requestCheck"]>) => host.requestCheck(...args),
      requireLocalTaskPeer: peer => requireLocalTaskPeer(peer),
      sendTask: (...args: Parameters<StudyHost["sendTask"]>) => host.sendTask(...args),
      signalsFor: (...args: Parameters<StudyHost["signalsFor"]>) => host.signalsFor(...args),
      states: (...args: Parameters<StudyHost["states"]>) => host.states(...args),
      warmRepository: (...args: Parameters<StudyHost["warmRepository"]>) => host.warmRepository(...args),
      withholds: (...args: Parameters<StudyHost["withholds"]>) => host.withholds(...args),
    });
    this.survey = new SurveyDomain(d, {
      configuredManualConductor: (...args: Parameters<SurveyHost["configuredManualConductor"]>) => host.configuredManualConductor(...args),
      consideredBefore: (...args: Parameters<SurveyHost["consideredBefore"]>) => host.consideredBefore(...args),
      consideredBrief: (...args: Parameters<SurveyHost["consideredBrief"]>) => host.consideredBrief(...args),
      consideredChanges: (...args: Parameters<SurveyHost["consideredChanges"]>) => host.consideredChanges(...args),
      consideredDetails: (...args: Parameters<SurveyHost["consideredDetails"]>) => host.consideredDetails(...args),
      get incomingBacklog() { return host.incomingBacklog; },
      isConfiguredPlanner: (...args: Parameters<SurveyHost["isConfiguredPlanner"]>) => host.isConfiguredPlanner(...args),
      get isPii() { return host.isPii; },
      need: (...args: Parameters<SurveyHost["need"]>) => host.need(...args),
      observerExcluded: (...args: Parameters<SurveyHost["observerExcluded"]>) => host.observerExcluded(...args),
      propose: (...args: Parameters<SurveyHost["propose"]>) => host.propose(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      releaseNotice: (...args: Parameters<SurveyHost["releaseNotice"]>) => host.releaseNotice(...args),
      get repositories() { return host.repositories; },
      requestCheck: (...args: Parameters<SurveyHost["requestCheck"]>) => host.requestCheck(...args),
      reviewObserverTurn: (...args: Parameters<SurveyHost["reviewObserverTurn"]>) => host.reviewObserverTurn(...args),
      screenCall: (...args: Parameters<SurveyHost["screenCall"]>) => host.screenCall(...args),
      get screenOn() { return host.screenOn; },
      signalsFor: (...args: Parameters<SurveyHost["signalsFor"]>) => host.signalsFor(...args),
      studyHold: (...args: Parameters<SurveyHost["studyHold"]>) => host.studyHold(...args),
      studyNumber: (...args: Parameters<SurveyHost["studyNumber"]>) => host.studyNumber(...args),
      studyWrite: <T>(write: () => Promise<T>) => host.studyWrite(write),
    });
    this.roadmap = new RoadmapDomain(d, {
      configuredManualConductor: (...args: Parameters<RoadmapHost["configuredManualConductor"]>) => host.configuredManualConductor(...args),
      currentSpecReport: (...args: Parameters<RoadmapHost["currentSpecReport"]>) => host.currentSpecReport(...args),
      isConfiguredPlanner: (...args: Parameters<RoadmapHost["isConfiguredPlanner"]>) => host.isConfiguredPlanner(...args),
      get isPii() { return host.isPii; },
      observerExcluded: (...args: Parameters<RoadmapHost["observerExcluded"]>) => host.observerExcluded(...args),
      planIssueIdentity: (...args: Parameters<RoadmapHost["planIssueIdentity"]>) => host.planIssueIdentity(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      get repositories() { return host.repositories; },
      requestCheck: (...args: Parameters<RoadmapHost["requestCheck"]>) => host.requestCheck(...args),
      requireLocalTaskPeer: peer => requireLocalTaskPeer(peer),
      reviewObserverTurn: (...args: Parameters<RoadmapHost["reviewObserverTurn"]>) => host.reviewObserverTurn(...args),
      samePlace: (a, b) => samePlace(a, b),
      screenCall: (...args: Parameters<RoadmapHost["screenCall"]>) => host.screenCall(...args),
      get screenOn() { return host.screenOn; },
    });
    this.roadmapPlan = new RoadmapPlanDomain(d, {
      get incomingBacklog() { return host.incomingBacklog; },
      get isPii() { return host.isPii; },
      milestoneShow: (...args: Parameters<RoadmapPlanHost["milestoneShow"]>) => host.milestoneShow(...args),
      propose: (...args: Parameters<RoadmapPlanHost["propose"]>) => host.propose(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      publicView: (...args: Parameters<RoadmapPlanHost["publicView"]>) => host.publicView(...args),
      releaseNotice: (...args: Parameters<RoadmapPlanHost["releaseNotice"]>) => host.releaseNotice(...args),
      roadmapApplyAuthority: (...args: Parameters<RoadmapPlanHost["roadmapApplyAuthority"]>) => host.roadmapApplyAuthority(...args),
      roadmapCurrent: (...args: Parameters<RoadmapPlanHost["roadmapCurrent"]>) => host.roadmapCurrent(...args),
      roadmapGh: (...args: Parameters<RoadmapPlanHost["roadmapGh"]>) => host.roadmapGh(...args),
      roadmapParsed: <T>(read: () => T): T => host.roadmapParsed(read),
      roadmapReadAuthority: (...args: Parameters<RoadmapPlanHost["roadmapReadAuthority"]>) => host.roadmapReadAuthority(...args),
      roadmapRepo: (...args: Parameters<RoadmapPlanHost["roadmapRepo"]>) => host.roadmapRepo(...args),
      roadmapRepository: (...args: Parameters<RoadmapPlanHost["roadmapRepository"]>) => host.roadmapRepository(...args),
      roadmapResult: (...args: Parameters<RoadmapPlanHost["roadmapResult"]>) => host.roadmapResult(...args),
      roadmapScreen: (...args: Parameters<RoadmapPlanHost["roadmapScreen"]>) => host.roadmapScreen(...args),
      roadmapSnapshot: (...args: Parameters<RoadmapPlanHost["roadmapSnapshot"]>) => host.roadmapSnapshot(...args),
      roadmapWriteAuthority: (...args: Parameters<RoadmapPlanHost["roadmapWriteAuthority"]>) => host.roadmapWriteAuthority(...args),
      screenCall: (...args: Parameters<RoadmapPlanHost["screenCall"]>) => host.screenCall(...args),
      get screenOn() { return host.screenOn; },
    });
    this.guidance = new GuidanceDomain(d, {
      requireConductor: (peer, roles) => requireConductor(peer, roles),
      lineageMetadata: (...args: Parameters<GuidanceHost["lineageMetadata"]>) => host.lineageMetadata(...args),
      lineagePorts: (...args: Parameters<GuidanceHost["lineagePorts"]>) => host.lineagePorts(...args),
      lineageVisible: (...args: Parameters<GuidanceHost["lineageVisible"]>) => host.lineageVisible(...args),
      get nameable() { return host.nameable; },
      personOrConductor: (...args: Parameters<GuidanceHost["personOrConductor"]>) => host.personOrConductor(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      requestCheck: (...args: Parameters<GuidanceHost["requestCheck"]>) => host.requestCheck(...args),
      reviewObserverTurn: (...args: Parameters<GuidanceHost["reviewObserverTurn"]>) => host.reviewObserverTurn(...args),
      screenCall: (...args: Parameters<GuidanceHost["screenCall"]>) => host.screenCall(...args),
      get screenOn() { return host.screenOn; },
      studyHold: (...args: Parameters<GuidanceHost["studyHold"]>) => host.studyHold(...args),
      studyWrite: <T>(write: () => Promise<T>) => host.studyWrite(write),
    });
    this.experiment = new ExperimentDomain(d, {
      taskShowAllowed: (actor, task, roles, planner) => taskShowAllowed(actor, task, roles, planner),
      deliverablePorts: (...args: Parameters<ExperimentHost["deliverablePorts"]>) => host.deliverablePorts(...args),
      experimentOutputPrivate: (...args: Parameters<ExperimentHost["experimentOutputPrivate"]>) => host.experimentOutputPrivate(...args),
      isConfiguredPlanner: (...args: Parameters<ExperimentHost["isConfiguredPlanner"]>) => host.isConfiguredPlanner(...args),
      get isPii() { return host.isPii; },
      get nameable() { return host.nameable; },
      get publicMetadataText() { return host.publicMetadataText; },
      get repositories() { return host.repositories; },
      requireLocalTaskPeer: peer => requireLocalTaskPeer(peer),
      requestCheck: (...args: Parameters<ExperimentHost["requestCheck"]>) => host.requestCheck(...args),
      reviewTaskPrivate: (...args: Parameters<ExperimentHost["reviewTaskPrivate"]>) => host.reviewTaskPrivate(...args),
      screenCall: (...args: Parameters<ExperimentHost["screenCall"]>) => host.screenCall(...args),
      get screenOn() { return host.screenOn; },
      studyFields: (...args: Parameters<ExperimentHost["studyFields"]>) => host.studyFields(...args),
      studyHold: (...args: Parameters<ExperimentHost["studyHold"]>) => host.studyHold(...args),
      studyId: (...args: Parameters<ExperimentHost["studyId"]>) => host.studyId(...args),
      studyNumber: (...args: Parameters<ExperimentHost["studyNumber"]>) => host.studyNumber(...args),
      studyParent: (...args: Parameters<ExperimentHost["studyParent"]>) => host.studyParent(...args),
      studyRecord: (...args: Parameters<ExperimentHost["studyRecord"]>) => host.studyRecord(...args),
      studyReplayPrivacy: (...args: Parameters<ExperimentHost["studyReplayPrivacy"]>) => host.studyReplayPrivacy(...args),
      studySource: (...args: Parameters<ExperimentHost["studySource"]>) => host.studySource(...args),
      studyTime: (...args: Parameters<ExperimentHost["studyTime"]>) => host.studyTime(...args),
      studyWrite: <T>(write: () => Promise<T>) => host.studyWrite(write),
      withholds: (...args: Parameters<ExperimentHost["withholds"]>) => host.withholds(...args),
    });
    this.handoff = new HandoffDomain(d, {
      assignOwner: (task, by, opts) => host.assignOwner(task, by, opts),
      get isPii() { return host.isPii; },
      linkOnWrite: task => host.linkOnWrite(task),
      publicTitle: task => host.publicTitle(task),
      requireLocalTaskPeer,
      saveHandoffOutbound: (...args) => host.d.board.recordHandoffOutbound(...args),
      saveHandoffProposal: (...args) => host.d.board.proposeHandoff(...args),
      screenCall: text => host.screenCall(text),
      get screenOn() { return host.screenOn; },
      screenText,
      signalsFor: (...args) => host.signalsFor(...args),
      undelivered: error => error instanceof AssignmentUndeliveredError ? error.task : undefined,
    });
    this.entries = new EntryHolds(d, {
      enqueue: run => this.enqueueAutoPull(run),
      blocked: task => this.entryBlocked(task),
      park: (task, hold) => this.parkEntry(task, hold),
      eligible: task => this.specGated(task) && !this.isPii(task) && !this.personUnassigned(task) && !this.waitsFor(task).length
        && (task.state !== "backlog" || taskCanPlan(task))
        && (task.release == null || ["planning", "active"].includes(d.board.release(task.release)?.state ?? "")),
      wake: async task => {
        if (task.state === "proposed") await this.offerReady(task, "build entry released");
        // Unreserved cards already have a serialized post-commit trigger in BacklogDomain.
        else if (task.reserved && this.autoPullAdmitted() && this.topReservedReady(task.reserved, undefined, true)?.id === task.id)
          await this.backlog.autoPull(task.reserved, "build entry released");
      },
    });
    this.backlog = new BacklogDomain(d, {
      entryBlocked: task => this.entryBlocked(task),
      assignOwner: (...args) => this.assignOwner(...args),
      backfillIssueLinks: (...args) => this.backfillIssueLinks(...args),
      get excluded() { return host.excluded; },
      explicitQueueAssignment: (...args) => this.explicitQueueAssignment(...args),
      fillPick: (...args) => this.fillPick(...args),
      fillSlot: (...args) => this.fillSlot(...args),
      autoBacklogOwner: (...args) => this.autoBacklogOwner(...args),
      readyOrder: this.readyOrder,
      cancellationHint: task => this.cancellationHint(task),
      hasPersonReservation: (...args) => this.hasPersonReservation(...args),
      health: (...args) => this.health(...args),
      get isPii() { return host.isPii; },
      personUnassigned: (...args) => this.personUnassigned(...args),
      ownedReadyDependents: (...args) => this.ownedReadyDependents(...args),
      ownedReadyNow: (...args) => this.ownedReadyNow(...args),
      ownerRefusals: (...args) => this.ownerRefusals(...args),
      planIssueIdentity: (...args) => this.planIssueIdentity(...args),
      plannerAssignment: (...args) => this.plannerAssignment(...args),
      plannerBinding: (...args) => this.plannerBinding(...args),
      plannerPullRecord: (...args) => this.plannerPullRecord(...args),
      plannerRefusal: (...args) => this.plannerRefusal(...args),
      reservationRefusal: (...args) => this.reservationRefusal(...args),
      backlogAuthority: (...args) => this.backlogAuthority(...args),
      planningAuthority: (...args) => this.planningAuthority(...args),
      planningRecorded: (...args) => this.planningRecorded(...args),
      prerequisiteOf: (...args) => this.prerequisiteOf(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      get publicTitle() { return host.publicTitle; },
      publicView: (...args) => this.publicView(...args),
      enqueueAutoPull: run => this.enqueueAutoPull(run),
      queueAutoPulls: (...args) => this.queueAutoPulls(...args),
      releaseNotice: (...args) => this.releaseNotice(...args),
      requestCheck: (...args) => this.requestCheck(...args),
      requireCapabilities: (...args) => this.requireCapabilities(...args),
      stalled: (...args) => this.stalled(...args),
      states: (...args) => this.states(...args),
      studyDispatchCheck: (...args) => this.studyDispatchCheck(...args),
      taskPlanner: (...args) => this.taskPlanner(...args),
      topReservedReady: (...args) => this.topReservedReady(...args),
      get waitsFor() { return host.waitsFor; },
      wip: (...args) => this.wip(...args),
      wipLimit: (...args) => this.wipLimit(...args),
      withholds: (...args) => this.withholds(...args),
      saveBacklogPlan: (...args) => d.board.plan(...args),
      savePlannedPull: (...args) => d.board.pullPlanned(...args),
    });
    this.audit = new AuditDomain(d, {
      taskShowAllowed: (actor, task, roles, planner) => taskShowAllowed(actor, task, roles, planner),
      cancel: (...args) => host.cancel(...args),
      configuredManualConductor: (...args) => host.configuredManualConductor(...args),
      consideredBrief: (...args) => host.consideredBrief(...args),
      isConfiguredPlanner: (...args) => host.isConfiguredPlanner(...args),
      get isPii() { return host.isPii; },
      get nameable() { return host.nameable; },
      propose: (...args) => host.propose(...args),
      requireReviewOwnerAdmission: (...args) => host.requireReviewOwnerAdmission(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      recordConsideredAfter: (...args) => host.recordConsideredAfter(...args),
      releaseNotice: (...args) => host.releaseNotice(...args),
      get repositories() { return host.repositories; },
      requestCheck: (...args) => host.requestCheck(...args),
      requireLocalTaskPeer,
      saveAuditApply: (...args) => host.d.board.auditApply(...args),
      saveAuditCreate: (...args) => host.d.board.auditCreate(...args),
      saveEvidenceLink: (...args) => host.d.board.recordEvidenceLink(...args),
      screenCall: (...args) => host.screenCall(...args),
      get screenOn() { return host.screenOn; },
      studyFields: (...args) => host.studyFields(...args),
      studyHold: (...args) => host.studyHold(...args),
      studyParent: (...args) => host.studyParent(...args),
      studySource: (...args) => host.studySource(...args),
      studyWrite: (...args) => host.studyWrite(...args),
    });
    this.release = new ReleaseDomain(d, {
      auditLine: () => host.auditLine(),
      costReport: (...args) => host.costReport(...args),
      freezeRelease: (...args) => host.d.board.freezeRelease(...args),
      get isPii() { return host.isPii; },
      get nameable() { return host.nameable; },
      newRelease: (...args) => host.d.board.newRelease(...args),
      plan: (...args) => host.d.board.plan(...args),
      isPerson: by => host.isPerson(by),
      plannerWriteAuthority: (...args) => host.plannerWriteAuthority(...args),
      planningAuthority: (...args) => host.planningAuthority(...args),
      planningRecorded: change => host.planningRecorded(change),
      releaseNotice: line => host.releaseNotice(line),
      screenCall: text => host.screenCall(text),
      get screenOn() { return host.screenOn; },
      updateRelease: (...args) => host.d.board.updateRelease(...args),
    });
    this.specs = new SpecDomain(d, {
      cleanRefs,
      configuredManualConductor: by => host.configuredManualConductor(by),
      get isPii() { return host.isPii; },
      need: (...args) => host.need(...args),
      get publicMetadataText() { return host.publicMetadataText; },
      readbackAdmit: (...args) => host.readbackAdmit(...args),
      readbackCreate: input => host.d.board.readbackCreate(input),
      reviewObserverTurn: (by, task) => host.reviewObserverTurn(by, task),
      recordSpecsCovering: (task, ids) => host.d.board.recordSpecsCovering(task, ids),
      specTelemetry: (task, turn) => host.d.board.specTelemetry(task, turn),
      recordSpecsRead: (task, turn, rows) => host.d.board.recordSpecsRead(task, turn, rows),
      readbackReport: (...args) => host.d.board.readbackReport(...args),
      readbackToolInput: input => host.readbackToolInput(input),
      get repositories() { return host.repositories; },
      requestCheck: (...args) => host.requestCheck(...args),
      requireLocalTaskPeer,
      reviewPathPrivate: path => host.reviewPathPrivate(path),
      screenCall: text => host.screenCall(text),
      get screenOn() { return host.screenOn; },
      states: () => host.states(),
      studyNumber: (...args) => host.studyNumber(...args),
      taskPlanner: task => host.taskPlanner(task),
      tell: (...args) => host.tell(...args),
      releaseNotice: line => host.releaseNotice(line),
      update: (...args) => host.d.board.update(...args),
      updateWithSpecAcceptance: (...args) => host.d.board.updateWithSpecAcceptance(...args),
      weights: (...args) => host.weights(...args),
      withholds: (...args) => host.withholds(...args),
    });
    this.ciWatchers = new CiWatchers({
      ...d.ciWatch,
      poll: watch => pollCi(watch, watch.head, d.sdlc ? requiredChecksFor(d.sdlc.config(), watch.repo) : [], d.sdlc?.gh ?? sdlcGh, true),
      current: watch => this.ciWatchCurrent(watch),
      retry: (watch, retry, completed, mergeable) => this.retryCiShard(watch, retry, completed, mergeable),
      finish: (watch, outcome, snapshot) => this.ciCompleted(watch, outcome, snapshot),
    });
    d.board.trackPlanRevisions = () => (d.sdlc?.config().mode ?? "off") !== "off";
    this.repositories = new TaskRepositories(d.cwd, d.repository);
    d.board.onTaskCommitted = (task, previous) => {
      this.backlog.observeReadiness(task, previous);
      if (task.history.at(-1)?.event !== "ready held") this.entries.observe(task, previous);
    };
    d.board.proposalPlanner = task => this.proposalPlanner(task);
    for (const task of d.board.list()) this.warmRepository(task);
    if (d.coordination) {
      const mode = d.coordination();
      for (const task of d.board.list()) this.coordinationModes.set(task.id, mode);
    }
    const backlog = d.board.list("backlog");
    for (const [peer, roles] of Object.entries(d.roles ?? {})) {
      if (!roles.includes("planner")) continue;
      this.knownPlanners.add(peer);
      const queued = d.bus.queuedBacklogIds(peer);
      this.addPlannerBacklog(peer, backlog.filter(task => !queued.has(task.id)).map(task => task.id));
    }
    this.sweepConfig = taskSweepConfig(d.sweep);
    for (const state of OPEN) for (const row of d.board.list(state)) {
      if (waitingEscalation(row)) this.escalationWaits.add(row.id);
    }
    this.cohorts = new Cohorts({
      silence: (owners) => this.turnFree() && owners.every((p) => p !== USER && p !== HUB && (this.d.capable?.(p) ?? false)),
      idle: (peer) => this.d.idle?.(peer) ?? false,
    });
    // What the on-prem worker says about a PII task is private on the bus (console tail and log show a stub), so the
    // board keeps the text: `ahub task show <id>` is where the console user reads it, a refusal included.
    for (const [peer, adapter] of d.bus.peers) if (adapter.state !== "offline") this.ownerOffline.set(peer, null);
    d.bus.onPeerAdded = peer => {
      if (d.bus.stateOf(peer) !== "offline") this.ownerOffline.set(peer, null);
      this.autoPullAttached.delete(peer);
      if (d.bus.stateOf(peer) === "idle") {
        this.retryEscalations(peer);
        if (this.autoPullAdmitted()) this.entries.scan();
        this.backlog.autoPullForAttachment(peer);
      }
    };
    d.bus.tap((e) => {
      if (e.t === "state") {
        if (e.state !== "offline") this.ownerOffline.set(e.peer, null);
        else if (!d.bus.isPaused(e.peer)) {
          const prior = this.ownerOffline.get(e.peer);
          if (!prior) this.ownerOffline.set(e.peer, { since: d.now?.() ?? Date.now(), observed: prior === null });
        }
      }
      if (e.t === "state" && e.state === "offline") { this.autoPullAttached.delete(e.peer); this.capacityBackoff.delete(e.peer); }
      // The per-peer busy backoff still protects unrelated offers; task-specific decline history survives this idle edge.
      if (e.t === "state" && e.state === "idle") {
        const capacityRestored = this.capacityBackoff.delete(e.peer);
        this.retryEscalations(e.peer);
        if (!this.autoPullAttached.has(e.peer)) {
          if (this.autoPullAdmitted()) this.entries.scan();
          this.backlog.autoPullForAttachment(e.peer);
        } else if (this.backlog.unreservedPick(e.peer) || (capacityRestored && this.d.autoPull?.() === true
          && (this.topReservedReady(e.peer, undefined, true) || this.fillPick(e.peer)))) {
          this.queueAutoPulls(new Set([e.peer]), capacityRestored ? "idle after a capacity decline" : "peer available");
        }
      }
      if (e.t === "overflow" && e.env.from === HUB && e.env.kind === "task" && Array.isArray(e.env.refs?.backlog)) {
        const ids = e.env.refs.backlog;
        if (ids.length <= 64 && ids.every(id => Number.isSafeInteger(id) && id > 0)) this.addPlannerBacklog(e.peer, ids);
        this.plannerBlockedQueue.set(e.peer, JSON.stringify(d.bus.queueIds(e.peer)));
      }
      // A turn that ends takes its hand-overs with it: busy later is another turn (#115). The adapter's own state, since a
      // pause shows as `paused` while the turn goes on.
      if (e.t === "state" && d.bus.peers.get(e.peer)?.state !== "busy") for (const [k, p] of this.sent) if (p === e.peer) this.sent.delete(k);
      if (e.t !== "envelope" || !e.env.private || e.env.from === HUB || !e.env.refs?.task) return;
      try {
        d.board.update(Number(e.env.refs.task), e.env.from, "answer", {}, e.env.body.slice(0, 4000));
      } catch {
        // the task is gone: nothing to attach the answer to
      }
    });
    // #2371: the port set is fixed at construction and every value is read again at the attempt, never captured here.
    this.memorySettlement = createMemorySettlement({
      store: () => this.d.store?.store,
      fence: () => this.d.memoryCheck?.(),
      task: id => this.d.board.get(id),
      key: task => taskKey(this.d.store!.project, task),
      refused: task => this.isPii(task),
      actor: task => task.reviewer ?? task.owner ?? HUB,
      notify: line => this.releaseNotice(line),
    });
  }

  /** #1824: the built-in development profile, neither renamed nor customized. */
  builtinDevProfile = (): boolean => (this.d.profile ?? "dev") === "dev" && !(this.d.profileData && this.d.profileData !== projectProfile("dev"));
  isPii = (task: Pick<Task, "signals">) => task.signals.includes("pii_path") || (task.signals.includes("pii") && this.d.routing().constraints.pii === "local_only");

  private signalsFor(task: Pick<Task, "title" | "detail" | "refs"> & { plan?: TaskPlan }, routing = this.d.routing()) {
    const signals = detectSignals(task, routing, this.d.cwd);
    const paths = [...(task.refs.paths ?? []), ...(task.plan?.paths ?? []), ...(task.plan?.out_of_scope ?? []), ...(task.plan?.sections ?? []).map(anchor => anchor.split("#")[0]!).filter(Boolean)];
    if (paths.some(path => matchesPolicy(this.d.cwd, path, this.d.piiPaths ?? [], true))) {
      if (!signals.includes("pii")) signals.push("pii");
      signals.push("pii_path");
    }
    return signals;
  }

  /** `signals.pii_screen = "local"` where the PII constraint applies (issue #198); on without a screener, every verdict is unknown. */
  screenOn = (): boolean => {
    const r = this.d.routing();
    return r.signals.pii_screen === "local" && r.constraints.pii === "local_only";
  };

  /** One bounded screen call. A screener that fails is no verdict, handled as PII (fail closed). */
  private requestCheck(by: PeerId, fence?: () => string | undefined): () => void {
    requireLocalTaskPeer(by);
    const authority = this.d.requestAuthority?.(by);
    const check = () => { const reason = authority?.() ?? fence?.(); if (reason) throw new PreEffectToolRefusal(reason); };
    check(); return check;
  }
  private observerExcluded(by: PeerId): boolean {
    try { return this.d.observerExcludedTurn?.(by) === true; } catch { return true; }
  }

  private async screenCall(text: string): Promise<PiiVerdict> {
    return (await this.d.piiScreen?.(text).catch(() => undefined)) ?? { label: "unknown", miss: "failed", ms: 0 };
  }

  private recordScreen(task: number | undefined, item: ScreenItem, v: PiiVerdict | undefined, inherited = false): void {
    const record: ScreenRecord = inherited ? { item, label: "pii", source: "inherited" } : !v
      ? { item, label: "pii", source: "regex" }
      : { item, label: v.label === "clear" ? "clear" : "pii", source: v.label === "unknown" ? "unknown" : "screen", ...(v.category ? { category: v.category } : {}), ...(v.miss ? { miss: v.miss } : {}), ms: v.ms };
    try {
      this.d.recordScreen?.({ ...(task === undefined ? {} : { task }), ...record });
    } catch { /* telemetry only */ }
  }

  /**
   * Whether the model screen withholds free text about an ordinary task (issue #198): it is on and its verdict is not
   * `clear`. Text that matches a pattern needs no call (the #69 checks withhold it; only the record says so), and a PII
   * task's text is private. Tool callers are models: anything but a string is not screened, so `off` stays as it was.
   */
  private async withholds(item: ScreenItem, text: unknown, task?: Task): Promise<boolean> {
    if (typeof text !== "string" || !text.trim() || !this.screenOn() || (task && this.isPii(task))) return false;
    if (!this.nameable(text)) return (this.recordScreen(task?.id, item, undefined), false);
    const v = await this.screenCall(text);
    this.recordScreen(task?.id, item, v);
    return v.label !== "clear";
  }

  /** Why free text is withheld: the pattern check first, as #69 words it. */
  private whyWithheld = (text: string) => (this.nameable(text) ? "the PII screen did not clear it" : "it matches a PII pattern");

  /** Null marks a peer seen online. An absent entry cannot prove a disconnect. */
  private readonly ownerOffline = new Map<PeerId, OfflineEpisode | null>();

  /** Task-owned, default-off between-turn ladder. Persist before sending so restart cannot repeat a step. */
  async sweep(now = Date.now()): Promise<{ task: number; finding: SweepRecord }[]> {
    const recorded: { task: number; finding: SweepRecord }[] = [];
    const config = this.sweepConfig;
    if (!config.enabled || this.sweeping || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) return recorded;
    this.sweeping = true;
    try {
      for (const task of this.d.board.sweepCandidates()) {
        if (this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) break;
        if (!task.owner && this.personUnassigned(task)) continue;
        const triage = handoffTriage(task, this.d.roles);
        if (pendingTriage(task) && !triage) { await this.offerReady(this.releaseTriage(task), "no conductor configured"); continue; }
        const protectedOwner = activeReviewStop(task) || waitingEscalation(task);
        const questionWait = task.state === "in_progress" && task.owner ? this.d.ownerQuestionWait?.(task.id, task.owner) : undefined;
        const bus = this.d.bus;
        const owner = task.owner;
        const detached = config.auto_reassign && (task.state === "proposed" || task.state === "in_progress")
          && !!owner && owner !== USER && bus.stateOf(owner) === "offline" && !bus.isPaused(owner);
        if (detached && !sweepRowCurrent(task, this.d.board.get(task.id))) continue;
        const offline = detached ? this.ownerOffline.get(owner) ?? { since: now, observed: false } : undefined;
        if (detached && offline) this.ownerOffline.set(owner, offline);
        const finding = nextSweep(task, config, now, this.waitsFor(task).length === 0 && !plannedStartPending(task, now), questionWait, offline, !triage && this.entryBlocked(task)?.actor === "person" && task.state === "proposed");
        if (!finding || this.waitsFor(task).length || this.isChecking(task.id) || this.silentFor(task.id)) continue;
        // Keep the two reminders. A detached accepted owner goes straight to step three below.
        if (protectedOwner && (finding.step === 3 || detached && finding.kind === "idle-owner")) continue;
        if (finding.kind === "ready-unassigned") {
          if (triage) {
            if (!sweepRowCurrent(task, this.d.board.get(task.id))) continue;
            this.d.board.update(task.id, HUB, "idle sweep", {}, undefined, { sweep: finding }, task.history.length);
            recorded.push({ task: task.id, finding });
            const text = `Task #${task.id} is ${TRIAGE_WAIT} (${triage}). Inspect with ahub task show ${task.id}.`;
            if (finding.step < 3 && this.d.bus.isRostered(triage) && !this.isPii(task))
              this.releaseNotice(text, () => this.d.bus.publish(newEnvelope(HUB, text, { to: [triage], kind: "task", refs: { task: String(task.id), taskRecipient: "conductor" } })));
            if (finding.step >= 2 || !this.d.bus.isRostered(triage)) this.releaseNotice(text);
            continue;
          }
          this.d.board.update(task.id, HUB, "idle sweep", {}, undefined, { sweep: finding });
          recorded.push({ task: task.id, finding });
          const planners = this.taskPlanner(task).filter(peer => this.d.bus.isRostered(peer));
          const text = `Task #${task.id}: ready-unassigned, idle escalation ${finding.step}/3.`;
          if (finding.step === 1 || finding.step === 2) {
            if (finding.step === 2 || !planners.length) this.releaseNotice(text);
            for (const peer of planners) this.releaseNotice(`task #${task.id}: sweep notice unavailable`, () => this.sweepNotice(task, peer, `${text} Check the board and assign, re-plan or cancel it.${this.cancellationHint(task)}`, "planner"));
          } else {
            const admission = this.plannerPullRecord(task)?.pull ? this.plannerAssignment(task, true) : assign(task, this.states(), this.d.routing(), { exclude: this.excluded(task), ...this.weights(task.class, task) });
            this.releaseNotice(`${text} Owner reassignment suggestion: ${admission.owner ?? "no eligible peer"}.`);
            if (admission.owner && config.auto_reassign && this.sweepAvailable(admission.owner) && !this.reservedHold(task)) {
              try { await this.assignOwner(this.d.board.get(task.id)!, HUB, { candidates: [admission.owner], event: "reassigned", reason: "idle", note: "ready-unassigned idle sweep" }); }
              catch (e) { if (!(e instanceof AssignmentUndeliveredError)) throw e; }
            }
          }
          continue;
        }
        if (finding.kind === "review-pending") {
          const carried = task.history.findLast(entry => ["done", "review carried", "changes_requested", "approved", "reopened"].includes(entry.event))?.arevCarried;
          if (carried && carried.head === task.refs.commit && !this.isPii(task) && carried.ids.every(this.publicMetadataText)) {
            this.d.board.update(task.id, HUB, "idle sweep", {}, undefined, { sweep: finding });
            recorded.push({ task: task.id, finding });
            if (finding.step === 1) {
              const root = this.d.executionRoot ? task.owner && this.d.executionRoot(task.owner) : this.d.cwd;
              this.releaseNotice(root && carriedReviewCurrent(root, task, carried, (...at) => this.d.board.changeFilers(...at))
                ? `Task #${task.id} needs your judgment. Earlier PR findings ${carried.ids.join(", ")} remain open at ${carried.head.slice(0, 12)}. Resolve each with evidence. The hub rechecks the existing record on its next review pass.`
                : `Task #${task.id} is still in review. Check ahub sdlc status ${task.id} for current blockers.`);
            }
            continue;
          }
        }
        const responsible = finding.kind === "review-pending" ? task.reviewer! : task.owner!;
        if (detached && finding.kind === "idle-owner") {
          const notice = { ...finding, step: 3 as const };
          this.d.board.update(task.id, HUB, "idle sweep", {}, undefined, { sweep: notice });
          recorded.push({ task: task.id, finding: notice });
          const message = `Task ${this.publicTitle(task)}: accepted owner ${responsible} is offline. The assignment remains with its owner.`;
          this.releaseNotice(message);
          const conductor = conductorPeer(this.d.roles);
          if (conductor) this.releaseNotice(`task #${task.id}: conductor notice unavailable`, () => this.sweepNotice(task, conductor, message, "planner"));
          continue;
        }
        if (!detached && responsible !== USER && !this.sweepAvailable(responsible)) continue;
        if (finding.step === 3 && finding.kind !== "review-pending" && config.auto_reassign && this.plannerPullRecord(task)?.pull && !assign(task, this.states(), this.d.routing(), { exclude: [...this.excluded(task), responsible], excludeOwners: this.plannerFull(task), waitsFor: this.waitsFor(task), ...this.weights(task.class, task) }).owner) continue;
        const title = this.publicTitle(task);
        const message = `Task ${title}: ${finding.kind}, idle escalation ${finding.step}/3.`;
        // Only identifiers, kind and step are kept in the ladder event. A crash after this write and before publish
        // leaves the notice unpublished or uncertain; the durable-delivery journal owns any delivery retries.
        const swept = this.d.board.update(task.id, HUB, "idle sweep", {}, undefined, { sweep: finding });
        recorded.push({ task: task.id, finding });
        if (finding.step === 1) {
          if (!detached) this.sweepNotice(task, responsible, `${message} Check its current state with hub_task_list and accept, complete or review your assigned work.`, finding.kind === "review-pending" ? "reviewer" : "owner");
        } else if (finding.step === 2) {
          this.d.notify(message);
          for (const peer of this.taskPlanner(task)) {
            if (peer !== responsible && this.sweepAvailable(peer)) this.sweepNotice(task, peer, `${message} The assigned ${finding.kind === "review-pending" ? "reviewer" : "owner"} has not recorded fresh task activity; check the board before coordinating.`, "planner");
          }
        } else {
          const reviewer = finding.kind === "review-pending";
          const a = assign(task, this.states(), this.d.routing(), { exclude: [...this.excluded(task), responsible], excludeOwners: detached ? this.hubOfferFull(task) : !reviewer && this.plannerPullRecord(task)?.pull ? this.plannerFull(task) : [], waitsFor: this.waitsFor(task), ...(reviewer ? { candidates: [], notReviewer: task.owner ?? undefined } : {}), ...this.weights(task.class, task) });
          const candidate = reviewer ? a.reviewer : a.owner;
          this.passedOver(task, a);
          this.d.notify(`${message} ${reviewer ? "Reviewer" : "Owner"} reassignment suggestion: ${candidate ?? "no eligible peer"}.`);
          if (!reviewer && candidate && config.auto_reassign && ownerPinnedUntil(task, config.person_owner_min) <= now && this.sweepAvailable(candidate)) {
            try {
              if (detached && !sweepRowCurrent(swept, this.d.board.get(task.id))) continue;
              // refusal:by-design world-action: the owner reattached or a hub hold began during the sweep
              await this.assignOwner(detached ? swept : this.d.board.get(task.id)!, HUB, { candidates: [candidate], exclude: [responsible], event: "reassigned", reason: "idle", note: `idle sweep: ${finding.kind}; from ${responsible}`, ...(detached ? { withdrawPreviousOffer: true, expectedFlowRevision: swept.history.length, current: () => { if (this.ownerOffline.get(responsible) !== offline || bus.stateOf(responsible) !== "offline" || bus.isPaused(responsible) || this.d.sweepHeld?.() || bus.isRecoveryHeld || bus.storageError) throw new PreEffectToolRefusal("offline sweep reassignment is no longer admitted"); } } : {}) });
            } catch (e) {
              // A saved move whose delivery failed: the console notice was printed where the error was thrown, and
              // the sweep goes on (#297).
              if (!(e instanceof AssignmentUndeliveredError) && !(detached && e instanceof PreEffectToolRefusal)) throw e;
            }
          }
        }
      }
    } finally { this.sweeping = false; }
    return recorded;
  }

  /**
   * #1454: record a bounded wait on an in_progress task, so the idle-owner ladder is suspended until `until` and restarts from it.
   * Owner, its planner or the person only. The reason is public text: one the privacy screen would withhold is refused on an
   * ordinary task (the wait is shown in every board view), and kept withheld on a PII task. Every refusal is pre-effect and
   * names its cause and the next step. Done, decline, return and reassignment end a wait by moving the task (`taskWait`).
   */
  async wait(by: PeerId, input: { id: unknown; until: unknown; reason: unknown }): Promise<Task> {
    requireLocalTaskPeer(by);
    const refuse = (text: string): never => { throw new PreEffectToolRefusal(text); };
    if (!this.sweepConfig.enabled) refuse("a wait suspends the idle sweep and task_sweep is off, so there is nothing to suspend; just keep working, or ask the person to turn on task_sweep.enabled");
    const now = this.d.now?.() ?? Date.now();
    const until = typeof input.until === "number" ? input.until
      : typeof input.until === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(input.until.trim()) ? Date.parse(input.until.trim()) : NaN;
    if (!Number.isSafeInteger(until)) refuse("until must be an absolute time with a zone, for example 2026-11-18T09:00:00+09:00 (or milliseconds since the epoch); resend with that");
    if (until <= now) refuse(`until ${new Date(until).toISOString()} is not in the future (now ${new Date(now).toISOString()}); name a later time, or drop the wait and keep working`);
    if (until > now + TASK_WAIT_MAX_MS) refuse(`until ${new Date(until).toISOString()} is more than 14 days ahead (latest ${new Date(now + TASK_WAIT_MAX_MS).toISOString()}); name an earlier time and record the wait again when it passes`);
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!reason) refuse("reason must be a short public sentence naming what the task waits for; resend with it");
    if ([...reason].length > TASK_WAIT_REASON_MAX || /[\u0000-\u001f\u007f]/.test(reason)) refuse(`reason must be one line of at most ${TASK_WAIT_REASON_MAX} characters; shorten it and resend`);
    const validate = (): Task => {
      const task = this.need(input.id, false, true);
      if (task.state !== "in_progress") refuse(`task #${task.id} is ${task.state}: a wait applies only to in_progress work; ${task.state === "proposed" ? "accept the task first with hub_task_accept" : "it needs no wait"}`);
      if (by !== USER && task.owner !== by && !(this.d.roles?.[by]?.includes("planner") && this.taskPlanner(task).includes(by)))
        refuse(`task #${task.id}: only its owner (${task.owner ?? "none"}), its planner or the console user can record a wait; ask the owner, or hub_send the planner`);
      if (by !== USER && this.d.privateTurn?.(by) && !this.isPii(task)) refuse("a wait on ordinary work is unavailable during a private turn; record it from a public turn");
      return task;
    };
    const before = validate(), revision = before.history.length;
    const pii = this.isPii(before);
    const withheld = looksSecret(reason) || this.aboutPrivatePath("", reason, before) || await this.withholds("note", reason, before);
    if (withheld && !pii) refuse("the reason would be withheld by the privacy screen and a wait is shown in every board view; restate it without names, paths or personal details");
    const task = validate();
    if (task.history.length !== revision) refuse(`task #${task.id}: it changed while the reason was screened; read it with hub_task_show and record the wait again`);
    const next = this.d.board.update(task.id, by, "wait recorded", {}, reason, { wait: { until, owner: task.owner! }, ...(pii || withheld ? { withheld: true as const } : {}) }, revision);
    this.watchCi(next);
    this.d.notify(`task ${this.publicTitle(next)}: wait recorded by ${by} until ${new Date(until).toISOString()}`);
    return next;
  }

  /** A validated snapshot takes effect on the next sweep, never halfway through one. */
  configureSweep(config: TaskSweepConfig): void {
    this.sweepConfig = taskSweepConfig(config);
    if (this.sweepConfig.no_writes_turns === 0) {
      this.noWriteTurns.retain([]);
      for (const stall of this.d.board.stalls()) if (stall.cause.kind === "no-writes") this.d.board.clearStall(stall.task);
    }
  }

  /** Host-only acceptance binding, shared by owner-turn evidence and bounded native continuations. */
  ownerAcceptance(task: Task, first = false): { index: number; at: number } | undefined {
    if (!task.owner) return undefined;
    const boundary = task.history.findLastIndex(entry => OWNERSHIP_EVENTS.has(entry.event) || entry.owner !== undefined && entry.owner !== task.owner);
    const accepted = (entry: Task["history"][number], index: number) => index > boundary && entry.event === "accepted" && (entry.by === task.owner || entry.by === USER);
    const index = first ? task.history.findIndex(accepted) : task.history.findLastIndex(accepted);
    return index > boundary && index >= 0 ? { index, at: task.history[index]!.at } : undefined;
  }

  /** Captured at native turn start, not supplied by a model. */
  ownerTurnTasks(peer: PeerId): { id: number; acceptance: number }[] {
    requireLocalTaskPeer(peer);
    return this.d.board.list("in_progress").flatMap(task => {
      const accepted = task.owner === peer && ["implement", "bulk_edit"].includes(task.class) ? this.ownerAcceptance(task) : undefined;
      return accepted ? [{ id: task.id, acceptance: accepted.index }] : [];
    });
  }

  /** Host-only audit: no tool accepts this record and no task state or notification changes. */
  recordInvocation(id: number, row: InvocationRow): void {
    const task = this.d.board.get(id);
    if (!task) throw new Error("invocation audit task is unavailable");
    if (row.task !== id) throw new Error("invocation audit task mismatch");
    if (row.outcome === "queued" && (this.isPii(task) || this.d.privateTurn?.(row.caller) || isClosedTaskState(task.state) || task.state === "backlog" || task.owner !== row.caller && task.reviewer !== row.caller)) throw new Error("invocation audit task scope changed");
    if (task.history.some(entry => entry.invocation?.id === row.id && entry.invocation.outcome === row.outcome)) return;
    const { id: invocationId, caller, target, capability, digest, class: sideEffect, approval, argsSha256, outcome } = row;
    this.d.board.update(id, HUB, "invocation", {}, undefined, { invocation: { id: invocationId, caller, target, capability, digest, class: sideEffect, approval, argsSha256, outcome } });
  }

  recordOwnerTurn(peer: PeerId, bindings: readonly { id: number; acceptance: number }[], changed: boolean | undefined, effect: boolean): void {
    requireLocalTaskPeer(peer);
    this.noWriteTurns.retain(this.d.board.list("in_progress").filter(task => ["implement", "bulk_edit"].includes(task.class)).map(task => task.id));
    const current = new Map(this.ownerTurnTasks(peer).map(binding => [binding.id, binding.acceptance]));
    for (const binding of bindings) {
      if (current.get(binding.id) !== binding.acceptance) continue;
      const task = this.d.board.get(binding.id)!;
      const limit = this.sweepConfig.no_writes_turns ?? 2;
      if (changed !== false || effect || limit === 0) {
        if (this.d.board.stalls().some(stall => stall.task === task.id && stall.cause.kind === "no-writes")) this.d.board.clearStall(task.id);
      }
      const count = this.noWriteTurns.observe({ task: task.id, generation: `${task.created}:${peer}:${binding.acceptance}`, limit, changed, effect });
      if (count === undefined) continue;
      this.reportStall(task, { kind: "no-writes", code: "no-writes", peer, turns: count, acceptance: binding.acceptance }, Date.now(),
        `Task ${this.publicTitle(task)} stalled: ${count} consecutive owner turns with no writes or task tool effects recorded.`);
    }
  }

  private captureOwnerAcceptance(task: Task): void {
    try { this.d.ownerAccepted?.(task); } catch { /* advisory capture cannot fail a saved acceptance */ }
  }

  /** Host evidence spans the first acceptance after the latest ownership change, including plan revisions. */
  ownerWriteAcceptance(task: Task): { index: number; at: number } | undefined { return this.ownerAcceptance(task, true); }

  private noWritesRecorded(task: Task): boolean {
    if (!["implement", "bulk_edit"].includes(task.class) || task.refs.branch || this.reviewHead(task) || task.sdlc?.pr) return false;
    const accepted = this.ownerWriteAcceptance(task);
    if (!accepted) return false;
    try { return this.d.ownerWrites?.(task, accepted.at) === false; } catch { return false; }
  }

  private sweepAvailable(peer: PeerId): boolean {
    const bus = this.d.bus;
    return bus.stateOf(peer) === "idle" && (this.d.idle?.(peer) ?? true) && !peerEntry(this.d.held?.(), peer) && !bus.queueSummary(peer).heldBy && !bus.queued(peer) && !bus.hasInFlight(peer);
  }

  private sweepNotice(task: Task, peer: PeerId, body: string, taskRecipient: "owner" | "reviewer" | "planner"): void {
    if (peer === USER) this.d.notify(body);
    else this.d.bus.publish(newEnvelope(HUB, body, { to: [peer], kind: "task", refs: { task: String(task.id), taskRecipient } }));
  }

  configureExecutionBudget = (config: ExecutionBudgetConfig, meta: { reason?: string; by?: string } = {}): ExecutionBudgetStatus | undefined => {
    if (!this.d.executionBudget) return undefined;
    if (config.kind === "task" && (!config.taskId || !this.d.board.get(config.taskId))) throw new Error(`task #${config.taskId ?? "?"} does not exist`);
    return this.d.executionBudget.configure(config, meta);
  };
  disableExecutionBudget = (id: string): boolean => this.d.executionBudget?.disable(id) ?? false;
  executionBudgetStatus = (id?: string): ExecutionBudgetStatus | ExecutionBudgetStatus[] | undefined => this.d.executionBudget?.status(id);
  /** Charge only budgets matching the task actually delivered to this peer, plus active run budgets. */
  admitExecution = (taskId: number | undefined, peer: PeerId, unit: ExecutionUnit, amount = 1): ExecutionBudgetDecision[] => this.d.executionBudget?.admitTask(taskId, peer, unit, amount) ?? [];
  /** A digest may include several tasks. Charge each matching task budget and each run budget once, atomically. */
  admitExecutionEnvelopes = (envs: Envelope[], peer: PeerId, unit: ExecutionUnit, amount = 1): ExecutionBudgetDecision[] =>
    this.d.executionBudget?.admitTasks(this.budgetTaskIds(envs), peer, unit, amount) ?? [];

  /** Whether an execution budget meters this peer's work on these envelopes; admits nothing. */
  budgetApplies = (envs: Envelope[], peer: PeerId): boolean => this.d.executionBudget?.applies(this.budgetTaskIds(envs), peer) ?? false;

  private budgetTaskIds(envs: Envelope[]): number[] {
    return [...new Set(envs.flatMap((e) => {
      const value = e.refs?.task;
      const id = typeof value === "string" ? Number(value) : NaN;
      return Number.isSafeInteger(id) && id > 0 ? [id] : [];
    }))];
  }

  /** What peers other than the owner, the console stream and the log may see of a task. */
  publicTitle = (task: Task) => (this.isPii(task) ? `#${task.id} [pii]` : `#${task.id} ${task.title}`);

  private reviewFindingSets(task: Task): ReviewFindingSet[] { return task.history.flatMap(entry => entry.reviewFindings ? [entry.reviewFindings] : []); }

  private findingHead(task: Task, reviewedHead?: string): string | undefined {
    return resolveFindingHead(task.sdlc, reviewedHead ? { head: reviewedHead } : undefined, task.refs.commit);
  }

  private checkoutEvidence(...args: Parameters<AuditDomain["checkoutEvidence"]>): ReturnType<AuditDomain["checkoutEvidence"]> { return this.audit.checkoutEvidence(...args); }

  private findingTextAllowed(task: Task, items: readonly ReviewFinding[]): boolean {
    return this.candidateTextAllowed(JSON.stringify(items), task)
      && items.every(item => (!item.path || !matchesPolicy(this.d.cwd, item.path, this.d.piiPaths ?? [], true))
        && (!item.anchor || !this.reviewPathPrivate(item.anchor.path)));
  }

  /** Host-authored proposals contain only cleared IDs, integer task references and fixed instruction targets. */
  /**
   * #736: how many separate pieces of work the tasks are. Tasks that share a PR, a branch in one repository, or a
   * supersession (a cancelled task names its replacement) are one piece of work, as an approve-as-step follow-up is: a
   * finding carried between them is the same finding, not a recurrence.
   */
  private workUnits(rows: readonly Task[]): number {
    const parent = new Map<number, number>();
    const find = (id: number): number => { let at = id; while (parent.has(at)) at = parent.get(at)!; return at; };
    const join = (a: number, b: number) => { const x = find(a), y = find(b); if (x !== y) parent.set(x, y); };
    const first = new Map<string, number>(), ids = new Set(rows.map(row => row.id));
    for (const row of rows) {
      // Repository identity comes from the board's own resolver, so aliases match and an outside path never falls back to this project.
      const prRepo = row.sdlc?.pr ? this.repositories.scope(row.sdlc.repo ? { repo: row.sdlc.repo, paths: row.refs.paths } : row.refs).key : "";
      const branchRepo = row.refs.branch ? this.repositories.scope(row.refs).key : "";
      for (const key of [prRepo ? `pr ${prRepo}#${row.sdlc!.pr}` : "", branchRepo ? `branch ${branchRepo} ${row.refs.branch}` : ""]) {
        if (!key) continue;
        const seen = first.get(key);
        if (seen === undefined) first.set(key, row.id); else join(row.id, seen);
      }
      // superseded_by is free text ("task #73", "#73" or "73"); the first task number in it names the replacement.
      const next = Number(/#?(\d+)/.exec(row.cancelled?.supersededBy ?? "")?.[1]);
      if (ids.has(next)) join(row.id, next);
    }
    return new Set(rows.map(row => find(row.id))).size;
  }
  /**
   * #514b: the person's view of the recurring-criterion candidates (`ahub learn list`). The person only: a conductor or an agent gets a refusal, never a list. A card that does not parse as the
   * hub's own is not listed. Ids, counts and the key parts only: the card's text is never echoed, and a PII row is never reached because the cards are already screened when filed.
   */
  learnCandidates(by: PeerId, opts: { all?: boolean } = {}): Record<string, unknown>[] {
    if (by !== USER) throw new PreEffectToolRefusal("ahub learn is a person's command");
    const rows: Record<string, unknown>[] = [];
    for (const card of this.d.board.list()) {
      const parsed = parseCandidateCard(card);
      if ("refused" in parsed) continue;
      const open = card.state === "backlog" || card.state === "proposed";
      const closed = card.history.findLast(entry => entry.event === "cancelled");
      const verdict = learnVerdict(card) ?? (closed ? "closed" : undefined);
      if (!open && !opts.all) continue;
      if (!open && !closed) continue;
      rows.push({ id: card.id, state: card.state, ...parsed, status: open ? "open" : verdict, tasks: this.learnEvidence(parsed).tasks, line: overridesDiff({ ...parsed, tasks: this.learnEvidence(parsed).tasks }).profile_overrides.review_checklist[0] });
    }
    return rows;
  }
  /** The board rows a learning count may read: a PII row and one whose text the screen refuses are evidence of nothing (#514a, #1642). */
  private learnRows(): Task[] {
    return this.d.board.list().filter(row => this.candidateTextAllowed(`${row.profile ?? ""} ${row.profileClass ?? ""} ${row.class}`, row));
  }
  /** The distinct tasks that name this criterion unmet on this profile and class in the window, from the board as it is now: the count the written line states is recomputed, never read from the card. */
  private learnEvidence(card: { profile: string; class: string; criterion: string }): { tasks: number[] } {
    const group = groupUnmetCriteria(this.learnRows(), { windowMs: LEARNING_DEFAULTS.windowMs, now: Date.now() }).find(g => g.profile === card.profile && g.class === card.class && g.criterion === card.criterion);
    return { tasks: group?.tasks ?? [] };
  }
  /** One card the person may act on: an addition candidate (#514a/b) or a removal candidate (#1642 T3). Only the key line of either is read. */
  private learnCard(id: unknown): { id: number; kind: "addition"; profile: string; class: string; criterion: string } | { id: number; kind: "removal"; profile: string; class: string; criterion: string; windowStart: number } {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new PreEffectToolRefusal("id must be a positive task number");
    const task = this.d.board.get(id);
    if (!task) throw new PreEffectToolRefusal(`no task #${id}`);
    const addition = parseCandidateCard(task), removal = parseRemovalCard(task);
    if ("refused" in addition && "refused" in removal) throw new PreEffectToolRefusal(`task #${id}: ${addition.refused}; it is not a checklist removal card either (${removal.refused}). ahub learn list --all shows the cards this command acts on`);
    if (task.state !== "backlog" && task.state !== "proposed") throw new PreEffectToolRefusal(`task #${id} is already ${task.state === "cancelled" ? "closed" : task.state}`);
    return "refused" in addition ? { id, kind: "removal", ...removal as { profile: string; class: string; criterion: string; windowStart: number } } : { id, kind: "addition", ...addition };
  }
  /**
   * #514b: what `ahub learn accept` would write for card `id`, or why not. Person only. It reads ONLY the card's key line, requires the card to be open, and builds the
   * line from the board's own evidence with `overridesDiff`: nothing of the card's text is parsed as a value. The daemon adds the line to the stored checklist and writes it through the settings path.
   * #1642 T3: a removal card answers with the criterion's checklist-line prefix instead of a line to add; `marker` in the reply tells the two apart.
   */
  learnAcceptPlan(by: PeerId, id: unknown): { id: number; profile: string; class: string; criterion: string; line: string; tasks: number }
    | { id: number; profile: string; class: string; criterion: string; windowStart: number; marker: string } {
    if (by !== USER) throw new PreEffectToolRefusal("ahub learn accept is a person's command");
    const card = this.learnCard(id);
    if (card.kind === "removal") return { id: card.id, profile: card.profile, class: card.class, criterion: card.criterion, windowStart: card.windowStart, marker: checklistLineMarker(card.criterion) };
    const evidence = this.learnEvidence(card);
    if (!evidence.tasks.length) throw new PreEffectToolRefusal(`no task in the window still names ${card.criterion} unmet on ${card.profile}/${card.class}: nothing to accept; reject the card to close it`);
    const line = overridesDiff({ ...card, tasks: evidence.tasks }).profile_overrides.review_checklist[0]!;
    return { id: card.id, profile: card.profile, class: card.class, criterion: card.criterion, line, tasks: evidence.tasks.length };
  }
  /**
   * #1642 T1: the unmet rate over the 30 days before an acceptance, read from the board as it is now (tasks naming the criterion unmet / tasks reviewed for that profile
   * and class). Person only; it writes nothing and the daemon records the answer on the closed card.
   */
  learnBeforeRate(by: PeerId, id: unknown): Rate {
    if (by !== USER) throw new PreEffectToolRefusal("ahub learn accept is a person's command");
    const card = this.learnCard(id);
    const now = Date.now();
    return rateIn(this.learnRows(), card, now - FOLLOWUP_DEFAULTS.windowMs, now);
  }
  /**
   * #514b: whether `ahub learn accept` already decided this card. Person only. A card the person accepted answers `"accepted"`, so a repeat accept is a no-write success (the plan's idempotency);
   * a rejected card, a card closed some other way and an open one answer undefined and take the normal path, which refuses the closed ones.
   */
  learnAccepted(by: PeerId, id: unknown): { id: number; profile: string; class: string; criterion: string } | undefined {
    if (by !== USER) throw new PreEffectToolRefusal("ahub learn accept is a person's command");
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
    const task = this.d.board.get(id);
    if (!task || learnVerdict(task) !== "accepted") return undefined;
    const addition = parseCandidateCard(task);
    if (!("refused" in addition)) return { id, profile: addition.profile, class: addition.class, criterion: addition.criterion };
    const removal = parseRemovalCard(task);
    return "refused" in removal ? undefined : { id, profile: removal.profile, class: removal.class, criterion: removal.criterion };
  }
  /**
   * #514b: closes a candidate card after the person's verdict, through `cancel` (never a direct board write): the row stays, the verdict is in its history, and because the dedupe key is the card's
   * detail the same criterion is never filed again. `accepted` is recorded only after the write succeeded (the daemon calls this last); a repeat of either verdict is refused by `learnCard`.
   * #1642 T1: an addition's acceptance carries its before rate in a fixed suffix of the same note; a removal's does not need one, because the line it removed stops being followed.
   */
  async learnClose(by: PeerId, id: unknown, verdict: "accepted" | "rejected", record?: Rate): Promise<Task> {
    if (by !== USER) throw new PreEffectToolRefusal("ahub learn is a person's command");
    const card = this.learnCard(id);
    const reason = verdict === "rejected"
      ? `${LEARN_REJECTED} by the person${card.kind === "removal" ? ": the follow-up window starts again" : ""}`
      : card.kind === "addition"
        ? `${LEARN_ACCEPTED} by the person: its review checklist line was written to config.local.json${record ? acceptanceSuffix(record) : ""}`
        : `${LEARN_ACCEPTED} by the person: its review checklist line was removed from config.local.json`;
    return this.cancel(card.id, USER, { reason });
  }
  /**
   * #1642 T2: the accepted lines this checklist still carries, each with what its criterion did since. A line the person removed, or edited beyond the generated prefix,
   * is not followed; every checklist line no accepted card accounts for is counted as untracked (a hand-written line is never followed). Person only, and counts only:
   * the lines themselves are the caller's own checklist text and are never echoed by the hub.
   */
  learnFollowed(by: PeerId, current: readonly string[], now = Date.now()): { checklist: { lines: number; max: number; characters: number }; followed: (OutcomeView & { removal?: { id: number; state: string } })[]; untracked: number } {
    if (by !== USER) throw new PreEffectToolRefusal("ahub learn is a person's command");
    return this.followedLines(current, now);
  }
  /** The outcome rows `learnFollowed` returns, without the person gate, so the hub's own removal proposal can read them after a review. */
  private followedLines(current: readonly string[], now: number): { checklist: { lines: number; max: number; characters: number }; followed: (OutcomeView & { removal?: { id: number; state: string } })[]; untracked: number } {
    const rows = this.learnRows(), cards = this.d.board.list();
    const accepted = cards.flatMap(card => { const parsed = parseCandidateCard(card); return "refused" in parsed || learnVerdict(card) !== "accepted" ? [] : [{ card, parsed }]; });
    const removals = cards.flatMap(card => { const parsed = parseRemovalCard(card); return "refused" in parsed ? [] : [{ card, parsed }]; });
    const closedAt = (card: Task): number | undefined => card.history.findLast(entry => entry.event === "cancelled" && entry.by === USER)?.at;
    const followed: (OutcomeView & { removal?: { id: number; state: string } })[] = [];
    for (const { card, parsed } of accepted) {
      const marker = checklistLineMarker(parsed.criterion);
      if (!current.some(entry => entry.startsWith(marker))) continue;
      const closed = card.history.findLast(entry => entry.event === "cancelled" && entry.by === USER);
      const acceptedAt = closed?.at ?? card.updated;
      const resets = removals.filter(item => item.parsed.profile === parsed.profile && item.parsed.class === parsed.class && item.parsed.criterion === parsed.criterion && learnVerdict(item.card) === "rejected")
        .flatMap(item => { const at = closedAt(item.card); return at === undefined ? [] : [at]; });
      const windowStart = Math.max(acceptedAt, ...resets);
      const before = readAcceptance(closed?.note) ?? rateIn(rows, parsed, acceptedAt - FOLLOWUP_DEFAULTS.windowMs, acceptedAt);
      const view = outcomeOf({ ...parsed, card: card.id, acceptedAt, before }, rows, { now, windowStart });
      const open = removals.find(item => item.parsed.profile === parsed.profile && item.parsed.class === parsed.class && item.parsed.criterion === parsed.criterion
        && item.parsed.windowStart === windowStart && (item.card.state === "backlog" || item.card.state === "proposed"));
      followed.push({ ...view, ...(open ? { removal: { id: open.card.id, state: open.card.state } } : {}) });
    }
    const tracked = accepted.map(({ parsed }) => checklistLineMarker(parsed.criterion));
    return {
      checklist: { lines: current.length, max: CHECKLIST_MAX_LINES, characters: current.reduce((sum, entry) => sum + entry.length, 0) },
      followed,
      untracked: current.filter(entry => !tracked.some(marker => entry.startsWith(marker))).length,
    };
  }
  /**
   * #1642 T3: one backlog card per followed line that has enough reviews in the window and did not get rarer. It files, it never removes: accepting the card is the
   * person's own command through the settings writer. The dedupe key carries the follow-up window, so a rejected card starts a new window and can be filed again later.
   */
  private proposeRemovalCandidates(by: PeerId, withheld: boolean): void {
    if (withheld || this.d.privateTurn?.(by)) return;
    const current = this.d.profileData?.review_checklist ?? [];
    if (!current.length) return;
    const rows = this.d.board.list();
    const keys = new Set(rows.filter(row => row.class === "plan" && row.history[0]?.by === HUB)
      .flatMap(row => row.detail?.split("\n").filter(entry => entry.startsWith("Checklist removal key: ")) ?? []));
    const created: number[] = [];
    for (const view of this.followedLines(current, Date.now()).followed) {
      if (view.removal || !removalDue(view)) continue;
      const key = removalKey(view);
      if (keys.has(key)) continue;
      const card = removalCard(view, Math.round(FOLLOWUP_DEFAULTS.windowMs / 86_400_000));
      const draft = { title: card.title, detail: card.detail, refs: { paths: ["docs/profiles.md"] } };
      const signals = this.signalsFor(draft);
      if (this.isPii({ signals }) || !this.candidateTextAllowed(`${card.title}\n${card.detail}`)) continue;
      const proposal = this.d.board.propose(HUB, { ...draft, class: "plan", backlog: true, signals });
      this.incomingBacklog.add(proposal.id); keys.add(key); created.push(proposal.id);
    }
    for (const id of created) this.releaseNotice(`task #${id}: checklist removal candidate proposed in the backlog`);
  }
  /**
   * #514a: the same recurrence path for recurring UNMET CRITERIA. A criterion id that reviews keep naming unmet on the same profile and class, on at least
   * `threshold` tasks that are at least two separate pieces of work (`workUnits`), files one backlog card for a person to review, with the `profile_overrides`
   * fragment as text. Nothing is applied. A PII task and a withheld or private-turn review are never evidence and never named; the card carries ids and counts only.
   */
  private proposeCriterionCandidates(task: Task, by: PeerId, withheld: boolean): void {
    if (withheld || this.isPii(task) || this.d.privateTurn?.(by) || !task.history.at(-1)?.unmetCriteria?.length) return;
    const rows = this.d.board.list();
    const keys = new Set(rows.filter(row => row.class === "plan" && row.history[0]?.by === HUB)
      .flatMap(row => row.detail?.split("\n").filter(line => line.startsWith("Criterion candidate key: ")) ?? []));
    // Only the rows that may count: candidateTextAllowed refuses a PII row and one whose text the screen refuses, so those are evidence of nothing.
    const eligible = rows.filter(row => this.candidateTextAllowed(`${row.profile ?? ""} ${row.profileClass ?? ""} ${row.class}`, row));
    const named = new Set(task.history.at(-1)!.unmetCriteria);
    const created: number[] = [];
    // No await separates the durable dedupe read from creation; concurrent verdicts see the first card.
    const groups = groupUnmetCriteria(eligible, { windowMs: LEARNING_DEFAULTS.windowMs, now: Date.now() });
    const unitsOf = (group: CriterionGroup) => this.workUnits(eligible.filter(row => group.tasks.includes(row.id)));
    // #1642 T3: at the cap, a candidate card names the followed line that is doing least, so the person sees what one more line would cost.
    const current = this.d.profileData?.review_checklist ?? [];
    const weakestLine = current.length >= CHECKLIST_MAX_LINES ? weakest(this.followedLines(current, Date.now()).followed) : undefined;
    const hint = weakestLine ? `The checklist is at its cap of ${CHECKLIST_MAX_LINES} lines; adding this one means removing one. The weakest followed line is criterion ${weakestLine.criterion} (${weakestLine.status}, ${weakestLine.since.unmet}/${weakestLine.since.reviewed} tasks naming it unmet since acceptance).` : "";
    for (const group of selectGroups(groups, { named, threshold: LEARNING_DEFAULTS.threshold, max: LEARNING_DEFAULTS.maxGroups, has: g => keys.has(criterionKey(g)), units: unitsOf })) {
      const card = candidateCard(group, Math.round(LEARNING_DEFAULTS.windowMs / 86_400_000), unitsOf(group));
      const draft = { title: card.title, detail: hint ? `${card.detail}\n${hint}` : card.detail, refs: { paths: ["docs/profiles.md"] } };
      const signals = this.signalsFor(draft);
      if (this.isPii({ signals }) || !this.candidateTextAllowed(`${card.title}\n${draft.detail}`)) continue;
      const proposal = this.d.board.propose(HUB, { ...draft, class: "plan", backlog: true, signals });
      this.incomingBacklog.add(proposal.id); keys.add(criterionKey(group)); created.push(proposal.id);
    }
    for (const id of created) this.releaseNotice(`task #${id}: recurring unmet criterion candidate proposed in the backlog`);
  }
  private proposeRecurringFindings(task: Task, by: PeerId, items: readonly ReviewFinding[], withheld: boolean): void {
    if (withheld || this.isPii(task) || this.d.privateTurn?.(by) || !items.length || !this.findingTextAllowed(task, items)) return;
    const rows = this.d.board.list();
    const keys = new Set(rows.filter(row => row.class === "plan" && row.history[0]?.by === HUB)
      .flatMap(row => row.detail?.split("\n").filter(line => line.startsWith("Review finding key: ")) ?? []));
    const created: number[] = [];
    // No await separates the durable dedupe read from creation; concurrent verdicts see the first proposal.
    // #1436: a positional id (N1, F5, nit-1) is review-local, so it never counts toward a cross-task recurrence; a semantic id does.
    for (const item of items.filter(item => item.disposition !== "false_positive" && !positionalFindingId(item.id))) {
      const same = (finding: ReviewFinding) => finding.id === item.id && finding.pass === item.pass;
      const holders = rows.filter(row => {
        if (this.isPii(row)) return false;
        const last = row.history.findLast(entry => entry.reviewFindings?.items.some(value => value.id === item.id));
        const finding = last?.reviewFindings?.items.find(value => value.id === item.id);
        // #328: a follow-up that only records an earlier task's finding as fixed never had it; it counts once seen open.
        // By id alone: a reclassified finding keeps its id (task note); a withheld review is never evidence.
        const occurred = row.history.some(entry => !entry.withheld && entry.reviewFindings?.items.some(value => value.id === item.id && (value.disposition === "open" || value.disposition === "accepted")));
        return !last?.withheld && finding && same(finding) && occurred && finding.disposition !== "false_positive" && this.findingTextAllowed(row, [finding]);
      });
      if (this.workUnits(holders) < 2) continue;
      const key = `Review finding key: ${item.pass}:${item.id}`;
      if (keys.has(key)) continue;
      const title = `Review policy amendment for recurring finding ${item.pass}:${item.id}`;
      const detail = `${key}\nFinding ${item.pass}:${item.id} recurred on tasks ${holders.slice(0, 8).map(row => `#${row.id}`).join(", ")}. Inspect their review histories and propose an AGENTS.md or relevant docs/agent-notes/ amendment. This backlog card is a proposal, not authorization to edit instruction files.`;
      const draft = { title, detail, refs: { paths: ["AGENTS.md", "docs/agent-notes/"] } };
      const signals = this.signalsFor(draft);
      if (this.isPii({ signals }) || !this.candidateTextAllowed(`${title}\n${detail}`)) continue;
      const proposal = this.d.board.propose(HUB, { ...draft, class: "plan", backlog: true, signals });
      this.incomingBacklog.add(proposal.id); keys.add(key); created.push(proposal.id);
    }
    for (const id of created) this.releaseNotice(`task #${id}: recurring review finding amendment proposed in the backlog`);
  }

  /**
   * #1403 A1, B4: on approval, one backlog card per open Important finding that did not block it. A `needs_validation` security finding gets one read-only `triage` card that names its blocker
   * (the missing fact); a `pre_existing` one gets one `plan` card. Marker-deduplicated like the recurring-finding cards and held to the same privacy gates. The card carries the task id, the
   * finding id and pass, and for a hypothesis its blocker: never the boundary fields or the path, which stay on the task's own review history (the repository is public, and the hub opens no issue).
   */
  private proposeFindingFollowUps(task: Task, by: PeerId, withheld: boolean): void {
    if (withheld || this.isPii(task) || this.d.privateTurn?.(by)) return;
    const { validation, preExisting } = findingFollowUps(this.reviewFindingSets(task));
    if (!validation.length && !preExisting.length) return;
    const visible = (item: ReviewFinding) => !task.history.some(entry => entry.withheld && entry.reviewFindings?.items.some(value => value.id === item.id)) && this.findingTextAllowed(task, [item]);
    const keys = new Set(this.d.board.list().filter(row => (row.class === "plan" || row.class === "triage") && row.history[0]?.by === HUB)
      .flatMap(row => row.detail?.split("\n").filter(line => line.startsWith("Finding follow-up key: ")) ?? []));
    const created: number[] = [];
    // No await separates the durable dedupe read from creation; a repeated approval sees the first card.
    for (const [kind, items] of [["validation", validation], ["pre-existing", preExisting]] as const) for (const item of items.filter(visible)) {
      const key = `Finding follow-up key: ${task.id}:${item.pass}:${item.id}:${kind}`;
      if (keys.has(key)) continue;
      const ref = `${item.pass}:${item.id}`;
      const title = kind === "validation" ? `Validate security finding ${ref} from task #${task.id}: read-only triage` : `Pre-existing finding ${ref} from task #${task.id}: plan a fix`;
      const detail = kind === "validation"
        ? `${key}\nTask #${task.id} was approved with the important security finding ${ref} still a hypothesis. Blocker, the fact that settles it: ${item.blocker ?? "not recorded"}\nRead-only triage: settle that fact from source or a sandboxed check and report whether the finding is confirmed or false. Do not edit files, branches or the board, and open no issue: the person decides where a security finding is published. Details are in ahub task show ${task.id}.`
        : `${key}\nTask #${task.id} was approved with the important finding ${ref} marked pre_existing: that change did not introduce it, so it did not block the approval. Backlog card for the planner: decide whether and how to plan a fix. Details are in ahub task show ${task.id}.`;
      const draft = { title, detail, refs: {} };
      const signals = this.signalsFor(draft);
      if (this.isPii({ signals }) || !this.candidateTextAllowed(`${title}\n${detail}`)) continue;
      const proposal = this.d.board.propose(HUB, { ...draft, class: kind === "validation" ? "triage" : "plan", backlog: true, signals });
      this.incomingBacklog.add(proposal.id); keys.add(key); created.push(proposal.id);
    }
    for (const id of created) this.releaseNotice(`task #${id}: finding follow-up proposed in the backlog`);
  }

  /**
   * #2466 T5: one backlog card per upstream CLI that has drift, found again by its key lines so a repeat sweep or a restart never files a second. A newer version supersedes a card nobody has started
   * (the board has no text edit, so the old card is withdrawn and the new one names the new versions); a started card is left alone and blocks a second one. A version that became verified, or a CLI
   * that is no longer installed, withdraws only an untouched card. Nothing is filed without a rostered planner, and the card never starts, assigns, accepts or trusts anything.
   */
  async syncAgentDriftCards(drift: readonly DriftedAgent[], plannerReady: boolean, unsettled: ReadonlySet<string> = new Set(), ownership: AgentOwnership = "owner"): Promise<{ filed: number[]; withdrawn: number[]; failure?: unknown }> {
    const filed: number[] = [], withdrawn: number[] = [];
    // The first withdrawal that failed, for the caller to log as a closed cause. The other cards are still tried; the next sweep tries this one again.
    let failure: unknown;
    // The same host holds every other hub board write respects: recovery, shutdown, a storage fault and the sweep hold.
    const held = () => !!this.d.sweepHeld?.() || !!this.d.cancellationHeld?.() || this.d.bus.isRecoveryHeld || !!this.d.bus.storageError;
    if (held()) return { filed, withdrawn };
    // #2633: outside the agent-hub source project no card is filed and every untouched one goes; when ownership cannot be read nothing is filed or withdrawn.
    if (ownership === "unknown") return { filed, withdrawn };
    if (ownership === "other") return withdrawUntouchedDriftCards({ held, list: () => this.d.board.list(), cancel: (id, reason) => this.cancel(id, HUB, { reason }) }, isClosedTaskState);
    const wanted = new Map(driftCards(drift).map(card => [card.cli, card]));
    // Read afresh: a cancel below awaits the privacy screen, and a planner may start or reserve another CLI's card meanwhile (#2466).
    const readCards = () => this.d.board.list().flatMap(row => { const card = driftCardOf(row); return card ? [{ row, card }] : []; });
    // A started card is the person's or a planner's and blocks a second one (#2466): when any open card of the CLI is started, every untouched card beside it is withdrawn,
    // read again just before each cancel, so the one-card rule also repairs a pair an earlier sweep left. Returns whether a started card exists.
    const settleStarted = async (cli: string): Promise<boolean> => {
      const cards = readCards().filter(entry => entry.card.cli === cli && !isClosedTaskState(entry.row.state));
      const started = cards.find(entry => !driftCardUntouched(entry.row));
      if (!started) return false;
      for (const entry of cards) {
        if (entry === started || !driftCardUntouched(entry.row) || held()) continue;
        try {
          await this.cancel(entry.row.id, HUB, { reason: "A card for this CLI was started, so that one stays and this one is withdrawn.", supersededBy: `task #${started.row.id}` });
          withdrawn.push(entry.row.id);
          const at = filed.indexOf(entry.row.id); if (at >= 0) filed.splice(at, 1);
        } catch (error) { failure ??= error; }
      }
      return true;
    };
    for (const cli of new Set([...wanted.keys(), ...readCards().map(entry => entry.card.cli)])) {
      // A version that could not be read says nothing: the card stays as it is until a sweep can judge it.
      if (unsettled.has(cli)) continue;
      if (held()) break;
      if (await settleStarted(cli)) continue;
      const mine = readCards();
      const want = wanted.get(cli), ofCli = mine.filter(entry => entry.card.cli === cli).sort((a, b) => a.row.id - b.row.id);
      const open = ofCli.filter(entry => !isClosedTaskState(entry.row.state));
      let replacement = open.find(entry => want && entry.card.versions === want.versions)?.row.id;
      // The same versions already had a card that was started, finished or cancelled by a person: it is not asked for again. A card the hub withdrew itself may come back.
      const answered = !!want && ofCli.some(entry => entry.card.versions === want.versions && isClosedTaskState(entry.row.state) && !(entry.row.state === "cancelled" && entry.row.history.findLast(item => item.event === "cancelled")?.by === HUB));
      if (want && plannerReady && replacement === undefined && !open.some(entry => !driftCardUntouched(entry.row))) {
        const draft = { title: want.title, detail: want.detail, refs: {} };
        const signals = this.signalsFor(draft);
        if (!answered && !held() && !this.isPii({ signals }) && this.candidateTextAllowed(`${draft.title}\n${draft.detail}`)) {
          // The key lines are the durable marker and live in the card itself, so one write is the card and its marker together.
          const proposal = this.d.board.propose(HUB, { ...draft, class: "plan", backlog: true, signals });
          this.incomingBacklog.add(proposal.id); filed.push(proposal.id); replacement = proposal.id;
        }
      }
      // Withdraw only what nobody touched: an old version once its replacement exists, a duplicate of the kept card, or a card whose CLI no longer drifts.
      for (const entry of open) {
        const keep = want && entry.card.versions === want.versions && entry.row.id === replacement;
        if (keep || !driftCardUntouched(entry.row) || (want && replacement === undefined && !answered) || held()) continue;
        try { await this.cancel(entry.row.id, HUB, { reason: want ? (replacement === undefined ? "These drift versions were already answered, so this card for other versions is stale." : "Superseded by a card for the newer drift versions.") : "The CLI is verified or no longer installed.", ...(want && replacement !== undefined ? { supersededBy: `task #${replacement}` } : {}) }); withdrawn.push(entry.row.id); }
        catch (error) {
          // A planner may have started the old card while the cancel awaited its screen: then it stays and the untouched card beside it goes, whichever sweep filed it.
          if (!(await settleStarted(cli))) failure ??= error;
        }
      }
    }
    for (const id of filed) this.releaseNotice(`task #${id}: agent CLI drift proposed in the backlog`);
    return { filed, withdrawn, ...(failure === undefined ? {} : { failure }) };
  }

  private publicClaimBindings(task: Task): ReturnType<typeof taskClaimIdentity>[] | undefined {
    const claims = task.plan?.claims;
    if (task.profile !== "research" || task.signals.includes("pii") || task.signals.includes("pii_path")
      || !Array.isArray(claims) || !claims.length || claims.length > 50 || claims.some(value => typeof value !== "string")) return undefined;
    try { return claims.map((_claim, index) => taskClaimIdentity(task, index + 1)); }
    catch { return undefined; } // Optional public metadata never exposes a partial or malformed binding.
  }

  /** One synchronous list response. Never retain verifier evidence for the next request or a verdict. */
  publicListView(): (task: Task) => Record<string, unknown> {
    let cards: RiskCard[] | undefined;
    const read = () => cards ??= this.d.board.riskCards();
    return task => this.publicView(task, false, read);
  }

  /** A task as a cloud peer may see it. */
  publicView(task: Task, fullHistory = false, readRiskCards?: () => RiskCard[]): Record<string, unknown> {
    const { title, detail, history, external, cancelled, codeSymbols, ...taskRest } = task;
    const plannerBinding = history.findLast(h => h.planner === task.planner && h.plannerReason !== undefined);
    const ownerBinding = history.findLast(h => h.owner === task.owner && ["assigned", "reassigned", "escalated", "backlog pulled"].includes(h.event));
    const reviewerBinding = history.findLast(h => ["assigned", "reassigned", "escalated", "done", "reviewer changed", "reviewer unavailable"].includes(h.event));
    const reviewComments = this.d.board.reviewCommentCounts(task.id, task.created);
    // #1645 T4: `hub_task_show` reads the tier the same way the review request does, derived at the head the tier itself names. Not for a private task: the
    // receipt stays redacted as it is today, so nothing about a PII card is added to a view.
    const view = this.isPii(task) ? undefined : this.riskViewFor(task, task.sdlc?.risk?.head, readRiskCards);
    const risk = view ? riskLine(view) : undefined;
    const rest = { ...taskRest, ...(risk ? { risk } : {}), ...(Object.values(reviewComments).some(Boolean) ? { reviewComments } : {}),
      ...(plannerBinding?.plannerReason && ["rotation", "named", "kept", "none"].includes(plannerBinding.plannerReason) ? { plannerReason: plannerBinding.plannerReason } : {}),
      ...(ownerBinding?.reason && TASK_MOVE_REASONS.includes(ownerBinding.reason) ? { ownerReason: ownerBinding.reason === "manual" && ownerBinding.event === "reassigned" && ownerBinding.by !== HUB ? "named" : ownerBinding.reason } : {}),
      ...(reviewerBinding?.reviewerReason && ["rotation", "implementer skip", "unavailable skip", "same-family fallback"].includes(reviewerBinding.reviewerReason) ? { reviewerReason: reviewerBinding.reviewerReason } : reviewerBinding?.event === "reviewer changed" && reviewerBinding.reason === "manual" ? { reviewerReason: "named" } : {}),
      ...(history.some((_, index) => this.departures.valid(task, index)) ? { planDepartureAccepted: true } : {}) };
    if (this.isPii(task)) return { ...rest, arevGate: PRIVATE_AREV_NOTE, actualDates: actualTaskDates(task), refs: {}, plan: {}, ...(task.sdlc ? { sdlc: { stage: stageDefinition(this.d.sdlc?.config() ?? sdlcConfig(undefined), task.sdlc.stage)?.base ?? "unknown" } } : {}), title: "[pii]", detail: "[pii]" };
    if (rest.sdlc?.redFirst && !this.publicMetadataText(JSON.stringify(rest.sdlc.redFirst))) {
      const { redFirst: _withheld, ...receipt } = rest.sdlc; rest.sdlc = receipt;
    }
    const claimBindings = this.publicClaimBindings(task);
    const currentSpecReport = this.currentSpecReport(task);
    const currentSpecEntry = currentSpecReport ? history.findLast(entry => entry.event === "done" || entry.event === "done (checking)") : undefined;
    const screenHistoryText = (text: string, field: string, withheld = false): string => !withheld && this.nameable(text) ? text : `[history ${field} withheld: ${this.whyWithheld(text)}; ahub task show ${task.id}]`;
    const publicHistory = (fullHistory ? history : history.slice(-5)).map(h => ({
      at: h.at, by: h.by, event: h.event,
      ...(h.instructed && h.instructedPeer && h.instructionReceipt ? { instructed: true, instructedPeer: h.instructedPeer, instructionReceipt: h.instructionReceipt } : {}),
      ...(h.note === undefined ? {} : { note: screenHistoryText(h.note, "note", h.withheld) }),
      ...(h.reviewFindings ? { reviewFindings: !h.withheld && this.findingTextAllowed(task, h.reviewFindings.items) ? h.reviewFindings
        : { ...(h.reviewFindings.head ? { head: h.reviewFindings.head } : {}), tally: findingTally(h.reviewFindings.items), withheld: true } } : {}),
      ...(h.cancellationRevision === undefined ? {} : { cancellationRevision: h.cancellationRevision }),
      ...(h.supersededBy === undefined ? {} : { supersededBy: screenHistoryText(h.supersededBy, "supersession", h.withheld) }),
      ...(h.invocation ? { invocation: h.invocation } : {}),
      ...(h.profile === undefined ? {} : { profile: screenHistoryText(h.profile, "profile") }),
      ...(h.owner === undefined ? {} : { owner: h.owner }),
      ...(h.planner === undefined ? {} : { planner: h.planner }),
      ...(h.plannerReason ? { plannerReason: h.plannerReason } : {}),
      ...(h.planAuthor === undefined ? {} : { planAuthor: h.planAuthor }),
      ...(h.selfReview ? { selfReview: true } : {}),
      ...(h.reviewerFamily ? { reviewerFamily: screenHistoryText(h.reviewerFamily, "reviewer family") } : {}),
      ...(h.reviewerReason ? { reviewerReason: h.reviewerReason } : {}),
      ...(h.reviewedHead ? { reviewedHead: h.reviewedHead } : {}),
      ...(h.arevCarried && h.arevCarried.ids.every(this.publicMetadataText) ? { arevCarried: { record: h.arevCarried.record, head: h.arevCarried.head, ids: [...h.arevCarried.ids] } } : {}),
      ...(h.checkout ? { checkout: h.checkout } : {}),
      ...(h.reviewScope === "code" ? { reviewScope: "code" as const } : {}),
      ...(h.evidenceOnly ? { evidenceOnly: true as const } : {}),
      ...(h.unmetCriteria?.length ? { unmetCriteria: h.unmetCriteria } : {}),
      ...(h.deliverables?.length ? { deliverables: publicDeliverables(h.deliverables, this.nameable) } : {}),
      ...(h.reviewBlocked ? { reviewBlocked: true } : {}),
      ...(h.queueReviewHeld ? { queueReviewHeld: true } : {}),
      ...(h.reviewerQuotaWait ? { reviewerQuotaWait: { since: h.reviewerQuotaWait.since, deadline: h.reviewerQuotaWait.deadline, resetAt: h.reviewerQuotaWait.resetAt } } : {}),
      ...(h.reviewerFailure ? { reviewerFailure: { peer: screenHistoryText(h.reviewerFailure.peer, "reviewer"), cause: h.reviewerFailure.cause, ...(h.reviewerFailure.reason === "review time cap" ? { reason: "review time cap" as const } : {}), ...(h.reviewerFailure.head ? { head: screenHistoryText(h.reviewerFailure.head, "review head") } : {}) } } : {}),
      ...(h.planning ? { planning: { revision: h.planning.revision, fields: h.planning.fields, ...(h.planning.split ? { children: h.planning.split.children.map(child => child.id) } : {}) } } : {}),
      ...(h.reason && TASK_MOVE_REASONS.includes(h.reason) ? { reason: h.reason } : {}),
      ...(h.from ? { from: h.from } : {}),
      ...(h.capacity === true ? { capacity: true } : {}),
      ...(h.decline ? { decline: { class: h.decline.class, ...(h.decline.waitsFor ? { waitsFor: [...h.decline.waitsFor] } : {}) } } : {}),
      ...(h.sweep ? { sweep: { kind: h.sweep.kind, activity: h.sweep.activity, step: h.sweep.step, at: h.sweep.at } } : {}),
      ...(h.wait ? { wait: { until: h.wait.until, owner: h.wait.owner } } : {}),
      ...(h === currentSpecEntry && currentSpecReport ? { specReport: currentSpecReport } : {}),
    }));
    const sets = this.reviewFindingSets(task), current = findingsForHead(sets, this.findingHead(task));
    const symbolRepository = codeSymbols && this.codeSymbolsRepository(task);
    const publicSymbols = codeSymbols && symbolRepository ? publicTaskCodeSymbols(codeSymbols, this.reviewHead(task), symbolRepository.key, this.publicMetadataText) : undefined;
    const triage = handoffTriage(task, this.d.roles);
    const entryDiagnostic = triage ? this.entryDiagnostic(task) : undefined;
    const handedOff = this.d.board.handoffOrigin(task.id);   // #604: where another project's handoff came from; two ids, never text
    const wait = taskWait(task), waitEntry = wait ? history.findLast(h => h.wait) : undefined;
    return { ...rest, ...(!isClosedTaskState(task.state) ? { planningRevision: task.planningRevision ?? 0 } : {}), ...(wait && waitEntry ? { wait: { until: wait.until, by: wait.by, at: wait.at, passed: wait.until <= (this.d.now?.() ?? Date.now()), ...(waitEntry.note ? { reason: screenHistoryText(waitEntry.note, "wait reason", waitEntry.withheld) } : {}) } } : {}), ...(claimBindings ? { claims: claimBindings } : {}), ...(currentSpecReport ? { specReport: currentSpecReport } : {}), ...(approvalBinding(task) ? { approval: approvalBinding(task) } : {}), ...(entryDiagnostic ? { entryDiagnostic } : {}), ...(triage ? { handoffTriage: `${TRIAGE_WAIT} (${triage})` } : {}), ...(handedOff ? { handoffOrigin: { projectId: handedOff.projectId, peer: handedOff.peer, ...(handedOff.originTask === null ? {} : { task: handedOff.originTask }) } } : {}), ...(publicSymbols ? { codeSymbols: publicSymbols } : {}), ...(current.length ? { findings: findingTally(current) } : {}), ...(cancelled ? { cancelled: { ...cancelled, reason: screenHistoryText(cancelled.reason, "cancellation", cancelled.withheld), ...(cancelled.supersededBy ? { supersededBy: screenHistoryText(cancelled.supersededBy, "supersession", cancelled.withheld) } : {}) } } : {}), ...(external && this.nameable(external.url) ? { external } : {}), actualDates: actualTaskDates(task), ...(((this.d.sdlc?.config().mode ?? "off") !== "off" || this.d.sdlc?.config().workflow === "gsd-lite") ? { lifecycle: this.displayLifecycle(task, sdlcStatus(this.d.sdlc?.config() ?? sdlcConfig(undefined), task.sdlc, undefined, this.workflowView(task), undefined, sets, task.refs.commit)) } : {}), title, detail, history: publicHistory };
  }

  /** Console results expose direct approval and delivery holds, not just the chosen peer ids. */
  specReportText(task: Task, by?: PeerId): string { return this.specs.specReportText(task, by); }

  resultLine(task: Task, by?: PeerId): string {
    const base = `task #${task.id}: ${task.state}, owner ${task.owner ?? "none"}, reviewer ${task.reviewer ?? "none"}`;
    const noReview = task.class !== "review" && !task.reviewer && OPEN.includes(task.state) && !this.waitsFor(task).length
      ? this.noReviewer()
      : undefined;
    const held = task.owner ? peerEntry(this.d.held?.(), task.owner) : undefined;
    const holdText = held ? `${task.owner}'s queue is held (${held}); it receives the task once the hold is resolved` : undefined;
    const request = task.history.findLast(entry => ["done", "reviewer changed", "reviewer unavailable"].includes(entry.event));
    const quotaWait = this.activeReviewerQuotaWait(task);
    if (quotaWait) return `${base}; waiting for reviewer quota reset until ${new Date(quotaWait.deadline).toISOString()}`;
    const poolBlocked = task.state === "in_review" && task.reviewer === USER && request?.reviewBlocked ? "blocked: no reviewer can run" : undefined;
    const specText = this.specReportText(task, by) || undefined;
    return [base, noReview, poolBlocked, holdText, specText].filter(Boolean).join("; ");
  }

  private currentSpecReport(task: Task): SpecTaskReport | undefined { return this.specs.currentSpecReport(task); }

  private specRefBinding(task: Pick<Task, "refs">): string { return this.specs.specRefBinding(task); }

  private assertSpecInspection(inspection: PreparedSpecInspection, task: Task, by: PeerId): void { this.specs.assertSpecInspection(inspection, task, by); }

  private refreshAsyncSpecInspection(inspection: PreparedSpecInspection, task: Task, by: PeerId): boolean { return this.specs.refreshAsyncSpecInspection(inspection, task, by); }

  private requestSpecRefile(task: Task): void { this.specs.requestSpecRefile(task); }

  specAck(by: PeerId, id: unknown, head: unknown, acks: unknown): Promise<Task> { return this.specs.specAck(by, id, head, acks); }

  /** Narrow public task-path notice used by the tool response after propose/accept. */
  specNotice(...args: Parameters<SpecDomain["specNotice"]>): string { return this.specs.specNotice(...args); }

  observeSpecRead(...args: Parameters<SpecDomain["observeSpecRead"]>): void { this.specs.observeSpecRead(...args); }

  specsRead(by: PeerId, action: "check" | "covers", rawPaths: unknown = []): Record<string, unknown> { return this.specs.specsRead(by, action, rawPaths); }

  private states(): Record<PeerId, PeerState> {
    return Object.fromEntries([...this.d.bus.peers.keys()].map((id) => [id, this.d.bus.stateOf(id)]));
  }

  /** Dependencies of a task that are not approved yet: while there are any, it is offered to nobody (issue #34). */
  waitsFor = (task: Pick<Task, "deps">): number[] => (task.deps ?? []).filter((id) => this.d.board.get(id)?.state !== "approved");

  /** Decayed failure weights of the peers demoted for a class: failures count half after a day (issue #36). */
  demoted(cls: TaskClass, now = Date.now()): Record<PeerId, number> {
    const sums = new Map<PeerId, { bad: number; good: number }>();
    const halfLifeH = this.d.demotionHalfLifeH?.(), halfLifeMs = halfLifeH === undefined ? DEMOTION_HALF_LIFE_MS : halfLifeH * 3_600_000, demoteAt = this.d.demoteAt?.() ?? DEMOTE_AT;
    for (const o of this.d.board.outcomes(cls, now - OUTCOMES_KEPT_MS)) {
      const w = 0.5 ** ((now - o.at) / halfLifeMs);
      const s = sums.get(o.peer) ?? { bad: 0, good: 0 };
      if (o.ok) s.good += w;
      else s.bad += w;
      sums.set(o.peer, s);
    }
    return Object.fromEntries([...sums].filter(([, s]) => s.bad >= demoteAt && s.bad > s.good).map(([p, s]) => [p, s.bad]));
  }

  /** How each reviewer's reviews of each implementer's work in a class held up (issue #35). */
  reviewRecord(cls: TaskClass): Record<PeerId, Record<PeerId, { score: number; n: number }>> {
    // Counted per task: a review that asked for changes and then approved is one review, not two.
    const c = new Map<string, { reviewed: Set<number>; contradicted: Set<number> }>();
    for (const r of this.d.board.reviews({ class: cls })) {
      const key = `${r.implementer}\0${r.reviewer}`;
      const s = c.get(key) ?? { reviewed: new Set<number>(), contradicted: new Set<number>() };
      (r.kind === "contradicted" ? s.contradicted : s.reviewed).add(r.task);
      c.set(key, s);
    }
    const out: Record<PeerId, Record<PeerId, { score: number; n: number }>> = {};
    for (const [key, s] of c) {
      const [implementer, reviewer] = key.split("\0") as [PeerId, PeerId];
      const n = s.reviewed.size;
      if (n) (out[implementer] ??= {})[reviewer] = { score: (n - [...s.contradicted].filter((t) => s.reviewed.has(t)).length) / n, n };
    }
    return out;
  }

  /** Who asked for changes on the current owner's work: requests made before the task changed hands were about someone else's. */
  private requestedChanges(task: Task): Set<PeerId> {
    // The window starts where the owner last changed. Newer entries carry the owner, so handing a task to the owner it
    // already had (`ahub task assign <id> <owner>`) keeps the window; older ones do not, and any of them starts it.
    let since = -1;
    let owner: PeerId | null | undefined = null;
    task.history.forEach((h, i) => {
      if (!OWNERSHIP_EVENTS.has(h.event)) return;
      if (h.owner === undefined || h.owner !== owner) since = i;
      owner = h.owner;
    });
    return new Set(task.history.slice(since + 1).filter((h) => h.event === "changes_requested" && h.evidenceOnly !== true).map((h) => h.by));
  }

  /** Workload is board/queue data only: wip() never calls health() or weights(). */
  private instanceRouting(ownerIsolation?: Readonly<Record<string, boolean>>): InstanceRoutingOptions {
    const instances = this.d.instances?.();
    if (!instances || !Object.keys(instances).length) return { adapterCatalog: this.d.adapterCatalog };
    const peers = [...new Set([...(this.d.adapterCatalog?.definitions ?? ADAPTERS).map(adapter => adapter.kind), ...Object.keys(instances), ...this.d.bus.peers.keys()])];
    return { adapterCatalog: this.d.adapterCatalog, instances, ownerIsolation: ownerIsolation ?? this.d.ownerIsolation?.() ?? {}, wip: Object.fromEntries(peers.map(peer => [peer, this.wip(peer)])), load: Object.fromEntries(peers.map(peer => [peer, this.d.bus.queued(peer)])) };
  }

  private queuePolicy(): QueueBackpressurePolicy | undefined {
    const policy = queueBackpressurePolicy(this.d.queueBackpressure?.());
    return policy.max_queued > 0 || policy.max_oldest_s > 0 ? policy : undefined;
  }

  /** Admission is pending metadata only; an unavailable read never invents an empty/fresh queue. */
  private queueRouting(peers: readonly PeerId[], policy = this.queuePolicy()): Pick<InstanceRoutingOptions, "queues" | "queueBackpressure"> & { now?: number } {
    if (!policy) return {};
    const queues = Object.fromEntries([...new Set(peers)].map(peer => {
      let value: QueuePressure;
      try { value = this.d.bus.assignmentQueue(peer); } catch { value = { queued: NaN }; }
      return [peer, value];
    }));
    return { queueBackpressure: policy, queues, now: this.d.now?.() ?? Date.now() };
  }

  private contextRouting(): Pick<InstanceRoutingOptions, "contextAdmission"> & { now?: number } {
    const admission = this.d.contextAdmission?.();
    if (!admission || !Number.isFinite(admission.policy.max_used) || admission.policy.max_used <= 0 || admission.policy.max_used > 1) return {};
    return { contextAdmission: admission, now: this.d.now?.() ?? Date.now() };
  }

  /** Public ids/counts/reasons only; no board history, pending envelope body or task text is read. */
  queuePressureStatus(peers: readonly string[]): QueueBackpressureStatus | undefined {
    const policy = this.queuePolicy();
    if (!policy) return undefined;
    const all = [...new Set(peers)].filter(peer => /^[a-z][a-z0-9-]{0,31}$/.test(peer));
    const bounded = all.slice(0, 4096), input = this.queueRouting(bounded, policy), now = input.now!;
    const rows = Object.fromEntries(bounded.map(peer => {
      const value = peerEntry(input.queues, peer), refusal = queueBackpressure(peer, policy, value, now);
      const queued = value && Number.isSafeInteger(value.queued) && value.queued >= 0 ? value.queued : null;
      const at = queued !== null && queued > 0 && typeof value?.oldestQueuedAt === "number" && Number.isSafeInteger(value.oldestQueuedAt) && value.oldestQueuedAt >= 0 && value.oldestQueuedAt <= now ? value.oldestQueuedAt : null;
      return [peer, { queued, oldestQueuedAt: at, oldestAgeMs: at === null ? null : now - at, blocked: refusal !== undefined, ...(refusal ? { code: refusal.code, reason: refusal.reason } : {}) }];
    }));
    return { policy, peers: rows, ...(all.length > bounded.length ? { truncated: true as const } : {}) };
  }

  /** Peer health and roles the daemon feeds routing (issues #89, #90, #92): failing peers are skipped, held queues explained. */
  private health(ownerIsolation?: Readonly<Record<string, boolean>>) {
    const failing = this.d.failing?.();
    const held = this.d.held?.();
    const workload = this.instanceRouting(ownerIsolation);
    const peers = workload.instances ? [...new Set([...(this.d.adapterCatalog?.definitions ?? ADAPTERS).map(adapter => adapter.kind), ...Object.keys(workload.instances), ...this.d.bus.peers.keys()])] : (this.d.adapterCatalog?.definitions ?? ADAPTERS).map(adapter => adapter.kind);
    return { ...workload, ...this.contextRouting(), ...this.queueRouting([...new Set([...peers, ...this.d.bus.peers.keys()])]), reviewPool: { pool: [], ...(this.d.review?.same_family === "never" ? { sameFamily: "never" as const } : {}) }, ...(this.d.capabilities ? { capabilities: this.d.capabilities(), repository: this.d.repository } : {}), pullOnly: [...this.d.bus.peers.values()].filter(peer => (this.d.adapterCatalog?.definitionOf ?? definitionOf)(peer.id, workload.instances)?.attach?.pullOnlyForms?.length && peer.pullOnly).map(peer => peer.id), offRoster: peers.filter(peer => !this.d.bus.isRostered(peer)), ...(failing ? { failing } : {}), ...(held ? { held } : {}), ...(this.d.roles ? { roles: this.d.roles } : {}) };
  }

  private reviewHead(task: Task): string | undefined { return task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead; }

  private recordedReviewHead(task: Task): string | undefined {
    const isFullHead = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
    const historyHead = task.history.findLast(entry => (entry.event === "approved" || entry.event === "changes_requested") && isFullHead(entry.reviewedHead))?.reviewedHead;
    return [task.sdlc?.reviewedHead, historyHead].find(isFullHead);
  }

  /** An owner ref, when present, outranks host-derived receipt.head values for review identity. */
  private ownerReviewHead(task: Task): string | undefined {
    return /^[a-f0-9]{40}$/.test(task.refs.commit ?? "") ? task.refs.commit : this.recordedReviewHead(task);
  }

  private hasReviewHistory(task: Task): boolean {
    return task.state === "changes_requested" || !!task.sdlc?.reviewedHead || task.history.some(entry => entry.event === "approved" || entry.event === "changes_requested");
  }

  private reviewHeadMoveRefusal(taskId: number, recorded: string | undefined, current?: string): PreEffectToolRefusal {
    const known = recorded ? `recorded review head ${recorded}` : "a recorded full review head";
    const cause = current ? `${known} differs from current head of PR ${current}`
      : `current PR head could not be verified against ${known}`;
    const next = current ? `refs.commit set to ${current}` : "refs.commit set to the current full SHA";
    return new PreEffectToolRefusal(`task #${taskId}: ${cause}; owner must re-file hub_task_done with ${next} before review`);
  }

  private async currentPrHeadForReview(task: Task, validate: () => Task): Promise<string | undefined> {
    const receipt = task.sdlc, gh = this.d.sdlc?.gh;
    if (this.isPii(task) || !receipt?.repo || !receipt.pr || !gh) return undefined;
    const identity = (value: Task) => JSON.stringify([value.id, value.state, value.owner, value.reviewer, value.history.length, this.isPii(value), value.refs, value.sdlc]);
    const before = identity(task), head = await readSdlcPrHead(receipt, gh), current = validate();
    if (identity(current) !== before) throw new PreEffectToolRefusal(`task #${task.id}: task or review head changed during PR readback; reload and retry`);
    return head;
  }

  private manuallyNamedReviewer(task: Task): boolean {
    const event = task.history.findLast(entry => ["reviewer changed", "assigned", "reassigned", "escalated"].includes(entry.event));
    return event?.event === "reviewer changed" && event.reason === "manual";
  }

  /**
   * #1081: a task that declares `needs_network` or `needs_worktree` is refused at accept when its owner cannot meet the need, before any write. Routing
   * already keeps such a task away from that peer; this covers an offer made before the sandbox network was switched off, and it is what stops a
   * sandboxed peer from accepting work, failing at `git worktree add` (#270) and leaving an empty branch ref behind (#621, #565). Unknown capability is
   * not a refusal, and a PII task skips the check as `requireCapabilities` does.
   */
  private declaredNeedCheck(task: Pick<Task, "signals" | "id"> & Partial<Pick<Task, "signals" | "class">>, peer: PeerId): void {
    if (!this.d.capabilities || this.isPii(task as Task)) return;
    // #1129: write-class work needs the hub's worktree whether or not it says so, because a hub-sandboxed owner cannot commit.
    const declaredWorktree = task.signals?.includes("needs_worktree") === true;
    const wantsNetwork = task.signals?.includes("needs_network") === true, wantsWorktree = declaredWorktree || (task.class !== undefined && writesRepository(task.class));
    if (!wantsNetwork && !wantsWorktree) return;
    const caps = peerEntry(this.d.capabilities(), peer);
    if (wantsNetwork && caps?.network === false) {
      throw new PreEffectToolRefusal(`task #${task.id} needs the network and ${peer} has none: ${caps.networkReason ?? "its shell cannot reach the network"}; decline it so the hub offers it to a peer with network, or ask the person to enable it`);
    }
    if (wantsWorktree && caps?.worktree === false) {
      throw new PreEffectToolRefusal(`task #${task.id} ${declaredWorktree ? "needs its own git worktree" : "changes the repository, so the hub must make its git worktree and commit for it"} and ${peer} cannot create one: ${caps.worktreeReason ?? "it cannot create the task worktree"}; nothing was created, so no branch ref is left behind; decline it so the hub offers it to a peer that can, this will not change by waiting`);
    }
  }

  /** #2004: an offer made before the review opt-in was required (an older hub, or a setting removed since) is refused when it starts. Work already accepted keeps its owner. */
  private offeredReviewCheck(task: Task, peer: PeerId): void {
    if (task.class !== "review" || task.state !== "proposed") return;
    const native = (this.d.adapterCatalog?.definitionOf ?? definitionOf)(peer, this.d.instances?.())?.routing;
    const reason = localAllowedRefusal(this.d.routing().classes.review, task.class, native);
    if (reason) throw new PreEffectToolRefusal(`task #${task.id} cannot start with ${peer}: ${reason}; release it with hub_task_decline, then the person or the conductor names the owner: ahub task assign ${task.id} <peer>`);
  }

  /** Capability admission precedes explicit assignments/reservations, independent of readiness or transient peer health. */
  private requireCapabilities(task: Parameters<typeof assign>[0], peer: PeerId, role: Exclude<TaskAssignmentRole, "planner"> = "owner", preEffect = true): void {
    requireLocalTaskPeer(peer);
    const instances = this.d.instances?.(), adapter = (this.d.adapterCatalog?.definitionOf ?? definitionOf)(peer, instances);
    const declaredExtra = !!adapter && adapter.kind !== peer;
    if ((!this.d.capabilities || this.isPii(task)) && !declaredExtra) return;
    const { state: _state, ...draft } = task; // backlog/readiness must not bypass an explicit reservation's admission
    const admission = assign(draft, this.states(), this.d.routing(), { candidates: role === "owner" ? [peer] : [], ...(role === "owner" ? { namedOwner: peer } : { namedReviewer: peer }), ...this.weights(task.class) });
    const missing = (admission.refusals ?? []).filter(row => row.peer === peer && row.role === role && (row.code === "tests" || row.code === "spec" || row.code === "network" || row.code === "worktree" || declaredExtra && role === "owner" && row.code === "owner-admission")).map(row => `  ${role} candidate ${peer}: skipped, ${row.reason}`);
    if (missing.length) throw new (preEffect ? PreEffectToolRefusal : Error)(`cannot assign ${peer}: ${missing.join("; ")}`);
  }

  /** What assignment weighs besides states and policy: quota, demotion and the review record. */
  /**
   * #525-3: the settled planner holders, sorted: the one input of the planner walk. It comes from the same settled role map as planner
   * authority (`d.roles`), restricted to rostered peers, so assignment, planner notices and `route explain` agree on who the holders are.
   * Selection stays in assign(); task bindings only keep that selection while the holder remains eligible.
   */
  private plannerHolders(): PeerId[] {
    return Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("planner") && this.d.bus.isRostered(peer)).map(([peer]) => peer).sort();
  }

  /** Check a named review-class owner with the same pure assignment policy used after proposal. */
  requireReviewOwnerAdmission(input: { title: string; detail: string; class: TaskClass; owner: PeerId; refs?: TaskRefs; signals?: readonly string[] }, options: { ignoreTransientAvailability?: boolean; ownerSetting?: "memory.review.peer" } = {}): PeerId {
    const refs = input.refs ?? {};
    const signals = input.signals ? [...input.signals] : this.signalsFor({ title: input.title, detail: input.detail, refs });
    const states = this.states();
    // A late preflight still checks stable owner rules and current capacity; the ordinary assignment and audit cleanup own races in attachment or pause state.
    if (options.ignoreTransientAvailability) states[input.owner] = "idle";
    const reason = reviewOwnerAdmission({
      class: input.class,
      title: input.title,
      detail: input.detail,
      refs,
      signals,
      reserved: null,
      state: "proposed",
    }, input.owner, states, this.d.routing(), this.weights(input.class));
    if (reason) {
      const next = options.ownerSetting === "memory.review.peer"
        ? "set memory.review.peer to an eligible, attached peer, then run ahub schedule run memory-review"
        : "set an eligible explicit owner in the schedule, folder trigger, or --auditor, then retry";
      // refusal:by-design world-action: the person must configure or attach an explicit owner that passes assignment admission.
      throw new PreEffectToolRefusal(`review-class owner ${input.owner} is not eligible (${reason}); ${next}`);
    }
    return input.owner;
  }

  private weights(cls: TaskClass, task?: Task, projectedHealth?: ReturnType<Tasks["health"]>) {
    const now = Date.now();
    const entryDiagnostic = task ? this.entryDiagnostic(task) : undefined;
    const quota = this.d.quota?.();
    const health = projectedHealth ?? this.health(), clock = health.now ?? now;
    // A caller that passes its own health (the stall view) brings the route answer with it, so a status read never starts a probe (#1973).
    return { ...health, ...(task && !projectedHealth ? { routeUnavailable: this.routeUnavailable(task) } : {}), ...(entryDiagnostic ? { entryDiagnostic } : {}), ...(task && this.hasPersonReservation(task) && task.reserved ? { queueReservedHold: task.reserved } : {}), planners: this.plannerHolders(), ...(task?.planner ? { keptPlanner: task.planner } : {}), now: clock, demoted: this.demoted(cls, clock), ...(quota ? { quota, pacing: Object.fromEntries(Object.entries(quota).map(([peer, q]) => [peer, { ...(q.pace !== undefined ? { pace: q.pace } : {}) }])) } : {}) };
  }

  /**
   * A peer's tasks of a class, across hub runs, as split observations (issue #109): each hand-over to it by someone
   * else (claims left out) while it had the profile it has now, typed by outcome. Stages are the board's own proxies and
   * stay unknown when the accept came with the done.
   * ponytail: the profile is taken at the hand-over; a hub restarted with another version before the done mixes two in
   * one record. Tag the done as well if that ever shows up in the data.
   */
  splitObservations(cls: TaskClass, peer: PeerId, exclude?: number): SplitObservation[] {
    const profile = this.d.splitProfile?.(peer);
    if (!profile) return [];
    const failed = ["check failed", "changes_requested", "escalated", "released", "declined", "integration unresolved"];
    return this.d.board.list().flatMap((t): SplitObservation[] => {
      if (t.class !== cls || t.id === exclude) return [];
      // One observation per time the task was handed to `peer` by someone else: what happened from that hand-over up to
      // and with the next one is that peer's, so an escalation away or a decline counts against the peer that failed,
      // never against the next owner, and work that ended elsewhere is still counted (no survivors only).
      return t.history.flatMap((given, i): SplitObservation[] => {
        if (!OWNERSHIP_EVENTS.has(given.event) || given.event === "unassigned" || given.owner !== peer || given.profile !== profile || given.by === peer) return [];
        const next = t.history.findIndex((h, j) => j > i && OWNERSHIP_EVENTS.has(h.event));
        const span = t.history.slice(i + 1, next < 0 ? undefined : next + 1);
        if (span.some((h) => failed.includes(h.event) && h.evidenceOnly !== true)) return [{ outcome: "failed" }];
        if (next >= 0 || t.state !== "approved") return []; // handed on without a failure (a relay), or still open
        const accepted = span.find((h) => h.event === "accepted" && h.by === peer);
        // The work stage ends at its first done call: checks and an integration step are not the work itself.
        const intent = accepted && span.find((h) => h.at >= accepted.at && ["done", "done (checking)", "integration requested"].includes(h.event));
        if (!accepted || !intent || accepted.note === WITH_DONE) return [{ outcome: "approved" }];
        return [{ outcome: "approved", orient: accepted.at - given.at, work: intent.at - accepted.at }];
      });
    });
  }

  /**
   * The shadow split prediction for routing `task` to `candidate` (issue #109): the pair it would form with the owner of
   * an open task it overlaps (`unstarted`: one not started yet). Assignment never reads it; `route explain` shows it and
   * assignment records it.
   */
  splitShadow(task: Task, candidate: PeerId | undefined, unstarted = false): SplitPrediction | undefined {
    if (!candidate) return undefined;
    const others = this.overlapHits({ ...task, owner: null }).map((h) => h.task).filter((t) => t.owner && t.owner !== candidate && t.owner !== USER && t.owner !== HUB);
    // A task not started yet first: the pair the routing record is about, so explain and the record agree on it.
    const other = others.find((t) => t.state === "proposed") ?? (unstarted ? undefined : others[0]);
    if (!other) return undefined;
    const peers: [PeerId, PeerId] = [candidate, other.owner!];
    const states = this.states();
    const failing = this.d.failing?.() ?? {};
    // Other open work, and the overlapping task itself once its owner has started it: either way that owner would not
    // start from orientation plus two whole units.
    const open = this.d.board.list().filter((t) => OPEN.includes(t.state) && t.id !== task.id && (t.id !== other.id || t.state !== "proposed"));
    // One task of a class is one unit: the only normalization the board supports, so another class is unknown.
    const unit = task.class === other.class ? 1 : undefined;
    const taking = (p: PeerId) => states[p] === "busy" && (p === candidate ? this.sent.has(handOver(task, p)) : other.state === "proposed" && this.sent.has(handOver(other, p)));
    return predictSplit({
      peers,
      observations: Object.fromEntries(peers.map((p) => [p, this.splitObservations(task.class, p, task.id)])),
      units: [unit, unit],
      ...(this.d.splitMinObservations ? { minObservations: this.d.splitMinObservations() } : {}),
      ...(this.d.splitMaxFailureShare ? { maxFailureShare: this.d.splitMaxFailureShare() } : {}),
      profiles: Object.fromEntries(peers.map((p) => [p, this.d.splitProfile?.(p)])),
      backlog: Object.fromEntries(peers.map((p) => [p, open.filter((t) => t.owner === p).length])),
      // Busy is taking the task in question only in the turn that task started (an owner goes busy as its task is
      // delivered) or in which it claimed it: the routed peer this very task, the other owner the overlapped one while it
      // is not started. Busy otherwise, it is at work on something else (#109, #115; a routing or cohort record is taken
      // before the task is sent, so a busy candidate is not available then).
      available: Object.fromEntries(peers.map((p) => [p, !peerEntry(failing, p) && (states[p] === "idle" || taking(p))])),
    });
  }

  /**
   * Work on these places failed (a check failure, or changes requested): approvals of other tasks on the same places
   * within the window were contradicted. Each approval counts once.
   */
  private contradict(failed: Task): void {
    if (this.isPii(failed)) return; // its places are left out everywhere else too
    const now = Date.now();
    const contradictionDays = this.d.contradictionWindowDays?.(), contradictionWindowMs = contradictionDays === undefined ? CONTRADICTION_WINDOW_MS : contradictionDays * 86_400_000;
    const mine = this.places(failed);
    for (const t of this.d.board.list("approved")) {
      if (t.id === failed.id || !t.owner || this.isPii(t)) continue;
      const approval = [...t.history].reverse().find((h) => h.event === "approved");
      if (!approval || now - approval.at > contradictionWindowMs || approval.by === USER) continue;
      const theirs = this.places(t);
      // Blame needs the same file or symbol: a directory or `.` would contradict every approval under it. Older rows
      // were stored as written, so both sides are compared in one spelling.
      if (mine.repositoryKey !== theirs.repositoryKey) continue;
      const file = (p: string) => normPath(p) !== "." && theirs.paths.some((q) => normPath(q) === normPath(p));
      const same = mine.paths.some(file) || mine.symbols.some((x) => theirs.symbols.some((y) => symbolsOverlap(x, y)));
      if (!same || this.d.board.reviews({ task: t.id }).some((r) => r.kind === "contradicted")) continue;
      this.d.board.recordReview({ implementer: t.owner, reviewer: approval.by, class: t.class, kind: "contradicted", task: t.id });
    }
  }

  private planningRecorded(change: { by: string; task?: number; release?: number; fields: string[]; revision: number }): void {
    try { this.d.recordPlanning?.(change); } catch { /* telemetry never changes a durable result */ }
  }

  /** A removed/off-roster binding falls back to legacy holders; a busy, paused or offline holder keeps authority. */
  taskPlanner(task: Pick<Task, "planner">): PeerId[] {
    const holders = Object.keys(this.d.roles ?? {}).filter(peer => !isRemotePeerId(peer) && this.d.roles?.[peer]?.includes("planner")).sort();
    return task.planner && holders.includes(task.planner) && this.d.bus.isRostered(task.planner) ? [task.planner] : holders;
  }

  /** Current planner rulings amend review context, never person-only plan-departure acceptance. */
  plannerRulings(task: Task, recipient: PeerId): { historyIndex: number; by: PeerId; at: number; note: string }[] {
    requireLocalTaskPeer(recipient);
    if (this.isPii(task)) return [];
    const boundary = task.history.findLastIndex(entry => entry.event === "accepted" || entry.event === "claimed");
    if (boundary < 0) return [];
    const planners = new Set(this.taskPlanner(task));
    const rulings: { historyIndex: number; by: PeerId; at: number; note: string }[] = [];
    for (let historyIndex = boundary + 1; historyIndex < task.history.length && rulings.length < 5; historyIndex++) {
      const entry = task.history[historyIndex]!;
      if (entry.event !== "plan reviewed" || !planners.has(entry.by) || !this.d.roles?.[entry.by]?.includes("planner")
        || typeof entry.note !== "string" || !entry.note.trim() || !Number.isFinite(entry.at)) continue;
      // Screen the entire original note before the display bound, including a sensitive suffix past 1000 characters.
      const note = sanitize(this.screen(task, entry.note, "planner ruling", recipient, entry.withheld)).slice(0, 1000);
      rulings.push({ historyIndex, by: entry.by, at: entry.at, note });
    }
    return rulings;
  }

  /** #2248: the one conductor whose person-instructed `ahub sdlc` step is running in this async chain. Nothing else (a tool call, another request) sees it. */
  private readonly instructedStep = new AsyncLocalStorage<PersonStepGrant>();
  /** The person, or the configured conductor inside its own person-instructed step, while that step's grounds still hold (#2279). */
  isPerson(by: PeerId): boolean { if (by === USER) return true; const grant = this.instructedStep.getStore(); return grant !== undefined && grant.by === by && grant.current(); }
  /** #2248: runs one person-instructed step. The person runs it as is. The conductor gets the person's authority for this call chain only, and its own id stays the actor. */
  async conductorStep<T>(by: PeerId, step: string, command: string, run: () => Promise<T>): Promise<T> {
    return personOrConductor(by, this.personStepPorts, step, command) === "person" ? run() : this.instructedStep.run(personStepGrant(by, this.personStepPorts, step, command), run);
  }

  /** #2279: a recheck inside a running step. When the grant that admitted this chain ended, a role the caller still holds cannot stand in for it. */
  private recheckStepGrant(by: PeerId): void {
    const grant = this.instructedStep.getStore();
    if (grant === undefined || grant.by !== by || grant.current()) return;
    // refusal:by-design human-authority: the person's grant ended during the step and only the person can start it again in a terminal.
    throw new PreEffectToolRefusal(`the conductor's grant to ${grant.step} ended while it ran; ask the person to run ${grant.command} in a terminal`);
  }

  private planningAuthority(by: PeerId, task?: Pick<Task, "planner">): void {
    requireLocalTaskPeer(by);
    this.recheckStepGrant(by);
    if (!this.isPerson(by) && (!this.d.roles?.[by]?.includes("planner") || task !== undefined && !this.taskPlanner(task).includes(by))) throw new PreEffectToolRefusal(`planning requires a person or configured planner role${task ? "; only the task's effective planner may act" : ""}`);
  }

  /** #812 AC5: a peer holding the configured planner role. The conductor's task reads accept it; it grants no write. */
  isConfiguredPlanner(peer: PeerId): boolean { return !isRemotePeerId(peer) && peer !== USER && peer !== HUB && !!this.d.roles?.[peer]?.includes("planner"); }

  private plannerWriteAuthority(by: PeerId, task?: Pick<Task, "planner">): void {
    requireLocalTaskPeer(by);
    if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("planner writes are unavailable during a private turn");
    this.planningAuthority(by, task);
  }

  /**
   * #2252: a backlog decision, by the person, the task's effective planner, or the configured conductor inside an admitted operation
   * (`personOrConductor`, the #933 primitive the other console task ops already use). Every other caller keeps `planningAuthority`'s own
   * refusal, so the rule stays in one place, and the caller stays the caller: nothing here records the person as the actor of a decision
   * the conductor made.
   */
  private backlogAuthority(by: PeerId, task?: Pick<Task, "planner">): void {
    if (!this.personOrConductor(by)) return this.planningAuthority(by, task);
    requireLocalTaskPeer(by);
    this.recheckStepGrant(by);
  }

  /** #2252: the same for the untouched return, which writes a reservation: a private turn keeps it out, the conductor included. */
  private backlogWriteAuthority(by: PeerId, task?: Pick<Task, "planner">): void {
    requireLocalTaskPeer(by);
    if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("planner writes are unavailable during a private turn");
    this.backlogAuthority(by, task);
  }

  async stopStudies(): Promise<void> { await this.study.stopStudies(); }
  studiesPending = (): number => this.study.studiesPending();
  private studyHold(): string | undefined { return this.study.studyHold(); }
  private async studyWrite<T>(write: () => Promise<T>): Promise<T> { return this.study.studyWrite(write); }
  private studyFields(input: unknown, allowed: readonly string[]): Record<string, unknown> { return this.study.studyFields(input, allowed); }
  private studyId(value: unknown): string { return this.study.studyId(value); }
  private studyNumber(value: unknown, field: string): number { return this.study.studyNumber(value, field); }
  private studyTime(): number { return this.study.studyTime(); }
  private studyRecord(id: string, revision?: number): ResearchCampaignRecord { return this.study.studyRecord(id, revision); }
  private studyParent(id: number): Task { return this.study.studyParent(id); }
  private studySource(id: string): { id: string; sha256: string; private: boolean } | undefined { return this.study.studySource(id); }
  private studyDispatchReason(task: Task, owner?: PeerId): string | undefined { return this.study.studyDispatchReason(task, owner); }
  private studyDispatchCheck(task: Task, owner?: PeerId): void { return this.study.studyDispatchCheck(task, owner); }
  private studyExcludedOwners(task: Task): PeerId[] { return this.study.studyExcludedOwners(task); }
  /** #1973: implement offers skip a peer whose model route has no fresh success; asking starts the probe, nothing is stored. */
  private routeUnavailable(task: Pick<Task, "class">): PeerId[] {
    const ready = this.d.ownerRouteReady;
    if (!ready || ownerRoleOfClass(task.class) !== "implementer") return [];
    return Object.keys(this.states()).filter(peer => { try { return !ready(task, peer); } catch { return true; } });
  }
  async studyHandoff(by: PeerId, input: unknown): Promise<{ campaignId: string; unitId: string; seq: number }> { return this.study.studyHandoff(by, input); }
  studyList(by: PeerId, input: unknown): { campaigns: ResearchCampaignReceipt[]; next?: string } { return this.study.studyList(by, input); }
  studyShow(by: PeerId, input: unknown): ReturnType<typeof studyProjection> { return this.study.studyShow(by, input); }
  private studyReplayPrivacy(record: ResearchCampaignRecord, parent: Task): boolean { return this.study.studyReplayPrivacy(record, parent); }
  async studyDraft(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> { return this.study.studyDraft(by, input); }
  async studyRevise(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> { return this.study.studyRevise(by, input); }
  async studyApprove(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> { return this.study.studyApprove(by, input); }
  async studyClose(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> { return this.study.studyClose(by, input); }
  async synthesisEvidence(by: PeerId, input: unknown) { return this.study.synthesisEvidence(by, input); }
  async synthesisCheck(by: PeerId, input: unknown): Promise<SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }> { return this.study.synthesisCheck(by, input); }
  private synthesisInspect(by: PeerId, input: unknown): Promise<SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }>;
  private synthesisInspect(by: PeerId, input: unknown, onSnapshot: (manifest: SynthesisManifestV1, current: SynthesisCurrent, report: SynthesisReadiness, valid: () => boolean) => Task): Promise<Task | SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }>;
  private async synthesisInspect(by: PeerId, input: unknown, onSnapshot?: (manifest: SynthesisManifestV1, current: SynthesisCurrent, report: SynthesisReadiness, valid: () => boolean) => Task): Promise<Task | SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }> { return onSnapshot ? this.study.synthesisInspect(by, input, onSnapshot) : this.study.synthesisInspect(by, input); }
  private surveyPrivate(task: Task, by?: PeerId): boolean { return this.survey.surveyPrivate(task, by); }
  async surveyStart(by: PeerId, input: unknown = {}, fence?: () => string | undefined): Promise<{ task: number; survey: number; ref: string; focus?: SurveyFocus }> { return this.survey.surveyStart(by, input, fence); }
  surveyShow(by: PeerId, id: unknown) { return this.survey.surveyShow(by, id); }
  async surveyReport(by: PeerId, input: unknown, fence?: () => string | undefined) { return this.survey.surveyReport(by, input, fence); }


























  handoffOutAuthority(...args: Parameters<HandoffDomain["handoffOutAuthority"]>): void { return this.handoff.handoffOutAuthority(...args); }
  handoffSyncAuthority(...args: Parameters<HandoffDomain["handoffSyncAuthority"]>): void { return this.handoff.handoffSyncAuthority(...args); }
  handoffSent(...args: Parameters<HandoffDomain["handoffSent"]>): void { return this.handoff.handoffSent(...args); }
  handoffIn(...args: Parameters<HandoffDomain["handoffIn"]>): ReturnType<HandoffDomain["handoffIn"]> { return this.handoff.handoffIn(...args); }
  handoffOriginOf(...args: Parameters<HandoffDomain["handoffOriginOf"]>): ReturnType<HandoffDomain["handoffOriginOf"]> { return this.handoff.handoffOriginOf(...args); }
  handoffEvent(...args: Parameters<HandoffDomain["handoffEvent"]>): ReturnType<HandoffDomain["handoffEvent"]> { return this.handoff.handoffEvent(...args); }
  handoffStatesFor(...args: Parameters<HandoffDomain["handoffStatesFor"]>): ReturnType<HandoffDomain["handoffStatesFor"]> { return this.handoff.handoffStatesFor(...args); }
  handoffStateByKey(...args: Parameters<HandoffDomain["handoffStateByKey"]>): ReturnType<HandoffDomain["handoffStateByKey"]> { return this.handoff.handoffStateByKey(...args); }
  handoffCaughtUp(...args: Parameters<HandoffDomain["handoffCaughtUp"]>): number { return this.handoff.handoffCaughtUp(...args); }

  /** ORIGIN side, readback: what this project handed over, with the last state each target reported. */
  handoffList(): HandoffOutboundRow[] { return this.d.board.handoffOutbound(); }
  experimentApproveProtocol(...args: Parameters<ExperimentDomain["experimentApproveProtocol"]>): ReturnType<ExperimentDomain["experimentApproveProtocol"]> { return this.experiment.experimentApproveProtocol(...args); }

  async experimentRecord(by: PeerId, input: { kind: "plan"; [key: string]: unknown }): Promise<ComparisonPlanReceipt>;
  async experimentRecord(by: PeerId, input: { kind: "protocol" | "attempt" | "event" | "receipt"; [key: string]: unknown }): Promise<ExperimentReceipt>;
  async experimentRecord(by: PeerId, input: unknown): Promise<ExperimentReceipt | ComparisonPlanReceipt>;
  async experimentRecord(by: PeerId, input: unknown): Promise<ExperimentReceipt | ComparisonPlanReceipt> { return this.experiment.experimentRecord(by, input); }

  experimentShow(...args: Parameters<ExperimentDomain["experimentShow"]>): ReturnType<ExperimentDomain["experimentShow"]> { return this.experiment.experimentShow(...args); }


  /** Every new host proposal, including split children, consumes the same pure walk before its first notification. */
  private proposalPlanner(task: Task): PlannerBinding {
    const choice = assign({ ...task, state: "proposed" }, this.states(), this.d.routing(), { ...this.weights(task.class, task), candidates: [] });
    return { planner: this.isPii(task) ? null : choice.planner ?? null, plannerReason: this.isPii(task) ? "none" : choice.plannerReason ?? "none" };
  }

  private plannerBinding(task: Task, assignment: Assignment, bindNull = false): PlannerBinding | undefined {
    if (bindNull && task.planner == null) return { planner: this.isPii(task) ? null : assignment.planner ?? null, plannerReason: assignment.plannerReason ?? "none" };
    return task.planner && this.plannerHolders().includes(task.planner) ? { planner: task.planner, plannerReason: "kept" } : undefined;
  }

  private planAuthor(task: Task): PeerId | null {
    // Review scope bookkeeping preserves the existing plan-content author.
    const authored = task.history.findLast(entry => entry.event !== "plan reviewed" && entry.planRevision !== undefined)
      ?? task.history.findLast(entry => entry.event !== "plan reviewed" && (entry.planning?.fields as readonly string[] | undefined)?.includes("plan"));
    if (authored && authored !== task.history[0]) return authored.by;
    return (ALL_PLAN_KEYS.some(key => !!task.plan?.[key]?.length) || !!task.plan?.base || !!task.plan?.out_of_scope?.length || !!task.plan?.stop_if?.length || !!task.plan?.steps?.length) ? authored?.by ?? task.history[0]?.by ?? null : null;
  }

  private planReviewAuthority(by: PeerId, task: Task): { planAuthor: PeerId | null; selfReview?: true } {
    this.plannerWriteAuthority(by); // Independent settled holders have review authority only, not the task's other planner powers.
    const author = this.planAuthor(task);
    const independent = this.plannerHolders().filter(peer => peer !== author && this.d.bus.stateOf(peer) !== "offline");
    // #2248 AC3: a person-instructed conductor step passes this check as the person's own run does; hub_plan_review keeps it for every planner.
    if (!this.isPerson(by) && by === author && independent.length) throw new PreEffectToolRefusal("an independent planner reviews this plan");
    return { planAuthor: author, ...(by === author ? { selfReview: true as const } : {}) };
  }

  private requestIndependentPlanReview(task: Task): void {
    const author = this.planAuthor(task);
    if (!author || !this.taskPlanner(task).includes(author)) return;
    const planners = this.plannerHolders().filter(peer => peer !== author && this.d.bus.stateOf(peer) !== "offline");
    if (!planners.length) return;
    const selected = assign({ ...task, state: "proposed" }, this.states(), this.d.routing(), { ...this.weights(task.class, task), candidates: [], planners, keptPlanner: undefined }).planner;
    if (!selected) return;
    const revision = task.planningRevision ?? 0, signature = `${revision}:${author}:${selected}`;
    if (this.planReviewRequests.get(task.id) === signature) return;
    const view = this.publicView(task);
    const queued = this.d.bus.publish(newEnvelope(HUB, `Independent plan review requested for task #${view.id}, revision ${revision}. Record hub_plan_review for that revision.`, {
      to: [selected], kind: "task", refs: { task: String(task.id), planReview: revision, planReviewFlow: task.history.length, planAuthor: author }, ...(this.isPii(task) ? { private: true } : {}),
    }));
    if (queued.includes(selected)) this.planReviewRequests.set(task.id, signature);
  }

  wipLimit(peer: PeerId): number {
    const limit = this.d.wipLimit?.(peer) ?? DEFAULT_WIP_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 32) throw new PreEffectToolRefusal("invalid planner WIP capacity");
    return limit;
  }
  private plannerPullRecord(task: Task): HistoryEntry["planning"] {
    return task.history.findLast(entry => entry.event === "backlog pulled" || entry.event === "backlog returned")?.planning;
  }
  private hasPersonReservation(task: Task): boolean {
    const reservation = task.history.findLast(entry => entry.event === "reserved" || entry.planning?.fields.includes("reserved") && !["backlog pulled", "backlog returned"].includes(entry.event)) ?? (task.history[0]?.event === "backlogged" ? task.history[0] : undefined);
    return !!task.reserved && reservation?.by === USER;
  }
  wip(peer: PeerId, except?: number): number {
    return this.d.board.plannerWip(peer, except);
  }

  /** Host-observed task branch/root binding (#845), never a tool-call branch claim or an execution grant. */
  bindShellBranch(peer: PeerId, id: number, binding: TaskShellBinding & { worktree: string }, current: () => boolean): boolean {
    requireLocalTaskPeer(peer);
    try {
      if (!Number.isSafeInteger(id) || id < 1 || !taskShellBindingValid(binding) || !this.publicMetadataText(binding.branch)
        || !current() || this.d.privateTurn?.(peer)) return false;
      const task = this.d.board.get(id), root = this.d.executionRoot?.(peer);
      if (!task || task.owner !== peer || !["in_progress", "changes_requested"].includes(task.state) || this.isPii(task)
        || !root || realPath(root) === realPath(this.d.cwd) || realPath(root) !== realPath(binding.worktree)) return false;
      const worktree = createHash("sha256").update(realPath(root)).digest("hex");
      const previous = task.history.findLast(entry => entry.by === HUB && entry.event === "shell branch bound");
      if (previous) {
        const saved: unknown = JSON.parse(previous.note ?? "");
        if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
        const record = saved as Record<string, unknown>;
        if (record.branch !== binding.branch || record.worktree !== worktree) return false;
      }
      if (task.refs.branch !== undefined && task.refs.branch !== binding.branch) return false;
      const scope = this.repositories.scope(task.refs);
      const others = this.d.board.list().filter(row => row.id !== id && !isClosedTaskState(row.state))
        .map(row => ({ row, scope: this.repositories.scope(row.refs) }));
      if (scope.key !== this.repositories.project.key || others.some(other => other.scope.key === scope.key && other.row.refs.branch === binding.branch)) return false;
      if (!current() || this.d.privateTurn?.(peer) || this.d.board.get(id)?.history.length !== task.history.length) return false;
      if (previous) return true;
      let recorded = false;
      this.releaseNotice(`task #${id}: execution branch binding unavailable`, () => {
        this.d.board.update(id, HUB, "shell branch bound", { refs: { branch: binding.branch } }, JSON.stringify({ branch: binding.branch, worktree }), {}, task.history.length);
        recorded = true;
      });
      return recorded;
    } catch { return false; }
  }
  private capacityBefore(task: Task): Map<PeerId, number> {
    return new Map([...new Set([task.owner, task.reserved])].filter((peer): peer is PeerId => !!peer).map(peer => [peer, this.wip(peer)]));
  }

  /** Write-driven wake-ups (#785): one unsettled ids-only task notice per planner, never a polling pull. */
  private writePlannerNotices(task: Task, before: ReadonlyMap<PeerId, number>, approved = false): void { return this.backlog.writePlannerNotices(task, before, approved); }

  /** #1801: an owned dependent that has not started and has nothing left to wait for. */
  private ownedReadyNow(card: Task): boolean {
    return !!card.owner && (card.state === "proposed" || card.state === "in_progress") && !taskHasStarted(card) && !this.waitsFor(card).length
      && !plannedStartPending(card, this.d.now?.() ?? Date.now());
  }

  private ownedReadyDependents(approved: Task): Task[] {
    return this.d.board.list().filter(card => card.deps?.includes(approved.id) && this.ownedReadyNow(card));
  }

  /** The top card explicitly reserved for `peer` that this planner may pull now; the notice and the opt-in pull read the same rule. `pullable` keeps the staged backlog cards only. */
  private topReservedReady(peer: PeerId, planner?: PeerId, pullable = false): Task | undefined {
    const now = this.d.now?.() ?? Date.now();
    return this.d.board.list().filter(card => (pullable ? card.state === "backlog" : ["backlog", "proposed"].includes(card.state)) && !card.owner && card.reserved === peer
      && (planner === undefined || this.taskPlanner(card).includes(planner)) && !plannedStartPending(card, now) && !(pullable && this.isPii(card)) && !card.pinned && !card.needsPerson && !card.draft && taskCanPlan(card) && !this.waitsFor(card).length && !this.excluded(card).includes(peer) && !this.entryBlocked(card)
      && (card.release == null || ["planning", "active"].includes(this.d.board.release(card.release)?.state ?? ""))).sort(this.readyOrder)[0];
  }
  /**
   * #785 P1c: `tasks.auto_pull`. A trigger pulls the one top backlog card explicitly reserved for a peer, through `pullPlanned` as the hub acting for that card's planner of
   * record: revision, dependency, reservation, pinned, frozen-release, P0 order and WIP checks all run there unchanged. One card per release. The separate unreserved switch admits eligible unreserved cards.
   * Serialized on one chain, so concurrent triggers cannot pick the same card; each job re-reads the board, so a card that moved meanwhile is skipped.
   */
  private autoPulls: Promise<void> = Promise.resolve();
  private autoPullsOpen = 0;
  /** Queued or running auto pulls, so a recovery commit waits for them the way it waits for `checksPending` (#785 P1c): one that is mid-admission would otherwise write after the commit's digest. */
  autoPullsPending = (): number => this.autoPullsOpen;
  private queueAutoPulls(released: ReadonlySet<PeerId>, cause = "capacity released"): void {
    for (const peer of released) this.enqueueAutoPull(() => this.backlog.autoPull(peer, cause));
  }

  private enqueueAutoPull(run: () => Promise<void>): void {
    this.autoPullsOpen++;
    this.autoPulls = this.autoPulls.then(run).catch(() => { /* autoPull reports its own refusals */ }).finally(() => { this.autoPullsOpen--; });
  }

  private autoBacklogOwner(task: Task, peer?: PeerId): PeerId | undefined {
    if (peer && this.capacityBackoff.has(peer)) return undefined;
    const states = this.states();
    const unavailable = Object.keys(states).filter(id => states[id] !== "idle" || (peer !== undefined && id !== peer));
    return assign({ ...task, state: "proposed" }, states, this.d.routing(), {
      exclude: this.excluded(task), excludeOwners: [...unavailable, ...this.hubOfferFull(task), ...this.studyExcludedOwners(task)],
      waitsFor: this.waitsFor(task), ...this.weights(task.class, task),
    }).owner;
  }

  /** Whether the hub may still start work on its own: the setting is on, and no recovery, shutdown or storage hold is active. Read at entry and again right before the assignment write. */
  private autoPullAdmitted(): boolean { return this.backlog.autoPullAdmitted(); }

  /** The first ready unowned task `peer` could be offered now, or undefined. Read-only. */
  private fillPick(peer: PeerId): Task | undefined {
    if (!this.autoPullAdmitted() || this.capacityBackoff.has(peer)) return undefined;
    const now = this.d.now?.() ?? Date.now();
    let routing: Routing;
    try { routing = this.d.routing(); } catch { return undefined; }
    return this.d.board.list("proposed").filter(task => this.fillEligible(task, peer, routing, now)).sort(this.readyOrder)[0];
  }
  private fillEligible(task: Task, peer: PeerId, routing: Routing, now: number, mine = false): boolean {
    if (task.state !== "proposed" || task.owner || (!mine && (this.offered.has(task.id) || this.readyInFlight.has(task.id))) || (task.reserved && task.reserved !== peer)) return false;
    if (task.pinned || task.draft || task.needsPerson || this.isPii(task) || this.personUnassigned(task) || plannedStartPending(task, now) || this.waitsFor(task).length) return false;
    if (task.release != null && !["planning", "active"].includes(this.d.board.release(task.release)?.state ?? "")) return false;
    if (handoffTriage(task, this.d.roles) || this.excluded(task).includes(peer) || this.entryBlocked(task)) return false;
    // `candidates: [peer]` replaces the class's peer list inside assign(), so the class list is checked here: a freed slot never takes a class routing keeps the peer out of. A class with no entry offers nothing.
    const weights = this.weights(task.class, task);
    if (!expandClassPeers(classPolicy(routing, task.class)?.peers ?? [], this.states(), weights).includes(peer)) return false;
    return assign(task, this.states(), routing, { candidates: [peer], exclude: this.excluded(task), excludeOwners: this.hubOfferFull(task), waitsFor: this.waitsFor(task), ...weights }).owner === peer;
  }
  /**
   * #1626 B: no reserved card was ready for `peer`, so offer it the first ready, unowned `proposed` task it is an eligible owner for, in the board's ready order, one per trigger.
   * Runs on the serialized auto-pull chain through `assignOwner` as the hub with `peer` the only candidate, so every routing gate still runs. A task another offer path holds is skipped.
   */
  private async fillSlot(peer: PeerId, cause: string): Promise<void> {
    const pick = this.fillPick(peer);
    if (!pick) return;
    // The check and the slot are one synchronous step, as in offerReady: a second offer must see this one as taking the slot.
    this.offered.add(pick.id); this.readyInFlight.set(pick.id, peer);
    try {
      const fresh = this.d.board.get(pick.id);
      if (!fresh || !this.autoPullAdmitted() || !this.fillEligible(fresh, peer, this.d.routing(), this.d.now?.() ?? Date.now(), true)) return;
      const why = `auto_pull: ${cause} for ${peer}`;
      const episode = heldEntry(fresh);
      const ready = episode || releasedEntry(fresh) || fresh.history.at(-1)?.event === "ready" ? fresh : this.d.board.update(fresh.id, HUB, "ready", {}, why);
      await this.assignOwner(ready, HUB, { candidates: [peer], ...(episode ? { readyReason: why } : {}), current: () => { if (!this.autoPullAdmitted()) throw new PreEffectToolRefusal("auto pull is no longer admitted"); } });
    } catch (e) {
      if (e instanceof PreEffectToolRefusal || e instanceof AssignmentUndeliveredError || !this.autoPullAdmitted()) return;
      this.releaseNotice(`task ${this.publicTitle(pick)}: auto_pull for ${peer} could not offer it: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.readyInFlight.delete(pick.id);
      if (!this.d.board.get(pick.id)?.owner) this.offered.delete(pick.id);
    }
  }

  /** #784 AC3: the read-only breakdown of `wip` for status, the console and the dashboard: one grouped query for every peer. Admission still reads `wip()`. */
  wipBreakdown(peers: readonly PeerId[]): Record<string, { wip: number; active: number; reviewWait: number; reserved: number; wipLimit: number }> {
    const grouped = this.d.board.plannerWipBreakdown();
    return Object.fromEntries(peers.map(peer => {
      const row = grouped[peer] ?? { active: 0, reviewWait: 0, reserved: 0 };
      return [peer, { wip: row.active + row.reviewWait + row.reserved, ...row, wipLimit: this.wipLimit(peer) }];
    }));
  }
  private prerequisiteOf(task: Task, prerequisite: number): boolean {
    const pending = [...(task.deps ?? [])], seen = new Set<number>();
    while (pending.length) { const id = pending.pop()!; if (id === prerequisite) return true; if (seen.has(id)) continue; seen.add(id); pending.push(...(this.d.board.get(id)?.deps ?? [])); }
    return false;
  }
  /** Existing busy-turn backoff for unrelated tasks; the declined task itself is governed by persisted history. */
  private readonly capacityBackoff = new Set<PeerId>();
  /** Peers a hub-initiated offer skips at the WIP cap or while a task-specific decline blocks this card. */
  private hubOfferFull(task: Task): PeerId[] {
    const full = new Set(this.plannerFull(task));
    const excluded = this.excluded(task);
    for (const peer of Object.keys(this.states())) {
      if (this.capacityBackoff.has(peer)) { full.add(peer); continue; }
      if (excluded.includes(peer)) { full.add(peer); continue; }
      const flying = [...this.readyInFlight].filter(([id, p]) => p === peer && id !== task.id && !this.d.board.get(id)?.owner).length;
      if (this.wip(peer, task.id) + (this.pendingClaims.get(peer) ?? 0) + flying >= this.wipLimit(peer)) full.add(peer);
    }
    return [...full];
  }
  private plannerFull(task: Task): PeerId[] {
    return Object.keys(this.states()).filter(peer => { const queue = this.d.bus.queueSummary(peer); return this.wip(peer, task.id) >= this.wipLimit(peer) || !!queue.heldBy || queue.needsReview > 0; });
  }
  /**
   * Why a planner pull finds no owner (#531), named from what the assignment saw and never from task text: the peers a
   * lasting exclusion keeps out, a peer at its WIP limit (with wip/limit), a held queue and needs_review. Peer ids and counts
   * only, so the text is safe for a PII task too. `route explain` reads the same `excluded()` and `plannerFull` inputs.
   */
  plannerRefusal(task: Task): string {
    const parts: string[] = [];
    const blocked = this.declineHolds(task);
    const excluded: PeerId[] = [];
    for (const [peer, hold] of blocked) {
      if (hold === "lasting") excluded.push(peer);
      else parts.push(`${peer} declined temporarily (${hold}). Check the plan, accepted load and prerequisites with hub_task_show`);
    }
    const pressure = this.queueRouting(Object.keys(this.states()));
    if (excluded.length) parts.push(`${excluded.join(", ")} declined or was escalated away from this task for good; only a person's ahub task assign lifts that`);
    for (const peer of Object.keys(this.states())) {
      if (blocked.has(peer)) continue;
      const queue = this.d.bus.queueSummary(peer), wip = this.wip(peer, task.id), limit = this.wipLimit(peer);
      if (wip >= limit) parts.push(`${peer} WIP full (${wip}/${limit}); no eligible planner WIP capacity`);
      else if (queue.heldBy) parts.push(`${peer} has a held queue (delivery ${queue.heldBy} is held; ahub queue show ${queue.heldBy} prints the full resolve command for the person)`);
      else if (queue.needsReview > 0) parts.push(`${peer} has ${queue.needsReview} delivery(ies) in needs_review`);
      const refusal = queueBackpressure(peer, pressure.queueBackpressure, peerEntry(pressure.queues, peer), pressure.now ?? NaN);
      if (refusal) parts.push(`${peer} ${refusal.reason}`);
    }
    return parts.length ? `no peer can take the planner pull: ${parts.join("; ")}` : "no peer has eligible planner WIP capacity";
  }
  /**
   * #1430: the owner refusals routing itself recorded, named the way the reserved branch already names its peer: peer id and
   * reason only, never task text (#531), so the text is safe for a PII task. Undefined when routing recorded none.
   */
  private ownerRefusals(assignment: Assignment): string | undefined {
    const refused = (assignment.refusals ?? []).filter(row => row.role === "owner");
    return refused.length ? `routing refusals: ${refused.map(row => `${row.peer}: ${row.reason}`).join("; ")}` : undefined;
  }
  private plannerAssignment(task: Task, reservedOnly = false, routing: Routing = this.d.routing(), queueOverride?: "owner", projectedHealth?: ReturnType<Tasks["health"]>, manualCapacityPeer?: PeerId): Assignment {
    const states = this.states();
    const full = this.plannerFull(task);
    // Preview the To Do transition without routing or offering the persisted backlog row.
    return assign({ ...task, state: "proposed" }, states, routing, { exclude: this.excluded(task, manualCapacityPeer), excludeOwners: [...full, ...this.studyExcludedOwners(task)], ...(reservedOnly && task.reserved ? { candidates: [task.reserved], namedOwner: task.reserved } : {}), waitsFor: this.waitsFor(task), ...this.weights(task.class, task, projectedHealth), ...(queueOverride ? { queueOverride, contextOverride: true } : {}) });
  }

  async pullPlanned(by: PeerId, input: { id: number; revision: number; reason: string }, opts: { onBehalfOf?: PeerId; guard?: () => void; candidate?: PeerId } = {}): Promise<Task> { return this.backlog.pullPlanned(by, input, opts); }

  backlogList(by: PeerId): Record<string, unknown>[] { return this.backlog.backlogList(by); }
  private addPlannerBacklog(peer: PeerId, ids: readonly number[]): void { return this.backlog.addPlannerBacklog(peer, ids); }

  /** One bounded ids-only batch per attached planner; failed or evicted copies stay pending. */
  flushPlannerNotices(): number { return this.backlog.flushPlannerNotices(); }
  private roadmapReadAuthority(by: PeerId): void { return this.roadmap.roadmapReadAuthority(by); }
  private roadmapWriteAuthority(by: PeerId): () => void { return this.roadmap.roadmapWriteAuthority(by); }
  private roadmapParsed<T>(read: () => T): T { return this.roadmap.roadmapParsed(read); }
  private roadmapCurrent(id: unknown, state?: MilestoneState): Milestone { return this.roadmap.roadmapCurrent(id, state); }
  private async roadmapScreen(fields: MilestonePatch): Promise<void> { return this.roadmap.roadmapScreen(fields); }
  private roadmapResult(by: PeerId, id: number): MilestoneView { return this.roadmap.roadmapResult(by, id); }
  async milestoneNew(by: PeerId, raw: unknown): Promise<MilestoneView> { return this.roadmap.milestoneNew(by, raw); }
  async milestoneEdit(by: PeerId, id: number, revision: number, raw: unknown): Promise<MilestoneView> { return this.roadmap.milestoneEdit(by, id, revision, raw); }
  milestoneLink(by: PeerId, id: number, kind: MilestoneLinkKind, raw: string): MilestoneView { return this.roadmap.milestoneLink(by, id, kind, raw); }
  milestoneUnlink(by: PeerId, id: number, kind: MilestoneLinkKind, raw: string): MilestoneView { return this.roadmap.milestoneUnlink(by, id, kind, raw); }
  milestoneOrder(by: PeerId, id: number, order: number): MilestoneView { return this.roadmap.milestoneOrder(by, id, order); }
  milestoneState(by: PeerId, id: number, state: MilestoneState): MilestoneView { return this.roadmap.milestoneState(by, id, state); }
  private roadmapSnapshot(by: PeerId, specs?: () => SpecsCheckReport | SpecsCoverReport | undefined): RoadmapSnapshot { return this.roadmap.roadmapSnapshot(by, specs); }
  milestoneList(by: PeerId, specs?: () => SpecsCheckReport | SpecsCoverReport | undefined): (MilestoneView & { tree: TreeRollup; readyToClose: ReadyToClose })[] { return this.roadmap.milestoneList(by, specs); }
  milestoneShow(by: PeerId, id: number): MilestoneView { return this.roadmap.milestoneShow(by, id); }
  private roadmapRepository(): string { return this.roadmap.roadmapRepository(); }
  private roadmapApplyAuthority(by: PeerId): void { return this.roadmap.roadmapApplyAuthority(by); }
  async roadmapExport(by: PeerId, input: { issue?: number; apply?: boolean; confirm?: string } = {}): Promise<{ json: string; markdown: string; fingerprint: string; call?: string[]; applied: boolean }> { return this.roadmap.roadmapExport(by, input); }
  async roadmapCheck(by: PeerId, include?: (finding: RoadmapDrift) => boolean): Promise<ReturnType<typeof checkRoadmap>> { return this.roadmap.roadmapCheck(by, include); }
  async roadmapNotify(taskIds: readonly number[], send: (task: number, milestone: number | null, rule: number, marker: string) => boolean): Promise<number> { return this.roadmap.roadmapNotify(taskIds, send); }
  private proposalReason(value: unknown): TaskReason | undefined { return this.roadmap.proposalReason(value); }
  private parallelSiblingsDisjoint(by: PeerId, title: string, refs: TaskRefs, deps: number[]): void { return this.roadmap.parallelSiblingsDisjoint(by, title, refs, deps); }
  async roadmapSync(by: PeerId, input: { apply?: boolean; confirm?: string } = {}): Promise<{ repo: string; calls: string[][]; bindings: { milestone: number; number: number }[]; fingerprint: string; applied: boolean }> { return this.roadmap.roadmapSync(by, input); }
  private roadmapRepo(raw: unknown): string | undefined { return this.roadmap.roadmapRepo(raw); }
  private roadmapGh(run?: SdlcGh): SdlcGh { return this.roadmap.roadmapGh(run); }
  async roadmapUnplaced(by: PeerId, input: { repo?: unknown } = {}, run?: SdlcGh): Promise<UnplacedResult & { repo: string | null }> { return this.roadmapPlan.roadmapUnplaced(by, input, run); }
  milestoneSuggestions(by: PeerId, state?: MilestoneSuggestion["state"]): MilestoneSuggestion[] { return this.roadmapPlan.milestoneSuggestions(by, state); }
  async roadmapTriage(by: PeerId, input: { repo?: unknown } = {}, run?: SdlcGh): Promise<{ suggestions: MilestoneSuggestion[]; asked: number; dropped: number; partial: boolean; unavailable: string | null }> { return this.roadmapPlan.roadmapTriage(by, input, run); }
  async roadmapDecompose(by: PeerId, rawId: unknown, run?: SdlcGh): Promise<{ milestone: number; parts: DecomposePart[]; dropped: number; saved: MilestoneDecomposition | null; unavailable: string | null }> { return this.roadmapPlan.roadmapDecompose(by, rawId, run); }
  async roadmapDecomposePart(by: PeerId, rawId: unknown, rawPart: unknown): Promise<{ milestone: number; part: number; intake: DecomposeIntake; task: Record<string, unknown>; created: boolean }> { return this.roadmapPlan.roadmapDecomposePart(by, rawId, rawPart); }
  async roadmapDecomposePublish(by: PeerId, rawId: unknown, input: { apply?: boolean; confirm?: string } = {}): Promise<{ milestone: number; repo: string; githubMilestone: number | null; parts: PublishPlanPart[]; calls: string[][]; skippedPrivate: number; skippedUnknown: number; fingerprint: string; applied: boolean; created: { part: number; task: number; issue: number }[]; }> { return this.roadmapPlan.roadmapDecomposePublish(by, rawId, input); }
  async roadmapAccept(by: PeerId, rawId: unknown): Promise<{ suggestion: MilestoneSuggestion; milestone: MilestoneView }> { return this.roadmapPlan.roadmapAccept(by, rawId); }
  roadmapReject(by: PeerId, rawId: unknown): MilestoneSuggestion { return this.roadmapPlan.roadmapReject(by, rawId); }
  async roadmapImportGitHub(by: PeerId, input: { repo?: unknown; apply?: unknown } = {}, run?: SdlcGh): Promise<{ repo: string; apply: boolean; partial: boolean; milestones: { number: number; title: string; milestone: number | null; action: "create" | "exists"; issues: string[]; newLinks: number }[]; created: number; linked: number; withheld: number; }> { return this.roadmapPlan.roadmapImportGitHub(by, input, run); }
  releaseList(by: PeerId): Record<string, unknown>[] { return this.release.releaseList(by); }

  async planBacklog(by: PeerId, input: { id: number; revision: number; fields?: unknown; reason: string }): Promise<Task> { return this.backlog.planBacklog(by, input); }

  async undoPlanning(by: PeerId, id: number, revision: number): Promise<Task> {
    this.backlogAuthority(by);
    const task = this.d.board.get(id), entry = task ? planningUndoEntry(task) : undefined;
    // #2252: the person and the admitted conductor undo any planner's revision; a planner still undoes only its own.
    if (!task || !entry?.planning || entry.planning.revision !== revision || (task.planningRevision ?? 0) !== revision || by !== USER && !this.personOrConductor(by) && entry.by !== by) throw new PreEffectToolRefusal("planning undo is stale or not owned");
    // refusal:by-design human-authority: the conductor's undo covers an agent's revision, never an entry the person wrote (#2252 review).
    if (by !== USER && entry.by === USER) throw new PreEffectToolRefusal(`revision ${revision} of task #${id} is the person's own planning entry; ask the person to run ahub backlog undo ${id} ${revision} in a terminal`);
    this.backlogAuthority(by, task);
    if (entry.planning.split) {
      // refusal:by-design human-authority: person-run (needsPerson) cards and their children are the person's to remove (#1176).
      if (by !== USER && this.personOrConductor(by) && (task.needsPerson || entry.planning.split.children.some(saved => this.d.board.get(saved.id)?.needsPerson))) throw new PreEffectToolRefusal(`a person-run split is the person's to undo; ask the person to run ahub backlog undo ${id} ${revision} in a terminal`);
      const release = task.release == null ? undefined : this.d.board.release(task.release);
      if (task.state !== "backlog" || task.owner || taskHasStarted(task) || release && ["shipped", "dropped"].includes(release.state) || by !== USER && (task.pinned || release?.state === "frozen")) throw new PreEffectToolRefusal("split undo is no longer eligible");
      if (entry.planning.split.children.some(saved => this.d.board.get(saved.id)?.history.some(item => item.event === "memory reference started"))) throw new PreEffectToolRefusal("split children are referenced by persistent long-term memory");
      const childIds = new Set(entry.planning.split.children.map(child => child.id)), budgets = this.d.executionBudget?.status();
      if (Array.isArray(budgets) && budgets.some(budget => budget.kind === "task" && budget.taskId !== undefined && childIds.has(budget.taskId))) throw new PreEffectToolRefusal("split children are referenced by execution budgets");
      if (this.d.store) {
        try { this.d.memoryCheck?.(); this.d.store.store.refresh(); } catch { throw new PreEffectToolRefusal("split undo requires current memory link evidence"); }
        const children = new Set(entry.planning.split.children.map(child => this.d.board.get(child.id)).filter((child): child is Task => !!child).map(child => this.memoryKey(child)));
        if ([...children].some(key => this.d.store!.store.hasTask(key)) || this.d.store.store.goals().some(goal => goal.links.some(link => children.has(link.task)))) throw new PreEffectToolRefusal("split children are referenced by long-term tasks");
      }
      const restored = this.d.board.undoBacklogSplit(id, by, revision);
      this.planningRecorded({ by, task: id, fields: ["split", "deps"], revision: restored.planningRevision! });
      return restored;
    }
    if (entry.planning.pull) {
      const release = task.release == null ? undefined : this.d.board.release(task.release);
      if (task.state !== "proposed" || task.owner || taskHasStarted(task) || by !== USER && (task.pinned || release && ["frozen", "shipped", "dropped"].includes(release.state))) throw new PreEffectToolRefusal("planner pull undo is no longer eligible");
      const capacity = this.capacityBefore(task);
      const returned = this.d.board.undoPlannedPull(id, by, revision);
      this.writePlannerNotices(returned, capacity);
      this.offered.delete(id); this.incomingBacklog.add(id);
      this.planningRecorded({ by, task: id, fields: ["pull", "reserved"], revision: returned.planningRevision! });
      return returned;
    }
    return this.planBacklog(by, { id, revision, fields: entry.planning.previous, reason: `undo planning revision ${revision}` });
  }

  async importGitHub(by: PeerId, input: GitHubImportSelection, run?: SdlcGh): Promise<{ imported: number[]; existing: number[]; partial: boolean; complete: boolean; unconfirmed?: true }> {
    if (!this.personOrConductor(by)) throw new PreEffectToolRefusal("GitHub import is a person console command");
    const deadline = performance.now() + 20_000;
    const page = await readGitHubImport(input, run ?? ((args, timeout, _cwd, bound) => sdlcGh(args, timeout, this.d.cwd, bound)));
    const imported: number[] = [], existing: number[] = [];
    for (const issue of page.issues) {
      if (performance.now() >= deadline) return { imported, existing, partial: true, complete: false };
      let created = false;
      try {
        const prior = this.d.board.imported(issue.source.repo, issue.source.issue);
        if (prior) { existing.push(prior.id); continue; }
        const classes = profileData(this.d.profileData ?? this.d.profile ?? "dev").classes;
        const cls = Object.keys(classes).find(name => classes[name] === "implement") ?? Object.keys(classes)[0];
        const task = await this.propose(by, { title: issue.title, detail: issue.detail, class: cls, backlog: true }, issue.source, () => { created = true; });
        (created ? imported : existing).push(task.id);
        if (performance.now() >= deadline) return { imported, existing, partial: true, complete: false };
      } catch {
        if (created) {
          try {
            const saved = this.d.board.imported(issue.source.repo, issue.source.issue);
            if (saved) { if (!imported.includes(saved.id)) imported.push(saved.id); if (saved.state === "backlog") this.incomingBacklog.add(saved.id); return { imported, existing, partial: true, complete: false }; }
          } catch { /* A failed readback leaves the committed identity unconfirmed. */ }
        }
        return { imported, existing, partial: true, complete: false, unconfirmed: true };
      }
    }
    return { imported, existing, partial: page.partial, complete: !page.partial };
  }

  async splitBacklog(by: PeerId, input: { id: number; revision: number; parts: unknown; reason: string }, opts: { intake?: true } = {}): Promise<{ parent: Task; children: Task[] }> {
    // #334: the hub writes an intake draft's own model split; no other write by the hub passes as a planner. #2252: the admitted conductor splits too.
    const authority = (task?: Pick<Task, "planner">) => { if (!(opts.intake && by === HUB)) this.backlogAuthority(by, task); };
    authority();
    const { id, revision } = input;
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(revision) || revision < 0 || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 1000) throw new PreEffectToolRefusal("split needs an id, revision and bounded reason");
    const reason = input.reason.trim();
    let parts: unknown;
    try { parts = structuredClone(input.parts); } catch { throw new PreEffectToolRefusal("split parts must be cloneable data"); }
    if (!Array.isArray(parts) || parts.length < 2 || parts.length > 8) throw new PreEffectToolRefusal("split needs two to eight parts");
    const rows = parts as Record<string, unknown>[];
    const validate = () => {
      const parent = this.d.board.get(id);
      if (!parent || parent.state !== "backlog" || parent.owner || taskHasStarted(parent) || (parent.planningRevision ?? 0) !== revision || by !== USER && parent.pinned) throw new PreEffectToolRefusal("split changed, pinned or already started");
      // #1176: children are unmarked cards an agent could take, so an agent's split would turn person-only work into agent work. Checked here, which runs before the screen and again after it, and in the board's transaction.
      if (by !== USER && parent.needsPerson) throw new PreEffectToolRefusal(PERSON_RUN_SPLIT);
      const release = parent.release == null ? undefined : this.d.board.release(parent.release);
      if (parent.release != null && (!release || ["shipped", "dropped"].includes(release.state) || by !== USER && release.state === "frozen")) throw new PreEffectToolRefusal("split release scope is frozen or final");
      authority(parent);
      // #334: the hub writes a split only into a draft that is still a draft. Both validations run (before and after the awaited screen), and the board asks again in its transaction.
      if (opts.intake && by === HUB && !parent.draft) throw new PreEffectToolRefusal("split changed, pinned or already started");
      const profile = parent.profile ?? "dev";
      const drafts = rows.map((part, index) => {
        if (!part || typeof part !== "object" || Array.isArray(part) || Object.keys(part).some(key => !["title", "detail", "class", "refs", "plan", "after", "afterParts"].includes(key)) || typeof part.title !== "string" || !part.title.trim() || part.title.length > 300 || part.detail !== undefined && (typeof part.detail !== "string" || part.detail.length > 8000) || part.class !== undefined && typeof part.class !== "string") throw new PreEffectToolRefusal("invalid split part");
        const given = part.class ?? parent.profileClass ?? parent.class;
        const storedProfile = !parent.profile ? "dev" : profile === (this.d.profile ?? "dev") ? this.d.profileData ?? profile : profile;
        let cls: TaskClass;
        try { cls = part.class === undefined ? parent.class : profileClass(given as string, storedProfile); } catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
        const after = part.after ?? [], afterParts = part.afterParts ?? [];
        if (!Array.isArray(after) || after.length > 64 || after.some(dep => !Number.isSafeInteger(dep) || dep <= 0) || new Set(after).size !== after.length || !Array.isArray(afterParts) || afterParts.length > 8 || afterParts.some(dep => !Number.isSafeInteger(dep) || dep < 0 || dep >= index) || new Set(afterParts).size !== afterParts.length) throw new PreEffectToolRefusal("split dependencies must name existing tasks or earlier parts");
        const deps = [...new Set([...(parent.deps ?? []), ...after as number[]])], pending = [...deps], seen = new Set<number>();
        const direct = afterParts.length ? deps.filter(dep => !parent.deps?.includes(dep)) : deps;
        if (direct.length + afterParts.length > 64) throw new PreEffectToolRefusal("split child dependencies exceed the 64-edge cap");
        while (pending.length) { const dependency = pending.pop()!; if (dependency === id) throw new PreEffectToolRefusal("split dependency reaches its parent"); if (seen.has(dependency)) continue; seen.add(dependency); const task = this.d.board.get(dependency); if (!task) throw new PreEffectToolRefusal("split dependency is missing"); pending.push(...(task.deps ?? [])); }
        const refs = part.refs === undefined ? parent.refs : cleanRefs(part.refs), plan = cleanPlan(part.plan, storedProfile, (this.d.sdlc?.config().mode ?? "off") !== "off");
        // #1161: a part's plan sources are registered ids, as at propose and accept (#1144); refused before any screen or board write.
        this.validatePlanSources(plan);
        const draft = { title: part.title.replace(/\s+/g, " ").trim(), detail: part.detail as string | undefined ?? "", class: cls, refs, plan, deps, afterParts: afterParts as number[], ...(parent.role && cls === parent.class ? { role: parent.role } : {}), ...(parent.profile ? { profile: parent.profile, profileClass: given as string, ...(parent.profile === "dev" ? { customProfile: true as const } : {}) } : {}) };
        const fields: PlanningFields = {};
        for (const key of ["priority", "release", "plannedStart", "due"] as const) if (parent[key] !== undefined) fields[key] = parent[key];
        if (parent.needsPerson) fields.needsPerson = true; // #1176: only the person gets here (above), and each child of a person-run leg is a person-run leg until the person says otherwise
        return { ...draft, fields };
      });
      return { parent, drafts };
    };
    const initial = validate(), screening = this.screenOn();
    const initialPrivacy = initial.drafts.map(part => this.signalsFor({ ...part, detail: [part.detail, planText(part.plan)].join("\n") }).filter(signal => signal === "pii" || signal === "pii_path"));
    const initialPrivate = initialPrivacy.map(signals => this.isPii({ signals })), initialParentPrivate = this.isPii(initial.parent);
    const initialParentPrivacy = initial.parent.signals.filter(signal => signal === "pii" || signal === "pii_path");
    const initialReasonPrivate = initialParentPrivate || !this.nameable(reason);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const attempt = Promise.all([
      Promise.all(initial.drafts.map((part, index) => screening && !initialParentPrivate && !initialPrivate[index] ? this.screenCall(screenText({ title: part.title, detail: part.detail, plan: part.plan })) : undefined)),
      this.withholds("note", reason, initial.parent),
    ]);
    let screened: Awaited<typeof attempt>;
    try { screened = await Promise.race([attempt, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new PreEffectToolRefusal("split screening request deadline exceeded")), BACKLOG_SPLIT_SCREEN_TIMEOUT_MS); })]); }
    finally { if (deadline !== undefined) clearTimeout(deadline); }
    authority(); // #455: a person may have moved the planner while the screen ran
    const [screenedVerdicts, withheld] = screened, current = validate();
    const finalSignals = current.drafts.map(part => this.signalsFor({ ...part, detail: [part.detail, planText(part.plan)].join("\n") }));
    const deterministicPrivate = finalSignals.map((signals, index) => initialPrivate[index] || this.isPii({ signals }));
    const verdicts = screenedVerdicts.map((verdict, index) => deterministicPrivate[index] ? undefined : verdict);
    const inherited = current.drafts.map((_part, index) => (initialParentPrivate || this.isPii(current.parent)) && !deterministicPrivate[index]);
    const drafts = current.drafts.map((part, index) => ({ ...part, ...(screening ? { screeningNote: inherited[index] ? "pii: inherited" : this.screenNote(verdicts[index]) } : {}), signals: [...new Set([...initialPrivacy[index]!, ...initialParentPrivacy, ...finalSignals[index]!, ...current.parent.signals.filter(signal => ["pii", "pii_path", "urgent"].includes(signal)), ...(verdicts[index] && verdicts[index]!.label !== "clear" ? ["pii"] : [])])] }));
    for (const draft of drafts) this.warmRepository(draft);
    // #334: the hub's intake split is only for a draft; the board asks for it again inside its transaction (a flag set for exactly this write, never left on).
    this.d.board.requireDraftForNextSplit = opts.intake === true && by === HUB;
    const result = this.d.board.splitBacklog(id, by, revision, drafts, reason, withheld || initialReasonPrivate || this.isPii(current.parent) || !this.nameable(reason));
    if (this.d.coordination) {
      const mode = this.d.coordination();
      for (const child of result.children) this.coordinationModes.set(child.id, mode);
    }
    for (const [index, child] of result.children.entries()) {
      this.incomingBacklog.add(child.id);
      if (screening) { this.recordScreen(child.id, "task", verdicts[index], inherited[index]); if (verdicts[index]?.label === "unknown") this.releaseNotice(`task #${child.id}: the PII screen gave no verdict (${verdicts[index]!.miss}); it is handled as a PII task`); }
    }
    this.planningRecorded({ by, task: id, fields: ["split", "deps"], revision: result.parent.planningRevision! });
    return result;
  }

  /**
   * The draft and every open draft card split from it, at any depth, parent first. A planner may split an intake child again before approval, and
   * the grandchildren inherit the mark, so the walk follows `deps` through draft cards only: a dependency on ordinary work is never followed.
   */
  private intakeFamily(id: number): Task[] {
    const root = this.d.board.get(id);
    if (!root || !root.draft || root.state !== "backlog") throw new PreEffectToolRefusal(`task #${id} is not an open intake draft`);
    const family: Task[] = [root], seen = new Set([root.id]);
    for (let next = 0; next < family.length; next++) {
      for (const dep of family[next]!.deps ?? []) {
        if (seen.has(dep)) continue;
        const child = this.d.board.get(dep);
        if (!child || !child.draft || child.state !== "backlog") continue;
        seen.add(dep); family.push(child);
      }
    }
    return family;
  }

  /**
   * #334 (#511a): the person's request becomes one parent draft, a backlog card that nothing offers or pulls. A planner is asked to split it with
   * `hub_backlog_split`; with none, or for a request that is PII, the hub's model proposes the split and the hub writes it. A split that does not
   * validate leaves the draft whole, with the reason on its history.
   */
  async intake(by: PeerId, input: { text: unknown; sources?: unknown }): Promise<{ draft: Task; children: Task[]; split: "planner" | "hub" | "unsplit"; reason?: string }> {
    if (by !== USER) throw new PreEffectToolRefusal("intake is a console command");
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text || text.length > INTAKE_MAX_TEXT) throw new PreEffectToolRefusal(`intake needs a request of 1 to ${INTAKE_MAX_TEXT} characters`);
    const given = input.sources ?? [];
    if (!Array.isArray(given) || given.length > INTAKE_MAX_SOURCES || given.some(id => typeof id !== "string" || !SOURCE_ID.test(id)) || new Set(given).size !== given.length) throw new PreEffectToolRefusal(`sources: at most ${INTAKE_MAX_SOURCES} distinct src:<16 hex> ids`);
    const sources = given as string[];
    for (const id of sources) if (!this.d.intake?.sourceKnown(id)) throw new PreEffectToolRefusal(`unknown source ${id}; register it with ahub source add`);
    const title = `Intake: ${text.split("\n")[0]!.replace(/\s+/g, " ").trim().slice(0, 80)}`;
    let draft = await this.propose(USER, { title, detail: intakeDetail(text, sources), class: "plan", backlog: true, draft: true });
    this.incomingBacklog.delete(draft.id);
    const priv = this.isPii(draft);
    const planner = priv ? undefined : this.taskPlanner(draft).find(peer => this.d.bus.isRostered(peer) && this.d.bus.peers.has(peer) && this.d.bus.stateOf(peer) !== "offline");
    if (planner) {
      const body = plannerRequestBody({ id: draft.id, revision: draft.planningRevision ?? 0, text: parseIntakeDetail(String(this.publicView(draft).detail)).text, sources });
      try {
        if (this.d.bus.publish(newEnvelope(HUB, sanitize(body), { to: [planner], kind: "task", refs: { task: String(draft.id), taskRecipient: "planner" } })).includes(planner)) return { draft, children: [], split: "planner" };
      } catch { /* the planner is not reachable: the hub model takes it */ }
    }
    return { ...(await this.intakeByHub(draft, text, sources, priv)), draft: this.d.board.get(draft.id) ?? draft };
  }

  /** The hub model's split of a draft, validated against the profile's `hub_backlog_split` parts schema and written through `splitBacklog`. */
  private async intakeByHub(draft: Task, text: string, sources: string[], priv: boolean): Promise<{ children: Task[]; split: "hub" | "unsplit"; reason?: string }> {
    const unsplit = (reason: string) => { this.d.board.update(draft.id, HUB, "intake unsplit", {}, reason); return { children: [], split: "unsplit" as const, reason }; };
    if (!this.d.intake) return unsplit("no planner is attached and the hub has no model for a split");
    // A request that is PII goes only to a model reached on campus; without one it stays whole for the person.
    if (priv && !(await this.d.triage?.onCampus().catch(() => false))) return unsplit("the request is PII and no on-prem model was reached");
    let raw: string | undefined;
    try { raw = await this.d.intake.split(intakeSystemPrompt(Object.keys(profileData(this.d.profileData ?? this.d.profile ?? "dev").classes), this.d.intake.partsSchema()), intakeUserMessage(text, sources), { campusOnly: priv }); } catch { raw = undefined; }
    const parsed = parseIntakeSplit(raw, this.d.intake.partsSchema(), sources);
    if ("error" in parsed) return unsplit(parsed.error);
    const current = this.d.board.get(draft.id);
    if (!current || !current.draft || current.state !== "backlog") return unsplit("the draft changed while the model answered");
    try {
      const result = await this.splitBacklog(HUB, { id: draft.id, revision: current.planningRevision ?? 0, parts: parsed.parts, reason: "intake: split by the hub model" }, { intake: true });
      return { children: result.children, split: "hub" };
    } catch (error) { return unsplit(`the split was refused: ${error instanceof PreEffectToolRefusal ? sanitize(error.message).slice(0, 200) : "the board refused it"}`); }
  }

  /** #334: the person approves a draft; it and its children leave draft and follow the normal backlog pull. */
  async approveIntake(by: PeerId, id: unknown): Promise<Task[]> {
    if (!this.personOrConductor(by)) throw new PreEffectToolRefusal("intake approval is a console command");
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new PreEffectToolRefusal("id must be a positive task number");
    const family = this.intakeFamily(id);
    let approved: Task[];
    try { approved = this.d.board.approveDrafts(family.map(task => task.id), by, by === USER ? "intake approved by the person" : `intake approved by the conductor ${by}`); }
    catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    for (const task of approved) this.incomingBacklog.add(task.id);
    this.releaseNotice(`intake draft #${id} approved: ${approved.length} backlog card${approved.length === 1 ? "" : "s"}`);
    return approved;
  }

  /** #334: the person discards a draft; it and its children are cancelled through `cancel`. */
  async discardIntake(by: PeerId, id: unknown): Promise<Task[]> {
    if (by !== USER) throw new PreEffectToolRefusal("intake discard is a console command");
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new PreEffectToolRefusal("id must be a positive task number");
    const cancelled: Task[] = [];
    for (const task of this.intakeFamily(id)) cancelled.push(await this.cancel(task.id, USER, { reason: "intake draft discarded by the person" }));
    return cancelled;
  }

  /** Release assignment changes no execution role, dependency, reservation or state. */
  async assignRelease(by: PeerId, input: { id: number; revision: number; release: number | null; reason: string }): Promise<Task> { return this.release.assignRelease(by, input); }

  async configureRelease(by: PeerId, input: { id: number; revision: number; hotfix?: unknown; state?: "active"; cut?: number }): Promise<Release> { return this.release.configureRelease(by, input); }

  publicRelease(release: Release): Release { return this.release.publicRelease(release); }

  releaseReport(by: PeerId, id: number) { return this.release.releaseReport(by, id); }

  /** Scope freeze only. This never tags, publishes, upgrades, or authorizes a release. */
  async cutRelease(by: PeerId, input: { id: number; revision: number }): Promise<Release> { return this.release.cutRelease(by, input); }

  async newRelease(by: PeerId, input: { name: string; goal: string; order: number }): Promise<Release> { return this.release.newRelease(by, input); }

  changeRelease(by: PeerId, input: { id: number; revision: number; state?: ReleaseState; plannedStart?: number | null; cut?: number | null; ship?: number | null }): Release { return this.release.changeRelease(by, input); }

  async propose(by: PeerId, input: { title?: string; detail?: string; class?: string; role?: unknown; reason?: unknown; refs?: TaskRefs; plan?: TaskPlan; owner?: PeerId; after?: unknown; urgent?: unknown; needs_network?: unknown; needs_worktree?: unknown; backlog?: unknown; draft?: unknown; goal?: unknown; [HOST_ROADMAP_DRAFT]?: unknown }, external?: GitHubSource, created?: () => void, fence?: (screenedSignals?: readonly string[]) => string | undefined, hostCreatedHook?: (task: Task, context: CreationContext) => void): Promise<Task> {
    let proposalSignals: readonly string[] | undefined;
    const requestCheck = this.requestCheck(by, fence ? () => fence(proposalSignals) : undefined);
    const detail = String(input.detail ?? "");
    if (detail.length > 8000) throw new PreEffectToolRefusal(
      `Task detail is ${detail.length} characters; the limit is 8000 characters. Put the full detail in the spec issue, then retry hub_task_propose with #<issue number> in the title and a short detail so hub_task_spec can read the spec.`,
    );
    const plan = cleanPlan(input.plan, this.d.profileData ?? this.d.profile ?? "dev", (this.d.sdlc?.config().mode ?? "off") !== "off");
    this.validatePlanSources(plan);
    requireLocalTaskPeer(input.owner);
    external = external ? { ...external } : undefined;
    if (external && (!this.personOrConductor(by) || input.backlog !== true)) throw new PreEffectToolRefusal("external intake requires person-owned backlog staging");
    if (input.backlog !== undefined && typeof input.backlog !== "boolean") throw new PreEffectToolRefusal("backlog must be a boolean");
    const backlog = input.backlog === true;
    if (input.draft === true && input[HOST_ROADMAP_DRAFT] === true) {
      // R2 part 2 (#1480): a part the planner or the conductor accepted is held exactly like the person's intake draft. The
      // capability is a host Symbol, so no tool argument can stage a hidden draft, and the caller is rechecked here as well.
      if (!backlog) throw new PreEffectToolRefusal("a held roadmap draft is backlog work");
      if (by !== USER && (!this.d.bus.isRostered(by) || !this.isConfiguredPlanner(by) && !this.configuredManualConductor(by)))
        throw new PreEffectToolRefusal("a held roadmap draft needs the configured planner or the unique conductor; ask the person to accept the part with ahub roadmap decompose --accept");
    } else if (input.draft !== undefined && (input.draft !== true || !backlog || by !== USER)) throw new PreEffectToolRefusal("only the person's intake stages a backlog draft");
    const claiming = !backlog && input.owner === by;
    if (claiming) {
      this.acceptanceCapacity({ id: -1, owner: by, state: "proposed" });
      this.pendingClaims.set(by, (this.pendingClaims.get(by) ?? 0) + 1);
    }
    try {
    if (backlog && input.owner && !this.d.bus.isRostered(input.owner)) throw new PreEffectToolRefusal(`${input.owner} is off roster; add it before reserving work`);
    // Callers are models: a title is one line (it is part of console and hub.log lines), not a document.
    const title = String(input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!title) throw new PreEffectToolRefusal("title is required");
    const goal = input.goal == null || input.goal === "" ? undefined : this.goalFor(by, input.goal);
    // Dependencies can only name tasks that exist, so the new task closes no cycle: nothing can depend on it yet.
    // Callers are models: a missing or null `after` is no dependency, and an id is an integer or a digit string.
    let afterIds: unknown[] = [];
    if (Array.isArray(input.after)) afterIds = input.after;
    else if (input.after != null) afterIds = [input.after];
    const deps: number[] = [];
    for (const v of afterIds) {
      const id = typeof v === "number" || (typeof v === "string" && /^\s*\d+\s*$/.test(v)) ? Number(v) : NaN;
      if (!Number.isInteger(id)) throw new PreEffectToolRefusal(`after: ${JSON.stringify(v)} is not a task id`);
      if (!this.d.board.get(id)) throw new PreEffectToolRefusal(`after: no task #${id}`);
      if (!deps.includes(id)) deps.push(id);
    }
    // An owner for work that waits is reserved (issue #207): routing offers it to that peer first once it is ready.
    const reserved = backlog || this.waitsFor({ deps }).length ? input.owner : undefined;
    const reason = this.proposalReason(input.reason);
    if (reason === "parallel") this.parallelSiblingsDisjoint(by, title, cleanRefs(input.refs), deps);
    const given = input.class === undefined || input.class === "" ? undefined : input.class;
    const profile = this.d.profile ?? "dev";
    let baseGiven: TaskClass | undefined;
    try { if (given !== undefined) baseGiven = profileClass(given, this.d.profileData ?? profile); } catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    const text = { title, detail, refs: cleanRefs(input.refs) };
    // The plan reaches other owners, so a PII pattern in it makes the task a PII task like one in the detail would.
    const screenDetail = [text.detail, text.refs.repo, external?.repo, external?.url].filter(value => value !== undefined && value !== "").join("\n");
    const signals = this.signalsFor({ ...text, detail: [screenDetail, planText(plan)].join("\n"), plan });
    // Urgent work is handed over even when its paused owner's window resets soon (issue #36).
    if (input.urgent === true && !signals.includes("urgent")) signals.push("urgent");
    // #1081: a declared need is a signal like urgent, so routing and every later capability check read the same field. Only an explicit true sets it.
    if (input.needs_network !== undefined && typeof input.needs_network !== "boolean") throw new PreEffectToolRefusal("needs_network must be true or false; omit it when the work needs no network");
    if (input.needs_network === true && !signals.includes("needs_network")) signals.push("needs_network");
    // #1081 (amended AC1): the same for a task worktree. Only an explicit true sets it.
    if (input.needs_worktree !== undefined && typeof input.needs_worktree !== "boolean") throw new PreEffectToolRefusal("needs_worktree must be true or false; omit it when the work needs no task worktree");
    if (input.needs_worktree === true && !signals.includes("needs_worktree")) signals.push("needs_worktree");
    proposalSignals = signals;
    // The PII screen (issue #198) reads the same text before anything else does: until its verdict the task is on no
    // board, in no envelope and before no other model. A pattern match is PII without a call; no verdict is PII too.
    const screening = this.screenOn();
    const screened = screening && !signals.includes("pii") ? await this.screenCall(screenText({ ...text, detail: screenDetail, plan })) : undefined;
    if (screened && screened.label !== "clear") signals.push("pii");
    requestCheck();
    let cls = baseGiven;
    let triaged = false;
    let fenced = false; // a PII task off campus: triage is not asked
    let adecClass = false;
    const adecAsked: TriageClaim = {};
    let adecShadow: { title: string; detail: string; current: TaskClass | undefined; pii: boolean } | undefined;
    if (!cls && this.d.triage) {
      // Signals first: a PII task's text may only go to a model that is reached without leaving the campus network.
      const pii = this.isPii({ signals });
      const reached = !pii || await this.d.triage.onCampus().catch(() => false);
      requestCheck();
      if (reached) cls = await this.d.triage.classify(text.title, text.detail).catch(() => undefined);
      else fenced = true;
      requestCheck();
      // #1936: adec is asked only where the hub's own model was reachable (a PII task off campus asks neither). It never
      // fails the proposal: shadow records its answer, and only a person's enforce switch lets a non-abstaining answer replace the class.
      const adec = reached ? this.d.triage.adec : undefined;
      if (adec && adec.mode !== "off") {
        // Shadow adds no latency: it is asked after the board write below. Only enforce waits, because its answer is the class.
        if (adec.mode === "enforce") {
          const answer = await adec.ask({ title: text.title, detail: text.detail, current: cls, pii }, adecAsked).catch(() => ({} as { cls?: TaskClass }));
          requestCheck();
          if (answer.cls) { cls = answer.cls; adecClass = true; }
        } else adecShadow = { title: text.title, detail: text.detail, current: cls, pii };
      }
      triaged = !!cls;
    }
    // A claim is work the caller will do itself: without a class and a model to name one, it is implementation (#6).
    const defaulted = !backlog && !cls && input.owner === by;
    if (defaulted) cls = "implement";
    if (!cls) throw new PreEffectToolRefusal(`class is required (one of ${CLASSES.join(", ")}); ${fenced ? "the task is handled as PII and the hub's model is not reached on campus, so it was not asked to name one" : "the hub could not name one for you"}`);
    if (claiming) this.acceptanceCapacity({ id: -1, owner: by, state: "proposed" }, 1);
    let selected;
    try { selected = taskRole(input.role, cls, this.d.catalog ?? loadRoleCatalog(this.d.cwd)); }
    catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    const draft = { ...text, class: cls, ...(selected ? { role: selected.id } : {}), ...(reason ? { reason } : {}), ...(profile !== "dev" || given !== undefined && given !== cls || this.d.profileData && this.d.profileData !== projectProfile("dev") ? { profile, profileClass: given ?? cls, ...(profile === "dev" ? { customProfile: true as const } : {}) } : {}) };
    if (external) { const prior = this.d.board.imported(external.repo, external.issue); if (prior) return prior; }
    if (reserved) this.requireCapabilities({ ...draft, signals, ...(external ? { external } : {}) }, reserved);
    this.warmRepository({ refs: draft.refs, plan });
    const repositoryMismatch = !this.isPii({ signals }) && this.repositories.mismatch(draft.refs, plan);
    requestCheck();
    let task = this.d.board.propose(by, { ...draft, plan, ...(external ? { external } : {}), ...(deps.length ? { deps } : {}), ...(reserved ? { reserved } : {}), signals, ...(backlog ? { backlog: true } : {}), ...(input.draft === true ? { draft: true } : {}) }, hostCreatedHook && (inserted => hostCreatedHook(inserted, { screen: !screening ? "off" : screened?.label === "clear" ? "clear" : "other", isPii: this.isPii({ signals }), ...(baseGiven ? { explicitClass: baseGiven } : {}), builtinDev: profile === "dev" && !(this.d.profileData && this.d.profileData !== projectProfile("dev")) })));
    if (repositoryMismatch) this.releaseNotice(`task #${task.id}: refs and plan name different repositories; check refs.repo before editing`);
    if (this.d.coordination) this.coordinationModes.set(task.id, this.d.coordination());
    created?.();
    if (screening) task = this.screenedTask(task, screened);
    task = this.linkOnWrite(task); // #723
    if (goal) this.linkNative(task, goal, by);
    if (triaged) task = this.d.board.update(task.id, "hub", "triaged", {}, adecClass ? `class ${cls} named by adec (inference.triage_adec = enforce)` : `class ${cls} named by the hub's model`);
    // A class adec named never changes, so its label would grade adec with its own answer: that decision is not filed (#2187).
    if (!adecClass) this.d.triage?.adec?.bind(adecAsked, task.id);
    if (adecShadow && this.d.triage?.adec) {
      // The class adec named, or `abstain`, beside the hub's own; never the text. A failure records nothing.
      const shadowTask = task.id, own = cls;
      void this.d.triage.adec.ask(adecShadow, shadowTask).then(answer => {
        if (!answer.cls && !answer.abstain) return; // a down, slow or malformed adec is not an abstention
        this.d.board.update(shadowTask, "hub", "adec shadow", {}, `adec ${answer.cls ?? "abstain"} beside ${own ?? "no class"} (inference.triage_adec = shadow)`);
      }).catch(() => {});
    }
    if (defaulted) task = this.d.board.update(task.id, "hub", "class defaulted", {}, "class implement for a claim without one");
    if (backlog) {
      this.incomingBacklog.add(task.id);
      this.releaseNotice(`task ${this.publicTitle(task)} backlogged by ${by} [${profileTaskLabel(task)}]`);
      return task;
    }
    this.d.notify(`task ${this.publicTitle(task)} proposed by ${by} [${profileTaskLabel(task)}]${task.signals.length ? ` signals: ${task.signals.join(", ")}` : ""}`);
    // Re-read: a dependency approved while triage was awaited looked for its dependents before this row existed.
    const still = this.waitsFor(task);
    if (still.length) {
      this.d.notify(`task ${this.publicTitle(task)} waits for ${still.map((id) => `#${id}`).join(", ")}; it is offered ${task.reserved ? `to ${task.reserved} first ` : ""}once they are approved`);
      return this.d.board.update(task.id, HUB, "blocked", {}, `waits for ${still.map((id) => `#${id}`).join(", ")}`);
    }
    // Naming yourself is a claim: the work is already yours, so no offer comes back to you (paper: Agensh CLAIM, #68).
    return await this.assignOwner(task, by, input.owner ? { candidates: [input.owner], namedOwner: input.owner, claim: input.owner === by } : {});
    } finally {
      if (claiming) {
        const remaining = (this.pendingClaims.get(by) ?? 1) - 1;
        if (remaining) this.pendingClaims.set(by, remaining); else this.pendingClaims.delete(by);
      }
    }
  }

  // Keep the proposal in the triage queue. A backlog pull is not a triage decision.
  private requireHandoffTriage(task: Task): void {
    if (handoffTriage(task, this.d.roles))
      throw new PreEffectToolRefusal(`Task #${task.id} is ${TRIAGE_WAIT}. Check ahub task show ${task.id}.`);
  }

  async returnUntouchedToBacklog(by: PeerId, input: { id: number; revision: number; reason: string; fields?: unknown }): Promise<Task> {
    this.backlogWriteAuthority(by);
    if (!Number.isSafeInteger(input.id) || input.id < 1 || !Number.isSafeInteger(input.revision) || input.revision < 0
      || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 1000) throw new PreEffectToolRefusal("untouched return needs an id, revision and bounded reason");
    let parsed: PlanningFields;
    try { parsed = planningPatch(input.fields); } catch (error) { throw new PreEffectToolRefusal(`${(error as Error).message}; use fields.reserved with an agent peer id or null, or omit fields`); }
    if (Object.keys(parsed).some(key => key !== "reserved")) throw new PreEffectToolRefusal("untouched return fields may contain only reserved; remove every other field, or omit fields");
    const patch: Pick<PlanningFields, "reserved"> = Object.hasOwn(parsed, "reserved") ? { reserved: parsed.reserved } : {};
    const validate = () => {
      const task = this.need(input.id, false, true);
      this.backlogWriteAuthority(by, task);
      this.requireHandoffTriage(task);
      if (!["proposed", "in_progress"].includes(task.state) || (task.planningRevision ?? 0) !== input.revision || taskHasWorkEvidence(task)) throw new PreEffectToolRefusal("work has execution evidence or its planning revision changed");
      if (by !== USER && task.pinned) throw new PreEffectToolRefusal("pinned work requires the person");
      const release = task.release == null ? undefined : this.d.board.release(task.release);
      if (release && (["shipped", "dropped"].includes(release.state) || by !== USER && release.state === "frozen")) throw new PreEffectToolRefusal("settled or frozen release scope cannot return");
      if (Object.hasOwn(patch, "reserved")) {
        if (by !== USER && this.hasPersonReservation(task)) throw new PreEffectToolRefusal("a person's reservation is retained; ask the person to change it");
        const reserved = patch.reserved, definitionOf = this.d.adapterCatalog?.definitionOf ?? builtinDefinitionOf;
        if (reserved && !definitionOf(reserved, this.d.instances?.()) && !this.d.bus.knownPeers().includes(reserved) && !classPolicy(this.d.routing(), task.class)?.peers.includes(reserved)) throw new PreEffectToolRefusal("reserved owner is not a supported or configured peer; choose a peer from ahub status");
        if (reserved && !this.d.bus.isRostered(reserved)) throw new PreEffectToolRefusal("reserved owner is off roster; choose a rostered peer from ahub status or ask the person to update the roster");
        const refusal = reserved && this.reservationRefusal(task, reserved);
        if (refusal) throw new PreEffectToolRefusal(`${refusal} Check the reservation with hub_task_show.`);
        if (reserved) this.requireCapabilities(task, reserved);
      }
      return task;
    };
    const task = validate(), flow = task.history.length;
    const withheld = await this.withholds("note", input.reason, task);
    this.backlogWriteAuthority(by);
    const confirmed = validate();
    if (confirmed.history.length !== flow) throw new PreEffectToolRefusal("task changed during untouched return");
    const capacity = this.capacityBefore(confirmed);
    const returned = this.d.board.update(confirmed.id, by, "backlog returned untouched", { state: "backlog", owner: null, reviewer: null, ...patch }, input.reason.trim(), { ...(withheld ? { withheld: true } : {}) }, flow);
    this.writePlannerNotices(returned, capacity);
    this.offered.delete(confirmed.id);
    this.cohorts.leave(confirmed.id);
    this.withdrawRoleRequest(confirmed, returned, "owner");
    this.withdrawRoleRequest(confirmed, returned, "reviewer");
    this.incomingBacklog.add(confirmed.id);
    this.planningRecorded({ by, task: confirmed.id, fields: ["return", ...Object.keys(patch)], revision: returned.planningRevision ?? 0 });
    await this.releaseHeld(confirmed.owner); // its owner's slot is free (#655)
    return returned;
  }

  /**
   * Person-owned staging only. Flow transitions remain with their existing owners and reviewers.
   * #2252: the configured conductor runs it too, inside its admitted `backlog pull|return` operation, and is the actor the board records.
   */
  async moveBacklog(by: PeerId, id: unknown, pull: boolean): Promise<Task> {
    if (!this.personOrConductor(by)) throw new PreEffectToolRefusal("backlog pull/return is a console command");
    if (typeof pull !== "boolean") throw new PreEffectToolRefusal("pull must be a boolean");
    const n = typeof id === "number" ? id : typeof id === "string" && /^\s*\d+\s*$/.test(id) ? Number(id) : NaN;
    if (!Number.isSafeInteger(n) || n <= 0) throw new PreEffectToolRefusal("id must be a positive task number");
    const task = this.d.board.get(n);
    if (!task) throw new PreEffectToolRefusal(`no task #${n}`);
    if (pull && task.draft) throw new PreEffectToolRefusal(`task #${n} is an intake draft; approve it with ahub intake approve ${n} first`);
    if (task.state !== (pull ? "backlog" : "proposed") || task.owner) throw new PreEffectToolRefusal(`task #${n}: ${pull ? "only backlog may be pulled" : "only ownerless proposed work may return to backlog"}`);
    if (!pull) this.requireHandoffTriage(task);
    if (!pull && taskHasStarted(task)) throw new PreEffectToolRefusal(`task #${n}: started work cannot return to backlog`);
    const pulled = task.history.findLast(entry => entry.event === "backlog pulled" || entry.event === "backlog returned");
    const restoreReservation = !pull && pulled?.planning?.pull && !task.history.slice(task.history.lastIndexOf(pulled) + 1).some(entry => entry.event === "reserved" || entry.planning?.fields.includes("reserved"));
    const capacity = this.capacityBefore(task);
    const next = this.d.board.update(n, by, pull ? "backlog pulled" : "backlog returned", { state: pull ? "proposed" : "backlog", owner: null, reviewer: null, ...(restoreReservation ? { reserved: pulled.planning!.previous.reserved ?? null } : {}) });
    this.writePlannerNotices(next, capacity);
    this.offered.delete(n);
    if (!pull) { this.incomingBacklog.add(n); return next; }
    const waits = this.waitsFor(next);
    if (waits.length) return this.d.board.update(n, HUB, "blocked", {}, `waits for ${waits.map(v => `#${v}`).join(", ")}`);
    // This persisted ready marker also lets a restart offer ownerless work once a peer attaches.
    const ready = this.d.board.update(n, HUB, "ready", {}, "pulled from backlog");
    return this.assignOwner(ready, by);
  }

  /** Where a screened task's `pii` signal came from, on its history and in events (issue #198); no verdict is a console line by id. */
  private screenNote(v: PiiVerdict | undefined): string { return !v ? "pii: regex" : v.label === "clear" ? "clear" : v.label === "pii" ? `pii: screen, ${v.category}` : `pii: unknown, ${v.miss}`; }
  private screenedTask(task: Task, v: PiiVerdict | undefined): Task {
    this.recordScreen(task.id, "task", v);
    if (v?.label === "unknown") this.d.notify(`task #${task.id}: the PII screen gave no verdict (${v.miss}); it is handled as a PII task`);
    const note = this.screenNote(v);
    return this.d.board.update(task.id, HUB, "screened", {}, note);
  }

  /** How often each task was screened again in this hub run. ponytail: in memory, so a restart allows another round. */
  private readonly rescreens = new Map<number, number>();

  /**
   * A task whose screen gave no verdict waits as a PII task (#198). While it is proposed and no peer ever owned it,
   * nothing private was sent anywhere, so the daemon's release timer asks again here: one task per call (the timer runs
   * one at a time), the least tried first, at most RESCREEN_MAX times each in a hub run; text too long for the screen
   * never clears. `clear` lifts the pii signal and routes the task as usual (a named owner is not remembered, a reserved
   * one is offered first as always), `pii` settles it, another unknown changes only the record. A task an owner took
   * (`local`), even one declined back since, keeps its PII path: its notes, summary and decline reason are not screened.
   */
  async rescreen(): Promise<void> {
    if (!this.screenOn()) return;
    const waiting = (t: Task) => {
      const last = [...t.history].reverse().find((h) => h.event === "screened")?.note ?? "";
      return t.state === "proposed" && !t.owner && !t.history.some((h) => h.owner) && t.signals.includes("pii") && last.startsWith("pii: unknown") && last !== "pii: unknown, too long";
    };
    const tries = (t: Task) => this.rescreens.get(t.id) ?? 0;
    const rescreenMax = this.d.rescreenMax?.() ?? RESCREEN_MAX;
    const task = this.d.board.list("proposed").filter((t) => waiting(t) && tries(t) < rescreenMax).sort((a, b) => tries(a) - tries(b))[0];
    if (!task) return;
    this.rescreens.set(task.id, (this.rescreens.get(task.id) ?? 0) + 1);
    const text = screenText(task);
    const v = this.nameable(text) ? await this.screenCall(text) : undefined; // a pattern added since settles it
    const now = this.d.board.get(task.id);
    if (!now || !waiting(now)) return; // taken or moved meanwhile: its verdict stands
    this.recordScreen(task.id, "task", v);
    if (v?.label === "unknown") return;
    if (v?.label !== "clear") return void this.d.board.update(task.id, HUB, "screened", {}, v ? `pii: screen, ${v.category}` : "pii: regex");
    const lifted = this.d.board.update(task.id, HUB, "screened", { signals: now.signals.filter((s) => s !== "pii") }, "clear, screened again");
    if (this.personUnassigned(lifted)) return;
    this.d.notify(`task ${this.publicTitle(lifted)}: the PII screen cleared it on a second look; it is routed as usual`);
    const still = this.waitsFor(lifted);
    if (still.length) return void this.d.board.update(lifted.id, HUB, "blocked", {}, `waits for ${still.map((id) => `#${id}`).join(", ")}`);
    try {
      await this.assignOwner(lifted, HUB);
    } catch (e) {
      // A saved move whose delivery failed: the console notice was printed where the error was thrown (#297).
      if (!(e instanceof AssignmentUndeliveredError)) throw e;
    }
  }

  /**
   * Open tasks of other owners whose paths overlap this one's. The later claimant settles it with the other owner, so
   * only the new owner reads "settle it"; anyone else learns that the owner was told. PII tasks are left out on both
   * sides: their refs are hidden from cloud peers.
   */
  overlaps(task: Task, forOwner = true, found = this.overlapHits(task)): string {
    const hits = found.map((h) => `#${h.task.id} (owner ${h.task.owner}) on ${this.where(h)}`);
    if (!hits.length) return "";
    if (this.silentFor(task.id)) {
      // A silent cohort (issue #107): the plans are what the owner works from, and nobody negotiates by message.
      const plans = found.map((h) => (planText(h.task.plan) ? `#${h.task.id}'s plan: ${planText(h.task.plan)}` : "")).filter(Boolean);
      const who = forOwner
        ? `Do not message ${found.length > 1 ? "those owners" : "that owner"}: you are in one turn-free cohort, the hub shows you their changes as you work and asks the last of you to finish to check the work against the others.${plans.length ? ` ${plans.join(" | ")}` : ""}`
        : `${task.owner ?? "Whoever takes it"} works alongside without messages (turn-free).`;
      return `Overlaps ${hits.join("; ")}. ${who}`;
    }
    const who = forOwner ? "Settle it with that owner via hub_send before editing those paths." : `${task.owner ?? "Whoever takes it"} is told to settle it.`;
    return `Overlaps ${hits.join("; ")}. ${who}`;
  }

  turnFree = (): boolean => this.d.turnFree?.() ?? false;

  /** Whether `task` is in a silent cohort: its owner works without messages to the other members (issue #107). */
  silentFor = (task: number): boolean => this.turnFree() && !!this.cohorts.of(task)?.silent;

  /** The live silent cohort that makes a message from `from` to `to` cohort coordination (issue #107). */
  silenced = (from: PeerId, to: PeerId) => (this.turnFree() ? this.cohorts.silenced(from, to) : undefined);

  /**
   * What `peer`'s turn-free facts cover (issue #108): for each live cohort in which it still has an open task, the paths
   * every member's task names, the other members' plans, and the task its own writes are reported under. Membership,
   * not open overlap, so the last member to finish still sees the others' final edits. Undefined without such a task.
   */
  factScope = (peer: PeerId): { paths: string[]; plans: { task: number; owner: PeerId; text: string }[]; task?: { id: number; title: string }; since?: number } | undefined => {
    const open = (task: number) => OPEN.includes(this.d.board.get(task)?.state ?? "approved");
    const members = this.cohorts.list().filter((c) => [...c.members.values()].some((m) => m.owner === peer && open(m.task))).flatMap((c) => [...c.members.values()]);
    const tasks = members.flatMap((m) => {
      const t = this.d.board.get(m.task);
      return t && t.owner === m.owner && !this.isPii(t) ? [t] : [];
    });
    const mine = tasks.filter((t) => t.owner === peer && OPEN.includes(t.state));
    if (!mine.length) return undefined;
    const paths = [...new Set(tasks.flatMap((t) => this.places(t).paths))].filter((p) => p !== "." && this.nameable(p));
    const plans = tasks.filter((t) => t.owner !== peer).map((t) => ({ task: t.id, owner: t.owner!, text: planText(t.plan) })).filter((p) => p.text);
    // When the earliest of its tasks was handed over: work from before facts were tracked is not covered.
    const since = Math.min(...mine.map(handedAt));
    return { paths, plans, task: { id: mine[0]!.id, title: mine[0]!.title }, since };
  };

  /** The tasks an overlap text for `task` names: their plans are in it (issue #108). */
  overlapTasks = (task: Task): number[] => this.overlapHits(task).map((h) => h.task.id);

  /** Console detail advice only: no pair persistence, and no private task on either side. */
  symbolOverlaps(task: Task): { task: number; files: string[]; sameFileDifferentSymbols: boolean }[] {
    // A routing-locality opt-out does not make symbol metadata for a marked task public.
    const markedPrivate = (value: Task) => value.signals.includes("pii") || value.signals.includes("pii_path");
    if (markedPrivate(task)) return [];
    return this.overlapHits(task).filter(hit => !markedPrivate(hit.task)).map(hit => ({
      task: hit.task.id,
      files: hit.paths.filter(this.publicMetadataText),
      sameFileDifferentSymbols: this.sameFileDifferentSymbols(task, hit),
    }));
  }

  /**
   * Dashboard warning links (#264): the board's overlap pairs and the live cohorts, as task and peer ids only.
   * Paths, symbols and plans stay out; PII tasks are excluded by the same rules overlapHits applies.
   * ponytail: O(open²) board reads per call, fine at dashboard board sizes; cache by board revision if it ever shows.
   */
  overlapLinks(): { tasks: [number, number]; peers: string[] }[] {
    const links: { tasks: [number, number]; peers: string[] }[] = [];
    const seen = new Set<string>();
    for (const task of this.d.board.list()) {
      if (!OPEN.includes(task.state) || !task.owner || this.isPii(task)) continue;
      for (const hit of this.overlapHits(task)) {
        const pair = [task.id, hit.task.id].sort((a, b) => a - b) as [number, number];
        const key = pair.join(":");
        if (seen.has(key)) continue;
        seen.add(key);
        links.push({ tasks: pair, peers: [...new Set([task.owner, hit.task.owner!])].sort() });
      }
    }
    return links;
  }

  /** The live cohorts as dashboard links (#264): member task ids and their owners, nothing else. */
  cohortLinks(): { tasks: number[]; peers: string[] }[] {
    const links: { tasks: number[]; peers: string[] }[] = [];
    for (const cohort of this.cohorts.list()) {
      const members = [...cohort.members.values()].filter(member => { const task = this.d.board.get(member.task); return task && !this.isPii(task); });
      if (members.length < 2) continue;
      links.push({ tasks: members.map((m) => m.task).sort((a, b) => a - b), peers: [...new Set(members.map((m) => m.owner))].sort() });
    }
    return links;
  }

  /** While a gone owner's tasks move, its other tasks are about to move too: they are no one to settle with. */
  private releasing: PeerId | undefined;

  /**
   * Notices that only matter while their recipient's task is open (issue #106): envelope id -> recipient and task, the
   * newest 1024. An envelope without a record (another kind, a restart, an evicted record) is delivered as before: its
   * purpose is never guessed from its kind.
   * ponytail: kept in memory, so after a restart such a notice is delivered whatever its task's state; persist the
   * condition if stale notices after restarts show up.
   */
  private readonly conditional = new Map<string, { peer: PeerId; task: number; tasks?: number[]; states: Task["state"][] }>();

  /**
   * Publish a notice about `task`, which only matters to `to` while that task is in one of `states` for it (issue
   * #106): open work by default; the conflict notices of #91 count a task in review too.
   */
  /**
   * #713: the completed-change notice of task `done` for one recipient, about all of its tasks in `about`. It stays relevant while any of them is still open for the
   * recipient, and carries `completedFor` so the bus replaces an earlier queued notice for the same `done` task and recipient.
   */
  whileOpenFor(to: PeerId, done: number, about: number[], body: string): void {
    requireLocalTaskPeer(to);
    const env = newEnvelope(HUB, body, { to: [to], kind: "task", refs: { task: String(about[0]), taskRecipient: "owner", completedFor: done } });
    this.conditional.set(env.id, { peer: to, task: about[0]!, tasks: about, states: OPEN });
    if (this.conditional.size > 1024) this.conditional.delete(this.conditional.keys().next().value as string);
    this.d.bus.publish(env);
  }

  whileOpen(to: PeerId, task: number, body: string, states: Task["state"][] = OPEN): void {
    requireLocalTaskPeer(to);
    const env = newEnvelope(HUB, body, { to: [to], kind: "task", refs: { task: String(task), taskRecipient: "owner" } });
    this.conditional.set(env.id, { peer: to, task, states });
    if (this.conditional.size > 1024) this.conditional.delete(this.conditional.keys().next().value as string);
    this.d.bus.publish(env);
  }

  /**
   * Whether a queued envelope still matters to `peer`; the bus asks per recipient at delivery (issue #106). False only
   * for a recorded notice to this peer whose task is gone, has another owner, or left the states it was about.
   */
  relevant = (peer: PeerId, env: Envelope): boolean => {
    if (env.from === HUB && env.kind === "task" && env.refs?.backlog) {
      const ids = env.refs.backlog;
      if (!Array.isArray(ids) || !ids.length || ids.length > 64 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) return false;
      const current = ids.filter(id => {
        const task = this.d.board.get(id);
        return task?.state === "backlog" && this.taskPlanner(task).includes(peer);
      });
      if (current.length !== ids.length || !this.d.roles?.[peer]?.includes("planner") || !this.d.bus.isRostered(peer)) {
        this.addPlannerBacklog(peer, current);
        for (const id of ids) {
          const task = this.d.board.get(id);
          if (task?.state === "backlog" && !this.taskPlanner(task).includes(peer)) {
            for (const recipient of this.taskPlanner(task)) this.addPlannerBacklog(recipient, [id]);
          }
        }
        return false;
      }
      return true;
    }
    if (env.from === HUB && env.refs?.task) {
      const task = this.d.board.get(Number(env.refs.task));
      if (env.kind === "task" && env.refs.taskOffer !== undefined && task?.owner === peer && this.studyDispatchReason(task, peer)) {
        // The bus discards a false verdict for good and cannot hold the envelope. Remember the owner it was for (on the board, so it survives a restart), so approving the study again offers the retained task afresh.
        try { this.d.board.recordResearchDroppedOffer(task.id, peer); }
        catch (e) { this.releaseNotice(`task ${this.publicTitle(task)}: could not record the dropped study offer: ${e instanceof Error ? e.message : String(e)}`); }
        return false;
      }
      // #1176: an offer queued before the card was marked is dropped at delivery, not handed to the agent.
      if (env.kind === "task" && env.refs.taskOffer !== undefined && task?.needsPerson && task.owner === peer) return false;
      if (env.refs.taskRecipient === "conductor") return !!task && !this.isPii(task) && handoffTriage(task, this.d.roles) === peer;
      if (task?.state === "cancelled") return env.kind === "task" && typeof env.refs.taskCancelled === "number" && env.refs.taskCancelled === task.cancelled?.flowRevision;
      if (env.refs.taskRecipient === "planner") return !!task && this.taskPlanner(task).includes(peer);
      if (env.refs.planReview !== undefined) return !!task && !isClosedTaskState(task.state) && (task.planningRevision ?? 0) === env.refs.planReview
        && this.plannerHolders().includes(peer) && this.planAuthor(task) !== peer && Number.isSafeInteger(env.refs.planReviewFlow)
        && !task.history.slice(env.refs.planReviewFlow).some(entry => entry.event === "plan reviewed");
    }
    const c = this.conditional.get(env.id);
    if (!c || c.peer !== peer) return true;
    // A notice about several of the recipient's tasks matters while any one of them is still open for it (#713).
    return (c.tasks ?? [c.task]).some((id) => { const t = this.d.board.get(id); return !!t && t.owner === peer && c.states.includes(t.state); });
  };

  /** Whether a model-written name may be shown to other peers and in the log: one matching a PII pattern may be PII. */
  nameable = (t: string): boolean => !this.isPii({ signals: detectSignals({ title: "", detail: t, refs: {} }, this.d.routing(), this.d.cwd) });

  /**
   * Model-written free text about an ordinary task (a done summary, a review note with its unmet items, a handoff)
   * that matches a PII pattern stays on this machine (#69): every peer gets a stub, `local` too, which handles an
   * ordinary task's turn like any other (gateway off campus allowed, memory capture on). The board keeps the text for
   * `ahub task show`. A PII task's messages are private already. `withheld`: the PII screen did not clear it (#198).
   */
  private screen(task: Task, text: string, what: string, to: PeerId | null | undefined, withheld = false): string {
    if (!text || this.isPii(task) || to === USER || (!withheld && this.nameable(text))) return text;
    this.d.notify(`task #${task.id}: the ${what} was withheld from ${to ?? "a peer"} (${this.whyWithheld(text)})`);
    return `[${what} withheld: ${this.whyWithheld(text)}; ahub task show ${task.id}]`;
  }

  /** Where two tasks meet: shared paths, then shared symbols, leaving out any name that matches a PII pattern. */
  private where(hit: { paths: string[]; symbols: string[] }): string {
    const shown = [...hit.paths.filter(this.nameable), ...hit.symbols.filter(this.nameable).map((s) => `symbol ${s}`)];
    return shown.length ? shown.join(", ") : "a path whose name is withheld (it matches a PII pattern)";
  }

  /**
   * Paths from refs and plan, symbols from the plan: the places a task says it touches (issue #31). Models write paths
   * absolute or relative: one inside the project is compared in its project-relative spelling.
   */
  private warmRepository(task: Pick<Task, "refs" | "plan">): void {
    const scope = this.repositories.scope(task.refs);
    if (scope !== this.repositories.project) for (const path of [...(task.refs.paths ?? []), ...(task.plan?.paths ?? [])]) this.repositories.relativePath(scope, path);
  }

  private places(task: Task): { repositoryKey: string; paths: string[]; symbols: string[] } {
    const scope = this.repositories.scope(task.refs);
    const paths = [...(task.refs.paths ?? []), ...(task.plan?.paths ?? [])].map((p) => scope === this.repositories.project ? this.projectPath(p) : normPath(this.repositories.relativePath(scope, p)));
    const symbols = [
      ...(task.plan?.symbols ?? []).map(normalizePlanSymbol),
      ...(task.plan?.sections ?? []).map(v => `section ${v}`),
      ...(task.plan?.sources ?? []).map(v => `source ${v}`),
    ];
    return { repositoryKey: scope.key, paths: [...new Set(paths)], symbols: [...new Set(symbols)] };
  }

  private roots?: string[];
  private projectPath(p: string): string {
    if (!isAbsolute(p)) return normPath(p);
    if (!this.roots) {
      let real = this.d.cwd;
      try { real = realPath(this.d.cwd); } catch { /* compared as given */ }
      this.roots = [...new Set([this.d.cwd, real])];
    }
    for (const root of this.roots) {
      const r = relative(root, p);
      if (!r.startsWith("..") && !isAbsolute(r)) return normPath(r || ".");
    }
    return p;
  }

  private overlapHits(task: Task): { task: Task; paths: string[]; symbols: string[] }[] {
    const mine = this.places(task);
    if ((!mine.paths.length && !mine.symbols.length) || this.isPii(task)) return [];
    return this.d.board.list().flatMap((t) => {
      if (t.id === task.id || !t.owner || t.owner === task.owner || t.owner === this.releasing || !OPEN.includes(t.state) || this.isPii(t)) return [];
      const theirs = this.places(t);
      if (mine.repositoryKey !== theirs.repositoryKey) return [];
      const paths = task.profile && t.profile && (task.plan?.sections?.length && t.plan?.sections?.length) ? [] : mine.paths.filter((p) => theirs.paths.some((q) => samePlace(p, q)));
      const symbols = mine.symbols.filter((x) => theirs.symbols.some((y) => symbolsOverlap(x, y)));
      // #2002 S5: the append-only changelog is not a collision. When it is the only shared path, no notice is sent to either owner; a shared
      // source path, or any shared symbol, still is.
      if (!symbols.length && paths.length && paths.every((path) => CHANGELOG_ONLY.test(path))) return [];
      return paths.length || symbols.length ? [{ task: t, paths, symbols }] : [];
    });
  }

  /** The console notice and the telemetry record of an overlap; the two are counted against each other (issue #40). */
  private announceOverlap(task: Task, hits: ReturnType<Tasks["overlapHits"]>): void {
    this.d.notify(`task ${this.publicTitle(task)} (${task.owner}): ${this.overlaps(task, false, hits)}`);
    this.d.recordOverlap?.(task.id, task.owner!, hits.map((h) => ({ task: h.task.id, owner: h.task.owner!, paths: h.paths.filter(this.nameable), ...(h.symbols.length ? { symbols: h.symbols.filter(this.nameable) } : {}) })));
  }

  /**
   * The earlier owners hear of an overlap on their next delivery, costing them no turn; the newcomer settles it (#6).
   * Its plan rides along, so they know what it will touch (issue #31).
   */
  private tellEarlierOwners(task: Task, hits = this.overlapHits(task)): void {
    if (!task.owner || !this.d.tell) return;
    const plan = planText(task.plan);
    for (const hit of hits) {
      if (hit.task.owner === USER || hit.task.owner === HUB) continue;
      const how = this.silentFor(task.id) ? `do not message ${task.owner}: you are in one turn-free cohort and the hub shows you its changes as you work` : `${task.owner} is told to settle it`;
      this.d.tell(hit.task.owner!, noteLine(HUB, "finding", `task #${task.id} (owner ${task.owner}) now overlaps your #${hit.task.id} on ${this.where(hit)}; ${how}${plan ? `. Its plan (full: hub_task_list): ${plan}` : ""}`));
    }
  }

  /**
   * An owner offline past the limit loses its open tasks back to routing, through the same path a budget pause uses.
   * Only when some other peer can take a task: with nobody to hand it to, it stays with its owner.
   */
  async releaseFromGone(peer: PeerId, minutes: number): Promise<{ id: number; title: string; to: PeerId | null }[]> {
    requireLocalTaskPeer(peer);
    const moved: { id: number; title: string; to: PeerId | null }[] = [];
    const why = `owner ${peer} offline for ${minutes} min`;
    const ids = this.d.board.statusTasks().filter((t) => t.owner === peer && OPEN.includes(t.state)).map((t) => t.id);
    this.releasing = peer;
    try {
      for (const id of ids) {
        // Awaits run between tasks (briefs, memory): re-read, and stop for anything that changed meanwhile.
        const task = this.d.board.get(id);
        if (!task || task.owner !== peer || !OPEN.includes(task.state) || this.d.bus.stateOf(peer) !== "offline") continue;
        if (!assign(task, this.states(), this.d.routing(), { routeUnavailable: this.routeUnavailable(task), exclude: [...this.excluded(task), peer], excludeOwners: this.plannerPullRecord(task)?.pull ? this.plannerFull(task) : [], ...this.health() }).owner) continue;
        try {
          const back = task.state === "in_progress" ? this.d.board.update(task.id, HUB, "released", { state: "proposed" }, why) : task;
          const next = await this.assignOwner(back, HUB, { exclude: [peer], event: "reassigned", reason: "offline", note: why });
          if (this.ownOwnerMove(back, next, HUB, "reassigned")) moved.push({ id: task.id, title: this.publicTitle(task), to: next.owner });
          // The gone owner hears it on its next delivery, if it comes back mid-work.
          if (next.owner && next.owner !== peer) this.d.tell?.(peer, noteLine(HUB, "decision", `task #${task.id} moved to ${next.owner} while you were offline; stop working on it`));
        } catch (e) {
          if (e instanceof AssignmentUndeliveredError) {
            // The move is fact for the board, so it is fact here too: record it, and tell the gone owner to stop
            // (the console notice was printed where the error was thrown) (#297).
            moved.push({ id: task.id, title: this.publicTitle(task), to: e.task.owner });
            if (e.task.owner && e.task.owner !== peer) this.d.tell?.(peer, noteLine(HUB, "decision", `task #${task.id} moved to ${e.task.owner} while you were offline; stop working on it`));
          } else this.d.notify(`task ${this.publicTitle(task)}: could not be released from ${peer}: ${(e as Error).message}`);
        }
      }
    } finally {
      this.releasing = undefined;
    }
    return moved;
  }

  /** Same code as assignment, without doing it. `routing`: a candidate policy to explain under (the settings preview, #269). */
  explain(target: number | { title: string; detail?: string; class: TaskClass; refs?: TaskRefs }, routing: Routing = this.d.routing()): string[] {
    const workflow = this.d.sdlc?.config().workflow === "gsd-lite" ? [`criteria checklist required on every task (retired gsd-lite setting, ${this.d.sdlc.config().mode}); board dependencies authoritative`] : [];
    if (typeof target === "number") {
      const task = this.d.board.get(target);
      if (!task) throw new Error(`no task #${target}`);
      if (isClosedTaskState(task.state)) return [...workflow, `task ${this.publicTitle(task)} (${task.state}): closed; not routed`];
      const planned = task.state === "backlog" && !!task.reserved || this.plannerPullRecord(task)?.pull === true;
      const held = [...this.declineHolds(task)].filter(([, hold]) => hold === "capacity").map(([peer]) => peer);
      const a = planned ? this.plannerAssignment(task, true, routing)
        : assign(task, this.states(), routing, { exclude: this.excluded(task), waitsFor: this.waitsFor(task), ...this.weights(task.class, task) });
      // The split trace is for the pair the record is about: the task's owner when it has one (issue #109).
      return [...workflow, `task ${this.publicTitle(task)} (${task.state}, owner ${task.owner ?? "none"}${task.reserved ? `, reserved for ${task.reserved}` : ""})`, ...(task.profileClass ? [`profile class ${profileTaskLabel(task)}`] : []), ...(task.role ? [`task role ${task.role} (guidance only)`] : []), "if it were assigned now:", ...a.trace.map(line => held.some(peer => line.includes("candidate " + peer + ":")) ? line.replace("excluded (declined or replaced)", "waiting for a capacity change") : line), ...(this.splitShadow(task, task.owner ?? a.owner)?.trace ?? [])];
    }
    const draft = { title: target.title, detail: target.detail ?? "", refs: target.refs ?? {} };
    const signals = this.signalsFor(draft, routing);
    const base = profileClass(target.class, this.d.profileData ?? this.d.profile);
    const trace = [...(this.d.profile && this.d.profile !== "dev" ? [`profile class ${target.class} (base ${base}, ${this.d.profile})`] : []), ...assign({ class: base, signals, ...draft }, this.states(), routing, { ...this.weights(base), routeUnavailable: this.routeUnavailable({ class: base }) }).trace];
    // A draft is not sent to the PII screen (issue #198): a proposal is, and a pii or unknown verdict adds the pii signal.
    return [...workflow, ...(this.screenOn() && !signals.includes("pii") ? [...trace, "pii_screen is on: at proposal a pii or unknown verdict adds signal pii (local only)"] : trace)];
  }

  /** Public read path: every generated line is screened, including profile/config-derived trace fields. */
  publicExplain(target: number | { title: string; detail?: string; class: TaskClass; refs?: TaskRefs }, routing?: Routing): string[] {
    const trace = this.explain(target, routing);
    const holds = Object.entries(this.d.held?.() ?? {}).flatMap(([peer, hold]) =>
      trace.some(line => line.startsWith(`  hold: ${peer}'s queue is held:`)) ? [] : [`${peer} queue: ${hold}`]);
    return [...trace, ...holds].map(line => this.nameable(line) ? line : "[routing explanation withheld: it matches a PII pattern]");
  }

  private reservationRefusal(task: Task, peer: PeerId): string | undefined {
    const hold = this.declineHolds(task).get(peer);
    if (hold === "order") return `${peer} is temporarily excluded by an order decline. Wait for the named prerequisites to settle or revise the order with hub_backlog_plan.`;
    if (hold === "lasting") return `${peer} is excluded from this task (it declined it or was escalated away from it for good). Only a person's ahub task assign lifts the exclusion.`;
    return undefined;
  }

  /** Replay each peer independently. A later capacity refusal cannot erase an earlier order or lasting refusal. */
  private declineHolds(task: Task): Map<PeerId, "lasting" | "order" | "capacity"> {
    const holds = new Map<PeerId, "lasting" | "order" | "capacity">();
    let plan: string | undefined;
    for (const entry of task.history) {
      if (entry.by === USER && entry.owner && ["assigned", "reassigned"].includes(entry.event) && holds.get(entry.owner) !== "lasting") {
        holds.delete(entry.owner);
      }
      if (entry.event === "escalated" && entry.from) holds.set(entry.from, "lasting");
      if (entry.event !== "declined") continue;
      const peer = entry.from ?? entry.by, decline = entry.decline;
      if (holds.get(peer) === "lasting") continue;
      if (!decline) {
        if (!entry.capacity) holds.set(peer, "lasting");
        continue;
      }
      if (decline.incarnation !== declineIncarnation(task)) continue;
      if (decline.class === "capacity") {
        if (holds.get(peer) === "order") continue;
        if (holds.get(peer) === "capacity") holds.delete(peer); // #2383: the peer's newest capacity decline supersedes an older one, whatever plan it was made under
        if (decline.plan !== (plan ??= declinePlanIdentity(task))) continue;
        const left = !decline.accepted.length
          ? decline.departures !== undefined && this.d.board.acceptedDepartures(peer) > decline.departures
          : decline.accepted.some(key => {
            const row = this.d.board.get(Number(key.split(":")[0]));
            return row && (declineIncarnation(row) !== key || !countsAsAccepted(row, peer));
          });
        if (!left) holds.set(peer, "capacity");
      } else if (decline.class === "order") {
        if (decline.order && decline.order !== declineOrderIdentity(task)) continue;
        if (!decline.order || !decline.waitsFor?.length || decline.waitsFor.some(id => {
          const blocker = this.d.board.get(id);
          return !blocker || !["approved", "cancelled"].includes(blocker.state);
        })) holds.set(peer, "order");
      } else holds.set(peer, "lasting");
    }
    return holds;
  }

  private excluded = (task: Task, manualCapacityPeer?: PeerId) =>
    [...this.declineHolds(task)].flatMap(([peer, hold]) => peer === manualCapacityPeer && hold === "capacity" ? [] : [peer]);

  private checkFlowRevision(task: Task, expected: number | undefined, preEffect = false): void {
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0 || task.history.length !== expected)) {
      throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id}: flow revision changed; reload and retry`);
    }
  }

  /** Authorized manual owner removal sticks until a later explicit assignment/reservation, across hub runs. */
  private personUnassigned(task: Task): boolean {
    const manual = (h: HistoryEntry) => h.by === USER || h.conductorManual === true;
    const removed = task.history.findLastIndex((h) => h.event === "unassigned" && manual(h));
    if (removed < 0) return false;
    return !task.history.slice(removed + 1).some((h) => manual(h) && ["assigned", "reassigned", "escalated", "reserved", "backlog pulled"].includes(h.event));
  }

  /**
   * Says on the console and hub.log that routing passed over the reserved owner (#207); returns the history note's suffix.
   * Only news is said: not when the reserved owner is the one the task moves away from, nor once it refused the task for
   * good (its decline or escalation said that).
   */
  private passedOver(task: Task, a: Assignment): string {
    if (!a.unreserved || task.reserved === task.owner || this.excluded(task).includes(task.reserved!)) return "";
    // Before the write, but after the caller's own (a decline's, say): a throwing console fails nothing (#297).
    this.releaseNotice(`task ${this.publicTitle(task)}: its reserved owner ${task.reserved} is passed over (${a.unreserved}); routing proceeds`);
    return `; reserved owner ${task.reserved} passed over: ${a.unreserved}`;
  }

  private noReviewer(): string {
    return "no reviewer named";
  }

  private announceRouting(task: Task, a: Assignment): void {
    if (task.class !== "review" && !task.reviewer) this.d.notify(`task ${this.publicTitle(task)}: ${this.noReviewer()}`);
    const hold = a.owner ? peerEntry(this.d.held?.(), a.owner) : undefined;
    if (hold) this.d.notify(`task ${this.publicTitle(task)}: ${a.owner}'s queue is held (${hold}); the task arrives once the hold is resolved`);
  }

  private assignmentNote(note: string, assignment: Assignment): string {
    const pace = assignment.pace ? `; pace ${Object.entries(assignment.pace.paces).map(([peer, value]) => `${peer}=${value}`).join(", ")} (${assignment.pace.reason})` : "";
    return note + pace;
  }

  /** A later move to another owner means the caller's assignment was superseded, so its success tail is not authoritative. */
  private ownOwnerMove(before: Task, after: Task, by: PeerId, event: string): boolean {
    const moves = (task: Task) => task.history.filter(entry => ["assigned", "reassigned", "escalated", "unassigned"].includes(entry.event));
    const prior = moves(before).length, entries = moves(after).slice(prior), own = entries[0];
    if (!own || own.by !== by || own.event !== event) return false;
    if (own.event === "unassigned") return entries.length === 1;
    return entries.every(entry => entry.owner === own.owner);
  }

  /** `override`: a person's explicit assign, which past refusals do not block and which drops an agent's reservation (#207). */
  private async assignOwner(task: Task, by: PeerId, opts: { current?: () => void; readyReason?: string; withdrawPreviousOffer?: true; conductorManual?: true; queueOverride?: "owner"; candidates?: PeerId[]; namedOwner?: PeerId; event?: string; note?: string; reason?: TaskMoveReason; clearOnFail?: boolean; exclude?: PeerId[]; context?: string; contextWithheld?: boolean; claim?: boolean; override?: boolean; roster?: boolean; planner?: boolean; expectedFlowRevision?: number; refuseNamed?: "pre" | "plain"; plannerPull?: { revision: number; note: string; withheld: boolean; guard: () => void } } = {}): Promise<Task> {
    const instruction = instructedExecution.getStore();
    const delegated = instruction?.taskOperation && instruction.taskId === task.id ? instruction : undefined;
    opts.current?.();
    if (by === HUB && !task.owner && ["backlog", "proposed"].includes(task.state) && plannedStartPending(task, this.d.now?.() ?? Date.now())) throw new PreEffectToolRefusal("planned start is in the future");
    if (task.state === "backlog" && !opts.plannerPull) throw new PreEffectToolRefusal(`task #${task.id}: pull backlog work before assigning it`);
    const triage = handoffTriage(task, this.d.roles);
    if (triage && !(opts.namedOwner && opts.reason === "manual" && (by === USER || by === triage && opts.conductorManual))) {
      if (by !== HUB) throw new PreEffectToolRefusal(`Task #${task.id} is ${TRIAGE_WAIT}. Check ahub task show ${task.id}.`);
      return task;
    }
    const studyReason = this.studyDispatchReason(task, opts.namedOwner);
    if (studyReason) {
      if (delegated || opts.refuseNamed || opts.plannerPull || opts.claim) throw new PreEffectToolRefusal(studyReason);
      if (task.state === "proposed" && !task.owner) this.holdReady(task, "study dispatch", studyReason);
      return task;
    }
    const mode = (this.d.sdlc?.config() ?? sdlcConfig(undefined)).mode;
    let stagedClaimGap: string | undefined;
    if (mode !== "off" && this.isBuildTask(task)) {
      // A self-claim reserves its caller without an offer. Preserve the existing explicit person assignment checks (#1328).
      // Park unowned offers. A decline, offline release or escalation still has its old owner until routing runs.
      const hold = !opts.claim && !opts.override && (!task.owner || opts.refuseNamed) ? this.entryBlocked(task) : undefined;
      if (hold && hold.code !== "plan-unreviewed") {
        const reason = this.entryDiagnostic(task) ?? "spec acceptance required";
        if (delegated && opts.event === "escalated") throw new PreEffectToolRefusal(`cannot escalate task #${task.id}: ${reason}. Check the task with ahub task show ${task.id}`);
        // A spec hold suppresses the offer, while a planner can still request independent review of this revision.
        if (!task.sdlc?.planReview || planRevisionChanged(task, task.sdlc.planReview.planningRevision)) this.requestIndependentPlanReview(task);
        if (opts.refuseNamed && opts.namedOwner) throw new (opts.refuseNamed === "pre" ? PreEffectToolRefusal : Error)(`cannot assign task #${task.id} to ${opts.namedOwner}: ${reason}`);
        if (!task.owner && !this.waitsFor(task).length) this.parkEntry(task, hold);
        return this.d.board.get(task.id) ?? task;
      }
      const gap = task.sdlc?.planReview ? await this.planReviewGap(task) : "plan not reviewed since proposal";
      delegated?.current();
      opts.current?.();
      const current = this.d.board.get(task.id);
      if (opts.withdrawPreviousOffer && !sweepRowCurrent(task, current)) return current ?? task;
      if (!current || !this.ownerAssignmentCurrent(task, current)) {
        if (opts.plannerPull) throw new PreEffectToolRefusal("planner pull changed during admission");
        return current ?? task;
      }
      if (by === HUB && !current.owner && ["backlog", "proposed"].includes(current.state) && plannedStartPending(current, this.d.now?.() ?? Date.now())) throw new PreEffectToolRefusal("planned start is in the future");
      task = current; // Reviewer-only and quiet bookkeeping updates do not supersede ownership authority.
      if (gap) {
        if (delegated && mode === "enforce") throw new PreEffectToolRefusal(`task #${task.id} needs a current plan review before assignment. Ask its planner to record hub_plan_review`);
        this.requestIndependentPlanReview(current);
        const entry = mode === "enforce" ? this.entryDiagnostic(current, gap) ?? `${gap}; planner: hub_plan_review` : `${gap}; planner: call hub_planner_groom then hub_plan_review`;
        if (mode !== "enforce" || !opts.readyReason) this.releaseNotice(`task ${this.publicTitle(current)}: ${entry}`);
        if (mode === "enforce") {
          if (opts.claim && opts.namedOwner === by) stagedClaimGap = gap;
          else {
            if (opts.refuseNamed && opts.namedOwner) throw new (opts.refuseNamed === "pre" ? PreEffectToolRefusal : Error)(`cannot assign task #${current.id} to ${opts.namedOwner}: ${entry}`); // #601, before hold bookkeeping
            // Release a declining or budget-paused owner before parking the replacement for plan review.
            if (opts.clearOnFail && task.owner) {
              opts.current?.();
              task = this.d.board.update(task.id, by, "unassigned", { owner: null }, undefined, {}, task.history.length);
              this.cohorts.leave(task.id);
              this.offered.delete(task.id);
            }
            this.holdReady(task, "build entry", entry, this.entryBlocked(task) ?? { code: "plan-unreviewed" });
            return this.d.board.get(task.id) ?? task;
          }
        }
      }
    }
    const waits = this.waitsFor(task);
    const reservationHold = opts.readyReason && !waits.length ? this.reservedHold(task) : undefined;
    if (opts.readyReason && reservationHold) {
      const ready = this.endEntryEpisode(task, opts.readyReason);
      this.holdReady(ready, opts.readyReason, reservationHold);
      return this.d.board.get(ready.id) ?? ready;
    }
    const plannedMove = opts.planner || this.plannerPullRecord(task)?.pull === true && (by === HUB || opts.roster) && (opts.reason !== "manual" || opts.roster);
    // #1626 A: an owner choice the hub makes on its own never offers a peer that must refuse it. A person's or conductor's explicit assignment, a claim and a roster move stay as they were.
    const hubOffer = !opts.roster && !opts.override && !opts.claim && !opts.namedOwner && !opts.conductorManual && !opts.queueOverride && !opts.plannerPull && this.plannerPullRecord(task)?.pull !== true && opts.reason !== "budget" && opts.reason !== "offline" && (by === HUB || !opts.candidates); // a pause or offline relay moves work that already has an owner, so it is not an offer
    const plannerFull = hubOffer || opts.withdrawPreviousOffer ? this.hubOfferFull(task) : plannedMove ? this.plannerFull(task) : [];
    // A planner explicitly pulling a reserved card keeps #531's manual admission. The persisted hold still governs automatic offers.
    const manualCapacityPeer = opts.plannerPull && by !== HUB && task.reserved === opts.namedOwner ? opts.namedOwner : undefined;
    const escalating = opts.event === "escalated" || opts.reason === "declined" && opts.expectedFlowRevision !== undefined;
    const a = assign(opts.plannerPull ? { ...task, state: "proposed" } : task, this.states(), this.d.routing(), { exclude: [...(opts.override ? [] : this.excluded(task, manualCapacityPeer)), ...(opts.exclude ?? []), ...(opts.event === "escalated" && task.owner ? [task.owner] : [])], excludeOwners: [...plannerFull, ...this.studyExcludedOwners(task)], ...(opts.candidates ? { candidates: opts.candidates } : {}), waitsFor: waits, ...this.weights(task.class, task), ...(opts.namedOwner ? { namedOwner: opts.namedOwner } : {}), // A self-claim hands over no envelope; reviewer admission remains automatic.
      contextOverride: !!(opts.queueOverride || opts.claim),
      ...(opts.queueOverride || opts.claim ? { queueOverride: opts.queueOverride ?? "owner" as const } : {}) });

    if (waits.length) {
      if (delegated) throw new PreEffectToolRefusal(`task waits for dependency approval. Inspect the dependencies with ahub task show ${task.id}`);
      if (opts.plannerPull) throw new PreEffectToolRefusal("planner pull waits for dependency approval");
      this.releaseNotice(`task ${this.publicTitle(task)} waits for ${waits.map((id) => `#${id}`).join(", ")}; it is offered once they are approved`);
      return task;
    }
    const passed = this.passedOver(task, a);
    if (!a.owner) {
      if (delegated && opts.event === "escalated") throw new PreEffectToolRefusal(`no eligible escalation target. Check candidate eligibility with ahub route explain ${task.id}`);
      // An explicit assignment says why the named peer cannot take it, before any write (#601).
      if (opts.refuseNamed && opts.namedOwner) {
        const why = a.refusals?.find(row => row.role === "owner" && row.peer === opts.namedOwner)?.reason ?? "not eligible";
        throw new (opts.refuseNamed === "pre" ? PreEffectToolRefusal : Error)(`cannot assign task #${task.id} to ${opts.namedOwner}: ${why}${/offline|not attached/.test(why) ? "; assign again once it is attached" : ""}`);
      }
      task = this.endEntryEpisode(task, opts.readyReason);
      this.releaseNotice(opts.roster
        ? `task ${this.publicTitle(task)}: ${task.owner} is off roster and no peer can take it; it stays with ${task.owner} in ${task.state}; assign with: ahub task assign ${task.id} <peer>`
        : `task ${this.publicTitle(task)}: no peer can take it (${a.trace.filter((l) => l.includes("skipped")).length} skipped); assign with: ahub task assign ${task.id} <peer>`);
      // Only a decline takes the task away from its owner; a failed console assign or escalation leaves it where it was.
      if (opts.clearOnFail && task.owner) {
        this.cohorts.leave(task.id);
        task = this.d.board.update(task.id, by, "unassigned", { owner: null });
      }
      if (!task.owner && task.state === "proposed") {
        const cause = this.ownerStallCause(task, a, !opts.claim);
        // A named proposal remains bound to that target when pressure clears or its model route recovers.
        this.reportStall(task, cause.kind === "no-eligible-peer" && isNamedRetryCode(cause.code) && opts.namedOwner ? { ...cause, peer: opts.namedOwner } : cause);
      }
      return task;
    }
    const profile = this.d.splitProfile?.(a.owner);
    // A person's explicit assign replaces an agent's reservation (#207). Only a refusal keeps the owner it moves away from
    // out for good: a reviewer's rejections or an escalation by hand, never the hub's own move after a failed delivery.
    const lasting = opts.event === "escalated" && task.owner && (opts.reason === "rejections" || opts.reason === "manual");
    opts.plannerPull?.guard();
    const assignmentNote = this.assignmentNote(`${opts.note ?? `to ${a.owner}`}${passed}`, a);
    const binding = this.plannerBinding(task, a, !!opts.plannerPull);
    const assignmentExtra = { ...(pendingTriage(task) ? { handoffTriage: "released" as const } : {}), ...(binding ? { plannerReason: binding.plannerReason } : {}), ...(profile ? { profile } : {}), ...(opts.reason ? { reason: opts.reason } : {}), ...(lasting ? { from: task.owner! } : {}), ...(opts.conductorManual ? { conductorManual: true as const } : {}) };
    opts.current?.();
    const current = this.d.board.get(task.id) ?? task;
    if (by === HUB && !current.owner && ["backlog", "proposed"].includes(current.state) && plannedStartPending(current, this.d.now?.() ?? Date.now())) throw new PreEffectToolRefusal("planned start is in the future");
    if (triage && (current.history.length !== task.history.length || handoffTriage(current, this.d.roles) !== triage))
      throw new PreEffectToolRefusal(`Handoff triage changed. Check ahub task show ${task.id}.`);
    if (triage) this.acceptanceCapacity({ ...current, owner: a.owner });
    if (opts.withdrawPreviousOffer && !sweepRowCurrent(task, current)) return current;
    if (opts.reason === "idle" && (activeReviewStop(current) || waitingEscalation(current) || this.checkoutBlocked(current, a.owner))) return current;
    if (opts.reason === "budget" && (activeReviewStop(current) || this.checkoutBlocked(current, a.owner))) return current;
    if (escalating) {
      if (!this.sameEscalation(task, current) || activeReviewStop(current)) return current;
      const checked = opts.event === "escalated" ? this.escalationChoices(current)
        : this.escalationChoices(current, opts.candidates ?? [], opts.exclude);
      if (!checked.eligible.includes(a.owner)) return current;
    }
    this.studyDispatchCheck(current, a.owner);
    if (opts.readyReason) this.endEntryEpisode(current, opts.readyReason);
    const reviewer = a.reviewer ?? (current.reviewer === a.owner ? USER : current.reviewer);
    const next = opts.plannerPull
      ? this.d.board.pullAssigned(task.id, by, a.owner, opts.plannerPull.revision, opts.plannerPull.note, opts.plannerPull.withheld, reviewer ?? null, assignmentNote, assignmentExtra, task.history.length, binding)
      : this.d.board.update(task.id, by, opts.event ?? "assigned", { owner: a.owner, reviewer: reviewer ?? null, ...(binding ? { planner: binding.planner } : {}), ...(opts.roster && task.state === "in_progress" ? { state: "proposed" as const } : {}), ...(opts.event === "escalated" ? { rejections: 0, ...(task.state === "changes_requested" ? { state: "in_progress" as const } : {}) } : {}), ...(opts.override && task.reserved ? { reserved: null } : {}) }, assignmentNote, assignmentExtra, opts.expectedFlowRevision);
    this.reviewQuotaTaskChanged(next);
    if (opts.plannerPull) this.planningRecorded({ by, task: next.id, fields: ["pull", "reserved"], revision: next.planningRevision! });
    // What calibration reads (issue #109): routing chose the first owner (no single named candidate, no claim; not an
    // escalation, relay or reassignment of work already begun), and the work overlaps another owner's task not started
    // yet. For the record only. Work routed back to its proposer is left out, as its observations are (by === owner).
    if ((opts.event ?? "assigned") === "assigned" && !opts.claim && opts.candidates?.length !== 1 && a.owner !== by) {
      try {
        const shadow = this.splitShadow(next, a.owner, true);
        if (shadow) this.d.recordSplit?.(next.id, shadow, "routing");
      } catch { /* shadow only: never between the board write and the delivery */ }
    }
    // A claim is its own hand-over: the claimant took the task in the turn it is in, so it is taking it, not busy elsewhere.
    // The cohort record formed just below reads it, and so does `route explain` while that turn lasts.
    if (opts.claim && a.owner === by && this.d.bus.peers.get(by)?.state === "busy") this.sent.set(handOver(next, by), by);
    try {
      // The former owner only needs to be offline until the board commits the reassignment.
      const deliveryAuthority = opts.withdrawPreviousOffer ? undefined : opts.current;
      if (opts.withdrawPreviousOffer && task.owner !== next.owner) {
        this.withdrawRoleRequest(task, next, "owner");
        const offer = task.offer;
        if (offer && offer.owner === task.owner) this.releaseNotice(`task #${next.id}: stale offer withdrawal failed`, () => this.d.bus.withdraw(offer.envelopeId));
      }
      deliveryAuthority?.();
      if (opts.plannerPull && task.offer) {
        const prior = { ...task, owner: task.offer.owner };
        this.withdrawRoleRequest(prior, next, "owner");
        this.releaseNotice(`task #${next.id}: stale offer withdrawal failed`, () => this.d.bus.withdraw(task.offer!.envelopeId));
      }
      if (by === USER && opts.event === "reassigned") this.withdrawRoleRequest(task, next, "owner");
      const hits = this.overlapHits(next);
      this.formCohort(next, hits);
      if (hits.length) {
        this.announceOverlap(next, hits);
        this.tellEarlierOwners(next, hits);
      }
      this.withdrawRoleRequest(current, next, "reviewer");
      this.announceRouting(next, a);
      if (!opts.claim || a.owner !== by) await this.sendTask(next, a, opts.context, this.overlaps(next, true, hits), opts.contextWithheld, deliveryAuthority);
    } catch (e) {
      // Everything between the write and the end of the delivery is in here: the move is fact, and a failure is a
      // delivery failure (#297). The one console notice is printed here, once, for every caller; callers decide
      // control flow by the error type.
      let saved = next;
      try {
        saved = this.d.board.get(task.id) ?? next;
      } catch { /* the write's row is still true */ }
      // Superseded means a later entry that moves or settles the task: another assignment, an unassign, the
      // owner's accept, done, approval, close. Entries that do neither (the hub's quiet bookkeeping, a check
      // result landing during the brief) leave the assignment exactly as undelivered as before: the notice and
      // the typed error stand (#297 Decisions).
      const moves = (entries: Task["history"]) => entries.filter((h) => !QUIET_EVENTS.has(h.event) && !h.event.startsWith("check "));
      if (moves(saved.history).length !== moves(next.history).length) {
        if (e instanceof AssignmentSupersededError) return saved;
        throw e;
      }
      this.releaseNotice(this.undeliveredNotice(saved, e));
      throw new AssignmentUndeliveredError(saved, e);
    }
    // A claim is its own hand-over, with no delivery: its accepted write and its line stay as they were (#297).
    if (opts.claim && a.owner === by) {
      // #481 S1: a claim of build work starts it only from an accepted spec. In enforce the claim stays an assignment
      // (owner set, still proposed); hub_task_accept starts it once the person accepted the spec.
      if (this.specGated(next) && specState(next.sdlc, undefined) === "missing") {
        if (this.d.sdlc?.config().mode === "enforce") { this.releaseNotice(`${this.specText(next, "missing", "blocked")}; the claim stays assigned to ${by}`); return next; }
        this.releaseNotice(this.specText(next, "missing", "advice"));
      }
      if (stagedClaimGap) return next; // An explicit claim may reserve its owner, but no offer or acceptance bypasses review.
      this.studyDispatchCheck(next, by);
      // #1129: a self-claim of write-class work is an accept too, so a hub-sandboxed claimant gets the hub's worktree here, before the write. When the hub cannot make one the claim stays an assignment, like the missing-spec case above: `hub_task_accept` starts it and refuses with the same cause.
      let undoWorktree: (() => void) | undefined;
      try { undoWorktree = this.hubWorktreeFor(next, by); }
      catch (error) {
        if (!(error instanceof PreEffectToolRefusal)) throw error;
        this.releaseNotice(`${error.message}; the claim stays assigned to ${by} and is not started`);
        return next;
      }
      let claimed: Task;
      try { claimed = this.d.board.update(next.id, by, "accepted", { state: "in_progress" }); }
      catch (error) { undoWorktree?.(); throw error; }
      this.captureOwnerAcceptance(claimed);
      claimed = await this.prepareAcceptedWorktree(claimed, by, opts.current ?? this.requestCheck(by));
      this.releaseNotice(`task ${this.publicTitle(claimed)} claimed by ${by}`);
      return claimed;
    }
    return next;
  }

  /** #933: the person, or the configured conductor inside an admitted operation (`TasksDeps.operational` rechecks the role). */
  private personOrConductor(by: PeerId): boolean { return by === USER || this.d.operational?.(by) === true; }

  /** Advice changes by the person or, #933, the task's own owner never change ownership, class or authority. */
  setRole(by: PeerId, id: unknown, raw: unknown): Task {
    if (raw === undefined) throw new PreEffectToolRefusal("name a catalog role id or explicit null to clear it");
    const task = this.need(id, false, true);
    if (by !== USER && task.owner !== by) throw new PreEffectToolRefusal(`task #${task.id} is not yours: an agent changes the catalog role of its own task only`);
    // #933: under review the role is what the reviewer reviews against; only the person changes it then.
    if (by !== USER && task.state === "in_review") throw new PreEffectToolRefusal(`task #${task.id} is in review: only the person changes its catalog role until the verdict`);
    if (isClosedTaskState(task.state)) throw new PreEffectToolRefusal("a closed task's role is historical; propose new work instead");
    let selected;
    try { selected = taskRole(raw === null ? undefined : raw, task.class, this.d.catalog ?? loadRoleCatalog(this.d.cwd)); }
    catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    if (task.role === selected?.id) return task;
    const next = this.d.board.update(task.id, by, "catalog role changed", { role: selected?.id });
    for (const peer of new Set([next.owner, next.state === "in_review" ? next.reviewer : null])) {
      if (!peer || peer === USER) continue;
      this.releaseNotice(`task ${this.publicTitle(next)}: catalog role update delivery unconfirmed`, () => this.d.bus.publish(newEnvelope(HUB,
        `Task #${next.id}: catalog role changed by ${by === USER ? "the person" : by}. ${next.role ? this.roleGuidance(next, peer, peer === next.reviewer) : "Catalog guidance cleared; follow the task's existing plan and requirements."}`,
        { to: [peer], kind: "task", refs: { task: String(next.id), taskRecipient: peer === next.reviewer ? "reviewer" : "owner" }, ...(this.isPii(next) ? { private: true } : {}) })));
    }
    return next;
  }

  /** A self-claim has no assignment envelope; its tool result carries the same bounded guidance. */
  claimRoleGuidance(task: Task, peer: PeerId): string {
    requireLocalTaskPeer(peer);
    // #1129: a claim by a hub-sandboxed peer carries the worktree note as an accept does, since the claim result is all it reads.
    return task.owner === peer && task.state === "in_progress" ? [this.roleGuidance(task, peer), this.worktreeNote(task, peer)].filter(Boolean).join("\n") : "";
  }

  private roleGuidance(task: Task, peer: PeerId, review = false): string {
    if (!task.role) return "";
    if (!review && this.d.sessionRoles?.(peer).includes(task.role)) return `Task role ${task.role} (already in your session guidance).`;
    const role = (this.d.catalog ?? loadRoleCatalog(this.d.cwd)).roles.get(task.role);
    if (role) try { return taskRoleText(role, review); } catch { /* a changed definition cannot break a saved assignment */ }
    return `Task role ${task.role}: definition unavailable or exceeds the task guidance limit; grants no authority.`;
  }

  private ownerAssignmentCurrent(assigned: Task, current: Task): boolean {
    if (current.owner !== assigned.owner) return false;
    const moves = (entries: Task["history"]) => entries.filter((h) => !QUIET_EVENTS.has(h.event) && !h.event.startsWith("check "));
    return moves(current.history).length === moves(assigned.history).length;
  }

  /** `contextWithheld`: the PII screen did not clear a budget hand-off (#198); an escalation's reason is the hub's own words. */
  private async sendTask(task: Task, a: Assignment, context?: string, overlap = "", contextWithheld = false, currentAuthority?: () => void): Promise<void> {
    currentAuthority?.();
    const brief = this.isPii(task) ? undefined : await this.d.briefs?.forTask(task.owner!, task, this.planGuardItems(task)).catch(() => undefined);
    currentAuthority?.();
    const current = this.d.board.get(task.id);
    if (!current || !this.ownerAssignmentCurrent(task, current)) throw new AssignmentSupersededError(current ?? task);
    this.studyDispatchCheck(current, current.owner ?? undefined);
    task = current;
    const pii = this.isPii(task), delivery = { ...a, reviewer: task.reviewer ?? undefined };
    const rejected = task.history.filter((h) => h.event === "changes_requested").map((h) => `- ${h.by}: ${this.screen(task, h.note ?? "", "review note", delivery.owner, h.withheld)}`);
    const handoff = context && !pii ? this.screen(task, context, "handoff", delivery.owner, contextWithheld).slice(0, 3000) : "";
    const facts = [`class ${profileTaskLabel(task)}`, delivery.owner && (this.d.adapterCatalog?.definitionOf ?? definitionOf)(delivery.owner, this.d.instances?.())?.routing?.backendLabel ? `backend ${(this.d.adapterCatalog?.definitionOf ?? definitionOf)(delivery.owner, this.d.instances?.())!.routing!.backendLabel}/${delivery.piBackend ?? "dgx"}` : "", task.refs.paths?.length ? `paths ${task.refs.paths.join(", ")}` : "", task.refs.branch ? `branch ${task.refs.branch}` : "", task.history.findLast(h => OWNERSHIP_EVENTS.has(h.event))?.event === "escalated" && this.reviewHead(task) ? `head ${this.reviewHead(task)}` : "", delivery.reviewer ? `reviewer ${delivery.reviewer}` : task.class === "review" ? "no reviewer" : this.noReviewer()].filter(Boolean).join("; ");
    const plan = planText(task.plan);
    const body = [
      `Task #${task.id} [${profileTaskLabel(task)}] ${task.title}`,
      task.detail,
      `Facts: ${facts}`,
      this.roleGuidance(task, task.owner!),
      plan ? `Plan so far: ${plan}` : "",
      overlap,
      rejected.length ? `Earlier review notes:\n${rejected.join("\n")}` : "",
      brief ?? "",
      // What the previous owner left behind. Peer-written free text: never attached to a PII task.
      handoff ? `Handoff from the previous owner:\n${handoff}` : "",
      task.state === "in_review"
        ? `Ownership moved while this task is already under review. Read it with hub_task_show {id: ${task.id}} and wait for the review verdict; do not accept it or repeat completed work.`
        : `Take it with hub_task_accept {id: ${task.id}, plan: {paths, symbols, signatures, insertion_points}} (what you will change, before you start${pii ? "" : "; owners of overlapping tasks see it"}) or pass with hub_task_decline. When finished: hub_task_done {id: ${task.id}, summary: what changed, why, and the check you ran with its result, refs}.`,
    ].filter(Boolean).join("\n\n");
    // A hand-over the owner takes in a turn of its own (#109, #115): idle before, busy after and not queued, this envelope
    // was in the delivery that started its turn. Busy before, it is queued, or steered into a turn about something else
    // (Codex, Pi); held, it starts no turn yet: neither is taking it.
    const owner = task.owner!;
    const idle = this.d.bus.stateOf(owner) === "idle";
    const env = newEnvelope(HUB, body, { to: [owner], kind: "task", priority: "important", refs: { ...task.refs, task: String(task.id), taskRecipient: "owner", taskOffer: task.history.length }, ...(pii ? { private: true } : {}) });
    currentAuthority?.();
    this.studyDispatchCheck(task, owner);
    this.d.board.recordTaskOffer(task.id, { envelopeId: env.id, owner, assignmentFlowRevision: task.history.length, ...(this.d.offerPullOnly ? { pullOnly: this.d.offerPullOnly(owner) } : {}) }, task.history.length);
    currentAuthority?.();
    this.studyDispatchCheck(task, owner);
    this.d.bus.publish(env);
    if (idle && this.d.bus.stateOf(owner) === "busy" && !this.d.bus.queueIds(owner).includes(env.id)) this.sent.set(handOver(task, owner), owner);
    // #554 H4a: a native owner's task turn is observed, never changed. Fire-and-forget and after the offer, so a down
    // adec costs the evidence, not the delivery.
    const definition = (this.d.adapterCatalog?.definitionOf ?? definitionOf)(owner, this.d.instances?.());
    if (definition && definition.taskModelObservation === true && this.d.taskModel) {
      const generation = this.d.sessionGeneration?.(owner);
      const sessionFresh = generation !== undefined && this.taskModelGenerations.get(owner) !== generation;
      if (generation !== undefined) this.taskModelGenerations.set(owner, generation);
      let pii = true;
      try { pii = this.isPii(task) || this.d.privateTurn?.(owner) === true; } catch { /* a refusing screen keeps the fence closed */ }
      const currentModel = this.d.peerModel?.(owner);
      this.d.taskModel({ task: task.id, cls: task.class, peer: owner, kind: definition.kind, ...(currentModel ? { currentModel } : {}), pii, sessionFresh });
    }
  }

  /** Nobody, the console user included, works on a task before what it waits for is approved. */
  private ready(task: Task, phase: boolean | "completion" = false): void {
    const waits = this.waitsFor(task);
    if (waits.length) throw new (phase === "completion" ? HubGuardRefusal : phase ? PreEffectToolRefusal : Error)(`task #${task.id} waits for ${waits.map((id) => `#${id}`).join(", ")}, not approved yet`);
  }

  /** Ready offers between their cap check and the owner write (#655): task id -> reserved owner whose slot it takes. */
  private readonly readyInFlight = new Map<number, PeerId>();

  /** Offer order for ready work (#655): priority (urgent is P0, none is P2), then rank, then id. */
  private readonly readyOrder = (a: Task, b: Task): number =>
    (a.priority ?? (a.signals.includes("urgent") ? 0 : 2)) - (b.priority ?? (b.signals.includes("urgent") ? 0 : 2))
    || (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) || a.id - b.id;

  /** Ready work the hub parked on its reserved owner's WIP cap (#655): its latest move-or-hold entry is `ready held`. */
  private isHeld(task: Task): boolean {
    // A planner's priority or rank edit (`planned`) is no move: it must not make held work look released.
    return task.history.findLast(entry => entry.event === "ready held" || !QUIET_EVENTS.has(entry.event) && entry.event !== "planned")?.event === "ready held";
  }

  /**
   * Why readiness must not hand `task` to its reserved owner yet (#655): that owner is at its planner WIP cap, the count
   * `acceptanceCapacity` refuses at. Peer id and counts only, so it is safe for a PII task. A reserved owner the task
   * excludes is not honoured by routing, and planner-pulled work was admitted by its pull: neither is held.
   */
  private reservedHold(task: Task): string | undefined {
    const owner = task.reserved;
    if (!owner || task.owner || this.plannerPullRecord(task)?.pull === true || this.excluded(task).includes(owner)) return undefined;
    // Offers in flight take a slot before their owner is written; once it is written wip() counts it, so never twice.
    const flying = [...this.readyInFlight].filter(([id, peer]) => peer === owner && id !== task.id && !this.d.board.get(id)?.owner).length;
    const limit = this.wipLimit(owner), used = this.wip(owner, task.id) + (this.pendingClaims.get(owner) ?? 0) + flying;
    return used >= limit ? `reserved owner ${owner} is at its planner WIP cap (${used}/${limit}); stays ready in To Do with its reservation until a slot frees` : undefined;
  }

  /** The task is ready but its reserved owner has no room: say so once on the task history, never assign. */
  private holdReady(task: Task, why: string, reason: string, hold?: Pick<EntryHold, "code">): void {
    const last = heldEntry(task);
    if (hold ? last === hold.code : !last && this.isHeld(task)) return;
    const ready = task.state === "backlog" || last || !hold && releasedEntry(task) || task.history.at(-1)?.event === "ready" ? task : this.d.board.update(task.id, HUB, "ready", {}, why);
    this.d.board.update(ready.id, HUB, "ready held", {}, reason, hold ? { hold } : {}, ready.history.length);
    this.releaseNotice(`task ${this.publicTitle(ready)} is ready but held: ${reason}`);
  }

  /** An approved task may be the last thing others waited for: those go through assignment now (issue #34). */
  private async releaseDependents(approved: Task): Promise<void> {
    try {
      // Its dependents and, as its owner's slot just freed (#655), that owner's held ready tasks: one list in priority order.
      const alreadyOwned = this.ownedReadyDependents(approved); // before the offers below give unowned dependents an owner
      const ready = this.d.board.list("proposed").filter(t => !t.owner && !this.waitsFor(t).length
        && (t.deps?.includes(approved.id) || !!approved.owner && t.reserved === approved.owner && this.isHeld(t))).sort(this.readyOrder);
      for (const t of ready) await this.offerReady(t, t.deps?.includes(approved.id) ? `#${approved.id} approved` : "owner slot freed");
      // #1801: an owned dependent is never offered again; its owner hears once per approval that nothing is left to wait for.
      for (const t of alreadyOwned) {
        if (!t.owner || t.owner === HUB || t.owner === USER) continue;
        this.releaseNotice(`task #${t.id}: could not tell ${t.owner} it is ready`, () => this.d.bus.publish(newEnvelope(HUB,
          `ready: hub task ${approved.id} approved; nothing left to wait for\nRead hub_task_show for the task before acting.`, { to: [t.owner!], kind: "task", priority: "status", refs: { task: String(t.id) } })));
      }
    } catch (e) {
      this.releaseNotice(`task #${approved.id}: could not release dependents: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * The one guard for a publish or notify after a board write (#231, #243): the write took effect, so a failure
   * never throws back to the caller. A failed publish becomes a console notice naming what was lost; a failed notify
   * is dropped (a second attempt would fail the same way). A lost publish is not retried here: the delivery
   * journal's own recovery covers a storage error.
   */
  private releaseNotice(line: string, run?: () => unknown): void {
    if (!run) {
      try { this.d.notify(line); } catch { /* best effort; the release timer retries ownerless work */ }
      return;
    }
    try { run(); } catch (e) {
      try { this.d.notify(`${line}: ${e instanceof Error ? e.message : String(e)}`); } catch { /* best effort */ }
    }
  }

  /**
   * The one text for a saved assignment whose delivery is unconfirmed (#297), built through publicTitle (a PII task
   * shows nothing more than it does today): what to check, and how to send it again. No automatic resend: a blind
   * resend can duplicate a publish that did leave (the #276 decision).
   */
  undeliveredNotice(task: Task, cause: unknown): string {
    const owner = task.owner ?? "its owner";
    return `task ${this.publicTitle(task)}: the move to ${owner} is saved, but its assignment's delivery is not confirmed (${cause instanceof Error ? cause.message : String(cause)}); look for a queued or needs_review delivery with ahub queue list --peer ${owner} (then ahub queue show <id>), or the accepted entry in ahub task show ${task.id} if the journal is down; send it again with: ahub task assign ${task.id} ${owner}`;
  }

  private readonly offered = new Set<number>(); // assignments in this hub run, including offers still in flight
  /** #554 H4a: the session generation last observed at a task offer, per native peer. */
  private readonly taskModelGenerations = new Map<PeerId, string | number>();
  private readonly sent = new Map<string, PeerId>(); // hand-over (`handOver`) -> owner, for the owner's current turn: its task envelope started it, or it claimed the task in it

  /**
   * A stop between an approval and the assignment of its dependents (both are saved on their own) leaves them ownerless
   * with nothing left to wait for, and no later approval to offer them. The daemon calls this on its release timer:
   * each such task is offered once an attached peer can take it (peers attach one by one). Only an assignment uses
   * up its offer for this hub run; a failed or ownerless offer stays eligible, after approval and on the timer alike.
   */
  private offerCandidates?: { revision: number; offers: { task: number; peer: PeerId; envelopeId: string; assignmentFlowRevision: number; pullOnly?: boolean }[] };
  private stallCandidates?: { revision: number; rows: { stall: TaskStall; task: Task; planned: boolean }[] };
  private stallView?: { key: string; stalls: TaskStall[] };

  pendingOffers(): { task: number; peer: PeerId; envelopeId: string; assignmentFlowRevision: number; pullOnly?: boolean }[] {
    const revision = this.d.board.statusRevision();
    if (this.offerCandidates?.revision !== revision) this.offerCandidates = { revision, offers: this.d.board.list("proposed").flatMap(task => {
      const offer = task.offer;
      if (!offer || task.owner !== offer.owner || task.history.slice(offer.assignmentFlowRevision).some(h => ["accepted", "declined", "assigned", "reassigned", "escalated", "unassigned", "reserved", "backlog returned"].includes(h.event) || h.owner !== undefined && h.owner !== offer.owner)) return [];
      return [{ task: task.id, peer: offer.owner, envelopeId: offer.envelopeId, assignmentFlowRevision: offer.assignmentFlowRevision, ...(offer.pullOnly === undefined ? {} : { pullOnly: offer.pullOnly }) }];
    }) };
    return this.offerCandidates.offers.filter(offer => {
      try { return this.d.offerRead?.(offer.peer, offer.envelopeId) !== true; } catch { return true; }
    }).map(offer => ({ ...offer }));
  }
  /** A status read never probes a route (#1973): it keeps the peers the stall recorded as unverified out until the release pass checks again. */
  private stallHealth(stall: TaskStall, health: ReturnType<Tasks["health"]>) {
    const rows = [...(stall.cause.peer ? [{ peer: stall.cause.peer, code: stall.cause.code }] : []), ...(stall.cause.refusals ?? [])];
    return { ...health, routeUnavailable: rows.filter(row => row.code === "route_unavailable").map(row => row.peer) };
  }
  /** A status-only snapshot is advisory; all effect/admission callers retain fresh health by default. */
  stalled(projection?: { ownerIsolation: Readonly<Record<string, boolean>> }): TaskStall[] {
    const revision = this.d.board.statusRevision();
    if (this.stallCandidates?.revision !== revision) this.stallCandidates = { revision, rows: this.d.board.stalls().flatMap(stall => {
      const task = this.d.board.get(stall.task);
      if (stall.cause.kind === "no-writes") return (this.sweepConfig.no_writes_turns ?? 2) > 0 && task?.state === "in_progress" && ["implement", "bulk_edit"].includes(task.class) && task.owner === stall.cause.peer && this.ownerAcceptance(task)?.index === stall.cause.acceptance ? [{ stall, task, planned: false }] : [];
      if (task?.state !== "proposed" || task.owner || (task.planningRevision ?? 0) !== stall.replanRevision) return [];
      if (stall.cause.kind === "cancelled-dependency") return task.deps?.includes(stall.cause.dependency!) === true && this.d.board.get(stall.cause.dependency!)?.state === "cancelled" ? [{ stall, task, planned: false }] : [];
      return this.waitsFor(task).length ? [] : [{ stall, task, planned: this.plannerPullRecord(task)?.pull === true }];
    }) };
    // Eligibility inputs are live; queue journal writes alone do not re-decode board histories.
    const health = this.health(projection?.ownerIsolation);
    const key = JSON.stringify([revision, this.states(), this.d.routing(), health, [...this.d.bus.peers.keys()].map(peer => {
      const queue = this.d.bus.queueSummary(peer);
      return [peer, this.wipLimit(peer), queue.heldBy, queue.needsReview];
    })]);
    if (this.stallView?.key !== key) this.stallView = { key, stalls: this.stallCandidates.rows.filter(({ stall, task, planned }) => stall.cause.kind === "no-writes" || stall.cause.kind === "cancelled-dependency" || !(planned ? this.plannerAssignment(task, true, this.d.routing(), undefined, this.stallHealth(stall, health)) : assign(task, this.states(), this.d.routing(), { exclude: this.excluded(task), ...this.weights(task.class, task, this.stallHealth(stall, health)), ...(stall.cause.kind === "no-eligible-peer" && isNamedRetryCode(stall.cause.code) && stall.cause.peer ? { candidates: [stall.cause.peer], namedOwner: stall.cause.peer } : {}) })).owner).map(({ stall }) => stall) };
    return structuredClone(this.stallView.stalls);
  }
  private queuePressureKnown: boolean | undefined;
  private queuePressureGeneration = 0;
  private queuePressureQueued = false;
  private queuePressureRunning = false;
  private queuePressureDirty = false;
  private queuePressureStopped = false;
  private queuePressurePass?: QueuePressurePass;
  private queuePressureContinuation?: ReturnType<typeof setImmediate>;

  private markQueuePressureCandidate(): void {
    this.queuePressureKnown = true; this.queuePressureGeneration++;
    this.scheduleQueuePressureRecheck();
  }
  private queuePressureAdmitted(): boolean {
    try { return !this.queuePressureStopped && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError; }
    catch { return false; }
  }
  /** Run after the bus's synchronous queue checkpoint, coalescing notifications without polling. */
  scheduleQueuePressureRecheck(): void {
    if (this.queuePressureStopped || this.queuePressureKnown === false) return;
    this.queuePressureDirty = true;
    if (this.queuePressureQueued || this.queuePressureRunning || this.queuePressureContinuation) return;
    this.queuePressureQueued = true;
    queueMicrotask(() => {
      this.queuePressureQueued = false;
      if (!this.queuePressureAdmitted()) return;
      this.queuePressureDirty = false;
      const pass = this.queuePressurePass ??= { ownerAfter: 0, ownerDone: false, retained: false, generation: this.queuePressureGeneration };
      this.queuePressureRunning = true;
      let failed = false;
      void this.recheckQueuePressureBatch(pass).catch(() => {
        failed = true;
        // A failed/unknown metadata or authority read never creates an assignment.
        this.queuePressureKnown = true; this.queuePressurePass = undefined;
      }).finally(() => {
        this.queuePressureRunning = false;
        if (!this.queuePressureAdmitted()) { this.queuePressurePass = undefined; return; }
        if (failed) return;
        if (this.queuePressurePass && !pass.ownerDone) {
          this.queuePressureContinuation = setImmediate(() => { this.queuePressureContinuation = undefined; this.scheduleQueuePressureRecheck(); });
          this.queuePressureContinuation.unref?.();
          return;
        }
        this.queuePressurePass = undefined;
        const changed = pass.generation !== this.queuePressureGeneration;
        this.queuePressureKnown = pass.retained || changed;
        if ((this.queuePressureDirty || changed) && this.queuePressureKnown) this.scheduleQueuePressureRecheck();
      });
    });
  }
  /** Recovery waits for queued/running host writers; a stop fences a writer already in an await. */
  queuePressureRechecksPending = (): number => Number(this.queuePressureQueued || this.queuePressureRunning || this.queuePressureContinuation !== undefined);
  stopQueuePressureRechecks(): void {
    this.queuePressureStopped = true; this.queuePressureDirty = false; this.queuePressureQueued = false;
    if (this.queuePressureContinuation) clearImmediate(this.queuePressureContinuation);
    this.queuePressureContinuation = undefined; this.queuePressurePass = undefined;
  }
  /** #2371: the deferred settlement of approved tasks, observable without waiting on the store's lock. */
  memorySettlementSnapshot = (): SettlementSnapshot => this.memorySettlement.snapshot();
  /** Holds settlement arming until the returned release runs, after the response that queued it has been written (#2371). */
  holdMemorySettlement = (): (() => void) => this.memorySettlement.hold();
  stopMemorySettlement(): void { this.memorySettlement.stop(); }
  private ordinaryQueueProposal(stall: TaskStall, task: Task | undefined): task is Task {
    return !!task && task.state === "proposed" && !task.owner && !task.draft
      && !this.waitsFor(task).length && !this.personUnassigned(task) && !this.plannerPullRecord(task)?.pull;
  }
  private queueReviewBinding(task: Task): string {
    return createHash("sha256").update(JSON.stringify([this.reviewHead(task) ?? null, task.refs.repo ?? null, task.sdlc?.repo ?? null, task.sdlc?.pr ?? null])).digest("hex");
  }
  private async recheckQueuePressureBatch(pass: QueuePressurePass): Promise<void> {
    if (!this.queuePressureAdmitted()) return;
    if (!pass.ownerDone) {
      const page = this.d.board.queuePressureStallPage(pass.ownerAfter, QUEUE_RECHECK_PAGE);
      pass.ownerAfter = page.afterTask; pass.ownerDone = page.done;
      for (const stall of page.rows) {
        if (!this.queuePressureAdmitted()) return;
        const task = this.d.board.get(stall.task);
        if (!this.ordinaryQueueProposal(stall, task)) { this.d.board.clearStall(stall.task); continue; }
        if (plannedStartPending(task, this.d.now?.() ?? Date.now())) {
          const scheduledOrigin = this.d.board.queuePressureStallPage(task.id - 1, 1).rows.find(row => row.task === task.id);
          if (scheduledOrigin) this.d.board.recordStall({ ...scheduledOrigin, replanRevision: task.planningRevision ?? 0 });
          pass.retained = true;
          continue;
        }
        // A planning revision asks for fresh admission, never erases an automatic offer.
        const namedOwner = stall.cause.peer;
        const retry = namedOwner ? { candidates: [namedOwner], namedOwner } : {};
        const choice = assign(task, this.states(), this.d.routing(), { exclude: this.excluded(task), waitsFor: this.waitsFor(task), ...this.weights(task.class, task), ...retry });
        if (choice.owner) {
          const current = () => { if (!this.queuePressureAdmitted()) throw new PreEffectToolRefusal("queue-pressure retry is no longer admitted"); };
          try {
            // Reserved ready work shares the existing WIP, in-flight slot and offered fences.
            if (task.reserved) await this.offerReady(task, "queue pressure cleared", current);
            else await this.assignOwner(task, HUB, { current, ...retry });
          } catch (error) {
            if (!(error instanceof AssignmentUndeliveredError) && this.queuePressureAdmitted()) pass.retained = true;
          }
          if (!this.queuePressureAdmitted()) return;
        } // Pure transient eligibility reads keep the origin; only a gate that owns retries replaces it.
        const latest = this.d.board.get(task.id);
        if (this.ordinaryQueueProposal(stall, latest)) {
          const origin = this.d.board.queuePressureStallPage(task.id - 1, 1).rows.find(row => row.task === task.id);
          if (this.isHeld(latest)) this.d.board.clearStall(task.id); // WIP release owns its ready-held task now.
          else if (origin) {
            this.d.board.recordStall({ ...origin, replanRevision: latest.planningRevision ?? 0 });
            pass.retained = true;
          } else {
            const replacing = this.d.board.stall(task.id);
            const selected = choice.owner;
            const refusal = replacing && selected ? replacing.cause.peer === selected ? replacing.cause.code : replacing.cause.refusals?.find(row => row.peer === selected)?.code : undefined;
            const transient = replacing && (replacing.cause.kind === "no-eligible-peer" || replacing.cause.kind === "reservation") && replacing.cause.code !== "policy" && (refusal === "offline" || refusal === "not-attached");
            if (transient) {
              // The initially eligible owner vanished during admission; a policy gate never reaches this restore.
              this.d.board.recordStall({ ...stall, replanRevision: latest.planningRevision ?? 0 });
              pass.retained = true;
            }
          } // Other replacing gates keep their stall and own any later retry.
        } else this.d.board.clearStall(task.id);
      }
    }
  }

  private entryBlocked(task: Task): EntryHold | undefined {
    if (this.d.sdlc?.config().mode !== "enforce" || !this.specGated(task)) return;
    return entryHold(task, !task.sdlc?.planReview || planRevisionChanged(task, task.sdlc.planReview.planningRevision));
  }

  private parkEntry(task: Task, hold: EntryHold): void {
    if (hold.code === "plan-unreviewed") this.requestIndependentPlanReview(task);
    const reason = this.entryDiagnostic(task, hold.code === "plan-unreviewed" ? "plan not reviewed" : undefined);
    this.holdReady(task, "build entry", reason ?? "build entry requires review", { code: hold.code });
  }

  /** Called after assignment's live plan check. A cleared hold becomes ready even if no owner can take it. */
  private endEntryEpisode(task: Task, why = "build entry released"): Task {
    if (task.owner || task.state !== "proposed" || !heldEntry(task) || this.entryBlocked(task)) return task;
    const ready = this.d.board.update(task.id, HUB, "ready", {}, why, {}, task.history.length);
    this.releaseNotice(`task ${this.publicTitle(ready)} is ready: what it waited for is approved`);
    return ready;
  }

  /** Public guidance stays separate from route selection. */
  private entryDiagnostic(task: Task, planGap?: string): string | undefined {
    if (this.d.sdlc?.config().mode !== "enforce" || !this.isBuildTask(task) || this.isPii(task)) return undefined;
    return buildEntryDiagnostic(task, planGap);
  }

  /** Proposal entry guidance first; otherwise explain an unassigned named owner from its recorded peer stall (#601). */
  namedOwnerNote(task: Task, named: PeerId | undefined, by: PeerId): string | undefined {
    requireLocalTaskPeer(by);
    if (task.state !== "proposed") return undefined;
    const entry = this.entryDiagnostic(task);
    if (entry) return `task #${task.id}: SDLC build entry blocked: ${entry}`;
    if (!named || task.owner) return undefined;
    const stall = this.d.board.stalls().find(row => row.task === task.id);
    if (!stall) return undefined;
    const code = stall.cause.refusals?.find(row => row.peer === named)?.code ?? (stall.cause.peer === named ? stall.cause.code : undefined);
    return `${named} was not assigned${code ? ` (${code})` : ""}: ${stall.cause.kind}; assign it again with hub_task_assign once ${named} can take it`;
  }
  private ownerStallCause(task: Task, admission: Assignment, automatic = true): TaskStall["cause"] {
    const refusal = admission.refusals?.find(row => row.role === "owner" && row.peer === task.reserved);
    // Persist the existing stall vocabulary; the assignment/explain keeps the precise instance/family refusal.
    const persisted = (code: NonNullable<Assignment["refusals"]>[number]["code"]): TaskStall["cause"]["code"] => code === "context-headroom" || code === "instance" || code === "family" ? "policy" : code;
    const routeHeld = admission.refusals?.some(row => row.role === "owner" && row.code === "route_unavailable");
    const pressure = automatic ? admission.refusals?.find(row => row.role === "owner" && isQueuePressureCode(row.code)) : undefined;
    return refusal && !(automatic && isQueuePressureCode(refusal.code)) ? { kind: "reservation", peer: refusal.peer, code: persisted(refusal.code) } : { kind: "no-eligible-peer", code: pressure ? persisted(pressure.code) : routeHeld ? "route_unavailable" : "unavailable", refusals: admission.refusals?.filter(row => row.role === "owner").map(({ peer, code }) => ({ peer, code: persisted(code) })).sort((a, b) => a.peer.localeCompare(b.peer)) ?? [] };
  }
  private reportStall(task: Task, cause: TaskStall["cause"], now = Date.now(), description?: string): void {
    const stall: TaskStall = { task: task.id, cause, signature: JSON.stringify(cause), replanRevision: task.planningRevision ?? 0, at: now };
    if (!this.d.board.recordStall(stall)) return;
    if (cause.kind === "no-eligible-peer" && isQueuePressureCode(cause.code)) this.markQueuePressureCandidate();
    const text = description ?? `Task #${task.id} stalled: ${cause.kind}${cause.peer ? ` ${cause.peer}` : ""}${cause.dependency ? ` #${cause.dependency}` : ""} (${cause.code}); configure the runner or peer, ahub task assign ${task.id} <peer>, re-plan dependencies, or cancel it.${this.cancellationHint(task)}`;
    this.releaseNotice(text);
    try { this.d.stallNotice?.(stall); } catch { /* advisory never changes task authority */ }
    // Advice joins the planner's next delivery; it must not manufacture a turn beside a withheld backlog batch.
    for (const peer of this.taskPlanner(task).filter(peer => this.d.bus.isRostered(peer))) this.releaseNotice(`task #${task.id}: stall notice unavailable`, () => this.d.tell?.(peer, noteLine(HUB, "finding", text)));
  }









  evidenceRead(...args: Parameters<AuditDomain["evidenceRead"]>): ReturnType<AuditDomain["evidenceRead"]> { return this.audit.evidenceRead(...args); }

  private evidenceOrigins(...args: Parameters<AuditDomain["evidenceOrigins"]>): ReturnType<AuditDomain["evidenceOrigins"]> { return this.audit.evidenceOrigins(...args); }
  private lineageMetadata(...args: Parameters<ExperimentDomain["lineageMetadata"]>): ReturnType<ExperimentDomain["lineageMetadata"]> { return this.experiment.lineageMetadata(...args); }

  private lineageVisible(...args: Parameters<ExperimentDomain["lineageVisible"]>): ReturnType<ExperimentDomain["lineageVisible"]> { return this.experiment.lineageVisible(...args); }

  private lineagePorts(...args: Parameters<ExperimentDomain["lineagePorts"]>): ReturnType<ExperimentDomain["lineagePorts"]> { return this.experiment.lineagePorts(...args); }

  executionLineage(...args: Parameters<ExperimentDomain["executionLineage"]>): ReturnType<ExperimentDomain["executionLineage"]> { return this.experiment.executionLineage(...args); }

  guidanceProbesPending = (): number => this.guidance.guidanceProbesPending();

  stopGuidanceProbes(...args: Parameters<GuidanceDomain["stopGuidanceProbes"]>): ReturnType<GuidanceDomain["stopGuidanceProbes"]> { return this.guidance.stopGuidanceProbes(...args); }

  guidanceProbeRegister(...args: Parameters<GuidanceDomain["guidanceProbeRegister"]>): ReturnType<GuidanceDomain["guidanceProbeRegister"]> { return this.guidance.guidanceProbeRegister(...args); }

  guidanceProbeShow(...args: Parameters<GuidanceDomain["guidanceProbeShow"]>): ReturnType<GuidanceDomain["guidanceProbeShow"]> { return this.guidance.guidanceProbeShow(...args); }

  guidanceProbeReceipts(...args: Parameters<GuidanceDomain["guidanceProbeReceipts"]>): ReturnType<GuidanceDomain["guidanceProbeReceipts"]> { return this.guidance.guidanceProbeReceipts(...args); }

  guidanceProbeStart(...args: Parameters<GuidanceDomain["guidanceProbeStart"]>): ReturnType<GuidanceDomain["guidanceProbeStart"]> { return this.guidance.guidanceProbeStart(...args); }

  guidanceProbeCancel(...args: Parameters<GuidanceDomain["guidanceProbeCancel"]>): ReturnType<GuidanceDomain["guidanceProbeCancel"]> { return this.guidance.guidanceProbeCancel(...args); }

  guidanceVariantCreate(...args: Parameters<GuidanceDomain["guidanceVariantCreate"]>): ReturnType<GuidanceDomain["guidanceVariantCreate"]> { return this.guidance.guidanceVariantCreate(...args); }

  guidanceVariantWithdraw(...args: Parameters<GuidanceDomain["guidanceVariantWithdraw"]>): ReturnType<GuidanceDomain["guidanceVariantWithdraw"]> { return this.guidance.guidanceVariantWithdraw(...args); }

  guidanceVariantRead(...args: Parameters<GuidanceDomain["guidanceVariantRead"]>): ReturnType<GuidanceDomain["guidanceVariantRead"]> { return this.guidance.guidanceVariantRead(...args); }

  guidanceVariantDiff(...args: Parameters<GuidanceDomain["guidanceVariantDiff"]>): ReturnType<GuidanceDomain["guidanceVariantDiff"]> { return this.guidance.guidanceVariantDiff(...args); }

  guidanceVariantList(...args: Parameters<GuidanceDomain["guidanceVariantList"]>): ReturnType<GuidanceDomain["guidanceVariantList"]> { return this.guidance.guidanceVariantList(...args); }

  guidanceVariantApplicable(...args: Parameters<GuidanceDomain["guidanceVariantApplicable"]>): ReturnType<GuidanceDomain["guidanceVariantApplicable"]> { return this.guidance.guidanceVariantApplicable(...args); }

  linkExecutionReference(...args: Parameters<ExperimentDomain["linkExecutionReference"]>): ReturnType<ExperimentDomain["linkExecutionReference"]> { return this.experiment.linkExecutionReference(...args); }


  evidenceRecord(...args: Parameters<AuditDomain["evidenceRecord"]>): ReturnType<AuditDomain["evidenceRecord"]> { return this.audit.evidenceRecord(...args); }

  /**
   * #901: the person's verdict on a declared plan claim. A person can delegate a literal verdict once to the conductor (#2252).
   * The conductor cannot judge its own work. Task approval never supplies a verdict. Store the 1-based slot without claim text.
   * PII tasks keep the counters and a history stub. This quiet entry supersedes the previous verdict for the same slot.
   */
  recordClaimVerdict(by: PeerId, id: unknown, input: unknown): Task {
    return this.writeClaimVerdict(by, id, input);
  }

  /** Refresh host bindings without changing the person's selected citation mappings or keeping a second manifest store. */
  private currentSynthesisManifest(manifest: SynthesisManifestV1, current: SynthesisCurrent): SynthesisManifestV1 | undefined {
    try {
      if (!current.deliverable?.sha256 || !current.bibliography?.sha256 || !current.claims) return;
      const currentClaims = current.claims;
      const ordered = [...manifest.claims.flatMap(ref => currentClaims.filter(claim => claim.claimId === ref.claimId)),
        ...currentClaims.filter(claim => !manifest.claims.some(ref => ref.claimId === claim.claimId))];
      const claims = ordered.map(claim => {
        if (!claim.inventory) throw new Error("incomplete inventory");
        const inventory = inventoryBinding(claim.inventory.links, claim.inventory.complete, claim.contradictionHistory);
        if (!inventory) throw new Error("incomplete inventory");
        const links = claim.inventory.links.map(row => "link" in row ? row.link : row);
        const evidence = (manifest.claims.find(row => row.claimId === claim.claimId)?.evidence ?? []).map(ref => {
          const latest = links.find(link => link.id === ref.id);
          if (!latest) throw new Error("selected link unavailable");
          return { ...ref, revision: latest.revision };
        });
        return { claimId: claim.claimId, claimRevision: claim.claimRevision, inventory, evidence };
      });
      return parseSynthesisManifest({ schemaVersion: 1, taskId: current.taskId, taskCreated: current.taskCreated,
        deliverable: { id: current.deliverable.id, sha256: current.deliverable.sha256 },
        bibliography: { id: current.bibliography.id, sha256: current.bibliography.sha256 }, claims });
    } catch { return; }
  }

  /** Same console claim authority/store; the descriptor is transient and the write stays inside the final snapshot fence. */
  async recordSynthesisClaimVerdict(by: PeerId, id: unknown, input: unknown, manifest: unknown): Promise<Task> {
    if (by !== USER) throw new PreEffectToolRefusal("only the console user may record a claim verdict");
    const task = this.need(id), claim = parseClaimVerdict(input, task.plan?.claims?.length ?? 0), boardRevision = this.d.board.statusRevision();
    if (!claim.synthesis) throw new PreEffectToolRefusal("a synthesis verdict requires a manifest file and resolved or qualified disposition through ahub task claim");
    const result = await this.synthesisInspect(by, { taskId: task.id, manifest }, (supplied, current, report, valid) => {
      const refreshed = this.currentSynthesisManifest(supplied, current);
      if (!refreshed) throw new PreEffectToolRefusal("current synthesis manifest unavailable; refresh complete inventory, selected evidence and registered artifacts before recording a disposition");
      const hash = synthesisManifestHash(refreshed);
      if (!valid()) throw new PreEffectToolRefusal("synthesis context changed before the claim verdict write; refresh current public inputs and retry");
      if (claim.synthesis!.manifestSha256 !== hash || synthesisManifestHash(supplied) !== hash)
        throw new PreEffectToolRefusal(`synthesis manifest changed; current manifestSha256 ${hash}; refresh the manifest file and explicitly record the disposition again`);
      if (!("scope" in report) || report.binding !== "current" || report.claimCoverage !== "complete"
        || report.deliverable !== "unchanged" || report.bibliography !== "unchanged"
        || report.claims.some(row => row.claim !== "current" || row.inventory !== "current" || row.evidenceLink !== "present" || row.locator !== "resolved" || row.provenance !== "resolved"))
        throw new PreEffectToolRefusal("current synthesis provenance is unavailable or stale; resolve current source/locator and artifact statuses before recording a disposition");
      return this.writeClaimVerdict(by, task.id, claim, { boardRevision, taskCreated: task.created, taskFlowRevision: task.history.length,
        claimRevision: taskClaimIdentity(task, claim.slot).claimRevision });
    });
    if (!("history" in result)) {
      if ("cause" in result && result.cause === "source_input_limit") throw new PreEffectToolRefusal("synthesis source input exceeds the bounded check; split the task into smaller research tasks before recording a disposition");
      throw new PreEffectToolRefusal("current synthesis is private, unavailable or changed; refresh public inputs before recording a disposition");
    }
    return result;
  }

  private writeClaimVerdict(by: PeerId, id: unknown, input: unknown, verifiedSynthesis?: { boardRevision: number; taskCreated: number; taskFlowRevision: number; claimRevision: string }): Task {
    const instruction = instructedExecution.getStore(), bound = instruction?.taskOperation;
    if (bound || by !== USER) {
      if (!instruction?.active || !bound || bound.op !== "claim_verdict" || by !== instruction.peer || by === USER
        || id !== bound.taskId || bound.board !== this.d.board || verifiedSynthesis || conductorPeer(this.d.roles) !== by) throw new Error("only the console user or an exactly instructed conductor may record a claim verdict");
      instruction.current();
    }
    if (this.d.cancellationHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) throw new Error("recovery or shutdown is holding task writes");
    const task = this.need(id);
    const claims = task.plan?.claims?.length ?? 0;
    if (!claims) throw new Error(`task #${task.id} declares no plan claims: add them to its plan first`);
    const claim = parseClaimVerdict(input, claims);
    if (bound && (claim.slot !== bound.slot || claim.verdict !== bound.verdict || claim.model !== undefined
      || claim.modelVerdict !== undefined || claim.synthesis || task.owner === by)) throw new Error("claim does not match the instruction");
    if (claim.synthesis && !verifiedSynthesis) throw new PreEffectToolRefusal("a synthesis disposition needs current manifest validation; use ahub task claim with --manifest <manifest.json> and --disposition");
    if (claim.synthesis && (this.d.profile !== "research" || task.profile !== "research")) throw new Error("synthesis dispositions require a research task and profile");
    // Bound to the claim list it evaluated: a hash of the plan's claims (never their text), so a later replacement or reorder of the list leaves this verdict naming no claim of the new list.
    const identity = taskClaimIdentity(task, claim.slot);
    if (verifiedSynthesis) return this.d.board.recordSynthesisClaimVerdict(task.id, { ...claim, list: identity.claimRevision }, verifiedSynthesis);
    return this.d.board.update(task.id, by, "claim verdict", {}, undefined, { claim: { ...claim, list: identity.claimRevision } }, bound?.revision);  // no note: nothing a person typed beyond the closed fields is kept
  }

  private cancellationHint(task: Task): string {
    if (this.isPii(task) || personCancellation(task)) return "";
    const peer = Object.keys(this.d.roles ?? {}).find(id => this.configuredManualConductor(id));
    return peer && this.d.bus.isRostered(peer) ? ` Ask the configured conductor ${peer} to inspect task #${task.id} and use hub_task_cancel if obsolete.` : "";
  }

  cancellationView(task: Task): Record<string, unknown> {
    const view = this.publicView(task);
    if (this.isPii(task)) return view;
    return { ...view, remaining: cancellationRemainder(task, this.d, this.isPii, this.publicMetadataText) };
  }

  async cancel(id: unknown, by: PeerId, input: { reason: string; supersededBy?: string; expectedFlowRevision?: number }): Promise<Task> {
    requireLocalTaskPeer(by);
    if (typeof input.reason !== "string" || !input.reason.trim() || Buffer.byteLength(input.reason) > 4000 || input.supersededBy !== undefined && (typeof input.supersededBy !== "string" || !input.supersededBy.trim() || Buffer.byteLength(input.supersededBy) > 1000)) throw new PreEffectToolRefusal("cancellation needs a bounded reason and supersession reference");
    // Pin the authority route across screening. A former conductor cannot fall back to a planner grant.
    const direct = !instructedExecution.getStore() && this.configuredManualConductor(by);
    const validate = () => {
      if (this.d.cancellationHeld?.() || this.d.bus.isRecoveryHeld) throw new PreEffectToolRefusal("recovery or shutdown is holding cancellation");
      const task = this.need(id, false, true, true);
      this.checkFlowRevision(task, input.expectedFlowRevision, true);
      if (isClosedTaskState(task.state)) throw new PreEffectToolRefusal(`task #${task.id} is already ${task.state}`);
      if (by !== USER && this.d.privateTurn?.(by) && !this.isPii(task)) throw new PreEffectToolRefusal("cancellation on ordinary work is unavailable during a private turn");
      const instruction = instructedExecution.getStore(), bound = instruction?.taskOperation;
      if (bound) {
        if (!instruction?.active || bound.op !== "cancel" || by !== instruction.peer || by === USER || conductorPeer(this.d.roles) !== by
          || bound.board !== this.d.board || id !== bound.taskId || input.reason !== bound.reason || input.supersededBy !== bound.supersededBy
          || input.expectedFlowRevision !== bound.revision || this.d.bus.storageError) throw new Error("cancellation does not match the instruction");
        instruction.current();
        if (this.hasPersonReservation(task) || this.personUnassigned(task) || this.isHeld(task))
          throw new PreEffectToolRefusal(`cancellation is held. Check ahub task show ${task.id} with the person`);
      }
      else if (direct) {
        if (!this.configuredManualConductor(by) || !this.d.bus.isRostered(by))
          throw new PreEffectToolRefusal("only the current local conductor on the roster can cancel this work. Check ahub roster list");
        const hold = this.isPii(task) ? "private" : personCancellation(task);
        if (hold) throw new PreEffectToolRefusal(`only the person may cancel ${hold} work. The person can run ahub task cancel ${task.id} --reason <text>`);
        requireCancellationRevision(task, input.expectedFlowRevision);
      }
      else if (by === HUB) {
        // Audit setup uses host authority only to remove its just-created card when assignment or ledger creation fails.
        const auditTask = task.class === "review" && task.title.startsWith("Security audit (") && !this.d.board.auditOfTask(task.id, task.created);
        // #2466 T5: the hub may also withdraw its own drift card, and only while nobody has touched it.
        const driftCard = !!driftCardOf(task) && driftCardUntouched(task);
        // validate() runs again after the awaited privacy screen, right before the write, so a hold that began meanwhile stops it here.
        if (driftCard && (this.d.sweepHeld?.() || this.d.cancellationHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError)) throw new PreEffectToolRefusal(`task #${task.id} is not withdrawn while the hub is held (recovery, shutdown or a storage fault); the next sweep tries again. Check ahub status, then ahub task show ${task.id}`);
        if (driftCard && !taskHasWorkEvidence(task)) { /* withdrawn by the drift sweep */ }
        else if (!auditTask || !["backlog", "proposed", "in_progress"].includes(task.state) || taskHasWorkEvidence(task)) throw new PreEffectToolRefusal(`the hub may cancel only a pending security audit without a ledger or work evidence; inspect task ${task.id} with ahub task show ${task.id}`);
      }
      else if (by !== USER) {
        const proposer = task.history.find(h => h.event === "proposed" || h.event === "backlogged")?.by;
        try { this.planningAuthority(by, task); }
        catch (error) {
          if (!(error instanceof PreEffectToolRefusal)) throw error;
          const hint = this.cancellationHint(task);
          const next = plannerCancellationHint(task, hint && `.${hint}`, proposer);
          throw new PreEffectToolRefusal(`${error.message}. Check hub_task_show${next}`);
        }
        // #812 AC5: back in proposed or backlog with no execution evidence (the `hub_backlog_return_untouched` test: no branch, commit, PR, local check, done, verdict or reopen), an accepted-then-declined task is cancellable; any such evidence keeps today's refusal.
        if (proposer !== by || !["backlog", "proposed"].includes(task.state) || taskHasWorkEvidence(task)) {
          const next = plannerCancellationHint(task, this.cancellationHint(task), proposer);
          throw new PreEffectToolRefusal(`planner may cancel only its own historically unaccepted backlog or proposed work${next}`);
        }
      }
      return task;
    };
    const before = validate(), revision = before.history.length;
    const reasonText = [input.reason, input.supersededBy].filter(Boolean).join("\n");
    const withheld = looksSecret(reasonText) || this.aboutPrivatePath("", reasonText, before) || await this.withholds("note", reasonText, before);
    const task = validate();
    if (withheld && instructedExecution.getStore()?.taskOperation) throw new PreEffectToolRefusal(`cancellation text did not clear privacy screening. Check ahub task show ${task.id} and type a fresh instruction`);
    if (task.history.length !== revision) throw new PreEffectToolRefusal("task flow revision changed");
    const cancelled = { reason: input.reason.trim(), ...(input.supersededBy ? { supersededBy: input.supersededBy.trim() } : {}), flowRevision: revision + 1, ...(withheld ? { withheld: true as const } : {}) };
    const capacity = this.capacityBefore(task);
    const next = this.d.board.update(task.id, by, "cancelled", { state: "cancelled", reserved: null, cancelled }, cancelled.reason, { ...(withheld ? { withheld: true as const } : {}) }, revision);
    this.ciWatchers.cancel(task.id); this.heldReviews.delete(task.id);
    this.d.triage?.adec?.drop(task.id); // #2187: a closed task keeps no triage decision
    if (!direct) this.releaseHubWorktree(task, task.owner);
    this.writePlannerNotices(next, capacity);
    this.releaseNotice(`task #${task.id}: cancellation cohort cleanup unavailable`, () => this.cohorts.leave(task.id));
    this.offered.delete(task.id);
    this.releaseNotice(`task #${task.id}: cancellation stall cleanup unavailable`, () => this.d.board.clearStall(task.id));
    for (const peer of new Set([task.owner, task.reviewer])) if (peer && peer !== USER) this.releaseNotice(`task #${task.id}: cancellation notice unavailable`, () => this.d.bus.publish(newEnvelope(HUB, sanitize(`Task #${task.id} cancelled. Stop working on it. No native turn or working tree was changed.`), { to: [peer], kind: "task", priority: "important", refs: { task: String(task.id), taskCancelled: cancelled.flowRevision }, ...(this.isPii(next) ? { private: true } : {}) })));
    await this.releaseHeld(task.owner); // its owner's slot is free (#655)
    this.releaseNotice(`task #${task.id}: cancellation dependent advice unavailable`, () => {
      for (const dependent of this.d.board.list()) if (!isClosedTaskState(dependent.state) && !dependent.owner && dependent.deps?.includes(task.id)) this.releaseNotice(`task #${dependent.id}: cancellation stall advice unavailable`, () => this.reportStall(dependent, { kind: "cancelled-dependency", dependency: task.id, code: "cancelled" }));
    });
    return next;
  }

  /** A slot freed for `peer` (cancel, untouched return): its held ready tasks are offered in priority order, and the cap stops the offers (#655). */
  private async releaseHeld(peer: PeerId | null | undefined): Promise<void> {
    if (!peer) return;
    try {
      for (const t of this.d.board.list("proposed").filter(t => !t.owner && t.reserved === peer && this.isHeld(t) && !this.waitsFor(t).length).sort(this.readyOrder)) await this.offerReady(t, "owner slot freed");
    } catch (e) {
      this.releaseNotice(`task ${peer}: could not offer held ready work: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Persist removal before another roles change. Offer from the ordinary ready pass, outside config reload. */
  releaseHandoffTriage(): void {
    if (conductorPeer(this.d.roles) || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) return;
    for (const task of this.d.board.list("proposed")) if (pendingTriage(task)) this.releaseTriage(task);
  }

  private releaseTriage(task: Task): Task {
    return this.d.board.update(task.id, HUB, "handoff triage released", {}, "no conductor configured", { handoffTriage: "released" }, task.history.length);
  }

  async releaseReady(): Promise<void> {
    const now = this.d.now?.() ?? Date.now();
    const haveQueueOrigins = this.queuePressureKnown !== false && this.d.board.queuePressureStallPage(0, 1).afterTask > 0;
    for (const t of [...this.d.board.list("proposed")].sort(this.readyOrder)) {
      if (t.owner) { this.d.board.clearStall(t.id); continue; }
      if (pendingTriage(t)) {
        const current = this.d.board.get(t.id);
        if (!current || current.created !== t.created || !pendingTriage(current)) continue;
        if (!conductorPeer(this.d.roles)) await this.offerReady(this.releaseTriage(current), "no conductor configured");
        else { const entry = this.entryBlocked(current); if (entry) this.parkEntry(current, entry); }
        continue;
      }
      if (t.needsPerson) { this.d.board.clearStall(t.id); continue; } // #1176: waiting on the person is the intent, not a stall: no owner is wanted, so none is reported missing
      const cancelledDependency = t.deps?.find(id => this.d.board.get(id)?.state === "cancelled");
      if (cancelledDependency) { this.reportStall(t, { kind: "cancelled-dependency", dependency: cancelledDependency, code: "cancelled" }); continue; }
      const last = t.history.findLast(entry => !QUIET_EVENTS.has(entry.event))?.event, planned = this.plannerPullRecord(t)?.pull === true;
      if (this.personUnassigned(t) || this.offered.has(t.id) || this.waitsFor(t).length) continue;
      if (last === "handoff triage released") { await this.offerReady(t, "no conductor configured"); continue; }
      if (haveQueueOrigins) {
        const origin = this.d.board.queuePressureStallPage(t.id - 1, 1).rows.find(row => row.task === t.id);
        if (origin && this.ordinaryQueueProposal(origin, t)) { this.scheduleQueuePressureRecheck(); continue; }
      }
      if (plannedStartPending(t, now)) continue;
      // #1973: a task its model route held is offered again from its own stall; the stall is the only record of the hold.
      const held = planned ? undefined : this.d.board.stall(t.id)?.cause, routeHeld = held?.code === "route_unavailable";
      const named = routeHeld && held?.kind === "no-eligible-peer" ? held.peer : undefined, retry = named ? { candidates: [named], namedOwner: named } : {};
      const released = releasedEntry(t);
      const admission = planned ? this.plannerAssignment(t, true) : assign(t, this.states(), this.d.routing(), { exclude: this.excluded(t),
        ...(released && !routeHeld ? { excludeOwners: [...this.hubOfferFull(t), ...this.studyExcludedOwners(t)] } : {}), ...this.weights(t.class, t), ...retry });
      if (!admission.owner) {
        // A diagnostic legacy pass is not evidence that an automatic proposal was attempted.
        const cause = this.ownerStallCause(t, admission, this.hasPersonReservation(t));
        this.reportStall(t, named && isNamedRetryCode(cause.code) ? { ...cause, peer: named } : cause);
        continue;
      }
      this.d.board.clearStall(t.id);
      if (routeHeld && !t.reserved) {
        // Like a cleared queue-pressure retry: no `ready` move, so a named task never becomes open to every peer.
        try { await this.assignOwner(t, HUB, { ...retry, note: `to ${admission.owner}; model route recovered` }); }
        catch (e) { if (!(e instanceof AssignmentUndeliveredError)) this.releaseNotice(`task ${this.publicTitle(t)}: could not be assigned: ${e instanceof Error ? e.message : String(e)}`); }
        continue;
      }
      if (!routeHeld && !released && !heldEntry(t) && ((!t.deps?.length && !t.history.some(h => h.event === "backlog pulled")) || (!planned && last !== "blocked" && last !== "ready" && last !== "reserved" && !this.isHeld(t)))) continue;
      // ponytail: a reserved owner (#207) that attaches after another peer that can take the task is passed over here like
      // an offline one; hold reserved tasks for a grace period if restarts show that up.
      await this.offerReady(t, "nothing left to wait for");
    }
  }

  /** Callers hold a list read before an await: re-read, or a task the other caller offered meanwhile is offered twice. */
  private async offerReady(stale: Task, why: string, current?: () => void): Promise<void> {
    current?.();
    let offering = false, undelivered: AssignmentUndeliveredError | undefined, slot: PeerId | undefined;
    try {
      const t = this.d.board.get(stale.id);
      if (!t || t.state !== "proposed" || t.owner || this.personUnassigned(t) || this.offered.has(t.id)) return;
      if (t.needsPerson) return; // #1176: a person-run leg is never offered to an agent, whatever made it ready
      if (plannedStartPending(t, this.d.now?.() ?? Date.now()) || this.waitsFor(t).length) return;
      const hold = this.entryBlocked(t);
      if (hold) { this.parkEntry(t, hold); return; }
      if (handoffTriage(t, this.d.roles)) return;
      const episode = heldEntry(t), released = releasedEntry(t);
      if ((episode || released) && (t.pinned || t.draft || t.reserved && this.excluded(t).includes(t.reserved)
        || t.release != null && !["planning", "active"].includes(this.d.board.release(t.release)?.state ?? ""))) return;
      const planned = this.plannerPullRecord(t)?.pull === true;
      const selected = planned ? this.plannerAssignment(t, true).owner : undefined;
      if (planned && !selected) return;
      const held = planned || episode ? undefined : this.reservedHold(t); // #655: the cap holds before the ready move is offered
      if (held) { this.holdReady(t, why, held); return; }
      // The check and the slot are one synchronous step: assignOwner can yield before it writes the owner, and a second offer
      // for the same reserved owner must see this one as taking the last slot.
      if (!planned && t.reserved) { slot = t.reserved; this.readyInFlight.set(t.id, slot); }
      this.offered.add(t.id);
      offering = true;
      // A stored plan receipt still needs assignOwner's live read before an entry hold can end.
      const ready = episode || released || t.history.at(-1)?.event === "ready" ? t : this.d.board.update(t.id, HUB, "ready", {}, why);
      if (!episode && !released) this.releaseNotice(`task ${this.publicTitle(ready)} is ready: what it waited for is approved`);
      await this.assignOwner(ready, HUB, { current, ...(episode || released ? { readyReason: why } : {}), ...(planned ? { candidates: [selected!], namedOwner: selected!, planner: true } : {}) });
    } catch (e) {
      // A saved move whose delivery failed is not "could not be assigned" (#297); the console notice was printed
      // where the error was thrown. The offer stays consumed by the error's own evidence, without the readback.
      if (e instanceof PreEffectToolRefusal && e.message === "planned start is in the future") return;
      if (e instanceof AssignmentUndeliveredError) undelivered = e;
      else this.releaseNotice(`task ${this.publicTitle(stale)}: could not be assigned: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (slot) this.readyInFlight.delete(stale.id);
      if (offering && !undelivered) {
        try {
          if (!this.d.board.get(stale.id)?.owner) this.offered.delete(stale.id);
        } catch (e) {
          this.offered.delete(stale.id);
          this.releaseNotice(`task ${this.publicTitle(stale)}: could not verify assignment: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  private mine(task: Task, by: PeerId, role: "owner" | "reviewer", preEffect = false): void {
    requireLocalTaskPeer(by);
    if (role === "owner" && by !== USER) this.requireHandoffTriage(task);
    if (by !== USER && task[role] !== by) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id}: only its ${role} (${task[role] ?? "none"}) or the console user can do that`);
  }

  /**
   * #723: link the issue a task names the moment it is proposed or accepted, in advise and enforce, so the lifecycle never
   * waits for a groom. It is a local parse with no GitHub read, and it never refuses or fails the write it follows.
   */
  private linkOnWrite(task: Task): Task {
    try { return (this.d.sdlc?.config().mode ?? "off") === "off" ? task : this.linkIssue(task); }
    catch { return task; }
  }

  /**
   * #723: a title that qualifies another repository (`agent-mem#13`, `owner/repo#N`) while `refs.repo` is absent cannot link
   * (the identity needs the repository), so the proposer is told to set it. Advice only; a PII task gets none.
   */
  refsRepoHint(task: Task): string | undefined {
    if (this.isPii(task) || task.refs.repo || task.sdlc?.issue || (this.d.sdlc?.config().mode ?? "off") === "off") return undefined;
    const names = qualifiedTitleRepos(task.title);
    return names.length ? `task #${task.id}: the title names ${names.join(", ")}; set refs.repo to that repository (owner/name) so its issue links and the lifecycle shows it` : undefined;
  }

  /**
   * #798 D1: a declared path (refs, plan paths, the file part of a section anchor) inside a git submodule of this project: snapshots, facts, overlap and undo do not observe
   * inside a submodule. A notice, never a refusal: the task stays valid. Advice only, so a PII task gets none, a path whose name matches a PII pattern is not named, and a
   * task bound to another repository is judged against that one's layout, which this project's `.gitmodules` does not describe (its scope is not the project's).
   */
  submoduleNotice(task: Task): string | undefined {
    if (this.isPii(task)) return undefined;
    let submodules: string[];
    try { submodules = this.d.submodules?.() ?? []; } catch { return undefined; }
    if (!submodules.length) return undefined;
    if (this.repositories.scope(task.refs) !== this.repositories.project) return undefined;
    const declared = [...(task.refs.paths ?? []), ...(task.plan?.paths ?? []), ...(task.plan?.sections ?? []).map(anchor => anchor.split("#")[0]!).filter(Boolean)];
    const inside = new Set<string>();
    for (const path of declared) {
      let local: string;
      try { local = this.projectPath(path); } catch { continue; }
      if (local === ".." || local.startsWith("../") || isAbsolute(local)) continue;
      const hit = submodules.find(sub => local === sub || local.startsWith(`${sub}/`));
      if (hit) inside.add(hit);
    }
    const named = [...inside].filter(this.nameable).sort();
    if (!named.length) return inside.size ? "inside a submodule (path withheld, it matches a PII pattern): facts, overlap and undo do not observe it" : undefined;
    return named.map(path => `inside submodule ${path}: facts, overlap and undo do not observe it`).join("\n");
  }

  /** #694: write the one issue the task itself names (the plan-review source) into its lifecycle receipt, once; never relinks. */
  private linkIssue(task: Task): Task {
    if (this.isPii(task) || task.sdlc?.issue) return task;
    let identity: { repo: string; issue: number } | undefined;
    try { identity = this.planIssueIdentity(task); } catch { return task; }
    const next = identity && linkedReceipt(task.sdlc, identity, this.d.sdlc?.config() ?? sdlcConfig(undefined));
    return next ? this.d.board.update(task.id, HUB, "lifecycle linked", { sdlc: next }, `issue #${identity!.issue}`) : task;
  }

  /**
   * #694: the PR the hub can verify for a done, without writing it: the one open PR whose head is the done's full commit
   * (or, with no commit, its branch). The read's basis travels with it, so a task whose commit or branch changed while the
   * read was awaited never receives a PR found for another head. The done persists it only after its gates admit it, so a
   * refused done stays effect-free (#254).
   */
  private async identityLink(task: Task, refs?: TaskRefs): Promise<IdentityLink | undefined> {
    if (this.isPii(task) || task.sdlc?.pr) return undefined;
    const repository = task.sdlc?.repo ?? task.refs.repo ?? this.d.repository;
    const commit = refs?.commit ?? task.refs.commit, branch = refs?.branch ?? task.refs.branch;
    if (!repository || !commit && !branch) return undefined;
    const pr = await openPrFor(repository, commit ? { commit } : { branch }, this.d.sdlc?.gh ?? sdlcGh);
    return pr ? { repo: repository, pr, basis: { commit, branch } } : undefined;
  }

  /**
   * The task as the done's gates see it: the issue the current task names (re-resolved now, so a changed title or refs
   * counts) and the staged PR only while the done's effective commit and branch are still the ones it was read for.
   */
  private withLink(task: Task, link: IdentityLink | undefined, refs?: TaskRefs): Task {
    if (this.isPii(task) || (this.d.sdlc?.config().mode ?? "off") === "off" && link?.managedRevision === undefined) return task;
    if (link?.managedRevision !== undefined && task.history.length !== link.managedRevision) throw new PreEffectToolRefusal("managed handoff changed; inspect the task and GitHub before retrying");
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    let issue: { repo: string; issue: number } | undefined;
    if ((this.d.sdlc?.config().mode ?? "off") !== "off" && !task.sdlc?.issue) { try { issue = this.planIssueIdentity(task); } catch { issue = undefined; } }
    const commit = refs?.commit ?? task.refs.commit, branch = refs?.branch ?? task.refs.branch;
    const repository = task.sdlc?.repo ?? task.refs.repo ?? this.d.repository ?? (link?.managedRevision !== undefined ? link.repo : undefined);
    const pr = link && !task.sdlc?.pr && repository?.toLowerCase() === link.repo.toLowerCase() && link.basis.commit === commit && (link.managedRevision !== undefined ? link.basis.branch === branch : commit !== undefined || link.basis.branch === branch) ? link : undefined;
    let next = task.sdlc;
    if (issue) next = linkedReceipt(next, issue, config) ?? next;
    if (pr) next = linkedReceipt(next, { repo: pr.repo, pr: pr.pr }, config) ?? next;
    return next === task.sdlc ? task : { ...task, sdlc: next };
  }

  private planIssueIdentity(task: Task): { repo: string; issue: number } | undefined {
    const source = task.external ?? task.sdlc;
    if (source?.repo && source.issue) return { repo: source.repo, issue: source.issue };
    const repository = task.refs.repo ?? this.d.repository ?? "";
    let issues: number[];
    try { issues = specRefs(task, repository); }
    catch { throw new PreEffectToolRefusal("plan review issue identity unavailable"); }
    // #723: a title that qualifies the sibling repository `refs.repo` names (`agent-mem#13`) is a local parse, never a read.
    // A sibling shorthand next to a bare #N is two identities, refused below, never the bare one alone.
    issues = [...new Set([...issues, ...siblingTitleRefs(task.title, task.refs.repo)])];
    if (issues.length > 1) throw new PreEffectToolRefusal("plan review needs one explicit issue identity");
    return issues[0] ? { repo: repository, issue: issues[0] } : undefined;
  }

  async groomingDigest(by: PeerId, projection?: "public"): Promise<Record<string, unknown>> { return this.backlog.groomingDigest(by, projection); }

  /**
   * #694, #723: backfill lifecycle issue links with their own bounds, run first and apart from the slow metadata reads and
   * the digest, so a groom that later times out has still linked. Each call links up to 32 open tasks that still lack one
   * within a one-second budget, so later tasks are reached on later calls. A local parse; a failure skips that task only.
   */
  private backfillCursor = 0;
  private backfillIssueLinks(by: PeerId): number {
    if ((this.d.sdlc?.config().mode ?? "off") === "off") return 0;
    // ponytail: 32 links and 1 s per call; raise both only with a measured groom time on a 400-task board.
    const deadline = performance.now() + 1_000;
    let linked = 0, i = 0;
    const list = this.d.board.list(), n = list.length;
    // The scan resumes where the last call stopped, so rows that never link cannot hold later ones back.
    for (; i < n; i++) {
      if (linked >= 32 || performance.now() >= deadline) break;
      const task = list[(this.backfillCursor + i) % n]!;
      if (isClosedTaskState(task.state) || task.sdlc?.issue || this.isPii(task)) continue;
      this.planningAuthority(by);
      try { if (this.linkIssue(task) !== task) linked++; } catch { /* one task never stops the rest */ }
    }
    this.backfillCursor = n ? (this.backfillCursor + i) % n : 0;
    return linked;
  }

  /**
   * #1514: the Overview view's input. Private tasks keep only the private flag (no title, owner or history); every other task
   * carries its public title and the first-pass value `taskSample` gives, the one definition `ahub sdlc metrics` reads.
   */
  overviewInput(now: number): OverviewInput {
    const rows = this.d.board.list();
    const visibleIds = new Set(rows.filter(task => !this.isPii(task)).map(task => task.id));
    const tasks: OverviewTask[] = rows.map(task => {
      if (!visibleIds.has(task.id)) return { id: task.id, private: true, title: "", state: task.state, owner: null, created: 0, history: [] };
      const history = task.history.map(entry => ({ at: entry.at, event: entry.event, ...(entry.evidenceOnly ? { evidenceOnly: true as const } : {}) }));
      const sample = taskSample({ id: task.id, history: history.map(({ at, event }) => ({ at, event })) });
      return { id: task.id, title: String(this.publicView(task).title ?? ""), state: task.state, owner: task.owner ?? null, created: task.created, history, firstPass: sample.first_pass_approval, sampleAt: sample.at };
    });
    return { tasks, stalls: this.stalled().filter(stall => visibleIds.has(stall.task)).map(stall => ({ task: stall.task, kind: stall.cause.kind })), now };
  }

  /**
   * #481 S7: the SDLC metrics from board history, read-only. Private tasks are counted as withheld and read for nothing else; PR
   * readbacks are not made here (the cost report owns them), so merge time and same-head reruns read `unknown` unless given.
   * Detection never calls a model and the report writes nothing.
   */
  sdlcMetrics(by: PeerId, since?: unknown, merged?: { mergedAt?: Record<number, number>; ciReruns?: Record<number, number | null> }): MetricsReport {
    this.planningAuthority(by);
    if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("metrics unavailable during private work");
    let cutoff: number | undefined;
    if (since !== undefined && since !== null && since !== "") {
      cutoff = typeof since === "number" ? since : /^\d+$/.test(String(since)) ? Number(since) : Date.parse(String(since));
      if (!Number.isFinite(cutoff) || cutoff < 0) throw new PreEffectToolRefusal("since must be a time (YYYY-MM-DD or an ISO timestamp) or milliseconds");
    }
    const rows = this.d.board.list();
    const tasks: MetricTask[] = rows.map(task => ({ id: task.id, private: this.isPii(task), ...(task.reason ? { reason: task.reason } : {}), history: task.history.map(entry => ({ at: entry.at, event: entry.event,
      ...(["check run passed", "check run failed"].includes(entry.event) && entry.requestHead ? { requestHead: entry.requestHead } : {}), ...(entry.event === "done" && (entry.requestHead ?? entry.reviewCost?.head ?? entry.specReport?.head) ? { requestHead: entry.requestHead ?? entry.reviewCost?.head ?? entry.specReport?.head } : {}), ...(entry.reviewFindings?.head ? { verdictHead: entry.reviewFindings.head } : {}), ...(entry.evidenceOnly ? { evidenceOnly: true as const } : {}) })) }));
    const visibleIds = new Set(rows.filter(task => !this.isPii(task)).map(task => task.id));
    const byKind: Record<string, number> = {};
    for (const stall of this.stalled()) if (visibleIds.has(stall.task)) byKind[stall.cause.kind] = (byKind[stall.cause.kind] ?? 0) + 1;
    const stalls = { open: Object.values(byKind).reduce((sum, n) => sum + n, 0), byKind, doneWithoutWrites: rows.filter(task => visibleIds.has(task.id) && task.history.findLast(entry => entry.event === "done")?.noWrites).length };
    // #481 S7: the merge-time readback the guarded merge recorded on each merged task's receipt (host-written, never a tool input), and the two series that are not made of tasks.
    const mergedAt: Record<number, number> = {}, ciReruns: Record<number, number | null> = {}, ciRuns: Record<number, number | null> = {}, reviews: Record<number, number | null> = {}, firstPass: Record<number, 0 | 1 | null> = {}, fullGateRuns: Record<number, number | null> = {}, successfulGateRuns: Record<number, number | null> = {}, failedGateRuns: Record<number, number | null> = {}, cancelledGateRuns: Record<number, number | null> = {}, otherGateRuns: Record<number, number | null> = {}, macosShardRuns: Record<number, number | null> = {};
    for (const task of rows) {
      const guarded = task.sdlc?.merge;
      const merge = guarded?.state === "merged" ? guarded : task.sdlc?.mergeReadback;
      if (!visibleIds.has(task.id) || merge?.state !== "merged") continue;
      const cost = cleanMergeCost(merge.cost);
      const at = cost?.mergedAt ?? (merge === guarded && Number.isSafeInteger(merge.at) ? merge.at : null);
      if (at !== null) mergedAt[task.id] = at;
      if (cost) { ciReruns[task.id] = cost.ciReruns; ciRuns[task.id] = cost.ciRuns; reviews[task.id] = cost.reviews; firstPass[task.id] = cost.firstPass ?? null; fullGateRuns[task.id] = cost.fullGateRuns ?? null; successfulGateRuns[task.id] = cost.successfulGateRuns ?? null; failedGateRuns[task.id] = cost.failedGateRuns ?? null; cancelledGateRuns[task.id] = cost.cancelledGateRuns ?? null; otherGateRuns[task.id] = cost.otherGateRuns ?? null; macosShardRuns[task.id] = cost.macosShardRuns ?? null; }
    }
    return { ...sdlcMetrics(tasks, { ...(cutoff !== undefined ? { since: cutoff } : {}), ...(this.d.sdlc?.config().bands ? { bands: this.d.sdlc.config().bands } : {}), stalls, mergedAt, ciReruns, ciRuns, reviews, firstPass, fullGateRuns, successfulGateRuns, failedGateRuns, cancelledGateRuns, otherGateRuns, macosShardRuns, ...(this.d.taskTokens ? { tokens: this.safeTaskTokens() } : {}), external: this.externalSeries(), ...(merged ?? {}) }), ...(this.securityScanCounts() ? { securityScan: this.securityScanCounts() } : {}) };
  }

  /** Optional usage must never break a metrics read: a failing source reads as no tokens at all. */
  private safeTaskTokens(): Readonly<Record<number, number | null>> {
    try { return this.d.taskTokens?.() ?? {}; } catch { return {}; }
  }

  /** Latest configured scan source counts; no repository or alert text is projected. */
  securityScanCounts(): Record<string, number | null> | undefined {
    const scan = this.d.sdlc?.config().securityScan, repo = scan?.repo ?? this.d.repository;
    if (!scan || typeof repo !== "string" || !this.nameable(repo)) return undefined;
    return this.d.board.latestSecurityScanCounts(repo, scan.sources.join(","));
  }

  /** #481 S7: one point per shipped release (1 for a hotfix, 0 otherwise; a release with no recorded train is skipped, never a 0) and one per recorded security scan whose total is known. */
  private externalSeries(): Partial<Record<BandMetric, SeriesPoint[]>> {
    const rows = this.d.board.list(), privateRelease = (id: number) => rows.some(task => task.release === id && this.isPii(task));
    const hotfix = this.d.board.releases().filter(release => release.state === "shipped" && release.shippedAt !== null && release.train?.history.length && !privateRelease(release.id))
      .sort((a, b) => a.shippedAt! - b.shippedAt! || a.id - b.id).map(release => ({ value: release.train!.hotfix ? 1 : 0, task: release.id }));
    const config = this.d.sdlc?.config().securityScan, repo = config?.repo ?? this.d.repository;
    // A band needs `window` baseline points plus the newest one, and the episode walk looks back up to EPISODE_LOOKBACK more, so the series loads that many known
    // totals (unknown ones are filtered in SQL, never counted against the limit). The board caps one read at 1000 rows.
    const need = (this.d.sdlc?.config().bands?.security_open_alerts?.window ?? DEFAULT_BAND.window) + EPISODE_LOOKBACK + 2;
    const scans = config && typeof repo === "string" ? this.d.board.securityScans(repo, config.sources.join(","), need, true).map(scan => ({ value: scan.total!, task: scan.id })) : [];
    return { hotfix_rate: hotfix, security_open_alerts: scans };
  }

  /**
   * #481 S7: the scheduled security-scan baseline. Reads the open-alert counts GitHub already holds (`security-baseline.ts`), records one row per interval and then runs the
   * same band path as every other metric, so a breach is one deduplicated card. Held like every host writer; a private repository identity, a mode off, no `[security_scan]`
   * table and a scan that is not yet due all do nothing. A source GitHub will not read (not enabled, not permitted) records an unknown total, never zero. Returns the scan id.
   */
  async runSecurityScan(now = Date.now()): Promise<number | undefined> {
    const config = this.d.sdlc?.config(), scan = config?.securityScan;
    if (!config || config.mode === "off" || !scan) return undefined;
    const repo = scan.repo ?? this.d.repository;
    if (typeof repo !== "string" || !this.nameable(repo)) return undefined;
    const held = () => !!this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || !!this.d.bus.storageError;
    if (held()) return undefined;
    const sources = scan.sources.join(","), last = this.d.board.securityScans(repo, sources, 1).at(-1);
    if (last && now - last.at < scan.everyH * 3_600_000) return undefined;
    const read = await readSecurityScan(repo, scan.sources, this.d.sdlc?.gh ?? sdlcGh);
    const after = this.d.sdlc?.config();
    // The read awaited: the lifecycle, the schedule or a hold may have changed meanwhile, so nothing is written from a stale decision.
    if (!read || held() || !after || after.mode === "off" || JSON.stringify(after.securityScan) !== JSON.stringify(scan)) return undefined;
    const id = this.d.board.recordSecurityScan({ repo, sources, counts: read.counts as Record<string, number | null>, total: read.total });
    this.proposeFromBands();
    return id;
  }

  /**
   * #481 S7: act on the band tiers, deterministically and once per breach episode. An episode is a run of non-ok values for one metric
   * (`BandResult.episode`, derived from history), so a sustained shift is one episode however many tasks finish inside it. `log` is one
   * hub notice, `diagnose` one read-only `triage` backlog task and `propose` one `plan` backlog card naming the metric and its evidence.
   * A metric with an open band card (a backlog or open task whose detail carries its key) writes nothing more, so a value that grows
   * from diagnose to propose inside one episode does not add a second card. Held while the hub is stopping, recovering or has a
   * storage error, like every host writer. The text is fixed words, numbers and task ids, never task text, and no GitHub issue is
   * created. Returns the task ids created.
   */
  /**
   * Whether `proposeFromBands` would run now, and a signature of what it would read. The daemon timer records a board revision only for a
   * pass that ran, and re-runs when the signature changes (a reload that enables bands or edits them on an idle board).
   */
  bandsState(): { ready: boolean; signature: string } {
    const config = this.d.sdlc?.config();
    const configured = !!config && config.mode !== "off" && !!config.bands && Object.keys(config.bands).length > 0;
    // The release and scan series do not move the task board's revision, so what they last held is part of the signature: a shipped release or a new scan row is a reason to run again.
    const external = configured ? this.externalSeries() : {};
    return { ready: configured && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError,
      signature: configured ? JSON.stringify([config!.mode, config!.bands, config!.securityScan ?? null, external.hotfix_rate?.length ?? 0, external.security_open_alerts?.at(-1)?.task ?? 0]) : "" };
  }

  proposeFromBands(by: PeerId = HUB): number[] {
    requireLocalTaskPeer(by);
    const config = this.d.sdlc?.config();
    if (!config || config.mode === "off" || !config.bands || !Object.keys(config.bands).length) return [];
    if (this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) return [];
    if (by !== HUB && by !== USER) this.planningAuthority(by);
    const report = this.sdlcMetrics(by === HUB ? USER : by);
    if (report.bands === "off") return [];
    const rows = this.d.board.list();
    const bandRows = rows.filter(row => row.history[0]?.by === HUB && row.detail?.startsWith("Band breach key: "));
    const keyOf = (row: Task) => row.detail!.split("\n")[0]!.slice("Band breach key: ".length);
    const seen = new Set(bandRows.map(keyOf));
    // A card counts as open while its task is not closed: the planner has not yet decided on it.
    const open = new Set(bandRows.filter(row => !isClosedTaskState(row.state)).map(row => keyOf(row).split(":")[0]!));
    const created: number[] = [];
    // Fixed words and a number: a release or a security scan is named by its id, a task by `task #id`.
    const subjectText = (band: BandResult, id: number) => band.subject === "release" ? `release #${id}` : band.subject === "scan" ? `security scan #${id}` : `task #${id}`;
    for (const band of report.bands as BandResult[]) {
      if (band.tier === "ok" || band.lastTask === null || band.episode === null) continue;
      const key = `${band.metric}:#${band.episode}`;
      if (band.tier === "log") {
        const marker = `${key}:log`;
        if (!open.has(band.metric) && this.d.board.recordBandNotice(marker)) this.releaseNotice(`sdlc band: ${band.metric} is ${band.reason}; last value ${band.last} on ${subjectText(band, band.lastTask)}`);
        continue;
      }
      if (seen.has(`${key}:propose`) || seen.has(`${key}:diagnose`) || open.has(band.metric)) continue;
      const tier = band.tier === "propose" ? "propose" : "diagnose";
      const full = `${key}:${tier}`;
      const evidence = `metric ${band.metric}; newest value ${band.last} on ${subjectText(band, band.lastTask)}; episode began at ${subjectText(band, band.episode)}; baseline mean ${band.mean}, deviation ${band.sd} over ${band.baseline} ${band.subject === "release" ? "releases" : band.subject === "scan" ? "scans" : "tasks"}; ${band.reason}`;
      const diagnose = tier === "diagnose";
      const title = diagnose ? `Diagnose SDLC metric ${band.metric}: read-only triage` : `Review SDLC metric ${band.metric}: control band breach`;
      const detail = `Band breach key: ${full}\n${evidence}\n${diagnose
        ? `Read-only triage for the planner: inspect the recent ${band.subject === "release" ? "releases" : band.subject === "scan" ? "security scans" : "task histories"} behind this metric and report what changed. Do not edit files, branches or the board.`
        : "Backlog card for the planner: decide whether this breach needs a process change. It names the metric and its evidence; it opens no GitHub issue."}`;
      const draft = { title, detail, refs: {} };
      const signals = this.signalsFor(draft);
      if (this.isPii({ signals }) || !this.candidateTextAllowed(`${title}\n${detail}`)) continue;
      const proposal = this.d.board.propose(HUB, { ...draft, class: diagnose ? "triage" : "plan", backlog: true, signals });
      this.incomingBacklog.add(proposal.id); seen.add(full); open.add(band.metric); created.push(proposal.id);
    }
    for (const id of created) this.releaseNotice(`task #${id}: SDLC control band breach proposed in the backlog`);
    return created;
  }

  /** The open task each schedule made: a hub-written card (first history entry by the hub) whose detail starts with the schedule marker and that is not closed. */
  openScheduled(): Map<string, number> {
    const open = new Map<string, number>();
    for (const row of this.d.board.list()) {
      const key = row.history[0]?.by === HUB && !isClosedTaskState(row.state) ? scheduleKeyOf(row.detail) : undefined;
      if (key !== undefined && !open.has(key)) open.set(key, row.id);
    }
    return open;
  }

  /** Whether a scheduled run may write now: the same holds as every host writer (stopping or recovering, held by the daemon, a storage error). */
  schedulesHeld(): boolean { return !!this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || !!this.d.bus.storageError; }

  /**
   * #1329 part 2 (AC3): the memory-review card a call runs under. A card scopes its owner's turn on that card and nothing
   * else: the reviewer reviews it rather than running it, and the owner's work on another task keeps every tool. The turn's
   * own attribution names the card (`Tasks.ownerTurnTasks` excludes a `review` card), so the caller passes that task id
   * instead of the peer's identity. The card is the hub's own (schedule marker in its detail), so a peer cannot widen its
   * scope by writing one, and a closed or not-yet-started card scopes nothing.
   */
  reviewCardFor(by: PeerId, taskId: number | undefined): Task | undefined {
    if (by === HUB || by === USER || taskId === undefined) return undefined;
    const card = this.d.board.get(taskId);
    if (!card || card.owner !== by || !memoryReviewTask(card)) return undefined;
    return card.state === "in_progress" || card.state === "changes_requested" ? card : undefined;
  }

  private schedulesRunning = false;
  /** 1 while a schedules pass is running (its PII screen and triage are awaited), so a recovery commit waits for it like it waits for `checksPending` and `autoPullsPending`: a run mid-admission would write after the commit's digest. */
  schedulesPending = (): number => (this.schedulesRunning ? 1 : 0);
  /**
   * One due schedule's run: the hold, the open-task rule and the proposal, shared by the timer and `ahub schedule run`, so a manual run can never do what a due
   * one may not. `propose` asks the fence again right before its board write, so a run admitted and then overtaken by a hold writes nothing and counts as a skip.
   */
  private async runSchedule(store: ScheduleStore, entry: ScheduleEntry, now: number, extraHold: () => boolean, manual = false): Promise<ScheduleRunResult> {
    const hold = () => this.schedulesHeld() || extraHold() ? "the hub is held" : undefined;
    // A skipped tick is counted for the timer only: a person's refused run is not a missed period, so it never feeds the coalescing count.
    const skip = () => { if (!manual) store.skipped(entry.id); };
    if (hold()) { skip(); return { id: entry.id, outcome: "held" }; }
    const open = this.openScheduled().get(entry.id);
    if (open !== undefined) { skip(); return { id: entry.id, outcome: "waiting", task: open }; }
    // The PII screen and triage are awaited inside `propose`, and a hold can begin during them (shutdown, recovery, a storage error). `propose` asks this fence
    // again right before its board write, so a run that was admitted and then overtaken by a hold writes nothing and counts as a skip, like one held at the start.
    // The same fence also reads the schedule's pause generation (#335): a person who paused or resumed it after this run was admitted has changed what should happen,
    // so the run writes nothing. A timer run that finds it paused or resumed meanwhile is dropped (the next pass decides); a person's own run never races its own command.
    const admitted = store.epoch(entry.id);
    let overtaken = false, changed = false, baseClass: TaskClass | undefined, owner: PeerId | undefined;
    const detail = scheduledDetail(entry);
    const fence = (screenedSignals?: readonly string[]) => {
      const reason = hold(); if (reason) overtaken = true;
      if (!reason && baseClass === "review" && owner) {
        try { this.requireReviewOwnerAdmission({ title: entry.title, detail, class: baseClass, owner, ...(screenedSignals === undefined ? {} : { signals: screenedSignals }) }, entry.id === MEMORY_REVIEW_SCHEDULE_ID ? { ownerSetting: "memory.review.peer" } : {}); }
        catch (error) { return error instanceof Error ? error.message : "review-class owner admission failed"; }
      }
      if (!reason && !manual && store.epoch(entry.id) !== admitted) { changed = true; return "the schedule was paused or resumed"; }
      return reason;
    };
    try {
      // #2004: review-class routing chooses no owner; its producer must name an eligible owner explicitly.
      baseClass = profileClass(entry.class, this.d.profileData ?? this.d.profile);
      owner = entry.owner;
      if (baseClass === "review" && !owner) {
        const next = entry.id === MEMORY_REVIEW_SCHEDULE_ID
          ? "set memory.review.peer to an eligible peer, then run ahub schedule run memory-review"
          : `set an explicit owner for schedule ${entry.id}, then run ahub schedule run ${entry.id}`;
        // refusal:by-design world-action: the person must set the machine-local schedule owner before it can create review-class work.
        throw new PreEffectToolRefusal(`review-class schedule ${entry.id} has no explicit owner; ${next}`);
      }
      if (baseClass === "review" && owner) this.requireReviewOwnerAdmission({ title: entry.title, detail, class: baseClass, owner }, entry.id === MEMORY_REVIEW_SCHEDULE_ID ? { ownerSetting: "memory.review.peer" } : {});
      const task = await this.propose(HUB, { title: entry.title, detail, class: entry.class, backlog: entry.queue === "backlog",
        ...(owner ? { owner } : {}) }, undefined, undefined, fence);
      store.ran(entry.id, now, task.id);
      return { id: entry.id, outcome: "ran", task: task.id };
    } catch (error) {
      if (changed) return { id: entry.id, outcome: "changed" };
      if (overtaken) { try { skip(); } catch { /* the store closed with the hub */ } return { id: entry.id, outcome: "held" }; }
      store.failed(entry.id, sanitize((error as Error).message));
      return { id: entry.id, outcome: "failed" };
    }
  }

  /**
   * #512a: one pass over the machine-local schedules. A schedule is due once `every` has passed since its period began (first sight, then its last run).
   * A due schedule proposes at most one task per pass, through `propose` like any proposal (the PII screen, triage, routing and notices all apply), and none
   * while the task its previous run made is still open. While the hub is held the whole pass skips and every due schedule counts the skip, so a long hold
   * ends in one run per schedule, never a burst. A run restarts the period at `now`: nothing a restart or a hold missed is replayed. Returns what each due schedule did.
   */
  async proposeFromSchedules(store: ScheduleStore, entries: readonly ScheduleEntry[], now: number, extraHold: () => boolean = () => false): Promise<ScheduleRunResult[]> {
    if (this.schedulesRunning) return [];
    this.schedulesRunning = true;
    const out: ScheduleRunResult[] = [];
    try {
      store.prune(entries.map(entry => entry.id));
      for (const entry of entries) {
        const row = store.ensure(entry.id, now);
        if (row.paused) continue; // #335: a person's pause is neither a run nor a skipped tick
        if (now < scheduleNext(entry, row.anchor)) continue;
        out.push(await this.runSchedule(store, entry, now, extraHold));
      }
    } finally { this.schedulesRunning = false; }
    return out;
  }

  /**
   * #335: `ahub schedule run <id>`. The person runs one configured schedule now, whatever its period says. It takes the same pass guard as the timer (so it never
   * overlaps one), the same hold, open-task and `propose` path (`runSchedule`), and restarts that schedule's period on success like a due run. A paused schedule
   * runs too: a pause stops the timer, not the person. Only the person may.
   */
  async runScheduleNow(by: PeerId, store: ScheduleStore, entries: readonly ScheduleEntry[], id: unknown, now: number, extraHold: () => boolean = () => false): Promise<ScheduleRunResult & { reason?: string }> {
    if (!this.personOrConductor(by)) throw new PreEffectToolRefusal("schedule run is a console command");
    const entry = typeof id === "string" ? entries.find(candidate => candidate.id === id) : undefined;
    if (!entry) throw new PreEffectToolRefusal(`no schedule ${typeof id === "string" ? JSON.stringify(id.slice(0, 64)) : "named"}; ahub schedule list shows the configured ones`);
    if (this.schedulesRunning) throw new PreEffectToolRefusal("a schedules pass is running; try again in a moment");
    this.schedulesRunning = true;
    try {
      store.ensure(entry.id, now);
      // #933: the board-write fence asks the hold again after the PII screen, so a conductor whose role or connection ended meanwhile writes nothing.
      const result = await this.runSchedule(store, entry, now, () => extraHold() || !this.personOrConductor(by), true);
      const reason = result.outcome === "failed" ? store.get(entry.id)?.last_error ?? undefined : undefined;
      return reason ? { ...result, reason } : result;
    } finally { this.schedulesRunning = false; }
  }

  /** #335: pause or resume one configured schedule. Only the person may; resuming starts a fresh period, so a pause is never replayed as a run. */
  setSchedulePaused(by: PeerId, store: ScheduleStore, entries: readonly ScheduleEntry[], id: unknown, paused: boolean, now: number): void {
    if (!this.personOrConductor(by)) throw new PreEffectToolRefusal(`schedule ${paused ? "pause" : "resume"} is a console command`);
    const entry = typeof id === "string" ? entries.find(candidate => candidate.id === id) : undefined;
    if (!entry) throw new PreEffectToolRefusal(`no schedule ${typeof id === "string" ? JSON.stringify(id.slice(0, 64)) : "named"}; ahub schedule list shows the configured ones`);
    store.setPaused(entry.id, paused, now);
  }

  /**
   * #336 (#512c): one pass over the machine-local folder triggers, on the schedules timer. Each trigger's folder is read once (never watched). The first poll of a trigger
   * records what is already there and proposes nothing, so adding a trigger to a full inbox does not flood the board; after that a file the trigger has not recorded (by
   * real path and content hash) is registered as a source through `register` and proposes ONE task through `propose` as the hub, which names the source id and never the
   * file's name or path. A rename or a touch keeps the hash and proposes nothing. While the hub is held nothing is read or recorded, so the files wait for the next poll.
   * A file is recorded only after its task exists, so a failure or a hold between the two leaves it to be tried again (a crash in that window can repeat one task; it
   * never loses a file). At most MAX_NEW_PER_POLL files per trigger per pass.
   */
  async runFolderTriggers(store: FolderStorePort, entries: readonly FolderEntry[], scan: (entry: FolderEntry) => FolderScan, register: (file: ScannedFile) => { id: string; private: boolean }, now: number, extraHold: () => boolean = () => false): Promise<FolderRunResult[]> {
    if (this.schedulesRunning) return [];
    this.schedulesRunning = true;
    const out: FolderRunResult[] = [];
    try {
      store.prune(entries.map(entry => entry.id));
      for (const entry of entries) out.push(await this.runFolderTrigger(store, entry, scan, register, now, extraHold));
    } finally { this.schedulesRunning = false; }
    return out;
  }

  private async runFolderTrigger(store: FolderStorePort, entry: FolderEntry, scanOf: (entry: FolderEntry) => FolderScan, register: (file: ScannedFile) => { id: string; private: boolean }, now: number, extraHold: () => boolean): Promise<FolderRunResult> {
    const hold = () => this.schedulesHeld() || extraHold() ? "the hub is held" : undefined;
    if (hold()) return { id: entry.id, outcome: "held", tasks: [], files: 0 };
    const scan = scanOf(entry);
    // A refused folder never starts the trigger: when it becomes readable, what is in it then is the baseline, not news.
    if (scan.refused) { store.polled(entry.id, now, scan.refused); return { id: entry.id, outcome: "refused", tasks: [], files: 0, reason: scan.refused }; }
    // The baseline is every file already in the folder when the trigger starts. A folder too big to hash in one poll (the scan's budget, `truncated`) is baselined over
    // several polls: each records what it read and proposes nothing, and the poll that reaches the end of the folder completes it. Only then is a file news.
    if (!store.baselined(entry.id)) {
      store.begin(entry.id, now);
      for (const file of scan.files) if (!file.seen) store.record(entry.id, file, null, now);
      if (!scan.truncated) store.markBaselined(entry.id, now); else store.polled(entry.id, now);
      return { id: entry.id, outcome: "baseline", tasks: [], files: scan.files.length };
    }
    // A file the trigger already knows by content (a rename, a touch, a copy) proposes nothing, but its new path, size and mtime are recorded, so the next scan finds it with
    // `known` instead of hashing it again: otherwise such files would spend the hash budget on every poll and starve a genuinely new one behind them.
    for (const file of scan.files) if (!file.seen && !store.isNew(entry.id, file.sha256)) store.observe(entry.id, file, now);
    // `isNew` is asked again for each file below, not only here: two files with the same new bytes can arrive before one poll, and the first one's record must suppress the second.
    const fresh = scan.files.filter(file => !file.seen && store.isNew(entry.id, file.sha256));
    const tasks: number[] = [];
    let error: string | undefined;
    for (const file of fresh) {
      if (tasks.length >= MAX_NEW_PER_POLL || hold()) break;
      if (!store.isNew(entry.id, file.sha256)) { store.observe(entry.id, file, now); continue; } // a duplicate found inside the loop: recorded, never a second task
      let overtaken = false, baseClass: TaskClass | undefined, owner: PeerId | undefined;
      const admissionDetail = folderDetail(entry, "src:0000000000000000");
      const fence = (screenedSignals?: readonly string[]) => {
        const reason = hold(); if (reason) { overtaken = true; return reason; }
        if (baseClass === "review" && owner) {
          try { this.requireReviewOwnerAdmission({ title: entry.title, detail: admissionDetail, class: baseClass, owner, ...(screenedSignals === undefined ? {} : { signals: screenedSignals }) }); }
          catch (error) { return error instanceof Error ? error.message : "review-class owner admission failed"; }
        }
        return undefined;
      };
      try {
        baseClass = profileClass(entry.class, this.d.profileData ?? this.d.profile);
        owner = entry.owner;
        if (baseClass === "review" && !owner) {
          // refusal:by-design world-action: the person must set the machine-local folder-trigger owner before the file can make a task.
          throw new PreEffectToolRefusal(`review-class folder trigger ${entry.id} has no explicit owner; set its owner in folder_triggers, then retry`);
        }
        if (baseClass === "review" && owner) this.requireReviewOwnerAdmission({ title: entry.title, detail: admissionDetail, class: baseClass, owner });
        const source = register(file);
        const task = await this.propose(HUB, { title: entry.title, detail: folderDetail(entry, source.id), class: entry.class, backlog: entry.queue === "backlog", ...(owner ? { owner } : {}) }, undefined, undefined, fence);
        store.record(entry.id, file, task.id, now);
        tasks.push(task.id);
      } catch (caught) {
        if (overtaken) break;
        error = sanitize((caught as Error).message);
        break; // the next poll tries this file again; later files wait behind it so order is kept
      }
    }
    store.polled(entry.id, now, error);
    return { id: entry.id, outcome: error ? "failed" : tasks.length ? "ran" : "none", tasks, files: fresh.length, ...(scan.truncated ? { more: true as const } : {}), ...(error ? { reason: error } : {}) };
  }

  /** S10 read-only planner report; S7 owns rolling bands and automatic board proposals. */
  async costReport(by: PeerId, repository?: unknown, scopePrs?: readonly number[]): Promise<Record<string, unknown>> {
    const authority = () => {
      this.planningAuthority(by);
      if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("cost report unavailable during private work");
    };
    authority();
    const repo = repository ?? this.d.repository;
    if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.startsWith("-") || !this.nameable(repo)) throw new PreEffectToolRefusal("cost report requires a public owner/repository identity");
    const deadline = performance.now() + 20_000;
    const bounded = (args: string[], timeout?: number, cwd?: string, cap?: number) => performance.now() < deadline
      ? (this.d.sdlc?.gh ?? sdlcGh)(args, Math.max(1, Math.min(timeout ?? 10_000, deadline - performance.now())), cwd, cap)
      : Promise.resolve({ code: 1, stdout: "" });
    const requested = scopePrs === undefined ? undefined : new Set(scopePrs);
    const linked = () => this.d.board.list().filter(task => task.sdlc?.repo?.toLowerCase() === repo.toLowerCase() && Number.isSafeInteger(task.sdlc.pr) && task.sdlc.pr! > 0 && (!requested || requested.has(task.sdlc.pr!)));
    const ids = [...new Set(linked().filter(task => !this.isPii(task)).map(task => task.sdlc!.pr!))].sort((a, b) => a - b);
    const observations: import("./cost-governance.ts").CostPr[] = [];
    let incomplete = ids.length > 16;
    for (const pr of ids.slice(0, 16)) {
      authority();
      if (linked().some(task => task.sdlc?.pr === pr && this.isPii(task))) continue;
      if (performance.now() >= deadline) { incomplete = true; break; }
      const evidence = await readPrCostHistory(repo, pr, (args, timeout, cwd, cap) => {
        authority();
        const fresh = linked().filter(task => task.sdlc?.pr === pr);
        if (!fresh.length || fresh.some(task => this.isPii(task))) return Promise.resolve({ code: 1, stdout: "" });
        return bounded(args, timeout, cwd, cap);
      });
      if (evidence) observations.push(evidence); else incomplete = true;
    }
    authority();
    const current = linked();
    const visiblePrs = new Set(current.filter(task => !this.isPii(task)).map(task => task.sdlc!.pr!));
    for (const task of current) if (this.isPii(task)) visiblePrs.delete(task.sdlc!.pr!);
    if (JSON.stringify([...visiblePrs].sort((a, b) => a - b)) !== JSON.stringify(ids)) incomplete = true;
    const report = costMetrics(current.map(task => ({ repo, pr: task.sdlc!.pr!, private: this.isPii(task), history: task.history })), observations.filter(pr => visiblePrs.has(pr.pr)));
    const scoped = current.filter(task => visiblePrs.has(task.sdlc!.pr!) && !this.isPii(task));
    const scopedIds = new Set(scoped.map(task => task.id));
    const stalls = { noWrites: this.stalled().filter(stall => stall.cause.kind === "no-writes" && scopedIds.has(stall.task)).length, doneWithoutWrites: scoped.filter(task => task.history.findLast(entry => entry.event === "done")?.noWrites).length };
    return { ...report, stalls, truncated: report.truncated || incomplete, ...(current.some(task => this.isPii(task)) ? { privateTasks: "withheld" } : {}), bands: "see ahub sdlc metrics" };
  }

  async planReviewGap(task: Task): Promise<string | undefined> {
    const receipt = task.sdlc?.planReview;
    if (!receipt) return "plan not reviewed since proposal";
    if (!receipt.planner || !Number.isFinite(receipt.recordedAt)) return "plan not reviewed since planning revision change";
    if (planRevisionChanged(task, receipt.planningRevision)) return "plan not reviewed since planning revision change";
    if (receipt.scope && JSON.stringify(receipt.scope) !== JSON.stringify(cleanCostPlan(task.plan ?? {}))) return "plan not reviewed since cost scope change";
    const identity = this.planIssueIdentity(task);
    if (identity?.issue && this.isPii(task)) return "private issue plan review evidence unavailable";
    if (!identity?.issue) return receipt.issue ? "plan not reviewed since issue identity change" : undefined;
    if (!identity.repo || typeof receipt.issue?.repo !== "string" || receipt.issue.repo.toLowerCase() !== identity.repo.toLowerCase() || receipt.issue.issue !== identity.issue) return "plan not reviewed since issue identity change";
    const current = await readPlanIssueMetadata(identity.repo, identity.issue, this.d.sdlc?.gh ?? sdlcGh);
    if (!current) return "plan review issue metadata unavailable";
    if (current.state !== "OPEN") return "plan review issue is closed";
    return current.editedAt !== receipt.issue.editedAt ? "plan not reviewed since issue edit" : undefined;
  }

  /** Planner authority and issue edit evidence are rechecked across every external await. */
  async recordPlanReview(by: PeerId, id: unknown, input: unknown): Promise<Task> {
    this.plannerWriteAuthority(by);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new PreEffectToolRefusal("plan review needs a revision and reason");
    const raw = input as Record<string, unknown>;
    if (Object.keys(raw).some(key => !["revision", "reason", "review", "ci"].includes(key)) || !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 0
      || typeof raw.reason !== "string" || !raw.reason.trim() || raw.reason.length > 1000) throw new PreEffectToolRefusal("plan review needs a current revision and bounded reason");
    const task = this.need(id, false, true, true), revision = raw.revision as number;
    this.planReviewAuthority(by, task);
    if (isClosedTaskState(task.state)) throw new PreEffectToolRefusal("closed work is final");
    const checkRevision = (row: Task) => {
      const current = row.planningRevision ?? 0;
      if (current === revision) return;
      if (this.isPii(row)) throw new PreEffectToolRefusal("planning revision changed");
      throw new PreEffectToolRefusal(`planning revision changed: current is ${current}. Read hub_planner_groom or hub_task_show before retrying hub_plan_review.`);
    };
    checkRevision(task);
    let scope: CostPlan;
    try { scope = cleanCostPlan({ ...task.plan, ...("review" in raw ? { review: raw.review } : {}), ...("ci" in raw ? { ci: raw.ci } : {}) }, { review: "review" in raw ? "" : "plan", ci: "ci" in raw ? "" : "plan" }); }
    catch (error) { throw new PreEffectToolRefusal(error instanceof CostScopeError ? error.message : "invalid review or CI cost scope"); }
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined), mode = config.mode;
    if (!scope.review || !scope.ci) {
      if (mode === "enforce") throw new PreEffectToolRefusal("review and CI cost scope required for a new plan receipt");
      if (mode === "advise") this.releaseNotice(`task ${this.publicTitle(task)}: cost scope unspecified`);
    }
    // #1645 T4, AC5: a plan's review metadata is cost metadata and may ask for more than the floor, never less. No tier exists before a filed inventory,
    // so the plan review compares against the floor; where a tier does exist the review request, the brief and the merge gate pass that tier's minimum.
    // Only a `[risk]` project is checked, so AC4 keeps every other project's plan reviews byte for byte.
    const floor = config.risk ? riskPlanFloor(scope.review) : undefined;
    if (floor) {
      if (mode === "enforce") throw new PreEffectToolRefusal(`${floor}; name at least one reviewer in review.reviewers (or drop scope none), then call hub_plan_review again`);
      if (mode === "advise") this.releaseNotice(`task ${this.publicTitle(task)}: ${floor}`);
    }
    const flow = task.history.length, withheld = await this.withholds("note", raw.reason, task);
    this.plannerWriteAuthority(by);
    const observed = this.need(task.id, false, true, true);
    this.planReviewAuthority(by, observed);
    checkRevision(observed);
    if (observed.history.length !== flow) throw new PreEffectToolRefusal("plan review changed during readback");
    const identity = this.planIssueIdentity(observed);
    if (identity?.issue && this.isPii(observed)) throw new PreEffectToolRefusal("private issue plan review readback unavailable");
    const issue = identity?.repo && identity.issue ? await readPlanIssueMetadata(identity.repo, identity.issue, this.d.sdlc?.gh ?? sdlcGh) : undefined;
    if (identity?.issue && !issue) throw new PreEffectToolRefusal("plan review issue metadata unavailable");
    if (issue && !this.isPii(task) && !this.nameable(JSON.stringify(issue))) throw new PreEffectToolRefusal("plan review metadata matches a PII pattern");
    this.plannerWriteAuthority(by);
    const current = this.need(task.id, false, true, true);
    const authorship = this.planReviewAuthority(by, current), conductorRun = by !== USER && this.isPerson(by);
    const triaged = pendingTriage(current) && (by === USER || handoffTriage(current, this.d.roles) === by && this.d.bus.isRostered(by));
    checkRevision(current);
    if (current.history.length !== flow) throw new PreEffectToolRefusal("plan review changed during readback");
    let updated = this.d.board.update(current.id, by, "plan reviewed", { ...(Object.keys(scope).length ? { plan: { ...current.plan, ...scope } } : {}), sdlc: { ...current.sdlc, stage: current.sdlc?.stage ?? lifecycleStage(config, "plan"),
      planReview: { planner: by, ...authorship, ...(conductorRun ? { conductorRun: true as const } : {}), planningRevision: revision, recordedAt: Date.now(), ...(Object.keys(scope).length ? { scope } : {}), ...(issue ? { issue } : {}) } } }, raw.reason.trim() + (conductorRun ? CONDUCTOR_RUN : ""), { ...(triaged ? { handoffTriage: "released" as const } : {}), ...authorship, ...(withheld ? { withheld: true } : {}), ...(conductorRun ? { personStep: { instructed: true as const } } : {}), personStepSubject: { kind: "plan-review", id: planFingerprint(current.plan ?? {}) } }, flow);
    this.planReviewRequests.delete(updated.id);
    if (config.mode !== "off") updated = this.linkIssue(updated); // #694
    if (updated.state === "proposed" && !updated.owner && !this.waitsFor(updated).length) {
      this.offered.delete(updated.id);
      try { await this.offerReady(updated, "planner review recorded"); }
      catch { this.releaseNotice(`task #${updated.id}: plan review saved; inspect its owner delivery before retrying`); }
    }
    return this.d.board.get(updated.id) ?? updated;
  }

  /** Artifact links and claimed local gates stay on the board; no outside text is accepted. */
  /**
   * `hub_sdlc_record` (#509a): the receipt may also name `deliverables`. They are split off here, claims vetted and the files hashed by the hub,
   * and only then is the rest recorded as before. A receipt with deliverables and nothing else records just the deliverables.
   */
  async recordSdlc(by: PeerId, id: unknown, input: unknown): Promise<Task> {
    const requestCheck = this.requestCheck(by);
    const spec = await this.specStageGate(by, id, input);
    requestCheck();
    // #2279: the spec gate awaits, and a stage-only receipt returns below without hashing. A grant that ended during the gate must not fall through
    // to a role the caller still holds (task owner or reviewer here, a planner stage in recordLifecycle).
    this.recheckStepGrant(by);
    if (!input || typeof input !== "object" || Array.isArray(input) || !("deliverables" in input)) return this.recordLifecycle(by, id, input, undefined, spec?.carry);
    const { deliverables, ...receipt } = input as Record<string, unknown>;
    const task = this.need(id, false, true);
    // The lifecycle call admits a planner for a stage-only receipt, so this rule is what keeps a non-owner planner from committing records it never hashed.
    if (!this.isPerson(by) && by !== task.owner && by !== task.reviewer) throw new PreEffectToolRefusal("only the task owner, reviewer or console user may record lifecycle evidence");
    const claims = this.deliverableClaims(deliverables, task);
    const records = await this.hashClaims(claims, task, true);
    requestCheck();
    const current = this.need(id, false, true);
    if (current.history.length !== task.history.length) throw new PreEffectToolRefusal("task changed while its deliverables were hashed; record them again");
    // #2279: the grant that admitted this request can end while the hub hashes, as a conductor role removed mid-step does. The claims are stripped
    // before the await, so the lifecycle call would otherwise admit the peer by another arm (a planner stage) and commit the passed records.
    this.recheckStepGrant(by);
    // No owner rule is repeated here: any reassignment during the hash appends history, and the comparison above already refuses that row. Measured by
    // mutating the rule to `false`, which left every case green.
    return this.recordLifecycle(by, id, receipt, records, spec?.carry);
  }

  recordLifecycle(by: PeerId, id: unknown, input: unknown, deliverables?: DeliverableRecord[], specCarry?: object, syncRepair = false): Task {
    requireLocalTaskPeer(by);
    const task = this.stagedSpec(by, this.need(id, false, true), specCarry);
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    const next = sdlcReceipt(input, task.sdlc, config, VERSION);
    const definition = stageDefinition(config, next.stage);
    const plannerStage = !!input && typeof input === "object" && !Array.isArray(input) && Object.hasOwn(input, "stage")
      && Object.keys(input).every(key => ["stage", "repo", "issue"].includes(key))
      && (definition?.actor === "planner" || definition?.actor === "owner/planner") && this.taskPlanner(task).includes(by);
    if (!this.isPerson(by) && by !== task.owner && by !== task.reviewer && !plannerStage && !syncRepair) throw new PreEffectToolRefusal("only the task owner, reviewer or console user may record lifecycle evidence; a stage planner may record stage identity");
    // The spec identity is person-owned in enforce. No observation cache or restart can reopen a relink bypass.
    const specRelink = (task.sdlc?.repo !== undefined && next.repo !== task.sdlc.repo) || (task.sdlc?.issue !== undefined && next.issue !== task.sdlc.issue);
    if (config.mode === "enforce" && !this.isPerson(by) && specRelink) throw new PreEffectToolRefusal("only the person may relink an established repository or issue in enforce");
    if (next.redFirst && input && typeof input === "object" && "redFirst" in input && !this.isPii(task) && !this.publicMetadataText(JSON.stringify(next.redFirst))) throw new PreEffectToolRefusal("red-first metadata matches a PII pattern; use private work");
    // #481 S1: entering a build stage in enforce needs the person's spec acceptance; the person may move any stage.
    if (config.mode === "enforce" && !this.isPerson(by) && next.stage !== task.sdlc?.stage && definition && canonicalStage(definition.base) === "build" && specState(next, undefined) === "missing") throw new PreEffectToolRefusal(this.specText(task, "missing", "blocked"));
    if (config.mode === "enforce" && config.definitions && input && typeof input === "object" && "stage" in input && next.stage !== task.sdlc?.stage && !this.isPerson(by)) {
      const actor = definition?.actor;
      const acts = actor === "owner" ? by === task.owner : actor === "reviewer" ? by === task.reviewer : actor === "planner" ? this.taskPlanner(task).includes(by) : actor === "owner/planner" && (by === task.owner || this.taskPlanner(task).includes(by));
      if (!acts) throw new PreEffectToolRefusal(`lifecycle stage requires its ${actor ?? "unknown"} actor or the person`);
    }
    if (input && typeof input === "object" && ("criteria" in input || "phase" in input)) {
      this.mine(task, by, "reviewer", true);
      // Screen whichever name stored the checklist: off keeps the #257 phase key (#481 S8).
      const checklist = checklistOf(next);
      if (checklist && !this.isPii(task) && !this.nameable(JSON.stringify(checklist))) throw new PreEffectToolRefusal("checklist metadata matches a PII pattern; use private work");
    }
    // Recording a head is the reviewer's; a head dropped because the repo or PR changed is not a recording, and a
    // head supplied with a new PR identity is one even when its value is unchanged (#382).
    const suppliedHead = !!input && typeof input === "object" && (input as { reviewedHead?: unknown }).reviewedHead !== undefined;
    const artifactChanged = next.repo !== task.sdlc?.repo || next.pr !== task.sdlc?.pr;
    if (next.reviewedHead !== undefined && (next.reviewedHead !== task.sdlc?.reviewedHead || (suppliedHead && artifactChanged))) this.mine(task, by, "reviewer", true);
    const departure = task.history.findLast((_, index) => this.departures.valid(task, index))?.planDeparture;
    const invalidatesDeparture = !!departure && (artifactChanged || next.localHead !== task.sdlc?.localHead && next.localHead !== undefined && next.localHead !== departure.head || next.reviewedHead !== task.sdlc?.reviewedHead && next.reviewedHead !== undefined && next.reviewedHead !== departure.head);
    const conductorRun = by !== USER && this.isPerson(by);
    const recorded = this.commitSpecCarry(by, specCarry, task.id, by, "lifecycle", { sdlc: next }, undefined, { ...this.planObservation({ ...task, sdlc: next }), ...(invalidatesDeparture ? { planDepartureInvalidated: true } : {}), ...(deliverables ? { deliverables } : {}), ...(conductorRun ? { personStep: { instructed: true as const } } : {}), ...(this.isPerson(by) && next.stage ? { personStepSubject: { kind: "record", id: next.stage } } : {}) });
    this.watchCi(recorded);
    return recorded;
  }

  /** The board as the merge queue and the guarded merge read it (#786): ids, dependencies, privacy, receipts, findings and plans. */
  private deliveryLinks(config: SdlcConfig): DeliveryTask[] {
    return this.d.board.list().map(t => ({ id: t.id, after: t.deps ?? [], private: this.isPii(t), latestHead: this.reviewHead(t), approval: approvalBinding(t), receipt: t.sdlc, phase: this.isPii(t) ? undefined : this.workflowView(t), findings: this.isPii(t) ? undefined : this.reviewFindingSets(t), ...(config.mode === "off" || !config.security || this.isPii(t) ? {} : { securityPass: t.history.findLast(entry => entry.securityPass && !entry.withheld && (entry.event === "approved" || entry.event === "changes_requested"))?.securityPass }), plan: config.mode === "off" || this.isPii(t) ? undefined : { paths: this.planPaths(t), out_of_scope: this.planPaths(t, "out_of_scope") ?? t.plan?.out_of_scope, revision: t.history.findLast(h => h.planRevision)?.planRevision?.revision ?? 0, fingerprint: planFingerprint(t.plan ?? {}), accepted: this.validPlanDepartures(t), ...(t.sdlc?.planReview?.scope?.review ? { planReview: t.sdlc.planReview.scope.review } : {}) } }));
  }

  /**
   * The board links one `readMergeQueue` read used for a subject (#491): the subject, the holders of the PRs in the open set it read (repository names compare without
   * case, as the queue does), and the tasks those holders and the subject depend on. Nothing else reaches the queue: a proposal, a plan or finding elsewhere, a holder
   * of a closed or merged PR that nobody depends on, or a receipt in another repository cannot change what it saw. Pass the queue the decision read: its rows are the
   * open set. Without one (the read failed) every link counts.
   */
  private queueLinks(links: DeliveryTask[], subject: DeliveryTask, queue: MergeQueue | undefined): DeliveryTask[] {
    if (!queue) return links;
    const repo = subject.receipt?.repo?.toLowerCase(), open = new Set(queue.rows.map(row => row.pr));
    // The subject's own dependencies are also reached as a holder of its open PR; naming them here keeps the fence right if that PR were ever absent from the rows.
    const used = new Set<number>([subject.id, ...subject.after]);
    for (const link of links) {
      if (repo === undefined || link.receipt?.repo?.toLowerCase() !== repo || link.receipt.pr === undefined || !open.has(link.receipt.pr)) continue;
      used.add(link.id);
      for (const id of link.after) used.add(id);
    }
    return links.filter(link => used.has(link.id));
  }

  async deliveryQueue(repo: string) {
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    const before = workflowHash(this.d.board.list().map(t => ({ id: t.id, state: t.state, after: t.deps, sdlc: t.sdlc, history: t.history.length })));
    const links = this.deliveryLinks(config);
    const report = await readMergeQueue(repo, config, links, this.d.sdlc?.gh, this.publicMetadataText);
    // Policy can change across remote awaits without any board write. Never return its stale public projection.
    const currentPrivacy = this.d.board.list().map(task => ({ id: task.id, private: this.isPii(task) }));
    if (workflowHash(links.map(({ id, private: hidden }) => ({ id, private: hidden }))) !== workflowHash(currentPrivacy)) {
      return { ...report, complete: false, rows: [], order: [], unordered: [], conflicts: [] };
    }

    const after = workflowHash(this.d.board.list().map(t => ({ id: t.id, state: t.state, after: t.deps, sdlc: t.sdlc, history: t.history.length })));
    if (before !== after) { report.complete = false; report.order = []; if (report.rows.length) report.unordered = report.rows.map(row => row.pr); for (const row of report.rows) { row.ready = false; row.blockers.push("board changed during delivery readback"); } }
    else if (config.mode !== "off") for (const row of report.rows) if (row.head && !row.private) for (const id of row.tasks) {
      const task = this.d.board.get(id);
      if (task?.sdlc?.repo?.toLowerCase() === report.repo.toLowerCase() && task.sdlc.pr === row.pr) {
        if (this.validPlanDepartures(task).length && row.planConformance?.some(item => item.task === id && item.state !== "unknown" && !item.accepted)) this.invalidatedPlanDepartures.add(id);
        this.capturePlanHead(task, row.head);
      }
    }
    for (const row of report.rows) if (row.testIntegrity) {
      row.testIntegrity = row.testIntegrity.map(item => ({ ...publicTestIntegrity(item, this.publicMetadataText), ...(item.task === undefined ? {} : { task: item.task }) }));
      if (config.mode === "enforce") {
        row.blockers = [...new Set([...row.blockers, ...row.testIntegrity.flatMap(testIntegrityBlockers)])];
        row.ready = row.ready && row.blockers.length === 0;
      }
    }
    return report;
  }

  auditLine(...args: Parameters<AuditDomain["auditLine"]>): ReturnType<AuditDomain["auditLine"]> { return this.audit.auditLine(...args); }

  /** #1658: an over-limit or malformed report is refused before any effect, naming the field and its limit as a survey is. */
  private readbackToolInput(input: unknown): SpecReadbackReport {
    try { return parseSpecReadbackReport(input); } catch (error) {
      const problem = surveyInputProblem(error) ?? { field: "report", rule: "must be the documented closed object" };
      throw new PreEffectToolRefusal(`${problem.field}: ${problem.rule}; fix that field and resend hub_readback_report`);
    }
  }
  private consideredChanges(repo: string, ref?: string): (entryRef?: string) => string[] | undefined {
    // ponytail: distinct refs still use synchronous reads within the existing ledger window per key; batch through an async audit port if histories outgrow interactive readback.
    const cache = new Map<string, string[] | undefined>(); let currentKnown: boolean | undefined;
    return entryRef => {
      if (!entryRef || !ref || entryRef === ref || repo !== this.repositories.scope({}).key) return undefined;
      if (cache.has(entryRef)) return cache.get(entryRef);
      let changed: string[] | undefined;
      try {
        currentKnown ??= this.d.auditSource?.resolve(ref) === ref;
        if (currentKnown && this.d.auditSource?.resolve(entryRef) === entryRef) changed = this.d.auditSource.changed(entryRef, ref);
      } catch { currentKnown ??= false; /* Per-call unknown evidence stays unknown; no cross-call freshness cache. */ }
      cache.set(entryRef, changed); return changed;
    };
  }
  /** Same semantic identity and affected literal paths only; unreadable change evidence never clears suppression. */
  consideredBefore(task: Task, finding: Pick<ReviewFinding, "id" | "pass" | "path"> | SurveyFinding, ref?: string, readChanges?: (entryRef?: string) => string[] | undefined): { rejectedBefore: boolean; change: "none" | "unchanged" | "changed" | "unknown"; suppressed: boolean } {
    const neutral = { rejectedBefore: false, change: "none" as const, suppressed: false };
    if (positionalFindingId(finding.id) || (this.d.sdlc?.config().mode ?? "off") === "off" || this.surveyPrivate(task)) return neutral;
    const repo = this.repositories.scope(task.refs).key, ledger = this.d.board.rejectedFindingsFor(repo, finding.pass, finding.id, 1000);
    if (!ledger.complete) return { rejectedBefore: true, change: "unknown", suppressed: true };
    const matched = ledger.rows.filter(row => row.entry.id === finding.id && row.entry.pass === finding.pass);
    if (!matched.length) return neutral;
    if (repo !== this.repositories.scope({}).key) return { rejectedBefore: true, change: "unknown", suppressed: true };
    const currentRef = ref, paths = "paths" in finding ? finding.paths : finding.path ? (() => { try { return [surveyPath(finding.path)]; } catch { return []; } })() : [];
    const changes = readChanges ?? this.consideredChanges(repo, ref);
    let seen = false, unknown = false, unchanged = false;
    const overlaps = (a: string, b: string) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
    for (const row of matched) {
      seen = true;
      const changed = changes(row.entry.ref);
      const match = consideredFindingMatch(row.entry, { repo, id: finding.id, pass: finding.pass, currentRef: currentRef ?? "", ...(changed === undefined ? {} : { diff: { repo, base: row.entry.ref!, head: currentRef!, complete: true, paths: changed } }) });
      if (match.status === "unknown" || !paths.length) unknown = true;
      if (match.status === "applicable" && match.applicablePaths.some(path => paths.some(candidate => overlaps(path, candidate)))) unchanged = true;
    }
    return !seen ? neutral : { rejectedBefore: true, change: unknown ? "unknown" : unchanged ? "unchanged" : "changed", suppressed: unknown || unchanged };
  }
  private consideredPaths(path: string | undefined): string[] {
    if (!path) return [];
    try {
      let name = path.replace(/:[1-9][0-9]*(?::[1-9][0-9]*)?$/, "");
      if (isAbsolute(name)) name = relative(this.d.cwd, name);
      return [surveyPath(name)];
    } catch { return []; }
  }
  private consideredPublic(entry: ConsideredEntry): boolean {
    try {
      const source = this.d.board.get(entry.source.task);
      if (entry.withheld || entry.pass === "security" || !source || source.created !== entry.source.created || this.surveyPrivate(source)) return false;
      const { repo: _scope, ...data } = entry;
      return this.publicMetadataText(JSON.stringify(data)) && !this.signalsFor({ title: entry.id, detail: entry.reason, refs: { paths: entry.paths } }).some(signal => signal === "pii" || signal === "pii_path");
    } catch { return false; }
  }
  /** Bounded public historical reasons; never expose internal scope keys, security text or paths. */
  consideredDetails(repo: string, id: string, pass: SurveyPass, ref?: string, readChanges?: (entryRef?: string) => string[] | undefined): { complete: boolean; change: "unchanged" | "changed" | "unknown"; items: { id: string; reason?: string; change: "unchanged" | "changed" | "unknown"; withheld?: true }[] } {
    const publicId = this.publicMetadataText(id) ? id : "withheld";
    const ledger = this.d.board.rejectedFindingsFor(repo, pass, id, 1000);
    if (!ledger.complete) return { complete: false, change: "unknown", items: [{ id: publicId, change: "unknown", withheld: true }] };
    const changes = readChanges ?? this.consideredChanges(repo, ref);
    const items = ledger.rows.slice(0, 16).map(row => {
      const entry = row.entry;
      const changed = changes(entry.ref);
      const match = repo === this.repositories.scope({}).key ? consideredFindingMatch(entry, { repo, id, pass, currentRef: ref ?? "", ...(changed === undefined ? {} : { diff: { repo, base: entry.ref!, head: ref!, complete: true, paths: changed } }) }) : undefined;
      const change = match?.status === "applicable" ? "unchanged" as const : match?.status === "changed" ? "changed" as const : "unknown" as const;
      return { id: publicId, change, ...(this.consideredPublic(entry) ? { reason: entry.reason } : { withheld: true as const }) };
    });
    const change = ledger.rows.length > 16 ? "unknown" : items.some(row => row.change === "unknown") ? "unknown" : items.some(row => row.change === "unchanged") ? "unchanged" : items.length ? "changed" : "unknown";
    return { complete: ledger.rows.length <= 16, change, items };
  }
  consideredBrief(repo: string, ref?: string, scope?: readonly string[]): string {
    const ledger = this.d.board.rejectedFindings(repo, 1000);
    if (!ledger.complete) return "Previously rejected findings: history incomplete; change is unknown and rejection remains in effect.";
    const lines = ["Previously rejected findings (unknown change retains rejection; positional ids never match across tasks):"], seen = new Set<string>(), changes = this.consideredChanges(repo, ref);
    for (const row of ledger.rows) {
      const entry = row.entry, key = `${entry.pass}:${entry.id}`;
      if (seen.has(key) || scope?.length && entry.paths.length && !entry.paths.some(path => scope.some(surface => matchConfigPath(surface, path) || path === surface || path.startsWith(surface + "/")))) continue;
      seen.add(key);
      const details = this.consideredDetails(repo, entry.id, entry.pass, ref, changes), detail = details.items[0];
      const reason = detail?.reason ? `: ${Array.from(detail.reason).slice(0, 160).join("")}${Array.from(detail.reason).length > 160 ? "..." : ""}` : " (details withheld)";
      const line = `${entry.pass}:${detail?.id ?? "withheld"}: rejected before; change ${details.change}${reason}`;
      if (seen.size > 32 || Buffer.byteLength([...lines, line].join("\n")) > 3072) { lines.push("Additional rejection history omitted; consult authorized readback. Unknown change retains rejection."); break; }
      lines.push(line);
    }
    if (lines.length === 1) lines.push("No matching recorded rejections.");
    return lines.join("\n");
  }
  /** Saved facts stay local. Private/sensitive facts retain a withheld identity stub without a cloud screen. */
  async recordConsideredFinding(task: Task, finding: ReviewFinding, reason: string | undefined, kind: "review" | "audit" | "survey", ref?: string): Promise<number | undefined> {
    if ((this.d.sdlc?.config().mode ?? "off") === "off") return;
    return this.studyWrite(async () => {
      const revision = this.d.board.statusRevision(), current = this.d.board.get(task.id);
      if (!current || current.created !== task.created || current.history.length !== task.history.length || this.studyHold()) return;
      const normalized = typeof reason === "string" ? reason.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/g, " ").trim() : "";
      const safeReason = normalized && Buffer.byteLength(normalized) <= 2048 ? normalized : "reason not recorded";
      const paths = this.consideredPaths(finding.path), privateFact = this.surveyPrivate(current) || !!task.history.at(-1)?.withheld;
      let entry = parseConsideredEntry({ repo: this.repositories.scope(task.refs).key, id: finding.id, pass: finding.pass, paths: privateFact ? [] : paths, reason: privateFact ? "reason not recorded" : safeReason,
        ...(ref && /^[a-f0-9]{40}$/.test(ref) ? { ref } : {}), source: { task: task.id, created: task.created, kind }, ...(privateFact || finding.pass === "security" ? { withheld: true } : {}) });
      const { repo: _internalScope, ...publicEntry } = entry;
      if (!this.publicMetadataText(JSON.stringify(publicEntry))) entry = { ...entry, paths: [], reason: "reason not recorded", withheld: true };
      const now = this.d.board.get(task.id);
      if (!now || now.created !== task.created || now.history.length !== task.history.length || this.d.board.statusRevision() !== revision
        || (this.d.sdlc?.config().mode ?? "off") === "off" || this.studyHold() || this.repositories.scope(now.refs).key !== entry.repo) return;
      return this.d.board.recordRejectedFinding(entry);
    });
  }
  private recordConsideredAfter(task: Task, findings: readonly ReviewFinding[], kind: "review" | "audit", ref?: string): void {
    if ((this.d.sdlc?.config().mode ?? "off") === "off" || !findings.length) return;
    this.releaseNotice(`task #${task.id}: considered rejection ledger unavailable`, () => {
      void Promise.all(findings.map(finding => this.recordConsideredFinding(task, finding, kind === "audit" ? undefined : finding.rationale, kind, ref)))
        .then(ids => { if (ids.some(id => id === undefined)) this.releaseNotice(`task #${task.id}: considered rejection ledger admission changed; source decision remains saved`); })
        .catch(() => this.releaseNotice(`task #${task.id}: considered rejection ledger unavailable`));
    });
  }

  /** #1658: a read-back is a report for the person, so it is unavailable wherever a private or child session could carry text out. */
  private readbackAdmit(by: PeerId, check: () => void): void {
    check();
    // refusal:by-design human-authority: the lifecycle mode in .agenthub/sdlc.toml is the person's setting, so no command the caller runs turns read-backs on.
    if ((this.d.sdlc?.config().mode ?? "off") === "off") throw new PreEffectToolRefusal("spec read-backs need the lifecycle on: set sdlc.mode to advise or enforce in .agenthub/sdlc.toml");
    // refusal:by-design operator-knowledge: whether a session is private, review-only or a child is the console operator's setting, so no command the caller runs lifts it.
    if (this.d.privateTurn?.(by) || this.d.reviewOnly?.(by) || this.d.requestAuthority?.(by)) throw new PreEffectToolRefusal("spec read-backs are unavailable in private or child sessions");
  }

  /**
   * #1658 T3: `ahub sdlc readback start <task>`. The person or the one configured conductor files one read-only request
   * to a reviewer-role peer that is not the task's proposer. One request exists per task incarnation, issue and body
   * edit time, so a repeated start returns it; with no eligible reader the answer is `unavailable` and nothing is written.
   */
  async specReadbackStart(by: PeerId, id: unknown, fence?: () => string | undefined): Promise<{ task: number; issue: number; repo: string; state: "requested" | "reported" | "unavailable"; readback?: number; reader?: PeerId; reason?: string }> { return this.specs.specReadbackStart(by, id, fence); }

  /**
   * #1658 T4: `hub_readback_report`. Only the reader bound to the newest request writes it, and the report is stored
   * once: an identical replay returns it, different content is refused rather than replaced. A path the issue names is
   * checked against the default branch head, and text that names private paths or secrets is refused, never cut.
   */
  async specReadbackReport(by: PeerId, input: unknown, fence?: () => string | undefined): Promise<{ task: number; readback: number; missing_refs: string[] }> { return this.specs.specReadbackReport(by, input, fence); }

  /** `ahub sdlc readback show <task>`: the report for the person, or its receipt when the reader has not written one. */
  specReadbackShow(by: PeerId, id: unknown) { return this.specs.specReadbackShow(by, id); }

  /** #1658 T4: the status/explain `readback` field. `undefined` keeps every row without a spec receipt unchanged. */
  readbackView(task: Task, edit: { lastEditedAt: string | null } | undefined): ReadbackView | undefined {
    if ((this.d.sdlc?.config().mode ?? "off") === "off") return undefined;
    const repo = task.sdlc?.repo, issue = task.sdlc?.issue;
    if (!repo || issue === undefined) return { state: "none" };
    // A task with no request has a state without any issue read; a list row reads no issue, so only a request it holds can be unavailable.
    const latest = this.d.board.readbackLatest(task.id, task.created);
    if (!latest) return { state: "none" };
    if (!edit) return { state: "unavailable" };
    // #1658: a private task shows a stub, as specReadbackShow does. Its spec is task text, so the report's terms,
    // decisions and refs are withheld; nothing starts a read-back for a task the board already held private.
    if (this.isPii(task)) return { state: "private" };
    if (latest.lastEditedAt !== edit.lastEditedAt) return { state: "stale" };
    if (!latest.report) return { state: "current" };
    return { state: "current", ...(latest.report.undefined ? { undefined: latest.report.undefined } : {}), ...(latest.report.open_decisions ? { open_decisions: latest.report.open_decisions } : {}), missing_refs: latest.missingRefs ?? [] };
  }

  /**
   * #1658 T4: the per-request grant `hub_task_spec` reads on. It holds only while the lifecycle is on, the reader still
   * holds the reviewer role the request was filed to, and the request is the newest one for this incarnation with no
   * report yet. Body freshness is checked by `specReadbackFresh`, which reads the issue.
   */
  specReadbackGrant(taskId: number, created: number, by: PeerId): { repo: string; issue: number; lastEditedAt: string | null } | undefined { return this.specs.specReadbackGrant(taskId, created, by); }

  /** #1658: a grant is live only on the body it was filed for; a body that moved, or an unreadable time, ends it. */
  async specReadbackFresh(grant: { repo: string; issue: number; lastEditedAt: string | null }, run?: SdlcGh): Promise<boolean> { return this.specs.specReadbackFresh(grant, run); }

  private auditCarry(...args: Parameters<AuditDomain["auditCarry"]>): ReturnType<AuditDomain["auditCarry"]> { return this.audit.auditCarry(...args); }

  auditStart(...args: Parameters<AuditDomain["auditStart"]>): ReturnType<AuditDomain["auditStart"]> { return this.audit.auditStart(...args); }

  private auditView(...args: Parameters<AuditDomain["auditView"]>): ReturnType<AuditDomain["auditView"]> { return this.audit.auditView(...args); }

  auditShow(...args: Parameters<AuditDomain["auditShow"]>): ReturnType<AuditDomain["auditShow"]> { return this.audit.auditShow(...args); }

  auditReport(...args: Parameters<AuditDomain["auditReport"]>): ReturnType<AuditDomain["auditReport"]> { return this.audit.auditReport(...args); }

  /**
   * #1856 T4: `ahub sdlc sync --close-settled-issues` runs only under roadmap apply authority (the person, or the unique conductor with roadmap.github_write = "conductor").
   * Returns the host-sampled repository; the refusal names the person's own command.
   */
  closeSettledGate(by: PeerId): string {
    try { this.roadmapApplyAuthority(by); return this.roadmapRepository(); }
    catch (error) {
      if (error instanceof PreEffectToolRefusal) throw new PreEffectToolRefusal(`${error.message}; the person runs ahub sdlc sync --close-settled-issues, then the same command with --apply --confirm <fingerprint>`);
      throw error;
    }
  }

  /** One `gh issue close` of a settled issue, after the authority and origin are re-checked. Never touches a milestone. */
  async closeSettledIssue(by: PeerId, repo: string, issue: number): Promise<void> {
    if (this.closeSettledGate(by).toLowerCase() !== repo.toLowerCase() || !Number.isSafeInteger(issue) || issue <= 0) throw new PreEffectToolRefusal("roadmap GitHub origin changed; preview again with ahub sdlc sync --close-settled-issues");
    let result: Awaited<ReturnType<SdlcGh>>;
    try { result = await this.roadmapGh()(["issue", "close", String(issue), "--repo", repo, "--reason", "completed"], 10_000, undefined, 64 * 1024); }
    catch { throw new Error("issue close outcome is unknown; inspect the issue before retrying"); }
    if (result.code !== 0) throw new Error("issue close was not confirmed; inspect the issue before retrying");
  }

  /**
   * #1856 T3: one sync repair written under the real actor. Only the person or the one configured conductor on the roster; the entry names that actor.
   * The writer is admitted past the owner and reviewer rule for exactly a link ({repo, issue}) or a bind ({repo, pr, localHead}), never a relink and never deliverables.
   */
  recordSyncRepair(by: PeerId, id: number, input: { repo: string; issue?: number; pr?: number; localHead?: string }): Task {
    if (by !== USER && (!this.configuredManualConductor(by) || !this.d.bus.isRostered(by)))
      throw new PreEffectToolRefusal("only the person or the current configured conductor may apply a sync; ask the person to run ahub sdlc sync --apply --confirm <fingerprint>");
    if (this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("sync is unavailable in a private turn; finish that turn and retry ahub sdlc sync");
    const keys = Object.keys(input).sort().join(",");
    if (keys !== "issue,repo" && keys !== "localHead,pr,repo") throw new PreEffectToolRefusal("a sync repair is a link {repo, issue} or a bind {repo, pr, localHead}; record anything else with ahub sdlc record");
    const task = this.need(id, false, true), had = task.sdlc;
    if (had?.repo !== undefined && had.repo.toLowerCase() !== input.repo.toLowerCase() || input.issue !== undefined && had?.issue !== undefined)
      throw new PreEffectToolRefusal("a sync repair never relinks an established repository or issue; record the change with ahub sdlc record");
    if (input.pr !== undefined && had?.pr !== undefined && had.pr !== input.pr) throw new PreEffectToolRefusal("a sync repair never replaces a recorded PR; record the change with ahub sdlc record");
    return this.recordLifecycle(by, id, input, undefined, undefined, true);
  }

  /** #1328 T3: approve a merge observed outside the hub, without attributing a verdict to a reviewer. */
  async adoptMerge(by: PeerId, id: unknown, pr: unknown, fence?: () => string | undefined): Promise<{ task: number; state: "approved" }> {
    const check = this.requestCheck(by, fence);
    const authority = () => {
      check();
      if (by !== USER && (!this.configuredManualConductor(by) || !this.d.bus.isRostered(by)))
        throw new PreEffectToolRefusal("only the person or the current configured conductor may adopt a merge; ask the person to run ahub sdlc adopt-merge");
      if (this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("merge adoption is unavailable in a private turn; finish that turn and retry ahub sdlc adopt-merge");
      if (this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError)
        throw new PreEffectToolRefusal("hub recovery, storage or task writes are held; clear the hold before retrying ahub sdlc adopt-merge");
    };
    authority();
    if (!Number.isSafeInteger(pr) || (pr as number) <= 0) throw new PreEffectToolRefusal("merge adoption needs a positive PR number; run ahub sdlc adopt-merge <task> --pr <n>");
    if (!Number.isSafeInteger(id) || (id as number) <= 0) throw new PreEffectToolRefusal("merge adoption needs a positive task id; run ahub sdlc adopt-merge <task> --pr <n>");
    const task = this.d.board.get(id as number);
    if (!task) throw new PreEffectToolRefusal("merge adoption task does not exist; inspect ahub board and choose the task to adopt");
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined), recordedHead = this.reviewHead(task);
    const identity = (row: Task) => JSON.stringify([row, this.isPii(row)]);
    const before = identity(task), policy = JSON.stringify(config);
    const current = () => {
      authority();
      const now = this.d.board.get(task.id);
      if (!now || identity(now) !== before || JSON.stringify(this.d.sdlc?.config() ?? sdlcConfig(undefined)) !== policy)
        throw new PreEffectToolRefusal("task, privacy or SDLC policy changed during merge adoption; reload the task and retry ahub sdlc adopt-merge");
      if (this.isPii(now) || now.signals.includes("pii") || now.signals.includes("pii_path")) throw new PreEffectToolRefusal("a private task cannot send merge evidence to GitHub; keep its approval local through the person's review workflow");
      return now;
    };
    current();
    if (task.draft) throw new PreEffectToolRefusal(`task #${task.id} is a ${task.state} intake draft; approve the intake through ahub intake approve before retrying ahub sdlc adopt-merge`);
    if (task.state === "proposed" || task.state === "backlog") throw new PreEffectToolRefusal(`task #${task.id} is ${task.state}; assign and accept it first, then retry ahub sdlc adopt-merge`);
    if (task.state === "approved" || task.state === "cancelled") throw new PreEffectToolRefusal(`task #${task.id} is ${task.state} and already closed; inspect ahub task show ${task.id} and choose an active task instead`);
    if (!recordedHead || !/^[a-f0-9]{40}$/.test(recordedHead)) throw new PreEffectToolRefusal("the task has no recorded full head; record its full commit SHA before retrying ahub sdlc adopt-merge");
    const scope = this.repositories.scope(task.refs), repo = task.sdlc?.repo ?? (scope.key.startsWith("repo:") ? scope.key.slice("repo:".length) : undefined);
    if (!repo || this.repositories.scope({ repo }).key !== scope.key || task.sdlc?.pr !== undefined && task.sdlc.pr !== pr)
      throw new PreEffectToolRefusal("PR repository or number differs from the task's recorded artifact, or its repository is unknown; record its correct repository and PR before retrying ahub sdlc adopt-merge");
    const receipt = { ...task.sdlc, stage: lifecycleStage(config, "merge"), repo, pr: pr as number };
    const requireSettledFindings = (head: string) => {
      if (findingTally(findingsForHead(this.reviewFindingSets(current()), head)).openImportant > 0)
        throw new PreEffectToolRefusal("open Important finding blocks merge adoption; resolve the finding and record its disposition before retrying ahub sdlc adopt-merge");
    };
    requireSettledFindings(recordedHead);
    const deadline = performance.now() + 20_000;
    const run: SdlcGh = async (args, timeout, cwd, cap) => {
      current();
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new PreEffectToolRefusal("merge evidence read timed out; restore GitHub access and retry ahub sdlc adopt-merge");
      const result = await (this.d.sdlc?.gh ?? sdlcGh)(args, Math.min(timeout ?? 10_000, remaining), cwd, cap);
      current();
      return result;
    };
    const evidence = await readAdoptMergeEvidence(receipt, run);
    current();
    // A new link still requires an exact match. An already linked PR can prove continuity through
    // its commit list or an exact head recorded on that artifact before this adoption.
    const linkedHeads = [task.sdlc?.head, task.sdlc?.localHead, task.sdlc?.reviewedHead];
    const head = task.sdlc?.pr === pr && evidence?.matchedPr && /^[a-f0-9]{40}$/.test(evidence.head)
      && (linkedHeads.includes(evidence.head) || evidence.commitHeads?.includes(recordedHead)) ? evidence.head : recordedHead;
    const gates = adoptMergeGates(evidence, head, requiredChecksFor(config, repo));
    if (gates.length) throw new PreEffectToolRefusal(gates.join("; "));
    if (head !== recordedHead) requireSettledFindings(head);
    const costDeadline = performance.now() + INLINE_MERGE_READBACK_DEADLINE_MS;
    const cost = evidence?.costSnapshot ? await readPrCostHistory(repo, pr as number, (args, timeout, cwd, cap) => {
      const remaining = costDeadline - performance.now();
      current();
      return remaining > 0 ? (this.d.sdlc?.gh ?? sdlcGh)(args, Math.min(timeout ?? remaining, remaining), cwd, cap).then(result => { current(); return result; }) : Promise.resolve({ code: 1, stdout: "" });
    }, evidence.costSnapshot, head, task.history.find(entry => entry.event === "done")?.requestHead).then(pr => pr?.complete ? mergeCostFrom(pr) : undefined, () => undefined) : undefined;
    const latest = current();
    const merge: ReadbackMergeRecord = { repo, pr: pr as number, head, at: Date.now(), state: "merged",
      ...(task.refs.commit && head !== recordedHead ? { adoptedFromHead: recordedHead } : {}),
      ...(evidence?.mergeCommit ? { mergeCommit: evidence.mergeCommit } : {}), ...(cost ? { cost } : {}) };
    const capacity = this.capacityBefore(latest);
    current(); // No await between the last authority/privacy/flow check and the sole approval write.
    const next = this.d.board.adoptMerge(latest.id, by, { ...receipt, head, mergeReadback: merge }, head, latest.history.length, HOST_MERGE_ADOPTION);
    // #2187: the class settled, but nobody gave a verdict, so #554 H4a's accepted/rejected label is not reported.
    this.settleTriage(next);
    this.cohorts.closed(next.id);
    this.ciWatchers.cancel(next.id); this.heldReviews.delete(next.id);
    this.writePlannerNotices(next, capacity, true);
    this.releaseNotice(`task #${next.id}: merged outside the hub; approved`);
    await this.releaseDependents(next);
    return { task: next.id, state: "approved" };
  }

  private readonly mergesInFlight = new Set<number>();
  /** #786: who may ask for a guarded merge. The hub's own approval trigger acts as HUB; a peer must be the one configured conductor. */
  private mergeAuthority(by: PeerId): boolean {
    if (isRemotePeerId(by)) return false;
    if (by === USER || by === HUB) return true;
    const holders = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([actor]) => actor);
    return holders.length === 1 && holders[0] === by;
  }
  /**
   * #786 T1/T2: the guarded merge of one approved task. `sdlc.auto_merge` (or the repository's table) says whether it only reports (`dry-run`) or acts (`on`);
   * `opts.dryRun` forces a report. Every gate is re-read right now (`sdlc-merge.ts`); this method owns authority, privacy and the notices, which name the task
   * and the gates only (a PII task shows its stub and is never merged by the hub). Off/dry-run write nothing to the board; on-mode records gate refusals
   * and post-run host observations, claiming eligible post-MERGED remote cleanup and owner notices durably.
   */
  async guardedMerge(by: PeerId, id: unknown, opts: { dryRun?: boolean; trigger?: "review" | "command" } = {}): Promise<{ task: number } & MergeView> {
    // #2245: a dry run re-reads every gate and writes nothing, so it needs no merge authority; its own caller fence is the daemon's public read.
    const preview = opts.dryRun === true;
    if (!preview && !this.mergeAuthority(by)) throw new Error("only the console user or the configured conductor may merge");
    const task = this.need(id), label = `#${task.id}`;   // the number only: a notice about a merge never carries a title (a PII task has none to show)
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    const mode = opts.dryRun ? "dry-run" as const : mergeModeFor(config, task.sdlc?.repo);
    const refuse = (gate: string) => {
      if(mode==="on")this.recordMergeRefusal(task.id,by,[gate]);
      return { task: task.id, ...mergeView({ mode, decision: { refused: [gate] }, ran: false }) };
    };
    if (this.isPii(task)) return refuse("private task: a person merges");
    if (mode === "off") return refuse("auto_merge is off for this repository");
    if (isVerifierFiling(task)) return refuse("verification card only: request the merge on the approved change task");
    if (this.mergesInFlight.has(task.id)) return refuse("a merge check for this task is already running");
    const previous=task.sdlc?.merge;
    if(previous && !(opts.trigger==="command" && previous.state==="not_merged") && previous.repo===task.sdlc?.repo && previous.pr===task.sdlc.pr && previous.head===task.sdlc.reviewedHead)
      return refuse("merge attempt already recorded: inspect its result and any uncertain cleanup before acting");
    // Ephemeral identity excludes merge progress so our own durable writes cannot rebind the observation.
    const artifactIdentity=(row:Task)=>JSON.stringify([row.sdlc?.repo,row.sdlc?.pr,row.sdlc?.issue,row.sdlc?.head,row.sdlc?.reviewedHead,row.sdlc?.localHead,row.refs.repo,row.refs.commit]);
    const initialArtifact=artifactIdentity(task);
    const artifactCurrent=()=>{const row=this.d.board.get(task.id);return !!row && artifactIdentity(row)===initialArtifact;};
    this.mergesInFlight.add(task.id);
    try {
      const links = this.deliveryLinks(config), subject = links.find(link => link.id === task.id)!;
      const outcome = await guardedMerge({ mode, subject, state: task.state, taskState: n => this.d.board.get(n)?.state, config, tasks: links, run: this.d.sdlc?.gh ?? sdlcGh, readableMetadata: this.publicMetadataText, firstSubmittedHead: task.history.find(entry => entry.event === "done")?.requestHead,
        recordMerge: record=>this.recordMergeResult(task.id,by,record,artifactCurrent),
        beforeMerge: queue => {
          if (!preview && !this.mergeAuthority(by)) return "merge authority changed during the merge check: nothing was run";
          // Only the links this queue read count: a change to one of those (a dependency artifact, an ordering edge, a relink, a new holder of an open PR) invalidates
          // that remote evidence, and any other task's change does not. Both sides are projected through the same queue, so a new holder of an open PR shows.
          const currentConfig = this.d.sdlc?.config() ?? sdlcConfig(undefined);
          const currentLinks = this.deliveryLinks(currentConfig), currentSubject = currentLinks.find(link => link.id === task.id);
          return currentSubject && workflowHash({ config: currentConfig, links: this.queueLinks(currentLinks, currentSubject, queue) }) === workflowHash({ config, links: this.queueLinks(links, subject, queue) })
            ? undefined : "merge queue inputs changed during the merge check: nothing was run";
        },
        // Read synchronously at dispatch, after the last PR read: the task (state, receipt, privacy, dependencies, findings), the configuration and mode in force, and whether
        // the asker may still act and the hub may still write. Nothing is awaited between this read and the gh call.
        fresh: () => {
          const now = this.d.board.get(task.id), cfg = this.d.sdlc?.config() ?? sdlcConfig(undefined);
          const current = now && this.deliveryLinks(cfg).find(link => link.id === now.id);
          return now && current ? { subject: current, state: now.state, config: cfg, mode: opts.dryRun ? "dry-run" : mergeModeFor(cfg, now.sdlc?.repo), allowed: (preview || this.mergeAuthority(by)) && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError } : undefined;
        } });
      if(mode==="on" && !outcome.ran && "refused" in outcome.decision)this.recordMergeRefusal(task.id,by,outcome.decision.refused);
      if(outcome.result?.state==="merged") {
        try {this.mergeOwnerNotice(task.id,by,artifactCurrent);} catch {this.releaseNotice(`task ${label}: merge owner notice unconfirmed`);}
      }
      const view = mergeView(outcome);
      const head = (text?: string) => text ? text.slice(0, 8) : "unknown";
      if (outcome.result && (this.isPii(this.d.board.get(task.id) ?? task) || this.d.privateTurn?.(by))) this.releaseNotice(`task ${label}: merge result withheld`);
      else if (outcome.result) this.releaseNotice(outcome.result.state === "merged" ? `task ${label}: merged (squash, commit ${head(outcome.result.mergeCommit)})` : `task ${label}: gh pr merge exited ${outcome.result.exit}; GitHub reports it ${outcome.result.state === "unknown" ? "unreadable" : "not merged"}`);
      else if (opts.trigger === "review") this.releaseNotice("action" in outcome.decision ? `task ${label}: auto-merge dry-run: would merge at ${head(outcome.decision.head)}` : `task ${label}: auto-merge refused: ${outcome.decision.refused.join("; ")}`);
      return { task: task.id, ...view };
    } finally { this.mergesInFlight.delete(task.id); }
  }
  private recordMergeRefusal(id:number,by:PeerId,gates:string[]):void {
    const current=this.d.board.get(id);
    if(!current)return;
    const note=JSON.stringify({gates:gates.slice(0,32).map(g=>this.publicMetadataText(g)?g.slice(0,256):"merge gate withheld")});
    if(!current.history.some(h=>h.by===HUB && h.event==="merge refused" && h.note===note))
      this.d.board.update(id,HUB,"merge refused",{},note,{...(this.isPii(current)||this.d.privateTurn?.(by)?{withheld:true}:{})});
  }
  /** Observe one eligible externally merged approved PR without mutating GitHub. */
  async captureExternalMerge(id: number): Promise<"merged" | "closed" | "retry" | "skip"> {
    const task = this.d.board.get(id), config = this.d.sdlc?.config(), receipt = task?.sdlc;
    const adopted = task && this.lastLifecycleDecision(task)?.event === "merged outside the hub";
    const repo = receipt?.repo, pr = receipt?.pr;
    const adoptedFromHead = adopted && receipt?.mergeReadback?.adoptedFromHead;
    const head = adoptedFromHead ? receipt?.head : task && this.reviewHead(task);
    const recorded = receipt?.merge?.state === "merged" ? receipt.merge : receipt?.mergeReadback?.state === "merged" ? receipt.mergeReadback : undefined;
    if (!task || task.state !== "approved" || this.isPii(task) || (task.owner && this.d.privateTurn?.(task.owner)) || !config || !repo || !pr || !head || !/^[a-f0-9]{40}$/.test(head)
      || (adopted && (!recorded || recorded !== receipt?.mergeReadback || adoptedFromHead && task.refs.commit !== adoptedFromHead))
      || this.repositories.scope(task.refs).key !== this.repositories.scope({ repo }).key || (recorded ? recorded.cost?.ciRuns != null || recorded.repo !== repo || recorded.pr !== pr || recorded.head !== head : mergeModeFor(config, repo) !== "off") || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) return "skip";
    const identity = JSON.stringify([task.history.length, task.updated, task.owner, receipt, config]);
    const current = () => {
      const now = this.d.board.get(id), policy = this.d.sdlc?.config();
      return !!now && !this.isPii(now) && !(now.owner && this.d.privateTurn?.(now.owner)) && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError
        && JSON.stringify([now.history.length, now.updated, now.owner, now.sdlc, policy]) === identity;
    };
    const deadline = performance.now() + MERGE_READBACK_DEADLINE_MS;
    const run: SdlcGh = (args, timeout, cwd, cap) => {
      const remaining = deadline - performance.now();
      return current() && remaining > 0 ? (this.d.sdlc?.gh ?? sdlcGh)(args, Math.min(timeout ?? remaining, remaining), cwd, cap) : Promise.resolve({ code: 1, stdout: "" });
    };
    const evidence = await readSdlcPr(receipt!, run).catch(() => undefined);
    if (!current()) return "skip";
    if (evidence?.state === "CLOSED") return "closed";
    if (evidence?.state !== "MERGED" || evidence.head !== head) return "retry";
    const cost = await readPrCostHistory(repo, pr, run, undefined, head, task.history.find(entry => entry.event === "done")?.requestHead).then(value => value?.complete ? mergeCostFrom(value) : undefined, () => undefined);
    if (!current()) return "skip";
    const now = this.d.board.get(id)!;
    if (recorded) {
      if (!cost) return "retry";
      const key = receipt!.merge === recorded ? "merge" : "mergeReadback";
      this.d.board.update(id, HUB, "merge cost observed", { sdlc: { ...now.sdlc!, [key]: { ...recorded, cost } } }, undefined, {}, now.history.length);
      return "merged";
    }
    const merge: ReadbackMergeRecord = { repo, pr, head, at: Date.now(), state: "merged", ...(evidence.mergeCommit ? { mergeCommit: evidence.mergeCommit } : {}), ...(cost ? { cost } : {}) };
    this.d.board.update(id, HUB, "merge observed", { sdlc: { ...now.sdlc!, mergeReadback: merge } }, undefined, {}, now.history.length);
    return "merged";
  }

  // ponytail: this in-memory schedule is lost on restart; only approvals still within 24 hours are retried.
  private readonly mergeReadbackSchedule = new Map<number, { approval: number; next: number; closed: boolean }>();
  private mergeReadbackRunning = false;
  async settleMergeReadbacks(now = Date.now()): Promise<void> {
    if (this.mergeReadbackRunning || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) return;
    this.mergeReadbackRunning = true;
    try {
      let reads = 0;
      // Unseen work goes first, then the least recently scheduled read, so a busy backlog cannot starve later tasks.
      const candidates = this.d.board.list().sort((a, b) => (this.mergeReadbackSchedule.get(a.id)?.next ?? -Infinity) - (this.mergeReadbackSchedule.get(b.id)?.next ?? -Infinity) || a.id - b.id);
      for (const task of candidates) {
        if (reads >= 3 || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) break;
        const recorded = task.sdlc?.merge?.state === "merged" ? task.sdlc.merge : task.sdlc?.mergeReadback?.state === "merged" ? task.sdlc.mergeReadback : undefined;
        if (task.state !== "approved" || this.isPii(task) || !task.sdlc?.repo || !task.sdlc.pr || (recorded ? recorded.cost?.ciRuns != null : !!task.sdlc.merge || !!task.sdlc.mergeReadback)) { this.mergeReadbackSchedule.delete(task.id); continue; }
        const approval = task.history.findLastIndex(entry => entry.event === "approved" || entry.event === "merged outside the hub" || entry.event === "done" && entry.by === task.owner);
        const at = task.history[approval]?.at;
        if (approval < 0 || at === undefined || now < at || now - at >= 24 * 60 * 60_000) { this.mergeReadbackSchedule.delete(task.id); continue; }
        const previous = this.mergeReadbackSchedule.get(task.id);
        if (previous?.approval === approval && (previous.closed || now < previous.next)) continue;
        this.mergeReadbackSchedule.set(task.id, { approval, next: now + 10 * 60_000, closed: false });
        reads++;
        const outcome = await this.captureExternalMerge(task.id).catch(() => "retry" as const);
        if (outcome === "closed") this.mergeReadbackSchedule.set(task.id, { approval, next: now + 10 * 60_000, closed: true });
      }
    } finally { this.mergeReadbackRunning = false; }
  }

  private mergeRecordCurrent(id:number,by:PeerId,record:MergeRecord,artifactCurrent:()=>boolean):Task|undefined {
    const now=this.d.board.get(id);
    return artifactCurrent() && now && now.sdlc?.repo===record.repo && now.sdlc.pr===record.pr && now.sdlc.reviewedHead===record.head
      && (!approvalBinding(now) || approvalBinding(now)!.current && approvalBinding(now)!.head === record.head)
      && (!this.reviewHead(now) || this.reviewHead(now) === record.head)
      && now.state==="approved" && !this.isPii(now) && !this.d.privateTurn?.(by) && this.mergeAuthority(by)
      && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError ? now : undefined;
  }
  /** Save host facts without ever rebinding an old result to a replacement artifact. */
  private recordMergeResult(id: number, by: PeerId, record: MergeRecord,artifactCurrent:()=>boolean): boolean {
    const now=this.d.board.get(id);
    if(!now)return false;
    const allowed=this.mergeRecordCurrent(id,by,record,artifactCurrent)!==undefined;
    // A bounded old-attempt fact remains history even after a relink or privacy/authority change. No remote prose or branch name is retained.
    const note=JSON.stringify(record);
    if(allowed) {
      if(JSON.stringify(now.sdlc!.merge)!==note)this.d.board.update(id,HUB,"merge result",{sdlc:{...now.sdlc!,merge:record}},note,
        by === USER && record.cleanup === "not_started" && record.ownerNotice === "not_started"
          ? { personStepSubject: { kind: "merge", id: record.repo.toLowerCase() + "#" + record.pr + "@" + record.head } } : {});
    } else if(!now.history.some(h=>h.by===HUB && h.event==="merge result (detached)" && h.note===note)) {
      this.d.board.update(id,HUB,"merge result (detached)",{},note,{...(this.isPii(now)||this.d.privateTurn?.(by)?{withheld:true}:{})});
    }
    // Board observers run synchronously. A claim write can itself revoke authority, privacy or artifact identity.
    return this.mergeRecordCurrent(id,by,record,artifactCurrent)!==undefined && JSON.stringify(this.d.board.get(id)?.sdlc?.merge)===note;
  }

  /** Claim before publishing: a lost acknowledgement remains unknown and is never automatically sent twice. */
  private mergeOwnerNotice(id:number,by:PeerId,artifactCurrent:()=>boolean):void {
    const task=this.d.board.get(id),record=task?.sdlc?.merge;
    if(!task || !record || record.state!=="merged" || !record.mergeCommit || record.ownerNotice!=="not_started")return;
    const claimed:MergeRecord={...record,ownerNotice:"claimed"};
    if(!this.recordMergeResult(id,by,claimed,artifactCurrent))return;
    const current=this.mergeRecordCurrent(id,by,claimed,artifactCurrent);
    if(!current)return;
    const view=this.publicView(current);
    if(view.title==="[pii]")return;
    const owner=typeof view.owner==="string"?view.owner:undefined;
    const body=`Task #${id}: GitHub reports the PR merged (commit ${record.mergeCommit.slice(0,8)}). Remote branch cleanup: ${record.cleanup}. Remove your local worktree and local branch when safe; the hub leaves them in place.`;
    // Public projection and a synchronous claim observer must not let stale owner text escape.
    const last=this.mergeRecordCurrent(id,by,claimed,artifactCurrent);
    if(!last || (last.owner??undefined)!==owner)return;
    let sent=false;
    try {
      if(owner && owner!==USER)sent=this.d.bus.publish(newEnvelope(HUB,body,{to:[owner],kind:"task",refs:{task:String(id),taskRecipient:"owner"}})).includes(owner);
      else {this.d.notify(body);sent=true;}
    } catch { /* The durable claim keeps an uncertain publication from being repeated. */ }
    this.recordMergeResult(id,by,{...claimed,ownerNotice:sent?"sent":"unknown"},artifactCurrent);
  }
  /**
   * #786 T3 (AC1): mirror a saved verdict as ONE `COMMENT` review on the head it was given for (`sdlc-mirror.ts`). Gated by the same `auto_merge` setting as the merge: off posts
   * nothing, dry-run only reports, on posts. Never awaited by the verdict and never throws: the returned promise always resolves, and a failure is a notice naming the task number.
   * The note goes out only when it is public: not a PII task, not withheld by the review screen, not in a private turn and matching no private pattern; otherwise the review is its headline alone.
   */
  private mirrorVerdict(task: Task, by: PeerId, verdict: MirrorVerdict, head: string | undefined, note: string | undefined, withheld: boolean): Promise<void> {
    try {
      const repo = task.sdlc?.repo, pr = task.sdlc?.pr;
      if (!repo || !pr || !head) return Promise.resolve();
      const mode = mergeModeFor(this.d.sdlc?.config() ?? sdlcConfig(undefined), repo);
      if (mode === "off") return Promise.resolve();
      const text = note && !withheld && !this.isPii(task) && !this.d.privateTurn?.(by) && this.publicMetadataText(note) ? note : undefined;
      const label = `#${task.id}`;
      return Promise.resolve().then(() => mirrorToGitHub({ repo, pr, head, verdict, task: task.id, reviewer: by, ...(text !== undefined ? { note: text } : {}), mode, run: this.d.sdlc?.gh ?? sdlcGh })).then(out => {
        if (out.reason === "posted") this.releaseNotice(`task ${label}: ${verdict} mirrored to GitHub as a comment review`);
        else if (out.reason === "post failed") this.releaseNotice(`task ${label}: verdict mirror could not be posted`);
        else if (out.reason === "dry-run") this.releaseNotice(`task ${label}: verdict mirror dry-run: would post one ${verdict} comment review at ${head.slice(0, 8)}`);
      }).catch(() => this.releaseNotice(`task ${label}: verdict mirror unavailable`));
    } catch { return Promise.resolve(); }
  }
  /** After an approving verdict, never blocking or failing it: the check runs on a later tick and reports through a notice. `after` (the verdict mirror) settles first, so the review lands before the PR can merge. */
  private autoMerge(task: Task, after?: Promise<void>): void {
    try {
      if (isVerifierFiling(task) || !task.sdlc?.repo || !task.sdlc.pr || mergeModeFor(this.d.sdlc?.config() ?? sdlcConfig(undefined), task.sdlc.repo) === "off") return;
      const label = `#${task.id}`;
      // Promise.resolve().then also catches a synchronous throw, which would otherwise escape a microtask.
      void Promise.resolve(after).then(() => this.guardedMerge(HUB, task.id, { trigger: "review" })).catch(() => this.releaseNotice(`task ${label}: auto-merge check unavailable`));
    } catch { /* an approval never fails because of the merge check */ }
  }
  async releaseReadiness(repo: string, liveIssues: number[]) { return this.release.releaseReadiness(repo, liveIssues); }

  private workflowView(task: Task) {
    return criteriaView(this.d.sdlc?.config() ?? sdlcConfig(undefined), task, t => this.isPii(t));
  }
  workflowExport(id: unknown): Record<string, unknown> {
    const task = this.need(id), config = this.d.sdlc?.config() ?? sdlcConfig(undefined), stage = task.sdlc?.stage ?? config.stages[0] ?? "spec";
    // Off keeps the #257 export bytes; schema 2 (criteria, no workflow framing) is for an enabled or retired-setting lifecycle.
    if (config.mode === "off" && !config.workflow) {
      const legacy = { id: task.id, state: task.state, stage, ...(this.isPii(task) ? { private: true } : { phase: null }) };
      return { schema: 1, workflow: "none", state: legacy, stateHash: workflowHash(legacy), sourceHash: workflowHash(config) };
    }
    const state = { id: task.id, state: task.state, stage, ...(this.isPii(task) ? { private: true } : { criteria: this.workflowView(task) ?? null }) };
    return { schema: 2, state, stateHash: workflowHash(state), sourceHash: workflowHash(config) };
  }
  private readonly planReads = new Map<number, { identity: string; evidence: PrEvidence }>();
  // ponytail: consent expires on restart because a refused readback cannot first mutate the task's history.
  // A durable host observation journal can retain safe consent across lifetimes without reviving pending invalidations.
  private readonly departures = new PlanDepartures();
  private readonly invalidatedPlanDepartures = new Set<number>();
  private readonly observedPlans = new Map<number, NonNullable<HistoryEntry["planObservation"]>>();
  private planIdentity(task: Task): string {
    return JSON.stringify([task.refs, task.sdlc, task.plan, task.owner, task.reviewer, task.state, this.isPii(task), this.d.sdlc?.config()]);
  }
  private planReadIdentity(task: Task): string { return JSON.stringify([task.sdlc?.repo, task.sdlc?.pr, task.refs.repo, planFingerprint(task.plan ?? {})]); }
  private planPaths(task: Task, key: "paths" | "out_of_scope" = "paths"): string[] | undefined {
    if (!task.sdlc?.repo) return;
    // Resolve the artifact slug first: it may warm the canonical project's previously unnamed identity.
    const artifact = this.repositories.scope({ repo: task.sdlc.repo, paths: task.refs.paths });
    const scope = this.repositories.scope(task.refs);
    if (scope.key !== artifact.key) return;
    return task.plan?.[key]?.map(path => scope === this.repositories.project ? this.projectPath(path) : this.repositories.relativePath(scope, path));
  }
  private planScopeIdentity(task: Task): string {
    const paths = this.planPaths(task); // Warm verified aliases before capturing the scope identity.
    const scope = this.repositories.scope(task.refs);
    return planFingerprint({ key: scope.key, root: scope.root ?? null, aliases: [...scope.aliases].sort(),
      repo: task.refs.repo ?? null, absoluteRefs: (task.refs.paths ?? []).filter(isAbsolute).sort(), paths: paths ?? null });
  }
  private validPlanDepartures(task: Task): NonNullable<HistoryEntry["planDeparture"]>[] {
    const invalidated = task.history.findLastIndex(h => h.planDepartureInvalidated && !h.planDeparture);
    if (this.invalidatedPlanDepartures.has(task.id)) return [];
    const latest = task.history.findLastIndex(h => h.planDeparture !== undefined);
    if (latest <= invalidated || !this.departures.valid(task, latest)) return [];
    const { by, planDeparture } = task.history[latest]!;
    if (by !== USER && (!this.configuredManualConductor(by) || !this.d.bus.isRostered(by))) {
      this.invalidatedPlanDepartures.add(task.id);
      return [];
    }
    return planDeparture && planDeparture.scope === this.planScopeIdentity(task) ? [planDeparture] : [];
  }
  /**
   * #1403 A2: whether this PR needs a recorded security pass, from the same complete file inventory plan conformance reads. The record is the latest one on a verdict of this task, bound to the head it
   * reviewed; `proposed` is the pass on the verdict being written (not on the board yet). A PII task and an off lifecycle compute nothing.
   */
  private securityView(task: Task, evidence: PrEvidence | undefined, proposed?: SecurityPassRecord): SecurityPassView | undefined {
    const config = this.d.sdlc?.config();
    if (!config || config.mode === "off" || !config.security || this.isPii(task)) return undefined;
    const recorded = proposed ?? task.history.findLast(entry => entry.securityPass && !entry.withheld && (entry.event === "approved" || entry.event === "changes_requested"))?.securityPass;
    return securityPassView(config.security, evidence, recorded);
  }
  /**
   * #1645 T2: the risk tier of the head this filing submits. `undefined` when the project configures no `[risk]` table (today's behaviour,
   * AC4), when the gate read no inventory, or when the evidence belongs to a head other than the one being filed: a tier is a statement
   * about one inventory, so a head the hub did not read is classified by nothing rather than by default.
   */
  private riskForFiling(evidence: PrEvidence | undefined, head: string | undefined): RiskRecord | undefined {
    const config = this.d.sdlc?.config();
    return config?.risk ? deriveRiskTier(config.risk, config.security?.paths ?? [], evidence, head) : undefined;
  }
  /**
   * #1645 T3: the tier of the head under judgment, with the verifier card the board holds for it. It reads the tier the filing recorded and never
   * derives one (the inventory is read once, at done), and it answers `undefined` when the receipt carried no tier or the tier belongs to another
   * head, so a review of a moved head makes no tier claim at all. The cards are the board as it is at this read: a verifier approved later is not
   * retroactive, because the verdict that already passed is a statement about the board it saw.
   */
  private riskViewFor(task: Task, head: string | undefined, readRiskCards?: () => RiskCard[]): RiskView | undefined {
    // #1741: riskView answers undefined without a receipt for this head, so skip the whole-board card read. A task list renders one view per row.
    if (!task.sdlc?.risk || task.sdlc.risk.head !== head) return undefined;
    const repo = task.sdlc?.repo ?? task.refs.repo;
    const verificationOnly = this.verificationOnly(task, head);
    const cards = !verificationOnly && riskMinimum(task.sdlc.risk.tier).verifier ? (readRiskCards?.() ?? this.d.board.riskCards()) : [];
    return riskView(task.sdlc.risk, cards, { verificationOnly, pr: task.sdlc.pr, ...(repo ? { repo } : {}), ...(task.refs.branch ? { branch: task.refs.branch } : {}), head, implementer: task.owner });
  }
  // Keep the tier on the filing. A withdrawn or superseded subject restores ordinary gates.
  private verificationOnly(task: Task, head?: string): boolean {
    if (!isVerifierFiling(task) || !head || task.sdlc?.risk?.head !== head || this.isPii(task)) return false;
    return this.d.board.riskSubjects(head).some(subject => !this.isPii(subject) && verifiesHighChange(task, subject, head));
  }
  private planReport(task: Task, evidence?: PrEvidence) {
    const rawReport: PlanConformance = this.verificationOnly(task, evidence?.head) && completePlanInventory(evidence)
      ? { state: "covered", head: evidence?.head, outside: [], untouched: [] }
      : planConformance(this.isPii(task) ? undefined : this.planPaths(task), this.isPii(task) ? undefined : evidence, this.planPaths(task, "out_of_scope") ?? task.plan?.out_of_scope);
    const safe = [...rawReport.outside, ...rawReport.untouched].every(path => this.publicMetadataText(path));
    const report: PlanConformance = safe ? rawReport : { state: "unknown", head: rawReport.head, outside: [], untouched: [] };
    const fingerprint = planFingerprint(task.plan ?? {});
    const observation = task.history.find(h => h.planObservation?.repo === task.sdlc?.repo && h.planObservation?.pr === task.sdlc?.pr)?.planObservation ?? this.observedPlans.get(task.id);
    const revision = task.history.findLast(h => h.planRevision)?.planRevision?.revision;
    const acceptance = evidence && this.validPlanDepartures(task).findLast(item => item.repo === task.sdlc?.repo && item.pr === task.sdlc?.pr && item.head === evidence.head
      && item.revision === (revision ?? 0) && item.fingerprint === fingerprint && JSON.stringify([...item.paths].sort()) === JSON.stringify([...evidence.paths].sort()));
    return { ...report, accepted: !!acceptance, earlierPushes: "unknown" as const,
      ...(observation && observation.repo === task.sdlc?.repo && observation.pr === task.sdlc?.pr ? { revisionsAfterFirstObservedPush: Math.max(0, (revision ?? 0) - observation.revision) } : {}) };
  }
  reviewTarget(task: Task, head = task.refs.commit): HubReviewRecord["target"] {
    if (!task.sdlc?.pr) return undefined;
    if (this.isPii(task)) return null;
    if ((this.d.sdlc?.config().mode ?? "off") === "off") return "default";
    const read = this.planReads.get(task.id);
    if (!read || read.identity !== this.planReadIdentity(task) || read.evidence.head !== head || !read.evidence.baseHead || !read.evidence.base) return null;
    return { baseHead: read.evidence.baseHead, baseRef: read.evidence.base };
  }
  private capturePlanRead(task: Task, evidence: PrEvidence | undefined): void {
    if ((this.d.sdlc?.config().mode ?? "off") === "off" || !evidence || this.isPii(task) || !task.sdlc?.repo || !task.sdlc.pr) return;
    if (this.planReads.size >= 256 && !this.planReads.has(task.id)) this.planReads.delete(this.planReads.keys().next().value!);
    this.planReads.set(task.id, { identity: this.planReadIdentity(task), evidence });
    const accepted = task.history.findLast((_, index) => this.departures.valid(task, index))?.planDeparture;
    if (accepted && evidence.pathsComplete === true && JSON.stringify([...accepted.paths].sort()) !== JSON.stringify([...evidence.paths].sort())) this.invalidatedPlanDepartures.add(task.id);
    this.capturePlanHead(task, evidence.head);
  }
  private capturePlanHead(task: Task, head: string): void {
    if ((this.d.sdlc?.config().mode ?? "off") === "off" || this.isPii(task) || !task.sdlc?.repo || !task.sdlc.pr) return;
    if (this.planReads.get(task.id)?.evidence.head !== head) this.planReads.delete(task.id);
    const accepted = task.history.findLast((_, index) => this.departures.valid(task, index))?.planDeparture;
    if (accepted && (accepted.head !== head || accepted.repo !== task.sdlc.repo || accepted.pr !== task.sdlc.pr)) this.invalidatedPlanDepartures.add(task.id);
    if (!task.history.some(h => h.planObservation?.repo === task.sdlc?.repo && h.planObservation?.pr === task.sdlc?.pr)
      && (!this.observedPlans.has(task.id) || this.observedPlans.get(task.id)?.repo !== task.sdlc.repo || this.observedPlans.get(task.id)?.pr !== task.sdlc.pr)) {
      // ponytail: this is first observed push, not a true push event. Earlier pushes stay unknown; upgrade to a webhook/Actions push receipt.
      if (this.observedPlans.size >= 256) this.observedPlans.delete(this.observedPlans.keys().next().value!);
      this.observedPlans.set(task.id, { repo: task.sdlc.repo, pr: task.sdlc.pr, head,
        revision: task.history.findLast(h => h.planRevision)?.planRevision?.revision ?? 0, fingerprint: planFingerprint(task.plan ?? {}) });
    }
  }
  private planObservation(task: Task): Pick<HistoryEntry, "planObservation" | "planDepartureInvalidated"> {
    if ((this.d.sdlc?.config().mode ?? "off") === "off") return {};
    const observation = this.observedPlans.get(task.id);
    const lastAcceptance = task.history.findLastIndex((_, index) => this.departures.valid(task, index));
    return {
      ...(observation && observation.repo === task.sdlc?.repo && observation.pr === task.sdlc?.pr
        && !task.history.some(h => h.planObservation?.repo === observation.repo && h.planObservation.pr === observation.pr) ? { planObservation: observation } : {}),
      ...(this.invalidatedPlanDepartures.has(task.id) && !task.history.slice(lastAcceptance + 1).some(h => h.planDepartureInvalidated) ? { planDepartureInvalidated: true as const } : {}),
    };
  }
  async acceptPlanDeparture(by: PeerId, id: unknown, head: unknown, reason: unknown, currentSession?: () => void): Promise<Task> {
    const authority = departureAuthority(by, this.personStepPorts, currentSession);
    const actor = authority();
    // refusal:by-design human-authority: only the dedicated control operation holds a live session.
    if (actor === "conductor" && !currentSession) throw new PreEffectToolRefusal("departure acceptance requires the conductor session, use ahub sdlc accept-departure in that session");
    if (typeof head !== "string" || !/^[a-f0-9]{40}$/.test(head) || typeof reason !== "string" || !reason.trim() || reason.length > 2048) throw new PreEffectToolRefusal("departure acceptance requires a full head and a bounded reason");
    const initial = this.need(id, false, true), identity = this.planIdentity(initial), scope = this.planScopeIdentity(initial), history = initial.history.length;
    const valid = () => {
      authority();
      const now = this.need(id, false, true);
      if (isClosedTaskState(now.state) || this.isPii(now) || identity !== this.planIdentity(now) || scope !== this.planScopeIdentity(now) || history !== now.history.length)
        throw new PreEffectToolRefusal("task changed during departure readback");
      return now;
    };
    if (this.isPii(initial)) throw new PreEffectToolRefusal("private PR file evidence is unavailable; amend the private plan instead");
    const read: SdlcGh = (args, timeout, cwd, cap) => { valid(); return (this.d.sdlc?.gh ?? sdlcGh)(args, timeout, cwd, cap); };
    const evidence = initial.sdlc && await readSdlcPr(initial.sdlc, read); valid();
    if (!evidence || completePlanInventory(evidence) === undefined) throw new PreEffectToolRefusal("complete PR file inventory unknown");
    const checkHead = (observed?: string) => {
      if (observed !== head) throw new PreEffectToolRefusal("departure acceptance head is not the current PR head");
    };
    checkHead(evidence.head);
    if (this.planReport(initial, evidence).state !== "departure") throw new PreEffectToolRefusal("current plan conformance is not a known departure; amend unknown scope or coverage first");
    const note = sanitize(reason.replace(/\s+/g, " ").trim());
    const withheld = await this.withholds("note", note, initial);
    // Screening can await a model. Check the remote head again after that wait.
    const observed = actor === "conductor" ? await readSdlcPrHead(initial.sdlc!, read) : evidence.head;
    const current = valid();
    checkHead(observed);
    this.capturePlanRead(current, evidence);
    const next = this.d.board.update(current.id, by, "plan departure accepted", {}, actor === "conductor" ? note + CONDUCTOR_RUN : note, { withheld: withheld || undefined, ...this.planObservation(current), ...(actor === "conductor" ? { personStep: { instructed: true as const } } : {}), personStepSubject: { kind: "departure-accept", id: `${current.sdlc!.repo}#${current.sdlc!.pr}@${head}` },
      planDeparture: this.departures.issue(current, by, { scope, repo: current.sdlc!.repo!, pr: current.sdlc!.pr!, head, revision: current.history.findLast(h => h.planRevision)?.planRevision?.revision ?? 0, fingerprint: planFingerprint(current.plan ?? {}), paths: [...evidence.paths] }) }, history);
    this.invalidatedPlanDepartures.delete(current.id);
    return next;
  }
  private lastLifecycleDecision(task: Task): HistoryEntry | undefined {
    return task.history.findLast(h => h.event === "approved" || h.event === "merged outside the hub" || h.event === "done");
  }

  private displayLifecycle(task: Task, status: SdlcStatus, attempted = false, live?: PrEvidence): SdlcStatus {
    if (this.isPii(task)) return status;
    const decision = this.lastLifecycleDecision(task);
    const direct = decision?.event === "done" && !task.reviewer;
    // Adoption is a host-observed settlement, and can follow a withdrawn approval for a different head.
    const adopted = decision?.event === "merged outside the hub";
    const evidenceOnly = !this.isBuildTask(task) && !task.refs.branch && !task.sdlc?.pr && !task.sdlc?.localHead
      && !task.plan?.paths?.length && ["test", "review", "summarize", "triage", "plan"].includes(task.class);
    return lifecycleDisplay({ state: task.state, adopted, reviewRequired: !direct,
      approvedHead: adopted ? task.sdlc?.head : direct ? decision.requestHead : decision?.reviewedHead ?? task.sdlc?.reviewedHead,
      latestHead: direct ? this.reviewHead(task) : task.refs.commit, evidenceOnly }, task.sdlc, status, live ? "observed" : attempted ? "unavailable" : "not_read", live);
  }

  async lifecycleStatus(id: unknown, refresh = true): Promise<SdlcStatus> {
    const task = this.need(id), config = this.d.sdlc?.config() ?? sdlcConfig(undefined), identity = this.planIdentity(task);
    const valid = () => { const now = this.need(id, false, true); if (this.planIdentity(now) !== identity || now.history.length !== task.history.length) throw new PreEffectToolRefusal("task changed during lifecycle readback"); return now; };
    const deadline = performance.now() + 20_000;
    const read: SdlcGh = (args, timeout, cwd, cap) => { valid(); const remaining = deadline - performance.now(); return remaining > 0 ? (this.d.sdlc?.gh ?? sdlcGh)(args, Math.min(timeout ?? 10_000, remaining), cwd, cap) : Promise.resolve({ code: 1, stdout: "" }); };
    const evidence = task.sdlc && !this.isPii(task) && refresh && config.mode !== "off" ? await readSdlcPr(task.sdlc, read, true) : undefined;
    valid();
    // #1658: the read-back reads the issue before acceptance, so the edit time comes from the receipt's issue, not only the accepted one.
    const spec = task.sdlc?.repo && task.sdlc.issue !== undefined ? { repo: task.sdlc.repo, issue: task.sdlc.issue } : undefined;
    // #1658: a list row (`refresh` off) makes no issue read, so it compares against the body the person accepted instead of reporting every row unavailable.
    const edit = spec && !this.isPii(task) && config.mode !== "off"
      ? refresh ? await readSpecEdit(spec.repo, spec.issue, read) : acceptedSpecEdit(task.sdlc)
      : undefined;
    const integrity = config.mode !== "off" ? publicTestIntegrity(task.sdlc && evidence && !this.isPii(task) ? await readTestIntegrity(task.sdlc, evidence, read) : this.unknownTestIntegrity(this.isPii(task)), this.publicMetadataText) : undefined;
    const evalResult = task.sdlc && !this.isPii(task) ? await readEvalFor(config, evidence, task.sdlc.repo, read) : undefined;
    const current = valid();
    if (this.planIdentity(current) !== this.planIdentity(task) || current.history.length !== task.history.length) throw new PreEffectToolRefusal("task changed during lifecycle readback");
    if (refresh && !evidence) this.planReads.delete(current.id);
    this.capturePlanRead(current, evidence);
    return this.displayLifecycle(current, sdlcStatus(config, current.sdlc, evidence, this.workflowView(current), edit, this.isPii(current) ? [] : this.reviewFindingSets(current), current.refs.commit,
      config.mode !== "off" ? this.planReport(this.d.board.get(current.id)!, evidence) : undefined, integrity, evalResult, this.securityView(current, evidence), this.readbackView(current, edit),
      // #2391: judge the AREV substitution at the observed head so status shows it before a hub verdict; the stored receipt still yields "current head has not been reviewed".
      this.arevApproved(current, config, current.sdlc && evidence ? { ...current.sdlc, reviewedHead: evidence.head } : current.sdlc, evidence)), !!task.sdlc?.pr && !!task.sdlc.repo && refresh && config.mode !== "off", evidence);
  }

  /** #481 S1: only build work starts from an accepted spec. */
  private specGated(task: Task): boolean { return this.specs.specGated(task); }
  private specText(task: Task, state: Exclude<SpecState, "current">, verb: "blocked" | "advice"): string { return this.specs.specText(task, state, verb); }

  /** The person's acceptance of the task's spec issue at its current body (#481 S1); identity and edit times only. */
  acceptSpec(by: PeerId, id: unknown, spec: Parameters<SpecDomain["acceptSpec"]>[2]): ReturnType<SpecDomain["acceptSpec"]> { return this.specs.acceptSpec(by, id, spec, personOrConductor(by, this.personStepPorts, "accept a spec", "ahub sdlc accept <task> --issue <n>")); }
  private readonly personStepPorts: PersonStepPorts = { conductor: by => this.configuredManualConductor(by), rostered: by => this.d.bus.isRostered(by), privateTurn: by => this.d.privateTurn?.(by) };
  /** Opaque host proof only: a virtual receipt never changes the stored row or its flow. */
  private stagedSpec(by: PeerId, task: Task, token?: object, preEffect = true): Task { return this.specs.stagedSpec(by, task, token, preEffect); }
  /** Called only at an admitted outer write; later failures keep ordinary post-effect error semantics. */
  private commitSpecCarry(caller: PeerId, token: object | undefined, ...args: Parameters<Board["update"]>): Task { return this.specs.commitSpecCarry(caller, token, ...args); }

  /** Build entry with a live readback of the spec's body edit time (#481 S1): enforce refuses, advise notifies, off does nothing. */
  async specGate(by: PeerId, id: unknown, prospectiveRefs?: TaskRefs): Promise<SpecGateRead | undefined> { return this.specs.specGate(by, id, prospectiveRefs); }

  /** #481 S1: a build stage change by an agent re-reads the body edit time first, as accept does. */
  async specStageGate(by: PeerId, id: unknown, input: unknown): Promise<SpecGateRead | undefined> { return this.specs.specStageGate(by, id, input); }

  private unknownTestIntegrity(privateTask = false): TestIntegrity {
    return { applicability: "unknown", redFirst: "unknown", fileState: "unknown", modifiedTests: [], blockers: [privateTask ? "test integrity: private evidence unavailable" : "test integrity: current evidence unknown"] };
  }

  /** The eval record the last approval-time lifecycle read produced for a task; consumed by the verdict that follows it. */
  private readonly evalRecords = new Map<number, string>();
  private arevApproved(task: Task, config: SdlcConfig, receipt?: SdlcReceipt, evidence?: PrEvidence): boolean {
    if (config.githubReview !== "arev" || !evidence?.reviewAbsent || !receipt?.repo || !receipt.pr
      || receipt.reviewedHead !== evidence.head || this.isPii(task) || !task.owner) return false;
    const root = this.d.executionRoot ? this.d.executionRoot(task.owner) : this.d.cwd;
    return !!root && arevApproval(root, receipt.repo, evidence.head, receipt.pr, evidence.baseHead, this.d.board.changeFilers(receipt.repo, receipt.pr, evidence.head));
  }

  private async lifecycleGate(task: Task, transition: "review" | "approval", reviewedHead?: string, findings?: readonly ReviewFindingSet[], refileHead?: RefileHeadGuard, securityPass?: SecurityPassRecord): Promise<PrEvidence | undefined> {
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    if (config.mode === "off") return;
    const receipt = task.sdlc && { ...task.sdlc, ...(reviewedHead ? { reviewedHead } : {}) };
    const approvalHead = transition === "approval" ? reviewedHead ?? this.ownerReviewHead(task) ?? this.findingHead(task) : undefined;
    const guardedHead = !!refileHead || !!approvalHead && !!receipt?.repo && !!receipt.pr && !this.isPii(task);
    // Compare raw head identity on both sides; `task` may carry an uncommitted identityLink.
    // Completion state/history races stay with completionCurrent's existing post-readback fence.
    const identity = (value: Task) => JSON.stringify([value.id, value.owner, value.reviewer, this.isPii(value),
      value.refs.repo, value.refs.commit, value.refs.branch, value.sdlc?.repo, value.sdlc?.pr,
      value.sdlc?.head, value.sdlc?.localHead, value.sdlc?.reviewedHead]);
    const beforeHeadRead = guardedHead ? identity(this.need(task.id, false, true)) : undefined;
    const deadline = performance.now() + 20_000;
    const read: SdlcGh = (args, timeout, cwd, cap) => {
      const current = this.need(task.id, false, true);
      if (current.history.length !== task.history.length || current.owner !== task.owner || current.reviewer !== task.reviewer || this.isPii(current) !== this.isPii(task)) return Promise.resolve({ code: 1, stdout: "" });
      const remaining = deadline - performance.now();
      return remaining > 0 ? (this.d.sdlc?.gh ?? sdlcGh)(args, Math.min(timeout ?? 10_000, remaining), cwd, cap) : Promise.resolve({ code: 1, stdout: "" });
    };
    const evidence = receipt && !this.isPii(task) ? await readSdlcPr(receipt, read, true) : undefined;
    const currentHead = receipt && !this.isPii(task) && (refileHead || approvalHead) && !evidence?.head
      ? await readSdlcPrHead(receipt, read) : evidence?.head;
    if (beforeHeadRead !== undefined) {
      const current = this.need(task.id, false, true);
      if (identity(current) !== beforeHeadRead) throw new PreEffectToolRefusal(`task #${task.id}: task or review head changed during PR readback; reload and retry`);
    }
    if (refileHead) {
      if (!refileHead.recorded || !currentHead) throw this.reviewHeadMoveRefusal(task.id, refileHead.recorded);
      if (currentHead !== refileHead.recorded) throw this.reviewHeadMoveRefusal(task.id, refileHead.recorded, currentHead);
    } else if (approvalHead && currentHead && currentHead !== approvalHead) throw this.reviewHeadMoveRefusal(task.id, approvalHead, currentHead);
    const integrity = publicTestIntegrity(receipt && evidence && !this.isPii(task) ? await readTestIntegrity(receipt, evidence, read) : this.unknownTestIntegrity(this.isPii(task)), this.publicMetadataText);
    const evalResult = receipt && !this.isPii(task) ? await readEvalFor(config, evidence, receipt.repo, read) : undefined;
    const draftApproval = transition === "approval" && receipt?.repo && receipt.pr && evidence?.draft === true
      && evidence.review !== "changes_requested" && approvalHead && evidence.head === approvalHead
      ? await readReviewReadiness(receipt, approvalHead, read, requiredChecksFor(config, receipt.repo)) : undefined;
    const current = this.need(task.id, false, true);
    if (config.mode === "enforce" && (current.history.length !== task.history.length || current.owner !== task.owner || current.reviewer !== task.reviewer || current.state !== task.state)) throw new PreEffectToolRefusal(`task #${task.id}: changed during lifecycle readback; retry on current work`);
    // Advise may continue on the current task, but evidence from its previous link cannot admit that task's review.
    if (current.history.length !== task.history.length || current.owner !== task.owner || current.reviewer !== task.reviewer || current.state !== task.state || this.isPii(current) !== this.isPii(task)) return;
    if (!evidence) this.planReads.delete(current.id);
    // The first done stages its PR until admission. Bind this read to the same link the brief will use.
    this.capturePlanRead(!current.sdlc?.pr && task.sdlc?.pr ? { ...current, sdlc: task.sdlc } : current, evidence);
    const planReport = this.planReport(current, evidence);
    const status = sdlcStatus(config, receipt, evidence, this.workflowView(current), undefined, this.isPii(current) ? [] : findings ?? this.reviewFindingSets(current), current.refs.commit, planReport, integrity, evalResult, this.securityView(current, evidence, transition === "approval" ? securityPass : undefined),
      undefined, transition === "approval" && this.arevApproved(current, config, receipt, evidence));
    // #481 S5: review entry keeps the eval gate's own blockers (its check, and in enforce its evidence gaps), like the premature-review rule does for the ordinary required checks.
    const evalNames = evalRequiredChecks(config, evidence).filter(name => !config.requiredChecks.includes(name));
    const evalBlocker = (blocker: string) => evalNames.some(name => blocker.startsWith(`required check ${name}:`)) || evalGapBlockers(status.evalGate).includes(blocker);
    const approvalDeferral = draftApproval?.ready === true && draftApproval.draftApprovalEligible === true && evidence?.unresolved === 0;
    const blockers = transition === "review" ? [...new Set([...status.blockers.filter(blocker => ["lifecycle stage definition unknown", "issue identity missing", "PR identity missing", "current PR evidence unknown", "PR is not open", "local gate on current head missing or failed"].includes(blocker) || blocker.startsWith("test integrity:") || evalBlocker(blocker)), ...(status.entry ?? []), ...(status.exit ?? [])])] : status.blockers.filter(blocker => !approvalDeferral || !(
      blocker === "required check check (macos-latest): not successful on current head"
      // #2391: the proven-draft deferral holds under either github_review policy, so an authorized override on a draft keeps working under "arev".
      || blocker.startsWith("GitHub review ") && evidence?.review !== "changes_requested"
      || blocker === "review requests pending or unknown" && evidence?.pendingReviews !== null
    ));
    if (config.mode === "enforce" && blockers.length) throw new PreEffectToolRefusal(`task #${task.id}: SDLC ${transition} blocked: ${blockers.join("; ")}`);
    // #481 S5: the recorded pass rate and suite version ride the approval note; a code-only PR, an unconfigured gate or an unreported value records nothing.
    const gate = status.evalGate;
    if (transition === "approval" && gate?.state === "passed" && gate.passRate !== undefined && gate.suite !== undefined && !this.isPii(task)) this.evalRecords.set(task.id, `Eval gate: ${gate.check} passed at ${evidence!.head.slice(0, 12)}, pass rate ${gate.passRate}, suite ${gate.suite}`);
    else this.evalRecords.delete(task.id);
    const advice = [...new Set([...blockers, ...planConformanceBlockers(planReport), ...testIntegrityBlockers(integrity), ...evalAdvice(status.evalGate), ...securityPassBlockers(status.securityPass)])];
    if (config.mode === "advise" && advice.length) this.d.notify(`task ${this.publicTitle(task)}: SDLC ${transition} advice: ${this.isPii(task) ? "private lifecycle evidence unknown" : advice.join("; ")}`);
    return evidence;
  }

  private need(id: unknown, open = false, preEffect = false, allowBacklog = false): Task {
    // Callers are models (#70): an id is a whole number or a digit string, never an array that Number() would accept.
    const n = typeof id === "number" ? id : typeof id === "string" && /^\s*\d+\s*$/.test(id) ? Number(id) : NaN;
    if (!Number.isInteger(n)) throw new (preEffect ? PreEffectToolRefusal : Error)(`id must be a task number, not ${(typeof id === "number" ? String(id) : JSON.stringify(id ?? null)).slice(0, 60)}`);
    const task = this.d.board.get(n);
    if (!task) throw new (preEffect ? PreEffectToolRefusal : Error)(`no task #${n}`);
    if (task.state === "backlog" && !allowBacklog) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${n} is in backlog: a planner or person must pull it into To Do first (hub_backlog_pull)`);
    // Handing a task to someone else only makes sense while there is work left on it.
    if (open && !OPEN.includes(task.state)) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id} is ${task.state}: it can no longer change hands`);
    return task;
  }

  private readonly pendingClaims = new Map<PeerId, number>();
  private readonly reviewedAdmissions = new Map<number, { flow: number; owner: string | null }>();
  private isBuildTask(task: Task): boolean {
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    if (["implement", "bulk_edit"].includes(task.class)) return true;
    const base = task.sdlc ? stageDefinition(config, task.sdlc.stage)?.base : undefined;
    return base === "build" || base === "implement";
  }
  async acceptReviewed(by: PeerId, id: unknown, plan?: unknown, refs?: unknown): Promise<Task> {
    const requestCheck = this.requestCheck(by);
    const metadata = acceptRefs(refs);
    const task = this.need(id, false, true);
    this.mine(task, by, "owner", true);
    if (by !== USER && task.needsPerson) throw new PreEffectToolRefusal(PERSON_RUN_ACCEPT(task.id)); // #1176: before any spec or plan-review work is spent on it
    const proposedPlan = plan == null ? undefined : cleanPlan(plan, (task.profile ?? "dev") === (this.d.profile ?? "dev") ? this.d.profileData ?? task.profile ?? "dev" : task.profile ?? "dev", (this.d.sdlc?.config().mode ?? "off") !== "off");
    this.validatePlanSources(proposedPlan && Object.keys(proposedPlan).length ? proposedPlan : task.plan);
    this.acceptanceCapacity(task, 0, "check"); // #1080: an urgent task may still take unaccepted offers; `accept` does that, after its gates
    if (metadata && !this.isPii(task) && (!this.nameable(metadata.repo!) || looksSecret(metadata.repo!) || this.aboutPrivatePath("", metadata.repo!, task))) throw new PreEffectToolRefusal("this repository metadata is private or sensitive and is not kept");
    let draft = metadata ? { ...task, refs: { ...task.refs, ...metadata } } : task;
    this.warmRepository(draft);
    if ((this.d.sdlc?.config() ?? sdlcConfig(undefined)).mode === "off" || !this.isBuildTask(task)) return this.prepareAcceptedWorktree(this.accept(by, id, plan, metadata), by, requestCheck);
    const spec = await this.specGate(by, id, draft.refs);
    if (spec?.carry) draft = metadata ? { ...spec.task, refs: { ...spec.task.refs, ...metadata } } : spec.task;
    await this.planEntryGate(by, draft, spec?.carry);
    requestCheck();
    const current = this.need(id, false, true);
    this.mine(current, by, "owner", true);
    if (current.history.length !== task.history.length || current.owner !== task.owner) throw new PreEffectToolRefusal("task changed during build admission");
    this.reviewedAdmissions.set(current.id, { flow: current.history.length, owner: current.owner });
    try { return await this.prepareAcceptedWorktree(this.accept(by, id, plan, metadata, spec?.carry), by, requestCheck); }
    finally { this.reviewedAdmissions.delete(current.id); }
  }

  /** Spec and plan readbacks share the caller's original task snapshot until the final acceptance write. */
  private async planEntryGate(by: PeerId, task: Task, specCarry?: object): Promise<void> {
    const mode = (this.d.sdlc?.config() ?? sdlcConfig(undefined)).mode;
    if (mode === "off" || !this.isBuildTask(task)) return;
    const gap = await this.planReviewGap(task);
    if (mode === "advise" && !task.sdlc?.planReview?.scope) this.releaseNotice(`task ${this.publicTitle(task)}: cost scope unspecified`);
    const current = this.stagedSpec(by, this.need(task.id, false, true), specCarry);
    this.mine(current, by, "owner", true);
    if (current.history.length !== task.history.length || current.owner !== task.owner) throw new PreEffectToolRefusal("task changed during plan readback");
    if (gap && mode === "enforce") throw new PreEffectToolRefusal(this.entryDiagnostic(current, gap) ?? gap);
    if (gap) this.releaseNotice(`task ${this.publicTitle(current)}: ${gap}`);
  }

  /**
   * What counts toward `owner`'s WIP, split for a refusal and for #1080: `offered` is work handed to the owner that it has not accepted
   * (state proposed), `reserved` is ownerless planner-pulled work held for it, and `accepted` is everything the owner is actually carrying
   * (in progress, changes requested, in review).
   */
  private wipSplit(owner: PeerId, except: number): { accepted: Task[]; offered: Task[]; reserved: Task[] } { return this.backlog.wipSplit(owner, except); }
  private static isUrgent(task: Pick<Task, "priority" | "signals">): boolean {
    return (task.priority ?? (task.signals?.includes("urgent") ? 0 : 2)) === 0;
  }
  /** #1080: an offer an urgent accept may take back. Never accepted or started work, never another urgent task, never person-pinned work. */
  private displaceable(offer: Task): boolean {
    return offer.state === "proposed" && !!offer.owner && !offer.pinned && !Tasks.isUrgent(offer) && !taskHasStarted(offer);
  }
  /**
   * #1080: the owner is at its limit only because of offers it never accepted, so an urgent task takes the slot. The newest offers go back to
   * routing (ownerless, in To Do) and the planners are told. Called only from `accept`, immediately before its write.
   */
  private displaceOffers(urgent: Task, owner: PeerId, offers: readonly Task[]): void {
    for (const offer of offers) {
      // A planner-pulled offer also holds a counted reservation (`plannerWip` counts an ownerless proposed task reserved for the owner with pull history), so clearing the owner alone frees no slot. `decline` clears it the same way.
      const pulled = this.plannerPullRecord(offer)?.pull === true;
      const next = this.d.board.update(offer.id, HUB, "unassigned", { owner: null, reviewer: null, ...(pulled ? { reserved: null } : {}) }, `displaced by urgent task #${urgent.id}: ${owner} was at its WIP limit with this offer unaccepted`, {}, offer.history.length);
      this.offered.delete(offer.id);
      this.releaseNotice(`task #${offer.id}: displacement cohort cleanup unavailable`, () => this.cohorts.leave(offer.id));
      this.withdrawRoleRequest(offer, next, "owner");
      this.withdrawRoleRequest(offer, next, "reviewer");
      this.releaseNotice(`task #${offer.id}: displacement notice unavailable`, () => {
        const body = `Task #${offer.id} was taken back from ${owner}: urgent task #${urgent.id} (priority 0 or marked urgent) needed ${owner}'s WIP slot and #${offer.id} was only offered, never accepted. It is ownerless in To Do and routes again; plan it again if it should wait for ${owner}.`;
        this.d.notify(body);
        for (const planner of this.taskPlanner(offer)) this.d.bus.publish(newEnvelope(HUB, sanitize(body), { to: [planner], kind: "task", refs: { task: String(offer.id) }, ...(this.isPii(offer) ? { private: true } : {}) }));
      });
    }
  }
  /**
   * `urgent`: "refuse" (default) never displaces; "check" only tells whether an urgent accept could (a pre-check before a later write); "displace"
   * performs it. Only `accept` displaces.
   */
  private acceptanceCapacity(task: Pick<Task, "id" | "owner" | "reserved" | "state"> & Partial<Pick<Task, "history" | "priority" | "signals">>, excludePending = 0, urgent: "refuse" | "check" | "displace" = "refuse"): void {
    const owner = task.owner ?? task.reserved;
    if (!owner) return;
    if ((task.state === "in_progress" || task.state === "changes_requested") && task.history) {
      let boundary = 0, previous: PeerId | null | undefined;
      task.history.forEach((entry, index) => {
        if (entry.owner !== undefined) {
          if (entry.owner !== previous) boundary = index;
          previous = entry.owner;
        } else if (OWNERSHIP_EVENTS.has(entry.event)) { boundary = index; previous = undefined; }
      });
      if (task.history.slice(boundary).some(entry => entry.event === "accepted" && (entry.by === owner || entry.by === USER))) return;
    }
    const limit = this.wipLimit(owner), pending = Math.max(0, (this.pendingClaims.get(owner) ?? 0) - excludePending);
    const used = this.wip(owner, task.id) + pending;
    if (used < limit) return;
    const split = this.wipSplit(owner, task.id), ids = (rows: readonly Task[]) => rows.map(row => `#${row.id}`).join(", ") || "none";
    // #1080: an urgent task that is the owner's own offer may take back only as many never-accepted offers as it needs, newest first. Anything else refuses.
    if (urgent !== "refuse" && task.state === "proposed" && task.owner === owner && Tasks.isUrgent(task as Pick<Task, "priority" | "signals">)) {
      const need = used + 1 - limit;
      const takeable = split.offered.filter(offer => this.displaceable(offer))
        .sort((a, b) => handedAt(b) - handedAt(a) || b.id - a.id);
      if (need > 0 && takeable.length >= need) {
        if (urgent === "displace") {
          this.displaceOffers(task as Task, owner, takeable.slice(0, need));
          // Defense in depth (#1080): no displacement path may leave the owner over its limit. Clearing the reservation above makes this unreachable today; if it ever fires, the offers are already back in To Do and only the accept is refused.
          const after = this.wip(owner, task.id) + pending;
          if (after >= limit) throw new Error(`planner WIP capacity for ${owner}: limit ${limit}; the offers taken back for urgent task #${task.id} are back in To Do but did not free a slot (WIP is now ${after}), so it stays offered; ask the planner to check ${owner}'s reservations, then accept it again`);
        }
        return;
      }
    }
    const open = [...split.accepted, ...split.offered, ...split.reserved].sort((a, b) => a.id - b.id);
    const parts = [`accepted ${ids(split.accepted)}`, `offered, not yet accepted ${ids(split.offered)}`, ...(split.reserved.length ? [`reserved, not yet offered ${ids(split.reserved)}`] : [])];
    const next = split.accepted.length >= limit
      ? `finish or hand back an accepted task first`
      : `decline an offered task you will not take, or finish an accepted one; an urgent task may take back an offer you have not accepted`;
    throw new PreEffectToolRefusal(`planner WIP capacity for ${owner}: limit ${limit}; open tasks ${ids(open)} (${parts.join("; ")})${pending ? `; pending claims ${pending}` : ""}; ${next}`);
  }

  private validatePlanSources(plan: TaskPlan = {}): void {
    for (const id of plan.sources ?? []) if (!this.d.intake?.sourceKnown(id)) {
      throw new PreEffectToolRefusal(`unknown source ${id}; list registered ids with ahub source list`);
    }
  }

  /**
   * With a plan, the owners of overlapping tasks get it as a ride-along line, and an overlap only the plan reveals is
   * announced like one found at assignment (issue #31).
   */
  accept(by: PeerId, id: unknown, plan?: unknown, refs?: unknown, specCarry?: object): Task {
    requireLocalTaskPeer(by);
    const metadata = acceptRefs(refs);
    const task = this.stagedSpec(by, this.need(id, false, true), specCarry);
    this.mine(task, by, "owner", true);
    this.ready(task, true);
    // #1176: a person-run leg is never an agent's to accept, whatever offer or owner it carries from before it was marked.
    if (by !== USER && task.needsPerson) throw new PreEffectToolRefusal(PERSON_RUN_ACCEPT(task.id));
    if (task.state !== "proposed" && task.state !== "changes_requested" && task.state !== "in_progress") throw new PreEffectToolRefusal(`task #${task.id} is ${task.state}: cannot move to in_progress`);
    // Models send null or {} for an optional field they leave empty: neither replaces a plan.
    const given = plan == null ? undefined : cleanPlan(plan, (task.profile ?? "dev") === (this.d.profile ?? "dev") ? this.d.profileData ?? task.profile ?? "dev" : task.profile ?? "dev", (this.d.sdlc?.config().mode ?? "off") !== "off");
    // File-list intent still replaces the old lists; omitted budget keys retain the planner-reviewed scope.
    const cleaned = given && Object.keys(given).length ? { ...cleanCostPlan(task.plan ?? {}), ...given } : undefined;
    this.validatePlanSources(cleaned ?? task.plan);
    this.studyDispatchCheck(task, task.owner ?? undefined);
    this.declaredNeedCheck(task, task.owner ?? by); // the owner's capability, also when the console user accepts on its behalf (`mine` admits USER)
    this.offeredReviewCheck(task, task.owner ?? by);
    this.acceptanceCapacity(task, 0, "check");
    // S1 spec acceptance and S9 plan review are independent prerequisites; retain S1's missing-spec refusal first.
    if (this.specGated(task) && this.d.sdlc?.config().mode === "enforce" && specState(task.sdlc, undefined) === "missing") throw new PreEffectToolRefusal(this.specText(task, "missing", "blocked"));
    if ((this.d.sdlc?.config() ?? sdlcConfig(undefined)).mode === "enforce" && this.isBuildTask(task)) {
      const readback = this.reviewedAdmissions.get(task.id);
      this.reviewedAdmissions.delete(task.id);
      if (!readback || readback.flow !== task.history.length || readback.owner !== task.owner) throw new PreEffectToolRefusal("current plan-review readback required before acceptance");
    }
    if (this.d.sdlc?.config().mode === "enforce" && task.sdlc?.planReview && !task.sdlc.planReview.scope
      && given && Object.keys(cleanCostPlan(given)).length) throw new PreEffectToolRefusal("legacy plan cost scope is unspecified; record a scoped planner review before acceptance");
    if (this.d.sdlc?.config().mode === "enforce" && task.sdlc?.planReview?.scope
      && JSON.stringify(cleanCostPlan(cleaned ?? task.plan ?? {})) !== JSON.stringify(task.sdlc.planReview.scope)) {
      throw new PreEffectToolRefusal("plan cost scope changed; record a new planner review before acceptance");
    }
    // A task's signals are fixed when it is proposed: text that matches a PII pattern cannot be let in afterwards.
    if (cleaned && !this.isPii(task) && this.isPii({ signals: this.signalsFor({ title: "", detail: planText(cleaned), refs: {}, plan: cleaned }) })) {
      throw new PreEffectToolRefusal("this plan matches a PII pattern and is not kept: other owners would see it");
    }
    if (metadata && !this.isPii(task) && (!this.nameable(metadata.repo!) || looksSecret(metadata.repo!) || this.aboutPrivatePath("", metadata.repo!, task))) throw new PreEffectToolRefusal("this repository metadata is private or sensitive and is not kept");
    const draft = { ...task, refs: { ...task.refs, ...metadata }, ...(cleaned ? { plan: cleaned } : {}) };
    this.warmRepository(draft);
    const repositoryChanged = this.repositories.scope(task.refs).key !== this.repositories.scope(draft.refs).key;
    const before = new Set(this.overlapHits(task).map((h) => h.task.id));
    this.studyDispatchCheck(task, task.owner ?? undefined);
    // #1115: a hub-sandboxed peer cannot run `git worktree add`, so for work that declares a worktree the hub makes it here, before any write. Anything that throws below clears it again.
    const undoWorktree = this.hubWorktreeFor(task, task.owner ?? by);
    let next: Task;
    try {
      this.acceptanceCapacity(task, 0, "displace"); // #1080: every gate has passed; synchronous from here to the accept write
      next = this.linkOnWrite(this.commitSpecCarry(by, specCarry, task.id, by, "accepted", { state: "in_progress", ...(cleaned ? { plan: cleaned } : {}), ...(metadata ? { refs: metadata } : {}) })); // #723: refs.repo may have just arrived
    } catch (error) { undoWorktree?.(); throw error; }
    this.captureOwnerAcceptance(next);
    this.d.notify(`task ${this.publicTitle(next)} accepted by ${by}`);
    if (repositoryChanged) this.cohorts.leave(next.id);
    if (cleaned || metadata) {
      const hits = this.overlapHits(next);
      this.formCohort(next, hits);
      const fresh = hits.filter((h) => !before.has(h.task.id));
      if (fresh.length) this.announceOverlap(next, fresh);
      this.tellEarlierOwners(next, hits);
    }
    return next;
  }

  /**
   * Put `task` and the open tasks it overlaps into one cohort (issue #107). A silent cohort that an owner without a
   * verified context path joins speaks again, and its members hear so.
   */
  private formCohort(task: Task, hits: ReturnType<Tasks["overlapHits"]>): void {
    if (!task.owner || this.isPii(task)) return;
    const coordinate = this.coordinationModes.get(task.id);
    const coordinated = this.d.coordination ? hits.filter(hit => this.coordinationModes.get(hit.task.id) === coordinate) : hits;
    const before = this.cohorts.of(task.id)?.revision;
    const joined = this.cohorts.join(task, coordinated.map((h) => h.task), ownerGen, handedAt, !this.d.coordination || coordinate === true);
    if (!joined) return;
    const c = joined.cohort;
    if (joined.formed || c.revision !== before) {
      this.d.recordCohort?.({ id: c.id, event: joined.formed ? "formed" : "joined", silent: c.silent, tasks: [...c.members.keys()].sort((a, b) => a - b), owners: [...new Set([...c.members.values()].map((m) => m.owner))].sort() });
      // A shadow split prediction for the pair that just overlapped, named owner or not (issue #109): for the record only.
      const shadow = this.splitShadow(task, task.owner);
      if (shadow) this.d.recordSplit?.(task.id, shadow, "cohort");
    }
    if (joined.lifted) this.announceLift(c, `${task.owner} cannot be shown the others' changes`);
  }

  /** Members of a cohort that is no longer silent may message each other again. */
  announceLift(cohort: Cohort, why: string): void {
    const owners = [...new Set([...cohort.members.values()].map((m) => m.owner))];
    this.d.notify(`turn-free cohort #${cohort.id} (${owners.join(", ")}) is no longer silent: ${why}`);
    this.d.recordCohort?.({ id: cohort.id, event: "lifted", silent: false, tasks: [...cohort.members.keys()].sort((a, b) => a - b), owners: [...owners].sort() });
    // Members still at work hear it, with the completed-change notices the silence held (they replace the integration
    // step that will not run); a member whose task closed is not started on a turn for it (#106).
    for (const m of cohort.members.values()) {
      const t = this.d.board.get(m.task);
      if (m.owner === USER || m.owner === HUB || !t || !OPEN.includes(t.state)) continue;
      const evidence = this.heldEvidence(cohort, t);
      this.whileOpen(m.owner, m.task, [`Task #${m.task}: turn-free silence is lifted for the overlapping work of ${owners.filter((o) => o !== m.owner).join(", ")} (${why}). Settle overlaps with them via hub_send, as usual.`, evidence ?? ""].filter(Boolean).join("\n"));
    }
    cohort.held.clear();
  }

  /** Text a done result carries besides the board line (issue #107): held notices when no integration ran. */
  private readonly doneNotes = new Map<number, string>();
  takeDoneNote = (id: number): string | undefined => {
    const note = this.doneNotes.get(id);
    this.doneNotes.delete(id);
    const task = this.d.board.get(id);
    return [note, task ? this.planDriftText(task, "done") : ""].filter(Boolean).join("\n") || undefined;
  };
  /** #572 AC3: what the owner's `hub_task_done` result adds while the project root checkout is on a task branch. */
  checkoutNote = (): string | undefined => { const warning = mainCheckoutWarning(this.d.cwd, this.publicMetadataText); return warning ? `Note: ${warning}.` : undefined; };

  /**
   * #1115, #1129: the hub makes the worktree of a hub-sandboxed owner for write-class work (`implement`, `bulk_edit`) and for any work that declares `needs_worktree`. Returns a function that clears it again, or
   * undefined when there is nothing to clear (another peer, a read-only class that did not declare it, a PII task, or a worktree an earlier accept already made). A failure refuses the
   * accept before any board write and names the cause and the next step; nothing is left behind.
   */
  private hubWorktreeFor(task: Task, peer: PeerId): (() => void) | undefined {
    const port = this.d.taskWorktree;
    if (!port || peer === USER || peer === HUB || !port.applies(peer) || this.isPii(task) || !(task.signals.includes("needs_worktree") || writesRepository(task.class))) return undefined;
    const made = port.create({ peer, task: task.id });
    if (!made.ok) throw new PreEffectToolRefusal(`task #${task.id} needs its own git worktree and the hub could not make one for ${peer}: ${made.reason}; nothing was created, so no branch ref is left behind. Decline the task so the hub offers it to a peer that makes its own worktree`);
    return made.created ? () => { try { port.remove({ peer, task: task.id }); } catch { /* the accept error that got us here is the one reported */ } } : undefined;
  }

  /** The hub-made worktree of the task's owner, for the accept answer: where to edit, and what the hub does at `hub_task_done`. */
  worktreeNote(task: Task, peer: PeerId): string | undefined {
    const found = this.d.taskWorktree?.describe(peer, task.id);
    return found ? [`Worktree: the hub made ${found.path} on branch ${found.branch} for this task. Edit files there only; do not run git. At hub_task_done the hub stages, commits and pushes it for you.`, this.dependencyNote(task, peer)].filter(Boolean).join("\n") : undefined;
  }

  private dependencyNote(task: Task, peer: PeerId): string | undefined {
    const state = this.d.taskWorktree?.dependencyState?.(peer, task.id);
    return state ? `Task #${task.id} dependencies ${state.ready ? "prepared" : `not prepared: ${state.reason}`}. Full checks stay with CI and the remote runner.` : undefined;
  }

  /** Only fixed readiness/cause text for this peer's current public work reaches its next prompt. */
  dependencyNotes(peer: PeerId): string | undefined {
    return this.d.board.list().filter(task => task.owner === peer && task.state === "in_progress" && !this.isPii(task))
      .map(task => this.dependencyNote(task, peer)).filter(Boolean).join("\n") || undefined;
  }

  private async prepareAcceptedWorktree(task: Task, actor: PeerId, requestCheck: () => void): Promise<Task> {
    const port = this.d.taskWorktree;
    const peer = task.owner ?? actor;
    if (!port?.prepareDependencies || !port.preparesDependencies?.(peer) || !port.describe(peer, task.id)) return task;
    const acceptance = this.ownerAcceptance(task)?.index;
    const current = () => {
      try {
        requestCheck();
        const row = this.d.board.get(task.id);
        return !!row && row.created === task.created && row.owner === peer && row.state === "in_progress"
          && !this.isPii(row) && this.ownerAcceptance(row)?.index === acceptance;
      } catch { return false; }
    };
    await port.prepareDependencies({ peer, task: task.id, current });
    // Acceptance is already a board effect. Do not describe a lost request as pre-effect.
    if (!current()) throw new Error(`task #${task.id} changed owner, session or privacy during dependency preparation; read pending notices and call hub_task_list before continuing`);
    return this.d.board.get(task.id)!;
  }

  /**
   * #1115: at `hub_task_done` the hub commits and pushes a hub-sandboxed peer's worktree and answers the refs the done carries. Undefined when the peer made no
   * hub worktree for this task (it commits itself). A refused commit or push is a pre-effect refusal that names the cause and the next step: the board is untouched.
   */
  async worktreeHandoff(by: PeerId, id: unknown, refs: unknown): Promise<TaskRefs | undefined> {
    const port = this.d.taskWorktree;
    if (!port || by === USER || by === HUB || !port.applies(by)) return undefined;
    const task = this.need(id, false, true);
    this.mine(task, by, "owner", true);
    if (this.isPii(task) || !port.describe(by, task.id)) return undefined;
    this.offeredReviewCheck(task, by); // #2004: before the commit and push, which cannot be taken back
    const requestCheck = this.requestCheck(by), revision = task.history.length;
    const current = () => {
      try {
        requestCheck(); const row = this.d.board.get(task.id);
        if (row) this.offeredReviewCheck(row, by);
        return !!row && row.created === task.created && row.owner === by && row.state === task.state && row.history.length === revision
          && !this.isPii(row) && !this.d.privateTurn?.(by) && !this.observerExcluded(by) && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError && !!port.describe(by, task.id);
      } catch { return false; }
    };
    if (!current()) throw new PreEffectToolRefusal("managed handoff authority unavailable; inspect the task and retry hub_task_done");
    const result = await port.commitAndPush({ peer: by, task: task.id, title: task.title, current });
    if (!result.ok) {
      const message = `hub_task_done for task #${task.id}: ${result.reason}`;
      if (result.uncertain) throw new PostEffectFailure("commit-push-failed");
      throw new PreEffectToolRefusal(message);
    }
    const stillCurrent = () => { if (!current()) throw new PostEffectFailure("authority-changed"); };
    stillCurrent();
    if (result.note) this.doneNotes.set(task.id, result.note);
    let repo: string | undefined, pr: number | undefined;
    if (result.pushed) {
      repo = githubOriginRepository(this.d.cwd);
      const named = task.sdlc?.repo ?? task.refs.repo;
      if (!repo || named && named.toLowerCase() !== repo || this.d.repository && this.d.repository.toLowerCase() !== repo) throw new PostEffectFailure("origin-changed");
      let issue: { repo: string; issue: number } | undefined;
      try { issue = this.planIssueIdentity(task); } catch { throw new PostEffectFailure("pr-identity-unavailable"); }
      if (issue && issue.repo.toLowerCase() !== repo) throw new PostEffectFailure("pr-identity-unavailable");
      if (!this.publicMetadataText(JSON.stringify({ repo, branch: result.branch, ...(issue ? { issue: issue.issue } : {}) }))) throw new PostEffectFailure("pr-identity-unavailable");
      const verifiedRepo = repo;
      const authority = () => { stillCurrent(); if (githubOriginRepository(this.d.cwd) !== verifiedRepo) throw new PostEffectFailure("origin-changed"); };
      try { pr = await managedTaskPullRequest({ repo, branch: result.branch, commit: result.commit, task: task.id, ...(this.publicMetadataText(task.title) ? { title: task.title } : {}), ...(issue ? { issue: issue.issue } : {}), expectedPr: task.sdlc?.pr, current: authority }, this.d.sdlc?.gh ?? sdlcGh); }
      // #2002 S1a: a coded failure from the authority callback keeps its code through this catch; anything else stays main's plain
      // Error, whose text neither the receipt nor the log renders, because a subprocess output can ride in it.
      catch (error) { if (error instanceof PostEffectFailure) throw error; throw new Error(`managed branch was pushed; ${error instanceof Error && this.publicMetadataText(error.message) ? error.message : "PR outcome is unavailable; inspect GitHub before retrying hub_task_done"}`); }
      authority();
    }
    const handed: ManagedHandoffRefs<typeof MANAGED_HANDOFF> = { ...cleanRefs(refs), commit: result.commit, branch: result.branch };
    Object.defineProperty(handed, MANAGED_HANDOFF, { value: { task: task.id, owner: by, revision, commit: result.commit, branch: result.branch, ...(repo && pr ? { repo, pr } : {}) } });
    return handed;
  }

  private taskPullRequestBinding(by: PeerId, id: unknown, reply = false, fence?: () => string | undefined) {
    const task = this.need(id, false, true), receipt = task.sdlc;
    const refuse = () => reply
      ? new PreEffectToolRefusal("task PR reply requires the current owner, an active public task and its recorded PR; inspect the task with hub_task_show")
      : new PreEffectToolRefusal("task PR read requires the current owner and a recorded public PR head; inspect the task with hub_task_show");
    if (task.owner !== by || !receipt?.repo || !receipt.pr || !receipt.localHead) throw refuse();
    const requestCheck = this.requestCheck(by, fence);
    const { repo, pr, localHead: commit } = receipt;
    const branch = this.d.taskWorktree?.describe(by, task.id)?.branch;
    if (!branch) throw refuse();
    const current = () => {
      requestCheck();
      const row = this.d.board.get(task.id);
      if (!row || row.created !== task.created || row.owner !== by || (reply && (row.signals.includes("pii") || (row.state !== "in_progress" && row.state !== "changes_requested"))) || this.isPii(row) || this.d.privateTurn?.(by) ||
        this.observerExcluded(by) || row.sdlc?.repo !== repo || row.sdlc.pr !== pr || row.sdlc.localHead !== commit ||
        githubOriginRepository(this.d.cwd) !== repo.toLowerCase() || this.d.repository && this.d.repository.toLowerCase() !== repo.toLowerCase() ||
        !this.d.taskWorktree?.applies(by) || this.d.taskWorktree.describe(by, task.id)?.branch !== branch) throw refuse();
    };
    return { task, repo, pr, commit, branch, current };
  }

  async taskPullRequest(by: PeerId, id: unknown): Promise<TaskPullRequestView> {
    const { repo, pr, commit, branch, current } = this.taskPullRequestBinding(by, id);
    const config = this.d.sdlc?.config() ?? sdlcConfig(undefined);
    return readTaskPullRequest({ repo, pr, commit, branch, current, requiredChecks: requiredCheckNames(repo, requiredChecksFor(config, repo)) }, this.d.sdlc?.gh ?? sdlcGh);
  }

  async replyPullRequestThread(by: PeerId, input: { id: unknown; pr: unknown; thread: unknown; body: unknown }, fence?: () => string | undefined): Promise<{ pr: number; reply: number }> {
    const { task, repo, pr, branch, current } = this.taskPullRequestBinding(by, input.id, true, fence);
    current();
    if (input.pr !== pr) throw new PreEffectToolRefusal("reply PR does not match the PR recorded on this task; use hub_task_pr to find the recorded PR");
    if (typeof input.thread !== "string" || !/^[A-Za-z0-9_=-]{1,128}$/.test(input.thread)) throw new PreEffectToolRefusal("reply requires a review thread id from hub_task_pr");
    if (typeof input.body !== "string" || input.body.length > 2000 || !input.body.trim()) throw new PreEffectToolRefusal("reply body must contain text and fit within 2000 characters; revise it and retry hub_task_pr_reply");
    const body = sanitize(input.body).trim();
    if (body.length > 2000 || !this.publicMetadataText(body) || await this.withholds("review note", body, task)) throw new PreEffectToolRefusal("reply body exceeds its limit or is withheld by privacy policy; revise it and retry hub_task_pr_reply");
    current();
    const reply = await postTaskPullRequestReply({ repo, pr, branch, thread: input.thread, body, current }, this.d.sdlc?.gh ?? sdlcGh);
    const row = this.d.board.get(task.id);
    if (!row || row.created !== task.created) throw new Error("GitHub posted the reply but its task history is unavailable; inspect the recorded thread before retrying");
    this.d.board.update(task.id, by, "PR thread reply", {}, `PR #${pr}, reply ${reply}`);
    return { pr, reply };
  }

  /** Only the hub chooses the worktree and both parents. Recheck the calling session and owner across Git awaits. */
  async worktreeMerge(by: PeerId, input: Record<string, unknown>, fence?: () => string | undefined): Promise<string> {
    const { action, confirm } = input;
    if (Object.keys(input).some(k => !["id", "action", "confirm"].includes(k)) || !Number.isSafeInteger(input.id)
      || action !== "prepare" && action !== "undo" || confirm !== undefined && (action !== "undo" || typeof confirm !== "string" || !/^[a-f0-9]{64}$/.test(confirm)))
      throw new PreEffectToolRefusal("hub_task_merge needs a task id and action prepare or undo. Only undo takes its preview confirmation");
    const task = this.need(input.id, false, true), peer = task.owner, port = this.d.taskWorktree;
    const check = this.requestCheck(by, fence), revision = task.history.length;
    const current = () => {
      try {
        check();
        const row = this.d.board.get(task.id);
        return !!peer && (by === peer || by === conductorPeer(this.d.roles)) && !!row && row.owner === peer && row.created === task.created
          && row.history.length === revision && row.state === task.state && ["in_progress", "changes_requested", "in_review", "approved"].includes(row.state)
          && !row.signals.includes("pii") && !this.isPii(row) && !this.d.privateTurn?.(by) && !this.observerExcluded(by)
          && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError && !this.isChecking(row.id)
          && row.sdlc?.merge?.state !== "merged" && !!row.sdlc?.pr && !!port?.applies(peer) && !!port.describe(peer, task.id);
      } catch { return false; }
    };
    if (!port?.merge || !peer || !current()) throw new PreEffectToolRefusal("hub_task_merge requires the owner or conductor and a current public managed task with a PR. Read hub_task_show");
    const result = await port.merge({ peer, task: task.id, action, confirm, current });
    const Refusal = !result.ok && result.preEffect ? PreEffectToolRefusal : Error;
    if (!current()) throw new Refusal("task changed during hub_task_merge. Inspect the managed worktree before retrying");
    if (!result.ok) throw new Refusal(result.reason);
    return JSON.stringify(result);
  }

  /** Commit the managed owner worktree for a check and bind its exact head through the board. */
  async worktreeForCheck(by: PeerId, id: number, current: () => boolean): Promise<Task | undefined> {
    const port = this.d.taskWorktree;
    if (!port || !port.applies(by) || !port.describe(by, id)) return undefined;
    const task = this.need(id, false, true);
    this.mine(task, by, "owner", true);
    if (task.state !== "in_progress" || this.isPii(task) || !current()) throw new PreEffectToolRefusal("check unavailable");
    const result = await port.commitAndPush({ peer: by, task: id, title: task.title, current, forCheck: true });
    // A commit or push can have landed even when the request loses authority during an await.
    if (!result.ok) {
      const reason = `managed worktree check: ${result.reason.replaceAll("hub_task_done", "hub_check_start")}`;
      if (result.uncertain) throw new PostEffectFailure("check-commit-failed");
      throw new PreEffectToolRefusal(reason);
    }
    if (!current()) throw new PostEffectFailure("authority-changed");
    const fresh = this.d.board.get(id);
    if (!fresh || fresh.history.length !== task.history.length) throw new PostEffectFailure("authority-changed");
    if (fresh.refs.commit === result.commit && fresh.refs.branch === result.branch) return fresh;
    return this.d.board.update(id, HUB, "check worktree committed", { refs: { commit: result.commit, branch: result.branch } }, undefined, {}, fresh.history.length);
  }

  /** Decline or cancel: clear the hub-made worktree and its empty branch. Uncommitted work is kept and reported, never force-removed. */
  private releaseHubWorktree(task: Task, peer: PeerId | null | undefined): void {
    const port = this.d.taskWorktree;
    if (!port || !peer || peer === USER || peer === HUB || !port.applies(peer)) return;
    this.releaseNotice(`task #${task.id}: the hub-made worktree could not be cleared`, () => {
      const removal = port.remove({ peer, task: task.id });
      if (removal.kept) this.d.notify(`task #${task.id}: ${removal.kept}`);
    });
  }

  /** Record the owner and facts for this task before any reroute or untouched return (#2308). */
  async decline(by: PeerId, id: unknown, reason?: string, capacity?: unknown, requestedClass?: unknown, waitsForValue?: unknown): Promise<Task> {
    const task = this.need(id, true, true);
    this.mine(task, by, "owner", true);
    if (capacity !== undefined && typeof capacity !== "boolean") throw new PreEffectToolRefusal("capacity must be a boolean. Correct the request and retry hub_task_decline");
    if (requestedClass !== undefined && !isDeclineClass(requestedClass)) throw new PreEffectToolRefusal("class must be capacity, capability, order or stale. Correct the request and retry hub_task_decline");
    const declineClass = requestedClass ?? (capacity === true ? "capacity" : undefined);
    if (capacity === true && declineClass !== "capacity") throw new PreEffectToolRefusal("capacity:true conflicts with the decline class. Correct the request and retry hub_task_decline");
    if (waitsForValue !== undefined && (!Array.isArray(waitsForValue) || waitsForValue.length > 64 || waitsForValue.some(value => !Number.isSafeInteger(value) || (value as number) < 1 || value === task.id))) throw new PreEffectToolRefusal("waits_for must contain up to 64 other task ids. Correct the request and retry hub_task_decline");
    if (declineClass === "order" && (!Array.isArray(waitsForValue) || waitsForValue.length === 0)) throw new PreEffectToolRefusal("order declines require waits_for task ids. Correct the request and retry hub_task_decline");
    if (declineClass !== "order" && waitsForValue !== undefined) throw new PreEffectToolRefusal("waits_for is only valid for order declines. Correct the request and retry hub_task_decline");
    const waitsFor = Array.isArray(waitsForValue) ? [...new Set(waitsForValue as number[])].sort((a, b) => a - b) : undefined;
    // The owner it is declined for goes on the entry, also when the console declines for it: `excluded()` keeps it out (#207).
    const capacityBefore = this.capacityBefore(task);
    if (activeReviewStop(task)) throw new PreEffectToolRefusal(`Review rounds are held for a person. Read ahub task show ${task.id} before declining. ${roundsAction(task, true, this.localRoot(by), this.reviewDecisionAvailable(task))}`);
    const priorMove = task.history.findLastIndex(h => h.event === "escalated" || h.event === "assigned" || h.event === "unassigned"
      || h.event === "reassigned" && h.reason !== "declined");
    const escalation = task.history[priorMove];
    const priorOwner = escalation?.event === "escalated"
      ? escalation.from ?? task.history.slice(0, priorMove).findLast(h => h.owner !== undefined)?.owner : undefined;
    if (priorOwner && this.checkoutBlocked(task))
      throw new PreEffectToolRefusal("Cannot decline an escalated task while checkout ownership is unresolved. Keep the checkout intact. Read hub_task_show for the assignment history and ask the person to review the handoff.");
    const planned = this.plannerPullRecord(task)?.pull === true;
    const record = this.plannerPullRecord(task);
    const decliner = task.owner ?? by;
    const decline = declineClass && { class: declineClass, incarnation: declineIncarnation(task), plan: declinePlanIdentity(task), ...(declineClass === "order" ? { order: declineOrderIdentity(task) } : {}), accepted: declineClass === "capacity" ? this.d.board.list().filter(row => row.id !== task.id && countsAsAccepted(row, decliner)).map(declineIncarnation).sort() : [], ...(waitsFor ? { waitsFor } : {}) };
    // #1626 A3: a capacity decline of a pulled card keeps the planner's reservation and returns the card to backlog; any other decline clears it as before.
    const keep = planned && declineClass === "capacity" && !!task.owner && ["proposed", "in_progress"].includes(task.state) && !taskHasWorkEvidence(task);
    if (declineClass === "capacity" && task.owner && this.d.bus.stateOf(task.owner) !== "idle") this.capacityBackoff.add(task.owner);
    const back = this.d.board.update(task.id, by, "declined", { ...(["in_progress", "changes_requested"].includes(task.state) ? { state: "proposed" as const } : {}), ...(planned && !keep ? { reserved: null } : {}) }, reason, { ...(task.owner ? { from: task.owner } : {}), ...(declineClass === "capacity" ? { capacity: true as const } : {}), decline });
    if (planned) this.offered.delete(task.id);
    if (priorOwner) {
      const candidates = expandClassPeers(classPolicy(this.d.routing(), back.class)?.peers ?? [], this.states(), this.weights(back.class, back));
      const skipped = back.history.slice(priorMove).flatMap(h => h.event === "declined" ? [h.from ?? h.by] : []);
      const choices = this.escalationChoices(back, candidates, skipped);
      try {
        if (choices.eligible.length) {
          // An explicit candidate list supersedes a reservation. Prefer the reserved peer only if independently eligible.
          const eligible = back.reserved && choices.eligible.includes(back.reserved) ? [back.reserved] : choices.eligible;
          const next = await this.assignOwner(back, HUB, { event: "reassigned", reason: "declined", candidates: eligible,
            exclude: skipped, expectedFlowRevision: back.history.length });
          if (next.owner !== back.owner || !this.sameEscalation(back, next)) return next;
        }
        const held = this.holdEscalation(back, choices, "declined", this.checkoutBlocked(back) ? undefined : priorOwner);
        this.withdrawRoleRequest(task, held, "owner");
        return held;
      } finally { this.writePlannerNotices(this.d.board.get(task.id) ?? back, capacityBefore); }
    }
    if (keep) {
      this.d.notify(`task ${this.publicTitle(back)} declined (capacity only) by ${by}${reason && !this.isPii(back) ? `: ${reason}` : ""}; back in backlog with its reservation`);
      this.releaseHubWorktree(task, task.owner ?? by);
      try {
        const returned = this.d.board.update(back.id, HUB, "backlog returned untouched", { state: "backlog", owner: null, reviewer: null, reserved: record?.previous.reserved ?? back.reserved ?? null }, "capacity decline: back in backlog with its reservation", {}, back.history.length);
        this.cohorts.leave(task.id);
        this.withdrawRoleRequest(task, returned, "owner");
        this.incomingBacklog.add(task.id);
        return returned;
      } finally {
        this.writePlannerNotices(this.d.board.get(task.id) ?? back, capacityBefore);
      }
    }
    this.d.notify(`task ${this.publicTitle(back)} declined${declineClass === "capacity" ? " (capacity only)" : declineClass ? ` (${declineClass})` : ""} by ${by}${reason && !this.isPii(back) ? `: ${reason}` : ""}`);
    this.releaseHubWorktree(task, task.owner ?? by);
    // Exclude the decliner on this move even if an order condition has already cleared.
    try {
      return await this.assignOwner(back, HUB, { event: "reassigned", reason: "declined", clearOnFail: true, ...(task.owner ? { exclude: [task.owner] } : {}), ...(planned ? { planner: true } : {}) });
    } finally {
      this.writePlannerNotices(this.d.board.get(task.id) ?? back, capacityBefore);
    }
  }

  /**
   * #509a: the task's deliverables as they are now against what was delivered and what was approved. `changedSinceReview` is true only for a file
   * measured to differ from the bytes a reviewer approved (or, before approval, from the bytes delivered); a file the hub cannot read is
   * `unknown`, never `unchanged`. Ids, hashes and sizes only for a private record. Undefined when the task delivered nothing.
   */
  async deliverableStatus(task: Task): Promise<{ state: "none" | "delivered" | "approved"; changedSinceReview: boolean; files: DeliverableStatus[] } | undefined> {
    const delivered = latestDeliverables(task.history);
    if (!delivered) return undefined;
    const approved = task.state === "approved" ? approvedDeliverables(task.history) : undefined;
    const basis = approved ?? delivered;
    const checks = await this.checkRecords(basis, task);
    const shown = publicDeliverables(basis, this.nameable)!;
    const files = checks.map((check, i): DeliverableStatus => {
      const { sha256, id, format, version, path, private: hidden } = shown[i]!;
      return { id, sha256, state: check.state, ...(path ? { path } : {}), format, ...(version ? { version } : {}), ...(hidden ? { private: true as const } : {}) };
    });
    const changedSinceReview = files.some(file => file.state === "changed");
    this.deliverableSeen.set(task.id, { key: Tasks.deliverableKey(basis), at: Date.now(), result: deliverableResult(files.map(file => file.state)) });
    return { state: approved ? "approved" : "delivered", changedSinceReview, files };
  }

  /** The last live check per task (#317): what the dashboard may say about "changed since review" without hashing on its 1 s poll. Keyed by the records it measured. */
  private deliverableSeen = new Map<number, { key: string; at: number; result: DeliverableResult }>();
  private static deliverableKey = (records: readonly DeliverableRecord[]) => records.map(record => `${record.id}:${record.sha256}`).join(",");

  /**
   * #317: the deliverables of the board's tasks, newest task first, for `ahub deliverables`. `approved` is what a reviewer's approval bound (else what was delivered).
   * Without `check` this reads the board only: no file is opened, so no row claims `changedSinceReview`. With `check` every file is measured now (one task at a time).
   * Every path goes through `publicDeliverables`, so a PII task or a path under `pii.paths` shows id, hash and size only.
   */
  async deliverableList(opts: { task?: number; approvedOnly?: boolean; check?: boolean; visible?: (task: Task) => boolean } = {}): Promise<DeliverableRow[]> {
    const rows: DeliverableRow[] = [];
    // #933: `visible` drops a task before anything is read or measured (an agent's list holds only what hub_task_show shows it).
    const tasks = (opts.task !== undefined ? [this.d.board.get(opts.task)].filter((task): task is Task => !!task) : this.d.board.list()).filter(task => !opts.visible || opts.visible(task)).sort((a, b) => b.id - a.id);
    for (const task of tasks) {
      const delivered = latestDeliverables(task.history);
      if (!delivered) continue;
      const approved = task.state === "approved" ? approvedDeliverables(task.history) : undefined;
      if (opts.approvedOnly && !approved) continue;
      const basis = approved ?? delivered, shown = publicDeliverables(basis, this.nameable)!;
      const row: DeliverableRow = { task: task.id, title: this.publicTitle(task), taskState: task.state, state: approved ? "approved" : "delivered", checked: false,
        files: shown.map(({ id, path, format, version, sha256, bytes, private: hidden }) => ({ id, ...(path ? { path } : {}), format, ...(version ? { version } : {}), sha256, bytes, ...(hidden ? { private: true as const } : {}) })) };
      if (opts.check) {
        const status = await this.deliverableStatus(task);
        if (status) { row.checked = true; row.changedSinceReview = status.changedSinceReview; row.result = deliverableResult(status.files.map(file => file.state)); row.files = row.files.map((file, i) => ({ ...file, state: status.files[i]!.state })); }
      }
      rows.push(row);
    }
    return rows;
  }

  /** What the dashboard card shows: the board's records, plus the last live check when it measured exactly these records. Opens no file. */
  deliverableBadge(task: Task): { state: "delivered" | "approved"; files: DeliverableRow["files"]; checked?: { at: number; result: DeliverableResult } } | undefined {
    const delivered = latestDeliverables(task.history);
    if (!delivered) return undefined;
    const approved = task.state === "approved" ? approvedDeliverables(task.history) : undefined;
    const basis = approved ?? delivered, seen = this.deliverableSeen.get(task.id);
    return { state: approved ? "approved" : "delivered",
      files: publicDeliverables(basis, this.nameable)!.map(({ id, path, format, version, sha256, bytes, private: hidden }) => ({ id, ...(path ? { path } : {}), format, ...(version ? { version } : {}), sha256, bytes, ...(hidden ? { private: true as const } : {}) })),
      ...(seen && seen.key === Tasks.deliverableKey(basis) ? { checked: { at: seen.at, result: seen.result } } : {}) };
  }

  /** Check records against the owner's root; with that root unproven every file is `unknown` (never `unchanged`, never an exception). */
  private async checkRecords(records: DeliverableRecord[], task: Task) {
    try { return await checkDeliverables(records, this.deliverablePorts(task)); }
    catch (error) { return records.map(record => ({ record, state: "unknown" as const, why: error instanceof Error ? error.message : "unreadable" })); }
  }

  /** What the deliverable reader needs from the host: the project root, the secrets denylist, and which files make a record private (#509a). */
  private deliverablePorts(task: Task, policy: { failClosedOnDiscoveryLimit?: boolean } = {}): DeliverablePorts {
    const taskPrivate = this.isPii(task);
    // The owner's own root: a declared worktree instance writes under its worktree, so its deliverables are hashed there, never in the canonical
    // checkout (which holds a different file or none). With the root unproven there is nothing safe to hash: refuse rather than guess.
    const root = !this.d.executionRoot || !task.owner || task.owner === USER ? this.d.cwd : this.d.executionRoot(task.owner);
    if (root === undefined) throw new DeliverableRefusal(`deliverables: ${task.owner}'s execution root is not verified right now, so its files cannot be hashed`);
    return { cwd: root, deny: this.d.deny ?? [], private: path => taskPrivate || matchesPolicy(root, path, this.d.piiPaths ?? [], true, policy) };
  }

  /** Path privacy exists even when measurement cannot open the output. Use the #509 policies on both names. */
  private experimentOutputPrivate(task: Task, path: string): boolean {
    try {
      const ports = this.deliverablePorts(task, { failClosedOnDiscoveryLimit: true }), root = realPath(ports.cwd), deny = [...ports.deny];
      const typed = relative(root, resolve(root, path)), actual = relative(root, policyRealPath(resolve(root, path)));
      return !insideRoot(typed) || !insideRoot(actual) || ports.private(path)
        || [typed, actual].some(name => isHubWritePath(name) || isDenied(name, deny) || isDenied(foldSegment(name), deny.map(foldSegment)));
    } catch { return true; }
  }

  /**
   * #509a: parse and vet a call's deliverable claims before any effect. A claimed hash is a refusal (the hub hashes the files itself), and so is a
   * path outside the project, on the denylist, inside the hub's own state, not a regular file, missing or too large. Nothing is hashed or stored here.
   */
  private deliverableClaims(input: unknown, task: Task, preEffect = true) {
    try {
      const claims = parseDeliverableClaims(input);
      vetDeliverables(claims, this.deliverablePorts(task));
      return claims;
    } catch (error) { throw new (preEffect ? PreEffectToolRefusal : Error)(error instanceof Error ? error.message : "invalid deliverables"); }
  }

  /** Hash vetted claims now. A refusal during the read (the file changed while it was read) is still before any write. */
  private async hashClaims(claims: ReturnType<Tasks["deliverableClaims"]>, task: Task, preEffect = true): Promise<DeliverableRecord[]> {
    try { return await hashDeliverables(claims, this.deliverablePorts(task)); }
    catch (error) { throw new (preEffect ? PreEffectToolRefusal : Error)(error instanceof DeliverableRefusal || error instanceof Error ? error.message : "deliverables could not be hashed"); }
  }

  /** Tasks whose check is queued or running, and the owner it was started for. */
  private readonly checking = new Map<number, PeerId | null>();
  private checkQueue: Promise<void> = Promise.resolve();
  private pendingChecks = 0;
  /** Checks queued or running, until their result is on the board: a recovery commit waits for them. */
  checksPending = () => this.pendingChecks;

  /** #1054: completion checks queued or running for work this peer owns, so a run is not settled while its own check is still going. */
  checksOwnedBy = (peer: PeerId): number => { let n = 0; for (const owner of this.checking.values()) if (owner === peer) n++; return n; };

  /** Whether a completion check is still running for this task. */
  isChecking = (id: number) => this.checking.has(id);

  /** Invalidate stale artifact evidence without changing spec acceptance or open findings. */
  private completionDraft(task: Task, refresh?: Pick<CompletionRefresh, "commit">): Task {
    if (!refresh || !task.sdlc) return task;
    const sdlc = { ...task.sdlc };
    if (sdlc.head !== refresh.commit) { delete sdlc.head; delete sdlc.observed; }
    if (sdlc.reviewedHead !== refresh.commit) delete sdlc.reviewedHead;
    if (sdlc.localHead !== refresh.commit) { delete sdlc.localHead; delete sdlc.localResult; }
    delete sdlc.merge;
    delete sdlc.mergeReadback;
    return { ...task, sdlc };
  }

  private completionCurrent(id: unknown, by: PeerId, preEffect: boolean, refresh?: CompletionRefresh, managed = false): Task {
    const task = this.need(id, false, preEffect);
    this.mine(task, by, "owner", preEffect);
    if (refresh && (task.state !== refresh.state || task.history.length !== refresh.revision))
      throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)(`task #${task.id}: review changed during re-file; retry on current work`);
    if (task.state === "in_review" && !refresh || isClosedTaskState(task.state) && !(task.state === "approved" && refresh)) throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)(`task #${task.id} is already ${task.state}`);
    if (task.sdlc?.merge?.state === "merged") throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)(`task #${task.id}: PR is merged`);
    this.ready(task, preEffect || (managed ? "completion" : false));
    if (task.state === "proposed" || task.state === "changes_requested") this.acceptanceCapacity(task);
    if (this.checking.has(task.id)) {
      // The result goes only to the owner the check was started for: anyone who took the task since hears nothing.
      throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)(this.checking.get(task.id) === task.owner ? `task #${task.id}: its check is still running; its result comes as a task message` : `task #${task.id}: a check from before it changed hands is still running; call hub_task_done again in a few minutes`);
    }
    return this.completionDraft(task, refresh);
  }

  /** An approval may reopen only while its linked PR is known not to be merged, even with lifecycle gates off. */
  private async unmergedForReopen(task: Task, valid: () => Task): Promise<void> {
    valid();
    if (task.sdlc?.merge?.state === "merged") throw new PreEffectToolRefusal(`task #${task.id}: PR is merged`);
    const { repo, pr } = task.sdlc ?? {};
    if (!repo || !pr) return;
    if (this.isPii(task)) throw new PreEffectToolRefusal(`task #${task.id}: PR merge state unavailable for private work`);
    const original = this.need(task.id, false, true);
    const identity = JSON.stringify([original.sdlc, original.refs, original.history.length]);
    let state: unknown;
    try {
      const reply = await (this.d.sdlc?.gh ?? sdlcGh)(["pr", "view", String(pr), "--repo", repo, "--json", "state"]);
      if (reply.code === 0) state = JSON.parse(reply.stdout).state;
    } catch { /* unknown merge state refuses before effects */ }
    valid();
    const current = this.need(task.id, false, true);
    if (JSON.stringify([current.sdlc, current.refs, current.history.length]) !== identity) throw new PreEffectToolRefusal(`task #${task.id}: task changed during merge-state read`);
    if (state === "MERGED") throw new PreEffectToolRefusal(`task #${task.id}: PR is merged`);
    if (state !== "OPEN" && state !== "CLOSED") throw new PreEffectToolRefusal(`task #${task.id}: PR merge state unavailable; cannot reopen approval`);
  }

  async done(by: PeerId, id: unknown, summary?: string, refs?: TaskRefs, deliverables?: unknown, specAck?: unknown, resolved?: unknown): Promise<Task> {
    try { return await this.doneWithHandoff(by, id, summary, refs, deliverables, specAck, resolved); }
    catch (error) {
      const handoff = (refs as ManagedHandoffRefs<typeof MANAGED_HANDOFF> | undefined)?.[MANAGED_HANDOFF];
      if (!handoff) throw error;
      // #2295: this is the only release point for managed completion detail. No unverified guard
      // message, including one raised by a future guard, may leave it for the local model or Pi.
      if (!(error instanceof PreEffectToolRefusal || error instanceof HubGuardRefusal)) {
        if (error instanceof PostEffectFailure) throw new PostEffectFailure(error.cause);
        throw new Error("managed completion outcome is uncertain. Check hub_task_show before re-filing");
      }
      let visible: Task | undefined;
      try {
        const row = this.d.board.get(handoff.task);
        if (row && row.owner === by && handoff.owner === by && (id === row.id || typeof id === "string" && /^\s*\d+\s*$/.test(id) && row.id === Number(id))
          && !this.isPii(row) && !this.d.privateTurn?.(by)) visible = row;
      } catch { /* No current proof of public ownership. */ }
      // A bare, fixed error stays withheld in Pi. Neither sink can retrieve a discarded detail.
      if (!visible) throw new Error(POST_EFFECT_CAUSE_TEXT["completion-refused"]);
      if (visible.sdlc?.pr && visible.sdlc.localHead === handoff.commit) {
        throw PostEffectFailure.completionRefused(error instanceof HubGuardRefusal
          ? new HubGuardRefusal(`PR #${visible.sdlc.pr} at ${handoff.commit}. Read hub_task_pr for the recorded head. ${error.message}`)
          : new PreEffectToolRefusal(`PR #${visible.sdlc.pr} at ${handoff.commit}. Read hub_task_pr for the recorded head. ${error.message}`), true);
      }
      throw PostEffectFailure.completionRefused(error, true);
    }
  }

  private async doneWithHandoff(by: PeerId, id: unknown, summary?: string, refs?: TaskRefs, deliverables?: unknown, specAck?: unknown, resolved?: unknown): Promise<Task> {
    const observerExcluded = this.observerExcluded(by);
    const requestCheck = this.requestCheck(by);
    const initial = this.need(id, false, true);
    this.mine(initial, by, "owner", true);
    this.offeredReviewCheck(initial, initial.owner ?? by);
    const reviewObserverTurn = observerExcluded || this.reviewObserverTurn(by, initial.id);
    const resolvedReviewComments = this.reviewCommentResolve(by, initial, resolved);
    let refresh: CompletionRefresh | undefined;
    if (initial.state === "in_review" || initial.state === "approved") {
      const commit = cleanRefs(refs).commit;
      const recorded = this.ownerReviewHead(initial) ?? this.findingHead(initial);
      const currentReviewHead = this.ownerReviewHead(initial) ?? this.reviewHead(initial);
      if (!commit || !/^[a-f0-9]{40}$/.test(commit) || commit === currentReviewHead) {
        throw new PreEffectToolRefusal(`task #${initial.id} is already ${initial.state}${recorded ? ` with recorded review head ${recorded}` : ""}; re-file requires a different full head SHA. Owner must re-file hub_task_done with refs.commit set to the new full SHA`);
      }
      refresh = { revision: initial.history.length, commit, state: initial.state };
    }
    const submittedCommit = cleanRefs(refs).commit;
    if (submittedCommit && this.hasReviewHistory(initial) && !/^[a-f0-9]{40}$/.test(submittedCommit)) {
      const recorded = this.ownerReviewHead(initial);
      throw new PreEffectToolRefusal(`task #${initial.id}: re-file after review needs refs.commit to be a full lowercase SHA${recorded ? ` (recorded review head ${recorded})` : ""}; owner must re-file hub_task_done with the new full SHA in refs.commit`);
    }
    const refileHead: RefileHeadGuard | undefined = !submittedCommit && initial.sdlc?.repo && initial.sdlc.pr && this.hasReviewHistory(initial) && !this.isPii(initial)
      ? { recorded: this.ownerReviewHead(initial) } : undefined;
    const draft = refresh ?? (submittedCommit && /^[a-f0-9]{40}$/.test(submittedCommit) ? { commit: submittedCommit } : undefined);
    let specCarry: object | undefined;
    const write = (...args: Parameters<Board["update"]>) => { const result = this.commitSpecCarry(by, specCarry, ...args); specCarry = undefined; return result; };
    const valid = () => { requestCheck(); const current = this.stagedSpec(by, this.completionDraft(this.completionCurrent(id, by, true, refresh), draft), specCarry);this.offeredReviewCheck(current, current.owner ?? by); if (resolvedReviewComments !== undefined) this.reviewCommentResolve(by, current, resolvedReviewComments); return current; };
    if (initial.state === "approved") { await this.unmergedForReopen(initial, valid); valid(); }
    // #509a: a bad claim (a claimed hash, an outside or denied path, a missing file) is refused before any effect, with nothing recorded.
    const claims = deliverables === undefined ? undefined : this.deliverableClaims(deliverables, valid());
    // The PII screen reads the summary of a done that passes these checks (issue #198); they run again after it.
    const withheld = observerExcluded || await this.withholds("summary", summary, valid());
    let task = valid();
    // The hub hashes the files itself, once, here: what the owner delivered is what this read, whatever the file becomes afterwards.
    const records = claims ? await this.hashClaims(claims, task, true) : undefined;
    task = valid();
    // #481 S1: done without a separate accept starts build work too: the same live spec check as accept, before any write.
    if (task.state === "proposed" || task.state === "changes_requested") {
      const admission = await this.specGate(by, task.id, { ...task.refs, ...cleanRefs(refs) });
      specCarry = admission?.carry;
      await this.planEntryGate(by, admission?.carry ? admission.task : task, specCarry);
      task = valid();
    }
    // #694: stage the identities the hub can verify; the gates read them, and only the admitted done persists them.
    const handoff = (refs as ManagedHandoffRefs<typeof MANAGED_HANDOFF> | undefined)?.[MANAGED_HANDOFF];
    const link: IdentityLink | undefined = handoff?.repo && handoff.pr ? { repo: handoff.repo, pr: handoff.pr, basis: { commit: handoff.commit, branch: handoff.branch }, managedRevision: handoff.revision } : !handoff && this.d.sdlc && this.d.sdlc.config().mode !== "off" ? await this.identityLink(task, refs) : undefined;
    let managedRevision = handoff?.revision;
    const stageHandoff = (row: Task) => {
      let staged = row;
      if (handoff) {
        if (handoff.task !== staged.id || handoff.owner !== by || managedRevision !== staged.history.length || handoff.commit !== cleanRefs(refs).commit || handoff.branch !== cleanRefs(refs).branch || this.isPii(staged) || this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("managed handoff changed; inspect the task and GitHub before retrying");
        if (handoff.repo && handoff.pr && !staged.sdlc?.pr) {
          const receipt = linkedReceipt(staged.sdlc, { repo: handoff.repo, pr: handoff.pr }, this.d.sdlc?.config() ?? sdlcConfig(undefined));
          if (!receipt) throw new PreEffectToolRefusal("managed PR repository no longer matches the task; inspect GitHub before retrying");
          staged = { ...staged, sdlc: receipt };
        }
      }
      return staged;
    };
    const ownWrite = (...args: Parameters<Board["update"]>) => {
      current();
      const row = write(...args);
      if (handoff) { managedRevision = row.history.length; if (link) link.managedRevision = managedRevision; }
      return row;
    };
    const current = () => stageHandoff(this.stagedSpec(by, this.withLink(valid(), link, refs), specCarry));
    task = current();
    const recordedReceipt = handoff ? this.d.board.get(task.id)?.sdlc : undefined;
    if (handoff?.repo && handoff.pr && task.sdlc &&
      (recordedReceipt?.pr !== handoff.pr || recordedReceipt?.localHead !== handoff.commit)) {
      const receipt = sdlcReceipt({ localHead: handoff.commit, localResult: "unknown" }, task.sdlc, this.d.sdlc?.config() ?? sdlcConfig(undefined));
      const recorded = this.d.board.update(task.id, HUB, "lifecycle", { sdlc: receipt });
      managedRevision = recorded.history.length;
      if (link) link.managedRevision = managedRevision;
      if (refresh) refresh.revision = managedRevision;
      this.watchCi(recorded);
      task = current();
    }
    let reviewEvidence: PrEvidence | undefined;
    if (this.d.sdlc && this.d.sdlc.config().mode !== "off") { reviewEvidence = await this.lifecycleGate(task, "review", undefined, undefined, refileHead); task = current(); }
    const reviewAdmission = task.reviewer || this.d.prepareReviewBrief ? await this.reviewRequestAdmission(task, refs, true, by, reviewEvidence, undefined, staged => stageHandoff(this.stagedSpec(by, this.withLink(this.completionDraft(staged, draft), link, refs), specCarry)), !task.reviewer, refileHead, "done") : undefined;
    task = current();
    if (refileHead && (this.d.sdlc?.config().mode ?? "off") === "off") {
      const currentHead = await this.currentPrHeadForReview(task, current);
      task = current();
      if (!refileHead.recorded || !currentHead) throw this.reviewHeadMoveRefusal(task.id, refileHead.recorded);
      if (currentHead !== refileHead.recorded) throw this.reviewHeadMoveRefusal(task.id, refileHead.recorded, currentHead);
    }
    const currentSpecTask = () => { const fresh = current(); return { ...fresh, refs: { ...fresh.refs, ...cleanRefs(refs) } }; };
    const specInspection = await this.specs.inspectTaskSpecs(currentSpecTask(), by, specAck, currentSpecTask);
    task = current(); // the host head and task authority are revalidated after spec inspection
    this.assertSpecInspection(specInspection, { ...task, refs: { ...task.refs, ...cleanRefs(refs) } }, by);
    // A member of a silent cohort (issue #107): its done is an intent, and the last of them integrates first.
    const cohort = this.cohorts.of(task.id);
    const silentMember = !!cohort?.silent && this.turnFree() && !!task.owner && !this.isPii(task);
    if (silentMember && by === USER) {
      // The console finishing a member: its done still counts as an intent, so the last member integrates; what the
      // silence held goes to the console.
      this.cohorts.intent(cohort!, task, ownerGen(task));
      const evidence = this.heldEvidence(cohort!, task);
      if (evidence) this.d.notify(`task ${this.publicTitle(task)} done by the console; overlapping work finished meanwhile:\n${evidence}`);
    } else if (silentMember) {
      const gen = ownerGen(task);
      // A retry right after the request: the same request again, nothing acknowledged or counted.
      if (this.cohorts.isRetry(cohort!, task, gen)) return this.d.board.get(task.id)!;
      const ig = cohort!.integration;
      if (ig?.task === task.id && ig.offer) this.d.ackFacts?.(task.owner!, ig.offer); // this call is the proof the request arrived
      const r = this.cohorts.completion(cohort!, task, { gen, tree: this.tree(cohort!), factsCurrent: this.d.factsCurrent?.(task.owner!) ?? true, handed: handedAt(task) });
      if (r.action === "request") return write(task.id, HUB, "integration requested", {}, this.integrationRequest(task, r));
      if (r.action === "unresolved") {
        this.d.notify(`task ${this.publicTitle(task)}: turn-free integration unresolved after ${MAX_REQUESTS} requests (${r.why}); its done is recorded, check the overlapping work by hand`);
        task = this.withLink(ownWrite(task.id, HUB, "integration unresolved", {}, r.why), link, refs);
      } else if (r.integrated) task = this.withLink(ownWrite(task.id, HUB, "integrated", {}, `cohort #${cohort!.id}, revision ${cohort!.revision}`), link, refs);
    } else if (cohort?.held.size && !this.isPii(task)) {
      // No integration step for this member (silence lifted, a PII task open): the notices the silence held stand in
      // for it (issue #107, AC4).
      const evidence = this.heldEvidence(cohort, task);
      if (evidence && by === USER) this.d.notify(`task ${this.publicTitle(task)} done by the console; overlapping work finished meanwhile:\n${evidence}`);
      else if (evidence) this.doneNotes.set(task.id, `Overlapping work finished while you worked (no turn-free integration step ran):\n${evidence}`);
    }
    if (task.state === "proposed" || task.state === "changes_requested") task = this.withLink(ownWrite(task.id, by, "accepted", { state: "in_progress" }, WITH_DONE), link, refs); // done without a separate accept
    const command = this.d.runCheck ? this.d.check?.(task.class, task) : undefined;
    if (!command) return this.complete(task, by, summary, refs, "", withheld, "review", reviewAdmission, link, records, requestCheck, refresh, specInspection, false, resolvedReviewComments, reviewObserverTurn);
    // The tool call returns now; a check can outlast an agent's tool timeout. The result decides what comes next.
    if (refresh?.state === "approved") { await this.unmergedForReopen(task, valid); task = current(); }
    this.checking.set(task.id, task.owner);
    const checkedRefs = cleanRefs(refs);
    if (specInspection.report?.head && !checkedRefs.commit) checkedRefs.commit = specInspection.report.head;
    if (specInspection.report && specInspection.repo && !checkedRefs.repo) checkedRefs.repo = specInspection.repo;
    const storedRefs = { ...task.refs, ...checkedRefs };
    this.warmRepository({ ...task, refs: { ...task.refs, ...checkedRefs } });
    this.assertSpecInspection(specInspection, { ...task, refs: storedRefs }, by);
    const pending = write(task.id, by, "done (checking)", { ...(refresh ? { state: "in_progress" as const } : {}), ...(refresh?.state === "approved" && !task.reviewer ? { reviewer: USER } : {}), codeSymbols: this.observedCodeSymbols({ ...task, refs: storedRefs }, true), refs: checkedRefs, ...(task.sdlc ? { sdlc: task.sdlc } : {}) }, summary, { withheld: withheld || undefined, ...(records ? { deliverables: records } : {}), ...(specInspection.report ? { specReport: specInspection.report, specRefBinding: this.specRefBinding({ refs: storedRefs }) } : {}) }, task.history.length, HOST_CODE_SYMBOLS);
    if (refresh) this.heldReviews.delete(pending.id);
    this.watchCi(pending);
    this.releaseNotice(`task ${this.publicTitle(pending)} done by ${by}; its check is queued or running: ${command}`);
    const seen = { events: pending.history.length, owner: pending.owner };
    this.pendingChecks++;
    this.checkQueue = this.checkQueue
      .then(() => this.finishChecked(pending.id, by, summary, command, seen, withheld, specInspection, resolvedReviewComments, reviewObserverTurn, observerExcluded, submittedCommit))
      .catch((e: Error) => {
        this.releaseNotice(`task #${pending.id}: its check result could not be recorded: ${e.message}`);
        this.releaseNotice(`task #${pending.id}: its owner retry notice could not be published`, () => {
          const current = this.d.board.get(pending.id);
          if (current?.state === "in_progress" && current.owner === seen.owner) this.tell(current, `Task #${current.id}: its check completion was refused. Call hub_task_done again when it is ready.`, this.isPii(current));
        });
      })
      .finally(() => this.pendingChecks--);
    return pending;
  }

  /**
   * After a restart (issue #107) the cohorts, intents and turn ends are gone, so an integration that was asked for and
   * not confirmed can never be: it is recorded as unresolved, and the owner's next done is recorded as usual.
   */
  recoverIntegrations(): void {
    const marks = new Set(["integration requested", "integrated", "integration unresolved", "done", "done (checking)", "reopened", "accepted", "assigned", "reassigned", "escalated"]);
    for (const t of this.d.board.list()) {
      if (!OPEN.includes(t.state) || [...t.history].reverse().find((h) => marks.has(h.event))?.event !== "integration requested") continue;
      this.d.board.update(t.id, HUB, "integration unresolved", {}, "the hub restarted before the integration was confirmed");
      this.d.notify(`task ${this.publicTitle(t)}: turn-free integration unresolved (the hub restarted); check the overlapping work by hand`);
    }
  }

  /**
   * After a restart in a turn-free project (issue #107) the cohorts are gone, and with them what their silence held. When
   * `peer` first attaches, each of its open tasks that overlaps another owner's work hears that overlaps are settled by
   * message again, with the completed-change notices of the overlapping tasks finished since it was handed over. A
   * duplicate notice is the price of never losing one.
   */
  replayHeld(peer: PeerId): void {
    requireLocalTaskPeer(peer);
    const finished = this.d.board.list().filter((u) => (u.state === "approved" || u.state === "in_review") && u.owner && !this.isPii(u));
    for (const t of this.d.board.list()) {
      if (!OPEN.includes(t.state) || t.owner !== peer || this.isPii(t)) continue;
      const open = this.overlapHits(t).filter((h) => h.task.owner !== USER && h.task.owner !== HUB);
      const mine = this.places(t);
      const done = finished.flatMap((u) => {
        const at = [...u.history].reverse().find((h) => h.event === "done");
        if (u.owner === t.owner || !at || at.at < handedAt(t)) return [];
        const theirs = this.places(u);
        if (mine.repositoryKey !== theirs.repositoryKey) return [];
        const paths = t.profile && u.profile && (t.plan?.sections?.length && u.plan?.sections?.length) ? [] : mine.paths.filter((p) => theirs.paths.some((q) => samePlace(p, q)));
        const symbols = mine.symbols.filter((x) => theirs.symbols.some((y) => symbolsOverlap(x, y)));
        return paths.length || symbols.length ? [this.completedNotice(u, { task: t, paths, symbols }, at.note, at.withheld)] : [];
      });
      if (!open.length && !done.length) continue;
      const owners = [...new Set(open.map((h) => h.task.owner!))];
      const head = owners.length ? `Task #${t.id}: the hub restarted, so overlaps with ${owners.join(", ")} are settled via hub_send again (any turn-free silence is lifted).` : `Task #${t.id}: the hub restarted; overlapping work finished meanwhile.`;
      this.whileOpen(peer, t.id, [head, ...done].join("\n"));
    }
  }

  /** One hash over the files a cohort's tasks name and its members wrote while at work, as they are now: the integration target (issue #107). */
  private tree(cohort: Cohort): string {
    const paths = [...new Set([...cohort.members.keys()].flatMap((id) => { const t = this.d.board.get(id); return t ? this.places(t).paths : []; }))];
    // Each member's writes count from when its owner was handed the task until it settled: settling keeps its files in
    // the target, and its later writes are its next task's.
    const windows = [...cohort.members.values()].map((m) => ({ peer: m.owner, since: m.since, ...(m.settledAt !== undefined ? { until: m.settledAt } : {}) }));
    return this.d.treeHash?.(paths, windows) ?? "";
  }

  /**
   * What the integrating member reads as its done result (issue #107): what the others finished, the facts it has not
   * been shown, and what makes the next done count. Its facts offer is acknowledged by that next done.
   */
  private integrationRequest(task: Task, r: Extract<Completion, { action: "request" }>): string {
    const others = [...r.cohort.members.values()].filter((m) => m.task !== task.id).flatMap((m) => { const t = this.d.board.get(m.task); return t ? [t] : []; });
    const doneAt = (t: Task) => [...t.history].reverse().find((h) => h.event === "done" || h.event === "done (checking)");
    const lines = others.map((t) => {
      const files = this.places(t).paths.filter(this.nameable);
      const signatures = (t.plan?.signatures ?? []).filter(this.nameable);
      const done = doneAt(t);
      const first = done?.withheld ? undefined : (done?.note ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 300);
      return [
        `- ${this.publicTitle(t)} (owner ${t.owner}, ${t.state})`,
        files.length ? `  changed files: ${files.join(", ")}` : "",
        signatures.length ? `  signatures: ${signatures.join("; ")}` : "",
        first && this.nameable(first) ? `  summary: ${first}` : "",
      ].filter(Boolean).join("\n");
    });
    const facts = task.owner ? this.d.integrationFacts?.(task.owner) : undefined;
    if (facts && r.cohort.integration) r.cohort.integration.offer = facts.id;
    const head = r.requests === 1
      ? `Before task #${task.id} is recorded as done: you are the last of turn-free cohort #${r.cohort.id} to finish. Check your work against the others' below, fix what conflicts, then call hub_task_done again.`
      : `Task #${task.id} is not recorded as done yet (integration request ${r.requests} of ${MAX_REQUESTS}): ${r.why}. Check again, then call hub_task_done again.`;
    return [head, "The done counts once the files did not change between two calls and the others have stopped.", ...lines, facts?.text ?? ""].filter(Boolean).join("\n");
  }

  /** Record an already-admitted isolated run without retaining its output. */
  recordCheckResult(receipt: import("./check-runner.ts").RunReceipt): void {
    const task = this.d.board.get(receipt.task);
    if (!task || task.state !== "in_progress" || task.owner !== receipt.owner) return;
    const passed = receipt.exit === 0 && !receipt.timed_out && !receipt.cancelled && !receipt.interrupted;
    this.d.board.update(task.id, HUB, passed ? "check run passed" : "check run failed", {}, undefined,
      { checkKey: receipt.check, requestHead: receipt.sha }, task.history.length);
  }

  /**
   * #901: which check key produced this result, and how many citation keys the example citation check said were unresolved. The key is the hub's own selection (`Deps.checkKey`, the lookup
   * `Deps.check` makes), never read from output; without that dependency it is not recorded. The count is read only from the example check's own last line (`citations: N declared keys, M missing`, scripts/check-citations.ts);
   * a tail without that exact line, or with a number past the bound, records no count: unknown, never zero.
   */
  private checkProvenance(task: Task, tail: string): Pick<HistoryEntry, "checkKey" | "missingKeys"> {
    let key: string | undefined;
    try { key = this.d.checkKey?.(task.class, task); } catch { key = undefined; }
    const lines = tail.split("\n").map(line => line.trim()).filter(Boolean);
    const match = /^citations: (\d{1,6}) declared keys, (\d{1,6}) missing$/.exec(lines.at(-1) ?? "");
    return { ...(key ? { checkKey: key } : {}), ...(match ? { missingKeys: Number(match[2]) } : {}) };
  }

  private async finishChecked(id: number, by: PeerId, summary: string | undefined, command: string, seen: { events: number; owner: PeerId | null }, withheld: boolean, specInspection: PreparedSpecInspection, resolvedReviewComments?: string[], reviewObserverExcluded = false, evidenceObserverExcluded = false, filedCommit?: string): Promise<void> {
    const result = await this.d.runCheck!(command).catch((e: Error) => ({ code: null, timedOut: false, interrupted: false, tail: e.message }));
    const checkOwner = this.checking.get(id);
    this.checking.delete(id);
    if (checkOwner) { try { queueMicrotask(() => { try { this.d.checkEnded?.(checkOwner); } catch { /* advisory */ } }); } catch { /* advisory */ } }
    const task = this.d.board.get(id);
    if (!task) return;
    const outcome = `${command} -> ${result.interrupted ? "interrupted by a hub stop" : result.timedOut ? "timed out" : `exit ${result.code ?? "?"}`}`;
    // Not a verdict on the work, and nobody is listening any more: the owner marks the task done again (spec).
    if (result.interrupted) return void this.d.board.update(id, HUB, "check interrupted", {}, outcome);
    const pii = this.isPii(task);
    // Moved on meanwhile (escalated, reassigned, released, and maybe back again): the result is kept, nothing else changes.
    if (task.state !== "in_progress" || task.history.slice(seen.events).some((h) => !QUIET_EVENTS.has(h.event))) {
      this.d.board.update(id, HUB, "check finished late", {}, outcome);
      if (task.state === "in_progress" && task.owner === seen.owner) this.tell(task, `Task #${id}: the check of your earlier hub_task_done finished after the task changed hands (${outcome}). Call hub_task_done again when it is ready.`, pii);
      return;
    }
    if (result.code === 0 && !result.timedOut) {
      const refileForSpecs = this.refreshAsyncSpecInspection(specInspection, task, by);
      // An integrating member's check counts only for the target it confirmed (issue #107).
      const cohort = this.cohorts.of(id);
      if (cohort?.silent && !this.cohorts.holds(id, ownerGen(task), this.tree(cohort))) {
        this.d.board.update(id, HUB, "check finished late", {}, `${outcome}; the integration target changed while it ran`);
        this.tell(task, `Task #${id}: its check passed, but the overlapping work or the files changed while it ran (turn-free integration). Call hub_task_done again.`, pii);
        return;
      }
      this.d.board.update(id, HUB, "check passed", {}, `${outcome}\n${result.tail}`.trim(), { ...this.checkProvenance(task, result.tail), ...(withheld ? { withheld: true } : {}) });
      if (refileForSpecs) { this.requestSpecRefile(task); return; }
      // The output goes to the reviewer with the done note, not into shared memory: nobody screened it.
      await this.complete(this.d.board.get(id)!, by, `${summary ?? ""}\nCheck: ${outcome}`.trim(), undefined, result.tail, withheld, undefined, undefined, undefined, undefined, undefined, undefined, specInspection, true, resolvedReviewComments, reviewObserverExcluded, filedCommit);
      return;
    }
    this.d.board.update(id, HUB, "check failed", {}, `${outcome}\n${result.tail}`.trim(), { ...this.checkProvenance(task, result.tail), ...(withheld ? { withheld: true } : {}) });
    this.cohorts.withdraw(id); // open again: its done intent no longer counts (issue #107)
    if (task.owner) this.d.board.recordOutcome(task.owner, task.class, false);
    this.contradict(task);
    this.d.notify(`task ${this.publicTitle(task)}: its check failed (${outcome}); it stays with ${task.owner ?? by}`);
    this.tell(task, `Task #${id}: its check failed.\n$ ${outcome}${!evidenceObserverExcluded && result.tail ? `\n${result.tail}` : ""}\nFix it and call hub_task_done again.`, pii, "owner", this.reviewObserverTurn(by, id));
  }

  /** `gated`: the transition `done()` already gated with no await since, so it is not read back twice (#382). `filedCommit`: the commit a checked filing named, which has no `refs` here. */
  private async complete(task: Task, by: PeerId, summary?: string, refs?: TaskRefs, checkOutput = "", withheld = false, gated?: "review", admission?: ReviewReadiness, link?: IdentityLink, records?: DeliverableRecord[], requestCheck: () => void = () => {}, refresh?: CompletionRefresh, specInspection?: PreparedSpecInspection, asyncCheckCompletion = false, resolvedReviewComments?: string[], reviewObserverExcluded = false, filedCommit?: string): Promise<Task> {
    requestCheck();
    if (specInspection && asyncCheckCompletion && this.refreshAsyncSpecInspection(specInspection, task, by)) { this.requestSpecRefile(task); return task; }
    // A check's completion carries the records its `done (checking)` bound: the same bytes the owner delivered, not a later read.
    records ??= latestPendingDeliverables(task);
    const submittedCommit = cleanRefs(refs).commit;
    const managed = !!(refs as ManagedHandoffRefs<typeof MANAGED_HANDOFF> | undefined)?.[MANAGED_HANDOFF];
    const draft = refresh ?? (submittedCommit && /^[a-f0-9]{40}$/.test(submittedCommit) ? { commit: submittedCommit } : undefined);
    task = this.completionDraft(task, draft);
    let reviewer = task.reviewer ?? (refresh?.state === "approved" || this.d.arevReview && task.class !== "review" && !this.isPii(task) ? USER : undefined), reviewEvidence: PrEvidence | undefined;
    if (this.d.sdlc && this.d.sdlc.config().mode !== "off" && gated !== (reviewer ? "review" : "approval")) {
      // #1435: the head this done submits is the head the gate compares with the PR. `refs.commit` still holds the earlier head until the done is written, so an approval-path gate (no reviewer after an escalation) would refuse the very head its refusal names.
      reviewEvidence = await this.lifecycleGate(draft?.commit ? { ...task, refs: { ...task.refs, commit: draft.commit } } : task, reviewer ? "review" : "approval");
      requestCheck();
      task = this.withLink(this.completionDraft(this.completionCurrent(task.id, by, false, refresh, managed), draft), link, refs);
      if (specInspection && asyncCheckCompletion && this.refreshAsyncSpecInspection(specInspection, task, by)) { this.requestSpecRefile(task); return task; }
      reviewer = task.reviewer ?? (refresh?.state === "approved" || this.d.arevReview && task.class !== "review" && !this.isPii(task) ? USER : undefined);
    }
    // A delayed local check needs a new readback. Prepare optional code facts in off mode too.
    if (!admission && ((reviewer && (this.d.sdlc?.config().mode ?? "off") !== "off") || this.d.prepareReviewBrief)) {
      admission = await this.reviewRequestAdmission(task, refs, false, by, reviewEvidence, undefined, staged => this.withLink(this.completionDraft(staged, draft), link, refs), !reviewer);
      requestCheck();
      task = this.withLink(this.completionDraft(this.completionCurrent(task.id, by, false, refresh, managed), draft), link, refs);
      if (specInspection && asyncCheckCompletion && this.refreshAsyncSpecInspection(specInspection, task, by)) { this.requestSpecRefile(task); return task; }
    }
    reviewer = task.reviewer ?? (refresh?.state === "approved" || this.d.arevReview && task.class !== "review" && !this.isPii(task) ? USER : undefined);
    const reviewCost: ReviewCost | undefined = reviewer && task.plan && (task.plan.review || task.plan.ci)
      ? { ...cleanCostPlan(task.plan), ...(admission?.ready && admission.head ? { head: admission.head } : {}) } : undefined;
    if (refresh?.state === "approved") {
      await this.unmergedForReopen(task, () => { requestCheck(); return this.completionCurrent(task.id, by, true, refresh); });
      task = this.withLink(this.completionDraft(this.completionCurrent(task.id, by, true, refresh), draft), link, refs);
      if (specInspection && asyncCheckCompletion && this.refreshAsyncSpecInspection(specInspection, task, by)) { this.requestSpecRefile(task); return task; }
    }
    const completedRefs = cleanRefs(refs);
    if (specInspection?.report?.head && !completedRefs.commit) completedRefs.commit = specInspection.report.head;
    if (specInspection?.report && specInspection.repo && !completedRefs.repo) completedRefs.repo = specInspection.repo;
    const storedRefs = { ...task.refs, ...completedRefs };
    const requestedHead = completedRefs.commit ?? admission?.head ?? specInspection?.report?.head;
    const requestHead = requestedHead && /^[a-f0-9]{40}$/.test(requestedHead) ? requestedHead : undefined;
    if (specInspection) {
      if (asyncCheckCompletion) {
        if (this.refreshAsyncSpecInspection(specInspection, { ...task, refs: storedRefs }, by)) { this.requestSpecRefile(task); return task; }
      } else this.assertSpecInspection(specInspection, { ...task, refs: storedRefs }, by);
    }
    this.warmRepository({ ...task, refs: storedRefs });
    const noWrites = this.noWritesRecorded({ ...task, refs: storedRefs });
    const capacity = this.capacityBefore(task);
    reviewObserverExcluded ||= this.reviewObserverTurn(by, task.id);
    // #1645 T2: the tier of the head this filing submits. The receipt a re-file starts from drops the tier the replaced filing carried, so a
    // tier is never read across heads; no `[risk]` table, no inventory for this head, or a head no gate read records none.
    // A done that `done()` already gated (#382) read that inventory once there, so its cached read is the one to classify (as the review request does).
    const risk = this.riskForFiling(reviewEvidence ?? this.planReads.get(task.id)?.evidence, requestHead);
    const filing = this.isPii(task) ? undefined : filingFact(task, by, submittedCommit ?? filedCommit); // #2693: from the link this write stores
    const next = this.d.board.update(task.id, by, "done", { codeSymbols: this.observedCodeSymbols({ ...task, refs: storedRefs }, true), state: reviewer ? "in_review" : "approved", ...(reviewer !== task.reviewer ? { reviewer: reviewer ?? null } : {}), ...(task.sdlc ? { sdlc: { ...withoutRisk(task.sdlc), stage: lifecycleStage(this.d.sdlc?.config() ?? sdlcConfig(undefined), reviewer ? "review" : "merge"), ...(risk ? { risk } : {}) } } : {}), refs: completedRefs }, checkOutput ? `${summary ?? ""}\n${checkOutput}`.trim() : summary, { ...(resolvedReviewComments?.length ? { resolvedReviewComments: this.reviewCommentResolve(by, task, resolvedReviewComments) } : {}), ...this.planObservation(task), withheld: withheld || undefined, ...(specInspection?.report ? { specReport: specInspection.report, specRefBinding: this.specRefBinding({ refs: storedRefs }) } : {}), ...(noWrites ? { noWrites: true as const } : {}), ...(reviewCost ? { reviewCost } : {}), ...(requestHead ? { requestHead } : {}), ...(filing ? { filing } : {}), ...(records ? { deliverables: records } : {}) }, task.history.length, HOST_CODE_SYMBOLS);
    this.reviewQuotaTaskChanged(next);
    // #554 H4a: a class without a reviewer approves directly, which is a first-pass outcome for the observer.
    if (next.state === "approved") {
      this.settleTriage(next);
      void this.d.taskModelSettled?.(next.id, { accepted: true, rejections: task.rejections });
    }
    this.writePlannerNotices(next, capacity, next.state === "approved");
    this.heldReviews.delete(next.id);
    this.watchCi(next, !!reviewer && admission?.ready === true && admission.head === this.reviewHead(next));
    this.cohorts.closed(next.id); // its owner's next native turn end settles it in its cohort (issue #107)
    const memorySymbols = this.completionMemorySymbols(next);
    this.note(next, by, "finding", `Task #${next.id} done by ${by}: ${next.title}\nChanged-symbol memory anchors: ${memorySymbols.state === "known" ? memorySymbols.nodes.length : "unknown (no complete code facts)"}\n${summary ?? ""}`, withheld || reviewObserverExcluded, memorySymbols);
    this.tellCompleted(next, summary, withheld || reviewObserverExcluded);
    if (!reviewer) {
      this.settleMemory(next);
      if (next.owner) this.d.board.recordOutcome(next.owner, next.class, true); // approved without a review is a success too
      this.releaseNotice(`task ${this.publicTitle(next)} done by ${by}, no reviewer: approved`);
      await this.releaseDependents(next);
    }
    else if (reviewer === USER) this.releaseNotice(`task ${this.publicTitle(next)} done by ${by}: review it in the ahub console (Tasks, select #${next.id}, press r) or with ahub review ${next.id} approved|changes_requested [note]`);
    else this.releaseNotice(`task ${this.publicTitle(next)}: could not send the review request to ${reviewer}`, () => this.sendReview(next, reviewer, "", admission));
    return next;
  }

  /**
   * "Passes alone, fails together": the owners of open tasks on the same places hear what changed under them, once the
   * work is done (after its check, when one runs), and nobody else does (issue #31). A message of its own, not a
   * ride-along line: an owner in the middle of those files needs it before its next task arrives.
   */
  private tellCompleted(task: Task, summary?: string, withheld = false): void {
    const hits = this.overlapHits(task).filter((h) => h.task.owner !== USER && h.task.owner !== HUB);
    const cohort = this.cohorts.of(task.id);
    const silent = this.silentFor(task.id);
    // #713: one notice per recipient per done, naming all of that recipient's overlapping tasks, and only for work the recipient has accepted. An offered or proposed
    // task has nothing to check yet (its offer, or the accept that follows, already shows the current board), and a repeat done replaces the queued notice (see Bus.enqueue).
    const byOwner = new Map<PeerId, typeof hits>();
    for (const hit of hits) {
      // A member of the same silent cohort (issue #107): the member that finishes last integrates instead
      // (Cohorts.completion). The notice is held, so something replaces it if no integration runs. Others hear it.
      if (silent && cohort?.members.has(hit.task.id)) {
        cohort.held.add(task.id);
        continue;
      }
      // Accepted by its own owner since it last changed hands (`ownerAcceptance`, the rule the rest of this class uses), and still in work or review: an offered or proposed task is not.
      if (!["in_progress", "changes_requested", "in_review"].includes(hit.task.state) || !this.ownerAcceptance(hit.task)) continue;
      byOwner.set(hit.task.owner!, [...(byOwner.get(hit.task.owner!) ?? []), hit]);
    }
    for (const [owner, mine] of byOwner) {
      this.releaseNotice(`task ${this.publicTitle(task)}: could not publish the completed-change notice to ${owner}`, () =>
        this.whileOpenFor(owner, task.id, mine.map((h) => h.task.id), this.completedNotice(task, mine, summary, withheld)));
    }
  }

  /** Share the same screened observation rule between completion notices and read-only console detail. */
  private sameFileDifferentSymbols(task: Task, hit: { task: Task; paths: string[] }): boolean {
    const symbolRepository = task.codeSymbols && !this.isPii(task) ? this.codeSymbolsRepository(task) : undefined;
    const otherRepository = hit.task.codeSymbols && !this.isPii(hit.task) ? this.codeSymbolsRepository(hit.task) : undefined;
    return !!symbolRepository && symbolRepository.key === otherRepository?.key && !this.isPii(task) && !this.isPii(hit.task) && taskCodeSymbolsDisjoint(
      task.codeSymbols, hit.task.codeSymbols, this.reviewHead(task), this.reviewHead(hit.task), symbolRepository.key,
      hit.paths, false, this.publicMetadataText);
  }

  /**
   * The completed-change notice: files, signatures and the summary are the owner's own words (paths given at done
   * included), and any item that matches a PII pattern is left out of what other owners get, the summary also when the
   * PII screen did not clear it (`withheld`, #198).
   */
  private completedNotice(task: Task, hitOrHits: { task: Task; paths: string[]; symbols: string[] } | { task: Task; paths: string[]; symbols: string[] }[], summary?: string, withheld = false): string {
    const hits = Array.isArray(hitOrHits) ? hitOrHits : [hitOrHits];
    const paths = this.places(task).paths.filter(this.nameable);
    const signatures = (task.plan?.signatures ?? []).filter(this.nameable);
    const first = (summary ?? "").split("\n").find((l) => l.trim())?.trim().slice(0, 300);
    const line = first && !withheld && this.nameable(first) ? first : undefined;
    // One line per overlapping task of the recipient, so a single notice names all of them (#713).
    const touches = hits.map((hit) => `#${hit.task.id} on ${this.where(hit)}${this.sameFileDifferentSymbols(task, hit) ? " (same file, different symbols; observed names only, deleted definitions may be missing)" : ""}`);
    const open = hits.length > 1 ? `your open tasks ${touches.join("; ")}` : `your open ${touches[0]}`;

    return [
      `Task #${task.id} (owner ${task.owner}) is done and touches ${open}. Check your work against it before you go on.`,
      paths.length ? `Changed files: ${paths.join(", ")}` : "",
      signatures.length ? `New or changed signatures: ${signatures.join("; ")}` : "",
      line ? `Summary: ${line}` : "",
    ].filter(Boolean).join("\n");
  }

  /** The held notices of a cohort, as one list for a member that gets no integration step (issue #107). */
  private heldEvidence(cohort: Cohort, task: Task): string | undefined {
    const lines = [...cohort.held].filter((id) => id !== task.id).flatMap((id) => {
      const t = this.d.board.get(id);
      if (!t || this.isPii(t)) return [];
      const done = [...t.history].reverse().find((h) => h.event === "done");
      const mine = this.places(task), theirs = this.places(t);
      if (mine.repositoryKey !== theirs.repositoryKey) return [];
      return [this.completedNotice(t, { task, paths: mine.paths.filter((p) => theirs.paths.some((q) => samePlace(p, q))), symbols: [] }, done?.note, done?.withheld)];
    });
    return lines.length ? lines.join("\n") : undefined;
  }

  private planGuardItems(task: Task): NativeItem[] {
    if (this.isPii(task)) return [];
    try {
      const items: NativeItem[] = [];
      for (const item of this.d.planFails?.(task) ?? []) {
        const line = sanitize(item.line.replace(/\s+/g, " ").trim());
        if (item.kind === "fail" && this.nameable(line) && !items.some(existing => existing.id === item.id)) items.push({ ...item, line });
        if (items.length === 8) break;
      }
      return items;
    } catch { return []; } // Optional memory cannot refuse an assignment or review.
  }

  /** #1403 B1: no checkout-HEAD fallback, foreign repository read or admission effect. */
  private planDriftText(task: Task, stage: "accept" | "done"): string {
    if ((this.d.sdlc?.config().mode ?? "off") === "off" || !task.plan?.base || this.isPii(task) || task.owner && this.d.privateTurn?.(task.owner)) return "";
    let report: import("./plan-conformance.ts").PlanDrift = { state: "unknown", paths: [] };
    try {
      const source = this.d.auditSource, base = task.plan.base;
      if (source?.defaultTip && source.mergeBase && /^[a-f0-9]{40}$/.test(base)
        && this.repositories.scope(task.refs).key === this.repositories.project.key
        && (!task.sdlc?.repo || this.repositories.scope({ repo: task.sdlc.repo, paths: task.refs.paths }).key === this.repositories.project.key)
        && source.resolve(base) === base) {
        const tip = source.defaultTip(), head = stage === "done" ? this.reviewHead(task) : undefined;
        const endpoint = tip && /^[a-f0-9]{40}$/.test(tip) && source.resolve(tip) === tip
          ? stage === "accept" ? tip : head && /^[a-f0-9]{40}$/.test(head) && source.resolve(head) === head ? source.mergeBase(head, tip) : undefined
          : undefined;
        if (endpoint && /^[a-f0-9]{40}$/.test(endpoint) && source.resolve(endpoint) === endpoint && source.mergeBase(base, endpoint) === base) {
          report = planDrift(task.plan.paths?.map(path => this.projectPath(path)), source.changed(base, endpoint));
          if (source.defaultTip() !== tip) report = { state: "unknown", paths: [] };
        }
      }
      if (report.paths.some(path => !this.publicMetadataText(path))) report = { state: "unknown", paths: [] };
    } catch { /* Optional local Git evidence is unknown, never a failed task transition. */ }
    return `Plan drift at ${stage} (upstream advice only): drift: ${report.state}${report.paths.length ? ` (${report.paths.join("; ")})` : ""}`;
  }

  /** Current plan advice for an accepted plan's tool result, which has no new assignment envelope. */
  planGuardText(task: Task): string {
    const items = this.planGuardItems(task);
    return [this.planDriftText(task, "accept"), items.length ? ["Live fail notes for this plan (advice, not a block):", ...items.map(item => item.line)].join("\n") : ""].filter(Boolean).join("\n");
  }

  /** The one place a review request is written: the first reviewer and a replacement get the same text, refs and privacy. */
  /** Review admission is separate from brief construction (#228). All refusals precede the requesting done's writes. */
  private async reviewRequestAdmission(task: Task, refs?: TaskRefs, preEffect = true, actor: PeerId = task.owner ?? USER, previous?: PrEvidence, sameRequest?: () => boolean, stage: (task: Task) => Task = task => task, prepareOnly = false, refileHead?: RefileHeadGuard, submission?: "done"): Promise<ReviewReadiness | undefined> {
    const mode = (this.d.sdlc?.config() ?? sdlcConfig(undefined)).mode;
    const anchored = this.reviewFindingSets(task).some(set => set.items.some(item => item.anchor));
    if (mode === "off" && !this.d.prepareReviewBrief && !anchored) return undefined;
    let quietDrift = false;
    const guard = () => {
      if (actor !== USER && actor !== task.owner) {
        const holders = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([peer]) => peer);
        if (holders.length !== 1 || holders[0] !== actor) throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)("review admission authority changed");
      }
      // #694: the board copy seen through the same staged identity link the caller's task carries.
      const current = stage(this.need(task.id, false, preEffect));
      const changed = current.history.length !== task.history.length;
      const quiet = current.history.length > task.history.length && current.history.slice(task.history.length).every(entry => QUIET_EVENTS.has(entry.event));
      const sameHistory = !changed || (mode === "advise" && quiet) || !!sameRequest?.();
      if ((this.d.sdlc?.config().mode ?? "off") !== mode || !sameHistory || current.owner !== task.owner || mode !== "advise" && current.reviewer !== task.reviewer
        || this.isPii(current) !== this.isPii(task) || JSON.stringify(current.sdlc ?? null) !== JSON.stringify(task.sdlc ?? null)
        || mode === "advise" && (current.state !== task.state || current.refs.commit !== task.refs.commit)
        || actor !== USER && this.d.privateTurn?.(actor) && !this.isPii(current)) throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)("task or authority changed during review admission");
      quietDrift ||= mode === "advise" && changed && quiet;
      return current;
    };
    guard();
    if (!this.isPii(task) && this.d.prepareReviewBrief) {
      try { await this.d.prepareReviewBrief({ ...task, submission, refs: { ...task.refs, ...cleanRefs(refs) } }); }
      catch { /* Optional code facts must not refuse a review. */ }
      guard();
    }
    if (prepareOnly) return undefined;
    if (mode === "off") {
      if (!anchored) return undefined;
      const placements = await this.prepareFindingPlacements(task, refs, guard);
      const admission: ReviewReadiness = { ready: false, blockers: [] };
      this.findingPlacements.set(admission, { binding: this.findingPlacementBinding({ ...task, refs: { ...task.refs, ...cleanRefs(refs) } }), placements, placementOnly: true });
      return admission;
    }
    const expected = cleanRefs(refs).commit ?? task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead;
    const read: SdlcGh = (args, timeout, cwd, cap) => {
      guard();
      if (quietDrift) throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)("review readiness unknown: task changed during readback");
      return (this.d.sdlc?.gh ?? sdlcGh)(args, timeout, cwd, cap);
    };
    const evidence: ReviewReadiness = this.isPii(task)
      ? { ready: false, blockers: ["private review readiness unavailable"] }
      : task.sdlc ? reviewReadinessFromEvidence(previous, expected, this.d.sdlc ? requiredChecksFor(this.d.sdlc.config(), task.sdlc.repo) : [], task.sdlc.repo) ?? await readReviewReadiness(task.sdlc, expected, read, this.d.sdlc ? requiredChecksFor(this.d.sdlc.config(), task.sdlc.repo) : []) : { ready: false, blockers: ["review PR identity missing"] };
    const currentHead = refileHead && !evidence.head && task.sdlc ? await readSdlcPrHead(task.sdlc, read) : evidence.head;
    const current = guard();
    const admitted: ReviewReadiness = quietDrift ? { ready: false, blockers: ["review readiness unknown: task changed during readback"] } : evidence;
    if (refileHead) {
      if (!refileHead.recorded || !currentHead) throw this.reviewHeadMoveRefusal(task.id, refileHead.recorded);
      if (currentHead !== refileHead.recorded) throw this.reviewHeadMoveRefusal(task.id, refileHead.recorded, currentHead);
    }
    if (!admitted.ready) {
      const message = `task ${this.publicTitle(current)}: premature review: ${admitted.blockers.join("; ")}`;
      // #2295: the receipt cuts a long detail in the middle, so this one leads with the label and the blockers and leaves the title out.
      const managed = (refs as ManagedHandoffRefs<typeof MANAGED_HANDOFF> | undefined)?.[MANAGED_HANDOFF];
      if (mode === "enforce") throw new (preEffect ? PreEffectToolRefusal : HubGuardRefusal)(preEffect && !managed ? message : `premature review: ${admitted.blockers.join("; ")} (task #${current.id})`);
      this.releaseNotice(message);
    }
    if (anchored) {
      const placements = await this.prepareFindingPlacements(task, refs, guard);
      this.findingPlacements.set(admitted, { binding: this.findingPlacementBinding({ ...task, refs: { ...task.refs, ...cleanRefs(refs) } }), placements, placementOnly: false });
    }
    return admitted;
  }

  /**
   * #824: one `Hub-verified at <head>` line from the review admission, for every reviewer. Ready: the required checks that passed at this exact head (and an identical-tree run when the hub
   * reused one) and that no bot review thread is waiting for a reply (the readiness rule: an unresolved thread a person already answered does not block, so the line says exactly that). Not ready (advise mode sends anyway): its blockers. No admission (sdlc off, or a request sent without one) and a PII task: no block, the
   * admission of a PII task being only a stub. Every word comes from the hub's own readiness read; blockers are fixed hub strings, never PR text.
   */
  private hubVerifiedBlock(task: Task, admission?: ReviewReadiness): string {
    if (!admission || this.isPii(task) || this.findingPlacements.get(admission)?.placementOnly) return "";
    const head = admission.head ?? this.reviewHead(task) ?? "unknown head";
    if (admission.ready) {
      const names = admission.checks?.length ? admission.checks.join(", ") : "the required checks";
      if (admission.deferred?.length) return `Hub-verified at ${head}: required checks ${names} passed at this exact head; ${admission.deferred.join(", ")} deferred on draft; no bot review thread is waiting for a reply. Full CI is still required before merge.\n`;
      return `Hub-verified at ${head}: required checks ${names} passed at this exact head${admission.reusedRun !== undefined ? ` via identical-tree run ${admission.reusedRun}` : ""}; no bot review thread is waiting for a reply.\n`;
    }
    return `Hub-verified at ${head}: not ready: ${admission.blockers.join("; ")}.\n`;
  }

  private sendReview(task: Task, reviewer: PeerId, why = "", admission?: ReviewReadiness): boolean {
    const mode = (this.d.sdlc?.config() ?? sdlcConfig(undefined)).mode;
    if (mode === "enforce" && !admission?.ready) {
      // Background roster/quota role changes are retained, but never invent a remotely admitted review request.
      this.releaseNotice(`task ${this.publicTitle(task)}: premature review held; retry the reviewer assignment after current CI and bot replies are verified`);
      this.holdReview(task, reviewer);
      return false;
    }

    const r = task.refs;
    const last = [...task.history].reverse().find((h) => h.event === "done");
    const where = [r.branch ? `branch ${r.branch}` : "", r.commit ? `commit ${r.commit}` : "", r.paths?.length ? `paths ${r.paths.join(", ")}` : ""].filter(Boolean).join("; ");
    // A checklist that maps the change to its contract (issue #35): reviewers who check against the written plan catch more.
    const plan = planText(task.plan);
    const check = [...task.history].reverse().find((h) => h.event === "check passed");
    const cachedPlanRead = this.planReads.get(task.id);
    const planRead = this.planReport(task, cachedPlanRead?.identity === this.planReadIdentity(task) && cachedPlanRead.evidence.head === this.findingHead(task) ? cachedPlanRead.evidence : undefined);
    const conformanceText = mode !== "off" ? this.screen(task, `Plan conformance: ${JSON.stringify(planRead)}`, "plan conformance", reviewer) + "\n" : "";
    // #1403 A2: from the same cached PR read as plan conformance. No cached read is `unknown`, never "not required", so a missing readback still points the reviewer at the checklist.
    const securityLine = mode !== "off" ? securityRequestLine(this.securityView(task, cachedPlanRead?.identity === this.planReadIdentity(task) && cachedPlanRead.evidence.head === this.findingHead(task) ? cachedPlanRead.evidence : undefined)) : undefined;
    const securityText = securityLine ? this.screen(task, securityLine, "security pass", reviewer) + "\n" : "";
    const profile = (task.profile ?? "dev") === (this.d.profile ?? "dev") ? profileData(this.d.profileData ?? task.profile ?? "dev") : profileData(task.profile);
    const target = plan ? `the plan (${plan})` : task.detail ? "the task detail above" : "the task title";
    const noCheckWording = profile.name === "research" || profile.name === "writing"
      ? "No check ran for this class: verify the claims and sources yourself."
      : profile.name === "general"
        ? "No check ran for this class: verify the outcome yourself."
        : "No check ran for this class: run the affected tests yourself.";
    // #824: the hub's own exact-head CI evidence, from the admission this request already carries (no new gh call). Nothing here comes from the builder's summary or a recorded claim.
    const codeScoped = this.d.reviewScope?.(reviewer) === "code";
    const verified = codeScoped ? "" : this.hubVerifiedBlock(task, admission);
    const ciPassed = admission?.ready === true && !admission.deferred?.length && !this.isPii(task);
    // #852 AC2: a code-scope reviewer's sandbox cannot run tests or read CI, so its Hub-verified and check lines are replaced by one fixed line.
    const checkResult = codeScoped ? CODE_SCOPE_LINE
      : check ? `Check result: ${(check.note ?? "").split("\n")[0]}`
      : ciPassed ? "CI passed at this exact head (see the Hub-verified line above); do not list test execution or CI evidence as unmet: name the specific missing test or behaviour instead."
      : noCheckWording;
    const checklistTemplates = profile.review_checklist ?? [
      "Map the changed signatures and call sites to {target}, and name each one that does not match.",
      "{check}",
      "List what is unmet in hub_review's unmet, one item each.",
    ];
    const checklistLines = checklistTemplates.map(template =>
      template.replaceAll("{target}", target).replaceAll("{check}", checkResult)
    );
    // #507b: the task's recorded acceptance criteria (the #481 S8 checklist, ids and all). A PII task shows none: its checklist is private.
    const recorded = this.isPii(task) ? undefined : checklistOf(task.sdlc);
    const criteriaBlock = recorded?.criteria.length
      ? ["Acceptance criteria (name an id at the start of an unmet item, such as \"AC1: what is missing\"):",
        ...recorded.criteria.map(c => `- ${c.id}${c.required ? "" : " (optional)"}: ${c.result}`)].join("\n") + "\n"
      : "";
    // #509a: what was delivered, by id, hash and size. A private record (a PII task, or a path under pii.paths) shows no path.
    const delivered = publicDeliverables(latestDeliverables(task.history), this.nameable);
    const deliverablesBlock = delivered?.length
      ? ["Deliverables (the hub hashed these files when the task was done; approval binds these hashes):",
        ...delivered.map(d => `- ${d.id}: ${d.path ?? "(path withheld)"} [${d.format}${d.version ? ` ${d.version}` : ""}] sha256 ${d.sha256.slice(0, 16)}, ${d.bytes} bytes`)].join("\n") + "\n"
      : "";
    const rulings = this.plannerRulings(task, reviewer);
    const rulingsBlock = rulings.length ? rulings.map(ruling => [
      `Planner rulings (recorded by the configured planner ${ruling.by}; they amend the plan for this review):`,
      `- ${new Date(ruling.at).toISOString()}: ${ruling.note.replace(/[\r\n]+/g, " ")}`,
    ].join("\n")).join("\n") + "\n" : "";
    const checklist = deliverablesBlock + criteriaBlock + [
      "Checklist:",
      ...this.planGuardItems(task).map(item => `- Check the plan against this live fail before the remaining checks: ${item.line}`),
      ...checklistLines.map(line => `- ${line}`),
      ...(rulings.length ? ["- a departure a listed ruling names is not an unmet item by itself; judge its code."] : []),
    ].join("\n");
    // #223 R2: a reviewer-only instance judges from facts; the builder's narrative stays out, earlier findings go in.
    const reviewOnly = this.d.reviewOnly?.(reviewer) === true;
    const summary = reviewOnly ? "(summary withheld from a review-only reviewer; judge the change itself)" : last?.note ? this.screen(task, last.note, "summary", reviewer, last.withheld) : "(no summary)";
    const specRepo = task.sdlc?.repo ?? task.external?.repo, specIssue = task.sdlc?.issue ?? task.external?.issue;
    const spec = reviewOnly && specRepo && specIssue ? `Spec issue: ${specRepo}#${specIssue}\n` : "";
    const findings = reviewOnly ? task.history.filter(h => h.event === "changes_requested" && h.note).map(h => `- ${h.by}: ${this.screen(task, h.note!, "review note", reviewer, h.withheld)}`) : [];
    const carried = findingsForHead(this.reviewFindingSets(task), this.findingHead(task)).filter(item => item.severity === "important" && item.disposition === "open");
    const visible = this.isPii(task) ? [] : carried.filter(item => this.findingTextAllowed(task, [item]) && !task.history.some(entry => entry.withheld && entry.reviewFindings?.items.some(value => value.id === item.id)));
    const prepared = admission && this.findingPlacements.get(admission);
    const placements = prepared?.binding === this.findingPlacementBinding(task) ? prepared.placements : undefined;
    // ponytail: rare synchronous role re-offers without an async admission show unavailable until refreshed; no old location is guessed.
    const carriedText = carried.length ? `Open Important findings carried until explicitly dispositioned: ${carried.length}\n${visible.map(item => {
      const { id, pass, severity, path } = item, legacy = JSON.stringify({ id, pass, severity, ...(path ? { path } : {}) });
      return item.anchor ? legacy + "\n" + renderFindingAnchor(item, this.reviewPathPrivate(item.anchor.path) ? { status: "unavailable" } : placements?.get(id) ?? { status: "unavailable" }) : legacy;
    }).join("\n")}${visible.length < carried.length ? "\nSome finding details withheld." : ""}\n` : "";
    const guidance = this.roleGuidance(task, reviewer, true);
    let projection = "";
    try { const text = this.d.projectedReview?.(task); if (text) projection = this.screen(task, sanitize(text), "document projection", reviewer); }
    catch { projection = "(document projection unavailable)"; }
    const brief = this.briefText(task);
    // #572 AC3: advisory only, from git state never from task text, so it is safe for a PII task too.
    const checkout = mainCheckoutWarning(this.d.cwd, this.publicMetadataText);
    const body = `Review task #${task.id} [${profileTaskLabel(task)}] ${task.title}\nDone by ${last?.by ?? task.owner}: ${summary}\n${where ? `Where: ${where}\n` : ""}${last?.noWrites ? "no writes recorded since acceptance\n" : ""}${spec}${why ? `${why}\n` : ""}${!plan && task.detail ? `Task detail:\n${task.detail}\n` : ""}${guidance ? guidance + "\n" : ""}${projection ? projection + "\n" : ""}${brief ? brief + "\n" : ""}${checkout ? `Note: ${checkout}.\n` : ""}${findings.length ? `Earlier findings (set a disposition for each):\n${findings.join("\n")}\n` : ""}${carriedText}${conformanceText}${securityText}${rulingsBlock}${verified}${checklist}\nGive your verdict with hub_review {id: ${task.id}, verdict: "approved" | "changes_requested", note, unmet, findings: [{id, pass: "bugs" | "security" | "compliance", severity: "important" | "nit", path?, disposition: "open" | "fixed" | "false_positive"}]}. Reuse finding ids when updating their disposition; only the person may accept a finding with a rationale.`;
    const comments = this.d.board.reviewCommentCounts(task.id, task.created);
    const quoteMaterial = task.history.some(entry => entry.reviewFindings?.items.some(item => item.anchor !== undefined))
      || comments.sent + comments.resolved + comments.dismissed > 0;
    return this.d.bus.publish(newEnvelope(HUB, body, { to: [reviewer], kind: "review", priority: "important", refs: { ...r, ...(quoteMaterial ? { reviewPackage: `reviewer-request-${crypto.randomUUID()}` } : {}), ...(this.reviewHead(task) ? { commit: this.reviewHead(task)! } : {}), task: String(task.id), reviewRevision: String(this.reviewRequestRevision(task)) }, ...(this.isPii(task) ? { private: true } : {}) })).includes(reviewer);
  }

  /** #785 P1b: remember a review the hub held as premature, so a green CI at this exact head can re-offer it once. Also watches that head. */
  private holdReview(task: Task, reviewer: PeerId): void {
    try {
      const head = this.reviewHead(task);
      if (this.isPii(task) || !head || reviewer === USER) return;
      this.heldReviews.set(task.id, { head, reviewer, revision: this.reviewRequestRevision(task) });
      this.watchCi(task);
    } catch { /* optional bookkeeping never fails a review path */ }
  }

  private ciWatchTarget(task: Task): Omit<CiWatch, "deadlineAt"> | undefined {
    if (!this.d.sdlc || this.d.sdlc.config().mode === "off" || this.isPii(task)
      || !["in_progress", "in_review", "approved", "changes_requested"].includes(task.state) || task.sdlc?.mergeReadback?.state === "merged") return;
    const repo = task.sdlc?.repo, pr = task.sdlc?.pr, submitted = this.reviewHead(task);
    const recorded = task.history.findLast(entry => entry.event === "lifecycle" || entry.event === "done" || entry.event === "done (checking)");
    const ownerPhase = task.state === "in_progress" || task.state === "changes_requested";
    const useLocalHead = ownerPhase && recorded?.event !== "done (checking)" || recorded?.event === "lifecycle";
    const local = useLocalHead ? task.sdlc?.localHead : undefined;
    const head = local ?? submitted;
    if (!repo || !pr || !head || !/^[0-9a-f]{40}$/.test(head)) return;
    const phase = ownerPhase || head !== submitted ? "draft" : task.state === "approved" ? "approved" : "review";
    return { id: task.id, created: task.created, head, repo, pr, phase };
  }

  private watchCi(task: Task, alreadyPassed = false): void {
    try {
      const target = this.ciWatchTarget(task);
      if (target) this.ciWatchers.start(target, alreadyPassed);
      else this.ciWatchers.cancel(task.id);
    } catch { /* Optional bookkeeping never fails a task transition. */ }
  }

  private ciWatchCurrent(watch: CiWatch): boolean {
    const task = this.d.board.get(watch.id), target = task && this.ciWatchTarget(task);
    return !!task && !!target && watch.created !== undefined && target.phase === watch.phase
      && ciWatchStatusKey(task, target.repo, target.pr, target.head) === ciWatchStatusKey({ id: watch.id, created: watch.created }, watch.repo, watch.pr, watch.head);
  }

  private async retryCiShard(watch: CiWatch, retry: CiShardRetry, completed: boolean, mergeable: boolean): Promise<CiRetryDecision> {
    const task = this.d.board.get(watch.id);
    const limit = this.d.sdlc?.config().ciShardRetries ?? 0;
    if (!task || watch.phase === "draft" || !this.ciWatchCurrent(watch)
      || this.d.repository?.toLowerCase() !== watch.repo.toLowerCase() || !this.publicMetadataText(retry.job)) return "ineligible";
    const scope = `${watch.repo.toLowerCase()} PR #${watch.pr} head ${watch.head} job `;
    const key = `${scope}${retry.job} run `;
    const attemptKey = `${key}${retry.run} attempt ${retry.attempt}`;
    const attempts = task.history.flatMap(entry => {
      const note = entry.note;
      if (entry.by !== HUB || entry.event !== "ci shard rerun" || !note?.startsWith(scope)) return [];
      if (retry.aggregateOnly) {
        if (!note.includes(` run ${retry.run} attempt `) || !note.includes(`; aggregate ${retry.job};`)) return [];
      } else if (!note.startsWith(key)) return [];
      return [note];
    });
    const last = attempts.at(-1);
    if (last) {
      const stamp = retry.aggregateOnly ? /; aggregateStartedAt (\d+);/ : /; startedAt (\d+);/;
      const previous = Number(stamp.exec(last)?.[1]);
      if (!Number.isSafeInteger(previous) || retry.startedAt === undefined || retry.startedAt <= previous) {
        const reservation = last.split(";")[0];
        return task.history.some(entry => entry.by === HUB && entry.event === "ci shard rerun unconfirmed" && entry.note === reservation)
          ? "stale-unconfirmed" : "stale";
      }
    }
    if (!limit || !mergeable || attempts.length >= limit || retry.aggregateOnly || attempts.some(note => note.startsWith(`${attemptKey};`))) return last ? "final" : "ineligible";
    if (retry.startedAt === undefined) return "ineligible";
    if (!completed) return "waiting";
    const number = attempts.length + 1;
    const aggregateEvidence = retry.aggregateStartedAt === undefined ? "" : ` aggregateStartedAt ${retry.aggregateStartedAt};`;
    const evidence = `startedAt ${retry.startedAt}; aggregate ${retry.aggregate};${aggregateEvidence}`;
    // Save the check's own start before dispatch. GitHub stamps copied check rows with the current run attempt.
    this.d.board.update(task.id, HUB, "ci shard rerun", {}, `${attemptKey}; ${evidence} retry ${number} of ${limit}`, undefined, task.history.length);
    if (!this.ciWatchCurrent(watch)) return "reserved";
    let confirmed = false;
    try {
      const response = await (this.d.sdlc?.gh ?? sdlcGh)(["run", "rerun", String(retry.run), "--failed", "--repo", watch.repo], 10_000);
      confirmed = response.code === 0;
    } catch { /* The reserved attempt stays counted when dispatch cannot be confirmed. */ }
    if (!this.ciWatchCurrent(watch)) return "reserved";
    if (!confirmed) this.d.board.update(task.id, HUB, "ci shard rerun unconfirmed", {}, attemptKey);
    const outcome = confirmed ? "requested" : "unconfirmed";
    this.tellCi(watch, [task.owner, conductorPeer(this.d.roles) ?? USER], `ci_rerun: #${task.id} head ${watch.head} PR #${watch.pr} ${retry.job} retry ${number} of ${limit} ${outcome}`);
    return confirmed ? "confirmed" : "unconfirmed";
  }

  private tellCi(watch: CiWatch, recipients: readonly (PeerId | null | undefined)[], line: string): void {
    for (const peer of new Set(recipients)) {
      if (!peer || peer === HUB) continue;
      if (peer === USER) { this.releaseNotice(line); continue; }
      this.releaseNotice(`task #${watch.id}: could not tell ${peer} the CI result`, () => this.d.bus.publish(newEnvelope(HUB, sanitize(`${line}\nRead hub_task_show for the task before acting.`), { to: [peer], kind: "task", priority: "status", refs: { task: String(watch.id), commit: watch.head } })));
    }
  }

  /** #1801: report exact-head metadata only, with one set of recipients per phase. */
  private async ciCompleted(watch: CiWatch, outcome: CiOutcome, snapshot?: CiSnapshot): Promise<void> {
    const task = this.d.board.get(watch.id);
    if (!task || !this.ciWatchCurrent(watch)) return;
    const label = `#${task.id} head ${watch.head.slice(0, 12)}`;
    if (outcome === "deadline") { this.releaseNotice(`task ${label}: CI did not finish within the watch deadline; no further reads`); return; }
    const conductor = conductorPeer(this.d.roles) ?? USER;
    const headNotice = outcome === "conflicting" || outcome === "missing-run"
      || outcome === "failed" && snapshot?.retryWorkflowFailure === true;
    const recipients = headNotice ? [task.owner, conductor]
      : watch.phase === "approved" ? [task.reviewer, conductor] : watch.phase === "draft" ? [task.owner] : [task.owner, task.reviewer];
    const safeChecks = snapshot?.failedChecks?.filter(name => /^[a-z0-9 _().:/-]+$/i.test(name) && this.publicMetadataText(name));
    const managed = outcome === "conflicting" && task.owner && this.d.taskWorktree?.applies(task.owner) && this.d.taskWorktree.describe(task.owner, task.id);
    const recorded = managed && task.owner ? this.d.taskWorktree?.recordedHead?.(task.owner, task.id) : undefined;
    const details = managed ? `PR #${watch.pr} conflicts with origin's default branch. GitHub runs no CI on it. ` + (
      !recorded ? "Inspect the managed worktree record before continuing."
      : recorded !== watch.head ? `The managed worktree head is ${recorded.slice(0, 12)}. Retry the pending push with hub_task_done before preparing a merge.`
      : `The owner or conductor can call hub_task_merge {id: ${task.id}, action: "prepare"} at ${recorded.slice(0, 12)}. Resolve the listed files and call hub_task_done.`)
      : outcome === "conflicting" ? `PR #${watch.pr} conflicts with main; GitHub runs no CI on it; rebase onto main and push once.`
      : outcome === "missing-run" ? `PR #${watch.pr} has no observed CI run for this head; check Actions and trigger CI for the current head.`
      : watch.phase === "approved" && outcome === "passed" ? `PR #${watch.pr} is merge ready; required checks passed and no review thread is unresolved.`
      : outcome === "failed" ? `PR #${watch.pr} failed ${safeChecks?.length ? safeChecks.join(", ") : "a required check"}.` : "";
    const line = `ci_completed: ${label} ${outcome}${details ? `\n${details}` : ""}`;
    this.tellCi(watch, recipients, line);
    if (watch.phase === "review" && (outcome === "passed" || outcome === "incomplete")) await this.reofferHeldReview(task, watch);
  }

  /** The held review of this exact head and request, once: only while it is still the same reviewer, head and revision, and a fresh admission says it is ready. */
  private async reofferHeldReview(task: Task, watch: CiWatch): Promise<void> {
    const held = this.heldReviews.get(task.id);
    if (!held || held.head !== watch.head || task.reviewer !== held.reviewer || this.reviewRequestRevision(task) !== held.revision) return;
    this.heldReviews.delete(task.id); // once: a later hold needs a new head or a new request
    try {
      const admission = await this.reviewRequestAdmission(task, undefined, false, task.owner ?? USER);
      const current = this.d.board.get(task.id);
      if (!admission?.ready || !current || !this.ciWatchCurrent(watch) || current.reviewer !== held.reviewer || this.reviewRequestRevision(current) !== held.revision) return;
      this.releaseNotice(`task ${this.publicTitle(current)}: could not re-offer the held review to ${held.reviewer}`, () => this.sendReview(current, held.reviewer, "(Held earlier because exact-head CI was not green; it is green now.)", admission));
    } catch { /* still not ready: the hold notice already named why; a reviewer reassignment retries it */ }
  }

  /** Daemon shutdown: no watcher outlives the hub. */
  private readonly reviewerQuotaTimers = new Map<number, { key: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly reviewerQuotaRunning = new Set<number>();
  private reviewerQuotaStopped = false;
  private activeReviewerQuotaWait(task: Task): NonNullable<ReviewerHistory["reviewerQuotaWait"]> | undefined {
    const role = task.history[this.reviewRequestRevision(task) - 1];
    return task.state === "in_review" && task.reviewer === null && !this.isPii(task) && !this.manuallyNamedReviewer(task)
      && role?.reviewerQuotaWait?.created === task.created && role.reviewerQuotaWait.binding === this.queueReviewBinding(task)
      ? role.reviewerQuotaWait : undefined;
  }
  /** Host board-change hook: a changed head/incarnation/privacy/role cancels the old deadline immediately. */
  reviewQuotaTaskChanged(task: Task): void {
    const wait = this.activeReviewerQuotaWait(task), prior = this.reviewerQuotaTimers.get(task.id);
    const key = wait ? JSON.stringify([task.created, wait.binding, wait.since, wait.deadline, wait.resetAt, this.reviewRequestRevision(task)]) : undefined;
    if (prior?.key === key) return;
    if (prior) clearTimeout(prior.timer);
    this.reviewerQuotaTimers.delete(task.id);
    if (!wait || this.reviewerQuotaStopped || this.studyHold()) return;
    const now = this.d.now?.() ?? Date.now();
    const wake = wait.resetAt > now ? wait.resetAt : wait.resetAt + 60_000 > now ? wait.resetAt + 60_000 : wait.deadline;
    const timer = setTimeout(() => {
      if (this.reviewerQuotaTimers.get(task.id)?.key !== key) return;
      this.reviewerQuotaTimers.delete(task.id);
      void this.refreshReviewerQuotaWait(task.id).catch(() => {});
    }, Math.min(2_147_483_647, Math.max(0, Math.min(wait.deadline, wake) - now)));
    timer.unref?.(); this.reviewerQuotaTimers.set(task.id, { key: key!, timer });
  }
  /** Reading/reset signals and recovery release call this; no quota polling or native transport is added. */
  refreshReviewerQuotaWaits(): void {
    if (this.reviewerQuotaStopped || this.studyHold()) return;
    for (const task of this.d.board.list("in_review")) {
      this.reviewQuotaTaskChanged(task);
      if (this.activeReviewerQuotaWait(task)) void this.refreshReviewerQuotaWait(task.id).catch(() => {});
    }
  }
  private async refreshReviewerQuotaWait(id: number): Promise<void> {
    if (this.reviewerQuotaStopped || this.reviewerQuotaRunning.has(id) || this.studyHold()) return;
    this.reviewerQuotaRunning.add(id);
    try { await this.studyWrite(async () => {
      const before = this.d.board.get(id), wait = before && this.activeReviewerQuotaWait(before);
      if (!before || !wait) return;
      const revision = this.reviewRequestRevision(before), identity = JSON.stringify([before.created, wait.binding, wait.since, wait.deadline]);
      const valid = () => {
        const task = this.d.board.get(id), live = task && this.activeReviewerQuotaWait(task);
        return !this.reviewerQuotaStopped && !this.studyHold() && task && live && this.reviewRequestRevision(task) === revision
          && JSON.stringify([task.created, live.binding, live.since, live.deadline]) === identity ? task : undefined;
      };
      const task = valid(); if (!task) return;
      const next = this.d.board.update(task.id, HUB, "reviewer changed", { reviewer: USER }, "automatic reviewer routing ended; the person must review", {}, task.history.length);
      this.reviewQuotaTaskChanged(next);
      this.releaseNotice(`task ${this.publicTitle(next)}: reviewer quota wait ended; use ahub review ${next.id}`);
    }); } finally { this.reviewerQuotaRunning.delete(id); }
  }
  stopCiWatchers(): void { this.ciWatchers.stopAll(); this.heldReviews.clear(); this.reviewerQuotaStopped = true; for (const row of this.reviewerQuotaTimers.values()) clearTimeout(row.timer); this.reviewerQuotaTimers.clear(); }

  private reviewRequestRevision(task: Task): number {
    // Role changes fence older requests; bookkeeping appended after the request does not.
    return task.history.findLastIndex(entry => ["done", "reviewer changed", "reviewer unavailable"].includes(entry.event) || OWNERSHIP_EVENTS.has(entry.event)) + 1;
  }

  /** Host-only admission for a queued review after asynchronous native preparation. */
  reviewBindingCurrent(by: PeerId, id: number, binding: { head?: string; flowRevision?: number }): boolean {
    requireLocalTaskPeer(by);
    const task = this.d.board.get(id);
    return !!task && task.state === "in_review" && task.reviewer === by && !this.isPii(task)
      && this.reviewRequestRevision(task) === binding.flowRevision && this.reviewHead(task) === binding.head;
  }

  /** Host-only failure report, bound to the exact review request and its still-current child generation. */
  async retryReviewer(id: number, failedPeer: PeerId, failure: { head?: string; flowRevision?: number; cause: "start_failed" | "quota" | "no_verdict"; reason?: "review time cap" }, current: () => boolean, onReoffered?: () => void): Promise<Task> {
    requireLocalTaskPeer(failedPeer);
    if (!failure || !["start_failed", "quota", "no_verdict"].includes(failure.cause) || !/^[a-z][a-z0-9-]{0,63}$/.test(failedPeer) || !Number.isSafeInteger(failure.flowRevision) || failure.flowRevision! < 1 || failure.head !== undefined && (typeof failure.head !== "string" || text(failure.head) !== failure.head || Buffer.byteLength(failure.head) > 1200 || /\p{Cc}/u.test(failure.head))) throw new PreEffectToolRefusal("invalid reviewer failure binding");
    const valid = () => {
      const task = this.need(id, false, true);
      if (!current() || task.state !== "in_review" || task.reviewer !== failedPeer || this.reviewRequestRevision(task) !== failure.flowRevision || this.reviewHead(task) !== failure.head || this.isPii(task)) throw new PreEffectToolRefusal("reviewer failure is no longer current");
      return task;
    };
    const before = valid();
    await this.reviewRequestAdmission(before, undefined, true, before.owner ?? USER, undefined, () => { valid(); return true; });
    const task = valid();
    const note = `reviewer unavailable: ${failure.reason ?? failure.cause}; use ahub review ${task.id}`;
    const next = this.d.board.update(task.id, HUB, "reviewer unavailable", { reviewer: USER }, note, { reviewBlocked: true, reviewerFailure: { peer: failedPeer, cause: failure.cause, ...(failure.reason ? { reason: failure.reason } : {}), ...(failure.head ? { head: failure.head } : {}) } }, task.history.length);
    this.reviewQuotaTaskChanged(next);
    this.releaseNotice(`task ${this.publicTitle(next)}: former review request withdrawal incomplete`, () => this.withdrawRoleRequest(task, next, "reviewer"));
    this.releaseNotice(`task ${this.publicTitle(next)}: ${note}`, () => {
      this.d.notify(`task ${this.publicTitle(next)}: ${note}`);
      if (current() && this.reviewBindingCurrent(USER, next.id, { head: this.reviewHead(next), flowRevision: this.reviewRequestRevision(next) })) onReoffered?.();
    });
    return next;
  }

  private codeSymbolsRepository(task: Task) {
    try {
      const repository = this.repositories.scope(task.refs);
      if (task.sdlc?.repo && this.repositories.scope({ repo: task.sdlc.repo }).key !== repository.key) return undefined;
      return repository;
    } catch { return undefined; }
  }

  /** Read-time code advice uses this project's tree only; declared foreign or inconsistent scope is unknown. */
  memoryCodeEligible(task: Task): boolean {
    if (this.isPii(task)) return false;
    const repository = this.codeSymbolsRepository(task);
    return !!repository && repository.key === this.repositories.project.key && !this.repositories.mismatch(task.refs, task.plan);
  }

  /** Read-only host input for exists verification; private/foreign/stale observations supply nothing. `staged` is for prepareReviewBrief, which is handed the head a done is about to store while the board still holds the previous one. */
  memorySymbolCandidates(task: Task, staged = false): string[] | undefined {
    if (this.isPii(task) || !this.d.store) return undefined;
    const observed = this.observedCodeSymbols(task, staged);
    return observed?.state === "known" ? observed.symbols.map(symbol => symbol.id) : undefined;
  }

  /** Only current host observations and positive exists checks may anchor the completion note. */
  private completionMemorySymbols(task: Task): MemorySymbolNodes {
    const unknown: MemorySymbolNodes = { state: "unknown", nodes: [], unknown: 0, truncated: false };
    if (this.isPii(task) || !this.d.store) return unknown;
    const repository = this.codeSymbolsRepository(task);
    if (!repository || repository.key !== this.repositories.project.key) return unknown;
    const observed = publicTaskCodeSymbols(task.codeSymbols, this.reviewHead(task), repository.key, this.publicMetadataText);
    if (!observed || observed.state !== "known") return unknown;
    try {
      const verified = this.d.memorySymbolNodes?.(task);
      if (!verified) return unknown;
      const context = { cwd: this.d.cwd, project: this.d.store.project, repo: this.d.store.repo, deny: this.d.store.deny, allowed: this.publicMetadataText };
      const actual = new Set(observed.symbols.map(symbol => canonicalMemorySymbolNode(symbol.id, context)).filter(Boolean));
      const nodes = [...new Set(verified.nodes)].filter(node => actual.has(node) && canonicalMemorySymbolNode(node, context) === node).slice(0, MEMORY_SYMBOL_LIMIT);
      const complete = observed.complete && verified.state === "known" && nodes.length === verified.nodes.length;
      return { state: complete ? "known" : "unknown", nodes, unknown: verified.unknown, truncated: verified.truncated || nodes.length !== verified.nodes.length };
    } catch { return unknown; }
  }

  /** Host observations are saved only with an admitted transition, never by an optional read. */
  private observedCodeSymbols(task: Task, staged = false) {
    if (this.isPii(task) || !task.refs.commit) return undefined;
    const repository = this.codeSymbolsRepository(task);
    // ponytail: the brief analyzes the validated project execution root. Foreign repositories stay unknown
    // until the brief carries independent repository provenance; a model's refs.repo cannot supply that proof.
    if (!repository || repository.key !== this.repositories.project.key) return undefined;
    try {
      const brief = this.d.reviewBrief?.(task, staged);
      const observation = brief && !("unavailable" in brief) ? buildTaskCodeSymbols(brief, repository.key, this.publicMetadataText) : undefined;
      // A resolved short ref or a stale provider result is unknown advice, never a reason to refuse done.
      return observation?.head === task.refs.commit ? observation : undefined;
    } catch { return undefined; } // Optional metadata never costs the admitted result.
  }

  /** #520: the rendered review brief of a non-PII task's commit, or why there is none; empty without a commit. */
  briefText(task: Task): string {
    if (this.isPii(task)) return "";
    const approval = approvalText(approvalBinding(task));
    const spec = this.currentSpecReport(task);
    // #1645 T4: the tier belongs in the brief the reviewer reads, and it survives a brief that cannot be built, because it comes from the receipt
    // rather than from the worktree. It is derived at the head the tier itself names, so the line never describes a head the filing did not classify.
    const view = this.riskViewFor(task, task.sdlc?.risk?.head);
    const risk = view ? riskLine(view) : undefined;
    // `withRisk` is false on the path that puts the same line inside the brief, so a request never carries it twice.
    const prefix = (brief: string, withRisk = true) => [approval, withRisk && risk ? risk : "", spec ? renderSpecTaskReport(spec) : "", brief].filter(Boolean).join("\n");
    if (!task.refs.commit) return prefix("");
    try {
      const brief = this.d.reviewBrief?.(task);
      if (!brief) return prefix("");
      return prefix("unavailable" in brief ? `Review brief unavailable: ${brief.unavailable}.` : sanitize(renderReviewBrief({ ...brief, ...(risk ? { risk } : {}) })), false);
    } catch { return prefix("Review brief unavailable: it could not be built."); }
  }

  async review(by: PeerId, id: unknown, verdict: unknown, note?: string, unmet?: unknown, head?: unknown, coverage?: unknown, findings?: unknown, securityPass?: unknown, hostAuthority?: { [HOST_AREV_VERDICT]: ArevVerdict }): Promise<Task & { reopenedWithoutReason?: string[] }> {
    if (by !== USER && hasReviewAnchorInput(findings)) {
      try { this.d.onReviewObserverInput?.(by); }
      catch { throw new PreEffectToolRefusal("the anchored review input could not be privately scoped; retry after ordinary new input"); }
    }
    const arevVerdict = by === AREV_REVIEWER ? hostAuthority?.[HOST_AREV_VERDICT] : undefined;
    const evidenceObserverExcluded = this.observerExcluded(by);
    const requestCheck = this.requestCheck(by);
    if (typeof id !== "number" && !(typeof id === "string" && /^\s*\d+\s*$/.test(id))) this.need(id, false, true);
    const authority = by === USER ? undefined : this.d.reviewAuthority?.(by, Number(id));
    const instruction = instructedExecution.getStore();
    const directed = instruction?.taskOperation?.op === "review" ? instruction.taskOperation : undefined;
    if (directed && (directed.board !== this.d.board || directed.taskId !== id || instruction?.peer !== by || by === USER
      || directed.verdict !== verdict || !directed.head || directed.head !== head
      || [note, unmet, coverage, findings, securityPass, hostAuthority].some(value => value !== undefined)))
      throw new PreEffectToolRefusal(`review does not match the instruction. Check ahub task show ${directed.taskId} and request a fresh instruction`);
    let findingGuard: ((task: Task) => void) | undefined;
    // #520: what the coverage was checked against, pinned through every await: the commit and the lifecycle receipt (the
    // inherited reviewedHead lives there).
    let covered: { commit: string | undefined; receipt: string; target?: string; head: string } | undefined;
    let ledgerCoverageGap: string[] | undefined;
    const list = (paths: string[]) => `${paths.slice(0, 20).join(", ")}${paths.length > 20 ? ", ..." : ""}`;
    const refuseInstructedReview = (reason: string, review: NonNullable<typeof directed>): never => {
      throw new PreEffectToolRefusal(
        `${reason} The receipt is spent and no verdict was recorded. After checking the head, the person can run this in a terminal:\n\n\`\`\`sh\ncd ${shellQuote(this.d.cwd)} && ahub review ${review.taskId} ${review.verdict} --head ${review.head}\n\`\`\``);
    };
    const refuseCoverageGap = (gap: string[]): never => {
      if (directed) refuseInstructedReview("This review requires coverage that an instructed verdict cannot supply.", directed);
      throw new PreEffectToolRefusal(`coverage: ${gap.length} reviewable path(s) of the review brief are not accounted for: ${list(gap)}. Pass coverage {reviewed, skipped: [{path, reason}]}.`);
    };
    // #1646: the reviewer's checkout at this verdict, read from the brief's own files; absent when it could not be read.
    let checkout: ReviewCheckoutEvidence | undefined;
    let conformanceIdentity: string | undefined;
    let reviewRound: number | undefined;
    let withdrawalRevision: number | undefined;
    const before = this.need(id, false, true);
    const reviewObserverTurn = this.reviewObserverTurn(by, before.id);
    const withdrawing = !arevVerdict && before.state === "approved" && verdict === "changes_requested";
    const valid = (): Task => {
      requestCheck();
      const refused = authority?.();
      if (refused) throw new PreEffectToolRefusal(refused); // rechecked after every await, right before each write
      const t = this.need(id, false, true);
      if (withdrawalRevision !== undefined && t.history.length !== withdrawalRevision) throw new PreEffectToolRefusal(`task #${t.id}: approval changed during withdrawal`);
      if (reviewRound !== undefined && this.reviewRequestRevision(t) !== reviewRound) throw new PreEffectToolRefusal(`task #${t.id}: review request changed during the verdict; review the new head`);
      if (covered && (t.refs.commit !== covered.commit || JSON.stringify(t.sdlc ?? null) !== covered.receipt)) throw new PreEffectToolRefusal(`task #${t.id}'s commit or lifecycle receipt changed during the verdict: review the new head`);
      if (covered?.target && covered.target !== JSON.stringify(this.reviewTarget(t, covered.head))) throw new PreEffectToolRefusal(`PR target changed during the verdict. Run ahub review brief ${t.id} and check coverage again.`);
      if (directed) {
        requireLocalTaskPeer(by);
        if (!instruction?.active || conductorPeer(this.d.roles) !== by || !t.owner || t.owner === by || t.owner === USER
          || t.reviewer !== USER || this.isPii(t) || t.state !== "in_review" || t.history.length !== directed.revision || t.refs.commit !== directed.head)
          throw new PreEffectToolRefusal(`the instructed review is no longer current. Check ahub task show ${t.id} before requesting a new verdict`);
        instruction.current();
      } else if (!arevVerdict) this.mine(t, by, "reviewer", true);
      else if (this.isPii(t) || this.reviewHead(t) !== arevVerdict.head) throw new PreEffectToolRefusal(`Review head or privacy changed. Check hub_task_show {id: ${t.id}} before retrying.`);
      if (verdict !== "approved" && verdict !== "changes_requested") throw new PreEffectToolRefusal('verdict must be "approved" or "changes_requested"');
      if (t.state !== (withdrawing ? "approved" : "in_review")) throw new PreEffectToolRefusal(`task #${t.id} is ${t.state}: cannot move to ${verdict} before its owner calls hub_task_done`);
      if (conformanceIdentity !== undefined && conformanceIdentity !== this.planIdentity(t)) throw new PreEffectToolRefusal("plan conformance identity changed during verdict");
      if (t.sdlc?.merge?.state === "merged") throw new PreEffectToolRefusal(`task #${t.id}: PR is merged`);
      findingGuard?.(t);
      return t;
    };
    if ((this.d.sdlc?.config().mode ?? "off") !== "off") conformanceIdentity = this.planIdentity(valid());
    const items = textList(unmet);
    if (items.length) note = `${note ?? ""}\nUnmet: ${items.join("; ")}`.trim();
    // #520, #2013: enforce and ledger-bound advise approvals require full coverage of the review brief.
    const mode = this.d.sdlc?.config().mode ?? "off";
    const initial = valid(), suppliedFindings = findings !== undefined;
    reviewRound = this.reviewRequestRevision(initial);
    if (withdrawing) withdrawalRevision = initial.history.length;
    if (withdrawing) { await this.unmergedForReopen(initial, valid); valid(); }
    let parsed: ReviewFinding[];
    try { parsed = parseReviewFindings(findings, { person: by === USER, maxNits: this.d.sdlc?.config().maxNits ?? DEFAULT_MAX_NITS, contract: mode === "off" ? "off" : "required", reopenReason: true }); }
    catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid structured findings"); }
    // #1403 A2: the field exists only under an enabled lifecycle (off neither advertises nor accepts it), and only on a verdict that can carry it. Validated before any board effect.
    let securityRecord: SecurityPassRecord | undefined;
    if (securityPass !== undefined) {
      if (mode === "off") throw new PreEffectToolRefusal("security_pass is not available: the lifecycle is off (set sdlc.mode to advise or enforce in .agenthub/sdlc.toml)");
      try { securityRecord = parseSecurityPass(securityPass); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid security_pass"); }
    }
    const anchorPrivacy = new Map(parsed.flatMap(item => item.anchor ? [[item.anchor.path, this.reviewPathPrivate(item.anchor.path)] as const] : []));
    try { parsed = parsed.map(item => item.anchor && anchorPrivacy.get(item.anchor.path) ? { ...item, anchor: privateReviewAnchor(item.anchor) } : item); }
    catch { throw new PreEffectToolRefusal("private finding path needs an existing lineRange or structural selector; remove quoted selectors and retry"); }
    const observerExcluded = evidenceObserverExcluded || reviewObserverTurn || parsed.some(item => item.anchor !== undefined);
    // #852 AC3 (amended): a code-scope reviewer's changes_requested is recorded after the applicable coverage gate passes. Without an open structured finding it is
    // evidence-only: it does not count toward rejections or escalation, the task returns to its owner as usual, and the conductor gets one ids-only
    // notice. The rule is structural (a finding with disposition open), never a reading of the unmet text.
    const codeScope = by !== USER && this.d.reviewScope?.(by) === "code";
    const evidenceOnly = codeScope && verdict === "changes_requested" && !parsed.some(finding => finding.disposition === "open");
    const resolvedHead = this.ownerReviewHead(initial) ?? this.findingHead(initial);
    let findingHead = resolvedHead;
    if (head !== undefined) {
      try { findingHead = sdlcReceipt({ reviewedHead: head }, initial.sdlc, this.d.sdlc?.config() ?? sdlcConfig(undefined)).reviewedHead; }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid finding head"); }
    }
    const report: ReviewFindingSet | undefined = suppliedFindings ? { ...(findingHead ? { head: findingHead } : {}), items: parsed } : undefined;
    const settledReopens = parsed.flatMap(item => {
      if (item.disposition !== "open") return [];
      const previous = initial.history.findLast(entry => entry.reviewFindings?.items.some(finding => finding.id === item.id));
      const disposition = previous?.reviewFindings?.items.find(finding => finding.id === item.id)?.disposition;
      return previous && (disposition === "false_positive" || disposition === "accepted")
        ? [{ item, disposition, by: previous.by, reported: !!previous.reportedAcceptance }] : [];
    });
    const missingReopenReason = settledReopens.filter(entry => !entry.item.reopen_reason);
    const proposedSets = (task: Task) => [...this.reviewFindingSets(task), ...(report ? [report] : [])];
    if (head !== undefined || suppliedFindings || this.reviewFindingSets(initial).length) {
      const identity = (task: Task) => JSON.stringify({ owner: task.owner, reviewer: task.reviewer, commit: task.refs.commit, receipt: task.sdlc, resolvedHead: this.findingHead(task), private: this.isPii(task), findings: this.reviewFindingSets(task) });
      const original = identity(initial);
      findingGuard = task => {
        if ([...anchorPrivacy].some(([path, privatePath]) => this.reviewPathPrivate(path) !== privatePath)) throw new PreEffectToolRefusal("review path privacy changed; refresh the task review and retry");
        if (identity(task) !== original) throw new PreEffectToolRefusal("task review identity, privacy or findings changed during the verdict; review current work again");
        if (by !== USER && suppliedFindings && this.d.privateTurn?.(by) && !this.isPii(task)) throw new PreEffectToolRefusal("structured review of ordinary work is unavailable during a private turn");
        if (parsed.filter(item => item.severity === "nit").length > (this.d.sdlc?.config().maxNits ?? DEFAULT_MAX_NITS)) throw new PreEffectToolRefusal("review nit cap exceeded");
        if (report?.items.length && !report.head && this.d.sdlc?.config().mode === "enforce") throw new PreEffectToolRefusal("a finding report requires a resolvable full reviewed head in enforce");
        if (this.d.sdlc?.config().mode === "enforce" && missingReopenReason.length) {
          const settled = missingReopenReason.map(({ item, disposition, by, reported }) =>
            item.id + " (" + disposition + " by " + (reported ? "the person, recorded by " + by : by === USER ? "the person" : by) + ")").join(", ");
          throw new PreEffectToolRefusal(`Settled findings need a reason to reopen: ${settled}. Re-file hub_review with reopen_reason on each finding or omit those findings.`);
        }
        const current = findingsForHead(proposedSets(task), findingHead);
        if (current.length > 64) throw new PreEffectToolRefusal("one reviewed head supports at most 64 distinct finding IDs");
        if (verdict === "approved" && this.d.sdlc?.config().mode === "enforce" && findingTally(current).openImportant) throw new PreEffectToolRefusal("approval blocked: open important review findings on this head");
      };
      findingGuard(initial);
    }
    // A Tasks without a brief provider (library use; the daemon always has one) has no coverage gate.
    // #2020: a changes_requested verdict takes the same brief to refuse a verdict that accounts for none of it; only an approval takes the other coverage gates.
    let coverageUnknown = false;
    if ((verdict === "approved" || verdict === "changes_requested") && by !== USER && mode !== "off" && this.d.reviewBrief) {
      const approving = verdict === "approved";
      const t = valid(), enforce = mode === "enforce" && approving;
      // Code work (a commit, branch or PR) needs a brief; work with none of them is exempt and has nothing to account for.
      const code = !this.isPii(t) && !!(t.refs.commit || t.refs.branch || t.sdlc?.pr);
      // The commit under review: the task's, else the head the verdict names, else the lifecycle receipt's.
      const commit = t.refs.commit ?? (typeof head === "string" ? head : undefined) ?? t.sdlc?.reviewedHead ?? t.sdlc?.localHead;
      const brief: ReviewBrief | { unavailable: string } | undefined = !code ? undefined
        : !commit ? { unavailable: "the task links a branch or PR but names no commit" }
        : this.d.reviewBrief({ ...t, refs: { ...t.refs, commit } }) ?? { unavailable: "the review brief could not be built" };
      if (brief && "unavailable" in brief) {
        // An unknown inventory is never an empty one.
        if (enforce && directed) refuseInstructedReview(`The review brief is unavailable (${brief.unavailable}).`, directed);
        if (enforce) throw new PreEffectToolRefusal(`coverage: the review brief is unavailable (${brief.unavailable}); an approval needs a complete brief of the task's commit`);
        note = `${note ?? ""}\nCoverage unknown: the review brief is unavailable (${brief.unavailable})`.trim();
        coverageUnknown = true; // #2020: no AREV record is written with coverage the hub could not check
      } else if (brief) {
        // One head: the brief's, the task's commit, and the head the verdict names or inherits from an earlier review (with a
        // PR, the lifecycle gate binds that head to the PR's).
        const effective = typeof head === "string" ? head : t.sdlc?.reviewedHead;
        if (effective !== undefined && effective !== brief.head && enforce) throw new PreEffectToolRefusal(`coverage: the verdict ${typeof head === "string" ? "names" : "inherits"} head ${effective}, but the review brief is for ${brief.head} (the commit under review)`);
        // The commit and the lifecycle receipt are pinned for a rejection too: the coverage it records is checked against them.
        covered = { commit: t.refs.commit, receipt: JSON.stringify(t.sdlc ?? null), head: brief.head, target: JSON.stringify(this.reviewTarget(t, brief.head)) };
        if (approving) checkout = this.checkoutEvidence(brief, by);
        const gap = coverageGap(brief, coverage);
        if (gap.length) {
          // #2020: in every lifecycle mode a verdict that accounts for none of the brief's paths is refused before any effect.
          if (enforce || gap.length === brief.reviewable.length) refuseCoverageGap(gap);
          if (approving && !brief.ledgerSkipsPrivatePaths) ledgerCoverageGap = gap;
          note = `${note ?? ""}\nCoverage gap (${gap.length}): ${list(gap)}`.trim();
        }
      }
    }
    if (head !== undefined && resolvedHead && findingHead !== resolvedHead) throw new PreEffectToolRefusal(`task #${initial.id}: supplied review head ${findingHead} differs from recorded task head ${resolvedHead}; owner must re-file hub_task_done with refs.commit set to the supplied full SHA before review`);
    // The PII screen reads the note of a review that passes these checks (issue #198); they run again after it.
    // The configured PII screen sees reviewer prose and anchor metadata, but never immutable source selectors or projection content.
    const screenFindings = parsed.map(({ anchor, ...finding }) => ({ ...finding, ...(anchor ? { anchor: {
      path: anchor.path, ...(anchor.side ? { side: anchor.side } : {}), ...(anchor.contentHash ? { contentHash: anchor.contentHash } : {}),
      ...(anchor.projection ? { projection: anchor.projection } : {}),
    } } : {}) }));
    const withheld = evidenceObserverExcluded || await this.withholds("review note", parsed.length ? JSON.stringify({ note, findings: screenFindings }) : note, valid())
      || parsed.length > 0 && !this.findingTextAllowed(initial, parsed)
      || !!arevVerdict && !this.nameable(note ?? "");
    let task = valid();
    let reviewedHead: string | undefined;
    if (head !== undefined) {
      const checked = sdlcReceipt({ reviewedHead: head }, task.sdlc, this.d.sdlc?.config() ?? sdlcConfig(undefined));
      reviewedHead = checked.reviewedHead;
    }
    const checkLedgerCoverage = (current: Task) => {
      if (ledgerCoverageGap && this.canRecordInLedger(current, by, findingHead ?? reviewedHead, withheld || reviewObserverTurn)) {
        refuseCoverageGap(ledgerCoverageGap);
      }
    };
    checkLedgerCoverage(task);
    // #2143: the ledger is what the next round reads, so an open finding it cannot describe is refused before any write.
    const ledgerHead = findingHead ?? reviewedHead;
    if (by !== AREV_REVIEWER && this.canRecordInLedger(task, by, ledgerHead, withheld || reviewObserverTurn)) {
      const unnamed = this.d.undescribedFindings?.(task, { head: ledgerHead, ...(task.sdlc?.pr !== undefined ? { pr: task.sdlc.pr } : {}), findings: parsed }) ?? [];
      if (unnamed.length) throw new PreEffectToolRefusal(`open findings need a rationale that says what is wrong: ${unnamed.join(", ")}. The AREV ledger of this review has no earlier description of them. Re-file hub_review with a rationale on each.`);
    }
    // #509a: an approval binds the bytes that were delivered. The files are read again now: unchanged, their hashes go on the approval; changed,
    // missing or unreadable, a reviewer's approval is refused before any write, and the person may approve the files as they are, saying so.
    let boundDeliverables: DeliverableRecord[] | undefined;
    if (verdict === "approved") {
      const delivered = latestDeliverables(task.history);
      if (delivered) {
        const identity = JSON.stringify(delivered);
        const checks = await this.checkRecords(delivered, task);
        task = valid();
        if (JSON.stringify(latestDeliverables(task.history)) !== identity) throw new PreEffectToolRefusal("the task's deliverables changed during the verdict; review the current work again");
        const drift = checks.filter(check => check.state !== "unchanged");
        if (!drift.length) boundDeliverables = delivered;
        else {
          const text = drift.map(check => `${check.record.id} (${check.state})`).join(", ");
          if (by !== USER) throw new PreEffectToolRefusal(`deliverable changed since it was delivered: ${text}; ask its owner to call hub_task_done again so the current files are reviewed, or a person may approve them as they are`);
          // The person approves what is on disk now: those bytes are measured and bound, and the verdict says the files had moved.
          boundDeliverables = await this.hashClaims(delivered.map(record => ({ path: record.path!, format: record.format, ...(record.version !== undefined ? { version: record.version } : {}) })), task, true);
          task = valid();
          note = `${note ?? ""}\nApproved with the deliverable files changed since delivery: ${text}`.trim();
        }
      }
    }
    if (verdict === "approved" && this.d.sdlc && this.d.sdlc.config().mode !== "off") {
      this.evalRecords.delete(task.id);
      await this.lifecycleGate(task, "approval", reviewedHead, proposedSets(task), undefined, securityRecord && { ...securityRecord, head: reviewedHead ?? findingHead }); task = valid();
      const record = this.evalRecords.get(task.id); this.evalRecords.delete(task.id);
      if (record) note = `${note ?? ""}\n${record}`.trim();
      // #1645 T3, AC3: the tier's own minimum, at the verdict and beside the security pass, before any board write. `enforce` refuses, naming the
      // card that satisfies it; `advise` puts the same line in the verdict's note and allows the approval. The continuation is written here rather
      // than beside the rule in `risk-tier.ts`, because `scripts/refusal-inventory.ts` reads a command only from the site that throws it.
      // No `[risk]` table and no tier for this head are both `undefined`, so AC4 keeps today's verdicts byte for byte.
      const risk = this.riskViewFor(task, reviewedHead ?? findingHead ?? this.findingHead(task));
      if (risk && risk.minimum.verifier && !risk.verifier) {
        const line = riskLine(risk);
        // The card is identified by the head it verified, so the continuation names the branch when the filing recorded one and the repository when
        // it did not, which is also how `riskVerifier` finds a card for a task filed without `refs.branch`.
        const where = [...(risk.branch ? [`refs.branch ${risk.branch}`] : risk.repo ? [`refs.repo ${risk.repo}`] : []), `refs.commit ${risk.head}`].join(", ");
        if (this.d.sdlc.config().mode === "enforce") throw new PreEffectToolRefusal(`${line}; a high task needs a verifier card by another peer at this head, so call hub_task_propose (class test, ${where}), have a peer other than the implementer complete it, then approve again`);
        note = `${note ?? ""}\n${line}`.trim();
      }
    } else if (!directed && verdict === "approved" && this.d.sdlc?.config().mode === "off" && this.d.sdlc?.gh && task.sdlc?.repo && task.sdlc.pr
      && this.ownerReviewHead(task) && !this.isPii(task)) {
      const expected = reviewedHead ?? this.ownerReviewHead(task) ?? this.findingHead(task);
      const currentHead = await this.currentPrHeadForReview(task, valid);
      task = valid();
      if (expected && currentHead && currentHead !== expected) throw this.reviewHeadMoveRefusal(task.id, expected, currentHead);
    }
    let candidate: Extract<CandidateInput, { kind: "fail" }> | undefined;
    if (!observerExcluded && verdict === "changes_requested" && !evidenceOnly && items.length && this.d.candidates && !withheld && !this.isPii(task) && !this.d.privateTurn?.(by)) {
      const input: CandidateInput = { project: this.d.store?.project ?? this.d.project, kind: "fail", approach: this.publicTitle(task), symptom: items.join("\n"),
        cause: "unknown: review unmet items do not establish a cause", retryWhen: "unknown: a person must review the unmet items before accepting",
        evidenceRefs: [`task:${task.id}`, `reviewed-head:${reviewedHead ?? task.refs.commit ?? "unknown"}`] };
      const context = JSON.stringify({ title: task.title, detail: task.detail, refs: task.refs, plan: task.plan, signals: task.signals });
      const payload = JSON.stringify({ input, note, context });
      const cleared = this.candidateTextAllowed(payload, task) && !await this.withholds("review note", payload, task);
      task = valid();
      if (cleared && context === JSON.stringify({ title: task.title, detail: task.detail, refs: task.refs, plan: task.plan, signals: task.signals })) candidate = input; // Async screening cannot authorize a verdict under an obsolete role/state.
    }
    if (withdrawing) { await this.unmergedForReopen(task, valid); task = valid(); }
    if (directed && task.sdlc?.pr) {
      const current = await this.currentPrHeadForReview(task, valid);
      task = valid();
      if (current !== directed.head) throw this.reviewHeadMoveRefusal(task.id, directed.head, current);
    }
    // Reopening, escalation and dependent releases are ordinary hub effects after the single instructed write.
    const finishInstruction = () => {
      if (directed && instruction) { instruction.active = false; delete instruction.taskOperation; }
    };
    const pii = this.isPii(task);
    const reviewContext = by === USER ? undefined : this.d.reviewContext?.(by, task.id);
    const poolRequest = task.history.findLast(entry => ["done", "reviewer changed", "reviewer unavailable"].includes(entry.event));
    const family = by === USER ? undefined : (this.d.adapterCatalog?.familyOf ?? familyOf)(by, this.d.instances?.());
    const reviewerFamily = poolRequest?.reviewerFamily === family ? family : undefined;
    const reviewerReason = reviewerFamily ? poolRequest?.reviewerReason : undefined;
    // #507b: unmet items that start with a recorded criterion id name that criterion. The ids come from the checklist on the board as it is at this
    // write (the `task` just rechecked by valid()), never from the caller; a PII task carries none, its checklist being private.
    const unmetCriteria = pii ? [] : unmetCriteriaIds(items, checklistOf(task.sdlc));
    const commit = (write: () => Task) => commitArevReview(this, arevVerdict, id => withheld || !this.candidateTextAllowed(id, task), write);
    const flag = { ...(findingHead ? { reviewedHead: findingHead } : {}), ...(checkout ? { checkout } : {}), ...this.planObservation(task), withheld: withheld || undefined, ...(report ? { reviewFindings: report } : {}), ...(securityRecord && !pii ? { securityPass: { ...securityRecord, ...((reviewedHead ?? findingHead) ? { head: (reviewedHead ?? findingHead)! } : {}) } } : {}), ...(unmetCriteria.length ? { unmetCriteria } : {}), ...(boundDeliverables ? { deliverables: boundDeliverables } : {}), ...(reviewContext ? { reviewContext } : {}), ...(codeScope ? { reviewScope: "code" as const } : {}), ...(evidenceOnly ? { evidenceOnly: true as const } : {}), ...(reviewerFamily ? { reviewerFamily } : {}), ...(reviewerReason ? { reviewerReason } : {}) };
    const lifecycleOn = (this.d.sdlc?.config().mode ?? "off") !== "off";
    const reopenedWithoutReason = lifecycleOn ? missingReopenReason.map(({ item }) => item.id) : [];
    const acceptedReopens = settledReopens.filter(entry => entry.disposition === "accepted" && entry.item.reopen_reason);
    const notifyAcceptedReopens = () => {
      if (!lifecycleOn || !acceptedReopens.length) return;
      const details = pii || withheld || observerExcluded ? String(acceptedReopens.length) + " previously accepted findings"
        : acceptedReopens.map(({ item }) => item.id).join(", ");
      const recorders = pii || withheld || observerExcluded ? [] : [...new Set(acceptedReopens.filter(entry => entry.reported).map(entry => entry.by))];
      this.releaseNotice(`task #${task.id}: reopened ${details} after person acceptance${recorders.length ? " recorded by " + recorders.join(", ") : ""}`);
    };
    const result = (saved: Task) => reopenedWithoutReason.length
      ? { ...saved, reopenedWithoutReason } : saved;
    if (verdict === "approved") {
      checkLedgerCoverage(task);
      // #2315: the record is written before the board says approved, so a contract-4 core refusing it refuses the verdict: the reviewer is told
      // what to file and the task stays in review, never approved with no record behind it.
      try {
        this.recordInLedger(task, by, "approved", findingHead ?? reviewedHead, parsed, items, coverage, withheld || evidenceObserverExcluded || reviewObserverTurn, coverageUnknown);
      } catch (error) {
        if (!(error instanceof LedgerRefusal)) throw error;
        throw new PreEffectToolRefusal(`the approval is not on the board: ${error.message}; answer the ids it names, then file the verdict again with hub_review`);
      }
      const capacity = this.capacityBefore(task);
      this.heldReviews.delete(task.id);
      const next = commit(() => this.d.board.update(task.id, by, "approved", { state: "approved", ...(arevVerdict ? { reviewer: by } : {}), rejections: 0, ...(reviewedHead && task.sdlc ? { sdlc: { ...task.sdlc, reviewedHead, stage: lifecycleStage(this.d.sdlc?.config() ?? sdlcConfig(undefined), "merge") } } : {}) }, note, flag));
      finishInstruction();
      this.watchCi(next);
      notifyAcceptedReopens();
      this.recordConsideredAfter(next, parsed.filter(finding => finding.disposition === "false_positive"), "review", findingHead ?? reviewedHead);
      this.settleTriage(next);
      // #554 H4a: the first verdict is the task-model observation's outcome label; the count stays on the board.
      void this.d.taskModelSettled?.(next.id, { accepted: true, rejections: task.rejections });
      this.writePlannerNotices(next, capacity, next.state === "approved");
      if (next.owner) {
        this.d.board.recordOutcome(next.owner, next.class, true);
        this.d.board.recordReview({ implementer: next.owner, reviewer: by, class: next.class, kind: "approved", task: next.id });
        // Changes requested on this owner's work and the redo passed: those reviews caught something.
        for (const r of this.requestedChanges(task)) {
          this.d.board.recordReview({ implementer: next.owner, reviewer: r, class: next.class, kind: "caught", task: next.id });
        }
      }
      this.note(next, by, "decision", `Task #${next.id} approved by ${by}: ${next.title}${observerExcluded ? "" : `\n${note ?? ""}`}`, withheld);
      this.settleMemory(next);
      this.releaseNotice(`task ${this.publicTitle(next)}: could not tell ${next.owner ?? "its owner"} it was approved`, () =>
        this.tell(next, `Task #${next.id} approved by ${by}.${note ? ` ${this.screen(next, note, "review note", next.owner, withheld)}` : ""}`, pii, "owner", observerExcluded));
      await this.releaseDependents(next);
      this.autoMerge(next, this.mirrorVerdict(next, by, "approved", reviewedHead ?? next.sdlc?.reviewedHead, note, withheld || observerExcluded));
      // A proposal storage failure cannot roll back the saved verdict; another matching verdict retries it.
      this.releaseNotice(`task #${next.id}: review saved but recurring-finding proposal unavailable`, () => this.proposeRecurringFindings(next, by, parsed, withheld));
      this.releaseNotice(`task #${next.id}: review saved but finding follow-up proposal unavailable`, () => this.proposeFindingFollowUps(next, by, withheld));
      this.releaseNotice(`task #${next.id}: review saved but recurring-criterion proposal unavailable`, () => { this.proposeCriterionCandidates(next, by, withheld); this.proposeRemovalCandidates(by, withheld); });
      return result(next);
    }
    this.heldReviews.delete(task.id);
    let rounds: HubRounds | undefined = arevVerdict?.rounds && { ...arevVerdict.rounds, record: arevVerdict.record };
    const stop = evidenceOnly ? undefined : stopDecision(task, rounds);
    const saveRejection = () => {
      const row = this.d.board.update(task.id, by, "changes_requested", { state: "changes_requested", ...(arevVerdict ? { reviewer: by } : {}), rejections: evidenceOnly ? task.rejections : task.rejections + 1 }, note, flag, task.history.length, undefined, undefined, stop);
      finishInstruction();
      if (arevVerdict || !this.d.reviewLedger) return row;
      rounds = this.recordInLedger(row, by, "changes_requested", findingHead ?? reviewedHead, parsed, items, coverage, withheld || evidenceObserverExcluded || reviewObserverTurn, coverageUnknown);
      const decision = evidenceOnly ? undefined : stopDecision(row, rounds);
      return decision ? this.d.board.update(row.id, HUB, "review stopped", {}, undefined, {}, row.history.length, undefined, undefined, decision) : row;
    };
    const rejected = commit(() => !arevVerdict && this.d.reviewLedger ? this.d.board.reviewTransition(saveRejection) : saveRejection());
    if (rounds && !activeReviewStop(task) && activeReviewStop(rejected)) this.askPersonForRounds(rejected, rounds);
    // #554 H4a: an evidence-only verdict is not a rejection, so it never labels the observation.
    if (!evidenceOnly) void this.d.taskModelSettled?.(rejected.id, { accepted: false, rejections: rejected.rejections });
    this.watchCi(rejected);
    notifyAcceptedReopens();
    this.recordConsideredAfter(rejected, parsed.filter(finding => finding.disposition === "false_positive"), "review", findingHead ?? reviewedHead);
    void this.mirrorVerdict(rejected, by, "changes_requested", reviewedHead ?? rejected.sdlc?.reviewedHead, note, withheld || observerExcluded);
    if (!evidenceOnly) this.releaseNotice(`task #${rejected.id}: review saved but recurring-finding proposal unavailable`, () => this.proposeRecurringFindings(rejected, by, parsed, withheld));
    if (!evidenceOnly) this.releaseNotice(`task #${rejected.id}: review saved but recurring-criterion proposal unavailable`, () => { this.proposeCriterionCandidates(rejected, by, withheld); this.proposeRemovalCandidates(by, withheld); });
    if (!observerExcluded && candidate && !pii && !this.d.privateTurn?.(by) && this.candidateTextAllowed(JSON.stringify({ candidate, refs: rejected.refs, plan: rejected.plan }), rejected)) {
      try { this.d.memoryCheck?.(); this.d.candidates?.put({ ...candidate, evidenceRefs: [...candidate.evidenceRefs, `review:${rejected.id}:${rejected.history.length}`] }, "public"); } catch { /* a saved review remains authoritative if the optional sidecar fails */ }
    }
    this.cohorts.withdraw(rejected.id); // open again: its done intent no longer counts (issue #107)
    // Evidence-only is not a verdict on the owner's work: no failed outcome, no contradiction of an earlier approval, and no escalation count.
    if (rejected.owner && !evidenceOnly) this.d.board.recordOutcome(rejected.owner, rejected.class, false);
    if (!evidenceOnly) this.contradict(rejected);
    this.note(rejected, by, "decision", `Task #${rejected.id} changes requested by ${by}: ${rejected.title}${observerExcluded ? "" : `\n${note ?? ""}`}`, withheld);
    if (evidenceOnly) this.tellConductorEvidenceOnly(rejected, by);
    if (withdrawing) {
      this.releaseNotice(`task ${this.publicTitle(rejected)}: could not tell its owner the approval was withdrawn`, () =>
        this.tell(rejected, `Task #${rejected.id}: ${by} withdrew approval and requests changes. Review the findings, then call hub_task_done with the updated head.`, pii));
      return result(rejected);
    }
    // #1983: arev's stop signal (stop_after changes_requested heads, the last two each naming a new blocking id) replaces moving the task to another peer:
    // the person decides a redesign, a narrower spec or a split. Until the person acts, `tasks.escalate_after` does not move this task.
    if (!evidenceOnly && activeReviewStop(rejected)) {
      const held = this.d.board.update(rejected.id, HUB, "reopened", { state: "in_progress" });
      this.releaseNotice(`task ${this.publicTitle(held)}: could not tell ${held.owner ?? "its owner"} changes were requested`, () =>
        this.tell(held, `Task #${held.id}: ${by} requests changes.${note ? ` ${this.screen(held, note, "review note", held.owner, withheld)}` : ""} The review rounds have stopped converging, so the person was asked to choose a redesign, a narrower spec or a split. Do not keep patching: fix only what the person decides, then call hub_task_done.`, pii, "owner", observerExcluded));
      return result(held);
    }
    if (!evidenceOnly && rejected.rejections >= (this.d.escalateAfter?.() ?? ESCALATE_AFTER)) {
      let moved: Task;
      try {
        moved = await this.escalate(HUB, rejected.id, `${rejected.rejections} consecutive changes_requested`, "rejections");
      } catch (e) {
        // The verdict is saved. If the escalation's move was saved too, only its delivery is unconfirmed, and the
        // error carries the saved task (#297); the console notice was printed where the error was thrown. The
        // reviewer gets the saved task back, never a failed tool call (#276). Anything else (the task closed
        // meanwhile (#254), a failed board write, a superseded move) still throws. assignOwner keeps throwing for
        // the ready offer's retry (#231).
        if (!(e instanceof AssignmentUndeliveredError)) throw e;
        return result(e.task);
      }
      if (moved.owner !== rejected.owner) return result(moved);
      // Nobody to escalate to: the owner still has to hear the verdict and the note.
      this.releaseNotice(`task ${this.publicTitle(moved)}: could not tell ${moved.owner ?? "its owner"} changes were requested again`, () =>
        this.tell(moved, `Task #${moved.id}: ${by} requests changes again.${note ? ` ${this.screen(moved, note, "review note", moved.owner, withheld)}` : ""} Nobody else can take it; fix it and call hub_task_done again.`, pii, "owner", observerExcluded));
      return result(moved);
    }
    const reopened = this.d.board.update(rejected.id, HUB, "reopened", { state: "in_progress" });
    this.releaseNotice(`task ${this.publicTitle(reopened)}: could not tell ${reopened.owner ?? "its owner"} changes were requested`, () =>
      this.tell(reopened, `Task #${reopened.id}: ${by} requests changes.${note ? ` ${this.screen(reopened, note, "review note", reopened.owner, withheld)}` : ""} Fix it and call hub_task_done again.`, pii, "owner", observerExcluded));
    return result(reopened);
  }

  /** #2004: the round signal read with an AREV record, held for the one `review()` call that applies it. */

  /** Host only. Approval requires both a passing gate and an approving record.
   * The ordinary review path screens the whole note and rechecks the request before committing. */
  async applyArevVerdict(input: ArevVerdict): Promise<Task> {
    const task = this.need(input.task, false, true);
    if (this.isPii(task)) throw new PreEffectToolRefusal("a [pii] task takes a person verdict through hub_review");
    if (task.state !== "in_review") throw new PreEffectToolRefusal(`task #${task.id} is ${task.state}, not in_review; read it with hub_task_show before any verdict`);
    // A direct round-stop rejection can predate PR binding. Ledger reads always supply taskCreated, even without a PR.
    const unboundStop = input.verdict === "changes_requested" && input.rounds?.latched && input.taskCreated === undefined
      && input.repository === undefined && input.root === undefined && input.pr === undefined;
    if (input.taskCreated !== undefined && task.created !== input.taskCreated || input.repository !== undefined && task.sdlc?.repo !== input.repository
      || (!unboundStop && task.sdlc?.pr !== input.pr) || this.reviewHead(task) !== input.head) throw new PreEffectToolRefusal(`task #${task.id}'s task incarnation, repository, PR or head changed while the AREV ledger was read; the hub retries on its next pass. Check the task with hub_task_show`);
    if (input.verdict === "carried") {
      const ids = [...new Set(input.carriedIds ?? [])].sort();
      if (input.gateOk !== false || input.recordedVerdict !== "approved" || !ids.length || ids.length !== (input.carriedIds ?? []).length
        || input.blockingIds.length !== ids.length || ids.some(id => !input.blockingIds.includes(id) || !this.publicMetadataText(id))
        || !input.pr || input.taskCreated !== task.created || !input.repository || !input.root || !/^[a-f0-9]{64}$/.test(input.record)
        || !/^[a-f0-9]{40}$/.test(input.head)) throw new PreEffectToolRefusal("the carried AREV evidence is incomplete; the hub retries the gate on its next pass. Check the task with hub_task_show");
      const prior = task.history.find(entry => entry.event === "review carried" && entry.arevCarried?.head === input.head
        && JSON.stringify(entry.arevCarried.ids) === JSON.stringify(ids));
      if (prior) return task;
      const note = `Reviewed by arev on ${input.host}${input.model === "unknown" ? "" : ` ${input.model}`} (record ${input.record.slice(0, 8)}). The record approves head ${input.head.slice(0, 12)}. Open from earlier heads: ${ids.join(", ")}. Each needs a disposition before the gate passes.`;
      if (!this.publicMetadataText(note) || await this.withholds("review note", note, task)) throw new PreEffectToolRefusal("the carried review note is withheld by privacy policy; a person can inspect the review locally. Check the task with hub_task_show");
      const current = this.need(task.id, false, true);
      if (!input.currentRecord?.() || current.created !== task.created || !sweepRowCurrent(task, current) || this.isPii(current) || current.state !== "in_review" || current.refs.commit !== input.head
        || current.sdlc?.repo !== input.repository || current.sdlc?.pr !== input.pr) throw new PreEffectToolRefusal("the task changed during screening; the hub retries the review on its next pass. Check the task with hub_task_show");
      const next = this.d.board.update(task.id, AREV_REVIEWER, "review carried", {}, note,
        { arevCarried: { record: input.record, head: input.head, ids } }, task.history.length, undefined, undefined, undefined, HOST_AREV_CARRIED);
      this.tellArev(next, `Task #${next.id} remains in review at ${input.head.slice(0, 12)}. AREV approved this head, but carried findings remain open: ${ids.join(", ")}. The owner must resolve each carried finding with evidence. The hub rechecks the same record and gate on its next review pass.`, true);
      return next;
    }
    const note = arevVerdictNote(input);
    return await this.review(AREV_REVIEWER, task.id, input.verdict, note, input.verdict === "approved" ? undefined : input.blockingIds, input.head, input.coverage, undefined, undefined, { [HOST_AREV_VERDICT]: input });
  }

  /** The project directory for text shown to this peer, or none for a remote peer: a local path never leaves the machine. */
  private localRoot(by: PeerId): string | undefined { return isRemotePeerId(by) ? undefined : this.d.cwd; }

  /** #2004: one console notice and the conductor's, ids only, for an AREV review that could not run or be applied. The task stays in_review; no peer is asked. */
  tellArev(task: Task, text: string, notifyOwner = false): void {
    const line = sanitize(text);
    this.releaseNotice(line);
    const conductors = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([actor]) => actor);
    if (notifyOwner && task.owner && !conductors.includes(task.owner)) {
      this.releaseNotice(`task #${task.id}: could not tell the owner the AREV review is stuck`, () => this.tell(task, line, this.isPii(task)));
    }
    if (conductors.length) this.releaseNotice(`task #${task.id}: could not tell the conductor the AREV review is stuck`, () => {
      this.d.bus.publish(newEnvelope(HUB, line, { to: conductors, kind: "task", refs: { task: String(task.id) }, ...(this.isPii(task) ? { private: true } : {}) }));
    });
  }

  /** #1874 V4: verdicts whose AREV record did not land, by task; the next verdict of that task tries them again first (the write is idempotent). */
  private readonly ledgerPending = new Map<number, HubReviewRecord[]>();

  private canRecordInLedger(task: Task, by: PeerId, head: string | undefined, withheld: boolean): head is string {
    return !!this.d.reviewLedger && !withheld && !this.isPii(task) && !this.d.privateTurn?.(by) && /^[a-f0-9]{40}$/.test(head ?? "");
  }

  /**
   * #1874 V4: record a head-bound verdict in the AREV ledger through `TasksDeps.reviewLedger`. The verdict on the board stands whatever
   * happens here: a failed write is one console notice naming the cause and the next step, never a throw. A PII task, a private turn and a
   * withheld verdict write nothing, so such a head has no record and `arev gate` will not pass it.
   * #2315: this verdict's own record is the exception: a contract-4 core refusing it is rethrown, so an approval is never left on the board
   * without the record the gate reads.
   */
  private recordInLedger(task: Task, by: PeerId, verdict: "approved" | "changes_requested", head: string | undefined, findings: ReviewFinding[], unmet: string[], coverage: unknown, withheld: boolean, coverageUnknown: boolean): HubRounds | undefined {
    // #2004: an AREV verdict is read from the ledger, where `arev run` already wrote it; the hub never writes the same record twice.
    if (by === AREV_REVIEWER) return;
    const hook = this.d.reviewLedger;
    if (!hook || !this.canRecordInLedger(task, by, head, withheld)) return undefined;
    let rounds: HubRounds | undefined;
    const family: string = by === USER ? "human" : (this.d.adapterCatalog?.familyOf ?? familyOf)(by, this.d.instances?.()) ?? by;
    const implementerFamily = task.owner ? (this.d.adapterCatalog?.familyOf ?? familyOf)(task.owner, this.d.instances?.()) : undefined;
    const input: HubReviewRecord = { task: task.id, head, ...(task.sdlc?.pr !== undefined ? { pr: task.sdlc.pr, target: this.reviewTarget(task, head) } : {}), reviewer: by, family,
      ...(task.owner ? { implementer: task.owner } : {}), ...(implementerFamily ? { implementerFamily } : {}), verdict, findings, unmet, coverage, person: by === USER };
    const queue = this.ledgerPending.get(task.id) ?? [];
    if (!coverageUnknown) queue.push(input);
    this.ledgerPending.delete(task.id);
    const failed: HubReviewRecord[] = [];
    const write = (item: HubReviewRecord): void => {
      const outcome = hook(task, item);
      if (outcome.kind === "recorded" && outcome.rounds && item === input) rounds = { ...outcome.rounds, record: outcome.rounds.record ?? outcome.id };
      // A skip is not a failure: it can never be recorded, so it is not queued; the reader is told once why.
      if (outcome.kind === "skipped") this.releaseNotice(`task #${task.id}: no AREV record for ${item.head}: ${outcome.why}`);
    };
    // An earlier verdict's record whose write failed is retried first, behind today's notice: its verdict is already on the board.
    // #2315: a contract-4 refusal of today's verdict propagates, so the retry entries already collected are restored in a `finally`, never
    // lost with the throw.
    try {
      for (const item of queue) if (item !== input) {
        this.releaseNotice(`task #${task.id}: review saved but the AREV record for ${item.head} was not written (the next verdict of this task retries it; arev record writes it by hand)`, () => {
          try { write(item); } catch (error) { failed.push(item); throw error; }
        });
      }
      if (!coverageUnknown) {
        try { write(input); } catch (error) {
          if (error instanceof LedgerRefusal) throw error;
          failed.push(input);
          this.releaseNotice(`task #${task.id}: review saved but the AREV record for ${input.head} was not written (the next verdict of this task retries it; arev record writes it by hand): ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } finally { if (failed.length) this.ledgerPending.set(task.id, failed); }
    return rounds;
  }

  /** The person's decision request: reason rounds, counts and paths only, never finding text. The conductor is told too when one is configured. */
  private askPersonForRounds(task: Task, rounds: HubRounds): void {
    const paths = rounds.paths.length ? rounds.paths.map(path => JSON.stringify(path)).join(", ") : "(none recorded)";
    const text = `Task #${task.id} needs your decision (reason: rounds): ${rounds.changesRequested} reviewed heads asked for changes and the last two each named a new blocking finding. Round ${rounds.round}, ${rounds.blockingIds} blocking finding ids. Paths: ${paths}. Choose a redesign, a narrower spec or a split; the hub will not move this task to another peer until you act. ${roundsAction(task, true, this.d.cwd, this.reviewDecisionAvailable(task))}`;
    this.releaseNotice(text);
    const conductors = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([actor]) => actor);
    if (conductors.length) this.releaseNotice(`task #${task.id}: could not tell the conductor the review rounds stopped`, () => {
      this.d.bus.publish(newEnvelope(HUB, sanitize(text), { to: conductors, kind: "task", refs: { task: String(task.id) } }));
    });
  }

  /**
   * #852 AC3: one task-weight notice to the configured conductor for a verdict recorded as evidence-only. Ids only (task and reviewer), so nothing of
   * the review or the task reaches it; a PII task's notice is private. With no conductor the person sees one console notice instead.
   */
  private tellConductorEvidenceOnly(task: Task, reviewer: PeerId): void {
    const conductors = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([actor]) => actor).filter(actor => actor !== reviewer);
    const text = evidenceOnlyNotice(task.id, reviewer);
    if (!conductors.length) { this.releaseNotice(text); return; }
    this.releaseNotice(`task #${task.id}: could not tell the conductor a code-scope review was evidence-only`, () => {
      this.d.bus.publish(newEnvelope(HUB, sanitize(text), { to: conductors, kind: "task", refs: { task: String(task.id) }, ...(this.isPii(task) ? { private: true } : {}) }));
    });
  }

  private readonly escalationWaits = new Set<number>();
  private readonly retryingEscalations = new Set<number>();

  /** The board is authoritative. The index avoids scanning closed history on each idle edge. */
  escalationNeeds(): { id: number }[] {
    const items: { id: number }[] = [];
    for (const id of this.escalationWaits) {
      const task = this.d.board.get(id);
      if (!task || !waitingEscalation(task)) { this.escalationWaits.delete(id); continue; }
      if (!this.isPii(task) && !activeReviewStop(task)) items.push({ id });
    }
    return items;
  }

  private retryEscalations(peer: PeerId): void {
    for (const id of this.escalationWaits) {
      if (this.retryingEscalations.has(id)) continue;
      const row = this.d.board.get(id);
      const wait = row && waitingEscalation(row);
      if (!row || !wait) { this.escalationWaits.delete(id); continue; }
      if (activeReviewStop(row) || this.d.bus.isRecoveryHeld || this.d.bus.storageError) continue;
      if (wait.resumeOwner) {
        // The holder can continue the same work when its pause ends. No checkout transfer is needed.
        if (wait.owner === peer && this.d.bus.stateOf(peer) === "idle" && !this.d.bus.isPaused(peer)) {
          this.d.board.update(id, HUB, "escalation resumed", {}, undefined, {}, row.history.length,
            undefined, undefined, { authority: HOST_REVIEW_CONTROL, resumed: peer });
          this.escalationWaits.delete(id);
        }
        continue;
      }
      // Idle edges retry a possible transfer. Transient refusals must not reset the owner's idle clock.
      if (!wait.skipped.some(s => s.peer === peer) || !this.escalationChoices(row).eligible.length) continue;
      this.retryingEscalations.add(id);
      const reason = row.history.findLast(h => h.escalationWaiting)?.reason === "budget" ? "budget" : "rejections";
      void this.escalate(HUB, id, "previous escalation waiting", reason)
        .catch(() => { /* The durable episode or the committed handoff survives a failed notification. */ })
        .finally(() => this.retryingEscalations.delete(id));
    }
  }

  private sameEscalation(before: Task, now: Task): boolean {
    return before.created === now.created && sweepRowCurrent(before, now)
      && before.refs.branch === now.refs.branch && this.reviewHead(before) === this.reviewHead(now)
      && before.sdlc?.pr === now.sdlc?.pr && before.sdlc?.repo === now.sdlc?.repo && before.refs.repo === now.refs.repo;
  }

  /** No exclusive handover protocol exists. Even a clean or offline holder keeps the artifact. */
  private checkoutBlocked(task: Task, target?: PeerId): boolean {
    const port = this.d.taskWorktree;
    try {
      if (port?.registration) {
        if (port.registration(task.id) !== "absent") return true;
      } else if (port && (task.owner && (port.describe(task.owner, task.id) || port.applies(task.owner))
        || target && port.describe(target, task.id))) return true;
    } catch { return true; }
    // A standalone board without any repository or worktree port also accepts descriptive refs.
    return !!task.sdlc?.pr || !!((task.refs.branch || this.reviewHead(task))
      && (port || task.refs.repo || task.sdlc?.repo || this.d.repository));
  }

  private escalationChoices(task: Task, candidates = classPolicy(this.d.routing(), task.class)?.escalate_to ?? [], skip: PeerId[] = []): EscalationEligibility {
    const bus = this.d.bus, excluded = new Set([...this.excluded(task), ...skip]), full = new Set(this.hubOfferFull(task));
    const evidence = new Map<PeerId, EscalationCandidateEvidence>();
    for (const peer of candidates) {
      evidence.set(peer, {
        attached: bus.peers.has(peer), rostered: bus.isRostered(peer), state: bus.isPaused(peer) ? "paused" : bus.stateOf(peer),
        excluded: excluded.has(peer), full: full.has(peer), pending: this.waitsFor(task).length > 0,
        checkout: this.checkoutBlocked(task, peer) ? { state: "uncertain" } : { state: "safe", taskId: task.id,
          taskCreated: task.created, branch: task.refs.branch ?? null, priorWriter: false, registeredCheckout: false },
      });
    }
    const result = escalationEligibility(task, candidates, evidence);
    if (result.eligible.length) {
      // Routing supplies fixed refusal codes for instance, delivery, policy and capability checks.
      const routed = assign({ ...task, reserved: null }, this.states(), this.d.routing(), {
        candidates: result.eligible, excludeOwners: this.studyExcludedOwners(task), ...this.weights(task.class, task),
      });
      const blocked = new Map(routed.refusals?.filter(r => r.role === "owner").map(r => [r.peer, r.code]));
      result.eligible = result.eligible.filter(peer => {
        const code = blocked.get(peer);
        if (!code) return true;
        result.skipped.push({ peer, reason: code });
        return false;
      });
    }
    return result;
  }

  private skippedText(choices: EscalationEligibility): string {
    return choices.skipped.map(s => `${s.peer} (${s.reason})`).join(", ") || "no eligible route";
  }

  private holdEscalation(task: Task, choices: EscalationEligibility, reason?: TaskMoveReason, restore?: PeerId, resumeOwner?: true): Task {
    const current = this.d.board.get(task.id);
    if (!current || !this.sameEscalation(task, current) || activeReviewStop(current)) return current ?? task;
    const owner = restore ?? current.owner;
    if (!owner || !OPEN.includes(current.state)) return current;
    const prior = waitingEscalation(current);
    const waiting = { owner, head: this.reviewHead(current), branch: current.refs.branch, pr: current.sdlc?.pr,
      repo: current.sdlc?.repo ?? current.refs.repo, round: current.rejections, skipped: choices.skipped,
      ...(resumeOwner ? { resumeOwner } : {}) };
    this.escalationWaits.add(task.id);
    if (prior && JSON.stringify(prior) === JSON.stringify(waiting)) return current;
    const why = this.skippedText(choices);
    const note = `stays with ${owner}; skipped: ${why}. Check the holder and available peers with ahub task show ${task.id}.`;
    const saved = this.d.board.update(task.id, HUB, prior ? "escalation reasons" : "escalation waiting",
      restore ? { owner, state: "in_progress", ...(current.reviewer === owner ? { reviewer: USER } : {}) } : {},
      note, { reason }, current.history.length, undefined, undefined, { authority: HOST_REVIEW_CONTROL, waiting });
    if (restore && restore !== current.owner) {
      this.releaseNotice(`task ${this.publicTitle(saved)} declined by ${current.owner}, returned to ${restore}`);
      this.releaseNotice(`task ${this.publicTitle(saved)}: could not notify the restored owner`, () =>
        this.tell(saved, `Task #${saved.id} returned to you after a decline. Run ahub task show ${saved.id} before resuming work.`, this.isPii(saved)));
    }
    if (!prior) this.releaseNotice(`task ${this.publicTitle(saved)}: escalation waiting; ${this.isPii(saved) ? "review the private task locally" : note}`);
    return saved;
  }

  /** Task-level escalation: the next attached peer in the class's escalate_to takes over, with the history. */
  async escalate(by: PeerId, id: unknown, why = "by hand", reason: TaskMoveReason | undefined = by === HUB ? undefined : "manual", preEffect = false): Promise<Task> {
    requireLocalTaskPeer(by);
    const instruction = assignmentInstruction(this.d.board, by, id, "escalate");
    if (instruction && (why !== "by hand" || reason !== "manual")) throw new PreEffectToolRefusal(`escalation does not match the instruction. Check ahub task show ${instruction.taskId} before issuing a new instruction`);
    let task = this.need(id, false, preEffect);
    if (!instruction) requirePersonOwnerDecision(task, by, { owner: null });
    const held = activeReviewStop(task);
    if (!OPEN.includes(task.state) && !(held && task.state === "in_review")) return this.need(id, true, preEffect);
    if (held) {
      if (by !== HUB && by !== USER) throw new PreEffectToolRefusal(`Review rounds are held. The person must decide how to proceed. Inspect the stop with ahub task show ${task.id}. ${roundsAction(task, true, this.localRoot(by), this.reviewDecisionAvailable(task))}`);
      if (by !== USER || reason !== "manual") return task;
      task = this.d.board.update(task.id, USER, "review released", {}, undefined, {}, task.history.length,
        undefined, undefined, { authority: HOST_REVIEW_CONTROL, release: held });
      if (task.state === "in_review") return task;
    }
    const choices = this.escalationChoices(task);
    const from = task.owner;
    // Count the initial escalation even when no peer can start. Later attempts in this episode only refresh eligibility.
    const started = !waitingEscalation(task);
    // The hub's own escalations are not counted: after repeated changes_requested each one already was, and after a
    // Pi inference failure the backend failed, not the work. An escalation by hand counts on its own.
    const countOutcome = (): boolean => {
      if (!started) return true;
      let recorded = true;
      const record = (write: () => void) => {
        if (!instruction) return write();
        try { write(); } catch { recorded = false; }
      };
      if (from && by !== HUB) record(() => this.d.board.recordOutcome(from, task.class, false));
      // Only a reviewer that asked for changes on this work saw it fail.
      const reviewer = task.reviewer;
      if (from && reviewer && reviewer !== USER && this.requestedChanges(task).has(reviewer)) {
        record(() => this.d.board.recordReview({ implementer: from, reviewer, class: task.class, kind: "escalated", task: task.id }));
      }
      return recorded;
    };
    if (!instruction) countOutcome();
    if (!instruction && !choices.eligible.length) return this.holdEscalation(task, choices, reason);
    const stopFormerOwner = (moved: Task) => {
      if (from && moved.owner && moved.owner !== from) this.releaseNotice(`task ${this.publicTitle(moved)}: could not tell ${from} it moved to ${moved.owner}`, () =>
        this.tell({ ...moved, owner: from }, `Task #${moved.id} moved to ${moved.owner} (${why}). Stop working on it.`, this.isPii(moved), "withdrawal"));
    };
    // Only our landed move authorizes a success notice and decision note. The former owner's stop
    // message still names the current owner when a later assignment superseded this move.
    const tail = (moved: Task) => {
      const recorded = !instruction || countOutcome();
      if (!recorded) this.releaseNotice(`task #${moved.id}: escalation accounting is incomplete`);
      this.releaseNotice(`task ${this.publicTitle(moved)} escalated from ${from} to ${moved.owner} (${why})`);
      this.releaseNotice(`task #${moved.id}: could not save the escalation decision note`, () =>
        this.note(moved, by, "decision", `Task #${moved.id} escalated from ${from} to ${moved.owner}: ${why}`));
      stopFormerOwner(moved);
      return recorded;
    };
    let next: Task;
    try {
      next = await this.assignOwner(task, by, { candidates: choices.eligible, event: "escalated", reason, expectedFlowRevision: instruction?.taskOperation?.revision ?? task.history.length,
        note: `${why}; from ${from ?? "none"}${choices.skipped.length ? `; skipped: ${this.skippedText(choices)}` : ""}`, context: why });
    } catch (e) {
      // A saved move whose delivery failed arrives as AssignmentUndeliveredError carrying the saved task (#297);
      // the tail still runs on it (its parts are guarded), and the caller still gets the throw. Anything before
      // the write gets neither.
      if (e instanceof AssignmentUndeliveredError && this.ownOwnerMove(task, e.task, by, "escalated")) {
        if (!tail(e.task)) throw new AssignmentUndeliveredError(e.task, e.cause, true);
      }
      throw e;
    }
    if (next.owner && next.owner !== from) {
      // The move is on the board (#243): review() reaches here after its changes_requested write.
      if (this.ownOwnerMove(task, next, by, "escalated")) {
        if (!tail(next)) throw new EscalationAccountingError(next);
      } else stopFormerOwner(next);
    } else if (!instruction && this.sameEscalation(task, next)) return this.holdEscalation(next, this.escalationChoices(next), reason);
    return this.d.board.get(next.id)!;
  }

  /** Withdraw only a former role's queued request, then tell it that its authority changed. */
  private withdrawRoleRequest(previous: Task, next: Task, role: Exclude<TaskAssignmentRole, "planner">): void {
    const peer = previous[role];
    if (!peer || peer === next[role]) return;
    const kind = role === "owner" ? "task" : "review";
    this.releaseNotice(`task ${this.publicTitle(next)}: could not notify previous ${role} ${peer} that its request is withdrawn`, () => {
      const matches = (env: Envelope) => (role === "reviewer" || env.body.startsWith(`Task #${previous.id} [`)) && env.from === HUB && env.kind === kind && env.refs?.task === String(previous.id);
      const assignment = previous.history.map(entry => OWNERSHIP_EVENTS.has(entry.event)).lastIndexOf(true);
      // A self-claim also records accepted, after assigned. State can belong to an earlier owner.
      const acceptance = previous.history.slice(assignment + 1).some(entry => entry.event === "accepted" && entry.by === peer);
      const boardEvidence = role === "owner" && acceptance;
      const mayHaveReceived = boardEvidence || this.d.bus.lastDeliveredTo(peer).some(matches) || this.d.bus.queueList(peer).some(row => ["dispatching", "accepted", "needs_review", "completed"].includes(row.state) && row.originals.some(matches));
      for (const env of this.d.bus.pendingEnvelopes(peer)) if (matches(env)) this.d.bus.withdraw(env.id);
      if (!mayHaveReceived) return;
      const body = role === "owner"
        ? `Task ${this.publicTitle(next)} is no longer assigned to you${next.owner ? `; its owner is now ${next.owner}` : "; it is unassigned"}. Do not accept or complete it; late calls under your former assignment are refused.`
        : `Review request for task #${previous.id} ${this.publicTitle(next)} is withdrawn: ${next.reviewer ? `its reviewer is now ${next.reviewer}` : "the task has no reviewer"}. Do not review this task; a late verdict from the previous reviewer is refused.`;
      if (peer === USER) this.d.notify(body);
      // An untagged task notice remains needed by a former role until approval; kind review would look moved already.
      else this.d.bus.publish(newEnvelope(HUB, body, { to: [peer], kind: "task", priority: "important", refs: { task: String(previous.id) }, ...(this.isPii(next) ? { private: true } : {}) }));
    });
  }

  /** Preserve explicit intent across a policy reload; recheck conductor authority after every await. */
  private explicitQueueAssignment(by: PeerId, role: Exclude<TaskAssignmentRole, "planner">, preEffect: boolean): { role: "owner" | "reviewer"; current: () => void } | undefined {
    if (by === USER) return { role, current: () => {} };
    const current = () => {
      const holders = Object.entries(this.d.roles ?? {}).filter(([, roles]) => Array.isArray(roles) && roles.includes("conductor")).map(([peer]) => peer);
      return holders.length === 1 && holders[0] === by && this.d.bus.isRostered(by);
    };
    if (!current()) return undefined;
    return { role, current: () => { if (!current()) throw new (preEffect ? PreEffectToolRefusal : Error)("only the current configured conductor may override assignment admission"); } };
  }

  private claudeConductor(peer: PeerId): boolean {
    return (this.d.adapterCatalog?.definitionOf ?? definitionOf)(peer, this.d.instances?.())?.transport === "claude-channel";
  }

  reviewDecisionAvailable(task: Task): boolean {
    const peer = conductorPeer(this.d.roles);
    return !!peer && !!filedDecisionHead(task) && this.d.bus.isRostered(peer) && this.d.bus.stateOf(peer) !== "offline"
      && this.claudeConductor(peer)
      && !this.d.privateTurn?.(peer) && !this.reviewTaskPrivate(task) && decisionCapable()
      && this.d.reviewSessionAttested?.(peer) === true;
  }

  async reviewDecide(by: PeerId, input: unknown, current: () => void): Promise<string> {
    const check = () => {
      if (!this.claudeConductor(by)) throw reviewDecisionRefusal();
      current();
      if (!this.configuredManualConductor(by) || !this.d.bus.isRostered(by) || this.d.privateTurn?.(by) || this.d.bus.isRecoveryHeld)
        throw new PreEffectToolRefusal("A public, current conductor session is required for a review decision. Retry hub_review_decide there after recovery.");
    };
    check();
    return reportDecision(this.d.board, by, input, task => {
      check();
      // refusal:by-design human-authority: only the person can settle a private review outside the conductor route.
      if (this.reviewTaskPrivate(task)) throw new PreEffectToolRefusal("Private tasks cannot receive reported decisions. Ask the person to decide privately.");
      return this.d.executionRoot && task.owner && task.owner !== USER ? this.d.executionRoot(task.owner) : this.d.cwd;
    }, this.d.sdlc?.gh ?? sdlcGh, this.publicMetadataText);
  }

  private configuredManualConductor(by: PeerId): boolean {
    if (by === USER || by === HUB || isRemotePeerId(by)) return false;
    const holders = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([peer]) => peer);
    return holders.length === 1 && holders[0] === by;
  }
  private conductorManualCheck(by: PeerId, preEffect: boolean): () => void {
    return () => {
      if (!this.configuredManualConductor(by) || !this.d.bus.isRostered(by)) throw new (preEffect ? PreEffectToolRefusal : Error)("only the console user or the current configured conductor may unassign a task role");
    };
  }

  /** #2124: AREV is no peer, so naming it as the reviewer asks for one more run of a head it stopped on. The reviewer field and any open review request stay as they are. */
  private retryArev(task: Task, by: PeerId, preEffect: boolean, revision?: number): Task {
    const Refusal = preEffect ? PreEffectToolRefusal : Error;
    if (!this.d.arevRetry) throw new Refusal(`task #${task.id}: this hub does not run AREV, so there is no run to retry; give the verdict through hub_review`);
    let start: () => void;
    try { start = this.d.arevRetry(task, this.localRoot(by)); } catch (error) { throw new Refusal(error instanceof Error ? error.message : String(error)); }
    const next = this.d.board.update(task.id, by, "arev retry", {}, `one more AREV run requested for ${task.refs.commit}`, {}, revision);
    this.releaseNotice(`task #${task.id}: the AREV retry is recorded but did not start; the hub tries again on its next pass`, start);
    return next;
  }

  /** Caller authority is checked by the daemon; keep the real actor in task history. */
  async assignTo(id: unknown, peer: PeerId, by: PeerId = USER, preEffect = false, role: TaskAssignmentRole = "owner", expectedFlowRevision?: number): Promise<Task> {
    requireLocalTaskPeer(by); requireLocalTaskPeer(peer);
    const instruction = assignmentInstruction(this.d.board, by, id, "assign", role, peer, expectedFlowRevision);
    const conductorManual = this.configuredManualConductor(by), manualCurrent = conductorManual ? this.conductorManualCheck(by, preEffect) : undefined;
    manualCurrent?.();
    if (role !== "owner" && role !== "reviewer" && role !== "planner") throw new (preEffect ? PreEffectToolRefusal : Error)("role must be owner, reviewer or planner");
    if (role === "planner") {
      if (by !== USER && !(instruction && conductorManual)) throw new PreEffectToolRefusal("only the person may name a task planner");
      const task = this.need(id, false, preEffect);
      this.checkFlowRevision(task, expectedFlowRevision, preEffect);
      if (isClosedTaskState(task.state) || this.isPii(task)) throw new PreEffectToolRefusal("closed or private work cannot name a planner");
      const choice = assign({ ...task, state: "proposed" }, this.states(), this.d.routing(), { ...this.weights(task.class, task), candidates: [], namedPlanner: peer });
      if (choice.planner !== peer) throw new PreEffectToolRefusal("named planner must be a rostered settled planner holder");
      const next = this.d.board.update(task.id, by, "planner changed", { planner: peer }, "named", { plannerReason: "named" }, expectedFlowRevision);
      if (next.state === "backlog") { this.incomingBacklog.add(next.id); this.addPlannerBacklog(peer, [next.id]); }
      return next;
    }
    if (role === "reviewer" && by !== USER) {
      const conductors = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([actor]) => actor);
      if (conductors.length !== 1 || conductors[0] !== by) throw new (preEffect ? PreEffectToolRefusal : Error)("only the console user or the configured conductor may name a reviewer");
    }
    const queueAssignment = this.explicitQueueAssignment(by, role, preEffect);
    queueAssignment?.current();
    const task = this.need(id, role === "owner", preEffect);
    this.checkFlowRevision(task, expectedFlowRevision, preEffect);
    if (role === "owner" && by !== USER && !conductorManual) this.requireHandoffTriage(task);
    if (role === "owner" && !instruction) requirePersonOwnerDecision(task, by, { owner: peer, reserved: peer });
    if (role === "reviewer" && peer === AREV_REVIEWER) return this.retryArev(task, by, preEffect, expectedFlowRevision);
    // #1176: routing hands a person-run leg to nobody, so naming an owner would only be a silent no-op plus a stall report. Refused for the conductor and planner (they are agents) and for the person alike: the person clears the mark first.
    if (role === "owner" && task.needsPerson) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id} is a person-run leg: no agent is named its owner. Clear the mark first (ahub backlog plan ${task.id} <revision> '{"needsPerson":false}' <reason>), then assign it`);
    if (!this.d.bus.isRostered(peer)) throw new (preEffect ? PreEffectToolRefusal : Error)(`${peer} is off roster; add it to the roster before assigning work`);
    this.requireCapabilities(task, peer, role, preEffect);
    if (role === "reviewer") {
      if (!OPEN.includes(task.state) && task.state !== "in_review") throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id} is ${task.state}: its reviewer can no longer change`);
      this.ready(task, preEffect);
      const a = assign(task, this.states(), this.d.routing(), { candidates: [], namedReviewer: peer, ...(task.owner ? { notReviewer: task.owner } : {}), ...this.weights(task.class, task), ...(queueAssignment ? { queueOverride: queueAssignment.role } : {}) });
      if (a.reviewer !== peer) throw new (preEffect ? PreEffectToolRefusal : Error)(`cannot name ${peer} as reviewer: ${a.trace.filter(line => line.includes("reviewer") || line.includes("pii")).join("; ")}`);
      const admission = task.state === "in_review" ? await this.reviewRequestAdmission(task, undefined, preEffect, by) : undefined;
      // Every runtime authority check precedes the final write, including revocations during the metadata await.
      instruction?.current();
      manualCurrent?.();
      queueAssignment?.current();
      const current = this.need(task.id, false, preEffect);
      if (current.history.length !== task.history.length) throw new (preEffect ? PreEffectToolRefusal : Error)("task changed during reviewer admission");
      if (by !== USER) {
        const holders = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && Array.isArray(roles) && roles.includes("conductor")).map(([actor]) => actor);
        if (holders.length !== 1 || holders[0] !== by) throw new (preEffect ? PreEffectToolRefusal : Error)("only the console user or the configured conductor may name a reviewer");
      }
      if (!this.d.bus.isRostered(peer)) throw new (preEffect ? PreEffectToolRefusal : Error)(`${peer} is off roster`);
      this.requireCapabilities(current, peer, role, preEffect);
      const eligible = assign(current, this.states(), this.d.routing(), { candidates: [], namedReviewer: peer, ...(current.owner ? { notReviewer: current.owner } : {}), ...this.weights(current.class, current), ...(queueAssignment ? { queueOverride: queueAssignment.role } : {}) });
      if (eligible.reviewer !== peer) throw new (preEffect ? PreEffectToolRefusal : Error)("reviewer is no longer eligible");
      queueAssignment?.current();
      const next = this.d.board.update(task.id, by, "reviewer changed", { reviewer: peer }, this.assignmentNote(`named reviewer ${peer}`, a), { reason: "manual" }, expectedFlowRevision);
      if (next.state === "in_review" && task.reviewer && task.reviewer !== peer) {
        this.withdrawRoleRequest(task, next, "reviewer");
      }
      if (next.state === "in_review" && peer !== USER) this.releaseNotice(`task ${this.publicTitle(next)}: could not send the review request to ${peer}`, () => this.sendReview(next, peer, "", admission));
      return next;
    }
    // Work that waits is handed to nobody yet (issue #207): the peer becomes its reserved owner instead.
    const triage = handoffTriage(task, this.d.roles);
    const entry = triage ? this.entryBlocked(task) : undefined;
    if (triage) this.acceptanceCapacity({ ...task, owner: peer });
    if (!entry && !this.waitsFor(task).length) return this.assignOwner(task, by, { candidates: [peer], namedOwner: peer, event: "reassigned", reason: "manual", override: by === USER && !triage, expectedFlowRevision, refuseNamed: preEffect ? "pre" : "plain", ...(conductorManual ? { conductorManual: true as const } : {}), ...(queueAssignment ? { queueOverride: "owner" as const } : {}), current: () => { manualCurrent?.(); queueAssignment?.current(); } });
    manualCurrent?.();
    queueAssignment?.current();
    const next = this.d.board.update(task.id, by, "reserved", { reserved: peer }, `for ${peer}`, { ...(triage ? { handoffTriage: "released" as const } : {}), reason: "manual", ...(conductorManual ? { conductorManual: true as const } : {}) }, expectedFlowRevision);
    if (entry) { this.parkEntry(next, entry); return this.d.board.get(next.id)!; }
    this.releaseNotice(`task ${this.publicTitle(next)} reserved for ${peer} by ${by}; it is offered to ${peer} first once what it waits for is approved`);
    return next;
  }

  /** Explicit removal without routing a replacement; host history preserves manual intent across role changes. */
  async unassign(id: unknown, by: PeerId = USER, preEffect = false, role: TaskAssignmentRole = "owner", expectedFlowRevision?: number): Promise<Task> {
    assignmentInstruction(this.d.board, by, id, "unassign", role, undefined, expectedFlowRevision);
    const authority = by === USER ? undefined : this.conductorManualCheck(by, preEffect);
    const current = authority && (() => {
      authority();
      if (this.d.privateTurn?.(by)) throw new (preEffect ? PreEffectToolRefusal : Error)("conductor task mutations are unavailable during a private turn");
      if (this.d.cancellationHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) throw new (preEffect ? PreEffectToolRefusal : Error)("recovery or shutdown is holding task writes");
    });
    current?.();
    if (role !== "owner" && role !== "reviewer") throw new (preEffect ? PreEffectToolRefusal : Error)("role must be owner or reviewer");
    const task = this.need(id, false, preEffect);
    this.checkFlowRevision(task, expectedFlowRevision, preEffect);
    if (isClosedTaskState(task.state)) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id} is ${task.state}: its ${role} is historical`);
    if (role === "owner") {
      if (!OPEN.includes(task.state)) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id} is ${task.state}: its owner cannot be unassigned`);
      if (!task.owner && !task.reserved) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id}: no owner or owner reservation to unassign`);
      current?.();
      const next = this.d.board.update(task.id, by, "unassigned", { owner: null, reserved: null, ...(task.state === "proposed" ? {} : { state: "proposed" as const }) }, `${by === USER ? "person" : "conductor"} unassigned ${[task.owner, task.reserved].filter(Boolean).join(" and ")}`, { reason: "manual", ...(current ? { conductorManual: true as const } : {}) }, expectedFlowRevision);
      this.cohorts.leave(task.id);
      this.withdrawRoleRequest(task, next, "owner");
      return next;
    }
    if (!OPEN.includes(task.state) && task.state !== "in_review") throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id} is ${task.state}: its reviewer cannot be unassigned`);
    if (!task.reviewer) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id}: no reviewer to unassign`);
    if (task.reviewer === USER && this.isPii(task)) throw new (preEffect ? PreEffectToolRefusal : Error)(`task #${task.id}: the human reviewer is required for PII work`);
    current?.();
    const next = this.d.board.update(task.id, by, "reviewer changed", { reviewer: null }, `${by === USER ? "person" : "conductor"} unassigned reviewer ${task.reviewer}`, { reason: "manual", ...(current ? { conductorManual: true as const } : {}) }, expectedFlowRevision);
    this.withdrawRoleRequest(task, next, "reviewer");
    return next;
  }

  /**
   * Budget relay: a paused peer's open work moves on. `local` first (it has no quota), then the class list, all through
   * the usual constraints. Tasks it was reviewing go to the person. Moves are reported, never taken back automatically.
   */
  async reassignForPause(peer: PeerId, context: string | undefined, urgentOnly = false, also: readonly PeerId[] = []): Promise<{ id: number; title: string; to: PeerId | null; role: "owner" | "reviewer" }[]> {
    requireLocalTaskPeer(peer);
    return this.reassignWork(peer, context, urgentOnly, false, undefined, also);
  }

  /** Read-only preview using the same assignment constraints as the roster relay. */
  rosterPreview(peer: PeerId): { id: number; title: string; role: "owner" | "reviewer"; to: PeerId | null }[] {
    requireLocalTaskPeer(peer);
    const routing = this.d.routing();
    return this.d.board.list().filter(task => !isClosedTaskState(task.state) && (task.owner === peer || task.reviewer === peer)).map(task => {
      const owner = task.owner === peer;
      if (!owner) return { id: task.id, title: this.publicTitle(task), role: "reviewer", to: null };
      const weights = this.weights(task.class, task);
      const pii = this.isPii(task);
      const candidates = relayCandidates(classPolicy(routing, task.class)?.peers ?? [], pii, { ...this.instanceRouting(), states: this.states() });
      const a = assign(task, this.states(), routing, { ...weights, offRoster: [...(weights.offRoster ?? []), peer], exclude: [peer], excludeOwners: this.plannerPullRecord(task)?.pull ? this.plannerFull(task) : [], candidates, waitsFor: this.waitsFor(task) });
      return { id: task.id, title: this.publicTitle(task), role: "owner", to: a.owner ?? null };
    });
  }

  /** A roster removal offers work through the quota relay's constraints, preserving assignments nobody can take. */
  async reassignForRoster(peer: PeerId, current?: () => void): Promise<{ id: number; title: string; to: PeerId | null; role: "owner" | "reviewer" }[]> {
    requireLocalTaskPeer(peer);
    return this.reassignWork(peer, undefined, false, true, current);
  }

  private async reassignWork(peer: PeerId, context: string | undefined, urgentOnly: boolean, roster: boolean, current?: () => void, also: readonly PeerId[] = []): Promise<{ id: number; title: string; to: PeerId | null; role: "owner" | "reviewer" }[]> {
    current?.();
    const moved: { id: number; title: string; to: PeerId | null; role: "owner" | "reviewer" }[] = [];
    const routing = this.d.routing(), why = roster ? `roster removal of ${peer}` : `budget pause of ${peer}`;
    // Budget context is screened exactly as before; a roster removal supplies no agent-written context.
    const moves = (t: Task) => (!urgentOnly || t.signals.includes("urgent")) && t.owner === peer && OPEN.includes(t.state);
    const contextWithheld = context && this.d.board.list().some((t) => moves(t) && !this.isPii(t)) ? await this.withholds("handoff", context) : false;
    current?.();
    for (const task of this.d.board.list()) {
      current?.();
      if (urgentOnly && !task.signals.includes("urgent")) continue;
      if (task.owner === peer && (OPEN.includes(task.state) || roster && task.state === "in_review")) {
        if (activeReviewStop(task) || waitingEscalation(task)) continue;
        if (!roster && this.checkoutBlocked(task)) {
          this.holdEscalation(task, this.escalationChoices(task), "budget", undefined, true);
          continue;
        }
        const pii = this.isPii(task);
        const candidates = relayCandidates(classPolicy(routing, task.class)?.peers ?? [], pii, { ...this.instanceRouting(), states: this.states() });
        if (this.plannerPullRecord(task)?.pull && !assign(task, this.states(), routing, { candidates, exclude: [...this.excluded(task), peer, ...also], excludeOwners: this.plannerFull(task), waitsFor: this.waitsFor(task), ...this.weights(task.class, task) }).owner) continue;
        // Budget keeps its original release/unassign behaviour for ordinary work. Roster changes the state in
        // assignOwner's same owner write only after routing has found somebody to take it.
        const back = !roster && task.state === "in_progress" ? this.d.board.update(task.id, HUB, "released", { state: "proposed" }, why) : task;
        let next: Task;
        try {
          next = await this.assignOwner(back, HUB, { current, candidates, exclude: [peer, ...also], event: "reassigned", reason: roster ? "manual" : "budget", note: why, ...(roster ? { roster: true } : { clearOnFail: true }), ...(context ? { context, contextWithheld } : {}) });
        } catch (e) {
          // The move is saved and its central #297 notice already spoke; relay the
          // remaining tasks and run the roster tail on the saved row as on success.
          if (!(e instanceof AssignmentUndeliveredError)) throw e;
          next = e.task;
        }
        // A saved assignment failure is retained, but never permits a revoked initiating operation to continue.
        current?.();
        if (!this.ownOwnerMove(back, next, HUB, "reassigned") && !this.ownOwnerMove(back, next, HUB, "unassigned")) continue;
        if (roster) {
          if (!next.owner || next.owner === peer) continue;
          this.releaseNotice(`task ${this.publicTitle(next)} moved from ${peer} to ${next.owner} (off roster)`);
          if (next.state === "in_review" && next.reviewer && next.reviewer !== task.reviewer && next.reviewer !== USER) this.releaseNotice(`task ${this.publicTitle(next)}: could not send the review request to ${next.reviewer}`, () => this.sendReview(next, next.reviewer!, `(${peer} owned this and is off roster.)`));
        }
        current?.();
        moved.push({ id: task.id, title: this.publicTitle(task), to: next.owner, role: "owner" });
      } else if (task.reviewer === peer && !isClosedTaskState(task.state)) {
        current?.();
        if (roster) {
          this.releaseNotice(`task ${this.publicTitle(task)}: its reviewer ${peer} is off roster and nobody else can review; the reviewer stays ${peer}; use ahub review ${task.id}`);
          continue;
        }
        const next = this.d.board.update(task.id, HUB, "reviewer changed", { reviewer: USER }, why, {}, task.history.length);
        this.reviewQuotaTaskChanged(next);
        moved.push({ id: task.id, title: this.publicTitle(task), to: USER, role: "reviewer" });
        current?.();
        this.withdrawRoleRequest(task, next, "reviewer");
        if (next.state === "in_review") this.releaseNotice(`task ${this.publicTitle(next)}: ${why}; use ahub review ${next.id}`);
      }
    }
    return moved;
  }

  /** What the local worker needs to know about the turn it is about to run. */
  turnPolicy(envs: Envelope[]): { route?: string; fixedModel?: string; pii: boolean; task?: string } | undefined {
    const found = envs.map((e) => (e.refs?.task ? this.d.board.get(Number(e.refs.task)) : undefined)).filter((t): t is Task => !!t);
    // One PII item makes the whole turn a PII turn: a digest can carry a PII task next to ordinary messages.
    const pii = envs.some((e) => e.private) || found.some((t) => this.isPii(t));
    if (!found.length) return pii ? { pii } : undefined;
    const policy = this.d.routing().classes[found[0]!.class]; // #2004: the model route still reads the class table; only owner routing is deprecated
    const about = found.find((t) => this.isPii(t)) ?? found[0]!; // the answer is filed under the PII task when there is one
    return { ...(policy?.route ? { route: policy.route } : {}), ...(policy?.fixed_model ? { fixedModel: policy.fixed_model } : {}), pii, task: String(about.id) };
  }

  /**
   * The whole public-text screen for metadata the hub itself reads from outside the board (a git branch name, #572): a PII
   * pattern, a secret shape and a path the project marks private. `nameable` alone is the pattern screen only.
   */
  publicMetadataText = (text: string): boolean => this.nameable(text) && !looksSecret(text) && !this.aboutPrivatePath("", text, undefined);

  private candidateTextAllowed(text: string, task?: Task): boolean {
    return (!task || !this.isPii(task)) && this.nameable(text) && !looksSecret(text) && !this.aboutPrivatePath("", text, task);
  }

  /** Candidate only: the person remains the sole acceptance authority. */
  async correct(by: PeerId, input: unknown): Promise<string> {
    const requestCheck = this.requestCheck(by);
    const args = correctionInput(input);
    const st = this.d.store;
    if (!st || !this.d.candidates) throw new PreEffectToolRefusal("memory correction unavailable");
    const screen: MemoryScreen = rows => this.d.candidateScreen?.(rows) ?? withoutPii(rows, this.d.routing(), this.d.cwd, this.d.piiPaths ?? []);
    const valid = () => {
      requestCheck();
      this.d.memoryCheck?.();
      if (this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("memory correction unavailable during a private turn");
      if (!this.candidateTextAllowed(JSON.stringify(args))) throw new PreEffectToolRefusal("memory correction withheld by privacy policy");
      return resolveVisibleMemory(st.store, st.project, screen, args.id);
    };
    const target = valid(), revision = candidateTargetRevision(target);
    if (await this.withholds("note", `${args.text}\n${args.reason}`)) throw new PreEffectToolRefusal("memory correction withheld by privacy policy");
    const current = valid();
    if (current.id !== target.id || candidateTargetRevision(current) !== revision) throw new PreEffectToolRefusal("memory correction target changed; read it again");
    const id = this.d.candidates.put({ project: st.project, kind: "correction", target: { id: current.id, revision }, proposedText: args.text, reason: args.reason,
      ...(current.kind === "decision" || current.kind === "contract" || current.kind === "fail" ? { noteKind: current.kind } : {}) }, "public");
    return `candidate:${id}; a person reviews it with amem review; memory was not edited`;
  }

  async remember(by: PeerId, input: RememberInput): Promise<string> { return (await this.rememberOutcome(by, input)).message; }

  /**
   * #802: what `remember` answered and whether it stored anything, so a caller never decides that from the wording. `saved` is a note in shared memory, `candidate` one held for a person's
   * review (stored, not yet evidence), `not_saved` a note nothing took. A refusal still throws and never reaches here.
   */
  async rememberOutcome(by: PeerId, input: RememberInput, review?: Task, writerSession?: string): Promise<{ message: string; outcome: "saved" | "candidate" | "not_saved" }> {
    const requestCheck = this.requestCheck(by);
    const text = composeRememberText(input);
    const task = input.task !== undefined ? this.d.board.get(Number(input.task)) : undefined;
    if (task && this.isPii(task)) throw new Error("notes about a PII task are not saved: shared memory excludes private data");
    // Shared with every other peer as well, so text that matches a PII pattern is refused like a note about a PII task.
    const title = String(input.title ?? "").trim();
    if (by !== USER) {
      let scoped = false;
      try { scoped = this.reviewObserverTurn(by, task?.id); } catch { throw new PreEffectToolRefusal("shared memory is held because the open review scope (sent comments, anchored findings, unsettled delivery or current review input) could not be checked; inspect ahub task list after recovery"); }
      if (scoped) throw new PreEffectToolRefusal(`shared memory is held while an open review scope (sent comments, anchored findings, unsettled delivery or current review input) exists; complete or review the task, ask the person to dismiss comments if appropriate, inspect ahub queue list --peer ${by} and explicitly settle any delivery, then wait for ordinary new input after completion`);
    }
    if (this.isPii({ signals: detectSignals({ title, detail: text, refs: {} }, this.d.routing(), this.d.cwd) })) throw new Error("this note matches a PII pattern and is not saved: shared memory excludes private data");
    if (input.horizon !== undefined && input.horizon !== "short" && input.horizon !== "long") throw new Error('horizon is "short" or "long"');
    if (input.scope !== undefined && input.scope !== "project" && input.scope !== "shared") throw new Error('scope is "project" or "shared"');
    if (!this.d.memory && !this.d.store) return { message: "memory is disabled; nothing saved", outcome: "not_saved" };
    // Long-term notes can leave the machine (#258); local storage does not relax secret exclusion.
    if (looksSecret(`${title}\n${text}`)) throw new Error("this note looks like it holds a secret (a key, token or password) and is not saved");
    if (this.aboutPrivatePath(title, text, task)) throw new Error("this note is about a path the project keeps private (pii.paths) and is not saved");
    if (await this.withholds("note", `${title}\n${text}`, task)) throw new Error("the PII screen did not clear this note, so it is not saved: shared memory excludes private data");
    requestCheck();
    const kind = (NOTE_KINDS as readonly string[]).includes(String(input.kind)) ? String(input.kind) as Kind : "finding";
    // #1329 part 2 (AC4): a memory review proposes and never writes. The caller passes the card only for a call in the
    // owner's turn on that card, so a note filed on any other task is an ordinary note; one filed in the review's turn is a
    // candidate attributed to the card and to the peer that wrote it.
    if (review) {
      if (!this.d.candidates || !this.d.store) return { message: "memory review proposals need the candidate sidecar, which is unavailable; nothing was saved", outcome: "not_saved" };
      const proposal = memoryReviewCandidate({ text, ...(title ? { title } : {}), noteKind: kind }, review.id, by);
      const id = this.d.candidates.put({ project: this.d.store.project, ...proposal.input }, "public", proposal.origin);
      return { message: `candidate:${id}; a memory review proposes only, and a person accepts it with amem review; task #${review.id} changed no note`, outcome: "candidate" };
    }
    const native = this.saveNative(by, kind, text, title, task, input.horizon === "long" || input.horizon === "short" ? input.horizon : undefined, input.scope === "shared" ? "shared" : "project", undefined, captureSessionKey(writerSession));
    if (native && "refused" in native) throw new PreEffectToolRefusal(`${native.refused}; save it with horizon "short" or correct the machine/repository privacy policy, then retry`);
    if (task && this.d.memory) this.markMemoryReference(task, by);
    const res = !native && this.d.memory ? await this.d.memory.save({ text, ...(title ? { title } : {}), project: this.d.project, metadata: { peer: by, kind, ...(task ? { task: task.id } : {}) } }) : undefined;
    if (!res && !native) return { message: "memory store unavailable; nothing saved", outcome: "not_saved" };
    if (!native && res && typeof res === "object" && "status" in res && res.status === "candidate") {
      return { message: "saved as a pending memory candidate; a person must review it before it becomes shared evidence", outcome: "candidate" };
    }
    const line = noteLine(by, kind, title ? `${title}: ${text}` : text);
    this.d.notify(line);
    // Display identity only: a queued recall may already contain this saved entry. Stored/captured text stays unchanged.
    this.d.share?.(by, native ? noteLine(by, kind, `mem:${native.id} ${title ? `${title}: ` : ""}${text}`) : line);
    return { message: `saved to shared memory${native ? ` (hub memory ${native.id.slice(0, 8)}, ${native.tier}-term)` : ""}; the other agents get it with their next message`, outcome: "saved" };
  }

  /** The task's key in the hub's store: unique across `ahub reset --all`, which restarts the ids. */
  private memoryKey(task: Task): string { return taskKey(this.d.store!.project, task); }

  /**
   * The long-term task a board task may join (#258). A peer names one of this project's; a person may name any (a link
   * across projects is a person's). Refused before any board write.
   */
  private goalFor(by: PeerId, ref: unknown): GoalView {
    if (!this.d.store) throw new PreEffectToolRefusal("goal: hub memory is off for this project");
    try { this.d.memoryCheck?.(); }
    catch { throw new PreEffectToolRefusal("goal: memory profile unavailable; inspect the selector and generation state before linking a long-term task"); }
    const g = typeof ref === "string" && ref.trim() ? this.d.store.store.goalOf(ref.trim().replace(/^goal:/, "")) : undefined;
    if (!g) throw new PreEffectToolRefusal(`goal: no long-term task ${JSON.stringify(ref).slice(0, 40)} (ahub goal list shows them)`);
    if (by !== USER && g.project !== this.d.store.project) throw new PreEffectToolRefusal("goal: that long-term task belongs to another project; linking across projects is a person's");
    if (g.state === "done" || g.state === "dropped") throw new PreEffectToolRefusal(`goal: that long-term task is ${g.state}`);
    return g;
  }
  /** Fence deletion before external memory writes; one marker survives store absence. */
  private markMemoryReference(task: Task, by: PeerId): void {
    if (!this.d.board.get(task.id)?.history.some(entry => entry.event === "memory reference started")) this.d.board.update(task.id, by, "memory reference started", {});
  }
  /** Record a long-term link, never for PII; failures remain notices. */
  private linkNative(task: Task, goal: GoalView, by: PeerId, instructed?: () => void): string {
    if (this.isPii(task)) { this.releaseNotice(`task #${task.id} is not linked to a long-term task: nothing about a PII task enters hub memory`); return "not linked (PII task)"; }
    try { this.d.memoryCheck?.(); instructed?.(); this.markMemoryReference(task, by); instructed?.(); this.d.store!.store.goalLink(goal.id, this.memoryKey(task), instructed ? "agent" : by); return `part of long-term task ${goal.id.slice(0, 8)}`; }
    catch (e) { if (instructed) throw e; this.releaseNotice(`task #${task.id}: the link to long-term task ${goal.id.slice(0, 8)} was not saved (${(e as Error).message})`); return "not linked"; }
  }
  /** A person links a board task of this project to a long-term task (`ahub goal link`). */
  linkGoal(by: PeerId, id: unknown, ref: unknown, instructed?: () => void): string {
    requireLocalTaskPeer(by);
    const task = this.d.board.get(Number(id));
    if (!task) throw new Error(`no task #${String(id).slice(0, 12)}`);
    if (instructed && this.isPii(task)) throw new PreEffectToolRefusal("Goal link unavailable. Check ahub goal list and select a public board task");
    const goal = this.goalFor(by, ref);
    return `task #${task.id}: ${this.linkNative(task, goal, by, instructed)}`;
  }

  /**
   * One note in the hub's own store (#258). Short-term while its task is open; on an approved task, or with horizon
   * long, decisions, contracts and fails are long-term. Fail-open: a store that cannot be written costs one notice.
   * The caller has screened the text for PII; never a PII task's.
   */
  private saveNative(by: PeerId, kind: Kind, text: string, title: string, task: Task | undefined, horizon?: Tier, scope: Scope = "project", symbols?: MemorySymbolNodes, session?: string): { id: string; tier: Tier; about: string[] } | { refused: string } | undefined {
    const st = this.d.store;
    if (!st || (task && this.isPii(task))) return undefined;
    let longTerm = horizon === "long" || (horizon !== "short" && !!task && task.state === "approved" && PROMOTED_KINDS.includes(kind));
    try { // never throws: callers run after a board write
      this.d.memoryCheck?.();
      // Approved, or settled in the store already: the snapshot the caller holds can predate an approval made while it awaited.
      const approved = !!task && (task.state === "approved" || st.store.settled(this.memoryKey(task)));
      const tier: Tier = horizon ?? (approved && PROMOTED_KINDS.includes(kind) ? "long" : "short");
      longTerm ||= tier === "long";
      const about = extractNodes(`${title}\n${text}`, { cwd: this.d.cwd, project: st.project, repo: st.repo, deny: st.deny, paths: [...(task?.refs.paths ?? []), ...(task?.plan?.paths ?? [])], symbols: symbols ? [] : task?.plan?.symbols?.map(normalizeMemorySymbolInput), ...(task ? { task: { id: task.id, created: task.created } } : {}) });
      // Existing notes remain immutable; the completion note connects actual symbols through the shared task node.
      if (symbols && task) {
        const taskNode = `task:${this.memoryKey(task)}`;
        about.splice(0, about.length, ...[...new Set([taskNode, ...symbols.nodes, ...about])].slice(0, 64).sort());
      }
      // A short-term note on a task already approved (before hub memory existed, or late): the note carries its own
      // deadline, so it is never taken for a source waiting for promotion and the note path settles nothing (#2371).
      const deferred = !!task && approved && tier === "short" && !st.store.settled(this.memoryKey(task));
      const row: NoteInput = { op: "note", project: st.project, scope, tier, kind, peer: by, ...(title ? { title } : {}), text, ...(task ? { task: this.memoryKey(task) } : {}), about, source: by === USER ? "person" : "hub", ...(deferred ? { expires: st.store.shortExpiry() } : {}) };
      if (tier === "long") {
        try {
          const result = this.memorySyncPolicy().screen(row);
          if (!result.ok) return { refused: `long-term note declined by ${result.rule}` };
        } catch { return { refused: "machine privacy policy unavailable" }; }
      }
      if (task) this.markMemoryReference(task, by);
      const id = st.store.note(row, { ownClock: horizon === "short", ...(session === undefined ? {} : { session }) });
      try { st.onNote?.(id); } catch { /* The native note is committed; an observer cannot make it fail. */ }
      return { id, tier, about: [...about] };
    } catch (e) {
      if (longTerm) return { refused: "machine privacy policy unavailable" };
      this.releaseNotice(`a ${kind} note was not saved to hub memory (${(e as Error).message})`);
      return undefined;
    }
  }

  /** Repair approved tasks whose notes were left unsettled by an interrupted write (#258, #1445). */
  reconcileMemory(): number {
    let n = 0;
    for (const settled of this.memoryRepairs()) if (settled) n++;
    return n;
  }

  reconcileMemoryInBatches({ signal, onBacklog, observe }: RecoveryOptions): Promise<number> {
    return reconcileMemoryBatches(this.memoryRepairs(onBacklog), signal, observe);
  }

  private memoryRepairs(onBacklog?: () => void): Generator<boolean> {
    const tasks = this;
    // The unresolved sweep runs after the first yield, so a start still answers requests before it reads the store.
    return (function* () {
      yield false;
      if (tasks.d.store) tasks.unresolvedAtStart = tasks.adoptUnresolved(tasks.d.store);
      yield* memoryRepairs(tasks.d, (task, store) => tasks.reconcileMemoryTask(task, store), onBacklog);
    })();
  }

  private reconcileMemoryTask(task: Task, store: MemoryStore): boolean {
    if (this.isPii(task)) return false;
    try {
      this.d.memoryCheck?.();
      const key = this.memoryKey(task);
      if (this.unresolvedAtStart?.has(key)) return false; // unresolved evidence is reported, never replayed
      // A key past the sweep bound is not in that set: its durable status decides before anything is settled.
      if (typeof store.settlementStatus === "function" && store.settlementStatus(key).status === "unresolved") { this.memorySettlement.adopt({ id: task.id, key }); return false; }
      return store.hasTask(key) && !store.settled(key, { includeLegacy: true }) && this.repairMemory(task);
    } catch { return false; /* Tried again at the next start. */ }
  }

  /**
   * A startup repair is not the control loop, so it settles now: the daemon answers memory reads against a settled board
   * from its first request. A store that cannot be settled here leaves the record to the queue's own bounded attempts.
   */
  private repairMemory(task: Task): boolean {
    const st = this.d.store;
    if (!st) return false;
    const target = { id: task.id, key: this.memoryKey(task) };
    try { this.d.memoryCheck?.(); } catch { return false; }
    if (this.memorySettlement.snapshot().entries.some(entry => entry.key === target.key && entry.state === "unresolved")) return false; // reported, never replayed
    // The durable status decides, never settle's return value: a call that returned may still have left a partial write.
    let threw = false;
    try { st.store.settle(target.key, task.reviewer ?? task.owner ?? HUB); } catch { threw = true; }
    let status: ReturnType<MemoryStore["settlementStatus"]> | undefined;
    const hasStatus = typeof st.store.settlementStatus === "function";
    try { status = hasStatus ? st.store.settlementStatus(target.key) : undefined; } catch { status = undefined; }
    // The settled() fallback is only for a store without a status method. A real store always decides by settlementStatus,
    // because settled() only says a settle row exists and does not check receipts or promotions.
    if (!threw && (hasStatus ? status?.status === "complete" : st.store.settled(target.key))) { this.memorySettlement.markSettled(); return true; }
    // Only a status that shows nothing was written may go back to the queue's bounded attempts; anything else stays visible and is not replayed.
    if (threw && status?.status === "none") this.memorySettlement.enqueue(target);
    else this.memorySettlement.adopt(target);
    return false;
  }

  /**
   * Keys the store reports as attempted but unresolved: adopted as visible unresolved entries, never replayed. The sweep
   * is bounded at SWEEP_MAX keys and pages. Past the bound the set is only a shortcut: reconcileMemoryTask checks the
   * durable status of every key it is about to settle, so a key the sweep did not reach is still never replayed.
   */
  private adoptUnresolved(st: NonNullable<Tasks["d"]["store"]>): Set<string> | undefined {
    const keys = new Set<string>();
    if (typeof st.store.unresolvedSettlementKeys !== "function") return undefined;
    try {
      let after: string | undefined;
      for (let pages = 0; pages < SWEEP_MAX; pages++) {
        const page = st.store.unresolvedSettlementKeys(st.project, { after });
        for (const key of page.keys) {
          if (keys.size >= SWEEP_MAX) return keys;
          keys.add(key);
          const id = /#(\d+)@\d+$/.exec(key)?.[1];
          const task = id === undefined ? undefined : this.d.board.get(Number(id));
          if (task?.state === "approved" && this.memoryKey(task) === key && !this.isPii(task)) this.memorySettlement.adopt({ id: task.id, key });
        }
        after = page.next;
        if (after === undefined) break;
      }
    } catch { return undefined; /* Without a complete sweep the point predicates still never replay a key this run holds unresolved. */ }
    return keys;
  }

  private settleMemory(task: Task): boolean {
    if (!this.d.store || this.isPii(task)) return false;
    return this.memorySettlement.enqueue({ id: task.id, key: this.memoryKey(task) });
  }

  /** Standalone outbound rules plus the hub's current routing and project-private-path policy. */
  private memorySyncPolicy() {
    const st = this.d.store!;
    const hostScreen = (row: Record<string, unknown>) => {
      const taskKeyValue = typeof row.task === "string" ? row.task : undefined;
      const match = taskKeyValue ? /#(\d+)@(\d+)$/.exec(taskKeyValue) : null;
      const task = match ? this.d.board.get(Number(match[1])) : undefined;
      const taskPaths = task && String(task.created) === match?.[2] ? [...(task.refs.paths ?? []), ...(task.plan?.paths ?? [])] : [];
      const title = typeof row.title === "string" ? row.title : "";
      const text = typeof row.text === "string" ? row.text : "";
      const about = Array.isArray(row.about) ? row.about.filter((value): value is string => typeof value === "string") : [];
      const extraText = JSON.stringify(Object.fromEntries(Object.entries(row).filter(([key]) => !["title", "text", "about", "task", "project"].includes(key))));
      const note = { title, text: `${text}\n${extraText}`, about: [...about, ...taskPaths.map(path => `path:${path}`)], ...(typeof row.task === "string" ? { task: row.task } : {}), ...(typeof row.project === "string" ? { project: row.project } : {}) };
      const safe = withoutPii([note], this.d.routing(), this.d.cwd, this.d.piiPaths ?? []);
      const privatePath = mentionsPrivatePath(`${title}\n${text}\n${extraText}`, note.about, this.d.piiPaths ?? [], this.d.cwd);
      return safe.length && !privatePath ? { ok: true as const } : { ok: false as const, rule: "hub privacy policy: PII pattern or private path" };
    };
    return createMemorySyncPolicy({ home: st.store.profile.home, cwd: this.d.cwd, denyPaths: st.deny, piiPatterns: this.d.routing().signals.pii_patterns, hostScreen });
  }

  /**
   * Whether a note names, or its task touches, a path the current `pii.paths` makes private: checked before either memory
   * backend sees it, whatever the task's signals said when it was proposed.
   */
  private aboutPrivatePath(title: string, text: string, task: Task | undefined): boolean {
    const st = this.d.store;
    // No denylist here: a path the graph leaves out is still checked against the privacy policy.
    const about = extractNodes(`${title}\n${text}`, { cwd: this.d.cwd, project: st?.project ?? this.d.project, repo: st?.repo ?? this.d.project, deny: [],
      paths: [...(task?.refs.paths ?? []), ...(task?.plan?.paths ?? [])], symbols: task?.plan?.symbols });
    return mentionsPrivatePath(`${title}\n${text}`, about, this.d.piiPaths ?? [], this.d.cwd);
  }

  /** Auto notes: only transitions that carry content, never for PII. */
  private note(task: Task, by: PeerId, kind: Kind, text: string, withheld = false, symbols?: MemorySymbolNodes): void {
    if (this.isPii(task) || (!this.d.memory && !this.d.store)) return;
    // Model-written text must clear the host PII screen (#198/#69); long-term memory may sync (#258). No secrets.
    if (withheld || !this.nameable(text)) return this.releaseNotice(`task #${task.id}: a ${kind} note was not saved to shared memory (${this.whyWithheld(text)})`);
    if (looksSecret(text)) return this.releaseNotice(`task #${task.id}: a ${kind} note was not saved to shared memory (it looks like it holds a secret)`);
    const title = `agent-hub task #${task.id}: ${task.title}`.slice(0, 120);
    if (this.aboutPrivatePath(title, text, task)) return this.releaseNotice(`task #${task.id}: a ${kind} note was not saved to shared memory (it is about a private path)`);
    const native = this.saveNative(by, kind, text, title, task, undefined, "project", symbols);
    if (native && "refused" in native) return this.releaseNotice(`task #${task.id}: a ${kind} note was not saved to shared memory (${native.refused})`);
    if (native && "id" in native && this.d.store?.onGeneratedNote) {
      try {
        // Existing repository metadata is warmed by normal task admission/completion, never a new provenance probe.
        // At the extraction ceiling completeness is unknown. Keep the old bytes rather than a partial proof.
        if (this.d.privateTurn?.(by) === false && this.memoryCodeEligible(task) && native.about.length < 64 && !symbols?.truncated && !symbols?.unknown) {
          const anchors = generatedRecordAnchors(native.about);
          if (anchors && anchors.every(anchor => this.nameable(anchor))) this.d.store.onGeneratedNote({ id: native.id, anchors });
        }
      } catch { /* Callback/privacy uncertainty cannot affect a saved note or the preceding board write. */ }
    }
    if (!native && this.d.memory) {
      try { this.markMemoryReference(task, by); } catch { return this.releaseNotice(`task #${task.id}: memory reference could not be recorded; note was not saved`); }
      void this.d.memory.save({ text, title, project: this.d.project, metadata: { peer: by, task: task.id, kind } });
    }
  }

  /**
   * #1221 T2: one accepted supervision proposal's notice, to the owners of the tasks it names. A delivery through the
   * same owner path `tell` uses, never a board write: the task's own result stays in its history and a later review of
   * that result stays a separate record. The person is not told here (the console owns that), and a private task is
   * refused, so nothing about one leaves the machine.
   */
  supervisionNotice(task: number, other: number | undefined, body: string): { sent: PeerId[]; refused?: string } {
    const primary = this.d.board.get(task);
    if (!primary) return { sent: [], refused: `task #${task} is not on the board` };
    if (this.isPii(primary)) return { sent: [], refused: "a private task is never proposed on" };
    const partner = other === undefined ? undefined : this.d.board.get(other);
    if (other !== undefined && partner && this.isPii(partner)) return { sent: [], refused: "a private task is never proposed on" };
    const targets = [...new Set([primary.owner, partner?.owner].filter((peer): peer is PeerId => !!peer && peer !== USER && peer !== HUB))];
    if (!targets.length) return { sent: [], refused: "the task has no owner to tell" };
    for (const peer of targets) this.d.bus.publish(newEnvelope(HUB, body, { to: [peer], kind: "task", priority: "important", refs: { task: String(task), taskRecipient: "owner" } }));
    return { sent: targets };
  }

  private tell(task: Task, body: string, pii: boolean, audience: "owner" | "withdrawal" = "owner", reviewObserverExcluded = false): void {
    if (!task.owner || task.owner === USER) return;
    this.d.bus.publish(newEnvelope(HUB, body, { to: [task.owner], kind: reviewObserverExcluded ? "review" : "task", priority: "important", refs: { task: String(task.id), ...(reviewObserverExcluded ? { reviewPackage: `finding-${crypto.randomUUID()}` } : {}), ...(audience === "owner" ? { taskRecipient: "owner" as const } : {}) }, ...(pii ? { private: true } : {}) }));
  }
}

export { LOCAL } from "./routing.ts";
