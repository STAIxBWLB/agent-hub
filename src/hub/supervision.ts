import { queueResolveCommand } from "./person-command.ts";
import { isClosedTaskState, type HistoryEntry, type Task, type TaskMoveReason, type TaskStall } from "./board.ts";
import { sanitize, type Kind, type Priority } from "./envelope.ts";

// used-by: test/supervision.test.ts
export type SupervisionScope = "own" | "all" | "off";
type SupervisionMilestone = "assigned" | "accepted" | "declined" | "done" | "review" | "approved" | "moved" | "escalated" | "stuck" | "sweep";
/** Codes, never free-form notes or check output. */
type SupervisionReason = TaskMoveReason | "repetition" | "false_progress" | "drift" | "desperation" | "capability_gap";
interface SupervisionFields {
  by?: string;
  owner?: string | null;
  check?: "passed" | "failed" | "unknown";
  verdict?: "approved" | "changes_requested";
  reason?: SupervisionReason;
  sweep?: "unaccepted-assignment" | "idle-owner" | "review-pending" | "ready-unassigned";
  /** #2262: the verdict the AREV record carries and the open finding ids, ids only, never reviewer prose. */
  recorded?: "approved" | "changes_requested";
  findings?: string[];
}
// used-by: test/bus-hold-1946.test.ts
export interface SupervisionNotice {
  peer: string;
  /** Replace only queued entries with this key; accepted/in-flight deliveries stay authoritative. */
  key: string;
  body: string;
  priority: Priority;
  kind: Kind;
  task?: number;
}
interface SupervisionDeps {
  /** Current role holder; undefined immediately revokes the feed. */
  conductor: () => string | undefined;
  scope: () => SupervisionScope;
  tasks: () => Task[];
  publicTitle: (task: Task) => string;
  isPrivate: (task: Task) => boolean;
  /** false means not admitted, so latches must remain retryable. No separate batching timer. */
  emit: (notice: SupervisionNotice) => boolean | void;
  approvalAgeMs?: number | (() => number);
  now?: () => number;
  /** Durable round state belongs to the daemon's store, not the controller. */
  readRound?: (peer: string) => string | undefined;
  writeRound?: (peer: string, signature: string) => void;
  /** #1738: the board status revision, moved by every task write. With it, an unchanged round check skips the full board read. */
  revision?: () => number;
  /** #1738: one task by id, so a per-task notice does not read the whole board. */
  task?: (id: number) => Task | undefined;
}

/** Deterministic milestone producer. The Bus alone owns batching, retry and native turns. */
/** #1946: the delivery id a hold notice key names, for the first notice and its one `:repeat`; undefined for any other key. */
export const holdNoticeDelivery = (key: string): string | undefined => key.match(/:hold:.+?:([^:]+?)(?::repeat)?$/)?.[1];

export class SupervisionFeed {
  private readonly approvals = new Set<string>();
  private readonly holds = new Set<string>();
  private readonly holdSentAt = new Map<string, number>();
  private readonly holdRepeated = new Set<string>();
  private readonly rounds = new Map<string, string>();
  /** #1738: the key of the last round check that sent nothing; never set after a refused send, which must stay retryable. */
  private quietRound: string | undefined;
  constructor(private readonly d: SupervisionDeps) {}

  private taskById(id: number): Task | undefined {
    return this.d.task ? this.d.task(id) : this.d.tasks().find((t) => t.id === id);
  }

  /** Pending notices may have been withdrawn on role/off change; live requests can notify again on regrant. */
  resetPending(peer: string): void {
    for (const key of this.approvals) if (key.startsWith(`${peer}:`)) this.approvals.delete(key);
    for (const key of this.holds) if (key.startsWith(`${peer}:`)) { this.holds.delete(key); this.holdSentAt.delete(key); this.holdRepeated.delete(key); }
  }

  private recipient(): string | undefined {
    return this.d.scope() === "off" ? undefined : this.d.conductor();
  }

  includes(task: Task): boolean {
    if (task.state === "backlog") return false;
    const peer = this.recipient();
    return !!peer && (this.d.scope() === "all" || task.history.some((h) => h.by === peer && ["proposed", "assigned", "reassigned", "escalated"].includes(h.event)));
  }

  private send(key: string, body: string, priority: Priority = "status", task?: number, kind: Kind = "task"): boolean {
    const peer = this.recipient();
    if (!peer) return false;
    try {
      return this.d.emit({ peer, key: `supervision:${peer}:${key}`, body: sanitize(body), priority, kind, ...(task === undefined ? {} : { task }) }) !== false;
    } catch { return false; } // a feed failure must not invalidate a successful board write
  }

