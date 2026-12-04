import { expect, test } from "bun:test";
import { CORE_CONTRACT } from "@staix/agent-review/core";
import { parseReviewAnchor } from "../src/hub/review-anchor.ts";

test("AREV publishes the review core contract the hub expects", () => {
  expect(CORE_CONTRACT).toBe("1.0.0");
});

test("a leading space cannot make a denied anchor path acceptable", () => {
  expect(() => parseReviewAnchor({
    path: " .env",
    selectors: [{ kind: "lineRange", startLine: 1, endLine: 1 }],
  })).toThrow("review anchor path is invalid");
});
