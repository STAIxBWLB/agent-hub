#!/usr/bin/env bun
import { claudePeer as defaultChannelPeer } from "../hub/claude-state.ts";
import { ControlClient } from "../hub/control-client.ts";
import { nativeHookIdentity } from "./facts-hook.ts";
import { START_HOOK_TOTAL_MS, startHookNotice, startHookShows, type StartHookNotice, type StartHookReading } from "./launch-check.ts";

/**
 * #1798 T3: Claude's SessionStart notice. It only reads the hub's check and prints it: it sends no facts request, so it records no native session
 * or turn and turns on no idle, facts or sweep behavior. Total time, process start excluded, is bounded by START_HOOK_TOTAL_MS, clearly below the
 * 5 s timeout of its settings entry. A failure or a timeout is a warning with its next step, never an OK, and the process always exits 0.
 */
function startCheckPayload(notice: StartHookNotice): string {
  return JSON.stringify({ systemMessage: notice.line, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: notice.lines.join("\n") } });
}

async function startCheck(stdin: string, stateDir: string, peer: string, totalMs = START_HOOK_TOTAL_MS): Promise<string | undefined> {
  let source: unknown;
  try { source = (JSON.parse(stdin) as { source?: unknown }).source; } catch { return undefined; }
  if (!startHookShows(source)) return undefined;
  const launchId = nativeHookIdentity(stateDir, peer).nativeLaunchId;
  const read = async (timeoutMs: number): Promise<StartHookReading | undefined> => {
    const hub = await ControlClient.connect(stateDir, { role: "tools", peer, ...(launchId ? { launchId } : {}) }, Math.min(timeoutMs, 1_500));
    try {
      const status = (await hub.request({ t: "status" }, timeoutMs)).status as { hubCheck?: StartHookReading["hubCheck"]; thisLaunch?: unknown } | undefined;
      return { ...(status?.hubCheck ? { hubCheck: status.hubCheck } : {}), ...(typeof status?.thisLaunch === "boolean" ? { thisLaunch: status.thisLaunch } : {}) };
    } finally { hub.close(); }
  };
  return startCheckPayload(await startHookNotice(peer, read, "matched", totalMs));
}

if (import.meta.main) {
  try {
    const stateDir = process.env.AGENTHUB_STATE_DIR;
    const peer = process.env.AGENTHUB_PEER_ID ?? defaultChannelPeer(undefined);
    const out = stateDir ? await startCheck(await Bun.stdin.text(), stateDir, peer) : undefined;
    if (out) console.log(out);
  } catch {
    // A start notice never gets in the way of the session.
  }
  process.exit(0);
}
