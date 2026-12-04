// #1830 S4e-3: the cross-project handoff methods. Tasks owns the board writes and supplies the host operations.
import { taskHasStarted, taskHasWorkEvidence, type Board, type Task, type TaskPlan, type TaskRefs } from "./board.ts";
import { HUB, newEnvelope, sanitize, USER, type PeerId } from "./envelope.ts";
import { HANDOFF_EVENTS, HANDOFF_KEY, HandoffRefusal, duplicateIssueTasks, duplicateRefusalText, followBackLine, handoffEventFor, handoffRequestDigest, parseHandoff, type HandoffEvent } from "./handoff.ts";
import type { PiiVerdict } from "./inference.ts";
import type { detectSignals } from "./routing.ts";
import type { TasksDeps } from "./tasks-types.ts";

interface HandoffHost {
  assignOwner: (task: Task, by: PeerId, opts: Record<string, never>) => Promise<Task>;
  configuredManualConductor: (by: PeerId) => boolean;
  readonly isPii: (task: Pick<Task, "signals">) => boolean;
  linkOnWrite: (task: Task) => Task;
  publicTitle: (task: Task) => string;
  requireLocalTaskPeer: (peer: unknown) => void;
  /** Board writes stay behind Tasks: the proposal with its origin row, and the outbound row. */
  saveHandoffOutbound: Board["recordHandoffOutbound"];
  saveHandoffProposal: Board["proposeHandoff"];
  screenCall: (text: string) => Promise<PiiVerdict>;
  readonly screenOn: () => boolean;
  screenText: (task: { title: string; detail: string; plan?: TaskPlan; external?: Task["external"] }) => string;
  signalsFor: (task: Pick<Task, "title" | "detail" | "refs"> & { plan?: TaskPlan }) => ReturnType<typeof detectSignals>;
  /** The saved task of an assignment whose delivery failed after its write; undefined for any other error. */
  undelivered: (error: unknown) => Task | undefined;
}

export class HandoffDomain {
  constructor(private readonly d: TasksDeps, private readonly host: HandoffHost) {}

  /**
   * #604 (agent-hub#1030), ORIGIN side. Who may hand work to another project: the person, or a configured planner, or the conductor. The host (the daemon) has already resolved and
   * checked the target; this is the authority and privacy gate before anything leaves this project, so a refusal here leaves no row in either board.
   */
  handoffOutAuthority(by: PeerId, piiTask?: Task): void {
    this.host.requireLocalTaskPeer(by);
    if (by !== USER && this.d.privateTurn?.(by)) throw new HandoffRefusal("pii_turn", "a handoff is unavailable during a private turn: nothing from it may leave this project");
    if (piiTask && this.host.isPii(piiTask)) throw new HandoffRefusal("pii_task", "a [pii] task is not handed off: nothing about it leaves this project");
    if (by !== USER && !this.d.roles?.[by]?.includes("planner") && this.d.operational?.(by) !== true) throw new HandoffRefusal("no_authority", "a handoff needs the person, a configured planner or the conductor");
  }

  /**
   * #734 (AC6): who may ask the origin to catch up now (`ahub task handoff --sync`). The person, or the conductor acting on the person's instruction: the same bar as `handoffOutAuthority`
   * without the planner role, because a sync starts no work and files nothing, but it does ask other projects' hubs, which a planner agent has no need to trigger.
   */
  handoffSyncAuthority(by: PeerId): void {
    this.host.requireLocalTaskPeer(by);
    if (by !== USER && this.d.operational?.(by) !== true) throw new HandoffRefusal("no_authority", "a handoff sync is the person's or the conductor's: ask them to run `ahub task handoff --sync`");
  }

  /** ORIGIN side: remember what was handed over, once the target answered with its task id. */
  handoffSent(by: PeerId, target: { projectId: string }, remoteTask: number, title: string, localTask?: number): void {
    // #731: a row that already exists is never reset to "proposed": a replayed answer can arrive after the target's own event for the same task was recorded.
    if (this.d.board.handoffOutboundFor(target.projectId, remoteTask)) return;
    this.host.saveHandoffOutbound({ remoteProject: target.projectId, remoteTask, originPeer: by, ...(localTask === undefined ? {} : { localTask }), title: title.slice(0, 300), state: "proposed" });
  }

