// #1830 S7: the board's value types, row parsers and store port, moved out of `board.ts` so each domain module and `Board` share
// one declaration of them. `board.ts` re-exports every name it exported before, so importers of `board.ts` are unchanged.
import type { ReviewHistory } from "./review-stop.ts";
import { ALL_PLAN_KEYS, type TaskClass } from "./task-classes.ts";
import { GUIDANCE_HASH_HEX_LENGTH } from "./guidance-variants.ts";
import { EXECUTION_LINK_LIMITS, EXECUTION_LINK_TURN_BYTES } from "./execution-links.ts";
import { EXECUTION_REFERENCE_LIMITS } from "./execution-reference.ts";
import type { AttemptReceiptV1 } from "./research-runner.ts";
import { canonicalJson } from "./packs.ts";
import { protocolHash, type ComparisonPlanV1 } from "./research-experiments.ts";
import type { InvocationRow } from "./invocations.ts";
import { parseTaskCodeSymbols, type TaskCodeSymbols } from "./task-code-symbols.ts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { planFingerprint } from "./plan-conformance.ts";
import type { PlannerReason } from "./routing.ts";
import type { ReviewerPoolReason } from "./reviewer-pool.ts";
import type { GitHubSource } from "./github-import.ts";
import type { Database } from "./db-schema.ts";
import type { PlanningFields, Release, ReleaseState } from "./planning.ts";
import { parseMilestoneInput, milestoneId, milestoneRevision, milestoneActor, milestoneHistory, type Milestone, type MilestoneSuggestion, type SuggestionItemKind, type SuggestionState, type DecomposePart, type DecomposeIntake, type DecompositionState, type MilestoneDecomposition, type DecompositionAccept } from "./roadmap.ts";
import { HUB, type PeerId } from "./envelope.ts";
import type { AuditProfile, AuditUnit } from "./security-audit.ts";
import type { ReviewCheckoutEvidence } from "./review-checkout.ts";
import type { SweepRecord } from "./task-sweep.ts";
import type { SpecAcceptance, SdlcReceipt } from "./sdlc.ts";
import type { ReviewFindingSet } from "./review-findings.ts";
import type { SecurityPassRecord } from "./security-pass.ts";
import type { DeliverableRecord } from "./deliverables.ts";
import type { CostPlan, ReviewCost } from "./cost-governance.ts";
import type { FilingFact } from "./filing-fact.ts";
import type { SpecTaskReport } from "./specs-task.ts";
import { campaignHash, parseResearchCampaign, type ResearchCampaignContract, type ResearchCampaignStatus, type ResearchUnit } from "./research-campaign.ts";
import { parseSurveyFindings, parseSurveyVetDecisions, surveyArray, surveyObject, surveyPath, surveyText, type SurveyFinding, type SurveyVetDecision, SURVEY_FOCUS, type SurveyFocus } from "./advisor-survey.ts";
import type { ConsideredEntry } from "./considered-findings.ts";
import { parseSpecReadbackReport, READBACK_STORE_BYTES, type SpecReadbackReport } from "./spec-readback.ts";
import type { Board } from "./board.ts";

/** The one write path every domain shares with `Board`: its database handle and the transaction wrappers that keep a change observable only once committed. */
export interface BoardStore {
  readonly db: Database;
  atomic<T>(write: () => T): T;
  taskWrite<T extends { changes: number }>(write: () => T): T;
  statusRevision(): number;
  /** Whether `Board` already holds an open batch, so a nested `atomic` would be refused. */
  batching(): boolean;
  /** Record one changed row with the host: while a batch is open it is held until that batch commits. */
  changed(task: Task, entry: HistoryEntry, previous: Task | undefined): void;
}


export interface StoredSurvey { id: number; task: number; taskCreated: number; repo: string; ref: string; focus?: SurveyFocus; by: string; at: number; withheld?: true }
export interface StoredSurveyFinding { finding: SurveyFinding; foundBy: string; foundAt: number; decision?: SurveyVetDecision; decisionBy?: string; decisionAt?: number }
export interface SurveyPreparedCard { id: string; key: string; title: string; detail: string; class: "plan" | "triage"; refs?: TaskRefs; signals?: string[]; reopens?: number; reopenReason?: string }
export interface SurveyApplyInput { findings: SurveyFinding[]; decisions: SurveyVetDecision[]; by: string; at: number; cards?: SurveyPreparedCard[]; rejections?: ConsideredEntry[]; reconsiderations?: ConsideredEntry[]; withheld?: true }
export interface SurveyWriteFence { boardRevision: number; taskCreated: number; taskFlowRevision: number; owner: string }
export interface StoredRejectedFinding { id: number; entry: ConsideredEntry; reconsideredBy: number[] }
/**
 * #1658: one read-back request per task incarnation, issue and body edit time. The request is stored on it like a survey
 * report; `reader` is the peer the hub asked and `report` is what it sent back, only through `readbackReport`.
 */
