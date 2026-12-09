import { type RuntimeModelStatus, type ModelSource } from "./model-overrides.ts";
import { type Bus } from "./bus.ts";
import { type PeerAdapter } from "./peers.ts";
import type { RestartSnapshot } from "./restart.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
import type { DeclaredExternalInstance } from "../adapters/declaration-data.ts";
import type { ModelOverrideLatches, ModelOverrides } from "./model-overrides.ts";

interface DaemonModelCommandsScope {
  readonly peerIdPattern: RegExp;
  readonly bus: Bus;
  readonly configuredIds: string[];
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly externalInstanceIds: string[];
  readonly externalRefusedRows: Map<string, DeclaredExternalInstance>;
  readonly extraIds: string[];
  readonly modelBoundaries: Map<string, { owner: PeerAdapter; token: object; turn?: object; nativeStarted?: true; }>;
  readonly modelFallback: (peer: string) => { model?: string; source: Exclude<ModelSource, "override">; };
  readonly modelLatches: ModelOverrideLatches;
  readonly modelOverrides: ModelOverrides;
  readonly modelUnsupported: (peer: string) => RuntimeModelStatus["unsupported"] | undefined;
  readonly restored: RestartSnapshot | undefined;
  readonly SUPPORTED_PEERS: readonly string[];
  readonly stopping: boolean;
  readonly turns: ReadonlyMap<string, { id: string }>;
  readonly writeStatus: () => void;
}

export function createDaemonModelCommands(scope: DaemonModelCommandsScope) {
  const runtimeModelRow = (peer: string) => scope.modelLatches.status(peer, scope.bus.peers.get(peer), scope.modelFallback(peer), scope.modelUnsupported(peer));
  const MODEL_DISPLAY_ROWS_MAX = 512;
  const runtimeModelRows = (): RuntimeModelStatus[] | undefined => {
    const ids = new Set<string>();
    const add = (id: string) => { if (scope.peerIdPattern.test(id)) ids.add(id); return ids.size <= MODEL_DISPLAY_ROWS_MAX; };
    // Stop at the first overflow: existing legacy attachments are not admission-bounded by this display ceiling.
    for (const id of scope.SUPPORTED_PEERS) if (!add(id)) return undefined;
    for (const id of scope.configuredIds) if (!add(id)) return undefined;
    for (const id of scope.extraIds) if (!add(id)) return undefined;
    for (const peer of scope.restored?.peers ?? []) if (peer.externalInstance && !add(peer.id)) return undefined;
    for (const id of scope.externalInstanceIds) if (!add(id)) return undefined;
    for (const id of scope.externalRefusedRows.keys()) if (!add(id)) return undefined;
    for (const id of scope.bus.peers.keys()) if (!add(id)) return undefined;
    for (const row of scope.modelOverrides.list()) if (!add(row.peer)) return undefined;
    return [...ids].sort().map(runtimeModelRow);
  };
  const runtimeModelProjection = () => {
    try { const rows = runtimeModelRows(); if (rows) return { runtimeModels: rows }; }
    catch { /* Model metadata failure is not whole-daemon status failure. The explicit list keeps its refusal. */ }
    return { runtimeModels: [] as RuntimeModelStatus[], runtimeModelsUnavailable: true as const };
  };
  const modelSelection = (peer: string) => {
    const owner = scope.bus.peers.get(peer);
    if (!owner || scope.modelUnsupported(peer)) throw new Error("model selection has no current supported owner; inspect ahub status and restart the peer before retrying");
    let boundary = scope.modelBoundaries.get(peer);
    if (!boundary || boundary.owner !== owner) {
      if (boundary) scope.modelLatches.forget(peer);
      boundary = { owner, token: {}, ...(scope.turns.get(peer) ? { turn: scope.turns.get(peer) } : {}) };
      scope.modelBoundaries.set(peer, boundary);
    }
    const captured = boundary;
    const selection = scope.modelLatches.capture(peer, owner, captured.token, () => !scope.stopping && scope.bus.peers.get(peer) === owner
      && scope.modelBoundaries.get(peer) === captured && (!captured.turn || scope.turns.get(peer) === captured.turn));
    return { model: selection.model, applied: (nativeModel?: string) => { selection.applied(nativeModel); if (!scope.stopping) scope.writeStatus(); }, rejected: () => {
      if (scope.stopping || scope.bus.peers.get(peer) !== owner || scope.modelBoundaries.get(peer) !== captured || captured.nativeStarted
        || captured.turn && scope.turns.get(peer) !== captured.turn) return;
      if (scope.modelLatches.end(peer, captured.token, true)) { scope.modelBoundaries.delete(peer); scope.writeStatus(); }
    } };
  };
  const acpModelSelection = (peer: string) => {
    if (scope.modelUnsupported(peer)) {
      if (scope.modelOverrides.get(peer)) throw new Error("retained model override has no current receipt-verified ACP setter; clear it with ahub model clear or restart a supported peer before retrying");
      return undefined; // An unavailable optional setter must not break ordinary no-override ACP work.
    }
    return modelSelection(peer);
  };
  return { runtimeModelRow, runtimeModelRows, runtimeModelProjection, acpModelSelection, modelSelection };
}
