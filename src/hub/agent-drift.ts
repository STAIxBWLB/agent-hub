import { COMPAT, assessVersion, readTrust, type CompatId, type TrustEntry } from "../adapters/compat.ts";
import type { AgentVersionRow } from "../cli/agents.ts";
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
  const rostered = deps.planners().filter(peer => deps.isRostered(peer));
  if (!rostered.length) return 0;
  const planners = deps.reachable(rostered);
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