export interface StoredReadback { id: number; task: number; taskCreated: number; repo: string; issue: number; lastEditedAt: string | null; updatedAt: string; reader: string; by: string; at: number; report?: SpecReadbackReport; missingRefs?: string[] }
export const SURVEY_STORE_LIMIT = 1000, SURVEY_STORE_BYTES = 64 * 1024;
export const surveyStorageFailure = (): never => { throw new Error("survey storage invalid; stop the hub and restore a trusted hub.db backup before retrying"); };
export const readbackStorageFailure = (): never => { throw new Error("spec read-back storage invalid; stop the hub and restore a trusted hub.db backup before retrying"); };
export const surveyInputFailure = (): never => { throw new Error("invalid survey storage input or changed binding"); };
export const surveyInteger = (value: unknown, min = 1): number => typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : surveyInputFailure();
export const surveyHash = (body: string) => createHash("sha256").update(body).digest("hex");
export function surveyCreateInput(input: unknown): Omit<StoredSurvey, "id"> {
  const row = surveyObject(input, ["task", "taskCreated", "repo", "ref", "focus", "by", "at", "withheld"]);
  if (typeof row.ref !== "string" || !/^[a-f0-9]{40}$/.test(row.ref) || row.withheld !== undefined && row.withheld !== true) return surveyInputFailure();
  return { task: surveyInteger(row.task), taskCreated: surveyInteger(row.taskCreated, 0), repo: surveyText(row.repo, 1024), ref: row.ref,
    ...(row.focus === undefined ? {} : { focus: (typeof row.focus === "string" && (SURVEY_FOCUS as readonly string[]).includes(row.focus) ? row.focus as SurveyFocus : surveyInputFailure()) }), by: surveyText(row.by, 128), at: surveyInteger(row.at, 0), ...(row.withheld === true ? { withheld: true } : {}) };
}
const readbackStamp = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 40 && !Number.isNaN(Date.parse(value));
/** #1658: a read-back row is the request plus, once sent, the reader's bounded report, inside the bound the parser accepts; never a verdict or a score. */
export function readbackInput(input: unknown): Omit<StoredReadback, "id"> {
  const row = surveyObject(input, ["task", "taskCreated", "repo", "issue", "lastEditedAt", "updatedAt", "reader", "by", "at", "report", "missingRefs"]);
  if (!readbackStamp(row.updatedAt) || row.lastEditedAt !== null && !readbackStamp(row.lastEditedAt)
    || !Number.isSafeInteger(row.issue) || (row.issue as number) < 1
    || row.report !== undefined && row.missingRefs === undefined) return surveyInputFailure();
  const refs = row.missingRefs === undefined ? undefined : surveyArray(row.missingRefs, 64).map(surveyPath);
  if (refs && new Set(refs).size !== refs.length) return surveyInputFailure();
  const report = row.report === undefined ? undefined : parseSpecReadbackReport(row.report);
  const body = { task: surveyInteger(row.task), taskCreated: surveyInteger(row.taskCreated, 0), repo: surveyText(row.repo, 1024), issue: row.issue as number,
    lastEditedAt: (row.lastEditedAt ?? null) as string | null, updatedAt: row.updatedAt, reader: surveyText(row.reader, 128), by: surveyText(row.by, 128), at: surveyInteger(row.at, 0) };
  if (report && report.task !== body.task) return surveyInputFailure();
  const value = { ...body, ...(report === undefined ? {} : { report, missingRefs: refs! }) };
  if (Buffer.byteLength(JSON.stringify(value)) > READBACK_STORE_BYTES) return surveyInputFailure();
  return value;
}
export function surveyStoredFinding(input: unknown): StoredSurveyFinding {
  const row = surveyObject(input, ["finding", "foundBy", "foundAt", "decision", "decisionBy", "decisionAt"]), finding = parseSurveyFindings([row.finding])[0]!;
  const decision = row.decision === undefined ? undefined : parseSurveyVetDecisions([row.decision])[0]!;
  if (decision && decision.id !== finding.id || !decision && (row.decisionBy !== undefined || row.decisionAt !== undefined)) return surveyInputFailure();
  return { finding, foundBy: surveyText(row.foundBy, 128), foundAt: surveyInteger(row.foundAt, 0),
    ...(decision ? { decision, decisionBy: surveyText(row.decisionBy, 128), decisionAt: surveyInteger(row.decisionAt, 0) } : {}) };
}

export const GUIDANCE_VARIANT_SELECT = `SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=${GUIDANCE_HASH_HEX_LENGTH} THEN id END AS id,CASE WHEN typeof(body)='text' AND length(CAST(body AS BLOB))<=? THEN body END AS body,
      CASE WHEN typeof(body_sha256)='text' AND length(CAST(body_sha256 AS BLOB))<=${GUIDANCE_HASH_HEX_LENGTH} THEN body_sha256 END AS body_sha256,
      CASE WHEN typeof(created_by)='text' AND length(CAST(created_by AS BLOB))<=${EXECUTION_REFERENCE_LIMITS.id} THEN created_by END AS created_by,CASE WHEN typeof(created_at)='integer' THEN created_at END AS created_at,
      CASE WHEN withdrawn_by IS NULL OR typeof(withdrawn_by)='text' AND length(CAST(withdrawn_by AS BLOB))<=${EXECUTION_REFERENCE_LIMITS.id} THEN withdrawn_by END AS withdrawn_by,CASE WHEN withdrawn_at IS NULL OR typeof(withdrawn_at)='integer' THEN withdrawn_at END AS withdrawn_at,
      CASE WHEN withdrawn_at IS NULL OR typeof(withdrawn_at)='integer' THEN 1 ELSE 0 END AS valid_withdrawn_at,
      CASE WHEN withdrawn_by IS NULL OR typeof(withdrawn_by)='text' AND length(CAST(withdrawn_by AS BLOB))<=${EXECUTION_REFERENCE_LIMITS.id} THEN 1 ELSE 0 END AS valid_withdrawn_by`;

/** Internal host capability; never accepted from a control or tool argument. */
export const HOST_MERGE_ADOPTION = Symbol("host merge adoption");
/** Host-only write for an AREV approval held by precisely carried blocking ids. */
export const HOST_AREV_CARRIED = Symbol("host AREV carried review");
/** Internal publication capability, independent of the person-only acceptance API. */
export const HOST_SPEC_ACCEPTANCE_CARRY = Symbol("host spec acceptance carry");
/**
 * Internal capability for R2 part 2 (#1480): the draft `roadmapDecomposePart` stages for an accepted part is held exactly like the
 * person's intake draft. A Symbol cannot arrive in a tool argument, so no caller can stage a hidden draft through it.
 */
export const HOST_ROADMAP_DRAFT = Symbol("host roadmap acceptance draft");
export interface SpecAcceptanceCommit { source: number; cancellationRevision: number; acceptance: SpecAcceptance; }

export interface ResearchCampaignRecord {
  id: string;
  project: string;
  parentTaskId: number;
  revision: number;
  status: ResearchCampaignStatus;
  contract: ResearchCampaignContract;
  hash: string;
  private: boolean;
  createdBy: PeerId;
  createdAt: number;
  approvedBy?: PeerId;
  approvedAt?: number;
  closedBy?: PeerId;
  closedAt?: number;
  closedReason?: string;
  dispatchVersion?: 1;
  eligibleOwners?: string[];
}
export interface ResearchUnitBinding {
  campaignId: string;
  revision: number;
  unitId: string;
  taskId: number;
  round: number;
  purpose: ResearchUnit["purpose"];
  adopted: boolean;
}
export interface PreparedResearchUnit {
  unitId: string;
  create?: Parameters<Board["propose"]>[1];
  adopt?: { taskId: number; flowRevision: number };
  reuse?: { taskId: number; flowRevision: number };
}

