import type { AdapterDefinition, StartForm } from "../adapters/registry-types.ts";

/**
 * #1798: the one hub check. The daemon builds it once from peer state it already holds and returns it in the status reply; `ahub status`,
 * `ahub up` and every later surface render this result and never recompute it. A row carries peer ids, link names, an evidence value, a
 * queued count and a command, never task text or a message body.
 */
export type ExpectedLink = "push" | "pull";
/** The adapter and launch form determine the expected link independently of the observed attachment. */
export function expectedHubLink(definition: Pick<AdapterDefinition, "transport" | "attach"> | undefined, form?: StartForm): ExpectedLink {
  return definition?.transport === "ws-pull" || (form !== undefined && definition?.attach?.pullOnlyForms?.includes(form)) ? "pull" : "push";
}

type ObservedLink = "push" | "tools-only" | "pull-only" | "detached" | "unverified" | "pending" | "offline" | "refused";

interface HubCheckPeerInput {
  id: string;
  /** What the launch was meant to give: a push link (channel or prompt delivery) or a pull-only one. */
  expected: ExpectedLink;
  /** The peer has a live attachment to the hub. */
  attached: boolean;
  /** The hub started this peer and it has not attached yet (the bounded `ahub up` wait reports it `pending`). */
  starting?: boolean;
  pullOnly?: boolean;
  /** The adapter's own attach evidence (for Claude, the channel evidence the hello carried). */
  evidence?: string;
  detached?: boolean;
  queued: number;
  /** The full command that fixes this peer's link. */
  nextStep?: string;
}

interface HubCheckPeer {
  id: string;
  expected: ExpectedLink;
  observed: ObservedLink;
  evidence: string;
  pullOnly: boolean;
  detached: boolean;
  queued: number;
  ok: boolean;
  /** Present only when the link is weaker than expected, or the peer has not attached. */
  cause?: string;
  nextStep?: string;
}

export interface HubCheck {
  version: string;
  controlPort: number;
  peers: HubCheckPeer[];
  /** Peers whose observed link is weaker than expected, in peer order. */
  degraded: string[];
  /** Peers started but not attached: reported `pending`, never as OK. */
  pending: string[];
}

const UNVERIFIED = new Set(["launch-unverified", "unknown", "unreported"]);

function observe(input: HubCheckPeerInput): ObservedLink {
  if (input.detached) return "detached";
  if (!input.attached) return input.starting ? "pending" : "offline";
  if (input.expected === "pull") return "pull-only";
  if (input.pullOnly) return input.evidence && UNVERIFIED.has(input.evidence) ? "unverified" : "tools-only";
  return "push";
}

function causeOf(input: HubCheckPeerInput, observed: ObservedLink): string | undefined {
  switch (observed) {
    case "push": case "pull-only": case "offline": return undefined;
    case "pending": return "started, not attached yet";
    case "detached": return "the owned launch is not attached";
    case "unverified": return `the launch could not be verified (evidence: ${input.evidence ?? "unknown"}); messages wait for hub_inbox`;
    case "tools-only": return `tools-only link (evidence: ${input.evidence ?? "unknown"}); messages wait for hub_inbox`;
  }
}

export function buildHubCheck(input: { version: string; controlPort: number; peers: readonly HubCheckPeerInput[] }): HubCheck {
  const peers = input.peers.map((peer): HubCheckPeer => {
    const observed = observe(peer);
    const weak = peer.expected === "push" && (observed === "tools-only" || observed === "unverified" || observed === "detached");
    const cause = causeOf(peer, observed);
    return { id: peer.id, expected: peer.expected, observed, evidence: peer.evidence ?? "unreported", pullOnly: peer.pullOnly === true,
      detached: peer.detached === true, queued: peer.queued, ok: !weak && observed !== "pending" && !(peer.detached === true),
      ...(cause && (weak || observed === "pending") ? { cause } : {}), ...(peer.nextStep && (weak || observed === "pending" || peer.detached) ? { nextStep: peer.nextStep } : {}) };
  });
  return { version: input.version, controlPort: input.controlPort, peers, degraded: peers.filter(peer => !peer.ok && peer.observed !== "pending").map(peer => peer.id),
    pending: peers.filter(peer => peer.observed === "pending").map(peer => peer.id) };
}

