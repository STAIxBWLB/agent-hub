import type { StampedEvent } from "./events.ts";
import { CONDUCTOR_RUN } from "./sdlc-person-step.ts";

const KINDS = ["spec-accept", "departure-accept", "plan-review", "verdict", "assign", "cancel", "escalate", "record", "merge", "release", "answer"] as const;
type Kind = typeof KINDS[number];
type Actor = "person" | "conductor";
interface Counts { person: number; conductor: number }
interface Step { at: number; kind: Kind; actor: Actor; repeat: boolean | null }
interface TaskSteps { id: number; created: number; steps: Step[]; throughApproval: number | null }
const kinds = new Map<string, Kind>([
  ["spec accepted","spec-accept"], ["plan departure accepted","departure-accept"], ["plan reviewed","plan-review"],
  ["approved","verdict"], ["changes_requested","verdict"], ["assigned","assign"], ["reassigned","assign"],
  ["unassigned","assign"], ["cancelled","cancel"], ["escalated","escalate"], ["lifecycle","record"],
  ["lifecycle linked","record"], ["merge result","merge"], ["merged outside the hub","merge"],
  ["release assigned","release"], ["release configured","release"], ["release cut","release"], ["question answered","answer"],
]);

// Only the reader sees subject identities, free text or actor IDs. No input object is spread into a report.
type Entry = { at: number; event: string; by: string; [key: string]: unknown };
export interface StepTask { id: number; created: number; history: Entry[]; incomplete?: boolean }
export interface PersonStepInput {
  from: number; to: number; tasks?: StepTask[]; events?: StampedEvent[];
  releases?: Entry[]; unknown?: string[]; operationCoverage?: boolean;
}
const counts = (): Counts => ({ person: 0, conductor: 0 });
const fixedSpec = /^issue #([1-9]\d*), body last edited (never|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)$/;
const field = (v: unknown, key: string): unknown => v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined;
const token = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/\s/.test(v);
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const peer = (v: unknown): v is string => token(v) && /^[a-z][a-z0-9_-]{0,63}$/.test(v) && v !== "hub" && v !== "user";
const receipt = (v: unknown): v is string => token(v) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const specIdentity = (h: Entry) => {
  const note = typeof h.note === "string" ? h.note : "";
  const m = fixedSpec.exec(note.endsWith(CONDUCTOR_RUN) ? note.slice(0, -CONDUCTOR_RUN.length) : note);
  return m && (m[2] === "never" || Number.isFinite(Date.parse(m[2]!))) ? "legacy:" + m[1] + "@" + m[2] : undefined;
};

function actorOf(h: Entry): Actor | "unknown" | undefined {
  if (h.withheld) return "unknown";
  if (h.instructed !== undefined || h.instructionReceipt !== undefined || h.instructedPeer !== undefined) {
    return h.by === "user" && h.instructed === true && peer(h.instructedPeer) && receipt(h.instructionReceipt) ? "conductor" : "unknown";
  }
  if (h.personStep !== undefined) return peer(h.by) && field(h.personStep,"instructed") === true ? "conductor" : "unknown";
  if (h.by === "user") return "person";
  // The result belongs to the host. Only the initial explicit user command carries the subject.
  if (h.by === "hub" && h.event === "merge result" && field(h.personStepSubject, "kind") === "merge") return "person";
  // The old departure writer stored the PR identity and a fixed suffix, with no actor flag.
  // This is report evidence only. A note alone can never establish who acted.
  if (h.event === "plan departure accepted") {
    return peer(h.by) && typeof h.note === "string" && h.note.endsWith(CONDUCTOR_RUN) && prKey(h.planDeparture)
      ? "conductor" : "unknown";
  }
  // A planner can supply its own review note.
  if (peer(h.by) && typeof h.note === "string" && h.note.endsWith(CONDUCTOR_RUN)) {
    if (h.event === "spec accepted" && specIdentity(h)) return "conductor";
    if (h.event === "plan reviewed") return "unknown";
  }
  return undefined;
}

