// #1874 V4 step 5: a head-bound hub verdict is recorded in the AREV ledger, so `arev gate` answers for a hub-reviewed head
// the way it does for any other. Only the AREV core writes the ledger (`recordReview`, `resolveFinding`, `appendPacketEvent`);
// this module builds the report from what the hub already validated and never touches the ledger files itself.
import {
  CORE_CONTRACT, appendPacketEvent, blocksApproval, buildPacket, findingsForHead, packetSettings, readLedger, recordReview, resolveFinding, roundSignal, sanitize, Refusal,
  type PacketBundle, type RecordFinding, type ReviewFinding, type ReviewFindingSet, type RoundSignal,
} from "@staix/agent-review/core";
import { arevContractMajor, assertArevContract } from "./arev-range.ts";

export interface HubReviewRecord {
  task: number;
  /** The reviewed head: a full commit SHA. */
  head: string;
  /** The PR the packet is built for, when the task links one. */
  pr?: number;
  /** Pin the target for retries. Only lifecycle off selects "default" for a linked PR. */
  target?: { baseHead: string; baseRef?: string } | "default" | null;
  reviewer: string;
  /** The reviewer's model family (`familyOf`); a person's verdict is `human`. */
  family: string;
  implementer?: string;
  implementerFamily?: string;
  verdict: "approved" | "changes_requested";
  findings: ReviewFinding[];
  /** The `unmet` items of the verdict, in the reviewer's words. */
  unmet: string[];
  /** hub_review's coverage argument, as given (any shape). */
  coverage: unknown;
  /** The verdict is a person's: only a person's `accepted` is written, and as a resolution. */
  person: boolean;
}

interface HubLedgerTarget {
  baseRef?: string;
  cwd: string;
  base: string;
  /** The hub's path policy: a subject that touches a withheld path is not recorded, so no such path is named in the ledger. */
  privatePath(path: string): boolean;
  /** The brief withheld one or more changes, including either side of a move. */
  hasWithheldPaths?: boolean;
  /** The resolve write; the core's `resolveFinding` unless a test injects a failure into it. */
  resolve?: typeof resolveFinding;
  /** The record write; the core's `recordReview` unless a test injects a failure into it. */
  record?: typeof recordReview;
}

/** #1983: arev's round signal for the PR after this record (`stop_after` read from the merge base REVIEW.md); absent without a PR. */
export type HubRounds = Pick<RoundSignal, "round" | "changesRequested" | "stop" | "blockingIds" | "paths">
  & { latched?: boolean; record?: string };
export type LedgerOutcome = { kind: "recorded"; id: string; rounds?: HubRounds } | { kind: "resolved"; count: number } | { kind: "unchanged" } | { kind: "skipped"; why: string };

/**
 * #2315: a core on contract 4 refused an approval's record. Refiling the same verdict is refused again, so this is not a queueable failure:
 * `Tasks` hands the reviewer the next step and the board never says approved with no record behind it.
 */
export class LedgerRefusal extends Error {
  constructor(message: string, readonly next: string) { super(message); this.name = "LedgerRefusal"; }
}

/** Keep the provider latch even after the triggering head. Record identifies the observed review, not a guessed origin. */
export function hubRoundsFor(events: ReturnType<typeof readLedger>, pr: number, stopAfter: number, record?: string): HubRounds {
  const signal = roundSignal(events, pr, stopAfter);
  return {
    round: signal.round, changesRequested: signal.changesRequested, stop: signal.stop, latched: signal.latched,
    blockingIds: signal.blockingIds, paths: signal.paths,
    ...(signal.latched && record ? { record } : {}),
  };
}

const SLUG_MAX = 60;
const unmetSlug = (item: string): string => item.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, SLUG_MAX).replace(/-+$/g, "") || "item";

