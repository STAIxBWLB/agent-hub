import { builtinPolicyOf as definitionOf } from "../adapters/declaration-data.ts";
import type { ProjectAdapterCatalog, KindMap } from "../adapters/registry-types.ts";
import { isPermissionMode, type PermissionMode } from "./permission-paths.ts";
export * from "./permission-paths.ts";
export { KIMI_MODE_IDS } from "../adapters/definitions/kimi-native.ts";
export { QWEN_MODE_IDS } from "../adapters/definitions/qwen-native.ts";

export function permissionDefaults(value: unknown, instances?: KindMap, catalog?: ProjectAdapterCatalog): Record<string, PermissionMode> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("permission_modes must be an object with ask, ask-when-needed or never-ask values");
  const result: Record<string, PermissionMode> = {};
  for (const [peer, mode] of Object.entries(value)) {
    const definition = typeof peer === "string" ? (catalog?.definitionOf ?? definitionOf)(peer, instances) : undefined;
    if (!definition) throw new Error(`permission_modes.${peer}: unsupported peer`);
    if (instances && Object.hasOwn(instances, peer) && (instances[peer] as { readOnly?: boolean })?.readOnly) throw new Error(`permission_modes.${peer}: read-only ceiling is locked`);
    if (definition.permission.genericAcp && (!definition.permission.genericAcp.modes || typeof mode !== "string" || !Object.hasOwn(definition.permission.genericAcp.modes, mode))) throw new Error(`permission_modes.${peer}: native mode mapping is unavailable`);
    if (definition.permission.unmanaged) throw new Error(`${definition.displayName} native policy is unmanaged; no hub permission_modes.${peer} mapping exists`);
    if (!isPermissionMode(mode)) throw new Error(`permission_modes.${peer} must be ask, ask-when-needed or never-ask`);
    result[peer] = mode;
  }
  return result;
}
/** Approval frequency does not create a common sandbox across native peers. */
export function permissionBoundary(peer: string, instances: KindMap | undefined, catalog: ProjectAdapterCatalog): string {
  const definition = catalog.definitionOf(peer, instances);
  // An unmanaged native policy says nothing about where the tools run, so the sandbox the declaration does claim is named (#2274).
  // The policy state itself is the declaration's own reason, which its caller prints above this boundary.
  if (definition?.permission.unmanaged)
    return definition.trust.hubSandboxed
      ? `${peer}: inside hub sandbox, path guard and denylist; approvals belong to its native tools`
      : `${peer}: NO hub sandbox; approvals belong to its native tools`;
  if (definition?.trust.hubSandboxed) return `${peer}: inside hub sandbox, path guard and denylist`;
  if (definition?.transport === "claude-channel" || definition?.transport === "codex-appserver") return `${peer}: native vendor bounds; no hub sandbox`;
  return `${peer}: runs its own tools; NO hub sandbox`;
}
/** What a mode lets a peer do without asking, in one line a person reads before choosing it (#269). */
export function permissionGrant(peer: string, mode: PermissionMode, instances?: KindMap, catalog?: ProjectAdapterCatalog): string {
  const definition = (catalog?.definitionOf ?? definitionOf)(peer, instances);
  const grant = definition?.permission.grants?.[mode];
  if (grant !== undefined) return grant;
  // A declaration that maps this mode to a native one but states no grant keeps that mode as the decider: a mode id is not a
  // policy, so the hub claims nothing for it (#2274).
  if (definition?.permission.genericAcp) return "the configured native mode decides what runs without asking; no hub grant is declared";
  if (mode === "ask") return "every write, edit and shell command asks";
  // The fallback may only claim the hub sandbox where the declaration claims it too (#2274).
  if (mode === "never-ask")
    return definition?.trust.hubSandboxed === true
      ? "every tool runs without asking, inside the hub sandbox and path guard"
      : "every tool runs without asking, with no hub sandbox or path guard";
  return "write, edit and proven bounded read-only shell commands inside the project run without asking; other shell commands and git writes still ask";
}
