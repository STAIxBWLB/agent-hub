import { expect, test } from "bun:test";
import { isolatedRoot } from "../scripts/benchmarks/loop-stalls-background.ts";
import { missingControls, missingLeaseControls, type Drive } from "../scripts/benchmarks/loop-stalls-roadmap.ts";

const drives = (calls: [string, number][]): Drive[] => calls.map(([label, n]) => ({ label, wallMs: 1, calls: n, spanMs: Array<number>(n).fill(1) }));
const specDrives: [string, number][] = [["other-view-poll", 0], ["roadmap-poll", 1], ["roadmap-poll", 1], ["roadmap-poll", 1],
  ["roadmap-edit", 1], ["sweep-after-commit", 1], ["sweep-unchanged", 0]];
const cell = (calls = specDrives, freshSpecs = 13) => ({ drives: drives(calls), events: [], lost: 0, freshSpecs });

test("#2287 a spec cell counts only when every caller ran the check as often as expected", () => {
  expect(missingControls(13, cell())).toEqual([]);
  // A roadmap read whose check failed answers quickly with unknown specs.
  expect(missingControls(13, cell(specDrives, 0))).toEqual(["fresh specs: 0"]);
  for (const [at, [label, n]] of specDrives.entries()) {
    const changed = specDrives.map((row, i): [string, number] => i === at ? [label, 1 - n] : row);
    expect(missingControls(13, cell(changed))).toHaveLength(1);
    expect(missingControls(13, cell(specDrives.filter((_, i) => i !== at)))).toHaveLength(1);
  }
});

test("#2287 a lease cell needs six renewals, moved leases when ready and none when unavailable", () => {
  const good = { drives: drives(Array.from({ length: 6 }, () => ["renew", 1])), before: { state: "ready", renewed: 0 },
    ready: { state: "ready", renewed: 8 }, unavailable: { state: "unavailable", renewed: 0 } };
  expect(missingLeaseControls(good)).toEqual([]);
  expect(missingLeaseControls({ ...good, drives: good.drives.slice(1) })).toEqual(["renewals: 1,1,1,1,1"]);
  expect(missingLeaseControls({ ...good, before: { state: "ready", renewed: 8 } })).toHaveLength(1);
  expect(missingLeaseControls({ ...good, ready: { state: "ready", renewed: 0 } })).toHaveLength(1);
  expect(missingLeaseControls({ ...good, unavailable: { state: "ready", renewed: 0 } })).toHaveLength(1);
  expect(missingLeaseControls({ ...good, unavailable: { state: "unavailable", renewed: 8 } })).toHaveLength(1);
});

test("#2287 a replay child refuses to run outside its own disposable home", () => {
  expect(() => isolatedRoot()).toThrow("child isolation");
});
