// #2004 part 1: AREV owns the reviewer role. When a task enters `in_review` at a head, the hub starts one `arev run` for that head as a
// hub-owned job under the repository heavy-job slot, and applies the record that lands in the AREV ledger to the task the way a
// `hub_review` would. This module owns the job (eligibility, dedupe, slot, child process, notices); `Tasks.applyArevVerdict` owns the
// verdict. It never writes the ledger itself: only `arev run` does, through the AREV core.
import * as core from "@staix/agent-review/core";
import type { ArevCommandInput, ArevInstruction } from "./arev-command.ts";
import { liveReviewPr, matchedCapable, matchedDecision } from "./review-decision.ts";
import { PostEffectFailure, PreEffectToolRefusal } from "./tool-refusal.ts";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { retainFailedRun } from "./arev-retention.ts";
import { join } from "node:path";
import {
  CORE_CONTRACT, buildPacket, gateReport, packetSettings, readLedger, Refusal,
  blocksApproval, findingsForHead, type ReviewFinding, type ReviewFindingSet, type ReviewRecordV1,
} from "@staix/agent-review/core";
import { hubGitArgv, hubGitEnv, hubGitSync } from "./git.ts";
import { assertArevContract } from "./arev-range.ts";
import { childOutput } from "./child-output.ts";
import { stopOwnedProcess } from "./child-process.ts";
import { changedPathGroups, resolveReviewRange } from "./review-brief.ts";
import { activeReviewStop, roundsAction } from "./review-stop.ts";
import { sdlcGh, type SdlcGh } from "./sdlc.ts";
import { arevGateCause, carriedBlockingIds } from "./arev-carried.ts";
import { filedImplementer, foreignOrigin, heldNotice, hostLine, incompleteFiling, independentOf, prBaseOf, prCommit, readHosts, recordHold, reviewRepository, type FilingLookup } from "./arev-implementer.ts";
import { hubRoundsFor, type HubRounds } from "./review-ledger.ts";
import type { Board, HistoryEntry, Task } from "./board.ts";
export { prBaseOf };

/** The reviewer a task shows once AREV owns its review; the host and model the record names go in the verdict note. */
export const AREV_REVIEWER = "arev";

/** What the ledger says about one head, reduced to what the board needs. Ids and paths only; no finding text. */
export interface ArevVerdict {
  task: number;
  /** Task incarnation and execution-root binding for a reread before the host applies the verdict. */
  taskCreated?: number;
  root?: string;
  repository?: string;
  pr?: number;
  head: string;
  verdict: "approved" | "changes_requested" | "carried";
  /** The open blocking finding ids of the record (empty for an approval). */
  blockingIds: string[];
  coverage: { reviewed: string[]; skipped: { path: string; reason: string }[] };
  host: string;
  model: string;
  record: string;
  rounds?: HubRounds;
  /** Why the gate is not ok when no open blocking finding names it (a skipped unit, no implementer, self-review): bounded gate lines, ids and paths only. */
  gateOpen?: string[];
  /** The verdict the record itself carries (#2262), named in the note whenever it asks for changes or an important finding is open. */
  recordedVerdict?: "approved" | "changes_requested" | "unsupported";
  /** Whether `arev gate` passed for the head, kept apart from the recorded verdict (#2262). */
  gateOk?: boolean;
  /** Ids of the open important findings of the record, pre_existing ones included (#2262). Ids only, never finding text. */
  openImportant?: string[];
  /** Prior-head open blockers exactly reconstructed from the same ledger snapshot as the gate. */
  carriedIds?: string[];
  /** Host-only freshness check after asynchronous screening or approval checks. */
  currentRecord?: () => boolean;
}

/** The verdict note: who reviewed, the gate's open causes, and (#2262) the recorded verdict beside the gate result and every open important finding id. */
export function arevVerdictNote(input: ArevVerdict): string {
  const reviewer = `${input.host}${input.model === "unknown" ? "" : ` ${input.model}`}`;
  return `Reviewed by arev on ${reviewer} (record ${input.record.slice(0, 8)}).${input.gateOpen?.length ? ` The AREV gate is open: ${input.gateOpen.join("; ")}.` : ""}`
    + (input.recordedVerdict ? ` The record's verdict is ${input.recordedVerdict}; the gate ${input.gateOk === false ? "is open" : "passes"}.` : "")
    + (input.openImportant?.length ? ` Open important findings: ${input.openImportant.join(", ")}.` : "");
}

type ReviewFields = { recorded?: "approved" | "changes_requested"; findings?: string[] };
type Applying = Pick<ArevVerdict, "head" | "verdict"> & { fields: ReviewFields };
// Board.onChange runs synchronously inside the verdict write. Never expose a pending
// verdict during a screen, a lifecycle check or any subsequent asynchronous work.
const applying = new WeakMap<object, Map<number, Applying>>();
const FEED_ID = /^[A-Za-z0-9:._-]{1,120}$/;
export function commitArevReview(scope: object, input: ArevVerdict | undefined, withheld: (id: string) => boolean, write: () => Task): Task {
  if (!input) return write();
  if (input.currentRecord && !input.currentRecord()) throw new Error("the AREV record changed during review, retry on the next pass");
  const ids = new Set([...(input.openImportant ?? []), ...input.blockingIds]);
  const findings = [...ids].filter(id => FEED_ID.test(id) && !withheld(id));
  const fields: ReviewFields = {};
  if (input.recordedVerdict && input.recordedVerdict !== "unsupported") fields.recorded = input.recordedVerdict;
  if (findings.length) fields.findings = findings;
  const rows = applying.get(scope) ?? new Map<number, Applying>();
  rows.set(input.task, { head: input.head, verdict: input.verdict, fields });
  applying.set(scope, rows);
  try { return write(); }
  finally { rows.delete(input.task); }
}

export function arevSupervisionFields(scope: object, task: number, entry: HistoryEntry): ReviewFields {
  const active = applying.get(scope)?.get(task);
  if (!active || entry.by !== AREV_REVIEWER || entry.event !== active.verdict || entry.reviewedHead !== active.head) return {};
  return entry.withheld ? { recorded: active.fields.recorded } : active.fields;
}

