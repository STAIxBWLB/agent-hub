import { expect, test } from "bun:test";
import { CORE_CONTRACT, findingsForHead as coreFindingsForHead, type ReviewFindingSet } from "@staix/agent-review/core";
import { AREV_RANGE, arevContractOk, arevVersionInRange, assertArevContract, isArevFloorRange } from "../src/hub/arev-range.ts";
import { findingsForHead } from "../src/hub/review-findings.ts";
import { parseReviewAnchor } from "../src/hub/review-anchor.ts";

test("AREV publishes the review core contract the hub expects", () => {
  expect(arevContractOk(CORE_CONTRACT)).toBe(true);
  expect(() => assertArevContract(CORE_CONTRACT)).not.toThrow();
});

test("loading the hub's AREV core boundary never throws; the first AREV operation refuses with the installed contract and the fix", async () => {
  const core = await import("../src/hub/arev-core.ts");
  expect(() => core.assertArevCore()).not.toThrow();
  expect(() => core.assertArevCore("2.0.0")).toThrow(/CORE_CONTRACT "2\.0\.0".*install an agent-review release in/);
  const ledger = await import("../src/hub/review-ledger.ts"); // importing the hub modules does not throw either
  expect(typeof ledger.recordHubReview).toBe("function");
});

test("every callable taken from the core refuses on an unsupported contract; a plain import still loads", async () => {
  const core = await import("../src/hub/arev-core.ts");
  const real = core.arevCoreSeam.contract;
  try {
    core.arevCoreSeam.contract = "2.0.0";
    expect(() => core.parseReviewFindings({}, { person: false, maxNits: 5 })).toThrow(/does not support/);
    expect(() => core.sanitize("x")).toThrow(/asuite update arev ahub/);
    expect(() => core.assertArevCore()).toThrow(/bun add -g @staix\/agent-hub@/);
  } finally { core.arevCoreSeam.contract = real; }
  expect(core.sanitize("x")).toBe("x");
});

test("the supported AREV contract range is major 1, minor 3 or later, and the refusal names the fix", () => {
  for (const ok of ["1.3.0", "1.4.2", "1.10.0"]) expect(arevContractOk(ok), ok).toBe(true);
  for (const bad of ["1.2.0", "1.1.0", "2.0.0", "0.9.0", "1.3", undefined, 1.3]) expect(arevContractOk(bad), String(bad)).toBe(false);
  expect(() => assertArevContract("2.0.0")).toThrow(/does not support.*install an agent-review release in/);
  expect(isArevFloorRange(AREV_RANGE)).toBe(true);
  expect(isArevFloorRange(">=0.21.0 <1.0.0")).toBe(false);
  expect(isArevFloorRange("0.22.0")).toBe(false);
  expect(arevVersionInRange("0.22.0")).toBe(true);
  expect(arevVersionInRange("0.21.0")).toBe(false);
  expect(arevVersionInRange("1.0.0")).toBe(false);
  expect(arevVersionInRange("0.23.0-beta.1")).toBe(false);
});

test("a leading space cannot make a denied anchor path acceptable", () => {
  expect(() => parseReviewAnchor({
    path: " .env",
    selectors: [{ kind: "lineRange", startLine: 1, endLine: 1 }],
  })).toThrow("review anchor path is invalid");
});

test("AREV preserves the earlier head's settled finding across a later reclassification", () => {
  const fixed = { id: "bugs:example", pass: "bugs", severity: "important", disposition: "fixed" } as const;
  const sets: ReviewFindingSet[] = [
    { head: "A", items: [fixed] },
    { head: "B", items: [{ ...fixed, disposition: "false_positive" }] },
  ];
  const expected = [fixed];
  expect(coreFindingsForHead(sets, "A")).toEqual(expected);
  expect(findingsForHead(sets, "A")).toEqual(expected);
});
