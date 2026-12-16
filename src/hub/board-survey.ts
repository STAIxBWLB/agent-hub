// #1830 S7: the survey methods of `Board`, moved whole. `Board` builds one `BoardSurvey` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import { createHash } from "node:crypto";
import { HUB, USER } from "./envelope.ts";
import { parseSurveyFindings, parseSurveyVetDecisions, surveyArray, surveyObject, surveyPath, surveyText, surveyFindingId, surveyPass, SURVEY_LIMITS, type SurveyFocus } from "./advisor-survey.ts";
import { parseConsideredEntry, type ConsideredEntry } from "./considered-findings.ts";
import { parseSpecReadbackReport, READBACK_STORE_BYTES } from "./spec-readback.ts";
import { SURVEY_STORE_BYTES, SURVEY_STORE_LIMIT, isClosedTaskState, parse, readbackInput, readbackStorageFailure, surveyCreateInput, surveyHash, surveyInputFailure, surveyInteger, surveyStorageFailure, surveyStoredFinding } from "./board-types.ts";
import type { StoredReadback, StoredRejectedFinding, StoredSurvey, StoredSurveyFinding, SurveyApplyInput, SurveyWriteFence, TaskRefs } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardSurveyHost = Pick<Board, "get" | "propose" | "survey" | "surveyOfTask" | "surveyFindings" | "surveyCardHistory" | "readback" | "readbackOfTask" | "rejectedFindings" | "rejectedFindingsFor">;

export class BoardSurvey {
  constructor(private readonly store: BoardStore, private readonly host: BoardSurveyHost) {}

  /** Private survey metadata, linked to the existing task incarnation. */
  surveyCreate(input: { task: number; taskCreated: number; repo: string; ref: string; focus?: SurveyFocus; by: string; at: number; withheld?: true }): number {
    const row = surveyCreateInput(input);
    const write = () => {
      const task = this.host.get(row.task);
      if (!task || task.created !== row.taskCreated || task.class !== "plan" || task.signals.includes("pii") || task.signals.includes("pii_path")) return surveyInputFailure();
      const known = this.host.surveyOfTask(row.task, row.taskCreated);
      if (known) {
        const { id: _id, withheld: _private, ...prior } = known, { withheld: _nextPrivate, ...next } = row;
        if (JSON.stringify(prior) !== JSON.stringify(next)) return surveyInputFailure();
        if (row.withheld && !known.withheld) this.store.taskWrite(() => this.store.db.query("UPDATE advisor_surveys SET withheld=1 WHERE id=?").run(known.id));
        return known.id;
      }
      const body = JSON.stringify(row);
      const saved = this.store.taskWrite(() => this.store.db.query("INSERT INTO advisor_surveys(task_id,task_created,body,body_sha256,withheld) VALUES(?,?,?,?,?)")
        .run(row.task, row.taskCreated, body, surveyHash(body), row.withheld ? 1 : 0));
      return Number(saved.lastInsertRowid);
    };
    // The host-only proposal hook already owns the transaction and deferred notifications.
    return this.store.batching() ? write() : this.store.atomic(write);
  }

  surveyOfTask(taskId: number, created: number): StoredSurvey | undefined {
    surveyInteger(taskId); surveyInteger(created, 0);
    const row = this.store.db.query("SELECT id FROM advisor_surveys WHERE task_id=? AND task_created=?").get(taskId, created) as { id: number } | null;
    return row ? this.host.survey(row.id) : undefined;
  }

  surveyOpen(repo: string): { id: number; task: number; taskCreated: number } | undefined {
    surveyText(repo, 1024);
    const rows = this.store.db.query("SELECT s.id FROM advisor_surveys s JOIN tasks t ON t.id=s.task_id AND t.created=s.task_created WHERE t.state NOT IN ('approved','cancelled') ORDER BY s.id DESC LIMIT 1001").all() as { id: number }[];
    if (rows.length > SURVEY_STORE_LIMIT) throw new Error("open survey inventory unavailable; reduce open surveys and retry");
    const found = rows.map(row => this.host.survey(row.id)!).filter(row => row.repo === repo);
    if (found.length > 1) throw new Error("multiple surveys are open; finish or cancel them before starting another");
    const row = found[0]; return row ? { id: row.id, task: row.task, taskCreated: row.taskCreated } : undefined;
  }