interface ArevJob { cwd: string; argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
interface ArevJobResult { code: number | null; stderr: string }

// used-by: test/arev-review-2004.test.ts
export interface ArevReviewDeps {
  gh?: SdlcGh;
  /** The in_review tasks the retry pass looks at. */
  tasks: () => Task[];
  /** #2693: who filed a PR head. Absent, or for a task without a PR, the owner is the implementer. */
  filing?: FilingLookup;
  /** What `arev host --json` prints for the next run; injectable so a test starts no process. */
  hosts?: (root: string, pr: number, implementer: string) => Promise<string | undefined>;
  get: (id: number) => Task | undefined;
  /** The checkout the head lives in (the owner's execution root); also where the ledger is read, as for `reviewLedger`. */
  root: (task: Task) => string;
  /** The hub project's directory, quoted into the commands of local notices so the person can run them from anywhere. Never put it in published text. */
  projectRoot?: string;
  decisionAvailable?: (task: Task) => boolean;
  /** A [pii] task or an owner in a private turn starts no run and writes nothing. */
  isPrivate: (task: Task) => boolean;
  /** Screen the paths in the reviewed range, including both names of a move. */
  privatePath: (task: Task, path: string) => boolean;
  /** Apply the verdict to the task (`Tasks.applyArevVerdict`). Rejects with a refusal whose message is the reason the task stays in_review. */
  apply: (verdict: ArevVerdict) => Promise<unknown>;
  /** One console notice plus the conductor's, ids only. */
  notice: (task: Task, text: string, notifyOwner?: boolean) => void;
  log: (line: string) => void;
  /** The `arev` executable; absent means no run can start (a notice, never a peer fallback). */
  executable: () => string | undefined;
  /** Scratch parent for `--out`; outside the source worktree. */
  outRoot: () => string;
  /** Where this project keeps the output of a failed or voided run (#2299); absent keeps nothing. Must be per project: task ids repeat across projects. */
  failedRoot?: () => string;
  /** Run the job; injectable so a test needs no real reviewer host. */
  run?: (job: ArevJob) => Promise<ArevJobResult>;
  /** The repository heavy-job slot. */
  slot?: (root: string, signal: AbortSignal) => Promise<() => void>;
  timeoutMs?: number;
  /** The head `arev run` would review in `root` for this task: the PR head on GitHub when `pr` is given, else the checkout's HEAD. Undefined when it cannot be read. */
  headOf?: (root: string, pr: number | undefined, signal?: AbortSignal) => Promise<string | undefined> | string | undefined;
  /** The base commit the PR records, which is the one `arev run --expect-base` compares. Undefined when it cannot be read. */
  baseOf?: (root: string, pr: number, signal?: AbortSignal) => Promise<string | undefined>;
}

/** One bounded git call that never blocks the daemon's event loop. Undefined on any failure. */
// used-by: test/arev-review-2004.test.ts
export function gitOut(args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
  return childOutput(hubGitArgv(args), { cwd, env: hubGitEnv(process.env, { repositoryIsolation: true }) }, timeoutMs, signal);
}

async function defaultHeadOf(root: string, pr: number | undefined, signal?: AbortSignal): Promise<string | undefined> {
  if (pr !== undefined) {
    return prCommit(root, pr, "headRefOid", signal);
  }
  return ((await gitOut(["rev-parse", "HEAD"], root, 5000, signal)) ?? "").trim() || undefined;
}

const FULL = /^[a-f0-9]{40}$/;
const HEAVY_WAIT_MS = 30 * 60_000;
const REASON_CHARS = 200;
/** Counted reviewer runs a head gets without a request. */
const ATTEMPTS = 2;
const oneLine = (value: unknown): string => String(value instanceof Error ? value.message : value ?? "").replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, REASON_CHARS);

/** Replay structured findings, never the gate's prose. A PR carries open blockers across
 * heads. A review without a PR belongs only to its own head, even at a shared SHA. */
function effectiveFindings(events: ReturnType<typeof readLedger>, head: string, pr?: number): ReviewFinding[] {
  const sets: ReviewFindingSet[] = [], latest = new Map<string, ReviewFinding>();
  const matches = (subject: { pr?: number; head: string }) =>
    subject.pr === pr && (pr !== undefined || subject.head === head);
  for (const event of events) {
    if (event.type === "record") {
      const { subject } = event.record.packet;
      if (!matches(subject)) continue;
      const items = event.record.findings.map(({ id, term, severity, disposition, origin }): ReviewFinding => ({
        id, pass: term, severity: severity === "blocking" ? "important" : "nit", disposition,
        ...(origin === "pre_existing" ? { origin } : {}),
      }));
      for (const item of items) latest.set(item.id, item);
      sets.push({ head: subject.head, items });
    } else if (event.type === "resolve" && matches(event)) {
      const prior = latest.get(event.finding);
      if (prior) sets.push({ head: event.head, items: [{ ...prior, disposition: event.as }] });
    }
  }
  return findingsForHead(sets, head);
}

/** Read the same-root PR stop before starting a run on a head that has no AREV record yet. */
function localLatchedRounds(cwd: string, head: string, pr: number): HubRounds | undefined {
  try {
    const events = readLedger(cwd);
    const anchor = events.findLast(event => event.type === "record" && event.record.packet.subject.pr === pr);
    if (anchor?.type !== "record") return undefined;
    const subject = anchor.record.packet.subject, base = subject.mergeBase ?? subject.base;
    if (!base) return undefined;
    assertArevContract(CORE_CONTRACT);
    const settings = packetSettings(cwd, buildPacket(cwd, { kind: "range", base, head, pr }));
    const rounds = hubRoundsFor(events, pr, settings.stopAfter, anchor.id);
    return rounds.latched ? rounds : undefined;
  } catch { return undefined; }
}

/** A resolve can change the gate without changing the newest record id. Read across
 * the gate only while the ledger snapshot stays the same. */
function gatedRecord(cwd: string, head: string, pr?: number, owner?: string) {
  let events = readLedger(cwd), event: ReturnType<typeof newestRecord>, gate: ReturnType<typeof gateReport> | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    event = newestRecord(events, head, pr);
    if (event?.type !== "record") return undefined;
    if (pr === undefined && owner !== undefined && event.record.reviewer.implementer !== owner) return undefined;
    const result = gateReport(cwd, { head, pr: pr ?? "none" });
    const after = readLedger(cwd);
    if (result.record === event.id && events.length === after.length && JSON.stringify(events) === JSON.stringify(after)) { gate = result; break; }
    events = after;
  }
  if (!gate || event?.type !== "record") throw new Refusal("the AREV ledger changed while it was read", "retry the ledger check on the next pass");
  return { event, gate, events };
}

/** Approval is a fresh, read-only lookup. No packet building, reviewer launch or ledger write. `filers`: the record must be independent of each peer that filed the head (#2693). */
export function arevApproval(cwd: string, repo: string, head: string, pr: number, baseHead: string | undefined, filers: readonly string[] = []): boolean {
  try {
    // An absent target would let resolveReviewRange fall back to the default branch.
    if (!baseHead || reviewRepository(cwd) !== repo.toLowerCase()) return false;
    assertArevContract(CORE_CONTRACT);
    const read = gatedRecord(cwd, head, pr);
    if (!read?.gate.ok || read.event.record.verdict !== "approved") return false;
    if (!filers.every(peer => independentOf(cwd, read.event.record, peer))) return false;
    const range = resolveReviewRange(cwd, head, baseHead);
    const subject = read.event.record.packet.subject;
    return !("unavailable" in range) && range.mergeBase === (subject.mergeBase ?? subject.base);
  } catch { return false; }
}

