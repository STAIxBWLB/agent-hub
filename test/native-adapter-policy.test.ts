import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { findForbiddenChains } from "../scripts/check-import-graph.ts";
import { ADAPTERS, deriveAdapterLists, isFixedBuiltinDefinition } from "../src/adapters/registry.ts";
import type { AdapterDefinition } from "../src/adapters/registry-types.ts";
import { helpEntries } from "../src/cli/help.ts";
import { NATIVE_CONFIGURATION } from "../src/adapters/definitions/native-configuration.ts";


function policy(definition: AdapterDefinition) {
  const { kind, family, displayName, transport, projection, roles, optional, defaultOnRoster, trust,
    start, identity, instances, attach, permission, configuration, cli } = definition;
  const { command, usage, authority, personOnlyFlags, launchConfigKeys, previewArgs } = cli;
  return {
    kind, family, displayName, transport, projection, roles, optional, defaultOnRoster, trust,
    start: { forms: start.forms, defaultForm: start.defaultForm, daemonPort: start.daemonPort, conductorStartable: start.conductorStartable,
      upStart: start.upStart, unattended: start.unattended, hubSwitches: start.hubSwitches, ownedFlags: start.ownedFlags },
    identity, instances, attach: { externalHello: attach?.externalHello, pullOnlyForms: attach?.pullOnlyForms },
    permission, configuration: configuration && { settings: configuration.settings, restartReasons: configuration.restartReasons },
    cli: { command, usage, authority, personOnlyFlags, launchConfigKeys, previewArgs },
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item)).digest("hex");
}

// Frozen before moving policy, from a5020ca06. One receipt per builtin and each runtime variant.
const expected: Record<string, string> = {
  "claude": "8c63a8b713a3052808dd12fb7fde7478cae67cee2e9be36b5169d3795ffc70e7",
  "claude:reviewer": "b522868893447c2cdc32353a5eed13025a2423edf8e2e5ed4299a79767296b12",
  "claude:headless": "85e79f85f56286173584d8bb32960a0cc185fa425910a24d04369544931ac6e6",
  "codex": "348410333df0898991cf6afef1f431d6c16d535252e1277f01b3a296274d5ce2",
  "codex:reviewer": "2094e01c4316e8a58944a84ada84148c98537d9e61ea957b07f7d6b8ef86a90d",
  "kimi": "f4294f9a4f5525353b1a4b58c08cb10c401bf356c5f72bd54c5604d0ca860e1a",
  "kimi:reviewer": "1c545c5474b687b1478d74214a1f14f103d66f51fc47bc68c4380b3442e9de00",
  "pi": "dfa7bea06b0f01d9fb948d96a41f0933d16efad3aa843e9c096f1e075b1da07b",
  "local": "faef3d4ef880b04cf025e9798b73a794ffe0c3dbaef85c1707fa6fef63c44a3b",
  "qwen": "c8b554298788efb4484c155710bca669e6bf7ad594709f12d69171bc2cba0918",
  "jcode": "fc33ca6b6e350af9acfc371f1b35c532330478caae6cf48ab0317d132c45bc3c",
  "agy": "dae2d70517c52b799c04dc14a95901107845b644686966236ee3dd25694605d1",
  "agy:reviewer": "3375f01465d1f0e67c827277ca9d187d3646d3bce5f22169d7c5009dd0548115"
};

test("builtin policy data and fixed definition identity survive the leaf split", () => {
  const actual: Record<string, string> = {};
  for (const definition of ADAPTERS) {
    for (const [suffix, variant] of [["", definition], [":reviewer", definition.reviewerVariant], [":headless", definition.headlessVariant]] as const) {
      if (!variant) continue;
      expect(isFixedBuiltinDefinition(variant)).toBe(true);
      expect(isFixedBuiltinDefinition({ ...variant })).toBe(false);
      actual[definition.kind + suffix] = digest(policy(variant));
    }
  }
  expect(actual).toEqual(expected);
});

test("the registry and host-free help agree on builtin usage and rank order", () => {
  expect(helpEntries(ADAPTERS)).toEqual(helpEntries());
  const agents = helpEntries().filter(entry => entry.section === "Agents" && entry.usage.startsWith("ahub "));
  const known = new Set(ADAPTERS.map(definition => definition.kind));
  const named = agents.map(entry => entry.usage.split(" ")[1]!).filter(kind => known.has(kind));
  expect([...new Set(named)]).toEqual([...deriveAdapterLists(ADAPTERS).HELP_ORDER]);
});

test("#2247 Pi help separates person-only receipt abandonment from session launch", () => {
  const pi = ADAPTERS.find(definition => definition.kind === "pi")!;
  expect(pi.cli.personOnlyFlags).toContain("--replace-session");
  expect(pi.cli.personOnlyFlags).toContain("--abandon-receipts");
  const entry = helpEntries().find(row => row.usage.startsWith("ahub pi --abandon-receipts"));
  expect(entry?.usage).toContain("[--confirm <fingerprint>]");
  expect(entry?.description).toContain("person");
});

test("configuration leaves retain the builtin registry provider identities and order", () => {
  expect(ADAPTERS.flatMap(adapter => adapter.configuration ? [adapter.configuration] : [])).toEqual([...NATIVE_CONFIGURATION]);
  for (const provider of NATIVE_CONFIGURATION) expect(ADAPTERS.some(adapter => adapter.configuration === provider)).toBe(true);
});


test("native policy and configured validation do not import executable adapters", () => {
  const leaves = [
    "src/adapters/configured-adapter-policy.ts",
    "src/adapters/definitions/native-adapter-policy.ts",
    "src/adapters/definitions/native-configuration.ts",
    "src/adapters/definitions/native-config-defaults.ts",
    "src/adapters/definitions/native-launch-policy.ts",
  ];
  const drivers = [
    "src/adapters/registry.ts",
    "src/adapters/configured-acp.ts",
    "src/adapters/configured-print.ts",
    "src/adapters/definitions/builtin-metadata.ts",
    "src/adapters/definitions/native-factories.ts",
    "src/adapters/definitions/reviewer-variants.ts",
    "src/adapters/acp.ts",
    "src/adapters/pi.ts",
    "src/adapters/claude-print.ts",
    "src/adapters/codex-appserver.ts",
    "src/adapters/local-worker.ts",
    "src/hub/daemon.ts",
  ];
  expect(findForbiddenChains(resolve(import.meta.dir, ".."), leaves, drivers)).toEqual([]);
});
