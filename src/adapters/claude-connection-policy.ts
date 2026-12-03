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
