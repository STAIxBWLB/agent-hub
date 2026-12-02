// #1830 S4a: the study and synthesis methods of `Tasks`, moved whole. `Tasks` builds one `StudyDomain` with its deps and an explicit host (the callbacks the moved bodies reach), keeps a one-line
// delegating method for each member it or the other domain still uses, and stays the only board writer: every board write here runs inside a `Tasks` callback or a host
// method. No module-level state: the counters and flags live on the instance. Never imported by adapters, tools or the CLI.
import { instructedExecution } from "./instructed-exact.ts";
import { checkSynthesis, inventoryBinding, parseSynthesisManifest, type SynthesisManifestV1, type SynthesisCurrent, type SynthesisCurrentClaim, type SynthesisArtifactSnapshot, type SynthesisReadiness } from "./synthesis-readiness.ts";
import { type EvidenceLinkV1 } from "./research-evidence.ts";
import { type EvidenceSourceRead } from "./source-read.ts";
import { createHash, randomBytes } from "node:crypto";
import { types } from "node:util";
import { parseResearchHandoff, studyProjection, campaignHash, parseResearchCampaign, type ResearchCampaignContract } from "./research-campaign.ts";
import type { ResearchCampaignRecord, PreparedResearchUnit } from "./board.ts";
import { unitId } from "./security-audit.ts";
import { profileClass } from "./profiles.ts";
import { latestDeliverables } from "./deliverables.ts";
import { readGuardedDeliverable, guardedDeliverableCurrent, type GuardedDeliverableRead, type DeliverablePorts } from "./deliverable-files.ts";
import { resolve } from "node:path";
import { looksSecret } from "@staix/agent-mem";
import { taskClaimIdentity, type Board, type Task, type TaskPlan, type TaskRefs, type PlannerBinding } from "./board.ts";
import { USER, type PeerId, type PeerState } from "./envelope.ts";
import type { ScreenItem } from "./inference.ts";
import { detectSignals, type Assignment } from "./routing.ts";
import { TaskRepositories } from "./task-repository.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TasksDeps, ResearchCampaignReceipt } from "./tasks.ts";

interface StudyReferences { parent: Task; adopted: Map<string, Task>; reused: Map<string, Task>; private: boolean; key: string }

/** What the moved methods call back into `Tasks` for: each member is the `Tasks` member of that name, unchanged. */
export interface StudyHost {
  taskShowAllowed(actor: string, task: Pick<Task, "state" | "owner" | "reviewer">, roles: unknown, planner: boolean): boolean;
  cleanRefs(input: unknown): TaskRefs;
  readonly coordinationModes: Map<number, boolean>;
  deliverablePorts(task: Task, policy?: { failClosedOnDiscoveryLimit?: boolean }): DeliverablePorts;
  experimentOutputPrivate(task: Task, path: string): boolean;
  readonly incomingBacklog: Set<number>;
  isConfiguredPlanner(peer: PeerId): boolean;
  readonly isPii: (task: Pick<Task, "signals">) => boolean;
  readonly nameable: (text: string) => boolean;
  need(id: unknown, open?: boolean, preEffect?: boolean, allowBacklog?: boolean): Task;
  places(task: Task): { repositoryKey: string; paths: string[]; symbols: string[] };
  plannerWriteAuthority(by: PeerId, task?: Pick<Task, "planner">): void;
  proposalPlanner(task: Task): PlannerBinding;
  readonly publicMetadataText: (text: string) => boolean;
  readonly publicTitle: (task: Task) => string;
  releaseNotice(line: string, run?: () => unknown): void;
  readonly repositories: TaskRepositories;
  requestCheck(by: PeerId, fence?: () => string | undefined): () => void;
  requireLocalTaskPeer(peer: unknown): void;
  sendTask(task: Task, a: Assignment, context?: string, overlap?: string, contextWithheld?: boolean, currentAuthority?: () => void): Promise<void>;
  signalsFor(task: Pick<Task, "title" | "detail" | "refs"> & { plan?: TaskPlan }, routing?: ReturnType<TasksDeps["routing"]>): ReturnType<typeof detectSignals>;
  states(): Record<PeerId, PeerState>;
  warmRepository(task: Pick<Task, "refs" | "plan">): void;
  withholds(item: ScreenItem, text: unknown, task?: Task): Promise<boolean>;
}

export class StudyDomain {
  constructor(private readonly d: TasksDeps, private readonly host: StudyHost) {}

  private studiesRunning = 0;

  private studyStopped = false;

  private readonly studyDrainWaiters = new Set<() => void>();

  studiesPending = (): number => this.studiesRunning;

  async stopStudies(): Promise<void> {
    this.studyStopped = true;
    if (this.studiesRunning) await new Promise<void>(resolve => this.studyDrainWaiters.add(resolve));
  }

  studyHold(): string | undefined {
    try {
      if (this.studyStopped || this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError)
        return "study writes are held by recovery, shutdown or storage failure";
    } catch { return "study write admission is unavailable"; }
    return undefined;
  }

  async studyWrite<T>(write: () => Promise<T>): Promise<T> {
    this.studiesRunning++;
    try { return await write(); } finally {
      if (--this.studiesRunning === 0) { for (const resolve of this.studyDrainWaiters) resolve(); this.studyDrainWaiters.clear(); }
    }
  }

