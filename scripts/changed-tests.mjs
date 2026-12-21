#!/usr/bin/env node
// #610: the tests a change touches, for `scripts/check.sh --changed [<base>]`. Prints `ALL` (run the full suite), or
// one test file per line (possibly none: a docs-only change runs no tests). The full suite stays CI's gate.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** Files changed against `base` (committed, staged, unstaged and untracked), as repo-relative paths. */
export function changedFiles(base, root = ".") {
  const from = base ?? git(root, "merge-base", "origin/main", "HEAD");
  const lines = [git(root, "diff", "--name-only", from), git(root, "ls-files", "--others", "--exclude-standard")].join("\n");
  return [...new Set(lines.split("\n").filter(Boolean))];
}

// The gate itself, the runtime and shared fixtures: anything here can change any test's outcome.
const FULL = [/^scripts\/(check\.sh|changed-tests\.mjs|record-test-process\.mjs|hang-watch\.sh|progress-tee\.sh|check-owned-processes\.mjs)$/,
  /^(package\.json|bun\.lock|bunfig\.toml|tsconfig\.json|\.bun-version)$/, /^test\/(?!.*\.test\.ts$)/, /^src\/adapters\/conformance\//];

const STRUCTURE_TEST = "test/structure-budget.test.ts";
const STRUCTURE_PATH = /^(src\/|scripts\/|\.agenthub\/sdlc\.toml$|test\/fixtures\/structure\/)/;

const DOCS = /(^docs\/|\.md$|^LICENSE)/;

const TEST_FILE = /^test\/.*\.test\.ts$/;
const MODULE = /\.(?:ts|mjs|js)$/;
const MODULE_ROOTS = ["src", "scripts", "test"];
// #2400: statement-anchored, so a `from "./x.ts"` written in a fixture string or a comment stays text, never an edge.
// `[^;]` spans the newline of a multi-line import list and stops at that statement's own end.
const FROM = /^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm;
const SIDE_EFFECT = /^\s*import\s*["']([^"']+)["']/gm;
const CALL = /\b(?:import|require)\(\s*["']([^"']+)["']/g;
const ASSET = /\.(?:json|md|txt|css|wasm|html)$/;

/** Every `*.test.ts` under test/, nested suites included. */
function allTests(root) {
  const out = [];
  const walk = dir => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".test.ts")) out.push(rel);
    }
  };
  walk("test");
  return out;
}

