// #1830 S4b: the roadmap placement, triage, decomposition and import methods of `Tasks`, moved whole beside `tasks-roadmap.ts`. Same shape: an explicit `RoadmapPlanHost` of `Tasks` callbacks, delegating methods left in `Tasks`,
// no board write outside a `Tasks` callback, and the in-flight publish and accept sets live on the instance, never at module level.
import { parseMilestoneInput, milestoneId, milestoneLinkRef, type Milestone, type MilestoneSuggestion, type DecomposePart, type DecomposeIntake, type MilestoneDecomposition, type DecompositionAccept } from "./roadmap.ts";
import { milestoneViews, type MilestoneView } from "./roadmap-view.ts";
import { computeUnplaced, type UnplacedResult } from "./roadmap-unplaced.ts";
import { buildTriagePrompt, parseTriage, TRIAGE_BATCH, type TriageItem } from "./roadmap-triage.ts";
import { buildDecomposePrompt, parseDecomposition, planPartPublish, DECOMPOSE_ITEMS, DECOMPOSE_PATHS, type DecomposeItem, type PublishDraft, type PublishPlanPart } from "./roadmap-decompose.ts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { readGitHubIssuePages, readGitHubMilestonePages } from "./github-import.ts";
import { HOST_ROADMAP_DRAFT, CLASSES, type TaskClass } from "./board.ts";
import { HUB, sanitize, USER, type PeerId } from "./envelope.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type SdlcGh } from "./sdlc.ts";
import type { Task, TaskPlan, TaskRefs, SpecTaskReport } from "./board.ts";
import type { MilestonePatch, MilestoneState } from "./roadmap.ts";
import type { RoadmapSnapshot } from "./roadmap-view.ts";
import type { SpecsCheckReport, SpecsCoverReport } from "./specs.ts";
import type { GitHubSource } from "./github-import.ts";
import type { PiiVerdict } from "./inference.ts";
import type { TaskRepositories } from "./task-repository.ts";
import type { Tasks, TasksDeps } from "./tasks.ts";

/** What the moved methods call back into `Tasks` for: each member is the `Tasks` member of that name, unchanged. */
export interface RoadmapPlanHost {
  readonly incomingBacklog: Set<number>;
  readonly isPii: (task: Pick<Task, "signals">) => boolean;
  milestoneShow(by: PeerId, id: number): MilestoneView;
  propose(by: PeerId, input: { title?: string; detail?: string; class?: string; role?: unknown; reason?: unknown; refs?: TaskRefs; plan?: TaskPlan; owner?: PeerId; after?: unknown; urgent?: unknown; needs_network?: unknown; needs_worktree?: unknown; backlog?: unknown; draft?: unknown; goal?: unknown; [HOST_ROADMAP_DRAFT]?: unknown }, external?: GitHubSource, created?: () => void, fence?: () => string | undefined, hostCreatedHook?: (task: Task) => void): Promise<Task>;
  readonly publicMetadataText: (text: string) => boolean;
  publicView(task: Task, fullHistory?: boolean): Record<string, unknown>;
  releaseNotice(line: string, run?: () => unknown): void;
  roadmapApplyAuthority(by: PeerId): void;
  roadmapCurrent(id: unknown, state?: MilestoneState): Milestone;
  roadmapGh(run?: SdlcGh): SdlcGh;
  roadmapParsed<T>(read: () => T): T;
  roadmapReadAuthority(by: PeerId): void;
  roadmapRepo(raw: unknown): string | undefined;
  roadmapRepository(): string;
  roadmapResult(by: PeerId, id: number): MilestoneView;
  roadmapScreen(fields: MilestonePatch): Promise<void>;
  roadmapSnapshot(by: PeerId, specs?: () => SpecsCheckReport | SpecsCoverReport | undefined): RoadmapSnapshot;
  roadmapWriteAuthority(by: PeerId): () => void;
  screenCall(text: string): Promise<PiiVerdict>;
  readonly screenOn: () => boolean;
}

export class RoadmapPlanDomain {
  constructor(private readonly d: TasksDeps, private readonly host: RoadmapPlanHost) {}
  private readonly roadmapPublishes = new Set<number>();
  private readonly decompositionAccepts = new Map<string, Promise<unknown>>();