function prKey(row: unknown): string | undefined {
  const repo = field(row,"repo"), pr = field(row,"pr"), head = field(row,"head");
  if (token(repo) && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo) && positive(pr) && sha(head)) return repo.toLowerCase() + "#" + pr + "@" + head;
  return;
}
function subject(h: Entry, kind: Kind, previousOwner: unknown): string | undefined {
  const id = field(h.personStepSubject, "id");
  if (h.personStepSubject !== undefined) {
    if (field(h.personStepSubject, "kind") !== kind || !token(id)) return;
    if (kind === "spec-accept") return /^[-a-z0-9_.]+\/[-a-z0-9_.]+#[1-9]\d*@(?:never|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)$/i.test(id) ? "structured:" + id.toLowerCase() : undefined;
    if (kind === "departure-accept") return id.toLowerCase();
    return kind === "merge" || kind === "plan-review" ? id : h.event + ":" + id;
  }
  switch (kind) {
    case "spec-accept": return specIdentity(h);
    case "departure-accept": return prKey(h.planDeparture);
    case "verdict": return sha(h.reviewedHead) ? h.event + h.reviewedHead : undefined;
    case "assign": {
      const holder = h.event === "unassigned" ? h.from ?? previousOwner : h.owner;
      return token(holder) ? h.event + ":" + holder : undefined;
    }
    case "plan-review": {
      const fp = field(h.planRevision, "fingerprint");
      return token(fp) ? fp : undefined;
    }
    case "record": return token(h.stage) ? h.event + ":" + h.stage : undefined;
    case "cancel": case "escalate": return kind;
    case "merge": {
      const m = h.event === "merged outside the hub" && typeof h.note === "string" ? /^PR #([1-9]\d*) merged outside the hub at ([a-f0-9]{40})$/.exec(h.note) : null;
      return prKey(h) ?? (m ? m[1] + "@" + m[2] : undefined);
    }
    case "release": return positive(h.release) ? h.event + ":" + h.release : undefined;
    case "answer": return token(h.question) ? h.question : undefined;
  }
}
function hold(h: Entry): Kind | undefined {
  if (h.event !== "ready held" || h.by !== "hub" || typeof h.note !== "string") return;
  if (/^spec (?:not accepted|acceptance stale|changed)(?: |$)/.test(h.note)) return "spec-accept";
  if (/^plan not reviewed(?: |$)/.test(h.note)) return "plan-review";
  if (h.note.startsWith("spec issue not recorded")) return "record";
  return;
}
function percentile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const at = q * (sorted.length - 1), i = Math.floor(at);
  return sorted[i]! + (sorted[Math.ceil(at)]! - sorted[i]!) * (at - i);
}
function distribution(values: number[], open: number[]) {
  values.sort((a,b) => a - b);
  return { n: values.length, open: open.length, oldestOpenMs: open.length ? Math.max(...open) : null,
    p50Ms: percentile(values, .5), p90Ms: percentile(values, .9), maxMs: values.at(-1) ?? null,
    sumMs: values.reduce((n, v) => n + v, 0) };
}

