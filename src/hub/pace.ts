// #1971 H2: pace-aware assignment. Pure arithmetic over one gating() reading, so routing stays a pure function and the numbers can be tested without a daemon.

/** One routing quota row: the binding window's headroom and reset, and the pace of the gating readings. */
export interface QuotaRow { headroom: number; resetsAt?: number; pace?: number }

/** The window fields pace needs; a `UsageWindow` satisfies it. */
interface PaceWindow {
  id: string;
  /** 0..1 */
  used: number;
  /** epoch ms */
  resetsAt?: number;
  windowMins?: number;
  /** epoch ms the `used` figure was measured; the elapsed share is taken at this time, not at assignment time. Absent: the caller's now. */
  at?: number;
}

const HOUR_MS = 3_600_000;
// ponytail: a pace before a twentieth of the window has elapsed is mostly rounding noise (a 1% reading 6 minutes into a 5 h window reads 3.3). Below it the pace is unknown, never a number. Upgrade: weight by the roll-up's burn series (#1513).
const MIN_ELAPSED_FRACTION = 0.05;
const WINDOW_MS: Record<string, number> = { "5h": 5 * HOUR_MS, week: 7 * 24 * HOUR_MS };

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Elapsed share of the window, or undefined when it cannot be known (no reset, no length, a window not yet open or already over). */
function elapsed(window: PaceWindow, now: number): { fraction: number } | undefined {
  const length = finite(window.windowMins) && window.windowMins > 0 ? window.windowMins * 60_000 : WINDOW_MS[window.id];
  if (length === undefined || !finite(window.resetsAt) || !finite(now) || !finite(window.used) || window.used < 0 || window.used > 1) return undefined;
  const ms = length - (window.resetsAt - (finite(window.at) ? window.at : now));
  const fraction = ms / length;
  return fraction >= MIN_ELAPSED_FRACTION && fraction <= 1 ? { fraction } : undefined;
}

/** Used fraction over elapsed fraction of the window: 1 is on pace, above 1 burns faster than the window allows. Undefined is unknown. */
function windowPace(window: PaceWindow, now: number): number | undefined {
  const span = elapsed(window, now);
  return span ? window.used / span.fraction : undefined;
}

/** An account's pace is its worst window's: a week window that is burning hot is not rescued by a quiet 5 h window. Undefined when no window has a pace. */
export function accountPace(windows: readonly PaceWindow[], now: number): { pace?: number } {
  const paces = windows.flatMap(w => { const p = windowPace(w, now); return p === undefined ? [] : [p]; });
  return paces.length ? { pace: Math.max(...paces) } : {};
}
