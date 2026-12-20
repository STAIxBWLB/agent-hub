// #2004 part 1: AREV owns the reviewer role. When a task enters `in_review` at a head, the hub starts one `arev run` for that head as a
// hub-owned job under the repository heavy-job slot, and applies the record that lands in the AREV ledger to the task the way a
// `hub_review` would. This module owns the job (eligibility, dedupe, slot, child process, notices); `Tasks.applyArevVerdict` owns the
// verdict. It never writes the ledger itself: only `arev run` does, through the AREV core.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import {
  CORE_CONTRACT, buildPacket, gateReport, packetSettings, readLedger, roundSignal, Refusal,
  type RecordFinding, type ReviewRecordV1,
} from "@staix/agent-review/core";
import { hubGitArgv, hubGitEnv, hubGitSync } from "./git.ts";
import { assertArevContract, cleanArevCommandInput, loadArevConductorCapability, type ArevCommandInput, type ArevConductorAction, type ArevConductorCapability, type ArevConductorConfirmation } from "./arev-range.ts";
import { stopOwnedProcess } from "./child-process.ts";
import { changedPathGroups, resolveReviewRange } from "./review-brief.ts";
import { sdlcGh, type SdlcGh } from "./sdlc.ts";
import { githubOriginRepository } from "./task-repository.ts";
import { applyHubConductorAction, packetHasPrivatePath, type HubRounds } from "./review-ledger.ts";
import type { Task } from "./board.ts";

/** The reviewer a task shows once AREV owns its review; the host and model the record names go in the verdict note. */
export const AREV_REVIEWER = "arev";

/** What the ledger says about one head, reduced to what the board needs. Ids and paths only; no finding text. */
export interface ArevVerdict {
  task: number;
  head: string;
  verdict: "approved" | "changes_requested";
  /** The open blocking finding ids of the record (empty for an approval). */
  blockingIds: string[];
  coverage: { reviewed: string[]; skipped: { path: string; reason: string }[] };
  host: string;
  model: string;
  record: string;
  rounds?: HubRounds;
  /** Why the gate is not ok when no open blocking finding names it (a skipped unit, no implementer, self-review): bounded gate lines, ids and paths only. */
  gateOpen?: string[];
}

interface ArevJob { cwd: string; argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
interface ArevJobResult { code: number | null; stderr: string }
interface ArevReadJobResult extends ArevJobResult { stdout: string }

// used-by: test/arev-review-2004.test.ts
export interface ArevReviewDeps {
  /** The in_review tasks the retry pass looks at. */
  tasks: () => Task[];
  get: (id: number) => Task | undefined;
  /** The checkout the head lives in (the owner's execution root); also where the ledger is read, as for `reviewLedger`. */
  root: (task: Task) => string;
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
  /** Run the job; injectable so a test needs no real reviewer host. */
  run?: (job: ArevJob) => Promise<ArevJobResult>;
  /** The repository heavy-job slot. */
  slot?: (root: string, signal: AbortSignal) => Promise<() => void>;
  timeoutMs?: number;
  /** The head `arev run` would review in `root` for this task: the PR head on GitHub when `pr` is given, else the checkout's HEAD. Undefined when it cannot be read. */
  headOf?: (root: string, pr: number | undefined, signal?: AbortSignal) => Promise<string | undefined> | string | undefined;
  /** The base commit the PR records, which is the one `arev run --expect-base` compares. Undefined when it cannot be read. */
  baseOf?: (root: string, pr: number, signal?: AbortSignal) => Promise<string | undefined>;
  /** Read-only `arev host --json`; injectable so fixtures never inspect a person's reviewer homes. */
  host?: (job: ArevJob) => Promise<ArevReadJobResult>;
  /** The published provider capability, feature-checked before any instructed action. */
  conductorCore?: () => Promise<ArevConductorCapability>;
  /** Synchronous host verification of the current unique conductor and exact instructed action. */
  confirmConductor?: (task: Task, input: ArevCommandInput, action: ArevConductorAction, digest: string) => ArevConductorConfirmation | undefined;
}

/** One bounded git call that never blocks the daemon's event loop (the ls-remote can take its whole timeout). Undefined on any failure. */
// used-by: test/arev-review-2004.test.ts
export function gitOut(args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
  return new Promise(done => {
    const argv = hubGitArgv(args);
    let text = "", settled = false;
    const finish = (value: string | undefined) => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", stop); done(value); } };
    // detached: the child leads its own group, so a stop (the bound or the daemon's shutdown) reaps git's helpers too, inside the shutdown deadline.
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: hubGitEnv(process.env, { repositoryIsolation: true }), stdio: ["ignore", "pipe", "ignore"], detached: true });
    const stop = () => { void stopOwnedProcess(child, { group: true, termMs: 200, killMs: 500 }).catch(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }).finally(() => finish(undefined)); };
    const timer = setTimeout(stop, timeoutMs);
    if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", chunk => { if (text.length < 4096) text += String(chunk); });
    child.on("error", () => finish(undefined));
    child.on("close", code => finish(code === 0 ? text : undefined));
  });
}

