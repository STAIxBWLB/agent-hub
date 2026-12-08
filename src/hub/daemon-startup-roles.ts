import type { Bus } from "./bus.ts";
import type { HubConfig } from "./config.ts";
import type { eventLog, RoleIdentity } from "./events.ts";
import { roleContract } from "./hub-tools.ts";
import type { resolveProfile } from "./profiles.ts";
import { catalogAssignments, selectedRoles, roleIdentity, type loadRoleCatalog } from "./roles.ts";
import type { SdlcConfig } from "./sdlc.ts";
import type { createProjectAdapterCatalog } from "../adapters/registry.ts";

interface StartupRoleScope {
  readonly config: HubConfig;
  readonly catalog: ReturnType<typeof loadRoleCatalog>;
  readonly resolvedProfile: ReturnType<typeof resolveProfile>;
  readonly roleAssignments: ReturnType<typeof catalogAssignments>;
  readonly definitionOf: ReturnType<typeof createProjectAdapterCatalog>["definitionOf"];
  readonly lifecycleConfig: SdlcConfig;
  readonly event: ReturnType<typeof eventLog>;
  readonly log: (line: string) => void;
  readonly bus: Bus;
}

export function createStartupRoles(scope: StartupRoleScope) {
  const { config, catalog, resolvedProfile, roleAssignments, definitionOf, lifecycleConfig, event, log } = scope;
  const compatibleRoles = (peer: string) => [...catalog.roles.values()].filter(role => role.base.some(base => config.roles[peer]?.includes(base))).map(role => role.id).sort();
  const configuredRoles = (peer: string) => selectedRoles(peer, config.roles, roleAssignments, catalog).map(role => role.id);
  const dataRoleContract = (peer: string, contract: string) => config.data?.readonly.length && definitionOf(peer)?.trust.hubSandboxed === true
    ? contract + "\nManaged bash/git are filesystem read-only while data.readonly is active. Read data and return stdout; use managed write/edit only for unprotected outputs."
    : contract;
  const preparedSessionRoles = new Map<string, string[]>();
  const preparedSessionRoleIdentities = new Map<string, RoleIdentity[]>();
  function roleState(peer: string) {
    let configured: string[] = [], note: string | undefined;
    try { configured = configuredRoles(peer); } catch { note = "catalog selection is incompatible or unavailable"; }
    const prepared = preparedSessionRoles.get(peer);
    const active = scope.bus.peers.get(peer)?.state !== "offline" && scope.bus.peers.has(peer);
    let desired = configured;
    try { desired = selectedRoles(peer, config.roles, { ...resolvedProfile.catalog_roles, ...catalogAssignments(config.catalog_roles) }, catalog).map(role => role.id); }
    catch { note = "catalog selection is incompatible or unavailable"; }
    const value = active ? prepared ?? null : configured;
    return { value, values: compatibleRoles(peer), ...(JSON.stringify(value) !== JSON.stringify(desired) ? { pending: desired } : {}), ...(note ? { note } : active && !prepared ? { note: "Current session guidance is unconfirmed; configuration is not receipt of model consumption." } : {}) };
  }
  const prepareRoleSelection = (peer: string) => { roleAssignments[peer] = catalogAssignments(config.catalog_roles)[peer] ?? resolvedProfile.catalog_roles[peer] ?? []; };
  function sessionRoleContract(peer: string): string {
    try {
      prepareRoleSelection(peer);
      const selected = selectedRoles(peer, config.roles, roleAssignments, catalog);
      preparedSessionRoles.set(peer, selected.map(role => role.id));
      preparedSessionRoleIdentities.set(peer, selected.map(roleIdentity));
      if (selected.length) event({ type: "role", peer, actor: "config", stage: "prepared", roles: selected.map(roleIdentity) });
      return dataRoleContract(peer, roleContract(peer, config.roles, selected, resolvedProfile, lifecycleConfig.mode !== "off"));
    } catch (error) {
      preparedSessionRoles.delete(peer);
      preparedSessionRoleIdentities.delete(peer);
      log(`catalog role assignment refused for ${peer}: ${(error as Error).message}`);
      const fallback = dataRoleContract(peer, roleContract(peer, config.roles, [], resolvedProfile, lifecycleConfig.mode !== "off"));
      preparedSessionRoles.set(peer, []);
      preparedSessionRoleIdentities.set(peer, []);
      return fallback;
    }
  }
  return { compatibleRoles, preparedSessionRoles, preparedSessionRoleIdentities, roleState, prepareRoleSelection, sessionRoleContract };
}
