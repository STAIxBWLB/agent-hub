import { COMPAT, assessVersion, readTrust, type CompatId, type TrustEntry } from "../adapters/compat.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import type { AgentVersionRow } from "../cli/agents.ts";
import type { Task } from "./board-types.ts";
import { HUB, newEnvelope, sanitize, type PeerId } from "./envelope.ts";

/** #843 AC3: an installed gated CLI whose version is not `verified`. Ids, version, state and one receipt path, never output of the CLI. */
export interface DriftedAgent { id: CompatId; version: string; state: "in-line" | "trusted" | "refused"; receipt: string }

/** A version string that is safe to carry in a notice and a marker: what `COMPAT[id].parse` yields for a real CLI. */
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

/**
 * Pure: which rows are drift. A missing executable is not drift (no executable, no version), and a CLI whose
 * version could not be read has no (id, version) to announce, so `unknown` is never drift either.
 */
export function driftedAgents(rows: readonly AgentVersionRow[]): DriftedAgent[] {
  const out: DriftedAgent[] = [];
  for (const row of rows) {
    const { verdict } = row;
    // #1808: an `observe` entry never refuses and never queues a planner notice; the daily watch and `ahub doctor` report it.
    if (!row.executable || verdict.state === "verified" || verdict.state === "unknown" || verdict.state === "observed") continue;
    const version = verdict.version;
    if (!version || !SAFE_VERSION.test(version)) continue;
    out.push({ id: row.id, version, state: verdict.state, receipt: COMPAT[row.id].receipt });
  }
  return out;
}

/**
 * #2141: the probed versions with this machine's trust record as it is now. The record changes between sweeps
 * (`ahub agents trust`), so a kept row is judged again when it and the record disagree. Reads the record once per call.
 */
export function withCurrentTrust(
  drift: readonly DriftedAgent[],
  trusted: readonly TrustEntry[] = readTrust(),
  superseded: (id: CompatId) => boolean = () => false,
): DriftedAgent[] {
  const out: DriftedAgent[] = [];
  for (const agent of drift) {
    if (superseded(agent.id)) continue;
    const isTrusted = trusted.some(entry => entry.id === agent.id && entry.version === agent.version);
    if (isTrusted === (agent.state === "trusted")) { out.push(agent); continue; }
    const { state } = assessVersion(agent.id, agent.version, trusted);
    out.push(state === "trusted" || state === "in-line" || state === "refused" ? { ...agent, state } : agent);
  }
  return out;
}

/** Durable key of one notice: the (id, version) and the planner it was queued for. */
const driftMarker = (agent: Pick<DriftedAgent, "id" | "version">, planner: PeerId): string => `${agent.id}:${agent.version}@${planner}`;

const driftNoticeBody = (agent: DriftedAgent): string =>
  sanitize(`Agent CLI drift: ${agent.id} ${agent.version} ${agent.state}; last receipt ${agent.receipt}`);

// used-by: test/agent-drift.test.ts
export interface DriftDeps {
  /** Read-only preflight. The atomic record below still decides whether to publish. */
  recorded?(marker: string): boolean;
  /** True when the (id, version, planner) marker is new and now recorded (durable: `Board.recordAgentDriftNotice`). */
  record(marker: string): boolean;
  /** Undo a record whose notice could not be queued, so the next sweep tries again. */
  forget(marker: string): void;
  /** The effective planner holders from the settled role map. */
  planners(): readonly PeerId[];
  isRostered(peer: PeerId): boolean;
  /** The subset currently in the bus audience for an explicitly addressed notice. */
  reachable(planners: PeerId[]): PeerId[];
  publish(env: ReturnType<typeof newEnvelope>): PeerId[];
}

/**
 * Queue one notice per (id, version) for each reachable planner, with durable deduplication per recipient.
 * An unreachable planner is left pending until it can receive a notice. A failed publication clears its marker for retry.
 * Returns the number queued.
 */
export function noticeDrift(drift: readonly DriftedAgent[], deps: DriftDeps): number {
  if (!drift.length) return 0;
  const pending = deps.planners().filter(peer =>
    deps.isRostered(peer) && drift.some(agent => !deps.recorded?.(driftMarker(agent, peer))));
  if (!pending.length) return 0;
  const planners = deps.reachable(pending);
  let sent = 0;
  for (const agent of drift) for (const planner of planners) {
    const marker = driftMarker(agent, planner);
    if (!deps.record(marker)) continue;
    try {
      if (!deps.publish(newEnvelope(HUB, driftNoticeBody(agent), { to: [planner], kind: "task" })).includes(planner)) throw new Error("the notice was not queued");
      sent++;
    } catch { deps.forget(marker); }
  }
  return sent;
}

// #2466 T5: one backlog card per upstream CLI. The card is text from our own closed values (ids, versions already accepted by SAFE_VERSION, states, receipt paths), never CLI output or a local path.

