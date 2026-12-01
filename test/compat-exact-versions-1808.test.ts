import { expect, test } from "bun:test";
import { COMPAT, INSTRUCTION_PROBED_VERSIONS, KIMI_SETTER_VERSION } from "../src/adapters/compat.ts";
import { ADAPTERS } from "../src/adapters/registry.ts";

// #1808 T1: the Kimi setter version and the instruction receipt versions are exact named data in compat.ts, outside COMPAT, and no trust, line or observe gate widens them.
test("the Kimi setter and the instruction receipt versions are exact data outside COMPAT", () => {
  expect(Object.keys(COMPAT)).not.toContain("kimi-setter");
  expect(KIMI_SETTER_VERSION).toBe("2.5.2");
  expect([...INSTRUCTION_PROBED_VERSIONS]).toEqual(["2.1.328", "2.1.329"]);
  const kimi = ADAPTERS.find(definition => definition.kind === "kimi");
  expect(kimi?.modelOverride?.acp?.version).toBe(KIMI_SETTER_VERSION);
  expect(kimi?.modelOverride?.acp?.admission).toEqual({ nativeIdentity: true });
});

test("the exact lists are frozen data, so no caller can widen them at run time", () => {
  expect(Object.isFrozen(INSTRUCTION_PROBED_VERSIONS)).toBe(true);
  expect(() => (INSTRUCTION_PROBED_VERSIONS as string[]).push("2.1.999")).toThrow();
  expect(INSTRUCTION_PROBED_VERSIONS.includes("2.1.330")).toBe(false);
});
// That a person's trust record does not reach the two real checks is driven through the production code in test/compat-exact-trust-1808.test.ts.
