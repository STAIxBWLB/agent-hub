import type { HubCheck } from "../hub/hub-check.ts";
import { HUB_CHECK_UNAVAILABLE, expectedHubLink, renderHubCheck, renderHubCheckUnavailable } from "../hub/hub-check.ts";
import type { AdapterDefinition, StartForm } from "../adapters/registry-types.ts";
import { plain } from "./warn-line.ts";

/**
 * #1798 T3: the pre-launch and in-session surfaces render the one hub check the daemon returned in its status reply. Nothing here
 * recomputes a link state or the expected link (`expectedHubLink` stays the only rule). A row carries ids, states, counts and commands.
 */

/** One total bound for a launch-time read: connect, request and any retry share it. A slow or silent hub costs at most this long. */
const LAUNCH_CHECK_TOTAL_MS = 3_000;

/** One connection attempt (no retry, no instance check, no retry message) that gives up after `timeoutMs`. */
interface LaunchCheckClient { request(msg: { t: "status" }, timeoutMs?: number): Promise<{ status?: { hubCheck?: HubCheck } } | undefined>; close(): void }
type LaunchCheckConnect = (timeoutMs: number) => Promise<LaunchCheckClient>;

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

/** A daemon-supplied line cleaned for a terminal or a hook document: no control codes, and no line break that could add a line. */
export function cleanLine(line: string): string { return plain(line.replace(/[\r\n]+/g, " ")); }

/**
 * The lines to print for one peer before it launches. The agent has not started, so nothing here is an OK or a warning about it: one neutral line says it is
 * starting, with its expected link (from its row, else the shared rule for this definition and form), its queued count and `ahub status` to check after it
 * starts. A row that is not offline adds its state, labelled as the state before this launch, without its mark or next step. A check that could not be read
 * is the only warning, with its next step.
 */
function renderLaunchCheck(check: HubCheck | undefined, peer: string, definition: Pick<AdapterDefinition, "transport" | "attach"> | undefined, form: StartForm): string[] {
  if (!check) return renderHubCheckUnavailable(HUB_CHECK_UNAVAILABLE);
  const row = check.peers.find(item => item.id === peer);
  const expected = row?.expected ?? expectedHubLink(definition, form);
  const lines = [renderHubCheck(check, [])[0]!, `  ${peer}: starting, expected link ${expected}, ${row ? `${row.queued} queued` : "queue unknown"}; check again after it starts: ahub status`];
  if (row && row.observed !== "offline") lines.push(`  state before this launch: ${row.observed}${row.cause ? `, ${row.cause}` : ""}`);
  return lines;
}

/** The words the classifier rejects exactly (`DISABLING` in claude-channel-evidence.ts), printed only by these fixed names. */
const FIXED_WORDS = new Set(["--background", "--detach", "--daemon", "daemon", "bg", "bg-spare"]);
/** A fixed name for a rejected token, never the token itself: a prompt word or the text after `=` must not reach the check line (AC5). */
function fixedName(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  if (token.startsWith("-p")) return "-p";
  for (const flag of ["--print", "--output-format", "--dangerously-load-development-channels"]) if (token.startsWith(flag)) return flag;
  return FIXED_WORDS.has(token) ? token : undefined;
}

/**
 * The next step for a Claude launch whose final argv the channel classifier refused. `command` is the same flattened command the classifier read
 * (`[cmd, ...args].join(" ")`) and `position` the index it rejected, undefined when the command was too long or held control characters.
 * The classifier itself is unchanged; this words the advice by the one rejected token and prints only a fixed name for it.
 */
export function claudeArgvNextStep(command: string, position: number | undefined): string {
  if (position === undefined) return "Shorten the arguments passed to ahub claude (long command lines and control characters are not attested), then run it again.";
  if (position <= 2) return `Try ahub claude --session-id "$(uuidgen | tr 'A-Z' 'a-z')" and report it on #1798`;
  const name = fixedName(command.trim().split(/\s+/)[position]);
  if (name === undefined) return "Remove the argument at that position, or start ahub claude without your prompt and type it in the session; the channel is not attested while it is there.";
  return `${name} runs Claude without its channel or changes which channels load, so no hub link can attach; start without ${name}, and if it is a word in your prompt, start ahub claude without the prompt and type it in the session.`;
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
 * Read until this peer's link is judged, within one total deadline that covers every attempt. Claude: OK only when `thisLaunch` is true and the row is
 * OK in the same reply; `thisLaunch` false keeps waiting, then ends `pending`; a missing field is "could not be verified", never OK. Nothing here computes a link state: it picks words for the row the daemon returned.
 */
export async function startHookNotice(peer: string, read: Read, totalMs = START_HOOK_TOTAL_MS, now: () => number = Date.now, sleep: (ms: number) => Promise<unknown> = ms => Bun.sleep(ms)): Promise<StartHookNotice> {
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
    const settled = row !== undefined && row.observed !== "offline" && row.observed !== "pending" && last?.thisLaunch !== false;
    if (settled) break;
    if (deadline - now() <= POLL_MS) break;
    await sleep(POLL_MS);
  }
  return startHookWords(peer, last);
}

function startHookWords(peer: string, reading: StartHookReading | undefined): StartHookNotice {
  const check = reading?.hubCheck;
  const row = check?.peers.find(item => item.id === peer);
  const head = check ? `Hub check (agent-hub ${check.version})` : "Hub check";
  const warn = (text: string): StartHookNotice => ({ line: `${head}: ⚠ ${text}`, lines: [`${head}: ⚠ ${text}`], ok: false });
  if (!check || !row) return warn(`${peer}: the check could not be read from the hub; next: ahub status`);
  const queued = row.queued ? `, ${row.queued} queued` : "";
  if (!row.ok) return warn(`${peer}: ${row.observed}${row.cause ? `, ${row.cause}` : ""}${queued}${row.nextStep ? `; next: ${row.nextStep}` : ""}`);
  if (row.observed === "offline" || row.observed === "pending") return warn(`${peer}: pending, not attached yet${queued}; next: ${row.nextStep ?? `ahub status`}`);
  if (reading?.thisLaunch === undefined) return warn(`${peer}: this session's link could not be verified${queued}; next: ahub status`);
  if (reading.thisLaunch === false) return warn(`${peer}: pending, this session has not attached yet${queued}; next: ahub status`);
  const text = `✓ ${peer}: ${row.observed}${queued}`;
  return { line: `${head}: ${text}`, lines: [`${head}: ${text}`], ok: true };
}

/**
 * Pre-launch print from a status snapshot the wrapper already read for this launch (no second read). A snapshot without the check (an older hub), a failed
 * read or a failed callback prints the unavailable warning. Stderr, so a wrapper's own stdout stays what it was.
 */
export function printLaunchCheck(snapshot: { hubCheck?: HubCheck } | undefined, peer: string, definition?: Pick<AdapterDefinition, "transport" | "attach">, form: StartForm = "tui"): void {
  // #1798 says the wrappers print the check to the terminal: with stderr redirected nothing prints (`ahub status` shows the same state).
  if (process.stderr.isTTY !== true) return;
  // A status snapshot has its own `peers` map: only its `hubCheck` field is the check.
  const candidate = snapshot?.hubCheck;
  const check = candidate && Array.isArray(candidate.peers) ? candidate : undefined;
  for (const line of renderLaunchCheck(check, peer, definition, form)) console.error(cleanLine(line));
}
