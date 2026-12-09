import { BasePeer, type PeerAdapter, type PeerOwnerAttachment, type PeerStandbySession, type PeerTakeoverClaim } from "../hub/peers.ts";
import type { Envelope } from "../hub/envelope.ts";
import { definitionOf } from "./registry.ts";
import type { StartForm } from "./registry-types.ts";
import type { ClaudeChannelEvidence } from "./claude-channel-evidence.ts";

/** Only the control socket operations the peer owns; authentication remains in the daemon. */
// used-by: test/owner-attachment.test.ts
export interface ChannelSocket {
  readyState: number;
  data: { launchId?: string; claudeSessionId?: string; claudeRelay?: boolean; protocol?: number; standbyId?: string; retainStandby?: boolean; clientPid?: number; clientVersion?: string; channel?: boolean; channelEvidence?: ClaudeChannelEvidence; cwd?: string; peerGeneration?: string | number; detachedByPerson?: boolean; accountLabel?: string };
  send(data: string): unknown;
  close(code?: number, reason?: string): void;
}

const MAX_PID = 2_147_483_647;
/** A client-reported pid, bounded the way the daemon bounds it at hello; anything else is unknown, never a guess. */
const boundedPid = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MAX_PID ? value as number : undefined;
/** A native session id that is shown only when it is a short plain token (the agy decoder accepts UUIDs); a longer or odd value is not shown at all, never trimmed into one. */
const NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** A peer that lives in another process and attaches over the control WS (the Claude channel plugin). */
export class WsPeer extends BasePeer {
  private static readonly MAX_STANDBY_SESSIONS = 8;
  readonly acceptedSettlement = "explicit" as const;
  readonly form: StartForm = "tui";
  constructor(id: string, private readonly nativeSessionAtAttach?: (socket: ChannelSocket) => string | undefined) { super(id); }
  private generation = crypto.randomUUID();
  // Checkpoints become stale at hello/claim, before asynchronous recall finishes and attach changes delivery generation.
  private claimGeneration = crypto.randomUUID();
  get sessionGeneration(): string { return this.claimGeneration; }
  terminalOwner(launchId: string): { generation: string } | undefined {
    return this.sock?.readyState === WebSocket.OPEN && this.sock.data.launchId === launchId && this.state !== "offline" && !this.claiming
      ? { generation: this.claimGeneration } : undefined;
  }
  private delivered = new Set<string>();
  private sock: ChannelSocket | undefined;
  private claimed: ChannelSocket | undefined;
  private readonly standbys = new Map<ChannelSocket, PeerStandbySession>();
  private nativeTurnSession: string | undefined;
  private nativeActive = false;
  /** The owner facts of the current socket, written once when its attach completes and dropped with that socket (#1310). The native session is read live from `nativeSession`, which the same events clear. */
  private ownerFacts: { socket: ChannelSocket; ownerPid?: number; attachedAt: number } | undefined;
  /** The attached session said it cannot show channel pushes (issue #205): the bus keeps its queue for `inbox`. */
  pullOnly = false;
  attachMode: "channel" | "tools-only" = "tools-only";
  attachEvidence: ClaudeChannelEvidence = "unknown";
  steer: PeerAdapter["steer"] = undefined;
  lastInboxAt: number | undefined;
  private claimedPullOnly = false;
  private claimedEvidence: ClaudeChannelEvidence = "unknown";
  private readonly attachmentWaiters: { generation: string; resolve: (attached: boolean) => void }[] = [];
  private settleAttachmentWaiters(attached: boolean): void {
    for (const waiter of this.attachmentWaiters.splice(0)) waiter.resolve(attached && waiter.generation === this.claimGeneration);
  }
  private pruneStandbys(): void {
    for (const [socket] of this.standbys) if (socket.readyState !== WebSocket.OPEN) this.standbys.delete(socket);
  }
  /** Bounded native-hook observations wait for this exact claim, never a later socket. */
  waitForAttach(generation: string): Promise<boolean> {
    if (generation !== this.claimGeneration || !this.claiming || this.attachmentWaiters.length >= 64) return Promise.resolve(false);
    return new Promise(resolve => { this.attachmentWaiters.push({ generation, resolve }); });
  }
  /** Called at hello, before the async preface: the newest hello wins even if an older one's recall finishes last. */
  claim(sock: ChannelSocket, pullOnly = false, evidence: ClaudeChannelEvidence = "unknown"): void {
    this.standbys.delete(sock);
    if (this.claimed && this.claimed !== this.sock && this.claimed !== sock) this.claimed.close(4000, "replaced");
    this.settleAttachmentWaiters(false);
    this.claimGeneration = crypto.randomUUID();
    this.claimed = sock;
    this.claimedPullOnly = pullOnly;
    this.claimedEvidence = evidence;
  }
  /** Host transport observation, distinct from the peer's activity state. */
  get attached(): boolean { return !!this.sock && this.sock.readyState === WebSocket.OPEN && !this.claiming; }
  get standbySessions(): readonly PeerStandbySession[] {
    this.pruneStandbys();
    return [...this.standbys.values()].map(session => ({ ...session }));
  }
  get managedLaunchId(): string | undefined { return this.attached ? this.sock?.data.launchId : undefined; }
  get reportedClaudeSessionId(): string | undefined { return this.attached ? this.sock?.data.claudeSessionId : undefined; }
  get claudeRelay(): boolean { return this.attached && this.sock?.data.claudeRelay === true; }
  /**
   * Who holds this peer now, for display only (#1310). Absent while a newer hello is claiming (the peer reads as offline until its preface ends), while offline and after a detach, so a claimant or a
   * previous owner is never shown as attached. `ownerPid` is the current socket's bounded client pid, `attachedAt` is when its attach completed (not the hello), and `nativeSessionId` appears only
   * after the host bound a verified native session (`bindNativeSession`, from the daemon's checked native-facts path) and only when it is a short plain token.
   */
  get ownerAttachment(): PeerOwnerAttachment | undefined {
    const facts = this.ownerFacts;
    if (!facts || facts.socket !== this.sock || !this.attached) return undefined;
    const native = (this as { nativeSession?: string }).nativeSession;
    return { ...(facts.ownerPid !== undefined ? { ownerPid: facts.ownerPid } : {}), attachedAt: facts.attachedAt,
      ...(!this.nativeSessionAtAttach && typeof native === "string" && NATIVE_SESSION_ID.test(native) ? { nativeSessionId: native } : {}) };
  }

