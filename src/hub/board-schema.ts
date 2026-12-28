// #1830 S7: the board schema, moved whole out of `Board`'s constructor. Every statement runs in the
// same order as before, on the connection `Board` already opened, so a new and an older board files identically.
// DDL only: nothing here reads or writes a row.

import type { Database } from "./db-schema.ts";
import { QUEUE_PRESSURE_STALL } from "./board-types.ts";

export function initializeBoardSchema(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', class TEXT NOT NULL,
    owner TEXT, reviewer TEXT, state TEXT NOT NULL, refs TEXT NOT NULL DEFAULT '{}', signals TEXT NOT NULL DEFAULT '[]',
    rejections INTEGER NOT NULL DEFAULT 0, history TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
  db.run("CREATE TABLE IF NOT EXISTS review_decisions (instruction TEXT PRIMARY KEY, task INTEGER NOT NULL, quote TEXT NOT NULL)");
  // Who did well or badly at which class, for demotion (issue #36). Only peers, classes and times: no task text.
  db.run("CREATE TABLE IF NOT EXISTS outcomes (peer TEXT NOT NULL, class TEXT NOT NULL, ok INTEGER NOT NULL, at INTEGER NOT NULL)");
  db.run("CREATE INDEX IF NOT EXISTS outcomes_class_at ON outcomes (class, at)");
  // How reviews turned out, per (implementer, reviewer, class) (issue #35): approved, contradicted later, caught, escalated.
  db.run("CREATE TABLE IF NOT EXISTS reviews (implementer TEXT NOT NULL, reviewer TEXT NOT NULL, class TEXT NOT NULL, kind TEXT NOT NULL, task INTEGER NOT NULL, at INTEGER NOT NULL)");
  // ponytail: kept for good (a record is the whole history); prune by age if it ever grows large.
  db.run("CREATE INDEX IF NOT EXISTS reviews_class ON reviews (class)");
  db.run("CREATE INDEX IF NOT EXISTS reviews_task ON reviews (task)");
  // Boards from before issues #31 and #34 lack these columns; existing rows get the defaults.
  const have = new Set((db.query("PRAGMA table_info(tasks)").all() as { name: string }[]).map((c) => c.name));
  for (const [col, empty] of [["plan", "{}"], ["deps", "[]"]] as const) {
    if (!have.has(col)) db.run(`ALTER TABLE tasks ADD COLUMN ${col} TEXT NOT NULL DEFAULT '${empty}'`);
  }
  // And from before issue #207: existing rows reserve nobody.
  for (const col of ["offer", "cancelled"]) if (!have.has(col)) db.run(`ALTER TABLE tasks ADD COLUMN ${col} TEXT`);
  // One generation per peer. An empty capacity snapshot can observe later accepted work leaving across restarts.
  db.run("CREATE TABLE IF NOT EXISTS accepted_departures (peer TEXT PRIMARY KEY, generation INTEGER NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS task_stalls (task INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  db.run(`CREATE INDEX IF NOT EXISTS task_stalls_queue_pressure ON task_stalls(task) WHERE ${QUEUE_PRESSURE_STALL}`);
  db.run("CREATE INDEX IF NOT EXISTS tasks_human_reviews ON tasks(id) WHERE state='in_review' AND reviewer='user'");
  // #481 S7: one row per log-tier band breach episode already announced, so a restart never repeats the notice.
  db.run("CREATE TABLE IF NOT EXISTS band_notices (marker TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  db.run("CREATE TABLE IF NOT EXISTS roadmap_notices (marker TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  // #481 S7: one row per scheduled security scan. Counts only (no alert text); `total` is null when a named source could not be read completely.
  db.run("CREATE TABLE IF NOT EXISTS security_scans (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, repo TEXT NOT NULL, sources TEXT NOT NULL, counts TEXT NOT NULL, total INTEGER)");
  // #843 AC3: one row per (agent id, installed version, planner) already queued, so a restart never repeats it.
  db.run("CREATE TABLE IF NOT EXISTS agent_drift_notices (marker TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  // #1057 D2: the person's park or pin of one worktree. Facts only: whether a worktree is settled is derived at read time and never stored here.
  db.run("CREATE TABLE IF NOT EXISTS worktree_override (path TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(value IN ('settled','active')), at INTEGER NOT NULL)");
  // Derived status-cache generation: only Board task/stall writes advance it, never journal writes.
  db.run("CREATE TABLE IF NOT EXISTS board_status_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL)");
  db.run("INSERT OR IGNORE INTO board_status_revision VALUES (1,0)");
  if (!have.has("planner")) db.run("ALTER TABLE tasks ADD COLUMN planner TEXT");
  db.run("CREATE INDEX IF NOT EXISTS tasks_planner_present ON tasks(planner) WHERE planner IS NOT NULL");
  if (!have.has("reserved")) db.run("ALTER TABLE tasks ADD COLUMN reserved TEXT");
  if (!have.has("external_repo")) db.run("ALTER TABLE tasks ADD COLUMN external_repo TEXT");
  if (!have.has("external_issue")) db.run("ALTER TABLE tasks ADD COLUMN external_issue INTEGER");
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS tasks_external_issue ON tasks(external_repo,external_issue) WHERE external_repo IS NOT NULL AND external_issue IS NOT NULL");
  if (!have.has("sdlc")) db.run("ALTER TABLE tasks ADD COLUMN sdlc TEXT");
  db.run("CREATE TABLE IF NOT EXISTS task_code_symbols (task INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  db.run("DELETE FROM task_code_symbols WHERE task NOT IN (SELECT id FROM tasks) OR task IN (SELECT id FROM tasks WHERE json_valid(signals) AND EXISTS (SELECT 1 FROM json_each(signals) WHERE value IN ('pii','pii_path')))");
  if (!have.has("task_role")) db.run("ALTER TABLE tasks ADD COLUMN task_role TEXT");
  if (!have.has("task_reason")) db.run("ALTER TABLE tasks ADD COLUMN task_reason TEXT");
  if (!have.has("project_profile")) db.run("ALTER TABLE tasks ADD COLUMN project_profile TEXT");
  for (const col of ["rank", "priority", "release", "planned_start", "due"]) {
    if (!have.has(col)) db.run(`ALTER TABLE tasks ADD COLUMN "${col}" INTEGER`);
  }
  if (!have.has("pinned")) db.run("ALTER TABLE tasks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  // #1176: additive, like `pinned`; an older hub ignores the column.
  if (!have.has("needs_person")) db.run("ALTER TABLE tasks ADD COLUMN needs_person INTEGER NOT NULL DEFAULT 0");
  if (!have.has("draft")) db.run("ALTER TABLE tasks ADD COLUMN draft INTEGER NOT NULL DEFAULT 0");
  if (!have.has("planning_revision")) db.run("ALTER TABLE tasks ADD COLUMN planning_revision INTEGER NOT NULL DEFAULT 0");
  // #1824: private creation receipts. Scope digest, commitment and version, plus the receipt fields for a receipt row (both null for a spent row). No task id or text.
  db.run("CREATE TABLE IF NOT EXISTS receipt_rows (scope TEXT NOT NULL, commitment TEXT NOT NULL, v INTEGER NOT NULL, created_ms INTEGER, binding TEXT, PRIMARY KEY (scope, commitment))");
  db.run(`CREATE TABLE IF NOT EXISTS releases (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, goal TEXT NOT NULL,
    release_order INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'planning', planned_start INTEGER, cut INTEGER, ship INTEGER,
    activated_at INTEGER, frozen_at INTEGER, shipped_at INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0)`);
  if (!(db.query("PRAGMA table_info(releases)").all() as { name: string }[]).some(row => row.name === "planner")) db.run("ALTER TABLE releases ADD COLUMN planner TEXT");
  db.run("CREATE INDEX IF NOT EXISTS releases_planner_present ON releases(planner) WHERE planner IS NOT NULL");
  if (!(db.query("PRAGMA table_info(releases)").all() as { name: string }[]).some(row => row.name === "train")) db.run("ALTER TABLE releases ADD COLUMN train TEXT");

  db.run(`CREATE TABLE IF NOT EXISTS milestones (
    id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, outcome TEXT NOT NULL,
    state TEXT NOT NULL, horizon TEXT NOT NULL, milestone_order INTEGER NOT NULL,
    target TEXT, parent INTEGER, revision INTEGER NOT NULL DEFAULT 0, history TEXT NOT NULL,
    created INTEGER NOT NULL, updated INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS milestone_links (
    milestone INTEGER NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(milestone,kind,ref))`);
  // R3 (#1481): advisory model suggestions and the one-time GitHub milestone import marks. Additive, outside the roadmap integrity digest:
  // a lost suggestion is triaged again, and an import mark only stops a repeat from creating a second milestone.
  db.run(`CREATE TABLE IF NOT EXISTS milestone_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, ref TEXT NOT NULL, milestone INTEGER,
    proposal TEXT, cite_milestone TEXT, cite_item TEXT NOT NULL, state TEXT NOT NULL, by TEXT NOT NULL,
    created INTEGER NOT NULL, settled INTEGER, settled_by TEXT, created_milestone INTEGER)`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS milestone_suggestions_pending ON milestone_suggestions(kind,ref) WHERE state='pending'");
  db.run(`CREATE TABLE IF NOT EXISTS milestone_imports (
    repo TEXT NOT NULL, number INTEGER NOT NULL, milestone INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(repo,number))`);
  // R2 (#1480): model-written decompositions, additive and outside the roadmap integrity digest like a suggestion: a lost
  // answer is asked for again, and one pending answer per milestone is the newest run.
  db.run(`CREATE TABLE IF NOT EXISTS milestone_decompositions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, milestone INTEGER NOT NULL, parts TEXT NOT NULL,
    state TEXT NOT NULL, by TEXT NOT NULL, created INTEGER NOT NULL, settled INTEGER, settled_by TEXT)`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS milestone_decompositions_pending ON milestone_decompositions(milestone) WHERE state='pending'");
  // R2 part 2 (#1480): which parts of a pending answer are already held as intake drafts. Keyed by the answer and the part's
  // 1-based position, so accepting the same part twice finds this row instead of making a second draft.
  db.run(`CREATE TABLE IF NOT EXISTS milestone_decomposition_accepts (
    decomposition INTEGER NOT NULL, milestone INTEGER NOT NULL, part INTEGER NOT NULL, task INTEGER NOT NULL,
    intake TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(decomposition,part))`);
  // R2 part 3 (#1480): the one issue a published part created, additive like the accept row. A lost row publishes the part
  // again; the issue's own marker names the draft it came from.
  db.run(`CREATE TABLE IF NOT EXISTS milestone_decomposition_publishes (
    decomposition INTEGER NOT NULL, milestone INTEGER NOT NULL, part INTEGER NOT NULL, issue INTEGER NOT NULL,
    by TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(decomposition,part))`);

  db.run(`CREATE TABLE IF NOT EXISTS research_campaigns (
    id TEXT NOT NULL, project TEXT NOT NULL, parent_task_id INTEGER NOT NULL, revision INTEGER NOT NULL,
    status TEXT NOT NULL, body TEXT NOT NULL, body_sha256 TEXT NOT NULL, private INTEGER NOT NULL,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, approved_by TEXT, approved_at INTEGER,
    closed_by TEXT, closed_at INTEGER, closed_reason TEXT, PRIMARY KEY(id,revision))`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS research_campaigns_active_parent ON research_campaigns(project,parent_task_id) WHERE status='approved'");
  db.run(`CREATE TABLE IF NOT EXISTS research_units (
    campaign_id TEXT NOT NULL, revision INTEGER NOT NULL, unit_id TEXT NOT NULL, task_id INTEGER NOT NULL,
    round INTEGER NOT NULL, purpose TEXT NOT NULL, adopted INTEGER NOT NULL, PRIMARY KEY(campaign_id,revision,unit_id))`);
  db.run("CREATE INDEX IF NOT EXISTS research_units_task ON research_units(task_id)");
  db.run(`CREATE TABLE IF NOT EXISTS research_dispatch (
    campaign_id TEXT NOT NULL, revision INTEGER NOT NULL, version INTEGER NOT NULL, eligible_owners TEXT,
    PRIMARY KEY(campaign_id,revision))`);
  // #603: the owner whose queued offer a study hold made the bus discard, kept so approving the study offers the retained task again after a restart.
  db.run("CREATE TABLE IF NOT EXISTS research_dropped_offers (task_id INTEGER PRIMARY KEY, owner TEXT NOT NULL)");
  // #604 (agent-hub#1030): cross-project handoff. `task_handoff_origin` is the TARGET's record of where a task came from (one row per task it created for another project); `task_handoff_outbound`
  // is the ORIGIN's record of what it handed to another project and the last state that project reported. Both are additive: a daemon without `task_handoff` never reads them, so a target
  // lacking the feature is refused at recovery while either holds a row.
  db.run("CREATE TABLE IF NOT EXISTS task_handoff_origin (task_id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, peer TEXT NOT NULL, origin_task INTEGER, at INTEGER NOT NULL)");
  // #731 (agent-hub#1203): the origin's idempotency key and a digest of what it asked for. A key is unique per origin project, so a replay can never file a second task. Rows from before keep NULL.
  for (const [column, type] of [["handoff_key", "TEXT"], ["request_digest", "TEXT"]] as const)
    if (!(db.query("PRAGMA table_info(task_handoff_origin)").all() as { name: string }[]).some(c => c.name === column)) db.run(`ALTER TABLE task_handoff_origin ADD COLUMN ${column} ${type}`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS task_handoff_origin_key ON task_handoff_origin(project_id, handoff_key) WHERE handoff_key IS NOT NULL");
  db.run(`CREATE TABLE IF NOT EXISTS task_handoff_outbound (remote_project TEXT NOT NULL, remote_task INTEGER NOT NULL, origin_peer TEXT NOT NULL, local_task INTEGER,
    title TEXT NOT NULL, last_state TEXT NOT NULL, pr INTEGER, head TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(remote_project, remote_task))`);
  // #733: the sequence of the last applied event, so an event that arrives late cannot move a row backwards. Rows from before keep NULL and accept any event.
  if (!(db.query("PRAGMA table_info(task_handoff_outbound)").all() as { name: string }[]).some(c => c.name === "seq")) db.run("ALTER TABLE task_handoff_outbound ADD COLUMN seq INTEGER");
  db.run(`CREATE TABLE IF NOT EXISTS research_handoffs (
    campaign_id TEXT NOT NULL, unit_id TEXT NOT NULL, seq INTEGER NOT NULL, revision INTEGER NOT NULL,
    task_id INTEGER NOT NULL, body TEXT NOT NULL, by_peer TEXT NOT NULL, at INTEGER NOT NULL, private INTEGER NOT NULL,
    PRIMARY KEY(campaign_id,unit_id,seq))`);
  db.run(`CREATE TABLE IF NOT EXISTS research_evidence_links (
    project TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, task_id INTEGER NOT NULL,
    body TEXT NOT NULL, body_sha256 TEXT NOT NULL, PRIMARY KEY(project,id,revision))`);
  // Private snapshots stay outside Task and every SELECT * task reader.
  db.run(`CREATE TABLE IF NOT EXISTS guidance_experiments (
    project_id TEXT NOT NULL,task_id INTEGER NOT NULL,task_created INTEGER NOT NULL,experiment_id TEXT NOT NULL,baseline_json TEXT NOT NULL,
    PRIMARY KEY(project_id,task_id,task_created,experiment_id))`);
  db.run(`CREATE TABLE IF NOT EXISTS guidance_variants (
    project_id TEXT NOT NULL,task_id INTEGER NOT NULL,task_created INTEGER NOT NULL,experiment_id TEXT NOT NULL,id TEXT NOT NULL,
    body TEXT NOT NULL,body_sha256 TEXT NOT NULL,created_by TEXT NOT NULL,created_at INTEGER NOT NULL,withdrawn_by TEXT,withdrawn_at INTEGER,
    PRIMARY KEY(project_id,task_id,task_created,experiment_id,id))`);
  db.run(`CREATE TABLE IF NOT EXISTS execution_reference_links (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id INTEGER NOT NULL, task_created INTEGER NOT NULL,
    from_json TEXT NOT NULL, from_sha256 TEXT NOT NULL, reference_json TEXT NOT NULL, reference_sha256 TEXT NOT NULL,
    recorded_by TEXT NOT NULL, recorded_at INTEGER NOT NULL, turn TEXT,
    UNIQUE(project_id,task_id,task_created,from_sha256,reference_sha256))`);
  // #1732: additive; a stored declared link keeps a null turn and is never rewritten.
  if (!(db.query("PRAGMA table_info(execution_reference_links)").all() as { name: string }[]).some(c => c.name === "turn")) db.run("ALTER TABLE execution_reference_links ADD COLUMN turn TEXT");
  db.run("CREATE INDEX IF NOT EXISTS execution_reference_task_scope ON execution_reference_links(project_id,task_id,task_created,id)");
  db.run("CREATE INDEX IF NOT EXISTS guidance_variant_task_id ON guidance_variants(project_id,task_id,task_created,id)");
  // Private additive survey/considered state, never copied into task projections or an unconditional format floor.
  db.run(`CREATE TABLE IF NOT EXISTS advisor_surveys (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, task_created INTEGER NOT NULL, body TEXT NOT NULL, body_sha256 TEXT NOT NULL,
    withheld INTEGER NOT NULL DEFAULT 0, UNIQUE(task_id,task_created))`);
  db.run(`CREATE TABLE IF NOT EXISTS advisor_survey_findings (
    survey INTEGER NOT NULL, finding_id TEXT NOT NULL, body TEXT NOT NULL, body_sha256 TEXT NOT NULL, PRIMARY KEY(survey,finding_id))`);
  // #1658: one spec read-back request per task incarnation, issue and body edit time. Private like a survey; the edit time is the key column, so a later body starts a second row.
  db.run(`CREATE TABLE IF NOT EXISTS spec_readbacks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, task_created INTEGER NOT NULL, issue INTEGER NOT NULL, edit TEXT NOT NULL,
    body TEXT NOT NULL, body_sha256 TEXT NOT NULL, UNIQUE(task_id,task_created,issue,edit))`);
  db.run(`CREATE TABLE IF NOT EXISTS considered_findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, finding_id TEXT NOT NULL, pass TEXT NOT NULL, kind TEXT NOT NULL,
    body TEXT NOT NULL, body_sha256 TEXT NOT NULL, replay_key TEXT NOT NULL UNIQUE, prior_ids TEXT NOT NULL, withheld INTEGER NOT NULL DEFAULT 0)`);
  db.run("CREATE INDEX IF NOT EXISTS considered_finding_identity ON considered_findings(repo,finding_id,pass,id)");
  // #1403 A4: the security audit coverage ledger. Private local state like the guidance tables: only Tasks writes it (through the methods below), and no column is copied into a Task, a history entry or a public view.
  db.run(`CREATE TABLE IF NOT EXISTS security_audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL, task_created INTEGER NOT NULL, ref TEXT NOT NULL, since TEXT, profile TEXT NOT NULL,
    scoped INTEGER NOT NULL, at INTEGER NOT NULL, by_peer TEXT NOT NULL, units TEXT NOT NULL, UNIQUE(task_id,task_created))`);
  db.run(`CREATE TABLE IF NOT EXISTS security_audit_findings (
    audit INTEGER NOT NULL, seq INTEGER NOT NULL, finding_id TEXT NOT NULL, body TEXT NOT NULL, found_by TEXT NOT NULL, at INTEGER NOT NULL,
    verified_by TEXT, rejected_by TEXT, settled_by TEXT, settled_as TEXT, PRIMARY KEY(audit,seq), UNIQUE(audit,finding_id))`);
  // #1403 A4 follow-up: a verified finding is settled as fixed or false_positive. A database from before has the table without the two columns.
  for (const column of ["settled_by", "settled_as"]) if (!(db.query("PRAGMA table_info(security_audit_findings)").all() as { name: string }[]).some(row => row.name === column)) db.run(`ALTER TABLE security_audit_findings ADD COLUMN ${column} TEXT`);
  db.run(`CREATE TABLE IF NOT EXISTS review_comments (
    task_id INTEGER NOT NULL,task_created INTEGER NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,lifecycle TEXT NOT NULL,revision INTEGER NOT NULL,
    PRIMARY KEY(task_id,task_created,id))`);
  db.run("CREATE INDEX IF NOT EXISTS review_comments_sent ON review_comments(task_id,task_created,id) WHERE lifecycle='sent'");
  db.run(`CREATE TABLE IF NOT EXISTS review_comment_packages (
    id TEXT PRIMARY KEY,task_id INTEGER NOT NULL,task_created INTEGER NOT NULL,body TEXT NOT NULL)`);
  db.run("CREATE INDEX IF NOT EXISTS review_comment_packages_owner ON review_comment_packages(CASE WHEN json_valid(body)=1 THEN json_extract(body,'$.owner') END,task_id,task_created)");
  db.run(`CREATE TABLE IF NOT EXISTS research_protocols (
    hash TEXT PRIMARY KEY, project TEXT NOT NULL, campaign_id TEXT NOT NULL, campaign_revision INTEGER NOT NULL, task_id INTEGER NOT NULL, body TEXT NOT NULL,
    by_peer TEXT NOT NULL, at INTEGER NOT NULL, private INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS research_attempts (
    attempt_id TEXT PRIMARY KEY, project TEXT NOT NULL, campaign_id TEXT NOT NULL, campaign_revision INTEGER NOT NULL, protocol_hash TEXT NOT NULL, task_id INTEGER NOT NULL,
    idempotency_key TEXT NOT NULL, body TEXT NOT NULL, body_sha256 TEXT NOT NULL, by_peer TEXT NOT NULL,
    at INTEGER NOT NULL, private INTEGER NOT NULL, UNIQUE(project,idempotency_key))`);
  db.run("CREATE INDEX IF NOT EXISTS research_attempts_campaign ON research_attempts(project,campaign_id)");
  db.run(`CREATE TABLE IF NOT EXISTS research_attempt_events (
    attempt_id TEXT NOT NULL, project TEXT NOT NULL, seq INTEGER NOT NULL, idempotency_key TEXT NOT NULL,
    kind TEXT NOT NULL, body TEXT NOT NULL, body_sha256 TEXT NOT NULL, by_peer TEXT NOT NULL,
    at INTEGER NOT NULL, private INTEGER NOT NULL, PRIMARY KEY(attempt_id,seq), UNIQUE(project,idempotency_key))`);
  db.run("CREATE UNIQUE INDEX IF NOT EXISTS research_attempt_one_end ON research_attempt_events(attempt_id) WHERE kind='end'");
  db.run("CREATE INDEX IF NOT EXISTS research_attempt_private_event ON research_attempt_events(attempt_id) WHERE private=1");
  db.run(`CREATE TABLE IF NOT EXISTS research_attempt_observations (
    attempt_id TEXT NOT NULL, event_seq INTEGER NOT NULL, body TEXT NOT NULL, body_sha256 TEXT NOT NULL,
    PRIMARY KEY(attempt_id,event_seq))`);
  db.run(`CREATE TABLE IF NOT EXISTS research_runner_receipts (
    receipt_id TEXT PRIMARY KEY, project TEXT NOT NULL, attempt_id TEXT NOT NULL, event_seq INTEGER NOT NULL,
    body TEXT NOT NULL, body_sha256 TEXT NOT NULL, by_peer TEXT NOT NULL, at INTEGER NOT NULL, private INTEGER NOT NULL,
    UNIQUE(attempt_id,event_seq))`);
  db.run(`CREATE TABLE IF NOT EXISTS research_plans (
    hash TEXT PRIMARY KEY, project TEXT NOT NULL, campaign_id TEXT NOT NULL, campaign_revision INTEGER NOT NULL,
    task_id INTEGER NOT NULL, body TEXT NOT NULL, by_peer TEXT NOT NULL, at INTEGER NOT NULL, private INTEGER NOT NULL)`);
  db.run("CREATE INDEX IF NOT EXISTS research_plans_campaign ON research_plans(project,campaign_id)");
  db.run(`CREATE TABLE IF NOT EXISTS research_protocol_approvals (
    protocol_hash TEXT PRIMARY KEY, evaluator_hash TEXT NOT NULL, approved_by TEXT NOT NULL, at INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS research_protocol_context (
    protocol_hash TEXT PRIMARY KEY, prior_attempt_id TEXT, prior_end_seq INTEGER, context_sha256 TEXT NOT NULL)`);
}
