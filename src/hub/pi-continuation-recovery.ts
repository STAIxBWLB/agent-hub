import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isClosedTaskState, type Task } from "./board-types.ts";
import { continuationStop, resumeCriteria, type ResumeSnapshot } from "./checkpoint-resume.ts";
import { criterionId } from "./criteria-receipt.ts";
import { HUB, newEnvelope, type Envelope } from "./envelope.ts";
import { atomicPrivateJSON, operationIdPattern } from "./recovery-store.ts";

interface Row extends ResumeSnapshot {
  peer: string;
  operation: string;
  envelope: string;
  failure: string;
  state: "reserved" | "published" | "held";
}
interface Ports {
  get(id: number): Task | undefined;
  acceptance(task: Task): number | undefined;
  private(task: Task): boolean;
  session(peer: string): string | undefined;
  delivery(peer: string, envelope: string): string | undefined;
  publish(env: Envelope): string[];
}
interface Request { row: Row; peer: string; acceptance: number; session: string }

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const head = (task: Task) => task.refs.commit && /^[0-9a-f]{40}$/.test(task.refs.commit) ? task.refs.commit : null;
const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;
function valid(row: Row) {
  return natural(row.task) && row.task > 0 && natural(row.created) && natural(row.ownerGeneration)
    && natural(row.attempt) && row.attempt > 0 && natural(row.remaining)
    && typeof row.peer === "string" && !!row.peer && operationIdPattern.test(row.operation) && operationIdPattern.test(row.envelope)
    && ["reserved", "published", "held"].includes(row.state) && /^[a-f0-9]{64}$/.test(row.failure) && /^[a-f0-9]{64}$/.test(row.sessionGeneration)
    && (row.goalRevision === null || natural(row.goalRevision)) && (row.head === null || /^[a-f0-9]{40}$/.test(row.head))
    && Array.isArray(row.dependencies) && row.dependencies.every(dep => natural(dep.id) && (dep.state === null || typeof dep.state === "string")
      && (dep.head === null || /^[a-f0-9]{40}$/.test(dep.head)));
}
const same = (row: Row, task: Task) => row.task === task.id && row.created === task.created;

/** Single daemon writer. The journal owns deliveries and the Pi ledger owns effects. Neither is replayed here. */
export class PiContinuationRecovery {
  private readonly file: string;
  private rows: Row[] = [];
  private failure?: "unreadable" | "malformed" | "failed write";
  private requests = new Map<string, Request>();

  constructor(dir: string, private readonly ports: Ports) {
    this.file = join(dir, "pi-continuations.json");
    let data: string;
    try { data = readFileSync(this.file, "utf8"); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.failure = "unreadable"; return; }
    let rows: Row[];
    try {
      rows = JSON.parse(data);
      if (!Array.isArray(rows) || !rows.every(valid)
        || new Set(rows.map(r => [r.task, r.created, r.ownerGeneration].join("/"))).size !== rows.length) {
        this.failure = "malformed";
        return;
      }
    } catch { this.failure = "malformed"; return; }
    this.rows = rows;
    try {
      const restored = rows.filter(r => {
        const task = ports.get(r.task);
        return !(task && same(r, task) && task.state === "cancelled");
      }).map((r): Row => r.state !== "reserved" ? r :
        { ...r, state: ports.delivery(r.peer, r.envelope) ? "published" : "held" });
      if (restored.length !== rows.length || rows.some(r => r.state === "reserved")) this.save(restored);
    } catch { this.failure = "unreadable"; }
  }

  private save(rows: Row[]): boolean {
    if (this.failure) return false;
    try { atomicPrivateJSON(this.file, rows); }
    catch { this.failure = "failed write"; return false; }
    this.rows = rows;
    for (const [id, request] of this.requests) if (!rows.includes(request.row)) this.requests.delete(id);
    return true;
  }

  get hasHeld() { return !this.failure && this.rows.some(r => r.state === "held"); }

  status() {
    const held: { task: number; used: number }[] = [];
    for (const row of this.rows) {
      if (row.state !== "held") continue;
      const task = this.ports.get(row.task);
      if (task && same(row, task) && !isClosedTaskState(task.state) && !this.ports.private(task)) held.push({ task: row.task, used: row.attempt });
    }
    return { held, unavailable: !!this.failure, ...(this.failure && { failure: this.failure }) };
  }

  changed(task: Task) {
    if (task.state === "cancelled" && this.rows.some(row => same(row, task))) this.save(this.rows.filter(row => !same(row, task)));
    for (const [id, req] of this.requests) {
      if (req.row.task === task.id && !this.current(req)) this.requests.delete(id);
    }
  }

  private current(req: Request): boolean {
    const task = this.ports.get(req.row.task);
    return !!task && same(req.row, task) && !isClosedTaskState(task.state) && !this.ports.private(task)
      && task.owner === req.peer && this.ports.acceptance(task) === req.acceptance
      && this.ports.session(req.peer) === req.session && this.rows.includes(req.row) && req.row.state === "held";
  }

  offer(peer: string) {
    if (this.failure) return;
    const session = this.ports.session(peer);
    if (!session) return;
    for (const row of this.rows) {
      if (row.state !== "held") continue;
      const task = this.ports.get(row.task);
      const acceptance = task && this.ports.acceptance(task);
      if (acceptance === undefined) continue;
      const req = { row, peer, acceptance, session };
      if (!this.current(req) || this.ports.delivery(row.peer, row.envelope) === "needs_review") continue;
      if ([...this.requests.values()].some(r => r.row === row && this.current(r))) continue;
      for (const [id, old] of this.requests) if (old.row === row) this.requests.delete(id);
      const id = "pi-recovery-" + randomUUID();
      this.requests.set(id, req);
      // No task ref. An inspection-only turn cannot spend or reset a task allowance.
      const body = "Inspect the uncertain Pi continuation for task #" + row.task + " (operation " + row.operation
        + "). Do not repeat effects. After inspection answer hub_checkpoint with a summary and request_id " + id;
      if (!this.ports.publish(newEnvelope(HUB, body, { to: [peer], kind: "chat", priority: "important" })).includes(peer)) this.requests.delete(id);
      return;
    }
  }