const operations = ["restart","trust","queue-discard","queue-resolve","takeover","peer-release","settings"];
function companions(input: PersonStepInput, unknown: Set<string>) {
  if (!input.events) { unknown.add("events unavailable"); return { assignments: null, offBoard: null }; }
  let assigned = 0, declined = 0, reassignments = 0;
  const offBoard = Object.fromEntries(operations.map(op => [op, counts()]));
  for (const e of input.events) {
    const at = Date.parse(e.at);
    if (!Number.isFinite(at) || at < input.from || at > input.to) continue;
    if ("pii" in e && e.pii || "private" in e && e.private) { unknown.add("private events excluded"); continue; }
    if (e.type === "task") {
      if (e.event === "assigned") assigned++;
      if (e.event === "declined") declined++;
      if (e.event === "reassigned") reassignments++;
    } else if (e.type === "settings") {
      if (e.source === "dashboard" || e.source === "terminal") offBoard.settings!.person++;
      else if (e.source === "conductor") offBoard.settings!.conductor++;
      else unknown.add("settings source unknown");
    } else if (e.type === "person_op") {
      if (!operations.includes(e.op) || !["user","conductor"].includes(e.actor)) { unknown.add("operation source unknown"); continue; }
      offBoard[e.op]![e.actor === "user" ? "person" : "conductor"]++;
    }
  }
  if (!input.operationCoverage) unknown.add("off-board operation coverage incomplete");
  const reportedOps = Object.fromEntries(Object.entries(offBoard).map(([op, row]) =>
    [op, op === "settings" || input.operationCoverage || row.person || row.conductor ? row : null]));
  if (!assigned) unknown.add("assignment denominator unavailable");
  return { assignments: { assigned, declined, reassignments, declinesPer100: assigned ? Number((100 * declined / assigned).toFixed(2)) : null }, offBoard: reportedOps };
}
// Correlation stays local to one task incarnation. The current PR receipt cannot
// establish the draft status or operator of an earlier approval.
function readyHandoffs(task: StepTask, from: number, to: number, unknown: Set<string>, waits: number[], open: number[]) {
  let start: { key: string; at: number } | undefined;
  const completed = new Set<string>();
  let observed = false;
  for (const h of task.history) {
    if (h.at > to) continue;
    if (h.event === "changes_requested" || h.event === "cancelled") start = undefined;
    if (h.event === "done" && start && (!sha(h.requestHead) || !start.key.endsWith("@" + h.requestHead))) {
      unknown.add("draft head changed");
      start = undefined;
    }
    if (h.event === "approved") {
      const key = prKey(h);
      if (h.draft !== true || h.withheld || !key || (h.reviewedHead !== undefined && h.reviewedHead !== h.head)) {
        if (h.at >= from && h.draft !== false) unknown.add("draft status unknown");
        start = undefined;
        continue;
      }
      observed = true;
      if (start?.key !== key && !completed.has(key)) start = { key, at: h.at };
    }
    if (h.event !== "ready confirmed" || h.by !== "hub" || h.withheld) continue;
    const key = prKey(h);
    if (key && completed.has(key)) continue;
    if (!start || key !== start.key || h.at < start.at) {
      if (h.at >= from) unknown.add("ready start unknown");
      continue;
    }
    if (h.at >= from) waits.push(h.at - start.at);
    completed.add(key);
    start = undefined;
  }
  if (start) open.push(to - start.at);
  return observed;
}