export interface ResearchCampaignRow {
  id: string; project: string; parent_task_id: number; revision: number; status: string; body: string | null; body_sha256: string; private: number;
  created_by: string; created_at: number; approved_by: string | null; approved_at: number | null;
  closed_by: string | null; closed_at: number | null; closed_reason: string | null;
}
export interface ResearchHandoffRow { campaign_id: string; unit_id: string; seq: number; revision: number; task_id: number; body: string | null; by_peer: string; at: number; private: number }
export interface ResearchUnitRow { campaign_id: string; revision: number; unit_id: string; task_id: number; round: number; purpose: string; adopted: number }
export const RESEARCH_CAMPAIGN_SELECT = "SELECT id,project,parent_task_id,revision,status,CASE WHEN length(CAST(body AS BLOB)) <= 65536 THEN body END AS body,body_sha256,private,created_by,created_at,approved_by,approved_at,closed_by,closed_at,closed_reason FROM research_campaigns";
export const researchFailure = (): Error => new Error("research campaign state is invalid, changed or corrupt");
export const researchId = (value: unknown): value is string => typeof value === "string" && value.length === 15 && /^rc-[0-9a-f]{12}$/.test(value);
export const researchInteger = (value: unknown, minimum = 1): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
export const researchText = (value: unknown, max = 512): value is string => typeof value === "string" && value.length > 0 && value.length <= max && Buffer.byteLength(value, "utf8") <= max && Buffer.from(value, "utf8").toString("utf8") === value;
export function checkedResearchCampaign(record: ResearchCampaignRecord): ResearchCampaignRecord {
  if (!researchId(record.id) || !researchText(record.project) || !researchInteger(record.parentTaskId) || !researchInteger(record.revision) ||
    !["draft", "approved", "superseded", "closed"].includes(record.status) || typeof record.private !== "boolean" || !researchText(record.createdBy) || !researchInteger(record.createdAt, 0)) throw researchFailure();
  const contract = parseResearchCampaign(record.contract), hash = campaignHash(contract);
  if (record.hash !== hash || (record.approvedBy === undefined) !== (record.approvedAt === undefined) ||
    record.approvedBy !== undefined && (!researchText(record.approvedBy) || !researchInteger(record.approvedAt, 0)) ||
    (record.closedBy === undefined) !== (record.closedAt === undefined) || (record.closedBy === undefined) !== (record.closedReason === undefined) ||
    record.closedBy !== undefined && (!researchText(record.closedBy) || !researchInteger(record.closedAt, 0) || !researchText(record.closedReason, 4096)) ||
    ["approved", "superseded"].includes(record.status) && record.approvedBy === undefined || record.status === "closed" && record.closedBy === undefined ||
    record.status !== "closed" && record.closedBy !== undefined || record.status === "draft" && record.approvedBy !== undefined) throw researchFailure();
  return { ...record, contract, hash };
}
export function researchCampaignFromRow(row: ResearchCampaignRow): ResearchCampaignRecord {
  try {
    if (typeof row.body !== "string" || ![0, 1].includes(row.private)) throw researchFailure();
    return checkedResearchCampaign({ id: row.id, project: row.project, parentTaskId: row.parent_task_id, revision: row.revision, status: row.status as ResearchCampaignStatus,
      contract: JSON.parse(row.body) as ResearchCampaignContract, hash: row.body_sha256, private: row.private === 1, createdBy: row.created_by, createdAt: row.created_at,
      ...(row.approved_by !== null ? { approvedBy: row.approved_by } : {}), ...(row.approved_at !== null ? { approvedAt: row.approved_at } : {}),
      ...(row.closed_by !== null ? { closedBy: row.closed_by } : {}), ...(row.closed_at !== null ? { closedAt: row.closed_at } : {}), ...(row.closed_reason !== null ? { closedReason: row.closed_reason } : {}) });
  } catch { throw researchFailure(); }
}

export const EXECUTION_REFERENCE_SELECT = `SELECT
  CASE WHEN length(CAST(id AS BLOB))=64 THEN id END AS id,
  CASE WHEN length(CAST(project_id AS BLOB)) BETWEEN 1 AND 256 THEN project_id END AS project_id,
  task_id,task_created,
  CASE WHEN length(CAST(from_json AS BLOB))<=${EXECUTION_LINK_LIMITS.referenceBytes} THEN from_json END AS from_json,
  CASE WHEN length(CAST(from_sha256 AS BLOB))=64 THEN from_sha256 END AS from_sha256,
  CASE WHEN length(CAST(reference_json AS BLOB))<=${EXECUTION_LINK_LIMITS.referenceBytes} THEN reference_json END AS reference_json,
  CASE WHEN length(CAST(reference_sha256 AS BLOB))=64 THEN reference_sha256 END AS reference_sha256,
  CASE WHEN length(CAST(recorded_by AS BLOB)) BETWEEN 1 AND ${EXECUTION_LINK_LIMITS.actor} THEN recorded_by END AS recorded_by,
  CASE WHEN turn IS NULL OR length(CAST(turn AS BLOB))<=${EXECUTION_LINK_TURN_BYTES} THEN turn ELSE '' END AS turn,
  recorded_at FROM execution_reference_links`;

export interface ExperimentComparisonPlanRecord {
  hash: string;
  project: string;
  recordedForTaskId: number;
  plan: ComparisonPlanV1;
  by: PeerId;
  at: number;
  private: boolean;
}
export interface ExperimentProtocolApproval { protocolHash: string; evaluatorHash: string; approvedBy: PeerId; at: number }
export type ExperimentProtocolContext = { state: "unknown" } | { state: "predeclared" } | { state: "post-hoc"; priorFinal: { attemptId: string; endSeq: number } };
export interface ExperimentComparisonPlanRow { row_id?: number; hash: string; project: string; campaign_id: string; campaign_revision: number; task_id: number; body: string | null; by_peer: string; at: number; private: number }
export interface ExperimentProtocolApprovalRow { protocol_hash: string; evaluator_hash: string; approved_by: string; at: number }
export interface ExperimentProtocolContextRow { protocol_hash: string; prior_attempt_id: string | null; prior_end_seq: number | null; context_sha256: string }
export const EXPERIMENT_PLAN_SELECT = "SELECT rowid AS row_id,hash,project,campaign_id,campaign_revision,task_id,CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,by_peer,at,private FROM research_plans";

export interface ExperimentProtocolRow { hash: string; project: string; campaign_id: string; campaign_revision: number; task_id: number; body: string | null; by_peer: string; at: number; private: number }
export interface ExperimentAttemptRow { row_id?: number; attempt_id: string; project: string; campaign_id: string; campaign_revision: number; protocol_hash: string; task_id: number; idempotency_key: string; body: string | null; body_sha256: string; by_peer: string; at: number; private: number }
export interface ExperimentEventRow { attempt_id: string; project: string; seq: number; idempotency_key: string; kind: string; body: string | null; body_sha256: string; by_peer: string; at: number; private: number }
export interface RunnerReceiptRecord {
  receipt: AttemptReceiptV1; signature: string; publicKey: string; keyHash: string; bodyHash: string;
  seq: number; by: PeerId; at: number; private: boolean;
}
export interface RunnerReceiptRow { receipt_id: string; project: string; attempt_id: string; event_seq: number; body: string | null; body_sha256: string; by_peer: string; at: number; private: number }
export const RUNNER_RECEIPT_SELECT = "SELECT receipt_id,project,attempt_id,event_seq,CASE WHEN length(CAST(body AS BLOB))<=131072 THEN body END AS body,body_sha256,by_peer,at,private FROM research_runner_receipts";
export interface ExperimentObservationRow { attempt_id: string; event_seq: number; body: string | null; body_sha256: string }
export const EXPERIMENT_PROTOCOL_SELECT = "SELECT hash,project,campaign_id,campaign_revision,task_id,CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,by_peer,at,private FROM research_protocols";
export const EXPERIMENT_ATTEMPT_SELECT = "SELECT rowid AS row_id,attempt_id,project,campaign_id,campaign_revision,protocol_hash,task_id,idempotency_key,CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,body_sha256,by_peer,at,private FROM research_attempts";
export const EXPERIMENT_EVENT_SELECT = "SELECT attempt_id,project,seq,idempotency_key,kind,CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,body_sha256,by_peer,at,private FROM research_attempt_events";
export const experimentFailure = (): Error => new Error("experiment state is invalid, changed or corrupt");
export const experimentHash = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");
export const experimentHashValid = (value: unknown): value is string => typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
export const experimentIdValid = (value: unknown): value is string => typeof value === "string" && /^ra-[0-9a-f]{12}$/.test(value);
export const experimentPage = (after: number, limit: number): void => {
  if (!researchInteger(after, 0) || !researchInteger(limit) || limit > 50) throw experimentFailure();
};

