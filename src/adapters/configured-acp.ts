import { ACP_ACTIVITY } from "./definitions/native-activity.ts";
import { configuredPullDefinition } from "./configured-pull.ts";
import type { ConfiguredPrintAdapterConfig } from "./configured-print.ts";
import type { AdapterDefinition } from "./registry-types.ts";
import type { PermissionMode } from "../hub/permission-mode.ts";
import { shellQuote } from "../cli/shell-quote.ts";
import { readConfiguredAdapters, configuredHeadlessFactory, MODES, freeze } from "./configured-adapter-policy.ts";
import { presetStatusById } from "./presets.ts";
export { CONFIGURED_ACP_RESERVED_COMMANDS, type ConfiguredAdapterConfig } from "./configured-adapter-policy.ts";

function configuredPrintDefinition(kind: string, declaration: ConfiguredPrintAdapterConfig): AdapterDefinition {
  const { displayName, roles: advisory } = declaration;
  return freeze<AdapterDefinition>({
    api: 1, kind, family: kind, displayName, roles: advisory, transport: "hub-native", optional: true, defaultOnRoster: false,
    trust: { onPrem: false, hubSandboxed: true }, identity: { mcp: "none" },
    start: {
      daemonPort: "configured-print", forms: ["headless"], defaultForm: "headless", conductorStartable: false, hubSwitches: [], ownedFlags: [],
      preflight: request => request.form && request.form !== "headless" ? "configured print supports headless only" : undefined,
      create: context => {
        if (!("configuredPrint" in context.daemon)) throw new Error("configured print transport options required");
        const { ConfiguredPrintPeer } = require("./configured-print.ts") as typeof import("./configured-print.ts");
        return new ConfiguredPrintPeer(context.instance, { ...context.daemon.configuredPrint, declaration });
      },
    },
    permission: { unmanaged: "configured print has no native approval channel; read-only sandbox applies" },
    session: { idField: "sessionId", currentId: () => undefined, recoveryRefusal: () => "configured print has no retained session; stop it before recovery and start it again afterwards" },
    turnEnd: "adapter", cli: { command: kind, launchConfigKeys: [`adapters.${kind}.command`, `adapters.${kind}.args`], startWords: () => [kind] },
    display: { palette: { fg: "white", bg: "black" } },
  });
}

const configuredFactories = new WeakMap<AdapterDefinition, boolean>();

export function declaredConfiguredFactory(definition: AdapterDefinition): boolean | undefined {
  return configuredFactories.get(definition);
}

/** Bind the checked declarations to drivers only in the executable registry. */
export function configuredAcpDefinitions(raw: unknown, builtinKinds: readonly string[]): readonly AdapterDefinition[] {
  return Object.freeze(readConfiguredAdapters(raw, builtinKinds).map(policy => {
    const definition = configuredDefinition(policy);
    configuredFactories.set(definition, configuredHeadlessFactory(policy));
    return definition;
  }));
}

function configuredDefinition(policy: ReturnType<typeof readConfiguredAdapters>[number]): AdapterDefinition {
  if (policy.type === "print") return configuredPrintDefinition(policy.kind, policy.declaration);
  if (policy.type === "pull") return configuredPullDefinition(policy.kind, policy.declaration);
  const { kind, command, args, argv, roles, identity, preset, modes, readOnly, nativePolicy } = policy;
  // #1809: a kind written from a preset carries its status word wherever its name is shown; a preset the file does not know is untested.
  const displayName = preset === undefined ? policy.displayName : `${policy.displayName} (${presetStatusById(preset)})`;
  const definition: AdapterDefinition = {
    api: 1, kind, family: kind, displayName, transport: "acp", roles, optional: true, defaultOnRoster: false,
    trust: { onPrem: false, hubSandboxed: false }, identity: { mcp: "acp-session" }, instances: { mode: "headless" },
    start: {
      daemonPort: "acp", forms: ["headless"], defaultForm: "headless", conductorStartable: true, hubSwitches: [], ownedFlags: [],
      exclusiveStartRefusal: "configured ACP start already in progress; retry after it settles",
      preflight: request => request.form !== undefined && request.form !== "headless" ? `${kind}: configured ACP supports headless only`
        : !identity ? `${kind}: native identity is unverified; configure the observed name/version pin before starting` : undefined,
      launch: context => {
        if (context.form !== "headless") throw new Error(`${kind}: configured ACP supports headless only`);
        return { cmd: command, args: [...args], metadata: { packageEntrypoint: context.entrypoint, argv: [...argv], command: argv.map(shellQuote).join(" "), env: {} } };
      },
      create: context => {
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
      conductorStartArgs: args => args.length ? new Error("configured ACP starts accept no launch overrides") : {},
    },
    permission: { genericAcp: nativePolicy, grants: Object.fromEntries(MODES.map(mode => [mode, modes?.[mode as PermissionMode] ? `${kind}: asks native ACP to select configured ${mode} mode; native tool policy applies; NO hub sandbox` : `${kind}: no configured native mapping for ${mode}; NO hub sandbox`])), ...(!modes || !Object.keys(modes).length ? { unmanaged: `${kind}: native policy unmanaged; no configured permission map; NO hub sandbox` } : {}) },
    // ponytail: configured ACP has no verified controlled-recovery driver. Add catalog-bound restoration
    // with native session/group receipts before enabling controlled recovery; explicit/crash load stays fenced.
    session: { idField: "sessionId", currentId: peer => { const id = peer.recoveryMetadata?.().sessionId; return typeof id === "string" ? id : undefined; }, launchKind: "acp", resumeById: true, recoveryRefusal: () => "configured ACP has no verified controlled-recovery driver; stop it explicitly and restart with its recorded native session id" },
    turnEnd: "adapter", cli: { command: kind, launchConfigKeys: [`adapters.${kind}.command`, `adapters.${kind}.args`], startWords: () => [kind] },
    display: { palette: { fg: "white", bg: "black" } },
  };
  return freeze(definition);
}
