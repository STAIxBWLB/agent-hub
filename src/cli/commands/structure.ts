import { linkSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadSdlc } from "../../hub/sdlc.ts";
import { checkStructureBudget, updateStructureBaseline, type StructureBaseline } from "../../hub/structure-budget.ts";
import { scanStructure } from "../../hub/structure-scan.ts";
import type { CommandContext } from "../command-context.ts";

const snippet = '[structure] | roots = ["src"] | max_lines = 800 | max_bytes = 65536 | shared = [] | baseline = "structure-baseline.json" | grow = "warn"';

function readBaseline(path: string): StructureBaseline | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const invalid = new Error("Structure baseline must be a regular JSON file with sizes and sharedNames. Restore a valid baseline from version control.");
  if (!stat.isFile() || stat.nlink !== 1) throw invalid;
  const validSize = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const raw = JSON.parse(readFileSync(path, "utf8")) as StructureBaseline | null;
  if (!raw || !raw.sizes || typeof raw.sizes !== "object" || Array.isArray(raw.sizes) ||
      Object.values(raw.sizes).some(size => !size || !validSize(size.lines) || !validSize(size.bytes)) ||
      !Array.isArray(raw.sharedNames) || raw.sharedNames.some(key => {
        if (typeof key !== "string") return true;
        try {
          const pair: unknown = JSON.parse(key);
          return !Array.isArray(pair) || pair.length !== 2 || !pair.every(value => typeof value === "string");
        } catch { return true; }
      })) throw invalid;
  return raw;
}

export function run({ args, cwd, fail, printOutput }: CommandContext): void {
  const check = args[0] === "check" && (args.length === 1 || args.length === 2 && args[1] === "--json");
  const write = args[0] === "baseline" && args.length === 2 && args[1] === "--write";
  if (!check && !write) return fail("Use ahub structure check [--json] or ahub structure baseline --write.");
  const line = (text: string): void => printOutput([[{ text }]], false);
  try {
    const rules = loadSdlc(cwd).structure;
    if (!rules) return line(`Structure rules are not configured. Add to .agenthub/sdlc.toml (replace each | with a newline): ${snippet}`);
    const path = join(cwd, rules.baseline);
    for (let dir = dirname(path); dir !== cwd; dir = dirname(dir)) {
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        return fail(`Structure baseline directory is missing or is a symlink. Check [structure] in .agenthub/sdlc.toml and run ahub help structure.`);
      }
    }
    if (write) {
      const lock = path + ".lock";
      try { mkdirSync(lock); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return fail(`Structure baseline lock exists at ${lock}. Once no other ahub structure baseline --write is running, remove that lock and rerun ahub structure baseline --write.`);
      }
      try {
        const baseline = readBaseline(path);
        const next = updateStructureBaseline(rules, baseline, scanStructure(cwd, rules));
        const scratch = mkdtempSync(join(lock, "write-"));
        const pending = join(scratch, "baseline.json");
        writeFileSync(pending, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
        if (baseline) renameSync(pending, path);
        else linkSync(pending, path);
        line(`Structure baseline: ${Object.keys(next.sizes).length} size ceilings, ${next.sharedNames.length} shared-name entries.`);
        if (!baseline) line("initial baseline: review it before committing");
      } finally {
        rmSync(lock, { recursive: true });
      }
      return;
    }
    const baseline = readBaseline(path);
    const files = scanStructure(cwd, rules);
    const result = checkStructureBudget(rules, baseline ?? { sizes: {}, sharedNames: [] }, files);
    if (args[1] === "--json") line(JSON.stringify(result));
    else {
      for (const [severity, items] of [["warning", result.warnings], ["finding", result.findings]] as const) {
        for (const item of items) line(`${severity} ${item.kind} ${item.path}: ${item.detail}. ${item.next}`);
      }
      if (!result.findings.length && !result.warnings.length) line("Structure check passed.");
    }
    if (result.findings.length) process.exitCode = 1;
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}. Check [structure] in .agenthub/sdlc.toml and run ahub help structure.`);
  }
}
