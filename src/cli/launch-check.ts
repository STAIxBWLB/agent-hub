import type { HubCheck } from "../hub/hub-check.ts";
import { HUB_CHECK_UNAVAILABLE, renderHubCheck, renderHubCheckUnavailable } from "../hub/hub-check.ts";

/**
 * #1798 T3: the pre-launch and in-session surfaces render the one hub check the daemon returned in its status reply. Nothing here
 * recomputes a link state or the expected link (`expectedHubLink` stays the only rule). A row carries ids, states, counts and commands.
 */

/** One total bound for a launch-time read: connect, request and any retry share it. A slow or silent hub costs at most this long. */
const LAUNCH_CHECK_TOTAL_MS = 3_000;

/** One connection attempt (no retry, no instance check, no retry message) that gives up after `timeoutMs`. */
export interface LaunchCheckClient { request(msg: { t: "status" }, timeoutMs?: number): Promise<{ status?: { hubCheck?: HubCheck } } | undefined>; close(): void }
export type LaunchCheckConnect = (timeoutMs: number) => Promise<LaunchCheckClient>;

/**
 * Read the check once under one total deadline: connecting gets the time left, the status request gets what is left after that. At the
 * deadline any open client is closed, and a connection that opens late is closed at once with no request sent. It never throws and leaves
 * no timer or socket behind, so nothing of it can outlive the launch it precedes.
 */
export async function readLaunchCheck(connectOnce: LaunchCheckConnect, totalMs = LAUNCH_CHECK_TOTAL_MS): Promise<HubCheck | undefined> {
  const deadline = Date.now() + totalMs;
  let expired = false;
  let open: LaunchCheckClient | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closeOpen = () => { const client = open; open = undefined; try { client?.close(); } catch { /* already closed */ } };
  const attempt = (async (): Promise<HubCheck | undefined> => {
    const client = await connectOnce(Math.max(1, deadline - Date.now()));
    if (expired) { try { client.close(); } catch { /* already closed */ } return undefined; }
    open = client;
    const reply = await client.request({ t: "status" }, Math.max(1, deadline - Date.now()));
    const check = reply?.status?.hubCheck;
    return check && Array.isArray(check.peers) ? check : undefined;
  })().catch(() => undefined);
  try {
    return await Promise.race([attempt, new Promise<undefined>(resolve => { timer = setTimeout(() => { expired = true; closeOpen(); resolve(undefined); }, totalMs); })]);
  } catch { return undefined; }
  finally { if (timer) clearTimeout(timer); closeOpen(); }
}

/**
 * The lines to print for one peer before it launches. The peer has not attached, so its own row is never shown as OK: a row that reads
 * offline is `⚠ ... not attached yet` with the command that fixes it. An unanswered read is one warning with `ahub status` as the next step.
 */
function renderLaunchCheck(check: HubCheck | undefined, peer: string): string[] {
  if (!check) return renderHubCheckUnavailable(HUB_CHECK_UNAVAILABLE);
  const row = check.peers.find(item => item.id === peer);
  const lines = renderHubCheck(check, row ? [peer] : []).filter((line, index) => index === 0 || line.trim().length > 0);
  if (!row) return [lines[0]!, `  ⚠ ${peer}: not attached yet; next: ahub ${peer}`];
  if (row.ok && row.observed === "offline") return [lines[0]!, `  ⚠ ${peer}: not attached yet${row.queued ? `, ${row.queued} queued` : ""}; next: ${row.nextStep ?? `ahub ${peer}`}`];
  return lines;
}

/**
 * The next step for a Claude launch whose final argv the channel classifier refused. `position` is the rejected argv index, undefined when
 * the command was too long or held control characters. The classifier itself is unchanged; this only words the advice by cause.
 */
export function claudeArgvNextStep(args: readonly string[], position: number | undefined): string {
  const generated = `Try ahub claude --session-id "$(uuidgen | tr 'A-Z' 'a-z')"`;
  if (position === undefined) return "Shorten the arguments passed to ahub claude (long command lines and control characters are not attested), then run it again.";
  const flagged = args.find(arg => arg === "-p" || arg === "--print" || arg.startsWith("--print=") || arg === "--output-format" || arg.startsWith("--output-format="));
  if (flagged !== undefined) return `${flagged} runs Claude without its channel, so no hub link can attach; start it without ${flagged.split("=")[0]} to get an interactive session.`;
  return `${generated} and report it on #1798`;
}

/** The reply of one status read, as the hook sees it: the hub's check and, for a Claude tools connection, the display hint. */
export interface StartHookReading { hubCheck?: HubCheck; thisLaunch?: boolean }

/** A check that must stay clearly below the hook entry's own timeout, process start included. */
export const START_HOOK_TOTAL_MS = 2_500;
/** The timeout registered for the start entry; the total above must stay under it with room for the process to start. */
export const START_HOOK_TIMEOUT_S = 5;
const POLL_MS = 300;

