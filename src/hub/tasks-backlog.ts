// #1830 S4e-2: backlog planning, pulls and notices. Tasks supplies the board write operations.
import { planningPatch, type PlanningFields } from "./planning.ts";
import { taskCanPlan, taskHasStarted, isClosedTaskState, type Board, type Task } from "./board.ts";
import { HUB, newEnvelope, sanitize, USER, type PeerId } from "./envelope.ts";
import { assign, classPolicy, isRemotePeerId, peerEntry, type Assignment } from "./routing.ts";
import { realPath } from "./project.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { definitionOf as builtinDefinitionOf } from "../adapters/registry.ts";
import { plannerGrooming, plannedStartPending } from "./task-sweep.ts";
import { planningIssueReceipt, readPlanIssueMetadata, sdlcConfig, type PlanIssueMetadata, sdlcGh } from "./sdlc.ts";
import { driftCardOf, driftCardUntouched } from "./agent-drift.ts";
import type { Tasks } from "./tasks.ts";
import type { TasksDeps } from "./tasks-types.ts";

/** #758: the planner "board changed" notice. Its body starts with this, so an unsettled copy is found (and replaced) by the prefix. */
const GROOM_NOTICE_PREFIX = "The board changed";
/** #758: a board change that needs no plan review is recorded at most once per planner in this window. */
export const GROOM_FYI_WINDOW_MS = 10 * 60_000;

interface BacklogHost {
  assignOwner: Tasks["assignOwner"];
  backfillIssueLinks: Tasks["backfillIssueLinks"];
  readonly excluded: Tasks["excluded"];
  explicitQueueAssignment: Tasks["explicitQueueAssignment"];
  entryBlocked: Tasks["entryBlocked"];
  fillPick: Tasks["fillPick"];
  fillSlot: Tasks["fillSlot"];
  autoBacklogOwner: Tasks["autoBacklogOwner"];
  readyOrder: Tasks["readyOrder"];
  cancellationHint: Tasks["cancellationHint"];
  hasPersonReservation: Tasks["hasPersonReservation"];
  health: Tasks["health"];
  readonly isPii: Tasks["isPii"];
  personUnassigned: Tasks["personUnassigned"];
  ownedReadyDependents: Tasks["ownedReadyDependents"];
  ownedReadyNow: Tasks["ownedReadyNow"];
  ownerRefusals: Tasks["ownerRefusals"];
  planIssueIdentity: Tasks["planIssueIdentity"];
  plannerAssignment: Tasks["plannerAssignment"];
  plannerBinding: Tasks["plannerBinding"];
  plannerPullRecord: Tasks["plannerPullRecord"];
  plannerRefusal: Tasks["plannerRefusal"];
  reservationRefusal: Tasks["reservationRefusal"];
  /** #2252: planner authority plus the configured conductor, inside its admitted backlog operation. */
  backlogAuthority: Tasks["backlogAuthority"];
  planningAuthority: Tasks["planningAuthority"];
  planningRecorded: Tasks["planningRecorded"];
  prerequisiteOf: Tasks["prerequisiteOf"];
  readonly publicMetadataText: Tasks["publicMetadataText"];
  readonly publicTitle: Tasks["publicTitle"];
  publicView: Tasks["publicView"];
  enqueueAutoPull: Tasks["enqueueAutoPull"];
  queueAutoPulls: Tasks["queueAutoPulls"];
  releaseNotice: Tasks["releaseNotice"];
  requestCheck: Tasks["requestCheck"];
  requireCapabilities: Tasks["requireCapabilities"];
  stalled: Tasks["stalled"];
  states: Tasks["states"];
  studyDispatchCheck: Tasks["studyDispatchCheck"];
  taskPlanner: Tasks["taskPlanner"];
  topReservedReady: Tasks["topReservedReady"];
  readonly waitsFor: Tasks["waitsFor"];
  wip: Tasks["wip"];
  wipLimit: Tasks["wipLimit"];
  withholds: Tasks["withholds"];
  saveBacklogPlan: Board["plan"];
  savePlannedPull: Board["pullPlanned"];
}

export class BacklogDomain {
  constructor(private readonly d: TasksDeps, private readonly host: BacklogHost) {}

  readonly incomingBacklog = new Set<number>();

  private readonly plannerBacklog = new Map<PeerId, Set<number>>();

  readonly plannerBlockedQueue = new Map<PeerId, string>();

  readonly knownPlanners = new Set<PeerId>();

  /**
   * #758: what the planner board-changed notice has read of the board. `revision` is the board status revision last scanned, `lengths` each task's
   * history length at that scan (so only entries added since are read), `pending` what each planner has not yet been told (`review`: a planning
   * revision or dependency change of a card it plans; `other`: a state move, review or assignment) and `sent` when it was last told.
   * ponytail: a scan lists the whole board once per status revision (at most one per flush); the upgrade is an indexed history read.
   */
  private readonly groomScan = { revision: -1, lengths: new Map<number, number>(), deps: new Map<number, string>(), pending: new Map<PeerId, { review: boolean; other: boolean }>(), sent: new Map<PeerId, { fyiAt: number }>() };

  readonly autoPullAttached = new Set<PeerId>();

  autoPullForAttachment(peer: PeerId): void {
    if (this.autoPullAttached.has(peer) || this.d.autoPull?.() !== true) return;
    this.autoPullAttached.add(peer);
    // #1626 B: a ready unowned task also starts a pull, so a reservation is not needed.
    if (this.host.topReservedReady(peer, undefined, true) || this.unreservedPick(peer) || this.host.fillPick(peer)) this.host.queueAutoPulls(new Set([peer]), "peer available");
  }

