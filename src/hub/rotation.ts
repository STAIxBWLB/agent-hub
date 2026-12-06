/** Opt-in rotation of hub-owned headless sessions at a context threshold (#1972, usage governor H3). Policy and shadow mode only. */
export type RotateMode = "off" | "shadow" | "enforce";
export interface RotateConfig { mode: RotateMode; at_tokens: number; after_calls: number; after_idle_min: number }
/** Off by default; the person has not decided automatic rotation as a default. */
export const DEFAULT_ROTATE: RotateConfig = { mode: "off", at_tokens: 200_000, after_calls: 300, after_idle_min: 60 };

/** `budget.rotate` is a nested block, so a project file replaces it whole; fill each missing key from the default. */
export function parseRotate(raw: unknown): RotateConfig {
  const r = raw && typeof raw === "object" ? raw as Partial<RotateConfig> : {};
  const mode = r.mode === "shadow" || r.mode === "enforce" ? r.mode : "off";
  const n = (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d;
  return { mode, at_tokens: n(r.at_tokens, DEFAULT_ROTATE.at_tokens), after_calls: n(r.after_calls, DEFAULT_ROTATE.after_calls), after_idle_min: n(r.after_idle_min, DEFAULT_ROTATE.after_idle_min) };
}

export interface RotationInput {
  /** Active-context tokens from a fresh current-session reading, or null when unknown. */
  tokens: number | null;
  /** Calls in the current session, or null when the host does not count them. */
  calls: number | null;
  /** Milliseconds since the peer's last activity, or null when unknown. */
  idleMs: number | null;
  /** Native session id; a new session starts a new crossing. */
  session: string;
  turnEnded: boolean;
  toolCallOpen: boolean;
  pendingDeliveries: number;
  /** A person is attached (TUI): never rotated, one notice line only. */
  personAttached: boolean;
  /** The checkpoint flow refuses private-turn and PII work, and a refused checkpoint means no rotation. */
  checkpointRefused: boolean;
}
export type RotationDecision =
  | { action: "none"; reason: "off" | "below" | "unknown" | "already_logged" }
  | { action: "wait"; reason: "turn_open" | "tool_call_open" | "delivery_pending" }
  | { action: "notice"; reason: string }
  | { action: "refused"; reason: "checkpoint_refused" }
  | { action: "shadow"; reason: string }
  | { action: "rotate"; reason: string };

export class RotationPolicy {
  private logged = new Map<string, string>();
  private noticed = new Map<string, string>();
  constructor(private cfgOf: () => RotateConfig) {}
  /** Pure apart from the once-per-crossing latches: shadow never changes a session; enforce only reports `rotate`. */
  evaluate(peer: string, i: RotationInput): RotationDecision {
    const cfg = this.cfgOf();
    if (cfg.mode === "off") return { action: "none", reason: "off" };
    if (i.tokens === null) return { action: "none", reason: "unknown" };
    const callsOver = i.calls !== null && i.calls >= cfg.after_calls;
    const idleOver = i.idleMs !== null && i.idleMs >= cfg.after_idle_min * 60_000;
    const tokensOver = i.tokens >= cfg.at_tokens;
    const reason = [tokensOver ? `context ${i.tokens} >= at_tokens ${cfg.at_tokens}` : "", callsOver ? `calls ${i.calls} >= after_calls ${cfg.after_calls}` : "", tokensOver && idleOver ? `idle >= ${cfg.after_idle_min} min` : ""].filter(Boolean).join(", ");
    if (!tokensOver && !callsOver) { this.logged.delete(peer); this.noticed.delete(peer); return { action: "none", reason: "below" }; }
    // Person-attached: one notice line per crossing, never a rotation, in every mode.
    if (i.personAttached) {
      if (this.noticed.get(peer) === i.session) return { action: "none", reason: "already_logged" };
      this.noticed.set(peer, i.session);
      return { action: "notice", reason: `${reason}; a person is attached, so the hub does not rotate it` };
    }
    // Safe point: turn ended, no tool call open, no pending delivery.
    if (!i.turnEnded) return { action: "wait", reason: "turn_open" };
    if (i.toolCallOpen) return { action: "wait", reason: "tool_call_open" };
    if (i.pendingDeliveries > 0) return { action: "wait", reason: "delivery_pending" };
    if (i.checkpointRefused) return { action: "refused", reason: "checkpoint_refused" };
    if (cfg.mode === "enforce") return { action: "rotate", reason };
    if (this.logged.get(peer) === i.session) return { action: "none", reason: "already_logged" };
    this.logged.set(peer, i.session);
    return { action: "shadow", reason };
  }
}