const bucket = () => ({ closed: [] as number[], open: [] as number[], holds: 0, tasks: 0 });
const byKindMap = <T>(make: () => T) => Object.fromEntries(KINDS.map(k => [k,make()])) as Record<Kind,T>;
export function personSteps(input: PersonStepInput, detail = false) {
  const { from, to } = input, unknown = new Set(input.unknown);
  const { assignments, offBoard } = companions(input, unknown);
  const byKind = byKindMap(() => ({ ...counts(), repeats: 0 }));
  const waits = byKindMap(bucket), perTask: TaskSteps[] = [], batches = new Map<string, string>(), approved: number[] = [];
  const readyWaits: number[] = [], openDrafts: number[] = [];
  let cancellations = 0, readyEvidence = false;
  const answered = new Set<string>();
  if (!input.tasks) unknown.add("board history unavailable");
  for (const task of input.tasks ?? []) {
    const holds = new Map<Kind,number>(), seenHolds = new Set<Kind>(), active = new Map<Kind,string>();
    let n = 0, throughApproval: number | null = null, incomplete = !!task.incomplete;
    if (readyHandoffs(task, from, to, unknown, readyWaits, openDrafts)) readyEvidence = true;
    let owner: unknown;
    const steps: Step[] = [];
    for (const h of task.history) {
      if (h.at > to) continue;
      const within = h.at >= from;
      if (h.planDepartureInvalidated || h.planRevision || h.event === "done") active.delete("departure-accept");
      if (h.event === "spec acceptance carried" || h.event === "spec invalidated" || h.event === "lifecycle linked") active.delete("spec-accept");
      if (h.event === "planned" || h.planRevision && h.event !== "plan reviewed") active.delete("plan-review");
      const pending = hold(h);
      if (h.event === "ready held" && (h.withheld || typeof h.note !== "string") && within) unknown.add("hold start unknown");
      if (pending) {
        if (!holds.has(pending)) holds.set(pending,h.at);
        if (within) { waits[pending].holds++; seenHolds.add(pending); }
      }
      const kind = h.event === "planned" && field(h.personStepSubject,"kind") === "release" ? "release" : kinds.get(h.event);
      const prev = owner;
      if (h.owner !== undefined) owner = h.owner;
      if (h.event === "done" && h.approvedOnDone === true && within) {
        if (incomplete) unknown.add("approval history incomplete");
        else throughApproval = n;
      }
      if (!kind) continue;
      if (kind === "answer" && token(h.question)) answered.add(h.question);
      const actor = actorOf(h);
      const key = subject(h,kind,prev);
      if (!actor) {
        if (kind === "assign" || kind === "record" || kind === "verdict") active.delete(kind);
      } else if (actor === "unknown") {
        unknown.add("step actor unknown"); incomplete = true; active.delete(kind);
      } else {
        const previous = active.get(kind);
        // A legacy issue/edit can disprove a match, but lacks the repository needed to prove one.
        const ambiguous = kind === "spec-accept" && previous && key && previous.startsWith("legacy:") !== key.startsWith("legacy:")
          && previous.split("#").at(-1)!.replace(/^legacy:/, "").toLowerCase() === key.split("#").at(-1)!.replace(/^legacy:/, "").toLowerCase();
        const repeat = key === undefined || ambiguous ? null : previous === key;
        if (repeat === null && within) unknown.add(kind + " subject unknown");
        if (key === undefined) active.delete(kind);
        else active.set(kind,key);
        // The host execution identifies siblings, even if they were written in different milliseconds.
        // Legacy rows can only be matched by a shared instant, receipt, operation and subject.
        const use = h.instructionUse === undefined ? h.at : receipt(h.instructionUse) ? h.instructionUse : undefined;
        const batch = actor === "conductor" && receipt(h.instructionReceipt) && use !== undefined && key !== undefined
          ? JSON.stringify([h.instructionReceipt,use,h.event,kind,key]) : undefined;
        const incarnation = task.id + ":" + task.created;
        const first = batch && batches.get(batch);
        const count = first === undefined || first === incarnation;
        if (batch && first === undefined) batches.set(batch,incarnation);
        if (count) n++;
        if (within) {
          if (count) {
            byKind[kind][actor]++;
            if (repeat) byKind[kind].repeats++;
          }
          steps.push({ kind, actor, at: h.at, repeat });
          if (kind === "cancel" && actor === "person") cancellations++;
        }
      }
      if ((actor && actor !== "unknown" || !actor && (kind === "plan-review" || kind === "record")) && holds.has(kind)) {
        const start = holds.get(kind)!;
        if (h.at < start || task.incomplete) unknown.add("hold start unknown");
        else if (within) { waits[kind].closed.push(h.at - start); seenHolds.add(kind); }
        holds.delete(kind);
      }
      if (h.event === "approved" || h.event === "merged outside the hub") {
        if (within && !incomplete) throughApproval = n;
        else if (within) unknown.add("approval history incomplete");
      }
      if (h.event === "cancelled") holds.clear();
    }
    for (const [kind, start] of holds) {
      if (task.incomplete) unknown.add("hold start unknown");
      else { waits[kind].open.push(to - start); seenHolds.add(kind); }
    }
    for (const kind of seenHolds) waits[kind].tasks++;
    if (throughApproval !== null) approved.push(throughApproval);
    if (steps.length || throughApproval !== null) perTask.push({ id: task.id, created: task.created, steps, throughApproval });
  }
  for (const h of input.releases ?? []) {
    if (h.at < from || h.at > to) continue;
    const actor = actorOf(h);
    if (actor === "unknown") unknown.add("release actor unknown");
    else if (actor) byKind.release[actor]++;
  }
  // Question completions are not task answer messages. They have their own host-recorded surface.
  for (const e of input.events ?? []) {
    if (e.type !== "question" || e.event !== "answered" || e.private || e.pii || !token(e.set) || answered.has(e.set)) continue;
    if (Date.parse(e.at) < from || Date.parse(e.at) > to) continue;
    if (!e.surface || !["terminal","console","dashboard","acon","conductor"].includes(e.surface) || !Number.isFinite(Date.parse(e.at))) { unknown.add("answer source unknown"); continue; }
    answered.add(e.set);
    byKind.answer[e.surface === "conductor" ? "conductor" : "person"]++;
  }
  approved.sort((a,b) => a-b);
  // #2308 D4 must provide a verified artifact-to-cancellation binding. A note, issue or delivery flag is insufficient.
  if (cancellations) unknown.add("delivery evidence incomplete");
  const readyMissing = unknown.has("draft status unknown") || unknown.has("ready start unknown");
  const waitRows = Object.fromEntries(KINDS.map(k => [k, { ...distribution(waits[k].closed, waits[k].open), holds: waits[k].holds, tasks: waits[k].tasks }]));
  const reported = { ...byKind, answer: input.events ? byKind.answer : null,
    release: unknown.has("release history unavailable") ? null : byKind.release };
  return { from, to, byKind: input.tasks ? reported : null, waits: input.tasks ? waitRows : null,
    perApprovedTask: input.tasks ? { tasks: approved.length, steps: approved.reduce((a,b) => a+b,0), p50: percentile(approved,.5), p90: percentile(approved,.9),
      zeroStepShare: approved.length ? approved.filter(n => n === 0).length / approved.length : null } : null,
    assignments: assignments && { ...assignments, confirmedDeliveredPersonCancels: !input.tasks || cancellations ? null : 0,
      cancellationCoverage: input.tasks ? { verified: 0, total: cancellations } : null }, offBoard,
    ready: input.tasks && (!readyMissing || readyEvidence) ? distribution(readyWaits, openDrafts) : null,
    ...(detail && input.tasks ? { byTask: perTask } : {}), unknown: [...unknown].sort() };
}
export type PersonSteps = ReturnType<typeof personSteps>;

