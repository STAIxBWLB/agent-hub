// Shared display and retry policy for the bridge and the socket relay.
export const WIRE_MISMATCH_RETRY_MS = 5 * 60_000;
export const WIRE_MISMATCH_CLOSE = 4426;
export const HELD_CLOSE = 4000;
export const WIRE_MISMATCH_REASON = "wire version mismatch with the running hub; this session retries every 5 minutes. Check the project hub with ahub status. If the hub upgrade does not restore compatibility, run ahub setup and restart this session.";

const MAX_RECONNECT_DELAY_MS = 30_000;

export function claudeReconnectDelay(attempt: number): number {
  return Math.min(1000 * 2 ** Math.max(attempt, 0), MAX_RECONNECT_DELAY_MS);
}

export function claudeTerminalClose(code: number | undefined, peer: string): string | undefined {
  switch (code) {
    case 4401: return "the hub refused the control token";
    case 4404: return "the hub belongs to a different project or instance; restart this session from the intended project";
    case 4403: return `the hub refused "${peer}": the id is reserved or malformed, or this process is not an owned launch of that peer (start it with ahub jcode)`;
    case 4405: return "detached by the person";
    case 4409: return `the peer id "${peer}" is taken by a hub-managed adapter`;
    case 4430: return "this Claude launch ended; start a new session with ahub claude, or use a plain session with hub_inbox";
    default: return undefined;
  }
}

export function claudeHeldReason(peer: string): string {
  return `another session is attached to the hub as "${peer}"; this one is standing by and takes the peer back when that session leaves`;
}

export function claudeOfflineText(peer: string, reason?: string): string {
  return reason === "detached by the person"
    ? `detached by the person; this session no longer acts as ${peer}. Stop here and tell the person. If they want this session back, start a fresh ahub claude.`
    : reason ?? "hub is not running for this project (start it with: ahub up).";
}

/** How long a tool call waits for the hub to come back while it is being replaced (#1807 T4). */
export const GAP_HOLD_MS = 30_000;

export function claudeGapText(peer: string): string {
  return `the hub for this project is being replaced (upgrade or restart); this call was not run for ${peer}. Retry it; if it keeps failing, check ahub status.`;
}

/**
 * Calls held while a connection that was served is re-established. `release` hands the held items back in arrival
 * order, `expire` runs for an item that waited the whole hold. Nothing is held past `max` items, and a held item was
 * never written to a socket, so it is safe to run later.
 */
export function createGapHold<T>(options: { holdMs?: number; expire: (item: T) => void }) {
  const held: { item: T; timer: ReturnType<typeof setTimeout> }[] = [];
  return {
    get size() { return held.length; },
    add(item: T, room: number): boolean {
      if (held.length >= room) return false;
      const entry = { item, timer: setTimeout(() => { held.splice(held.indexOf(entry), 1); options.expire(item); }, options.holdMs ?? GAP_HOLD_MS) };
      held.push(entry);
      return true;
    },
    release(): T[] {
      const items = held.splice(0).map(entry => { clearTimeout(entry.timer); return entry.item; });
      return items;
    },
  };
}