export interface StartHookNotice {
  /** One line for the person (`systemMessage`). */
  line: string;
  /** More lines for the model (`additionalContext`); the same facts, no more. */
  lines: string[];
  /** Whether the notice reports a healthy link. Only a verified, healthy Claude link is true. */
  ok: boolean;
}

/** Startup and resume only: a clear or a compact is not a new session start. */
export function startHookShows(source: unknown): boolean {
  return source === "startup" || source === "resume";
}

type Read = (timeoutMs: number) => Promise<StartHookReading | undefined>;
/**
 * Whether the daemon can say that the attached link belongs to the session that runs the hook. `matched`: it can (a Claude channel carries the launch
 * id, so the reading has `thisLaunch`). `unmatched`: it cannot (a pull-only link carries no launch identity), so an OK row gets a neutral line.
 */
type SessionMatch = "matched" | "unmatched";

/**
 * Read until this peer's link is judged, within one total deadline that covers every attempt. Claude: OK only when `thisLaunch` is true and the row is
 * OK in the same reply; `thisLaunch` false keeps waiting, then ends `pending`; a missing field is "could not be verified", never OK. agy has no such
 * field, so an OK row gets a neutral line. Nothing here computes a link state: it picks words for the row the daemon returned.
 */
export async function startHookNotice(peer: string, read: Read, session: SessionMatch, totalMs = START_HOOK_TOTAL_MS, now: () => number = Date.now, sleep: (ms: number) => Promise<unknown> = ms => Bun.sleep(ms)): Promise<StartHookNotice> {
  const deadline = now() + totalMs;
  let last: StartHookReading | undefined;
  for (;;) {
    const left = deadline - now();
    if (left <= 0) break;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      last = await Promise.race([read(left).catch(() => undefined), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), left); })]) ?? last;
    } finally { if (timer) clearTimeout(timer); }
    const row = last?.hubCheck?.peers.find(item => item.id === peer);
    const settled = row !== undefined && row.observed !== "offline" && row.observed !== "pending" && (session === "unmatched" || last?.thisLaunch !== false);
    if (settled) break;
    if (deadline - now() <= POLL_MS) break;
    await sleep(POLL_MS);
  }
  return startHookWords(peer, last, session);
}

function startHookWords(peer: string, reading: StartHookReading | undefined, session: SessionMatch): StartHookNotice {
  const check = reading?.hubCheck;
  const row = check?.peers.find(item => item.id === peer);
  const head = check ? `Hub check (agent-hub ${check.version})` : "Hub check";
  const warn = (text: string): StartHookNotice => ({ line: `${head}: ⚠ ${text}`, lines: [`${head}: ⚠ ${text}`], ok: false });
  if (!check || !row) return warn(`${peer}: the check could not be read from the hub; next: ahub status`);
  const queued = row.queued ? `, ${row.queued} queued` : "";
  if (!row.ok) return warn(`${peer}: ${row.observed}${row.cause ? `, ${row.cause}` : ""}${queued}${row.nextStep ? `; next: ${row.nextStep}` : ""}`);
  if (row.observed === "offline" || row.observed === "pending") return warn(`${peer}: pending, not attached yet${queued}; next: ${row.nextStep ?? `ahub status`}`);
  if (session === "unmatched") {
    const text = `${peer}: ${row.observed} link attached; cannot confirm it belongs to this session${queued}`;
    return { line: `${head}: ${text}`, lines: [`${head}: ${text}`], ok: false };
  }
  if (reading?.thisLaunch === undefined) return warn(`${peer}: this session's link could not be verified${queued}; next: ahub status`);
  if (reading.thisLaunch === false) return warn(`${peer}: pending, this session has not attached yet${queued}; next: ahub status`);
  const text = `✓ ${peer}: ${row.observed}${queued}`;
  return { line: `${head}: ${text}`, lines: [`${head}: ${text}`], ok: true };
}

/**
 * Pre-launch print from a status snapshot the wrapper already read for this launch (no second read). A snapshot without the check (an older hub)
 * prints the unavailable warning, never an OK. Stderr, so a wrapper's own stdout stays what it was.
 */
export function printLaunchCheck(snapshot: { hubCheck?: HubCheck } | HubCheck | undefined, peer: string, write?: (line: string) => void): void {
  const candidate = snapshot && "peers" in snapshot ? snapshot : (snapshot as { hubCheck?: HubCheck } | undefined)?.hubCheck;
  const check = candidate && Array.isArray(candidate.peers) ? candidate : undefined;
  if (write) { for (const line of renderLaunchCheck(check, peer)) write(line); return; }
  for (const line of renderLaunchCheck(check, peer)) console.error(line);
}