/** A historical hold cannot prove the findings are still open at reminder time. */
export function carriedReviewCurrent(cwd: string, task: Task, carried: NonNullable<HistoryEntry["arevCarried"]>, filers: FilingLookup["filers"] = () => []): boolean {
  const { repo, pr } = task.sdlc ?? {};
  if (!repo || !pr || task.refs.commit !== carried.head || !carried.ids.length) return false;
  try {
    if (reviewRepository(cwd) !== repo.toLowerCase()) return false;
    assertArevContract(CORE_CONTRACT);
    const read = gatedRecord(cwd, carried.head, pr);
    if (!read || read.gate.ok || read.event.id !== carried.record || read.event.record.verdict !== "approved") return false;
    if (!filers(repo, pr, carried.head).every(peer => independentOf(cwd, read.event.record, peer))) return false;
    const open = effectiveFindings(read.events, carried.head, pr).filter(blocksApproval).map(f => f.id);
    const current = carriedBlockingIds(read.events, carried.head, pr, open, read.gate.open);
    return current.length === carried.ids.length && current.every((id, i) => id === carried.ids[i]);
  } catch { return false; }
}

/** `seq`: the place in the ledger. A record id hashes the content, so a second run with the same result has the same id. */
function readArevRecord(cwd: string, head: string, pr?: number, owner?: string): { id: string; seq: number; record: ReviewRecordV1; ok: boolean; open: string[]; important: string[]; carried: string[]; rounds?: HubRounds } | undefined {
  const read = gatedRecord(cwd, head, pr, owner);
  if (!read) return undefined;
  const { event, gate, events } = read;
  const findings = effectiveFindings(events, head, pr);
  const important = findings.filter(f => f.severity === "important" && f.disposition === "open").map(f => f.id);
  let rounds: HubRounds | undefined;
  if (pr !== undefined) {
    try {
      const subject = event.record.packet.subject, base = subject.mergeBase ?? subject.base;
      if (base) {
        assertArevContract(CORE_CONTRACT);
        const settings = packetSettings(cwd, buildPacket(cwd, { kind: "range", base, head, pr }));
        rounds = hubRoundsFor(events, pr, settings.stopAfter, event.id);
      }
    } catch { /* an unreadable round signal leaves escalate_after as it was */ }
  }
  const carried = gate.ok ? [] : carriedBlockingIds(events, head, pr, findings.filter(blocksApproval).map(f => f.id), gate.open);
  return { id: event.id, seq: events.lastIndexOf(event), record: event.record, ok: gate.ok, open: gate.open, important, carried, ...(rounds ? { rounds } : {}) };
}

function newestRecord(events: ReturnType<typeof readLedger>, head: string, pr?: number) {
  return events.findLast(e => e.type === "record" && e.record.packet.subject.head === head && (pr === undefined ? e.record.packet.subject.pr === undefined : e.record.packet.subject.pr === pr));
}

/** A passing gate and an approving record are both required before the ordinary lifecycle checks. */
function verdictOf(task: Task, head: string, root: string, read: NonNullable<ReturnType<typeof readArevRecord>>): ArevVerdict {
  const recorded = read.record.verdict === "approved" || read.record.verdict === "changes_requested" ? read.record.verdict : "unsupported";
  const agreed = recorded === "approved", important = read.important;
  const fallback = !read.ok ? "compliance:gate-open" : recorded === "unsupported" ? "record:verdict-unsupported" : "record:changes_requested";
  const carried = agreed && !read.ok && read.carried.length > 0 && !!task.sdlc?.repo
    && reviewRepository(root) === task.sdlc.repo.toLowerCase();
  const blockingIds = read.ok && agreed ? [] : important.length ? important : [fallback];
  const causes = read.open.length > 1 ? read.open.filter(line => !line.startsWith("blocking findings are open: ")) : read.open;
  const gateOpen = read.ok ? [] : [...new Set(causes.slice(0, 8).map(arevGateCause))];
  return {
    task: task.id, taskCreated: task.created, root, ...(task.sdlc?.repo === undefined ? {} : { repository: task.sdlc.repo }), ...(task.sdlc?.pr === undefined ? {} : { pr: task.sdlc.pr }), head,
    verdict: read.ok && agreed ? "approved" : carried ? "carried" : "changes_requested", blockingIds: carried ? read.carried : blockingIds, coverage: read.record.coverage,
    host: read.record.reviewer.id, model: read.record.reviewer.model ?? "unknown", record: read.id, ...(read.rounds ? { rounds: read.rounds } : {}),
    ...(gateOpen.length ? { gateOpen } : {}),
    recordedVerdict: recorded, gateOk: read.ok, ...(important.length ? { openImportant: important } : {}), ...(carried ? { carriedIds: read.carried } : {}),
  };
}

/** The repository heavy-job slot every hub heavy job shares (`ahub-heavy.lock` in the git common directory, also check.sh and the check runner). A lock whose holder is gone is never removed here: the job waits, then says which file to delete. */
// used-by: test/arev-review-2004.test.ts
export async function acquireHeavySlot(root: string, signal: AbortSignal, waitMs = HEAVY_WAIT_MS): Promise<() => void> {
  const common = hubGitSync(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8", timeout: 2000, maxBuffer: 4096 });
  const directory = common.status === 0 ? String(common.stdout ?? "").trim() : "";
  if (!directory) throw new Error("repository resource identity unavailable");
  const lock = join(directory, "ahub-heavy.lock"), owner = `${process.pid} arev-run since ${Date.now()} in ${root}`;
  const until = Date.now() + waitMs;
  for (;;) {
    if (signal.aborted) throw new Error("stopped");
    try {
      mkdirSync(lock);
      try { writeFileSync(join(lock, "owner"), owner); } catch (error) { rmSync(lock, { recursive: true, force: true }); throw error; }
      return () => { try { if (readFileSync(join(lock, "owner"), "utf8") === owner) rmSync(lock, { recursive: true, force: true }); } catch { /* already gone */ } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (Date.now() >= until) throw new Error(`the repository heavy-job slot is held; if its holder is gone, delete ${lock}`);
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, Math.max(1, Math.min(2000, until - Date.now())));
      signal.addEventListener("abort", done, { once: true });
    });
  }
}

// The host resolves `arev` to its real path, which for a suite install is the shared launcher; a multi-call launcher dispatches on the name it was run as (#2036).
const ARGV0 = "arev";

