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
import {
  AREV_RANGE, arevConductorCapability, arevConductorContractOk, arevContractOk,
  arevVersionInRange, assertArevContract, cleanArevCommandInput, isArevFloorRange, loadArevConductorCapability,
  type ArevConductorAction, type ArevConductorCore,
} from "../src/hub/arev-range.ts";
import { findingsForHead } from "../src/hub/review-findings.ts";
import { parseReviewAnchor } from "../src/hub/review-anchor.ts";

test("AREV publishes the review core contract the hub expects", () => {
  expect(arevContractOk(CORE_CONTRACT)).toBe(true);
});

test("the hub accepts contract majors 2 and 3 and refuses other majors with the fix named", () => {
  for (const ok of ["2.0.0", "2.1.0", "3.0.0", "3.1.2"]) expect(arevContractOk(ok), ok).toBe(true);
  for (const bad of ["1.3.0", "4.0.0", "2.0", "3.0", "23.0.0", "", undefined]) expect(arevContractOk(bad), String(bad)).toBe(false);
  expect(() => assertArevContract("4.0.0")).toThrow("asuite update arev ahub");
  expect(() => assertArevContract("1.3.0")).toThrow(AREV_RANGE);
});

test("the declared AREV range is a floor range at 0.25.0 or later and gates versions", () => {
  expect(isArevFloorRange(AREV_RANGE)).toBe(true);
  expect(isArevFloorRange(">=0.24.0 <1.0.0")).toBe(false);
  expect(isArevFloorRange("0.25.0")).toBe(false);
  for (const ok of ["0.25.0", "0.26.0"]) expect(arevVersionInRange(ok), ok).toBe(true);
  for (const bad of ["0.24.0", "1.0.0", "0.25.0-rc.1"]) expect(arevVersionInRange(bad), bad).toBe(false);
});

test("the conductor host capability needs core 3.2.0 and both additive exports", () => {
  for (const ok of ["3.2.0", "3.2.1", "3.10.0"]) expect(arevConductorContractOk(ok), ok).toBe(true);
  for (const bad of ["2.9.0", "3.1.2", "4.0.0", "3.2", "", undefined]) expect(arevConductorContractOk(bad), String(bad)).toBe(false);
  for (const candidate of [{}, { conductorSnapshot: () => {} }, { applyConductorAction: () => {} }, null]) {
    const result = arevConductorCapability("3.2.0", candidate);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("asuite update arev ahub");
  }
  const unavailable = arevConductorCapability("3.1.2", {});
  expect(unavailable.ok).toBe(false);
  if (!unavailable.ok) expect(unavailable.reason).toContain("3.2.0");
});

test("the daemon-side command validator closes fields and preserves exact decision operands", () => {
  expect(cleanArevCommandInput({ op: "run", id: 17 })).toEqual({ op: "run", id: 17 });
  expect(cleanArevCommandInput({ op: "run", id: 17, head: "b".repeat(40) })).toBeUndefined();
  expect(cleanArevCommandInput({ op: "record", id: 17, report: { v: 1 } })).toBeUndefined();
  expect(cleanArevCommandInput({ op: "decide", id: 17, as: "continue", rationale: "Synthetic.", record: "a".repeat(64) })).toEqual({
    op: "decide", id: 17, as: "continue", rationale: "Synthetic.", record: "a".repeat(64),
  });
  expect(cleanArevCommandInput({ op: "resolve", id: 17, finding: "bugs:x", record: "a".repeat(64), as: "fixed", evidence: ["fixture"] })).toEqual({
    op: "resolve", id: 17, finding: "bugs:x", record: "a".repeat(64), as: "fixed", evidence: ["fixture"],
  });
  expect(cleanArevCommandInput({ op: "resolve", id: 17, finding: "bugs:x", record: "a".repeat(64), as: "fixed", actor: "user" })).toBeUndefined();
});

test("a fixture conductor provider receives the exact frozen action and confirmation", () => {
  const action: ArevConductorAction = {
    kind: "resolve", project: "fixture-project", revision: "a".repeat(64), head: "b".repeat(40),
    pr: 17, record: "c".repeat(64), finding: "bugs:fixture", as: "fixed", rationale: "Synthetic fixture only.",
  };
  const core: ArevConductorCore = {
    conductorSnapshot: () => ({ project: action.project, revision: action.revision, events: [] }),
    applyConductorAction: (_cwd, given, confirm) => {
      expect(given).toBe(action);
      const digest = "d".repeat(64);
      return { status: "applied", event: confirm(given, digest) };
    },
  };
  const capability = arevConductorCapability("3.2.0", core);
  expect(capability.ok).toBe(true);
  if (!capability.ok) return;
  expect(capability.core.conductorSnapshot("/fixture")).toEqual({ project: action.project, revision: action.revision, events: [] });
  expect(capability.core.applyConductorAction("/fixture", action, (_exact, digest) => ({
    actor: "claude", instruction: "fixture:instruction", digest,
  }))).toEqual({
    status: "applied",
    event: { actor: "claude", instruction: "fixture:instruction", digest: "d".repeat(64) },
  });
});

test("the optional conductor loader preserves compatibility with the installed core", async () => {
  expect(arevContractOk(CORE_CONTRACT)).toBe(true);
  const capability = await loadArevConductorCapability();
  if (capability.ok) {
    expect(typeof capability.core.conductorSnapshot).toBe("function");
    expect(typeof capability.core.applyConductorAction).toBe("function");
  } else expect(capability.reason).toContain("asuite update arev ahub");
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
    const unsupported = "4.0.0", repair = "asuite update arev ahub";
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