/** #1647: why a planner split or handed off this task. A closed set, so the board can group cost and rework by it; absent on every task proposed before it existed. */
export const TASK_REASONS = ["explore", "parallel", "context", "verify", "capability", "person"] as const;
export type TaskReason = (typeof TASK_REASONS)[number];
/** #1403 A4: one security audit as stored. `units` is the ledger; it changes only through `Board.auditReport`. */
export interface StoredAudit { id: number; task: number; taskCreated: number; ref: string; since?: string; profile: AuditProfile; scoped: boolean; at: number; by: string; units: AuditUnit[] }
export const EVIDENCE_HISTORY_WINDOW = 1024;
export type TaskState = "backlog" | "proposed" | "in_progress" | "in_review" | "approved" | "changes_requested" | "cancelled";

export const isClosedTaskState = (state: string): boolean => state === "approved" || state === "cancelled";
export interface TaskOffer { envelopeId: string; owner: PeerId; assignmentFlowRevision: number; pullOnly?: boolean }
export interface TaskCancellation { reason: string; supersededBy?: string; flowRevision: number; withheld?: true }
/** Metadata only: source task text, plans and growing histories never enter a carry lookup. */
export interface SpecAcceptanceCandidate {
  id: number; created: number; state: "cancelled"; refs: TaskRefs; signals: string[];
  supersededBy: string; cancellationRevision: number; withheld: boolean;
  repo: unknown; issue: unknown; acceptance: unknown;
}
// ponytail: one 32-source snapshot; larger sets need a bounded paginated lookup with a shared currentness proof.
export const SPEC_ACCEPTANCE_SOURCE_LIMIT = 32;
export const SPEC_ACCEPTANCE_FIELD_BYTES = 64 * 1024;
export const SPEC_ACCEPTANCE_TOTAL_BYTES = 256 * 1024;

export const TASK_STALL_CODES = ["tests", "spec", "network", "worktree", "roster", "pull-only", "not-attached", "excluded", "owner-admission", "offline", "paused", "failing", "pii", "policy", "route_unavailable", "cancelled", "unavailable", "no-writes", "queue-count", "queue-age", "queue-age-unknown"] as const;
export type TaskStallCode = (typeof TASK_STALL_CODES)[number];
export interface TaskStall { task: number; signature: string; replanRevision: number; cause: { kind: "reservation" | "no-eligible-peer" | "cancelled-dependency" | "no-writes"; peer?: string; dependency?: number; code: TaskStallCode; turns?: number; acceptance?: number; refusals?: { peer: string; code: TaskStallCode }[] }; at: number }

export const QUEUE_PRESSURE_STALL = "CASE WHEN length(CAST(payload AS BLOB)) <= 65536 THEN CASE WHEN json_valid(payload) THEN json_extract(payload,'$.cause.kind')='no-eligible-peer' AND json_extract(payload,'$.cause.code') IN ('queue-count','queue-age','queue-age-unknown') ELSE 0 END ELSE 0 END";
export interface QueuePressureStallPage { rows: TaskStall[]; afterTask: number; done: boolean }
export function parseStall(payload: string, task?: number): TaskStall | undefined {
  try {
    const value = JSON.parse(payload) as TaskStall, cause = value.cause;
    const peer = (id: unknown) => typeof id === "string" && /^[a-z][a-z0-9_-]{0,63}$/i.test(id);
    if (task !== undefined && value.task !== task || Object.keys(value).some(key => !["task", "signature", "replanRevision", "cause", "at"].includes(key)) || !Number.isSafeInteger(value.task) || value.task < 1 || !Number.isSafeInteger(value.replanRevision) || value.replanRevision < 0 || !Number.isFinite(value.at)
      || !cause || !["reservation", "no-eligible-peer", "cancelled-dependency", "no-writes"].includes(cause.kind) || !TASK_STALL_CODES.includes(cause.code)
      || cause.kind === "no-writes" && (cause.code !== "no-writes" || !peer(cause.peer) || !Number.isSafeInteger(cause.turns) || cause.turns! < 1 || !Number.isSafeInteger(cause.acceptance) || cause.acceptance! < 0)
      || cause.peer !== undefined && !peer(cause.peer) || cause.dependency !== undefined && (!Number.isSafeInteger(cause.dependency) || cause.dependency < 1)
      || cause.refusals !== undefined && (!Array.isArray(cause.refusals) || cause.refusals.length > 64 || cause.refusals.some(row => Object.keys(row).some(key => !["peer", "code"].includes(key)) || !peer(row.peer) || !TASK_STALL_CODES.includes(row.code)))
      || Object.keys(cause).some(key => !["kind", "peer", "dependency", "code", "refusals", ...(cause.kind === "no-writes" ? ["turns", "acceptance"] : [])].includes(key)) || value.signature !== JSON.stringify(cause)) return undefined;
    return value;
  } catch { return undefined; }
}

export interface TaskRefs {
  repo?: string;
  branch?: string;
  commit?: string;
  paths?: string[];
}
export const DOCUMENT_PLAN_KEYS = ["paths", "sections", "sources", "claims"] as const;
export interface ColdPlanIntent {
  base?: string;
  out_of_scope?: string[];
  stop_if?: string[];
  steps?: { description: string; verify?: string }[];
}
export type TaskPlan = Partial<Record<(typeof ALL_PLAN_KEYS)[number], string[]>> & CostPlan & ColdPlanIntent;
/** Task outcomes older than this are pruned: demotion (issue #36) reads one week, seven half-lives. */
export const OUTCOMES_KEPT_MS = 7 * 24 * 3_600_000;

export const TASK_MOVE_REASONS = ["manual", "budget", "offline", "idle", "rejections", "declined", "inference_failed", "delivery_failed", "step_limit"] as const;
export type TaskMoveReason = (typeof TASK_MOVE_REASONS)[number];
export const DECLINE_CLASSES = ["capacity", "capability", "order", "stale"] as const;
export type DeclineClass = (typeof DECLINE_CLASSES)[number];
export interface DeclineRecord {
  class: DeclineClass;
  /** Task-row incarnation and substantive plan snapshot at the decline. */
  incarnation: string;
  plan: string;
  /** Order-relevant planning snapshot, used only by order declines. */
  order?: string;
  /** Accepted task identities held by this peer at the decline, not a count. */
  accepted: string[];
  /** Host-written only for empty snapshots, after the declining task's own departure. */
  departures?: number;
  waitsFor?: number[];
}
export type InvocationHistory = Pick<InvocationRow, "id" | "caller" | "target" | "capability" | "digest" | "class" | "approval" | "argsSha256" | "outcome">;

