import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { buildReviewBrief } from "../src/hub/review-brief.ts";
import { recordHubReview, type HubReviewRecord } from "../src/hub/review-ledger.ts";
import { inReview, reviewBriefFixture, reviewScratch } from "./helpers/review-fixture.ts";

import { CORE_CONTRACT, findingsForHead as coreFindingsForHead, ledgerPath, type ReviewFindingSet } from "@staix/agent-review/core";
import { AREV_RANGE, arevContractMajor, arevContractOk, arevVersionInRange, assertArevContract, isArevFloorRange } from "../src/hub/arev-range.ts";
import { findingsForHead } from "../src/hub/review-findings.ts";
import { parseReviewAnchor } from "../src/hub/review-anchor.ts";

test("AREV publishes the review core contract the hub expects", () => {
  expect(arevContractOk(CORE_CONTRACT)).toBe(true);
});

test("the hub accepts contract majors 2, 3 and 4 and refuses other majors with the fix named", () => {
  for (const ok of ["2.0.0", "2.1.0", "3.0.0", "3.1.2", "4.0.0", "4.1.0"]) expect(arevContractOk(ok), ok).toBe(true);
  for (const bad of ["1.3.0", "5.0.0", "2.0", "3.0", "23.0.0", "", undefined]) expect(arevContractOk(bad), String(bad)).toBe(false);
  expect(arevContractMajor("4.1.2")).toBe(4);
  expect(arevContractMajor("2.0")).toBeUndefined();
  expect(() => assertArevContract("5.0.0")).toThrow("asuite update arev ahub");
  expect(() => assertArevContract("1.3.0")).toThrow(AREV_RANGE);
});

test("the declared AREV range is a floor range at 0.37.0 or later and gates versions", () => {
  expect(isArevFloorRange(AREV_RANGE)).toBe(true);
  expect(isArevFloorRange(">=0.24.0 <1.0.0")).toBe(false);
  expect(isArevFloorRange(">=0.36.0 <1.0.0")).toBe(false);
  expect(isArevFloorRange("0.25.0")).toBe(false);
  for (const ok of ["0.37.0", "0.38.0"]) expect(arevVersionInRange(ok), ok).toBe(true);
  for (const bad of ["0.24.0", "0.25.0", "0.36.9", "1.0.0", "0.37.0-rc.1"]) expect(arevVersionInRange(bad), bad).toBe(false);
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

test("an unsupported AREV contract refuses packets and ledger writes while the board remains readable", () => {
  const cleanup: (() => void)[] = [];
  const scratch = reviewScratch(cleanup);
  const savedHome = process.env.AGENTHUB_HOME;
  const home = scratch("ahub-arev-contract-home-");
  process.env.AGENTHUB_HOME = home;
  try {
    const { dir, head } = reviewBriefFixture(scratch, "packet");
    const policy = { privatePath: () => false, nameable: () => true };
    const target = { cwd: dir, base: "origin/main", privatePath: policy.privatePath };
    const finding = { id: "bugs:fixture", pass: "bugs", severity: "important", disposition: "open", path: "src/a.ts", rationale: "Fixture finding." } as const;
    const record: HubReviewRecord = {
      task: 1, head, reviewer: "claude", family: "anthropic", implementer: "codex", implementerFamily: "openai",
      verdict: "changes_requested", findings: [finding], unmet: [], coverage: { reviewed: ["src/a.ts", "src/b.ts", "new-name.md", "private.txt"] }, person: false,
    };
    const unsupported = "5.0.0", repair = "asuite update arev ahub";
    expect(buildReviewBrief(dir, head, policy, { contract: unsupported, buildPacket: () => { throw new Error("packet builder called"); } }))
      .toMatchObject({ unavailable: expect.stringContaining(repair) });
    expect(() => recordHubReview(record, target, unsupported)).toThrow(repair);
    expect(readdirSync(home)).toEqual([]);

    expect(recordHubReview(record, target).kind).toBe("recorded");
    const ledger = ledgerPath(dir);
    const before = readFileSync(ledger, "utf8");
    const resolution: HubReviewRecord = { ...record, verdict: "approved", findings: [{ ...finding, disposition: "fixed" }] };
    expect(() => recordHubReview(resolution, target, unsupported)).toThrow(repair);
    expect(readFileSync(ledger, "utf8")).toBe(before);

    const board = new Board(join(dir, "hub.db"));
    cleanup.push(() => board.close());
    const tasks = new Tasks({ board, bus: new Bus({ batchMs: 0 }), cwd: dir, project: "fixture", routing: () => loadRouting(dir), notify: () => {} });
    const task = inReview(board, head);
    expect(board.list().map(item => tasks.publicView(item))).toContainEqual(expect.objectContaining({ id: task.id, state: "in_review" }));
    expect(findingsForHead([{ head, items: [finding] }], head)).toEqual([finding]);
  } finally {
    if (savedHome === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = savedHome;
    for (const close of cleanup.reverse()) close();
  }
});
