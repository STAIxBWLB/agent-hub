import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import ts from "typescript";
import { checkShrinkOnly } from "./lib/inventory-check.ts";
import { parseSource } from "./lib/ts-ast.ts";

const entries = [
  "src/cli/main.ts", // direct entry and shared invocation setup
  "src/cli/commands/help.ts",
  "src/cli/command-table.ts",
  "src/cli/commands/version.ts",
  "src/cli/help.ts",
  "src/cli/instruction-hook.ts",
  "src/cli/facts-hook.ts",
  "src/cli/statusline-tee.ts",
  "src/cli/claude-profile-hook.ts",
  "src/adapters/definitions/native-cli-entry-claude.ts",
  "src/adapters/definitions/native-cli-entry-codex.ts",
  "src/adapters/definitions/native-cli-entry-jcode.ts",
];

const forbidden = [
  "src/hub/daemon.ts",
  "src/adapters/definitions/builtin-metadata.ts",
  "src/cli/console.ts",
];

// #1778 T7: the light path of main.js. It and the command modules it reaches must not reach the shared invocation setup.
const lightPath = ["src/cli/light-dispatch.ts", "src/cli/commands/version.ts", "src/cli/commands/instruction-hook.ts"];
const lightForbidden = [...forbidden, "src/cli/main.ts", "src/hub/config.ts"];

type ImportChain = { entry: string; forbidden: string; chain: string[] };

function staticImports(root: string): (file: string) => string[] {
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler };
  const resolutions = ts.createModuleResolutionCache(root, file => file, options);
  const edges = new Map<string, string[]>();

  function imports(file: string): string[] {
    const cached = edges.get(file);
    if (cached) return cached;

    const source = parseSource(file, readFileSync(file, "utf8"));
    const targets: string[] = [];
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      if (ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly : statement.isTypeOnly) continue;
      const name = statement.moduleSpecifier;
      if (!name || !ts.isStringLiteral(name) || !name.text.startsWith(".")) continue;
      const target = ts.resolveModuleName(name.text, file, options, ts.sys, resolutions).resolvedModule?.resolvedFileName;
      if (target && !target.endsWith(".json")) targets.push(target);
    }
    edges.set(file, targets);
    return targets;
  }
  return imports;
}

export function findForbiddenChains(root: string, entries: readonly string[], forbidden: readonly string[]): ImportChain[] {
  const imports = staticImports(root);
  const chains: ImportChain[] = [];
  for (const entry of entries) {
    const start = resolve(root, entry);
    const pending = [start];
    const parents = new Map<string, string | undefined>([[start, undefined]]);
    for (const file of pending) {
      for (const target of imports(file)) {
        if (parents.has(target)) continue;
        parents.set(target, file);
        pending.push(target);
      }
    }
    for (const blocked of forbidden) {
      const target = resolve(root, blocked);
      if (!parents.has(target)) continue;
      const chain: string[] = [];
      for (let file: string | undefined = target; file; file = parents.get(file)) chain.push(relative(root, file));
      chains.push({ entry, forbidden: blocked, chain: chain.reverse() });
    }
  }
  return chains;
}

// Each edge inside a strongly connected component participates in a cycle. Track edges so a new shortcut inside an existing cycle also fails.
export function findImportCycles(root: string, files: readonly string[]): string[] {
  const imports = staticImports(root);
  const allowed = new Set(files.map(file => resolve(root, file)));
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const pending = new Set<string>();
  const cycles: string[] = [];

  function visit(file: string): void {
    const index = indices.size;
    indices.set(file, index);
    low.set(file, index);
    stack.push(file);
    pending.add(file);
    for (const target of imports(file)) {
      if (!allowed.has(target)) continue;
      const unseen = !indices.has(target);
      if (unseen) visit(target);
      else if (!pending.has(target)) continue;
      const reachable = unseen ? low.get(target)! : indices.get(target)!;
      low.set(file, Math.min(low.get(file)!, reachable));
    }
    if (low.get(file) !== index) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      pending.delete(member);
      component.push(member);
    } while (member !== file);
    const members = new Set(component);
    for (const source of component) {
      for (const target of imports(source)) {
        if (members.has(target)) cycles.push(`${relative(root, source)} -> ${relative(root, target)}`);
      }
    }
  }

  for (const file of allowed) if (!indices.has(file)) visit(file);
  return [...new Set(cycles)].sort();
}

function pairKey(entry: string, forbidden: string): string {
  return `${entry} -> ${forbidden}`;
}

export function importGraphErrors(chains: readonly ImportChain[], baseline: readonly string[] = []): string[] {
  const byPair = new Map(chains.map(item => [pairKey(item.entry, item.forbidden), item.chain]));
  const { fresh, gone } = checkShrinkOnly(new Set(byPair.keys()), new Set(baseline));
  return [
    ...fresh.map(pair => `Forbidden import: ${byPair.get(pair)!.join(" -> ")}`),
    ...gone.map(pair => `Remove stale import graph baseline pair: ${pair}`),
  ];
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const chains = [...findForbiddenChains(root, entries, forbidden), ...findForbiddenChains(root, lightPath, lightForbidden).filter(item => !forbidden.includes(item.forbidden))];
  // #1780 AC5: the live relay's eager graph may resolve its project, but not load the bridge or daemon.
  const relay = "src/adapters/claude-relay.ts";
  // #2313: a declared state base keeps one directory per project id, so resolving a project reads the pure id helper too.
  const resolution = new Set(["src/hub/channel-project-base.ts", "src/hub/project.ts", "src/hub/git.ts", "src/hub/project-id.ts"]);
  const relayForbidden = readdirSync(resolve(root, "src/hub"), { recursive: true, encoding: "utf8" })
    .filter(file => file.endsWith(".ts")).map(file => `src/hub/${file}`).filter(file => !resolution.has(file));
  const relayChains = findForbiddenChains(root, [relay], [...relayForbidden, "src/adapters/claude-channel.ts"]);
  // Only the explicit old-daemon fallback and managed-worktree resolver may be lazy imports.
  const relayLazy = new Set(["./claude-channel.ts", "../hub/channel-project.ts"]);
  const relayLazyErrors: string[] = [];
  const checkLazy = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = node.arguments[0];
      if (!target || !ts.isStringLiteral(target) || !relayLazy.has(target.text))
        relayLazyErrors.push(`Unexpected dynamic import from ${relay}`);
    }
    ts.forEachChild(node, checkLazy);
  };
  checkLazy(parseSource(relay, readFileSync(resolve(root, relay), "utf8")));
  const baseline: string[] = process.argv.includes("--check")
    ? JSON.parse(readFileSync(resolve(import.meta.dir, "import-graph.baseline.json"), "utf8"))
    : [];
  const errors = [...importGraphErrors(chains, baseline), ...importGraphErrors(relayChains), ...relayLazyErrors];
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}