  acknowledge(peer: string, id: string): boolean {
    const req = this.requests.get(id);
    if (this.failure || !req || req.peer !== peer || !this.current(req)
      || this.ports.delivery(req.row.peer, req.row.envelope) === "needs_review") return false;
    return this.save(this.rows.map(r => r === req.row ? { ...r, state: "published" } : r));
  }

  private find(task: Task, acceptance: number | undefined) {
    return this.rows.find(r => same(r, task) && r.ownerGeneration === acceptance);
  }

  used(task: Task, acceptance: number | undefined) { return this.find(task, acceptance)?.attempt ?? 0; }

  /** The failure handler owns acceptance. A successful turn may only clear an operation it saw at launch. */
  turn(peer: string, envs: readonly Envelope[]) {
    const session = this.ports.session(peer);
    const bindings = new Map<number, { created: number; operation?: string }>();
    for (const env of envs) {
      if (!env.refs?.task) continue;
      const task = this.ports.get(Number(env.refs.task));
      if (!task || task.owner !== peer || this.ports.private(task)) continue;
      // The bus can start the continuation inside publish. A held row acknowledged later is never captured.
      const row = this.rows.findLast(r => same(r, task) && (r.state === "published"
        || (r.state === "reserved" && envs.some(e => e.id === r.envelope))));
      bindings.set(task.id, { created: task.created, operation: row?.operation });
    }
    const matchesTask = (task: Task) => !!session && task.owner === peer
      && bindings.get(task.id)?.created === task.created && !this.ports.private(task);
    // Failure teardown can already have released the native owner claim.
    const matchesFailure = (task: Task, owner: string | undefined, offline: boolean) =>
      matchesTask(task) && (owner === session || (offline && owner === undefined));
    return { matchesFailure, success: () => {
      if (!session || this.ports.session(peer) !== session) return;
      this.clearPublished(row => {
        const start = bindings.get(row.task);
        if (start?.operation !== row.operation || start.created !== row.created) return false;
        const task = this.ports.get(row.task);
        return !!task && matchesTask(task);
      });
    } };
  }

  private clearPublished(matches: (row: Row) => boolean) {
    const keep = this.rows.filter(row => row.state !== "published" || !matches(row)
      || this.ports.delivery(row.peer, row.envelope) === "needs_review");
    if (keep.length !== this.rows.length) this.save(keep);
  }

  onEscalated(task: Task) {
    const published = this.rows.filter(r => same(r, task) && r.state === "published");
    return () => this.clearPublished(row => published.includes(row));
  }

  publish(task: Task, acceptance: number, session: string, limit: number, env: Envelope): boolean {
    const peer = task.owner;
    if (this.failure || !peer || this.ports.session(peer) !== session || this.ports.private(task)
      || this.ports.acceptance(task) !== acceptance) return false;
    const prior = this.rows.filter(r => same(r, task));
    const previous = prior.find(r => r.ownerGeneration === acceptance);
    const used = previous?.attempt ?? 0;
    const facts = {
      goalRevision: task.sdlc?.acceptance?.acceptedAt ?? null, head: head(task),
      dependencies: (task.deps ?? []).map(id => {
        const dep = this.ports.get(id);
        return dep && !this.ports.private(dep) ? { id, state: dep.state, head: dep.state === "approved" ? head(dep) : null }
          : { id, state: null, head: null };
      }),
    };
    const criteria = task.sdlc?.criteria;
    const failure = digest([facts, criteria]);
    const held = prior.some(r => r.state !== "published" || this.ports.delivery(r.peer, r.envelope) === "needs_review");
    if (continuationStop({ cancelled: task.state === "cancelled", held, remaining: limit - used, previousFailure: previous?.failure, failure })) return false;
    const row: Row = { ...facts, task: task.id, created: task.created, ownerGeneration: acceptance, sessionGeneration: digest(session),
      attempt: used + 1, remaining: limit - used - 1, peer, operation: randomUUID(), envelope: env.id, state: "reserved", failure };
    const results = resumeCriteria(previous, row, criteria).filter(result => criterionId(result.id));
    if (results.length) {
      const list = (keep: boolean) => results.filter(result => result.retained === keep).map(result => result.id).join(", ") || "none";
      env.body += " Criteria to keep: " + list(true) + ". Check again: " + list(false) + ".";
    }
    // All prior rows passed the hold check. A refused send restores them without undoing other tasks' writes.
    const replace = (replacement: Row | Row[]) => this.save(this.rows.filter(r => r !== row).concat(replacement));
    if (!valid(row) || !this.save(this.rows.filter(r => !same(r, task)).concat(row))) return false;
    let sent: boolean;
    try { sent = this.ports.publish(env).includes(peer); }
    catch {
      if (this.rows.includes(row)) {
        try { replace({ ...row, state: this.ports.delivery(peer, env.id) ? "published" : "held" }); }
        catch { this.failure = "unreadable"; } // Leave the durable reservation for startup reconciliation.
      }
      return false;
    }
    if (this.rows.includes(row)) replace(sent ? { ...row, state: "published" } : prior);
    return sent;
  }
}