/** One blocking finding per unmet item that no structured finding already carries, with a semantic id (never positional). */
function unmetFindings(unmet: readonly string[], taken: ReadonlySet<string>): RecordFinding[] {
  const used = new Set(taken), out: RecordFinding[] = [];
  for (const item of unmet) {
    const base = `compliance:unmet-${unmetSlug(item)}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    out.push({ id, term: "compliance", severity: "blocking", disposition: "open", origin: "introduced", text: item });
  }
  return out;
}

const REJECTED_ID = "compliance:changes-requested";

/** The form the AREV core stores a coverage string in: trimmed, then framed. Comparing and matching through it keeps an identical retry identical. */
const stored = (text: string): string => sanitize(text.trim());

type Coverage = { reviewed: string[]; skipped: { path: string; reason: string }[] };
function coverageOf(packet: PacketBundle["packet"], given: unknown): Coverage {
  const c = given && typeof given === "object" && !Array.isArray(given) ? given as { reviewed?: unknown; skipped?: unknown } : {};
  const reviewed = Array.isArray(c.reviewed) ? c.reviewed.filter((p): p is string => typeof p === "string" && p.trim() !== "").map(p => p.trim()) : [];
  const skipped = Array.isArray(c.skipped) ? c.skipped.flatMap((s: { path?: unknown; reason?: unknown } | null) =>
    s && typeof s.path === "string" && s.path.trim() !== "" && typeof s.reason === "string" && s.reason.trim() ? [{ path: s.path.trim(), reason: s.reason.trim() }] : []) : [];
  // Units are raw packet paths: account only for the entries that survive into the report, trimmed.
  const accounted = new Set([...reviewed, ...skipped.map(x => x.path)]);
  // A unit the verdict did not account for is recorded as skipped, never as reviewed: the gate then names it, which is the truth.
  for (const unit of packet.units) if (!accounted.has(unit.path)) skipped.push({ path: unit.path, reason: "not accounted for in the verdict's coverage" });
  return { reviewed, skipped };
}
/** Numbered PRs carry across heads. An unnumbered review belongs to its head alone. */
function inReviewThread(subject: { head: string; pr?: number }, head: string, pr: number | undefined): boolean {
  return subject.pr === pr && (pr !== undefined || subject.head === head);
}

/** True when `id` was settled after the newest record that reports it: a later rejection reporting it again needs a new settling. */
const settledSince = (events: ReturnType<typeof readLedger>, packetId: string, head: string, id: string, as?: string, reportAnswers = false): boolean => {
  const lastReport = events.findLastIndex(e => e.type === "record" && e.record.packet.id === packetId && e.record.findings.some(f => f.id === id));
  const standing = events[lastReport];
  if (standing?.type !== "record") return false;
  const pr = standing.record.packet.subject.pr;
  // Only the newest answer in this thread counts. A later resolution supersedes even an evidenced report.
  const later = events.findLast((event, i) => i > lastReport && event.type === "resolve" && event.finding === id
    && inReviewThread(event, head, pr) && !delegated(event));
  if (later?.type === "resolve") return as === undefined || later.as === as;
  if (!reportAnswers || standing.record.packet.subject.head !== head) return false;
  const answered = standing.record.findings.find(f => f.id === id);
  return !!answered && answered.disposition !== "open" && (as === undefined || answered.disposition === as) && !!answered.evidence?.length;
};
const sameCoverage = (a: Coverage, b: Coverage): boolean => {
  // The core stores framed text; the report keeps raw trimmed paths, so both sides are compared in the stored form.
  const key = (c: Coverage) => JSON.stringify([c.reviewed.map(stored).sort(), c.skipped.map(x => [stored(x.path), stored(x.reason)]).sort()]);
  return key(a) === key(b);
};

const unnamedText = (pass: string, id: string): string => `${pass} finding ${id}`;

/** #2143: the newest description each finding id has in this PR's thread (this head's, without a PR). The hub's own placeholder text describes nothing. */
function describedFindings(events: ReturnType<typeof readLedger>, head: string, pr: number | undefined): Map<string, RecordFinding> {
  const out = new Map<string, RecordFinding>();
  for (const event of events) {
    if (event.type !== "record") continue;
    const { subject } = event.record.packet;
    if (subject.pr !== pr || (pr === undefined && subject.head !== head)) continue;
    for (const f of event.record.findings) if (f.text !== unnamedText(f.term, f.id)) out.set(f.id, f);
  }
  return out;
}

const undescribed = (findings: readonly ReviewFinding[], described: ReadonlyMap<string, RecordFinding>): string[] =>
  findings.filter(f => f.disposition === "open" && !f.rationale && !described.has(f.id)).map(f => f.id);

/** Convert stored severities to the public finding lifecycle vocabulary. */
const asReport = (f: RecordFinding): ReviewFinding => ({
  id: f.id, pass: f.term, severity: f.severity === "blocking" ? "important" : "nit",
  disposition: f.disposition, ...(f.origin === "pre_existing" ? { origin: f.origin } : {}),
});

/**
 * A resolution a conductor recorded on another reviewer's behalf; the core leaves those out of an approval's obligations. The resolve event this
 * package ships carries no `delegation` field, so nothing is excluded today: the clause holds the core's exclusion rather than inventing one, and it
 * starts excluding a resolve the moment an event gains that field.
 */
const delegated = (event: object): boolean => (event as { delegation?: unknown }).delegation !== undefined;

/** An open downgrade preserves an earlier blocker until an explicit answer, including on the resolution path. */
function stillOpenBlockers(events: ReturnType<typeof readLedger>, head: string, pr: number | undefined, taken: ReadonlySet<string>): ReviewFinding[] {
  const sets: ReviewFindingSet[] = [];
  const latest = new Map<string, ReviewFinding>();
  for (const event of events) {
    if (event.type === "record" && inReviewThread(event.record.packet.subject, head, pr)) {
      const items = event.record.findings.map(asReport);
      for (const item of items) latest.set(item.id, item);
      sets.push({ head: event.record.packet.subject.head, items });
    } else if (event.type === "resolve" && inReviewThread(event, head, pr) && !delegated(event)) {
      const item = latest.get(event.finding);
      if (item) sets.push({ head: event.head, items: [{ ...item, disposition: event.as }] });
    }
  }
  // Hub and ledger replay differ only in which settled entries they retain. Only open blockers can be carried.
  return findingsForHead(sets, head).filter(item => !taken.has(item.id) && blocksApproval(item));
}

/** #2143: the open findings no reader of the ledger could understand: no rationale here and no earlier description. An unreadable ledger describes nothing. */
export function undescribedFindings(cwd: string, input: Pick<HubReviewRecord, "head" | "pr" | "findings">, contract: unknown = CORE_CONTRACT): string[] {
  const missing = undescribed(input.findings, new Map());
  if (!missing.length) return missing;
  try {
    assertArevContract(contract);
    return undescribed(input.findings, describedFindings(readLedger(cwd), input.head, input.pr));
  } catch { return missing; }
}

function toRecordFinding(task: number, item: ReviewFinding, input: HubReviewRecord, target: HubLedgerTarget, described: ReadonlyMap<string, RecordFinding>): RecordFinding {
  // An accepted finding is recorded open (a report cannot carry `accepted`); a person resolves it `accepted` after the record is written.
  const open = item.disposition === "accepted" ? "open" : item.disposition;
  // #2143: a finding filed by id alone keeps the text, path and anchor the thread already records for it.
  const earlier = item.rationale ? undefined : described.get(item.id);
  const anchor = earlier?.anchor as { path: string } | undefined;
  const given = item.path ?? earlier?.path;
  const path = given && !target.privatePath(given) ? given : undefined;
  return {
    id: item.id, term: item.pass, severity: item.severity === "important" ? "blocking" : "advisory",
    ...(path ? { path } : {}),
    ...(anchor && !target.privatePath(anchor.path) && (given === undefined || given === anchor.path) ? { anchor } : {}),
    text: item.rationale ?? earlier?.text ?? unnamedText(item.pass, item.id),
    disposition: open, origin: item.origin === "pre_existing" ? "pre_existing" : "introduced",
    ...(item.rationale ? { rationale: item.rationale } : {}),
    // A false_positive needs evidence in the ledger, and a `fixed` may carry it, which contract 4 reads before the record is appended: the filed
    // verdict is the hub's evidence either way.
    ...(open === "false_positive" || open === "fixed" ? { evidence: [`hub task ${task} review by ${input.reviewer}`] } : {}),
  };
}

/** Also inspect packet paths that may be outside the brief inventory. */
export function packetHasPrivatePath(packet: PacketBundle["packet"], privatePath: (path: string) => boolean): boolean {
  return packet.units.some(unit => privatePath(unit.path)) || packet.excluded.some(item => privatePath(item.path));
}

/**
 * Record the head-bound verdict or its resolutions once through the AREV core. Under contract 4, an approval
 * answers open PR blockers with evidence in the record. A core refusal raises LedgerRefusal before board approval.
 * Other write failures follow the ordinary retry path with the board verdict retained.
 */
export function recordHubReview(input: HubReviewRecord, target: HubLedgerTarget, contract: unknown = CORE_CONTRACT): LedgerOutcome {
  const { cwd } = target;
  const skip = { kind: "skipped", why: "the subject changes paths the hub withholds, so no AREV record is written; record the review by hand with arev record" } as const;
  if (target.hasWithheldPaths) return skip;
  // One boundary guards packet creation and every downstream ledger write for this verdict.
  assertArevContract(contract);
  const contractMajor = arevContractMajor(contract);
  let bundle: PacketBundle;
  try { bundle = buildPacket(cwd, { kind: "range", base: target.base, head: input.head, ...(target.baseRef && { baseRef: target.baseRef }), ...(input.pr === undefined ? {} : { pr: input.pr }) }); }
  catch (error) { throw new Error(`the AREV packet for ${input.head} could not be built (${reason(error)}); run arev packet and arev record by hand`); }
  const packet = bundle.packet;
  if (packet.subject.head !== input.head) throw new Error(`the AREV packet names head ${packet.subject.head}, not ${input.head}; nothing was recorded`);
  // A subject with a withheld path can never be recorded: a skip, not a failure, so nothing is queued for a retry.
  if (packetHasPrivatePath(packet, target.privatePath)) return skip;
  try {
    const events = readLedger(cwd);
    const existing = events.findLast(e => e.type === "record" && e.record.packet.id === packet.id);
    const structured = new Set(input.findings.map(f => f.id));
    const known = existing?.type === "record" ? new Set(existing.record.findings.map(f => f.id)) : undefined;
    const unmet = unmetFindings(input.unmet, structured);
    // #2015: a peer's approval at a head the hub already rejected, with coverage other than the rejection's, replaces the record the gate judges
    // (its own coverage, its own findings); the resolve branch would keep the rejection's skips. The same coverage takes the resolve branch.
    const priorRecords = events.filter((e): e is Extract<typeof e, { type: "record" }> => e.type === "record" && e.record.packet.id === packet.id);
    const rejection = priorRecords.findLast(e => e.record.verdict === "changes_requested")?.record;
    const settles = !input.person && input.verdict === "approved" && rejection !== undefined;
    const newestRecord = priorRecords.at(-1)?.record;
    const replace = !input.person && input.verdict === "approved" && rejection !== undefined && newestRecord !== undefined && !sameCoverage(newestRecord.coverage, coverageOf(packet, input.coverage));
    // A rejection always writes a record unless its own retry (the newest record is already a rejection): a rejection after an approval must
    // reopen the gate, even when every id it names was recorded before.
    const rejectionRetry = input.verdict !== "changes_requested" || (newestRecord?.verdict === "changes_requested" && !newestRecord.findings.some(f => settledSince(events, packet.id, packet.subject.head, f.id)));
    const resolvable = known !== undefined && input.findings.every(f => known.has(f.id)) && unmet.every(f => known.has(f.id));
    // Under contract 4 a report settles a finding by stating it (with the evidence the core reads), so the id the standing record answers is not
    // resolved again; below major 4 only a resolve settles, exactly as before.
    const reportAnswers = contractMajor !== undefined && contractMajor >= 4;
    // #2315: under contract 4 a peer approval that replaces a same-head rejection answers the dropped blocker in its own report, never through a
    // resolve: a resolve states no evidence of its own, and a second, evidence-less `fixed` after the record clears what the record showed. The
    // record path below carries it (with the hub's evidence line), whatever the coverage.
    const answersInReport = settles && reportAnswers;
    if (!replace && !answersInReport && rejectionRetry && known !== undefined && resolvable && existing?.type === "record") {
      // A retry whose newest record is this approval still settles the rejection's dropped blockers first (#2015 AC3), then the dispositions.
      const carriedOpen = new Set([...input.findings.filter(f => f.disposition === "open").map(f => f.id), ...unmet.map(f => f.id)]);
      const settled = settles ? settleReplaced(cwd, input, packet.subject.head, packet.id, events, priorRecords, carriedOpen, target.resolve ?? resolveFinding, undefined, reportAnswers) : undefined;
      const rest = resolveKnown(cwd, input, packet.subject.head, packet.id, settles ? readLedger(cwd) : events, existing.record, new Set(unmet.map(f => f.id)), reportAnswers);
      const count = (settled?.kind === "resolved" ? settled.count : 0) + (rest.kind === "resolved" ? rest.count : 0);
      return count ? { kind: "resolved", count } : { kind: "unchanged" };
    }

    const accepted = input.findings.filter(f => f.disposition === "accepted");
    const described = describedFindings(events, packet.subject.head, input.pr);
    const unnamed = undescribed(input.findings, described);
    if (unnamed.length) throw new Error(`open findings without a description: ${unnamed.join(", ")}; file the verdict again with a rationale on each`);
    const findings = [...input.findings.map(f => toRecordFinding(input.task, f, input, target, described)), ...unmet];
    if (input.verdict === "changes_requested" && !findings.some(f => f.severity === "blocking" && f.disposition === "open")) {
      // A rejection that names no open blocking finding would pass `arev gate`; the verdict itself is the finding.
      findings.push({ id: REJECTED_ID, term: "compliance", severity: "blocking", disposition: "open", origin: "introduced", text: "The reviewer requested changes without a structured finding." });
    }
    // #2024: agent-review 0.22.0 refuses an approval that carries an open blocking finding, and `arev gate` fails on one. The ledger verdict is
    // approved only when no mapped finding (structured, unmet or the rejection fallback) is open and blocking; otherwise it is changes_requested.
    // The board keeps the verdict the reviewer gave.
    const recordVerdict = input.verdict === "approved" && findings.some(f => f.severity === "blocking" && f.disposition === "open") ? "changes_requested" : input.verdict;
    // #2315: contract 4 refuses an approval for a numbered PR, before the record is appended, while a blocking finding of the thread is still open
    // (a convergence must not wait for the reviewer to file it again). An id this approval drops is answered in its own report as `fixed` with the
    // hub's evidence line, so the record lands and `arev gate` passes. Below major 4 the pre-append guard does not exist and the dropped blockers
    // are settled by resolve after the record, as before.
    const carried: string[] = [];
    const recordMajor = contractMajor;
    if (input.pr !== undefined && recordVerdict === "approved" && recordMajor !== undefined && recordMajor >= 4) {
      for (const f of stillOpenBlockers(events, packet.subject.head, input.pr, new Set(findings.map(x => x.id)))) {
        findings.push(toRecordFinding(input.task, { ...f, disposition: "fixed" }, input, target, described));
        carried.push(f.id);
      }
    }
    const sameFamily = input.implementerFamily !== undefined && input.implementerFamily === input.family;
    const report = {
      v: 1, packet: { id: packet.id, subject: { head: packet.subject.head, ...(packet.subject.pr === undefined ? {} : { pr: packet.subject.pr }) } },
      reviewer: { id: input.reviewer, modelFamily: input.family, started: "self", sameFamilyFallback: sameFamily, ...(input.implementer ? { implementer: input.implementer } : {}) },
      coverage: coverageOf(packet, input.coverage), findings, verdict: recordVerdict, call: { ok: true },
    };
    // A retry is idempotent: a record at this packet that carries every finding takes the resolve branch above, so it never doubles.
    const settings = packetSettings(cwd, bundle);
    if (!events.some(e => e.type === "packet" && e.packet.id === packet.id)) appendPacketEvent(cwd, bundle, settings);
    const coverage = report.coverage;
    const newest = priorRecords.at(-1)?.record;
    // A retry of the same approval finds its own record newest, with the same coverage and the same answers: it writes none again and appends no
    // second resolution. Under contract 4 the standing approval already carries each id it answered, so the carry above re-states none of them and
    // the report's own findings alone would compare short; the answers of that record count as this verdict's own.
    const answers = new Map(findings.map(f => [f.id, f.disposition] as const));
    if (newest !== undefined && newest.verdict === "approved" && contractMajor !== undefined && contractMajor >= 4 && sameCoverage(newest.coverage, coverage))
      for (const f of newest.findings) if (!answers.has(f.id) && f.disposition !== "open") answers.set(f.id, f.disposition);
    const identical = settles && newest !== undefined && newest.verdict === "approved" && sameCoverage(newest.coverage, coverage)
      && JSON.stringify(newest.findings.map(f => [f.id, f.disposition]).sort()) === JSON.stringify([...answers].sort());
    // Every id the report states is answered by it: the open ones it still names, and the ones it answers `fixed` or `false_positive` itself.
    // Contract 4 reads the report before it appends it, so a resolution afterwards would restate (and, without evidence, clear) what it answered.
    const answered = new Set(findings.map(f => f.id));
    const reported = contractMajor !== undefined && contractMajor >= 4 ? answered : undefined;
    // A matching report can still have a newer, conflicting resolution. Recheck explicit dispositions on retry.
    if (identical && reportAnswers) {
      // A head-only approval may have committed before the last dropped blocker was resolved.
      // Replay only missing writes. The standing report owns every answer it already gave.
      const standing = new Set(newest.findings.map(f => f.id));
      const missing = settleReplaced(cwd, input, packet.subject.head, packet.id, events, priorRecords, standing,
        target.resolve ?? resolveFinding, standing, true);
      const explicit = resolveKnown(cwd, input, packet.subject.head, packet.id, events, newest, new Set(unmet.map(f => f.id)), true);
      if (missing.kind !== "resolved") return explicit;
      return { kind: "resolved", count: missing.count + (explicit.kind === "resolved" ? explicit.count : 0) };
    }
    if (identical) return settleReplaced(cwd, input, packet.subject.head, packet.id, events, priorRecords, answered, target.resolve ?? resolveFinding);
    const done = (target.record ?? recordReview)(cwd, report, { label: `hub task ${input.task}`, ...(input.implementer ? { implementer: input.implementer } : {}) });
    // Every peer approval that follows a rejection and writes a record settles the rejection's dropped blockers, same coverage or not.
    if (settles) settleReplaced(cwd, input, packet.subject.head, packet.id, readLedger(cwd), priorRecords, answered, target.resolve ?? resolveFinding, reported, reportAnswers);
    // `accepted` is a person's decision and a report cannot carry it: the finding is recorded open, then resolved.
    if (input.person) for (const f of accepted) resolveFinding(cwd, f.id, { as: "accepted", person: true, head: input.head, ...(input.pr === undefined ? {} : { pr: input.pr }), ...(f.rationale ? { rationale: f.rationale } : { rationale: `accepted by the person in hub task ${input.task}` }) });
    const rounds = input.pr === undefined ? undefined : hubRoundsFor(readLedger(cwd), input.pr, settings.stopAfter, done.id);
    return { kind: "recorded", id: done.id, ...(rounds ? { rounds } : {}) };
  } catch (error) {
    if (error instanceof Refusal) {
      const text = `the AREV ledger refused the record (${error.message}); next: ${error.next}`;
      // #2315: an approval a contract-4 core refuses is the verdict's own answer, so Tasks refuses it instead of letting the board say approved.
      if (input.verdict === "approved" && (contractMajor ?? 0) >= 4) throw new LedgerRefusal(text, error.next);
      throw new Error(text);
    }
    throw error;
  }
}

/**
 * #2015: after a same-head approval replaced the rejection's record, resolve as `fixed` each blocking finding of the earlier records that
 * the approval no longer carries open (generated unmet findings included in `carried`), once. Every pass starts from the earlier records,
 * not from the newest one, so a retry after a failed write finishes what is left and writes nothing twice.
 * `reported` is the set of ids the record that now stands answers itself (contract 4 only): resolving one of them again would state it a
 * second time without evidence and clear what the record showed.
 */
function settleReplaced(cwd: string, input: HubReviewRecord, head: string, packetId: string, events: ReturnType<typeof readLedger>,
  priorRecords: readonly { record: { findings: RecordFinding[]; verdict: string } }[], carried: ReadonlySet<string>, resolve: typeof resolveFinding,
  reported?: ReadonlySet<string>, reportAnswers = false): LedgerOutcome {
  let count = 0;
  const done = new Set<string>();
  // An id the approval lists with another disposition is settled with that disposition and its evidence, never as `fixed`. The evidence is the
  // reviewer's own statement of it (#2315 requirement 5): a resolution that states none clears what an earlier one showed.
  for (const f of input.findings) {
    if (f.disposition === "open" || f.disposition === "accepted") continue;
    done.add(f.id);
    if (reported?.has(f.id)) continue;
    if (settledSince(events, packetId, head, f.id, f.disposition, reportAnswers)) continue;
    resolve(cwd, f.id, { as: f.disposition, person: input.person, head, ...(input.pr === undefined ? {} : { pr: input.pr }),
      evidence: [`hub task ${input.task} review by ${input.reviewer}`],
      ...(f.rationale ? { rationale: f.rationale } : {}) });
    count++;
  }
  for (const { record } of priorRecords) {
    if (record.verdict !== "changes_requested") continue;
    for (const f of record.findings) {
      // Debt the change did not introduce is never the approval's to settle (see `stillOpenBlockers`).
      if (!blocksApproval(asReport(f)) || carried.has(f.id) || done.has(f.id)) continue;
      done.add(f.id);
      if (reported?.has(f.id)) continue;
      if (settledSince(events, packetId, head, f.id, undefined, reportAnswers)) continue;
      resolve(cwd, f.id, { as: "fixed", person: input.person, head, ...(input.pr === undefined ? {} : { pr: input.pr }),
        evidence: [`hub task ${input.task} review by ${input.reviewer}`],
        rationale: `settled by the approval of ${input.reviewer} in hub task ${input.task}` });
      count++;
    }
  }
  return count ? { kind: "resolved", count } : { kind: "unchanged" };
}

function resolveKnown(cwd: string, input: HubReviewRecord, head: string, packetId: string, events: ReturnType<typeof readLedger>, record: { findings: RecordFinding[] }, generated: ReadonlySet<string>, reportAnswers = false): LedgerOutcome {
  let count = 0;
  for (const f of input.findings) {
    if (f.disposition === "open") continue;
    // Accepting is the person's; a peer's `accepted` is not a ledger resolution.
    if (f.disposition === "accepted" && !input.person) continue;
    const already = settledSince(events, packetId, head, f.id, f.disposition, reportAnswers);
    if (already) continue;
    resolveFinding(cwd, f.id, {
      as: f.disposition, person: input.person, head, ...(input.pr === undefined ? {} : { pr: input.pr }),
      // #2315 requirement 5: a `fixed` reaches the core with the reviewer's evidence reference, as `false_positive` already does.
      ...(f.disposition === "fixed" || f.disposition === "false_positive" ? { evidence: [`hub task ${input.task} review by ${input.reviewer}`] } : {}),
      ...(f.rationale ? { rationale: f.rationale } : f.disposition === "accepted" ? { rationale: `accepted by the person in hub task ${input.task}` } : {}),
    });
    count++;
  }
  if (input.verdict === "approved") {
    // A person's approval can settle dropped blockers in the standing record. Replay their effective state
    // before deciding which still block. Explicit answers and unmet items retain the reviewer's disposition.
    const known = new Set(record.findings.filter(f => f.disposition === "open").map(f => f.id));
    const named = new Set([...input.findings.map(f => f.id), ...generated]);
    for (const f of stillOpenBlockers(events, head, input.pr, named)) {
      if (!known.has(f.id)) continue;
      resolveFinding(cwd, f.id, { as: "fixed", person: input.person, head, ...(input.pr === undefined ? {} : { pr: input.pr }),
        evidence: [`hub task ${input.task} review by ${input.reviewer}`],
        rationale: `settled by the approval of ${input.reviewer} in hub task ${input.task}` });
      count++;
    }
  }
  return count ? { kind: "resolved", count } : { kind: "unchanged" };
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : "unknown error").replace(/\s+/g, " ").slice(0, REASON_CHARS);
const REASON_CHARS = 200;