  survey(id: number): StoredSurvey | undefined {
    surveyInteger(id);
    const row = this.store.db.query(`SELECT id,task_id,task_created,CASE WHEN length(CAST(body AS BLOB))<=${SURVEY_STORE_BYTES} THEN body END AS body,CASE WHEN length(CAST(body_sha256 AS BLOB))=64 THEN body_sha256 END AS body_sha256,withheld FROM advisor_surveys WHERE id=?`).get(id) as { id: number; task_id: number; task_created: number; body: string | null; body_sha256: string; withheld: number } | null;
    if (!row) return;
    try {
      if (!row.body || surveyHash(row.body) !== row.body_sha256 || row.withheld !== 0 && row.withheld !== 1) return surveyStorageFailure();
      const value = surveyCreateInput(JSON.parse(row.body));
      if (value.task !== row.task_id || value.taskCreated !== row.task_created) return surveyStorageFailure();
      return { id: row.id, ...value, ...(row.withheld ? { withheld: true } : {}) };
    } catch { return surveyStorageFailure(); }
  }

  surveyFindings(id: number): StoredSurveyFinding[] {
    surveyInteger(id);
    const rows = this.store.db.query(`SELECT CASE WHEN length(CAST(finding_id AS BLOB))<=96 THEN finding_id END AS finding_id,CASE WHEN length(CAST(body AS BLOB))<=${SURVEY_STORE_BYTES} THEN body END AS body,CASE WHEN length(CAST(body_sha256 AS BLOB))=64 THEN body_sha256 END AS body_sha256 FROM advisor_survey_findings WHERE survey=? ORDER BY finding_id LIMIT 65`).all(id) as { finding_id: string; body: string | null; body_sha256: string }[];
    try {
      if (rows.length > 64) return surveyStorageFailure();
      return rows.map(row => {
        if (!row.body || surveyHash(row.body) !== row.body_sha256) return surveyStorageFailure();
        const value = surveyStoredFinding(JSON.parse(row.body));
        if (value.finding.id !== row.finding_id) return surveyStorageFailure();
        return value;
      });
    } catch { return surveyStorageFailure(); }
  }

  /** No report exists yet for a request whose reader was never chosen; `unavailable` is a receipt fact, not a row. */
  readbackCreate(input: { task: number; taskCreated: number; repo: string; issue: number; lastEditedAt: string | null; updatedAt: string; reader: string; by: string; at: number }): number {
    const row = readbackInput(input);
    const write = () => {
      const task = this.host.get(row.task);
      if (!task || task.created !== row.taskCreated || task.signals.includes("pii") || task.signals.includes("pii_path")) return surveyInputFailure();
      const known = this.host.readbackOfTask(row.task, row.taskCreated, row.issue, row.lastEditedAt);
      if (known) {
        const identity = (value: Omit<StoredReadback, "id">) => JSON.stringify([value.task, value.taskCreated, value.repo, value.issue, value.lastEditedAt, value.updatedAt, value.reader, value.by]);
        // A start that raced another start, or an issue comment that moved `updatedAt` under the same `lastEditedAt`, finds
        // the earlier row here. It is never overwritten: the row stands and the caller reads it.
        if (identity(known) !== identity(row)) throw new Error(`read-back ${known.id} already holds this task, issue and body for a different read; run ahub sdlc readback show ${row.task} for the request that stands`);
        return known.id;
      }
      const body = JSON.stringify(row);
      const saved = this.store.taskWrite(() => this.store.db.query("INSERT INTO spec_readbacks(task_id,task_created,issue,edit,body,body_sha256) VALUES(?,?,?,?,?,?)")
        .run(row.task, row.taskCreated, row.issue, row.lastEditedAt ?? "", body, surveyHash(body)));
      return Number(saved.lastInsertRowid);
    };
    return this.store.batching() ? write() : this.store.atomic(write);
  }

