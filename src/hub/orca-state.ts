/**
 * #1811 T2: a peer whose delivery stays unaccepted in an Orca pane may be waiting for the person at a prompt. The hub asks
 * Orca for that pane's state with one bounded read of a public command and shows `blocked` or `waiting` as an Attention item.
 * It reads only (`orca agent list --json --worktree id:<worktree id>`) and never answers the prompt.
 *
 * Shape verified on Orca 1.4.283 (docs/verification/2026-12-01-1811-orca-agent-list.md): `result.agents[]` rows carry `paneKey`
 * (the pane's `tabId:leafId`), `state` (`working`, `blocked`, `waiting` or `done`) and `worktreeId`; the `--worktree` selector
 * takes `id:<worktreeId>`, which the launch record holds.
 */

type OrcaPaneState = "blocked" | "waiting";
interface OrcaRead { status: number; stdout: string }
/** Runs the Orca CLI with `argv`; rejects or answers a nonzero status when it cannot. Replaced in tests. */
type OrcaAgentRunner = (argv: readonly string[], boundMs: number) => Promise<OrcaRead>;
interface WatchedPane { handle: string; paneKey: string; worktreeId: string }
interface BlockedPane { peer: string; handle: string; state: OrcaPaneState; since: number }

/** How long a delivery stays unaccepted before the pane is asked, the bound of one read, and the least gap between two reads for a peer. */
const PANE_UNACCEPTED_MS = 120_000;
const PANE_READ_BOUND_MS = 5_000;
const PANE_READ_GAP_MS = 60_000;

/** The state of the agent in `paneKey`, or undefined when the answer has no such row or is not the shape read here. */
function paneStateOf(stdout: string, paneKey: string): OrcaPaneState | "other" | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return undefined; }
  const result = (value as { result?: { agents?: unknown } } | null)?.result;
  if (!result || !Array.isArray(result.agents)) return undefined;
  const rows = result.agents.filter((row): row is { paneKey: string; state?: unknown } => !!row && typeof row === "object" && (row as { paneKey?: unknown }).paneKey === paneKey);
  if (rows.length !== 1) return undefined; // none or ambiguous: Orca does not say
  const state = rows[0]!.state;
  return state === "blocked" || state === "waiting" ? state : "other";
}

/** The default runner: the public CLI, killed at the bound, never run when its executable is not on the path. */
export function orcaAgentRunner(executable: () => string): OrcaAgentRunner {
  return async (argv, boundMs) => {
    const bin = executable();
    if (!Bun.which(bin)) throw new Error("orca is not on the path");
    const child = Bun.spawn([bin, ...argv], { stdout: "pipe", stderr: "ignore" });
    // The bound covers the output too: a killed process whose child keeps the pipe open must not hold the read.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => { timer = setTimeout(() => { child.kill(); reject(new Error("orca read timed out")); }, boundMs); });
    try { return await Promise.race([Promise.all([child.stdout.text(), child.exited]).then(([stdout, status]) => ({ stdout, status })), bound]); }
    finally { clearTimeout(timer); }
  };
}

export class OrcaPaneWatch {
  private readonly lastRead = new Map<string, number>();
  private readonly blockedBy = new Map<string, BlockedPane>();
  private readonly reading = new Set<string>();
  constructor(private readonly options: { run: OrcaAgentRunner; now?: () => number; unacceptedMs?: number; boundMs?: number; gapMs?: number }) {}

  /** Whether a delivery queued at `oldestUnacceptedAt` has waited long enough to ask Orca about its pane; the daemon checks it before it reads a launch record. */
  due(oldestUnacceptedAt: number | undefined): boolean {
    return oldestUnacceptedAt !== undefined && (this.options.now ?? Date.now)() - oldestUnacceptedAt >= (this.options.unacceptedMs ?? PANE_UNACCEPTED_MS);
  }

  /** The panes that wait for the person now, one per peer. */
  blocked(): BlockedPane[] { return [...this.blockedBy.values()]; }

  /**
   * One peer: `oldestUnacceptedAt` is when its oldest delivery was queued (undefined when none waits) and `pane` its recorded
   * Orca pane (undefined when it has none, which is never read). Settles to nothing on an error, a timeout or any other state.
   */
  async check(peer: string, oldestUnacceptedAt: number | undefined, pane: WatchedPane | undefined): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    if (!pane || oldestUnacceptedAt === undefined || now - oldestUnacceptedAt < (this.options.unacceptedMs ?? PANE_UNACCEPTED_MS)) { this.blockedBy.delete(peer); return; }
    const last = this.lastRead.get(peer);
    if (this.reading.has(peer) || last !== undefined && now - last < (this.options.gapMs ?? PANE_READ_GAP_MS)) return; // keep what the last read said
    this.lastRead.set(peer, now);
    this.reading.add(peer);
    try {
      const answer = await this.options.run(["agent", "list", "--json", "--worktree", `id:${pane.worktreeId}`], this.options.boundMs ?? PANE_READ_BOUND_MS);
      const state = answer.status === 0 ? paneStateOf(answer.stdout, pane.paneKey) : undefined;
      if (state === "blocked" || state === "waiting") {
        const was = this.blockedBy.get(peer);
        this.blockedBy.set(peer, { peer, handle: pane.handle, state, since: was && was.state === state ? was.since : now });
      } else this.blockedBy.delete(peer);
    } catch { this.blockedBy.delete(peer); }
    finally { this.reading.delete(peer); }
  }
}
