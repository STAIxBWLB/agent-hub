// #1830 S4b: the roadmap and milestone methods of `Tasks` that read, edit, export, check and sync the milestone tree, moved whole. `Tasks` builds one `RoadmapDomain` with its deps and an explicit host (the callbacks the moved
// bodies reach), keeps a one-line delegating method for each member it, the planning half (`tasks-roadmap-plan.ts`) or a caller still uses, and stays the only board writer. No module-level state: the spec cache lives on the instance.
import { instructedHistory } from "./instructed-exact.ts";
import { parseMilestoneInput, parseMilestonePatch, milestoneId, milestoneRevision, milestoneLinkRef, githubRepo, specAckSinceEpoch, MILESTONE_STATES, type Milestone, type MilestoneLinkKind, type MilestonePatch, type MilestoneState } from "./roadmap.ts";
import { milestoneViews, type MilestoneView, type RoadmapSnapshot } from "./roadmap-view.ts";
import { type MirrorScope, readMirrorSnapshot, planRoadmapMirror, recoverMirrorBinding } from "./roadmap-sync.ts";
import { roadmapExport } from "./roadmap-export.ts";
import { issueStateMap, roadmapIssueStates } from "./roadmap-issue-states.ts";
import { checkRoadmap, type DriftMilestone, type RoadmapDrift } from "./roadmap-check.ts";
import { withTree, type ReadyToClose, type TreeRollup } from "./roadmap-unplaced.ts";
import { createHash } from "node:crypto";
import { matchesPolicy } from "./path-policy.ts";
import { DeliverableRefusal, readGuardedDeliverable } from "./deliverable-files.ts";
import { TASK_REASONS, type TaskReason, isClosedTaskState, type TaskRefs } from "./board.ts";
import { HUB, USER, type PeerId } from "./envelope.ts";
import { githubOriginRepository } from "./task-repository.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type SpecsCheckReport, type SpecsCoverReport } from "./specs.ts";
import { sdlcGh, type SdlcGh } from "./sdlc.ts";
import type { Task, TaskPlan, SpecTaskReport } from "./board.ts";
import type { GitHubSource } from "./github-import.ts";
import type { PiiVerdict } from "./inference.ts";
import type { TaskRepositories } from "./task-repository.ts";
import type { Tasks, TasksDeps } from "./tasks.ts";

/** #1738: how long one working-tree spec check serves the roadmap snapshot when the repository state cannot be read. */
const ROADMAP_SPECS_REUSE_MS = 60_000;
/** #2113: how long it serves while HEAD, the index and the specs config are unchanged. */
const ROADMAP_SPECS_KEYED_MS = 60 * 60_000;
/** #1647: how many overlapping paths a parallel-sibling refusal names, so the text stays one line. */
const PARALLEL_PATHS_NAMED = 5;

/** What the moved methods call back into `Tasks` for: each member is the `Tasks` member of that name, unchanged. */
export interface RoadmapHost {
  configuredManualConductor(by: PeerId): boolean;
  currentSpecReport(task: Task): SpecTaskReport | undefined;
  isConfiguredPlanner(peer: PeerId): boolean;
  readonly isPii: (task: Pick<Task, "signals">) => boolean;
  observerExcluded(by: PeerId): boolean;
  planIssueIdentity(task: Task): { repo: string; issue: number } | undefined;
  readonly publicMetadataText: (text: string) => boolean;
  readonly repositories: TaskRepositories;
  requestCheck(by: PeerId, fence?: () => string | undefined): () => void;
  requireLocalTaskPeer(peer: unknown): void;
  reviewObserverTurn(by: PeerId, task?: number): boolean;
  samePlace(a: string, b: string): boolean;
  screenCall(text: string): Promise<PiiVerdict>;
  readonly screenOn: () => boolean;
}

export class RoadmapDomain {
  constructor(private readonly d: TasksDeps, private readonly host: RoadmapHost) {}
  roadmapReadAuthority(by: PeerId): void {
    this.host.requireLocalTaskPeer(by);
    if (this.d.privateTurn?.(by) || this.host.observerExcluded(by) || this.host.reviewObserverTurn(by)) throw new PreEffectToolRefusal("roadmap is unavailable during private or review-observer input; use ahub roadmap list after that turn");
  }

  roadmapWriteAuthority(by: PeerId): () => void {
    const check = this.host.requestCheck(by, () => this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError ? "roadmap writes are held by recovery, shutdown or storage; retry ahub roadmap list after recovery" : undefined);
    const current = () => {
      check(); this.roadmapReadAuthority(by);
      if (by !== USER && (!this.d.bus.isRostered(by) || !this.host.isConfiguredPlanner(by) && !this.host.configuredManualConductor(by)))
        throw new PreEffectToolRefusal("roadmap writes require a configured planner or the unique conductor; ask the person to run ahub roadmap");
    };
    current(); return current;
  }

  roadmapParsed<T>(read: () => T): T {
    try { return read(); }
    catch (error) { throw new PreEffectToolRefusal(`${error instanceof Error ? error.message : "invalid roadmap input"}; check ahub roadmap show and correct the fields`); }
  }

  roadmapCurrent(id: unknown, state?: MilestoneState): Milestone {
    const row = this.d.board.milestone(this.roadmapParsed(() => milestoneId(id)));
    if (!row) throw new PreEffectToolRefusal("roadmap milestone does not exist; use ahub roadmap list");
    if (["done", "dropped"].includes(row.state) && state !== row.state) throw new PreEffectToolRefusal("a settled milestone is final; create new work with ahub roadmap new");
    return row;
  }

