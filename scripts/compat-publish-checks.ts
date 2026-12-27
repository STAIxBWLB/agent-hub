import type { CompatPublishAction } from "./compat-publish.ts";
// #2473 E1: does a head carry a normal check run? Split from compat-publish-run.ts to keep that file inside its size budget.
const obj = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * A workflow_dispatch run of check.yml counts as the normal checks only when its own jobs show a decision job that was not skipped or cancelled:
 * prepare_bundle and timing_runs=20 skip that job, and the runs API returns no inputs. Unreadable, unlisted or partial answers prove nothing (false).
 */
export async function hasNormalCheckRun(read: (route: string) => Promise<unknown>, base: string, head: string): Promise<boolean> {
  const normal = async (id: number): Promise<boolean> => {
    try {
      const value = obj(await read(`${base}/actions/runs/${id}/jobs?filter=latest&per_page=100`)), jobs = Array.isArray(value.jobs) ? value.jobs : [];
      if (!Number.isSafeInteger(value.total_count) || Number(value.total_count) > jobs.length) return false;
      // Only a decision job in a known state counts: finished with success or failure, or still waiting or running.
      return jobs.some(job => { const row = obj(job); return row.name === "decision" && (row.status === "completed" ? row.conclusion === "success" || row.conclusion === "failure" : ["queued", "in_progress", "waiting", "pending", "requested"].includes(String(row.status))); });
    } catch { return false; }
  };
  try {
    const value = obj(await read(`${base}/actions/workflows/check.yml/runs?head_sha=${head}&event=workflow_dispatch&per_page=100`)), runs = Array.isArray(value.workflow_runs) ? value.workflow_runs : [];
    if (!Number.isSafeInteger(value.total_count) || Number(value.total_count) > runs.length) return false;
    for (const run of runs) { const id = obj(run).id; if (Number.isSafeInteger(id) && await normal(id as number)) return true; }
    return false;
  } catch { return false; }
}

type Carried = { number: number; branch: string }[] | undefined;
/** The first carrying PR (its branch) that is gone, moved or has no normal check run; undefined when every carrier is bound. */
export async function firstUnmetCarrier(carriedBy: Carried, headOf: (number: number) => string | undefined, unchanged: (number: number, branch: string, head: string) => Promise<boolean>, checked: (head: string) => Promise<boolean>): Promise<string | undefined> {
  for (const c of carriedBy ?? []) { const head = headOf(c.number); if (!head || !await unchanged(c.number, c.branch, head) || !await checked(head)) return c.branch; }
  return undefined;
}

/** A dry run reads the same carriers, so its plan matches what apply would keep. */
export async function dryRunKept(actions: readonly { kind: string; number?: number; carriedBy?: Carried }[], unmet: (row: { carriedBy?: Carried }) => Promise<string | undefined>): Promise<{ number: number; replacement: string; reason: "replacement-changed" }[]> {
  const rows: { number: number; replacement: string; reason: "replacement-changed" }[] = [];
  for (const action of actions) if (action.kind === "supersede-pr" && action.carriedBy?.length) { const why = await unmet(action); if (why) { rows.push({ number: action.number!, replacement: why, reason: "replacement-changed" }); console.error(`compat publisher: dry run: PR #${action.number} would stay open: carrier ${why} has no normal check run`); } }
  return rows;
}

const publishes = (row: CompatPublishAction) => row.kind === "create-pr" || row.kind === "update-pr" || row.kind === "create-group-pr" || row.kind === "update-group-pr";
/** #2473 E1: when one replacement of an old PR is blocked, its same-release replacements are not opened either: the old PR stays and one release never has two open PRs. */
export function blockSiblings(actions: readonly CompatPublishAction[], blocked: Set<string>, work: { action: unknown }[]): void {
  for (const action of actions) if (action.kind === "supersede-pr" && (action.replacementBranches ?? [action.replacementBranch]).some(branch => blocked.has(branch))) {
    for (const branch of action.replacementBranches ?? [action.replacementBranch]) {
      const same = actions.find(row => publishes(row) && "branch" in row && row.branch === branch && row.version === action.version);
      if (same) { blocked.add(branch); const at = work.findIndex(row => row.action === same); if (at >= 0) work.splice(at, 1); }
    }
  }
}

/** True when any of the rows has a carrier that is gone, moved or without a normal check run. */
export async function anyUnmet<T>(rows: readonly T[], unmet: (row: T) => Promise<string | undefined>): Promise<boolean> {
  for (const row of rows) if (await unmet(row)) return true;
  return false;
}
