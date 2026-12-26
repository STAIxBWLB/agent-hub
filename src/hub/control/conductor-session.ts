import type { PeerAdapter } from "../peers.ts";
import type { DaemonScope } from "./scope.ts";

/** Bind a tools hello to the same managed launch and live channel owner. */
export function attestedClaude(scope: Pick<DaemonScope, "claudeLaunchProof">, actor: string, owner: PeerAdapter | undefined, reported?: string): string | undefined {
  const peer = scope.claudeLaunchProof.owner(actor);
  return peer === owner && peer
    ? scope.claudeLaunchProof.attestedSession(actor, peer.managedLaunchId, reported) : undefined;
}
