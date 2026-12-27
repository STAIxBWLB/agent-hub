import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { captureAnswer } from "../scripts/benchmarks/loop-stalls-capture.ts";
import { processTable } from "../src/hub/child-process.ts";
import { spawnReplay, matchLoopEvents, selectCells, REPORT_SCHEMA, checkReport, countsForAc1, eventCoverage, lostStallCount, privacyFindings, replyProblem, windowRecord, type Interval, type StallEvent } from "../scripts/benchmarks/loop-stalls-2287.ts";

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

test("a stall the daemon did not log, or a dropped span or log line, is counted as lost", () => {
  expect(lostStallCount(3, { blockedLoopSamples: 3 })).toBe(0);
  expect(lostStallCount(5, { blockedLoopSamples: 3 })).toBe(2);
  expect(lostStallCount(2, { blockedLoopSamples: 2, droppedSpans: 1, droppedLogs: 2, droppedRecent: 1 })).toBe(4);
  expect(lostStallCount(0, {})).toBe(0);
  expect(lostStallCount(1, { blockedLoopSamples: Number.NaN })).toBe(1);
});

test("a window record counts its own stalls, so a startup stall is no longer reported as none", () => {
  const rows = [{ id: "startup#0", expected: 0, actual: 400 }, { id: "idle#1", expected: 1000, actual: 1300 }];
  expect(windowRecord("startup", rows, 0, 900, 12)).toEqual({ ms: 900, stalls: 1, maxStallMs: 400, ticks: 12 });
  expect(windowRecord("startup", [...rows, { id: "prestart#0", expected: 10, actual: 600 }], 0, 900, 12).stalls).toBe(2);
  expect(windowRecord("active", rows, 0, 900, 12).stalls).toBe(0);
});

test("the probe starts before the daemon, so startup is observed", () => {
  const source = readFileSync(new URL("../scripts/benchmarks/loop-stalls-2287.ts", import.meta.url), "utf8");
  expect(source.indexOf("const probe = setInterval")).toBeGreaterThan(0);
  expect(source.indexOf("const probe = setInterval")).toBeLessThan(source.indexOf("const daemon = await startDaemon"));
});

test("a failed cell or an incomplete run never passes the check", () => {
  const ok = stall("a", [iv("a", 1000, 2000)]);
  expect(checkReport(report([ok], { incomplete: "cell A-large failed: x" }))).toMatchObject({ status: "incomplete" });
  expect(checkReport(report([ok], { cells: [{ label: "A-large", ok: true }, { label: "A-small", ok: false }] }))).toMatchObject({ status: "incomplete", reasons: ["1 cell(s) did not finish ok"] });
  expect(checkReport(report([ok], { cells: [{ label: "A-large", ok: true }] })).status).toBe("pass");
});

test("a missing, refused or transport-failed control reply is a problem, a deliberate miss is not", () => {
  expect(replyProblem(undefined)).toBe("no reply");
  expect(replyProblem({ ok: false, error: "refused" })).toBe("refused");
  expect(replyProblem({ ok: false, error: "hub connection is not open" }, true)).toBe("transport");
  expect(replyProblem({ ok: false, error: "delivery not found" }, true)).toBeUndefined();
  for (const error of ["no such delivery", "no answer from the hub within 30 s", "hub request could not be sent", "refused"]) {
    expect(replyProblem({ ok: false, error }, true)).toBeDefined();
  }
  expect(replyProblem({ ok: true }, true)).toBeDefined();
  expect(replyProblem({})).toBeDefined();
  expect(replyProblem({ ok: true })).toBeUndefined();
});

test("an event just under 90% fails even though its rounded value reads 0.9", () => {
  const result = checkReport(report([stall("edge", [iv("a", 1000, 1899.96)]), stall("ok", [iv("a", 1000, 2000)])]));
  expect(result.events.find(row => row.id === "edge")?.coverage).toBe(0.9);
  expect(result.status).toBe("fail");
  expect(result.failing.map(row => row.id)).toEqual(["edge"]);
});

test("a stall with no emitted loop-delay line has no names and scores zero", () => {
  const row = eventCoverage(stall("silent", [iv("a", 1000, 2000)], { names: [] }));
  expect(row.coveredMs).toBe(0);
  expect(checkReport(report([stall("silent", [iv("a", 1000, 2000)], { names: [] })])).status).toBe("fail");
});

test("the cell bound aborts the cell and waits for its cleanup, and a late call never starts a burst", () => {
  const source = readFileSync(new URL("../scripts/benchmarks/loop-stalls-2287.ts", import.meta.url), "utf8");
  expect(source).not.toContain("bounded(runCell(");
  expect(source).toContain("timer = setTimeout(() => { timedOut = true; own.abort(); }, CELL_MAX_MS)");
  expect(source).toContain("signal.addEventListener(\"abort\", killOnAbort");
  expect(source).toContain("notBefore");
  expect(source).toContain("emitted.push(");
});

