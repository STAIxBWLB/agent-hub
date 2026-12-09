import type { Bus } from "./bus.ts";
import { dispatchControlMessage } from "./control/dispatch.ts";
import type { ControlMessage, DaemonScope } from "./control/scope.ts";
import { sessionGate } from "./session-identity.ts";

interface AuthenticatedControlPorts {
  readonly bus: Bus;
  readonly daemonScope: DaemonScope;
  currentExternalTools(client: ControlMessage["c"]): boolean;
  currentImplementerTools(client: ControlMessage["c"]): unknown;
  membershipAllowed(peer: string): boolean;
  visualOperational(cause: "membership"): { message: string };
}

export function dispatchAuthenticatedControl({ sock, c, msg, reply }: ControlMessage, {
  bus, daemonScope, currentExternalTools, currentImplementerTools, membershipAllowed, visualOperational,
}: AuthenticatedControlPorts): void {
  if (c.role === "peer" && c.detachedByPerson) return void reply({ t: msg.t, ok: false, error: "detached by the person; stop using this peer connection and tell the person; inspect ahub status before opening a fresh session" });
  if (c.role !== "console" && c.peer && !membershipAllowed(c.peer)) return void reply({ ok: false, error: msg.t === "task" && (msg.op === "hub_visual" || msg.op === "hub_visual_show") ? visualOperational("membership").message : `${c.peer} is off roster` });
  if (c.role === "peer" && c.peer) {
    const currentPeer = bus.peers.get(c.peer);
    if (c.standbyId && currentPeer?.ownsSocket?.(sock) !== true) return void reply({ t: msg.t, ok: false, error: "peer is standing by; a person must request takeover" });
    if (c.peerGeneration !== undefined && currentPeer?.sessionGeneration !== c.peerGeneration) return void reply({ t: msg.t, ok: false, error: "peer session is no longer current; inspect ahub status to see which session owns the peer, then reconnect the intended session" });
  }
  if (c.externalOwner && !currentExternalTools(c)) return void reply({ ok: false, error: "external instance launch or execution root changed" });
  if (c.toolsOwner && !currentImplementerTools(c)) return void reply({ ok: false, error: "Claude child generation or execution root changed" });
  if (c.session) {
    // agent-hub#1036: a distinct session sends and reads, and nothing else. The gate runs before any case, so a new control message is refused to a session unless it is added to the list.
    const refusal = sessionGate(c.peer!, msg);
    if (refusal) return void reply({ t: msg.t, ok: false, error: refusal });
  }
  dispatchControlMessage(daemonScope, { sock, c, msg, reply });
}
