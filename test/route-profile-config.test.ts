import { expect, test } from "bun:test";
import { parseConfigSources } from "../src/hub/config-reload.ts";
import { parseHubRoutes, type HubRoute } from "../src/models/route/config.ts";

const route = {
  type: "decision", decision_backend: "adec", policy_id: "ahub.profile.v1", candidates: [{ alias: "fast", efforts: ["low"] }, { alias: "coding", efforts: ["high"] }],
  efficient: "fast", capable: "coding",
  profile: {
    output_tokens: 4096,
    targets: [{ alias: "fast", tier: "efficient", context_tokens: 32000 }, { alias: "coding", tier: "capable", context_tokens: 128000, available: true }],
    table: [{ tier: "efficient", activity: "diagnose", alias: "fast" }],
  },
} satisfies HubRoute;

test("decision profile parses with an empty or populated activity table", () => {
  expect(parseHubRoutes({ "hub/test": route })["hub/test"]?.profile).toEqual(route.profile);
  expect(parseHubRoutes({ "hub/test": { ...route, profile: { ...route.profile, table: [] } } })["hub/test"]?.profile?.table).toEqual([]);
});

test("decision profile rejects malformed nested keys, targets, defaults, mappings and token bounds", () => {
  const badProfiles = [
    { ...route.profile, extra: true },
    { ...route.profile, output_tokens: 0 },
    { ...route.profile, output_tokens: 200001 },
    { ...route.profile, targets: [{ ...route.profile.targets[0], extra: true }, route.profile.targets[1]] },
    { ...route.profile, targets: [{ ...route.profile.targets[0], context_tokens: Number.MAX_SAFE_INTEGER + 1 }, route.profile.targets[1]] },
    { ...route.profile, targets: [route.profile.targets[0], route.profile.targets[0]] },
    { ...route.profile, targets: [{ ...route.profile.targets[0], tier: "capable" }, route.profile.targets[1]] },
    { ...route.profile, table: [{ tier: "efficient", activity: "diagnose", alias: "coding" }] },
    { ...route.profile, table: [{ tier: "efficient", activity: "diagnose", alias: "fast" }, { tier: "efficient", activity: "diagnose", alias: "fast" }] },
    { ...route.profile, table: [{ tier: "efficient", activity: "unknown", alias: "fast" }] },
    { ...route.profile, table: [{ tier: "efficient", activity: "diagnose", alias: "fast", extra: true }] },
  ];
  for (const profile of badProfiles) expect(() => parseHubRoutes({ "hub/test": { ...route, profile } })).toThrow("routing.toml: invalid hub/test.profile");
  expect(() => parseHubRoutes({ "hub/test": { ...route, profile: { ...route.profile, targets: [route.profile.targets[0]] } } })).toThrow("routing.toml: invalid hub/test.profile.targets.capable");
});

test("profile is rejected outside decision routes", () => {
  expect(() => parseHubRoutes({ "hub/test": { type: "stage", profile: route.profile } })).toThrow("only valid on decision routes");
});
test("strict reload validates the same nested mapping as startup", () => {
  const toml = `
[local]
fixed_model = "fast"
[hub_routes."hub/example"]
type = "decision"
decision_backend = "adec"
policy_id = "pilot.v1"
efficient = "fast"
capable = "coding"
candidates = [{alias="fast",efforts=["low"]},{alias="coding",efforts=["high"]}]
[hub_routes."hub/example".profile]
output_tokens = 1024
targets = [{alias="fast",tier="efficient",context_tokens=32768},{alias="coding",tier="capable",context_tokens=32768}]
table = [{tier="efficient",activity="review",alias="fast"}]
`;
  const reload = (routing: string) => parseConfigSources({
    "config.json": null, "config.local.json": null, "routing.toml": routing, "routing.local.toml": null,
  });
  expect(reload(toml).routing.hub_routes?.["hub/example"]?.profile?.table[0]?.activity).toBe("review");
  expect(() => reload(toml.replace("review", "unknown"))).toThrow("invalid effective routing");
  expect(() => reload(toml.replace("targets =", "typo ="))).toThrow("invalid effective routing");
});

test("profile errors name the key or value and the fix", () => {
  const bad = (profile: unknown) => { try { parseHubRoutes({ "hub/test": { ...route, profile } }); } catch (e) { return String((e as Error).message); } return ""; };
  expect(bad({ ...route.profile, targets: [route.profile.targets[0], route.profile.targets[0]] })).toContain("is listed twice");
  expect(bad({ ...route.profile, output_tokens: 0 })).toContain("from 1 to 200000");
  expect(bad({ ...route.profile, table: [{ tier: "efficient", activity: "diagnose", alias: "coding" }] })).toContain("map efficient:diagnose to a target of that tier");
});

test("an empty eligible set says why and what to change", async () => {
  const { planProfile } = await import("../src/models/route/activity-profile.ts");
  const profile = parseHubRoutes({ "hub/test": route })["hub/test"]!.profile!;
  const run = () => planProfile({} as never, profile, { turn: "user" } as never, { source: "default", tier: "efficient" } as never, [], 10_000_000, undefined);
  expect(run).toThrow(/no eligible profile target: none is available with a context window of at least .*raise a target's context_tokens/);
});
