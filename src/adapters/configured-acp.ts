import { ACP_ACTIVITY } from "./definitions/native-activity.ts";
import { compileConfiguredDefinitions, type ConfiguredRuntimeFactories } from "./declaration-data.ts";
export { declaredConfiguredFactory } from "./declaration-data.ts";
export { CONFIGURED_ACP_RESERVED_COMMANDS, type ConfiguredAdapterConfig } from "./configured-adapter-policy.ts";

const factories: ConfiguredRuntimeFactories = {
  print: declaration => context => {
    if (!("configuredPrint" in context.daemon)) throw new Error("configured print transport options required");
    const { ConfiguredPrintPeer } = require("./configured-print.ts") as typeof import("./configured-print.ts");
    return new ConfiguredPrintPeer(context.instance, { ...context.daemon.configuredPrint, declaration });
  },
  acp: ({ kind, argv, identity, readOnly, nativePolicy }) => context => {
    if (!("acp" in context.daemon)) throw new Error(`${kind}: ACP transport options required`);
    if (context.permission === "read-only" && !readOnly) throw new Error(`${kind}: read-only native mode is not configured`);
    if (!identity) throw new Error(`${kind}: native identity is unverified; configure the observed name/version pin before starting`);
    const { AcpPeer } = require("./acp.ts") as typeof import("./acp.ts");
    return new AcpPeer(context.instance, { ...context.daemon.acp, kind, cmd: [...argv], qwen025: false,
      expectedAgent: identity, requireLoadSessionEcho: true, requireOwnedGroup: true,
      activityKinds: ACP_ACTIVITY,
      permissionMode: context.permission === "read-only" ? "ask" : context.permission,
      nativePolicy: { ...nativePolicy, lockedReadOnly: context.permission === "read-only" }, mcpServers: context.mcpServers });
  },
};

export function configuredAcpDefinitions(raw: unknown, builtinKinds: readonly string[]) {
  return compileConfiguredDefinitions(raw, builtinKinds, factories);
}