export function formatPersonSteps(p: PersonSteps): string[] {
  const lines = ["Person steps", "Kind  Person  Conductor  Repeats"];
  if (p.byKind) for (const [kind,row] of Object.entries(p.byKind)) lines.push(row ? [kind,row.person,row.conductor,row.repeats].join("  ") : kind + "  unknown");
  else lines.push("unknown");
  lines.push("Waits (ms)", "Kind  Completed  Open  p50  p90  Max  Sum");
  if (p.waits) for (const [kind,w] of Object.entries(p.waits)) {
    if (w.n || w.open) lines.push([kind,w.n,w.open,w.p50Ms ?? "-",w.p90Ms ?? "-",w.maxMs ?? "-",w.sumMs].join("  "));
  } else lines.push("unknown");
  const a = p.perApprovedTask;
  lines.push(a ? "Approved tasks " + a.tasks + ", steps " + a.steps + ", p50 " + (a.p50 ?? "-") + ", p90 " + (a.p90 ?? "-") + ", zero share " + (a.zeroStepShare ?? "-") : "Approved tasks unknown");
  for (const t of p.byTask ?? []) for (const s of t.steps)
    lines.push(["task #" + t.id, s.kind, s.actor, s.at, s.repeat === null ? "repeat unknown" : s.repeat ? "repeat" : "first"].join("  "));
  if (p.unknown.length) lines.push("Unknown: " + p.unknown.join(", "));
  return lines;
}
