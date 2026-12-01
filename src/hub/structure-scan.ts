import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StructureFile, StructureRules } from "./structure-budget.ts";

const typescript = new Bun.Transpiler({ loader: "ts" });
const jsx = new Bun.Transpiler({ loader: "tsx" });

// Bun's printer removes types and puts top-level declarations at column zero.
// The parser supplies the module's exported names without evaluating any initializer.
function structureNames(source: string, path: string): Pick<StructureFile, "declared" | "exported"> {
  const transpiler = /[jt]sx$/.test(path) ? jsx : typescript;
  const printed = transpiler.transformSync(source);
  const declared = new Set<string>(), exported = new Set<string>();
  const publicNames = new Set(transpiler.scan(printed).exports);
  const declaration = /^(export (?:default )?)?(?:(?:async )?function\s*\*?\s*|class\s+)([\p{ID_Start}_$][\p{ID_Continue}$]*)/u;
  const callable = /^(export )?const ([\p{ID_Start}_$][\p{ID_Continue}$]*) = (?:async )?(?:function(?:\s|\*|\()|[\p{ID_Start}_$][\p{ID_Continue}$]* =>|\([^;\n]*\) =>)/u;
  for (const line of printed.split("\n")) {
    const match = declaration.exec(line) ?? callable.exec(line);
    if (!match) continue;
    const [, prefix, name] = match;
    declared.add(name!);
    if (prefix && publicNames.has(name!)) exported.add(name!);
  }
  for (const line of printed.split("\n")) {
    if (!/^export \{[^}]*\};$/.test(line)) continue;
    for (const binding of line.slice("export {".length, -2).split(",")) {
      const [local, alias = local] = binding.trim().split(" as ");
      if (local && alias && declared.has(local) && publicNames.has(alias)) exported.add(alias);
    }
  }
  return { declared: [...declared], exported: [...exported] };
}

export function scanStructure(root: string, rules: StructureRules): StructureFile[] {
  const sharedScopes = new Set(rules.shared.map(pattern => pattern.split("/")[0]!));
  const scopes = [...new Set([...rules.roots, ...sharedScopes])];
  const files = new Map<string, StructureFile>();

  function visit(path: string): void {
    // Published-package fixtures install dependency trees below test/. Those files are not project code.
    if (path.split("/").includes("node_modules")) return;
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