  readbackOfTask(taskId: number, created: number, issue: number, edit: string | null): StoredReadback | undefined {
    surveyInteger(taskId); surveyInteger(created, 0); surveyInteger(issue);
    if (edit !== null && (typeof edit !== "string" || edit.length > 40)) return surveyInputFailure();
    const row = this.store.db.query("SELECT id FROM spec_readbacks WHERE task_id=? AND task_created=? AND issue=? AND edit=?").get(taskId, created, issue, edit ?? "") as { id: number } | null;
    return row ? this.host.readback(row.id) : undefined;
  }

  /** The newest request for this task incarnation: the one `status` and `show` report on. */
  readbackLatest(taskId: number, created: number): StoredReadback | undefined {
    surveyInteger(taskId); surveyInteger(created, 0);
    const row = this.store.db.query("SELECT id FROM spec_readbacks WHERE task_id=? AND task_created=? ORDER BY id DESC LIMIT 1").get(taskId, created) as { id: number } | null;
    return row ? this.host.readback(row.id) : undefined;
  }

  readback(id: number): StoredReadback | undefined {
    surveyInteger(id);
    const row = this.store.db.query(`SELECT id,task_id,task_created,issue,CASE WHEN length(CAST(edit AS BLOB))<=40 THEN edit END AS edit,
      CASE WHEN length(CAST(body AS BLOB))<=${READBACK_STORE_BYTES} THEN body END AS body,CASE WHEN length(CAST(body_sha256 AS BLOB))=64 THEN body_sha256 END AS body_sha256
      FROM spec_readbacks WHERE id=?`).get(id) as { id: number; task_id: number; task_created: number; issue: number; edit: string | null; body: string | null; body_sha256: string } | null;
    if (!row) return;
    try {
      if (!row.body || surveyHash(row.body) !== row.body_sha256) return surveyStorageFailure();
      const value = readbackInput(JSON.parse(row.body));
      if (value.task !== row.task_id || value.taskCreated !== row.task_created || value.issue !== row.issue || (value.lastEditedAt ?? "") !== row.edit) return surveyStorageFailure();
      return { id: row.id, ...value };
    } catch { return surveyStorageFailure(); }
  }

  /** One report per request: an identical replay returns the stored row, anything else is refused rather than replaced. */
  readbackReport(id: number, report: unknown, missingRefs: unknown): StoredReadback {
    surveyInteger(id);
    const parsed = parseSpecReadbackReport(report), refs = surveyArray(missingRefs, 64).map(surveyPath);
    if (new Set(refs).size !== refs.length) return surveyInputFailure();
    return this.store.atomic(() => {
      const current = this.host.readback(id) ?? surveyInputFailure();
      if (parsed.task !== current.task) return surveyInputFailure();
      if (current.report) {
        if (JSON.stringify(current.report) !== JSON.stringify(parsed) || JSON.stringify(current.missingRefs) !== JSON.stringify(refs)) return surveyInputFailure();
        return current;
      }
      const { id: _id, ...next } = { ...current, report: parsed, missingRefs: refs }, body = JSON.stringify(next);
      this.store.taskWrite(() => this.store.db.query("UPDATE spec_readbacks SET body=?,body_sha256=? WHERE id=?").run(body, surveyHash(body), id));
      return { id, ...next };
    });
  }

