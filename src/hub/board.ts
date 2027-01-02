// #1830 S7: `Board` keeps the task flow (propose, plan, pull, split) and delegates every other domain, including the patch write
// path `update`, to a sibling module that shares its `BoardStore`. The value types and row parsers live in `board-types.ts`; every
// name this file exported before is still exported from here.
import type { ReviewControl } from "./review-stop.ts";
import type { TaskClass } from "./task-classes.ts";
import { pageTasks } from "./task-list-page.ts";
import type { RiskCard } from "./risk-tier.ts";
import type { SkillObservation } from "./skills-telemetry.ts";
import { SpecTelemetryStore, type SpecReadRow, type SpecTelemetry } from "./specs-telemetry.ts";
import { requirePersonOwnerDecision } from "./tasks-cancel.ts";
import { instructedHistory } from "./instructed-exact.ts";
import type { GuidanceVariantV1, GuidanceExperimentRecord, GuidanceStoredRecord, GuidanceWriteFence } from "./guidance-variants.ts";
import { EXECUTION_LINK_LIMITS, type ExecutionLinkInput, type ExecutionLinkRecord, type ExecutionLinkFence } from "./execution-links.ts";
import type { EvidenceLinkV1 } from "./research-evidence.ts";
import type { ReviewCommentRecord, ReviewCommentFence, ReviewCommentCounts, ReviewCommentPackage, ReviewCommentPackageView } from "./review-comments.ts";
import type { ExperimentProtocolRecord, ExperimentAttemptRecord, ExperimentEventRecord, ExperimentWriteFence, DeclaredExperimentEventInput, ExperimentHostEvidence, ExperimentStatus } from "./research-experiments.ts";
import { HOST_CODE_SYMBOLS } from "./task-code-symbols.ts";
import { planFingerprint } from "./plan-conformance.ts";
import type { PlannerReason } from "./routing.ts";
import type { GitHubSource } from "./github-import.ts";
import type { Database } from "./db-schema.ts";
import { openHubDatabase } from "./db-schema.ts";
import { controlWriteSpan } from "./control-write-trace.ts";
import { planningPatch, type PlanningFields, type Release } from "./planning.ts";
import type { Milestone, MilestoneInput, MilestonePatch, MilestoneLink, MilestoneLinkKind, MilestoneHistoryEntry, MilestoneSuggestion, SuggestionItemKind, SuggestionState, DecomposePart, DecomposeIntake, DecompositionState, MilestoneDecomposition, DecompositionAccept } from "./roadmap.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import type { AuditFinding, AuditUnit } from "./security-audit.ts";
import type { ReviewFinding } from "./review-findings.ts";
import type { SdlcReceipt } from "./sdlc.ts";
import type { ResearchHandoffV1, ResearchHandoffRecord } from "./research-campaign.ts";
import type { SurveyFocus } from "./advisor-survey.ts";
import type { ConsideredEntry } from "./considered-findings.ts";
import { HOST_AREV_CARRIED, HOST_MERGE_ADOPTION, HOST_SPEC_ACCEPTANCE_CARRY, TASK_SELECT, parse, plannerMetadata, plannerValue, planningUndoEntry, taskCanPlan, taskHasStarted } from "./board-types.ts";
import type { BoardChange, ClaimVerdict, ExperimentComparisonPlanRecord, ExperimentProtocolApproval, ExperimentProtocolContext, HandoffOutboundRow, HistoryEntry, PlannerBinding, PreparedResearchUnit, QueuePressureStallPage, ResearchCampaignRecord, ResearchUnitBinding, ReviewOutcome, ReviewerHistory, RunnerReceiptRecord, SpecAcceptanceCandidate, SpecAcceptanceCommit, StoredAudit, StoredReadback, StoredRejectedFinding, StoredSurvey, StoredSurveyFinding, SurveyApplyInput, SurveyWriteFence, Task, TaskOffer, TaskPlan, TaskReason, TaskRefs, TaskStall, TaskState } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import { initializeBoardSchema } from "./board-schema.ts";
import { BoardHandoff } from "./board-handoff.ts";
import { BoardResearch } from "./board-research.ts";
import { BoardGuidance } from "./board-guidance.ts";
import { BoardSurvey } from "./board-survey.ts";
import { BoardAudit } from "./board-audit.ts";
import { BoardReview } from "./board-review.ts";
import { BoardExperiments } from "./board-experiments.ts";
import { BoardRoadmap } from "./board-roadmap.ts";
import { BoardTaskUpdate } from "./board-task-update.ts";
import { BoardStatus } from "./board-status.ts";
import { taskPathsDigest } from "./task-paths-digest.ts";
import { ReceiptStore } from "./private-receipts.ts";

export { ALL_PLAN_KEYS, CLASSES, PLAN_KEYS, type TaskClass } from "./task-classes.ts";
export type { SpecAck, SpecRef, SpecTaskReport } from "./specs-task.ts";
export { CLAIM_VERDICTS, DOCUMENT_PLAN_KEYS, HOST_AREV_CARRIED, HOST_MERGE_ADOPTION, HOST_ROADMAP_DRAFT, HOST_SPEC_ACCEPTANCE_CARRY, OUTCOMES_KEPT_MS, TASK_MOVE_REASONS, TASK_REASONS, TASK_STALL_CODES, claimListId, isClosedTaskState, parseClaimVerdict, planningUndoEntry, taskCanPlan, taskClaimIdentity, taskHasStarted, taskHasWorkEvidence, taskProposalAt } from "./board-types.ts";
export type { ClaimVerdict, ColdPlanIntent, ExperimentComparisonPlanRecord, ExperimentProtocolApproval, ExperimentProtocolContext, HandoffOutboundRow, HistoryEntry, InvocationHistory, PlannerBinding, PreparedResearchUnit, QueuePressureStallPage, ResearchCampaignRecord, ResearchUnitBinding, ReviewOutcome, ReviewerHistory, RunnerReceiptRecord, SpecAcceptanceCandidate, SpecAcceptanceCommit, StoredAudit, StoredReadback, StoredRejectedFinding, StoredSurvey, StoredSurveyFinding, SurveyApplyInput, SurveyPreparedCard, SurveyWriteFence, Task, TaskCancellation, TaskMoveReason, TaskOffer, TaskPlan, TaskReason, TaskRefs, TaskStall, TaskStallCode, TaskState } from "./board-types.ts";

/** `taskHasStarted`'s events, as SQL literals: `eventRetentionFloor` asks the stored history without decoding it, and `test/log-rotation.test.ts` holds the two lists equal. */
const STARTED_EVENTS = ["accepted", "done", "done (checking)", "check passed", "check failed", "changes_requested", "approved", "reopened", "integration requested", "integrated", "check run passed", "check run failed"];
const STARTED_EVENTS_SQL = STARTED_EVENTS.map(event => `'${event}'`).join(",");

export class Board {
  private readonly store: BoardStore;
  private readonly handoff: BoardHandoff;
  private readonly research: BoardResearch;
  private readonly guidance: BoardGuidance;
  private readonly surveyDomain: BoardSurvey;
  private readonly auditDomain: BoardAudit;
  private readonly review: BoardReview;
  private readonly experiments: BoardExperiments;
  private readonly roadmap: BoardRoadmap;
  private readonly taskUpdate: BoardTaskUpdate;
  private readonly status: BoardStatus;
  private readonly db: Database;
  /** #1824: private creation receipts, written inside a task's insert transaction. */
  readonly receipts: ReceiptStore;

  private readonly specLedger: SpecTelemetryStore;

  private pendingChanges: BoardChange[] | undefined;

  /** Task admission observes committed rows independently of telemetry. */
  onTaskCommitted?: (task: Task, previous?: Task) => void;

  /** Every recorded change, as it lands (telemetry, issue #40). */
  onChange?: (task: Task, entry: HistoryEntry) => void;

  /** Host lifecycle policy, installed by Tasks; off projects keep their original history shape. */
  trackPlanRevisions?: () => boolean;

  /** Fixed host-owned pure selection; no model, network or asynchronous work is admitted inside the insert. */
  proposalPlanner?: (task: Task) => PlannerBinding;

  private changed(task: Task, entry: HistoryEntry, previous: Task | undefined): void {
    if (this.pendingChanges) { this.pendingChanges.push({ task, entry, previous }); return; }
    this.notifyCommitted(task, previous);
    this.notifyHistory(task, entry);
  }

