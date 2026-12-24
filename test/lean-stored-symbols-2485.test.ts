import { expect, test } from "bun:test";
import type { ReviewBrief } from "../src/hub/review-brief.ts";
import { renderReviewBrief, withCodeSymbols } from "../src/hub/review-brief.ts";
import { buildTaskCodeSymbols } from "../src/hub/task-code-symbols.ts";

const HEAD = "a".repeat(40), BASE = "b".repeat(40), REPO = "repo:fixture", accept = () => true;
const base = (): ReviewBrief => ({ head: HEAD, base: "origin/main", mergeBase: BASE, reviewable: [{ path: "a.ts", status: "M" }], excluded: [], withheld: 0, rules: [], rulesMissing: [], ruleGroups: [], unlisted: [] } as ReviewBrief);
const symbol = (name: string) => ({ name, kind: "fn", path: "a.ts", line: 1, ambiguous: false, change: "unknown" as const });

test("stored symbols come from the alean reader, and an unknown alean answer never falls back to ripwire", () => {
  const ripwire = withCodeSymbols(base(), { state: "known", value: [symbol("fromRipwire")] }, undefined, accept);
  const both = withCodeSymbols(ripwire, { state: "known", value: [symbol("fromAlean")], provider: "alean", complete: true, version: "0.6.0" }, undefined, accept);
  expect(buildTaskCodeSymbols(both, REPO, accept)?.symbols.map(s => s.name)).toEqual(["fromAlean"]);
  const lost = withCodeSymbols(ripwire, { state: "unknown", provider: "alean" }, undefined, accept);
  expect(buildTaskCodeSymbols(lost, REPO, accept)).toMatchObject({ state: "unknown", symbols: [] });
  // Off mode has no alean slot: the ripwire symbols are stored as before.
  expect(buildTaskCodeSymbols(ripwire, REPO, accept)?.symbols.map(s => s.name)).toEqual(["fromRipwire"]);
  expect(buildTaskCodeSymbols(both, REPO, accept, true)).toBeUndefined();
});

test("a ripwire failure shows one fixed reason and nothing from the producer", () => {
  for (const reason of ["unsupported version", "shortened answer", "tree too large"] as const) {
    const brief = withCodeSymbols(base(), { state: "unknown", reason }, undefined, accept);
    expect(brief.symbols).toMatchObject({ state: "unknown", reason });
    const text = renderReviewBrief(brief);
    expect(text).toContain(`Changed symbols: unknown (ripwire code facts: ${reason}).`);
  }
  const plain = renderReviewBrief(withCodeSymbols(base(), { state: "unknown" }, undefined, accept));
  expect(plain).toContain("optional code facts unavailable");
  expect(plain).not.toContain("ripwire code facts:");
});
