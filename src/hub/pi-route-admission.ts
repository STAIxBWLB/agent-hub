import type { Board, Task, TaskOffer, TaskStall, TaskMoveReason } from "./board.ts";
import type { Bus, RouteOfferIdentity } from "./bus.ts";
import type { Assignment } from "./routing.ts";
import { plannedStartPending } from "./task-sweep.ts";
import { HUB, USER, newEnvelope, sanitize } from "./envelope.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { Envelope, PeerId } from "./envelope.ts";

type FixedPiAlias = "dgx/coding" | "dgx/fast" | "mlx/fast";
type PiLaunchAlias = FixedPiAlias | "hub/auto";

interface PiLaunchRouteInput {
  readonly model?: string;
  readonly backend: "auto" | "dgx" | "mlx";
  readonly taskClass?: string;
  readonly classBackend?: "dgx" | "mlx";
  readonly mlxEnabled: boolean;
  readonly models: readonly string[];
  readonly disabledMlxPolicyProblem?: () => string | undefined;
}

/** Resolve the same alias for the turn and its pre-offer check. */
export function resolvePiLaunchAlias(input: PiLaunchRouteInput): PiLaunchAlias {
  if (input.model) {
    if (!input.models.includes(input.model)) throw new Error("unknown Pi model alias");
    return input.model as PiLaunchAlias;
  }
  if (input.backend !== "auto") return input.backend === "mlx" ? "mlx/fast" : "dgx/coding";
  if (input.classBackend === "mlx") {
    if (input.mlxEnabled) return "mlx/fast";
    const problem = input.disabledMlxPolicyProblem?.();
    if (problem) throw new Error(problem);
  }
  if (input.classBackend === "dgx") return input.taskClass === "bulk_edit" || input.taskClass === "test" ? "dgx/fast" : "dgx/coding";
  return "hub/auto";
}

export function piConcreteRoutes(alias: string, models: readonly string[]): readonly FixedPiAlias[] {
  const eligible: FixedPiAlias[] = ["dgx/coding", "dgx/fast", "mlx/fast"];
  if (alias !== "hub/auto") return eligible.filter(model => model === alias);
  return eligible.filter(model => models.includes(model));
}

/** Revalidate the task's live model choice at Bus's final batch-selection boundary. */
export function createPiRouteBatchKey(ports: {
  effectiveAlias: (task: Task) => string;
  routes: (task: Task, alias: string) => readonly RouteProbe[];
  ready: (routes: readonly RouteProbe[]) => boolean;
}): (env: Envelope, task: Task | undefined) => string | undefined | false {
  return (env, task) => {
    if (!env.refs?.task) return undefined;
    if (!task) return false;
    try {
      const alias = ports.effectiveAlias(task);
      return ports.ready(ports.routes(task, alias)) ? alias : false;
    } catch { return false; }
  };
}

export interface RouteProbe {
  readonly key: string;
  readonly skip?: () => boolean;
  readonly probe: () => Promise<"ok" | "skip" | "failed">;
}

interface PiRouteAdmissionPorts {
  readonly now: () => number;
  readonly successMs: number;
  readonly retryMs: number;
  readonly onSettled: (key: string, result: "ok" | "skip" | "failed") => void;
}

type ProbeEntry = { pending: true } | { pending: false; ok: boolean; expires: number };

/** Holds an offer while any concrete route is unverified. No stale success survives refresh. */
export function createPiRouteAdmission(ports: PiRouteAdmissionPorts) {
  const entries = new Map<string, ProbeEntry>();

  function ready(routes: readonly RouteProbe[]): boolean {
    if (routes.length === 0) return false;
    let verified = true;
    for (const route of routes) {
      if (route.skip?.()) continue;
      const entry = entries.get(route.key);
      if (entry?.pending) {
        verified = false;
        continue;
      }
      if (entry && entry.expires > ports.now()) {
        verified &&= entry.ok;
        continue;
      }
      verified = false;
      const pending: ProbeEntry = { pending: true };
      entries.set(route.key, pending);
      void Promise.resolve().then(route.probe).catch(() => "failed" as const).then(result => {
        if (entries.get(route.key) !== pending) return;
        if (result === "skip") entries.delete(route.key);
        else {
          const ok = result === "ok";
          entries.set(route.key, { pending: false, ok, expires: ports.now() + (ok ? ports.successMs : ports.retryMs) });
        }
        ports.onSettled(route.key, result);
      });
    }
    return verified;
  }

  return { ready };
}

