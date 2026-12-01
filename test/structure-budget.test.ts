import { expect, test } from "bun:test";
import { checkStructureBudget, updateStructureBaseline, type StructureRules } from "../src/hub/structure-budget.ts";
import fixture from "./fixtures/structure/budget.json";

const rules: StructureRules = { ...fixture.rules, grow: "refuse" };

test("the structure fixture reports each finding with a next step", () => {
  const { findings, warnings } = checkStructureBudget(rules, fixture.baseline, fixture.files);
  expect(findings.map(({ kind, path }) => [kind, path])).toEqual(fixture.expected);
  expect(findings.every(({ detail, next }) => detail.length > 0 && next.length > 0)).toBe(true);
  expect(warnings).toEqual([]);

  const fixed = fixture.files.filter(file => !["src/new.ts", "test/new.test.ts"].includes(file.path))
    .map(file => file.path === "src/old.ts" ? { ...file, lines: 20 } : file);
  expect(checkStructureBudget(rules, updateStructureBaseline(rules, fixture.baseline, fixed), fixed))
    .toEqual({ findings: [], warnings: [] });
});

test("baseline updates lower ceilings, remove stale entries and never grandfather new findings", () => {
  const baseline = updateStructureBaseline(rules, fixture.baseline, fixture.files);
  expect(baseline).toEqual({ sizes: { "src/old.ts": { lines: 20, bytes: 140 } }, sharedNames: [] });
  const { findings, warnings } = checkStructureBudget({ ...rules, grow: "warn" }, baseline, fixture.files);
  expect(findings.map(({ kind }) => kind)).toEqual(["size", "shared-name"]);
  expect(warnings.map(({ kind }) => kind)).toEqual(["growth"]);
});

test("initial baseline records the current tree while an existing empty baseline stays empty", () => {
  expect(updateStructureBaseline(rules, undefined, fixture.files)).toEqual({
    sizes: { "src/new.ts": { lines: 11, bytes: 80 }, "src/old.ts": { lines: 21, bytes: 140 } },
    sharedNames: ['["test/new.test.ts","fixture"]'],
  });
  const empty = { sizes: {}, sharedNames: [] };
  expect(updateStructureBaseline(rules, empty, fixture.files)).toEqual(empty);
});
