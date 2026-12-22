import { latestCheckRuns, requiredCheckNames, parsePrEvidence, type SdlcGh } from "./sdlc.ts";

/** #1801: a single bounded snapshot per PR head and poll; each task phase gets its own deadline. */
const CI_WATCH_DEADLINE_MS = 45 * 60_000;
const CI_WATCH_POLL_MS = 60_000;
const CI_MISSING_RUN_MS = 10 * 60_000;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** How many finished heads are remembered, so one head never tells the same outcome twice. */
const SETTLED_CAP = 256;

/** What one poll found. `incomplete` is every required check finished with none failed and not all passed (skipped, neutral, duplicated). */
// used-by: test/ci-watch.test.ts
export type CiPoll = "pending" | "passed" | "failed" | "incomplete" | "superseded" | "closed";
export type CiOutcome = "passed" | "failed" | "incomplete" | "deadline" | "conflicting" | "missing-run";
type CiPhase = "draft" | "review" | "approved";

export interface CiSnapshot {
  result: CiPoll;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  hasRuns?: boolean;
  failedChecks?: readonly string[];
  /** A failure in the required CI workflow, whether or not it is safe to rerun. */
  retryWorkflowFailure?: true;
  retry?: CiShardRetry;
  retryPending?: CiShardRetry;
  simultaneousShardFailures?: readonly CiShardRetry[];
}

export interface CiShardRetry {
  job: string;
  run: number;
  attempt: number;
  startedAt?: number;
  aggregate?: string;
  aggregateStartedAt?: number;
  aggregateOnly?: true;
}

export interface CiWatch { id: number; created?: number; head: string; repo: string; pr: number; deadlineAt: number; phase: CiPhase }
/** Stable task-incarnation key for approved-head CI status and its readback. */
export function ciWatchStatusKey(task: { id: number; created: number }, repo: string, pr: number, head: string): string {
  return JSON.stringify([task.id, task.created, repo.toLowerCase(), pr, head]);
}
type Entry = { watch: CiWatch; timer?: ReturnType<typeof setTimeout>; reading?: boolean; renew?: boolean; awaitingRetry?: CiShardRetry; conflicts: number };

/**
 * #1490: the required check a draft PR defers. Its aggregate fails with "macOS deferred" until `gh pr ready` (check.yml), which is not a CI failure of the head.
 * ponytail: the name is this repository's own (`requiredCheckNames`); a project with another deferral names it here, or reads it from its workflow.
 */
const DEFERRED_ON_DRAFT: readonly string[] = ["check (macos-latest)"];

/** A ready run's shards can appear before its aggregate; only later, same-workflow running shards fence the old deferred failure. */
function awaitingDeferredReplacement(check: Record<string, unknown>, rows: readonly Record<string, unknown>[]): boolean {
  const name = check.name;
  if (typeof name !== "string" || !DEFERRED_ON_DRAFT.includes(name) || check.conclusion !== "FAILURE") return false;
  const workflow = check.workflowName, at = typeof check.startedAt === "string" ? Date.parse(check.startedAt) : NaN;
  if (typeof workflow !== "string" || !workflow || !Number.isFinite(at)) return false;
  const prefix = `${name} shard `;
  return rows.some(row => typeof row.name === "string" && row.name.startsWith(prefix)
    && /^\d+\/\d+$/.test(row.name.slice(prefix.length)) && row.workflowName === workflow
    && (row.status === "QUEUED" || row.status === "IN_PROGRESS")
    && typeof row.startedAt === "string" && Date.parse(row.startedAt) > at);
}

/** A ready PR can still contain an aggregate from a workflow run created before it became ready. */
function readyAggregatePending(check: Record<string, unknown>, readyAt: number | undefined): boolean {
  if (readyAt === undefined || !DEFERRED_ON_DRAFT.includes(String(check.name ?? check.context)) || check.conclusion !== "FAILURE") return false;
  const at = typeof check.runCreatedAt === "string" ? Date.parse(check.runCreatedAt) : NaN;
  return !Number.isFinite(at) || at <= readyAt;
}

