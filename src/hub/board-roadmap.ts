// #1830 S7: the roadmap methods of `Board`, moved whole. `Board` builds one `BoardRoadmap` with the shared `BoardStore` and
// an explicit host (the callbacks the moved bodies reach), and keeps a one-line delegating member for each public method so call
// sites and signatures are unchanged. Writes still go through the store's `atomic`/`taskWrite`, so `Board` remains the only board writer.
import type { TaskClass } from "./task-classes.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { createHash } from "node:crypto";
import type { Release, ReleaseState } from "./planning.ts";
import { MILESTONE_HISTORY_LIMIT, parseMilestoneInput, parseMilestonePatch, milestoneId, milestoneRevision, milestoneActor, milestoneHistory, milestoneLinkRef, githubRepo, type Milestone, type MilestoneInput, type MilestonePatch, type MilestoneLink, type MilestoneLinkKind, type MilestoneHistoryEntry, type MilestoneSuggestion, type SuggestionItemKind, type SuggestionState, type DecomposePart, type DecomposeIntake, type DecompositionState, type MilestoneDecomposition, type DecompositionAccept } from "./roadmap.ts";
import type { PeerId } from "./envelope.ts";
import { instructedHistory } from "./instructed-exact.ts";
import { OUTCOMES_KEPT_MS, parseDecomposition, parseDecompositionAccept, parseMilestone, parseRelease, parseSuggestion, plannerValue } from "./board-types.ts";
import type { ReviewOutcome, Task } from "./board-types.ts";
import type { BoardStore } from "./board-types.ts";
import type { Board } from "./board.ts";

/** What the moved methods call back into `Board` for: each member is the `Board` member of that name, unchanged. */
type BoardRoadmapHost = Pick<Board, "list" | "milestone" | "milestones" | "milestoneLinks" | "suggestion" | "decomposition" | "decompositionAccept" | "decompositionPublish" | "mirrorMilestone" | "importedMilestone" | "newMilestone" | "release" | "releases" | "updateRelease">;

export class BoardRoadmap {
  constructor(private readonly store: BoardStore, private readonly host: BoardRoadmapHost) {}