async function defaultHeadOf(root: string, pr: number | undefined, signal?: AbortSignal): Promise<string | undefined> {
  if (pr !== undefined) {
    // git, not gh: the hub keeps one trusted gh call site. The remote's pull ref is the PR head GitHub shows.
    const sha = ((await gitOut(["ls-remote", "origin", `refs/pull/${pr}/head`], root, 20_000, signal)) ?? "").trim().split(/\s+/)[0] ?? "";
    return sha && FULL.test(sha) ? sha : undefined;
  }
  return ((await gitOut(["rev-parse", "HEAD"], root, 5000, signal)) ?? "").trim() || undefined;
}

/**
 * #2134: AREV compares its base pin with the PR's `baseRefOid`, which stays behind the default branch's tip until the PR is updated. Only GitHub
 * knows that commit, so it is read through the hub's one gh call site, from the repository `origin` names, as AREV does.
 */
// used-by: test/arev-review-2004.test.ts
export async function prBaseOf(root: string, pr: number, signal?: AbortSignal, gh: SdlcGh = sdlcGh): Promise<string | undefined> {
  const repository = githubOriginRepository(root);
  if (!repository || signal?.aborted) return undefined;
  let stop: (() => void) | undefined;
  // A daemon stop does not wait for gh; the call ends by itself at its own 10 s bound.
  const stopped = new Promise<undefined>(done => { stop = () => done(undefined); signal?.addEventListener("abort", stop, { once: true }); });
  try {
    const read = await Promise.race([gh(["pr", "view", String(pr), "--repo", repository, "--json", "baseRefOid"], 10_000, undefined, 1024), stopped]);
    const base: unknown = read?.code === 0 ? (JSON.parse(read.stdout) as { baseRefOid?: unknown } | null)?.baseRefOid : undefined;
    return typeof base === "string" && FULL.test(base) ? base : undefined;
  } catch { return undefined; }
  finally { if (stop) signal?.removeEventListener("abort", stop); }
}

const FULL = /^[a-f0-9]{40}$/;
const HEAVY_WAIT_MS = 30 * 60_000;
const REASON_CHARS = 200;
/** Counted reviewer runs a head gets without a request. */
const ATTEMPTS = 2;
const oneLine = (value: unknown): string => String(value instanceof Error ? value.message : value ?? "").replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, REASON_CHARS);

/** The newest record of the AREV ledger at `head` (and `pr` when given), with the gate's answer for it. Throws the reason the gate cannot answer. */
function readArevRecord(cwd: string, head: string, pr?: number, owner?: string): { id: string; record: ReviewRecordV1; ok: boolean; open: string[]; rounds?: HubRounds } | undefined {
  const events = readLedger(cwd);
  const event = events.findLast(e => e.type === "record" && e.record.packet.subject.head === head && (pr === undefined ? e.record.packet.subject.pr === undefined : e.record.packet.subject.pr === pr));
  if (event?.type !== "record") return undefined;
  // A task without a PR has only the head to bind a record to it, and `arev gate` judges the newest record at the head whoever wrote it: so the
  // newest record must be this owner's, else the gate answers for another implementer's review and the task has no record of its own yet.
  if (pr === undefined && owner !== undefined && event.record.reviewer.implementer !== owner) return undefined;
  const gate = gateReport(cwd, { head, pr: pr ?? "none" });
  let rounds: HubRounds | undefined;
  if (pr !== undefined) {
    try {
      const subject = event.record.packet.subject, base = subject.mergeBase ?? subject.base;
      if (base) {
        assertArevContract(CORE_CONTRACT);
        const settings = packetSettings(cwd, buildPacket(cwd, { kind: "range", base, head, pr }));
        const signal = roundSignal(events, pr, settings.stopAfter);
        rounds = { round: signal.round, changesRequested: signal.changesRequested, stop: signal.stop, blockingIds: signal.blockingIds, paths: signal.paths };
      }
    } catch { /* an unreadable round signal leaves escalate_after as it was */ }
  }
  return { id: event.id, record: event.record, ok: gate.ok, open: gate.open, ...(rounds ? { rounds } : {}) };
}