  /** Issues, tasks and specs that no live milestone places, each with its reason. Private tasks are counted and never named. */
  async roadmapUnplaced(by: PeerId, input: { repo?: unknown } = {}, run?: SdlcGh): Promise<UnplacedResult & { repo: string | null }> {
    this.host.roadmapReadAuthority(by);
    const repo = this.host.roadmapRepo(input.repo);
    let issues: Awaited<ReturnType<typeof readGitHubIssuePages>> | undefined;
    try { issues = await readGitHubIssuePages({ ...(repo === undefined ? {} : { repo }) }, this.host.roadmapGh(run)); } catch { issues = undefined; }
    this.host.roadmapReadAuthority(by);
    let specs: { id: string; title: string; status: string | null }[] | undefined;
    try { const list = this.d.specsList?.(); if (list && !list.truncated && list.errors === 0) specs = list.specs; } catch { specs = undefined; }
    const snapshot = this.host.roadmapSnapshot(by);
    const result = computeUnplaced({ milestones: snapshot.milestones, links: snapshot.links, tasks: snapshot.tasks, issues, specs, issueOf: snapshot.issueOf, privateTask: snapshot.privateTask, publicText: snapshot.publicText });
    return { ...result, repo: issues?.repo ?? repo ?? null };
  }

  /** Pending and settled suggestions as a caller may read them: public text only. */
  milestoneSuggestions(by: PeerId, state?: MilestoneSuggestion["state"]): MilestoneSuggestion[] {
    this.host.roadmapReadAuthority(by);
    return this.d.board.suggestions(state).filter(row => this.suggestionPublic(row));
  }

  suggestionPublic(row: MilestoneSuggestion): boolean {
    const text = [row.ref, row.citeItem, row.citeMilestone ?? "", row.proposal?.title ?? "", row.proposal?.outcome ?? ""].join("\n");
    if (!this.host.publicMetadataText(text)) return false;
    if (row.kind !== "task") return true;
    const task = this.d.board.get(Number(row.ref));
    return task !== undefined && !this.host.isPii(task) && !task.signals.includes("pii");
  }

