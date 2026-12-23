import { expect, test } from "bun:test";
import { writerRefusalJson, writerRefusalText } from "../src/cli/memory.ts";

// #2454 item 2: the manual `ahub memory sync` gives the same next step as `ahub status` for the same refusal, and claims no layout of its own (the CLI is not the daemon).
test("host package, missing: the CLI text and JSON give the upgrade remedy and name no layout (#2454 AC2)", () => {
  const refusal = { category: "host package", causeClass: "missing" } as const;
  const text = writerRefusalText(refusal);
  const json = JSON.parse(writerRefusalJson(undefined, refusal)) as { error: string; nextStep: string; writerRefusal: unknown };
  for (const line of [text, json.error, json.nextStep]) {
    expect(line).toContain("not an admitted writer");
    expect(line).toContain("ahub upgrade --to");
    expect(line).not.toContain("repair the amem install");
    expect(line).not.toContain("source-<digest>");                          // no legacy or versioned layout
  }
  expect(json.writerRefusal).toEqual(refusal);
});

test("the other writer refusals keep their text (#2454 AC2)", () => {
  for (const refusal of [{ category: "host package", causeClass: "changed" }, { category: "running CLI", causeClass: "missing" }, { category: "declared writer", causeClass: "changed" }] as const) {
    expect(writerRefusalText(refusal)).toContain("repair the amem install");
    expect(JSON.parse(writerRefusalJson(undefined, refusal)).nextStep).toContain("repair the amem install");
  }
});