/** A gate line as fixed text: ids and paths only, never the reviewer's free-form text (a manually recorded `call.error` rides on the gate's lines). */
function gateCause(line: string): string {
  const skipped = /^coverage:(.+?) was skipped/.exec(line);
  if (skipped) return `coverage:${oneLine(skipped[1]).slice(0, 120)} was skipped`;
  if (/reviewer call failed/i.test(line)) return "the recorded review call failed";
  if (/reviewed no path/i.test(line)) return "the record reviewed no path";
  if (/names no implementer/i.test(line)) return "the record names no implementer";
  if (/is the implementer|implementer's family|same-family fallback/i.test(line)) return "the reviewer is not independent of the implementer";
  if (/merge base/i.test(line) && /record made against/i.test(line)) return "the record was made against another merge base";
  if (/record subject is/i.test(line)) return "the record subject is not a range or PR review";
  if (/unsupported claim/i.test(line)) return "an unsupported claim is open";
  if (/no record for head/i.test(line)) return "no record exists for the head";
  if (/REVIEW\.md/.test(line)) return "REVIEW.md cannot be read at the merge base";
  return "the AREV gate is open for another reason";
}

function verdictOf(task: Task, head: string, read: NonNullable<ReturnType<typeof readArevRecord>>): ArevVerdict {
  const blocking = read.record.findings.filter((f: RecordFinding) => f.severity === "blocking" && f.disposition === "open").map(f => f.id);
  // A gate that is not ok without an open blocking finding (a skipped unit, a missing coverage) still holds the head: the verdict names the gate.
  const blockingIds = read.ok ? [] : blocking.length ? blocking : ["compliance:gate-open"];
  const gateOpen = !read.ok && !blocking.length ? [...new Set(read.open.slice(0, 8).map(gateCause))] : [];
  return {
    task: task.id, head, verdict: read.ok ? "approved" : "changes_requested", blockingIds, coverage: read.record.coverage,
    host: read.record.reviewer.id, model: read.record.reviewer.model ?? "unknown", record: read.id, ...(read.rounds ? { rounds: read.rounds } : {}),
    ...(gateOpen.length ? { gateOpen } : {}),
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
    const killGroup = () => { void stopOwnedProcess(child, { group: true, termMs: 5_000 }).catch(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }); };
    const timer = setTimeout(killGroup, job.timeoutMs);
    const onAbort = () => killGroup();
    if (job.signal?.aborted) onAbort(); else job.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", error => { clearTimeout(timer); job.signal?.removeEventListener("abort", onAbort); resolve({ code: null, stderr: oneLine(error) }); });
    child.on("close", code => { clearTimeout(timer); job.signal?.removeEventListener("abort", onAbort); resolve({ code, stderr }); });
  });
}

function runReadChild(job: ArevJob): Promise<ArevReadJobResult> {
  return new Promise(resolve => {
    const child = spawn(job.argv[0]!, job.argv.slice(1), { argv0: ARGV0, cwd: job.cwd, env: job.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let stdout = "", stderr = "", settled = false, overflow = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); job.signal?.removeEventListener("abort", stop);
      resolve({ code, stdout, stderr: overflow ? "arev host output exceeded 64 KiB" : stderr });
    };
    const stop = () => { void stopOwnedProcess(child, { group: true, termMs: 200, killMs: 500 }).catch(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }); };
    const timer = setTimeout(stop, job.timeoutMs);
    if (job.signal?.aborted) stop(); else job.signal?.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (stdout.length + chunk.length > 65_536) { overflow = true; stop(); return; }
      stdout += chunk;
    });
    child.stderr.on("data", chunk => { if (stderr.length < 8192) stderr += String(chunk); });
    child.on("error", error => { stderr = oneLine(error); finish(null); });
    child.on("close", code => finish(code));
  });
}