export interface HistoryEntry extends ReviewHistory {
  /** Set on incoming proposals and on the decision which released them (#2498). */
  handoffTriage?: "pending" | "released";
  /** Reviewer-less submission that also completed the task. */
  approvedOnDone?: true;
  /** Host-owned attribution for person-only SDLC steps. */
  personStep?: { instructed: true };
  /** Bounded host-generated identity only, never caller text. */
  personStepSubject?: { kind: string; id: string };
  /** First observation of a build-entry hold, with no issue or caller text. */
  hold?: Pick<import("./build-entry.ts").EntryHold, "code">;
  instructed?: true;
  instructedPeer?: string;
  instructionReceipt?: string;
  /** Per-execution grouping solely for local history. Carries no authority. */
  instructionUse?: string;
  /** Host-owned invocation metadata only, never arguments or results. */
  invocation?: InvocationHistory;
  at: number;
  by: PeerId;
  event: string; // proposed | assigned | accepted | declined | done | approved | changes_requested | escalated | reassigned
  note?: string;
  supersededBy?: string;
  cancellationRevision?: number;
  /** The owner an event that set it left the task with (#67); absent in rows written before 0.11. */
  owner?: PeerId | null;
  /** Host-selected planner at this transition; absent in legacy history. */
  planner?: PeerId | null;
  plannerReason?: PlannerReason;
  /** Saved plan-review author/self-review evidence, retained if the current receipt changes. */
  planAuthor?: PeerId | null;
  selfReview?: true;
  /** On a decline or an escalation: the owner it was declined for or taken from (#207); later reroutes leave it out. */
  from?: PeerId;
  /** On a decline: the owner had no capacity right now (#531). Absent on older rows and on a plain refusal, which read as lasting. */
  capacity?: true;
  /** Bounded decline decision and the task/peer state it was made against. */
  decline?: DeclineRecord;
  /** Host-observed explicit conductor assignment/removal, retained independently of later role changes. */
  conductorManual?: true;
  /** On a hand-over: the new owner's split profile then (#109); absent when it was unknown. */
  profile?: string;
  /** Structured cause recorded at the operation source, never inferred from note text. */
  reason?: TaskMoveReason;
  /** Persisted task-idle ladder; never counted as fresh task activity (#186). */
  sweep?: SweepRecord;
  /** #1454: on a `wait recorded` entry, the bounded wait: when it ends and the owner it was recorded for. The reason is the entry's note. */
  wait?: { until: number; owner: PeerId };
  /** The PII screen did not clear this entry's note (#198): only the console reads it. */
  withheld?: true;
  /** Public, head-bound design-spec status; acknowledgement text is screened before this is written. */
  specReport?: SpecTaskReport;
  /** Internal identity for incomplete reports without a full commit SHA; never projected publicly. */
  specRefBinding?: string;
  /** Host evidence at done, never inferred from the owner's summary. */
  noWrites?: true;
  /** Host-recorded expected cost and exact review head, never narrative. */
  reviewCost?: ReviewCost;
  /** Full commit submitted for review; independent of cost planning. */
  requestHead?: string;
  /** #2693: on an accepted `done` of a card with a PR, who filed which head; host-written and immutable. */
  filing?: FilingFact;
  /** #901: on the hub's own `check passed` / `check failed`: the check key (task class or profile class alias) whose command ran. Set by the hub from its own selection, never from output or an owner's words. */
  checkKey?: string;
  /** #901: on such an entry, the number of unresolved citation keys the example citation check printed (`citations: N declared keys, M missing`); absent when the check printed no such line. */
  missingKeys?: number;
  /** #901: a person's verdict on one declared claim of a document plan. `slot` is the claim's 1-based position in the current plan; no claim text, no source and no path is stored. */
  claim?: ClaimVerdict;
  /** #223 R4: on a verdict, whether the reviewer's context was new for it; set by the hub, never by the reviewer. */
  reviewContext?: "fresh" | "continuing";
  /** #852: a verdict by a `code`-scope reviewer says so; a `full` reviewer's verdict carries nothing, so existing rows are unchanged. */
  reviewScope?: "code";
  /** #852 AC3: a `code`-scope reviewer's changes_requested with no open finding. It is recorded, returns the task to its owner and counts toward nothing. */
  evidenceOnly?: true;
  /** Structured review report bound to the reviewed artifact, stored in the existing history JSON. */
  reviewFindings?: ReviewFindingSet;
  /** Immutable artifact head of this verdict, including when lifecycle gates are off. */
  reviewedHead?: string;
  /** Host-only, id-only explanation for an approved record held by blockers from earlier PR heads. */
  arevCarried?: { record: string; head: string; ids: string[] };
  /**
   * #1646: what the checkout the reviewer read held at this verdict, read by the hub for the reviewed paths of the brief, with
   * `source` naming that checkout (the reviewing session's own, or the project's). It stays out of `sdlc`, whose JSON the
   * approval's coverage receipt hashes.
   */
  checkout?: ReviewCheckoutEvidence;
  /**
   * #509a: the files a `done`, a lifecycle record or an approval bound, with the content hashes the hub computed. An approval carries the hashes
   * it was given at review time, so a later edit reads as "deliverable changed since review". Full paths live here; every view goes through
   * `publicDeliverables`.
   */
  deliverables?: DeliverableRecord[];
  /** #507b: the recorded acceptance criteria (S8 checklist ids) a verdict's unmet items named; derived by the hub from the checklist, never free text. */
  unmetCriteria?: string[];
  /** #1403 A2: the security pass an approving verdict recorded (units covered and not covered, bound to the reviewed head). Enabled lifecycle only. */
  securityPass?: SecurityPassRecord;
  /** Host-authored plan content revision, separate from backlog planningRevision. */
  planRevision?: { revision: number; fingerprint: string };
  planObservation?: { repo: string; pr: number; head: string; revision: number; fingerprint: string };
  planDepartureInvalidated?: true;
  planDeparture?: { generation: string; scope?: string; repo: string; pr: number; head: string; revision: number; fingerprint: string; paths: string[] };
  reviewerFamily?: string;
  reviewerReason?: ReviewerPoolReason;
  reviewBlocked?: true;
  /** Host-only temporary automatic review hold caused by queue admission, never a reviewer failure. */
  queueReviewHeld?: true;
  /** Opaque artifact identity captured by the host at the queue-held role write. */
  queueReviewBinding?: string;
  reviewerQuotaWait?: { created: number; binding: string; since: number; deadline: number; resetAt: number };
  reviewerFailure?: { peer: string; head?: string; cause: "start_failed" | "quota" | "no_verdict"; reason?: "review time cap" };
  resolvedReviewComments?: string[];
  planning?: { revision: number; fields: (keyof PlanningFields)[]; previous: PlanningFields; pull?: true; split?: { children: { id: number; revision: number; history: number }[] } };
}
/** #901: one person verdict on a plan claim, with the model label the person says produced the claim. All closed or bounded; nothing here is claim text. */
export const CLAIM_VERDICTS = ["supported", "unsupported", "unclear"] as const;
/** `modelVerdict` is what the model's own fact check said of the claim, as the person enters it: with it the scorecard can say whether person and model agree; without it agreement is unknown. */
export interface ClaimVerdict { slot: number; verdict: (typeof CLAIM_VERDICTS)[number]; model?: string; modelVerdict?: (typeof CLAIM_VERDICTS)[number]; /** Person-only disposition, valid only for this exact synthesis manifest. */ synthesis?: { manifestSha256: string; disposition: "resolved" | "qualified" }; /** `claimListId` of the plan's claims when the verdict was entered: the list it evaluated, as a hash. Set by the hub, never by the person. */ list?: string }
/** A short opaque identity of an ordered claim list (a sha-256 prefix of its canonical form): equal lists, in order, give equal ids; it reveals nothing of the claims. Absent list: the empty list's id. */
export function claimListId(claims: readonly string[] | undefined): string {
  return createHash("sha256").update(planFingerprint({ claims: [...(claims ?? [])] })).digest("hex").slice(0, 16);
}
/** #901's one claim identity boundary, shared by person verdicts and declared passage links. */
export function taskClaimIdentity(task: Pick<Task, "id" | "created" | "plan">, slot: number): { claimId: string; claimRevision: string; slot: number } {
  if (!Number.isSafeInteger(task.id) || task.id < 1 || !Number.isSafeInteger(task.created) || task.created < 0
    || !Number.isSafeInteger(slot) || slot < 1 || slot > Math.min(50, task.plan?.claims?.length ?? 0)) throw new Error("claim slot is unavailable; refresh ahub task show and use a current declared claim slot");
  // ponytail: revision binds the whole ordered list, so another claim's edit invalidates every link.
  // Upgrade to shared per-claim revision bindings at this #901 boundary, preserving exact-list restoration of existing verdicts.
  return { claimId: `claim:${task.id}:${task.created}:${slot}`, claimRevision: claimListId(task.plan?.claims), slot };
}
/** A claim slot is a position in the plan's claim list (at most 50, as the scorecard's own bound); a model label is a bounded token, never prose. */
export function parseClaimVerdict(value: unknown, slots: number): ClaimVerdict {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length
    || Object.values(Object.getOwnPropertyDescriptors(value)).some(field => !Object.hasOwn(field, "value") || !field.enumerable)) throw new Error("claim verdict must be an object");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(key => !["slot", "verdict", "model", "modelVerdict", "synthesis"].includes(key))) throw new Error("claim verdict carries only slot, verdict, model, modelVerdict and synthesis");
  if (!Number.isSafeInteger(v.slot) || (v.slot as number) < 1 || (v.slot as number) > Math.min(50, slots)) throw new Error(`claim slot must name one of the task's ${slots} declared claim${slots === 1 ? "" : "s"}`);
  if (typeof v.verdict !== "string" || !(CLAIM_VERDICTS as readonly string[]).includes(v.verdict)) throw new Error(`claim verdict must be one of ${CLAIM_VERDICTS.join(", ")}`);
  if (v.model !== undefined && (typeof v.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,63}$/.test(v.model))) throw new Error("model label must be a short identifier (letters, digits and . _ : / @ + -)");
  if (v.modelVerdict !== undefined && (typeof v.modelVerdict !== "string" || !(CLAIM_VERDICTS as readonly string[]).includes(v.modelVerdict))) throw new Error(`model verdict must be one of ${CLAIM_VERDICTS.join(", ")}`);
  let synthesis: ClaimVerdict["synthesis"];
  if (v.synthesis !== undefined) {
    const item = v.synthesis;
    if (!item || typeof item !== "object" || Array.isArray(item) || types.isProxy(item)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(item)) || Object.getOwnPropertySymbols(item).length
      || Object.values(Object.getOwnPropertyDescriptors(item)).some(field => !Object.hasOwn(field, "value") || !field.enumerable)
      || Object.keys(item).some(key => key !== "manifestSha256" && key !== "disposition")) throw new Error("synthesis disposition requires only manifestSha256 and disposition");
    const row = item as Record<string, unknown>;
    if (typeof row.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.manifestSha256) || row.disposition !== "resolved" && row.disposition !== "qualified") throw new Error("synthesis disposition needs a manifest SHA-256 and resolved or qualified");
    synthesis = { manifestSha256: row.manifestSha256, disposition: row.disposition };
  }
  return { slot: v.slot as number, verdict: v.verdict as ClaimVerdict["verdict"], ...(v.model === undefined ? {} : { model: v.model }), ...(v.modelVerdict === undefined ? {} : { modelVerdict: v.modelVerdict as ClaimVerdict["verdict"] }), ...(synthesis ? { synthesis } : {}) };
}
/** The ids a stored verdict may carry (#507b): bounded criterion identifiers in the S8 checklist's own format, at most its 32, each once. */
export function criterionIdList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32 || value.some(id => typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,47}$/.test(id)) || new Set(value).size !== value.length) throw new Error("unmet criteria: expected up to 32 distinct criterion ids");
  return [...value] as string[];
}
export type ReviewerHistory = Pick<HistoryEntry, "reviewerFamily" | "reviewerReason" | "reviewBlocked" | "queueReviewHeld" | "queueReviewBinding" | "reviewerFailure" | "reviewerQuotaWait">;