  private consideredWrite(input: unknown, kind: "rejected" | "reconsidered", priorIDs: readonly number[] = []): number {
    const entry = parseConsideredEntry(input), task = this.host.get(entry.source.task);
    if (!task || task.created !== entry.source.created) return surveyInputFailure();
    const prior = surveyArray(priorIDs, SURVEY_STORE_LIMIT).map(value => surveyInteger(value)).sort((a, b) => a - b);
    if (new Set(prior).size !== prior.length || kind === "rejected" && prior.length || kind === "reconsidered" && !prior.length) return surveyInputFailure();
    for (const id of prior) {
      const found = this.store.db.query("SELECT repo,finding_id,pass,kind FROM considered_findings WHERE id=?").get(id) as { repo: string; finding_id: string; pass: string; kind: string } | null;
      if (!found || found.kind !== "rejected" || found.repo !== entry.repo || found.finding_id !== entry.id || found.pass !== entry.pass) return surveyInputFailure();
    }
    const { withheld: _private, ...identity } = entry, body = JSON.stringify(entry), priorBody = JSON.stringify(prior);
    const replay = surveyHash(JSON.stringify({ kind, entry: identity, prior }));
    const known = this.store.db.query("SELECT id FROM considered_findings WHERE replay_key=?").get(replay) as { id: number } | null;
    if (known) {
      if (entry.withheld) this.store.taskWrite(() => this.store.db.query("UPDATE considered_findings SET withheld=1 WHERE id=? AND withheld=0").run(known.id));
      return known.id;
    }
    const saved = this.store.taskWrite(() => this.store.db.query("INSERT INTO considered_findings(repo,finding_id,pass,kind,body,body_sha256,replay_key,prior_ids,withheld) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(entry.repo, entry.id, entry.pass, kind, body, surveyHash(body), replay, priorBody, entry.withheld || entry.pass === "security" ? 1 : 0));
    return Number(saved.lastInsertRowid);
  }

  recordRejectedFinding(entry: ConsideredEntry): number { return this.store.atomic(() => this.consideredWrite(entry, "rejected")); }

  recordReconsideredFinding(entry: ConsideredEntry, priorIDs: readonly number[]): number { return this.store.atomic(() => this.consideredWrite(entry, "reconsidered", priorIDs)); }

  /** Closed proposals are history, not dedupe. Caller screens any new reference before the atomic apply. */
  surveyCardHistory(key: string): { active?: number; closed?: number } {
    surveyText(key, 512);
    // ponytail: at most 1000 matching host-created cards; overflow is unknown, not permission to duplicate. Page this proof if a key outgrows the window.
    const rows = this.store.db.query("SELECT id,state FROM tasks WHERE substr(detail,1,instr(detail||char(10),char(10))-1)=? AND class IN ('plan','triage') AND json_extract(history,'$[0].by')=? ORDER BY id DESC LIMIT ?")
      .all(key, HUB, SURVEY_STORE_LIMIT + 1) as { id: number; state: string }[];
    if (rows.length > SURVEY_STORE_LIMIT) return surveyStorageFailure();
    const active = rows.filter(row => !isClosedTaskState(row.state));
    if (active.length > 1) return surveyStorageFailure();
    const closed = rows.find(row => isClosedTaskState(row.state));
    return { ...(active[0] ? { active: surveyInteger(active[0].id) } : {}), ...(closed ? { closed: surveyInteger(closed.id) } : {}) };
  }

  rejectedFindingsFor(repo: string, pass: string, id: string, limit = 100): { rows: StoredRejectedFinding[]; complete: boolean } {
    return this.host.rejectedFindings(repo, limit, { pass: surveyPass(pass), id: surveyFindingId(id) });
  }

  rejectedFindings(repo: string, limit = 100, selector?: { pass: string; id: string }): { rows: StoredRejectedFinding[]; complete: boolean } {
    surveyText(repo, 1024); surveyInteger(limit); if (limit > SURVEY_STORE_LIMIT) return surveyInputFailure();
    const selected = selector === undefined ? undefined : surveyObject(selector, ["pass", "id"]);
    const args: (string | number)[] = [repo];
    if (selected) args.push(surveyFindingId(selected.id), surveyPass(selected.pass)); args.push(limit + 1);
    const rows = this.store.db.query(`SELECT id,CASE WHEN length(CAST(repo AS BLOB))<=1024 THEN repo END AS repo,CASE WHEN length(CAST(finding_id AS BLOB))<=96 THEN finding_id END AS finding_id,
      CASE WHEN length(CAST(pass AS BLOB))<=16 THEN pass END AS pass,CASE WHEN length(CAST(kind AS BLOB))<=16 THEN kind END AS kind,
      CASE WHEN length(CAST(body AS BLOB))<=${SURVEY_STORE_BYTES} THEN body END AS body,CASE WHEN length(CAST(body_sha256 AS BLOB))=64 THEN body_sha256 END AS body_sha256,
      CASE WHEN length(CAST(prior_ids AS BLOB))<=${SURVEY_STORE_BYTES} THEN prior_ids END AS prior_ids,CASE WHEN length(CAST(replay_key AS BLOB))=64 THEN replay_key END AS replay_key,withheld FROM considered_findings WHERE repo=?${selected ? " AND finding_id=? AND pass=?" : ""} ORDER BY id LIMIT ?`).all(...args) as { id: number; repo: string; finding_id: string; pass: string; kind: string; body: string | null; body_sha256: string; prior_ids: string; replay_key: string; withheld: number }[];
    if (rows.length > limit) return { rows: [], complete: false };
    try {
      const parsed = rows.map(row => {
        if (!row.body || surveyHash(row.body) !== row.body_sha256 || row.withheld !== 0 && row.withheld !== 1 || row.kind !== "rejected" && row.kind !== "reconsidered" || typeof row.prior_ids !== "string") return surveyStorageFailure();
        const entry = parseConsideredEntry(JSON.parse(row.body)), prior = surveyArray(JSON.parse(row.prior_ids), SURVEY_STORE_LIMIT).map(value => surveyInteger(value));
        if (entry.repo !== row.repo || entry.id !== row.finding_id || entry.pass !== row.pass || new Set(prior).size !== prior.length || row.kind === "rejected" && prior.length || row.kind === "reconsidered" && !prior.length) return surveyStorageFailure();
        const { withheld: _private, ...identity } = entry;
        if (surveyHash(JSON.stringify({ kind: row.kind, entry: identity, prior })) !== row.replay_key || prior.some(id => id >= row.id)) return surveyStorageFailure();
        return { id: row.id, entry: { ...entry, ...(row.withheld ? { withheld: true as const } : {}) }, kind: row.kind, prior };
      });
      for (const row of parsed) for (const id of row.prior) if (!parsed.some(prior => prior.id === id && prior.kind === "rejected" && prior.entry.id === row.entry.id && prior.entry.pass === row.entry.pass)) return surveyStorageFailure();
      return { rows: parsed.filter(row => row.kind === "rejected").map(row => ({ id: row.id, entry: row.entry, reconsideredBy: parsed.filter(next => next.prior.includes(row.id)).map(next => next.id) })), complete: true };
    } catch { return surveyStorageFailure(); }
  }

  surveyApply(id: number, input: SurveyApplyInput, fenceInput: SurveyWriteFence): { createdIDs: number[]; dedupedIDs: number[]; already: boolean } {
    surveyInteger(id);
    const given = surveyObject(input, ["findings", "decisions", "by", "at", "cards", "rejections", "reconsiderations", "withheld"]);
    const findings = parseSurveyFindings(given.findings), decisions = parseSurveyVetDecisions(given.decisions), by = surveyText(given.by, 128), at = surveyInteger(given.at, 0);
    if (given.withheld !== undefined && given.withheld !== true) return surveyInputFailure();
    const cards = surveyArray(given.cards ?? [], 64).map(value => {
      const row = surveyObject(value, ["id", "key", "title", "detail", "class", "refs", "signals", "reopens", "reopenReason"]), key = surveyText(row.key, 512), title = surveyText(row.title, 512);
      if (typeof row.detail !== "string" || Buffer.byteLength(row.detail) > SURVEY_LIMITS.cardBytes || row.detail.split("\n", 1)[0] !== key || !key.startsWith("Survey finding key: ") || row.class !== "plan" && row.class !== "triage") return surveyInputFailure();
      const rawRefs = row.refs === undefined ? undefined : surveyObject(row.refs, ["repo", "branch", "commit", "paths"]), refs: TaskRefs | undefined = rawRefs ? {} : undefined;
      if (rawRefs && refs) {
        for (const key of ["repo", "branch", "commit"] as const) if (rawRefs[key] !== undefined) refs[key] = surveyText(rawRefs[key], 1024);
        if (rawRefs.paths !== undefined) refs.paths = surveyArray(rawRefs.paths, 64).map(surveyPath);
      }
      const signals = row.signals === undefined ? undefined : surveyArray(row.signals, 64).map(value => surveyText(value, 128));
      if ((row.reopens === undefined) !== (row.reopenReason === undefined)) return surveyInputFailure();
      const reopening = row.reopens === undefined ? {} : { reopens: surveyInteger(row.reopens), reopenReason: surveyText(row.reopenReason) };
      return { id: surveyText(row.id, 96), key, title, detail: row.detail, class: row.class, ...(refs ? { refs } : {}), ...(signals ? { signals } : {}), ...reopening };
    });
    if (new Set(cards.map(card => card.id)).size !== cards.length || new Set(cards.map(card => card.key)).size !== cards.length) return surveyInputFailure();
    const rejections = surveyArray(given.rejections ?? [], 64).map(parseConsideredEntry), reconsiderations = surveyArray(given.reconsiderations ?? [], 64).map(parseConsideredEntry);
    const fence = surveyObject(fenceInput, ["boardRevision", "taskCreated", "taskFlowRevision", "owner"]);
    surveyInteger(fence.boardRevision, 0); surveyInteger(fence.taskCreated, 0); surveyInteger(fence.taskFlowRevision, 0); surveyText(fence.owner, 128);
    return this.store.atomic(() => {
      const revision = this.store.statusRevision(), survey = this.host.survey(id), task = survey && this.host.get(survey.task);
      if (!survey || !task || revision !== fence.boardRevision || task.created !== survey.taskCreated || task.created !== fence.taskCreated
        || task.history.length !== fence.taskFlowRevision || task.class !== "plan" || task.state !== "in_progress" || task.owner !== fence.owner
        || by !== task.owner && by !== USER || task.signals.includes("pii") || task.signals.includes("pii_path")) return surveyInputFailure();
      const existing = this.host.surveyFindings(id), merged = new Map(existing.map(row => [row.finding.id, { ...row }]));
      for (const finding of findings) {
        const prior = merged.get(finding.id);
        if (prior && JSON.stringify(prior.finding) !== JSON.stringify(finding)) return surveyInputFailure();
        if (!prior) merged.set(finding.id, { finding, foundBy: by, foundAt: at });
      }
      if (merged.size > 64) return surveyInputFailure();
      parseSurveyFindings([...merged.values()].map(row => row.finding));
      const prepared = [...rejections, ...reconsiderations];
      for (const entry of prepared) {
        const finding = merged.get(entry.id)?.finding;
        if (!finding || entry.repo !== survey.repo || entry.pass !== finding.pass || entry.ref !== survey.ref || entry.source.kind !== "survey"
          || entry.source.task !== task.id || entry.source.created !== task.created || JSON.stringify(entry.paths) !== JSON.stringify(finding.paths)) return surveyInputFailure();
      }
      for (const decision of decisions) {
        const row = merged.get(decision.id); if (!row) return surveyInputFailure();
        const prior = row.decision;
        if (prior && JSON.stringify(prior) === JSON.stringify(decision)) continue;
        if (prior && !(prior.verdict === "rejected" && decision.verdict === "vetted" && decision.reason)
          && !(prior.verdict === "vetted" && decision.verdict === "vetted" && decision.reason && reconsiderations.some(entry => entry.id === decision.id && entry.reason === decision.reason))) return surveyInputFailure();
        const ledger = decision.verdict === "rejected" ? rejections : prior?.verdict === "rejected" ? reconsiderations : [];
        if ((decision.verdict === "rejected" || prior?.verdict === "rejected") && !ledger.some(entry => entry.id === decision.id && entry.reason === decision.reason)) return surveyInputFailure();
        row.decision = decision;
        row.decisionBy = by; row.decisionAt = at;
      }
      parseSurveyVetDecisions([...merged.values()].flatMap(row => row.decision ? [row.decision] : []));
      for (const entry of rejections) if (!decisions.some(row => row.id === entry.id && row.verdict === "rejected" && row.reason === entry.reason)) return surveyInputFailure();
      for (const entry of reconsiderations) if (!decisions.some(row => row.id === entry.id && row.verdict === "vetted" && row.reason === entry.reason)) return surveyInputFailure();
      for (const entry of rejections) this.consideredWrite(entry, "rejected");
      for (const entry of reconsiderations) {
        const ledger = this.host.rejectedFindingsFor(survey.repo, entry.pass, entry.id, SURVEY_STORE_LIMIT); if (!ledger.complete) return surveyInputFailure();
        const prior = ledger.rows.filter(row => row.entry.id === entry.id && row.entry.pass === entry.pass).map(row => row.id);
        this.consideredWrite(entry, "reconsidered", prior);
      }
      const createdIDs: number[] = [], dedupedIDs: number[] = [];
      for (const card of cards) {
        const row = merged.get(card.id);
        if (!row || row.decision?.verdict !== "vetted" || card.class !== (row.finding.confidence === "low" ? "triage" : "plan")) return surveyInputFailure();
        if (row.finding.pass === "security" && card.refs && Object.keys(card.refs).length) return surveyInputFailure();
        const history = this.host.surveyCardHistory(card.key);
        if (history.active) dedupedIDs.push(history.active);
        else {
          if (history.closed !== card.reopens || card.reopens !== undefined && !card.detail.includes(`Reopened from hub task ${card.reopens}: ${card.reopenReason}`)) return surveyInputFailure();
          createdIDs.push(this.host.propose(HUB, { title: card.title, detail: card.detail, class: card.class, backlog: true, ...(card.refs ? { refs: card.refs } : {}), ...(card.signals ? { signals: card.signals } : {}) }).id);
        }
      }
      for (const row of merged.values()) {
        const prior = existing.find(old => old.finding.id === row.finding.id), body = JSON.stringify(row);
        if (Buffer.byteLength(body) > SURVEY_STORE_BYTES) return surveyInputFailure();
        if (!prior || JSON.stringify(prior) !== body) this.store.taskWrite(() => this.store.db.query("INSERT INTO advisor_survey_findings(survey,finding_id,body,body_sha256) VALUES(?,?,?,?) ON CONFLICT(survey,finding_id) DO UPDATE SET body=excluded.body,body_sha256=excluded.body_sha256").run(id, row.finding.id, body, surveyHash(body)));
      }
      if (given.withheld && !survey.withheld) this.store.taskWrite(() => this.store.db.query("UPDATE advisor_surveys SET withheld=1 WHERE id=?").run(id));
      return { createdIDs, dedupedIDs, already: this.store.statusRevision() === revision };
    });
  }

  hasSurveyState(): boolean {
    return !!(this.store.db.query("SELECT EXISTS(SELECT 1 FROM advisor_surveys UNION ALL SELECT 1 FROM advisor_survey_findings UNION ALL SELECT 1 FROM considered_findings) AS present").get() as { present: number }).present;
  }

  hasSpecReadbacksState(): boolean {
    return !!(this.store.db.query("SELECT EXISTS(SELECT 1 FROM spec_readbacks) AS present").get() as { present: number }).present;
  }

  /** Stream validated read-back rows into recovery proof; output never carries issue text or a report body. */
  specReadbackIntegrity(): { readbacks: number; digest: string } {
    try { return this.store.db.transaction(() => {
      const digest = createHash("sha256"); let readbacks = 0;
      for (const key of this.store.db.query("SELECT id FROM spec_readbacks ORDER BY id").iterate() as Iterable<{ id: number }>) {
        const row = this.host.readback(key.id); if (!row) return readbackStorageFailure();
        digest.update(JSON.stringify({ readback: row })); readbacks++;
      }
      const count = this.store.db.query("SELECT COUNT(*) AS count FROM spec_readbacks").get() as { count: number };
      if (count.count !== readbacks) return readbackStorageFailure();
      return { readbacks, digest: digest.digest("hex") };
    })(); } catch { return readbackStorageFailure(); }
  }

  /** Stream bounded validated private rows into recovery proof; output never includes finding or ledger text. */
  surveyIntegrity(): { surveys: number; findings: number; considered: number; digest: string } {
    try { return this.store.db.transaction(() => {
      const digest = createHash("sha256"); let surveys = 0, findings = 0, considered = 0;
      for (const key of this.store.db.query("SELECT id FROM advisor_surveys ORDER BY id").iterate() as Iterable<{ id: number }>) {
        const row = this.host.survey(key.id); if (!row) return surveyStorageFailure();
        const task = this.host.get(row.task); if (!task || task.created !== row.taskCreated) return surveyStorageFailure();
        digest.update(JSON.stringify({ survey: row })); surveys++;
        const candidates = this.host.surveyFindings(row.id);
        parseSurveyFindings(candidates.map(candidate => candidate.finding));
        parseSurveyVetDecisions(candidates.flatMap(candidate => candidate.decision ? [candidate.decision] : []));
        for (const candidate of candidates) { digest.update(JSON.stringify({ survey: row.id, candidate })); findings++; }
      }
      const count = this.store.db.query("SELECT COUNT(*) AS count FROM advisor_survey_findings").get() as { count: number };
      if (count.count !== findings) return surveyStorageFailure();
      const query = `SELECT id,CASE WHEN length(CAST(repo AS BLOB))<=1024 THEN repo END AS repo,CASE WHEN length(CAST(finding_id AS BLOB))<=96 THEN finding_id END AS finding_id,
        CASE WHEN length(CAST(pass AS BLOB))<=16 THEN pass END AS pass,CASE WHEN length(CAST(kind AS BLOB))<=16 THEN kind END AS kind,
        CASE WHEN length(CAST(body AS BLOB))<=${SURVEY_STORE_BYTES} THEN body END AS body,CASE WHEN length(CAST(body_sha256 AS BLOB))=64 THEN body_sha256 END AS body_sha256,
        CASE WHEN length(CAST(prior_ids AS BLOB))<=${SURVEY_STORE_BYTES} THEN prior_ids END AS prior_ids,CASE WHEN length(CAST(replay_key AS BLOB))=64 THEN replay_key END AS replay_key,withheld FROM considered_findings ORDER BY id`;
      for (const row of this.store.db.query(query).iterate() as Iterable<{ id: number; repo: string; finding_id: string; pass: string; kind: string; body: string | null; body_sha256: string; prior_ids: string | null; replay_key: string; withheld: number }>) {
        if (!row.body || surveyHash(row.body) !== row.body_sha256 || typeof row.prior_ids !== "string" || row.withheld !== 0 && row.withheld !== 1 || row.kind !== "rejected" && row.kind !== "reconsidered") return surveyStorageFailure();
        const entry = parseConsideredEntry(JSON.parse(row.body)), prior = surveyArray(JSON.parse(row.prior_ids), SURVEY_STORE_LIMIT).map(value => surveyInteger(value));
        const { withheld: _private, ...identity } = entry, task = this.host.get(entry.source.task);
        if (!task || task.created !== entry.source.created || entry.repo !== row.repo || entry.id !== row.finding_id || entry.pass !== row.pass
          || new Set(prior).size !== prior.length || prior.some(id => id >= row.id) || row.kind === "rejected" && prior.length || row.kind === "reconsidered" && !prior.length
          || surveyHash(JSON.stringify({ kind: row.kind, entry: identity, prior })) !== row.replay_key) return surveyStorageFailure();
        for (const id of prior) {
          const parent = this.store.db.query("SELECT id FROM considered_findings WHERE id=? AND repo=? AND finding_id=? AND pass=? AND kind='rejected'").get(id, row.repo, row.finding_id, row.pass);
          if (!parent) return surveyStorageFailure();
        }
        digest.update(JSON.stringify({ id: row.id, kind: row.kind, entry, prior, withheld: row.withheld })); considered++;
      }
      return { surveys, findings, considered, digest: digest.digest("hex") };
    })(); } catch { return surveyStorageFailure(); }
  }
}