function evaluateCi(body: { headRefOid: string; state: string; isDraft?: boolean; statusCheckRollup: Record<string, unknown>[] }, names: readonly string[], draftOnly: boolean, readyAt?: number): CiSnapshot {
  const draft = body.isDraft === true, allRows = body.statusCheckRollup;
  const rollup = latestCheckRuns(allRows).map(check => {
    const native = String(check?.conclusion ?? check?.state ?? "");
    return native === "CANCELLED" || draft && DEFERRED_ON_DRAFT.includes(String(check?.name ?? check?.context)) && native !== "SUCCESS"
      || !draft && readyAggregatePending(check, readyAt) || awaitingDeferredReplacement(check, allRows) ? { ...check, status: "PENDING" } : check;
  });
  const evidence = parsePrEvidence({ ...body, statusCheckRollup: rollup, files: [], changedFiles: 0 });
  const required = draft && draftOnly ? names.filter(name => !DEFERRED_ON_DRAFT.includes(name)) : names;
  const rows = required.map(name => evidence.checks.filter(check => check.name === name));
  const failedChecks = rows.flat().filter(check => check.state === "failed").map(check => check.name);
  if (failedChecks.length) return { result: "failed", failedChecks };
  if (rows.some(row => row.length === 0 || row.some(check => check.state === "pending"))) return { result: "pending" };
  return { result: rows.length && rows.every(row => row.length === 1 && row[0]!.state === "passed") ? "passed" : "incomplete" };
}

/** Legacy PR evidence reader; the lifecycle watcher uses the same evaluator with a fuller snapshot. */
export function pollCi(target: { repo: string; pr: number }, head: string, required: readonly string[], run: SdlcGh): Promise<CiPoll>;
export function pollCi(target: CiWatch, head: string, required: readonly string[], run: SdlcGh, lifecycle: true): Promise<CiSnapshot>;
export async function pollCi(target: { repo: string; pr: number }, head: string, required: readonly string[], run: SdlcGh, lifecycle?: true): Promise<CiPoll | CiSnapshot> {
  if (lifecycle) return pollCiSnapshot(target as CiWatch, required, run);
  if (!REPO.test(target.repo) || !Number.isSafeInteger(target.pr) || target.pr < 1) return "closed";
  const names = requiredCheckNames(target.repo, required);
  if (!names.length) return "incomplete";
  try {
    const view = await run(["pr", "view", String(target.pr), "--repo", target.repo, "--json", "headRefOid,state,statusCheckRollup,isDraft"], 10_000, undefined, 512 * 1024);
    if (view.code !== 0) return "pending";
    const body = JSON.parse(view.stdout);
    if (body?.headRefOid !== head) return "superseded";
    if (body.state !== "OPEN") return "closed";
    return evaluateCi(body, names, false).result;
  } catch { return "pending"; }
}

