import type { AdapterDefinition } from "../registry-types.ts";
import {
  piConfigSchema, localConfigSchema, piRoutingSchema, localRoutingSchema,
  PI_SETTINGS, PI_RESTART_REASONS, LOCAL_RESTART_REASONS, piEffectiveConfig,
} from "./native-config-policy.ts";

type NativeConfigurationPolicy = NonNullable<AdapterDefinition["configuration"]>;

export const PI_CONFIGURATION: NativeConfigurationPolicy = Object.freeze({
  schema: piConfigSchema, routingSchema: piRoutingSchema, settings: PI_SETTINGS,
  restartReasons: PI_RESTART_REASONS, validateEffective: piEffectiveConfig,
});
export const LOCAL_CONFIGURATION: NativeConfigurationPolicy = Object.freeze({
  schema: localConfigSchema, routingSchema: localRoutingSchema, restartReasons: LOCAL_RESTART_REASONS,
});

/** Fixed native configuration providers in the registry's validation order. */
export const NATIVE_CONFIGURATION: readonly NativeConfigurationPolicy[] = Object.freeze([PI_CONFIGURATION, LOCAL_CONFIGURATION]);