  studyFields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
    if (!input || typeof input !== "object" || Array.isArray(input) || types.isProxy(input)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) || Object.getOwnPropertySymbols(input).length)
      throw new PreEffectToolRefusal("study request must be a plain data object");
    const fields = Object.getOwnPropertyDescriptors(input);
    if (Object.entries(fields).some(([key, descriptor]) => !allowed.includes(key) || !Object.hasOwn(descriptor, "value")))
      throw new PreEffectToolRefusal("study request has unknown fields or accessors");
    return Object.fromEntries(Object.entries(fields).map(([key, descriptor]) => [key, descriptor.value]));
  }

  studyId(value: unknown): string {
    if (typeof value !== "string" || !/^rc-[a-f0-9]{12}$/.test(value)) throw new PreEffectToolRefusal("study id is invalid");
    return value;
  }

  studyNumber(value: unknown, field: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new PreEffectToolRefusal(`${field} must be a positive integer`);
    return value;
  }

  private studyContract(value: unknown): ResearchCampaignContract {
    try { return parseResearchCampaign(value); }
    catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid study contract"); }
  }

  studyTime(): number {
    const now = this.d.studyNow?.() ?? Date.now();
    if (!Number.isFinite(now)) throw new PreEffectToolRefusal("study clock is unavailable");
    return now;
  }

  studyRecord(id: string, revision?: number): ResearchCampaignRecord {
    let record: ResearchCampaignRecord | undefined;
    try { record = this.d.board.researchCampaign(id, revision); }
    catch { throw new PreEffectToolRefusal("study record is unavailable or invalid"); }
    if (!record || record.project !== this.d.project) throw new PreEffectToolRefusal("study is unavailable in this project");
    return record;
  }

  studyParent(id: number): Task {
    const parent = this.host.need(id, false, true, true);
    if (this.host.places(parent).repositoryKey !== this.host.repositories.scope({}).key) throw new PreEffectToolRefusal("study parent is outside this project");
    return parent;
  }

  /** Write receipts expose no contract text; only person-only approval returns the unit mapping. */
  private studyReceipt(record: ResearchCampaignRecord, includeMapping = false): ResearchCampaignReceipt {
    const units = this.d.board.researchCampaignBindings(record.id, record.revision);
    return { id: record.id, parentTaskId: record.parentTaskId, revision: record.revision, status: record.status,
      unitCount: units.length, units: includeMapping ? units : [] };
  }

  studySource(id: string): { id: string; sha256: string; private: boolean } | undefined {
    try {
      const source = this.d.studySource?.(id);
      return source && source.id === id && /^[a-f0-9]{64}$/.test(source.sha256) && typeof source.private === "boolean"
        ? { id: source.id, sha256: source.sha256, private: source.private } : undefined;
    } catch { return undefined; }
  }

  private studyLatest(id: string, revision: number): ResearchCampaignRecord {
    const record = this.studyRecord(id);
    if (record.revision !== revision || record.status === "closed") throw new PreEffectToolRefusal("study revision is stale or closed");
    return record;
  }

  private studyFamily(parent: Task): Set<number> {
    if (!parent.history.some(entry => entry.event === "draft approved")) throw new PreEffectToolRefusal("adoption requires an approved intake family");
    const family = new Set<number>(), pending = [...(parent.deps ?? [])];
    // ponytail: 512 dependency nodes bound intake provenance walks; a larger family needs indexed family identities.
    while (pending.length) {
      const id = pending.pop()!;
      if (family.has(id)) continue;
      if (family.size >= 512) throw new PreEffectToolRefusal("study intake family exceeds its bounded scope");
      const task = this.d.board.get(id);
      if (!task) throw new PreEffectToolRefusal("study intake family is incomplete");
      family.add(id); pending.push(...(task.deps ?? []));
    }
    family.delete(parent.id);
    return family;
  }

  private studyReferences(parentId: number, contract: ResearchCampaignContract, campaignId?: string): StudyReferences {
    const parent = this.studyParent(parentId);
    const profile = parent.profile ?? "dev", storedProfile = profile === (this.d.profile ?? "dev") ? this.d.profileData ?? profile : profile;
    try {
      if (profileClass(parent.profileClass ?? parent.class, storedProfile) !== parent.class) throw new Error("changed class");
    } catch { throw new PreEffectToolRefusal("study parent profile class is unavailable or changed"); }
    const sources = contract.sourceIds.map(id => {
      const source = this.studySource(id);
      if (!source)
        throw new PreEffectToolRefusal("study source is unavailable in this project");
      return source;
    });
    if (contract.budget) {
      const budget = this.d.executionBudget?.status(contract.budget.id);
      if (!budget || Array.isArray(budget)) throw new PreEffectToolRefusal("study budget is unavailable");
    }
    const adopted = new Map<string, Task>();
    const family = contract.units.some(unit => unit.adoptTaskId !== undefined) ? this.studyFamily(parent) : new Set<number>();
    for (const unit of contract.units) if (unit.adoptTaskId !== undefined) {
      const task = this.studyParent(unit.adoptTaskId);
      if (!family.has(task.id) || task.draft || !task.history.some(entry => entry.event === "draft approved"))
        throw new PreEffectToolRefusal("study unit must adopt an approved intake child");
      const binding = this.d.board.researchTaskBinding(task.id);
      if (binding && (binding.campaignId !== campaignId || binding.unitId !== unit.id)) throw new PreEffectToolRefusal("intake child is already bound to another study unit");
      adopted.set(unit.id, task);
    }
    const reused = new Map<string, Task>();
    if (campaignId) for (const unit of contract.units) {
      const previous = this.d.board.researchLatestUnitBinding(campaignId, unit.id);
      if (previous) reused.set(unit.id, this.studyParent(previous.taskId));
    }
    const priv = this.host.isPii(parent) || sources.some(source => source.private) || [...adopted.values(), ...reused.values()].some(task => this.host.isPii(task))
      || !this.host.nameable(JSON.stringify(contract));
    const flows = (rows: Map<string, Task>) => [...rows].map(([unit, task]) => [unit, task.id, task.history.length]);
    return { parent, adopted, reused, private: priv, key: JSON.stringify([parent.history.length, sources, flows(adopted), flows(reused), priv]) };
  }

  /** Always re-read persisted approval and limits at the dispatch write, including after a metadata await. */
  studyDispatchReason(task: Task, owner?: PeerId): string | undefined {
    try {
      const bound = this.d.board.researchDispatchBinding(task.id);
      if (!bound) return undefined;
      const { campaign, binding } = bound;
      if (campaign.project !== this.d.project || campaign.status !== "approved" || !binding) return "study revision is not approved or its unit was removed";
      const stop = campaign.contract.stopPolicy;
      if (Date.parse(stop.deadline) <= this.studyTime()) return "study deadline has expired";
      const units = this.d.board.researchCampaignBindings(campaign.id, campaign.revision);
      if (units.length > stop.maxUnits || binding.round > stop.maxFollowUpRounds) return "study stop limit exceeded";
      const budget = campaign.contract.budget;
      if (budget?.hardCap.length) {
        const ledger = this.d.executionBudget, current = ledger?.status(budget.id);
        if (!ledger || !current || Array.isArray(current) || !campaign.eligibleOwners?.length ||
          budget.hardCap.some(resource => resource === "tokens" || current.limits[resource] === undefined || resource === "model_calls" && current.limits.tokens !== undefined)) return "study hard-cap budget is unavailable";
        if (budget.hardCap.some(resource => !current.units[resource] || current.units[resource]!.remaining <= 0 || current.units[resource]!.reason === "unknown_usage")) return "study hard-cap budget is exhausted or usage is unknown";
        if (owner && (!campaign.eligibleOwners.includes(owner) || !ledger.covers(budget.id, task.id, owner, budget.hardCap)))
          return "study owner is not covered by its named hard-cap budget";
      }
      return undefined;
    } catch { return "study dispatch evidence is unavailable"; }
  }

  studyDispatchCheck(task: Task, owner?: PeerId): void {
    const reason = this.studyDispatchReason(task, owner);
    if (reason) throw new PreEffectToolRefusal(reason);
  }

  studyExcludedOwners(task: Task): PeerId[] {
    return Object.keys(this.host.states()).filter(peer => this.studyDispatchReason(task, peer) !== undefined);
  }

  private studyEligibleOwners(contract: ResearchCampaignContract): string[] | undefined {
    if (!contract.budget?.hardCap.length) return undefined;
    const ledger = this.d.executionBudget, budget = ledger?.status(contract.budget.id);
    if (!ledger || !budget || Array.isArray(budget) || contract.budget.hardCap.some(resource => resource === "tokens" || budget.limits[resource] === undefined || resource === "model_calls" && budget.limits.tokens !== undefined))
      throw new PreEffectToolRefusal("study hard-cap requires an enabled budget with supported resource limits");
    const eligible = budget.peers.filter(peer => ledger.instrumented(peer)).sort();
    if (!eligible.length) throw new PreEffectToolRefusal("study hard-cap has no instrumented eligible owner");
    return eligible;
  }

  private studyRoundCheck(original: ResearchCampaignRecord, contract: ResearchCampaignContract): void {
    const added = contract.units.filter(unit => unit.round > 0 && !original.contract.units.some(previous => previous.id === unit.id && previous.round === unit.round));
    if (!added.length) return;
    const stored = this.d.board.researchCampaignBindings(original.id, original.revision), handoffs = this.d.board.researchHandoffs(original.id, original.revision);
    for (const unit of added) {
      // The revised contract decides which discovery units precede this round: a discovery added in the same revision has no stored binding, so it has no handoff and refuses.
      const previous = contract.units.filter(value => value.round === unit.round - 1 && value.purpose === "discovery");
      if (!previous.length || previous.some(value => {
        const binding = stored.find(bound => bound.unitId === value.id && bound.round === value.round && bound.purpose === "discovery");
        const handoff = binding && handoffs.find(handoff => handoff.handoff.unitId === value.id);
        return !handoff || !handoff.handoff.insufficientEvidence && value.sourceIds.some(source => !handoff.handoff.evidence.some(item => item.sourceId === source));
      })) throw new PreEffectToolRefusal("follow-up rounds require complete stored discovery handoffs or insufficientEvidence");
    }
  }

  async studyHandoff(by: PeerId, input: unknown): Promise<{ campaignId: string; unitId: string; seq: number }> {
    const requestCheck = this.host.requestCheck(by, () => this.studyHold());
    let handoff: ReturnType<typeof parseResearchHandoff>;
    try { handoff = parseResearchHandoff(input); } catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "invalid study handoff"); }
    return this.studyWrite(async () => {
      const campaign = this.studyRecord(handoff.campaignId, handoff.revision), task = this.studyParent(handoff.taskId);
      if (by !== task.owner || task.state !== "in_progress" || this.d.privateTurn?.(by) && !this.host.isPii(task)) throw new PreEffectToolRefusal("handoff requires the current in-progress unit owner");
      const sources = campaign.contract.sourceIds.map(id => this.studySource(id));
      if (sources.some(source => !source)) throw new PreEffectToolRefusal("study handoff source is unavailable");
      const sourceKey = JSON.stringify(sources);
      const text = JSON.stringify(handoff);
      const withheld = !this.host.nameable(text) || looksSecret(text) || await this.host.withholds("note", text, task);
      requestCheck();
      const current = this.studyParent(task.id);
      if (current.history.length !== task.history.length || current.owner !== by || current.state !== "in_progress") throw new PreEffectToolRefusal("study handoff task changed during screening");
      if (JSON.stringify(campaign.contract.sourceIds.map(id => this.studySource(id))) !== sourceKey) throw new PreEffectToolRefusal("study handoff sources changed during screening");
      if ((withheld || this.studyReplayPrivacy(campaign, this.studyParent(campaign.parentTaskId))) && !this.host.isPii(current)) throw new PreEffectToolRefusal("study handoff privacy requires private task authority");
      requestCheck();
      try {
        const saved = this.d.board.recordResearchHandoff(handoff, this.d.project, by, this.studyTime(), current.history.length);
        return { campaignId: saved.handoff.campaignId, unitId: saved.handoff.unitId, seq: saved.seq };
      } catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "study handoff was not saved"); }
    });
  }

  /**
   * #601: one page of receipts, one per campaign of this project, newest revision, never its question, scope, sources or unit text. At most 50 rows per call (the spec's readback bound), in id
   * order, strictly after the optional cursor `after`; `next` names the last id of a page that has more behind it. The bound is in the Board query, not in a slice after loading everything.
   */
  studyList(by: PeerId, input: unknown): { campaigns: ResearchCampaignReceipt[]; next?: string } {
    this.host.requireLocalTaskPeer(by);
    const fields = this.studyFields(input, ["after"]);
    const after = fields.after === undefined ? undefined : this.studyId(fields.after);
    const page = this.d.board.researchCampaignPage(this.d.project, after, 50);
    return { campaigns: page.ids.map(id => this.studyReceipt(this.studyRecord(id))), ...(page.next ? { next: page.next } : {}) };
  }

  studyShow(by: PeerId, input: unknown): ReturnType<typeof studyProjection> {
    this.host.requireLocalTaskPeer(by);
    const fields = this.studyFields(input, ["id"]), campaign = this.studyRecord(this.studyId(fields.id));
    const bindings = this.d.board.researchCampaignBindings(campaign.id, campaign.revision);
    const tasks = bindings.map(unit => this.d.board.get(unit.taskId)).filter((task): task is Task => !!task);
    const ledger = this.d.executionBudget, configured = campaign.contract.budget, budget = configured && ledger?.status(configured.id);
    const instrumentedPeers = tasks.flatMap(task => task.owner && ledger?.instrumented(task.owner) ? [task.owner] : []);
    const projection = studyProjection({ campaign, bindings, tasks, handoffs: this.d.board.researchHandoffs(campaign.id), now: this.studyTime(), instrumentedPeers,
      ...(budget && !Array.isArray(budget) ? { budget: { ...budget, coveredTaskIds: tasks.filter(task => task.owner && ledger?.covers(budget.id, task.id, task.owner, [])).map(task => task.id) } } : {}) });
    projection.reasons = [...new Set([...projection.reasons, ...tasks.flatMap(task => { const reason = this.studyDispatchReason(task, task.owner ?? undefined); return reason ? [reason] : []; })])];
    projection.held = projection.reasons.length > 0;
    if (this.studyReplayPrivacy(campaign, this.studyParent(campaign.parentTaskId))) {
      // IDs, counts, states and resource names only. Source references are private view data too.
      for (const unit of projection.units) { unit.sourceIds = []; unit.duplicateSourceIds = []; unit.handoff.coveredSourceIds = []; }
    }
    return projection;
  }

  studyReplayPrivacy(record: ResearchCampaignRecord, parent: Task): boolean {
    return record.private || this.host.isPii(parent) || record.contract.sourceIds.some(id => {
      const source = this.studySource(id);
      return !source || source.private;
    }) || this.d.board.researchCampaignBindings(record.id, record.revision).some(unit => {
      const task = this.d.board.get(unit.taskId); return !task || this.host.isPii(task);
    });
  }

  async studyDraft(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> {
    const requestCheck = this.host.requestCheck(by, () => this.studyHold()); this.host.plannerWriteAuthority(by);
    const fields = this.studyFields(input, ["parentTaskId", "contract"]), parentId = this.studyNumber(fields.parentTaskId, "parentTaskId");
    const contract = this.studyContract(fields.contract);
    if (contract.units.some(unit => unit.round !== 0)) throw new PreEffectToolRefusal("an initial study contains only round zero");
    return this.studyWrite(async () => {
      this.host.plannerWriteAuthority(by, this.studyParent(parentId));
      const before = this.studyReferences(parentId, contract);
      const withheld = await this.host.withholds("note", JSON.stringify(contract), before.parent);
      requestCheck();
      const current = this.studyReferences(parentId, contract); this.host.plannerWriteAuthority(by, current.parent);
      if (current.key !== before.key) throw new PreEffectToolRefusal("study references changed during draft screening");
      const record: ResearchCampaignRecord = { id: `rc-${randomBytes(6).toString("hex")}`, project: this.d.project, parentTaskId: parentId,
        revision: 1, status: "draft", contract, hash: campaignHash(contract), private: current.private || withheld, createdBy: by, createdAt: this.studyTime() };
      let saved: ResearchCampaignRecord;
      requestCheck(); this.host.plannerWriteAuthority(by, current.parent);
      try { saved = this.d.board.saveResearchCampaignDraft(record, undefined, current.parent.history.length); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "study draft was not saved"); }
      this.host.releaseNotice(`study ${saved.id} revision ${saved.revision} drafted`);
      return this.studyReceipt(saved);
    });
  }

  async studyRevise(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> {
    const requestCheck = this.host.requestCheck(by, () => this.studyHold()); this.host.plannerWriteAuthority(by);
    const fields = this.studyFields(input, ["id", "revision", "contract"]), id = this.studyId(fields.id), revision = this.studyNumber(fields.revision, "revision");
    const contract = this.studyContract(fields.contract);
    return this.studyWrite(async () => {
      const original = this.studyLatest(id, revision);
      this.host.plannerWriteAuthority(by, this.studyParent(original.parentTaskId));
      const before = this.studyReferences(original.parentTaskId, contract, id);
      this.studyRoundCheck(original, contract);
      const withheld = await this.host.withholds("note", JSON.stringify(contract), before.parent);
      requestCheck();
      const latest = this.studyLatest(id, revision), current = this.studyReferences(latest.parentTaskId, contract, id);
      this.host.plannerWriteAuthority(by, current.parent);
      if (latest.hash !== original.hash || current.key !== before.key) throw new PreEffectToolRefusal("study changed during revision screening");
      this.studyRoundCheck(latest, contract);
      const next: ResearchCampaignRecord = { id, project: this.d.project, parentTaskId: latest.parentTaskId, revision: revision + 1, status: "draft",
        contract, hash: campaignHash(contract), private: latest.private || current.private || withheld, createdBy: by, createdAt: this.studyTime() };
      let saved: ResearchCampaignRecord;
      requestCheck(); this.host.plannerWriteAuthority(by, current.parent);
      try { saved = this.d.board.saveResearchCampaignDraft(next, revision, current.parent.history.length); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "study revision was not saved"); }
      this.host.releaseNotice(`study ${id} revision ${saved.revision} drafted`);
      return this.studyReceipt(saved);
    });
  }

  async studyApprove(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> {
    const requestCheck = this.host.requestCheck(by, () => this.studyHold());
    if (by !== USER) throw new PreEffectToolRefusal("study approval requires the person");
    const fields = this.studyFields(input, ["id", "revision"]), id = this.studyId(fields.id), revision = this.studyNumber(fields.revision, "revision");
    return this.studyWrite(async () => {
      const original = this.studyRecord(id, revision), parent = this.studyParent(original.parentTaskId);
      if (original.status === "approved") {
        const privacy = this.studyReplayPrivacy(original, parent); requestCheck();
        const replay = this.d.board.activateCampaign(id, revision, this.d.project, by, this.studyTime(), [], parent.history.length, privacy);
        return this.studyReceipt(replay.campaign, true);
      }
      this.studyLatest(id, revision);
      if (original.status !== "draft" || parent.draft) throw new PreEffectToolRefusal("study approval requires a draft and an approved parent input");
      this.studyEligibleOwners(original.contract);
      const before = this.studyReferences(parent.id, original.contract, id);
      let priv = original.private || before.private || await this.host.withholds("note", JSON.stringify(original.contract), parent);
      const prepared: PreparedResearchUnit[] = [];
      for (const unit of original.contract.units) {
        requestCheck();
        const reused = before.reused.get(unit.id);
        if (reused) { prepared.push({ unitId: unit.id, reuse: { taskId: reused.id, flowRevision: reused.history.length } }); continue; }
        const adopted = before.adopted.get(unit.id);
        if (adopted) { prepared.push({ unitId: unit.id, adopt: { taskId: adopted.id, flowRevision: adopted.history.length } }); continue; }
        const title = `Study unit ${unit.id}`, detail = `Study: ${id} unit ${unit.id}\nQuestion: ${unit.question}\nPerspective: ${unit.perspective}\nRequired output: ${unit.requiredOutput}\nSources: ${unit.sourceIds.join(", ")}`;
        priv ||= await this.host.withholds("task", detail, parent);
        const refs = this.host.cleanRefs(parent.refs), signals = [...new Set([...this.host.signalsFor({ title, detail, refs }), ...parent.signals.filter(signal => ["pii", "pii_path", "urgent"].includes(signal))])];
        prepared.push({ unitId: unit.id, create: { title, detail, class: parent.class, refs, signals,
          ...(parent.profile ? { profile: parent.profile } : {}), ...(parent.profileClass ? { profileClass: parent.profileClass } : {}),
        } });
      }
      requestCheck();
      const latest = this.studyLatest(id, revision), current = this.studyReferences(parent.id, original.contract, id);
      if (latest.hash !== original.hash || current.key !== before.key) throw new PreEffectToolRefusal("study changed during approval screening");
      const now = this.studyTime(), deadline = Date.parse(original.contract.stopPolicy.deadline);
      if (deadline <= now || deadline - now > 90 * 86_400_000) throw new PreEffectToolRefusal("study deadline must be in the next ninety days at approval");
      priv ||= latest.private || current.private;
      const instruction = instructedExecution.getStore();
      if (instruction?.active) {
        instruction.current();
        if (priv || prepared.some(unit => unit.create?.signals?.some(signal => signal === "pii" || signal === "pii_path"))) throw new PreEffectToolRefusal("an instructed study approval cannot create private work; run it in a terminal");
      }
      if (priv && [...current.adopted.values(), ...current.reused.values()].some(task => !this.host.isPii(task)))
        throw new PreEffectToolRefusal("a private study cannot retain a public task without changing its authority");
      for (const unit of prepared) if (unit.create) {
        if (priv && !unit.create.signals?.includes("pii")) unit.create.signals = [...(unit.create.signals ?? []), "pii"];
        const planner = this.host.proposalPlanner({ ...parent, ...unit.create, signals: unit.create.signals ?? [], refs: unit.create.refs ?? {}, draft: undefined, state: "backlog", owner: null, reviewer: null });
        unit.create.planner = planner.planner; unit.create.plannerReason = planner.plannerReason;
        this.host.warmRepository({ refs: unit.create.refs ?? {}, plan: unit.create.plan });
      }
      const mode = this.d.coordination?.();
      let result: ReturnType<Board["activateCampaign"]>;
      requestCheck();
      instruction?.beginStudy?.(); // The synchronous board transaction now owns the screened binding.
      try { result = this.d.board.activateCampaign(id, revision, this.d.project, by, now, prepared, current.parent.history.length, priv, { eligibleOwners: this.studyEligibleOwners(original.contract) }); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "study approval was not saved"); }
      for (const child of result.children) {
        this.host.incomingBacklog.add(child.id);
        if (mode !== undefined) this.host.coordinationModes.set(child.id, mode);
      }
      this.host.releaseNotice(`study ${id} revision ${revision} approved; ${result.bindings.length} units`);
      await this.studyReoffer(result.bindings.map(unit => unit.taskId));
      return this.studyReceipt(result.campaign, true);
    });
  }

  /**
   * A unit held only because a newer draft existed lost its queued offer at delivery. Once a revision is approved, each retained unit task whose offer was dropped, that still has
   * the same owner and has not been accepted, gets a fresh offer through the one offer path (`sendTask`), which re-runs `studyDispatchCheck`. The approval is already saved: a
   * refusal here is a notice, never a failure of the approval.
   */
  private async studyReoffer(taskIds: readonly number[]): Promise<void> {
    for (const taskId of taskIds) {
      let owner: PeerId | undefined;
      try { owner = this.d.board.researchDroppedOffer(taskId); } catch (e) { this.host.releaseNotice(`task #${taskId}: study dropped-offer record is unreadable: ${e instanceof Error ? e.message : String(e)}`); continue; }
      if (owner === undefined) continue;
      const task = this.d.board.get(taskId);
      // The record names an owner that no longer holds the unproposed task: it is stale, not a pending offer.
      if (!task || task.owner !== owner || task.state !== "proposed") { this.d.board.clearResearchDroppedOffer(taskId); continue; }
      try {
        await this.host.sendTask(task, { owner, ...(task.reviewer ? { reviewer: task.reviewer } : {}), trace: [] });
        this.d.board.clearResearchDroppedOffer(taskId);   // after the offer is published: a refusal keeps the record for the next approval
      } catch (e) { this.host.releaseNotice(`task ${this.host.publicTitle(task)}: could not re-offer after the study was approved: ${e instanceof Error ? e.message : String(e)}`); }
    }
  }

  async studyClose(by: PeerId, input: unknown): Promise<ResearchCampaignReceipt> {
    const requestCheck = this.host.requestCheck(by, () => this.studyHold()); this.host.plannerWriteAuthority(by);
    const fields = this.studyFields(input, ["id", "revision", "reason"]), id = this.studyId(fields.id), revision = this.studyNumber(fields.revision, "revision");
    if (typeof fields.reason !== "string" || !fields.reason.trim() || Buffer.byteLength(fields.reason, "utf8") > 512) throw new PreEffectToolRefusal("study close needs a bounded reason");
    const reason = fields.reason;
    return this.studyWrite(async () => {
      const original = this.studyLatest(id, revision), parent = this.studyParent(original.parentTaskId);
      this.host.plannerWriteAuthority(by, parent);
      const withheld = await this.host.withholds("note", reason, parent);
      requestCheck();
      const latest = this.studyLatest(id, revision), currentParent = this.studyParent(latest.parentTaskId);
      this.host.plannerWriteAuthority(by, currentParent);
      if (latest.hash !== original.hash || currentParent.history.length !== parent.history.length) throw new PreEffectToolRefusal("study changed during close screening");
      const priv = this.studyReplayPrivacy(latest, currentParent) || withheld || !this.host.nameable(reason);
      let closed: ResearchCampaignRecord;
      requestCheck(); this.host.plannerWriteAuthority(by, currentParent);
      try { closed = this.d.board.closeCampaign(id, revision, this.d.project, by, this.studyTime(), reason, currentParent.history.length, priv); }
      catch (error) { throw new PreEffectToolRefusal(error instanceof Error ? error.message : "study close was not saved"); }
      this.host.releaseNotice(`study ${id} revision ${revision} closed`);
      return this.studyReceipt(closed);
    });
  }

  private synthesisTask(by: PeerId, id: unknown): Task {
    this.host.requireLocalTaskPeer(by);
    if (this.d.profile !== "research") throw new PreEffectToolRefusal("synthesis evidence is research-only; use a research profile and a visible task");
    const task = this.studyParent(this.studyNumber(id, "taskId"));
    if (task.profile !== "research" || by !== USER && !this.host.taskShowAllowed(by, task, this.d.roles, this.host.isConfiguredPlanner(by)))
      throw new PreEffectToolRefusal("synthesis task unavailable; use a research task visible through hub_task_show");
    return task;
  }

  private synthesisPrivate(task: Task, by: PeerId): boolean {
    try { return !!this.d.privateTurn?.(by) || this.host.isPii(task) || !this.host.publicMetadataText(JSON.stringify(task.plan?.claims ?? [])); }
    catch { return true; }
  }

  private synthesisPolicy(task: Task): string {
    let root: string | undefined;
    try { root = this.host.deliverablePorts(task).cwd; } catch { /* unknown is part of the fence */ }
    return JSON.stringify([this.d.profile, this.d.routing().signals, this.d.piiPaths, this.d.deny, root]);
  }

  private synthesisRows(links: readonly EvidenceLinkV1[]) {
    return links.map(link => ({ link, status: link.status === "withdrawn" ? "withdrawn" as const : "active" as const }));
  }

  private synthesisInventories(task: Task) {
    const claims = task.plan?.claims;
    if (!Array.isArray(claims) || claims.length > 50) throw new PreEffectToolRefusal("synthesis claims unavailable; refresh the task's bounded declared claim list");
    return claims.map((_claim, index) => {
      const identity = taskClaimIdentity(task, index + 1);
      try {
        const inventory = this.d.board.latestEvidenceLinks(this.d.project, task.id, identity.claimId, identity.claimRevision, 128);
        let contradictionHistory: ReturnType<Board["evidenceContradictionHistory"]> = { ids: [], sources: [], members: [], complete: false };
        if (inventory.complete) try { contradictionHistory = this.d.board.evidenceContradictionHistory(this.d.project, task.id, identity.claimId, identity.claimRevision, inventory.links); } catch { /* Unknown immutable history cannot erase a contradiction. */ }
        if (contradictionHistory.complete && contradictionHistory.sources.some(id => { try { return !this.d.evidenceSourceMeta?.(id); } catch { return true; } })) contradictionHistory.complete = false;
        return { ...identity, inventory, contradictionHistory };
      }
      catch { return { ...identity, inventory: { links: [] as EvidenceLinkV1[], complete: false }, contradictionHistory: { ids: [] as string[], sources: [] as string[], members: [] as string[], complete: false } }; }
    });
  }

  private synthesisSources(links: readonly Pick<EvidenceLinkV1, "sourceId">[]): { private: boolean; key: string; bytes: number } {
    const meta: unknown[] = [], seen = new Set<string>(); let bytes = 0;
    for (const link of links) {
      if (seen.has(link.sourceId)) continue; seen.add(link.sourceId);
      const source = (() => { try { return this.d.evidenceSourceMeta?.(link.sourceId) ?? this.studySource(link.sourceId); } catch { return undefined; } })();
      if (source?.private || source && !this.host.publicMetadataText(JSON.stringify(source))) return { private: true, key: "", bytes: 0 };
      meta.push([link.sourceId, source]);
      if (source && "bytes" in source && typeof source.bytes === "number") bytes += source.bytes;
    }
    return { private: false, key: createHash("sha256").update(JSON.stringify(meta)).digest("hex"), bytes };
  }

  /** Explicit authoring metadata only: no claim text, source identity, passage, origin or path. */
  async synthesisEvidence(by: PeerId, input: unknown) {
    const fields = this.studyFields(input, ["taskId"]), check = this.host.requestCheck(by, () => this.studyHold());
    return this.studyWrite(async () => {
      check(); const revision = this.d.board.statusRevision(), task = this.synthesisTask(by, fields.taskId);
      if (this.synthesisPrivate(task, by)) return { taskId: task.id, status: "private" as const };
      const claims = this.synthesisInventories(task), links = claims.flatMap(claim => [...claim.inventory.links, ...claim.contradictionHistory.sources.map(sourceId => ({ sourceId }))]);
      if (this.synthesisSources(links).private) return { taskId: task.id, status: "private" as const };
      const delivered = latestDeliverables(task.history) ?? [];
      const artifacts = delivered.filter(record => !record.private && record.path && !this.host.experimentOutputPrivate(task, record.path))
        .map(({ id, sha256, format }) => ({ id, sha256, format }));
      check();
      if (this.d.board.statusRevision() !== revision) return { taskId: task.id, status: "unavailable" as const, cause: "inventory_changed" };
      return { taskId: task.id, taskCreated: task.created, status: "available" as const, scope: "declared_inventory" as const,
        deliverables: artifacts, claims: claims.map(claim => {
          const binding = inventoryBinding(this.synthesisRows(claim.inventory.links), claim.inventory.complete, claim.contradictionHistory);
          return { claimId: claim.claimId, claimRevision: claim.claimRevision, complete: claim.inventory.complete && claim.contradictionHistory.complete,
            ...(binding ? { inventory: binding } : {}), evidence: this.synthesisRows(claim.inventory.links).map(({ link, status }) => ({ id: link.id, revision: link.revision, status })) };
        }) };
    });
  }

  /** Deterministic, explicit and offline: no caller-supplied current state and no semantic/model judge. */
  async synthesisCheck(by: PeerId, input: unknown): Promise<SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }> {
    return this.synthesisInspect(by, input);
  }

  synthesisInspect(by: PeerId, input: unknown): Promise<SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }>;

  synthesisInspect(by: PeerId, input: unknown, onSnapshot: (manifest: SynthesisManifestV1, current: SynthesisCurrent, report: SynthesisReadiness, valid: () => boolean) => Task): Promise<Task | SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }>;

  async synthesisInspect(by: PeerId, input: unknown, onSnapshot?: (manifest: SynthesisManifestV1, current: SynthesisCurrent, report: SynthesisReadiness, valid: () => boolean) => Task): Promise<Task | SynthesisReadiness | { taskId: number; status: "unavailable" | "stale"; cause: string }> {
    const fields = this.studyFields(input, ["taskId", "manifest"]), manifest = parseSynthesisManifest(fields.manifest);
    if (fields.taskId !== manifest.taskId) throw new PreEffectToolRefusal("synthesis manifest names another task; refresh its task binding and retry");
    const check = this.host.requestCheck(by, () => this.studyHold());
    return this.studyWrite(async () => {
      check(); const boardRevision = this.d.board.statusRevision(), task = this.synthesisTask(by, fields.taskId), taskId = task.id;
      if (this.synthesisPrivate(task, by)) return { taskId, status: "private" };
      const before = this.synthesisInventories(task), allLinks = before.flatMap(claim => claim.inventory.links);
      const privacyLinks = [...allLinks, ...before.flatMap(claim => claim.contradictionHistory.sources.map(sourceId => ({ sourceId })))];
      const sources = this.synthesisSources(privacyLinks);
      if (sources.private) return { taskId, status: "private" };
      const activeLinks = allLinks.filter(link => link.status !== "withdrawn");
      if (this.synthesisSources(activeLinks).bytes > 64 * 1024 * 1024) return { taskId, status: "unavailable", cause: "source_input_limit" };
      const delivered = latestDeliverables(task.history) ?? [], policy = this.synthesisPolicy(task);
      // ponytail: any concurrent board write stales this explicit batch. A task-scoped evidence generation narrows the fence later.
      const base = JSON.stringify([task.created, task.owner, task.reviewer, task.history.length, task.plan?.claims, delivered]);
      const current = () => {
        try { check(); const now = this.synthesisTask(by, taskId); return !this.synthesisPrivate(now, by)
          && this.d.board.statusRevision() === boardRevision && this.synthesisPolicy(now) === policy
          && JSON.stringify([now.created, now.owner, now.reviewer, now.history.length, now.plan?.claims, latestDeliverables(now.history) ?? []]) === base; }
        catch { return false; }
      };
      const changed = () => {
        check(); const now = this.synthesisTask(by, taskId);
        if (this.synthesisPrivate(now, by) || this.synthesisSources(privacyLinks).private) return { taskId, status: "private" as const };
        return { taskId, status: "stale" as const, cause: "context_changed" };
      };
      try { if (by !== USER) this.d.onReviewObserverInput?.(by); } catch { return { taskId, status: "unavailable", cause: "observer_unavailable" }; }
      const sourceKeys = new Map<string, string | undefined>();
      for (const link of activeLinks) if (!sourceKeys.has(link.sourceId)) {
        let key: string | undefined;
        try { const meta = this.d.evidenceSourceMeta?.(link.sourceId); key = meta && Number.isSafeInteger(meta.bytes) && meta.bytes >= 0 ? this.d.evidenceSourceSnapshotKey?.(link) : undefined; } catch { /* unavailable source cannot verify provenance */ }
        sourceKeys.set(link.sourceId, key);
      }
      if (!current()) return changed();
      const reads: { path: string; read: GuardedDeliverableRead }[] = [];
      const artifact = async (reference: { id: string; sha256: string }, limit: number): Promise<SynthesisArtifactSnapshot | "private"> => {
        const record = delivered.find(record => record.id === reference.id);
        if (!record) return { id: reference.id, state: "missing" };
        if (record.private || !record.path || this.host.experimentOutputPrivate(task, record.path)) return "private";
        try {
          const read = await readGuardedDeliverable(record.path, this.host.deliverablePorts(task, { failClosedOnDiscoveryLimit: true }), limit);
          const text = new TextDecoder("utf-8", { fatal: true }).decode(read.data);
          if (!this.host.publicMetadataText(text)) return "private";
          reads.push({ path: record.path, read });
          return { id: record.id, sha256: read.sha256, state: read.sha256 === reference.sha256 && record.sha256 === reference.sha256 ? "unchanged" : "changed", text };
        } catch { return { id: record.id, state: "unknown" }; }
      };
      const doc = await artifact(manifest.deliverable, 256 * 1024); if (doc === "private") return { taskId, status: "private" };
      if (!current()) return changed();
      const bib = await artifact(manifest.bibliography, 4 * 1024 * 1024); if (bib === "private") return { taskId, status: "private" };
      if (!current()) return changed();
      const observed: SynthesisCurrentClaim[] = [];
      for (const claim of before) {
        const resolutions: NonNullable<NonNullable<SynthesisCurrent["claims"]>[number]["resolutions"]>[number][] = [];
        for (const link of claim.inventory.links) {
          if (!current()) return changed();
          const withdrawn = link.status === "withdrawn";
          if (withdrawn) { resolutions.push({ id: link.id, revision: link.revision, status: "withdrawn" }); continue; }
          if (!this.d.evidenceSourceRead || !sourceKeys.get(link.sourceId)) { resolutions.push({ id: link.id, revision: link.revision, status: "unavailable" }); continue; }
          let resolution: EvidenceSourceRead["resolution"];
          try { resolution = (await this.d.evidenceSourceRead(by, link, current, { privacyReadOnly: true })).resolution; }
          catch { resolution = { status: "unavailable", cause: "source_unavailable" }; }
          if (resolution.status === "unavailable" && resolution.cause === "private") return { taskId, status: "private" };
          if (!current()) return changed();
          resolutions.push({ id: link.id, revision: link.revision, status: resolution.status === "resolved" ? "resolved" : resolution.status === "stale" ? "stale" : "unavailable" });
        }
        const entry = task.history.findLast(entry => entry.by === USER && entry.event === "claim verdict" && entry.claim?.slot === claim.slot && entry.claim.list === claim.claimRevision)?.claim;
        const verdict = entry && ["supported", "unsupported", "unclear"].includes(entry.verdict) ? entry.verdict : undefined;
        const synthesis = entry?.synthesis;
        observed.push({ claimId: claim.claimId, claimRevision: claim.claimRevision,
          inventory: { ...claim.inventory, links: this.synthesisRows(claim.inventory.links) },
          contradictionHistory: claim.contradictionHistory,
          resolutions, judgment: { present: !!verdict, ...(verdict ? { verdict } : {}), ...(verdict && synthesis ? synthesis : {}) } });
      }
      const finalCurrent = () => {
        try {
          if (!current() || this.synthesisSources(privacyLinks).key !== sources.key) return false;
          const fencedSources = new Set<string>();
          for (const link of activeLinks) if (!fencedSources.has(link.sourceId)) {
            fencedSources.add(link.sourceId);
            if (sourceKeys.get(link.sourceId) && this.d.evidenceSourceSnapshotKey?.(link) !== sourceKeys.get(link.sourceId)) return false;
          }
          if (reads.some(value => !guardedDeliverableCurrent(value.path, this.host.deliverablePorts(task, { failClosedOnDiscoveryLimit: true }), value.read))) return false;
          return this.synthesisSources(privacyLinks).key === sources.key && current();
        } catch { return false; }
      };
      if (!finalCurrent()) return changed();
      const snapshot: SynthesisCurrent = { taskId, taskCreated: task.created, deliverable: doc, bibliography: bib, claims: observed };
      const report = checkSynthesis(manifest, snapshot);
      return onSnapshot ? onSnapshot(manifest, snapshot, report, finalCurrent) : report;
    });
  }
}