/** The board facade and its writer accept the same host-supplied history fields. */
export type TaskHistoryExtra = Pick<HistoryEntry,
  | "handoffTriage" | "hold" | "personStep" | "personStepSubject" | "invocation" | "plannerReason"
  | "planAuthor" | "selfReview" | "profile" | "sweep" | "wait" | "reason" | "from" | "capacity" | "decline"
  | "conductorManual" | "withheld" | "noWrites" | "reviewCost" | "requestHead" | "filing" | "reviewContext"
  | "reviewScope" | "evidenceOnly" | "reviewedHead" | "reviewFindings" | "checkout" | "unmetCriteria"
  | "deliverables" | "checkKey" | "missingKeys" | "claim" | "planObservation" | "planDeparture"
  | "planDepartureInvalidated" | "specReport" | "specRefBinding" | "resolvedReviewComments" | "securityPass"
  | "arevCarried" | keyof ReviewerHistory>;
export function reviewerHistory(extra: ReviewerHistory): ReviewerHistory {
  const id = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value);
  if (extra.reviewerFamily !== undefined && !id(extra.reviewerFamily) || extra.reviewerReason !== undefined && !["rotation", "implementer skip", "unavailable skip", "same-family fallback"].includes(extra.reviewerReason) || extra.reviewBlocked !== undefined && extra.reviewBlocked !== true || extra.queueReviewHeld !== undefined && extra.queueReviewHeld !== true) throw new Error("invalid reviewer metadata");
  if (extra.queueReviewHeld && (typeof extra.queueReviewBinding !== "string" || !/^[0-9a-f]{64}$/.test(extra.queueReviewBinding)) || extra.queueReviewBinding !== undefined && extra.queueReviewHeld !== true) throw new Error("invalid queue-held review binding");
  const wait = extra.reviewerQuotaWait;
  if (wait && (!Number.isSafeInteger(wait.created) || wait.created < 0 || !/^[a-f0-9]{64}$/.test(wait.binding)
    || !Number.isSafeInteger(wait.resetAt) || wait.resetAt <= 0 || !Number.isSafeInteger(wait.since) || !Number.isSafeInteger(wait.deadline) || wait.since < 0 || wait.deadline < wait.since)) throw new Error("invalid reviewer quota wait");
  const failure = extra.reviewerFailure;
  if (failure?.reason !== undefined && (failure.reason !== "review time cap" || failure.cause !== "no_verdict")) throw new Error("invalid reviewer timeout metadata");
  if (failure && (!id(failure.peer) || !["start_failed", "quota", "no_verdict"].includes(failure.cause) || failure.head !== undefined && (typeof failure.head !== "string" || !failure.head.trim() || failure.head.length > 300 || Buffer.byteLength(failure.head) > 1200 || /\p{Cc}/u.test(failure.head)))) throw new Error("invalid reviewer failure metadata");
  return { ...(wait ? { reviewerQuotaWait: { created: wait.created, binding: wait.binding, since: wait.since, deadline: wait.deadline, resetAt: wait.resetAt } } : {}), ...(extra.reviewerFamily ? { reviewerFamily: extra.reviewerFamily } : {}), ...(extra.reviewerReason ? { reviewerReason: extra.reviewerReason } : {}), ...(extra.reviewBlocked ? { reviewBlocked: true } : {}), ...(extra.queueReviewHeld ? { queueReviewHeld: true, ...(extra.queueReviewBinding !== undefined ? { queueReviewBinding: extra.queueReviewBinding } : {}) } : {}), ...(failure ? { reviewerFailure: { peer: failure.peer, cause: failure.cause, ...(failure.reason ? { reason: failure.reason } : {}), ...(failure.head ? { head: failure.head } : {}) } } : {}) };
}
export interface PlannerBinding { planner: PeerId | null; plannerReason: PlannerReason }
export function plannerValue(value: unknown): PeerId | null {
  if (value == null) return null;
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value)) throw new Error("invalid planner id");
  return value;
}
export function plannerMetadata(planner: unknown, reason?: PlannerReason): Pick<HistoryEntry, "planner" | "plannerReason"> {
  if (reason !== undefined && !["rotation", "named", "kept", "none"].includes(reason)) throw new Error("invalid planner reason");
  return { planner: plannerValue(planner), ...(reason === undefined ? {} : { plannerReason: reason }) };
}
/** #604: what this project handed to another project, and the last state that project reported (agent-hub#1030 design 4). */
export interface HandoffOutboundRow { remoteProject: string; remoteTask: number; originPeer: string; localTask: number | null; title: string; state: string; pr: number | null; head: string | null; updatedAt: number;
  /** #733: the target task's flow revision at the last event applied; null for a row from before sequences or from a target that sends none. */
  seq: number | null }
