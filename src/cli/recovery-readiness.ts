type Adapter = { session: { readiness?: (peer: never) => unknown } };
type Instances = { catalog: { definitionOf(peer: string, instances: any): Adapter | undefined }; instances?: unknown };

/**
 * #2272: attach each live peer's recovery readiness, read from the adapter the planner resolves for it (a declared instance such as
 * jcode-local included). An offline row projects nothing: the planner skips offline peers, so the warning clears once the prescribed stop has run.
 */
export function projectRecoveryReadiness(peers: Record<string, unknown>, builtin: (peer: string) => Adapter | undefined, declared: () => Instances): void {
  let bound: Instances | undefined;
  const adapterOf = (peer: string): Adapter | undefined => {
    const found = builtin(peer);
    if (found) return found;
    try { bound ??= declared(); return bound.catalog.definitionOf(peer, bound.instances); } catch { return undefined; }
  };
  for (const [peer, row] of Object.entries(peers)) {
    if (!row || typeof row !== "object") continue;
    const state = (row as { state?: unknown }).state;
    if (typeof state !== "string" || state === "offline") continue;
    const readiness = adapterOf(peer)?.session.readiness?.({ id: peer, state } as never);
    if (readiness) Object.assign(row as object, { recoveryReadiness: readiness });
  }
}
