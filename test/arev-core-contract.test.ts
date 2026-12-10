import { expect, test } from "bun:test";
import { CORE_CONTRACT, findingsForHead as coreFindingsForHead, type ReviewFindingSet } from "@staix/agent-review/core";
import { AREV_RANGE, arevContractOk, arevContractRefusal, arevVersionInRange, assertArevContract, isArevFloorRange } from "../src/hub/arev-range.ts";
import { findingsForHead } from "../src/hub/review-findings.ts";
import { parseReviewAnchor } from "../src/hub/review-anchor.ts";

test("AREV publishes the review core contract the hub expects", () => {
  expect(arevContractOk(CORE_CONTRACT)).toBe(true);
});

test("the hub accepts contract major 2 and refuses other majors with the fix named", () => {
  for (const ok of ["2.0.0", "2.1.0"]) expect(arevContractOk(ok), ok).toBe(true);
  for (const bad of ["1.3.0", "3.0.0", "2.0", "", undefined]) expect(arevContractOk(bad), String(bad)).toBe(false);
  expect(() => assertArevContract("3.0.0")).toThrow("asuite update arev ahub");
  expect(arevContractRefusal("1.3.0")).toContain(AREV_RANGE);
});

test("the declared AREV range is a floor range at 0.24.0 or later and gates versions", () => {
  expect(isArevFloorRange(AREV_RANGE)).toBe(true);
  expect(isArevFloorRange(">=0.23.0 <1.0.0")).toBe(false);
  expect(isArevFloorRange("0.24.0")).toBe(false);
  for (const ok of ["0.24.0", "0.25.0"]) expect(arevVersionInRange(ok), ok).toBe(true);
  for (const bad of ["0.23.0", "1.0.0", "0.24.0-rc.1"]) expect(arevVersionInRange(bad), bad).toBe(false);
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