const CI_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    headRefOid state isDraft mergeable
    timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}
    commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){nodes{
      ... on CheckRun{name status conclusion startedAt checkSuite{
        status matchingPullRequests(first:2){nodes{number}pageInfo{hasNextPage}}
        workflowRun{databaseId runAttempt event createdAt workflow{resourcePath}}
      }}
      ... on StatusContext{context state}
    }pageInfo{hasNextPage}}}}}}
    reviewThreads(first:100){nodes{isResolved}pageInfo{hasNextPage}}
  }}
}`;

type ShardCheck = { name?: unknown; status?: unknown; conclusion?: unknown; startedAt?: unknown; workflowName?: unknown;
  checkSuite?: { status?: unknown; matchingPullRequests?: { nodes?: { number?: unknown }[]; pageInfo?: { hasNextPage?: unknown } };
    workflowRun?: { databaseId?: unknown; runAttempt?: unknown; event?: unknown; createdAt?: unknown; workflow?: { resourcePath?: unknown } } } };

function shardAggregate(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const shard = /^(check \(ubuntu-latest\)|check \(macos-latest\)) shard ([1-9]\d*)\/([1-9]\d*)$/.exec(name)
    ?? /^(seeded guards) \(([1-9]\d*)\/([1-9]\d*)\)$/.exec(name);
  return shard && Number(shard[2]) <= Number(shard[3]) ? shard[1] : undefined;
}

const failedCheck = (row: ShardCheck) => row.status === "COMPLETED"
  && ["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED"].includes(String(row.conclusion));

function matchingRetryRun(watch: CiWatch, row: ShardCheck, readyAt?: number) {
  const suite = row.checkSuite, workflow = suite?.workflowRun, prs = suite?.matchingPullRequests;
  const expectedWorkflow = `/${watch.repo}/actions/workflows/check.yml`.toLowerCase();
  if (!suite || !workflow || typeof workflow.workflow?.resourcePath !== "string"
      || workflow.workflow.resourcePath.toLowerCase() !== expectedWorkflow || workflow.event !== "pull_request"
      || prs?.pageInfo?.hasNextPage !== false || !Array.isArray(prs.nodes) || prs.nodes.length !== 1 || prs.nodes[0]?.number !== watch.pr) return;
  const runCreatedAt = typeof workflow.createdAt === "string" ? Date.parse(workflow.createdAt) : NaN;
  if (readyAt !== undefined && (!Number.isFinite(runCreatedAt) || runCreatedAt <= readyAt)) return;
  return workflow;
}

function checkStartTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return;
  const timestamp = Date.parse(value);
  return Number.isSafeInteger(timestamp) && timestamp > 0 && new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19)
    ? timestamp : undefined;
}

function retryCandidate(watch: CiWatch, row: ShardCheck, readyAt?: number): CiShardRetry | undefined {
  const workflow = matchingRetryRun(watch, row, readyAt);
  if (!workflow || typeof row.name !== "string") return;
  const { databaseId: run, runAttempt: attempt } = workflow;
  if (typeof run !== "number" || !Number.isSafeInteger(run) || run < 1 || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1) return;
  return { job: row.name, run, attempt, startedAt: checkStartTime(row.startedAt) };
}

function retryWorkflowFailure(watch: CiWatch, names: readonly string[], rows: readonly ShardCheck[], result: CiSnapshot, readyAt?: number): CiSnapshot {
  const current = latestCheckRuns(rows), failed = current.filter(failedCheck);
  if (result.result === "incomplete" && names.length && names.every(name => {
    const required = current.filter(row => row.name === name);
    return required.length === 1 && required[0]?.status === "COMPLETED" && required[0].conclusion === "SKIPPED";
  })) {
    const decision = failed.find(row => row.name === "decision" && matchingRetryRun(watch, row, readyAt));
    if (decision) return { result: "failed", failedChecks: ["decision"], retryWorkflowFailure: true };
  }
  if (result.result !== "failed") return result;
  const failedShards = failed.filter(row => {
    const aggregate = shardAggregate(row.name);
    return aggregate !== undefined && names.includes(aggregate) && result.failedChecks?.includes(aggregate);
  });
  if (!failedShards.length) {
    const aggregates = failed.filter(row => typeof row.name === "string" && names.includes(row.name)
      && result.failedChecks?.includes(row.name) && matchingRetryRun(watch, row, readyAt));
    const aggregate = aggregates.length === 1 && result.failedChecks?.length === 1 ? retryCandidate(watch, aggregates[0]!, readyAt) : undefined;
    return aggregates.length ? { ...result, retryWorkflowFailure: true, ...(aggregate ? { retryPending: { ...aggregate, aggregateOnly: true } } : {}) } : result;
  }
  const shards = failedShards.map(row => row.name as string);
  const dependent = failedShards.map(row => shardAggregate(row.name));
  const local = { ...result, retryWorkflowFailure: true as const, failedChecks: [...shards, ...(result.failedChecks ?? []).filter(name => !dependent.includes(name))] };
  if (failedShards.length !== 1 || result.failedChecks?.length !== 1) {
    const simultaneousShardFailures = failedShards.map(row => retryCandidate(watch, row, readyAt)).filter(row => row !== undefined);
    return { ...local, simultaneousShardFailures };
  }
  const shard = failedShards[0]!, candidate = retryCandidate(watch, shard, readyAt);
  if (!candidate) return local;
  // The failed aggregate is the dependent check for this shard. A second failed job makes --failed too broad.
  const aggregate = shardAggregate(shard.name);
  const related = failed.filter(row => row.checkSuite?.workflowRun?.databaseId === candidate.run
    && row.checkSuite.workflowRun.runAttempt === candidate.attempt);
  if (related.some(row => row !== shard && row.name !== aggregate)) return local;
  candidate.aggregate = aggregate;
  candidate.aggregateStartedAt = checkStartTime(related.find(row => row.name === aggregate)?.startedAt);
  const status = shard.checkSuite?.status;
  if (status === "COMPLETED") return { ...local, retry: candidate };
  if (status === "IN_PROGRESS" || status === "QUEUED" || status === "PENDING") return { ...local, retryPending: candidate };
  return local;
}

/** Read exact-head checks, conflicts and thread resolution in one metadata-only GraphQL call. */
async function pollCiSnapshot(watch: CiWatch, required: readonly string[], run: SdlcGh): Promise<CiSnapshot> {
  const { repo, pr, head, phase } = watch;
  if (!REPO.test(repo) || !Number.isSafeInteger(pr) || pr < 1) return { result: "closed" };
  const names = requiredCheckNames(repo, required);
  const pending: CiSnapshot = { result: "pending" };
  const [owner, name] = repo.split("/");
  try {
    const reply = await run(["api", "graphql", "-f", `query=${CI_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`], 10_000, undefined, 512 * 1024);
    if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 512 * 1024) return pending;
    const parsed = JSON.parse(reply.stdout), body = parsed?.data?.repository?.pullRequest;
    if (parsed.errors || !body || !/^[a-f0-9]{40}$/.test(body.headRefOid ?? "")) return pending;
    if (body.headRefOid !== head) return { result: "superseded" };
    if (body.state === "MERGED" || body.state === "CLOSED") return { result: "closed" };
    if (body.state !== "OPEN" || typeof body.isDraft !== "boolean") return pending;
    const mergeable = ["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(body.mergeable) ? body.mergeable as CiSnapshot["mergeable"] : undefined;
    const commit = body.commits?.nodes?.[0]?.commit, rollup = commit?.statusCheckRollup, threads = body.reviewThreads;
    if (commit?.oid !== head) return { ...pending, mergeable };
    const rows = rollup === null ? [] : rollup?.contexts?.nodes;
    const hasRuns = Array.isArray(rows) && (rows.length > 0 || rollup?.contexts?.pageInfo?.hasNextPage === true);
    if ((rollup !== null && rollup?.contexts?.pageInfo?.hasNextPage !== false) || !Array.isArray(rows) || rows.length > 100
      || threads?.pageInfo?.hasNextPage !== false || !Array.isArray(threads.nodes) || threads.nodes.length > 100
      || !threads.nodes.every((thread: { isResolved?: unknown } | null) => typeof thread?.isResolved === "boolean")) return { ...pending, mergeable, ...(hasRuns ? { hasRuns } : {}) };
    const timeline = body.timelineItems?.nodes;
    if (!Array.isArray(timeline) || timeline.length > 1) return { ...pending, mergeable, ...(hasRuns ? { hasRuns } : {}) };
    const readyAt = timeline.length ? Date.parse(timeline[0]?.createdAt ?? "") : undefined;
    if (readyAt !== undefined && !Number.isFinite(readyAt)) return { ...pending, mergeable, ...(hasRuns ? { hasRuns } : {}) };
    if (phase === "approved" && body.isDraft) return { ...pending, mergeable, hasRuns };
    const statusCheckRollup = rows.map(row => ({ ...row, workflowName: row?.checkSuite?.workflowRun?.workflow?.resourcePath, runCreatedAt: row?.checkSuite?.workflowRun?.createdAt }));
    let result = evaluateCi({ ...body, statusCheckRollup }, names, phase === "draft", readyAt);
    if (!body.isDraft && phase !== "draft") result = retryWorkflowFailure(watch, names, statusCheckRollup, result, readyAt);
    if (phase === "approved" && result.result === "passed" && (mergeable !== "MERGEABLE" || threads.nodes.some((thread: { isResolved: boolean }) => !thread.isResolved))) {
      return { ...pending, mergeable, hasRuns };
    }
    return { ...result, mergeable, hasRuns };
  } catch { return pending; }
}

export type CiRetryDecision = "waiting" | "reserved" | "confirmed" | "unconfirmed" | "ineligible" | "stale" | "stale-unconfirmed" | "final";

interface CiWatchersOptions {
  deadlineMs?: number;
  missingRunMs?: number;
  pollMs?: number;
  now?: () => number;
  poll: (watch: CiWatch) => Promise<CiPoll | CiSnapshot>;
  current: (watch: CiWatch) => boolean;
  retry?: (watch: CiWatch, attempt: CiShardRetry, completed: boolean, mergeable: boolean) => Promise<CiRetryDecision>;
  finish: (watch: CiWatch, outcome: CiOutcome, snapshot?: CiSnapshot) => void | Promise<void>;
}

type Reports = { identity: string; head: string; repo: string; pr: number; keys: Set<string>; missingRunAt: number; sawRuns: boolean; last?: CiOutcome };

/** Keep one timer and one in-flight read per task PR head; phase changes renew its deadline, not its head-wide notices. */
export class CiWatchers {
  private readonly active = new Map<number, Entry>();
  private readonly settled = new Map<number, Reports>();
  private readonly deadlineMs: number;
  private readonly missingRunMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;

  constructor(private readonly o: CiWatchersOptions) {
    this.deadlineMs = o.deadlineMs ?? CI_WATCH_DEADLINE_MS;
    this.missingRunMs = o.missingRunMs ?? CI_MISSING_RUN_MS;
    this.pollMs = o.pollMs ?? CI_WATCH_POLL_MS;
    this.now = o.now ?? Date.now;
  }

  get size(): number { return this.active.size; }

  start(target: Omit<CiWatch, "deadlineAt" | "phase"> & { phase?: CiPhase }, alreadyPassed = false): boolean {
    const have = this.active.get(target.id), phase = target.phase ?? "review";
    const watch: CiWatch = { ...target, phase, deadlineAt: this.now() + this.deadlineMs };
    const saved = this.reports(watch);
    if (alreadyPassed) saved.keys.add(this.key(watch, "passed"));
    if (have?.watch.head === target.head && have.watch.repo === target.repo && have.watch.pr === target.pr && have.watch.created === target.created) {
      if (have.watch.phase === phase) return false;
      have.watch = watch;
      have.renew = false;
      have.awaitingRetry = undefined;
      if (!have.reading) { clearTimeout(have.timer); this.schedule(have); }
      return true;
    }
    if (have) this.cancel(target.id);
    const entry: Entry = { watch, conflicts: 0 };
    this.active.set(target.id, entry);
    this.schedule(entry);
    return true;
  }

  /** The most recent reported outcome at this head. */
  outcomeOf(id: number, head: string): CiOutcome | undefined {
    const done = this.settled.get(id);
    return done?.head === head ? done.last : undefined;
  }

  private reports(watch: CiWatch): Reports {
    const previous = this.settled.get(watch.id);
    const identity = ciWatchStatusKey({ id: watch.id, created: watch.created ?? 0 }, watch.repo, watch.pr, watch.head);
    if (previous?.identity === identity) return previous;
    const next: Reports = { identity, head: watch.head, repo: watch.repo, pr: watch.pr, keys: new Set(), missingRunAt: this.now() + this.missingRunMs, sawRuns: false };
    this.settled.delete(watch.id);
    this.settled.set(watch.id, next);
    while (this.settled.size > SETTLED_CAP) this.settled.delete(this.settled.keys().next().value as number);
    return next;
  }

  private key(watch: CiWatch, outcome: CiOutcome): string {
    return outcome === "conflicting" || outcome === "missing-run" ? outcome : `${watch.phase}:${outcome}`;
  }

  cancel(id: number, head?: string): void {
    const entry = this.active.get(id);
    if (!entry || head !== undefined && entry.watch.head !== head) return;
    this.end(entry);
  }

  stopAll(): void {
    for (const entry of this.active.values()) clearTimeout(entry.timer);
    this.active.clear();
  }

  private schedule(entry: Entry): void {
    const delay = Math.max(0, Math.min(this.pollMs, entry.watch.deadlineAt - this.now()));
    entry.timer = setTimeout(() => { void this.tick(entry); }, delay);
    entry.timer.unref?.();
  }

  private end(entry: Entry): boolean {
    if (this.active.get(entry.watch.id) !== entry) return false;
    clearTimeout(entry.timer);
    this.active.delete(entry.watch.id);
    return true;
  }

  private report(watch: CiWatch, outcome: CiOutcome, snapshot?: CiSnapshot, final?: CiShardRetry): boolean {
    const saved = this.reports(watch), phaseKey = this.key(watch, outcome);
    const key = final ? `${phaseKey}:${final.job}:${final.startedAt}` : phaseKey;
    if (saved.keys.has(key)) return false;
    saved.keys.add(key);
    if (final) saved.keys.add(phaseKey);
    if (outcome === "passed" || outcome === "failed" || outcome === "incomplete") saved.last = outcome;
    void Promise.resolve().then(() => this.o.finish(watch, outcome, snapshot)).catch(() => { /* the finisher guards its own notices */ });
    return true;
  }

  private async tick(entry: Entry): Promise<void> {
    try { await this.step(entry); } catch { this.end(entry); }
  }

  private expire(entry: Entry): boolean {
    const { watch } = entry;
    if (this.now() < watch.deadlineAt) return false;
    if (this.end(entry) && (entry.awaitingRetry || !(["passed", "failed", "incomplete"] as const)
      .some(outcome => this.reports(watch).keys.has(this.key(watch, outcome))))) this.report(watch, "deadline");
    return true;
  }

  private async step(entry: Entry): Promise<void> {
    entry.timer = undefined;
    const watch = entry.watch;
    if (this.active.get(watch.id) !== entry) return;
    if (!this.o.current(watch)) { this.end(entry); return; }
    if (this.expire(entry)) return;
    let snapshot: CiSnapshot;
    entry.reading = true;
    try {
      const value = await this.o.poll(watch);
      snapshot = typeof value === "string" ? { result: value } : value;
    } catch { snapshot = { result: "pending" }; }
    finally { entry.reading = false; }
    if (this.active.get(watch.id) !== entry) return;
    if (entry.watch !== watch) { this.schedule(entry); return; }
    const result = snapshot.result;
    if (!this.o.current(watch) || result === "superseded" || result === "closed") { this.end(entry); return; }
    const reports = this.reports(watch);
    if (snapshot.hasRuns) reports.sawRuns = true;
    if (this.expire(entry)) return;
    if (snapshot.mergeable !== "CONFLICTING" && snapshot.hasRuns === false && !reports.sawRuns && this.now() >= reports.missingRunAt) this.report(watch, "missing-run", snapshot);
    entry.conflicts = snapshot.mergeable === "CONFLICTING" ? entry.conflicts + 1 : 0;
    if (entry.conflicts >= 2) this.report(watch, "conflicting", snapshot);
    if (snapshot.simultaneousShardFailures?.length && this.o.retry) {
      const classify = this.o.retry;
      entry.reading = true;
      let stale: Set<string>;
      try {
        const observed = await Promise.all(snapshot.simultaneousShardFailures.map(async shard => ({
          job: shard.job, decision: await classify(watch, shard, false, false),
        })));
        stale = new Set(observed.filter(row => row.decision === "stale" || row.decision === "stale-unconfirmed").map(row => row.job));
      } finally { entry.reading = false; }
      if (this.active.get(watch.id) !== entry) return;
      if (entry.watch !== watch) { this.schedule(entry); return; }
      if (!this.o.current(watch)) { this.end(entry); return; }
      const failedChecks = snapshot.failedChecks?.filter(name => !stale.has(name));
      if (!failedChecks?.length) { this.schedule(entry); return; }
      snapshot = { ...snapshot, failedChecks };
    }
    const candidate = snapshot.retry ?? snapshot.retryPending;
    const awaiting = entry.awaitingRetry;
    let retry: CiRetryDecision = "ineligible";
    if (candidate && this.o.retry) {
      entry.reading = true;
      try { retry = await this.o.retry(watch, candidate, snapshot.retry !== undefined, snapshot.mergeable === "MERGEABLE"); } finally { entry.reading = false; }
      if (this.active.get(watch.id) !== entry) return;
      if (entry.watch !== watch) { this.schedule(entry); return; }
      if (!this.o.current(watch)) { this.end(entry); return; }
      if (retry === "unconfirmed" || retry === "stale-unconfirmed" || retry === "stale") entry.renew = false;
      if (retry === "stale") entry.awaitingRetry = candidate;
      if (retry === "confirmed") {
        watch.deadlineAt = this.now() + this.deadlineMs;
        entry.awaitingRetry = candidate;
        entry.renew = false;
        reports.keys.delete(this.key(watch, "failed"));
      }
      if (retry === "waiting" || retry === "reserved" || retry === "confirmed" || retry === "stale" || retry === "stale-unconfirmed") { this.schedule(entry); return; }
    }
    if (result === "pending") {
      if (entry.renew) { entry.renew = false; watch.deadlineAt = this.now() + this.deadlineMs; }
    } else if (snapshot.mergeable !== "CONFLICTING" || ((awaiting || retry === "final") && result === "failed")) {
      entry.awaitingRetry = undefined;
      const reported = awaiting && result === "failed" ? { ...snapshot, retryWorkflowFailure: true as const } : snapshot;
      if (this.report(watch, result, reported, retry === "final" ? candidate : undefined)) entry.renew = result !== "passed" && retry !== "unconfirmed" && retry !== "final";
    }
    this.schedule(entry);
  }
}
