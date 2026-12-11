// #1830 S4c: the experiment, execution lineage and execution link methods of `Tasks`, moved whole. `Tasks` builds one `ExperimentDomain` with its deps and an explicit host (the callbacks the moved bodies reach), keeps a one-line
// delegating method for each member it or a caller still uses, and stays the only board writer. No module-level state.
import { executionOwnerSnapshot, parseOwnerLineageQuery, type ExecutionLineageOwnerPorts } from "./execution-lineage-owner.ts";
import { readExecutionLineage, type LineageResult } from "./execution-lineage.ts";
import { parseExecutionLinkInput, taskExecutionReference, executionLinkActor, type ExecutionLinkInput } from "./execution-links.ts";
import { executionReferenceKey, type ExecutionReferenceV1 } from "./execution-reference.ts";
import { parseAttemptReceipt, parseResearchRunners, verifyAttemptReceipt } from "./research-runner.ts";
import { createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "./packs.ts";
import { parseExperimentProtocol, parseExperimentAttempt, parseExperimentEvent, protocolHash, checkRunObservation, deliverableObservation, projectExperimentWithObservations, projectRunnerReceipt, type ExperimentProtocolContract, type ExperimentProtocolRecord, type ExperimentAttemptRecord, type ExperimentWriteFence, type ExperimentHostEvidence, type ExperimentStatus } from "./research-experiments.ts";
import { parseComparisonPlan, comparisonPlanHash, comparisonProjection, evaluatorIdentityHash, protocolApprovalBindingMatches, type ComparisonPlanV1 } from "./research-experiments.ts";
import { campaignHash } from "./research-campaign.ts";
import type { ResearchCampaignRecord } from "./board.ts";
import { matchesPolicyLexically } from "./path-policy.ts";
import { latestDeliverables } from "./deliverables.ts";
import { hashDeliverables, type DeliverablePorts } from "./deliverable-files.ts";
import { resolve } from "node:path";
import { looksSecret } from "@staix/agent-mem";
import { type Board, type Task } from "./board.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import type { PiiVerdict, ScreenItem } from "./inference.ts";
import { ownerRoleOfClass } from "./routing.ts";
import { TaskRepositories } from "./task-repository.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TasksDeps } from "./tasks.ts";

export interface ExperimentReceipt { kind: "protocol" | "attempt" | "event" | "receipt"; protocolHash: string; attemptId?: string; seq?: number; receiptId?: string }
export interface ComparisonPlanReceipt { kind: "plan"; planHash: string }
export interface ProtocolApprovalReceipt { protocolHash: string; evaluatorHash: string; approvedBy: string; approvedAt: number }
export interface ExperimentAttemptView {
  id: string; protocolHash: string; taskId: number; phase: "development" | "final"; status: ExperimentStatus; private: boolean;
  protocol: unknown; events: unknown[]; evidence: Record<string, unknown>; eventsComplete: boolean; nextEventCursor?: number;
  campaignRevision: number; approval: "approved" | "unapproved"; postHoc: "unknown" | "predeclared" | "post-hoc";
  retryOf?: string; reproducesAttemptId?: string; independentlyReproduced: false;
}
export interface ExperimentView { attempts: ExperimentAttemptView[]; counts: { all: number; statuses: Record<ExperimentStatus, number> }; nextCursor?: number;
  comparison?: { planHash: string; baselineAttemptId: string; variantAttemptId: string; approved: boolean; private: boolean; projection: ReturnType<typeof comparisonProjection> | "[pii]" } }
interface ExperimentContext { task: Task; campaign: ResearchCampaignRecord; private: boolean; key: string; fence: ExperimentWriteFence }

export interface ExperimentHost {
  taskShowAllowed(actor: string, task: Pick<Task, "state" | "owner" | "reviewer">, roles: unknown, planner: boolean): boolean;
  deliverablePorts: (task: Task, policy?: { failClosedOnDiscoveryLimit?: boolean; }) => DeliverablePorts;
  experimentOutputPrivate: (task: Task, path: string) => boolean;
  isConfiguredPlanner: (peer: PeerId) => boolean;
  readonly isPii: (task: Pick<Task, "signals">) => boolean;
  readonly nameable: (t: string) => boolean;
  readonly publicMetadataText: (text: string) => boolean;
  readonly repositories: TaskRepositories;
  requireLocalTaskPeer(peer: unknown): void;
  requestCheck: (by: PeerId, fence?: () => string | undefined) => () => void;
  reviewTaskPrivate: (task: Task) => boolean;
  screenCall: (text: string) => Promise<PiiVerdict>;
  readonly screenOn: () => boolean;
  studyFields: (input: unknown, allowed: readonly string[]) => Record<string, unknown>;
  studyHold: () => string | undefined;
  studyId: (value: unknown) => string;
  studyNumber: (value: unknown, field: string) => number;
  studyParent: (id: number) => Task;
  studyRecord: (id: string, revision?: number) => ResearchCampaignRecord;
  studyReplayPrivacy: (record: ResearchCampaignRecord, parent: Task) => boolean;
  studySource: (id: string) => { id: string; sha256: string; private: boolean; } | undefined;
  studyTime: () => number;
  studyWrite: <T>(write: () => Promise<T>) => Promise<T>;
  withholds: (item: ScreenItem, text: unknown, task?: Task) => Promise<boolean>;
}

export class ExperimentDomain {
  constructor(private readonly d: TasksDeps, private readonly host: ExperimentHost) {}

  experimentHash(input: unknown): string { return createHash("sha256").update(canonicalJson(input)).digest("hex"); }
  experimentId(input: unknown): string {
    if (typeof input !== "string" || !/^ra-[a-f0-9]{12}$/.test(input)) throw new PreEffectToolRefusal("experiment identity is invalid");
    return input;
  }
  experimentProtocol(hash: string): ExperimentProtocolRecord {
    try {
      const record = this.d.board.experimentProtocol(hash);
      if (record?.project === this.d.project) return record;
    } catch { /* damaged records are never returned as evidence */ }
    throw new PreEffectToolRefusal("experiment protocol is unavailable in this project");
  }
  experimentAttempt(id: string): ExperimentAttemptRecord {
    try {
      const record = this.d.board.experimentAttempt(id);
      if (record?.project === this.d.project) return record;
    } catch { /* fail closed without including any stored body */ }
    throw new PreEffectToolRefusal("experiment attempt is unavailable in this project");
  }
  experimentContext(by: PeerId, taskId: number, protocol: ExperimentProtocolContract, recordedForTaskId = taskId): ExperimentContext {
    const task = this.host.studyParent(taskId), bound = this.d.board.researchDispatchBinding(taskId);
    if (task.owner !== by || task.state !== "in_progress") throw new PreEffectToolRefusal("experiment records require the current in-progress task owner");
    if (this.d.privateTurn?.(by) && !this.host.isPii(task)) throw new PreEffectToolRefusal("a private turn cannot write experiment records on a public task");
    const campaign = bound?.campaign;
    // ponytail: new attempts against an older revision's protocol are refused; upgrade: explicit membership+source fence.
    if (!bound?.binding || !campaign || campaign.project !== this.d.project || campaign.id !== protocol.campaignId || campaign.revision !== protocol.campaignRevision || campaign.status !== "approved")
      throw new PreEffectToolRefusal("experiment task must be a unit of the protocol's current approved campaign revision");
    const recording = this.d.board.researchDispatchBinding(recordedForTaskId), origin = this.host.studyParent(recordedForTaskId);
    if (!recording?.binding || recording.campaign.id !== campaign.id || recording.campaign.revision !== campaign.revision || recording.campaign.status !== "approved")
      throw new PreEffectToolRefusal("experiment recording task is no longer a unit of this campaign");
    const sources = protocol.inputs.map(input => {
      const source = this.host.studySource(input.sourceId);
      if (!campaign.contract.sourceIds.includes(input.sourceId) || !source || source.sha256 !== input.sha256) throw new PreEffectToolRefusal("experiment input source identity or hash is unavailable in this campaign");
      return source;
    });
    let artifactPrivate = false;
    if ("deliverable" in protocol.code) {
      const reference = protocol.code.deliverable, artifact = latestDeliverables(origin.history)?.find(value => value.id === reference.id && value.sha256 === reference.sha256);
      if (!artifact) throw new PreEffectToolRefusal("experiment code deliverable identity is not recorded for its task");
      artifactPrivate = artifact.private === true;
    }
    const privateRecord = this.host.studyReplayPrivacy(campaign, this.host.studyParent(campaign.parentTaskId)) || this.host.isPii(task) || this.host.isPii(origin) || artifactPrivate || sources.some(source => source.private);
    const fence: ExperimentWriteFence = { project: this.d.project, taskId, taskFlowRevision: task.history.length, owner: by,
      campaignId: campaign.id, campaignRevision: campaign.revision, campaignHash: campaign.hash };
    return { task, campaign, private: privateRecord, fence, key: JSON.stringify([fence, sources, privateRecord, origin.history.length, recording.binding]) };
  }
  experimentFresh(before: ExperimentContext, by: PeerId, protocol: ExperimentProtocolContract, recordedForTaskId?: number): ExperimentContext {
    const current = this.experimentContext(by, before.task.id, protocol, recordedForTaskId);
    if (current.key !== before.key) throw new PreEffectToolRefusal("experiment authority, source or campaign changed during admission");
    return current;
  }
  async experimentScreen(text: string, task: Task): Promise<void> {
    if (!this.host.isPii(task) && (!this.host.nameable(text) || looksSecret(text) || await this.host.withholds("note", text, task)))
      throw new PreEffectToolRefusal("experiment text was not cleared; nothing was recorded");
  }
  experimentPlanContext(by: PeerId, taskId: number, plan: ComparisonPlanV1): ExperimentContext {
    const task = this.host.studyParent(taskId), bound = this.d.board.researchDispatchBinding(taskId), campaign = bound?.campaign;
    if (task.owner !== by || task.state !== "in_progress" || !bound?.binding || !campaign || campaign.project !== this.d.project
      || campaign.id !== plan.campaignId || campaign.status !== "approved")
      throw new PreEffectToolRefusal("comparison plans require the current in-progress campaign unit owner");
    if (this.d.privateTurn?.(by) && !this.host.isPii(task)) throw new PreEffectToolRefusal("a private turn cannot write comparison plans on a public task");
    const sources = plan.fixed.inputs.map(input => {
      const source = this.host.studySource(input.sourceId);
      if (!campaign.contract.sourceIds.includes(input.sourceId) || !source || source.sha256 !== input.sha256)
        throw new PreEffectToolRefusal("comparison input source identity or hash is unavailable in this campaign");
      return source;
    });
    const privateRecord = this.host.studyReplayPrivacy(campaign, this.host.studyParent(campaign.parentTaskId)) || this.host.isPii(task) || sources.some(source => source.private);
    const fence: ExperimentWriteFence = { project: this.d.project, taskId, taskFlowRevision: task.history.length, owner: by,
      campaignId: campaign.id, campaignRevision: campaign.revision, campaignHash: campaign.hash };
    return { task, campaign, private: privateRecord, fence, key: canonicalJson([fence, privateRecord, sources, bound.binding]) };
  }
  experimentApproved(record: ExperimentProtocolRecord): boolean {
    const approval = this.d.board.experimentProtocolApproval(record.hash);
    return protocolApprovalBindingMatches(record.protocol, approval && { protocolHash: approval.protocolHash, evaluatorHash: approval.evaluatorHash });
  }
  /** Approval is an explicit person's decision about immutable bytes, including historical protocols. */
  async experimentApproveProtocol(by: PeerId, input: unknown): Promise<ProtocolApprovalReceipt> {
    const requestCheck = this.host.requestCheck(by, () => this.host.studyHold());
    if (by !== USER) throw new PreEffectToolRefusal("protocol approval is person only");
    const fields = this.host.studyFields(input, ["hash"]);
    if (typeof fields.hash !== "string" || fields.hash.length !== 64 || !/^[a-f0-9]{64}$/.test(fields.hash)) throw new PreEffectToolRefusal("protocol approval needs an exact protocol hash");
    const hash = fields.hash;
    return this.host.studyWrite(async () => {
      requestCheck();
      const record = this.experimentProtocol(hash), evaluatorHash = evaluatorIdentityHash(record.protocol);
      requestCheck();
      let saved;
      try { saved = this.d.board.approveExperimentProtocol(this.d.project, hash, evaluatorHash, by, this.host.studyTime()); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "protocol approval was not saved"); }
      return { protocolHash: saved.protocolHash, evaluatorHash: saved.evaluatorHash, approvedBy: saved.approvedBy, approvedAt: saved.at };
    });
  }
  /** Record evidence only: this path never runs a check, a shell command or a runner. */
  async experimentRecord(by: PeerId, input: { kind: "plan"; [key: string]: unknown }): Promise<ComparisonPlanReceipt>;
  async experimentRecord(by: PeerId, input: { kind: "protocol" | "attempt" | "event" | "receipt"; [key: string]: unknown }): Promise<ExperimentReceipt>;
  async experimentRecord(by: PeerId, input: unknown): Promise<ExperimentReceipt | ComparisonPlanReceipt>;
  async experimentRecord(by: PeerId, input: unknown): Promise<ExperimentReceipt | ComparisonPlanReceipt> {
    const requestCheck = this.host.requestCheck(by, () => this.host.studyHold());
    const envelope = this.host.studyFields(input, ["kind", "taskId", "protocol", "attempt", "attemptId", "idempotencyKey", "event", "plan", "receipt", "signature"]);
    return this.host.studyWrite(async () => {
      try {
        if (envelope.kind === "receipt") {
          const fields = this.host.studyFields(input, ["kind", "receipt", "signature"]), receipt = parseAttemptReceipt(fields.receipt);
          const attempt = this.experimentAttempt(receipt.attemptId), record = this.experimentProtocol(attempt.attempt.protocolHash);
          const relayOwner = by === USER ? this.host.studyParent(attempt.attempt.taskId).owner : by;
          if (!relayOwner) throw new PreEffectToolRefusal("receipt relay requires a current task owner");
          const before = this.experimentContext(relayOwner, attempt.attempt.taskId, record.protocol, record.recordedForTaskId);
          requestCheck();
          const proof = (stored: NonNullable<ReturnType<Board["runnerReceipt"]>>): ExperimentReceipt => ({ kind: "receipt", protocolHash: record.hash,
            attemptId: attempt.attemptId, seq: stored.seq, receiptId: receipt.receiptId });
          const known = this.d.board.runnerReceipt(receipt.receiptId);
          if (known) {
            if (canonicalJson(known.receipt) !== canonicalJson(receipt) || known.signature !== fields.signature)
              throw new PreEffectToolRefusal("receiptId already records different signed bytes");
            this.experimentFresh(before, relayOwner, record.protocol, record.recordedForTaskId); requestCheck();
            return proof(known); // immutable stored proof: do not re-verify against a revoked/replaced registration or write on replay
          }
          const registrations = parseResearchRunners(this.d.researchRunners?.() ?? {}), registrationKey = canonicalJson(registrations);
          const context = { projectId: this.d.project, attempt: { id: attempt.attemptId, projectId: attempt.project, protocolHash: attempt.attempt.protocolHash,
            ...("commit" in record.protocol.code ? { codeCommit: record.protocol.code.commit } : {}) } };
          verifyAttemptReceipt(receipt, fields.signature, { ...context, runners: registrations });
          const lastSeq = this.d.board.experimentLastSeq(attempt.attemptId);
          await this.experimentScreen(canonicalJson(receipt), before.task); requestCheck();
          const current = this.experimentFresh(before, relayOwner, record.protocol, record.recordedForTaskId);
          const latest = parseResearchRunners(this.d.researchRunners?.() ?? {});
          if (canonicalJson(latest) !== registrationKey) throw new PreEffectToolRefusal("runner registration changed during receipt admission");
          verifyAttemptReceipt(receipt, fields.signature, { ...context, runners: latest }); requestCheck();
          const saved = this.d.board.appendRunnerReceipt({ receipt, signature: fields.signature as string, publicKey: latest[receipt.runner]!.publicKey,
            by, at: this.host.studyTime(), private: current.private || record.private || attempt.private }, lastSeq, current.fence);
          return proof(saved);
        }
        if (envelope.kind === "plan") {
          const fields = this.host.studyFields(input, ["kind", "taskId", "plan"]), taskId = this.host.studyNumber(fields.taskId, "taskId"), plan = parseComparisonPlan(fields.plan);
          const before = this.experimentPlanContext(by, taskId, plan);
          await this.experimentScreen(canonicalJson(plan), before.task); requestCheck();
          const current = this.experimentPlanContext(by, taskId, plan);
          if (current.key !== before.key) throw new PreEffectToolRefusal("comparison authority, source or campaign changed during admission");
          requestCheck();
          const saved = this.d.board.saveExperimentComparisonPlan({ hash: comparisonPlanHash(plan), project: this.d.project, recordedForTaskId: taskId,
            plan, by, at: this.host.studyTime(), private: current.private }, current.fence);
          return { kind: "plan", planHash: saved.hash };
        }
        if (envelope.kind === "protocol") {
          const fields = this.host.studyFields(input, ["kind", "taskId", "protocol"]), taskId = this.host.studyNumber(fields.taskId, "taskId"), protocol = parseExperimentProtocol(fields.protocol);
          const before = this.experimentContext(by, taskId, protocol);
          for (const reference of [protocol.variantOf, protocol.supersedes]) if (reference) {
            const previous = this.experimentProtocol(reference);
            if (previous.protocol.campaignId !== protocol.campaignId || reference === protocol.supersedes && previous.protocol.lineage !== protocol.lineage)
              throw new PreEffectToolRefusal("experiment protocol reference belongs to another campaign or lineage");
          }
          await this.experimentScreen(canonicalJson(protocol), before.task); requestCheck();
          const current = this.experimentFresh(before, by, protocol); requestCheck();
          const saved = this.d.board.saveExperimentProtocol({ hash: protocolHash(protocol), project: this.d.project, recordedForTaskId: taskId, protocol, by, at: this.host.studyTime(), private: current.private }, current.fence);
          return { kind: "protocol", protocolHash: saved.hash };
        }
        if (envelope.kind === "attempt") {
          const fields = this.host.studyFields(input, ["kind", "attempt"]), attempt = parseExperimentAttempt(fields.attempt), record = this.experimentProtocol(attempt.protocolHash);
          const before = this.experimentContext(by, attempt.taskId, record.protocol, record.recordedForTaskId);
          for (const reference of [attempt.retryOf, attempt.reproducesAttemptId]) if (reference) {
            const previous = this.experimentAttempt(reference), protocol = this.experimentProtocol(previous.attempt.protocolHash);
            if (protocol.protocol.campaignId !== record.protocol.campaignId) throw new PreEffectToolRefusal("attempt reference belongs to another campaign");
          }
          await this.experimentScreen(canonicalJson(attempt), before.task); requestCheck();
          const current = this.experimentFresh(before, by, record.protocol, record.recordedForTaskId); requestCheck();
          const saved = this.d.board.createExperimentAttempt({ attemptId: `ra-${randomBytes(6).toString("hex")}`, project: this.d.project, attempt, bodyHash: this.experimentHash(attempt), by, at: this.host.studyTime(), private: current.private || record.private }, current.fence);
          return { kind: "attempt", protocolHash: saved.attempt.protocolHash, attemptId: saved.attemptId };
        }
        if (envelope.kind === "event") {
          const fields = this.host.studyFields(input, ["kind", "attemptId", "idempotencyKey", "event"]), id = this.experimentId(fields.attemptId), key = fields.idempotencyKey;
          if (typeof key !== "string" || !key.trim() || key.length > 64 || Buffer.byteLength(key, "utf8") > 64 || Buffer.from(key, "utf8").toString("utf8") !== key) throw new PreEffectToolRefusal("event idempotencyKey needs at most 64 UTF-8 bytes");
          const attempt = this.experimentAttempt(id), record = this.experimentProtocol(attempt.attempt.protocolHash), event = parseExperimentEvent(fields.event, record.protocol);
          const before = this.experimentContext(by, attempt.attempt.taskId, record.protocol, record.recordedForTaskId), lastSeq = this.d.board.experimentLastSeq(id);
          await this.experimentScreen(canonicalJson([key, event]), before.task); requestCheck();
          this.experimentFresh(before, by, record.protocol, record.recordedForTaskId);
          const observations: ExperimentHostEvidence[] = [];
          let outputPrivate = event.kind === "output" && "path" in event.body ? this.host.experimentOutputPrivate(before.task, event.body.path) : false;
          if (event.kind === "end" && event.body.run && this.d.experimentCheck) {
            let receipt: unknown;
            try { receipt = await this.d.experimentCheck(event.body.run); } catch { /* unavailable is unknown */ }
            requestCheck(); this.experimentFresh(before, by, record.protocol, record.recordedForTaskId);
            const observation = checkRunObservation(receipt, event.body.run, before.task.id, record.protocol);
            if (observation) observations.push(observation);
          } else if (event.kind === "output" && "path" in event.body) {
            try {
              const measured = await hashDeliverables([event.body], this.host.deliverablePorts(before.task));
              const output = measured[0];
              if (output) { observations.push(deliverableObservation(output)); outputPrivate ||= output.private === true; }
            } catch { /* #509 refusal, missing or unreadable means unknown; never use a declared fallback hash */ }
            requestCheck(); this.experimentFresh(before, by, record.protocol, record.recordedForTaskId);
          }
          const current = this.experimentFresh(before, by, record.protocol, record.recordedForTaskId); requestCheck();
          if (event.kind === "output" && "path" in event.body) outputPrivate ||= this.host.experimentOutputPrivate(current.task, event.body.path);
          const saved = this.d.board.appendExperimentEvent(id, key, event, observations, by, this.host.studyTime(), current.private || record.private || attempt.private || outputPrivate, lastSeq, current.fence);
          return { kind: "event", protocolHash: record.hash, attemptId: id, seq: saved.event.seq };
        }
        throw new PreEffectToolRefusal("unsupported experiment record kind");
      } catch (error) {
        if (error instanceof PreEffectToolRefusal) throw error;
        throw new PreEffectToolRefusal(error instanceof Error ? error.message : "experiment record was not saved");
      }
    });
  }
  runnerKeyStatus(stored: NonNullable<ReturnType<Board["runnerReceipt"]>>): "active" | "revoked" | "replaced" | "unavailable" {
    try {
      const runners = parseResearchRunners(this.d.researchRunners?.() ?? {});
      if (!Object.hasOwn(runners, stored.receipt.runner)) return "unavailable";
      const current = runners[stored.receipt.runner]!;
      if (current.publicKey !== stored.publicKey) return "replaced";
      if (current.revoked) return "revoked";
      return current.projects.includes(stored.receipt.projectId) ? "active" : "unavailable";
    } catch { return "unavailable"; }
  }
  experimentPrivate(record: ExperimentProtocolRecord, attempt: ExperimentAttemptRecord): boolean {
    try {
      const campaign = this.d.board.researchCampaign(record.protocol.campaignId, record.protocol.campaignRevision), task = this.d.board.get(attempt.attempt.taskId);
      return record.private || attempt.private || !campaign || this.host.studyReplayPrivacy(campaign, this.host.studyParent(campaign.parentTaskId)) || !task || this.host.isPii(task)
        || record.protocol.inputs.some(input => { const source = this.host.studySource(input.sourceId); return !source || source.private; });
    } catch { return true; }
  }
  async experimentShow(by: PeerId, input: unknown): Promise<ExperimentView> {
    return this.experimentRead(by, input);
  }
  experimentRead(by: PeerId, input: unknown): ExperimentView {
    this.host.requireLocalTaskPeer(by);
    const fields = this.host.studyFields(input, ["attemptId", "campaignId", "after", "eventAfter", "limit", "planHash", "baselineAttemptId", "variantAttemptId"]);
    const cursor = (value: unknown, name: string) => value === undefined ? 0 : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : (() => { throw new PreEffectToolRefusal(`${name} must be a nonnegative integer`); })();
    const after = cursor(fields.after, "after"), eventAfter = cursor(fields.eventAfter, "eventAfter"), limit = fields.limit === undefined ? 50 : this.host.studyNumber(fields.limit, "limit");
    if (limit > 50) throw new PreEffectToolRefusal("experiment readback is limited to 50 rows");
    if (fields.planHash !== undefined || fields.baselineAttemptId !== undefined || fields.variantAttemptId !== undefined) {
      if (fields.attemptId !== undefined || fields.campaignId !== undefined || fields.after !== undefined
        || typeof fields.planHash !== "string" || fields.planHash.length !== 64 || !/^[a-f0-9]{64}$/.test(fields.planHash))
        throw new PreEffectToolRefusal("comparison readback needs one plan hash and two attempt ids");
      const plan = this.d.board.experimentComparisonPlan(fields.planHash);
      if (!plan || plan.project !== this.d.project) throw new PreEffectToolRefusal("comparison plan is unavailable in this project");
      const baseline = this.experimentAttempt(this.experimentId(fields.baselineAttemptId)), variant = this.experimentAttempt(this.experimentId(fields.variantAttemptId));
      const first = this.experimentProtocol(baseline.attempt.protocolHash), second = this.experimentProtocol(variant.attempt.protocolHash);
      if (first.protocol.campaignId !== plan.plan.campaignId || second.protocol.campaignId !== plan.plan.campaignId)
        throw new PreEffectToolRefusal("comparison attempts must belong to the plan's campaign");
      const left = this.experimentRead(by, { attemptId: baseline.attemptId, eventAfter, limit });
      const right = this.experimentRead(by, { attemptId: variant.attemptId, eventAfter, limit });
      let planPrivate = true;
      try {
        const campaign = this.host.studyRecord(plan.plan.campaignId);
        planPrivate = plan.private || this.host.studyReplayPrivacy(campaign, this.host.studyParent(campaign.parentTaskId))
          || plan.plan.fixed.inputs.some(input => { const source = this.host.studySource(input.sourceId); return !source || source.private; });
      } catch { /* an unavailable privacy classification withholds the comparison */ }
      const privateRecord = planPrivate || left.attempts.some(row => row.private) || right.attempts.some(row => row.private);
      return { attempts: [...left.attempts, ...right.attempts], counts: left.counts,
        comparison: { planHash: plan.hash, baselineAttemptId: baseline.attemptId, variantAttemptId: variant.attemptId,
          approved: this.experimentApproved(first) && this.experimentApproved(second), private: privateRecord,
          projection: privateRecord ? "[pii]" : comparisonProjection(plan.plan, first.protocol, second.protocol) } };
    }
    let campaignId: string, attempts: ExperimentAttemptRecord[], nextCursor: number | undefined;
    if (fields.attemptId !== undefined) {
      if (fields.campaignId !== undefined || fields.after !== undefined) throw new PreEffectToolRefusal("choose one attempt or campaign page");
      const attempt = this.experimentAttempt(this.experimentId(fields.attemptId));
      campaignId = this.experimentProtocol(attempt.attempt.protocolHash).protocol.campaignId; attempts = [attempt];
    } else {
      campaignId = this.host.studyId(fields.campaignId); this.host.studyRecord(campaignId);
      const page = this.d.board.experimentAttempts(this.d.project, campaignId, after, limit); attempts = page.rows;
      if (!page.done) nextCursor = page.afterRow;
    }
    const summary = this.d.board.experimentSummary(this.d.project, campaignId), views: ExperimentAttemptView[] = [];
    for (const attempt of attempts) {
      const record = this.experimentProtocol(attempt.attempt.protocolHash), page = this.d.board.experimentEvents(attempt.attemptId, eventAfter, limit);
      const runnerReceipts = this.d.board.runnerReceipts(attempt.attemptId);
      const privateRecord = this.experimentPrivate(record, attempt) || page.rows.some(row => row.private)
        || runnerReceipts.some(row => row.private || !this.host.nameable(canonicalJson(row.receipt)) || looksSecret(canonicalJson(row.receipt)));
      const status = this.d.board.experimentAttemptStatus(attempt.attemptId);
      const observations = page.rows.flatMap(row => row.observations), events = page.rows.map(row => row.event);
      const evidence = { ...projectExperimentWithObservations(record.protocol, events, observations),
        ...(runnerReceipts.length ? { runnerAttested: runnerReceipts.map(row => ({ ...projectRunnerReceipt(record.protocol, row.receipt), key: { hash: row.keyHash, status: this.runnerKeyStatus(row) } })) } : {}) };
      views.push({ id: attempt.attemptId, protocolHash: record.hash, taskId: attempt.attempt.taskId, phase: attempt.attempt.phase, status, private: privateRecord,
        campaignRevision: record.protocol.campaignRevision, approval: this.experimentApproved(record) ? "approved" : "unapproved",
        postHoc: this.d.board.experimentProtocolContext(record.hash).state,
        ...(attempt.attempt.retryOf ? { retryOf: attempt.attempt.retryOf } : {}), ...(attempt.attempt.reproducesAttemptId ? { reproducesAttemptId: attempt.attempt.reproducesAttemptId } : {}), independentlyReproduced: false,
        protocol: { value: privateRecord ? "[pii]" : record.protocol, provenance: "declared" },
        events: page.rows.map(row => privateRecord ? { seq: row.event.seq, kind: row.event.kind, at: row.event.at, provenance: row.event.provenance, body: "[pii]" } : row.event),
        evidence: privateRecord ? { declared: "[pii]", measured: evidence.measured.map(row => ({ eventSeq: row.eventSeq, source: row.source, provenance: "host-observed", values: "[pii]" })), ...(runnerReceipts.length ? { runnerAttested: runnerReceipts.map(() => ({ provenance: "runner-attested", values: "[pii]" })) } : {}) } : evidence,
        eventsComplete: page.done, ...(!page.done ? { nextEventCursor: page.afterSeq } : {}) });
    }
    return { attempts: views, counts: { all: summary.total, statuses: summary.statuses }, ...(nextCursor === undefined ? {} : { nextCursor }) };
  }
  /** Pure read screen: never resolve an address or a path to decide whether to publish it. */
  lineageMetadata(text: string): boolean {
    try {
      if (!this.host.nameable(text) || looksSecret(text)) return false;
      const policy = [...this.d.piiPaths ?? [], ...this.d.deny ?? []];
      if (!policy.length) return true;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return false; } // direct stored paths have no alias proof
      const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
      // ponytail: a path-shaped opaque field has no cached alias proof. Withhold it until owner-maintained
      // public metadata can prove it without filesystem discovery on this read path.
      return strings(parsed).every(value => !/[\\/]|\.[a-zA-Z]/.test(value) && !matchesPolicyLexically(this.d.cwd, value, policy));
    } catch { return false; }
  }
  lineageVisible(by: PeerId, task: Task): boolean {
    try {
      if (this.d.privateTurn?.(by) || this.d.reviewObserverInput?.(by) || this.host.reviewTaskPrivate(task)) return false;
      if (this.d.piiPaths?.length && ((task.refs.paths?.length ?? 0) || (task.plan?.paths?.length ?? 0) || (task.plan?.sections?.length ?? 0))) return false;
      if (this.host.repositories.cachedScope(task.refs)?.key !== this.host.repositories.project.key) return false;
      return by === USER || this.d.bus.isRostered(by) && this.host.taskShowAllowed(by, task, this.d.roles, this.host.isConfiguredPlanner(by));
    } catch { return false; }
  }
  lineagePorts(by: PeerId): ExecutionLineageOwnerPorts | undefined {
    const binding = this.d.executionLineage;
    if (!binding) return undefined;
    // Agent-wide roles do not grant diagnostic authority over a hidden or staged source.
    const diagnostics = by === USER;
    // ponytail: raw50 event pages cannot prove current field privacy after policy narrowing.
    // Refuse by policy alone until a privacy-aware page source supplies a complete public projection.
    let eventProjectionSupported = false;
    try { eventProjectionSupported = !this.d.piiPaths?.length && !this.d.deny?.length && !this.d.routing().signals.pii_patterns.length; } catch { /* unknown current policy cannot admit event projection */ }
    return { project: this.d.project, projectKey: binding.projectKey, cursorKey: binding.cursorKey,
      scope: createHash("sha256").update(by).digest("hex"), diagnostics, eventProjectionSupported,
      task: id => this.d.board.get(id), visible: task => this.lineageVisible(by, task), metadata: text => this.lineageMetadata(text),
      links: task => this.d.board.executionReferences(binding.projectKey, task.id, task.created),
      delivery: binding.readDelivery,
      attempt: id => this.d.board.experimentAttempt(id), events: (id, after, limit) => this.d.board.experimentEvents(id, after, limit),
      receipts: id => this.d.board.runnerReceipts(id), attemptStatus: id => this.d.board.experimentAttemptStatus(id) };
  }
  /** Read one explicit owner neighborhood; unauthorized, private and missing roots are indistinguishable. */
  executionLineage(by: PeerId, input: unknown): LineageResult {
    if (!executionLinkActor(by) || by === HUB || by === "admin") return { state: "unavailable" };
    try {
      const check = this.host.requestCheck(by);
      if (this.d.privateTurn?.(by) || this.d.reviewObserverInput?.(by)) return { state: "unavailable" };
      const ports = this.lineagePorts(by);
      if (!ports) return { state: "unavailable" };
      let query;
      try { query = parseOwnerLineageQuery(input); }
      catch { return ports.diagnostics ? { state: "unavailable", reason: "invalid" } : { state: "unavailable" }; }
      const snapshot = executionOwnerSnapshot(ports, query);
      check();
      if (this.d.privateTurn?.(by) || this.d.reviewObserverInput?.(by)) return { state: "unavailable" };
      if (snapshot.task) {
        const current = this.d.board.get(snapshot.task.id);
        if (!current || current.created !== snapshot.task.created || current.history.length !== snapshot.task.history.length || !this.lineageVisible(by, current)) return { state: "unavailable" };
      }
      return readExecutionLineage(snapshot.source, snapshot.query);
    } catch { return { state: "unavailable" }; }
  }
  /** A declaration carries no resolver, runner attestation, review approval or model-execution authority. */
  async linkExecutionReference(by: PeerId, input: unknown, observed?: (taskId: number) => string | undefined): Promise<{ id: string; taskId: number; reference: ExecutionReferenceV1; strength: "declared" | "host-observed"; turn?: string; already: boolean }> {
    if (!executionLinkActor(by) || by === HUB || by === "admin") throw new PreEffectToolRefusal("execution links require a current local task actor; ask the person or the task owner to record the declaration");
    const check = this.host.requestCheck(by, () => this.host.studyHold() ? "execution links are held; inspect ahub status and retry after recovery or shutdown" : undefined);
    let proposed: ExecutionLinkInput;
    try { proposed = parseExecutionLinkInput(input); } catch { throw new PreEffectToolRefusal("execution link fields are invalid; refresh the task identity and use a bounded execution reference"); }
    return this.host.studyWrite(async () => {
      const context = () => {
        check();
        const ports = this.lineagePorts(by);
        if (!ports) throw new PreEffectToolRefusal("execution reference storage is unavailable; inspect ahub status before retrying");
        let task: Task;
        try { task = this.host.studyParent(proposed.taskId); } catch { throw new PreEffectToolRefusal("execution link task is unavailable in this project; refresh ahub task show before retrying"); }
        const role = by === task.owner ? ownerRoleOfClass(task.class) : by === task.reviewer ? "reviewer" : undefined;
        if (by !== USER && (!role || !this.d.roles?.[by]?.includes(role) || !this.d.bus.isRostered(by))) throw new PreEffectToolRefusal("execution links require the task's current owner or reviewer role; ask that peer or the person to record the declaration");
        if (!this.lineageVisible(by, task)) throw new PreEffectToolRefusal("execution links require a public task outside private or review input; refresh the current task policy before retrying");
        if (task.created !== proposed.taskCreated || task.history.length !== proposed.flowRevision) throw new PreEffectToolRefusal("execution link task identity or revision changed; refresh ahub task show before retrying");
        const from = proposed.from ?? taskExecutionReference(ports.projectKey, task.id, task.created);
        const scope = { id: task.id, created: task.created };
        const origin = executionOwnerSnapshot(ports, { root: from, task: scope });
        if (origin.source.health !== "ready" || !origin.source.nodes.some(node => executionReferenceKey(node.ref) === executionReferenceKey(from))) throw new PreEffectToolRefusal("execution link origin is not recorded in this task; select an existing public task-scoped reference");
        if (proposed.reference.tool === "ahub") {
          const target = executionOwnerSnapshot(ports, { root: proposed.reference, task: scope });
          if (target.source.health !== "ready" || !target.source.nodes.some(node => executionReferenceKey(node.ref) === executionReferenceKey(proposed.reference))) throw new PreEffectToolRefusal("local execution target is not recorded in this task; select a verified task-scoped reference");
        }
        const metadata = JSON.stringify([from, proposed.reference]);
        if (!this.host.publicMetadataText(metadata)) throw new PreEffectToolRefusal("execution reference metadata is private or sensitive; use public metadata before retrying");
        return { ports, task, from, metadata, key: JSON.stringify([task.created, task.history.length, task.owner, task.reviewer, task.state, origin.source.revision]) };
      };
      const before = context();
      if (this.host.screenOn()) {
        const result = await this.host.screenCall(before.metadata);
        if (result.label !== "clear") throw new PreEffectToolRefusal("execution reference privacy screening did not clear the metadata; retry with public metadata when screening is available");
      }
      check();
      const current = context();
      if (current.key !== before.key) throw new PreEffectToolRefusal("execution link authority or source changed during admission; refresh the task and source references before retrying");
      const turn = observed?.(proposed.taskId);
      const saved = this.d.board.recordExecutionReference(current.ports.projectKey, { ...proposed, from: current.from }, { by, at: this.d.now?.() ?? Date.now(), ...(turn ? { turn } : {}) });
      return { id: saved.record.id, taskId: saved.record.taskId, reference: saved.record.reference, strength: saved.record.strength, ...(saved.record.turn ? { turn: saved.record.turn } : {}), already: saved.already };
    });
  }
}
