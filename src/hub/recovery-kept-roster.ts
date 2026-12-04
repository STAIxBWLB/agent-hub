import { isClaudeSessionUuid } from "./claude-state.ts";
import { parseSessionContract, type SessionContract } from "./upgrade-session-contract.ts";

export interface KeptSession {
  peerId: string;
  sessionId: string;
  sessionContract: number;
}

export type KeptRoster = {
  operationId: string;
  sessions: ReadonlyMap<string, KeptSession>;
};

function refusal(peer: string, reason: string): Error {
  return new Error(`kept Claude session ${peer}: ${reason}; run ahub upgrade again to make a new plan`);
}

export function readKeptRoster(
  operationId: string,
  raw: unknown,
  target: unknown,
  source: SessionContract | undefined,
  liveSessionId: (peer: string) => string | undefined,
): KeptRoster {
  const sessions = new Map<string, KeptSession>();
  if (raw === undefined) return { operationId, sessions };
  if (!Array.isArray(raw)) throw refusal("roster", "must be an array of attached sessions");
  const targetContract = parseSessionContract(target);
  for (const value of raw) {
    const peer = value?.peerId;
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3
      || typeof peer !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(peer))
      throw refusal("roster", "contains an invalid peer entry");
    if (sessions.has(peer)) throw refusal(peer, "appears twice");
    const { sessionId, sessionContract } = value;
    if (!isClaudeSessionUuid(sessionId) || liveSessionId(peer) !== sessionId)
      throw refusal(peer, "is not attached with the reported session id");
    if (!source || !targetContract || sessionContract !== source.claude || sessionContract !== targetContract.claude)
      throw refusal(peer, "session contract differs from the source or target release");
    sessions.set(peer, { peerId: peer, sessionId, sessionContract });
  }
  return { operationId, sessions };
}

export function assertKeptRosterCurrent(roster: KeptRoster, liveSessionId: (peer: string) => string | undefined): void {
  for (const { peerId, sessionId } of roster.sessions.values()) {
    if (liveSessionId(peerId) !== sessionId) throw refusal(peerId, "detached or changed its reported session id");
  }
}
