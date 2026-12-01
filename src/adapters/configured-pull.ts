import type { AdapterDefinition } from "./registry-types.ts";
import type { ConfiguredPullAdapterConfig } from "./configured-adapter-policy.ts";
import { freeze } from "./configured-adapter-policy.ts";
import { presetStatusById } from "./presets.ts";
import { shellQuote } from "../cli/shell-quote.ts";

/** One status line shown for a pull kind: what its session can and cannot do. */
export const CONFIGURED_PULL_NOTICE = "pull-only TUI: messages wait for hub_inbox; no pushed delivery, no task ownership, no hub permission mode or session recovery";

const declarations = new WeakMap<AdapterDefinition, ConfiguredPullAdapterConfig>();
/** The checked declaration behind a pull definition, for the launcher; `undefined` for any other definition. */
export function pullDeclarationOf(definition: AdapterDefinition | undefined): ConfiguredPullAdapterConfig | undefined {
  return definition === undefined ? undefined : declarations.get(definition);
}

/** #1809: a person's own TUI that reaches the hub through the MCP bridge in its pull-only peer mode (as agy does). Cloud trust, off roster, never pushed to, never an owner. */
export function configuredPullDefinition(kind: string, declaration: ConfiguredPullAdapterConfig): AdapterDefinition {
  const { command, args, roles, preset } = declaration;
  const displayName = preset === undefined ? declaration.displayName : `${declaration.displayName} (${presetStatusById(preset)})`;
  const argv = [command, ...args];
  const definition = freeze<AdapterDefinition>({
    api: 1, kind, family: kind, displayName, roles, tasks: false, transport: "ws-pull", optional: true, defaultOnRoster: false,
    trust: { onPrem: false, hubSandboxed: false }, identity: { mcp: "channel-plugin" },
    start: {
      forms: ["tui"], defaultForm: "tui", conductorStartable: false, hubSwitches: [], ownedFlags: [],
      launch: context => ({ cmd: command, args: [...args, ...context.userArgs], metadata: { packageEntrypoint: context.entrypoint, argv: [...argv, ...context.userArgs], command: [...argv, ...context.userArgs].map(shellQuote).join(" "), env: {} } }),
      conductorStartArgs: given => given.length ? new Error(`conductor starts accept no launch overrides; use ahub ${kind}`) : {},
    },
    attach: { externalHello: true, pullOnlyForms: ["tui"], pullOnlyNotice: CONFIGURED_PULL_NOTICE },
    permission: { unmanaged: `${kind} selects its own permission mode in its TUI; no hub permission mode`, unmanagedForms: ["tui"], unmanagedNote: `${kind} approves tools in its own TUI; no hub permission mode`, unmanagedStatusNote: "unmanaged native permission policy" },
    session: { idField: "sessionId", currentId: () => undefined, freshOnRestore: true, recoveryRefusal: () => `${kind} is a pull-only session with no retained state; start it again with ahub ${kind}` },
    turnEnd: "adapter",
    cli: { command: kind, startWords: () => [kind] },
    display: { palette: { fg: "white", bg: "black" } },
  });
  declarations.set(definition, declaration);
  return definition;
}
