// #1830 S4a: the advisor survey methods of `Tasks`, moved whole. `Tasks` builds one `SurveyDomain` with its deps and an explicit host (the callbacks the moved bodies reach), keeps a one-line
// delegating method for each member it or the other domain still uses, and stays the only board writer: every board write here runs inside a `Tasks` callback or a host
// method. No module-level state: the counters and flags live on the instance. Never imported by adapters, tools or the CLI.
import { SURVEY_FOCUS, SURVEY_LIMITS, parseSurveyFindings, parseSurveyVetDecisions, publicSurveyFinding, surveyBrief, surveyFindingKey, surveyObject, surveyInputAt, surveyInputProblem, type SurveyFinding, type SurveyFocus, type SurveyPass } from "./advisor-survey.ts";
import { type ConsideredEntry } from "./considered-findings.ts";
import type { StoredSurvey, SurveyPreparedCard } from "./board.ts";
import { type GitHubSource } from "./github-import.ts";
import { type ReviewFinding } from "./review-findings.ts";
import { HOST_ROADMAP_DRAFT, type Task, type TaskPlan, type TaskRefs } from "./board.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { PiiVerdict } from "./inference.ts";
import { detectSignals } from "./routing.ts";
import { TaskRepositories } from "./task-repository.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { TasksDeps } from "./tasks.ts";

/** What the moved methods call back into `Tasks` for: each member is the `Tasks` member of that name, unchanged. */
export interface SurveyHost {
  configuredManualConductor(by: PeerId): boolean;
  consideredBefore(task: Task, finding: Pick<ReviewFinding, "id" | "pass" | "path"> | SurveyFinding, ref?: string, readChanges?: (entryRef?: string) => string[] | undefined): { rejectedBefore: boolean; change: "none" | "unchanged" | "changed" | "unknown"; suppressed: boolean };
  consideredBrief(repo: string, ref?: string, scope?: readonly string[]): string;
  consideredChanges(repo: string, ref?: string): (entryRef?: string) => string[] | undefined;
  consideredDetails(repo: string, id: string, pass: SurveyPass, ref?: string, readChanges?: (entryRef?: string) => string[] | undefined): { complete: boolean; change: "unchanged" | "changed" | "unknown"; items: { id: string; reason?: string; change: "unchanged" | "changed" | "unknown"; withheld?: true }[] };
  readonly incomingBacklog: Set<number>;
  isConfiguredPlanner(peer: PeerId): boolean;
  readonly isPii: (task: Pick<Task, "signals">) => boolean;
  need(id: unknown, open?: boolean, preEffect?: boolean, allowBacklog?: boolean): Task;
  observerExcluded(by: PeerId): boolean;
  propose(by: PeerId, input: { title?: string; detail?: string; class?: string; role?: unknown; reason?: unknown; refs?: TaskRefs; plan?: TaskPlan; owner?: PeerId; after?: unknown; urgent?: unknown; needs_network?: unknown; needs_worktree?: unknown; backlog?: unknown; draft?: unknown; goal?: unknown; [HOST_ROADMAP_DRAFT]?: unknown }, external?: GitHubSource, created?: () => void, fence?: () => string | undefined, hostCreatedHook?: (task: Task) => void): Promise<Task>;
  readonly publicMetadataText: (text: string) => boolean;
  releaseNotice(line: string, run?: () => unknown): void;
  readonly repositories: TaskRepositories;
  requestCheck(by: PeerId, fence?: () => string | undefined): () => void;
  reviewObserverTurn(by: PeerId, task?: number): boolean;
  screenCall(text: string): Promise<PiiVerdict>;
  readonly screenOn: () => boolean;
  signalsFor(task: Pick<Task, "title" | "detail" | "refs"> & { plan?: TaskPlan }, routing?: ReturnType<TasksDeps["routing"]>): ReturnType<typeof detectSignals>;
  studyHold(): string | undefined;
  studyNumber(value: unknown, field: string): number;
  studyWrite<T>(write: () => Promise<T>): Promise<T>;
}

