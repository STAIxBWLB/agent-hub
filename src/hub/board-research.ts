// #1830 S7: the research methods of `Board`, moved whole. `Board` builds one `BoardResearch` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { CLASSES } from "./task-classes.ts";
import { parseEvidenceLink, evidenceLinkCanonical, MAX_EVIDENCE_RECORD_BYTES, type EvidenceLinkV1 } from "./research-evidence.ts";
import { createHash } from "node:crypto";
import { USER, type PeerId } from "./envelope.ts";
import { parseResearchHandoff, type ResearchHandoffV1, type ResearchHandoffRecord } from "./research-campaign.ts";
import { EVIDENCE_HISTORY_WINDOW, RESEARCH_CAMPAIGN_SELECT, checkedResearchCampaign, parse, researchCampaignFromRow, researchFailure, researchId, researchInteger, researchText, taskClaimIdentity } from "./board-types.ts";
import type { ClaimVerdict, PreparedResearchUnit, ResearchCampaignRecord, ResearchCampaignRow, ResearchHandoffRow, ResearchUnitBinding, ResearchUnitRow, Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardResearchHost = Pick<Board, "get" | "propose" | "update"
  | "evidenceLink" | "researchCampaign" | "researchDispatchBinding" | "researchLatestUnitBinding">;

export class BoardResearch {
  constructor(private readonly store: BoardStore, private readonly host: BoardResearchHost) {}

  /** #601: the ids of a project's campaigns, oldest first, for `ahub study show` with no id. A read: no row is written. */
  researchCampaignIds(project: string): string[] {
    if (!researchText(project)) throw researchFailure();
    return (this.store.db.query("SELECT DISTINCT id FROM research_campaigns WHERE project=? ORDER BY id").all(project) as { id: string }[]).map(row => row.id);
  }

  /**
   * One page of a project's campaign ids, in id order: at most `limit` (never more than 50, the spec's readback bound) strictly after the cursor `after`. `next` is the last id of a full page that
   * has more behind it, to pass as the next `after`; absent when this is the last page. The query itself carries the bound, so a project with many drafts costs one page, not all of them.
   */

  researchCampaignPage(project: string, after?: string, limit = 50): { ids: string[]; next?: string } {
    if (!researchText(project) || after !== undefined && !researchId(after) || !Number.isSafeInteger(limit) || limit < 1) throw researchFailure();
    const size = Math.min(limit, 50);
    const rows = this.store.db.query("SELECT DISTINCT id FROM research_campaigns WHERE project=? AND id>? ORDER BY id LIMIT ?").all(project, after ?? "", size + 1) as { id: string }[];
    const ids = rows.slice(0, size).map(row => row.id);
    return rows.length > size ? { ids, next: ids[ids.length - 1]! } : { ids };
  }

  researchCampaign(id: string, revision?: number): ResearchCampaignRecord | undefined {
    if (!researchId(id) || revision !== undefined && !researchInteger(revision)) throw researchFailure();
    const row = (revision === undefined
      ? this.store.db.query(`${RESEARCH_CAMPAIGN_SELECT} WHERE id=? ORDER BY revision DESC LIMIT 1`).get(id)
      : this.store.db.query(`${RESEARCH_CAMPAIGN_SELECT} WHERE id=? AND revision=?`).get(id, revision)) as ResearchCampaignRow | null;
    if (!row) return undefined;
    const campaign = researchCampaignFromRow(row);
    const dispatch = this.store.db.query("SELECT version,CASE WHEN length(CAST(eligible_owners AS BLOB))<=32768 OR eligible_owners IS NULL THEN eligible_owners ELSE '!' END AS eligible_owners FROM research_dispatch WHERE campaign_id=? AND revision=?")
      .get(id, campaign.revision) as { version: number; eligible_owners: string | null } | null;
    if (!dispatch) return campaign;
    if (dispatch.version !== 1 || campaign.approvedBy === undefined) throw researchFailure();
    let owners: string[] | undefined;
    if (dispatch.eligible_owners !== null) {
      try { owners = JSON.parse(dispatch.eligible_owners) as string[]; } catch { throw researchFailure(); }
      if (!Array.isArray(owners) || owners.length < 1 || owners.length > 256 || owners.some(owner => !researchText(owner, 64) || !/^[a-z][a-z0-9_-]{0,63}$/.test(owner)) || new Set(owners).size !== owners.length) throw researchFailure();
    }
    if (!!campaign.contract.budget?.hardCap.length !== !!owners?.length) throw researchFailure();
    return { ...campaign, dispatchVersion: 1, ...(owners ? { eligibleOwners: owners } : {}) };
  }

  private researchBindings(campaign: ResearchCampaignRecord): ResearchUnitBinding[] {
    const rows = this.store.db.query("SELECT campaign_id,revision,unit_id,task_id,round,purpose,adopted FROM research_units WHERE campaign_id=? AND revision=? ORDER BY unit_id LIMIT 33").all(campaign.id, campaign.revision) as ResearchUnitRow[];
    const expected = new Map(campaign.contract.units.map(unit => [unit.id, unit]));
    if (rows.length > 32 || rows.length !== (campaign.approvedBy === undefined ? 0 : expected.size)) throw researchFailure();
    const tasks = new Set<number>();
    return rows.map(row => {
      const unit = expected.get(row.unit_id);
      if (!unit || row.campaign_id !== campaign.id || row.revision !== campaign.revision || !researchInteger(row.task_id) || tasks.has(row.task_id) ||
        row.round !== unit.round || row.purpose !== unit.purpose || ![0, 1].includes(row.adopted) || (row.adopted === 1) !== (unit.adoptTaskId !== undefined) ||
        unit.adoptTaskId !== undefined && unit.adoptTaskId !== row.task_id) throw researchFailure();
      tasks.add(row.task_id);
      return { campaignId: row.campaign_id, revision: row.revision, unitId: row.unit_id, taskId: row.task_id, round: row.round, purpose: unit.purpose, adopted: row.adopted === 1 };
    });
  }

  researchCampaignBindings(id: string, revision: number): ResearchUnitBinding[] {
    const campaign = this.host.researchCampaign(id, revision);
    return campaign ? this.researchBindings(campaign) : [];
  }

  /** Most recent persisted association, including a unit omitted from intervening revisions. */
  researchLatestUnitBinding(campaignId: string, unitId: string): ResearchUnitBinding | undefined {
    if (!researchId(campaignId) || typeof unitId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(unitId)) throw researchFailure();
    const row = this.store.db.query("SELECT revision FROM research_units WHERE campaign_id=? AND unit_id=? ORDER BY revision DESC LIMIT 1")
      .get(campaignId, unitId) as { revision: number } | null;
    if (!row) return undefined;
    const campaign = this.host.researchCampaign(campaignId, row.revision);
    if (!campaign) throw researchFailure();
    const binding = this.researchBindings(campaign).find(unit => unit.unitId === unitId);
    if (!binding) throw researchFailure();
    return binding;
  }

  /** Lifetime unit association, including superseded/closed revisions; never reinterpret a task as another unit. */
  researchTaskBinding(taskId: number): ResearchUnitBinding | undefined {
    if (!researchInteger(taskId)) throw researchFailure();
    const row = this.store.db.query("SELECT campaign_id,revision FROM research_units WHERE task_id=? ORDER BY campaign_id,revision,unit_id LIMIT 1").get(taskId) as { campaign_id: string; revision: number } | null;
    if (!row) return undefined;
    const campaign = this.host.researchCampaign(row.campaign_id, row.revision);
    if (!campaign) throw researchFailure();
    const binding = this.researchBindings(campaign).find(unit => unit.taskId === taskId);
    if (!binding) throw researchFailure();
    return binding;
  }

  /** Resolve lifetime membership against the latest revision; an omitted unit or a draft never inherits old dispatch approval. */
  researchDispatchBinding(taskId: number): { campaign: ResearchCampaignRecord; binding?: ResearchUnitBinding } | undefined {
    if (!researchInteger(taskId)) throw researchFailure();
    const rows = this.store.db.query("SELECT DISTINCT campaign_id FROM research_units WHERE task_id=? ORDER BY campaign_id LIMIT 2").all(taskId) as { campaign_id: string }[];
    if (!rows.length) return undefined;
    if (rows.length !== 1) throw researchFailure();
    const campaign = this.host.researchCampaign(rows[0]!.campaign_id);
    if (!campaign) throw researchFailure();
    const binding = this.researchBindings(campaign).find(unit => unit.taskId === taskId);
    return { campaign, ...(binding ? { binding } : {}) };
  }

  private researchHandoffFromRow(row: ResearchHandoffRow): ResearchHandoffRecord {
    try {
      if (typeof row.body !== "string" || Buffer.byteLength(row.body, "utf8") > 65536 || !researchInteger(row.seq) || !researchInteger(row.at, 0) || !researchText(row.by_peer) || ![0, 1].includes(row.private)) throw researchFailure();
      const handoff = parseResearchHandoff(JSON.parse(row.body)), campaign = this.host.researchCampaign(row.campaign_id, row.revision);
      const unit = campaign?.contract.units.find(value => value.id === row.unit_id);
      const binding = campaign && this.researchBindings(campaign).find(value => value.unitId === row.unit_id);
      if (!campaign || !unit || !binding || handoff.campaignId !== row.campaign_id || handoff.revision !== row.revision || handoff.unitId !== row.unit_id || handoff.taskId !== row.task_id || binding.taskId !== row.task_id ||
        handoff.evidence.some(entry => !unit.sourceIds.includes(entry.sourceId)) || handoff.contradictions.some(entry => entry.sourceIds.some(source => !unit.sourceIds.includes(source)))) throw researchFailure();
      return { handoff, seq: row.seq, by: row.by_peer, at: row.at, private: row.private === 1 || campaign.private };
    } catch { throw researchFailure(); }
  }

  /** At most one latest handoff per unit; history remains append-only and older stable-unit evidence survives a revision. */
  researchHandoffs(campaignId: string, revision?: number): ResearchHandoffRecord[] {
    const campaign = this.host.researchCampaign(campaignId, revision);
    if (!campaign) return [];
    const rows = this.store.db.query(`SELECT campaign_id,unit_id,seq,revision,task_id,
      CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,by_peer,at,private
      FROM research_handoffs AS h WHERE campaign_id=? AND revision<=? AND unit_id IN (${campaign.contract.units.map(() => "?").join(",")}) AND seq=(SELECT MAX(seq) FROM research_handoffs AS old WHERE old.campaign_id=h.campaign_id AND old.unit_id=h.unit_id AND old.revision<=?) ORDER BY unit_id LIMIT 33`)
      .all(campaignId, campaign.revision, ...campaign.contract.units.map(unit => unit.id), campaign.revision) as ResearchHandoffRow[];
    if (rows.length > 32) throw researchFailure();
    return rows.map(row => this.researchHandoffFromRow(row)).filter(row => campaign.contract.units.some(unit => unit.id === row.handoff.unitId));
  }

  /** Caller authority/privacy screening belongs to Tasks; the transaction re-checks every persisted binding and ownership fact. */
  recordResearchHandoff(input: ResearchHandoffV1, project: string, by: PeerId, at: number, expectedTaskFlow: number): ResearchHandoffRecord {
    const handoff = parseResearchHandoff(input);
    if (!researchText(project) || !researchText(by) || !researchInteger(at, 0) || !researchInteger(expectedTaskFlow, 0)) throw researchFailure();
    return this.store.atomic(() => {
      const current = this.host.researchDispatchBinding(handoff.taskId), campaign = current?.campaign, binding = current?.binding;
      const task = this.host.get(handoff.taskId), unit = campaign?.contract.units.find(value => value.id === handoff.unitId);
      if (!campaign || campaign.id !== handoff.campaignId || campaign.revision !== handoff.revision || campaign.status !== "approved" || campaign.project !== project || !binding || binding.unitId !== handoff.unitId || !unit ||
        !task || task.owner !== by || task.state !== "in_progress" || task.history.length !== expectedTaskFlow ||
        handoff.evidence.some(entry => !unit.sourceIds.includes(entry.sourceId)) || handoff.contradictions.some(entry => entry.sourceIds.some(source => !unit.sourceIds.includes(source)))) throw researchFailure();
      const last = this.store.db.query("SELECT MAX(seq) AS seq FROM research_handoffs WHERE campaign_id=? AND unit_id=?").get(campaign.id, unit.id) as { seq: number | null };
      const seq = (last.seq ?? 0) + 1;
      if (!researchInteger(seq)) throw researchFailure();
      const privateRecord = campaign.private || task.signals.some(signal => signal === "pii" || signal === "pii_path");
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_handoffs(campaign_id,unit_id,seq,revision,task_id,body,by_peer,at,private) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(campaign.id, unit.id, seq, campaign.revision, task.id, JSON.stringify(handoff), by, at, privateRecord ? 1 : 0));
      this.host.update(task.id, by, "study handoff", {}, `${campaign.id} revision ${campaign.revision}; evidence ${handoff.evidence.length}`, {}, expectedTaskFlow);
      return { handoff, seq, by, at, private: privateRecord };
    });
  }

  hasResearchDispatchState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_campaigns) OR EXISTS(SELECT 1 FROM research_units) OR EXISTS(SELECT 1 FROM research_dispatch) OR EXISTS(SELECT 1 FROM research_handoffs) AS present").get() as { present: number }).present === 1;
  }

  /** #603: a persisted study re-offer needs a target that knows `research_dropped_offers`; `research_dispatch` alone does not (the additive floor rule). */
  hasResearchDroppedOffers(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_dropped_offers) AS present").get() as { present: number }).present === 1;
  }

  researchDispatchIntegrity(): { activations: number; handoffs: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.research-dispatch-integrity/v1\n");
      let activations = 0, handoffs = 0;
      for (const row of this.store.db.query("SELECT campaign_id,revision,version,eligible_owners FROM research_dispatch ORDER BY campaign_id,revision").iterate() as Iterable<{ campaign_id: string; revision: number; version: number; eligible_owners: string | null }>) {
        const campaign = this.host.researchCampaign(row.campaign_id, row.revision);
        if (!campaign || campaign.dispatchVersion !== 1) throw researchFailure();
        digest.update(JSON.stringify(row)).update("\n"); activations++;
      }
      for (const row of this.store.db.query("SELECT campaign_id,unit_id,seq,revision,task_id,CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body,by_peer,at,private FROM research_handoffs ORDER BY campaign_id,unit_id,seq").iterate() as Iterable<ResearchHandoffRow>) {
        const record = this.researchHandoffFromRow(row);
        digest.update(JSON.stringify(record)).update("\n"); handoffs++;
      }
      // Dropped-offer rows join the digest only when there are any, so a project without one keeps the digest it always had.
      for (const row of this.store.db.query("SELECT task_id,owner FROM research_dropped_offers ORDER BY task_id").iterate() as Iterable<{ task_id: number; owner: string }>) {
        this.droppedOfferRow(row);
        digest.update("dropped-offer\n").update(JSON.stringify(row)).update("\n");
      }
      return { activations, handoffs, digest: digest.digest("hex") };
    })();
  }

  /** A row names a task bound to a research unit in some revision (the drop happens while a newer draft has no binding yet) and a peer id; anything else is corrupt state. */
  private droppedOfferRow(row: { task_id: number; owner: string }): { taskId: number; owner: string } {
    if (!researchInteger(row.task_id) || !researchText(row.owner, 64) || !/^[a-z][a-z0-9_-]{0,63}$/.test(row.owner) || !this.store.db.query("SELECT 1 FROM research_units WHERE task_id=? LIMIT 1").get(row.task_id)) throw researchFailure();
    return { taskId: row.task_id, owner: row.owner };
  }

  /** #603: remember that a study hold discarded this owner's queued offer for the task. One row per task; a later drop replaces it. */
  recordResearchDroppedOffer(taskId: number, owner: string): void {
    this.droppedOfferRow({ task_id: taskId, owner });
    this.store.db.query("INSERT INTO research_dropped_offers(task_id,owner) VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET owner=excluded.owner").run(taskId, owner);
  }

  researchDroppedOffer(taskId: number): string | undefined {
    if (!researchInteger(taskId)) throw researchFailure();
    const row = this.store.db.query("SELECT task_id,owner FROM research_dropped_offers WHERE task_id=?").get(taskId) as { task_id: number; owner: string } | null;
    return row ? this.droppedOfferRow(row).owner : undefined;
  }

  clearResearchDroppedOffer(taskId: number): void {
    if (!researchInteger(taskId)) throw researchFailure();
    this.store.db.query("DELETE FROM research_dropped_offers WHERE task_id=?").run(taskId);
  }

  /** Bodies are append-only; a new revision cannot change its project's or parent's identity or lower privacy. */
  saveResearchCampaignDraft(record: ResearchCampaignRecord, expectedLatest: number | undefined, expectedParentFlow: number): ResearchCampaignRecord {
    const checked = checkedResearchCampaign(record);
    if (checked.status !== "draft" || checked.approvedBy !== undefined || checked.closedBy !== undefined ||
      expectedLatest !== undefined && !researchInteger(expectedLatest) || checked.revision !== (expectedLatest ?? 0) + 1 || !researchInteger(expectedParentFlow, 0)) throw researchFailure();
    return this.store.atomic(() => {
      const parent = this.host.get(checked.parentTaskId), latest = this.host.researchCampaign(checked.id);
      if (!parent || parent.history.length !== expectedParentFlow || latest?.revision !== expectedLatest || latest &&
        (latest.project !== checked.project || latest.parentTaskId !== checked.parentTaskId || latest.status === "closed")) throw researchFailure();
      const stored = { ...checked, private: checked.private || latest?.private === true };
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_campaigns(id,project,parent_task_id,revision,status,body,body_sha256,private,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(stored.id, stored.project, stored.parentTaskId, stored.revision, "draft", JSON.stringify(stored.contract), stored.hash, stored.private ? 1 : 0, stored.createdBy, stored.createdAt));
      this.host.update(parent.id, stored.createdBy, latest ? "study revised" : "study drafted", {}, `${stored.id} revision ${stored.revision}`, {}, expectedParentFlow);
      return this.host.researchCampaign(stored.id, stored.revision)!;
    });
  }

  /** An approved replay recreates nothing; only monotone privacy tightening may write, without task history or approval changes. */
  activateCampaign(id: string, revision: number, project: string, by: PeerId, at: number, prepared: readonly PreparedResearchUnit[], expectedParentFlow: number, privateRecord = false, dispatch?: { eligibleOwners?: readonly string[] }): { campaign: ResearchCampaignRecord; bindings: ResearchUnitBinding[]; children: Task[] } {
    if (!researchText(project) || !researchText(by) || !researchInteger(at, 0) || typeof privateRecord !== "boolean") throw researchFailure();
    return this.store.atomic(() => {
      const campaign = this.host.researchCampaign(id, revision);
      if (!campaign || campaign.project !== project) throw researchFailure();
      if (campaign.status === "approved") {
        const bindings = this.researchBindings(campaign);
        if (privateRecord && !campaign.private) this.store.taskWrite(() => this.store.db.query("UPDATE research_campaigns SET private=1 WHERE id=? AND revision=? AND private=0").run(id, revision));
        return { campaign: this.host.researchCampaign(id, revision)!, bindings, children: [] };
      }
      const owners = dispatch?.eligibleOwners === undefined ? undefined : [...dispatch.eligibleOwners];
      if (owners && (owners.length < 1 || owners.length > 256 || owners.some(owner => !researchText(owner, 64) || !/^[a-z][a-z0-9_-]{0,63}$/.test(owner)) || new Set(owners).size !== owners.length) ||
        dispatch !== undefined && !!campaign.contract.budget?.hardCap.length !== !!owners?.length) throw researchFailure();
      const parent = this.host.get(campaign.parentTaskId), latest = this.host.researchCampaign(id);
      const activeRow = this.store.db.query("SELECT revision FROM research_campaigns WHERE id=? AND status='approved' LIMIT 1").get(id) as { revision: number } | null;
      const active = activeRow ? this.host.researchCampaign(id, activeRow.revision) : undefined;
      if (campaign.status !== "draft" || latest?.revision !== revision || !researchInteger(expectedParentFlow, 0) || !parent || parent.history.length !== expectedParentFlow) throw researchFailure();
      if (this.store.db.query("SELECT 1 FROM research_campaigns WHERE project=? AND parent_task_id=? AND status='approved' AND id<>? LIMIT 1").get(project, campaign.parentTaskId, id)) throw new Error("another research campaign is active for this parent");
      if (this.researchBindings(campaign).length || prepared.length !== campaign.contract.units.length) throw researchFailure();
      const inputs = new Map<string, PreparedResearchUnit>(), units = new Map(campaign.contract.units.map(unit => [unit.id, unit]));
      const mapped = new Map<string, number>(), retained = new Map<string, Task>(), children: Task[] = [];
      const isPrivate = campaign.private || privateRecord;
      for (const entry of prepared) {
        const unit = units.get(entry.unitId);
        if (!unit || inputs.has(entry.unitId) || [entry.create, entry.adopt, entry.reuse].filter(value => value !== undefined).length !== 1) throw researchFailure();
        inputs.set(entry.unitId, entry);
        const prior = this.host.researchLatestUnitBinding(id, unit.id);
        if (prior) {
          const previous = this.host.researchCampaign(id, prior.revision), previousUnit = previous?.contract.units.find(value => value.id === unit.id);
          if (!entry.reuse || entry.reuse.taskId !== prior.taskId || !researchInteger(entry.reuse.flowRevision, 0) || prior.revision >= revision ||
            !previous || previous.project !== project || previous.parentTaskId !== campaign.parentTaskId || JSON.stringify(previousUnit) !== JSON.stringify(unit))
            throw new Error("a bound research unit must retain its task and definition; changed work requires a fresh unit id");
          const task = this.host.get(prior.taskId);
          if (!task || task.history.length !== entry.reuse.flowRevision || isPrivate && !task.signals.some(signal => signal === "pii" || signal === "pii_path")) throw researchFailure();
          mapped.set(unit.id, task.id); retained.set(unit.id, task);
        } else if (entry.reuse) {
          throw researchFailure();
        } else if (entry.adopt) {
          if (unit.adoptTaskId !== entry.adopt.taskId || !researchInteger(entry.adopt.flowRevision, 0)) throw researchFailure();
          const task = this.host.get(entry.adopt.taskId);
          if (!task || task.history.length !== entry.adopt.flowRevision || task.draft || !task.history.some(history => history.event === "draft approved") ||
            isPrivate && !task.signals.some(signal => signal === "pii" || signal === "pii_path")) throw researchFailure();
          if (this.store.db.query("SELECT 1 FROM research_units WHERE task_id=? AND (campaign_id<>? OR unit_id<>?) LIMIT 1").get(task.id, id, unit.id)) throw new Error("intake task is already bound to another research unit");
          mapped.set(unit.id, task.id); retained.set(unit.id, task);
        } else {
          const create = entry.create!;
          if (unit.adoptTaskId !== undefined || typeof create.title !== "string" || !create.title.trim() || create.title.length > 300 || !CLASSES.includes(create.class) || create.draft ||
            isPrivate && !create.signals?.includes("pii")) throw researchFailure();
        }
      }
      const pending = campaign.contract.units.filter(unit => !mapped.has(unit.id));
      while (pending.length) {
        const next = pending.findIndex(unit => unit.dependsOn.every(dependency => mapped.has(dependency)));
        if (next < 0) throw researchFailure();
        const unit = pending.splice(next, 1)[0]!, create = inputs.get(unit.id)!.create!;
        const deps = [...new Set([...(create.deps ?? []), ...unit.dependsOn.map(dependency => mapped.get(dependency)!)])];
        if (deps.some(dependency => !researchInteger(dependency) || !this.host.get(dependency))) throw researchFailure();
        const child = this.host.propose(by, { ...create, deps, backlog: true, draft: false });
        mapped.set(unit.id, child.id); children.push(child);
      }
      for (const [unitId, task] of retained) if (units.get(unitId)!.dependsOn.some(dependency => !task.deps?.includes(mapped.get(dependency)!))) throw new Error("retained research task dependencies differ from the campaign");
      for (const unit of campaign.contract.units) {
        const taskId = mapped.get(unit.id)!;
        if (this.store.db.query("SELECT 1 FROM research_units WHERE task_id=? AND (campaign_id<>? OR unit_id<>?) LIMIT 1").get(taskId, id, unit.id)) throw researchFailure();
        this.store.taskWrite(() => this.store.db.query("INSERT INTO research_units(campaign_id,revision,unit_id,task_id,round,purpose,adopted) VALUES(?,?,?,?,?,?,?)")
          .run(id, revision, unit.id, taskId, unit.round, unit.purpose, unit.adoptTaskId !== undefined ? 1 : 0));
      }
      this.store.taskWrite(() => this.store.db.query("UPDATE research_campaigns SET status='superseded',private=MAX(private,?) WHERE id=? AND project=? AND status='approved'").run(isPrivate ? 1 : 0, id, project));
      this.store.taskWrite(() => this.store.db.query("UPDATE research_campaigns SET status='approved',approved_by=?,approved_at=?,private=? WHERE id=? AND revision=? AND status='draft'")
        .run(by, at, isPrivate ? 1 : 0, id, revision));
      if (dispatch !== undefined) this.store.taskWrite(() => this.store.db.query("INSERT INTO research_dispatch(campaign_id,revision,version,eligible_owners) VALUES(?,?,1,?)")
        .run(id, revision, owners === undefined ? null : JSON.stringify(owners)));
      const nextUnits = new Set(campaign.contract.units.map(unit => unit.id));
      const nextEdges = new Set(campaign.contract.units.flatMap(unit => unit.dependsOn.map(dependency => `${unit.id}:${dependency}`)));
      const omittedUnits = active?.contract.units.filter(unit => !nextUnits.has(unit.id)).length ?? 0;
      const omittedEdges = active?.contract.units.flatMap(unit => unit.dependsOn.map(dependency => `${unit.id}:${dependency}`)).filter(edge => !nextEdges.has(edge)).length ?? 0;
      this.host.update(parent.id, by, "study approved", {}, `${id} revision ${revision}; omitted units ${omittedUnits}, dependencies ${omittedEdges}`, {}, expectedParentFlow);
      const approved = this.host.researchCampaign(id, revision)!;
      return { campaign: approved, bindings: this.researchBindings(approved), children };
    });
  }

  closeCampaign(id: string, revision: number, project: string, by: PeerId, at: number, reason: string, expectedParentFlow: number, privateRecord = false): ResearchCampaignRecord {
    if (!researchText(project) || !researchText(by) || !researchInteger(at, 0) || !researchText(reason, 4096) || typeof privateRecord !== "boolean") throw researchFailure();
    return this.store.atomic(() => {
      const campaign = this.host.researchCampaign(id, revision), latest = this.host.researchCampaign(id);
      if (!campaign || campaign.project !== project || latest?.revision !== revision) throw researchFailure();
      if (campaign.status === "closed") {
        if (privateRecord && !campaign.private) this.store.taskWrite(() => this.store.db.query("UPDATE research_campaigns SET private=1 WHERE id=? AND revision=? AND private=0").run(id, revision));
        return this.host.researchCampaign(id, revision)!;
      }
      const parent = this.host.get(campaign.parentTaskId);
      if (!researchInteger(expectedParentFlow, 0) || !parent || parent.history.length !== expectedParentFlow) throw researchFailure();
      this.store.taskWrite(() => this.store.db.query("UPDATE research_campaigns SET status='closed',closed_by=?,closed_at=?,closed_reason=?,private=MAX(private,?) WHERE id=? AND project=? AND (revision=? OR status='approved')")
        .run(by, at, reason, campaign.private || privateRecord ? 1 : 0, id, project, revision));
      this.host.update(parent.id, by, "study closed", {}, `${id} revision ${revision}`, {}, expectedParentFlow);
      return this.host.researchCampaign(id, revision)!;
    });
  }

  /** Immutable declared link revisions. Caller/source/privacy admission belongs to Tasks. */
  evidenceLink(project: string, id: string, revision?: number): EvidenceLinkV1 | undefined {
    if (!researchText(project) || !/^ev:[a-f0-9]{32}$/.test(id) || revision !== undefined && !researchInteger(revision)) throw new Error("invalid evidence identity; use the recorded evidence id and revision");
    const row = this.store.db.query(`SELECT project,id,revision,task_id,CASE WHEN length(CAST(body AS BLOB))<=${MAX_EVIDENCE_RECORD_BYTES} THEN body END AS body,body_sha256
      FROM research_evidence_links WHERE project=? AND id=?${revision === undefined ? "" : " AND revision=?"} ORDER BY revision DESC LIMIT 1`)
      .get(...(revision === undefined ? [project, id] : [project, id, revision])) as { project: string; id: string; revision: number; task_id: number; body: string | null; body_sha256: string } | null;
    if (!row) return undefined;
    try {
      if (typeof row.body !== "string") throw new Error("invalid body");
      const link = parseEvidenceLink(JSON.parse(row.body)), canonical = evidenceLinkCanonical(link);
      if (link.id !== row.id || link.revision !== row.revision || link.taskId !== row.task_id || createHash("sha256").update(canonical).digest("hex") !== row.body_sha256) throw new Error("invalid binding");
      return link;
    } catch { throw new Error("evidence storage invalid; stop the hub and restore a trusted hub.db backup; then restart and retry"); }
  }

  /** Bounded current inventory. A task-wide overflow cannot establish complete claim coverage. */
  latestEvidenceLinks(project: string, taskId: number, claimId: string, claimRevision: string, limit: number): { links: EvidenceLinkV1[]; complete: boolean } {
    if (!researchText(project) || !researchInteger(taskId) || typeof claimId !== "string" || !/^claim:[1-9][0-9]{0,15}:(?:0|[1-9][0-9]{0,15}):[1-9][0-9]?$/.test(claimId)
      || !/^[a-f0-9]{16}$/.test(claimRevision) || !researchInteger(limit) || limit > 128) throw new Error("evidence inventory identity is invalid; refresh the task claim binding before retrying");
    const rows = this.store.db.query("SELECT id,MAX(revision) AS revision FROM research_evidence_links WHERE project=? AND task_id=? GROUP BY id ORDER BY id LIMIT ?")
      .all(project, taskId, limit + 1) as { id: string; revision: number }[];
    const links = rows.slice(0, limit).flatMap(row => {
      const link = this.host.evidenceLink(project, row.id, row.revision);
      if (!link || link.taskId !== taskId) throw new Error("evidence inventory changed; refresh the task review before retrying");
      return link.claimId === claimId && link.claimRevision === claimRevision ? [link] : [];
    });
    // ponytail: the task-wide cap can make a smaller claim inventory unknown; a claim-indexed validated read is the upgrade path.
    return { links, complete: rows.length <= limit };
  }

  /** Verified immutable relation history, never a second judgment store. */
  evidenceContradictionHistory(project: string, taskId: number, claimId: string, claimRevision: string, links: readonly EvidenceLinkV1[]): { ids: string[]; sources: string[]; members: string[]; binding?: { revision: number; sha256: string }; complete: boolean } {
    if (!researchText(project) || !researchInteger(taskId) || !/^claim:[1-9][0-9]{0,15}:(?:0|[1-9][0-9]{0,15}):[1-9][0-9]?$/.test(claimId)
      || !/^[a-f0-9]{16}$/.test(claimRevision) || links.length > 128 || new Set(links.map(link => link.id)).size !== links.length
      || links.some(link => link.taskId !== taskId || link.claimId !== claimId || link.claimRevision !== claimRevision)) throw new Error("evidence history identity invalid; refresh the complete inventory");
    const unknown = { ids: [] as string[], sources: [] as string[], members: [] as string[], complete: false };
    const taskRows = this.store.db.query("SELECT id,MAX(revision) AS revision FROM research_evidence_links WHERE project=? AND task_id=? GROUP BY id ORDER BY id LIMIT ?")
      .all(project, taskId, 129) as { id: string; revision: number }[];
    if (taskRows.length > 128) return unknown;
    const latest = taskRows.map(row => {
      const link = this.host.evidenceLink(project, row.id, row.revision);
      if (!link || link.taskId !== taskId) throw new Error("evidence inventory changed; refresh its history");
      return link;
    }).filter(link => link.claimId === claimId);
    const current = latest.filter(link => link.claimRevision === claimRevision);
    if (current.length !== links.length || current.some(link => !links.some(given => evidenceLinkCanonical(given) === evidenceLinkCanonical(link)))) throw new Error("evidence inventory changed; refresh its history");
    const revisions = latest.reduce((count, link) => count + link.revision, 0);
    // ponytail: above 1024 owned revisions, history is unknown. Upgrade to paged verified history commitments before widening this window.
    if (!Number.isSafeInteger(revisions) || revisions > EVIDENCE_HISTORY_WINDOW) return unknown;
    const rows = latest.length ? this.store.db.query(`SELECT id,revision FROM research_evidence_links WHERE project=? AND task_id=? AND id IN (${latest.map(() => "?").join(",")}) ORDER BY id,revision LIMIT ?`)
      .all(project, taskId, ...latest.map(link => link.id), EVIDENCE_HISTORY_WINDOW + 1) as { id: string; revision: number }[] : [];
    if (rows.length > EVIDENCE_HISTORY_WINDOW) return unknown;
    const seen = new Map<string, number>(), contradicted = new Set<string>(), sources = new Set<string>(), canonical: string[] = [];
    for (const row of rows) {
      const last = latest.find(link => link.id === row.id), prior = this.host.evidenceLink(project, row.id, row.revision);
      if (!last || !prior || prior.taskId !== taskId || prior.claimId !== claimId || row.revision !== (seen.get(row.id) ?? 0) + 1 || row.revision > last.revision)
        throw new Error("evidence history is incomplete or changed; restore trusted evidence storage and retry");
      seen.set(row.id, row.revision); sources.add(prior.sourceId); canonical.push(evidenceLinkCanonical(prior));
      if (prior.relation === "contradicts") contradicted.add(row.id);
      if (row.revision === last.revision && evidenceLinkCanonical(prior) !== evidenceLinkCanonical(last)) throw new Error("evidence inventory changed; refresh its history before retrying");
    }
    if (latest.some(link => seen.get(link.id) !== link.revision)) throw new Error("evidence history is incomplete; restore trusted evidence storage and retry");
    const sha256 = createHash("sha256").update(JSON.stringify({ project, taskId, claimId, rows: canonical })).digest("hex");
    return { ids: [...contradicted].sort(), sources: [...sources].sort(), members: latest.map(link => link.id), binding: { revision: revisions, sha256 }, complete: true };
  }

  recordEvidenceLink(project: string, input: EvidenceLinkV1, fence: { taskFlowRevision: number; taskCreated: number; owner: PeerId; personWithdrawal?: true }): EvidenceLinkV1 {
    const link = parseEvidenceLink(input), canonical = evidenceLinkCanonical(link);
    const personWithdrawal = fence.personWithdrawal === true && link.recordedBy === USER && link.status === "withdrawn";
    if (!researchText(project) || !researchInteger(fence.taskFlowRevision, 0) || !researchInteger(fence.taskCreated, 0) || fence.owner !== link.recordedBy && !personWithdrawal) throw new Error("evidence write binding is invalid; refresh the task before retrying");
    return this.store.atomic(() => {
      const task = this.host.get(link.taskId);
      if (!task || task.created !== fence.taskCreated || task.history.length !== fence.taskFlowRevision || task.owner !== fence.owner || task.state !== "in_progress" || task.profile !== "research"
        || task.signals.includes("pii") || task.signals.includes("pii_path")) throw new Error("evidence task authority changed; refresh ahub task show before retrying");
      const identity = taskClaimIdentity(task, Number(link.claimId.split(":").at(-1)));
      if (identity.claimId !== link.claimId || identity.claimRevision !== link.claimRevision) throw new Error("evidence claim revision changed; refresh the claim binding before retrying");
      const latest = this.host.evidenceLink(project, link.id), next = (latest?.revision ?? 0) + 1;
      if (latest && (latest.taskId !== link.taskId || latest.claimId !== link.claimId)) throw new Error("evidence id belongs to another claim; use a new evidence id");
      const known = this.host.evidenceLink(project, link.id, link.revision);
      if (known) {
        if (evidenceLinkCanonical(known) !== canonical) throw new Error(`evidence revision already records different content; use next revision ${next} or a new evidence id`);
        return known;
      }
      if (link.revision !== next) throw new Error(`evidence revision is out of sequence; expected next revision ${next}; use that revision or replay an unchanged recorded revision`);
      this.store.taskWrite(() => this.store.db.query("INSERT INTO research_evidence_links(project,id,revision,task_id,body,body_sha256) VALUES(?,?,?,?,?,?)")
        .run(project, link.id, link.revision, link.taskId, canonical, createHash("sha256").update(canonical).digest("hex")));
      return this.host.evidenceLink(project, link.id, link.revision)!;
    });
  }

  hasResearchEvidenceState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_evidence_links) AS present").get() as { present: number }).present === 1;
  }

  /** Older evidence readers reject the new optional stored withdrawal field. Keep that downgrade fence conditional. */
  hasWithdrawnEvidenceState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_evidence_links WHERE json_extract(body,'$.status')='withdrawn') AS present").get() as { present: number }).present === 1;
  }

  /** Same #901 history record, with the host's completed observation fenced against intervening database writes. No source I/O in this transaction. */
  recordSynthesisClaimVerdict(id: number, claim: ClaimVerdict, fence: { boardRevision: number; taskCreated: number; taskFlowRevision: number; claimRevision: string }): Task {
    return this.store.atomic(() => {
      const task = this.host.get(id);
      if (!task || this.store.statusRevision() !== fence.boardRevision || task.created !== fence.taskCreated || task.history.length !== fence.taskFlowRevision
        || !claim.synthesis || claim.list !== fence.claimRevision || taskClaimIdentity(task, claim.slot).claimRevision !== fence.claimRevision)
        throw new Error("synthesis context changed before the claim verdict write; refresh the manifest and explicitly record the disposition again");
      return this.host.update(id, USER, "claim verdict", {}, undefined, { claim }, fence.taskFlowRevision);
    });
  }

  researchEvidenceIntegrity(): { links: number; revisions: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.research-evidence/v1\n");
      let links = 0, revisions = 0, previous: string | undefined, previousRevision = 0;
      let claim: string | undefined, task: number | undefined;
      for (const row of this.store.db.query("SELECT project,id,revision FROM research_evidence_links ORDER BY project,id,revision").iterate() as Iterable<{ project: string; id: string; revision: number }>) {
        const link = this.host.evidenceLink(row.project, row.id, row.revision);
        if (!link) throw new Error("evidence storage changed during integrity read; retry recovery inspection");
        const key = JSON.stringify([row.project, row.id]);
        if (key !== previous) { links++; previous = key; previousRevision = 0; claim = link.claimId; task = link.taskId; }
        if (row.revision !== previousRevision + 1 || link.claimId !== claim || link.taskId !== task) throw new Error("evidence revision history is incomplete or changed claims; stop the hub and restore a trusted hub.db backup; then restart and retry recovery");
        previousRevision = row.revision; revisions++;
        digest.update(JSON.stringify([row.project, evidenceLinkCanonical(link)])).update("\n");
      }
      return { links, revisions, digest: digest.digest("hex") };
    })();
  }

  hasResearchState(): boolean {
    return (this.store.db.query("SELECT EXISTS(SELECT 1 FROM research_campaigns) OR EXISTS(SELECT 1 FROM research_units) OR EXISTS(SELECT 1 FROM research_protocols) OR EXISTS(SELECT 1 FROM research_attempts) OR EXISTS(SELECT 1 FROM research_attempt_events) OR EXISTS(SELECT 1 FROM research_attempt_observations) OR EXISTS(SELECT 1 FROM research_runner_receipts) AS present").get() as { present: number }).present === 1;
  }

  /** A consistent, streaming digest includes metadata and body hashes, not merely row counts. */
  researchIntegrity(): { campaigns: number; units: number; revision: number; digest: string } {
    return this.store.db.transaction(() => {
      const digest = createHash("sha256").update("agent-hub.research-integrity/v1\n");
      let campaigns = 0, units = 0, revision = 0;
      for (const row of this.store.db.query(`${RESEARCH_CAMPAIGN_SELECT} ORDER BY id,revision`).iterate() as Iterable<ResearchCampaignRow>) {
        const campaign = researchCampaignFromRow(row), bindings = this.researchBindings(campaign);
        const { contract: _body, ...metadata } = campaign;
        digest.update(JSON.stringify(metadata)).update("\n");
        for (const binding of bindings) digest.update(JSON.stringify(binding)).update("\n");
        campaigns++; units += bindings.length; revision = Math.max(revision, campaign.revision);
      }
      if ((this.store.db.query("SELECT COUNT(*) AS count FROM research_units").get() as { count: number }).count !== units) throw researchFailure();
      return { campaigns, units, revision, digest: digest.digest("hex") };
    })();
  }
}
