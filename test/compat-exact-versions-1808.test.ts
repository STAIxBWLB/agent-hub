import { expect, test } from "bun:test";
import { assessVersion, COMPAT, INSTRUCTION_PROBED_VERSIONS, KIMI_SETTER_VERSION } from "../src/adapters/compat.ts";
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

test("a trusted version never reaches the two exact checks", () => {
  const trusted = [{ id: "kimi-review" as const, version: "2.9.9", at: 1 }, { id: "claude-implementer" as const, version: "2.1.999", at: 1 }];
  expect(assessVersion("kimi-review", "2.9.9", trusted)).toMatchObject({ ok: true, state: "trusted" });
  expect(assessVersion("claude-implementer", "2.1.999", trusted)).toMatchObject({ ok: true, state: "trusted" });
  expect(KIMI_SETTER_VERSION).not.toBe("2.9.9");
  expect(INSTRUCTION_PROBED_VERSIONS.includes("2.1.999")).toBe(false);
  expect(INSTRUCTION_PROBED_VERSIONS.includes("2.1.330")).toBe(false);
  expect(assessVersion("claude-implementer", "2.1.330", [])).toMatchObject({ ok: false });
});
