import type { ContextReading } from "./context-window.ts";
import type { FrontendProxyPort, PeerAdapter } from "./peers.ts";

/** Opt-in rotation of hub-owned headless sessions at a context threshold (#1972, usage governor H3). Policy and shadow mode only. */
type RotateMode = "off" | "shadow" | "enforce";
export interface RotateConfig { mode: RotateMode; at_tokens: number }
/** Off by default; the person has not decided automatic rotation as a default. */
const DEFAULT_ROTATE: RotateConfig = { mode: "off", at_tokens: 200_000 };

/** `budget.rotate` is a nested block, so a project file replaces it whole; fill each missing key from the default. */
// used-by: test/rotation.test.ts
export function parseRotate(raw: unknown): RotateConfig {
  const r = raw && typeof raw === "object" ? raw as Partial<RotateConfig> : {};
  const mode = r.mode === "shadow" || r.mode === "enforce" ? r.mode : "off";
  const n = (v: unknown, d: number) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : d;
  return { mode, at_tokens: n(r.at_tokens, DEFAULT_ROTATE.at_tokens) };
}

interface RotationInput {
  /** Active-context tokens from a fresh current-session reading, or null when unknown. */
  tokens: number | null;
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
type RotationDecision =
  | { action: "none"; reason: "off" | "below" | "unknown" | "already_logged" }
  | { action: "wait"; reason: "turn_open" | "tool_call_open" | "delivery_pending" }
  | { action: "notice"; reason: string }
  | { action: "refused"; reason: "checkpoint_refused" }
  | { action: "shadow"; reason: string }
  | { action: "rotate"; reason: string };

// used-by: test/rotation.test.ts
export class RotationPolicy {
  private logged = new Map<string, string>();
  private noticed = new Map<string, string>();
  constructor(private cfgOf: () => RotateConfig) {}
  /** Pure apart from the once-per-crossing latches: shadow never changes a session; enforce only reports `rotate`. */
  evaluate(peer: string, i: RotationInput): RotationDecision {
    const cfg = this.cfgOf();
    if (cfg.mode === "off") return { action: "none", reason: "off" };
    if (i.tokens === null) return { action: "none", reason: "unknown" };
    const reason = `context ${i.tokens} >= at_tokens ${cfg.at_tokens}`;
    if (i.tokens < cfg.at_tokens) { this.logged.delete(peer); this.noticed.delete(peer); return { action: "none", reason: "below" }; }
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

/** What the daemon knows about how a peer is attached; every field is a fact read from the live adapter. */
// used-by: test/rotation.test.ts
export interface AttachmentFacts {
  /** The hub has a live adapter for the peer. */
  owned: boolean;
  claudeChannel: boolean;
  /** Attached over the control WS. */
  controlWs: boolean;
  ownerAttachment: boolean;
  standbySessions: number;
  /** An unowned or detached Jcode launch. */
  jcodeUnowned: boolean;
  /** The configured start form; anything but headless is a person's terminal. */
  headless: boolean;
  /** The peer has a frontend proxy (Codex): `attached` is whether a TUI is on it; `unknown` is a proxy whose port cannot be read. */
  frontendProxy: "none" | "attached" | "detached" | "unknown";
}
/** #1972: only a session the hub positively owns and runs headless, with no person's frontend on it, may rotate. Everything else counts as a person's. */
// used-by: test/rotation.test.ts
export function personAttached(f: AttachmentFacts): boolean {
  if (!f.owned || f.claudeChannel || f.controlWs || f.ownerAttachment || f.standbySessions > 0 || f.jcodeUnowned || !f.headless) return true;
  return f.frontendProxy === "attached" || f.frontendProxy === "unknown";
}

interface ShadowRotationPorts {
  config(): Partial<RotateConfig> | undefined;
  enabled(peer: string): boolean;
  owner(peer: string): PeerAdapter | undefined;
  claudeChannel(peer: string): boolean;
  jcodeUnowned(peer: string): boolean;
  frontendProxy(peer: string, owner: PeerAdapter | undefined): { present: boolean; port: FrontendProxyPort | undefined };
  pendingDelivery(peer: string): boolean;
  checkpointEligible(peer: string): boolean;
  log(line: string): void;
}

/** Read live evidence on each fresh report or retry. The policy owns the only crossing state. */
export function shadowRotationObserver(ports: ShadowRotationPorts): (peer: string, reading: ContextReading) => void {
  const policy = new RotationPolicy(() => parseRotate(ports.config()));
  function attached(peer: string, owner: PeerAdapter | undefined): boolean {
    try {
      if (owner?.nativeFrontendAttached === true) return true;
      const proxy = ports.frontendProxy(peer, owner);
      const frontendAttached = proxy.port?.attached;
      return personAttached({
        owned: owner?.hubOwned === true,
        claudeChannel: ports.claudeChannel(peer),
        controlWs: typeof owner?.ownsSocket === "function",
        ownerAttachment: owner?.ownerAttachment !== undefined,
        standbySessions: owner?.standbySessions?.length ?? 0,
        jcodeUnowned: ports.jcodeUnowned(peer),
        headless: owner?.form === "headless",
        frontendProxy: !proxy.present ? "none" : frontendAttached === false ? "detached" : frontendAttached === true ? "attached" : "unknown",
      });
    } catch {
      return true;
    }
  }

  return (peer, reading) => {
    if (parseRotate(ports.config()).mode !== "shadow" || reading.tokens === null
      || !Number.isFinite(reading.tokens) || reading.tokens < 0 || !ports.enabled(peer)) return;
    try {
      const owner = ports.owner(peer);
      const decision = policy.evaluate(peer, {
        tokens: reading.tokens,
        session: reading.sessionId,
        get personAttached() { return attached(peer, owner); },
        get turnEnded() { return owner?.rotationQuiescence?.turnEnded === true; },
        get toolCallOpen() { return owner?.rotationQuiescence?.toolCallOpen !== false; },
        get pendingDeliveries() { return Number(ports.pendingDelivery(peer)); },
        get checkpointRefused() { return !ports.checkpointEligible(peer); },
      });
      if (decision.action === "shadow") ports.log(`rotation (shadow): ${peer} would rotate: ${decision.reason}`);
      if (decision.action === "notice") ports.log(`rotation: ${peer}: ${decision.reason}`);
    } catch {
      // Unavailable settlement or checkpoint evidence cannot authorize a would-rotate log.
    }
  };
}