  milestone(id: number, milestone: SupervisionMilestone, fields: SupervisionFields = {}): boolean {
    const task = this.taskById(id);
    if (!task || !this.includes(task)) return false;
    if (this.d.isPrivate(task)) return this.send(`task:${id}:${milestone}`, `#${id} [pii]: ${milestone}; ahub task show ${id}`, "status", id);
    const bits = [this.d.publicTitle(task), milestone];
    if (fields.by) bits.push(`by ${fields.by}`);
    if ("owner" in fields) bits.push(`owner ${fields.owner ?? "none"}`);
    if (fields.check) bits.push(`check ${fields.check}`);
    if (fields.verdict) bits.push(`verdict ${fields.verdict}`);
    if (fields.recorded) bits.push(`recorded ${fields.recorded}`);
    if (fields.findings?.length) bits.push(`findings ${fields.findings.join(", ")}`);
    if (fields.reason) bits.push(`reason ${fields.reason}`);
    if (fields.sweep) bits.push(`finding ${fields.sweep}`);
    return this.send(`task:${id}:${milestone}`, bits.join("; "), "status", id);
  }

  /** R4: only ids and the fixed rule number enter the conductor's feed. */
  roadmapFinding(taskId: number, milestone: number | null, rule: number, marker: string): boolean {
    const task = this.taskById(taskId);
    if (!task || !this.includes(task) || this.d.isPrivate(task) || milestone !== null && (!Number.isSafeInteger(milestone) || milestone < 1) || !Number.isSafeInteger(rule) || rule < 1 || rule > 8 || !/^[a-f0-9]{64}$/.test(marker)) return false;
    return this.send(`roadmap:${marker}`, `roadmap${milestone === null ? "" : ` milestone ${milestone}`}, task ${taskId}: drift rule ${rule}; inspect ahub roadmap check`, "status", taskId);
  }

  /** Only structured history metadata is read; notes may contain private content. */
  taskChanged(task: Task, entry: HistoryEntry, metadata: SupervisionFields = {}): void {
    const fields: SupervisionFields = { by: entry.by, owner: task.owner, ...(entry.reason ? { reason: entry.reason } : {}), ...metadata };
    const event = entry.event;
    if (event === "done" || event === "check failed") {
      const latestCheck = task.history.findLast((h) => ["check passed", "check failed", "check interrupted", "done (checking)", "accepted", "reopened"].includes(h.event));
      fields.check = event === "check failed" ? "failed" : metadata.check ?? (latestCheck?.event === "check passed" ? "passed" : "unknown");
      this.milestone(task.id, "done", fields);
      if (event === "done" && task.state === "approved") this.milestone(task.id, "approved", fields);
    } else if (event === "changes_requested") this.milestone(task.id, "review", { ...fields, verdict: "changes_requested" });
    else if (event === "approved") {
      this.milestone(task.id, "review", { ...fields, verdict: "approved" });
      this.milestone(task.id, "approved", fields);
    } else if (event === "merged outside the hub" && task.state === "approved") {
      this.milestone(task.id, "approved", { by: entry.by, owner: task.owner });
    } else if (event === "idle sweep" && entry.sweep) this.milestone(task.id, "sweep", { ...fields, sweep: entry.sweep.kind });
    else if (event === "reassigned") this.milestone(task.id, "moved", fields);
    else if (["assigned", "accepted", "declined", "escalated"].includes(event)) this.milestone(task.id, event as SupervisionMilestone, fields);
    this.checkRound();
  }

  /** Tasks owns durable cause/replan deduplication; the feed keeps its configured recipient and scope. */
  taskStalled(stall: TaskStall): boolean {
    const task = this.taskById(stall.task);
    if (!task || isClosedTaskState(task.state) || !this.includes(task)) return false;
    const cause = stall.cause;
    const bits = [`#${stall.task}: stalled`, `cause ${cause.kind}`, `reason ${cause.code}`];
    if (cause.peer) bits.push(`peer ${cause.peer}`);
    if (cause.dependency !== undefined) bits.push(`dependency #${cause.dependency}`);
    if (cause.refusals?.length) bits.push(`refusals ${cause.refusals.map(refusal => `${refusal.peer}:${refusal.code}`).join(", ")}`);
    return this.send(`task:${stall.task}:stall`, bits.join("; "), "status", stall.task);
  }

  peerOffline(peer: string): boolean {
    if (this.d.scope() !== "all" && !this.d.tasks().some((t) => this.includes(t) && !isClosedTaskState(t.state) && (t.owner === peer || t.reviewer === peer))) return false;
    return this.send(`peer:${peer}:offline`, `${peer}: offline`);
  }