export class SurveyDomain {
  constructor(private readonly d: TasksDeps, private readonly host: SurveyHost) {}

  private surveyToolInput<T>(command: "start" | "report", field: string, rule: string, read: () => T): T {
    try { return surveyInputAt(field, rule, read); } catch (error) {
      const problem = surveyInputProblem(error) ?? { field, rule };
      const next = command === "report" ? "fix that field and resend hub_survey_report; tool description lists shape"
        : "fix that field and resend ahub sdlc survey start; ahub help sdlc survey lists shape";
      throw new PreEffectToolRefusal(`${problem.field}: ${problem.rule}; ${next}`);
    }
  }

  private surveyStarting = false;

  private surveyAdmit(by: PeerId, check: () => void): void {
    check();
    if ((this.d.sdlc?.config().mode ?? "off") === "off") throw new PreEffectToolRefusal("advisor surveys require lifecycle advise or enforce");
    if (this.d.privateTurn?.(by) || this.d.reviewOnly?.(by) || this.d.requestAuthority?.(by)) throw new PreEffectToolRefusal("advisor surveys are unavailable in private or child sessions");
    const held = this.host.studyHold(); if (held) throw new PreEffectToolRefusal(held);
  }

  private surveyTask(by: PeerId, id: unknown, write = false): { task: Task; survey: StoredSurvey } {
    const task = this.host.need(this.host.studyNumber(id, "survey task")), survey = this.d.board.surveyOfTask(task.id, task.created);
    if (!survey || survey.repo !== this.host.repositories.scope({}).key || this.host.repositories.scope(task.refs).key !== survey.repo) throw new PreEffectToolRefusal("survey is unavailable in this project");
    const owner = task.owner === by && this.d.bus.isRostered(by) && this.host.isConfiguredPlanner(by);
    const reviewer = task.reviewer === by && this.d.bus.isRostered(by) && !!this.d.roles?.[by]?.includes("reviewer");
    if (write ? !owner || task.state !== "in_progress" : by !== USER && !owner && !reviewer && !(this.host.configuredManualConductor(by) && this.d.bus.isRostered(by)))
      throw new PreEffectToolRefusal("survey reporting requires its assigned in-progress planner; readback requires its owner, reviewer, person or current conductor");
    return { task, survey };
  }

  surveyPrivate(task: Task, by?: PeerId): boolean {
    return this.host.isPii(task) || task.signals.includes("pii") || task.signals.includes("pii_path") || !!(by && this.d.privateTurn?.(by));
  }