function runChild(job: ArevJob): Promise<ArevJobResult> {
  return new Promise(resolve => {
    // detached: the child leads its own process group. arev starts its reviewer host in a group of its own, so stopOwnedProcess walks the descendants too and gives arev a TERM first, so its cleanup (review worktree, out-files) can run.
    const child = spawn(job.argv[0]!, job.argv.slice(1), { argv0: ARGV0, cwd: job.cwd, env: job.env, stdio: ["ignore", "ignore", "pipe"], detached: true });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { if (stderr.length < 8192) stderr += chunk; });
    let interrupted = false;
    const killGroup = () => { interrupted = true; void stopOwnedProcess(child, { group: true, termMs: 5_000 }).catch(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }); };
    const timer = setTimeout(killGroup, job.timeoutMs);
    const onAbort = () => killGroup();
    if (job.signal?.aborted) onAbort(); else job.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", error => { clearTimeout(timer); job.signal?.removeEventListener("abort", onAbort); resolve({ code: null, stderr: oneLine(error) }); });
    child.on("close", code => { clearTimeout(timer); job.signal?.removeEventListener("abort", onAbort); resolve({ code: interrupted ? null : code, stderr }); });
  });
}

function privateReviewPaths(d: ArevReviewDeps, task: Task, groups: NonNullable<ReturnType<typeof changedPathGroups>>, prefix: string) {
  return groups.some(group => group.paths.some(path =>
    d.privatePath(task, path) || (prefix !== "" && path.startsWith(prefix) && d.privatePath(task, path.slice(prefix.length)))));
}

interface CommandLaunch {
  base: string;
  current(): void;
  pins(afterLaunch?: boolean): Promise<unknown>;
  started(): void;
}

export class ArevReviewer {
  private readonly inflight = new Map<string, Promise<void>>();
  /** How many cards of each head wait for the slot or hold it: a run is running for every card of its PR head, not only the one that started it (#2693). */
  private readonly running = new Map<string, number>();
  /** (task, head, reason) a notice was already sent for: one conductor notice per cause, not one per retry pass. */
  private readonly told = new Set<string>();
  private readonly failures = new Map<string, number>();
  /** (task, head) whose counted attempts may pass ATTEMPTS, by one for each requested retry (#2124). Cards of one filed PR head share both counts. */
  private readonly limits = new Map<string, number>();
  /** The place of the held record each requested retry was for (#2693): a newer record ends the request. */
  private readonly retries = new Map<string, number>();
  /** The last failure of each head whose attempts are spent: any card still in review can report the stop, not only the one whose run failed (#2693). */
  private readonly stops = new Map<string, string>();
  private readonly abort = new AbortController();
  private stopped = false;
  constructor(private readonly d: ArevReviewDeps) {}

  /** Start the review of this task's head, unless it is not eligible, has a record already applied, or a run is in flight. Never throws. */
  request(task: Task): void {
    if (this.stopped || task.state !== "in_review") return;
    const head = task.refs.commit;
    if (this.d.isPrivate(task)) return;
    if (!head || !FULL.test(head)) return void (this.filed(task) && this.tellPr(task, `${task.id}:incomplete-filing`, () => incompleteFiling(task)));
    const key = `${task.id}:${head}`;
    if (this.inflight.has(key)) return;
    void this.start(task.id, head);
  }

  private filed(task: Task): boolean { return !!this.d.filing && task.sdlc?.pr !== undefined; }
  /** Whose change a run reviews (#2693): the one peer that filed the PR head, or the owner where no filing decides it. */
  private author(task: Task, head: string): ReturnType<typeof filedImplementer> {
    return this.filed(task) ? filedImplementer(this.d.filing!, task, head) : { peer: task.owner ?? undefined };
  }
  private foreign(task: Task, root: string): string | undefined { return this.filed(task) ? foreignOrigin(task, root) : undefined; }
  private attempts(task: Task, head: string): string {
    return this.filed(task) ? `${task.sdlc?.repo?.toLowerCase()}#${task.sdlc!.pr}:${head}` : `${task.id}:${head}`;
  }

