import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StructureFile, StructureRules } from "./structure-budget.ts";

const typescript = new Bun.Transpiler({ loader: "ts" });
const jsx = new Bun.Transpiler({ loader: "tsx" });

// Bun's printer puts top-level statements at column zero. Feed its declarations back
// to the parser as named exports so it resolves binding patterns without executing code.
function structureNames(source: string, path: string): Pick<StructureFile, "declared" | "exported"> {
  const transpiler = /[jt]sx$/.test(path) ? jsx : typescript;
  const printed = transpiler.transformSync(source);
  // CommonJS scripts can return from the module wrapper. The export probe parses as ESM.
  const moduleBody = path.endsWith(".cjs") ? printed.replace(/^(\s*)return(?=[ ;])/gm, "$1void 0,").replace(/void 0,;/g, "void 0;") : printed;
  const declarations = moduleBody
    .replace(/^export (?:\{[^\n]*|\*[^\n]*)$/gm, "")
    .replace(/^export (?:default )?/gm, "")
    .replace(/^(const |(?:async )?function(?:\s*\*\s*|\s+)(?=[\p{ID_Start}_$])|class (?=[\p{ID_Start}_$]))/gmu, "export $1");
  return {
    declared: transpiler.scan(declarations).exports,
    exported: transpiler.scan(printed).exports,
  };
}

export function scanStructure(root: string, rules: StructureRules): StructureFile[] {
  const sharedScopes = new Set(rules.shared.map(pattern => pattern.split("/")[0]!));
  const scopes = [...new Set([...rules.roots, ...sharedScopes])];
  const files = new Map<string, StructureFile>();

  function visit(path: string): void {
    const fullPath = join(root, path);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || path === rules.baseline + ".lock") return;
    if (stat.isDirectory()) {
      for (const entry of readdirSync(fullPath).sort()) visit(`${path}/${entry}`);
      return;
    }
    if (!stat.isFile() || files.has(path) || path === rules.baseline) return;
    const buffer = readFileSync(fullPath);
    const source = buffer.toString("utf8");
    const lines = source ? source.split(/\r\n|\r|\n/).length - Number(/[\r\n]$/.test(source)) : 0;
    let names: Pick<StructureFile, "declared" | "exported"> = { declared: [], exported: [] };
    if (sharedScopes.has(path.split("/")[0]!) && /\.[cm]?[jt]sx?$/.test(path) && !/\.d\.[cm]?ts$/.test(path)) {
      try { names = structureNames(source, path); }
      catch (error) { throw new Error(`Could not scan ${path}: ${error instanceof Error ? error.message : String(error)}`); }
    }
    files.set(path, { path, bytes: buffer.byteLength, lines, ...names });
  }

  for (const scope of scopes.sort()) {
    const parts = scope.split("/");
    if (parts.slice(0, -1).some((_, index) =>
      !lstatSync(join(root, ...parts.slice(0, index + 1)), { throwIfNoEntry: false })?.isDirectory())) continue;
    visit(scope);
  }
  return [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
}
