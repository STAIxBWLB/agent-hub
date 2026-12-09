import { nonnegative, positive } from "../adapters/definitions/native-context.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
export { claudeContext, codexContext, acpContext } from "../adapters/definitions/native-context.ts";

/** The host retains session/time/privacy fences; the declared reader owns normalization. */
export function readNativeContext(definition: AdapterDefinition | undefined, value: unknown, sessionId: string, measuredAt: number): ContextReading | undefined {
  return definition?.budget?.context?.read(value, sessionId, measuredAt);
}

/** Native active-context occupancy, separate from accumulated billable usage (#185). */
export interface ContextReading {
  source: "claude_statusline" | "codex_token_usage" | "acp_usage_update" | "jcode_usage_update" | "pi_usage";
  sessionId: string;
  measuredAt: number;
  tokens: number | null;
  window: number | null;
  used: number | null;
}
export interface ContextView {
  source: string | null;
  measuredAt: number | null;
  tokens: number | null;
  window: number | null;
  used: number | null;
  freshness: "fresh" | "stale" | "unknown";
}
export interface ContextConfig { gate: number; stale_min: number; max_assignment_used?: number }
export const DEFAULT_CONTEXT: ContextConfig = { gate: 0, stale_min: 30, max_assignment_used: 0 };
const unknownContext = (): ContextView => ({ source: null, measuredAt: null, tokens: null, window: null, used: null, freshness: "unknown" });
/** Invalid/stale readings hide the value but never rearm a threshold already crossed. */
export class ContextWindows {
  private readings = new Map<string, ContextReading>();
  private high = new Map<string, { sessionId: string; crossed: boolean }>();
  constructor(private cfg: ContextConfig, private crossing: (peer: string, reading: ContextReading) => unknown, private now: () => number = Date.now, private observe?: (peer: string, reading: ContextReading | undefined, session?: string, retained?: ContextReading) => void) {
    if (!Number.isFinite(cfg.gate) || cfg.gate < 0 || cfg.gate > 1 || !Number.isFinite(cfg.stale_min) || cfg.stale_min <= 0) throw new Error("context: gate must be 0..1 and stale_min positive");
  }
  report(peer: string, reading: ContextReading, currentSession: string | undefined): void {
    if (!currentSession || reading.sessionId !== currentSession) return;
    const previous = this.readings.get(peer);
    if (previous?.sessionId === reading.sessionId && positive(previous.measuredAt) && previous.measuredAt <= this.now() && positive(reading.measuredAt) && reading.measuredAt <= this.now() && previous.measuredAt > reading.measuredAt) return;
    this.readings.set(peer, reading);
    if (!positive(reading.measuredAt) || reading.measuredAt > this.now() || this.now() - reading.measuredAt > this.cfg.stale_min * 60_000) return;
    this.observe?.(peer, reading);
    if (reading.used === null || !nonnegative(reading.used) || reading.used > 1 || !this.cfg.gate) return;
    const state = this.high.get(peer);
    const crossed = state?.sessionId === reading.sessionId && state.crossed;
    const over = reading.used >= this.cfg.gate;
    if (over && !crossed && this.crossing(peer, reading) === false) return;
    this.high.set(peer, { sessionId: reading.sessionId, crossed: over });
  }
  /** Copy native evidence without changing the checkpoint latch or collecting new telemetry. */
  admission(peer: string, currentSession: string | undefined, attached: boolean): ContextAdmissionSnapshot {
    const reading = this.readings.get(peer);
    return { ...(reading ? { reading: { ...reading } } : {}), sessionId: currentSession, attached };
  }
  /** Reconsider fresh pressure. Shadow also receives a current-session sample after it goes stale. */
  retry(peer: string, currentSession: string | undefined): void {
    const reading = this.readings.get(peer);
    const now = this.now();
    const retained = reading && reading.sessionId === currentSession && positive(reading.measuredAt) && reading.measuredAt <= now ? reading : undefined;
    if (retained && now - retained.measuredAt <= this.cfg.stale_min * 60_000) this.report(peer, retained, currentSession);
    else this.observe?.(peer, undefined, currentSession, retained);
  }
  view(peer: string, currentSession: string | undefined, attached: boolean): ContextView {
    const r = this.readings.get(peer);
    if (!r) return unknownContext();
    const stale = this.now() - r.measuredAt > this.cfg.stale_min * 60_000;
    const valid = positive(r.measuredAt) && r.measuredAt <= this.now() && attached && !!currentSession && r.sessionId === currentSession && !stale;
    return { source: r.source, measuredAt: positive(r.measuredAt) ? r.measuredAt : null, tokens: valid ? r.tokens : null, window: r.window, used: valid ? r.used : null, freshness: !valid ? stale ? "stale" : "unknown" : r.used === null ? "unknown" : "fresh" };
  }
}

/** Host-only snapshot: session identifiers never enter routing traces or task history. */
// used-by: test/context-admission.test.ts
export interface ContextAdmissionSnapshot {
  reading?: ContextReading;
  sessionId?: string;
  attached: boolean;
}
interface ContextAdmissionPolicy { max_used: number; stale_min: number }
export interface ContextAdmission {
  policy: ContextAdmissionPolicy;
  peers: Readonly<Record<string, ContextAdmissionSnapshot>>;
}
/** Pure new-work admission; unknown supplies no positive or negative context evidence. */
export function contextHeadroom(policy: ContextAdmissionPolicy, snapshot: ContextAdmissionSnapshot | undefined, now: number): { blocked: boolean; note: string } | undefined {
  if (!Number.isFinite(policy.max_used) || policy.max_used <= 0 || policy.max_used > 1) return undefined;
  const r = snapshot?.reading;
  if (!r || !snapshot.attached || !snapshot.sessionId || r.sessionId !== snapshot.sessionId
      || !positive(now) || !positive(r.measuredAt) || r.measuredAt > now
      || !positive(policy.stale_min) || now - r.measuredAt > policy.stale_min * 60_000
      || r.used === null || !nonnegative(r.used) || r.used > 1) {
    return { blocked: false, note: "context headroom: unknown (no fresh current-session reading)" };
  }
  const blocked = r.used >= policy.max_used;
  return { blocked, note: `context headroom: used ${r.used} ${blocked ? "at or above" : "below"} max ${policy.max_used}` };
}