  private start(id: number, head: string, launch?: CommandLaunch) {
    const key = id + ":" + head;
    const job = this.execute(id, head, launch).catch(error => this.d.log(`task #${id}: AREV review failed unexpectedly (${oneLine(error)})`)).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  /** Commands derive the same checkout, range, ledger and eligibility as the filing pass.
   * The RPC has no reviewer executable, paths, raw report, PR override or post option. */
  async command(input: ArevCommandInput | ArevInstruction, board: Board, current: () => void, safe: (text: string) => boolean) {
    const { id, op } = input;
    const changed = () => new PreEffectToolRefusal(`AREV target unavailable, private or changed. Check ahub task show ${id} and fetch the filed head and base before retrying.`);
    current();
    const task = this.d.get(id), head = task?.refs.commit;
    if (!task?.owner || !head || !FULL.test(head) || !["in_review", "approved", "changes_requested", "in_progress"].includes(task.state)
      || task.state === "in_progress" && task.history.findLast(h => h.event === "done")?.requestHead !== head
      || "head" in input && input.head !== head) throw changed();
    const root = this.d.root(task), pr = task.sdlc?.pr, repo = task.sdlc?.repo ?? task.refs.repo, owner = task.owner;
    const filed = this.filed(task), { peer: implementer, unknown } = this.author(task, head);
    const check = (afterLaunch = false) => {
      if (!afterLaunch) current();
      const row = this.d.get(id);
      if (this.stopped || !row || row.created !== task.created || row.history.length !== task.history.length
        || row.owner !== owner || row.state !== task.state || row.refs.commit !== head || row.sdlc?.pr !== pr
        || (row.sdlc?.repo ?? row.refs.repo) !== repo || this.d.root(row) !== root || this.d.isPrivate(row)
        || this.author(row, head).peer !== implementer
        || row.signals.includes("pii") || row.signals.includes("pii_path") || pr !== undefined && !repo
        || repo && reviewRepository(root) !== repo.toLowerCase()) throw changed();
    };
    check();
    if ("revision" in input) {
      if (!matchedCapable()) throw new PreEffectToolRefusal("This AREV lacks conductor actions. Check ahub status and update both packages to a supported core (3.2 or later).");
      if (task.state === "approved" || input.pr !== (pr ?? "none") || !safe(input.rationale)
        || input.op === "resolve" && !safe(input.finding)) throw changed();
    }
    try {
      assertArevContract(CORE_CONTRACT);
      const pins = async (afterLaunch = false) => {
        check(afterLaunch);
        const live = pr === undefined
          ? { headRefOid: await (this.d.headOf ?? defaultHeadOf)(root, undefined, this.abort.signal), baseRefOid: undefined, state: "OPEN" }
          : await liveReviewPr(this.d.gh ?? sdlcGh, repo!, pr, changed());
        check(afterLaunch);
        if (live.state !== "OPEN" || live.headRefOid !== head) throw changed();
        const range = resolveReviewRange(root, head, live.baseRefOid);
        if ("unavailable" in range || "base" in input && range.baseHead !== input.base) throw changed();
        return range;
      };
      const range = await pins();
      const base = range.baseHead;
      const groups = changedPathGroups(root, head, base, range.mergeBase, "repository");
      if (!groups || privateReviewPaths(this.d, task, groups, range.prefix)) throw changed();
      const subject = { task: id, op, pr: pr ?? "none", head, base };
      if (!implementer && (op === "host" || op === "run" || op === "record")) throw new PreEffectToolRefusal(`AREV needs the implementer of this head. ${unknown?.reason ?? "The task has no owner."} Check ahub task show ${id} first.`);
      if (op === "host") {
        const installed = new Set(core.HOST_ORDER.filter(name => Bun.which(name)));
        const preview = core.chooseHost(pr ?? 0, implementer!, installed, core.HOST_ORDER);
        return { ...subject, rotation: preview.host ?? "unavailable" };
      }
      if (op === "packet") {
        const { packet } = buildPacket(root, { kind: "range", base, head, pr });
        return { ...subject, packet: packet.id, units: packet.units.length, excluded: packet.excluded.length };
      }
      const snapshot = (op === "gate" || op === "show") && matchedCapable() && readLedger(root).length ? core.conductorSnapshot(root) : undefined;
      const read = readArevRecord(root, head, pr, owner);
      const valid = (result: typeof read) => result && (filed || result.record.reviewer.implementer === owner)
        && result.record.packet.subject.base === base
        && (result.record.packet.subject.mergeBase ?? result.record.packet.subject.base) === range.mergeBase;
      if (read && !valid(read)) throw changed();
      const hold = filed && read && implementer ? recordHold(root, read.record, implementer) : undefined;
      if ("revision" in input) {
        if ((read?.id ?? null) !== input.record) throw changed();
        await pins();
        check();
        const status = matchedDecision(board, task, root, input, check);
        return { ...subject, status, record: input.record };
      }
      const held = !!activeReviewStop(task) || !!(pr && localLatchedRounds(root, head, pr)?.latched);
      if (op === "run") {
        if (held || task.state !== "in_review") throw changed();
        // A run of this PR head comes first: it may be the retry that replaces the record read here (#2693).
        const key = this.attempts(task, head), status = this.running.has(key) ? "running" : hold ? "held" : read ? "recorded"
          : this.inflight.has(id + ":" + head) ? "running" : this.failures.has(key) ? "attempted" : undefined;
        if (status) return { ...subject, status };
        // Hand off only after the live session and pins survive the slot wait. After launch
        // the regular daemon job owns the result, even if the requesting CLI disconnects.
        const started = await new Promise<boolean>(resolve => {
          this.start(id, head, { base, pins, current: check, started: () => resolve(true) }).then(() => resolve(false));
        });
        // #2703: a record that landed during the slot wait or a failed PR read is the answer, not the failure.
        const landed = started ? undefined : readArevRecord(root, head, pr, owner);
        if (landed && valid(landed)) { check(); return { ...subject, status: filed && recordHold(root, landed.record, implementer!) ? "held" : "recorded" }; }
        if (!started) throw new PreEffectToolRefusal(`AREV did not start. Check ahub task show ${id} and the hub notices before retrying.`);
        return { ...subject, status: "started" };
      }
      if (op === "record") {
        if (held || task.state !== "in_review" || !read || read.id !== input.record) throw changed();
        if (hold) throw new PreEffectToolRefusal(`This record gives no verdict. ${heldNotice(task, head, read, hold, implementer!, "")} Check ahub arev ${id} show first.`);
        await pins();
        const verdict = verdictOf(task, head, root, read);
        verdict.currentRecord = () => {
          check();
          const now = readArevRecord(root, head, pr, owner);
          return !!valid(now) && JSON.stringify(now) === JSON.stringify(read);
        };
        if (!verdict.currentRecord()) throw changed();
        await this.d.apply(verdict);
        const state = this.d.get(id)?.state;
        return { ...subject, status: verdict.verdict === "carried" ? "carried" : state, record: read.id };
      }
      if (snapshot ? core.conductorSnapshot(root).revision !== snapshot.revision : matchedCapable() && readLedger(root).length) throw changed();
      const summary = { ...subject, held, revision: snapshot?.revision, record: read?.id ?? null,
        verdict: read?.record.verdict, gate: read ? read.ok && !hold && implementer ? "passed" : "open" : "absent",
        causes: read && [...new Set([...(implementer ? [] : ["no filing names the one implementer of this head"]),
          ...(hold?.cause === "dependent" ? ["the reviewer is not independent of the implementer"] : []), ...read.open.slice(0, 8).map(arevGateCause)])], findings: read?.important.filter(item => FEED_ID.test(item) && safe(item)).slice(0, 20) };
      if (!safe(JSON.stringify(summary))) throw changed();
      return summary;
    } catch (error) {
      if (error instanceof PreEffectToolRefusal || error instanceof PostEffectFailure) throw error;
      throw new PreEffectToolRefusal("AREV could not confirm this operation. Inspect ahub status and the local AREV ledger before issuing a fresh command.");
    }
  }

  /**
   * #2124: one more run for a head AREV stopped on. Throws the reason it cannot start, before any write; the returned function starts the run once
   * the caller has recorded the request. A start that cannot run yet (no host, a held slot) keeps the one attempt for the next pass.
   */
  /** `root` is the hub project's directory when the caller is local, so the refusal's command works from any directory; a remote caller passes none. */
  retry(task: Task, root?: string): () => void {
    const head = task.refs.commit;
    if (this.stopped) throw new Error("the hub is stopping; request the AREV retry again once it is up");
    if (task.state !== "in_review" || !head || !FULL.test(head)) throw new Error(`task #${task.id} is ${task.state}${task.state === "in_review" ? " without a full head" : ""}: AREV starts by itself when hub_task_done files a full head, so there is no run to retry`);
    if (this.d.isPrivate(task)) throw new Error(`task #${task.id} is private, so AREV does not review it; a person gives the verdict through hub_review`);
    const stop = activeReviewStop(task);
    if (stop) throw new Error(`task #${task.id} is held by the AREV rounds stop at ${stop.head.slice(0, 12)} (record ${stop.record?.slice(0, 8) ?? "unavailable"}). ${roundsAction(task, true, root, this.d.decisionAvailable?.(task))}`);
    const key = `${task.id}:${head}`;
    if (this.inflight.has(key) || this.running.has(this.attempts(task, head))) throw new Error(`task #${task.id}: an AREV run is in flight for ${head}; wait for its result`);
    const filed = this.filed(task), { peer: implementer, unknown } = this.author(task, head);
    if (unknown) throw new Error(`task #${task.id}: ${unknown.reason}`);
    const foreign = this.foreign(task, this.d.root(task));
    if (foreign) throw new Error(`task #${task.id}: ${foreign}, then ask again`);
    const localStop = task.sdlc?.pr === undefined ? undefined : localLatchedRounds(this.d.root(task), head, task.sdlc.pr);
    if (localStop?.latched) throw new Error(`task #${task.id} has an AREV rounds stop latched in its execution root for PR #${task.sdlc!.pr} (record ${localStop.record?.slice(0, 8) ?? "unavailable"}). ${roundsAction(task, false, undefined, this.d.decisionAvailable?.(task))}`);
    let read: ReturnType<typeof readArevRecord>;
    try { read = readArevRecord(this.d.root(task), head, task.sdlc?.pr, task.owner ?? undefined); }
    catch (error) { throw new Error(`task #${task.id}: the AREV gate cannot answer for ${head} (${oneLine(error)}), so no retry starts; hub_review is the override`); }
    const hold = filed && read && recordHold(this.d.root(task), read.record, implementer!);
    if (read && !hold) throw new Error(`task #${task.id}: the AREV record ${read.id.slice(0, 8)} exists for ${head}; the hub applies it on its next pass, and hub_review is the override`);
    const counted = this.attempts(task, head), failed = this.failures.get(counted) ?? 0;
    // The request belongs to the PR head, so a second card cannot ask for the same run while it is owed or in flight.
    if (hold && this.retries.get(counted) === read!.seq && failed < (this.limits.get(counted) ?? ATTEMPTS)) throw new Error(`task #${task.id}: one more AREV run is already requested for PR #${task.sdlc!.pr} at ${head}; wait for its result`);
    if (!hold && failed < (this.limits.get(counted) ?? ATTEMPTS)) throw new Error(`task #${task.id}: AREV has not stopped for ${head}; the hub starts the run itself on its next pass, within five minutes`);
    return () => {
      this.limits.set(counted, failed + 1);
      if (hold) this.retries.set(counted, read!.seq);
      for (const told of this.told) if (told.startsWith(`${key}:`)) this.told.delete(told); // the requested run reports its own outcome
      this.request(task);
    };
  }

  /** The retry pass: every in_review task again. A head with a record is applied without a second run. */
  pass(): void { for (const task of this.d.tasks()) this.request(task); }

  async stop(): Promise<void> {
    this.stopped = true; this.abort.abort();
    await Promise.allSettled([...this.inflight.values()]);
  }

  pending(): number { return this.inflight.size; }

  private tell(task: Task, head: string, cause: string, text: string, notifyOwner = false): void {
    if (this.stopped || this.abort.signal.aborted) return; // a daemon stop is not a stuck review: no notice
    const key = `${task.id}:${head}:${cause}`;
    if (this.told.has(key)) return;
    this.told.add(key);
    try { this.d.notice(task, text, notifyOwner); } catch { /* a notice failure never stops the retry */ }
  }

  /** One notice per PR head and cause, whichever task sends it (#2693). */
  private async tellPr(task: Task, key: string, text: () => string | Promise<string>): Promise<void> {
    if (this.told.has(key)) return;
    this.told.add(key);
    const line = await text();
    try { if (!this.stopped && !this.abort.signal.aborted) this.d.notice(task, line, true); } catch { /* a notice failure never stops the review */ }
  }

  private tellHeld(task: Task, head: string, root: string, read: NonNullable<ReturnType<typeof readArevRecord>>, hold: NonNullable<ReturnType<typeof recordHold>>, implementer: string, keptNote = ""): Promise<void> {
    const pr = task.sdlc!.pr!, hosts = this.d.hosts ?? ((...at) => readHosts(this.d.executable(), ARGV0, ...at, this.abort.signal));
    const next = localLatchedRounds(root, head, pr)?.latched ? roundsAction(task, false, undefined, this.d.decisionAvailable?.(task)) : undefined;
    const key = `${this.attempts(task, head)}:held:${read.seq}`;
    // #2703: a sibling told this hold before the run that kept its output ended, so the run reports the place itself.
    if (keptNote && this.told.has(key)) this.tell(task, head, `kept:${keptNote}`, `Task #${task.id}: the AREV run for ${head} recorded a result but exited nonzero.${keptNote}`, true);
    return this.tellPr(task, key, async () =>
      heldNotice(task, head, read, hold, implementer, hostLine(await hosts(root, pr, implementer).catch(() => undefined), pr, implementer), next) + keptNote);
  }

  private tellStop(task: Task, head: string): void {
    const key = this.attempts(task, head), count = this.failures.get(key) ?? 0, last = this.stops.get(key), id = task.id;
    if (last === undefined || this.stopped || this.told.has(`${key}:exhausted:${count}`)) return;
    void this.tellPr(task, `${key}:exhausted:${count}`, () => `Task #${id} stays in_review: AREV stopped after ${count === ATTEMPTS ? "two" : count} failed attempts for ${head}. ${last} The person (ahub task assign ${id} arev --role reviewer) or the conductor (hub_task_assign with peer arev and role reviewer) can start one more run. To record an override, the person can call hub_review; a configured conductor must first assign a reviewer with hub_task_assign (role reviewer), and that reviewer then calls hub_review.`);
  }

  private current(id: number, head: string): Task | undefined {
    const task = this.d.get(id);
    return task && task.state === "in_review" && task.refs.commit === head && !this.d.isPrivate(task) ? task : undefined;
  }

  private async execute(id: number, head: string, launch?: CommandLaunch): Promise<void> {
    let task = this.current(id, head);
    if (!task) return;
    const pr = task.sdlc?.pr, root = this.d.root(task), repository = task.sdlc?.repo, created = task.created, owner = task.owner;
    const filed = this.filed(task), { peer: implementer, unknown } = this.author(task, head);
    const stillCurrent = () => {
      const row = this.current(id, head);
      return row && row.created === created && row.owner === owner && row.sdlc?.pr === pr
        && row.sdlc?.repo === repository && this.d.root(row) === root && this.author(row, head).peer === implementer ? row : undefined;
    };
    let kept: string | undefined, keptNote = "";
    const stop = activeReviewStop(task);
    if (stop) {
      this.tell(task, head, "rounds-held", `Task #${id} stays in_review: the AREV rounds stop is latched at ${stop.head.slice(0, 12)}. ${roundsAction(task, true, this.d.projectRoot, this.d.decisionAvailable?.(task))}`);
      return;
    }
    if (unknown) return await this.tellPr(unknown.card, unknown.key, () => unknown.reason);
    const foreign = this.foreign(task, root);
    if (foreign) return this.tell(task, head, "origin", `Task #${id} stays in_review: ${foreign}. The hub checks again on its next pass; hub_review is the override.`);
    let read: ReturnType<typeof readArevRecord>;
    try { read = readArevRecord(root, head, pr, task.owner ?? undefined); }
    catch (error) {
      if (!(error instanceof Refusal)) throw error;
      this.tell(task, head, "gate", `Task #${id} stays in_review: the AREV gate cannot answer for ${head} (${oneLine(error.message)}). The hub retries the ledger check on its next pass; hub_review is the override.`);
      return;
    }
    if (launch && read) return;
    const changed = () => { try { return readArevRecord(root, head, pr)?.seq !== before; } catch { return true; } }; // an unreadable ledger is told by the next read
    const holds = (now: typeof read) => filed && now ? recordHold(root, now.record, implementer!) : undefined;
    const key = this.attempts(task, head), before = read?.seq, held = holds(read);
    const failed = this.failures.get(key) ?? 0, limit = this.limits.get(key) ?? ATTEMPTS;
    if (read && held && (this.retries.get(key) !== before || failed >= limit)) {
      await this.tellHeld(task, head, root, read, held, implementer!);
      return this.retries.get(key) === before ? this.tellStop(task, head) : undefined;
    }
    if (!read || held) {
      const rounds = pr === undefined ? undefined : localLatchedRounds(root, head, pr);
      if (rounds?.latched) {
        this.tell(task, head, "rounds-held", `Task #${id} stays in_review: the AREV rounds stop is latched for PR #${pr}. ${roundsAction(task, false, undefined, this.d.decisionAvailable?.(task))}`);
        return;
      }
      try { assertArevContract(CORE_CONTRACT); }
      catch (error) { this.tell(task, head, "core-contract", (error as Error).message); return; }
      if (failed >= limit) return this.tellStop(task, head);
      const exe = this.d.executable();
      if (!exe) { this.tell(task, head, "no-arev", `Task #${id} stays in_review: the arev executable is not installed or not on the hub's PATH, so AREV cannot review ${head}. The hub retries on its next pass; the person may record a verdict with hub_review, or a configured conductor may first assign a reviewer with hub_task_assign (role reviewer), after which that reviewer can call hub_review.`); return; }
      if (!implementer) { this.tell(task, head, "no-owner", `Task #${id} stays in_review: it has no owner, and arev run needs the implementer id. Next step: set an owner, or have the person record a verdict with hub_review. A configured conductor may first assign a reviewer with hub_task_assign (role reviewer), after which that reviewer can call hub_review.`); return; }
      let out: string | undefined;
      let result: ArevJobResult;
      let release: (() => void) | undefined;
      this.running.set(key, (this.running.get(key) ?? 0) + 1);
      try {
        try { release = await (this.d.slot ?? acquireHeavySlot)(root, this.abort.signal); }
        catch (error) { this.tell(task, head, "slot", `Task #${id} stays in_review: AREV cannot start (${oneLine(error)}). The hub retries on its next pass.`); return; }
        if (!(task = stillCurrent())) return;
        // #2693: another card's run may have recorded or failed while this one waited. Two cards at one head pay for one run.
        // The PR reads await too, so the ledger is asked again before their failure is reported.
        // A requested run leaves the answer to its command.
        const superseded = () => filed && changed(), yields = () => launch ? undefined : this.execute(id, head);
        if (superseded()) return yields();
        const seen = await (this.d.headOf ?? defaultHeadOf)(root, pr, this.abort.signal);
        if (this.stopped || !(task = stillCurrent())) return; // the head check awaited: the state or head may have moved
        if (superseded()) return yields();
        if (seen !== head) { this.tell(task, head, "head", `Task #${id} stays in_review: arev run reviews ${pr === undefined ? "the checkout's HEAD" : `the head of PR #${pr}`}, which is ${seen ? seen.slice(0, 12) : pr === undefined ? "unreadable" : "unreadable (check that gh can read the PR)"}, not the filed head ${head.slice(0, 12)}, so no paid run starts. Next step: ${pr === undefined ? "check out the filed head and re-file hub_task_done" : `push the filed head to PR #${pr} (or re-file hub_task_done at the PR's current head)`}, or give the verdict through hub_review.`); return; }
        const base = pr === undefined ? undefined : await (this.d.baseOf ?? prBaseOf)(root, pr, this.abort.signal);
        if (this.stopped || !(task = stillCurrent())) return; // the base read awaited too
        if (superseded()) return yields();
        // The screened range and the pinned base are the same commit: the PR's own base, or the default branch without a PR.
        const range = pr !== undefined && base === undefined ? { unavailable: "the PR's base commit could not be read from GitHub" } : resolveReviewRange(root, head, base);
        if (pr !== undefined && "unavailable" in range) {
          this.tell(task, head, "base", `Task #${id} stays in_review: AREV cannot start for PR #${pr} at ${head} (${range.unavailable}). No attempt was used. Next step: check that gh can read PR #${pr} of the repository origin names, and run git fetch origin in the task's checkout; the hub tries again on its next pass, and hub_review is the override.`);
          return;
        }
        const groups = "unavailable" in range ? undefined : changedPathGroups(root, range.commit, range.baseHead, range.mergeBase, "repository");
        if ("unavailable" in range || !groups) {
          this.tell(task, head, "range-unavailable", `AREV cannot verify the changed paths at ${head}; check the local default branch and filed head, then retry or use hub_review.`);
          return;
        }
        const privatePaths = (reviewing: Task) => privateReviewPaths(this.d, reviewing, groups, range.prefix);
        let privateDiff: boolean;
        try {
          // AREV packs the whole repository even when the task runs from a subdirectory.
          privateDiff = privatePaths(task);
        }
        catch {
          this.tell(task, head, "private-path-policy", `AREV cannot screen the changed paths at ${head}; check the project privacy policy before retrying or use hub_review.`);
          return;
        }
        if (privateDiff) { this.d.log(`arev-private-diff ${head}`); return; }
        if (launch) {
          if (range.baseHead !== launch.base) return;
          await launch.pins();
          launch.current();
          if (readArevRecord(root, head, pr, owner ?? undefined)) return;
        }
        // The stop may have landed while git, GitHub or the path screen was awaited. Recheck at the last point before the paid child starts.
        if (!(task = stillCurrent()) || this.stopped) return;
        if ((this.failures.get(key) ?? 0) !== failed || this.foreign(task, root)) return;
        const boardHeld = !!activeReviewStop(task);
        if (boardHeld || pr !== undefined && localLatchedRounds(root, head, pr)?.latched) {
          this.tell(task, head, "rounds-held", `Task #${id} stays in_review: the AREV rounds stop is latched. ${roundsAction(task, boardHeld, this.d.projectRoot, this.d.decisionAvailable?.(task))}`);
          return;
        }
        out = mkdtempSync(join(this.d.outRoot(), `arev-${id}-`));
        // ponytail: without a PR the checkout can move between this check and the packet.
        // Pass expected base and head for local runs when STAIxBWLB/agent-review#222 ships.
        const pins = pr === undefined ? [] : ["--expect-base", range.baseHead, "--expect-head", head];
        const argv = [exe, "run", ...(pr === undefined ? [] : ["--pr", String(pr)]), "--implementer", implementer, "--out", join(out, "run"), ...pins, ...(before === undefined ? [] : ["--again"])];
        try {
          launch?.current();
          const running = (this.d.run ?? runChild)({ cwd: root, argv, env: process.env, timeoutMs: this.d.timeoutMs ?? 35 * 60_000, signal: this.abort.signal });
          launch?.started();
          result = await running;
        }
        catch (error) { result = { code: null, stderr: oneLine(error) }; }
        // A stopped child may leave partial output. Recheck the task and changed paths after a completed failure.
        if (result.code !== null && result.code !== 0 && this.d.failedRoot && !this.stopped && !this.abort.signal.aborted) {
          let warning: string | undefined;
          try {
            const row = this.current(id, head);
            if (row && row.created === created && row.owner === task.owner && row.sdlc?.pr === pr && this.d.root(row) === root && !privatePaths(row)) {
              kept = retainFailedRun(this.d.failedRoot(), id, created, out, undefined, undefined, text => { warning = text; });
            }
          } catch { /* unreadable task or policy: discard the scratch */ }
          if (kept) {
            keptNote = ` Inspect the failed run at ${join(kept, "run")}.`;
            if (warning) {
              keptNote += ` The hub ${warning}`;
              this.d.log(`task #${id}: ${warning}`);
            }
          }
        }
      } finally {
        release?.();
        const left = this.running.get(key)! - 1;
        if (left) this.running.set(key, left); else this.running.delete(key);
        if (out && !kept) try { rmSync(out, { recursive: true, force: true }); } catch { /* scratch only */ }
      }
      if (result.code !== 0) {
        if (kept && out) result = { ...result, stderr: result.stderr.replaceAll(out, () => kept!) };
        this.d.log(`task #${id}: arev run exited ${result.code ?? "without a code"} (${oneLine(result.stderr)})`);
      }
      let gateError: string | undefined;
      try { read = readArevRecord(root, head, pr, task.owner ?? undefined); }
      catch (error) { gateError = oneLine(error); read = undefined; }
      if (read?.seq === before) read = undefined; // the record this run was to replace is not its result
      if (this.stopped) return;
      // The host-selection refusal happens before AREV starts a reviewer.
      const unavailable = result.code !== 0 && /No selected reviewer executable is available/i.test(result.stderr);
      if (!read) {
        const reason = gateError ? `the gate could not read the result (${gateError})`
          : result.code === 0 ? "it wrote no record" : oneLine(result.stderr) || "no reason given";
        // #2109: this reaches a daemon of this release or later that a newer launcher has left behind. One from before this release runs its own old code: there the `daemonRestart` row of a newer `ahub status` names the restart.
        const launcher = /unknown suite launcher/i.test(result.stderr)
          ? " The hub daemon is probably an older release than the installed ahub and cannot start the suite launcher: a person runs ahub restart in the project directory (ahub status prints the exact command). A retry before that fails the same way." : "";
        const row = stillCurrent();
        // A paid run of a PR head counts for the head, also when the card that started it has left the review (#2693).
        if (!unavailable && (filed || row)) this.failures.set(key, failed + 1);
        const spent = !unavailable && failed + 1 >= limit;
        if (spent) this.stops.set(key, `Last failure: ${reason}.${launcher}${keptNote}`);
        if (!(task = row)) return;
        if (spent) this.tellStop(task, head);
        else {
          this.tell(task, head, kept ? `run:${kept}` : "run", `Task #${id} stays in_review: arev run for ${head} did not finish (${reason}).${launcher}${keptNote} The hub retries on its next pass; no peer review is started.`);
        }
        return;
      }
    }
    // #2703: a requested run that stops here leaves the record to the next pass, which no longer knows where this run's output is.
    const tellKept = (row = this.current(id, head)) => { if (kept && row && row.created === created && row.owner === owner && this.d.root(row) === root) this.tell(row, head, `kept:${kept}`, `Task #${id}: AREV recorded a verdict for ${head} but exited nonzero.${keptNote}`, true); };
    if (launch && !await launch.pins(true).then(() => read!.record.packet.subject.base === launch.base && read!.record.reviewer.implementer === implementer, error => { tellKept(); throw error; })) return tellKept();
    const latest = stillCurrent();
    if (!latest || this.stopped || launch && activeReviewStop(latest)) return tellKept();
    const dependent = holds(read);
    if (dependent) return await this.tellHeld(latest, head, root, read, dependent, implementer!, keptNote);
    const verdict = verdictOf(latest, head, root, read);
    if (launch || filed || verdict.verdict === "carried" || latest.history.some(h => h.arevCarried?.head === head)) {
      const original = read;
      verdict.currentRecord = () => {
        if (this.stopped || !stillCurrent() || (pr !== undefined && (!repository || reviewRepository(root) !== repository.toLowerCase()))) return false;
        try {
          const confirmed = readArevRecord(root, head, pr, owner ?? undefined);
          return !!confirmed && confirmed.id === original.id && confirmed.ok === original.ok
            && JSON.stringify(confirmed.open) === JSON.stringify(original.open)
            && JSON.stringify(confirmed.important) === JSON.stringify(original.important)
            && JSON.stringify(confirmed.carried) === JSON.stringify(original.carried);
        } catch { return false; }
      };
    }
    if (launch && !verdict.currentRecord?.()) return tellKept();
    task = latest;
    try {
      await this.d.apply(verdict);
      if (kept) this.tell(task, head, `kept:${kept}`, `Task #${id}: AREV recorded a verdict for ${head} but exited nonzero.${keptNote}`);
    }
    catch (error) {
      // An approval that needs a security pass cannot come from a record: the person or the task's current reviewer gives it through hub_review with security_pass.
      if (/security pass required/i.test(error instanceof Error ? error.message : String(error))) { this.tell(task, head, "security", `Task #${id} stays in_review: the AREV record ${read.id.slice(0, 8)} for ${head} cannot approve it because this PR touches security-sensitive paths (${oneLine(error)}).${keptNote} Next step: the person may call hub_review with security_pass {covered, not_covered}; a configured conductor first assigns a reviewer with hub_task_assign (role reviewer), then that reviewer calls hub_review with security_pass {covered, not_covered}.`, true); return; }
      this.tell(task, head, "apply", `Task #${id} stays in_review: the AREV record ${read.id.slice(0, 8)} for ${head} could not be applied (${oneLine(error)}).${keptNote} Check ahub sdlc status ${id} and clear the blockers. The hub retries on its next pass.`, !!kept);
    }
  }
}
