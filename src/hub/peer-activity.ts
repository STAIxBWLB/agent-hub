const ACTIVITY_KINDS = ["files", "shell", "network", "hub", "memory", "agents", "model", "unknown"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
/** Last observed activity of one peer, bound to the turn it was observed in (#2274). `turn` is the hub's own open turn id, never a model or session id. */
interface PeerActivity { kind: ActivityKind; since: number; turn: string }

function isActivityKind(value: unknown): value is ActivityKind {
  return typeof value === "string" && (ACTIVITY_KINDS as readonly string[]).includes(value);
}

/**
 * One transient row per peer with an open turn. A row always names the turn it was observed in, and a peer without an
 * open turn has none: an observation that arrives between turns is dropped rather than stored for whichever turn opens
 * next. Privacy suppression lasts through the current turn.
 */
export class PeerActivityTracker {
  private readonly rows = new Map<string, PeerActivity>();
  private readonly hidden = new Set<string>();

  observe(peer: string, kind: unknown, isPrivate: () => boolean, turn: string | undefined, now = Date.now()): void {
    if (kind === undefined) { this.clear(peer); return; }
    if (turn === undefined) { this.rows.delete(peer); return; } // no open turn: nothing to bind the observation to, and the privacy latch stays
    if (!isActivityKind(kind) || this.withheld(peer, isPrivate)) return;
    this.rows.set(peer, { kind, since: now, turn });
  }

  view(peer: string, isPrivate: () => boolean, turn: string | undefined): PeerActivity | undefined {
    if (turn === undefined || !this.rows.has(peer) || this.withheld(peer, isPrivate)) return undefined;
    const row = this.rows.get(peer);
    // A new turn, a reconnect or a late event cannot inherit the row the previous turn left.
    return row?.turn === turn ? row : undefined;
  }

  private withheld(peer: string, isPrivate: () => boolean): boolean {
    if (this.hidden.has(peer)) return true;
    try { if (!isPrivate()) return false; } catch { /* Unknown privacy withholds the row. */ }
    this.hidden.add(peer);
    this.rows.delete(peer);
    return true;
  }

  private clear(peer: string): void {
    this.rows.delete(peer);
    this.hidden.delete(peer);
  }
}