interface RouteHoldPorts {
  board: Board;
  bus: Bus;
  held: () => boolean;
  wantsOffer: (task: Task) => boolean;
  waitsFor: (task: Task) => readonly number[];
  order: (a: Task, b: Task) => number;
  now: () => number;
  capacityFull: (task: Task, peer: PeerId) => boolean;
  retry: (task: Task, guard: () => void) => Promise<void>;
  unconfirmed: (task: Task) => void;
  cleanup: (task: Task, run: () => void) => void;
  departed: (previous: Task, next: Task) => void;
  notify: (task: Task, stall: TaskStall, line: string) => void;
}

/** Owns transitions from a persisted route stall to an exact, durable offer. */
export function createRouteHolds(ports: RouteHoldPorts) {
  const { board, bus } = ports;
  const told = new Set<number>();
  let running = false;
  const capacityBackoff = new Map<number, { checks: number; nextAt: number }>();
  const initialCapacityDelayMs = 1_000;
  const maximumCapacityDelayMs = 8_000;
  const maximumCapacityBackoffs = 4;

  function capacityAllowsOffer(task: Task, peer: PeerId | undefined, wake: boolean): boolean {
    const now = ports.now();
    const backoff = capacityBackoff.get(task.id);
    if (!wake && backoff && now < backoff.nextAt) return false;
    if (!peer || !ports.capacityFull(task, peer)) {
      capacityBackoff.delete(task.id);
      return true;
    }
    if (!backoff || now >= backoff.nextAt) {
      const checks = backoff && backoff.checks < maximumCapacityBackoffs ? backoff.checks + 1 : 1;
      const delay = Math.min(initialCapacityDelayMs * 2 ** (checks - 1), maximumCapacityDelayMs);
      capacityBackoff.set(task.id, { checks, nextAt: now + delay });
    }
    return false;
  }
  const stall = (id: number): TaskStall | undefined => {
    const row = board.stall(id);
    return row?.cause.code === "route_unavailable" ? row : undefined;
  };
  const identity = (task: Task, offer: TaskOffer): RouteOfferIdentity => ({
    task: task.id, owner: offer.owner, envelopeId: offer.envelopeId, assignmentFlowRevision: offer.assignmentFlowRevision,
  });

  function park(task: Task, by: PeerId, peer: PeerId, options: {
    reason?: TaskMoveReason; event?: string; explicit: boolean; ownerLost?: boolean;
  }): Task {
    if (options.explicit) throw new PreEffectToolRefusal("the model route is not verified; check ahub doctor and retry after the gateway answers");
    if (!task.owner && !ports.wantsOffer(task)) return task;
    const cause = { kind: "no-eligible-peer", code: "route_unavailable", peer } as const;
    const marker: TaskStall = { task: task.id, cause, signature: JSON.stringify(cause), replanRevision: task.planningRevision ?? 0, at: Date.now() };
    const held = board.holdOwnerRoute(task, task.owner ? by : "hub", marker, {
      reason: options.reason, lasting: options.event === "escalated" && (options.reason === "rejections" || options.reason === "manual"),
    });
    if (task.owner) ports.departed(task, held.task);
    if (held.recorded && !ports.held()) ports.notify(held.task, marker, options.ownerLost
      ? `Task #${task.id} stalled (route_unavailable): no owner remained eligible after brief preparation. Check ahub status. The hub retries when an owner can take it.`
      : `Task #${task.id} stalled (route_unavailable): the model route is not verified; check ahub doctor and retry after the gateway answers.`);
    return held.task;
  }

  function clear(task: Task, marker: TaskStall, offer: RouteOfferIdentity | undefined): void {
    ports.cleanup(task, () => {
      if (!board.clearRouteHold(marker)) return;
      if (offer) bus.forgetRouteOffer(offer);
      told.delete(task.id);
      capacityBackoff.delete(task.id);
    });
  }

  function publish(task: Task, env: Envelope, record: TaskOffer, guard: () => void): boolean {
    const marker = stall(task.id);
    if (!marker) {
      board.recordTaskOffer(task.id, record, record.assignmentFlowRevision);
      guard();
      return bus.publish(env).includes(record.owner);
    }
    const routeFence = bus.routeOfferFence();
    const exact = identity(task, record);
    board.recordRouteOffer(marker, record, routeFence);
    guard();
    if (!bus.publishRouteOffer(env, exact).includes(record.owner)) return false;
    const saved = stall(task.id);
    if (saved?.routeAttempt?.envelopeId === exact.envelopeId) clear(task, saved, exact);
    return true;
  }

  async function reconcile(wake: boolean): Promise<void> {
    if (running || ports.held()) return;
    running = true;
    try {
      const rows = board.stalls().filter(row => row.cause.code === "route_unavailable");
      const tasks = rows.flatMap(row => {
        const task = board.get(row.task);
        return task ? [task] : [];
      }).sort(ports.order);
      for (const task of tasks) {
        if (ports.held()) break;
        let current = board.get(task.id);
        const row = current && stall(current.id);
        if (!current || !row) continue;
        const offer = row.routeAttempt;
        const exact = offer && identity(current, offer);
        if (current.state !== "proposed" && current.state !== "in_review") {
          clear(current, row, exact);
          continue;
        }
        if (current.owner || offer) {
          const publication = exact && offer ? bus.routeOfferPublication(exact, offer.fence) : "unknown";
          if (publication === "published") {
            clear(current, row, exact);
            continue;
          }
          if (publication === "unknown" || current.owner && current.owner !== offer?.owner) {
            if (!told.has(current.id)) {
              ports.unconfirmed(current);
              told.add(current.id);
            }
            continue;
          }
          const previous = current;
          current = board.holdOwnerRoute(current, "hub", row).task;
          if (previous.owner) ports.departed(previous, current);
        }
        if (!ports.wantsOffer(current)) {
          clear(current, row, exact);
          continue;
        }
        if (ports.waitsFor(current).length || !capacityAllowsOffer(current, row.cause.peer, wake)) continue;
        await ports.retry(current, () => {
          if (ports.held()) throw new PreEffectToolRefusal("route offer held by recovery; retry after ahub status shows recovery released");
        });
      }
      if (!ports.held()) {
        const retained = new Set(
          board.stalls().filter(row => row.cause.code === "route_unavailable").map(row => row.task),
        );
        bus.pruneRouteOfferEvidence(retained);
      }
    } finally {
      running = false;
    }
  }

  return {
    stall, park, publish, reconcile,
    hasAttempt: (id: number) => stall(id)?.routeAttempt !== undefined,
    retained: () => board.stalls().some(row => {
      if (row.cause.code !== "route_unavailable") return false;
      const task = board.get(row.task);
      if (!task || task.state !== "proposed" && task.state !== "in_review") return false;
      if (!ports.wantsOffer(task)) return false;
      const offer = row.routeAttempt;
      return !offer || bus.routeOfferPublication(identity(task, offer), offer.fence) !== "published";
    }),
  };
}

