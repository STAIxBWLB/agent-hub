import type { PeerAdapter } from "../../hub/peers.ts";
import type { TaskClass } from "../../hub/board.ts";
import type { DaemonEngine } from "../registry-types.ts";

interface AdapterRouteAdmissionRequest {
  readonly class: TaskClass;
}

type AdapterRouteAdmissionPort = (request: AdapterRouteAdmissionRequest) => boolean;

/** Per-owner host admission ports, indexed by the adapter's existing daemon engine. */
export function createAdapterRouteAdmissionRegistry() {
  const byEngine = new Map<DaemonEngine, WeakMap<PeerAdapter, AdapterRouteAdmissionPort>>();

  function register(engine: DaemonEngine, owner: PeerAdapter, port: AdapterRouteAdmissionPort): void {
    let owners = byEngine.get(engine);
    if (!owners) {
      owners = new WeakMap();
      byEngine.set(engine, owners);
    }
    owners.set(owner, port);
  }

  function ownerReady(engine: DaemonEngine | undefined, owner: PeerAdapter | undefined, request: AdapterRouteAdmissionRequest): boolean {
    if (!engine || !owner) return true;
    return byEngine.get(engine)?.get(owner)?.(request) ?? true;
  }

  return { register, ownerReady };
}
