import { createProjectDeclarationCatalog } from "../adapters/declaration-catalog.ts";
import { readInstanceConfigLayers, readInstanceConfigWithCatalog, readInstanceRoles, type InstanceConfigLayer, type InstanceRoleConfig } from "../adapters/declaration-data.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";
export { INSTANCE_CONFIG_FILES, readInstanceConfigLayers, withoutInertInstancePolicy, type InstanceConfigLayer, type InstanceRoleConfig, type DeclaredExternalInstance } from "../adapters/declaration-data.ts";

export function readInstanceConfig(cwd: string, layers: readonly InstanceConfigLayer[] = readInstanceConfigLayers(cwd), externalDefinitions?: readonly AdapterDefinition[]): InstanceRoleConfig {
  const { createProjectAdapterCatalog } = require("../adapters/registry.ts") as typeof import("../adapters/registry.ts");
  return readInstanceConfigWithCatalog(cwd, layers, externalDefinitions, createProjectAdapterCatalog);
}

/** A CLI declaration lookup carries policy, with no external execution authority. */
export function readStartupInstanceConfig(cwd: string, layers: readonly InstanceConfigLayer[] = readInstanceConfigLayers(cwd)): InstanceRoleConfig {
  return readInstanceConfigWithCatalog(cwd, layers, undefined, createProjectDeclarationCatalog);
}

/** Capture ordinary role policy and trusted instance declarations together, without loading daemon configuration. */
export function readInstanceRoleConfig(cwd: string, layers: readonly InstanceConfigLayer[] = readInstanceConfigLayers(cwd)): InstanceRoleConfig & { roles: Record<string, string[]> } {
  return readInstanceRoles(readInstanceConfig(cwd, layers), layers);
}

export function readStartupInstanceRoleConfig(cwd: string, layers: readonly InstanceConfigLayer[] = readInstanceConfigLayers(cwd)): InstanceRoleConfig & { roles: Record<string, string[]> } {
  return readInstanceRoles(readStartupInstanceConfig(cwd, layers), layers);
}
