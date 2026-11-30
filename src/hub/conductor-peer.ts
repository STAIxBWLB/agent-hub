import { PreEffectToolRefusal } from "./tool-refusal.ts";

// #1778 T2b: the conductor-role validation, moved out of conductor.ts so the Claude channel's config path (instance-config.ts) no longer reaches
// the task board through conductor.ts -> tasks.ts. conductor.ts re-exports `conductorPeer`, so every other importer is unchanged. No behavior change.
const PEER = /^[a-z][a-z0-9-]{0,31}$/;
export const peerId = (value: unknown, preEffect = false): string => {
  if (typeof value !== "string" || /\s/.test(value) || !PEER.test(value) || ["user", "hub", "digest"].includes(value)) throw new (preEffect ? PreEffectToolRefusal : Error)("peer must be a valid agent peer id");
  return value;
};

/** Validate before listening; missing configuration grants nobody the conductor role. */
export function conductorPeer(roles: unknown): string | null {
  if (roles === undefined) return null;
  if (!roles || typeof roles !== "object" || Array.isArray(roles)) throw new Error("roles must be an object of peer role lists");
  let conductor: string | null = null;
  for (const [peer, list] of Object.entries(roles)) {
    peerId(peer);
    if (!Array.isArray(list) || list.some((r) => typeof r !== "string")) throw new Error(`roles.${peer} must be a list of role names`);
    if (!list.includes("conductor")) continue;
    if (conductor !== null) throw new Error("roles may name at most one conductor peer");
    conductor = peer;
  }
  return conductor;
}
