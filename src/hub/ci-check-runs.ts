type CheckRow = {
  name?: unknown; context?: unknown; startedAt?: unknown; workflowName?: unknown;
  status?: unknown; conclusion?: unknown;
  checkSuite?: { workflowRun?: { databaseId?: unknown; runAttempt?: unknown; workflow?: { resourcePath?: unknown } } };
};

const field = (row: unknown) => row as CheckRow | null;
function workflowOf(row: unknown): string | undefined {
  const value = field(row);
  const named = value?.workflowName ?? value?.checkSuite?.workflowRun?.workflow?.resourcePath;
  return typeof named === "string" && named ? named : undefined;
}

/**
 * #1490 AC5: one head can carry the check rows of several runs of one workflow: the draft run `gh pr ready` replaces (its macOS aggregate failed on purpose, its other jobs were
 * cancelled), a rerun, or a run a newer push cancelled. The newest run of a workflow is the one that says what the head's CI is, so an older row of the same check name is dropped
 * from the evidence, never read as a failure to fix. Only when it is certain: every row of the name has a start time and the same workflow identity, and exactly one row is newest.
 * Anything else (a different workflow with the same job name, a missing time, a tie) keeps every row, so `requiredCiBlocker` still says `duplicate` and unknown stays unknown.
 * Callers apply it before they index the raw rows beside the parsed checks.
 */
export function latestCheckRuns<T>(rows: readonly T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const name = field(row)?.name ?? field(row)?.context;
    if (typeof name !== "string") continue;
    const group = groups.get(name);
    if (group) group.push(row); else groups.set(name, [row]);
  }
  const older = new Set<T>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const workflows = new Set(group.map(workflowOf));
    const times = group.map(row => typeof field(row)?.startedAt === "string" ? Date.parse(field(row)!.startedAt as string) : NaN);
    if (workflows.size !== 1 || workflows.has(undefined) || times.some(time => !Number.isFinite(time))) continue;
    const newest = Math.max(...times);
    if (times.filter(time => time === newest).length !== 1) continue;
    group.forEach((row, index) => { if (times[index] !== newest) older.add(row); });
  }
  return older.size ? rows.filter(row => !older.has(row)) : [...rows];
}

export function shardAggregate(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const shard = /^(check \(ubuntu-latest\)|check \(macos-latest\)) shard ([1-9]\d*)\/([1-9]\d*)$/.exec(name)
    ?? /^(seeded guards) \(([1-9]\d*)\/([1-9]\d*)\)$/.exec(name);
  return shard && Number(shard[2]) <= Number(shard[3]) ? shard[1] : undefined;
}

export function checkStartTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return;
  const timestamp = Date.parse(value);
  return Number.isSafeInteger(timestamp) && timestamp > 0 && new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19)
    ? timestamp : undefined;
}

const positiveId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function maySupersede(shard: CheckRow, aggregate: CheckRow): boolean {
  const workflow = workflowOf(shard), previous = workflowOf(aggregate);
  if (workflow && previous && workflow !== previous) return false;
  const run = shard.checkSuite?.workflowRun, base = aggregate.checkSuite?.workflowRun;
  if (positiveId(run?.databaseId) && positiveId(base?.databaseId)) {
    if (run.databaseId !== base.databaseId) return run.databaseId > base.databaseId;
    if (positiveId(run.runAttempt) && positiveId(base.runAttempt)) return run.runAttempt > base.runAttempt;
  }
  // gh pr view has only start times. A queued job can have no start time yet.
  const at = checkStartTime(shard.startedAt), before = checkStartTime(aggregate.startedAt);
  return at === undefined || before === undefined || at >= before;
}

/** A check or suite that has not finished: GitHub reports these statuses until it completes. One definition, so a new status cannot be counted in one place and missed in another. */
const UNFINISHED_CHECK_STATUSES: ReadonlySet<string> = new Set(["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"]);
export const isUnfinishedCheckStatus = (status: unknown): boolean => typeof status === "string" && UNFINISHED_CHECK_STATUSES.has(status);

/** A finished shard holds an older pass only when it is certainly newer: a later run id, a later attempt of the same run, or (when ids are missing) a strictly later start. Unknown order never holds. */
function certainlyNewer(shard: CheckRow, aggregate: CheckRow): boolean {
  const workflow = workflowOf(shard), previous = workflowOf(aggregate);
  if (workflow && previous && workflow !== previous) return false;
  const run = shard.checkSuite?.workflowRun, base = aggregate.checkSuite?.workflowRun;
  if (positiveId(run?.databaseId) && positiveId(base?.databaseId)) {
    if (run.databaseId !== base.databaseId) return run.databaseId > base.databaseId;
    return positiveId(run.runAttempt) && positiveId(base.runAttempt) && run.runAttempt > base.runAttempt;
  }
  const at = checkStartTime(shard.startedAt), before = checkStartTime(aggregate.startedAt);
  return at !== undefined && before !== undefined && at > before;
}

/** #2537: a rerun may expose only shards until the aggregate starts. A newer shard, running or finished, keeps the older pass pending until a newer aggregate row exists (latestCheckRuns then
 * drops the older one). A cancelled or skipped shard does not hold: a cancelled run is normally replaced, and holding on it could keep a pass pending with nothing left to wait for. Known limit: when every newer shard is cancelled, the older pass can show until that run's own aggregate row appears (the aggregate jobs run with always()). Evidence stays in row order, and the original rows stay intact for retry selection. */
export function effectiveCheckRuns<T>(rows: readonly T[]): T[] {
  // A finished shard is covered by its own run's aggregate: when the raw rows (not the latest-run selection) carry an aggregate row of that shard's own workflow, run and attempt, the shard has nothing left to wait for.
  const ownAggregate = (shard: CheckRow, name: string): boolean => {
    const run = shard.checkSuite?.workflowRun;
    return positiveId(run?.databaseId) && positiveId(run?.runAttempt) && rows.some(row => {
      const other = field(row), base = other?.checkSuite?.workflowRun;
      return other?.name === name && positiveId(base?.databaseId) && base.databaseId === run.databaseId && base.runAttempt === run.runAttempt && workflowOf(other) === workflowOf(shard);
    });
  };
  const shards = new Map<string, CheckRow[]>();
  for (const row of rows) {
    const check = field(row);
    const name = shardAggregate(check?.name);
    if (!name || !check) continue;
    const finished = !isUnfinishedCheckStatus(check.status);
    if (finished && (check.conclusion === "CANCELLED" || check.conclusion === "SKIPPED")) continue;
    const group = shards.get(name);
    if (group) group.push(check); else shards.set(name, [check]);
  }
  const latest = latestCheckRuns(rows);
  if (!shards.size) return latest;
  return latest.map(row => {
    const check = field(row);
    if (check?.conclusion !== "SUCCESS" || typeof check.name !== "string") return row;
    const name = check.name;
    return shards.get(name)?.some(shard => isUnfinishedCheckStatus(shard.status) ? maySupersede(shard, check) : certainlyNewer(shard, check) && !ownAggregate(shard, name)) ? { ...row, status: "PENDING" } : row;
  });
}
