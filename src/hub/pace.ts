// #1971 H2: pace-aware assignment. Pure arithmetic over one gating() reading, so routing stays a pure function and the numbers can be tested without a daemon.

/** One routing quota row: the binding window's headroom and reset, and the pace of the gating readings. */
export interface QuotaRow { headroom: number; resetsAt?: number; pace?: number; exhaustsInMs?: number }

/** The window fields pace needs; a `UsageWindow` satisfies it. */
interface PaceWindow {
  id: string;
  /** 0..1 */
  used: number;
  /** epoch ms */
  resetsAt?: number;
  windowMins?: number;
}

const HOUR_MS = 3_600_000;
// ponytail: a pace before a twentieth of the window has elapsed is mostly rounding noise (a 1% reading 6 minutes into a 5 h window reads 3.3). Below it the pace is unknown, never a number. Upgrade: weight by the roll-up's burn series (#1513).
const MIN_ELAPSED_FRACTION = 0.05;
const WINDOW_MS: Record<string, number> = { "5h": 5 * HOUR_MS, week: 7 * 24 * HOUR_MS };

// ponytail: typical task length per class is an estimate, not a measurement. Upgrade: derive it from the board's accepted-to-done spans per class.
const TYPICAL_TASK_MS: Record<string, number> = { implement: 2 * HOUR_MS, bulk_edit: 2 * HOUR_MS, test: HOUR_MS / 2 };
const DEFAULT_TASK_MS = HOUR_MS / 2;
export const typicalTaskMs = (cls: string): number => TYPICAL_TASK_MS[cls] ?? DEFAULT_TASK_MS;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Elapsed share of the window, or undefined when it cannot be known (no reset, no length, a window not yet open or already over). */
function elapsed(window: PaceWindow, now: number): { fraction: number; ms: number } | undefined {
  const length = finite(window.windowMins) && window.windowMins > 0 ? window.windowMins * 60_000 : WINDOW_MS[window.id];
  if (length === undefined || !finite(window.resetsAt) || !finite(now) || !finite(window.used) || window.used < 0 || window.used > 1) return undefined;
  const ms = length - (window.resetsAt - now);
  const fraction = ms / length;
  return fraction >= MIN_ELAPSED_FRACTION && fraction <= 1 ? { fraction, ms } : undefined;
}

/** Used fraction over elapsed fraction of the window: 1 is on pace, above 1 burns faster than the window allows. Undefined is unknown. */
function windowPace(window: PaceWindow, now: number): number | undefined {
  const span = elapsed(window, now);
  return span ? window.used / span.fraction : undefined;
}

/** Milliseconds until the window is spent at the burn seen so far, or undefined when it will not be spent before it resets or the burn is unknown. */
function exhaustsInMs(window: PaceWindow, now: number): number | undefined {
  const span = elapsed(window, now);
  if (!span || window.used <= 0) return undefined;
  const left = (1 - window.used) * span.ms / window.used;
  return left < window.resetsAt! - now ? Math.max(0, left) : undefined;
}

/** An account's pace is its worst window's: a week window that is burning hot is not rescued by a quiet 5 h window. Undefined when no window has a pace. */
export function accountPace(windows: readonly PaceWindow[], now: number): { pace?: number; exhaustsInMs?: number } {
  const paces = windows.flatMap(w => { const p = windowPace(w, now); return p === undefined ? [] : [p]; });
  const exhausts = windows.flatMap(w => { const e = exhaustsInMs(w, now); return e === undefined ? [] : [e]; });
  return { ...(paces.length ? { pace: Math.max(...paces) } : {}), ...(exhausts.length ? { exhaustsInMs: Math.min(...exhausts) } : {}) };
}
