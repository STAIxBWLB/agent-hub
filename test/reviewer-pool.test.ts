import { expect, test } from "bun:test";
import { DEFAULT_REVIEW_GATE, DEFAULT_REVIEW_MAX_MINUTES, reviewBudgetAdmission, type ReviewBudgetSnapshot } from "../src/hub/review-budget.ts";
import { reviewerPoolConfig } from "../src/hub/reviewer-pool-config.ts";

const pool = ["alpha", "beta", "gamma", "delta"];

test("review quota defaults and validation are explicit", () => {
  expect(DEFAULT_REVIEW_GATE).toBe(0.8); expect(DEFAULT_REVIEW_MAX_MINUTES).toBe(20);
  expect(reviewerPoolConfig({}, pool, pool)).toEqual({ pool, rerotate: false });
  expect(reviewerPoolConfig({ gate: 0.8, max_minutes: 20 }, pool, pool)).toMatchObject({ gate: 0.8, maxMinutes: 20 });
  for (const gate of [-1, 1.1, NaN, "0.8"]) expect(() => reviewerPoolConfig({ gate }, pool, pool)).toThrow("review.gate");
  for (const max_minutes of [0, -1, Infinity, "20"]) expect(() => reviewerPoolConfig({ max_minutes }, pool, pool)).toThrow("review.max_minutes");
});

test("known quota at the reviewer floor skips, below floor passes, and unknown never passes an injected gate", () => {
  const now = 1_700_000_000_000, budget: ReviewBudgetSnapshot = { gate: 0.8, now, readings: { "alpha-review": { headroom: 0.19, resetsAt: now + 60_000 }, "beta-review": { headroom: 0.3 } }, paused: {} };
  const denied = reviewBudgetAdmission("alpha-review", budget);
  expect(denied.state).toBe("floor");
  expect(denied.reason).toContain("review.gate at 81%");
  expect(denied.reason).toContain("resets");
  expect(reviewBudgetAdmission("beta-review", budget).state).toBe("available");
  const missing = { ...budget, readings: { "alpha-review": budget.readings["alpha-review"]! } }; // Absence is never an empty account.
  expect(reviewBudgetAdmission("beta-review", missing).state).toBe("unknown");
  expect(reviewBudgetAdmission("missing", budget).state).toBe("unknown");
});

test("quota readings distinguish pauses, floors and absent resets", () => {
  const now = 1_700_000_000_000;
  const budget: ReviewBudgetSnapshot = { gate: 0.8, now, paused: { "alpha-review": { resetsAt: now + 60_000 } },
    readings: Object.fromEntries(pool.map((kind, i) => [kind + "-review", { headroom: 0.1, resetsAt: now + (i + 1) * 60_000 }])) };
  const rows = pool.map(kind => reviewBudgetAdmission(kind + "-review", budget));
  expect(rows.map(row => row.state)).toEqual(["paused", "floor", "floor", "floor"]);
  expect(rows[0]?.resetsAt).toBe(now + 60_000);
  expect(reviewBudgetAdmission("alpha-review", { ...budget, manualPaused: ["alpha-review"] }).state).toBe("manual");
  expect(reviewBudgetAdmission("gamma-review", { ...budget, readings: { "gamma-review": { headroom: 0.1 } } }).resetsAt).toBeUndefined();
  expect(reviewBudgetAdmission("gamma-review", { ...budget, readings: { "gamma-review": { headroom: NaN, resetsAt: now + 60_000 } } }).state).toBe("unknown");
});

test("invalid headroom is unknown", () => {
  const now = 1_700_000_000_000;
  expect(reviewBudgetAdmission("bad", { gate: 0.8, now, readings: { bad: { headroom: -0.1 } }, paused: {} }).state).toBe("unknown");
});

test("gate off admits exhausted readings without lifting actual pauses", () => {
  const now = 1_700_000_000_000, budget: ReviewBudgetSnapshot = { gate: "off", now, readings: { "alpha-review": { headroom: 0, resetsAt: now + 60_000 } }, paused: {} };
  const admitted = reviewBudgetAdmission("alpha-review", budget);
  expect(admitted.state).toBe("available");
  expect(admitted.rule).toContain("review.gate=off");
  const paused = reviewBudgetAdmission("alpha-review", { ...budget, paused: { "alpha-review": { resetsAt: now + 60_000 } } });
  expect(paused.state).toBe("paused");
  expect(paused.reason).toContain("quota paused");
});
