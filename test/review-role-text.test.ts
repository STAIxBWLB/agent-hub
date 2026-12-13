import { expect, test } from "bun:test";
import { ROLE_TEXT, TASK_TOOLS } from "../src/hub/hub-tools.ts";

const peerPrReviewOffer = [
  /\bpeer reviewers?\b.{0,100}\b(?:PRs?|tasks?|review work)\b/i,
  /\bpeers?\s+(?:can|may|will|should)\s+review\s+(?:PRs?|tasks?)\b/i,
  /\bpeers?\s+are\s+assigned\s+as\s+reviewers?\b/i,
  /\bpeer receives a review request\b/i,
];

test("review role text is audit-only and hub_review is a person/conductor override", () => {
  const reviewDescription = TASK_TOOLS.find(tool => tool.name === "hub_review")?.description;
  expect(reviewDescription).toBeDefined();
  const description = reviewDescription ?? "";
  expect(ROLE_TEXT.reviewer).toContain("audit-only");
  expect(ROLE_TEXT.reviewer).toContain("hub_audit_report");
  expect(ROLE_TEXT.reviewer).toContain("you are not offered review work");
  expect(description).toContain("person or configured conductor's explicit override");
  expect(description).toContain("after `arev resolve`");
  expect(description).toContain("when the AREV run is unavailable");

  const catalogAndReviewTool = [...Object.values(ROLE_TEXT), description].join("\n");
  for (const offer of peerPrReviewOffer) expect(catalogAndReviewTool).not.toMatch(offer);
});
