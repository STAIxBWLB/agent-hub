import { builtinPolicyOf as definitionOf } from "../adapters/declaration-data.ts";
import type { AdapterDefinition, ProjectAdapterCatalog, KindMap, StartForm } from "../adapters/registry-types.ts";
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
  if (definition?.permission.unmanaged) return `${peer}: native policy unmanaged; NO hub sandbox; approvals belong to its native tools`;
  if (definition?.trust.hubSandboxed) return `${peer}: inside hub sandbox, path guard and denylist`;
  if (definition?.transport === "claude-channel" || definition?.transport === "codex-appserver") return `${peer}: native vendor bounds; no hub sandbox`;
  return `${peer}: runs its own tools; NO hub sandbox`;
}
/** What a mode lets a peer do without asking, in one line a person reads before choosing it (#269). */
export function permissionGrant(peer: string, mode: PermissionMode, instances?: KindMap, catalog?: ProjectAdapterCatalog): string {
  const grant = (catalog?.definitionOf ?? definitionOf)(peer, instances)?.permission.grants?.[mode];
  if (grant !== undefined) return grant;
  if (mode === "ask") return "every write, edit and shell command asks";
  return mode === "never-ask" ? "every tool runs without asking, inside the hub sandbox and path guard" : "write, edit and proven bounded read-only shell commands inside the project run without asking; other shell commands and git writes still ask";
}

/**
 * #2339: the permission facts a view may show for one peer. Every field names a declaration field or a host fact; `text` is
 * only ever text the adapter declared for this form and mode, so a peer whose declaration is silent reads unknown instead of
 * borrowing the hub's own wording or another start form's note. Read-only inspection of these facts asks nothing of anyone.
 */
// used-by: test/permission-view.test.ts
export interface EffectivePermissionInput {
  peer: string;
  /** The peer's own definition, or absent for an id no declaration covers. */
  definition?: { permission?: AdapterDefinition["permission"]; trust?: AdapterDefinition["trust"] };
  /** The form this peer runs in: the declared `start_mode` for an instance, else the definition's default form. */
  form?: StartForm;
  /** `attached` for a live socket, `offline` for a declared instance that is not running. */
  state?: string;
  readOnly?: boolean;
  /** The hub's own `--unattended` run flag. */
  hubUnattended?: boolean;
  /** The flag this peer's launch carried, where the hub tracks it. */
  peerUnattended?: boolean;
  /** The hub mode in force, when the hub holds one for this peer. */
  mode?: PermissionMode;
  /** The mode the runtime reported, when it differs from the hub's choice. */
  nativeMode?: PermissionMode;
}

interface EffectivePermission {
  /** `unmanaged` when no hub mode exists for this form, `unknown` when the declaration says nothing this view can show. */
  mode: PermissionMode | "unmanaged" | "unknown";
  /** The declaration field or host fact that decided `mode` and `text`. */
  source: string;
  sandbox: "hub" | "none" | "unknown";
  /** The declared native mode id for the hub mode, where the definition maps one. */
  native?: string;
  /** Declared text for this form and mode. Absent means the declaration names nothing here. */
  text?: string;
  /** A hub launch fact: named beside the declaration, never used in place of it. */
  unattended: boolean;
}

export function effectivePermission(input: EffectivePermissionInput): EffectivePermission {
  const unattended = input.peerUnattended === true || input.hubUnattended === true;
  if (!input.definition) return { mode: "unknown", source: "no adapter declaration", sandbox: "unknown", unattended };
  // The sandbox is a trust fact: a declaration that names it keeps it even where it declares no permission block.
  const sandbox = input.definition.trust === undefined ? "unknown" as const : input.definition.trust.hubSandboxed ? "hub" as const : "none" as const;
  const base = { sandbox, unattended };
  const permission = input.definition.permission;
  if (!permission) return { ...base, mode: "unknown", source: "no permission declaration" };
  if (input.readOnly) return { ...base, mode: "ask", source: "instance readOnly", text: "read-only instance: reads, searches and thoughts only" };
  // A form the declaration names as unmanaged has no hub mode to report, and no other form's note stands in for it.
  if (input.form !== undefined && permission.unmanagedForms?.includes(input.form)) {
    return { ...base, mode: "unmanaged", source: `permission.unmanagedForms (${input.form})`, text: permission.unmanagedStatusNote ?? permission.unmanagedNote ?? permission.unmanaged };
  }
  if (permission.unmanaged !== undefined) {
    return { ...base, mode: "unmanaged", source: "permission.unmanaged", text: permission.unmanagedStatusNote ?? permission.unmanagedNote ?? permission.unmanaged };
  }
  const mode = input.nativeMode ?? input.mode;
  if (mode === undefined) return { ...base, mode: "unknown", source: "no hub mode and no reported mode" };
  const native = permission.genericAcp?.modes?.[mode];
  if (permission.genericAcp !== undefined && native === undefined) return { ...base, mode: "unknown", source: `permission.genericAcp.modes has no ${mode} mapping` };
  const text = permission.grants?.[mode];
  return { ...base, mode, native, text, source: text === undefined ? `permission.grants has no ${mode} text` : `permission.grants.${mode}` };
}