interface ReadyOfferPorts {
  board: Board;
  bus: Bus;
  now: () => number;
  offered: Set<number>;
  routeStall: (id: number) => TaskStall | undefined;
  routeOfferPending: (task: Task) => boolean;
  personUnassigned: (task: Task) => boolean;
  queuePressureKnown: () => boolean;
  waitsFor: (task: Task) => readonly number[];
  quiet: (event: string) => boolean;
  planned: (task: Task) => boolean;
  plannerOwner: (task: Task) => PeerId | undefined;
  readinessAssignment: (task: Task, planned: boolean) => Assignment;
  readinessStall: (task: Task, assignment: Assignment) => TaskStall["cause"];
  reportStall: (task: Task, cause: TaskStall["cause"]) => void;
  ordinaryQueueProposal: (stall: TaskStall, task: Task) => boolean;
  scheduleQueuePressureRecheck: () => void;
  excluded: (task: Task) => PeerId[];
  wipLimit: (peer: PeerId) => number;
  wip: (peer: PeerId, task: number) => number;
  pendingClaims: (peer: PeerId) => number;
  publicTitle: (task: Task) => string;
  notice: (line: string, run?: () => unknown) => void;
  ownedReadyDependents: (task: Task) => Task[];
  isPii: (task: Task) => boolean;
  assignOwner: (task: Task, by: PeerId, options: { current?: () => void; routeRetry?: true; candidates?: PeerId[]; namedOwner?: PeerId; planner?: boolean }) => Promise<Task>;
  undelivered: (error: unknown) => boolean;
}