  private notifyCommitted(task: Task, previous?: Task): void {
    try { this.onTaskCommitted?.(task, previous); } catch { /* admission cannot roll back a committed write */ }
  }

  private notifyHistory(task: Task, entry: HistoryEntry): void {
    try { this.onChange?.(task, entry); } catch { /* never throw after a board write */ }
  }

  /** Multi-row changes become observable only once their transaction commits. */
  private atomic<T>(write: () => T): T {
    if (this.pendingChanges) throw new Error("nested board transaction is not supported");
    const changes: BoardChange[] = [];
    this.pendingChanges = changes;
    let result: T;
    try { result = this.db.transaction(write)(); }
    finally { this.pendingChanges = undefined; }
    // Readiness sees each row's net transition. History observers still receive every entry in order.
    const rows = new Map<number, BoardChange>();
    for (const change of changes) {
      const first = rows.get(change.task.id);
      if (first) rows.set(change.task.id, { ...change, previous: first.previous });
      else rows.set(change.task.id, change);
    }
    for (const { task, previous } of rows.values()) this.notifyCommitted(task, previous);
    for (const { task, entry } of changes) this.notifyHistory(task, entry);
    return result;
  }

  /** Keep the generation and business write atomic without changing Bun's reported row count. */
  private taskWrite<T extends { changes: number }>(write: () => T): T {
    return controlWriteSpan("board-write", () => this.db.transaction(() => {
      const result = { ...write() };
      if (result.changes) this.db.run("UPDATE board_status_revision SET revision=revision+1 WHERE id=1");
      return result;
    })());
  }

  acceptedDepartures(peer: PeerId): number {
    const row = this.db.query("SELECT generation FROM accepted_departures WHERE peer=?").get(peer) as { generation: number } | null;
    return row?.generation ?? 0;
  }

  /** Content digest of every task's path inputs to the memory sync screens (#2483). */
  memoryPathsDigest(): string { return taskPathsDigest(this.db); }

  statusRevision(): number {
    return (this.db.query("SELECT revision FROM board_status_revision WHERE id=1").get() as { revision: number }).revision;
  }

  recordSpecsCovering(task: number, ids: readonly string[]): SpecTelemetry { return this.specLedger.recordCovering(task, ids); }

  specCoveringCount(task: number): number { return this.specLedger.coveringCount(task); }

  recordSpecsRead(task: number, turn: string, rows: readonly SpecReadRow[]): SpecTelemetry { return this.specLedger.recordRead(task, turn, rows); }
  recordSkills(task: number, turn: string, row: SkillObservation): void { this.specLedger.recordSkills(task, turn, row); }
  skillTelemetry(task: number, turn?: string): SkillObservation | undefined { return this.specLedger.skills(task, turn); }
  specTelemetry(task: number, turn?: string): SpecTelemetry { return this.specLedger.get(task, turn); }

