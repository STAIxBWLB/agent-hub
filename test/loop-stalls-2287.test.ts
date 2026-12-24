import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { REPORT_SCHEMA, checkReport, countsForAc1, eventCoverage, privacyFindings, type Interval, type StallEvent } from "../scripts/benchmarks/loop-stalls-2287.ts";

const iv = (name: string, start: number, end: number, extra: Partial<Interval> = {}): Interval => ({ name, start, end, ...extra });
const stall = (id: string, intervals: Interval[], extra: Partial<StallEvent> = {}): StallEvent =>
  ({ id, expected: 1000, actual: 2000, names: [...new Set(intervals.map(row => row.name))], intervals, ...extra });
const report = (events: StallEvent[], extra: Record<string, unknown> = {}) => ({ schema: REPORT_SCHEMA, case: "A", events, lostEvents: 0, ...extra });

test("coverage is the merged union of synchronous intervals over the delay", () => {
  const row = eventCoverage(stall("e", [iv("a", 1000, 1600), iv("a", 1500, 1950)]));
  expect(row.delayMs).toBe(1000);
  expect(row.coveredMs).toBe(950);
  expect(row.coverage).toBe(0.95);
  expect(row.residualMs).toBe(50);
});

test("intervals are clipped to the stall window", () => {
  const row = eventCoverage(stall("e", [iv("a", 0, 1500), iv("b", 1900, 5000)]));
  expect(row.coveredMs).toBe(600);
  expect(Object.fromEntries(row.sites.map(site => [site.name, site.ms]))).toEqual({ a: 500, b: 100 });
});

test("nested time goes once to the deepest caller and covers once", () => {
  const row = eventCoverage(stall("e", [iv("outer", 1000, 2000, { depth: 0 }), iv("inner", 1200, 1700, { depth: 1 })]));
  expect(row.coveredMs).toBe(1000);
  const sites = Object.fromEntries(row.sites.map(site => [site.name, site.ms]));
  expect(sites).toEqual({ outer: 500, inner: 500 });
});

test("equal-depth overlap of two names is ambiguous, unassigned, but still covered", () => {
  const row = eventCoverage(stall("e", [iv("a", 1000, 1600), iv("b", 1400, 2000)]));
  expect(row.coveredMs).toBe(1000);
  expect(row.ambiguousMs).toBe(200);
  expect(row.sites.reduce((sum, site) => sum + site.ms, 0)).toBe(800);
});

test("async intervals, open waits and names absent from the event never count", () => {
  const row = eventCoverage(stall("e", [iv("a", 1000, 1500), iv("w", 1500, 2000, { async: true }), iv("o", 1500, 2000, { open: true }), iv("x", 1500, 2000)], { names: ["a", "w", "o"] }));
  expect(row.coveredMs).toBe(500);
  expect(row.coverage).toBe(0.5);
});

test("a 89% event fails the check even when the mean is above 90%", () => {
  const good = (id: string) => stall(id, [iv("a", 1000, 2000)]);
  const events = [good("1"), good("2"), good("3"), good("4"), stall("low", [iv("a", 1000, 1890)])];
  const result = checkReport(report(events));
  expect(result.mean).toBeGreaterThan(0.9);
  expect(result.minimum).toBe(0.89);
  expect(result.status).toBe("fail");
  expect(result.failing.map(row => row.id)).toEqual(["low"]);
});

test("exactly 90% passes and the distribution is reported", () => {
  const result = checkReport(report([stall("a", [iv("a", 1000, 1900)]), stall("b", [iv("a", 1000, 2000)])]));
  expect(result.status).toBe("pass");
  expect(result.minimum).toBe(0.9);
  expect(result.distribution).toEqual({ min: 0.9, p50: 0.9, p90: 1 });
});

test("an empty run, a wrong schema and a missing array are incomplete, never a pass", () => {
  expect(checkReport(report([])).status).toBe("incomplete");
  expect(checkReport({ ...report([]), schema: "other" }).status).toBe("incomplete");
  expect(checkReport({ schema: REPORT_SCHEMA }).status).toBe("incomplete");
  expect(checkReport(null).status).toBe("incomplete");
  expect(checkReport(report([stall("tiny", [iv("a", 1000, 1100)], { actual: 1100 })])).reasons).toContain("no qualifying observations");
});

test("dropped events, truncation and a clock mismatch make a covered run incomplete", () => {
  const ok = stall("a", [iv("a", 1000, 2000)]);
  expect(checkReport(report([ok], { lostEvents: 2 }))).toMatchObject({ status: "incomplete", reasons: ["2 lost or unlogged stalls"] });
  expect(checkReport(report([ok], { lostEvents: undefined })).status).toBe("incomplete");
  expect(checkReport(report([{ ...ok, truncated: true }])).status).toBe("incomplete");
  expect(checkReport(report([ok], { clockMismatch: true })).status).toBe("incomplete");
  expect(checkReport(report([stall("neg", [iv("a", 1000, 2000)], { expected: 2000, actual: 1000 })])).status).toBe("incomplete");
});

test("a failure outranks an incomplete flag", () => {
  expect(checkReport(report([stall("low", [iv("a", 1000, 1500)])], { lostEvents: 1 })).status).toBe("fail");
});

test("only a stall of at least 10 s counts for AC1", () => {
  expect(countsForAc1({ expected: 0, actual: 9_999 })).toBe(false);
  expect(countsForAc1({ expected: 0, actual: 10_000 })).toBe(true);
});

test("the sanitizer rejects hosts, accounts and absolute home or scratch paths", () => {
  expect(privacyFindings('{"cell":"A","ms":12.5}')).toEqual([]);
  expect(privacyFindings(`path ${homedir()}/x`)).toContain("home");
  expect(privacyFindings("/Users/someone/project")).toContain("absolute-home-path");
  expect(privacyFindings("/home/someone/project")).toContain("absolute-home-path");
  expect(privacyFindings("/var/folders/ab/cd/T/x")).toContain("scratch-path");
  expect(privacyFindings("secret-host-name", ["secret-host-name"])).toContain("extra");
});
