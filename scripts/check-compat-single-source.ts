// #1808 AC1 / #691: no file other than src/adapters/compat.ts holds a native CLI version constant.
// Limit: this scans string literals that are a whole semver (`"2.5.2"`, `'0.26.1'`, a template without substitutions) in `src/`. It does not look at versions
// inside help text, comments, longer strings or regular expressions, and it does not follow a version assembled at run time. A literal it does not recognise fails;
// a literal that is not a native CLI version is classified below by file and symbol, with a reason. Never classify a native CLI version here: move it into compat.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { enclosingSymbol, parseSource } from "./lib/ts-ast.ts";

export interface VersionConstant { file: string; line: number; symbol: string; value: string }

/** The one file allowed to hold native CLI versions, and the conformance fakes that stand in for a CLI. */
const HOME = "src/adapters/compat.ts";
const EXEMPT_PREFIX = ["src/adapters/conformance/"];

/** A semver literal that is not a native agent CLI version. Key: `file:symbol:value`. */
export const NOT_A_CLI_VERSION: Readonly<Record<string, string>> = {
  "src/rooms/crypto.ts:ROOM_MIN_BUN_VERSION:1.4.2": "the Bun runtime floor for room crypto, not an agent CLI",
  "src/cli/hook-program.ts:AOT_BUN:1.5.0": "the Bun runtime floor for the compiled check-path hook, not an agent CLI",
  "src/hub/sdlc.ts:RETIRED_WORKFLOW_FROM:0.13.0": "an agent-hub release number that retires a workflow",
  "src/hub/board-experiments.ts:BoardExperiments.appendRunnerReceipt:0.26.0": "the agent-hub release recorded with a database schema step",
  "src/cli/kimi-plugin.ts:manifest.version:1.0.0": "the version of the plugin manifest the hub writes, not the Kimi CLI",
  "src/cli/launch-line-plan.ts:LAUNCH_LINE_MIN_DAEMON:0.53.0": "the oldest agent-hub daemon a launch line may rest on (companion CLI contract v2), not an agent CLI",
  "src/adapters/definitions/native-cli-jcode-mcp.ts:targetEntry.format:0.62.0": "the agent-hub daemon release that switched the Jcode MCP entry to the relay launcher (#2137)",
};

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Pure: the semver literals of one source text that are neither exempt nor classified. */
export function versionConstants(file: string, text: string): VersionConstant[] {
  if (file === HOME || EXEMPT_PREFIX.some(prefix => file.startsWith(prefix))) return [];
  const source = parseSource(file, text);
  const found: VersionConstant[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && SEMVER.test(node.text) && !ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent)) {
      const symbol = enclosingSymbol(source, node.getStart(source))?.name ?? "<anonymous>";
      if (!Object.hasOwn(NOT_A_CLI_VERSION, `${file}:${symbol}:${node.text}`)) {
        found.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, symbol, value: node.text });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
});

export function treeVersionConstants(root: string): VersionConstant[] {
  return walk(join(root, "src")).flatMap(path => versionConstants(relative(root, path), readFileSync(path, "utf8")));
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const found = treeVersionConstants(root);
  if (found.length === 0) console.log("compat single source: OK");
  else {
    for (const item of found) console.error(`${item.file}:${item.line}: ${item.symbol} holds the version constant "${item.value}". A native CLI version belongs in src/adapters/compat.ts; any other kind of version is classified by file, symbol and value with a reason in NOT_A_CLI_VERSION`);
    console.error(`compat single source: FAILED (${found.length})`);
    process.exit(1);
  }
}
