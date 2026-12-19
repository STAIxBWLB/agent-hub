// #1830 S4d-1: release planning and readback. Tasks owns the board writes and supplies the host operations.
import { isClosedTaskState, type Board, type Task } from "./board.ts";
import { USER, type PeerId } from "./envelope.ts";
import type { PiiVerdict } from "./inference.ts";
import { matchesPolicy } from "./path-policy.ts";
import { actualTaskDates, type Release, type ReleaseState } from "./planning.ts";
import { RELEASE_TRAIN_HISTORY_LIMIT, readReleaseReadiness, releaseMetrics, releaseTrainData, releaseTrainReadiness } from "./sdlc-release.ts";
import type { Tasks, TasksDeps } from "./tasks.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";

interface ReleaseHost {
  auditLine: Tasks["auditLine"];
  costReport: Tasks["costReport"];
  freezeRelease: Board["freezeRelease"];
  readonly isPii: Tasks["isPii"];
  readonly nameable: Tasks["nameable"];
  /** The console's public-read rule for one string field, so a delegated plan row is screened exactly as `ahub release show` screens it. */
  readonly publicText: Tasks["publicText"];
  newRelease: Board["newRelease"];
  plan: Board["plan"];
  isPerson: (by: PeerId) => boolean;
  /** The one configured conductor may read the release plan without the planner role (#2257); no write follows from it. */
  isConductorRead: (by: PeerId) => boolean;
  /** Rechecks the live instruction a delegated step runs under, immediately before a board write. */
  stepCurrent: (by: PeerId) => void;
  plannerWriteAuthority: (by: PeerId, row?: Pick<Task, "planner">) => void;
  planningAuthority: (by: PeerId, row?: Pick<Task, "planner">) => void;
  planningRecorded: (change: { by: string; task?: number; release?: number; fields: string[]; revision: number }) => void;
  releaseNotice: (line: string) => void;
  screenCall: (text: string) => Promise<PiiVerdict>;
  readonly screenOn: Tasks["screenOn"];
  updateRelease: Board["updateRelease"];
}

export class ReleaseDomain {
  constructor(private readonly d: TasksDeps, private readonly host: ReleaseHost) {}

  releaseList(by: PeerId): Record<string, unknown>[] {
    this.host.planningAuthority(by);
    const scopes = new Map<number, { id: number; state: Task["state"]; deps: number[] }[]>();
    type Approval = { id: number; release: Task["release"]; doneAt: number | null };
    const approved: Approval[] = [], owned = new Map<number, Approval[]>();
    for (const task of this.d.board.list()) {
      if (typeof task.release === "number") {
        const scope = scopes.get(task.release) ?? [];
        scope.push({ id: task.id, state: task.state, deps: task.deps ?? [] }); scopes.set(task.release, scope);
      }
      if (task.state !== "approved") continue;
      const row = { id: task.id, release: task.release, doneAt: actualTaskDates(task).doneAt };
      approved.push(row);
      if (typeof task.release === "number") { const rows = owned.get(task.release) ?? []; rows.push(row); owned.set(task.release, rows); }
    }
    const compare = (a: Approval, b: Approval) => a.doneAt! - b.doneAt! || a.id - b.id;
    const known = approved.filter(task => task.doneAt !== null).sort(compare), unknown = approved.filter(task => task.doneAt === null);
    const after = (rows: Approval[], cut: number) => {
      let low = 0, high = rows.length;
      while (low < high) { const mid = Math.floor((low + high) / 2); if (rows[mid]!.doneAt! <= cut) low = mid + 1; else high = mid; }
      return low;
    };
    // ponytail: audit previews show 32 ids plus exact counts; add a paginated audit endpoint for exhaustive lists.
    const outsideIds = (rows: Approval[], start: number, release: number) => {
      const result: number[] = [];
      for (let i = start; i < rows.length && result.length < 32; i++) if (rows[i]!.release !== release) result.push(rows[i]!.id);
      return result;
    };
    return this.d.board.releases().map(release => {
      const own = owned.get(release.id) ?? [], ownKnown = own.filter(task => task.doneAt !== null).sort(compare);
      const cutStart = release.cut === null ? known.length : after(known, release.cut);
      const unknownPool = release.cut === null ? approved : unknown;
      return { ...this.publicRelease(release),
        name: this.host.nameable(release.name) ? release.name : "[withheld]",
        goal: this.host.nameable(release.goal) ? release.goal : "[withheld]",
        tasks: scopes.get(release.id) ?? [],
        afterCutUnknown: outsideIds(unknownPool, 0, release.id),
        afterCutUnknownCount: release.cut === null ? approved.length - own.length : unknown.length - (own.length - ownKnown.length),
        afterCut: release.cut === null ? null : outsideIds(known, cutStart, release.id),
        afterCutCount: release.cut === null ? null : known.length - cutStart - (ownKnown.length - after(ownKnown, release.cut)),
      };
    });
  }


