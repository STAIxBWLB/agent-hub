import { expect, test } from "bun:test";
import { DEFAULT_REVIEW_UNKNOWN_QUOTA, reviewBudgetAdmission, reviewBudgetPolicyDescription, type ReviewBudgetSnapshot, type ReviewGate, type ReviewUnknownQuota } from "../src/hub/review-budget.ts";

const now = 1_700_000_000_000;
const snapshot = (extra: Partial<ReviewBudgetSnapshot> = {}): ReviewBudgetSnapshot => ({ gate: 0.8, now, readings: {}, paused: {}, ...extra });

test("default unknown quota remains skip with actionable settings and a reusable bounded host policy description", () => {
  expect(DEFAULT_REVIEW_UNKNOWN_QUOTA).toBe("skip");
  const denied = reviewBudgetAdmission("alpha-review", snapshot()); expect(denied.state).toBe("unknown");
  expect(denied.reason).toContain("review.unknown_quota=pass"); expect(denied.reason).toContain("review.gate=off");
  expect(reviewBudgetPolicyDescription({ gate: 0.8 })).toContain("review.unknown_quota=skip");
  expect(reviewBudgetPolicyDescription({ gate: 0.8, unknownQuota: "pass" })).toContain("unknown quota admitted");
  const off = reviewBudgetPolicyDescription({ gate: "off" }); expect(off).toContain("waiting disabled"); expect(off).toContain("Budget/manual pauses still block");
});

test("gate off bypasses missing, invalid and above-floor readings without inventing reset evidence", () => {
  const cases: ReviewBudgetSnapshot["readings"][] = [{}, { "alpha-review": { headroom: 0.01, resetsAt: now + 60_000 } }, { "alpha-review": { headroom: NaN, resetsAt: now + 60_000 } }];
  for (const readings of cases) {
    const admitted = reviewBudgetAdmission("alpha-review", snapshot({ gate: "off", readings }));
    expect(admitted).toEqual({ state: "available", rule: "review.gate=off (quota floor and unknown check disabled)" });
  }
});

test("off and unknown-pass never lift an actual Budget or manual pause", () => {
  for (const gate of ["off", 0.8] as const) for (const unknownQuota of ["skip", "pass"] as const) {
    const budget = snapshot({ gate, unknownQuota, paused: { "alpha-review": { resetsAt: now + 60_000 }, "beta-review": { resetsAt: now + 120_000 } } });
    expect(reviewBudgetAdmission("alpha-review", budget).state).toBe("paused");
    expect(reviewBudgetAdmission("alpha-review", { ...budget, manualPaused: ["alpha-review"] }).state).toBe("manual");
  }
});

test("unknown pass admits only unknown observations; known numeric floor and normal admissions retain their rule", () => {
  const budget = snapshot({ unknownQuota: "pass", readings: { "alpha-review": { headroom: 0.1, resetsAt: now + 60_000 } } });
  expect(reviewBudgetAdmission("alpha-review", budget).state).toBe("floor");
  const unknown = reviewBudgetAdmission("beta-review", budget); expect(unknown.state).toBe("available"); expect(unknown.rule).toContain("review.unknown_quota=pass"); expect(unknown.resetsAt).toBeUndefined();
  const known = reviewBudgetAdmission("alpha-review", snapshot({ readings: { "alpha-review": { headroom: 0.4 } } }));
  expect(known.state).toBe("available"); expect(known.rule).toContain("review.gate=0.8"); expect(known.rule).toContain("below 80% floor");
});

test("invalid host policies remain unavailable without echoing unsupported caller literals", () => {
  for (const gate of ["PRIVATE_GATE_CANARY", NaN, Infinity, -1, 2] as unknown as ReviewGate[]) {
    const denied = reviewBudgetAdmission("alpha-review", snapshot({ gate, unknownQuota: "pass" })); expect(denied.state).toBe("unknown"); expect(denied.reason).not.toContain("PRIVATE_GATE_CANARY");
  }
  const unknownQuota = "PRIVATE_POLICY_CANARY" as ReviewUnknownQuota;
  expect(reviewBudgetAdmission("alpha-review", snapshot({ gate: "off", unknownQuota })).state).toBe("unknown");
  expect(reviewBudgetPolicyDescription({ gate: 0.8, unknownQuota })).not.toContain("PRIVATE_POLICY_CANARY");
});