  /** A session that shows pushes holds the peer or is arriving: a session without them must not take it (issue #205). */
  get channelHeld(): boolean {
    return (!!this.sock && !this.pullOnly) || (this.claiming && !this.claimedPullOnly);
  }
  /**
   * #1646: the checkout the attached session reported at its hello (its own cwd), read live from that socket. It says where a
   * session reads, never proves owner isolation or grants any: an absent or detached session reports nothing.
   */
  get sessionCwd(): string | undefined {
    return this.attached && typeof this.sock?.data.cwd === "string" ? this.sock.data.cwd : undefined;
  }
  /** Status-file observations are advisory; a replaced client cannot evict a live socket or pending claim. */
  standbyHeld(pullOnly: boolean): boolean {
    return this.claiming || (!!this.sock && this.sock.readyState === WebSocket.OPEN && (pullOnly || !this.pullOnly));
  }
  /** Retain an opt-in contender without giving it peer authority or changing current delivery ownership. */
  retainStandby(sock: ChannelSocket, pid?: number): PeerStandbySession | undefined {
    this.pruneStandbys();
    const existing = this.standbys.get(sock);
    if (existing) return { ...existing };
    if (sock.readyState !== WebSocket.OPEN || this.standbys.size >= WsPeer.MAX_STANDBY_SESSIONS) return undefined;
    const session: PeerStandbySession = { id: crypto.randomUUID(), ...(pid !== undefined ? { pid } : {}), since: Date.now() };
    sock.data.standbyId = session.id;
    this.standbys.set(sock, session);
    return { ...session };
  }
  /** Promote one currently retained connection. Selection is by stable id, or oldest live when omitted. */
  takeover(standbyId: string | undefined, eligible: (socket: object) => boolean): PeerTakeoverClaim | undefined {
    this.pruneStandbys();
    if (this.claiming || this.sock && !this.attached) return undefined;
    const candidate = [...this.standbys.entries()]
      .find(([socket, session]) => socket.readyState === WebSocket.OPEN && (standbyId === undefined || session.id === standbyId) && eligible(socket));
    if (!candidate) return undefined;
    const [socket, session] = candidate;
    const previous = this.sock;
    this.standbys.delete(socket);
    if (previous) {
      previous.data.detachedByPerson = true;
      this.detach(previous);
      previous.close(previous.data.retainStandby === true ? 4405 : 4403, "detached by the person");
    }
    this.claim(socket, socket.data.channel === false, socket.data.channelEvidence ?? "unknown");
    const generation = this.claimGeneration;
    return {
      standbyId: session.id,
      socket,
      generation,
      isCurrent: () => this.claimGeneration === generation && this.claimed === socket && socket.readyState === WebSocket.OPEN,
      attach: () => {
        if (this.claimGeneration !== generation || this.claimed !== socket || socket.readyState !== WebSocket.OPEN) return false;
        this.attach(socket);
        return this.owns(socket);
      },
    };
  }
  /** #1385: whether a client is attached and the agent-hub version its hello reported (validated at hello). Display only. */
  get hubClient(): { attached: boolean; version?: string } {
    const sock = this.sock;
    if (!sock || sock.readyState !== WebSocket.OPEN) return { attached: false };
    return sock.data.clientVersion ? { attached: true, version: sock.data.clientVersion } : { attached: true };
  }
  /** A hello that has not finished its preface yet. The peer reads as offline until then, and a session standing by
   *  for the id must not take it from a claimant that is still arriving. */
  get claiming(): boolean {
    return !!this.claimed && this.claimed !== this.sock && this.claimed.readyState === WebSocket.OPEN;
  }
  attach(sock: ChannelSocket): void {
    if (sock !== this.claimed) return void sock.close(4000, "replaced"); // a newer session said hello meanwhile
    if (this.sock) this.setState("offline"); // unresolved work belongs to the previous connection
    this.sock?.close(4000, "replaced");
    this.sock = sock;
    // Replaced in the same synchronous step as the socket, so a previous owner's pid or time can never be read beside the new socket (#1310).
    this.ownerFacts = { socket: sock, ...(boundedPid(sock.data.clientPid) !== undefined ? { ownerPid: boundedPid(sock.data.clientPid) } : {}), attachedAt: Date.now() };
    this.generation = crypto.randomUUID();
    this.delivered.clear();
    this.nativeTurnSession = undefined;
    delete (this as { nativeSession?: string }).nativeSession;
    const nativeSession = this.nativeSessionAtAttach?.(sock);
    if (nativeSession) this.bindNativeSession(nativeSession);
    this.nativeActive = false;
    this.pullOnly = this.claimedPullOnly; // before idle: the idle transition drains
    this.attachMode = this.pullOnly ? "tools-only" : "channel";
    this.attachEvidence = this.claimedEvidence;
    // Native TUI readback in #493 proves important channel input can be consumed before the turn ends.
    // Pull-only transports expose no steer capability; the bus keeps their important work queued.
    this.steer = this.pullOnly ? undefined : async (envs, deliveryId) => {
      if (this.state !== "busy" || !envs.length || envs.some(env => env.priority !== "important")) throw new Error("channel steering requires important work in the current busy turn");
      await this.deliver(envs, deliveryId);
    };
    this.lastInboxAt = undefined;
    if (sock.data.standbyId) {
      sock.send(JSON.stringify({ t: "peer_attached", standbyId: sock.data.standbyId }));
      sock.data.standbyId = undefined;
    }
    this.setState("idle");
    this.settleAttachmentWaiters(true);
  }
  detach(sock: ChannelSocket): void {
    this.standbys.delete(sock);
    if (this.claimed === sock) { this.claimed = undefined; this.settleAttachmentWaiters(false); }
    if (this.sock !== sock) return;
    this.sock = undefined;
    this.ownerFacts = undefined;
    this.steer = undefined;
    delete (this as { nativeSession?: string }).nativeSession;
    this.nativeActive = false;
    this.pullOnly = false;
    this.setState("offline");
  }
  detachForRoster(): void {
    this.settleAttachmentWaiters(false);
    this.claimed?.close(4000, "peer is off roster; retry when a person adds it");
    this.sock?.close(4000, "peer is off roster; retry when a person adds it");
    for (const socket of this.standbys.keys()) socket.close(4000, "peer is off roster; retry when a person adds it");
    this.standbys.clear();
    this.claimed = undefined;
    this.sock = undefined;
    this.ownerFacts = undefined;
    this.steer = undefined;
    delete (this as { nativeSession?: string }).nativeSession;
    this.nativeActive = false;
    this.pullOnly = false;
    this.setState("offline");
  }
  async deliver(envs: Envelope[], deliveryId?: string): Promise<void> {
    if (!this.sock) throw new Error(`${this.id} is offline`);
    if (deliveryId) this.delivered.add(deliveryId);
    this.sock.send(JSON.stringify({ t: "deliver", envs, generation: this.generation, ...(deliveryId ? { deliveryId } : {}) }));
  }
  /** Advisory nudge (issue #398): important work waits in the pull queue. Not a delivery: nothing to settle or journal. */
  notifyQueued(counts: { queued: number; important: number }): void {
    if (!this.sock || !this.pullOnly) return;
    this.sock.send(JSON.stringify({ t: "queued", queued: counts.queued, important: counts.important }));
  }
  /** #1810: the declared account label of the session that owns this peer, if it reported a declared home; never the path. */
  get accountLabel(): string | undefined { return this.sock?.data.accountLabel; }
  owns(sock: ChannelSocket): boolean { return this.sock === sock; }
  ownsSocket(socket: object): boolean { return this.sock === socket; }
  bindNativeSession(session: string): void {
    if (!this.sock || !session) return;
    Object.defineProperty(this, "nativeSession", { value: session, writable: true, configurable: true, enumerable: true });
  }
  nativeStarted(session: string): void {
    if (!this.sock) return;
    this.nativeTurnSession = session;
    this.nativeActive = true;
    this.setState("busy");
  }
  nativeStopped(session: string): boolean {
    if (!this.sock || (this.nativeTurnSession !== undefined && this.nativeTurnSession !== session)) return false;
    this.nativeTurnSession = session;
    this.nativeActive = false;
    this.setState("idle");
    return true;
  }
  protected override onWatchdog(): void {
    // A silent native model/approval wait does not prove Stop. Retain the observed active turn until Stop/detach.
    if (this.nativeActive) { this.touch(); return; }
    super.onWatchdog();
  }
  ownsDelivery(sock: ChannelSocket, generation: unknown, id: string): boolean { return this.owns(sock) && generation === this.generation && this.delivered.has(id); }
  async start(): Promise<void> {}
  async stop(): Promise<void> {
    this.settleAttachmentWaiters(false);
    this.ownerFacts = undefined;
    this.sock?.close();
    for (const socket of this.standbys.keys()) socket.close();
    this.standbys.clear();
  }

  recoveryMetadata(): Record<string, unknown> {
    const protocol = this.attached ? this.sock?.data.protocol : undefined;
    return { launch: definitionOf(this.id)?.attach?.recoveryLaunch?.(this.id) ?? { kind: "claude-channel", peer: this.id },
      ...(typeof protocol === "number" && Number.isSafeInteger(protocol) && protocol > 0 ? { controlProtocol: protocol } : {}) };
  }
}

export function isWsPeer(value: unknown): value is WsPeer { return value instanceof WsPeer; }