  /** Raw roadmap storage. Every external writer is admitted by Tasks. */
  newMilestone(input: MilestoneInput, by: string, now = Date.now(), importLink = false): Milestone {
    const value = parseMilestoneInput(input), actor = milestoneActor(by), at = milestoneId(now);
    return this.store.db.transaction(() => {
      this.milestoneParent(undefined, value.parent);
      const entry: MilestoneHistoryEntry = { at, by: actor, event: "created", ...instructedHistory(by) };
      // #2254: the import's own creation carries the instruction that admitted it; no other creation may claim that provenance.
      if (entry.instructed && !importLink) throw new PreEffectToolRefusal("instructed provenance is recorded only on a done or dropped verdict or a GitHub import; ask the person to run ahub roadmap new --title <text> --outcome <text>");
      const history = milestoneHistory([entry]);
      const inserted = this.store.db.query("INSERT INTO milestones(title,outcome,state,horizon,milestone_order,target,parent,history,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(value.title, value.outcome, value.state, value.horizon, value.order, value.target, value.parent, JSON.stringify(history), at, at);
      return this.host.milestone(Number(inserted.lastInsertRowid))!;
    })();
  }

  milestone(id: number): Milestone | undefined {
    milestoneId(id);
    const row = this.store.db.query("SELECT * FROM milestones WHERE id=?").get(id) as Record<string, unknown> | null;
    return row ? parseMilestone(row) : undefined;
  }

  milestones(): Milestone[] {
    return (this.store.db.query("SELECT * FROM milestones ORDER BY milestone_order,id").all() as Record<string, unknown>[]).map(parseMilestone);
  }

  milestoneLinks(id?: number): MilestoneLink[] {
    if (id !== undefined) milestoneId(id);
    const rows = (id === undefined
      ? this.store.db.query("SELECT * FROM milestone_links ORDER BY milestone,kind,ref").all()
      : this.store.db.query("SELECT * FROM milestone_links WHERE milestone=? ORDER BY kind,ref").all(id)) as Record<string, unknown>[];
    return rows.map(row => ({ milestone: milestoneId(row.milestone), kind: row.kind as MilestoneLinkKind,
      ref: milestoneLinkRef(row.kind as MilestoneLinkKind, row.ref), by: milestoneActor(row.by), at: milestoneId(row.at) }));
  }

  /** #1622 family 4: whether a milestone history holds an instructed verdict; a daemon without `roadmap_instructed` cannot parse such a row. */
  hasInstructedMilestoneHistory(): boolean {
    return this.instructedHistoryEntries("'state'");
  }

  /** #2254: whether a milestone history holds an instructed import entry. `roadmap_instructed` covers the verdict shape only, so a daemon
   * that advertises it still throws on a created or linked row and these shapes need their own floor. */
  hasInstructedImportHistory(): boolean {
    return this.instructedHistoryEntries("'created','linked'");
  }

  private instructedHistoryEntries(events: string): boolean {
    const row = this.store.db.query(`SELECT EXISTS(SELECT 1 FROM milestones, json_each(CASE WHEN json_valid(milestones.history) THEN milestones.history ELSE '[]' END) AS entry WHERE json_extract(entry.value,'$.instructed')=1 AND json_extract(entry.value,'$.event') IN (${events})) AS present`).get() as { present: number };
    return row.present === 1;
  }

  hasMilestoneState(): boolean {
    const row = this.store.db.query("SELECT EXISTS(SELECT 1 FROM milestones) OR EXISTS(SELECT 1 FROM milestone_links) AS present").get() as { present: number };
    return row.present === 1;
  }

  roadmapIntegrity(): { milestones: number; links: number; digest: string } {
    return this.store.db.transaction(() => {
      const milestones = this.host.milestones().sort((a, b) => a.id - b.id), links = this.host.milestoneLinks();
      return { milestones: milestones.length, links: links.length, digest: createHash("sha256").update(JSON.stringify({ milestones, links })).digest("hex") };
    })();
  }

  /** Parent shape and compare-and-set are checked under the same write transaction. */
  updateMilestone(id: number, patch: MilestonePatch, revision: number, event: MilestoneHistoryEntry): Milestone {
    const fields = parseMilestonePatch(patch), entry = milestoneHistory([event])[0]!;
    return this.store.db.transaction(() => this.writeMilestone(id, fields, revision, entry))();
  }

  linkMilestone(id: number, kind: MilestoneLinkKind, ref: string, by: string, revision: number, now = Date.now(), importLink = false): Milestone {
    const key = milestoneLinkRef(kind, ref), actor = milestoneActor(by), at = milestoneId(now);
    return this.store.db.transaction(() => {
      const before = this.currentMilestone(id, revision);
      if (this.store.db.query("SELECT 1 FROM milestone_links WHERE milestone=? AND kind=? AND ref=?").get(id, kind, key)) return before;
      const updated = this.writeMilestone(id, {}, revision, { at, by: actor, event: "linked", kind, ...instructedHistory(by) }, importLink);
      this.store.db.query("INSERT INTO milestone_links(milestone,kind,ref,by,at) VALUES(?,?,?,?,?)").run(id, kind, key, actor, at);
      return updated;
    })();
  }

  unlinkMilestone(id: number, kind: MilestoneLinkKind, ref: string, by: string, revision: number, now = Date.now()): Milestone {
    const key = milestoneLinkRef(kind, ref), actor = milestoneActor(by), at = milestoneId(now);
    return this.store.db.transaction(() => {
      const before = this.currentMilestone(id, revision);
      if (!this.store.db.query("SELECT 1 FROM milestone_links WHERE milestone=? AND kind=? AND ref=?").get(id, kind, key)) return before;
      const updated = this.writeMilestone(id, {}, revision, { at, by: actor, event: "unlinked", kind });
      this.store.db.query("DELETE FROM milestone_links WHERE milestone=? AND kind=? AND ref=?").run(id, kind, key);
      return updated;
    })();
  }

  /** R3: a pending model suggestion. One per item at a time; a repeat for the same item is ignored, never doubled. */
  addSuggestion(row: { kind: SuggestionItemKind; ref: string; milestone: number | null; proposal: { title: string; outcome: string } | null; citeMilestone: string | null; citeItem: string }, by: string, now = Date.now()): MilestoneSuggestion | undefined {
    const actor = milestoneActor(by), at = milestoneId(now);
    return this.store.db.transaction(() => {
      if (this.store.db.query("SELECT 1 FROM milestone_suggestions WHERE kind=? AND ref=? AND state='pending'").get(row.kind, row.ref)) return undefined;
      const inserted = this.store.db.query("INSERT INTO milestone_suggestions(kind,ref,milestone,proposal,cite_milestone,cite_item,state,by,created) VALUES(?,?,?,?,?,?,'pending',?,?)")
        .run(row.kind, row.ref, row.milestone, row.proposal ? JSON.stringify(row.proposal) : null, row.citeMilestone, row.citeItem, actor, at);
      // Settled rows are history, not storage: keep the newest 500.
      this.store.db.query("DELETE FROM milestone_suggestions WHERE state<>'pending' AND id NOT IN (SELECT id FROM milestone_suggestions WHERE state<>'pending' ORDER BY id DESC LIMIT 500)").run();
      return this.host.suggestion(Number(inserted.lastInsertRowid))!;
    })();
  }

  suggestion(id: number): MilestoneSuggestion | undefined {
    milestoneId(id);
    const row = this.store.db.query("SELECT * FROM milestone_suggestions WHERE id=?").get(id) as Record<string, unknown> | null;
    return row ? parseSuggestion(row) : undefined;
  }

  suggestions(state?: SuggestionState): MilestoneSuggestion[] {
    const rows = (state === undefined ? this.store.db.query("SELECT * FROM milestone_suggestions ORDER BY id").all() : this.store.db.query("SELECT * FROM milestone_suggestions WHERE state=? ORDER BY id").all(state)) as Record<string, unknown>[];
    return rows.map(parseSuggestion);
  }

  /** Remember the milestone an accepted "new milestone" suggestion created, so a retry after a failed link never creates a second one. */
  suggestionCreated(id: number): number | undefined {
    const row = this.store.db.query("SELECT created_milestone AS made FROM milestone_suggestions WHERE id=?").get(milestoneId(id)) as { made: number | null } | null;
    return row?.made ?? undefined;
  }

  setSuggestionCreated(id: number, milestone: number): void {
    this.store.db.query("UPDATE milestone_suggestions SET created_milestone=? WHERE id=? AND state='pending' AND created_milestone IS NULL").run(milestoneId(milestone), milestoneId(id));
  }

  /** R2: one pending decomposition per milestone. A newer answer supersedes the older one in the same transaction, never doubles it. */
  addDecomposition(row: { milestone: number; parts: DecomposePart[] }, by: string, now = Date.now()): MilestoneDecomposition {
    const actor = milestoneActor(by), at = milestoneId(now), milestone = milestoneId(row.milestone);
    return this.store.db.transaction(() => {
      this.store.db.query("UPDATE milestone_decompositions SET state='superseded', settled=?, settled_by=? WHERE milestone=? AND state='pending'").run(at, actor, milestone);
      const inserted = this.store.db.query("INSERT INTO milestone_decompositions(milestone,parts,state,by,created) VALUES(?,?,'pending',?,?)").run(milestone, JSON.stringify(row.parts), actor, at);
      // Settled rows are history, not storage: keep the newest 200.
      this.store.db.query("DELETE FROM milestone_decompositions WHERE state<>'pending' AND id NOT IN (SELECT id FROM milestone_decompositions WHERE state<>'pending' ORDER BY id DESC LIMIT 200)").run();
      return this.host.decomposition(Number(inserted.lastInsertRowid))!;
    })();
  }

  decomposition(id: number): MilestoneDecomposition | undefined {
    milestoneId(id);
    const row = this.store.db.query("SELECT * FROM milestone_decompositions WHERE id=?").get(id) as Record<string, unknown> | null;
    return row ? parseDecomposition(row) : undefined;
  }

  decompositions(state?: DecompositionState): MilestoneDecomposition[] {
    const rows = (state === undefined ? this.store.db.query("SELECT * FROM milestone_decompositions ORDER BY id").all() : this.store.db.query("SELECT * FROM milestone_decompositions WHERE state=? ORDER BY id").all(state)) as Record<string, unknown>[];
    return rows.map(parseDecomposition);
  }

  /** R2 part 2: the answer an accept reads its parts from. A superseded one is not pending, so an accept cannot land on it. */
  pendingDecomposition(milestone: number): MilestoneDecomposition | undefined {
    const row = this.store.db.query("SELECT * FROM milestone_decompositions WHERE milestone=? AND state='pending'").get(milestoneId(milestone)) as Record<string, unknown> | null;
    return row ? parseDecomposition(row) : undefined;
  }

  /** R2 part 2: the draft one part already made, if it was accepted before. */
  decompositionAccept(decomposition: number, part: number): DecompositionAccept | undefined {
    const row = this.store.db.query("SELECT * FROM milestone_decomposition_accepts WHERE decomposition=? AND part=?").get(milestoneId(decomposition), milestoneId(part)) as Record<string, unknown> | null;
    return row ? parseDecompositionAccept(row) : undefined;
  }

  /**
   * R2 part 2: record that a part is held as a draft. The insert is ignored on a repeated accept, so the row that already names
   * the first draft is the one a retry reads, and no second draft is ever keyed here.
   */

  acceptDecompositionPart(row: { decomposition: number; milestone: number; part: number; task: number; intake: DecomposeIntake }, by: string, now = Date.now()): DecompositionAccept {
    const actor = milestoneActor(by), at = milestoneId(now);
    this.store.db.query("INSERT OR IGNORE INTO milestone_decomposition_accepts(decomposition,milestone,part,task,intake,by,at) VALUES(?,?,?,?,?,?,?)")
      .run(milestoneId(row.decomposition), milestoneId(row.milestone), milestoneId(row.part), milestoneId(row.task), row.intake, actor, at);
    return this.host.decompositionAccept(row.decomposition, row.part)!;
  }

  /** R2 part 3: every part held for one milestone, oldest answer and lowest position first, whatever answer it came from. */
  decompositionAcceptsFor(milestone: number): DecompositionAccept[] {
    const rows = this.store.db.query("SELECT * FROM milestone_decomposition_accepts WHERE milestone=? ORDER BY decomposition, part").all(milestoneId(milestone)) as Record<string, unknown>[];
    return rows.map(parseDecompositionAccept);
  }

  /** R2 part 3: the issue a published part created, if an earlier apply made one. */
  decompositionPublish(decomposition: number, part: number): number | undefined {
    const row = this.store.db.query("SELECT issue FROM milestone_decomposition_publishes WHERE decomposition=? AND part=?").get(milestoneId(decomposition), milestoneId(part)) as Record<string, unknown> | null;
    return row ? milestoneId(row.issue) : undefined;
  }

  /** R2 part 3: record the issue one apply created. A repeated apply of the same part keeps the first row. */
  recordDecompositionPublish(row: { decomposition: number; milestone: number; part: number; issue: number }, by: string, now = Date.now()): number {
    const actor = milestoneActor(by), at = milestoneId(now);
    this.store.db.query("INSERT OR IGNORE INTO milestone_decomposition_publishes(decomposition,milestone,part,issue,by,at) VALUES(?,?,?,?,?,?)")
      .run(milestoneId(row.decomposition), milestoneId(row.milestone), milestoneId(row.part), milestoneId(row.issue), actor, at);
    return this.host.decompositionPublish(row.decomposition, row.part)!;
  }

  /** Compare-and-set from pending: a second settle of the same suggestion changes nothing. */
  settleSuggestion(id: number, state: "accepted" | "rejected" | "superseded", by: string, now = Date.now()): MilestoneSuggestion {
    const actor = milestoneActor(by), at = milestoneId(now);
    return this.store.db.transaction(() => {
      const result = this.store.db.query("UPDATE milestone_suggestions SET state=?,settled=?,settled_by=? WHERE id=? AND state='pending'").run(state, at, actor, milestoneId(id));
      const row = this.host.suggestion(id);
      if (!row) throw new PreEffectToolRefusal("roadmap suggestion does not exist; use ahub roadmap triage");
      if (result.changes !== 1 && row.state !== state) throw new PreEffectToolRefusal(`roadmap suggestion was already ${row.state}; run ahub roadmap triage for current suggestions`);
      return row;
    })();
  }

  importedMilestone(repo: string, number: number): number | undefined {
    const row = this.store.db.query("SELECT milestone FROM milestone_imports WHERE repo=? AND number=?").get(repo.toLowerCase(), milestoneId(number)) as { milestone: number } | null;
    return row?.milestone;
  }

  /** R4 uses the same durable marks as R3 imports; conflicting legacy marks are never guessed. */
  mirrorMilestone(repo: string, id: number): number | undefined {
    const rows = this.store.db.query("SELECT number FROM milestone_imports WHERE repo=? AND milestone=? ORDER BY number LIMIT 2").all(githubRepo(repo), milestoneId(id)) as { number: number }[];
    if (rows.length > 1) throw new PreEffectToolRefusal("roadmap milestone has conflicting GitHub bindings; inspect imports before syncing");
    return rows[0]?.number;
  }

  bindMirrorMilestone(repo: string, id: number, number: number, now = Date.now()): void {
    const key = githubRepo(repo), local = milestoneId(id), remote = milestoneId(number), at = milestoneId(now);
    this.store.db.transaction(() => {
      if (!this.host.milestone(local)) throw new PreEffectToolRefusal("roadmap milestone no longer exists; inspect ahub roadmap list");
      const prior = this.host.mirrorMilestone(key, local), owner = this.host.importedMilestone(key, remote);
      if (prior !== undefined && prior !== remote || owner !== undefined && owner !== local) throw new PreEffectToolRefusal("roadmap GitHub binding conflicts with an existing milestone; inspect imports before syncing");
      if (prior === remote && owner === local) return;
      this.store.db.query("INSERT INTO milestone_imports(repo,number,milestone,at) VALUES(?,?,?,?)").run(key, remote, local, at);
    })();
  }

  /** One transaction: the milestone and its import mark exist together or not at all, so a repeat finds the mark. */
  importMilestone(repo: string, number: number, input: MilestoneInput, by: string, now = Date.now()): { milestone: Milestone; created: boolean } {
    const key = repo.toLowerCase();
    return this.store.db.transaction(() => {
      const prior = this.host.importedMilestone(key, number);
      const existing = prior === undefined ? undefined : this.host.milestone(prior);
      if (existing) return { milestone: existing, created: false };
      const milestone = this.host.newMilestone(input, by, now, true);
      this.store.db.query("INSERT OR REPLACE INTO milestone_imports(repo,number,milestone,at) VALUES(?,?,?,?)").run(key, milestoneId(number), milestone.id, milestoneId(now));
      return { milestone, created: true };
    })();
  }

  private currentMilestone(id: number, revision: number): Milestone {
    milestoneRevision(revision);
    const row = this.host.milestone(id);
    if (!row || row.revision !== revision) throw new PreEffectToolRefusal("roadmap revision changed; reload ahub roadmap show before retrying");
    return row;
  }

  private milestoneParent(id: number | undefined, parent: number | null): void {
    if (parent === null) return;
    if (parent === id) throw new PreEffectToolRefusal("roadmap milestone cannot parent itself; choose another parent with ahub roadmap edit");
    const ancestor = this.host.milestone(parent);
    if (!ancestor || ancestor.parent !== null) throw new PreEffectToolRefusal("roadmap parent must exist at the top level; inspect ahub roadmap list");
    if (id !== undefined && this.store.db.query("SELECT 1 FROM milestones WHERE parent=? LIMIT 1").get(id)) throw new PreEffectToolRefusal("roadmap nesting is limited to one level; move child milestones first");
  }

  private writeMilestone(id: number, patch: MilestonePatch, revision: number, event: MilestoneHistoryEntry, importLink = false): Milestone {
    const current = this.currentMilestone(id, revision), next = { ...current, ...patch };
    this.milestoneParent(id, next.parent);
    const settling = current.state !== next.state && (next.state === "done" || next.state === "dropped");
    // #2254: the import's own link carries the instruction that admitted it; no other event may claim that provenance.
    if (event.instructed && !(importLink && event.event === "linked" || settling && event.event === "state"))
      throw new PreEffectToolRefusal("instructed provenance is recorded only on a done or dropped verdict or a GitHub import link; ask the person to run ahub roadmap state, or ahub roadmap import-github --apply");
    if (current.history.length >= MILESTONE_HISTORY_LIMIT - 1 && !settling)
      throw new PreEffectToolRefusal(`roadmap history reserves its last slot for settlement; ask the person to run ahub roadmap state ${id} done or ahub roadmap state ${id} dropped`);
    const history = milestoneHistory([...current.history, event]);
    const result = this.store.db.query("UPDATE milestones SET title=?,outcome=?,state=?,horizon=?,milestone_order=?,target=?,parent=?,history=?,updated=?,revision=revision+1 WHERE id=? AND revision=?")
      .run(next.title, next.outcome, next.state, next.horizon, next.order, next.target, next.parent, JSON.stringify(history), event.at, id, revision);
    if (result.changes !== 1) throw new PreEffectToolRefusal("roadmap revision changed; reload ahub roadmap show before retrying");
    return this.host.milestone(id)!;
  }

  newRelease(name: string, goal: string, order: number, planner?: PeerId | null): Release {
    const now = Date.now(), selected = plannerValue(planner);
    const result = this.store.db.query("INSERT INTO releases(name,goal,release_order,created,updated,planner) VALUES(?,?,?,?,?,?)").run(name, goal, order, now, now, selected);
    return this.host.release(Number(result.lastInsertRowid))!;
  }

  release(id: number): Release | undefined {
    const row = this.store.db.query("SELECT * FROM releases WHERE id=?").get(id) as Record<string, unknown> | null;
    return row ? parseRelease(row) : undefined;
  }

  releases(): Release[] {
    return (this.store.db.query("SELECT * FROM releases ORDER BY release_order,id").all() as Record<string, unknown>[]).map(parseRelease);
  }

  updateRelease(id: number, patch: Partial<Pick<Release, "state" | "planner" | "plannedStart" | "cut" | "ship" | "train">>, revision: number): Release {
    const release = this.host.release(id);
    if (!release || release.revision !== revision) throw new Error("release revision changed");
    const next = { ...release, ...patch, planner: Object.hasOwn(patch, "planner") ? plannerValue(patch.planner) : release.planner ?? null }, now = Date.now();
    const moves: Record<ReleaseState, ReleaseState[]> = { planning: ["active", "dropped"], active: ["frozen", "dropped"], frozen: ["shipped", "dropped"], shipped: [], dropped: [] };
    if (next.state !== release.state && !moves[release.state].includes(next.state)) throw new Error("invalid release transition");
    if (patch.train && next.state !== release.state && ["frozen", "shipped"].includes(next.state)) {
      const event = next.train?.history.at(-1);
      if (event?.event === (next.state === "frozen" ? "cut" : "shipped")) event.at = now;
    }
    const dates = [next.plannedStart, next.cut, next.ship].filter((date): date is number => date !== null);
    if (dates.some(date => !Number.isSafeInteger(date) || date <= 0 || date > 8_640_000_000_000_000) || dates.some((date, i) => i > 0 && dates[i-1]! > date)) throw new Error("invalid release planned dates");
    const result = this.store.db.query("UPDATE releases SET state=?,planned_start=?,cut=?,ship=?,activated_at=?,frozen_at=?,shipped_at=?,updated=?,train=?,planner=?,revision=revision+1 WHERE id=? AND revision=?")
      .run(next.state, next.plannedStart, next.cut, next.ship, release.activatedAt ?? (next.state === "active" ? now : null), release.frozenAt ?? (next.state === "frozen" ? now : null), release.shippedAt ?? (next.state === "shipped" ? now : null), now, next.train === undefined ? null : JSON.stringify(next.train), next.planner, id, revision);
    if (result.changes !== 1) throw new Error("release revision changed");
    return this.host.release(id)!;
  }

  /** Cross-connection scope changes cannot race the final freeze write. */
  freezeRelease(id: number, revision: number, scope: Task[], train: NonNullable<Release["train"]>): Release {
    return this.store.db.transaction(() => {
      const release = this.host.release(id);
      if (!release || release.revision !== revision || release.state !== "active" || this.host.releases().some(row => row.id !== id && ["active", "frozen"].includes(row.state)) || JSON.stringify(this.host.list().filter(task => task.release === id)) !== JSON.stringify(scope)) throw new Error("release scope changed before freeze");
      return this.host.updateRelease(id, { state: "frozen", train }, revision);
    })();
  }

  recordOutcome(peer: PeerId, cls: TaskClass, ok: boolean, at = Date.now()): void {
    this.store.db.query("INSERT INTO outcomes (peer, class, ok, at) VALUES (?, ?, ?, ?)").run(peer, cls, ok ? 1 : 0, at);
    this.store.db.query("DELETE FROM outcomes WHERE at < ?").run(at - OUTCOMES_KEPT_MS); // nothing older is read
  }

  outcomes(cls: TaskClass, since: number): { peer: PeerId; ok: number; at: number }[] {
    return this.store.db.query("SELECT peer, ok, at FROM outcomes WHERE class = ? AND at >= ?").all(cls, since) as { peer: PeerId; ok: number; at: number }[];
  }

  recordReview(r: Omit<ReviewOutcome, "at">, at = Date.now()): void {
    this.store.db.query("INSERT INTO reviews (implementer, reviewer, class, kind, task, at) VALUES (?, ?, ?, ?, ?, ?)").run(r.implementer, r.reviewer, r.class, r.kind, r.task, at);
  }

  /** One task's review outcomes, or a class's (for reviewer choice). */
  reviews(where: { task: number } | { class: TaskClass }): ReviewOutcome[] {
    return ("task" in where
      ? this.store.db.query("SELECT * FROM reviews WHERE task = ? ORDER BY at").all(where.task)
      : this.store.db.query("SELECT * FROM reviews WHERE class = ? ORDER BY at").all(where.class)) as ReviewOutcome[];
  }

  /** A short-circuit SQL presence read; no task, receipt or history body is hydrated into JS. */
  hasConductorManualState(): boolean {
    const row = this.store.db.query(`SELECT EXISTS(
      SELECT 1 FROM tasks, json_each(CASE WHEN json_valid(tasks.history) THEN tasks.history ELSE '[]' END) AS entry
      WHERE tasks.state NOT IN ('approved','cancelled') AND CASE WHEN json_valid(entry.value)
        THEN json_type(entry.value,'$.conductorManual') IS NOT NULL ELSE 0 END
    ) AS present`).get() as { present: number };
    return row.present === 1;
  }

  hasPlannerState(): boolean {
    const row = this.store.db.query(`SELECT
      EXISTS(SELECT 1 FROM tasks WHERE planner IS NOT NULL) OR
      EXISTS(SELECT 1 FROM releases WHERE planner IS NOT NULL) OR
      EXISTS(SELECT 1 FROM tasks WHERE CASE WHEN json_valid(sdlc) THEN
        json_type(sdlc,'$.planReview.planAuthor') IS NOT NULL OR json_type(sdlc,'$.planReview.selfReview') IS NOT NULL ELSE 0 END) OR
      EXISTS(SELECT 1 FROM tasks, json_each(CASE WHEN json_valid(tasks.history) THEN tasks.history ELSE '[]' END) AS entry
        WHERE CASE WHEN json_valid(entry.value) THEN json_type(entry.value,'$.planAuthor') IS NOT NULL OR json_type(entry.value,'$.selfReview') IS NOT NULL ELSE 0 END)
      AS present`).get() as { present: number };
    return row.present === 1;
  }
}
