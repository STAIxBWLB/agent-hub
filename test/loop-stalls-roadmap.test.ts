import { expect, test } from "bun:test";
import { isolatedRoot } from "../scripts/benchmarks/loop-stalls-background.ts";
import { missingControls, missingLeaseControls, type Drive, type LeasePass } from "../scripts/benchmarks/loop-stalls-roadmap.ts";

const drives = (rows: [label: string, calls: number][], fresh = 0): Drive[] =>
  rows.map(([label, n]) => ({ label, wallMs: 1, calls: n, spanMs: Array<number>(n).fill(1), fresh: Array<number>(n).fill(fresh) }));
const specDrives: [string, number][] = [["other-view-poll", 0], ["roadmap-poll", 1], ["roadmap-poll", 1], ["roadmap-poll", 1],
  ["roadmap-edit", 1], ["sweep-first", 1], ["sweep-after-commit", 1], ["sweep-unchanged", 0]];
const cell = (rows = drives(specDrives, 13), shown = [13, 13, 13]) => ({ drives: rows, shown });

test("#2287 a spec cell counts only when every caller ran the check as often as expected", () => {
  expect(missingControls(13, cell())).toEqual([]);
  for (const [at, [label, n]] of specDrives.entries()) {
    const changed = specDrives.map((row, i): [string, number] => i === at ? [label, 1 - n] : row);
    expect(missingControls(13, cell(drives(changed, 13)))).toHaveLength(1);
    expect(missingControls(13, cell(drives(specDrives.filter((_, i) => i !== at), 13))).length).toBeGreaterThan(0);
  }
  expect(missingControls(13, cell([...drives(specDrives, 13), ...drives([["roadmap-poll", 1]], 13)]))).toHaveLength(1);
});

test("#2287 one check that failed or read fewer specs refuses the cell, whichever caller ran it", () => {
  for (const [at, [label, n]] of specDrives.entries()) if (n) {
    const rows = drives(specDrives, 13).map((row, i) => i === at ? { ...row, fresh: [0] } : row);
    expect(missingControls(13, cell(rows))).toEqual([`drive ${at + 1}: expected ${label} 1 checks, fresh 13; got ${label} 1 checks, fresh 0`]);
  }
  // An early poll that showed no fresh specs is not hidden by a later good one.
  for (const shown of [[0, 13, 13], [13, 0, 13], [13, 13, 0], [13, 13], []]) expect(missingControls(13, cell(undefined, shown))).toHaveLength(1);
});

test("#2287 every ready renewal moves the leases and every unavailable one leaves them", () => {
  const ready: LeasePass = { state: "ready", before: 0, after: 8 }, unavailable: LeasePass = { state: "unavailable", before: 0, after: 0 };
  const passes = [ready, ready, ready, unavailable, unavailable, unavailable];
  const good = { drives: drives(passes.map(() => ["renew", 1])), passes };
  expect(missingLeaseControls(good)).toEqual([]);
  expect(missingLeaseControls({ ...good, drives: good.drives.slice(1) })).toHaveLength(1);
  const bad = [{ ...ready, after: 7 }, { ...ready, before: 8 }, { ...ready, state: "unavailable" }, { ...unavailable, state: "ready" }, { ...unavailable, after: 8 },
    { ...unavailable, state: "undefined" }, { ...unavailable, state: "no status reply" }, { ...unavailable, state: "disabled" }];
  for (const at of passes.keys()) for (const pass of bad)
    expect(missingLeaseControls({ ...good, passes: passes.map((row, i) => i === at ? pass : row) })).toHaveLength(1);
});

test("#2287 a replay child refuses to run outside its own disposable home", () => {
  expect(() => isolatedRoot()).toThrow("child isolation");
});