  /**
   * Ask the hub's model where unplaced items belong. The model sees only public text, answers are checked against what it was shown
   * (ids offered, cited words present), saved as pending suggestions, and nothing is linked: that is `roadmapAccept`.
   */
  async roadmapTriage(by: PeerId, input: { repo?: unknown } = {}, run?: SdlcGh): Promise<{ suggestions: MilestoneSuggestion[]; asked: number; dropped: number; partial: boolean; unavailable: string | null }> {
    const current = this.host.roadmapWriteAuthority(by);
    const unplaced = await this.roadmapUnplaced(by, input, run);
    current();
    const snapshot = this.host.roadmapSnapshot(by), views = milestoneViews(snapshot);
    const pending = new Set(this.d.board.suggestions("pending").map(row => `${row.kind}:${row.ref}`));
    const items: TriageItem[] = [
      ...unplaced.tasks.map(row => ({ kind: "task" as const, ref: String(row.id), text: row.title })),
      ...unplaced.issues.map(row => ({ kind: "issue" as const, ref: row.ref, text: row.title })),
      ...unplaced.specs.map(row => ({ kind: "spec" as const, ref: row.id, text: row.title })),
    ].filter(item => !pending.has(`${item.kind}:${item.ref}`));
    const live = views.filter(view => view.state !== "done" && view.state !== "dropped" && view.title !== "[withheld]");
    const batch = items.slice(0, TRIAGE_BATCH);
    const done = (suggestions: MilestoneSuggestion[], dropped: number, unavailable: string | null) => ({ suggestions, asked: batch.length, dropped, partial: unplaced.partial || items.length > batch.length, unavailable });
    if (!batch.length) return done([], 0, null);
    if (!this.d.roadmapModel) return done([], 0, "no hub model is configured for roadmap triage");
    const prompt = buildTriagePrompt(batch, live.map(view => ({ id: view.id, title: view.title, outcome: view.outcome })));
    const answer = await this.d.roadmapModel(prompt.system, prompt.user, () => { try { current(); return true; } catch { return false; } });
    current();
    if (!answer) return done([], 0, "the hub model gave no answer; retry ahub roadmap triage later");
    const parsed = parseTriage(answer, prompt), saved: MilestoneSuggestion[] = [], at = this.d.now?.() ?? Date.now();
    for (const row of parsed.suggestions) {
      // Re-screen at the write: what is stored is public planning text only, and a milestone that has since settled is not a target.
      if (row.milestone !== null) { const target = this.d.board.milestone(row.milestone); if (!target || ["done", "dropped"].includes(target.state)) continue; }
      const text = [row.ref, row.citeItem, row.citeMilestone ?? "", row.proposal?.title ?? "", row.proposal?.outcome ?? ""].join("\n");
      if (!this.host.publicMetadataText(text)) continue;
      if (this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear") continue;
      current();
      // A model's answer, attributed to the hub (never to the asker), is advisory data: no ask or memory path reads this table.
      const made = this.d.board.addSuggestion(row, "hub", at);
      if (made) saved.push(made);
    }
    return done(saved, parsed.dropped + parsed.suggestions.length - saved.length, null);
  }

  /**
   * R2 (#1480) part 1: ask the hub's model how one milestone decomposes. The model sees only the milestone's public text, the
   * specs it links and the issues it links; each part must cite an id it was shown, and the answer is saved as a hub-attributed
   * model answer. Nothing is intaken, linked, published or accepted here.
   */
  async roadmapDecompose(by: PeerId, rawId: unknown, run?: SdlcGh): Promise<{ milestone: number; parts: DecomposePart[]; dropped: number; saved: MilestoneDecomposition | null; unavailable: string | null }> {
    const current = this.host.roadmapWriteAuthority(by);
    const id = this.host.roadmapParsed(() => milestoneId(rawId)), view = this.host.milestoneShow(by, id);
    current();
    if (view.title === "[withheld]" || view.outcome === "[withheld]") throw new PreEffectToolRefusal("milestone text is not cleared for public planning; remove private content before ahub roadmap decompose");
    const done = (parts: DecomposePart[], dropped: number, saved: MilestoneDecomposition | null, unavailable: string | null) => ({ milestone: id, parts, dropped, saved, unavailable });
    const publicText = (value: string): boolean => { try { return this.host.publicMetadataText(value); } catch { return false; } };
    let rows: { id: string; title: string; status: string | null; type?: string; paths?: string[] }[] | undefined;
    try { const list = this.d.specsList?.(); if (list && !list.truncated && list.errors === 0) rows = list.specs; } catch { rows = undefined; }
    const linked = new Set(view.specs.map(row => row.id));
    // Every field that enters the prompt passes the same public screen R3's unplaced list uses; a spec that fails it is not
    // offered at all, exactly as an unplaced spec is dropped from triage.
    const summaries = (rows ?? []).filter(row => linked.has(row.id)
      && [row.id, row.title, ...(row.type ? [row.type] : []), ...(row.status ? [row.status] : []), ...(row.paths ?? []).slice(0, DECOMPOSE_PATHS)].every(publicText));
    // The milestone's own context is the goal and architecture specs it links; when it links only other types, those are its context.
    const top = summaries.filter(row => row.type === "goal" || row.type === "architecture");
    const specs: DecomposeItem[] = (top.length ? top : summaries).map(row => ({ ref: row.id, label: `spec ${row.id}`,
      text: `${row.title} (${row.type || "spec"}${row.status ? `, ${row.status}` : ""})${row.paths?.length ? ` covers: ${row.paths.slice(0, DECOMPOSE_PATHS).join(", ")}` : ""}` }));
    // Titles for linked issues come from the same bounded page read R3 uses. A ref outside that repository, an unreadable
    // page, or a title the public screen refuses still offers its id with no text, so a part can cite it; the milestone's own
    // links are the only source of refs.
    const refs = view.issues.map(row => row.ref), first = refs.length ? /^([^#]+)#[1-9][0-9]*$/.exec(refs[0]!)![1]! : undefined;
    const titles = new Map<string, string>();
    if (first !== undefined) {
      try { const page = await readGitHubIssuePages({ repo: first }, this.host.roadmapGh(run)); current(); for (const row of page.rows) if (publicText(row.title)) titles.set(`${page.repo}#${row.number}`, row.title); }
      catch { /* unavailable titles are not an empty list: the ref is still offered */ }
    }
    const issues: DecomposeItem[] = refs.map(ref => ({ ref, label: `issue ${ref}`, text: titles.get(ref) ?? "" }));
    if (!specs.length && !issues.length) return done([], 0, null, "the milestone links no spec or issue to decompose from");
    if (!this.d.roadmapModel) return done([], 0, null, "no hub model is configured for roadmap decompose");
    const prompt = buildDecomposePrompt({ milestone: { id, title: view.title, outcome: view.outcome }, specs: specs.slice(0, DECOMPOSE_ITEMS), issues: issues.slice(0, DECOMPOSE_ITEMS) });
    const answer = await this.d.roadmapModel(prompt.system, prompt.user, () => { try { current(); return true; } catch { return false; } });
    current();
    if (!answer) return done([], 0, null, "the hub model gave no answer; retry ahub roadmap decompose later");
    const parsed = parseDecomposition(answer, prompt), kept: DecomposePart[] = [];
    for (const part of parsed.parts) {
      // Re-screen at the write, exactly as triage does: what is stored is public planning text only.
      const text = [part.title, part.detail, ...part.cites].join("\n");
      if (!this.host.publicMetadataText(text)) continue;
      if (this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear") continue;
      current(); kept.push(part);
    }
    const dropped = parsed.dropped + parsed.parts.length - kept.length;
    if (!kept.length) return done([], dropped, null, null);
    const saved = this.d.board.addDecomposition({ milestone: id, parts: kept }, HUB, this.d.now?.() ?? Date.now());
    return done(kept, dropped, saved, null);
  }

  /**
   * R2 (#1480) part 2: accept one proposed part as a held intake draft. The draft is the existing intake hold (`draft` and
   * `backlog`): nothing offers, pulls or routes it until the person approves it with `ahub intake approve`, and this path grants
   * no new release authority. It carries the milestone link and the part's `spec`/`task` kind, each part is accepted on its own,
   * and a second accept of the same part returns the draft the first one made. The reply is a public view, so a private draft
   * reads `[withheld]` and no notice repeats the part's words. One accept per part runs at a time: a concurrent caller waits for
   * the attempt in flight and then reads the accept row, so two accepts of one part cannot make two drafts.
   */
  async roadmapDecomposePart(by: PeerId, rawId: unknown, rawPart: unknown): Promise<{ milestone: number; part: number; intake: DecomposeIntake; task: Record<string, unknown>; created: boolean }> {
    const current = this.host.roadmapWriteAuthority(by);
    const id = this.host.roadmapParsed(() => milestoneId(rawId)), part = this.host.roadmapParsed(() => milestoneId(rawPart));
    const view = this.host.milestoneShow(by, id);
    current();
    if (view.title === "[withheld]" || view.outcome === "[withheld]") throw new PreEffectToolRefusal("milestone text is not cleared for public planning; remove private content before accepting a part");
    const pending = this.d.board.pendingDecomposition(id);
    if (!pending) throw new PreEffectToolRefusal(`milestone ${id} has no pending decomposition; run ahub roadmap decompose ${id} first`);
    if (part > pending.parts.length) throw new PreEffectToolRefusal(`milestone ${id} holds ${pending.parts.length} proposed part${pending.parts.length === 1 ? "" : "s"}; run ahub roadmap decompose ${id} to read them again`);
    const chosen = pending.parts[part - 1]!;
    // A retry reads the draft the first accept made, and records the link again if an interrupted tail lost it.
    const earlier = this.roadmapAcceptedPart(by, id, pending.id, part);
    if (earlier) return earlier;
    const taskClass = CLASSES.includes(chosen.class as TaskClass) ? chosen.class as TaskClass : undefined;
    if (!taskClass) throw new PreEffectToolRefusal(`part ${part} names no hub task class; run ahub roadmap decompose ${id} to replace the answer`);
    // A milestone settled while its answer was pending refuses here, before any write. The same check runs again where the link
    // is written, and there it is best-effort: the draft is durable by then.
    this.host.roadmapCurrent(id);
    current();
    // One accept per part: a concurrent caller of the same part waits for the attempt in flight and then reads the accept row.
    const key = `${pending.id}:${part}`, running = this.decompositionAccepts.get(key);
    if (running) {
      await running.catch(() => undefined);
      const after = this.roadmapAcceptedPart(by, id, pending.id, part);
      if (after) return after;
      if (this.d.board.pendingDecomposition(id)?.id !== pending.id) throw new PreEffectToolRefusal(`milestone ${id} has a newer decomposition answer; run ahub roadmap decompose ${id} to read it again`);
    }
    const attempt = this.acceptDecompositionPartOnce(by, id, part, pending, chosen, taskClass);
    this.decompositionAccepts.set(key, attempt);
    try { return await attempt; } finally { if (this.decompositionAccepts.get(key) === attempt) this.decompositionAccepts.delete(key); }
  }

  /** The accept row's own draft, while that task exists: the retry's answer, with the milestone link recorded again. */
  roadmapAcceptedPart(by: PeerId, id: number, decomposition: number, part: number): { milestone: number; part: number; intake: DecomposeIntake; task: Record<string, unknown>; created: boolean } | undefined {
    const accepted = this.d.board.decompositionAccept(decomposition, part), earlier = accepted ? this.d.board.get(accepted.task) : undefined;
    if (!accepted || !earlier) return undefined;
    // Idempotent, so a missing link heals here; a milestone settled since refuses that as a notice, never as the caller's refusal.
    this.host.releaseNotice(`task #${earlier.id}: milestone ${id} part ${part} accepted without its milestone link`, () => {
      const milestone = this.host.roadmapCurrent(id);
      this.d.board.linkMilestone(id, "task", String(earlier.id), by, milestone.revision, this.d.now?.() ?? Date.now());
    });
    return { milestone: id, part, intake: accepted.intake, task: this.host.publicView(earlier), created: false };
  }

  /** One accept attempt: the durable draft, then a tail that records the hold and never refuses the caller. */
  async acceptDecompositionPartOnce(by: PeerId, id: number, part: number, pending: MilestoneDecomposition, chosen: DecomposePart, taskClass: TaskClass): Promise<{ milestone: number; part: number; intake: DecomposeIntake; task: Record<string, unknown>; created: boolean }> {
    const draft = await this.host.propose(by, { [HOST_ROADMAP_DRAFT]: true, title: chosen.title, detail: this.decompositionDraftDetail(chosen, id, part, pending.parts.length), class: taskClass, backlog: true, draft: true });
    // The task and its hold are saved, so nothing below may fail the caller: a planner is not told about a held draft, and the
    // accept row, the milestone link and the notice are best-effort in that order.
    this.host.incomingBacklog.delete(draft.id);
    this.host.releaseNotice(`task #${draft.id}: milestone ${id} part ${part} accepted without its accept record`, () => {
      this.d.board.acceptDecompositionPart({ decomposition: pending.id, milestone: id, part, task: draft.id, intake: chosen.intake }, by, this.d.now?.() ?? Date.now());
    });
    this.host.releaseNotice(`task #${draft.id}: milestone ${id} part ${part} accepted without its milestone link`, () => {
      const milestone = this.host.roadmapCurrent(id);
      this.d.board.linkMilestone(id, "task", String(draft.id), by, milestone.revision, this.d.now?.() ?? Date.now());
    });
    this.host.releaseNotice(`task #${draft.id}: milestone ${id} part ${part} accepted as a held intake draft`);
    return { milestone: id, part, intake: chosen.intake, task: this.host.publicView(this.d.board.get(draft.id) ?? draft), created: true };
  }

  /** The held draft's detail: the part's own words, then the one line a person reads before releasing it. */
  decompositionDraftDetail(part: DecomposePart, milestone: number, index: number, total: number): string {
    const kind = part.intake === "spec" ? "needs its own spec issue before implementation" : "a mechanical chore that goes straight to a task";
    return [part.detail, `Milestone ${milestone} part ${index} of ${total}: ${kind}. Cites: ${part.cites.join(", ")}.`, `Held until released: ahub intake approve`].join("\n\n");
  }

  /**
   * R2 (#1480) part 3: publish the milestone's held drafts to GitHub. `--publish` plans one issue per held `spec` part from a
   * complete reading of the holds and writes nothing; apply creates each issue through one gh call and links it to the
   * milestone: R1's own `issue` link, and the R4 membership field the create carries when the mirror has a binding, so this
   * path adds no second link. A `task` part is its own held draft, a released draft is no longer the hold's work, a private part
   * is only counted, and a refused or unconfirmed call leaves the draft held and names the failure.
   */
  async roadmapDecomposePublish(by: PeerId, rawId: unknown, input: { apply?: boolean; confirm?: string } = {}): Promise<{
    milestone: number; repo: string; githubMilestone: number | null; parts: PublishPlanPart[]; calls: string[][];
    skippedPrivate: number; skippedUnknown: number; fingerprint: string; applied: boolean; created: { part: number; task: number; issue: number }[];
  }> {
    const current = this.host.roadmapWriteAuthority(by);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => key !== "apply" && key !== "confirm")
        || input.apply !== undefined && typeof input.apply !== "boolean"
        || input.confirm !== undefined && (typeof input.confirm !== "string" || !/^[a-f0-9]{64}$/.test(input.confirm)))
      throw new PreEffectToolRefusal("invalid roadmap publish options; preview with ahub roadmap decompose <id> --publish before applying");
    if (input.apply && input.confirm === undefined) throw new PreEffectToolRefusal("roadmap decompose --apply needs its preview fingerprint; preview with ahub roadmap decompose <id> --publish first");
    if (input.apply) this.host.roadmapApplyAuthority(by);
    const id = this.host.roadmapParsed(() => milestoneId(rawId)), view = this.host.milestoneShow(by, id);
    if (view.title === "[withheld]" || view.outcome === "[withheld]") throw new PreEffectToolRefusal("milestone text is not cleared for public planning; remove private content before publishing a part");
    // A milestone settled while its drafts are held refuses here, before any read of GitHub or any write.
    this.host.roadmapCurrent(id);
    current();
    const repo = this.host.roadmapRepository(), config = this.d.roadmapConfig?.() ?? { github_mirror: false, github_write: "off" as const };
    // The GitHub milestone comes from the mirror binding, never from an argument; with the mirror off nothing is attached.
    const githubMilestone = config.github_mirror ? this.d.board.mirrorMilestone(repo, id) ?? null : null;
    const drafts: PublishDraft[] = [], held = new Map<number, DecompositionAccept>();
    let skippedPrivate = 0, skippedUnknown = 0;
    for (const accept of this.d.board.decompositionAcceptsFor(id)) {
      const task = this.d.board.get(accept.task);
      if (!task) continue;
      const part = this.d.board.decomposition(accept.decomposition)?.parts[accept.part - 1];
      // Without the answer a part's own words are gone; the draft stays held and the preview says to propose the parts again.
      const text = part ? [part.title, part.detail, ...part.cites].join("\n") : "";
      let privatePart = true;
      try { privatePart = this.host.isPii(task) || !part || !this.host.publicMetadataText(text); } catch { privatePart = true; }
      if (part && !privatePart && this.host.screenOn()) { const label = (await this.host.screenCall(text)).label; current(); privatePart = label !== "clear"; }
      if (!part) { skippedUnknown++; continue; }
      if (privatePart) { skippedPrivate++; continue; }
      held.set(task.id, accept);
      drafts.push({ part: accept.part, task: task.id, intake: accept.intake, title: part.title, detail: part.detail, cites: part.cites,
        published: this.d.board.decompositionPublish(accept.decomposition, accept.part) ?? null,
        hold: task.draft === true && task.state === "backlog" ? "held" : "released" });
    }
    const planned = planPartPublish({ project: this.d.project, repo, milestone: id, githubMilestone, parts: drafts });
    const fingerprint = createHash("sha256").update(JSON.stringify({ repo, milestone: id, githubMilestone, calls: planned.calls })).digest("hex");
    const reply = { milestone: id, repo, githubMilestone, ...planned, skippedPrivate, skippedUnknown, fingerprint, applied: false as boolean, created: [] as { part: number; task: number; issue: number }[] };
    if (!input.apply) return reply;
    if (input.confirm !== fingerprint) throw new PreEffectToolRefusal(`roadmap publish preview changed; run ahub roadmap decompose ${id} --publish and retry with --confirm ${fingerprint}`);
    current(); this.host.roadmapApplyAuthority(by); if (this.host.roadmapRepository() !== repo) throw new PreEffectToolRefusal("roadmap GitHub origin changed; preview the publish again");
    // A retried call whose first attempt is still creating must not POST every planned issue again: `INSERT OR IGNORE` would keep
    // the first publish row and GitHub would keep both issues. One apply per milestone, refused with the next step it can take.
    if (this.roadmapPublishes.has(id))
      throw new PreEffectToolRefusal(`a publish for milestone ${id} is already running; wait for it to finish and run ahub roadmap decompose ${id} --publish again`);
    this.roadmapPublishes.add(id);
    try {
      const creating = planned.parts.filter(row => row.action === "create"), created = reply.created;
      for (const [index, call] of planned.calls.entries()) {
        const row = creating[index]!, accept = held.get(row.task)!;
        // A part an earlier attempt already recorded has its issue: never POST it a second time.
        if (this.d.board.decompositionPublish(accept.decomposition, row.part) !== undefined) continue;
        const refused = `roadmap publish was refused for milestone ${id} part ${row.part}; the draft stays held and no issue was linked. Inspect ${repo} before retrying`;
        let result: Awaited<ReturnType<SdlcGh>>;
        try { result = await this.host.roadmapGh()(call, 10_000, undefined, 64 * 1024); }
        catch { throw new Error(`roadmap publish was not confirmed for milestone ${id} part ${row.part}; the draft stays held and no issue was linked. Inspect ${repo} before retrying`); }
        if (result.code !== 0 || Buffer.byteLength(result.stdout) > 64 * 1024) throw new Error(refused);
        let issue: number;
        try {
          const made = JSON.parse(result.stdout) as Record<string, unknown>;
          issue = milestoneId(made.number);
          if (made.title !== call.find(value => value.startsWith("title="))?.slice(6)
              || typeof made.html_url !== "string" || made.html_url.toLowerCase() !== `https://github.com/${repo}/issues/${issue}`) throw new Error("mismatch");
        } catch { throw new Error(`roadmap publish created an issue for milestone ${id} part ${row.part} but its answer was not confirmed; inspect ${repo} before retrying`); }
        // The issue exists, so nothing below may refuse the caller: the publish record and the milestone link are best effort.
        this.host.releaseNotice(`milestone ${id} part ${row.part}: issue ${repo}#${issue} created without its publish record`, () => {
          this.d.board.recordDecompositionPublish({ decomposition: accept.decomposition, milestone: id, part: row.part, issue }, by, this.d.now?.() ?? Date.now());
        });
        this.host.releaseNotice(`milestone ${id} part ${row.part}: issue ${repo}#${issue} created without its milestone link`, () => {
          const milestone = this.host.roadmapCurrent(id);
          this.d.board.linkMilestone(id, "issue", `${repo}#${issue}`, by, milestone.revision, this.d.now?.() ?? Date.now());
        });
        created.push({ part: row.part, task: row.task, issue });
      }
      reply.applied = true;
      return reply;
    } finally { this.roadmapPublishes.delete(id); }
  }

  /** Apply one suggestion through R1's own writers. A "new milestone" suggestion creates it first; a retry never creates a second. */
  async roadmapAccept(by: PeerId, rawId: unknown): Promise<{ suggestion: MilestoneSuggestion; milestone: MilestoneView }> {
    const current = this.host.roadmapWriteAuthority(by);
    const id = this.host.roadmapParsed(() => milestoneId(rawId)), row = this.d.board.suggestion(id);
    if (!row) throw new PreEffectToolRefusal("roadmap suggestion does not exist; use ahub roadmap triage");
    if (row.state !== "pending") throw new PreEffectToolRefusal(`roadmap suggestion was already ${row.state}; run ahub roadmap triage for current suggestions`);
    if (!this.suggestionPublic(row)) throw new PreEffectToolRefusal("roadmap suggestion text is no longer public; reject it with ahub roadmap reject");
    let target = row.milestone ?? this.d.board.suggestionCreated(id);
    if (target === undefined) {
      const proposal = row.proposal;
      if (!proposal) throw new PreEffectToolRefusal("roadmap suggestion has no target; reject it with ahub roadmap reject");
      const fields = this.host.roadmapParsed(() => parseMilestoneInput({ title: proposal.title, outcome: proposal.outcome }));
      await this.host.roadmapScreen(fields); current();
      const made = this.d.board.newMilestone(fields, by, this.d.now?.() ?? Date.now());
      this.d.board.setSuggestionCreated(id, made.id); target = made.id;
    }
    const milestone = this.host.roadmapCurrent(target);
    const ref = this.host.roadmapParsed(() => milestoneLinkRef(row.kind, row.ref));
    if (row.kind === "task" && !this.d.board.get(Number(ref))) throw new PreEffectToolRefusal("roadmap target does not exist; reject the suggestion with ahub roadmap reject");
    current();
    this.d.board.linkMilestone(target, row.kind, ref, by, milestone.revision, this.d.now?.() ?? Date.now());
    const settled = this.d.board.settleSuggestion(id, "accepted", by, this.d.now?.() ?? Date.now());
    return { suggestion: settled, milestone: this.host.roadmapResult(by, target) };
  }

  roadmapReject(by: PeerId, rawId: unknown): MilestoneSuggestion {
    this.host.roadmapWriteAuthority(by);
    const id = this.host.roadmapParsed(() => milestoneId(rawId));
    return this.d.board.settleSuggestion(id, "rejected", by, this.d.now?.() ?? Date.now());
  }

  /**
   * One-time import of open GitHub milestones as `proposed` milestones, linking their open issues. A dry run unless `apply`.
   * A repeat finds each milestone's import mark and each link, so a second `apply` changes nothing. Nothing is ever written to GitHub.
   */
  async roadmapImportGitHub(by: PeerId, input: { repo?: unknown; apply?: unknown } = {}, run?: SdlcGh): Promise<{
    repo: string; apply: boolean; partial: boolean; milestones: { number: number; title: string; milestone: number | null; action: "create" | "exists"; issues: string[]; newLinks: number }[]; created: number; linked: number; withheld: number;
  }> {
    // #2245: an apply is the person's and takes the roadmap write fence; a dry run only reads GitHub and the board, so any rostered peer
    // may ask for it under the roadmap read fence (its private turn, review-observer turn and recovery holds still apply).
    const apply = input.apply === true;
    if (!apply) this.host.roadmapReadAuthority(by);
    const current = apply ? this.host.roadmapWriteAuthority(by) : () => this.host.roadmapReadAuthority(by);
    if (apply && by !== USER) throw new PreEffectToolRefusal("GitHub milestone import is a console command; ask the person to run ahub roadmap import-github");
    if (input.apply !== undefined && typeof input.apply !== "boolean") throw new PreEffectToolRefusal("roadmap import apply must be true or false; omit it for a dry run");
    const gh = this.host.roadmapGh(run), repoInput = this.host.roadmapRepo(input.repo);
    const milestonePages = await readGitHubMilestonePages({ ...(repoInput === undefined ? {} : { repo: repoInput }) }, gh);
    const issuePages = await readGitHubIssuePages({ repo: milestonePages.repo }, gh);
    current();
    const issuesOf = new Map<number, string[]>();
    for (const row of issuePages.rows) if (row.milestone !== null) issuesOf.set(row.milestone, [...(issuesOf.get(row.milestone) ?? []), `${issuePages.repo}#${row.number}`]);
    const out: { number: number; title: string; milestone: number | null; action: "create" | "exists"; issues: string[]; newLinks: number }[] = [];
    let created = 0, linked = 0, withheld = 0;
    for (const source of milestonePages.rows) {
      const description = source.description || `Imported from GitHub milestone ${milestonePages.repo}#milestone/${source.number}`;
      let fields: ReturnType<typeof parseMilestoneInput>;
      try { fields = parseMilestoneInput({ title: source.title, outcome: description.slice(0, 4000), ...(source.due ? { target: source.due } : {}) }); }
      catch { withheld++; continue; }
      const prior = this.d.board.importedMilestone(milestonePages.repo, source.number), existing = prior === undefined ? undefined : this.d.board.milestone(prior);
      const refs = (issuesOf.get(source.number) ?? []).filter(ref => this.host.publicMetadataText(ref));
      const have = new Set(existing ? this.d.board.milestoneLinks(existing.id).filter(link => link.kind === "issue").map(link => link.ref) : []);
      const newRefs = refs.filter(ref => !have.has(ref));
      const text = `${fields.title}\n${fields.outcome}`;
      if (!this.host.publicMetadataText(text)) { withheld++; continue; }
      const row = { number: source.number, title: sanitize(fields.title), milestone: existing?.id ?? null, action: existing ? "exists" as const : "create" as const, issues: refs, newLinks: newRefs.length };
      if (apply) {
        // The model screen runs on apply only, for a milestone about to be created; a dry run lists what passes the pattern screen.
        if (!existing && this.host.screenOn() && (await this.host.screenCall(text)).label !== "clear") { withheld++; continue; }
        current();
        const made = this.d.board.importMilestone(milestonePages.repo, source.number, fields, by, this.d.now?.() ?? Date.now());
        if (made.created) created++;
        row.milestone = made.milestone.id;
        for (const ref of newRefs) {
          const live = this.d.board.milestone(made.milestone.id)!;
          // A settled milestone is final: an import never reopens or relinks it.
          if (["done", "dropped"].includes(live.state)) break;
          const before = this.d.board.milestoneLinks(made.milestone.id).length;
          this.d.board.linkMilestone(made.milestone.id, "issue", ref, by, live.revision, this.d.now?.() ?? Date.now(), true);
          if (this.d.board.milestoneLinks(made.milestone.id).length > before) linked++;
        }
      }
      out.push(row);
    }
    return { repo: milestonePages.repo, apply, partial: milestonePages.partial || issuePages.partial, milestones: out, created, linked, withheld };
  }

}