test("actual emitted ticks are consumed once and truncated or unmatched observations never pass", () => {
  const probe = { ...stall("active#1", [iv("shown", 1000, 1900), iv("hidden", 1900, 2000)]), tick: 1 };
  const line = { tick: 1, names: ["shown"] };
  const exact = matchLoopEvents([probe], [line]);
  expect(exact.lost).toBe(0);
  expect(eventCoverage(exact.stalls[0]!).coverage).toBe(0.9);
  const cut = matchLoopEvents([probe], [{ ...line, truncated: true }]);
  expect(checkReport(report(cut.stalls)).status).toBe("incomplete");
  for (const partial of [matchLoopEvents([probe], [line, line]), matchLoopEvents([probe, probe], [line]),
    matchLoopEvents([probe, { ...probe, tick: 2 }], [line, { ...line, tick: 3 }])]) {
    expect(partial.lost).toBeGreaterThan(0);
    expect(checkReport(report(partial.stalls, { lostEvents: partial.lost })).status).toBe("incomplete");
  }
  expect(lostStallCount(1, { blockedLoopSamples: 2 })).toBe(1);
});

test("a valid row cannot conceal malformed clocks or intervals", () => {
  const ok = stall("good", [iv("a", 1000, 2000)]);
  for (const invalid of [{ actual: 0 }, { actual: undefined }, { intervals: [null] }, { intervals: [iv("a", 2, 1)] }]) {
    expect(checkReport({ ...report([ok]), events: [ok, { ...ok, ...invalid }] }).status).toBe("incomplete");
  }
  expect(checkReport(report([ok], { cells: [] })).status).toBe("incomplete");
});

test("empty selection and a missing baseline are rejected before launching children", () => {
  const args = { mode: "case", which: "A", windowMs: 1000, repeat: 1 } as const;
  expect(() => selectCells({ ...args, only: "B-snapOn-targetFull" })).toThrow("empty cell");
  expect(() => selectCells({ ...args, only: "A-large", baselineFile: import.meta.path + ".absent" })).toThrow();
  expect(() => selectCells({ ...args, mode: "baseline", only: "misspelled" })).toThrow("empty cell");
});

test("answer controls change only marker presence, line count or the parser byte ceiling", () => {
  const base = captureAnswer("2000");
  expect(base.split("\n")).toHaveLength(2001);
  for (const shape of ["one", "no-marker", "500", "1000"] as const) expect(captureAnswer(shape).length).toBe(base.length);
  expect(captureAnswer("no-marker")).not.toContain("amem:");
  expect(captureAnswer("oversize").length).toBeGreaterThan(256 * 1024);
});

test("status replies must identify the isolated daemon", () => {
  expect(replyProblem({ status: { instanceId: "a" } }, false, "a")).toBeUndefined();
  expect(replyProblem({ status: { instanceId: "b" } }, false, "a")).toBeDefined();
  expect(replyProblem({ ok: false, status: { instanceId: "a" } }, false, "a")).toBeDefined();
});

test("aborting replay waits for a TERM-resistant descendant after its leader exits", async () => {
  const controller = new AbortController();
  const { child, cleanup } = spawnReplay("/bin/sh", ["-c",
    "sh -c 'trap \"\" TERM; echo $$; exec sleep 30' & wait",
  ], process.cwd(), { PATH: "/usr/bin:/bin" }, controller.signal);
  try {
    const line = await new Promise<Buffer>((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("exit", () => reject(new Error("fixture exited before readiness")));
      child.once("error", reject);
    });
    const pid = Number(line.toString().trim());
    expect(processTable()?.find(row => row.pid === pid)?.pgid).toBe(child.pid);
    controller.abort();
    expect(await cleanup()).toBe(true);
    expect(processTable()?.filter(row => row.pid === pid || row.pgid === child.pid)).toEqual([]);
  } finally {
    await cleanup();
  }
}, 20_000);

test("#2287 the original baseline still selects exactly the legacy A and B cells", async () => {
  const { BASELINE_SCHEMA } = await import("../scripts/benchmarks/loop-stalls-2287.ts");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/loop-baseline-");
  const baselineFile = dir + "/baseline.json";
  try {
    const A = ["A-large", "A-small", "A-turn-end", "A-memory", ...["2000", "no-marker", "one", "500", "1000", "oversize"].map(label => "A-capture-" + label)];
    const B = ["B-snapOn-targetEmpty", "B-snapOn-targetFull", "B-snapOff-targetEmpty", "B-snapOff-targetFull"];
    const cells = [...A, ...B].flatMap(label =>
      (label.startsWith("B-") || label.startsWith("A-capture-") ? [false, true] : [false]).map(counted => ({ label, counted, repeat: 1, ok: true })));
    writeFileSync(baselineFile, JSON.stringify({ schema: BASELINE_SCHEMA, environment: { seed: 2287 }, repeat: 1, windowMs: 1000, cells }));
    for (const which of ["A", "B"] as const) {
      const selected = selectCells({ mode: "case", which, repeat: 1, windowMs: 1000, baselineFile });
      expect(selected.map(cell => cell.label)).toEqual(which === "A" ? A : B);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