export const OUTBOUND_COLUMNS = "remote_project, remote_task, origin_peer, local_task, title, last_state, pr, head, updated_at, seq";
export const handoffOutboundFromRow = (row: Record<string, unknown>): HandoffOutboundRow => ({ remoteProject: String(row.remote_project), remoteTask: Number(row.remote_task), originPeer: String(row.origin_peer),
  localTask: row.local_task === null ? null : Number(row.local_task), title: String(row.title), state: String(row.last_state), pr: row.pr === null ? null : Number(row.pr), head: row.head === null ? null : String(row.head), updatedAt: Number(row.updated_at), seq: row.seq === null || row.seq === undefined ? null : Number(row.seq) });

export interface Task extends PlanningFields {
  offer?: TaskOffer;
  cancelled?: TaskCancellation;
  external?: GitHubSource;
  planningRevision?: number;
  /** #334: an intake draft. Backlog work that is never offered or pulled until the person approves it; split children inherit it. */
  draft?: true;
  id: number;
  title: string;
  detail: string;
  class: TaskClass;
  profile?: import("./profiles.ts").ProfileName;
  profileClass?: string;
  /** Catalog guidance id only, never an authority role (#295). */
  role?: string;
  /** #1647: the named reason this task was split off. Absent means none was given. */
  reason?: TaskReason;
  owner: PeerId | null;
  /** Null for legacy rows; only Tasks chooses or changes a planner. */
  planner?: PeerId | null;
  reviewer: PeerId | null;
  state: TaskState;
  refs: TaskRefs;
  /** Absent only on tasks built outside the board (tests); the board always returns one, `{}` when none was given. */
  plan?: TaskPlan;
  /** Artifact identities and bounded evidence, owned by Tasks (#257). */
  sdlc?: SdlcReceipt;
  /** Host-derived observation for one head, never accepted from task tool arguments. */
  codeSymbols?: TaskCodeSymbols;
  /** Tasks that must be approved before this one is offered; planning edits are limited to unstarted backlog. */
  deps?: number[];
  /** Who routing offers the task first once nothing is left to wait for (issue #207); null when nobody was named. */
  reserved?: PeerId | null;
  /** #1176: only the person can run this leg. Present (true) only when set; no agent is ever offered it, and it counts toward no planner's WIP. */
  needsPerson?: true;
  signals: string[];
  /** consecutive changes_requested verdicts */
  rejections: number;
  history: HistoryEntry[];
  created: number;
  updated: number;
}

/** Structured execution evidence, including legacy rows whose owner was later cleared. */
export function taskHasStarted(task: Pick<Task, "history">): boolean {
  if (task.history.some(entry => entry.event === "check run passed" || entry.event === "check run failed")) return true;
  return task.history.some(entry => ["accepted", "done", "done (checking)", "check passed", "check failed", "changes_requested", "approved", "reopened", "integration requested", "integrated"].includes(entry.event));
}
/** S9 return eligibility never erases the historical acceptance used by cancellation and undo. */
export function taskHasWorkEvidence(task: Pick<Task, "history" | "refs" | "sdlc">): boolean {
  return !!(task.refs.branch || task.refs.commit || task.sdlc?.localHead || task.sdlc?.localResult || task.sdlc?.reviewedHead || task.sdlc?.pr)
    || task.history.some(entry => entry.event === "done" || entry.event.startsWith("done (") || entry.event.startsWith("check ")
      || ["changes_requested", "approved", "reopened", "integration requested", "integration unresolved", "integrated"].includes(entry.event));
}
/** A successful untouched return permits replanning, without changing historical start evidence. */
export function taskCanPlan(task: Pick<Task, "history" | "refs" | "sdlc">): boolean {
  if (!taskHasStarted(task)) return true;
  const returned = task.history.findLastIndex(entry => entry.event === "backlog returned untouched");
  const accepted = task.history.findLastIndex(entry => entry.event === "accepted");
  return returned > accepted && !taskHasWorkEvidence(task);
}
/** First offer boundary; staged work has none until it is pulled. */
export function taskProposalAt(task: Pick<Task, "history">): number | undefined {
  return task.history.find(entry => entry.event === "proposed" || entry.event === "backlog pulled")?.at;
}
/** Readiness carries out a pending pull; ownership or other later changes still fence undo. */
export function planningUndoEntry(task: Pick<Task, "history">): HistoryEntry | undefined {
  return task.history.findLast(item => item.event !== "memory reference started" && (item.by !== HUB || item.event !== "ready"));
}