  /**
   * TARGET side. The origin peer gets no identity or authority here: the task is an ownerless proposal made by the hub on the origin's behalf, with the origin recorded in its own table.
   * The request was parsed closed by the origin and is parsed again here, because a control message is data from another process: the body is bounded, control characters are refused and the
   * text is sanitized before it is stored. A `[pii]` result is refused whole, and nothing is left behind.
   */
  async handoffIn(origin: { projectId: unknown; peer: unknown; taskId?: unknown }, input: unknown, fence: () => string | undefined = () => undefined): Promise<{ task: number; state: string; note?: string; replayed?: true }> {
    const request = parseHandoff({ ...(input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : { invalid: true }), project: "local" });
    if (typeof origin.projectId !== "string" || !origin.projectId || origin.projectId.length > 200 || typeof origin.peer !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(origin.peer)
      || origin.taskId !== undefined && (!Number.isSafeInteger(origin.taskId) || (origin.taskId as number) < 1)) throw new HandoffRefusal("invalid", "handoff origin is malformed");
    if (origin.projectId === this.d.project) throw new HandoffRefusal("same_project", "that is this project: a task for this project goes through hub_task_propose");
    // The fence is asked right before the board write and after every await: a recovery that began while the PII screen was pending must find nothing written (agent-hub#1030, review).
    const held = (): void => { const reason = fence(); if (reason) throw new HandoffRefusal("invalid", reason); };
    held();
    // #731 (agent-hub#1203): a request key this origin already used answers with the task it made, before the duplicate check (which would refuse it as a duplicate of itself) and before any PII screen
    // or write. The same key for a different request is refused, never answered with a task the caller did not ask for.
    const key = request.handoffKey, digest = handoffRequestDigest(request, origin.taskId as number | undefined);
    const replay = (): { task: number; state: string; replayed: true } | undefined => {
      const existing = key === undefined ? undefined : this.d.board.handoffOriginByKey(origin.projectId as string, key);
      const task = existing && this.d.board.get(existing.taskId);
      if (!existing || !task) return undefined;
      if (existing.digest !== null && existing.digest !== digest) throw new HandoffRefusal("invalid", "that handoff key was already used for a different request: hand the task off again with a new key");
      return { task: task.id, state: task.state, replayed: true };
    };
    const early = replay();
    if (early) return early;
    // The spec issue the caller named is kept in the task itself, as its own line: the target's planner reads it from the detail, and `ahub task show` shows it there.
    const issueLine = request.issue === undefined ? "" : `spec issue: #${request.issue} in this repository`;
    const detail = sanitize([request.detail, issueLine, request.duplicate_ok === undefined ? "" : `duplicate acknowledged by the sender: ${request.duplicate_ok}`, `[handed off from project ${origin.projectId} by ${origin.peer}${origin.taskId === undefined ? "" : ` (their task #${origin.taskId})`}]`].filter(Boolean).join("\n\n"));
    const refs: TaskRefs = { ...(request.paths.length ? { paths: request.paths } : {}) };
    const signals = this.host.signalsFor({ title: request.title, detail, refs, plan: {} });
    if (signals.includes("pii")) throw new HandoffRefusal("pii_task", "the handed-off text matches a PII pattern; it is not stored here");
    const screening = this.host.screenOn();
    const screened = screening ? await this.host.screenCall(this.host.screenText({ title: request.title, detail: [detail, ...request.paths].join("\n"), plan: {} })) : undefined;
    held();
    if (screening && (!screened || screened.label !== "clear")) throw new HandoffRefusal("pii_task", "the handed-off text could not be cleared by the PII screen; it is not stored here");
    // The first attempt may have committed while this one waited for the screen (the origin's timeout does not stop it): ask again, with nothing awaited between here and the write below.
    const late = replay();
    if (late) return late;
    // #1175: a spec issue that already has open work here is refused before any row exists, so a duplicate is never offered to an owner or escalated by the sweep. This runs after the last
    // await and writes nothing before it, so the check and the proposal below see one board; a `[pii]` task is left out, so no private task id is named to another project.
    if (request.issue !== undefined && request.duplicate_ok === undefined) {
      const open = duplicateIssueTasks(this.d.board.list().filter(row => !this.host.isPii(row)).map(row => ({ id: row.id, state: row.state, title: row.title, detail: row.detail, refs: row.refs, external: row.external, sdlc: row.sdlc })), request.issue, this.d.repository);
      if (open.length) throw new HandoffRefusal("duplicate", duplicateRefusalText(request.issue, open));
    }
    // #731 (H9): the proposal and its origin row are one board transaction. A request with no key (an older origin) is written the same way, without a key, so it is never left without its origin either.
    const made = this.host.saveHandoffProposal(HUB, { title: request.title, detail, class: request.class, refs, plan: {}, signals },
      { projectId: origin.projectId, peer: origin.peer, ...(origin.taskId === undefined ? {} : { originTask: origin.taskId as number }), ...(key === undefined ? {} : { key, digest }) });
    if (made.replayed) return { task: made.task.id, state: made.task.state, replayed: true };
    let task = made.task;
    // From here the task and its origin are saved, so nothing below may fail the handoff: the origin must learn the task id, or the target keeps work nobody can track.
    try { task = this.host.linkOnWrite(task); } catch { /* the lifecycle link is advice */ }
    try { this.d.notify(`task ${this.host.publicTitle(task)} handed off from project ${origin.projectId} by ${origin.peer}`); } catch { /* never throw after a board write */ }
    let note: string | undefined;
    try { task = await this.host.assignOwner(task, HUB, {}); }
    catch (error) {
      const undelivered = this.host.undelivered(error);
      if (undelivered) { task = undelivered; note = "the assignment is saved but its delivery is not confirmed yet; this hub retries it"; }
      else note = "the task is saved but was not offered to an owner yet; this hub's routing offers it"; // a routing refusal leaves an ordinary proposal for the planner
    }
    return { task: task.id, state: task.state, ...(note ? { note } : {}) };
  }

  /** TARGET side: the origin recorded for a task, for `ahub task show` and the board. */
  handoffOriginOf(taskId: number): { projectId: string; peer: string; originTask: number | null } | undefined {
    const origin = this.d.board.handoffOrigin(taskId);
    return origin ? { projectId: origin.projectId, peer: origin.peer, originTask: origin.originTask } : undefined;
  }

  /**
   * ORIGIN side: the target reported a state change. Records it and tells the origin peer with one `kind: task` envelope. Idempotent: a state already recorded sends nothing.
   * #733: an event may carry `seq`, the target task's flow revision. One that is not newer than the stored sequence changes nothing and sends nothing (an `in_review` that arrives after
   * `approved` cannot reopen the row), decided inside the board write; an event without one (an older target) applies as before.
   */
  handoffEvent(input: unknown): { recorded: boolean } {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new HandoffRefusal("invalid", "handoff event must be a data object");
    const e = input as Record<string, unknown>;
    if (typeof e.projectId !== "string" || !e.projectId || e.projectId.length > 200 || !Number.isSafeInteger(e.remoteTask) || (e.remoteTask as number) < 1
      || typeof e.state !== "string" || !(HANDOFF_EVENTS as readonly string[]).includes(e.state)
      || e.seq !== undefined && (!Number.isSafeInteger(e.seq) || (e.seq as number) < 1)) throw new HandoffRefusal("invalid", "handoff event is malformed");
    const row = this.d.board.handoffOutboundFor(e.projectId, e.remoteTask as number);
    if (!row) throw new HandoffRefusal("invalid", "no handoff of ours is recorded for that task");
    const seq = e.seq as number | undefined;
    const pr = Number.isSafeInteger(e.pr) && (e.pr as number) > 0 ? e.pr as number : undefined, head = typeof e.head === "string" && /^[0-9a-f]{40}$/.test(e.head) ? e.head : undefined;
    if (seq !== undefined && row.seq !== null && seq <= row.seq) return { recorded: false };
    if (row.state === e.state && (pr === undefined || pr === row.pr) && (head === undefined || head === row.head)) {
      // Nothing to tell the peer, but a newer sequence is still kept, so a later stale event is judged against it.
      if (seq !== undefined && (row.seq === null || seq > row.seq)) this.host.saveHandoffOutbound({ remoteProject: row.remoteProject, remoteTask: row.remoteTask, originPeer: row.originPeer, ...(row.localTask === null ? {} : { localTask: row.localTask }), title: row.title, state: row.state, seq });
      return { recorded: false };
    }
    const written = this.host.saveHandoffOutbound({ remoteProject: row.remoteProject, remoteTask: row.remoteTask, originPeer: row.originPeer, ...(row.localTask === null ? {} : { localTask: row.localTask }), title: row.title, state: e.state, ...(pr === undefined ? {} : { pr }), ...(head === undefined ? {} : { head }), ...(seq === undefined ? {} : { seq }) });
    if (!written.applied) return { recorded: false };   // a newer event won the race between the read above and this write
    const body = followBackLine(row.remoteTask, e.state as HandoffEvent, { pr, head });
    if (row.originPeer !== USER && row.originPeer !== HUB) {
      // #731 (H3): the envelope names the REMOTE task and no local one. `refs.task` made the bus judge it against whatever local task has that number (or the origin's own task it came from), so a
      // cancelled or approved local task of the same number dropped a state change that was about another project's task.
      try { this.d.bus.publish(newEnvelope(HUB, body, { to: [row.originPeer], kind: "task", priority: "important", refs: { handoff: { project: row.remoteProject, task: row.remoteTask } } })); }
      catch { /* never throw after a board write */ }
    }
    return { recorded: true };
  }

  /**
   * TARGET side, catch-up (#1030 design 4): the origin asks for the current state of the tasks it handed us, by id, after it was down. Answers only for tasks whose recorded origin IS the asking
   * project, and only with the same fields a live event carries (the event name, a PR number, a full head), so an origin learns nothing it could not have been told live.
   */
  handoffStatesFor(projectId: unknown, taskIds: unknown): { task: number; state: HandoffEvent | "proposed"; pr?: number; head?: string; seq: number }[] {
    if (typeof projectId !== "string" || !projectId || projectId.length > 200 || !Array.isArray(taskIds) || taskIds.length > 200 || !taskIds.every(id => Number.isSafeInteger(id) && id > 0)) throw new HandoffRefusal("invalid", "handoff state request is malformed");
    const out: { task: number; state: HandoffEvent | "proposed"; pr?: number; head?: string; seq: number }[] = [];
    for (const id of taskIds as number[]) {
      const origin = this.d.board.handoffOrigin(id), task = origin?.projectId === projectId ? this.d.board.get(id) : undefined;
      if (!task) continue;
      const entry = task.history.findLast(h => handoffEventFor(h.event, task.state) !== undefined);
      const state = entry ? handoffEventFor(entry.event, task.state) ?? "proposed" : "proposed";
      const pr = typeof task.sdlc?.pr === "number" && Number.isSafeInteger(task.sdlc.pr) && task.sdlc.pr > 0 ? task.sdlc.pr : undefined;
      const rawHead = task.refs.commit ?? task.sdlc?.head ?? task.sdlc?.localHead, head = typeof rawHead === "string" && /^[0-9a-f]{40}$/.test(rawHead) ? rawHead : undefined;   // the owner's commit, else the receipt's head; only a full SHA crosses
      // #733: the task's current flow revision (its history length), the same number a live event carries, so a catch-up answer and a late live event are ordered against each other.
      out.push({ task: id, state, ...(pr === undefined ? {} : { pr }), ...(head === undefined ? {} : { head }), seq: Math.max(1, task.history.length) });
    }
    return out;
  }

  /**
   * TARGET side (#731): where the task a handoff key made stands, for an origin whose request got no answer. Answers only the asking project, and only the fields a live event carries; nothing is
   * written. `undefined` means this target holds no task for that key.
   */
  handoffStateByKey(projectId: unknown, key: unknown): { task: number; state: HandoffEvent | "proposed"; pr?: number; head?: string; seq: number } | undefined {
    if (typeof projectId !== "string" || !projectId || projectId.length > 200 || typeof key !== "string" || !HANDOFF_KEY.test(key)) throw new HandoffRefusal("invalid", "handoff key lookup is malformed");
    const found = this.d.board.handoffOriginByKey(projectId, key);
    return found ? this.handoffStatesFor(projectId, [found.taskId])[0] : undefined;
  }

  /** ORIGIN side: record what a target answered to the catch-up, and tell the origin peer about a change this project missed while it was down. */
  handoffCaughtUp(projectId: string, rows: { task: number; state: string; pr?: number; head?: string; seq?: number }[]): number {
    let changed = 0;
    for (const row of rows) {
      if (!(HANDOFF_EVENTS as readonly string[]).includes(row.state)) continue;
      try { if (this.handoffEvent({ projectId, remoteTask: row.task, state: row.state, ...(row.pr === undefined ? {} : { pr: row.pr }), ...(row.head === undefined ? {} : { head: row.head }), ...(row.seq === undefined ? {} : { seq: row.seq }) }).recorded) changed++; }
      catch { /* a row we hold no handoff for is not ours */ }
    }
    return changed;
  }

  /**
   * #1175: the receiving project's configured conductor may cancel a task another project handed it, while nobody has accepted it and it has no execution evidence (the same bar as the
   * planner's own-work rule, `taskHasStarted` and `taskHasWorkEvidence`). It is re-asked inside both validations of `cancel`, so authority that ended during the privacy screen writes
   * nothing. The origin hears the cancel through the existing follow-back, which reads the history entry and carries no text.
   */
  conductorHandoffCancel(by: PeerId, task: Task): boolean {
    return this.host.configuredManualConductor(by) && this.d.bus.isRostered(by) && this.d.board.handoffOrigin(task.id) !== undefined && ["proposed", "backlog"].includes(task.state)
      && !taskHasStarted(task) && !taskHasWorkEvidence(task) && !this.host.isPii(task);
  }
}