/** Shares one readiness and owner-capacity path between normal and route-held offers. */
export function createReadyOffers(ports: ReadyOfferPorts) {
  const { board, bus } = ports;
  /** Ready offers between their cap check and the owner write (#655): task id -> reserved owner whose slot it takes. */
  const readyInFlight = new Map<number, PeerId>();

  /** Offer order for ready work (#655): priority (urgent is P0, none is P2), then rank, then id. */
  const readyOrder = (a: Task, b: Task): number =>
    (a.priority ?? (a.signals.includes("urgent") ? 0 : 2)) - (b.priority ?? (b.signals.includes("urgent") ? 0 : 2))
    || (a.rank ?? Number.MAX_SAFE_INTEGER) - (b.rank ?? Number.MAX_SAFE_INTEGER) || a.id - b.id;

  /** Ready work the hub parked on its reserved owner's WIP cap (#655): its latest move-or-hold entry is `ready held`. */
  function isHeld(task: Task): boolean {
    // A planner's priority or rank edit (`planned`) is no move: it must not make held work look released.
    return task.history.findLast(entry => entry.event === "ready held" || !ports.quiet(entry.event) && entry.event !== "planned")?.event === "ready held";
  }

  /**
   * Why readiness must not hand `task` to its reserved owner yet (#655): that owner is at its planner WIP cap, the count
   * `acceptanceCapacity` refuses at. Peer id and counts only, so it is safe for a PII task. A reserved owner the task
   * excludes is not honoured by routing, and planner-pulled work was admitted by its pull: neither is held.
   */
  function reservedHold(task: Task): string | undefined {
    const owner = task.reserved;
    if (!owner || task.owner || ports.planned(task) || ports.excluded(task).includes(owner)) return undefined;
    // Offers in flight take a slot before their owner is written; once it is written wip() counts it, so never twice.
    const flying = [...readyInFlight].filter(([id, peer]) => peer === owner && id !== task.id && !board.get(id)?.owner).length;
    const limit = ports.wipLimit(owner), used = ports.wip(owner, task.id) + (ports.pendingClaims(owner)) + flying;
    return used >= limit ? `reserved owner ${owner} is at its planner WIP cap (${used}/${limit}); stays ready in To Do with its reservation until a slot frees` : undefined;
  }

  /** The task is ready but its reserved owner has no room: say so once on the task history, never assign. */
  function holdReady(task: Task, why: string, reason: string): void {
    if (isHeld(task)) return;
    const ready = task.history.at(-1)?.event === "ready" ? task : board.update(task.id, HUB, "ready", {}, why);
    board.update(ready.id, HUB, "ready held", {}, reason);
    ports.notice(`task ${ports.publicTitle(ready)} is ready but held: ${reason}`);
  }

  /** An approved task may be the last thing others waited for: those go through assignment now (issue #34). */
  async function releaseDependents(approved: Task): Promise<void> {
    try {
      // Its dependents and, as its owner's slot just freed (#655), that owner's held ready tasks: one list in priority order.
      const alreadyOwned = ports.ownedReadyDependents(approved); // before the offers below give unowned dependents an owner
      const ready = board.list("proposed").filter(t => !t.owner && !ports.waitsFor(t).length
        && (t.deps?.includes(approved.id) || !!approved.owner && t.reserved === approved.owner && isHeld(t))).sort(readyOrder);
      for (const t of ready) await offerReady(t, t.deps?.includes(approved.id) ? `#${approved.id} approved` : "owner slot freed");
      // #1801: an owned dependent is never offered again; its owner hears once per approval that nothing is left to wait for.
      for (const t of alreadyOwned) {
        if (!t.owner || t.owner === HUB || t.owner === USER) continue;
        ports.notice(`task #${t.id}: could not tell ${t.owner} it is ready`, () => bus.publish(newEnvelope(HUB,
          `ready: hub task ${approved.id} approved; nothing left to wait for\nRead hub_task_show for the task before acting.`, { to: [t.owner!], kind: "task", priority: "status", refs: { task: String(t.id) } })));
      }
    } catch (e) {
      ports.notice(`task #${approved.id}: could not release dependents: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** A slot freed for `peer` (cancel, untouched return): its held ready tasks are offered in priority order, and the cap stops the offers (#655). */
  async function releaseHeld(peer: PeerId | null | undefined): Promise<void> {
    if (!peer) return;
    try {
      for (const t of board.list("proposed").filter(t => !t.owner && t.reserved === peer && isHeld(t) && !ports.waitsFor(t).length).sort(readyOrder)) await offerReady(t, "owner slot freed");
    } catch (e) {
      ports.notice(`task ${peer}: could not offer held ready work: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function releaseReady(): Promise<void> {
    const now = ports.now();
    const haveQueueOrigins = ports.queuePressureKnown() && board.queuePressureStallPage(0, 1).afterTask > 0;
    for (const t of [...board.list("proposed")].sort(readyOrder)) {
      if (t.owner) {
        // Route publication evidence belongs to the route-hold reconciler. A ready sweep must not erase an
        // unconfirmed attempt before it can distinguish a delivered offer from one that still needs retry.
        if (!ports.routeStall(t.id)) board.clearStall(t.id);
        continue;
      }
      const cancelledDependency = t.deps?.find(id => board.get(id)?.state === "cancelled");
      if (cancelledDependency) { ports.reportStall(t, { kind: "cancelled-dependency", dependency: cancelledDependency, code: "cancelled" }); continue; }
      if (t.needsPerson || ports.personUnassigned(t)) { board.clearStall(t.id); continue; } // #1176: no agent offer is wanted for person-run work
      if (ports.routeStall(t.id)) continue; // The persisted route retry owns this offer.
      const last = t.history.findLast(entry => !ports.quiet(entry.event))?.event, planned = ports.planned(t);
      if (ports.personUnassigned(t) || ports.offered.has(t.id) || ports.waitsFor(t).length) continue;
      if (haveQueueOrigins) {
        const origin = board.queuePressureStallPage(t.id - 1, 1).rows.find(row => row.task === t.id);
        if (origin && ports.ordinaryQueueProposal(origin, t)) { ports.scheduleQueuePressureRecheck(); continue; }
      }
      if (plannedStartPending(t, now)) continue;
      const admission = ports.readinessAssignment(t, planned);
      if (!admission.owner) {
        // A diagnostic legacy pass is not evidence that an automatic proposal was attempted.
        ports.reportStall(t, ports.readinessStall(t, admission));
        continue;
      }
      board.clearStall(t.id);
      if ((!t.deps?.length && !t.history.some(h => h.event === "backlog pulled")) || (!planned && last !== "blocked" && last !== "ready" && last !== "reserved" && !isHeld(t))) continue;
      // ponytail: a reserved owner (#207) that attaches after another peer that can take the task is passed over here like
      // an offline one; hold reserved tasks for a grace period if restarts show that up.
      await offerReady(t, "nothing left to wait for");
    }
  }

  /** Callers hold a list read before an await: re-read, or a task the other caller offered meanwhile is offered twice. */
  async function offerReady(stale: Task, why: string, current?: () => void, routeRetry = false): Promise<void> {
    current?.();
    let offering = false, undelivered = false, slot: PeerId | undefined;
    try {
      const t = board.get(stale.id);
      if (!t || t.owner || ports.personUnassigned(t) || ports.offered.has(t.id)) return;
      const route = routeRetry ? ports.routeStall(t.id) : undefined;
      if (routeRetry ? !route || !ports.routeOfferPending(t) : t.state !== "proposed") return;
      if (t.needsPerson) return; // #1176: a person-run leg is never offered to an agent, whatever made it ready
      if (plannedStartPending(t, ports.now())) return;
      const planned = ports.planned(t);
      const selected = route?.cause.peer ?? (planned ? ports.plannerOwner(t) : undefined);
      if (planned && !selected) return;
      const held = planned ? undefined : reservedHold(t); // #655: the cap holds before the ready move is offered
      if (held) { holdReady(t, why, held); return; }
      // The check and the slot are one synchronous step: assignOwner can yield before it writes the owner, and a second offer
      // for the same reserved owner must see this one as taking the last slot.
      const reservedSlot = planned ? undefined : t.reserved ?? undefined;
      slot = routeRetry ? selected ?? reservedSlot : reservedSlot;
      if (slot) readyInFlight.set(t.id, slot);
      ports.offered.add(t.id);
      offering = true;
      const ready = routeRetry || t.history.at(-1)?.event === "ready" ? t : board.update(t.id, HUB, "ready", {}, why);
      if (!routeRetry) ports.notice(`task ${ports.publicTitle(ready)} is ready: what it waited for is approved`);
      await ports.assignOwner(ready, HUB, { current, ...(routeRetry ? { routeRetry: true } : {}),
        ...(selected ? { candidates: [selected], ...(!routeRetry ? { namedOwner: selected } : {}), ...(planned ? { planner: true } : {}) } : {}) });
    } catch (e) {
      // A saved move whose delivery failed is not "could not be assigned" (#297); the console notice was printed
      // where the error was thrown. The offer stays consumed by the error's own evidence, without the readback.
      if (e instanceof PreEffectToolRefusal && e.message === "planned start is in the future") return;
      if (ports.undelivered(e)) undelivered = true;
      else ports.notice(`task ${ports.publicTitle(stale)}: could not be assigned: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (slot) readyInFlight.delete(stale.id);
      if (offering && !undelivered) {
        try {
          if (!board.get(stale.id)?.owner) ports.offered.delete(stale.id);
        } catch (e) {
          ports.offered.delete(stale.id);
          ports.notice(`task ${ports.publicTitle(stale)}: could not verify assignment: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  return { readyInFlight, readyOrder, isHeld, holdReady, reservedHold, releaseDependents, releaseHeld, releaseReady, offerReady };
}