  /**
   * #2257: the ordered release plan for `ahub release list`. A person or planner reads what `hub_release_list` returns. The configured conductor without
   * the planner role gets only the public fields (as `release show` does for any peer): no train, tasks, dependencies or planner. The MCP tool stays planner-only.
   */
  releasePlan(by: PeerId): Record<string, unknown>[] {
    try { return this.releaseList(by); }
    catch (error) {
      if (!this.host.isConductorRead(by)) throw error;
      if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("release plan unavailable during a private turn; run ahub release list after the turn");
    }
    const rows = this.d.board.releases();
    return rows.map(release => {
      const shown = this.publicRelease(release);
      return { id: shown.id, name: this.host.publicText(release.name), goal: this.host.publicText(release.goal), order: shown.order, state: shown.state,
        plannedStart: shown.plannedStart, cut: shown.cut, ship: shown.ship, activatedAt: shown.activatedAt, frozenAt: shown.frozenAt,
        shippedAt: shown.shippedAt, created: shown.created, updated: shown.updated, revision: shown.revision,
        public: true, complete: false, withheld: ["train", "tasks", "afterCut", "afterCutUnknown", "planner"] };
    });
  }

  /** Release assignment changes no execution role, dependency, reservation or state. */
  async assignRelease(by: PeerId, input: { id: number; revision: number; release: number | null; reason: string }): Promise<Task> {
    this.host.plannerWriteAuthority(by);
    if (typeof input.reason !== "string" || !input.reason.trim() || Buffer.byteLength(input.reason) > 1000) throw new PreEffectToolRefusal("release assignment needs a bounded reason");
    if (!Number.isSafeInteger(input.id) || input.id <= 0 || !Number.isSafeInteger(input.revision) || input.revision < 0 || input.release !== null && (!Number.isSafeInteger(input.release) || input.release <= 0)) throw new PreEffectToolRefusal("invalid release assignment");
    const validate = () => {
      this.host.plannerWriteAuthority(by);
      const task = this.d.board.get(input.id);
      if (!task || (task.planningRevision ?? 0) !== input.revision) throw new PreEffectToolRefusal("release assignment changed");
      this.host.plannerWriteAuthority(by, task);
      if (!this.host.isPerson(by) && (this.host.isPii(task) || task.pinned)) throw new PreEffectToolRefusal("private or pinned release scope requires the person");
      for (const id of new Set([task.release, input.release])) if (id != null) {
        const release = this.d.board.release(id);
        if (!release || ["frozen", "shipped", "dropped"].includes(release.state)) throw new PreEffectToolRefusal("release scope is frozen or final");
        this.host.plannerWriteAuthority(by, release);
      }
      return task;
    };
    const before = validate(), signature = JSON.stringify(before), privateScope = this.host.isPii(before);
    if (!privateScope && (!this.host.nameable(input.reason) || this.host.screenOn() && (await this.host.screenCall(input.reason)).label !== "clear")) throw new PreEffectToolRefusal("release reason was not cleared for public planning");
    if (JSON.stringify(validate()) !== signature) throw new PreEffectToolRefusal("release assignment changed during screening");
    const result = this.host.plan(input.id, by, { release: input.release }, input.revision, input.reason.trim(), privateScope, undefined, {
      ...(this.host.isPerson(by) && by !== USER ? { personStep: { instructed: true as const } } : {}),
      ...(this.host.isPerson(by) ? { personStepSubject: { kind: "release", id: input.release === null ? "none" : String(input.release) } } : {}),
    });
    this.host.planningRecorded({ by, task: input.id, fields: ["release"], revision: result.planningRevision! });
    return result;
  }