  budgetPaused(peer: string, resetsAt?: number): boolean {
    if (this.d.scope() !== "all" && !this.d.tasks().some((t) => this.includes(t) && !isClosedTaskState(t.state) && (t.owner === peer || t.reviewer === peer))) return false;
    const resetDate = new Date(resetsAt ?? NaN);
    const reset = Number.isFinite(resetDate.getTime()) ? resetDate.toISOString() : "unknown";
    return this.send(`peer:${peer}:budget`, `${peer}: budget paused; reset ${reset}`, "status", undefined, "budget");
  }

  approvalWaiting(request: { id: string; peer: string; tool: string; createdAt: number }): boolean {
    const approvalAgeMs = typeof this.d.approvalAgeMs === "function" ? this.d.approvalAgeMs() : this.d.approvalAgeMs ?? 60_000;
    const peer = this.recipient();
    const age = (this.d.now?.() ?? Date.now()) - request.createdAt;
    const key = `${peer}:${request.id}`;
    if (!peer || !Number.isFinite(age) || age < approvalAgeMs || this.approvals.has(key)) return false;
    const sent = this.send(`approval:${request.id}`, `${request.peer}: approval waiting; tool ${request.tool}; age ${Math.floor(age / 1000)}s; ask the person to answer it in ahub console`, "important");
    if (sent) this.approvals.add(key);
    return sent;
  }

  /**
   * The hold notice for a needs_review row. #1946: the conductor may run `ahub queue resolve` for a plain row, so the notice says so; an invocation row stays person-only.
   * It repeats once after `afterMs` while the row is still held, then stops. A thunk is built only when a notice is sent, not on every tick.
   */
  needsReview(peer: string, deliveryId: string, command: string | (() => string) = () => queueResolveCommand({ id: deliveryId, peer }), opts?: { personOnly?: boolean; afterMs: number }): boolean {
    const conductor = this.recipient();
    const key = `${conductor}:${peer}:${deliveryId}`;
    if (!conductor) return false;
    if (!opts) { // a row that holds the peer wide keeps the notice it always had
      if (this.holds.has(key)) return false;
      const sent = this.send(`hold:${peer}:${deliveryId}`, `${peer}: needs_review hold; delivery ${deliveryId}. Check the row with ahub queue show ${deliveryId}. For person-only actions give the person this command exactly as printed: ${typeof command === "string" ? command : command()}`, "important");
      if (sent) this.holds.add(key);
      return sent;
    }
    const text = (prefix: string) => `${peer}: needs_review hold; delivery ${deliveryId}; ${prefix}${opts.personOnly
      ? "an invocation row is person-only: give the person this command exactly as printed"
      : "After checking for prior effects, you, the conductor, may run this command exactly as printed (the person may too)"}: ${typeof command === "string" ? command : command()}`;
    if (!this.holds.has(key)) {
      const sent = this.send(`hold:${peer}:${deliveryId}`, text(""), "important");
      if (sent) { this.holds.add(key); this.holdSentAt.set(key, this.d.now?.() ?? Date.now()); }
      return sent;
    }
    const at = this.holdSentAt.get(key);
    if (opts.afterMs > 0 && at !== undefined && !this.holdRepeated.has(key) && (this.d.now?.() ?? Date.now()) - at >= opts.afterMs) {
      const sent = this.send(`hold:${peer}:${deliveryId}:repeat`, text("still unresolved; "), "important");
      if (sent) this.holdRepeated.add(key);
      return sent;
    }
    return false;
  }

  checkRound(): boolean {
    const peer = this.recipient();
    if (!peer) return false;
    const previous = this.d.readRound?.(peer) ?? this.rounds.get(peer);
    // #1738: the result depends only on the recipient, the scope, the tasks and the stored round. While none moved since a check that sent nothing, it sends nothing again.
    const key = this.d.revision ? JSON.stringify([peer, this.d.scope(), this.d.revision(), previous ?? null]) : undefined;
    if (key !== undefined && key === this.quietRound) return false;
    const tasks = this.d.tasks().filter((t) => this.includes(t));
    if (!tasks.length || tasks.some((t) => !isClosedTaskState(t.state))) { this.quietRound = key; return false; }
    const signature = tasks.map((t) => t.id).sort((a, b) => a - b).join(",");
    const completed = new Set(previous?.split(",") ?? []);
    const newlyJoined = tasks.filter((t) => !completed.has(String(t.id)));
    if (!newlyJoined.length) { this.quietRound = key; return false; }
    const count = `${newlyJoined.length} task${newlyJoined.length === 1 ? "" : "s"}`;
    const cancelled = newlyJoined.filter(t => t.state === "cancelled").length;
    const outcome = cancelled ? `${count} closed (${newlyJoined.length - cancelled} approved, ${cancelled} cancelled)` : `${count} approved`;
    const sent = this.send("round", `Supervision round complete: ${outcome}; report the results and open decisions to the person.`);
    if (sent) {
      this.rounds.set(peer, signature);
      this.d.writeRound?.(peer, signature);
    }
    return sent;
  }
}
