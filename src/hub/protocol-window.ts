/** Inclusive supported control-wire interval; v is its highest version. */
export interface ProtocolWindow { v: number; vMin: number }

/** Older peers without a minimum advertise only their one explicit version. */
export function protocolWindow(v: unknown, vMin?: unknown): ProtocolWindow | undefined {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) return undefined;
  const minimum = vMin === undefined ? v : vMin;
  if (typeof minimum !== "number" || !Number.isSafeInteger(minimum) || minimum <= 0 || minimum > v) return undefined;
  return { v, vMin: minimum };
}

/** Choose the highest common version. Invalid intervals and disjoint ranges negotiate nothing. */
export function negotiateProtocol(local: ProtocolWindow, remote: ProtocolWindow): number | undefined {
  if (!local || typeof local !== "object" || Array.isArray(local) || !remote || typeof remote !== "object" || Array.isArray(remote)) return undefined;
  const a = protocolWindow(local.v, local.vMin), b = protocolWindow(remote.v, remote.vMin);
  if (!a || !b) return undefined;
  const highest = Math.min(a.v, b.v);
  return highest >= Math.max(a.vMin, b.vMin) ? highest : undefined;
}

export interface BridgeWindowSettings {
  bridge_window_days: number;
  bridge_window_min: number;
}

export const DEFAULT_BRIDGE_WINDOW: Readonly<BridgeWindowSettings> = {
  bridge_window_days: 90,
  bridge_window_min: 3,
};

/** Published stable tags grouped by their literal control protocol; the last release sets the age cutoff. */
export const BRIDGE_PROTOCOL_RELEASES = [
  [4, "v0.1.0", "2026-09-19", "v0.1.0", "2026-09-19"],
  [5, "v0.2.0", "2026-09-19", "v0.2.0", "2026-09-19"],
  [6, "v0.3.0", "2026-09-19", "v0.3.2", "2026-09-19"],
  [7, "v0.4.0", "2026-09-19", "v0.4.0", "2026-09-19"],
  [8, "v0.5.0", "2026-09-20", "v0.5.0", "2026-09-20"],
  [9, "v0.6.0", "2026-09-20", "v0.6.4", "2026-09-20"],
  [10, "v0.7.0", "2026-09-20", "v0.12.0", "2026-10-01"],
  [11, "v0.12.1", "2026-10-01", "v0.12.2", "2026-10-02"],
  [12, "v0.12.3", "2026-10-02", "v0.12.3", "2026-10-02"],
  [13, "v0.12.4", "2026-10-03", "v0.12.15", "2026-10-07"],
  [14, "v0.12.16", "2026-10-09", "v0.12.16", "2026-10-09"],
  [15, "v0.12.17", "2026-10-09", "v0.12.19", "2026-10-09"],
  [16, "v0.12.20", "2026-10-09", "v0.25.0", "2026-11-01"],
  [17, "v0.26.0", "2026-11-01", "v0.51.0", "2026-11-30"],
] as const;

export function bridgeWindowSettings(raw: unknown): BridgeWindowSettings {
  if (raw === undefined) return { ...DEFAULT_BRIDGE_WINDOW };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
    || Object.keys(raw).some(key => !Object.hasOwn(DEFAULT_BRIDGE_WINDOW, key))) {
    throw new Error("upgrade accepts only bridge_window_days and bridge_window_min");
  }
  const settings = { ...DEFAULT_BRIDGE_WINDOW };
  for (const key of Object.keys(settings) as (keyof BridgeWindowSettings)[]) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`upgrade.${key} must be a nonnegative integer`);
    }
    settings[key] = value;
  }
  return settings;
}

/** Compute the eligible interval independently of the daemon's existing admission policy. */
export function bridgeProtocolWindow(settings: BridgeWindowSettings, implementedFloor: number, now: number): ProtocolWindow {
  const current = BRIDGE_PROTOCOL_RELEASES.at(-1)![0];
  if (!protocolWindow(current, implementedFloor) || !Number.isFinite(now)) throw new Error("invalid bridge window boundary");
  const cutoff = now - settings.bridge_window_days * 86_400_000;
  const byAge = settings.bridge_window_days === 0 ? current
    : BRIDGE_PROTOCOL_RELEASES.find(([, , first, , last]) => Date.parse(first) <= now && Date.parse(last) >= cutoff)?.[0] ?? current;
  const countIndex = Math.max(0, BRIDGE_PROTOCOL_RELEASES.length - 1 - settings.bridge_window_min);
  const byCount = BRIDGE_PROTOCOL_RELEASES[countIndex]![0];
  return { v: current, vMin: Math.max(implementedFloor, Math.min(byAge, byCount)) };
}
