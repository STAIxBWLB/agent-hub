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
      return jobs.some(job => { const row = obj(job); return row.name === "decision" && ("conclusion" in row && (row.status === "completed" ? row.conclusion === "success" || row.conclusion === "failure" : row.conclusion === null && ["queued", "in_progress", "waiting", "pending", "requested"].includes(String(row.status)))); });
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
/** The first carrying PR (its branch) that is gone, moved, has no normal check run or fails the publisher's ownership verification; undefined when every carrier is bound. */
export async function firstUnmetCarrier(carriedBy: Carried, headOf: (number: number) => string | undefined, unchanged: (number: number, branch: string, head: string) => Promise<boolean>, checked: (head: string) => Promise<boolean>, owned: (number: number, branch: string, head: string) => Promise<boolean> = async () => true): Promise<string | undefined> {
  // Cheap reads first; the tree, source and receipt verification runs last, on the live pull request.
  for (const c of carriedBy ?? []) { const head = headOf(c.number); if (!head || !await unchanged(c.number, c.branch, head) || !await checked(head) || !await owned(c.number, c.branch, head)) return c.branch; }
  return undefined;
}

type Kept = { number: number; replacement: string; reason: "replacement-changed" | "replacement-blocked" };
/**
 * The branches an apply would leave unwritten, decided before any ref is read: a newer prerequisite that is missing or itself withheld, or an unmet carrier
 * (the value names the carrier). Newer versions settle first, as apply orders its writes.
 */
export async function withheldBranches(work: readonly { action: { branch: string; version: string } }[], newer: (branch: string, version: string) => string[], waiting: (branch: string, version: string) => Promise<string | undefined>, order: (a: string, b: string) => number): Promise<Map<string, string>> {
  const inRun = new Set(work.map(row => row.action.branch)), out = new Map<string, string>();
  for (const { action } of [...work].sort((x, y) => order(y.action.version, x.action.version))) {
    const missing = newer(action.branch, action.version).find(branch => !inRun.has(branch) || out.has(branch)), carrier = missing ? undefined : await waiting(action.branch, action.version);
    if (missing || carrier) out.set(action.branch, carrier ?? missing!);
  }
  return out;
}

/** A dry run keeps the same old PRs apply would keep, from the same calculation. */
export async function dryRunKept(actions: readonly { kind: string; number?: number; carriedBy?: Carried; replacementBranch?: string; replacementBranches?: string[] }[], withheld: ReadonlyMap<string, string>, blocked: ReadonlySet<string>, unmet: (row: { carriedBy?: Carried }) => Promise<string | undefined>): Promise<Kept[]> {
  const rows: Kept[] = [];
  for (const action of actions) if (action.kind === "supersede-pr") {
    const branches = action.replacementBranches ?? [action.replacementBranch!], blockedOne = branches.find(branch => blocked.has(branch)), held = branches.find(branch => withheld.has(branch)), why = blockedOne || held ? undefined : await unmet(action);
    const row: Kept | undefined = blockedOne ? { number: action.number!, replacement: blockedOne, reason: "replacement-blocked" } : held ? { number: action.number!, replacement: withheld.get(held)!, reason: "replacement-changed" } : why ? { number: action.number!, replacement: why, reason: "replacement-changed" } : undefined;
    if (row) { rows.push(row); console.error(`compat publisher: dry run: PR #${row.number} would stay open: ${row.replacement} is blocked, withheld or has no normal check run`); }
  }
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


/** The first carrier (a branch) left unmet by any of the rows, or undefined. */
export async function firstUnmetRow<T>(rows: readonly T[], unmet: (row: T) => Promise<string | undefined>): Promise<string | undefined> {
  for (const row of rows) { const why = await unmet(row); if (why) return why; }
  return undefined;
}

type LivePull = { state: string; branch: string; owner: { head: string } };
/**
 * The live reads behind a carrier: `unchanged` (open, on its branch, at this head in the marker and in the API) and `carrierOwned` (the same, and the publisher's ownership verification
 * of its ref, tree, COMPAT changes and receipts passes). A failed verification or read is unmet; a fatal error (the main branch moved) still ends the run.
 */
export function carrierChecks<P extends LivePull>(io: { read: (number: number) => Promise<Record<string, unknown> | void>; parse: (raw: Record<string, unknown>) => P | undefined; verify: (live: P) => Promise<void>; fatal: (error: unknown) => boolean }) {
  const liveAt = async (number: number, branch: string, head: string): Promise<P | undefined> => {
    const raw = await io.read(number); if (!raw) return undefined;
    const live = io.parse(raw), at = raw.head as { sha?: unknown; ref?: unknown } | undefined;
    return live && live.state === "open" && live.branch === branch && live.owner.head === head && at?.sha === head && at?.ref === branch ? live : undefined;
  };
  return {
    unchanged: async (number: number, branch: string, head: string) => !!await liveAt(number, branch, head),
    carrierOwned: async (number: number, branch: string, head: string) => {
      const live = await liveAt(number, branch, head); if (!live) return false;
      try { await io.verify(live); return true; } catch (error) { if (io.fatal(error)) throw error; return false; }
    },
  };
}