  propose(by: PeerId, t: { handoffTriage?: true; title: string; detail?: string; class: TaskClass; planner?: PeerId | null; plannerReason?: PlannerReason; profile?: import("./profiles.ts").ProfileName; profileClass?: string; customProfile?: true; role?: string; reason?: TaskReason; refs?: TaskRefs; plan?: TaskPlan; deps?: number[]; reserved?: PeerId; signals?: string[]; backlog?: boolean; draft?: boolean; external?: GitHubSource }, createdHook?: (task: Task) => void): Task {
    // Host-only synchronous DB bookkeeping. Never sourced from task input or called with I/O/screens.
    if (createdHook !== undefined) {
      if (typeof createdHook !== "function") throw new Error("invalid host proposal hook");
      return this.atomic(() => { const task = this.propose(by, t); createdHook(task); return task; });
    }
    const now = Date.now(), planner = plannerValue(t.planner);
    const chosen = Object.hasOwn(t, "planner") || t.plannerReason !== undefined ? plannerMetadata(planner, t.plannerReason) : {};
    const history: HistoryEntry[] = [{ at: now, by, ...instructedHistory(by, "task"), ...chosen, ...(t.handoffTriage ? { handoffTriage: "pending" as const } : {}), event: t.backlog ? "backlogged" : "proposed", ...(this.trackPlanRevisions?.() && t.plan && Object.keys(t.plan).length ? { planRevision: { revision: 1, fingerprint: planFingerprint(t.plan) } } : {}) }];
    const { lastInsertRowid } = this.taskWrite(() => {
      const inserted = this.db
      .query("INSERT INTO tasks (title, detail, class, state, refs, plan, deps, reserved, signals, history, created, updated, project_profile, task_role, external_repo, external_issue, planner, draft, task_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(t.title, t.detail ?? "", t.class, t.backlog ? "backlog" : "proposed", JSON.stringify(t.refs ?? {}), JSON.stringify(t.plan ?? {}), JSON.stringify(t.deps ?? []), t.reserved ?? null, JSON.stringify(t.signals ?? []), JSON.stringify(history), now, now, t.profile && (t.profile !== "dev" || t.customProfile || t.profileClass !== undefined && t.profileClass !== t.class) ? JSON.stringify({ profile: t.profile, profileClass: t.profileClass ?? t.class }) : null, t.role ?? null, t.external?.repo.toLowerCase() ?? null, t.external?.issue ?? null, planner, t.draft && t.backlog ? 1 : 0, t.reason ?? null);
      if (this.proposalPlanner && !Object.hasOwn(t, "planner") && t.plannerReason === undefined) {
        const selected = this.proposalPlanner(this.get(Number(inserted.lastInsertRowid))!);
        const binding = plannerMetadata(selected.planner, selected.plannerReason);
        Object.assign(history[0]!, binding);
        this.db.query("UPDATE tasks SET planner=?,history=? WHERE id=?").run(binding.planner ?? null, JSON.stringify(history), inserted.lastInsertRowid);
      }
      return inserted;
    });
    const task = this.get(Number(lastInsertRowid))!;
    this.changed(task, history[0]!, undefined);
    return task;
  }

  imported(repo: string, issue: number): Task | undefined {
    const row = this.db.query(`${TASK_SELECT} WHERE external_repo=? AND external_issue=?`).get(repo.toLowerCase(), issue) as Record<string, unknown> | null;
    return row ? parse(row) : undefined;
  }

  get(id: number): Task | undefined {
    const row = this.db.query(`${TASK_SELECT} WHERE id = ?`).get(id) as Record<string, unknown> | null;
    return row ? parse(row) : undefined;
  }

  list(state?: TaskState): Task[] {
    const rows = state ? this.db.query(`${TASK_SELECT} WHERE state = ? ORDER BY id`).all(state) : this.db.query(`${TASK_SELECT} ORDER BY id`).all();
    return (rows as Record<string, unknown>[]).map(parse);
  }

  /** Project one row at a time in a single read snapshot. A projection can query the board
   * again, so keep this cursor independent of the statement cache. */

  mapTaskList<T>(state: TaskState | undefined, include: (task: Task) => boolean, project: (task: Task) => T): T[] {
    const statement = this.db.prepare(`${TASK_SELECT} WHERE ? IS NULL OR state = ? ORDER BY id`);
    const result: T[] = [];
    try {
      for (const row of statement.iterate(state || null, state || null)) {
        const task = parse(row as Record<string, unknown>);
        if (include(task)) result.push(project(task));
      }
      return result;
    } finally { statement.finalize(); }
  }

  /** Choose the page on structural fields. Hydrate only its rows, from the same SQLite snapshot. */
  taskPage(query: Parameters<typeof pageTasks>[1], state: TaskState | undefined, visible: (row: Pick<Task, "state" | "release">) => boolean) {
    return this.db.transaction(() => {
      const keys = this.db.query("SELECT id, updated, state, release FROM tasks WHERE ? IS NULL OR state = ?")
        .all(state || null, state || null) as Pick<Task, "id" | "updated" | "state" | "release">[];
      const page = pageTasks(keys.filter(visible), query);
      const byId = new Map(this.listByIds(page.rows.map(row => row.id)).map(t => [t.id, t]));
      return { ...page, rows: page.rows.map(row => byId.get(row.id)!) };
    })();
  }

  /** Explicit list requests are already bounded and validated by parseListQuery. */
  listByIds(ids: readonly number[], state?: TaskState): Task[] {
    const rows = this.db.query(`${TASK_SELECT} WHERE id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR state = ?) ORDER BY id`)
      .all(JSON.stringify(ids), state || null, state || null);
    return (rows as Record<string, unknown>[]).map(parse);
  }

  /** The owned cards in `states`, in one snapshot. Rows outside those states are never selected, so their histories are never decoded. */
  ownedInStates(states: readonly TaskState[]): Task[] {
    const rows = this.db.query(`${TASK_SELECT} WHERE owner <> '' AND state IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify(states));
    return (rows as Record<string, unknown>[]).map(parse);
  }

  /**
   * #2375: the oldest `created` among the tasks whose events must stay in the log: an open task that has started, or a task still
   * waiting for its research record (`pending`). Undefined means nothing needs a floor. Null means the stored history
   * is unreadable, so the caller must keep the oldest segment even if its events predate every known card.
   */
  eventRetentionFloor(pending: readonly number[]): number | null | undefined {
    return this.db.transaction(() => {
      // SQLite accepts trailing text after a literal NUL, but the board JSON parser rejects it.
      const unreadable = this.db.query(`SELECT 1 FROM tasks WHERE CASE
        WHEN NOT json_valid(history) OR instr(CAST(history AS BLOB), CAST(char(0) AS BLOB)) > 0 THEN 1
        WHEN json_type(history) <> 'array' THEN 1
        WHEN state IN ('backlog','proposed') THEN EXISTS (SELECT 1 FROM json_each(tasks.history) e WHERE e.type = 'null')
        ELSE 0 END LIMIT 1`).get();
      if (unreadable) return null;

      const row = this.db.query(`SELECT MIN(created) AS floor FROM tasks WHERE
        (state NOT IN ('approved','cancelled') AND (state NOT IN ('backlog','proposed') OR
          EXISTS (SELECT 1 FROM json_each(tasks.history) e WHERE CASE WHEN e.type = 'object'
            THEN json_extract(e.value,'$.event') IN (${STARTED_EVENTS_SQL}) ELSE 0 END)))
        OR id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(pending)) as { floor: number | null };
      return row.floor ?? undefined;
    })();
  }

  /** The three states nextSweep can act on, in one pre-await snapshot. */
  sweepCandidates(): Task[] {
    const rows = this.db.query(`${TASK_SELECT} WHERE state IN ('proposed','in_progress','in_review') ORDER BY id`).all();
    return (rows as Record<string, unknown>[]).map(parse);
  }

  /** Review needs a live sibling. Settled cards can still display the approved change. */
  riskSubjects(head: string): Task[] {
    const rows = this.db.query(`${TASK_SELECT} WHERE state IN ('in_review','approved') AND json_extract(refs, '$.commit')=? ORDER BY id`).all(head);
    return (rows as Record<string, unknown>[]).map(parse);
  }

  private filerReads = { stamp: "", rows: new Map<string, PeerId[]>() };
  /**
   * #2693: every peer whose accepted filing named this full head of this PR as a change. Cards in any state count, and the console user is no
   * implementer. One review asks several times, so an answer is kept until any write to the database.
   */
  // ponytail: a miss scans every history, about 45 ms for 2,000 cards of 27 KB. Give filings their own table if a loop-stall log names it.
  changeFilers(repo: string, pr: number, head: string): PeerId[] {
    const { stamp } = this.db.query("SELECT total_changes() || ':' || data_version AS stamp FROM pragma_data_version").get() as { stamp: string };
    if (stamp !== this.filerReads.stamp) this.filerReads = { stamp, rows: new Map() };
    const key = `${repo.toLowerCase()}#${pr}:${head}`, known = this.filerReads.rows.get(key);
    if (known) return [...known];
    const peers = (this.db.query(`SELECT DISTINCT json_extract(e.value, '$.filing.by') AS peer FROM tasks, json_each(tasks.history) e
      WHERE instr(tasks.history, ?1) > 0 AND json_extract(e.value, '$.filing.head') = ?1 AND json_extract(e.value, '$.filing.pr') = ?2
        AND lower(json_extract(e.value, '$.filing.repo')) = ?3 AND json_extract(e.value, '$.filing.kind') = 'change' AND peer <> ?4 ORDER BY peer`)
      .all(head, pr, repo.toLowerCase(), USER) as { peer: PeerId }[]).map(row => row.peer);
    this.filerReads.rows.set(key, peers);
    return [...peers];
  }

  /** The tasks linked to one PR, cancelled ones apart. */
  prCards(repo: string, pr: number): Task[] {
    const rows = this.db.query(`${TASK_SELECT} WHERE state <> 'cancelled' AND json_extract(sdlc, '$.pr') = ? AND lower(json_extract(sdlc, '$.repo')) = ? ORDER BY id`).all(pr, repo.toLowerCase());
    return (rows as Record<string, unknown>[]).map(parse);
  }

  /** Keep verifier order across pages. Do not deserialize bodies or histories to match a head. */
  riskCards(): RiskCard[] {
    const rows = this.db.query("SELECT id, class, state, owner, refs, json_extract(sdlc, '$.repo') AS linkedRepo, json_extract(sdlc, '$.pr') AS pr FROM tasks WHERE class='test' AND state='approved' AND owner IS NOT NULL ORDER BY id")
      .all() as (RiskCard & { refs: string; linkedRepo: string | null })[];
    return rows.map(({ refs, linkedRepo, pr, ...card }) => {
      const { repo: namedRepo, branch, commit } = JSON.parse(refs) as TaskRefs;
      const repo = namedRepo ?? linkedRepo;
      return { ...card, ...(pr ? { pr } : {}), ...(repo ? { repo } : {}), ...(branch ? { branch } : {}), ...(commit ? { commit } : {}) };
    });
  }

  /** Tasks alone calls this after current actor, privacy, artifact and GitHub evidence fences. Generic MOVES stays unchanged. */
  adoptMerge(id: number, by: PeerId, receipt: SdlcReceipt, head: string, expectedFlowRevision: number, authority: typeof HOST_MERGE_ADOPTION): Task {
    if (authority !== HOST_MERGE_ADOPTION || !Number.isSafeInteger(expectedFlowRevision) || expectedFlowRevision < 0)
      throw new Error("merge adoption requires host authority and a current flow revision; retry through Tasks.adoptMerge");
    return this.update(id, by, "merged outside the hub", { state: "approved", rejections: 0, sdlc: receipt },
      `PR #${receipt.pr} merged outside the hub at ${head}`, undefined, expectedFlowRevision, undefined, authority);
  }

  /** Internal persistence; caller authority and frozen scope are owned by Tasks. */
  plan(id: number, by: PeerId, input: PlanningFields, revision: number, note?: string, withheld = false, receipt?: SdlcReceipt, historyExtra: Pick<HistoryEntry, "personStep" | "personStepSubject"> = {}): Task {
    const patch = planningPatch(input);
    const task = this.get(id);
    if (!task || (task.planningRevision ?? 0) !== revision) throw new Error("planning revision changed");
    if ((patch.sdlc !== undefined) !== (receipt !== undefined)) throw new Error("planning issue identity requires a normalized host receipt");
    requirePersonOwnerDecision(task, by, patch);
    const next = { ...task, ...patch, sdlc: receipt ?? task.sdlc };
    if (next.plannedStart != null && next.due != null && next.plannedStart > next.due) throw new Error("planned start must not follow due");
    if (next.release != null && !this.release(next.release)) throw new Error("no such release");
    const fields = Object.keys(patch) as (keyof PlanningFields)[], previous = Object.fromEntries(fields.map(key => [key, key === "sdlc" ? { repo: task.sdlc?.repo ?? null, issue: task.sdlc?.issue ?? null } : task[key] ?? (key === "pinned" || key === "needsPerson" ? false : key === "deps" ? [] : null)])) as PlanningFields;
    const now = Date.now(), entry: HistoryEntry = { at: now, by, ...instructedHistory(by, "task"), ...(historyExtra.personStep ? { personStep: { instructed: true as const } } : {}),
      ...(historyExtra.personStepSubject ? { personStepSubject: { kind: "release", id: historyExtra.personStepSubject.id } } : {}), event: "planned", planning: { revision: revision + 1, fields, previous }, ...(note ? { note } : {}), ...(withheld && note ? { withheld: true as const } : {}) };
    const result = this.taskWrite(() => this.db.query(`UPDATE tasks SET rank=?, priority=?, "release"=?, planned_start=?, due=?, pinned=?, needs_person=?, deps=?, reserved=?, planning_revision=planning_revision+1, history=?, updated=?, sdlc=? WHERE id=? AND planning_revision=?`)
      .run(next.rank ?? null, next.priority ?? null, next.release ?? null, next.plannedStart ?? null, next.due ?? null, next.pinned ? 1 : 0, next.needsPerson ? 1 : 0, JSON.stringify(next.deps ?? []), next.reserved ?? null, JSON.stringify([...task.history, entry]), now, next.sdlc === undefined ? null : JSON.stringify(next.sdlc), id, revision));
    if (result.changes !== 1) throw new Error("planning revision changed");
    const updated = this.get(id)!; this.changed(updated, entry, task); return updated;
  }

  /** A planner reserves a routing slot without claiming or dispatching the work. */
  pullPlanned(id: number, by: PeerId, reserved: PeerId, revision: number, note: string, withheld = false, binding?: PlannerBinding): Task {
    const task = this.get(id);
    if (!task || (task.planningRevision ?? 0) !== revision || task.state !== "backlog" || task.owner || !taskCanPlan(task)) throw new Error("planner pull changed or already started");
    if (task.draft) throw new Error(`task #${id} is an intake draft; the person approves it first`);
    requirePersonOwnerDecision(task, by, { reserved });
    const selected = binding ? plannerMetadata(binding.planner, binding.plannerReason) : {};
    const now = Date.now(), entry: HistoryEntry = { at: now, by, ...instructedHistory(by, "task"), ...selected, event: "backlog pulled", planning: { revision: revision + 1, fields: ["reserved"], previous: { reserved: task.reserved ?? null }, pull: true }, note, ...(withheld ? { withheld: true as const } : {}) };
    const result = this.taskWrite(() => this.db.query("UPDATE tasks SET state='proposed',owner=NULL,reviewer=NULL,offer=NULL,reserved=?,planning_revision=planning_revision+1,history=?,updated=?,planner=? WHERE id=? AND planning_revision=? AND state='backlog' AND owner IS NULL")
      .run(reserved, JSON.stringify([...task.history, entry]), now, binding ? selected.planner ?? null : task.planner ?? null, id, revision));
    if (result.changes !== 1) throw new Error("planner pull changed");
    const updated = this.get(id)!; this.changed(updated, entry, task); return updated;
  }

  /** Publish no intermediate ownerless pull: Tasks has already admitted the exact reserved peer. */
  pullAssigned(id: number, by: PeerId, owner: PeerId, revision: number, note: string, withheld: boolean,
    reviewer: PeerId | null, assignmentNote: string, extra: Parameters<Board["update"]>[5], expectedFlowRevision: number, binding?: PlannerBinding): Task {
    return this.atomic(() => {
      const current = this.get(id);
      if (!current || current.history.length !== expectedFlowRevision) throw new Error("task flow revision changed");
      const pulled = this.pullPlanned(id, by, owner, revision, note, withheld, binding);
      const assigned = this.update(id, by, "assigned", { owner, reviewer, ...(binding ? { planner: binding.planner } : {}) }, assignmentNote, { ...extra, ...(binding ? { plannerReason: binding.plannerReason } : {}) }, pulled.history.length);
      // Both deferred events describe the committed handoff, including the callback payload.
      for (const change of this.pendingChanges ?? []) if (change.task.id === id) change.task = assigned;
      return assigned;
    });
  }

  /** No owner or execution evidence may be taken back by planning undo. */
  undoPlannedPull(id: number, by: PeerId, revision: number): Task {
    const task = this.get(id), pull = task ? planningUndoEntry(task)?.planning : undefined;
    if (!task || task.state !== "proposed" || task.owner || taskHasStarted(task) || (task.planningRevision ?? 0) !== revision || !pull?.pull || pull.revision !== revision) throw new Error("planner pull undo changed or already offered");
    requirePersonOwnerDecision(task, by, { reserved: pull.previous.reserved ?? null });
    const now = Date.now(), entry: HistoryEntry = { at: now, by, event: "backlog returned", note: `undo planner pull revision ${revision}` };
    const result = this.taskWrite(() => this.db.query("UPDATE tasks SET state='backlog',owner=NULL,reviewer=NULL,reserved=?,planning_revision=planning_revision+1,history=?,updated=? WHERE id=? AND planning_revision=? AND state='proposed' AND owner IS NULL")
      .run(pull.previous.reserved ?? null, JSON.stringify([...task.history, entry]), now, id, revision));
    if (result.changes !== 1) throw new Error("planner pull undo changed");
    const updated = this.get(id)!; this.changed(updated, entry, task); return updated;
  }

  /** #334: set by `Tasks` for exactly the next `splitBacklog` and cleared by it, so the hub's own intake split requires its parent to still be a draft. */
  requireDraftForNextSplit = false;

  splitBacklog(id: number, by: PeerId, revision: number, parts: (Parameters<Board["propose"]>[1] & { fields?: PlanningFields; afterParts?: number[]; screeningNote?: string })[], note: string, withheld = false): { parent: Task; children: Task[] } {
    const requireDraft = this.requireDraftForNextSplit; this.requireDraftForNextSplit = false;
    return this.atomic(() => {
      const parent = this.get(id);
      if (!parent || parent.state !== "backlog" || parent.owner || taskHasStarted(parent) || (parent.planningRevision ?? 0) !== revision || parts.length < 2 || parts.length > 8) throw new Error("split changed or invalid");
      // #334: the hub's own intake split is only ever for a draft. An approval clears the mark without moving the planning revision, so the revision alone cannot tell the
      // person approved the card while the model answered; checked here, in the same transaction as the write, nothing can slip between this and the children.
      if (requireDraft && !parent.draft) throw new Error("split changed or invalid");
      // #1176: an agent's split of a person-run card, checked in the transaction so nothing slips in between the planner's check and the write.
      if (by !== USER && parent.needsPerson) throw new Error("a person-run card is the person's to split");
      const children: Task[] = [];
      for (const part of parts) {
        const inherited = part.afterParts?.length ? (part.deps ?? []).filter(dep => !parent.deps?.includes(dep)) : part.deps ?? [];
        const deps = [...new Set([...inherited, ...(part.afterParts ?? []).map(index => { const child = children[index]; if (!child) throw new Error("split dependencies must name an earlier part"); return child.id; })])];
        let child = this.propose(by, { ...part, deps, backlog: true, ...(parent.draft ? { draft: true } : {}) });
        if (part.screeningNote !== undefined) child = this.update(child.id, HUB, "screened", {}, part.screeningNote);
        if (part.fields && Object.keys(part.fields).length) child = this.plan(child.id, by, part.fields, 0, note, withheld);
        children.push(child);
      }
      const deps = children.map(child => child.id);
      const updated = this.plan(id, by, { deps }, revision, note, withheld);
      const entry = updated.history.at(-1)!;
      entry.planning!.split = { children: children.map(child => ({ id: child.id, revision: child.planningRevision ?? 0, history: child.history.length })) };
      this.taskWrite(() => this.db.query("UPDATE tasks SET history=? WHERE id=?").run(JSON.stringify(updated.history), id));
      const notification = this.pendingChanges?.findLast(change => change.task.id === id && change.entry.planning?.revision === revision + 1);
      if (notification) { notification.task = updated; notification.entry = entry; }
      return { parent: this.get(id)!, children };
    });
  }

  /**
   * #334: approve an intake draft and its children in one transaction. Only the person's approval reaches here (Tasks.approveIntake);
   * each card must still be an unstarted, ownerless backlog draft, or nothing changes.
   */

  approveDrafts(ids: readonly number[], by: PeerId, note: string): Task[] {
    return this.atomic(() => {
      const rows = ids.map(id => this.get(id));
      for (const row of rows) if (!row || row.state !== "backlog" || !row.draft || row.owner || taskHasStarted(row)) throw new Error("draft changed, approved or started");
      return rows.map(row => {
        const now = Date.now(), entry: HistoryEntry = { at: now, by, event: "draft approved", note };
        const result = this.taskWrite(() => this.db.query("UPDATE tasks SET draft=0, history=?, updated=? WHERE id=? AND draft=1").run(JSON.stringify([...row!.history, entry]), now, row!.id));
        if (result.changes !== 1) throw new Error("draft changed, approved or started");
        const updated = this.get(row!.id)!; this.changed(updated, entry, row!); return updated;
      });
    });
  }

  undoBacklogSplit(id: number, by: PeerId, revision: number): Task {
    return this.atomic(() => {
      const parent = this.get(id), entry = parent ? planningUndoEntry(parent) : undefined, split = entry?.planning?.split;
      if (!parent || parent.state !== "backlog" || parent.owner || taskHasStarted(parent) || (parent.planningRevision ?? 0) !== revision || !split || entry?.planning?.revision !== revision) throw new Error("split undo changed");
      const ids = new Set(split.children.map(child => child.id));
      for (const saved of split.children) {
        const child = this.get(saved.id);
        if (!child || child.state !== "backlog" || child.owner || taskHasStarted(child) || (child.planningRevision ?? 0) !== saved.revision || child.history.length !== saved.history) throw new Error("split child changed or started");
      }
      if (this.list().some(task => task.id !== id && !ids.has(task.id) && (task.deps?.some(dep => ids.has(dep)) || task.sdlc?.phase?.tasks.some(ref => ids.has(ref.id) || ref.after.some(dep => ids.has(dep)))))) throw new Error("split children are referenced by other work");
      const restored = this.plan(id, by, { deps: entry!.planning!.previous.deps ?? [] }, revision, `undo split revision ${revision}`);
      for (const child of ids) this.taskWrite(() => {
        this.db.query("DELETE FROM task_code_symbols WHERE task=?").run(child);
        return this.db.query("DELETE FROM tasks WHERE id=?").run(child);
      });
      return restored;
    });
  }

  close(): void {
    this.db.close();
  }
  constructor(path: string) {
    this.db = openHubDatabase(path, { create: true });
    this.specLedger = new SpecTelemetryStore(this.db);
    this.receipts = new ReceiptStore(this.db);
    this.db.run("PRAGMA journal_mode = WAL");
    initializeBoardSchema(this.db);
    this.store = { db: this.db, atomic: <T,>(write: () => T) => this.atomic(write), taskWrite: <T extends { changes: number },>(write: () => T) => this.taskWrite(write), statusRevision: () => this.statusRevision(), batching: () => this.pendingChanges !== undefined, changed: (task, entry, previous) => this.changed(task, entry, previous) };
    this.handoff = new BoardHandoff(this.store, this);
    this.research = new BoardResearch(this.store, this);
    this.guidance = new BoardGuidance(this.store, this);
    this.surveyDomain = new BoardSurvey(this.store, this);
    this.auditDomain = new BoardAudit(this.store);
    this.review = new BoardReview(this.store, this);
    this.experiments = new BoardExperiments(this.store, this);
    this.roadmap = new BoardRoadmap(this.store, this);
    this.taskUpdate = new BoardTaskUpdate(this.store, this);
    this.status = new BoardStatus(this.store, this);
  }
  hasHandoffState(): boolean { return this.handoff.hasHandoffState(); }
  handoffOrigin(taskId: number): { projectId: string; peer: string; originTask: number | null; at: number } | undefined { return this.handoff.handoffOrigin(taskId); }
  setHandoffOrigin(taskId: number, origin: { projectId: string; peer: string; originTask?: number }): void { return this.handoff.setHandoffOrigin(taskId, origin); }
  handoffOriginByKey(projectId: string, key: string): { taskId: number; digest: string | null } | undefined { return this.handoff.handoffOriginByKey(projectId, key); }
  proposeHandoff(by: PeerId, t: Parameters<Board["propose"]>[1], origin: { projectId: string; peer: string; originTask?: number; key?: string; digest?: string }): { task: Task; replayed: boolean } { return this.handoff.proposeHandoff(by, t, origin); }
  handoffOutbound(): HandoffOutboundRow[] { return this.handoff.handoffOutbound(); }
  handoffOutboundOpen(): HandoffOutboundRow[] { return this.handoff.handoffOutboundOpen(); }
  handoffOutboundFor(remoteProject: string, remoteTask: number): HandoffOutboundRow | undefined { return this.handoff.handoffOutboundFor(remoteProject, remoteTask); }
  recordHandoffOutbound(row: { remoteProject: string; remoteTask: number; originPeer: string; localTask?: number; title: string; state: string; pr?: number; head?: string; seq?: number }): { applied: boolean } { return this.handoff.recordHandoffOutbound(row); }
  handoffIntegrity(): { origins: number; outbound: number; digest: string } { return this.handoff.handoffIntegrity(); }
  researchCampaignIds(project: string): string[] { return this.research.researchCampaignIds(project); }
  researchCampaignPage(project: string, after?: string, limit = 50): { ids: string[]; next?: string } { return this.research.researchCampaignPage(project, after, limit); }
  researchCampaign(id: string, revision?: number): ResearchCampaignRecord | undefined { return this.research.researchCampaign(id, revision); }
  researchCampaignBindings(id: string, revision: number): ResearchUnitBinding[] { return this.research.researchCampaignBindings(id, revision); }
  researchLatestUnitBinding(campaignId: string, unitId: string): ResearchUnitBinding | undefined { return this.research.researchLatestUnitBinding(campaignId, unitId); }
  researchTaskBinding(taskId: number): ResearchUnitBinding | undefined { return this.research.researchTaskBinding(taskId); }
  researchDispatchBinding(taskId: number): { campaign: ResearchCampaignRecord; binding?: ResearchUnitBinding } | undefined { return this.research.researchDispatchBinding(taskId); }
  researchHandoffs(campaignId: string, revision?: number): ResearchHandoffRecord[] { return this.research.researchHandoffs(campaignId, revision); }
  recordResearchHandoff(input: ResearchHandoffV1, project: string, by: PeerId, at: number, expectedTaskFlow: number): ResearchHandoffRecord { return this.research.recordResearchHandoff(input, project, by, at, expectedTaskFlow); }
  hasResearchDispatchState(): boolean { return this.research.hasResearchDispatchState(); }
  hasResearchDroppedOffers(): boolean { return this.research.hasResearchDroppedOffers(); }
  researchDispatchIntegrity(): { activations: number; handoffs: number; digest: string } { return this.research.researchDispatchIntegrity(); }
  recordResearchDroppedOffer(taskId: number, owner: string): void { return this.research.recordResearchDroppedOffer(taskId, owner); }
  researchDroppedOffer(taskId: number): string | undefined { return this.research.researchDroppedOffer(taskId); }
  clearResearchDroppedOffer(taskId: number): void { return this.research.clearResearchDroppedOffer(taskId); }
  saveResearchCampaignDraft(record: ResearchCampaignRecord, expectedLatest: number | undefined, expectedParentFlow: number): ResearchCampaignRecord { return this.research.saveResearchCampaignDraft(record, expectedLatest, expectedParentFlow); }
  activateCampaign(id: string, revision: number, project: string, by: PeerId, at: number, prepared: readonly PreparedResearchUnit[], expectedParentFlow: number, privateRecord = false, dispatch?: { eligibleOwners?: readonly string[] }): { campaign: ResearchCampaignRecord; bindings: ResearchUnitBinding[]; children: Task[] } { return this.research.activateCampaign(id, revision, project, by, at, prepared, expectedParentFlow, privateRecord, dispatch); }
  closeCampaign(id: string, revision: number, project: string, by: PeerId, at: number, reason: string, expectedParentFlow: number, privateRecord = false): ResearchCampaignRecord { return this.research.closeCampaign(id, revision, project, by, at, reason, expectedParentFlow, privateRecord); }
  evidenceLink(project: string, id: string, revision?: number): EvidenceLinkV1 | undefined { return this.research.evidenceLink(project, id, revision); }
  latestEvidenceLinks(project: string, taskId: number, claimId: string, claimRevision: string, limit: number): { links: EvidenceLinkV1[]; complete: boolean } { return this.research.latestEvidenceLinks(project, taskId, claimId, claimRevision, limit); }
  evidenceContradictionHistory(project: string, taskId: number, claimId: string, claimRevision: string, links: readonly EvidenceLinkV1[]): { ids: string[]; sources: string[]; members: string[]; binding?: { revision: number; sha256: string }; complete: boolean } { return this.research.evidenceContradictionHistory(project, taskId, claimId, claimRevision, links); }
  recordEvidenceLink(project: string, input: EvidenceLinkV1, fence: { taskFlowRevision: number; taskCreated: number; owner: PeerId; personWithdrawal?: true }): EvidenceLinkV1 { return this.research.recordEvidenceLink(project, input, fence); }
  hasResearchEvidenceState(): boolean { return this.research.hasResearchEvidenceState(); }
  hasWithdrawnEvidenceState(): boolean { return this.research.hasWithdrawnEvidenceState(); }
  recordSynthesisClaimVerdict(id: number, claim: ClaimVerdict, fence: { boardRevision: number; taskCreated: number; taskFlowRevision: number; claimRevision: string }): Task { return this.research.recordSynthesisClaimVerdict(id, claim, fence); }
  researchEvidenceIntegrity(): { links: number; revisions: number; digest: string } { return this.research.researchEvidenceIntegrity(); }
  hasResearchState(): boolean { return this.research.hasResearchState(); }
  researchIntegrity(): { campaigns: number; units: number; revision: number; digest: string } { return this.research.researchIntegrity(); }
  guidanceExperiment(projectKey: string, taskId: number, taskCreated: number, experimentId: string): GuidanceExperimentRecord | undefined { return this.guidance.guidanceExperiment(projectKey, taskId, taskCreated, experimentId); }
  guidanceVariants(projectKey: string, taskId: number, taskCreated: number, experimentId: string): GuidanceStoredRecord[] { return this.guidance.guidanceVariants(projectKey, taskId, taskCreated, experimentId); }
  guidanceVariantLocation(projectKey: string, taskId: number, taskCreated: number, id: string): string | undefined { return this.guidance.guidanceVariantLocation(projectKey, taskId, taskCreated, id); }
  guidanceVariantPage(projectKey: string, taskId: number, taskCreated: number, after = ""): GuidanceStoredRecord[] { return this.guidance.guidanceVariantPage(projectKey, taskId, taskCreated, after); }
  recordGuidanceVariant(value: GuidanceVariantV1, fence: GuidanceWriteFence): { record: GuidanceStoredRecord; already: boolean } { return this.guidance.recordGuidanceVariant(value, fence); }
  withdrawGuidanceVariant(projectKey: string, experimentId: string, id: string, fence: GuidanceWriteFence): { record: GuidanceStoredRecord; already: boolean } { return this.guidance.withdrawGuidanceVariant(projectKey, experimentId, id, fence); }
  hasGuidanceVariants(): boolean { return this.guidance.hasGuidanceVariants(); }
  guidanceVariantsIntegrity(): { experiments: number; variants: number; digest: string } { return this.guidance.guidanceVariantsIntegrity(); }
  recordExecutionReference(projectKey: string, value: ExecutionLinkInput, fence: ExecutionLinkFence): { record: ExecutionLinkRecord; already: boolean } { return this.guidance.recordExecutionReference(projectKey, value, fence); }
  executionReferences(projectKey: string, taskId: number, taskCreated: number, limit: number = EXECUTION_LINK_LIMITS.read): ExecutionLinkRecord[] { return this.guidance.executionReferences(projectKey, taskId, taskCreated, limit); }
  hasExecutionReferences(): boolean { return this.guidance.hasExecutionReferences(); }
  hasExecutionReferenceTurns(): boolean { return this.guidance.hasExecutionReferenceTurns(); }
  executionReferencesIntegrity(): { count: number; digest: string } { return this.guidance.executionReferencesIntegrity(); }
  surveyCreate(input: { task: number; taskCreated: number; repo: string; ref: string; focus?: SurveyFocus; by: string; at: number; withheld?: true }): number { return this.surveyDomain.surveyCreate(input); }
  surveyOfTask(taskId: number, created: number): StoredSurvey | undefined { return this.surveyDomain.surveyOfTask(taskId, created); }
  surveyOpen(repo: string): { id: number; task: number; taskCreated: number } | undefined { return this.surveyDomain.surveyOpen(repo); }
  survey(id: number): StoredSurvey | undefined { return this.surveyDomain.survey(id); }
  surveyFindings(id: number): StoredSurveyFinding[] { return this.surveyDomain.surveyFindings(id); }
  readbackCreate(input: { task: number; taskCreated: number; repo: string; issue: number; lastEditedAt: string | null; updatedAt: string; reader: string; by: string; at: number }): number { return this.surveyDomain.readbackCreate(input); }
  readbackOfTask(taskId: number, created: number, issue: number, edit: string | null): StoredReadback | undefined { return this.surveyDomain.readbackOfTask(taskId, created, issue, edit); }
  readbackLatest(taskId: number, created: number): StoredReadback | undefined { return this.surveyDomain.readbackLatest(taskId, created); }
  readback(id: number): StoredReadback | undefined { return this.surveyDomain.readback(id); }
  readbackReport(id: number, report: unknown, missingRefs: unknown): StoredReadback { return this.surveyDomain.readbackReport(id, report, missingRefs); }
  recordRejectedFinding(entry: ConsideredEntry): number { return this.surveyDomain.recordRejectedFinding(entry); }
  recordReconsideredFinding(entry: ConsideredEntry, priorIDs: readonly number[]): number { return this.surveyDomain.recordReconsideredFinding(entry, priorIDs); }
  surveyCardHistory(key: string): { active?: number; closed?: number } { return this.surveyDomain.surveyCardHistory(key); }
  rejectedFindingsFor(repo: string, pass: string, id: string, limit = 100): { rows: StoredRejectedFinding[]; complete: boolean } { return this.surveyDomain.rejectedFindingsFor(repo, pass, id, limit); }
  rejectedFindings(repo: string, limit = 100, selector?: { pass: string; id: string }): { rows: StoredRejectedFinding[]; complete: boolean } { return this.surveyDomain.rejectedFindings(repo, limit, selector); }
  surveyApply(id: number, input: SurveyApplyInput, fenceInput: SurveyWriteFence): { createdIDs: number[]; dedupedIDs: number[]; already: boolean } { return this.surveyDomain.surveyApply(id, input, fenceInput); }
  hasSurveyState(): boolean { return this.surveyDomain.hasSurveyState(); }
  hasSpecReadbacksState(): boolean { return this.surveyDomain.hasSpecReadbacksState(); }
  specReadbackIntegrity(): { readbacks: number; digest: string } { return this.surveyDomain.specReadbackIntegrity(); }
  surveyIntegrity(): { surveys: number; findings: number; considered: number; digest: string } { return this.surveyDomain.surveyIntegrity(); }
  auditCreate(row: { task: number; taskCreated: number; ref: string; since?: string; profile: string; scoped: boolean; by: string; at: number; units: readonly AuditUnit[] }): number { return this.auditDomain.auditCreate(row); }
  audit(id: number): StoredAudit | undefined { return this.auditDomain.audit(id); }
  auditOfTask(task: number, taskCreated: number): StoredAudit | undefined { return this.auditDomain.auditOfTask(task, taskCreated); }
  audits(limit = 32, recorded = false): StoredAudit[] { return this.auditDomain.audits(limit, recorded); }
  auditApply(id: number, change: { units?: readonly AuditUnit[]; findings: readonly { finding: ReviewFinding; foundBy: string; at: number }[]; decisions: readonly { finding: string; verdict: "verified" | "rejected" }[]; settlements?: readonly { finding: string; disposition: "fixed" | "false_positive" }[]; by: string }): string[] | undefined { return this.auditDomain.auditApply(id, change); }
  auditFindings(id: number): AuditFinding[] { return this.auditDomain.auditFindings(id); }
  reviewComments(task: number, created: number): ReviewCommentRecord[] { return this.review.reviewComments(task, created); }
  reviewCommentCounts(task: number, created: number): ReviewCommentCounts { return this.review.reviewCommentCounts(task, created); }
  putReviewComment(input: ReviewCommentRecord, fence: ReviewCommentFence, expected?: number): ReviewCommentRecord { return this.review.putReviewComment(input, fence, expected); }
  deleteReviewComment(id: string, revision: number, fence: ReviewCommentFence): { deleted: boolean; record: ReviewCommentRecord } { return this.review.deleteReviewComment(id, revision, fence); }
  sendReviewComments(selected: readonly ReviewCommentRecord[], packet: ReviewCommentPackage, fence: ReviewCommentFence): Task { return this.review.sendReviewComments(selected, packet, fence); }
  reviewCommentPackages(task: number, created: number): ReviewCommentPackageView[] { return this.review.reviewCommentPackages(task, created); }
  reviewCommentPackage(id: string): ReviewCommentPackage | undefined { return this.review.reviewCommentPackage(id); }
  markReviewCommentPackageQueued(id: string): void { return this.review.markReviewCommentPackageQueued(id); }
  hasOpenReviewCommentsFor(owner: string, taskId?: number): boolean { return this.review.hasOpenReviewCommentsFor(owner, taskId); }
  hasReviewObserverScope(peer: string, taskId: number): boolean { return this.review.hasReviewObserverScope(peer, taskId); }
  reviewCommentResolution(task: Task, ids: readonly string[]): string[] { return this.review.reviewCommentResolution(task, ids); }
  hasReviewCommentsState(): boolean { return this.review.hasReviewCommentsState(); }
  reviewCommentsIntegrity(): { comments: number; packages: number; digest: string } { return this.review.reviewCommentsIntegrity(); }
  experimentProtocol(hash: string): ExperimentProtocolRecord | undefined { return this.experiments.experimentProtocol(hash); }
  saveExperimentProtocol(record: ExperimentProtocolRecord, fence: ExperimentWriteFence): ExperimentProtocolRecord { return this.experiments.saveExperimentProtocol(record, fence); }
  experimentComparisonPlan(hash: string): ExperimentComparisonPlanRecord | undefined { return this.experiments.experimentComparisonPlan(hash); }
  saveExperimentComparisonPlan(record: ExperimentComparisonPlanRecord, fence: ExperimentWriteFence): ExperimentComparisonPlanRecord { return this.experiments.saveExperimentComparisonPlan(record, fence); }
  experimentComparisonPlans(project: string, campaignId: string, afterRow = 0, limit = 50): { rows: ExperimentComparisonPlanRecord[]; afterRow: number; done: boolean } { return this.experiments.experimentComparisonPlans(project, campaignId, afterRow, limit); }
  experimentProtocolApproval(hash: string): ExperimentProtocolApproval | undefined { return this.experiments.experimentProtocolApproval(hash); }
  approveExperimentProtocol(project: string, hash: string, evaluatorHash: string, by: PeerId, at: number): ExperimentProtocolApproval { return this.experiments.approveExperimentProtocol(project, hash, evaluatorHash, by, at); }
  experimentProtocolContext(hash: string): ExperimentProtocolContext { return this.experiments.experimentProtocolContext(hash); }
  hasResearchComparisonState(): boolean { return this.experiments.hasResearchComparisonState(); }
  researchComparisonIntegrity(): { plans: number; approvals: number; contexts: number; digest: string } { return this.experiments.researchComparisonIntegrity(); }
  experimentAttempt(id: string): ExperimentAttemptRecord | undefined { return this.experiments.experimentAttempt(id); }
  createExperimentAttempt(record: ExperimentAttemptRecord, fence: ExperimentWriteFence): ExperimentAttemptRecord { return this.experiments.createExperimentAttempt(record, fence); }
  appendExperimentEvent(attemptId: string, key: string, input: DeclaredExperimentEventInput, hostEvidence: readonly ExperimentHostEvidence[], by: PeerId, at: number, priv: boolean, expectedLastSeq: number, fence: ExperimentWriteFence): ExperimentEventRecord { return this.experiments.appendExperimentEvent(attemptId, key, input, hostEvidence, by, at, priv, expectedLastSeq, fence); }
  runnerReceipt(id: string): RunnerReceiptRecord | undefined { return this.experiments.runnerReceipt(id); }
  runnerReceipts(attemptId: string): RunnerReceiptRecord[] { return this.experiments.runnerReceipts(attemptId); }
  appendRunnerReceipt(record: Pick<RunnerReceiptRecord, "receipt" | "signature" | "publicKey" | "by" | "at" | "private">, expectedLastSeq: number, fence: ExperimentWriteFence): RunnerReceiptRecord { return this.experiments.appendRunnerReceipt(record, expectedLastSeq, fence); }
  hasRunnerReceipts(): boolean { return this.experiments.hasRunnerReceipts(); }
  runnerReceiptIntegrity(): { count: number; digest: string } { return this.experiments.runnerReceiptIntegrity(); }
  experimentLastSeq(attemptId: string): number { return this.experiments.experimentLastSeq(attemptId); }
  experimentEvents(attemptId: string, afterSeq = 0, limit = 50): { rows: ExperimentEventRecord[]; afterSeq: number; done: boolean } { return this.experiments.experimentEvents(attemptId, afterSeq, limit); }
  experimentAttempts(project: string, campaignId: string, afterRow = 0, limit = 50): { rows: ExperimentAttemptRecord[]; afterRow: number; done: boolean } { return this.experiments.experimentAttempts(project, campaignId, afterRow, limit); }
  experimentAttemptStatus(attemptId: string): ExperimentStatus { return this.experiments.experimentAttemptStatus(attemptId); }
  experimentSummary(project: string, campaignId: string): { total: number; statuses: Record<ExperimentStatus, number> } { return this.experiments.experimentSummary(project, campaignId); }
  hasResearchExperimentState(): boolean { return this.experiments.hasResearchExperimentState(); }
  researchExperimentsIntegrity(): { protocols: number; attempts: number; events: number; observations: number; digest: string } { return this.experiments.researchExperimentsIntegrity(); }
  newMilestone(input: MilestoneInput, by: string, now = Date.now(), importLink = false): Milestone { return this.roadmap.newMilestone(input, by, now, importLink); }
  milestone(id: number): Milestone | undefined { return this.roadmap.milestone(id); }
  milestones(): Milestone[] { return this.roadmap.milestones(); }
  milestoneLinks(id?: number): MilestoneLink[] { return this.roadmap.milestoneLinks(id); }
  hasInstructedMilestoneHistory(): boolean { return this.roadmap.hasInstructedMilestoneHistory(); }
  hasInstructedImportHistory(): boolean { return this.roadmap.hasInstructedImportHistory(); }
  hasMilestoneState(): boolean { return this.roadmap.hasMilestoneState(); }
  roadmapIntegrity(): { milestones: number; links: number; digest: string } { return this.roadmap.roadmapIntegrity(); }
  updateMilestone(id: number, patch: MilestonePatch, revision: number, event: MilestoneHistoryEntry): Milestone { return this.roadmap.updateMilestone(id, patch, revision, event); }
  linkMilestone(id: number, kind: MilestoneLinkKind, ref: string, by: string, revision: number, now = Date.now(), importLink = false): Milestone { return this.roadmap.linkMilestone(id, kind, ref, by, revision, now, importLink); }
  unlinkMilestone(id: number, kind: MilestoneLinkKind, ref: string, by: string, revision: number, now = Date.now()): Milestone { return this.roadmap.unlinkMilestone(id, kind, ref, by, revision, now); }
  addSuggestion(row: { kind: SuggestionItemKind; ref: string; milestone: number | null; proposal: { title: string; outcome: string } | null; citeMilestone: string | null; citeItem: string }, by: string, now = Date.now()): MilestoneSuggestion | undefined { return this.roadmap.addSuggestion(row, by, now); }
  suggestion(id: number): MilestoneSuggestion | undefined { return this.roadmap.suggestion(id); }
  suggestions(state?: SuggestionState): MilestoneSuggestion[] { return this.roadmap.suggestions(state); }
  suggestionCreated(id: number): number | undefined { return this.roadmap.suggestionCreated(id); }
  setSuggestionCreated(id: number, milestone: number): void { return this.roadmap.setSuggestionCreated(id, milestone); }
  addDecomposition(row: { milestone: number; parts: DecomposePart[] }, by: string, now = Date.now()): MilestoneDecomposition { return this.roadmap.addDecomposition(row, by, now); }
  decomposition(id: number): MilestoneDecomposition | undefined { return this.roadmap.decomposition(id); }
  decompositions(state?: DecompositionState): MilestoneDecomposition[] { return this.roadmap.decompositions(state); }
  pendingDecomposition(milestone: number): MilestoneDecomposition | undefined { return this.roadmap.pendingDecomposition(milestone); }
  decompositionAccept(decomposition: number, part: number): DecompositionAccept | undefined { return this.roadmap.decompositionAccept(decomposition, part); }
  acceptDecompositionPart(row: { decomposition: number; milestone: number; part: number; task: number; intake: DecomposeIntake }, by: string, now = Date.now()): DecompositionAccept { return this.roadmap.acceptDecompositionPart(row, by, now); }
  decompositionAcceptsFor(milestone: number): DecompositionAccept[] { return this.roadmap.decompositionAcceptsFor(milestone); }
  decompositionPublish(decomposition: number, part: number): number | undefined { return this.roadmap.decompositionPublish(decomposition, part); }
  recordDecompositionPublish(row: { decomposition: number; milestone: number; part: number; issue: number }, by: string, now = Date.now()): number { return this.roadmap.recordDecompositionPublish(row, by, now); }
  settleSuggestion(id: number, state: "accepted" | "rejected" | "superseded", by: string, now = Date.now()): MilestoneSuggestion { return this.roadmap.settleSuggestion(id, state, by, now); }
  importedMilestone(repo: string, number: number): number | undefined { return this.roadmap.importedMilestone(repo, number); }
  mirrorMilestone(repo: string, id: number): number | undefined { return this.roadmap.mirrorMilestone(repo, id); }
  bindMirrorMilestone(repo: string, id: number, number: number, now = Date.now()): void { return this.roadmap.bindMirrorMilestone(repo, id, number, now); }
  importMilestone(repo: string, number: number, input: MilestoneInput, by: string, now = Date.now()): { milestone: Milestone; created: boolean } { return this.roadmap.importMilestone(repo, number, input, by, now); }
  newRelease(name: string, goal: string, order: number, planner?: PeerId | null): Release { return this.roadmap.newRelease(name, goal, order, planner); }
  release(id: number): Release | undefined { return this.roadmap.release(id); }
  releases(): Release[] { return this.roadmap.releases(); }
  updateRelease(id: number, patch: Partial<Pick<Release, "state" | "planner" | "plannedStart" | "cut" | "ship" | "train">>, revision: number): Release { return this.roadmap.updateRelease(id, patch, revision); }
  freezeRelease(id: number, revision: number, scope: Task[], train: NonNullable<Release["train"]>): Release { return this.roadmap.freezeRelease(id, revision, scope, train); }
  recordOutcome(peer: PeerId, cls: TaskClass, ok: boolean, at = Date.now()): void { return this.roadmap.recordOutcome(peer, cls, ok, at); }
  outcomes(cls: TaskClass, since: number): { peer: PeerId; ok: number; at: number }[] { return this.roadmap.outcomes(cls, since); }
  recordReview(r: Omit<ReviewOutcome, "at">, at = Date.now()): void { return this.roadmap.recordReview(r, at); }
  reviews(where: { task: number } | { class: TaskClass }): ReviewOutcome[] { return this.roadmap.reviews(where); }
  hasConductorManualState(): boolean { return this.roadmap.hasConductorManualState(); }
  hasPlannerState(): boolean { return this.roadmap.hasPlannerState(); }
  specAcceptanceCandidates(destination: number): { rows: SpecAcceptanceCandidate[]; complete: boolean } { return this.taskUpdate.specAcceptanceCandidates(destination); }
  updateWithSpecAcceptance(carry: SpecAcceptanceCommit, authority: typeof HOST_SPEC_ACCEPTANCE_CARRY, ...args: Parameters<Board["update"]>): Task { return this.taskUpdate.updateWithSpecAcceptance(carry, authority, ...args); }
  hasReviewDecision(instruction: string): boolean {
    return !!this.db.query("SELECT 1 FROM review_decisions WHERE instruction = ?").get(instruction);
  }

  recordReviewDecision(instruction: string, quote: string, task: Task, by: PeerId, note: string, control?: ReviewControl): Task {
    return this.reviewTransition(() => {
      this.db.query("INSERT INTO review_decisions (instruction, task, quote) VALUES (?, ?, ?)").run(instruction, task.id, quote);
      return this.update(task.id, by, control && "release" in control ? "review released" : "review decision", {}, note, {}, task.history.length, undefined, undefined, control);
    });
  }

  /** A synchronous ledger decision and the verdict become visible together to board observers. */
  reviewTransition(write: () => Task): Task {
    return this.atomic(() => {
      const saved = write();
      for (const change of this.pendingChanges ?? []) if (change.task.id === saved.id) change.task = saved;
      return saved;
    });
  }

  update(id: number, by: PeerId, event: string, patch: Partial<Pick<Task, "state" | "owner" | "planner" | "reviewer" | "reserved" | "refs" | "plan" | "rejections" | "signals" | "sdlc" | "role" | "cancelled" | "codeSymbols">>, note?: string, extra: Pick<HistoryEntry, "handoffTriage" | "hold" | "personStep" | "personStepSubject" | "invocation" | "plannerReason" | "planAuthor" | "selfReview" | "profile" | "sweep" | "wait" | "reason" | "from" | "capacity" | "decline" | "conductorManual" | "withheld" | "noWrites" | "reviewCost" | "requestHead" | "filing" | "reviewContext" | "reviewScope" | "evidenceOnly" | "reviewedHead" | "reviewFindings" | "checkout" | "unmetCriteria" | "deliverables" | "checkKey" | "missingKeys" | "claim" | "planObservation" | "planDeparture" | "planDepartureInvalidated" | "specReport" | "specRefBinding" | "resolvedReviewComments" | "securityPass" | "arevCarried" | keyof ReviewerHistory> = {}, expectedFlowRevision?: number, codeSymbolsAuthority?: typeof HOST_CODE_SYMBOLS, adoptionAuthority?: typeof HOST_MERGE_ADOPTION, control?: ReviewControl, arevCarriedAuthority?: typeof HOST_AREV_CARRIED): Task { return this.taskUpdate.update(id, by, event, patch, note, extra, expectedFlowRevision, codeSymbolsAuthority, adoptionAuthority, control, arevCarriedAuthority); }
  statusTasks(): Pick<Task, "id" | "state" | "owner" | "reviewer">[] { return this.status.statusTasks(); }
  peerTaskSignals(peer: string): Pick<Task, "state" | "signals">[] { return this.status.peerTaskSignals(peer); }
  taskPrivacySignals(ids: readonly number[]): Pick<Task, "id" | "signals">[] { return this.status.taskPrivacySignals(ids); }
  statusReservations(): string[] { return this.status.statusReservations(); }
  plannerWip(peer: string, except?: number): number { return this.status.plannerWip(peer, except); }
  plannerWipBreakdown(): Record<string, { active: number; reviewWait: number; reserved: number }> { return this.status.plannerWipBreakdown(); }
  recordTaskOffer(id: number, offer: TaskOffer, expectedFlowRevision: number): void { return this.status.recordTaskOffer(id, offer, expectedFlowRevision); }
  counts(): Record<string, number> { return this.status.counts(); }
  personRunIds(): number[] { return this.status.personRunIds(); }
  humanReviewPage(afterId = 0, limit = 64): number[] { return this.status.humanReviewPage(afterId, limit); }
  queuePressureStallPage(afterTask = 0, limit = 64): QueuePressureStallPage { return this.status.queuePressureStallPage(afterTask, limit); }
  securityScans(repo: string, sources: string, limit = 200, knownOnly = false): { id: number; at: number; total: number | null }[] { return this.status.securityScans(repo, sources, limit, knownOnly); }
  latestSecurityScanCounts(repo: string, sources: string): Record<string, number | null> | undefined { return this.status.latestSecurityScanCounts(repo, sources); }
  recordSecurityScan(row: { repo: string; sources: string; counts: Record<string, number | null>; total: number | null }): number { return this.status.recordSecurityScan(row); }
  recordBandNotice(marker: string): boolean { return this.status.recordBandNotice(marker); }
  hasRoadmapNotice(marker: string): boolean { return this.status.hasRoadmapNotice(marker); }
  recordRoadmapNotice(marker: string): boolean { return this.status.recordRoadmapNotice(marker); }
  hasAgentDriftNotice(marker: string): boolean { return this.status.hasAgentDriftNotice(marker); }
  recordAgentDriftNotice(marker: string): boolean { return this.status.recordAgentDriftNotice(marker); }
  forgetAgentDriftNotice(marker: string): void { return this.status.forgetAgentDriftNotice(marker); }
  worktreeOverrides(): { path: string; value: "settled" | "active"; at: number }[] { return this.status.worktreeOverrides(); }
  setWorktreeOverride(path: string, value: "settled" | "active", at: number): void { return this.status.setWorktreeOverride(path, value, at); }
  clearWorktreeOverride(path: string): boolean { return this.status.clearWorktreeOverride(path); }
  pruneInertWorktreeOverrides(activity: ReadonlyMap<string, number>): number { return this.status.pruneInertWorktreeOverrides(activity); }
  recordStall(stall: TaskStall): boolean { return this.status.recordStall(stall); }
  clearStall(task: number): void { return this.status.clearStall(task); }
  stall(task: number): TaskStall | undefined { return this.status.stall(task); }
  stalls(): TaskStall[] { return this.status.stalls(); }
}