  /** Write-driven wake-ups (#785): one unsettled ids-only task notice per planner, never a polling pull. */
  writePlannerNotices(task: Task, before: ReadonlyMap<PeerId, number>, approved = false): void {
    this.host.releaseNotice(`task #${task.id}: could not notify planner about ready work`, () => {
      const now = this.d.now?.() ?? Date.now();
      const changes = new Map<PeerId, { capacity: Set<PeerId>; ready: Set<number>; owned: Set<number> }>();
      const add = (planner: PeerId, peer?: PeerId, id?: number, owned?: number) => {
        if (!this.d.bus.isRostered(planner)) return;
        const change = changes.get(planner) ?? { capacity: new Set<PeerId>(), ready: new Set<number>(), owned: new Set<number>() };
        if (peer) change.capacity.add(peer);
        if (id !== undefined) change.ready.add(id);
        if (owned !== undefined) change.owned.add(owned);
        changes.set(planner, change);
      };
      const released = new Set<PeerId>();
      const readied = new Set<PeerId>();
      for (const [peer, used] of before) if (this.host.wip(peer) < used) { released.add(peer); for (const planner of this.host.taskPlanner(task)) add(planner, peer); }
      if (approved) for (const card of this.d.board.list("backlog")) {
        if (card.deps?.includes(task.id) && !this.host.waitsFor(card).length && !plannedStartPending(card, now)) {
          for (const planner of this.host.taskPlanner(card)) add(planner, undefined, card.id);
          if (card.reserved) readied.add(card.reserved);
        }
      }
      // #1801: a dependent that already has an owner is ready too; the planner sees it beside the reserved ready ones.
      if (approved) for (const card of this.host.ownedReadyDependents(task)) for (const planner of this.host.taskPlanner(card)) add(planner, undefined, undefined, card.id);
      for (const [planner, change] of changes) this.host.releaseNotice(`could not notify planner ${planner} about ready work`, () => {
        const pending = this.d.bus.pendingEnvelopes(planner).filter(env => env.from === HUB && env.kind === "task" && env.body.startsWith("Planner work ready:"));
        // The bus retains these hub-written lines across restart; an in-memory cache would lose unsettled events.
        for (const env of pending) for (const line of env.body.split("\n")) {
          const capacity = /^capacity_released: (\S+) WIP \d+; reserved ready (?:#\d+|none)$/.exec(line);
          if (capacity) change.capacity.add(capacity[1]!);
          const ready = /^backlog_ready: #(\d+)$/.exec(line);
          if (ready && Number.isSafeInteger(Number(ready[1]))) change.ready.add(Number(ready[1]));
          const owned = /^owned_ready: #(\d+) \(\S+\)$/.exec(line);
          if (owned && Number.isSafeInteger(Number(owned[1]))) change.owned.add(Number(owned[1]));
        }
        const lines: string[] = [];
        for (const peer of change.capacity) {
          const top = this.host.topReservedReady(peer, planner);
          lines.push(`capacity_released: ${peer} WIP ${this.host.wip(peer)}; reserved ready ${top ? `#${top.id}` : "none"}`);
        }
        for (const id of change.ready) {
          const card = this.d.board.get(id);
          if (card?.state === "backlog" && this.host.taskPlanner(card).includes(planner) && !this.host.waitsFor(card).length && !plannedStartPending(card, now) && !this.host.entryBlocked(card)) lines.push(`backlog_ready: #${id}`);
          else change.ready.delete(id);
        }
        for (const id of change.owned) {
          const card = this.d.board.get(id);
          if (card?.owner && this.host.ownedReadyNow(card) && this.host.taskPlanner(card).includes(planner)) lines.push(`owned_ready: #${id} (${card.owner})`);
          else change.owned.delete(id);
        }
        for (const env of pending) this.d.bus.withdraw(env.id);
        const env = newEnvelope(HUB, sanitize(`Planner work ready:\n${lines.join("\n")}\nRead the current board before planning or pulling work.`), { to: [planner], kind: "task" });
        if (!this.d.bus.publish(env).includes(planner)) throw new Error("the notice was not queued");
      });
      // Only this write's own release or newly ready dependency, never a merged earlier notice.
      if (this.d.autoPull?.() === true) this.host.queueAutoPulls(released);
      if (this.d.autoPull?.() === true) this.host.queueAutoPulls(new Set([...readied].filter(peer => !released.has(peer))), "backlog ready");
    });
  }

  /** Whether the hub may still start work on its own: the setting is on, and no recovery, shutdown or storage hold is active. Read at entry and again right before the assignment write. */
  autoPullAdmitted(): boolean {
    return this.d.autoPull?.() === true && !this.d.sweepHeld?.() && !this.d.bus.isRecoveryHeld && !this.d.bus.storageError;
  }

  private unreservedEnabled(): boolean {
    return this.autoPullAdmitted() && this.d.autoPullUnreserved?.() === true;
  }

  private autoPullPlanner(card: Task): PeerId | undefined {
    return this.host.taskPlanner(card).find(planner => this.d.bus.isRostered(planner));
  }

  private unreservedReady(card: Task): boolean {
    return card.state === "backlog" && !card.owner && !card.reserved && !!this.autoPullPlanner(card)
      && !this.host.isPii(card) && !this.host.personUnassigned(card) && !this.host.entryBlocked(card)
      && !card.pinned && !card.needsPerson && !card.draft && taskCanPlan(card) && !this.host.waitsFor(card).length
      && !plannedStartPending(card, this.d.now?.() ?? Date.now())
      && (card.release == null || ["planning", "active"].includes(this.d.board.release(card.release)?.state ?? ""));
  }

  // Coalesce rows from the same commit/turn. Re-read the card and route on the serialized chain,
  // after compound writes (split, study, survey) and the writer's synchronous bookkeeping finish.
  private newlyReady = new Set<number>();
  observeReadiness(task: Task, previous?: Task): void {
    if (!this.unreservedEnabled()) return;
    if (task.state === "backlog" && (!previous || !this.unreservedReady(previous))) this.queueIfReady(task);
    if (task.state === "approved" && previous?.state !== "approved") {
      for (const card of this.d.board.list("backlog")) {
        if (card.deps?.includes(task.id)) this.queueIfReady(card);
      }
    }
  }

  private queueIfReady(task: Task): void {
    if (!this.unreservedOwner(task)) return;
    if (!this.newlyReady.size) this.host.enqueueAutoPull(() => this.pullAfterCommit());
    this.newlyReady.add(task.id);
  }

  private async pullAfterCommit(): Promise<void> {
    const ready = this.newlyReady;
    this.newlyReady = new Set();
    if (!this.unreservedEnabled()) return;
    const cards = [...ready].map(id => this.d.board.get(id)).filter((card): card is Task => !!card).sort(this.host.readyOrder);
    for (const card of cards) {
      const current = this.d.board.get(card.id);
      const peer = current && this.unreservedOwner(current);
      if (!peer) continue;
      const selected = this.firstReadyFor(peer);
      if (!selected) continue;
      await this.pullForPeer(selected, peer, "backlog ready", () => {
        const trigger = this.d.board.get(card.id);
        if (!trigger || this.unreservedOwner(trigger, peer) !== peer) return false;
        if (this.firstReadyFor(peer)?.id === selected.id) return true;
        // Priority or a reservation changed while admission was waiting. Preserve this trigger for a fresh pick.
        this.queueIfReady(trigger);
        return false;
      });
    }
  }

  unreservedOwner(card: Task, peer?: PeerId): PeerId | undefined {
    if (!this.unreservedEnabled() || !this.unreservedReady(card)) return;
    return this.host.autoBacklogOwner(card, peer);
  }

  unreservedPick(peer: PeerId): Task | undefined {
    if (!this.unreservedEnabled()) return;
    return this.d.board.list("backlog").sort(this.host.readyOrder).find(card => this.unreservedOwner(card, peer) === peer);
  }

  private firstReadyFor(peer: PeerId): Task | undefined {
    return this.host.topReservedReady(peer, undefined, true) ?? this.unreservedPick(peer);
  }

  async autoPull(peer: PeerId, cause: string): Promise<void> {
    if (!this.autoPullAdmitted()) return;
    const card = this.firstReadyFor(peer);
    if (card) await this.pullForPeer(card, peer, cause);
    else await this.host.fillSlot(peer, cause);
  }

  private async pullForPeer(card: Task, peer: PeerId, cause: string, selectionCurrent?: () => boolean): Promise<void> {
    const unreserved = !card.reserved;
    // The planner of record is the card's own: its bound planner, else the first current holder, and it must be rostered. A private card never gets here (topReservedReady skips it).
    const planner = this.autoPullPlanner(card);
    if (!planner) return;
    let selectionChanged = false;
    const reason = `auto_pull: ${cause} for ${peer}${unreserved ? " (unreserved)" : ""}; hub acted for planner ${planner}`;
    try {
      await this.pullPlanned(HUB, { id: card.id, revision: card.planningRevision ?? 0, reason }, { onBehalfOf: planner, ...(unreserved ? { candidate: peer } : {}), guard: () => {
        if (!this.autoPullAdmitted()) throw new PreEffectToolRefusal("auto pull is no longer admitted: tasks.auto_pull was turned off or a recovery, shutdown or storage hold began");
        if (selectionCurrent && !selectionCurrent()) {
          selectionChanged = true;
          // refusal:by-design world-action: the queued selection became stale; its readiness observer handles the new order
          throw new PreEffectToolRefusal("backlog readiness or order changed during admission");
        }
        const current = this.d.board.get(card.id);
        // refusal:by-design world-action: the card or available-peer inputs changed while the pull was waiting
        if (unreserved && (!current || this.unreservedOwner(current, peer) !== peer || this.autoPullPlanner(current) !== planner)) throw new PreEffectToolRefusal("unreserved backlog admission changed");
        if (current && plannedStartPending(current, this.d.now?.() ?? Date.now())) throw new PreEffectToolRefusal("auto pull is waiting for the planned start");
      } });
    } catch (e) {
      if (selectionChanged) return;
      // A guard refusal is the setting or a hold doing its job, not a failure to report.
      const current = this.d.board.get(card.id);
      if (!this.autoPullAdmitted() || current && plannedStartPending(current, this.d.now?.() ?? Date.now())) return;
      this.host.releaseNotice(`task ${this.host.publicTitle(card)}: auto_pull for ${peer} refused: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Keep routing refusals even when other peers also have known WIP or delivery pressure. */
  private pullRefusal(task: Task, assignment: Assignment): string {
    const known = this.host.plannerRefusal(task);
    const routing = this.host.ownerRefusals(assignment);
    return routing ? `${known}; ${routing}` : known;
  }

  async pullPlanned(by: PeerId, input: { id: number; revision: number; reason: string }, opts: { onBehalfOf?: PeerId; guard?: () => void; candidate?: PeerId } = {}): Promise<Task> {
    // #455: one authority check, made before the screen and again after it (a person may move the planner meanwhile).
    // #785 P1c: `by` is the actor the history records; the hub's opt-in auto pull names the planner it acts for, and that planner's authority is what is checked.
    if (opts.onBehalfOf !== undefined && by !== HUB) throw new PreEffectToolRefusal("only the hub pulls on a planner's behalf");
    const planner = opts.onBehalfOf ?? by;
    let queueAssignment: { current: () => void } | undefined;
    // `opts.guard` (the auto pull's own admission, #785 P1c) throws a PreEffectToolRefusal once the pull is no longer wanted; it runs wherever authority is rechecked, so it
    // also runs after the awaited PII screen and right before the assignment write, where a setting turned off or a recovery that began meanwhile must still stop it.
    const instructionCheck = this.host.requestCheck(by);
    // #2252: the planner's authority, with the admitted conductor admitted beside it; the actor stays `by`, never the person.
    const authorized = () => { instructionCheck(); this.host.backlogAuthority(planner); opts.guard?.(); queueAssignment?.current(); };
    authorized();
    if (!Number.isSafeInteger(input.id) || input.id <= 0 || !Number.isSafeInteger(input.revision) || input.revision < 0 || typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 1000) throw new PreEffectToolRefusal("planner pull needs an id, revision and bounded reason");
    queueAssignment = by !== HUB && opts.onBehalfOf === undefined && this.d.board.get(input.id)?.reserved
      ? this.host.explicitQueueAssignment(by, "owner", true) : undefined;
    queueAssignment?.current();
    const validate = () => {
      const task = this.d.board.get(input.id);
      if (task?.draft) throw new PreEffectToolRefusal(`task #${task.id} is an intake draft; the person approves it first`);
      if (!task || (task.planningRevision ?? 0) !== input.revision || task.state !== "backlog" || task.owner || !taskCanPlan(task) || task.pinned) throw new PreEffectToolRefusal("planner pull changed, pinned or already started");
      // #1176: the one gate every agent pull passes (a planner's hub_backlog_pull and the opt-in auto pull alike): a person-run leg is never pulled into an agent's To Do.
      if (task.needsPerson) throw new PreEffectToolRefusal(`task #${task.id} is a person-run leg: it waits on the person (live receipts, their accounts or approvals), so no agent is offered it; the person runs it or clears the mark with ahub backlog plan`);
      this.host.backlogAuthority(planner, task);
      const release = task.release == null ? undefined : this.d.board.release(task.release);
      if (task.release != null && (!release || ["frozen", "shipped", "dropped"].includes(release.state))) throw new PreEffectToolRefusal("planner pull requires unfrozen release scope");
      // refusal:by-design world-action: the dependency needs its own approval before this pull can proceed
      if (this.host.waitsFor(task).length) throw new PreEffectToolRefusal("planner pull waits for dependency approval");
      const priority = task.priority ?? (task.signals.includes("urgent") ? 0 : 2);
      if (priority === 0) {
        const goals = this.d.board.list().filter(goal => !isClosedTaskState(goal.state) && (goal.priority ?? (goal.signals.includes("urgent") ? 0 : 2)) === 0 && goal.rank != null && goal.history.some(entry => entry.by === USER && entry.planning?.fields.includes("rank")));
        const effectiveOrder = (candidate: Task) => goals.filter(goal => goal.id === candidate.id || this.host.prerequisiteOf(goal, candidate.id)).map(goal => ({ rank: goal.rank!, id: goal.id })).sort((a,b) => a.rank-b.rank || a.id-b.id)[0];
        const order = effectiveOrder(task) ?? { rank: task.rank ?? Number.MAX_SAFE_INTEGER, id: task.id };
        if (this.d.board.list("backlog").some(other => {
          if (other.id === task.id || this.host.prerequisiteOf(other, task.id) || (other.priority ?? (other.signals.includes("urgent") ? 0 : 2)) !== 0) return false;
          const competing = effectiveOrder(other);
          return !!competing && (competing.rank < order.rank || competing.rank === order.rank && competing.id < order.id);
        })) throw new PreEffectToolRefusal("a person's P0 backlog order is retained");
      }
      // refusal:by-design world-action: build entry needs a recorded spec and the current planning evidence before an automatic pull
      if (by === HUB && this.host.entryBlocked(task)) throw new PreEffectToolRefusal("build entry changed during automatic pull");
      const manualCapacityPeer = by !== HUB && task.reserved ? task.reserved : undefined;
      if (task.reserved && this.host.excluded(task, manualCapacityPeer).includes(task.reserved)) throw new PreEffectToolRefusal(this.host.plannerRefusal(task));
      const assignment = this.host.plannerAssignment(task, !!task.reserved, this.d.routing(), queueAssignment ? "owner" : undefined, undefined, manualCapacityPeer);
      if (opts.candidate && this.unreservedOwner(task, opts.candidate) === opts.candidate) return { task, owner: opts.candidate };
      if (!assignment.owner || opts.candidate) {
        // #1430: an unreserved card names what routing refused instead of dropping it, and every pull refusal names the route out.
        const personReserved = this.host.hasPersonReservation(task);
        const nextStep = personReserved ? "ask the person to change the reservation" : "reserve a peer with hub_backlog_plan fields.reserved, then pull again";
        const refusal = task.reserved
          ? `reserved peer ${task.reserved} cannot take the planner pull: ${assignment.refusals?.find(row => row.role === "owner" && row.peer === task.reserved)?.reason ?? "not eligible"}; ${this.host.plannerRefusal(task)}`
          : this.pullRefusal(task, assignment);
        throw new PreEffectToolRefusal(`${personReserved ? "a person's reservation is retained; " : ""}${refusal}; ${nextStep}`);
      }
      this.host.studyDispatchCheck(task, assignment.owner);
      return { task, owner: assignment.owner, assignment };
    };
    const initial = validate(), withheld = await this.host.withholds("note", input.reason, initial.task);
    authorized();
    const current = validate();
    if (current.task.reserved || opts.candidate) {
      return this.host.assignOwner(current.task, by, { candidates: [current.owner], namedOwner: current.owner, planner: true, refuseNamed: "pre", ...(queueAssignment ? { queueOverride: "owner" as const, current: queueAssignment.current } : {}),
        plannerPull: { revision: input.revision, note: input.reason.trim(), withheld, guard: () => {
          authorized();
          const checked = validate();
          // refusal:by-design operator-knowledge: reread the task to identify the current owner and revision before retrying
          if (checked.task.history.length !== current.task.history.length || checked.owner !== current.owner) throw new PreEffectToolRefusal("planner pull changed during admission");
        } } });
    }
    opts.guard?.();
    this.host.studyDispatchCheck(current.task, current.owner);
    const pulled = this.host.savePlannedPull(current.task.id, by, current.owner, input.revision, input.reason.trim(), withheld, this.host.plannerBinding(current.task, current.assignment!, true));
    this.host.planningRecorded({ by, task: pulled.id, fields: ["pull", "reserved"], revision: pulled.planningRevision! });
    return pulled;
  }

  backlogList(by: PeerId): Record<string, unknown>[] {
    this.host.planningAuthority(by);
    return this.d.board.list("backlog").sort((a, b) => (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) || a.id - b.id).map(task => this.host.publicView(task));
  }

  addPlannerBacklog(peer: PeerId, ids: readonly number[]): void {
    if (!this.d.roles?.[peer]?.includes("planner")) return;
    const pending = this.plannerBacklog.get(peer) ?? new Set<number>();
    for (const id of ids) {
      const task = this.d.board.get(id);
      if (task?.state === "backlog" && !task.draft && this.host.taskPlanner(task).includes(peer)) pending.add(id);
    }
    if (pending.size) this.plannerBacklog.set(peer, pending);
  }

  /**
   * The planner "board changed" notice (#758). Read only what was added to a card's history since the last scan, and tell each attached planner of
   * what it did not write itself and plans (`taskPlanner`, the #525-2 scoping): a planning revision or dependency change (in or outside a
   * `planning` entry) or the creation of a card is a task notice, replacing a copy that
   * is still unsettled so the planner meets the latest revision once; a state move, review or assignment is recorded at `fyi` weight (no turn),
   * at most once per planner per ten minutes. The hub's own bookkeeping entries tell nobody. A planner with no earlier notice gets one task notice
   * (a restart, or the first one after it was attached), as before.
   */
  private groomNotices(configured: readonly PeerId[], planners: readonly PeerId[]): void {
    const scan = this.groomScan, revision = this.d.board.statusRevision(), first = scan.revision < 0;
    if (scan.revision !== revision) {
      for (const task of this.d.board.list()) {
        const seen = scan.lengths.get(task.id), depsKey = JSON.stringify(task.deps ?? []), depsBefore = scan.deps.get(task.id);
        scan.lengths.set(task.id, task.history.length); scan.deps.set(task.id, depsKey);
        if (first || seen === task.history.length && depsBefore === depsKey) continue;
        const holders = this.host.taskPlanner(task);
        const tell = (author: string, review: boolean) => {
          for (const holder of configured) {              // every configured planner, so a change made while one was offline is not lost
            if (holder === author || !holders.includes(holder)) continue;
            const pending = scan.pending.get(holder) ?? { review: false, other: false };
            if (review) pending.review = true; else pending.other = true;
            scan.pending.set(holder, pending);
          }
        };
        // A card's creation (a propose, with or without `after`, a split child, a generated card) is new work to consolidate, so it needs a plan review.
        if (seen === undefined) tell(task.history[0]?.by ?? HUB, true);
        for (const entry of seen === undefined ? task.history.slice(1) : task.history.slice(seen)) {
          if (entry.by === HUB && entry.planning === undefined) continue;   // the hub's own bookkeeping (lifecycle links, sweeps, holds) is not a board change to tell anyone about
          tell(entry.by, entry.planning !== undefined);
        }
        // Dependencies changed outside a `planning` entry (a propose with `after`, a split, any other write): the same as a planning change.
        // Its author is the last entry's only when this scan saw a new entry; a write with no entry has no known author, so no planner is skipped.
        if (depsBefore !== undefined && depsBefore !== depsKey) tell(seen !== undefined && seen < task.history.length ? task.history.at(-1)!.by : "", true);
      }
      scan.revision = revision;
    }
    const now = this.d.now?.() ?? Date.now();
    const configuredFyiMin = this.d.groomFyiWindowMin?.();
    const fyiWindowMs = configuredFyiMin === undefined ? GROOM_FYI_WINDOW_MS : configuredFyiMin * 60_000;
    for (const peer of planners) {
      const told = scan.sent.get(peer), pending = scan.pending.get(peer);
      const review = told === undefined || pending?.review === true;
      if (!review && !pending?.other) continue;
      if (!review && now - told!.fyiAt < fyiWindowMs) { scan.pending.delete(peer); continue; }
      this.host.releaseNotice(`could not notify planner ${peer} about grooming`, () => {
        if (review) this.sendGroomNotice(peer, revision);
        else this.d.bus.publish(newEnvelope(HUB, `${GROOM_NOTICE_PREFIX} (board revision ${revision}): state moves, reviews or assignments only. No plan review is needed.`, { to: [peer], kind: "task", priority: "fyi" }));
        scan.pending.delete(peer);
        scan.sent.set(peer, { fyiAt: review ? told?.fyiAt ?? 0 : now });
      });
    }
  }

  /** The task-weight notice: an unsettled earlier copy for this planner is withdrawn and replaced, never a second one queued. */
  private sendGroomNotice(peer: PeerId, revision: number): void {
    const body = `${GROOM_NOTICE_PREFIX} (board revision ${revision}). Before offering or accepting build work, read hub_planner_groom and consolidate dependencies and priorities. Use planningRevision from the grooming item for that task or hub_task_show for hub_plan_review, including 0.`;
    for (const old of this.d.bus.pendingEnvelopes(peer)) if (old.from === HUB && old.kind === "task" && old.body.startsWith(GROOM_NOTICE_PREFIX)) this.d.bus.withdraw(old.id);
    const recipients = this.d.bus.publish(newEnvelope(HUB, body, { to: [peer], kind: "task" }));
    if (!recipients.includes(peer)) throw new Error("the notice was not queued");
  }

  /** One bounded ids-only batch per attached planner; failed or evicted copies stay pending. */
  flushPlannerNotices(): number {
    const configured = Object.entries(this.d.roles ?? {}).filter(([peer, roles]) => !isRemotePeerId(peer) && roles.includes("planner")).map(([peer]) => peer);
    for (const peer of this.knownPlanners) if (!configured.includes(peer)) {
      this.knownPlanners.delete(peer); this.plannerBacklog.delete(peer); this.plannerBlockedQueue.delete(peer);
      this.groomScan.pending.delete(peer); this.groomScan.sent.delete(peer);
    }
    for (const peer of configured) if (!this.knownPlanners.has(peer)) {
      this.knownPlanners.add(peer);
      const retained = this.d.bus.queuedBacklogIds(peer);
      this.addPlannerBacklog(peer, this.d.board.list("backlog").filter(task => !retained.has(task.id)).map(task => task.id));
    }
    const planners = configured.filter(peer => this.d.bus.isRostered(peer) && this.d.bus.peers.has(peer) && this.d.bus.stateOf(peer) !== "offline");
    if (!planners.length) return 0;
    if ((this.d.sdlc?.config().mode ?? "off") !== "off") this.groomNotices(configured, planners);
    for (const id of this.incomingBacklog) if (this.d.board.get(id)?.state !== "backlog") this.incomingBacklog.delete(id);
    // #2646: untouched drift cards stay pending, and never take one of the 64 places of a batch, until the early withdrawal has ended.
    const holdDrift = !!this.d.holdUntouchedDriftNotices?.();
    const held = (id: number): boolean => { if (!holdDrift) return false; const task = this.d.board.get(id); return !!task && !!driftCardOf(task) && driftCardUntouched(task); };
    const parkedIncoming = [...this.incomingBacklog].filter(held);
    for (const id of parkedIncoming) this.incomingBacklog.delete(id);
    const incoming = [...this.incomingBacklog].sort((a, b) => a - b).slice(0, 64);
    for (const id of parkedIncoming) this.incomingBacklog.add(id);
    if (incoming.length) {
      for (const peer of configured) {
        const queued = this.d.bus.queuedBacklogIds(peer);
        this.addPlannerBacklog(peer, incoming.filter(id => !queued.has(id)));
      }
    }
    for (const id of incoming) this.incomingBacklog.delete(id);
    const notified = new Set<number>();
    for (const peer of planners) {
      const pending = this.plannerBacklog.get(peer);
      if (!pending) continue;
      for (const id of pending) {
        const task = this.d.board.get(id);
        if (task?.state !== "backlog") pending.delete(id);
        else if (!this.host.taskPlanner(task).includes(peer)) {
          pending.delete(id);
          for (const recipient of this.host.taskPlanner(task)) this.addPlannerBacklog(recipient, [id]);
        }
      }
      const blockedQueue = this.plannerBlockedQueue.get(peer);
      if (blockedQueue !== undefined && blockedQueue === JSON.stringify(this.d.bus.queueIds(peer))) continue;
      this.plannerBlockedQueue.delete(peer);
      const parked = [...pending].filter(held);
      for (const id of parked) pending.delete(id);
      const ids = [...pending].sort((a, b) => a - b).slice(0, 64);
      for (const id of parked) pending.add(id);
      if (!ids.length) continue;
      // Remove before publish: an immediate overflow callback may put this recipient's ids back.
      for (const id of ids) pending.delete(id);
      try {
        const queued = this.d.bus.publish(newEnvelope(HUB, `Backlog items ${ids.map(id => `#${id}`).join(", ")}. Read hub_backlog_list and plan the next work with a reason for each change.`, { to: [peer], kind: "task", refs: { backlog: ids } }));
        if (!queued.includes(peer)) this.addPlannerBacklog(peer, ids);
        for (const id of ids) notified.add(id);
      } catch (error) { this.addPlannerBacklog(peer, ids); throw error; }
    }
    return notified.size;
  }

  async planBacklog(by: PeerId, input: { id: number; revision: number; fields?: unknown; reason: string }): Promise<Task> {
    const instructionCheck = this.host.requestCheck(by);
    // #2252: the admitted conductor plans too. A `fields.release` change below still asks the release's own planner: that decision is not this form's.
    this.host.backlogAuthority(by);
    if (!Number.isSafeInteger(input.id) || input.id <= 0 || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new PreEffectToolRefusal("invalid planning identity or revision");
    if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 1000) throw new PreEffectToolRefusal("planning needs a bounded reason");
    let patch: PlanningFields;
    try { patch = planningPatch(input.fields); } catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    const validate = () => {
      const task = this.d.board.get(input.id);
      // refusal:by-design operator-knowledge: reread the task to select its current planning revision
      if (!task || (task.planningRevision ?? 0) !== input.revision) throw new PreEffectToolRefusal("planning revision changed");
      this.host.backlogAuthority(by, task);
      if (patch.sdlc !== undefined) {
        if (task.state !== "backlog" || task.owner || taskHasStarted(task)) throw new PreEffectToolRefusal("issue identity changes require unstarted backlog work");
        if (by !== USER && this.host.isPii(task)) throw new PreEffectToolRefusal("private issue identity changes require the person");
        if (!this.host.isPii(task) && !this.host.publicMetadataText(JSON.stringify(patch.sdlc))) throw new PreEffectToolRefusal("planning identity metadata is private or sensitive");
      }
      // refusal:by-design human-authority: a closed task is final and further work needs a separate task
      if (isClosedTaskState(task.state)) throw new PreEffectToolRefusal("closed work is final");
      // #1176: marking a card an agent already owns (an offer in its queue, or work it accepted) would leave the agent on it: the offer is not withdrawn by a mark. Refused, with the way out named.
      if (patch.needsPerson === true && !task.needsPerson && (task.owner || !["backlog", "proposed"].includes(task.state))) throw new PreEffectToolRefusal(`task #${task.id} is already ${task.owner ? `${task.state} with ${task.owner}` : task.state}: take it off the agent first (its owner declines the offer with hub_task_decline), then mark it person-run.${this.host.cancellationHint(task) || ` For obsolete work use ahub task cancel ${task.id} --reason <text>`}`);
      if (by !== USER && (task.state !== "backlog" || !taskCanPlan(task) || task.pinned || Object.hasOwn(patch, "pinned"))) throw new PreEffectToolRefusal("planner changes only unpinned backlog work");
      // #1176: whether a leg is the person's to run is the person's call, set or cleared: an agent that could clear the mark would put the card back in front of an agent.
      if (by !== USER && (Object.hasOwn(patch, "needsPerson") || task.needsPerson)) throw new PreEffectToolRefusal("a person-run card is the person's to mark and plan: ask the person (ahub backlog plan <id> <revision> '{\"needsPerson\":true|false}' <reason>)");
      if (by !== USER && patch.rank !== undefined && task.history.some(entry => entry.by === USER && entry.planning?.fields.includes("rank"))) throw new PreEffectToolRefusal("a person's backlog order is retained");
      if (by !== USER && Object.hasOwn(patch, "reserved") && this.host.hasPersonReservation(task)) throw new PreEffectToolRefusal("a person's reservation is retained");
      if (Object.hasOwn(patch, "deps") || Object.hasOwn(patch, "reserved")) {
        const returnedUntouched = task.state === "backlog" && !task.owner && taskHasStarted(task) && taskCanPlan(task);
        if (!returnedUntouched) {
          if (task.state !== "backlog" || taskHasStarted(task) || task.owner) throw new PreEffectToolRefusal("dependency and reservation changes require unstarted backlog work");
        }
        const definitionOf = this.d.adapterCatalog?.definitionOf ?? builtinDefinitionOf;
        if (patch.reserved && !definitionOf(patch.reserved, this.d.instances?.()) && !this.d.bus.knownPeers().includes(patch.reserved) && !classPolicy(this.d.routing(), task.class)?.peers.includes(patch.reserved)) throw new PreEffectToolRefusal("reserved owner is not a supported or configured peer");
        if (patch.reserved && !this.d.bus.isRostered(patch.reserved)) throw new PreEffectToolRefusal("reserved owner is off roster");
        // #531 D3: a reservation for a peer routing leaves out for good could never be honoured. Say so, and who can lift it.
        const refusal = patch.reserved && this.host.reservationRefusal(task, patch.reserved);
        if (refusal) throw new PreEffectToolRefusal(`${refusal} Check the reservation with hub_task_show.`);
        if (patch.reserved) this.host.requireCapabilities(task, patch.reserved);
        const rows = new Map(this.d.board.list().map(row => [row.id, row]));
        const pending = [...(patch.deps ?? task.deps ?? [])], seen = new Set<number>();
        while (pending.length) {
          const id = pending.pop()!;
          if (id === task.id) throw new PreEffectToolRefusal("planning dependencies would form a cycle");
          if (seen.has(id)) continue;
          seen.add(id);
          const dependency = rows.get(id);
          if (!dependency) throw new PreEffectToolRefusal(`no dependency task #${id}`);
          pending.push(...(dependency.deps ?? []));
        }
      }
      const target = patch.release === undefined ? task.release : patch.release;
      if (target != null && !this.d.board.release(target)) throw new PreEffectToolRefusal("no such release");
      for (const id of new Set([task.release, target])) {
        if (id == null) continue;
        const release = this.d.board.release(id)!;
        if (Object.hasOwn(patch, "release")) {
          try { this.host.planningAuthority(by, release); }
          // refusal:by-design human-authority: a release change belongs to the release's planner or the person, not to the conductor's backlog plan (#2252 review).
          catch (error) { if (error instanceof PreEffectToolRefusal) throw new PreEffectToolRefusal(`${error.message}; a release change belongs to the release's own planner or the person, not to this caller's backlog plan: ask the person to run ahub backlog plan ${input.id} ${input.revision} with the release change in a terminal`); throw error; }
        }
        if (["shipped", "dropped"].includes(release.state)) throw new PreEffectToolRefusal("settled release scope is final");
        if (by !== USER && release.state === "frozen") throw new PreEffectToolRefusal("frozen release changes require a person");
      }
      return task;
    };
    const task = validate(), withheld = await this.host.withholds("note", input.reason, task);
    instructionCheck();
    this.host.backlogAuthority(by); // #455: or moved the planner
    const latest = validate(); // a person may have changed planning or frozen a release while the screen ran
    let receipt: Task["sdlc"];
    try { receipt = patch.sdlc === undefined ? undefined : planningIssueReceipt(patch.sdlc, latest.sdlc, this.d.sdlc?.config() ?? sdlcConfig(undefined)); }
    catch (error) { throw new PreEffectToolRefusal((error as Error).message); }
    const updated = this.host.saveBacklogPlan(task.id, by, patch, input.revision, input.reason.trim(), withheld, receipt);
    this.host.planningRecorded({ by, task: task.id, fields: Object.keys(patch), revision: updated.planningRevision! });
    if (updated.state === "backlog" && updated.reserved && ["reserved", "pinned", "deps", "plannedStart", "release", "needsPerson"].some(key => Object.hasOwn(patch, key)) && this.d.autoPull?.() === true)
      this.host.queueAutoPulls(new Set([updated.reserved]), "backlog planned");
    return updated; // persistence/readback failures must never claim no effect
  }

  async groomingDigest(by: PeerId, projection?: "public"): Promise<Record<string, unknown>> {
    this.host.planningAuthority(by);
    this.host.backfillIssueLinks(by); // #723: first, bounded, before the slow reads
    const included = (task: Task) => !isClosedTaskState(task.state) || task.state === "cancelled" && task.history.some(entry => !!entry.supersededBy);
    const snapshot = this.d.board.list().filter(included), issues = new Map<string, PlanIssueMetadata>(), attempted = new Set<string>();
    const deadline = performance.now() + 4_000;
    let reads = 0, incomplete = false;
    // ponytail: at most eight metadata reads within four seconds; add paginated revision-bound readback for larger boards.
    for (const listed of snapshot) {
      this.host.planningAuthority(by);
      const task = this.d.board.get(listed.id);
      if (!task || this.host.isPii(task) || isClosedTaskState(task.state)) continue;
      let source: { repo: string; issue: number } | undefined;
      try { source = this.host.planIssueIdentity(task); } catch { continue; }
      if (!source) continue;
      const key = `${source.repo.toLowerCase()}#${source.issue}`;
      if (attempted.has(key)) continue;
      attempted.add(key);
      if (reads >= 8 || performance.now() >= deadline) { incomplete = true; break; }
      reads++;
      const run = this.d.sdlc?.gh ?? sdlcGh;
      const issue = await readPlanIssueMetadata(source.repo, source.issue, (args, timeout, cwd, cap) => run(args, Math.max(1, Math.min(timeout ?? 10_000, deadline - performance.now())), cwd, cap));
      if (issue) issues.set(key, issue);
    }
    this.host.planningAuthority(by);
    const all = this.d.board.list(), current = all.filter(included), visible = current.filter(task => !this.host.isPii(task));
    // Include only bounded public dependency context, so approved intermediate phases do not disappear from reachability.
    const indexed = new Map(all.map(task => [task.id, task])), dependencies = new Map<number, readonly number[]>();
    const pending = visible.slice(0, 500).map(task => task.id).reverse(), visited = new Set<number>();
    while (pending.length && visited.size < 500) {
      const id = pending.pop()!; if (visited.has(id)) continue; visited.add(id);
      const task = indexed.get(id); if (!task || this.host.isPii(task)) continue;
      dependencies.set(id, task.deps ?? []); pending.push(...task.deps ?? []);
    }
    const dependencyTruncated = pending.some(id => !visited.has(id));
    const peers = [...new Set([...Object.keys(this.host.states()), ...current.flatMap(task => task.owner ? [task.owner] : [])])];
    const reviewedIssues = new Map(visible.flatMap(task => task.sdlc?.planReview?.issue ? [[task.id, task.sdlc.planReview.issue] as const] : []));
    const acceptedIssues = new Map(visible.flatMap(task => task.sdlc?.acceptance ? [[task.id, task.sdlc.acceptance] as const] : []));
    const currentNoWrites = new Set(this.host.stalled().filter(stall => stall.cause.kind === "no-writes").map(stall => stall.task));
    const blockers: { task: number; code: string }[] = this.d.board.stalls().filter(stall => stall.cause.kind !== "no-writes" || currentNoWrites.has(stall.task)).map(stall => ({ task: stall.task, code: stall.cause.code }));
    const health = this.host.health(), states = this.host.states(), routing = this.d.routing(), hostBlocks = this.d.plannerBlocks?.() ?? {};
    for (const task of visible.filter(task => !isClosedTaskState(task.state)).slice(0, 500)) {
      const hold = !task.owner && (task.state === "proposed" || task.state === "backlog") && this.host.entryBlocked(task);
      if (hold) blockers.push({ task: task.id, code: hold.code });
      const owner = task.owner ?? task.reserved;
      if (owner) for (const code of peerEntry(hostBlocks, owner) ?? []) blockers.push({ task: task.id, code });
      const result = assign(task.state === "backlog" ? { ...task, state: "proposed" } : task, states, routing, { ...health, waitsFor: this.host.waitsFor(task), ...(owner ? { candidates: [owner], namedOwner: owner } : {}) });
      if (!result.owner) for (const refusal of result.refusals ?? []) if (refusal.role === "owner") blockers.push({ task: task.id, code: refusal.code === "instance" || refusal.code === "family" ? "policy" : refusal.code });
      if (this.host.waitsFor(task).length) blockers.push({ task: task.id, code: "dependency" });
    }
    const digest = plannerGrooming(visible, { dependencies, dependencyTruncated, repository: this.d.repository ?? `path:${realPath(this.d.cwd)}`, now: this.d.now?.() ?? Date.now(),
      limits: Object.fromEntries(peers.map(peer => [peer, this.host.wipLimit(peer)])), wip: Object.fromEntries(peers.map(peer => [peer, this.host.wip(peer)])),
      states, issues, reviewedIssues, acceptedIssues, blockers });
    // Public rows use the same post-readback snapshot and visibility filter as the findings.
    const items = projection === "public" ? digest.items.map(item => {
      const task = indexed.get(item.task);
      return task && !isClosedTaskState(task.state) ? { ...item, planningRevision: task.planningRevision ?? 0 } : item;
    }) : digest.items;
    return { ...digest, items, truncated: digest.truncated || incomplete, ...(current.some(task => this.host.isPii(task)) ? { privateTasks: "withheld" } : {}) };
  }

  /**
   * What counts toward `owner`'s WIP, split for a refusal and for #1080: `offered` is work handed to the owner that it has not accepted
   * (state proposed), `reserved` is ownerless planner-pulled work held for it, and `accepted` is everything the owner is actually carrying
   * (in progress, changes requested, in review).
   */
  wipSplit(owner: PeerId, except: number): { accepted: Task[]; offered: Task[]; reserved: Task[] } {
    const open = this.d.board.list().filter(other => other.id !== except && !["backlog", "approved", "cancelled"].includes(other.state)
      && (other.owner === owner || !other.owner && other.reserved === owner && this.host.plannerPullRecord(other)?.pull));
    return {
      accepted: open.filter(other => other.owner === owner && other.state !== "proposed"),
      offered: open.filter(other => other.owner === owner && other.state === "proposed"),
      reserved: open.filter(other => !other.owner),
    };
  }
}