/** One `Hub check` block, one line per peer: ✓, or ⚠ with the cause and the full next-step command. Plain text for a terminal. */
export function renderHubCheck(check: HubCheck, only?: readonly string[]): string[] {
  const rows = only ? check.peers.filter(peer => only.includes(peer.id)) : check.peers.filter(peer => peer.observed !== "offline" || !peer.ok);
  const lines = [`Hub check (agent-hub ${check.version}, control port ${check.controlPort})`];
  for (const peer of rows) {
    if (peer.ok && peer.observed !== "offline") { lines.push(`  ✓ ${peer.id}: ${peer.observed}${peer.queued ? `, ${peer.queued} queued` : ""}`); continue; }
    lines.push(`  ⚠ ${peer.id}: ${peer.observed}${peer.cause ? `, ${peer.cause}` : ""}${peer.queued ? `, ${peer.queued} queued` : ""}${peer.nextStep ? `; next: ${peer.nextStep}` : ""}`);
  }
  if (rows.length === 0) lines.push("  no agents attached");
  return lines;
}

/**
 * `ahub up` asked these agents to start. `started` ids really started (their start reply was ok): an offline row for one is `pending`, never OK.
 * `refused` ids were refused with the hub's own reason: they are `refused` (a warning with that reason and the next step), never `pending`, never OK.
 * This only relabels rows of the one check the daemon returned; it reads nothing else.
 */
export function markStarted(check: HubCheck, started: readonly string[], refused: Readonly<Record<string, { cause: string; nextStep?: string }>> = {}, expected: Readonly<Record<string, ExpectedLink>> = {}): HubCheck {
  // A peer `ahub up` asked for that the hub has not seen yet has no row: it is offline, nothing more (no link state is invented for it).
  const missing = [...started, ...Object.keys(refused)].filter((id, index, all) => all.indexOf(id) === index && !check.peers.some(peer => peer.id === id))
    .map((id): HubCheckPeer => ({ id, expected: expected[id] ?? expectedHubLink(undefined), observed: "offline", evidence: "unreported", pullOnly: false, detached: false, queued: 0, ok: true, nextStep: `ahub ${id}` }));
  const peers = [...check.peers, ...missing].map((peer): HubCheckPeer => {
    const refusal = refused[peer.id];
    if (refusal) return { ...peer, observed: "refused", ok: false, cause: refusal.cause, ...(refusal.nextStep ?? peer.nextStep ? { nextStep: refusal.nextStep ?? peer.nextStep } : {}) };
    if (!started.includes(peer.id) || (peer.observed !== "offline" && peer.observed !== "pending")) return peer;
    return { ...peer, observed: "pending", ok: false, cause: peer.cause ?? "started, not attached yet", nextStep: peer.nextStep ?? `ahub ${peer.id}` };
  });
  return { ...check, peers, degraded: peers.filter(peer => !peer.ok && peer.observed !== "pending").map(peer => peer.id), pending: peers.filter(peer => peer.observed === "pending").map(peer => peer.id) };
}

/** The check could not be read in time: one warning line with `ahub status` as the next step, and an explicit result for `--json`. */
interface HubCheckUnavailable { unavailable: true; cause: string; nextStep: string }
export const HUB_CHECK_UNAVAILABLE: HubCheckUnavailable = { unavailable: true, cause: "the hub check could not be read from the hub", nextStep: "ahub status" };
export function renderHubCheckUnavailable(result: HubCheckUnavailable = HUB_CHECK_UNAVAILABLE): string[] {
  return [`Hub check: ⚠ ${result.cause}; next: ${result.nextStep}`];
}