/** The moves the state machine allows. `accept` and `done` are transitions, not states: they carried no behaviour of their own. */
export const MOVES: Record<TaskState, TaskState[]> = {
  backlog: ["proposed", "cancelled"],
  proposed: ["in_progress", "backlog", "cancelled"],
  in_progress: ["in_review", "approved", "proposed", "cancelled"], // approved: class without a reviewer; proposed: owner declined or was taken off
  in_review: ["approved", "changes_requested", "cancelled"],
  changes_requested: ["in_progress", "proposed", "cancelled"], // proposed: declined redo waits for reassignment
  approved: [],
  cancelled: [],
};

const JSON_COLS = ["refs", "plan", "deps", "signals", "history", "sdlc"] as const;
// Separate storage keeps older SELECT * readers from exporting unscreened derived metadata.
export const TASK_SELECT = "SELECT tasks.*, (SELECT CASE WHEN length(CAST(payload AS BLOB)) <= 65536 THEN payload END FROM task_code_symbols WHERE task=tasks.id) AS code_symbols FROM tasks";

export interface BoardChange { task: Task; previous: Task | undefined; entry: HistoryEntry }

/** Task board in `.agenthub/state/hub.db`. It outlives the hub process: `ahub kill` leaves the file. */


export interface ReviewOutcome {
  implementer: PeerId;
  reviewer: PeerId;
  class: TaskClass;
  /** approved; contradicted (a later check failure or changes requested on the same places); caught (changes requested, then the redo passed); escalated */
  kind: "approved" | "contradicted" | "caught" | "escalated";
  task: number;
  at: number;
}

export function parse(row: Record<string, unknown>): Task {
  const out = { ...row } as Record<string, unknown>;
  for (const key of ["offer", "cancelled"]) if (row[key] == null) delete out[key]; else out[key] = JSON.parse(String(row[key]));
  for (const col of JSON_COLS) {
    if (col === "sdlc" && row[col] == null) delete out[col];
    else out[col] = JSON.parse(String(row[col]));
  }
  try {
    const rawSymbols = row.code_symbols == null ? undefined : String(row.code_symbols);
    const symbols = rawSymbols === undefined || Buffer.byteLength(rawSymbols) > 64 * 1024 ? undefined : parseTaskCodeSymbols(JSON.parse(rawSymbols));
    const head = (out.refs as TaskRefs).commit ?? (out.sdlc as SdlcReceipt | undefined)?.head ?? (out.sdlc as SdlcReceipt | undefined)?.localHead;
    const privateSymbols = (out.signals as string[]).some(signal => signal === "pii" || signal === "pii_path");
    if (symbols && symbols.head === head && !privateSymbols) out.codeSymbols = symbols;
  } catch { /* Malformed optional derived evidence stays unavailable. */ }
  delete out.code_symbols;
  if (out.project_profile != null) Object.assign(out, JSON.parse(String(out.project_profile)));
  delete out.project_profile;
  if (out.external_repo != null && out.external_issue != null) out.external = { provider: "github", repo: String(out.external_repo), issue: Number(out.external_issue), url: `https://github.com/${out.external_repo}/issues/${out.external_issue}` };
  delete out.external_repo; delete out.external_issue;
  if (out.task_role != null) out.role = out.task_role;
  delete out.task_role;
  if (typeof out.task_reason === "string" && (TASK_REASONS as readonly string[]).includes(out.task_reason)) out.reason = out.task_reason;
  delete out.task_reason;
  if (out.planned_start != null) out.plannedStart = out.planned_start;
  delete out.planned_start;
  if (out.planning_revision) out.planningRevision = out.planning_revision;
  delete out.planning_revision;
  if (out.pinned) out.pinned = true; else delete out.pinned;
  if (out.needs_person) out.needsPerson = true;
  delete out.needs_person;
  if (out.draft) out.draft = true; else delete out.draft;
  for (const key of ["rank", "priority", "release", "due"]) if (out[key] == null) delete out[key];
  out.planner = row.planner ?? null;
  return out as unknown as Task;
}

export function parseMilestone(row: Record<string, unknown>): Milestone {
  return { ...parseMilestoneInput({ title: row.title, outcome: row.outcome, state: row.state, horizon: row.horizon, order: row.milestone_order, target: row.target, parent: row.parent }),
    id: milestoneId(row.id), revision: milestoneRevision(row.revision), history: milestoneHistory(JSON.parse(String(row.history))), created: milestoneId(row.created), updated: milestoneId(row.updated) };
}

export function parseSuggestion(row: Record<string, unknown>): MilestoneSuggestion {
  return { id: milestoneId(row.id), kind: row.kind as SuggestionItemKind, ref: String(row.ref), milestone: row.milestone == null ? null : milestoneId(row.milestone),
    proposal: row.proposal == null ? null : JSON.parse(String(row.proposal)) as { title: string; outcome: string }, citeMilestone: row.cite_milestone == null ? null : String(row.cite_milestone),
    citeItem: String(row.cite_item), state: row.state as SuggestionState, by: milestoneActor(row.by), created: milestoneId(row.created),
    settled: row.settled == null ? null : milestoneId(row.settled), settledBy: row.settled_by == null ? null : milestoneActor(row.settled_by) };
}

export function parseDecomposition(row: Record<string, unknown>): MilestoneDecomposition {
  return { id: milestoneId(row.id), milestone: milestoneId(row.milestone), parts: JSON.parse(String(row.parts)) as DecomposePart[],
    state: row.state as DecompositionState, by: milestoneActor(row.by), created: milestoneId(row.created),
    settled: row.settled == null ? null : milestoneId(row.settled), settledBy: row.settled_by == null ? null : milestoneActor(row.settled_by) };
}

export function parseDecompositionAccept(row: Record<string, unknown>): DecompositionAccept {
  return { decomposition: milestoneId(row.decomposition), milestone: milestoneId(row.milestone), part: milestoneId(row.part), task: milestoneId(row.task),
    intake: row.intake as DecomposeIntake, by: milestoneActor(row.by), at: milestoneId(row.at) };
}

export function parseRelease(row: Record<string, unknown>): Release {
  return { ...(row.train == null ? {} : { train: JSON.parse(String(row.train)) }), planner: row.planner == null ? null : String(row.planner), id: Number(row.id), name: String(row.name), goal: String(row.goal), order: Number(row.release_order), state: row.state as ReleaseState,
    plannedStart: row.planned_start as number | null, cut: row.cut as number | null, ship: row.ship as number | null,
    activatedAt: row.activated_at as number | null, frozenAt: row.frozen_at as number | null, shippedAt: row.shipped_at as number | null,
    created: Number(row.created), updated: Number(row.updated), revision: Number(row.revision) };
}