  /** The existing task routing chooses one planner; no worker, scanner, issue or fix is launched. */
  async surveyStart(by: PeerId, input: unknown = {}, fence?: () => string | undefined): Promise<{ task: number; survey: number; ref: string; focus?: SurveyFocus }> {
    const fields = this.surveyToolInput("start", "start", "must be a closed object with optional focus", () => surveyObject(input, ["focus"])), focus = fields.focus;
    if (focus !== undefined && (typeof focus !== "string" || !(SURVEY_FOCUS as readonly string[]).includes(focus))) this.surveyToolInput("start", "focus", "must be bugs, tests, debt, deps, dx or docs", () => { throw new Error("invalid bounded survey data"); });
    const check = this.host.requestCheck(by, fence), authority = () => {
      this.surveyAdmit(by, check);
      if (by !== USER && !(this.host.configuredManualConductor(by) && this.d.bus.isRostered(by))) throw new PreEffectToolRefusal("only the person or current unique conductor may start a survey");
    };
    authority();
    if (this.host.observerExcluded(by) || this.host.reviewObserverTurn(by)) throw new PreEffectToolRefusal("survey start is unavailable from observer material");
    if (this.surveyStarting) throw new PreEffectToolRefusal("a survey is already starting");
    const repo = this.host.repositories.scope({}).key, source = this.d.auditSource;
    if (!source) throw new PreEffectToolRefusal("survey source unavailable; start the hub from the project checkout");
    const ref = source.head();
    if (!ref || !/^[a-f0-9]{40}$/.test(ref) || source.resolve(ref) !== ref) throw new PreEffectToolRefusal("survey commit unavailable; select a checkout with a readable commit");
    if (this.d.board.surveyOpen(repo)) throw new PreEffectToolRefusal("a survey is already open; finish or cancel it first");
    const brief = `${surveyBrief({ ...(focus === undefined ? {} : { focus: focus as SurveyFocus }) })}\nPinned source commit: ${ref}\nRead this exact commit, including during vetting. Findings are declarations, never host proof of independent source review.\nSubmit candidates with hub_survey_report {id: <this task>, findings: [...]}; explicit vet decisions use vet: [...].\n${this.host.consideredBrief(repo, ref)}`;
    if (!this.host.publicMetadataText(brief)) throw new PreEffectToolRefusal("survey brief is not public");
    this.surveyStarting = true;
    try { return await this.host.studyWrite(async () => {
      const guard = () => { authority(); if (this.d.auditSource !== source || this.host.repositories.scope({}).key !== repo || this.d.board.surveyOpen(repo)) throw new PreEffectToolRefusal("survey source or open-survey admission changed"); };
      guard();
      let surveyID: number | undefined;
      const task = await this.host.propose(by, { title: `Advisor survey${focus ? ` (${focus})` : ""} at ${ref.slice(0, 12)}`, detail: brief, class: "plan" }, undefined, undefined,
        () => { guard(); return undefined; }, created => {
          if (this.surveyPrivate(created, by)) throw new PreEffectToolRefusal("survey brief privacy was not cleared");
          surveyID = this.d.board.surveyCreate({ task: created.id, taskCreated: created.created, repo, ref, ...(focus === undefined ? {} : { focus: focus as SurveyFocus }), by, at: this.d.now?.() ?? Date.now() });
        });
      return { task: task.id, survey: surveyID!, ref, ...(focus === undefined ? {} : { focus: focus as SurveyFocus }) };
    }); } finally { this.surveyStarting = false; }
  }

  surveyShow(by: PeerId, id: unknown) {
    const check = this.host.requestCheck(by); this.surveyAdmit(by, check);
    const { task, survey } = this.surveyTask(by, id);
    if (this.surveyPrivate(task, by)) return { task: task.id, status: "private" as const };
    const revision = this.d.board.statusRevision(), policy = JSON.stringify([this.d.roles, this.d.routing(), this.d.piiPaths]);
    const full = by === USER || this.d.bus.isRostered(by) && (task.owner === by && this.host.isConfiguredPlanner(by) || task.reviewer === by && !!this.d.roles?.[by]?.includes("reviewer"));
    const stored = this.d.board.surveyFindings(survey.id), changes = this.host.consideredChanges(survey.repo, survey.ref);
    if (stored.some(row => !this.host.publicMetadataText(JSON.stringify(row.finding)) || this.host.signalsFor({ title: row.finding.id, detail: JSON.stringify(row.finding), refs: { paths: row.finding.paths } }).some(signal => signal === "pii" || signal === "pii_path"))) return { task: task.id, status: "private" as const };
    const items = stored.map(row => {
      const finding = full ? row.finding : publicSurveyFinding(row.finding), before = this.host.consideredBefore(task, row.finding, survey.ref, changes);
      const details = this.host.consideredDetails(survey.repo, row.finding.id, row.finding.pass, survey.ref, changes);
      return { ...finding, ...(row.decision ? { verdict: row.decision.verdict } : {}), ...before, rejected: details.items, rejectedComplete: details.complete };
    });
    this.surveyAdmit(by, check);
    const now = this.surveyTask(by, id);
    if (this.surveyPrivate(now.task, by)) return { task: task.id, status: "private" as const };
    if (this.d.board.statusRevision() !== revision || now.task.history.length !== task.history.length || JSON.stringify([this.d.roles, this.d.routing(), this.d.piiPaths]) !== policy) throw new PreEffectToolRefusal("survey changed during readback; reload before reading");
    return { task: task.id, survey: survey.id, ref: survey.ref, ...(survey.focus ? { focus: survey.focus } : {}), status: "available" as const, items };
  }

