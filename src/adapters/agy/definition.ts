import { NATIVE_ROUTING_POLICY, NATIVE_ADAPTER_POLICY } from "../definitions/native-adapter-policy.ts";
import { runAgyEntry } from "./entry.ts";
import type { AdapterDefinition, LaunchContext, LaunchPlan } from "../registry-types.ts";
import { AGY_REVIEWER_VARIANT } from "../definitions/reviewer-variants.ts";
import { NATIVE_FACTS_HOOKS } from "../native-facts-hooks.ts";

const DISPLAY = { palette: { fg: "#6558a6", bg: "#f1effa" } };
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

function agyLaunch(ctx: LaunchContext): LaunchPlan {
  const argv = ["agy", ...ctx.userArgs], command = argv.map(shellQuote).join(" ");
  const metadata = { packageEntrypoint: ctx.entrypoint, command, argv, env: {}, kind: "agy", peer: ctx.instance } as LaunchPlan["metadata"] & { kind: "agy"; peer: string };
  return { cmd: "agy", args: ctx.userArgs, metadata };
}

/** Antigravity is an unmanaged, pull-only peer attached from its native project plugin. */
export const AGY_DEFINITION: AdapterDefinition = {
  ...NATIVE_ADAPTER_POLICY.agy.metadata,
  start: {
    ...NATIVE_ADAPTER_POLICY.agy.start,
    launch: agyLaunch,
    conductorStartArgs: args => args.length ? new Error("conductor starts accept no launch overrides; use ahub agy") : {},
  },

  attach: { externalHello: true,
    pullOnlyForms: ["tui"],
    recoveryLaunch: instance => ({ kind: "agy", peer: instance }),
    pullOnlyNotice: "pull-only: messages wait for hub_inbox; permission modes and session recovery are not managed",
  },

  session: {
    idField: "sessionId",
    currentId: () => undefined,
    freshOnRestore: true,
    recoveryRefusal: () => "Antigravity session continuity and resume are unavailable until native behavior is verified",
  },
  turnEnd: "native-hook",
  cli: { ...NATIVE_ADAPTER_POLICY.agy.cli, entry: { lifecycleAdmission: true, execute: runAgyEntry } },
  display: DISPLAY,
  routing: NATIVE_ROUTING_POLICY.agy,
  reviewer: { defaultPool: false, declaration: "automatic", unavailable: "agy is an implementer peer (#485)" },
  reviewerVariant: AGY_REVIEWER_VARIANT,
  hooks: { factsHook: NATIVE_FACTS_HOOKS.agy },
};
