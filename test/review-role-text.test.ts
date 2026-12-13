import { expect, test } from "bun:test";
import { ROLE_TEXT, TASK_TOOLS } from "../src/hub/hub-tools.ts";

const peerPrReviewOffer = [
  /\bpeer reviewers?\b.{0,100}\b(?:PRs?|tasks?|review work)\b/i,
  /\bpeers?\s+(?:can|may|will|should)\s+review\s+(?:PRs?|tasks?)\b/i,
  /\bpeers?\s+are\s+assigned\s+as\s+reviewers?\b/i,
  /\bpeer receives a review request\b/i,
];

test("review role text is audit-only and overrides use the person or assigned reviewer", () => {
  const reviewDescription = TASK_TOOLS.find(tool => tool.name === "hub_review")?.description;
  expect(reviewDescription).toBeDefined();
  const description = reviewDescription ?? "";
  expect(ROLE_TEXT.reviewer).toContain("audit-only");
  expect(ROLE_TEXT.reviewer).toContain("hub_audit_report");
  expect(ROLE_TEXT.reviewer).toContain("you are not offered review work");
  expect(description).toContain("Record a task verdict directly as the person or as the task's current reviewer");
  expect(description).toContain("naming a reviewer with `hub_task_assign` (role reviewer)");
  expect(description).toContain("after `arev resolve`");
  expect(description).toContain("when the AREV run is unavailable");

  const catalogAndReviewTool = [...Object.values(ROLE_TEXT), description].join("\n");
  for (const offer of peerPrReviewOffer) expect(catalogAndReviewTool).not.toMatch(offer);
});
