import { hubGitSync } from "../src/hub/git.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkShrinkOnly } from "../scripts/lib/inventory-check.ts";
import { findImportCycles } from "../scripts/check-import-graph.ts";
import { selectTests } from "../scripts/changed-tests.mjs";
import { loadSdlc } from "../src/hub/sdlc.ts";
import { scanStructure } from "../src/hub/structure-scan.ts";
import repositoryCycles from "./fixtures/structure/repository-cycles.json";
import { expect, test } from "bun:test";
import { checkStructureBudget, updateStructureBaseline, type StructureRules } from "../src/hub/structure-budget.ts";
import fixture from "./fixtures/structure/budget.json";

const root = resolve(import.meta.dir, "..");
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

test("structure names include only top-level functions and classes and follow export aliases", () => {
  const scratch = mkdtempSync(join(tmpdir(), "structure-names-"));
  try {
    mkdirSync(join(scratch, "src"));
    writeFileSync(join(scratch, "src/module.ts"), `
      export const { source: binding } = source, other = 1;
      function local() { const nested = 1; }
      export { local as alias };
      export default class Default {}
      export class Shared {}
      export const arrow = async (name: string) => name;
      export const expression = function () {};
      export const fake = make(() => 1);
      let variable = 1;
    `);
    const [result] = scanStructure(scratch, { ...rules, shared: ["src/module.ts"] });
    expect([...result!.declared].sort()).toEqual(["Default", "Shared", "arrow", "expression", "local"]);
    expect([...result!.exported].sort()).toEqual(["Shared", "alias", "arrow", "expression"]);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

test("repository structure respects the baseline and the selector covers its roots", () => {
  const rules = loadSdlc(root).structure!;
  const files = scanStructure(root, rules);
  const baseline = JSON.parse(readFileSync(join(root, rules.baseline), "utf8"));
  const result = checkStructureBudget(rules, baseline, files);
  expect(result.findings).toEqual([]);
  for (const warning of result.warnings) console.warn(`${warning.path}: ${warning.detail}. ${warning.next}`);
  const scratch = mkdtempSync(join(tmpdir(), "structure-roots-"));
  try {
    mkdirSync(join(scratch, "test"));
    writeFileSync(join(scratch, "test/structure-budget.test.ts"), "");
    for (const watched of rules.roots) {
      const path = `${watched}/structure-probe.ts`;
      writeFileSync(join(scratch, "test/direct.test.ts"), `import "../${path}";`);
      expect(selectTests([path], scratch)).toEqual(["test/direct.test.ts", "test/structure-budget.test.ts"]);
    }
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

test("repository static import cycle edges can only shrink", () => {
  const files = scanStructure(root, loadSdlc(root).structure!)
    .filter(file => /^(src|scripts)\//.test(file.path) && /\.[cm]?[jt]sx?$/.test(file.path));
  const { fresh, gone } = checkShrinkOnly(new Set(findImportCycles(root, files.map(file => file.path))), new Set(repositoryCycles));
  expect(fresh.map(edge => `${edge}: move shared code to a module both sides can import`)).toEqual([]);
  expect(gone.map(edge => `${edge}: remove the stale cycle edge from the baseline`)).toEqual([]);
});

test("the CLI bootstraps only a missing baseline and reports new violations after it exists", () => {
  const project = mkdtempSync(join(tmpdir(), "structure project "));
  try {
    const main = join(root, "src/cli/main.js");
    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, main, "--project", project, "structure", ...args], {
      cwd: project, env: { PATH: process.env.PATH, HOME: project, AGENTHUB_HOME: join(project, "hub") },
    });
    const unconfigured = cli("check");
    expect(unconfigured.exitCode).toBe(0);
    expect(unconfigured.stdout.toString()).toContain("Structure rules are not configured");
    for (const dir of [".agenthub", "src", "test", "test/helpers"]) mkdirSync(join(project, dir));
    const config = join(project, ".agenthub/sdlc.toml");
    const valid = '[structure]\nroots = ["src"]\nmax_lines = 1\nmax_bytes = 100\nshared = ["test/helpers/**"]\nbaseline = "baseline.json"\ngrow = "refuse"\n';
    writeFileSync(config, valid + "invalid = true\n");
    const bad = cli("check");
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("sdlc.structure.invalid");
    writeFileSync(config, valid);
    writeFileSync(join(project, "src/old.ts"), "first\nsecond\n");
    writeFileSync(join(project, "test/helpers/example.ts"), "export function helper() {}\n");
    writeFileSync(join(project, "test/old.ts"), "const helper = () => 1;\n");

    const first = cli("baseline", "--write");
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).toContain("initial baseline: review it before committing");
    const saved = join(project, "baseline.json");
    const firstBaseline = JSON.parse(readFileSync(saved, "utf8"));
    expect(firstBaseline).toEqual({
      sizes: { "src/old.ts": { lines: 2, bytes: 13 } },
      sharedNames: ['["test/old.ts","helper"]'],
    });

    writeFileSync(join(project, "src/old.ts"), "first\nsecond\nthird\n");
    writeFileSync(join(project, "src/new.ts"), "first\nsecond\n");
    writeFileSync(join(project, "test/new.ts"), "const helper = () => 1;\n");
    const later = cli("baseline", "--write");
    expect(later.exitCode).toBe(0);
    expect(later.stdout.toString()).not.toContain("initial baseline");
    expect(JSON.parse(readFileSync(saved, "utf8"))).toEqual(firstBaseline);

    const lock = saved + ".lock";
    mkdirSync(lock);
    const locked = cli("baseline", "--write");
    expect(locked.exitCode).toBe(1);
    expect(locked.stderr.toString()).toContain(lock);
    expect(locked.stderr.toString()).toContain("Once no other ahub structure baseline --write is running, remove that lock");
    expect(statSync(lock).isDirectory()).toBe(true);
    expect(JSON.parse(readFileSync(saved, "utf8"))).toEqual(firstBaseline);

    const checked = cli("check", "--json");
    expect(checked.exitCode).toBe(1);
    const { findings } = JSON.parse(checked.stdout.toString());
    expect(findings.map(({ kind }: { kind: string }) => kind).sort()).toEqual(["growth", "shared-name", "size"]);
  } finally {
    rmSync(project, { recursive: true });
  }
});

test("replacing a fixture's back edge clears its cycle and requires retiring stale baseline entries", () => {
  const project = mkdtempSync(join(tmpdir(), "structure-cycle-"));
  try {
    const fixture = join(root, "test/fixtures/structure/cycle");
    const files = ["a.ts", "b.ts"];
    for (const name of files) writeFileSync(join(project, name), readFileSync(join(fixture, name)));
    const found = findImportCycles(project, files);
    expect(found).toEqual(["a.ts -> b.ts", "b.ts -> a.ts"]);
    writeFileSync(join(project, "b.ts"), "export {};\n");
    const repaired = new Set(findImportCycles(project, files));
    expect(checkShrinkOnly(repaired, new Set(found))).toEqual({ fresh: [], gone: found });
    expect(checkShrinkOnly(repaired, new Set())).toEqual({ fresh: [], gone: [] });
  } finally {
    rmSync(project, { recursive: true });
  }
});

test("Git structure scans ignore untracked and ignored files under configured roots", () => {
  const scratch = mkdtempSync(join(tmpdir(), "structure-tracked-"));
  try {
    const git = (...args: string[]) => {
      const result = hubGitSync(args, { cwd: scratch, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    };
    git("init");
    mkdirSync(join(scratch, "src"));
    writeFileSync(join(scratch, ".gitignore"), "src/ignored.ts\n");
    for (const file of ["tracked.ts", "untracked.ts", "ignored.ts"]) {
      writeFileSync(join(scratch, "src", file), "const helper = () => 1;\n");
    }
    git("add", "--", "src/tracked.ts");
    expect(scanStructure(scratch, rules).map(file => file.path)).toEqual(["src/tracked.ts"]);
  } finally {
    rmSync(scratch, { recursive: true });
  }
});
