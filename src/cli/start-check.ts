import { ControlClient } from "../hub/control-client.ts";
import { START_HOOK_TOTAL_MS, cleanLine, startHookNotice, startHookShows, type StartHookNotice, type StartHookReading } from "./launch-check.ts";

/**
 * #1798 T3: Claude's SessionStart notice, run by `facts-hook.ts` when `AGENTHUB_HOOK_PURPOSE` is exactly `start-check`. It only reads the hub's check and
 * returns the document to print: it sends no facts request, so it records no native session or turn and turns on no idle, facts or sweep behavior. It has no
 * main block and does not import `facts-hook.ts`. Its total time is bounded by START_HOOK_TOTAL_MS, clearly below the 5 s timeout of its settings entry. A
 * failure or a timeout is the warning payload itself (the caller's outer catch prints nothing), never an OK.
 */
function startCheckPayload(notice: StartHookNotice): object {
  // Each line is cleaned before it is joined, so a control code or a line break from the daemon cannot add a line or move the cursor.
  return { systemMessage: cleanLine(notice.line), hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: notice.lines.map(cleanLine).join("\n") } };
}

/** The hook's stdout document for one SessionStart input, or undefined for a source that is not a start (clear, compact) or unreadable input. */
export async function startCheck(stdin: string, stateDir: string, peer: string, launchId: string | undefined, totalMs = START_HOOK_TOTAL_MS): Promise<object | undefined> {
  let source: unknown;
  try { source = (JSON.parse(stdin) as { source?: unknown }).source; } catch { return undefined; }
  if (!startHookShows(source)) return undefined;
  const read = async (timeoutMs: number): Promise<StartHookReading | undefined> => {
    const hub = await ControlClient.connect(stateDir, { role: "tools", peer, ...(launchId ? { launchId } : {}) }, Math.min(timeoutMs, 1_500));
    try {
      const status = (await hub.request({ t: "status" }, timeoutMs)).status as { hubCheck?: StartHookReading["hubCheck"]; thisLaunch?: unknown } | undefined;
      return { ...(status?.hubCheck ? { hubCheck: status.hubCheck } : {}), ...(typeof status?.thisLaunch === "boolean" ? { thisLaunch: status.thisLaunch } : {}) };
    } finally { hub.close(); }
  };
  return startCheckPayload(await startHookNotice(peer, read, totalMs));
}