  roadmapStateAuthority(by: PeerId, state: MilestoneState | undefined): void {
    if (state !== undefined && !(MILESTONE_STATES as readonly string[]).includes(state)) throw new PreEffectToolRefusal("invalid milestone state; use proposed, planned, active, done or dropped with ahub roadmap state");
    if (by !== USER && (state === "done" || state === "dropped")) throw new PreEffectToolRefusal("done and dropped require the person; ask them to run ahub roadmap state");
  }

  roadmapTextCurrent(fields: MilestonePatch): string {
    const text = [fields.title, fields.outcome].filter((value): value is string => value !== undefined).join("\n");
    if (text && !this.host.publicMetadataText(text))
      throw new PreEffectToolRefusal("milestone text was not cleared for public planning; remove private content before ahub roadmap new or edit");
    return text;
  }

  async roadmapScreen(fields: MilestonePatch): Promise<void> {
    const text = this.roadmapTextCurrent(fields);
    if (text && this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear")
      throw new PreEffectToolRefusal("milestone text was not cleared for public planning; remove private content before ahub roadmap new or edit");
    this.roadmapTextCurrent(fields);
  }

  roadmapResult(by: PeerId, id: number): MilestoneView {
    try { return this.milestoneShow(by, id); }
    catch { throw new Error("roadmap operation finished but public readback is unavailable; inspect ahub roadmap show before retrying"); }
  }

  async milestoneNew(by: PeerId, raw: unknown): Promise<MilestoneView> {
    const current = this.roadmapWriteAuthority(by), fields = this.roadmapParsed(() => parseMilestoneInput(raw));
    this.roadmapStateAuthority(by, fields.state);
    await this.roadmapScreen(fields); current(); this.roadmapStateAuthority(by, fields.state); this.roadmapTextCurrent(fields);
    const row = this.d.board.newMilestone(fields, by, this.d.now?.() ?? Date.now());
    return this.roadmapResult(by, row.id);
  }

  async milestoneEdit(by: PeerId, id: number, revision: number, raw: unknown): Promise<MilestoneView> {
    const current = this.roadmapWriteAuthority(by), fields = this.roadmapParsed(() => parseMilestonePatch(raw));
    this.roadmapParsed(() => milestoneRevision(revision)); this.roadmapStateAuthority(by, fields.state);
    const validate = () => {
      current(); this.roadmapStateAuthority(by, fields.state);
      const row = this.roadmapCurrent(id);
      if (row.revision !== revision) throw new PreEffectToolRefusal("roadmap revision changed; reload ahub roadmap show before editing");
      return row;
    };
    validate(); await this.roadmapScreen(fields); const row = validate(); this.roadmapTextCurrent(fields);
    if (Object.entries(fields).every(([key, value]) => row[key as keyof Milestone] === value)) return this.milestoneShow(by, id);
    this.d.board.updateMilestone(id, fields, revision, { by, at: this.d.now?.() ?? Date.now(), event: "edited", fields: Object.keys(fields) });
    return this.roadmapResult(by, id);
  }

  milestoneLink(by: PeerId, id: number, kind: MilestoneLinkKind, raw: string): MilestoneView {
    this.roadmapWriteAuthority(by);
    const row = this.roadmapCurrent(id), ref = this.roadmapParsed(() => milestoneLinkRef(kind, raw));
    if (!this.host.publicMetadataText(ref)) throw new PreEffectToolRefusal("roadmap reference is private; use a public reference with ahub roadmap link");
    if (kind === "task" && !this.d.board.get(Number(ref)) || kind === "release" && !this.d.board.release(Number(ref)))
      throw new PreEffectToolRefusal("roadmap target does not exist; inspect ahub board or ahub release list before linking");
    this.d.board.linkMilestone(id, kind, ref, by, row.revision, this.d.now?.() ?? Date.now());
    return this.roadmapResult(by, id);
  }

  milestoneUnlink(by: PeerId, id: number, kind: MilestoneLinkKind, raw: string): MilestoneView {
    this.roadmapWriteAuthority(by);
    const row = this.roadmapCurrent(id), ref = this.roadmapParsed(() => milestoneLinkRef(kind, raw));
    this.d.board.unlinkMilestone(id, kind, ref, by, row.revision, this.d.now?.() ?? Date.now());
    return this.roadmapResult(by, id);
  }

  milestoneOrder(by: PeerId, id: number, order: number): MilestoneView {
    this.roadmapWriteAuthority(by);
    const row = this.roadmapCurrent(id), fields = this.roadmapParsed(() => parseMilestonePatch({ order }));
    if (row.order !== order) this.d.board.updateMilestone(id, fields, row.revision, { by, at: this.d.now?.() ?? Date.now(), event: "ordered", fields: ["order"] });
    return this.roadmapResult(by, id);
  }

  milestoneState(by: PeerId, id: number, state: MilestoneState): MilestoneView {
    this.roadmapWriteAuthority(by); this.roadmapStateAuthority(by, state);
    this.roadmapParsed(() => parseMilestonePatch({ state }));
    const row = this.roadmapCurrent(id, state);
    // #1622 family 4: an instructed person verdict records the same three provenance keys task history does, for done and dropped only.
    const instruction = by === USER && (state === "done" || state === "dropped") ? instructedHistory(by) : {};
    if (row.state !== state) this.d.board.updateMilestone(id, { state }, row.revision, { by, at: this.d.now?.() ?? Date.now(), event: "state", fields: ["state"], ...instruction });
    return this.roadmapResult(by, id);
  }

  /** #1738: the hub's own roadmap pass (the five-minute sweep and each task change's notice) runs milestoneList several times (the sweep, roadmapNotify, roadmapCheck and each
   * finding's recheck), and a working-tree spec check runs one synchronous git per spec path, so hub reads reuse one check for ROADMAP_SPECS_REUSE_MS. A thrown check is not
   * kept. Reads by the person and peers, and explicit `specs check`, stay uncached.
   * #2113: a minute never spanned the five-minute sweep, so every sweep paid a full check (about 1000 git calls, 2.5 s on this repository). The check is now kept while
   * the repository key (`specsState`) is unchanged, for at most ROADMAP_SPECS_KEYED_MS; without a key, or for a report with errors, truncated or
   * missing (retried on a later sweep), the minute window still applies.
   * ponytail: an unstaged edit in the daemon's checkout shows up within the hour backstop; run the check off the event loop if that ever matters. */
  roadmapSpecs: { at: number; key: string | undefined; report: SpecsCheckReport | SpecsCoverReport | undefined } | undefined;
  roadmapSpecsCheck(): SpecsCheckReport | SpecsCoverReport | undefined {
    const now = this.d.now?.() ?? Date.now(), kept = this.roadmapSpecs, key = this.d.specsState?.();
    const clean = kept?.report !== undefined && "freshness" in kept.report && !kept.report.truncated && kept.report.errors === 0;
    const window = key !== undefined && clean ? ROADMAP_SPECS_KEYED_MS : ROADMAP_SPECS_REUSE_MS;
    if (kept && kept.key === key && now >= kept.at && now - kept.at < window) return kept.report;
    const report = this.d.specsRead?.("check", []);
    this.roadmapSpecs = { at: now, key, report };
    return report;
  }

  roadmapSpecsFor(by: PeerId): SpecsCheckReport | SpecsCoverReport | undefined {
    return by === HUB ? this.roadmapSpecsCheck() : this.d.specsRead?.("check", []);
  }

  roadmapSnapshot(by: PeerId, specs = () => this.roadmapSpecsFor(by)): RoadmapSnapshot {
    let freshness: SpecsCheckReport["freshness"] | undefined;
    try { const report = specs(); if (report && "freshness" in report && !report.truncated && report.errors === 0)
      freshness = report.freshness.filter(row => this.host.publicMetadataText(row.path) && (row.id === undefined || this.host.publicMetadataText(row.id))); } catch { /* unavailable evidence stays unknown */ }
    return { milestones: this.d.board.milestones(), links: this.d.board.milestoneLinks(), tasks: this.d.board.list(), releases: this.d.board.releases(), freshness,
      issueOf: task => { try { const source = this.host.planIssueIdentity(task); return source ? `${source.repo.toLowerCase()}#${source.issue}` : undefined; } catch { return undefined; } },
      privateTask: task => this.host.isPii(task) || task.signals.includes("pii") || task.state === "backlog" && by !== USER && !this.host.isConfiguredPlanner(by),
      publicText: text => this.host.publicMetadataText(text),
    };
  }

  milestoneList(by: PeerId, specs?: () => SpecsCheckReport | SpecsCoverReport | undefined): (MilestoneView & { tree: TreeRollup; readyToClose: ReadyToClose })[] {
    this.roadmapReadAuthority(by);
    const views = withTree(milestoneViews(this.roadmapSnapshot(by, specs)));
    this.roadmapReadAuthority(by); return views;
  }

  milestoneShow(by: PeerId, id: number): MilestoneView {
    this.roadmapParsed(() => milestoneId(id));
    const row = this.milestoneList(by).find(row => row.id === id);
    if (!row) throw new PreEffectToolRefusal("roadmap milestone does not exist; use ahub roadmap list");
    return row;
  }

  /** Host-sampled GitHub authority is never supplied by a tool argument. */
  roadmapRepository(): string {
    const repo = this.roadmapParsed(() => githubRepo(this.d.repository));
    let origin: string | undefined;
    try { origin = this.d.roadmapOrigin ? this.d.roadmapOrigin() : githubOriginRepository(this.d.cwd); } catch { /* unknown is not a trusted origin */ }
    if (!origin || origin.toLowerCase() !== repo) throw new PreEffectToolRefusal("roadmap GitHub origin is unavailable or does not match this project; inspect the local origin before retrying");
    return repo;
  }
  roadmapApplyAuthority(by: PeerId): void {
    this.roadmapReadAuthority(by);
    if (this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError) throw new PreEffectToolRefusal("roadmap writes are held; retry after recovery");
    if (by !== USER && (!(this.d.roadmapConfig?.().github_write === "conductor") || !this.host.configuredManualConductor(by) || !this.d.bus.isRostered(by)))
      throw new PreEffectToolRefusal("GitHub roadmap writes require the person or the configured conductor with roadmap.github_write enabled");
  }

  /** What the scoped mirror read needs: bound milestone numbers, recovery markers and the desired issue numbers of this repository. */
  mirrorScope(repo: string, views: ReturnType<Tasks["milestoneList"]>): MirrorScope {
    const boundNumbers: number[] = [], markers: { marker: string; title: string }[] = [], desired = new Set<number>();
    for (const view of views) {
      const bound = this.d.board.mirrorMilestone(repo, view.id);
      if (bound !== undefined) boundNumbers.push(bound);
      else markers.push({ marker: `<!-- ahub-roadmap:${this.d.project}:${view.id} -->`, title: view.title });
      for (const issue of view.issues) if (issue.ref.startsWith(`${repo}#`)) desired.add(Number(issue.ref.slice(repo.length + 1)));
    }
    return { boundNumbers, markers, desiredIssues: [...desired] };
  }

  roadmapIssueRefs(views: ReturnType<Tasks["milestoneList"]>): Set<string> {
    const refs = new Set<string>();
    for (const view of views) {
      for (const issue of view.issues) refs.add(issue.ref);
      for (const member of view.tasks) {
        const task = this.d.board.get(member.id); if (!task) continue;
        try { const source = this.host.planIssueIdentity(task); if (source && this.host.publicMetadataText(source.repo)) refs.add(`${source.repo.toLowerCase()}#${source.issue}`); } catch { /* ambiguous identity is unknown */ }
      }
    }
    return refs;
  }

  /** Render only screened views. Issue writes require an exact preview and fresh authority. */
  async roadmapExport(by: PeerId, input: { issue?: number; apply?: boolean; confirm?: string } = {}): Promise<{ json: string; markdown: string; fingerprint: string; call?: string[]; applied: boolean }> {
    const check = this.host.requestCheck(by, () => this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError ? "roadmap is held by recovery or storage" : undefined);
    check(); this.roadmapReadAuthority(by);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["issue", "apply", "confirm"].includes(key)) || input.apply !== undefined && typeof input.apply !== "boolean" || input.confirm !== undefined && (typeof input.confirm !== "string" || !/^[a-f0-9]{64}$/.test(input.confirm))) throw new PreEffectToolRefusal("invalid roadmap export options; preview before applying");
    if (input.issue !== undefined) this.roadmapParsed(() => milestoneId(input.issue));
    if (input.apply && input.issue === undefined) throw new PreEffectToolRefusal("roadmap export --apply needs an issue; preview with --issue first");
    if (input.apply) this.roadmapApplyAuthority(by);
    let pinned: { report: SpecsCheckReport | SpecsCoverReport | undefined } | undefined;
    const specs = () => { if (!pinned) { pinned = { report: undefined }; pinned.report = this.roadmapSpecsFor(by); } return pinned.report; };
    let checkedKey = this.roadmapBoardKey(by);
    const views = this.milestoneList(by, specs), refs = this.roadmapIssueRefs(views);
    const evidence = JSON.stringify([views, [...refs]]);
    const privacy = JSON.stringify([this.d.routing(), this.d.piiPaths, this.d.deny]);
    const current = () => {
      check(); this.roadmapReadAuthority(by);
      const key = this.roadmapBoardKey(by);
      const sameViews = () => {
        if (key === checkedKey) return true;
        const latest = this.milestoneList(by, specs);
        return JSON.stringify([latest, [...this.roadmapIssueRefs(latest)]]) === evidence;
      };
      if (JSON.stringify([this.d.routing(), this.d.piiPaths, this.d.deny]) !== privacy || !sameViews())
        throw new PreEffectToolRefusal("roadmap or privacy policy changed while exporting; retry ahub roadmap export");
      checkedKey = key;
    };
    const issueStates = await roadmapIssueStates(refs, this.roadmapGh(), current);
    current();
    const rendered = roadmapExport(views, issueStateMap(issueStates));
    const repo = input.issue === undefined ? undefined : this.roadmapRepository();
    const call = repo === undefined ? undefined : ["api", `repos/${repo}/issues/${input.issue}`, "--hostname", "github.com", "--method", "PATCH", "-f", `body=${rendered.markdown}`];
    const fingerprint = createHash("sha256").update(JSON.stringify({ repo: repo ?? null, issue: input.issue ?? null, markdown: rendered.markdown })).digest("hex");
    if (!input.apply) return { ...rendered, fingerprint, ...(call ? { call } : {}), applied: false };
    if (input.confirm !== fingerprint) throw new PreEffectToolRefusal(`roadmap export preview changed; run ahub roadmap export --issue ${input.issue} and retry with --confirm ${fingerprint}`);
    check(); this.roadmapApplyAuthority(by); if (this.roadmapRepository() !== repo) throw new PreEffectToolRefusal("roadmap GitHub origin changed; preview again");
    let result: Awaited<ReturnType<SdlcGh>>;
    try { result = await this.roadmapGh()(call!, 10_000, undefined, 64 * 1024); }
    catch { throw new Error("roadmap issue update outcome is unknown; inspect the issue before retrying"); }
    if (result.code !== 0) throw new Error("roadmap issue update was not confirmed; inspect the issue before retrying");
    try { current(); this.roadmapApplyAuthority(by); if (this.roadmapRepository() !== repo) throw new Error("changed"); }
    catch { throw new Error("roadmap or authority changed after issue update; inspect the issue and preview again"); }
    return { ...rendered, fingerprint, call, applied: true };
  }

  /** Build drift only from the same screened views and host-owned evidence as roadmap reads. */
  async roadmapCheck(by: PeerId, include?: (finding: RoadmapDrift) => boolean): Promise<ReturnType<typeof checkRoadmap>> {
    const check = this.host.requestCheck(by); check(); this.roadmapReadAuthority(by);
    // #1741: one spec check per roadmap check. current() rebuilds the views before and after every issue read, and an uncached working-tree check is a
    // synchronous git per spec path (about a second on this repository), so it ran up to 200 times per call. A thrown check is kept as unavailable.
    let pinned: { report: SpecsCheckReport | SpecsCoverReport | undefined } | undefined;
    const specs = () => { if (!pinned) { pinned = { report: undefined }; pinned.report = this.roadmapSpecsFor(by); } return pinned.report; };
    const boardKey = () => this.roadmapBoardKey(by);
    let checkedKey = boardKey(); // taken before the views, so a write between the two is compared, not skipped
    const views = this.milestoneList(by, specs), config = this.d.roadmapConfig?.() ?? { github_mirror: false, github_write: "off" as const }, privacy = JSON.stringify([this.d.routing(), this.d.piiPaths, this.d.deny]);
    const snapshot = (rows: typeof views) => JSON.stringify([rows, rows.flatMap(view => view.tasks.map(member => this.d.board.get(member.id)))]);
    const evidence = snapshot(views);
    // #1741: building the views runs issueOf over every board task (a regex scan of its text), about 140 ms on a 1156-task board, and current() runs before
    // and after each issue read. Rebuild only when a task write (statusRevision), a milestone, link or release row, or the caller's planner role (it screens backlog tasks) says the views can differ; config and privacy are compared on every call below.
    const sameViews = () => { const key = boardKey(); if (key === checkedKey) return true; if (snapshot(this.milestoneList(by, specs)) !== evidence) return false; checkedKey = key; return true; };
    const current = () => { check(); this.roadmapReadAuthority(by); if (!sameViews() || JSON.stringify(this.d.roadmapConfig?.() ?? { github_mirror: false, github_write: "off" }) !== JSON.stringify(config) || JSON.stringify([this.d.routing(), this.d.piiPaths, this.d.deny]) !== privacy) throw new PreEffectToolRefusal("roadmap or privacy policy changed while checking; retry ahub roadmap check"); };
    const issueStates = await roadmapIssueStates(this.roadmapIssueRefs(views), this.roadmapGh(), current);
    const rendered = roadmapExport(views, issueStateMap(issueStates)), exportStates: (boolean | undefined)[] = [];
    for (const [path, expected] of [["docs/roadmap.json", rendered.json], ["docs/roadmap.md", rendered.markdown]] as const) {
      try {
        const file = await readGuardedDeliverable(path, { cwd: this.d.cwd, deny: this.d.deny ?? [], private: name => matchesPolicy(this.d.cwd, name, this.d.piiPaths ?? [], true) });
        current(); exportStates.push(Buffer.from(file.data).toString("utf8") === expected);
      } catch (error) { if (error instanceof PreEffectToolRefusal) throw error; exportStates.push(error instanceof DeliverableRefusal && error.message.includes("does not exist") ? false : undefined); }
    }
    const exportMatches = exportStates.includes(false) ? false : exportStates.every(value => value === true) ? true : undefined;
    current();
    let mirror: Awaited<ReturnType<typeof readMirrorSnapshot>> | undefined, repo: string | undefined;
    if (config.github_mirror) {
      try { repo = this.roadmapRepository(); const scopeRepo = repo;
        mirror = await readMirrorSnapshot(repo, this.mirrorScope(scopeRepo, views.filter(view => !view.withheld && view.title !== "[withheld]")), this.roadmapGh()); }
      catch { /* partial or unavailable evidence stays unknown */ }
      current();
    }
    const milestones: DriftMilestone[] = views.map(view => {
      const tasks = view.tasks.map(member => {
        const task = this.d.board.get(member.id)!;
        let issue: string | null | undefined;
        try { const source = this.host.planIssueIdentity(task); issue = source ? `${source.repo.toLowerCase()}#${source.issue}` : null; } catch { issue = undefined; }
        const evidence = issue ? issueStates.get(issue) : undefined;
        const issueState: "open" | "closed" | "unknown" = evidence?.state ?? "unknown";
        const merge = task.sdlc?.merge?.state === "merged" ? task.sdlc.merge : task.sdlc?.mergeReadback;
        const mergedAt = merge?.state === "merged" ? merge.cost?.mergedAt ?? undefined : task.sdlc?.pr && task.state === "approved" ? undefined : null;
        const report = merge?.state === "merged" ? this.host.currentSpecReport(task) : undefined;
        const unchangedSpecs = mergedAt === null ? [] : report?.complete && report.errors === 0 && !report.truncated && report.head === merge?.head
          ? report.unchanged.filter(row => !row.reason?.trim()).map(row => row.id) : undefined;
        return { id: task.id, state: task.state, issue, issueState, issueTracking: evidence?.tracking, feature: /^feat(?:\([^)]*\))?:/i.test(task.title), specIssue: !!task.sdlc?.issue, mergedAt, unchangedSpecs };
      });
      const children = view.children.map(id => views.find(row => row.id === id));
      const open = view.tasks.some(row => !["approved", "cancelled"].includes(row.state)) || view.issues.some(row => issueStates.get(row.ref)?.state === "open") || view.releases.some(row => !["shipped", "dropped", "unknown"].includes(row.state)) || children.some(row => row && !["done", "dropped"].includes(row.state));
      const uncertain = !!view.withheld || view.issues.some(row => !issueStates.has(row.ref)) || view.releases.some(row => row.state === "unknown") || children.some(row => !row);
      const merged = view.tasks.some(row => { const task = this.d.board.get(row.id); return task?.sdlc?.merge?.state === "merged" || task?.sdlc?.mergeReadback?.state === "merged"; });
      let mirrorDiff: boolean | undefined;
      if (mirror && repo && !view.withheld && view.title !== "[withheld]") {
        try {
          const marker = `<!-- ahub-roadmap:${this.d.project}:${view.id} -->`, bound = this.d.board.mirrorMilestone(repo, view.id);
          const recovered = bound === undefined ? recoverMirrorBinding(marker, view.title, mirror.milestones) : undefined;
          if (recovered?.kind === "ambiguous" || recovered?.titleConflicts.length) mirrorDiff = true;
          else {
            const number = bound ?? (recovered?.kind === "bind" ? recovered.number : undefined), remote = number === undefined ? null : mirror.milestones.find(row => row.number === number);
            if (number === undefined || remote) mirrorDiff = bound === undefined || planRoadmapMirror(repo, { title: view.title, state: view.state === "done" || view.state === "dropped" ? "closed" : "open", marker, issues: view.issues.filter(row => row.ref.startsWith(`${repo}#`)).map(row => Number(row.ref.slice(repo!.length + 1))) }, remote ?? null, mirror.issues).calls.length > 0;
          }
        } catch { /* unknown mirror evidence */ }
      }
      return { id: view.id, state: view.state, tasks, openItems: open ? true : uncertain ? undefined : false, mergedCode: merged ? true : tasks.some(row => row.mergedAt === undefined) ? undefined : false, specs: view.specs, mirrorDiff };
    });
    // #2118: roadmap.spec_ack_since bounds rule 5 only; older merges keep their stored reports and are simply not reported.
    const specAckSince = config.spec_ack_since === undefined ? undefined : specAckSinceEpoch(config.spec_ack_since);
    current(); return checkRoadmap({ milestones, now: this.d.now?.() ?? Date.now(), closeLagMs: 24 * 60 * 60_000, mirrorEnabled: config.github_mirror, exportMatches, ...(specAckSince !== undefined && Number.isFinite(specAckSince) ? { specAckSince } : {}) }, include);
  }

  /** #1741: what the milestone views are built from, apart from config, privacy and the spec report: equal keys build equal views. */
  roadmapBoardKey(by: PeerId): string {
    return JSON.stringify([this.d.board.statusRevision(), this.d.board.milestones(), this.d.board.milestoneLinks(), this.d.board.releases(), this.host.isConfiguredPlanner(by)]);
  }

  /** Serialize at the host caller. Persist only admitted ids-only notices, so unavailable feeds can retry. */
  async roadmapNotify(taskIds: readonly number[], send: (task: number, milestone: number | null, rule: number, marker: string) => boolean): Promise<number> {
    if (!taskIds.length) return 0;
    const views = this.milestoneList(HUB);
    if (!views.some(view => view.tasks.some(task => taskIds.includes(task.id)))) return 0;
    const select = (finding: RoadmapDrift) => {
      const referenced = finding.items.filter(item => /^task:[1-9][0-9]*$/.test(item)).map(item => Number(item.slice(5)));
      const eligible = views.filter(view => finding.milestone === null || view.id === finding.milestone).flatMap(view => view.tasks.map(task => task.id));
      const marker = createHash("sha256").update(JSON.stringify([finding.rule, finding.milestone, finding.items, finding.cause])).digest("hex");
      return !this.d.board.hasRoadmapNotice(marker) && taskIds.some(id => eligible.includes(id) && (!referenced.length || referenced.includes(id)));
    };
    const checked = await this.roadmapCheck(HUB, select);
    // #1741: each finding rechecks membership against the current views; rebuild them only when the board key moved (a build is ~140 ms on a 1156-task board, once per finding before).
    let latestViews: ReturnType<Tasks["milestoneList"]> | undefined, latestKey: string | undefined;
    const currentViews = () => { const key = this.roadmapBoardKey(HUB); if (key !== latestKey || !latestViews) { latestKey = key; latestViews = this.milestoneList(HUB); } return latestViews; };
    let sent = 0;
    for (const finding of checked.findings) {
      const referenced = finding.items.filter(item => /^task:[1-9][0-9]*$/.test(item)).map(item => Number(item.slice(5)));
      const eligible = views.filter(view => finding.milestone === null || view.id === finding.milestone).flatMap(view => view.tasks.map(task => task.id));
      const task = taskIds.find(id => eligible.includes(id) && (!referenced.length || referenced.includes(id)));
      if (task === undefined) continue;
      const marker = createHash("sha256").update(JSON.stringify([finding.rule, finding.milestone, finding.items, finding.cause])).digest("hex");
      if (this.d.board.hasRoadmapNotice(marker)) continue;
      const latest = this.d.board.get(task);
      if (!latest || this.host.isPii(latest) || !currentViews().some(view => (finding.milestone === null || view.id === finding.milestone) && view.tasks.some(row => row.id === task))) continue;
      if (send(task, finding.milestone, finding.rule, marker) && this.d.board.recordRoadmapNotice(marker)) sent++;
    }
    return sent;
  }

  /** #1647: the optional reason a task was split off. Absent stays legal; anything outside the closed set is refused before any effect, naming the allowed values. */
  proposalReason(value: unknown): TaskReason | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !(TASK_REASONS as readonly string[]).includes(value)) throw new PreEffectToolRefusal(`reason must be one of ${TASK_REASONS.join(", ")}; omit it when no reason applies, then call hub_task_propose again`);
    return value as TaskReason;
  }

  /**
   * #1647 AC2: siblings proposed for one plan, by one planner with the same dependencies and `reason: "parallel"`, must touch disjoint `refs.paths` (prefix overlap, `samePlace`).
   * Refused before the new task exists, naming both tasks and the paths.
   * ponytail: the board has no plan-revision id on a task, so "one plan" is the same proposer, the same `after` set, the same repository and an open state; ceiling: two unrelated
   * parallel batches by one planner with equal dependencies read as siblings; upgrade: record the planning revision on the task and compare within it.
   */
  parallelSiblingsDisjoint(by: PeerId, title: string, refs: TaskRefs, deps: number[]): void {
    const mine = refs.paths ?? [];
    if (!mine.length) return;
    const scope = this.host.repositories.scope(refs), key = [...deps].sort((a, b) => a - b).join(",");
    for (const other of this.d.board.list()) {
      if (other.reason !== "parallel" || isClosedTaskState(other.state) || other.history[0]?.by !== by || this.host.isPii(other)) continue;
      if ([...(other.deps ?? [])].sort((a, b) => a - b).join(",") !== key || this.host.repositories.scope(other.refs).key !== scope.key) continue;
      const shared = mine.filter(path => (other.refs.paths ?? []).some(theirs => this.host.samePlace(path, theirs)));
      if (shared.length) throw new PreEffectToolRefusal(`parallel siblings must touch disjoint paths: "${title}" and task #${other.id} both touch ${shared.slice(0, PARALLEL_PATHS_NAMED).join(", ")}; call hub_task_propose again with disjoint refs.paths, or without reason parallel, or keep the work as one task you own`);
    }
  }

  /** Preview every fixed GitHub call from a complete inventory; confirmation binds both calls and local bindings. */
  async roadmapSync(by: PeerId, input: { apply?: boolean; confirm?: string } = {}): Promise<{ repo: string; calls: string[][]; bindings: { milestone: number; number: number }[]; fingerprint: string; applied: boolean }> {
    this.roadmapReadAuthority(by);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "apply" && key !== "confirm") || typeof input.apply !== "undefined" && typeof input.apply !== "boolean" || input.confirm !== undefined && (typeof input.confirm !== "string" || !/^[a-f0-9]{64}$/.test(input.confirm))) throw new PreEffectToolRefusal("invalid roadmap sync options; preview before applying");
    if (input.apply) this.roadmapApplyAuthority(by);
    const config = this.d.roadmapConfig?.() ?? { github_mirror: false, github_write: "off" as const };
    if (!config.github_mirror) throw new PreEffectToolRefusal("roadmap GitHub mirror is off; enable roadmap.github_mirror in trusted configuration before syncing");
    const repo = this.roadmapRepository(), views = this.milestoneList(by);
    if (views.length > 100) throw new PreEffectToolRefusal("roadmap mirror exceeds 100 milestones; narrow the roadmap before syncing");
    const deadline = performance.now() + 50_000;
    const stamp = () => createHash("sha256").update(JSON.stringify([this.d.board.milestones(), this.d.board.milestoneLinks(), this.d.board.list(), views.map(view => [view.id, this.d.board.mirrorMilestone(repo, view.id)]), this.d.roadmapConfig?.(), this.d.routing(), this.d.piiPaths, this.d.deny])).digest("hex");
    let before = stamp(); const check = this.host.requestCheck(by, () => this.d.sweepHeld?.() || this.d.bus.isRecoveryHeld || this.d.bus.storageError ? "roadmap is held by recovery or storage" : undefined);
    const current = () => { check(); this.roadmapReadAuthority(by); if (input.apply) this.roadmapApplyAuthority(by); if (this.roadmapRepository() !== repo || stamp() !== before) throw new PreEffectToolRefusal("roadmap, origin or authority changed; preview sync again"); };
    for (const view of views) if (view.withheld || view.title === "[withheld]" || view.outcome === "[withheld]") throw new PreEffectToolRefusal("roadmap mirror contains withheld membership or metadata; inspect privacy before syncing");
    const run = this.roadmapGh();
    const snapshot = await readMirrorSnapshot(repo, this.mirrorScope(repo, views), async (...args) => { current(); const result = await run(...args); current(); return result; });
    current();
    const bindings: { milestone: number; number: number }[] = [], calls: string[][] = [], createIds: (number | undefined)[] = [], issueOwners = new Set<number>();
    for (const view of views) for (const issue of view.issues) if (issue.ref.startsWith(`${repo}#`)) {
      const id = milestoneId(Number(issue.ref.slice(repo.length + 1)));
      if (issueOwners.has(id)) throw new PreEffectToolRefusal("an issue is linked to multiple roadmap milestones; settle its placement before syncing");
      issueOwners.add(id);
    }
    for (const view of views) {
      if (view.withheld || view.title === "[withheld]" || view.outcome === "[withheld]") throw new PreEffectToolRefusal("roadmap mirror contains withheld membership or metadata; inspect privacy before syncing");
      const marker = `<!-- ahub-roadmap:${this.d.project}:${view.id} -->`, bound = this.d.board.mirrorMilestone(repo, view.id);
      const matching = bound === undefined ? recoverMirrorBinding(marker, view.title, snapshot.milestones) : undefined;
      if (matching?.kind === "ambiguous" || matching?.titleConflicts.length) throw new PreEffectToolRefusal("roadmap GitHub milestone identity is ambiguous; inspect matching milestones before syncing");
      const remoteId = bound ?? (matching?.kind === "bind" ? matching.number : undefined);
      if (bound === undefined && remoteId !== undefined) bindings.push({ milestone: view.id, number: remoteId });
      const remote = remoteId === undefined ? null : snapshot.milestones.find(row => row.number === remoteId);
      if (remoteId !== undefined && !remote) throw new PreEffectToolRefusal("recorded GitHub milestone is missing from the complete inventory; inspect the binding");
      const issues = view.issues.filter(row => row.ref.startsWith(`${repo}#`)).map(row => Number(row.ref.slice(repo.length + 1)));
      const planned = planRoadmapMirror(repo, { title: view.title, state: view.state === "done" || view.state === "dropped" ? "closed" : "open", issues, marker }, remote ?? null, snapshot.issues);
      for (const call of planned.calls) {
        const detached = /^repos\/[^/]+\/[^/]+\/issues\/([1-9][0-9]*)$/.exec(call[1] ?? "");
        if (detached && call.includes("milestone=null") && issueOwners.has(Number(detached[1]))) continue;
        calls.push(call); createIds.push(remoteId === undefined ? view.id : undefined);
        if (calls.length > 200) throw new PreEffectToolRefusal("roadmap mirror exceeds 200 writes; narrow the roadmap before syncing");
      }
    }
    const hiddenIssues = new Set<number>();
    for (const task of this.d.board.list()) if (this.host.isPii(task) || task.signals.includes("pii") || task.signals.includes("pii_path")) {
      try { const issue = this.host.planIssueIdentity(task); if (issue?.repo.toLowerCase() === repo) hiddenIssues.add(issue.issue); }
      catch { throw new PreEffectToolRefusal("private issue placement is unknown; inspect privacy before syncing"); }
    }
    if (calls.some(call => { const match = /^repos\/[^/]+\/[^/]+\/issues\/([1-9][0-9]*)$/.exec(call[1] ?? ""); return !!match && hiddenIssues.has(Number(match[1])); })) throw new PreEffectToolRefusal("roadmap mirror would change private issue membership; inspect privacy before syncing");
    const fingerprint = createHash("sha256").update(JSON.stringify({ repo, bindings, calls })).digest("hex");
    if (!input.apply) return { repo, calls, bindings, fingerprint, applied: false };
    if (input.confirm !== fingerprint) throw new PreEffectToolRefusal(`roadmap sync preview changed; run ahub roadmap sync and retry with --confirm ${fingerprint}`);
    let effects = false;
    const effectCurrent = () => { try { current(); } catch (error) { if (effects) throw new Error("roadmap sync authority changed after effects; inspect the mirror and preview again before retrying"); throw error; } };
    effectCurrent();
    for (const binding of bindings) {
      effectCurrent();
      try { this.d.board.bindMirrorMilestone(repo, binding.milestone, binding.number); effects = true; before = stamp(); }
      catch (error) { if (effects) throw new Error("roadmap binding changed after effects; inspect the mirror and preview again"); throw error; }
    }
    for (let index = 0; index < calls.length; index++) {
      effectCurrent();
      let result: Awaited<ReturnType<SdlcGh>>;
      const remaining = deadline - performance.now();
      if (remaining <= 0) { if (effects) throw new Error("roadmap sync reached its deadline after effects; inspect the mirror and preview again"); throw new PreEffectToolRefusal("roadmap sync deadline expired before writes; preview again"); }
      effects = true;
      try { result = await run(calls[index]!, Math.min(10_000, remaining), undefined, 64 * 1024); }
      catch { throw new Error("roadmap GitHub write outcome is unknown; inspect the mirror and preview again before retrying"); }
      if (result.code !== 0 || Buffer.byteLength(result.stdout) > 64 * 1024) throw new Error("roadmap GitHub write was not confirmed; inspect the mirror and preview again before retrying");
      const local = createIds[index];
      if (local !== undefined) {
        let number: number;
        try {
          const created = JSON.parse(result.stdout) as Record<string, unknown>, call = calls[index]!;
          number = milestoneId(created.number);
          if (created.title !== call.find(value => value.startsWith("title="))?.slice(6) || created.description !== call.find(value => value.startsWith("description="))?.slice(12) || created.state !== call.find(value => value.startsWith("state="))?.slice(6) || typeof created.html_url !== "string" || created.html_url.toLowerCase() !== `https://github.com/${repo}/milestone/${number}`) throw new Error("mismatch");
        } catch { throw new Error("roadmap milestone creation was not confirmed; preview again to recover its marker"); }
        effectCurrent();
        try { this.d.board.bindMirrorMilestone(repo, local, number); before = stamp(); }
        catch { throw new Error("roadmap milestone was created but its binding is uncertain; preview again to recover its marker"); }
      }
      effectCurrent();
    }
    return { repo, calls, bindings, fingerprint, applied: true };
  }

  // ---- R3 (#1481): bottom-up placement. Reads are the roadmap read authority; every write below is the R1 writer, never a new one. ----

  /** The one repository the roadmap reads from GitHub: the caller's choice, else the project's. Never derived from model text. */
  roadmapRepo(raw: unknown): string | undefined {
    if (raw === undefined) return undefined;
    return this.roadmapParsed(() => githubRepo(raw));
  }

  roadmapGh(run?: SdlcGh): SdlcGh {
    return run ?? this.d.roadmapGh ?? this.d.sdlc?.gh ?? ((args, timeout, _cwd, bound) => sdlcGh(args, timeout, this.d.cwd, bound));
  }
}