/** The upstream CLI of a gated id: its default executable name, so the four Kimi ids are one `kimi`. */
const driftCli = (id: CompatId): string => ((COMPAT[id].probe[0] ?? id).split("/").pop() ?? id).toLowerCase().replace(/[^a-z0-9-]/g, "") || id;
/** The first detail line of a card is its durable key, the second its versions: a repeat sweep and a restart find the same card by them. */
const DRIFT_CARD_KEY = "Agent drift key: ";
const DRIFT_CARD_VERSIONS = "Agent drift versions: ";
/** The tracking issue the daily compatibility run reports to; the card points there for the CI result. */
const DRIFT_TRACKING_ISSUE = 888;
interface DriftCardDraft { cli: string; versions: string; title: string; detail: string }

/** Pure: the cards the current drift asks for, one per CLI in name order, each naming its ids with version, state and last receipt. */
export function driftCards(drift: readonly DriftedAgent[]): DriftCardDraft[] {
  const byCli = new Map<string, DriftedAgent[]>();
  for (const agent of drift) byCli.set(driftCli(agent.id), [...byCli.get(driftCli(agent.id)) ?? [], agent]);
  return [...byCli].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([cli, agents]) => {
    const rows = [...agents].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const versions = rows.map(agent => `${agent.id}=${agent.version}`).join(",");
    const newest = [...new Set(rows.map(agent => agent.version))].join(", ");
    const lines = rows.map(agent => `- ${agent.id} ${agent.version} ${agent.state}; last receipt ${agent.receipt}`);
    const detail = sanitize([`${DRIFT_CARD_KEY}${cli}`, `${DRIFT_CARD_VERSIONS}${versions}`,
      `The installed ${cli} CLI is on a version that is not verified. Ids, state and the receipt to repeat:`, ...lines,
      `The CI result of the daily compatibility run is on issue #${DRIFT_TRACKING_ISSUE}. This backlog card is a proposal: it starts, assigns and accepts nothing, and changes no trust. Repeat the receipt, then the person decides whether to trust the version.`].join("\n"));
    return { cli, versions, title: sanitize(`Agent CLI drift: ${cli} ${newest}`), detail };
  });
}

/** The card a task is, when the hub filed it for drift: a plan card whose first history entry is the hub's and whose detail starts with the key lines. */
export function driftCardOf(task: Pick<Task, "class" | "detail" | "history">): { cli: string; versions: string } | undefined {
  if (task.class !== "plan" || task.history[0]?.by !== HUB) return undefined;
  const [key, versions] = (task.detail ?? "").split("\n");
  const cli = key?.startsWith(DRIFT_CARD_KEY) ? key.slice(DRIFT_CARD_KEY.length) : undefined;
  if (!cli || !/^[a-z0-9-]{1,32}$/.test(cli) || !versions?.startsWith(DRIFT_CARD_VERSIONS)) return undefined;
  return { cli, versions: versions.slice(DRIFT_CARD_VERSIONS.length) };
}

/** Nobody has started it: still in the backlog with no owner, reviewer or reservation, and only the hub ever wrote to it. A person or planner touch makes it theirs. */
export function driftCardUntouched(task: Pick<Task, "state" | "owner" | "reviewer" | "reserved" | "draft" | "history">): boolean {
  return task.state === "backlog" && !task.owner && !task.reviewer && task.reserved == null && !task.draft && task.history.every(entry => entry.by === HUB);
}

/** CLIs this sweep could not judge: an installed executable whose version did not read, or read as text a notice may not carry. Their cards are left as they are (#2466), never filed, updated or withdrawn on a guess. */
export function unsettledClis(rows: readonly AgentVersionRow[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const row of rows) {
    if (!row.executable || row.verdict.state === "verified" || row.verdict.state === "observed") continue;
    const version = row.verdict.version;
    if (row.verdict.state === "unknown" || !version || !SAFE_VERSION.test(version)) out.add(driftCli(row.id));
  }
  return out;
}

/** Why a drift card sync failed, as one closed word for the log. The error's own text is never used: it may carry a path or a card's words. */
export function driftSyncCause(error: unknown, bus: { storageError?: string; isRecoveryHeld: boolean }): "refused" | "storage" | "recovery" | "unexpected" {
  // A hold comes first: Tasks.cancel refuses with a typed refusal for a storage or recovery hold, and the log must name the hold, not the refusal.
  return bus.storageError ? "storage" : bus.isRecoveryHeld ? "recovery" : error instanceof PreEffectToolRefusal ? "refused" : "unexpected";
}

/** The one log line for a failed card sync: a closed cause word and a step that applies to the board, where the card write happens (`ahub agents` reads versions only). */
export function driftSyncLogLine(cause: ReturnType<typeof driftSyncCause>): string {
  return `agent CLI drift card sync failed (${cause}); the notice is unchanged and the next sweep tries again. Check ahub status, then ahub board`;
}