  async surveyReport(by: PeerId, input: unknown, fence?: () => string | undefined) {
    const fields = this.surveyToolInput("report", "report", "must be a closed object with id and findings, vet or show", () => surveyObject(input, ["id", "findings", "vet", "show"]));
    this.surveyToolInput("report", "id", "must be a positive integer survey task id", () => { if (!Number.isSafeInteger(fields.id) || (fields.id as number) < 1) throw new Error("invalid bounded survey data"); });
    this.surveyToolInput("report", "show", "must be true for read-only show and cannot include findings or vet decisions", () => {
      if (fields.show !== undefined && fields.show !== true || fields.show && (fields.findings !== undefined || fields.vet !== undefined)) throw new Error("invalid bounded survey data");
    });
    if (fields.show) { this.host.requestCheck(by, fence)(); return this.surveyShow(by, fields.id); }
    const findings = fields.findings === undefined ? [] : this.surveyToolInput("report", "findings", "must match the documented finding array", () => parseSurveyFindings(fields.findings));
    const decisions = fields.vet === undefined ? [] : this.surveyToolInput("report", "vet", "must match the documented vet array", () => parseSurveyVetDecisions(fields.vet));
    const check = this.host.requestCheck(by, fence), guard = () => { this.surveyAdmit(by, check); return this.surveyTask(by, fields.id, true); };
    const initial = guard();
    if (this.surveyPrivate(initial.task, by) || this.host.observerExcluded(by) || this.host.reviewObserverTurn(by)) throw new PreEffectToolRefusal("survey writes unavailable during private or observer work");
    if (!findings.length && !decisions.length) throw new PreEffectToolRefusal("report: needs findings or explicit vet decisions; fix that field and resend hub_survey_report; tool description lists shape");
    const observerExcluded = this.host.observerExcluded(by); // Capture before any awaited screen; never forward observer material.
    if (observerExcluded) throw new PreEffectToolRefusal("survey observer input is unavailable");
    return this.host.studyWrite(async () => {
      const { task, survey } = guard(), boardRevision = this.d.board.statusRevision(), policy = JSON.stringify([this.d.sdlc?.config().mode, this.d.roles, this.d.routing(), this.d.piiPaths]);
      const current = () => {
        const now = guard();
        if (now.task.created !== task.created || now.task.history.length !== task.history.length || now.task.owner !== task.owner || this.surveyPrivate(now.task, by)
          || this.d.board.statusRevision() !== boardRevision || JSON.stringify([this.d.sdlc?.config().mode, this.d.roles, this.d.routing(), this.d.piiPaths]) !== policy) throw new PreEffectToolRefusal("survey authority, privacy or policy changed; reload before reporting");
      };
      const existing = this.d.board.surveyFindings(survey.id), merged = new Map(existing.map(row => [row.finding.id, row.finding]));
      for (const finding of findings) { const prior = merged.get(finding.id); if (prior && JSON.stringify(prior) !== JSON.stringify(finding)) throw new PreEffectToolRefusal("findings[].id: survey candidate id already records different content; fix that field and resend hub_survey_report; tool description lists shape"); merged.set(finding.id, finding); }
      const text = JSON.stringify({ findings: this.surveyToolInput("report", "findings", "combined findings must remain within the documented bounds", () => parseSurveyFindings([...merged.values()])), decisions });
      if (!this.host.publicMetadataText(text)) throw new PreEffectToolRefusal("survey metadata was not cleared as public");
      if (this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear") throw new PreEffectToolRefusal("survey metadata privacy screening was unavailable or refused");
      current();
      const changes = this.host.consideredChanges(survey.repo, survey.ref);
      const cards: SurveyPreparedCard[] = [], rejections: ConsideredEntry[] = [], reconsiderations: ConsideredEntry[] = [];
      const items: { id: string; rejectedBefore: boolean; change: "none" | "unchanged" | "changed" | "unknown"; suppressed: boolean }[] = [];
      for (const decision of decisions) {
        const finding = merged.get(decision.id); if (!finding) throw new PreEffectToolRefusal("vet[].id: vet decision names an unknown survey candidate; fix that field and resend hub_survey_report; tool description lists shape");
        const before = this.host.consideredBefore(task, finding, survey.ref, changes); items.push({ id: finding.id, ...before });
        const entry = (reason: string): ConsideredEntry => ({ repo: survey.repo, id: finding.id, pass: finding.pass, paths: finding.paths, reason, ref: survey.ref,
          source: { task: task.id, created: task.created, kind: "survey" }, ...(finding.pass === "security" ? { withheld: true } : {}) });
        if (decision.verdict === "rejected") { rejections.push(entry(decision.reason!)); continue; }
        if (before.suppressed && !decision.reason) continue;
        if (before.rejectedBefore && decision.reason) reconsiderations.push(entry(decision.reason));
        const key = surveyFindingKey(survey.repo, finding.pass, finding.id), security = finding.pass === "security";
        const history = this.d.board.surveyCardHistory(key), reopens = history.active ? undefined : history.closed;
        current();
        const reopenReason = security ? "explicit current vet; security details remain in the authorized survey"
          : decision.reason ?? (before.change === "changed" ? "affected paths changed since the recorded rejection" : "explicit current vet; no applicable rejected finding remains");
        const reopening = reopens === undefined ? {} : { reopens, reopenReason };
        const draft = { title: security ? `Survey security finding ${finding.id}` : `Survey ${finding.confidence}: ${finding.id}`,
          detail: `${key}\nSource survey task ${task.id} at ${survey.ref}.\n${finding.confidence === "low" ? "Read-only investigation. Do not edit files or execute a fix." : "Prepare a backlog plan. Do not execute a fix."}${security ? "\nSecurity details withheld; read the source survey with authorized task access." : `\nEvidence: ${finding.evidence}\nImpact: ${finding.impact}\nEffort: ${finding.effort}\nRisk: ${finding.risk}\nFix sketch: ${finding.fix_sketch}`}${reopens === undefined ? "" : `\nReopened from hub task ${reopens}: ${reopenReason}`}`,
          refs: security ? {} : { paths: finding.paths } };
        if (Buffer.byteLength(draft.detail) > SURVEY_LIMITS.cardBytes) throw new PreEffectToolRefusal("survey card exceeds its detail bound; shorten the finding or reconsideration reason");
        const signals = this.host.signalsFor(draft);
        if (this.host.isPii({ signals }) || signals.includes("pii") || signals.includes("pii_path") || !this.host.publicMetadataText(JSON.stringify(draft))) throw new PreEffectToolRefusal("survey candidate card is not public");
        if (this.host.screenOn() && (await this.host.screenCall(JSON.stringify(draft))).label !== "clear") throw new PreEffectToolRefusal("survey card privacy screening was unavailable or refused");
        current(); cards.push({ id: finding.id, key, ...draft, class: finding.confidence === "low" ? "triage" : "plan", signals, ...reopening });
      }
      current();
      const result = this.d.board.surveyApply(survey.id, { findings, decisions, by, at: this.d.now?.() ?? Date.now(), cards, rejections, reconsiderations },
        { boardRevision, taskCreated: task.created, taskFlowRevision: task.history.length, owner: task.owner! });
      for (const id of result.createdIDs) this.host.incomingBacklog.add(id);
      this.host.releaseNotice(`survey task ${task.id}: ${result.createdIDs.length} backlog candidates created`);
      return { task: task.id, survey: survey.id, status: "recorded" as const, ...result, items };
    });
  }
}
