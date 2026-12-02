import { LIGHT_NATIVE_CLI_ENTRIES } from "./definitions/native-light-cli.ts";
import { isBuiltinAdapterKind } from "./definitions/native-help.ts";
import { createPolicyCatalog } from "./declaration-data.ts";
import type { AdapterDefinition, ProjectAdapterCatalog } from "./registry-types.ts";

export { CONDUCTOR_START_PEERS, conductorStartText, DECLARATION_SUPPORTED_PEERS, DECLARATION_PLANNER_PEERS,
  DECLARATION_REVIEW_POOL_KINDS, DECLARATION_DEFAULT_REVIEW_POOL, DECLARATION_START_MODE_PEERS } from "./declaration-data.ts";

function entryFor(kind: string): AdapterDefinition["cli"]["entry"] {
  if (!isBuiltinAdapterKind(kind)) return;
  if (Object.hasOwn(LIGHT_NATIVE_CLI_ENTRIES, kind)) {
    const { lifecycleAdmission, execute } = LIGHT_NATIVE_CLI_ENTRIES[kind as keyof typeof LIGHT_NATIVE_CLI_ENTRIES];
    return { lifecycleAdmission, execute };
  }
  return { lifecycleAdmission: kind !== "pi" && kind !== "local", execute: async context => {
    const { definitionOf } = await import("./registry.ts");
    await definitionOf(kind)!.cli.entry!.execute(context);
  } };
}

export function createProjectDeclarationCatalog(raw?: unknown, external: readonly AdapterDefinition[] = []): ProjectAdapterCatalog {
  return createPolicyCatalog(raw, external, entryFor);
}

export const builtinDeclarationOf = createProjectDeclarationCatalog().definitionOf;
