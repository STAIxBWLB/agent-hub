import { expect, test } from "bun:test";
import { CORE_CONTRACT, findingsForHead as coreFindingsForHead, type ReviewFindingSet } from "@staix/agent-review/core";
import { findingsForHead } from "../src/hub/review-findings.ts";
import { parseReviewAnchor } from "../src/hub/review-anchor.ts";

test("AREV publishes the review core contract the hub expects", () => {
  expect(CORE_CONTRACT).toMatch(/^1\.3\.\d+$/);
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