  async configureRelease(by: PeerId, input: { id: number; revision: number; hotfix?: unknown; state?: "active"; cut?: number }): Promise<Release> {
    this.host.plannerWriteAuthority(by);
    const validate = () => {
      this.host.plannerWriteAuthority(by);
      if (!Number.isSafeInteger(input.id) || input.id <= 0 || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new PreEffectToolRefusal("invalid release identity or revision");
      const release = this.d.board.release(input.id);
      if (!release || release.revision !== input.revision || !["planning", "active"].includes(release.state)) throw new PreEffectToolRefusal("release revision changed or scope frozen");
      this.host.plannerWriteAuthority(by, release);
      if (input.state !== undefined && input.state !== "active") throw new PreEffectToolRefusal("invalid train state");
      if (input.cut !== undefined && (!Number.isSafeInteger(input.cut) || input.cut <= 0 || input.cut > 8_640_000_000_000_000)) throw new PreEffectToolRefusal("release cut must be a positive safe UTC timestamp");
      const dates = [release.plannedStart, input.cut ?? release.cut, release.ship].filter((date): date is number => date !== null);
      if (dates.some((date, index) => index > 0 && dates[index - 1]! > date)) throw new PreEffectToolRefusal("invalid release planned dates");
      if ((input.state ?? release.state) === "active" && this.d.board.releases().some(row => row.id !== input.id && ["active", "frozen"].includes(row.state))) throw new PreEffectToolRefusal("one open release train at a time");
      return release;
    };
    const release = validate();
    let train;
    try { train = releaseTrainData({ ...(release.train ?? { history: [] }), ...(input.hotfix === undefined ? {} : { hotfix: input.hotfix }) }); }
    catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    if (train.hotfix && (!this.host.nameable(train.hotfix.reason) || this.host.screenOn() && (await this.host.screenCall(train.hotfix.reason)).label !== "clear")) throw new PreEffectToolRefusal("hotfix reason was not cleared");
    const validatedRelease = validate();
    if (JSON.stringify(validatedRelease) !== JSON.stringify(release)) throw new PreEffectToolRefusal("release changed during screening");
    if (release.train && JSON.stringify(train) === JSON.stringify(release.train) && (input.state ?? release.state) === release.state && (input.cut ?? release.cut) === release.cut) return validatedRelease;
    if (train.history.length >= RELEASE_TRAIN_HISTORY_LIMIT - 2) throw new PreEffectToolRefusal("release train history full; keep the remaining slots for cut and ship");
    train.history.push({ at: Date.now(), by, event: "configured", ...(this.host.isPerson(by) && by !== USER ? { personStep: { instructed: true as const } } : {}) });
    const updated = this.host.updateRelease(input.id, { train: releaseTrainData(train), ...(input.state ? { state: input.state } : {}), ...(input.cut === undefined ? {} : { cut: input.cut }) }, input.revision);
    this.host.planningRecorded({ by, release: input.id, fields: ["train"], revision: updated.revision });
    return updated;
  }


  publicRelease(release: Release): Release {
    return { ...release, name: this.host.nameable(release.name) ? release.name : "[withheld]", goal: this.host.nameable(release.goal) ? release.goal : "[withheld]", ...(release.train?.hotfix && !this.host.nameable(release.train.hotfix.reason) ? { train: { ...release.train, hotfix: { ...release.train.hotfix, reason: "[withheld]" } } } : {}) };
  }


  releaseReport(by: PeerId, id: number) {
    this.host.planningAuthority(by);
    if (by !== USER && this.d.privateTurn?.(by)) throw new PreEffectToolRefusal("release report unavailable during a private turn");
    const release = Number.isSafeInteger(id) && id > 0 ? this.d.board.release(id) : undefined;
    // refusal:by-design operator-knowledge: the caller must supply the intended release id.
    if (!release) throw new PreEffectToolRefusal("no such release");
    const all = this.d.board.list(), publicTasks = all.filter(task => !this.host.isPii(task));
    if (all.some(task => task.release === id && this.host.isPii(task))) throw new PreEffectToolRefusal("release scope contains private work; public readiness unavailable");
    return { release: this.publicRelease(release), readiness: releaseTrainReadiness(release, publicTasks), metrics: releaseMetrics(this.d.board.releases().filter(row => !all.some(task => task.release === row.id && this.host.isPii(task))), publicTasks), native: "unverified" as const };
  }


  /** Scope freeze only. This never tags, publishes, upgrades, or authorizes a release. */
  async cutRelease(by: PeerId, input: { id: number; revision: number }): Promise<Release> {
    const validate = () => {
      this.host.plannerWriteAuthority(by);
      if (!Number.isSafeInteger(input.id) || input.id <= 0 || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new PreEffectToolRefusal("invalid release identity or revision");
      const release = this.d.board.release(input.id);
      if (!release || release.revision !== input.revision || release.state !== "active") throw new PreEffectToolRefusal("release revision changed or train is not active");
      this.host.plannerWriteAuthority(by, release);
      if (this.d.board.releases().some(row => row.id !== input.id && ["active", "frozen"].includes(row.state))) throw new PreEffectToolRefusal("one open release train at a time");
      if ((release.train?.history.length ?? 0) > RELEASE_TRAIN_HISTORY_LIMIT - 2) throw new PreEffectToolRefusal("release train history full; cut needs slots for cut and ship, drop this train and create a replacement");
      const report = this.releaseReport(by, input.id);
      if (report.readiness.blockers.length) throw new PreEffectToolRefusal(`release cut blocked: ${report.readiness.blockers.join("; ")}`);
      return { release, scope: this.d.board.list().filter(task => task.release === input.id) };
    };
    const before = validate(), signature = JSON.stringify(before);
    const expected = new Set(before.scope.flatMap(task => task.sdlc?.repo && task.sdlc.pr ? [`${task.sdlc.repo.toLowerCase()}#${task.sdlc.pr}`] : []));
    let ciRuns: number | undefined;
    if (expected.size && before.scope.every(task => task.sdlc?.repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(task.sdlc.repo) && !task.sdlc.repo.startsWith("-") && Number.isSafeInteger(task.sdlc.pr) && task.sdlc.pr! > 0)) {
      const repositories = [...new Set(before.scope.flatMap(task => task.sdlc?.repo ? [task.sdlc.repo] : []))];
      if (repositories.length === 1 && expected.size <= 16) {
        try {
          const costs = await this.host.costReport(by, repositories[0], before.scope.map(task => task.sdlc!.pr!)), rows = costs.rows as import("./cost-governance.ts").CostRow[];
          const selected = rows.filter(row => expected.has(`${row.repo.toLowerCase()}#${row.pr}`));
          if (!costs.truncated && selected.length === expected.size && selected.every(row => row.ciRuns !== null && row.ciReruns !== null)) ciRuns = selected.reduce((sum, row) => sum + row.ciRuns! + row.ciReruns!, 0);
        } catch { /* Optional cost evidence stays unknown; validation below still rechecks scope and authority. */ }
      }
    }
    if (JSON.stringify(validate()) !== signature) throw new PreEffectToolRefusal("release scope changed during cost readback");
    const window = await this.d.releaseWindow?.();
    try {
    if (JSON.stringify({ release: this.d.board.release(input.id), scope: this.d.board.list().filter(task => task.release === input.id) }) !== signature) throw new PreEffectToolRefusal("release scope changed during admission");
    const freshScope = validate();
    if (!window || !Number.isFinite(window.at) || Date.now() - window.at > 5000 || window.at > Date.now() || window.host !== true || window.quota !== true || window.current?.() === false) throw new PreEffectToolRefusal(`release cut deferred: ${window?.reasons?.join("; ") || "host or peer quota evidence unavailable"}; inspect ahub budget and ahub budget set <peer> <0..1>; stop or resume the paused peer; the person can use ahub release drop or explicitly disable lifecycle mode before retrying`);
    const scope = freshScope.scope.map(task => task.id).sort((a, b) => a - b), train = releaseTrainData(freshScope.release.train ?? { history: [] });
    train.scope = scope; train.history.push({ at: Date.now(), by, event: "cut", scope, reviews: freshScope.scope.reduce((sum, task) => sum + task.history.filter(row => ["approved", "changes_requested"].includes(row.event)).length, 0), ...(ciRuns === undefined ? {} : { ciRuns }), ...(this.host.isPerson(by) && by !== USER ? { personStep: { instructed: true as const } } : {}) });
    const updated = this.host.freezeRelease(input.id, input.revision, freshScope.scope, releaseTrainData(train));
    this.host.planningRecorded({ by, release: input.id, fields: ["state", "train"], revision: updated.revision });
    return updated;
    } finally {
      try { await window?.close?.(); }
      catch { this.host.releaseNotice(`release #${input.id}: admission cleanup incomplete; inspect the host lease before retrying`); }
    }
  }


  async newRelease(by: PeerId, input: { name: string; goal: string; order: number }): Promise<Release> {
    this.host.plannerWriteAuthority(by);
    if (typeof input.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.name) || typeof input.goal !== "string" || !input.goal.trim() || input.goal.length > 1000 || !Number.isSafeInteger(input.order) || input.order < 0) throw new PreEffectToolRefusal("invalid release name, goal or order");
    const text = input.name + "\n" + input.goal;
    if (!this.host.nameable(text) || this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear") throw new PreEffectToolRefusal("release text was not cleared for public planning");
    this.host.plannerWriteAuthority(by); // Privacy and planner identity may change while screening.
    if (this.d.board.releases().some(release => release.name === input.name)) throw new PreEffectToolRefusal("release name already exists");
    this.host.stepCurrent(by); // #2257: a Stop during the screen leaves no release behind.
    const release = this.host.newRelease(input.name, input.goal.trim(), input.order, by === USER ? null : by);
    this.host.planningRecorded({ by, release: release.id, fields: ["created"], revision: release.revision });
    return release;
  }


  changeRelease(by: PeerId, input: { id: number; revision: number; state?: ReleaseState; plannedStart?: number | null; cut?: number | null; ship?: number | null }): Release {
    this.host.planningAuthority(by);
    const release = this.d.board.release(input.id);
    if (!Number.isSafeInteger(input.id) || input.id <= 0 || !Number.isSafeInteger(input.revision) || !release || release.revision !== input.revision) throw new PreEffectToolRefusal("release revision changed");
    this.host.planningAuthority(by, release);
    if (["shipped", "dropped"].includes(release.state)) throw new PreEffectToolRefusal("settled release is final");
    if (!this.host.isPerson(by) && (release.state === "frozen" || input.state === "frozen" || input.state === "shipped" || input.state === "dropped")) throw new PreEffectToolRefusal("freeze, ship, drop and frozen changes require a person");
    if (input.state === "shipped" && this.d.board.list().some(task => task.release === release.id && !isClosedTaskState(task.state))) throw new PreEffectToolRefusal("every release task must be approved, cancelled, or moved out before ship");
    if (input.state === "active" && (release.train || (this.d.sdlc?.config().mode ?? "off") !== "off" || this.d.board.releases().some(row => row.train && ["active", "frozen"].includes(row.state))) && this.d.board.releases().some(row => row.id !== release.id && ["active", "frozen"].includes(row.state))) throw new PreEffectToolRefusal("one open release train at a time");
    if (input.state === "frozen" && (release.train || (this.d.sdlc?.config().mode ?? "off") !== "off")) throw new PreEffectToolRefusal("use the resource-admitted release cut operation");
    if (input.state === "shipped" && release.train) {
      if (release.train.history.length >= RELEASE_TRAIN_HISTORY_LIMIT) throw new PreEffectToolRefusal("release train history full; ship needs one history slot, drop this train and create a replacement");
      const readiness = releaseTrainReadiness(release, this.d.board.list());
      if (readiness.blockers.length) throw new PreEffectToolRefusal(`release ship blocked: ${readiness.blockers.join("; ")}`);
    }
    const { id, revision, ...patch } = input;
    if (!Object.keys(patch).length || Object.keys(patch).some(key => !["state", "plannedStart", "cut", "ship"].includes(key))) throw new PreEffectToolRefusal("unknown or empty release fields");
    const trained = release.train && input.state === "shipped" ? releaseTrainData({ ...release.train, history: [...release.train.history, { at: Date.now(), by, event: "shipped" }] }) : undefined;
    this.host.stepCurrent(by);
    const updated = this.host.updateRelease(id, { ...patch, ...(trained ? { train: trained } : {}) }, revision);
    this.host.planningRecorded({ by, release: id, fields: Object.keys(patch), revision: updated.revision });
    return updated; // a failed readback may follow a durable release write
  }

  async releaseReadiness(repo: string, liveIssues: number[]) {
    const report = await readReleaseReadiness(this.d.cwd, repo, liveIssues, { gh: this.d.sdlc?.gh, reportPolicy: this.d.sdlc?.reportPolicy });
    if (report.documents) report.documents.documents = report.documents.documents.map(d => {
      if (d.path && (!this.host.nameable(d.path) || matchesPolicy(this.d.cwd, d.path, this.d.piiPaths ?? [], true))) { const { path: _privatePath, ...metadata } = d; return metadata; }
      return d;
    });
    // #481 AC12: release interval, lead time from approval to release and hotfix rate, from the shipped releases' recorded history; unknown stays null (never 0).
    // Releases whose scope holds private work are left out, like the per-release report does.
    const rowsNow = this.d.board.list();
    const publicShipped = this.d.board.releases().filter(release => !rowsNow.some(task => task.release === release.id && this.host.isPii(task)));
    const metrics = publicShipped.some(release => release.state === "shipped") ? releaseMetrics(publicShipped, rowsNow.filter(task => !this.host.isPii(task))) : undefined;
    if (metrics) report.releaseMetrics = metrics;
    const audit = this.host.auditLine();
    if (audit) report.securityAudit = audit;
    const trains = this.d.board.releases().filter(release => release.train && ["active", "frozen"].includes(release.state));
    if (trains.length) {
      const planned = trains.map(release => {
        try { return this.releaseReport(USER, release.id); }
        catch { return { release: { id: release.id }, readiness: { trigger: "waiting", tasks: [], blockers: ["release scope unavailable"] } }; }
      });
      if (planned.some(row => row.readiness.blockers.length)) { report.sourceReady = false; report.blockers.push("planned release scope is not approved or available"); }
      return { ...report, trains: planned };
    }
    return report;
  }
}