/** Every project module under the scanned roots; an installed tree is never a module of this repository. */
function allModules(root) {
  const out = [];
  const walk = dir => {
    let entries;
    try { entries = readdirSync(join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (MODULE.test(entry.name)) out.push(rel);
    }
  };
  for (const dir of MODULE_ROOTS) walk(dir);
  return out.sort();
}

/** The repo-relative module a relative specifier names, or undefined: exact, extension and `.js`-names-`.ts` forms. */
function resolveSpecifier(fromFile, specifier, root) {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  if (base.startsWith("..")) return undefined;
  const candidates = [base, `${base}.ts`, `${base}.mjs`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`];
  const mapped = base.replace(/\.m?js$/, ".ts");
  if (mapped !== base) candidates.push(mapped);
  for (const candidate of candidates) if (existsSync(join(root, candidate))) return candidate;
  return undefined;
}

/** The files this package's own subpath exports name (`@staix/agent-hub/adapter` and friends), keyed by specifier. */
function packageEntries(root) {
  const targets = new Map();
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")); } catch { return targets; }
  for (const [key, value] of Object.entries(manifest.exports ?? {})) {
    if (typeof value !== "string" || !key.startsWith("./")) continue;
    targets.set(`${manifest.name}/${key.slice(2)}`, value.replace(/^\.\//, ""));
  }
  return targets;
}

/** A module's source without its comments: an `import("./x.ts")` written in prose is not an import. */
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "\n").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

/**
 * #2400: the reverse static graph — which module imports which — so a change is followed through re-exports and chains.
 * A module whose import resolves to nothing makes the graph incomplete, so it is reported instead of being read as
 * "nothing reaches me"; test files are exempt from the relative form because their fixtures write such text.
 */
function moduleGraph(root) {
  const importers = new Map();
  const unresolved = new Map();
  const entries = packageEntries(root);
  for (const file of allModules(root)) {
    const text = withoutComments(readFileSync(join(root, file), "utf8"));
    const specifiers = [];
    for (const pattern of [FROM, SIDE_EFFECT, CALL]) for (const match of text.matchAll(pattern)) specifiers.push(match[1]);
    for (const specifier of specifiers) {
      const relative = specifier.startsWith(".");
      const target = relative ? resolveSpecifier(file, specifier, root) : entries.get(specifier);
      if (!target) {
        if (relative && !ASSET.test(specifier) && !TEST_FILE.test(file)) unresolved.set(file, specifier);
        continue;
      }
      if (!existsSync(join(root, target))) { unresolved.set(file, specifier); continue; }
      const list = importers.get(target) ?? [];
      if (!list.includes(file)) list.push(file);
      importers.set(target, list);
    }
  }
  return { importers, unresolved };
}

/** The tests that reach `entry` through the reverse graph, each with the module the test imports; cycles are cut once. */
function reachedTests(entry, graph) {
  const seen = new Set([entry]);
  const reached = new Map();
  const queue = [entry];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    const broken = graph.unresolved.get(current);
    if (broken) return { reason: `its importer ${current} names an unresolved import ${broken}` };
    for (const importer of graph.importers.get(current) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      if (TEST_FILE.test(importer)) {
        if (!reached.has(importer)) reached.set(importer, current);
      } else queue.push(importer);
    }
  }
  return { reached };
}

/**
 * `ALL`, or the test files to run: changed tests plus every test that names a changed file directly (an import or a
 * path it reads) or reaches it through a relative import or re-export (#2400). Docs need no test; a deleted or
 * unreadable file, an importer with an unresolved import and a file nothing reaches are unknown, so everything runs.
 */
export function selectTests(changed, root = ".", explain) {
  const say = message => explain?.(message);
  for (const file of changed) {
    if (!FULL.some(pattern => pattern.test(file))) continue;
    say(`${file}: a full-suite trigger`);
    return "ALL";
  }
  const tests = allTests(root).map(test => ({ test, text: readFileSync(join(root, test), "utf8") }));
  const picked = new Set(changed.filter(file => TEST_FILE.test(file) && existsSync(join(root, file))));
  if (changed.some(file => STRUCTURE_PATH.test(file)) && existsSync(join(root, STRUCTURE_TEST))) picked.add(STRUCTURE_TEST);
  let graph;
  for (const file of changed) {
    if (DOCS.test(file)) { say(`${file}: docs; no test`); continue; }
    if (TEST_FILE.test(file)) { say(`${file}: changed test`); continue; }
    const users = tests.filter(({ text }) => text.includes(`/${file}"`) || text.includes(`/${file}'`) || text.includes(`/${file}\``));
    for (const { test } of users) picked.add(test);
    if (users.length) say(`${file}: direct ${users.map(({ test }) => test).join(", ")}`);
    if (!existsSync(join(root, file))) { say(`${file}: deleted or unreadable; the full suite runs`); return "ALL"; }
    graph ??= moduleGraph(root);
    const { reason, reached } = reachedTests(file, graph);
    if (reason) { say(`${file}: ${reason}; the full suite runs`); return "ALL"; }
    if (!reached.size) {
      if (users.length) continue;
      say(`${file}: no importing test; the full suite runs`);
      return "ALL";
    }
    for (const [test, via] of reached) {
      picked.add(test);
      say(`${file}: indirect ${test} via ${via}`);
    }
  }
  return [...picked].sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const explain = args.includes("--explain") || process.env.AHUB_CHANGED_EXPLAIN === "1";
  const base = args.find(argument => argument !== "--explain");
  const lines = [];
  const started = Date.now();
  const selected = selectTests(changedFiles(base), ".", explain ? line => lines.push(line) : undefined);
  if (explain) {
    for (const line of lines) console.error(`explain: ${line}`);
    const count = selected === "ALL" ? "the full suite" : `${selected.length} test file(s)`;
    console.error(`explain: selected ${count} in ${Date.now() - started} ms`);
  }
  console.log(selected === "ALL" ? "ALL" : selected.join("\n"));
}