export class ArevReviewer {
  private readonly inflight = new Map<string, Promise<void>>();
  /** (task, head, reason) a notice was already sent for: one conductor notice per cause, not one per retry pass. */
  private readonly told = new Set<string>();
  private readonly failures = new Map<string, number>();
  /** (task, head) whose counted attempts may pass ATTEMPTS, by one for each requested retry (#2124). */
  private readonly limits = new Map<string, number>();
  private readonly abort = new AbortController();
  private stopped = false;
  constructor(private readonly d: ArevReviewDeps) {}

  /** Start the review of this task's head, unless it is not eligible, has a record already applied, or a run is in flight. Never throws. */
  request(task: Task): void {
    if (this.stopped || task.state !== "in_review") return;
    const head = task.refs.commit;
    if (!head || !FULL.test(head)) return;
    if (this.d.isPrivate(task)) return;
    const key = `${task.id}:${head}`;
    if (this.inflight.has(key)) return;
    const job = this.execute(task.id, head).catch(error => this.d.log(`task #${task.id}: AREV review failed unexpectedly (${oneLine(error)})`)).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
  }

  /**
   * #2124: one more run for a head AREV stopped on. Throws the reason it cannot start, before any write; the returned function starts the run once
   * the caller has recorded the request. A start that cannot run yet (no host, a held slot) keeps the one attempt for the next pass.
   */
  retry(task: Task): () => void {
    const head = task.refs.commit;
    if (this.stopped) throw new Error("the hub is stopping; request the AREV retry again once it is up");
    if (task.state !== "in_review" || !head || !FULL.test(head)) throw new Error(`task #${task.id} is ${task.state}${task.state === "in_review" ? " without a full head" : ""}: AREV starts by itself when hub_task_done files a full head, so there is no run to retry`);
    if (this.d.isPrivate(task)) throw new Error(`task #${task.id} is private, so AREV does not review it; a person gives the verdict through hub_review`);
    const key = `${task.id}:${head}`;
    if (this.inflight.has(key)) throw new Error(`task #${task.id}: an AREV run is in flight for ${head}; wait for its result`);
    let read: ReturnType<typeof readArevRecord>;
    try { read = readArevRecord(this.d.root(task), head, task.sdlc?.pr, task.owner ?? undefined); }
    catch (error) { throw new Error(`task #${task.id}: the AREV gate cannot answer for ${head} (${oneLine(error)}), so no retry starts; hub_review is the override`); }
    if (read) throw new Error(`task #${task.id}: the AREV record ${read.id.slice(0, 8)} exists for ${head}; the hub applies it on its next pass, and hub_review is the override`);
    const failed = this.failures.get(key) ?? 0;
    if (failed < (this.limits.get(key) ?? ATTEMPTS)) throw new Error(`task #${task.id}: AREV has not stopped for ${head}; the hub starts the run itself on its next pass, within five minutes`);
    return () => {
      this.limits.set(key, failed + 1);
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

  async command(raw: unknown): Promise<Record<string, unknown>> {
    const input = cleanArevCommandInput(raw);
    if (!input) throw new Error("invalid task-bound AREV command; inspect ahub help arev and retry");
    const task = this.d.get(input.id);
    if (!task || this.d.isPrivate(task)) throw new Error(`task #${input.id} is unavailable or private`);
    const head = task.refs.commit;
    if (!head || !FULL.test(head)) throw new Error(`task #${input.id} has no full filed head; file hub_task_done before using AREV commands`);
    const root = this.d.root(task), pr = task.sdlc?.pr;
    const current = () => {
      try {
        const latest = this.d.get(input.id);
        return !!latest && latest.refs.commit === head && latest.sdlc?.pr === pr && this.d.root(latest) === root && !this.d.isPrivate(latest);
      } catch { return false; }
    };
    const stale = () => { if (!current()) throw new Error(`task #${input.id}, its head or its execution root changed; refresh the command before retrying`); };
    const result: Record<string, unknown> = { task: task.id, op: input.op, head, pr: pr ?? "none" };
    const publicGate = () => {
      const gate = gateReport(root, { head, pr: pr ?? "none" });
      return { ...gate, open: gate.open.slice(0, 8).map(gateCause) };
    };
    const read = () => readArevRecord(root, head, pr, task.owner ?? undefined);
    const projection = (found: NonNullable<ReturnType<typeof read>>): Record<string, unknown> => ({
      record: found.id,
      host: found.record.reviewer.id,
      model: found.record.reviewer.model ?? "unknown",
      coverage: {
        reviewed: found.record.coverage.reviewed.filter(path => !this.d.privatePath(task, path)),
        skipped: found.record.coverage.skipped.filter(item => !this.d.privatePath(task, item.path)).map(item => ({ path: item.path })),
      },
      findings: found.record.findings.map(finding => ({
        id: finding.id, term: finding.term, severity: finding.severity, disposition: finding.disposition,
        ...(finding.path && !this.d.privatePath(task, finding.path) ? { path: finding.path } : {}),
      })),
    });
    if (input.op === "run") {
      if (task.state !== "in_review") throw new Error(`task #${task.id} is ${task.state}; AREV run needs an in_review task`);
      const running = this.inflight.has(`${task.id}:${head}`);
      if (!running) this.request(task);
      return { ...result, status: running ? "already_running" : "requested" };
    }
    if (input.op === "record") {
      if (task.state !== "in_review") throw new Error(`task #${task.id} is ${task.state}; applying an AREV record needs an in_review task`);
      const found = read();
      if (!found) throw new Error(`no AREV record exists for task #${task.id} at ${head}; run the reviewer first`);
      await this.d.apply(verdictOf(task, head, found));
      return { ...result, status: "applied", ...projection(found), gate: publicGate(), taskState: this.d.get(task.id)?.state ?? "unknown" };
    }
    if (input.op === "show" || input.op === "gate") {
      const found = read();
      return { ...result, status: found ? "recorded" : "no_record", ...(found ? projection(found) : {}), gate: publicGate() };
    }
    if (input.op === "host") {
      if (pr === undefined) throw new Error("AREV host selection needs a task linked to a PR; no-PR reviews use the normal run flow");
      if (!task.owner) throw new Error(`task #${task.id} has no implementer; assign an owner before selecting a review host`);
      const executable = this.d.executable();
      if (!executable) throw new Error("the arev executable is unavailable; install matching AREV and agent-hub releases");
      const host = await (this.d.host ?? runReadChild)({ cwd: root, argv: [executable, "host", "--pr", String(pr), "--implementer", task.owner, "--json"], env: process.env, timeoutMs: 10_000, signal: this.abort.signal });
      stale();
      if (host.code !== 0) throw new Error(`arev host could not select a reviewer (${oneLine(host.stderr) || "no reason given"})`);
      let choice: any;
      try { choice = JSON.parse(host.stdout); } catch { throw new Error("arev host returned an unreadable result; inspect the installed AREV release"); }
      return {
        ...result, status: "host_selected", host: typeof choice?.host === "string" ? choice.host : undefined,
        model: typeof choice?.model === "string" ? choice.model : "unknown", reason: oneLine(choice?.reason),
        considered: Array.isArray(choice?.considered) ? choice.considered.map((item: any) => ({ host: oneLine(item?.host), skipped: oneLine(item?.skipped) })) : [],
      };
    }
    if (input.op === "packet") {
      const base = pr === undefined ? undefined : await (this.d.baseOf ?? prBaseOf)(root, pr, this.abort.signal);
      stale();
      if (pr !== undefined && base === undefined) throw new Error(`the base of PR #${pr} could not be read; fetch the PR base and retry`);
      const range = resolveReviewRange(root, head, base);
      if ("unavailable" in range) throw new Error(range.unavailable);
      const bundle = buildPacket(root, { kind: "range", base: range.baseHead, head, ...(pr === undefined ? {} : { pr }) });
      if (packetHasPrivatePath(bundle.packet, path => this.d.privatePath(task, path))) throw new Error("the packet touches withheld paths; no packet is returned");
      stale();
      return {
        ...result, status: "packet_built", packet: { id: bundle.packet.id, subject: bundle.packet.subject },
        paths: bundle.packet.units.map(unit => unit.path), excluded: bundle.packet.excluded.map(unit => ({ path: unit.path })),
      };
    }
    if (input.op !== "decide" && input.op !== "resolve") throw new Error("unsupported task-bound AREV operation");
    return this.conductorCommand(task, input, result, current);
  }

  private async conductorCommand(task: Task, input: Extract<ArevCommandInput, { op: "decide" | "resolve" }>,
    result: Record<string, unknown>, current: () => boolean): Promise<Record<string, unknown>> {
    if (!this.d.confirmConductor) throw new Error("instructed conductor confirmation is unavailable; use the exact command in the configured conductor session");
    const capability = await (this.d.conductorCore ?? loadArevConductorCapability)();
    if (!capability.ok) throw new Error(capability.reason);
    if (!current()) throw new Error("the task changed while the AREV provider was loading; refresh the exact action");
    const root = this.d.root(task), head = task.refs.commit!, pr = task.sdlc?.pr;
    const found = readArevRecord(root, head, pr, task.owner ?? undefined);
    if (input.op === "resolve" && (!found || found.id !== input.record)) throw new Error("the selected AREV record is not current for this task and head; refresh show before resolving");
    if (input.op === "decide" && pr === undefined) throw new Error("an AREV round decision needs a task linked to a numbered PR");
    if (input.record !== undefined && input.record !== found?.id) throw new Error("the supplied record conflicts with the current task record; refresh show before retrying");
    if (input.op === "decide" && input.base !== undefined && found) throw new Error("a stopped-review base cannot be used when this head already has a record");
    let action: ArevConductorAction;
    const snapshot = capability.core.conductorSnapshot(root);
    if (input.op === "resolve") {
      action = {
        kind: "resolve", project: snapshot.project, revision: snapshot.revision, head, pr: pr ?? "none", record: input.record,
        finding: input.finding, as: input.as,
        ...(input.rationale ? { rationale: input.rationale } : {}), ...(input.evidence ? { evidence: input.evidence } : {}), ...(input.issue ? { issue: input.issue } : {}),
      };
    } else if (found) {
      action = { kind: "decide", project: snapshot.project, revision: snapshot.revision, head, pr: pr!, record: found.id, as: input.as, rationale: input.rationale };
    } else {
      const base = await (this.d.baseOf ?? prBaseOf)(root, pr!, this.abort.signal);
      if (!current()) throw new Error("the task changed while the PR base was read; refresh the exact action");
      if (!base) throw new Error(`the base of PR #${pr} could not be read; fetch it before deciding the stopped review`);
      if (input.base !== undefined && input.base !== base) throw new Error("the supplied base conflicts with the PR base; refresh the exact action");
      action = { kind: "decide", project: snapshot.project, revision: snapshot.revision, head, pr: pr!, record: null, base, as: input.as, rationale: input.rationale };
    }
    const expected = JSON.stringify(action);
    const applied = applyHubConductorAction(capability.core, {
      cwd: root, action, current,
      confirm: (exact, digest) => JSON.stringify(exact) === expected ? this.d.confirmConductor!(task, input, exact, digest) : undefined,
    });
    const latest = this.d.get(task.id);
    if (latest?.state === "in_review") this.request(latest);
    const event = applied.event && typeof applied.event === "object" ? applied.event as Record<string, unknown> : {};
    return {
      ...result, status: applied.status, record: action.record, revision: applied.revision,
      gate: { ...applied.gate, open: applied.gate.open.slice(0, 8).map(gateCause) },
      event: { type: event.type, as: event.as, finding: event.finding, actor: event.actor, head: event.head, pr: event.pr },
      taskState: latest?.state ?? "unknown",
    };
  }

  private tell(task: Task, head: string, cause: string, text: string, notifyOwner = false): void {
    if (this.stopped || this.abort.signal.aborted) return; // a daemon stop is not a stuck review: no notice
    const key = `${task.id}:${head}:${cause}`;
    if (this.told.has(key)) return;
    this.told.add(key);
    try { this.d.notice(task, text, notifyOwner); } catch { /* a notice failure never stops the retry */ }
  }

  private current(id: number, head: string): Task | undefined {
    const task = this.d.get(id);
    return task && task.state === "in_review" && task.refs.commit === head && !this.d.isPrivate(task) ? task : undefined;
  }

  private async execute(id: number, head: string): Promise<void> {
    let task = this.current(id, head);
    if (!task) return;
    const pr = task.sdlc?.pr, root = this.d.root(task);
    let read: ReturnType<typeof readArevRecord>;
    try { read = readArevRecord(root, head, pr, task.owner ?? undefined); }
    catch (error) {
      if (!(error instanceof Refusal)) throw error;
      this.tell(task, head, "gate", `Task #${id} stays in_review: the AREV gate cannot answer for ${head} (${oneLine(error.message)}). The hub retries the ledger check on its next pass; hub_review is the override.`);
      return;
    }
    if (!read) {
      try { assertArevContract(CORE_CONTRACT); }
      catch (error) {
        this.tell(task, head, "core-contract", (error as Error).message);
        return;
      }
      const key = `${id}:${head}`;
      const failed = this.failures.get(key) ?? 0;
      const limit = this.limits.get(key) ?? ATTEMPTS;
      if (failed >= limit) return;
      const exe = this.d.executable();
      if (!exe) { this.tell(task, head, "no-arev", `Task #${id} stays in_review: the arev executable is not installed or not on the hub's PATH, so AREV cannot review ${head}. The hub retries on its next pass; the person may record a verdict with hub_review, or a configured conductor may first assign a reviewer with hub_task_assign (role reviewer), after which that reviewer can call hub_review.`); return; }
      if (!task.owner) { this.tell(task, head, "no-owner", `Task #${id} stays in_review: it has no owner, and arev run needs the implementer id. Next step: set an owner, or have the person record a verdict with hub_review. A configured conductor may first assign a reviewer with hub_task_assign (role reviewer), after which that reviewer can call hub_review.`); return; }
      let out: string | undefined;
      let result: ArevJobResult;
      let release: (() => void) | undefined;
      try {
        try { release = await (this.d.slot ?? acquireHeavySlot)(root, this.abort.signal); }
        catch (error) { this.tell(task, head, "slot", `Task #${id} stays in_review: AREV cannot start (${oneLine(error)}). The hub retries on its next pass.`); return; }
        if (!(task = this.current(id, head)) || task.sdlc?.pr !== pr || this.d.root(task) !== root) return;
        const seen = await (this.d.headOf ?? defaultHeadOf)(root, pr, this.abort.signal);
        if (this.stopped || !(task = this.current(id, head))) return; // the head check awaited: the state or head may have moved
        if (task.sdlc?.pr !== pr || this.d.root(task) !== root) return; // the PR link or checkout moved during the check: the next pass reviews the current one
        if (seen !== head) { this.tell(task, head, "head", `Task #${id} stays in_review: arev run reviews ${pr === undefined ? "the checkout's HEAD" : `the head of PR #${pr}`}, which is ${seen ? seen.slice(0, 12) : "unreadable"}, not the filed head ${head.slice(0, 12)}, so no paid run starts. Next step: ${pr === undefined ? "check out the filed head and re-file hub_task_done" : `push the filed head to PR #${pr} (or re-file hub_task_done at the PR's current head)`}, or give the verdict through hub_review.`); return; }
        const base = pr === undefined ? undefined : await (this.d.baseOf ?? prBaseOf)(root, pr, this.abort.signal);
        if (this.stopped || !(task = this.current(id, head)) || task.sdlc?.pr !== pr || this.d.root(task) !== root) return; // the base read awaited too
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
        const reviewing = task;
        let privateDiff: boolean;
        try {
          // AREV packs the whole repository even when the task runs from a subdirectory.
          privateDiff = groups.some(group => group.paths.some(path =>
            this.d.privatePath(reviewing, path) || (range.prefix !== "" && path.startsWith(range.prefix)
              && this.d.privatePath(reviewing, path.slice(range.prefix.length)))));
        }
        catch {
          this.tell(task, head, "private-path-policy", `AREV cannot screen the changed paths at ${head}; check the project privacy policy before retrying or use hub_review.`);
          return;
        }
        if (privateDiff) {
          this.d.log(`arev-private-diff ${head}`);
          return;
        }
        out = mkdtempSync(join(this.d.outRoot(), `arev-${id}-`));
        // ponytail: without a PR the checkout can move between this check and the packet.
        // Pass expected base and head for local runs when STAIxBWLB/agent-review#222 ships.
        const pins = pr === undefined ? [] : ["--expect-base", range.baseHead, "--expect-head", head];
        const argv = [exe, "run", ...(pr === undefined ? [] : ["--pr", String(pr)]), "--implementer", task.owner!, "--out", join(out, "run"), ...pins];
        try { result = await (this.d.run ?? runChild)({ cwd: root, argv, env: process.env, timeoutMs: this.d.timeoutMs ?? 35 * 60_000, signal: this.abort.signal }); }
        catch (error) { result = { code: null, stderr: oneLine(error) }; }
        if (result.code !== 0) this.d.log(`task #${id}: arev run exited ${result.code ?? "without a code"} (${oneLine(result.stderr)})`);
      } finally { release?.(); if (out) try { rmSync(out, { recursive: true, force: true }); } catch { /* scratch only */ } }
      let gateError: string | undefined;
      try { read = readArevRecord(root, head, pr, task.owner ?? undefined); }
      catch (error) { gateError = oneLine(error); }
      if (!(task = this.current(id, head)) || this.stopped) return;
      if (!read) {
        // The host-selection refusal happens before AREV starts a reviewer.
        const unavailable = result.code !== 0 && /No selected reviewer executable is available/i.test(result.stderr);
        if (!unavailable) this.failures.set(key, failed + 1);
        const reason = gateError ? `the gate could not read the result (${gateError})`
          : result.code === 0 ? "it wrote no record" : oneLine(result.stderr) || "no reason given";
        // #2109: this reaches a daemon of this release or later that a newer launcher has left behind. One from before this release runs its own old code: there the `daemonRestart` row of a newer `ahub status` names the restart.
        const launcher = /unknown suite launcher/i.test(result.stderr)
          ? " The hub daemon is probably an older release than the installed ahub and cannot start the suite launcher: a person runs ahub restart in the project directory (ahub status prints the exact command). A retry before that fails the same way." : "";
        if (!unavailable && failed + 1 >= limit) {
          this.tell(task, head, "exhausted", `Task #${id} stays in_review: AREV stopped after ${failed + 1 === ATTEMPTS ? "two" : failed + 1} failed attempts for ${head}. Last failure: ${reason}.${launcher} The person (ahub task assign ${id} arev --role reviewer) or the conductor (hub_task_assign with peer arev and role reviewer) can start one more run. To record an override, the person can call hub_review; a configured conductor must first assign a reviewer with hub_task_assign (role reviewer), and that reviewer then calls hub_review.`, true);
        } else {
          this.tell(task, head, "run", `Task #${id} stays in_review: arev run for ${head} did not finish (${reason}).${launcher} The hub retries on its next pass; no peer review is started.`);
        }
        return;
      }
    }
    if (!(task = this.current(id, head))) return;
    try { await this.d.apply(verdictOf(task, head, read)); }
    catch (error) {
      // An approval that needs a security pass cannot come from a record: the person or the task's current reviewer gives it through hub_review with security_pass.
      if (/security pass required/i.test(error instanceof Error ? error.message : String(error))) { this.tell(task, head, "security", `Task #${id} stays in_review: the AREV record ${read.id.slice(0, 8)} for ${head} cannot approve it because this PR touches security-sensitive paths (${oneLine(error)}). Next step: the person may call hub_review with security_pass {covered, not_covered}; a configured conductor first assigns a reviewer with hub_task_assign (role reviewer), then that reviewer calls hub_review with security_pass {covered, not_covered}.`, true); return; }
      this.tell(task, head, "apply", `Task #${id} stays in_review: the AREV record ${read.id.slice(0, 8)} for ${head} could not be applied (${oneLine(error)}). The hub retries on its next pass; hub_review is the override.`); }
  }
}
