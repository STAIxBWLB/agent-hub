import type { Database } from "./db-schema.ts";
import { GuidanceProbeError, type ProbeKey } from "./guidance-probes.ts";

type CancellationState = { cancelRequested: boolean; sessions: readonly { state: string }[] };
type Lane = { manifestId: string };

export function releaseCancelledLaneIfIdle(db: Database, key: ProbeKey, state: CancellationState, lanes: Iterable<Lane>): void {
  if (!state.cancelRequested || state.sessions.some(session => session.state === "reserved" || session.state === "running")) return;
  const current = [...lanes];
  if (current.length > 1) throw new GuidanceProbeError("storage");
  if (current[0]?.manifestId !== key.id) return;
  db.query("DELETE FROM guidance_probe_lanes WHERE project=? AND manifest_id=?").run(key.projectKey, key.id);
}
