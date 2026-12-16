// #1830 S7: the experiments methods of `Board`, moved whole. `Board` builds one `BoardExperiments` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { parseAttemptReceipt, parseResearchRunners, verifyAttemptReceipt } from "./research-runner.ts";
import { canonicalJson } from "./packs.ts";
import { parseComparisonPlan, comparisonPlanHash, evaluatorIdentityHash, parseExperimentProtocol, protocolHash, parseExperimentAttempt, parseExperimentEvent, parseExperimentHostEvidence, experimentStatus, projectExperimentWithObservations, declaredExperimentEvents, type ExperimentProtocolRecord, type ExperimentAttemptRecord, type ExperimentEventRecord, type ExperimentWriteFence, type DeclaredExperimentEventInput, type ExperimentHostEvidence, type ExperimentStatus } from "./research-experiments.ts";
import { createHash } from "node:crypto";
import { advanceHubDbSchema } from "./db-schema.ts";
import { USER, type PeerId } from "./envelope.ts";
import { campaignHash } from "./research-campaign.ts";
import { EXPERIMENT_ATTEMPT_SELECT, EXPERIMENT_EVENT_SELECT, EXPERIMENT_PLAN_SELECT, EXPERIMENT_PROTOCOL_SELECT, RUNNER_RECEIPT_SELECT, experimentFailure, experimentHash, experimentHashValid, experimentIdValid, experimentPage, parse, researchId, researchInteger, researchText } from "./board-types.ts";
import type { ExperimentAttemptRow, ExperimentComparisonPlanRecord, ExperimentComparisonPlanRow, ExperimentEventRow, ExperimentObservationRow, ExperimentProtocolApproval, ExperimentProtocolApprovalRow, ExperimentProtocolContext, ExperimentProtocolContextRow, ExperimentProtocolRow, ResearchCampaignRecord, RunnerReceiptRecord, RunnerReceiptRow, Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardExperimentsHost = Pick<Board, "get" | "researchCampaign" | "researchCampaignBindings" | "researchDispatchBinding"
  | "experimentAttempt" | "experimentAttemptStatus" | "experimentComparisonPlan" | "experimentLastSeq" | "experimentProtocol" | "experimentProtocolApproval" | "experimentProtocolContext" | "runnerReceipt" | "runnerReceipts">;

export class BoardExperiments {
  constructor(private readonly store: BoardStore, private readonly host: BoardExperimentsHost) {}

  private experimentFence(fence: ExperimentWriteFence): { task: Task; campaign: ResearchCampaignRecord } {
    if (!researchText(fence.project) || !researchInteger(fence.taskId) || !researchInteger(fence.taskFlowRevision, 0) || !researchText(fence.owner) ||
      !researchId(fence.campaignId) || !researchInteger(fence.campaignRevision) || !experimentHashValid(fence.campaignHash)) throw experimentFailure();
    const task = this.host.get(fence.taskId), current = this.host.researchDispatchBinding(fence.taskId), campaign = current?.campaign;
    if (!task || task.owner !== fence.owner || task.state !== "in_progress" || task.history.length !== fence.taskFlowRevision || !campaign || !current?.binding ||
      campaign.project !== fence.project || campaign.id !== fence.campaignId || campaign.revision !== fence.campaignRevision || campaign.hash !== fence.campaignHash || campaign.status !== "approved") throw experimentFailure();
    return { task, campaign };
  }

  experimentProtocol(hash: string): ExperimentProtocolRecord | undefined {
    if (!experimentHashValid(hash)) throw experimentFailure();
    const row = this.store.db.query(`${EXPERIMENT_PROTOCOL_SELECT} WHERE hash=?`).get(hash) as ExperimentProtocolRow | null;
    if (!row) return undefined;
    try {
      if (typeof row.body !== "string" || !researchText(row.project) || !researchInteger(row.task_id) || !researchText(row.by_peer) || !researchInteger(row.at, 0) || ![0, 1].includes(row.private)) throw experimentFailure();
      const protocol = parseExperimentProtocol(JSON.parse(row.body));
      if (protocolHash(protocol) !== row.hash || protocol.campaignId !== row.campaign_id || protocol.campaignRevision !== row.campaign_revision) throw experimentFailure();
      const campaign = this.host.researchCampaign(protocol.campaignId, protocol.campaignRevision), task = this.host.get(row.task_id);
      if (!campaign || campaign.project !== row.project || !task || !this.host.researchCampaignBindings(campaign.id, campaign.revision).some(binding => binding.taskId === task.id) ||
        protocol.inputs.some(input => !campaign.contract.sourceIds.includes(input.sourceId))) throw experimentFailure();
      return { hash: row.hash, project: row.project, recordedForTaskId: row.task_id, protocol, by: row.by_peer, at: row.at, private: row.private === 1 || campaign.private || task.signals.some(signal => signal === "pii" || signal === "pii_path") };
    } catch { throw experimentFailure(); }
  }

  saveExperimentProtocol(record: ExperimentProtocolRecord, fence: ExperimentWriteFence): ExperimentProtocolRecord {
    const protocol = parseExperimentProtocol(record.protocol), hash = protocolHash(protocol);
    if (hash !== record.hash || record.project !== fence.project || record.recordedForTaskId !== fence.taskId || record.by !== fence.owner || !researchInteger(record.at, 0) || typeof record.private !== "boolean") throw experimentFailure();
    return this.store.atomic(() => {
      const { task, campaign } = this.experimentFence(fence);
      if (protocol.campaignId !== campaign.id || protocol.campaignRevision !== campaign.revision || protocol.inputs.some(input => !campaign.contract.sourceIds.includes(input.sourceId))) throw experimentFailure();
      if (protocol.variantOf !== undefined) {
        const baseline = this.host.experimentProtocol(protocol.variantOf);
        if (!baseline || baseline.project !== record.project || baseline.protocol.campaignId !== campaign.id || baseline.protocol.campaignRevision !== campaign.revision || baseline.protocol.role !== "baseline") throw experimentFailure();
      }
      if (protocol.supersedes !== undefined) {
        const previous = this.host.experimentProtocol(protocol.supersedes);
        if (!previous || previous.project !== record.project || previous.protocol.campaignId !== campaign.id || previous.protocol.lineage !== protocol.lineage) throw experimentFailure();
      }
      const priv = record.private || campaign.private || task.signals.some(signal => signal === "pii" || signal === "pii_path");
      const previous = this.host.experimentProtocol(hash);
      if (previous) {
        if (previous.project !== record.project || previous.recordedForTaskId !== record.recordedForTaskId || canonicalJson(previous.protocol) !== canonicalJson(protocol)) throw experimentFailure();
        if (priv) this.store.taskWrite(() => this.store.db.query("UPDATE research_protocols SET private=1 WHERE hash=? AND private=0").run(hash));
        return this.host.experimentProtocol(hash)!;
      }
      // Capture recording order in this transaction, never from caller or wall-clock timestamps. Legacy rows are not backfilled.
      const priorFinal = this.experimentPriorFinal(record.project, campaign.id, protocol.lineage);
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_protocols(hash,project,campaign_id,campaign_revision,task_id,body,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(hash, record.project, campaign.id, campaign.revision, task.id, canonicalJson(protocol), record.by, record.at, priv ? 1 : 0));
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_protocol_context(protocol_hash,prior_attempt_id,prior_end_seq,context_sha256) VALUES(?,?,?,?)")
        .run(hash, priorFinal?.attemptId ?? null, priorFinal?.endSeq ?? null, experimentHash({ protocolHash: hash, priorFinal: priorFinal ?? null })));
      return this.host.experimentProtocol(hash)!;
    });
  }

  experimentComparisonPlan(hash: string): ExperimentComparisonPlanRecord | undefined {
    if (!experimentHashValid(hash)) throw experimentFailure();
    const row = this.store.db.query(`${EXPERIMENT_PLAN_SELECT} WHERE hash=?`).get(hash) as ExperimentComparisonPlanRow | null;
    return row ? this.experimentComparisonPlanFromRow(row) : undefined;
  }

  private experimentComparisonPlanFromRow(row: ExperimentComparisonPlanRow): ExperimentComparisonPlanRecord {
    try {
      if (typeof row.body !== "string" || !researchText(row.project) || !researchInteger(row.task_id) || !researchText(row.by_peer) || !researchInteger(row.at, 0) || ![0, 1].includes(row.private)) throw experimentFailure();
      const plan = parseComparisonPlan(JSON.parse(row.body)), campaign = this.host.researchCampaign(row.campaign_id, row.campaign_revision), task = this.host.get(row.task_id);
      if (comparisonPlanHash(plan) !== row.hash || plan.campaignId !== row.campaign_id || !campaign || campaign.project !== row.project || !task ||
        !this.host.researchCampaignBindings(campaign.id, campaign.revision).some(binding => binding.taskId === task.id) || plan.fixed.inputs.some(input => !campaign.contract.sourceIds.includes(input.sourceId))) throw experimentFailure();
      return { hash: row.hash, project: row.project, recordedForTaskId: row.task_id, plan, by: row.by_peer, at: row.at,
        private: row.private === 1 || campaign.private || task.signals.some(signal => signal === "pii" || signal === "pii_path") };
    } catch { throw experimentFailure(); }
  }

  saveExperimentComparisonPlan(record: ExperimentComparisonPlanRecord, fence: ExperimentWriteFence): ExperimentComparisonPlanRecord {
    const plan = parseComparisonPlan(record.plan), hash = comparisonPlanHash(plan);
    if (hash !== record.hash || record.project !== fence.project || record.recordedForTaskId !== fence.taskId || record.by !== fence.owner || !researchInteger(record.at, 0) || typeof record.private !== "boolean") throw experimentFailure();
    return this.store.atomic(() => {
      const { task, campaign } = this.experimentFence(fence);
      if (plan.campaignId !== campaign.id || plan.fixed.inputs.some(input => !campaign.contract.sourceIds.includes(input.sourceId))) throw experimentFailure();
      const priv = record.private || campaign.private || task.signals.some(signal => signal === "pii" || signal === "pii_path"), previous = this.host.experimentComparisonPlan(hash);
      if (previous) {
        if (previous.project !== record.project || previous.recordedForTaskId !== record.recordedForTaskId || canonicalJson(previous.plan) !== canonicalJson(plan)) throw experimentFailure();
        if (priv) this.store.taskWrite(() => this.store.db.query("UPDATE research_plans SET private=1 WHERE hash=? AND private=0").run(hash));
        return this.host.experimentComparisonPlan(hash)!;
      }
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_plans(hash,project,campaign_id,campaign_revision,task_id,body,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(hash, record.project, campaign.id, campaign.revision, task.id, canonicalJson(plan), record.by, record.at, priv ? 1 : 0));
      return this.host.experimentComparisonPlan(hash)!;
    });
  }

  experimentComparisonPlans(project: string, campaignId: string, afterRow = 0, limit = 50): { rows: ExperimentComparisonPlanRecord[]; afterRow: number; done: boolean } {
    if (!researchText(project) || !researchId(campaignId)) throw experimentFailure(); experimentPage(afterRow, limit);
    const campaign = this.host.researchCampaign(campaignId); if (!campaign || campaign.project !== project) throw experimentFailure();
    const page = this.store.db.query(`${EXPERIMENT_PLAN_SELECT} WHERE project=? AND campaign_id=? AND rowid>? ORDER BY rowid LIMIT ?`).all(project, campaignId, afterRow, limit + 1) as ExperimentComparisonPlanRow[];
    return { rows: page.slice(0, limit).map(row => this.experimentComparisonPlanFromRow(row)), afterRow: page.slice(0, limit).at(-1)?.row_id ?? afterRow, done: page.length <= limit };
  }

  experimentProtocolApproval(hash: string): ExperimentProtocolApproval | undefined {
    const protocol = this.host.experimentProtocol(hash); if (!protocol) throw experimentFailure();
    const row = this.store.db.query("SELECT protocol_hash,evaluator_hash,approved_by,at FROM research_protocol_approvals WHERE protocol_hash=?").get(hash) as ExperimentProtocolApprovalRow | null;
    if (!row) return undefined;
    if (row.protocol_hash !== hash || row.evaluator_hash !== evaluatorIdentityHash(protocol.protocol) || row.approved_by !== USER || !researchInteger(row.at, 0)) throw experimentFailure();
    return { protocolHash: hash, evaluatorHash: row.evaluator_hash, approvedBy: row.approved_by, at: row.at };
  }

  /** Explicit approval names one immutable historical or current protocol; nothing copies to a changed protocol. */
  approveExperimentProtocol(project: string, hash: string, evaluatorHash: string, by: PeerId, at: number): ExperimentProtocolApproval {
    if (by !== USER || !researchText(project) || !experimentHashValid(hash) || !experimentHashValid(evaluatorHash) || !researchInteger(at, 0)) throw experimentFailure();
    return this.store.atomic(() => {
      const protocol = this.host.experimentProtocol(hash);
      if (!protocol || protocol.project !== project || evaluatorIdentityHash(protocol.protocol) !== evaluatorHash) throw experimentFailure();
      const previous = this.host.experimentProtocolApproval(hash); if (previous) return previous;
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_protocol_approvals(protocol_hash,evaluator_hash,approved_by,at) VALUES(?,?,?,?)").run(hash, evaluatorHash, by, at));
      return this.host.experimentProtocolApproval(hash)!;
    });
  }

  // ponytail: first insertion streams ended attempts until a matching lineage is found; index lineage/phase if campaign histories become large.
  private experimentPriorFinal(project: string, campaignId: string, lineage: string): { attemptId: string; endSeq: number } | undefined {
    const ends = this.store.db.query("SELECT e.attempt_id,e.seq FROM research_attempt_events AS e JOIN research_attempts AS a ON a.attempt_id=e.attempt_id WHERE a.project=? AND a.campaign_id=? AND e.kind='end' ORDER BY e.rowid DESC").iterate(project, campaignId) as Iterable<{ attempt_id: string; seq: number }>;
    for (const end of ends) {
      const attempt = this.host.experimentAttempt(end.attempt_id), protocol = attempt && this.host.experimentProtocol(attempt.attempt.protocolHash);
      if (!attempt || !protocol || attempt.project !== project || protocol.protocol.campaignId !== campaignId) throw experimentFailure();
      const event = this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND seq=?`).get(end.attempt_id, end.seq) as ExperimentEventRow | null;
      if (!event || this.experimentEventFromRow(event).event.kind !== "end") throw experimentFailure();
      if (attempt.attempt.phase === "final" && protocol.protocol.lineage === lineage) return { attemptId: attempt.attemptId, endSeq: end.seq };
    }
    return undefined;
  }

  experimentProtocolContext(hash: string): ExperimentProtocolContext {
    const protocol = this.host.experimentProtocol(hash); if (!protocol) throw experimentFailure();
    const row = this.store.db.query("SELECT protocol_hash,prior_attempt_id,prior_end_seq,context_sha256 FROM research_protocol_context WHERE protocol_hash=?").get(hash) as ExperimentProtocolContextRow | null;
    if (!row) return { state: "unknown" };
    if (row.protocol_hash !== hash || (row.prior_attempt_id === null) !== (row.prior_end_seq === null)) throw experimentFailure();
    if (row.prior_attempt_id === null) {
      if (row.context_sha256 !== experimentHash({ protocolHash: hash, priorFinal: null })) throw experimentFailure();
      return { state: "predeclared" };
    }
    if (!experimentIdValid(row.prior_attempt_id) || !researchInteger(row.prior_end_seq)) throw experimentFailure();
    const attempt = this.host.experimentAttempt(row.prior_attempt_id), previous = attempt && this.host.experimentProtocol(attempt.attempt.protocolHash);
    const event = this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND seq=?`).get(row.prior_attempt_id, row.prior_end_seq) as ExperimentEventRow | null;
    const priorFinal = { attemptId: row.prior_attempt_id, endSeq: row.prior_end_seq };
    if (!attempt || !previous || !event || attempt.project !== protocol.project || attempt.attempt.phase !== "final" || previous.protocol.campaignId !== protocol.protocol.campaignId ||
      previous.protocol.lineage !== protocol.protocol.lineage || this.experimentEventFromRow(event).event.kind !== "end" || row.context_sha256 !== experimentHash({ protocolHash: hash, priorFinal })) throw experimentFailure();
    return { state: "post-hoc", priorFinal };
  }

  hasResearchComparisonState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_plans) OR EXISTS(SELECT 1 FROM research_protocol_approvals) OR EXISTS(SELECT 1 FROM research_protocol_context) AS present").get() as { present: number }).present === 1;
  }

  researchComparisonIntegrity(): { plans: number; approvals: number; contexts: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.research-comparison-integrity/v1\n");
      let plans = 0, approvals = 0, contexts = 0;
      for (const row of this.store.db.query(`${EXPERIMENT_PLAN_SELECT} ORDER BY hash`).iterate() as Iterable<ExperimentComparisonPlanRow>) {
        digest.update(canonicalJson({ record: this.experimentComparisonPlanFromRow(row), campaignRevision: row.campaign_revision })).update("\n"); plans++;
      }
      for (const row of this.store.db.query("SELECT protocol_hash,evaluator_hash,approved_by,at FROM research_protocol_approvals ORDER BY protocol_hash").iterate() as Iterable<ExperimentProtocolApprovalRow>) {
        digest.update(canonicalJson(this.host.experimentProtocolApproval(row.protocol_hash))).update("\n"); approvals++;
      }
      for (const row of this.store.db.query("SELECT protocol_hash FROM research_protocol_context ORDER BY protocol_hash").iterate() as Iterable<{ protocol_hash: string }>) {
        digest.update(canonicalJson({ protocolHash: row.protocol_hash, context: this.host.experimentProtocolContext(row.protocol_hash) })).update("\n"); contexts++;
      }
      return { plans, approvals, contexts, digest: digest.digest("hex") };
    })();
  }

  experimentAttempt(id: string): ExperimentAttemptRecord | undefined {
    if (!experimentIdValid(id)) throw experimentFailure();
    const row = this.store.db.query(`${EXPERIMENT_ATTEMPT_SELECT} WHERE attempt_id=?`).get(id) as ExperimentAttemptRow | null;
    return row ? this.experimentAttemptFromRow(row) : undefined;
  }

  private experimentAttemptFromRow(row: ExperimentAttemptRow): ExperimentAttemptRecord {
    try {
      if (!experimentIdValid(row.attempt_id) || typeof row.body !== "string" || !researchText(row.project) || !researchText(row.by_peer) || !researchInteger(row.at, 0) || ![0, 1].includes(row.private)) throw experimentFailure();
      const attempt = parseExperimentAttempt(JSON.parse(row.body)), protocol = this.host.experimentProtocol(row.protocol_hash);
      if (experimentHash(attempt) !== row.body_sha256 || attempt.protocolHash !== row.protocol_hash || attempt.taskId !== row.task_id || attempt.idempotencyKey !== row.idempotency_key ||
        !protocol || protocol.project !== row.project || protocol.protocol.campaignId !== row.campaign_id || protocol.protocol.campaignRevision !== row.campaign_revision ||
        !this.host.researchCampaignBindings(row.campaign_id, row.campaign_revision).some(binding => binding.taskId === attempt.taskId)) throw experimentFailure();
      const privateEvent = !!this.store.db.query("SELECT 1 FROM research_attempt_events WHERE attempt_id=? AND private=1 LIMIT 1").get(row.attempt_id);
      return { attemptId: row.attempt_id, project: row.project, attempt, bodyHash: row.body_sha256, by: row.by_peer, at: row.at, private: row.private === 1 || protocol.private || privateEvent };
    } catch { throw experimentFailure(); }
  }

  createExperimentAttempt(record: ExperimentAttemptRecord, fence: ExperimentWriteFence): ExperimentAttemptRecord {
    const attempt = parseExperimentAttempt(record.attempt), bodyHash = experimentHash(attempt);
    if (!experimentIdValid(record.attemptId) || record.bodyHash !== bodyHash || record.project !== fence.project || attempt.taskId !== fence.taskId || record.by !== fence.owner || !researchInteger(record.at, 0) || typeof record.private !== "boolean") throw experimentFailure();
    return this.store.atomic(() => {
      const { campaign } = this.experimentFence(fence), protocol = this.host.experimentProtocol(attempt.protocolHash);
      const origin = protocol && this.host.researchDispatchBinding(protocol.recordedForTaskId);
      if (!protocol || protocol.project !== record.project || protocol.protocol.campaignId !== campaign.id || protocol.protocol.campaignRevision !== campaign.revision ||
        !origin?.binding || origin.campaign.id !== campaign.id || origin.campaign.revision !== campaign.revision || origin.campaign.status !== "approved") throw experimentFailure();
      const previous = this.store.db.query(`${EXPERIMENT_ATTEMPT_SELECT} WHERE project=? AND idempotency_key=?`).get(record.project, attempt.idempotencyKey) as ExperimentAttemptRow | null;
      if (previous) {
        const stored = this.experimentAttemptFromRow(previous);
        if (stored.bodyHash !== bodyHash || canonicalJson(stored.attempt) !== canonicalJson(attempt)) throw new Error("attempt idempotency key already records different data");
        if (record.private || protocol.private) this.store.taskWrite(() => this.store.db.query("UPDATE research_attempts SET private=1 WHERE attempt_id=? AND private=0").run(stored.attemptId));
        return this.host.experimentAttempt(stored.attemptId)!;
      }
      for (const linked of [attempt.retryOf, attempt.reproducesAttemptId]) if (linked !== undefined) {
        const prior = this.host.experimentAttempt(linked), priorProtocol = prior && this.host.experimentProtocol(prior.attempt.protocolHash);
        if (!prior || !priorProtocol || prior.project !== record.project || priorProtocol.protocol.campaignId !== campaign.id) throw experimentFailure();
      }
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_attempts(attempt_id,project,campaign_id,campaign_revision,protocol_hash,task_id,idempotency_key,body,body_sha256,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(record.attemptId, record.project, campaign.id, campaign.revision, attempt.protocolHash, attempt.taskId, attempt.idempotencyKey, canonicalJson(attempt), bodyHash, record.by, record.at, record.private || protocol.private ? 1 : 0));
      return this.host.experimentAttempt(record.attemptId)!;
    });
  }

  private experimentEventFromRow(row: ExperimentEventRow): ExperimentEventRecord {
    try {
      if (typeof row.body !== "string" || !researchInteger(row.seq) || !researchInteger(row.at, 0) || !researchText(row.by_peer) || ![0, 1].includes(row.private) || !researchText(row.idempotency_key, 64)) throw experimentFailure();
      const attempt = this.host.experimentAttempt(row.attempt_id), protocol = attempt && this.host.experimentProtocol(attempt.attempt.protocolHash);
      if (!attempt || !protocol || row.project !== attempt.project) throw experimentFailure();
      if (row.kind === "attestation") {
        const raw = JSON.parse(row.body), body = raw?.body, receipt = typeof body?.receiptId === "string" && this.host.runnerReceipt(body.receiptId);
        if (!receipt || raw.kind !== "attestation" || Object.keys(raw).length !== 2 || Object.keys(body).length !== 1 || receipt.receipt.attemptId !== row.attempt_id || receipt.seq !== row.seq || receipt.at !== row.at
          || receipt.by !== row.by_peer || row.body_sha256 !== experimentHash({ kind: "attestation", body }) || row.idempotency_key !== `rr-${receipt.bodyHash.slice(0, 61)}`
          || this.store.db.query("SELECT 1 FROM research_attempt_observations WHERE attempt_id=? AND event_seq=?").get(row.attempt_id, row.seq)) throw experimentFailure();
        return { attemptId: row.attempt_id, idempotencyKey: row.idempotency_key,
          event: { kind: "attestation", body: { receiptId: receipt.receipt.receiptId }, seq: row.seq, at: row.at, provenance: "runner-attested" },
          bodyHash: row.body_sha256, by: row.by_peer, private: row.private === 1 || attempt.private || receipt.private, observations: [] };
      }
      const input = parseExperimentEvent(JSON.parse(row.body), protocol.protocol);
      if (input.kind !== row.kind || experimentHash(input) !== row.body_sha256) throw experimentFailure();
      const event = { ...input, seq: row.seq, at: row.at, provenance: "declared" as const };
      const observations = (this.store.db.query("SELECT attempt_id,event_seq,CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,body_sha256 FROM research_attempt_observations WHERE attempt_id=? AND event_seq=?").all(row.attempt_id, row.seq) as ExperimentObservationRow[]).map(observed => {
        if (typeof observed.body !== "string" || observed.attempt_id !== row.attempt_id || observed.event_seq !== row.seq) throw experimentFailure();
        const observation = parseExperimentHostEvidence(JSON.parse(observed.body));
        if (experimentHash(observation) !== observed.body_sha256) throw experimentFailure();
        return { eventSeq: row.seq, observation };
      });
      projectExperimentWithObservations(protocol.protocol, [event], observations);
      return { attemptId: row.attempt_id, idempotencyKey: row.idempotency_key, event, bodyHash: row.body_sha256, by: row.by_peer, private: row.private === 1 || attempt.private, observations };
    } catch { throw experimentFailure(); }
  }

  appendExperimentEvent(attemptId: string, key: string, input: DeclaredExperimentEventInput, hostEvidence: readonly ExperimentHostEvidence[], by: PeerId, at: number, priv: boolean, expectedLastSeq: number, fence: ExperimentWriteFence): ExperimentEventRecord {
    if (!experimentIdValid(attemptId) || !researchText(key, 64) || by !== fence.owner || !researchInteger(at, 0) || typeof priv !== "boolean" || !researchInteger(expectedLastSeq, 0) || !Array.isArray(hostEvidence) || hostEvidence.length > 1) throw experimentFailure();
    return this.store.atomic(() => {
      const { campaign } = this.experimentFence(fence), attempt = this.host.experimentAttempt(attemptId), protocol = attempt && this.host.experimentProtocol(attempt.attempt.protocolHash);
      if (!attempt || !protocol || attempt.project !== fence.project || attempt.attempt.taskId !== fence.taskId || protocol.protocol.campaignId !== campaign.id || protocol.protocol.campaignRevision !== campaign.revision) throw experimentFailure();
      const value = parseExperimentEvent(input, protocol.protocol), bodyHash = experimentHash(value);
      const previous = this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE project=? AND idempotency_key=?`).get(fence.project, key) as ExperimentEventRow | null;
      if (previous) {
        const stored = this.experimentEventFromRow(previous);
        if (stored.attemptId !== attemptId || stored.bodyHash !== bodyHash || canonicalJson({ kind: stored.event.kind, body: stored.event.body }) !== canonicalJson(value)) throw new Error("event idempotency key already records different data");
        if (priv || attempt.private) {
          this.store.taskWrite(() => this.store.db.query("UPDATE research_attempt_events SET private=1 WHERE attempt_id=? AND seq=? AND private=0").run(attemptId, stored.event.seq));
          this.store.taskWrite(() => this.store.db.query("UPDATE research_attempts SET private=1 WHERE attempt_id=? AND private=0").run(attemptId));
        }
        return this.experimentEventFromRow(this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND seq=?`).get(attemptId, stored.event.seq) as ExperimentEventRow);
      }
      if (this.host.experimentLastSeq(attemptId) !== expectedLastSeq || !researchInteger(expectedLastSeq + 1)) throw new Error("experiment event sequence changed");
      if (value.kind === "end" && this.store.db.query("SELECT 1 FROM research_attempt_events WHERE attempt_id=? AND kind='end'").get(attemptId)) throw new Error("an experiment attempt has at most one end event");
      const seq = expectedLastSeq + 1, observations = hostEvidence.map(observation => ({ eventSeq: seq, observation: parseExperimentHostEvidence(observation) }));
      projectExperimentWithObservations(protocol.protocol, [{ ...value, seq, at, provenance: "declared" }], observations);
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_attempt_events(attempt_id,project,seq,idempotency_key,kind,body,body_sha256,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(attemptId, fence.project, seq, key, value.kind, canonicalJson(value), bodyHash, by, at, priv || attempt.private ? 1 : 0));
      for (const observed of observations) this.store.taskWrite(() => this.store.db.query("INSERT INTO research_attempt_observations(attempt_id,event_seq,body,body_sha256) VALUES(?,?,?,?)")
        .run(attemptId, seq, canonicalJson(observed.observation), experimentHash(observed.observation)));
      if (priv || attempt.private) this.store.taskWrite(() => this.store.db.query("UPDATE research_attempts SET private=1 WHERE attempt_id=? AND private=0").run(attemptId));
      return this.experimentEventFromRow(this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND seq=?`).get(attemptId, seq) as ExperimentEventRow);
    });
  }

  private runnerReceiptFromRow(row: RunnerReceiptRow): RunnerReceiptRecord {
    try {
      if (typeof row.body !== "string" || !researchInteger(row.event_seq) || !researchInteger(row.at, 0) || !researchText(row.by_peer) || ![0, 1].includes(row.private)) throw experimentFailure();
      const raw = JSON.parse(row.body);
      if (!raw || Object.keys(raw).sort().join(",") !== "publicKey,receipt,signature") throw experimentFailure();
      const receipt = parseAttemptReceipt(raw.receipt);
      const runner = parseResearchRunners({ [receipt.runner]: { publicKey: raw.publicKey, projects: [receipt.projectId], revoked: false } })[receipt.runner]!;
      if (typeof raw.signature !== "string" || raw.signature.length !== 88 || Buffer.from(raw.signature, "base64").length !== 64
        || Buffer.from(raw.signature, "base64").toString("base64") !== raw.signature) throw experimentFailure();
      const body = { receipt, signature: raw.signature as string, publicKey: runner.publicKey };
      const attempt = this.host.experimentAttempt(receipt.attemptId), protocol = attempt && this.host.experimentProtocol(attempt.attempt.protocolHash);
      if (!attempt || !protocol || row.receipt_id !== receipt.receiptId || row.attempt_id !== receipt.attemptId || row.project !== receipt.projectId || row.project !== attempt.project
        || receipt.protocolHash !== attempt.attempt.protocolHash || experimentHash(body) !== row.body_sha256
        || receipt.codeCommit !== undefined && "commit" in protocol.protocol.code && receipt.codeCommit !== protocol.protocol.code.commit) throw experimentFailure();
      const event = this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND seq=?`).get(row.attempt_id, row.event_seq) as ExperimentEventRow | null;
      const expectedEvent = { kind: "attestation", body: { receiptId: receipt.receiptId } };
      if (!event || event.kind !== "attestation" || typeof event.body !== "string" || event.body !== canonicalJson(expectedEvent)
        || event.body_sha256 !== experimentHash(expectedEvent) || event.project !== row.project || event.by_peer !== row.by_peer || event.at !== row.at
        || event.idempotency_key !== `rr-${row.body_sha256.slice(0, 61)}` || ![0, 1].includes(event.private)
        || this.store.db.query("SELECT 1 FROM research_attempt_observations WHERE attempt_id=? AND event_seq=?").get(row.attempt_id, row.event_seq)) throw experimentFailure();
      return { ...body, keyHash: createHash("sha256").update(Buffer.from(runner.publicKey, "base64")).digest("hex"), bodyHash: row.body_sha256,
        seq: row.event_seq, by: row.by_peer, at: row.at, private: row.private === 1 || event.private === 1 || attempt.private };
    } catch { throw experimentFailure(); }
  }

  runnerReceipt(id: string): RunnerReceiptRecord | undefined {
    const row = this.store.db.query(`${RUNNER_RECEIPT_SELECT} WHERE receipt_id=?`).get(id) as RunnerReceiptRow | null;
    return row ? this.runnerReceiptFromRow(row) : undefined;
  }

  runnerReceipts(attemptId: string): RunnerReceiptRecord[] {
    if (!this.host.experimentAttempt(attemptId)) throw experimentFailure();
    // ponytail: at most 64 signed receipts per attempt; paginate only with a reviewed evidence-page contract.
    const rows = this.store.db.query(`${RUNNER_RECEIPT_SELECT} WHERE attempt_id=? ORDER BY event_seq LIMIT 65`).all(attemptId) as RunnerReceiptRow[];
    if (rows.length > 64) throw experimentFailure();
    return rows.map(row => this.runnerReceiptFromRow(row));
  }

  appendRunnerReceipt(record: Pick<RunnerReceiptRecord, "receipt" | "signature" | "publicKey" | "by" | "at" | "private">, expectedLastSeq: number, fence: ExperimentWriteFence): RunnerReceiptRecord {
    const receipt = parseAttemptReceipt(record.receipt), attempt = this.host.experimentAttempt(receipt.attemptId), protocol = attempt && this.host.experimentProtocol(attempt.attempt.protocolHash);
    if (!attempt || !protocol || record.by !== fence.owner && record.by !== USER || !researchInteger(record.at, 0) || typeof record.private !== "boolean" || !researchInteger(expectedLastSeq, 0)) throw experimentFailure();
    const body = { receipt, signature: record.signature, publicKey: record.publicKey }, bodyHash = experimentHash(body);
    return this.store.atomic(() => {
      const { campaign } = this.experimentFence(fence);
      if (attempt.project !== fence.project || attempt.attempt.taskId !== fence.taskId || protocol.protocol.campaignId !== campaign.id || protocol.protocol.campaignRevision !== campaign.revision) throw experimentFailure();
      const prior = this.host.runnerReceipt(receipt.receiptId);
      if (prior) {
        if (prior.bodyHash !== bodyHash || canonicalJson({ receipt: prior.receipt, signature: prior.signature, publicKey: prior.publicKey }) !== canonicalJson(body)) throw new Error("receiptId already records different signed bytes");
        return prior;
      }
      verifyAttemptReceipt(receipt, record.signature, { runners: { [receipt.runner]: { publicKey: record.publicKey, projects: [fence.project], revoked: false } }, projectId: fence.project,
        attempt: { id: attempt.attemptId, projectId: attempt.project, protocolHash: attempt.attempt.protocolHash, ...("commit" in protocol.protocol.code ? { codeCommit: protocol.protocol.code.commit } : {}) } });
      if (this.host.runnerReceipts(attempt.attemptId).length >= 64) throw new Error("an attempt supports at most 64 runner receipts");
      if (this.host.experimentLastSeq(attempt.attemptId) !== expectedLastSeq || !researchInteger(expectedLastSeq + 1)) throw new Error("experiment event sequence changed");
      const seq = expectedLastSeq + 1, event = { kind: "attestation", body: { receiptId: receipt.receiptId } };
      // The first attestation is incompatible with older event readers, so both writes and the format floor commit together.
      advanceHubDbSchema(this.store.db, 2, "0.26.0");
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_attempt_events(attempt_id,project,seq,idempotency_key,kind,body,body_sha256,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(attempt.attemptId, fence.project, seq, `rr-${bodyHash.slice(0, 61)}`, "attestation", canonicalJson(event), experimentHash(event), record.by, record.at, record.private || attempt.private ? 1 : 0));
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_runner_receipts(receipt_id,project,attempt_id,event_seq,body,body_sha256,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(receipt.receiptId, fence.project, attempt.attemptId, seq, canonicalJson(body), bodyHash, record.by, record.at, record.private || attempt.private ? 1 : 0));
      if (record.private || attempt.private) this.store.taskWrite(() => this.store.db.query("UPDATE research_attempts SET private=1 WHERE attempt_id=? AND private=0").run(attempt.attemptId));
      return this.host.runnerReceipt(receipt.receiptId)!;
    });
  }

  hasRunnerReceipts(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_runner_receipts) OR EXISTS(SELECT 1 FROM research_attempt_events WHERE kind='attestation') AS present").get() as { present: number }).present === 1;
  }

  runnerReceiptIntegrity(): { count: number; digest: string } {
    return this.store.db.transaction(() => {
      if (this.store.db.query("SELECT 1 FROM research_attempt_events AS e LEFT JOIN research_runner_receipts AS r ON r.attempt_id=e.attempt_id AND r.event_seq=e.seq WHERE e.kind='attestation' AND r.receipt_id IS NULL LIMIT 1").get()) throw experimentFailure();
      const digest = createHash("sha256").update("agent-hub.runner-receipts-integrity/v1\n"); let count = 0;
      for (const row of this.store.db.query(`${RUNNER_RECEIPT_SELECT} ORDER BY receipt_id`).iterate() as Iterable<RunnerReceiptRow>) {
        digest.update(canonicalJson(this.runnerReceiptFromRow(row))).update("\n"); count++;
      }
      return { count, digest: digest.digest("hex") };
    }).deferred();
  }

  experimentLastSeq(attemptId: string): number {
    if (!this.host.experimentAttempt(attemptId)) throw experimentFailure();
    const last = this.store.db.query("SELECT MAX(seq) AS seq,COUNT(*) AS count FROM research_attempt_events WHERE attempt_id=?").get(attemptId) as { seq: number | null; count: number };
    const seq = last.seq ?? 0;
    if (!researchInteger(seq, 0) || last.count !== seq) throw experimentFailure();
    return seq;
  }

  experimentEvents(attemptId: string, afterSeq = 0, limit = 50): { rows: ExperimentEventRecord[]; afterSeq: number; done: boolean } {
    if (!this.host.experimentAttempt(attemptId)) throw experimentFailure(); experimentPage(afterSeq, limit);
    const page = this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND seq>? ORDER BY seq LIMIT ?`).all(attemptId, afterSeq, limit + 1) as ExperimentEventRow[];
    const rows = page.slice(0, limit).map(row => this.experimentEventFromRow(row));
    return { rows, afterSeq: rows.at(-1)?.event.seq ?? afterSeq, done: page.length <= limit };
  }

  experimentAttempts(project: string, campaignId: string, afterRow = 0, limit = 50): { rows: ExperimentAttemptRecord[]; afterRow: number; done: boolean } {
    if (!researchText(project) || !researchId(campaignId)) throw experimentFailure(); experimentPage(afterRow, limit);
    const campaign = this.host.researchCampaign(campaignId); if (!campaign || campaign.project !== project) throw experimentFailure();
    const page = this.store.db.query(`${EXPERIMENT_ATTEMPT_SELECT} WHERE project=? AND rowid>? AND campaign_id=? ORDER BY rowid LIMIT ?`)
      .all(project, afterRow, campaignId, limit + 1) as ExperimentAttemptRow[];
    return { rows: page.slice(0, limit).map(row => this.experimentAttemptFromRow(row)), afterRow: page.slice(0, limit).at(-1)?.row_id ?? afterRow, done: page.length <= limit };
  }

  experimentAttemptStatus(attemptId: string): ExperimentStatus {
    const attempt = this.host.experimentAttempt(attemptId);
    if (!attempt) throw experimentFailure();
    const endRows = this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND kind='end' ORDER BY seq LIMIT 2`).all(attemptId) as ExperimentEventRow[];
    if (endRows.length > 1) throw experimentFailure();
    const end = endRows[0], start = !end && this.store.db.query(`${EXPERIMENT_EVENT_SELECT} WHERE attempt_id=? AND kind='start' ORDER BY seq LIMIT 1`).get(attemptId) as ExperimentEventRow | null;
    const events = end ? [this.experimentEventFromRow(end).event] : start ? [this.experimentEventFromRow(start).event] : [];
    return experimentStatus(declaredExperimentEvents(events), this.host.get(attempt.attempt.taskId)?.state);
  }

  // ponytail: exact counts validate all campaign attempts on each show (linear in attempt count). Upgrade to a transactional status projection maintained on event and task-state changes.
  experimentSummary(project: string, campaignId: string): { total: number; statuses: Record<ExperimentStatus, number> } {
    const campaign = this.host.researchCampaign(campaignId); if (!campaign || campaign.project !== project) throw experimentFailure();
    const statuses: Record<ExperimentStatus, number> = { declared: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0 };
    let total = 0;
    for (const row of this.store.db.query(`${EXPERIMENT_ATTEMPT_SELECT} WHERE project=? AND campaign_id=? ORDER BY rowid`).iterate(project, campaignId) as Iterable<ExperimentAttemptRow>) {
      const attempt = this.experimentAttemptFromRow(row);
      // Status needs only the unique terminal event or presence of a start, not an unbounded event read.
      statuses[this.host.experimentAttemptStatus(attempt.attemptId)]++; total++;
    }
    return { total, statuses };
  }

  hasResearchExperimentState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_protocols) OR EXISTS(SELECT 1 FROM research_attempts) OR EXISTS(SELECT 1 FROM research_attempt_events) OR EXISTS(SELECT 1 FROM research_attempt_observations) OR EXISTS(SELECT 1 FROM research_runner_receipts) AS present").get() as { present: number }).present === 1;
  }

  researchExperimentsIntegrity(): { protocols: number; attempts: number; events: number; observations: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.research-experiments-integrity/v1\n");
      let protocols = 0, attempts = 0, events = 0, observations = 0;
      for (const row of this.store.db.query(`${EXPERIMENT_PROTOCOL_SELECT} ORDER BY hash`).iterate() as Iterable<ExperimentProtocolRow>) {
        digest.update(canonicalJson(this.host.experimentProtocol(row.hash))).update("\n"); protocols++;
      }
      for (const row of this.store.db.query(`${EXPERIMENT_ATTEMPT_SELECT} ORDER BY attempt_id`).iterate() as Iterable<ExperimentAttemptRow>) {
        digest.update(canonicalJson(this.experimentAttemptFromRow(row))).update("\n"); attempts++;
      }
      let currentAttempt = "", nextSeq = 0, ended = false;
      for (const row of this.store.db.query(`${EXPERIMENT_EVENT_SELECT} ORDER BY attempt_id,seq`).iterate() as Iterable<ExperimentEventRow>) {
        if (row.attempt_id !== currentAttempt) { currentAttempt = row.attempt_id; nextSeq = 1; ended = false; }
        if (row.seq !== nextSeq++ || row.kind === "end" && ended) throw experimentFailure();
        if (row.kind === "end") ended = true;
        const record = this.experimentEventFromRow(row);
        digest.update(canonicalJson(record)).update("\n"); events++; observations += record.observations.length;
      }
      if ((this.store.db.query("SELECT COUNT(*) AS count FROM research_attempt_observations").get() as { count: number }).count !== observations) throw experimentFailure();
      return { protocols, attempts, events, observations, digest: digest.digest("hex") };
    })();
  }
}
