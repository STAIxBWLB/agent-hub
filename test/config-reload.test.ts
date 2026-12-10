import { expect, test } from "bun:test";
import { parseConfigSources, type ConfigSourceTexts } from "../src/hub/config-reload.ts";

const base = '[local]\nfixed_model = "fixed/model"\n';
const texts = (routing: string): ConfigSourceTexts => ({ "config.json": '{"research":{"enabled":true}}', "config.local.json": null, "routing.toml": routing, "routing.local.toml": null });

for (const [name, routing] of [
  ["unknown top key", 'routing_typo = true\n' + base],
  ["unknown local key", base + 'typo = true\n'],
  ["primitive peers", base + '[classes.implement]\npeers = "codex"\n'],
  ["invalid constraint", base + '[constraints]\npii = "send_cloud"\n'],
  ["invalid context number", base + '[signals]\nlong_context_tokens = -1\n'],
] as const) test(`#439 strict routing preflight rejects ${name} with simultaneous valid config edit`, () => {
  const accepted = parseConfigSources({ ...texts(base), "config.json": '{"research":{"enabled":false}}' });
  const snapshot = structuredClone(accepted), candidate = texts(routing);
  expect(() => parseConfigSources(candidate)).toThrow();
  expect(accepted).toEqual(snapshot);
  expect(candidate["config.json"]).toBe('{"research":{"enabled":true}}');
});

test("#1988 strict routing accepts inference settings", () => {
  const endpoint = "http://127.0.0.1:8090/v1/systemone";
  const routing = base + `[inference]\ntriage_adec = "shadow"\ntriage_adec_endpoint = "${endpoint}"\n`;
  expect(parseConfigSources(texts(routing)).routing.inference).toEqual({
    triage_adec: "shadow",
    triage_adec_endpoint: endpoint,
    task_model: "off",
    task_model_endpoint: "http://127.0.0.1:8740/v1/systemone",
  });
});

test("#1988 strict routing rejects unknown inference keys and invalid triage modes", () => {
  const inference = base + "[inference]\n";
  expect(() => parseConfigSources(texts(inference + "typo = true\n"))).toThrow("routing.inference.typo");
  expect(() => parseConfigSources(texts(inference + 'triage_adec = "invalid"\n'))).toThrow("routing.inference.triage_adec");
});

test("#553 strict routing ignores retired table fields and preserves explicit startup fallback", () => {
  const routing = base + '[targets.custom]\nid = "provider/model"\ncustom_option = 1\n[targets.custom.extension]\nflag = true\n[routes.custom]\ntype = "custom_retired_route_type"\ncustom_option = "kept"\n';
  const accepted = parseConfigSources(texts(routing));
  expect(accepted.routing).not.toHaveProperty("targets");
  expect(accepted.routing).not.toHaveProperty("routes");
  expect(accepted.routing.retired).toHaveLength(2);
  expect(parseConfigSources(texts(base + '[classes.implement]\npeers="codex"\n'), accepted.routing).routing).toBe(accepted.routing);
});
