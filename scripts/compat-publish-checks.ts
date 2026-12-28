import type { Carrier, CompatPublishAction, CompatPublishPlan, HeldRelease, MemberCarriers } from "./compat-publish.ts";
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

/** Select one verified PR per omitted member. Pin only its identity for the rest of this run.
 * Repeat the live reads at every use, including right before the supersede note. */
export async function firstUnmetCarrier(carriedBy: MemberCarriers[] | undefined, headOf: (number: number) => string | undefined,
  unchanged: (number: number, branch: string, head: string) => Promise<boolean>, checked: (head: string) => Promise<boolean>,
  owned: (number: number, branch: string, head: string) => Promise<boolean>, selected: Map<MemberCarriers, Carrier>): Promise<string | undefined> {
  for (const member of carriedBy ?? []) {
    const bound = selected.get(member);
    let found = false;
    for (const c of bound ? [bound] : member.choices) {
      const head = headOf(c.number);
      if (!head || !await unchanged(c.number, c.branch, head) || !await checked(head) || !await owned(c.number, c.branch, head)) continue;
      selected.set(member, c);
      found = true;
      break;
    }
    if (!found) return (bound ?? member.choices[0]!).branch;
  }
  return undefined;
}

export type ManualBlock = Carrier & { ids: string[] };
type Kept = { number: number; replacement: string; reason: "replacement-changed" | "replacement-blocked"; blockedBy?: number; affectedIds?: string[] };
export function blockedReplacement(number: number, branch: string, manual: ReadonlyMap<string, ManualBlock>): Kept {
  const blocker = manual.get(branch);
  return { number, replacement: blocker?.branch ?? branch, reason: "replacement-blocked", ...(blocker ? { blockedBy: blocker.number, affectedIds: blocker.ids } : {}) };
}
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

/** Both read-only modes report the same holds as apply without attempting a write. */
export async function dryRunKept<T>(
  actions: readonly { kind: string; number?: number; carriedBy?: T[]; replacementBranch?: string; replacementBranches?: string[] }[], withheld: ReadonlyMap<string, string>, blocked: ReadonlySet<string>, unmet: (row: { carriedBy?: T[] }) => Promise<string | undefined>,
  manual: ReadonlyMap<string, ManualBlock> = new Map(), mode = "dry run"): Promise<Kept[]> {
  const rows: Kept[] = [];
  for (const action of actions) if (action.kind === "supersede-pr") {
    const branches = action.replacementBranches ?? [action.replacementBranch!];
    const blockedOne = branches.find(branch => blocked.has(branch)), held = branches.find(branch => withheld.has(branch));
    const why = blockedOne ? undefined : held ? withheld.get(held) : await unmet(action);
    const row: Kept | undefined = blockedOne ? blockedReplacement(action.number!, blockedOne, manual)
      : why ? { number: action.number!, replacement: why, reason: "replacement-changed" } : undefined;
    if (row) {
      rows.push(row);
      console.error(`compat publisher: ${mode}: PR #${row.number} would stay open: ${row.replacement} is blocked, withheld or has no normal check run`);
    }
  }
  return rows;
}

const publishes = (row: CompatPublishAction) => row.kind === "create-pr" || row.kind === "update-pr" || row.kind === "create-group-pr" || row.kind === "update-group-pr";
/** #2473 E1: when one replacement of an old PR is blocked, its same-release replacements are not opened either: the old PR stays and one release never has two open PRs. */
export function blockSiblings(actions: readonly CompatPublishAction[], blocked: Set<string>, work: { action: unknown }[], manual: Map<string, ManualBlock>): void {
  for (const action of actions) if (action.kind === "supersede-pr") {
    const branches = action.replacementBranches ?? [action.replacementBranch];
    if (!branches.some(branch => blocked.has(branch))) continue;
    const cause = branches.map(branch => manual.get(branch)).find(row => row !== undefined);
    for (const branch of branches) {
      const same = actions.find(row => publishes(row) && "branch" in row && row.branch === branch && row.version === action.version);
      if (!same) continue;
      if (cause && !blocked.has(branch)) {
        const affected = "ids" in same ? same.ids : [same.id];
        manual.set(branch, { ...cause, ids: [...new Set([...affected, ...cause.ids])] });
      }
      blocked.add(branch);
      const at = work.findIndex(row => row.action === same);
      if (at >= 0) work.splice(at, 1);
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

export interface CompatPublisherResult {
  reviewBranches?: number[];
  wrote?: boolean;
  dryRun: boolean;
  sourceBaseSha: string;
  actions: CompatPublishPlan["actions"];
  pullRequests: { number: number; head: string; id: string; version: string }[];
  skipped?: { number: number; id: string; version: string; state: "merged" | "closed" }[];
  blocked?: { number: number; id: string; ids?: string[]; version: string; heldBy?: { id: string; version: string }; refusal: "manual-head" }[];
  /** The live plan wants a member set preparation did not bundle. */
  refused?: { ids: string[]; version: string; refusal: "bundle-plan" }[];
  /** Only the tracker can be written when the pull inventory is unknown. */
  withheld?: "pull-inventory-unknown";
  inventorySource?: "watch" | "live";
  held?: HeldRelease[];
  kept?: Kept[];
}

/** One line per withheld or refused write, for the tracker. A clean run returns the empty string, so its tracker body is unchanged. */
export function publicationNotes(result: Pick<CompatPublisherResult, "withheld" | "inventorySource" | "blocked" | "refused" | "held" | "kept" | "reviewBranches">): string {
  const lines = [
    ...(result.reviewBranches ?? []).map(number => `Source review PR #${number} has a manual commit. The publisher left the branch unchanged.`),
    ...(result.blocked ?? []).map(row => `Publication of ${row.ids?.join("+") ?? row.id} ${row.version} is blocked by the manually changed head of PR #${row.number}. Inspect that PR before retrying.`),
    ...(result.withheld ? [`Pull-request writes were withheld because the ${result.inventorySource ? result.inventorySource + " " : ""}pull request inventory could not be read in full (pull-inventory-unknown); any rows below are the last available evidence, so check the pull inventory before rerunning.`] : []),
    ...(result.refused ?? []).map(row => `Pull-request write refused for ${row.ids.join("+")} ${row.version} (${row.refusal}): the live state changed since preparation; the next run prepares it.`),
    ...(result.held ?? []).map(row => `Old PR #${row.number} (${row.version}) kept open and no smaller same-release PR opened: ${row.members.join(", ")} has no replacement and no explicit cause in this run (candidate row absent).`),
    ...(result.kept ?? []).map(row => row.blockedBy
      ? `Old PR #${row.number} kept open, no note added (${row.reason}). PR #${row.blockedBy} on ${row.replacement} blocks ${row.affectedIds?.join("+")}.`
      : `Old PR #${row.number} kept open, no note added (${row.reason}): replacement ${row.replacement} is blocked or no longer the PR this run published.`),
  ];
  return lines.length ? `\n${lines.join("\n")}\n` : "";
}
