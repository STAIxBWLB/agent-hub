#!/usr/bin/env node
// #610: the tests a change touches, for `scripts/check.sh --changed [<base>]`. Prints `ALL` (run the full suite), or
// one test file per line (possibly none: a docs-only change runs no tests). The full suite stays CI's gate.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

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

const CODE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js)$/;
const TEST_FILE = /^test\/.*\.test\.ts$/;

/** Every code file under src/, scripts/ and test/ (the roots a module can import from), repo-relative. */
function codeFiles(root) {
  const out = [];
  const walk = dir => {
    if (!existsSync(join(root, dir))) return;
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(rel); }
      else if (CODE.test(entry.name)) out.push(rel);
    }
  };
  for (const dir of ["src", "scripts", "test"]) walk(dir);
  return out;
}

/**
 * Repo-relative paths a relative `specifier` written in `fromFile` can name: exact, then the extensions and index
 * files the runtime tries, and a `.js` spelling of a `.ts` file. Bare specifiers (packages, `node:`) name no repo
 * file and give none. The candidates are not checked for existence, so an import of a deleted file still maps.
 */
export function resolveSpecifier(fromFile, specifier, root = ".") {
  if (!specifier.startsWith(".")) return [];
  void root;
  const base = normalize(join(dirname(fromFile), specifier)).replaceAll("\\", "/");
  if (base.startsWith("..")) return [];
  const swapped = base.replace(/\.(?:js|mjs|cjs)$/, "");
  const out = [base];
  for (const ext of [".ts", ".mjs", ".js", ".tsx"]) out.push(base + ext);
  for (const ext of [".ts", ".mts"]) if (swapped !== base) out.push(swapped + ext);
  for (const index of ["index.ts", "index.mjs", "index.js"]) out.push(`${base}/${index}`);
  return out;
}

const STATIC_EDGE = [/\bfrom\s*(["'])([^"'\n]+)\1/g, /\bimport\s*(["'])([^"'\n]+)\1/g, /\b(?:import|require)\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g,
  /\b(?:import|require)\s*\(\s*`([^`$\n]+)`\s*\)/g];
const ANY_CALL = /(?<![\w$.])(?:import|require)\s*\(\s*/g;

/**
 * The text with whole-line comments and block comments removed, so a commented-out import names no edge. Conservative on
 * purpose: only a comment that starts its line is dropped (a block comment only when it opens its line, since `/*` also appears in globs and strings), because telling a trailing `//` from one inside
 * a string or regex needs a real parser, and dropping live code would lose an edge. A trailing comment stays and can only add one.
 */
function withoutComments(text) {
  return text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, match => match.replace(/[^\n]/g, " ")).replace(/^[ \t]*\/\/.*$/gm, "");
}

/**
 * Specifiers a module's text names with a literal, and its dynamic edges: each non-literal `import()`/`require()` with
 * the literal prefix its argument starts with (`null` when it starts with anything else, so it can name any file). A
 * specifier written with an escape (`\u002e`, `\/`) is not what it reads as, so it is a dynamic edge too, never a resolved one.
 */
function edges(source) {
  const text = withoutComments(source);
  const specifiers = new Set(), dynamic = [];
  for (const [index, pattern] of STATIC_EDGE.entries()) for (const match of text.matchAll(pattern)) {
    const specifier = index === 3 ? match[1] : match[2];
    if (specifier.includes("\\")) dynamic.push(null); else specifiers.add(specifier);
  }
  for (const call of text.matchAll(ANY_CALL)) {
    const rest = text.slice(call.index + call[0].length);
    if (/^(["'])[^"'\\\n]*\1\s*\)/.test(rest) || /^`[^`$\\\n]*`\s*\)/.test(rest)) continue; // a closed literal is a static edge
    const quoted = /^["'`]([^"'`$\\\n]*)(.?)/.exec(rest);
    dynamic.push(quoted && quoted[2] !== "\\" ? quoted[1] : null);
  }
  return { specifiers: [...specifiers], dynamic };
}

/** Could a dynamic edge written in `file` with literal `prefix` name the repo file `target` at runtime? Unknown means yes. */
function mayReach(file, prefix, target) {
  if (prefix === null || prefix === "" || prefix.startsWith("/")) return true;
  if (!prefix.startsWith(".")) return false; // a package or `node:` specifier names no repo file
  return target.startsWith(normalize(join(dirname(file), prefix)).replaceAll("\\", "/"));
}

/** One reverse module graph from module text: target candidate path to importing files, plus every dynamic edge. */
function moduleGraph(root) {
  const importers = new Map();
  const dynamic = [];
  for (const file of codeFiles(root)) {
    const found = edges(readFileSync(join(root, file), "utf8"));
    for (const prefix of found.dynamic) dynamic.push({ file, prefix });
    for (const specifier of found.specifiers) for (const target of resolveSpecifier(file, specifier, root)) {
      const list = importers.get(target) ?? [];
      if (!list.includes(file)) list.push(file);
      importers.set(target, list);
    }
  }
  return { importers, dynamic };
}

/** The tests that reach `entry` through static imports (`reason` null), or why none does. */
export function closure(entry, importers, root = ".") {
  void root;
  const seen = new Set([entry]);
  const tests = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.shift();
    for (const importer of importers.get(file) ?? []) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      if (TEST_FILE.test(importer)) tests.add(importer);
      else queue.push(importer);
    }
  }
  return tests.size ? { tests: [...tests].sort(), reason: null } : { tests: [], reason: "no test reaches it" };
}

/**
 * `ALL`, or the test files to run: changed tests plus every test that names a changed file directly (an import or a
 * path it reads). Docs need no test. A changed module no test names is followed through static imports (including
 * re-exports) to the tests that import it indirectly; a non-literal import()/require() anywhere that could name it (computed at runtime, so unresolvable), a file with no
 * importing test, or a non-code file stays unknown, so everything runs. `reasons`, when given, receives one line per changed file.
 */
// ponytail: static literal imports only; a test that reaches a module through a path it reads, or any non-literal
// dynamic import whose literal prefix could name it, is unbounded and runs ALL (#2400). Ceiling: no type checker, so no tsconfig paths. Upgrade path: resolve those.
export function selectTests(changed, root = ".", reasons = []) {
  const why = (file, text) => reasons.push(`${file}: ${text}`);
  const full = changed.find(file => FULL.some(pattern => pattern.test(file)));
  if (full) { why(full, "full-suite trigger"); return "ALL"; }
  const tests = allTests(root).map(test => ({ test, text: readFileSync(join(root, test), "utf8") }));
  const picked = new Set(changed.filter(file => TEST_FILE.test(file) && existsSync(join(root, file))));
  if (changed.some(file => STRUCTURE_PATH.test(file)) && existsSync(join(root, STRUCTURE_TEST))) picked.add(STRUCTURE_TEST);
  let graph;
  for (const file of changed) {
    if (DOCS.test(file)) { why(file, "docs"); continue; }
    if (TEST_FILE.test(file)) { why(file, "test"); continue; }
    const users = tests.filter(({ text }) => text.includes(`/${file}"`) || text.includes(`/${file}'`) || text.includes(`/${file}\``));
    if (users.length) {
      for (const { test } of users) picked.add(test);
      why(file, `direct: ${users.length} test(s)`);
      continue;
    }
    if (!CODE.test(file)) { why(file, "unmapped: not a code file"); return "ALL"; }
    graph ??= moduleGraph(root);
    const open = graph.dynamic.find(edge => mayReach(edge.file, edge.prefix, file));
    if (open) { why(file, `unmapped: dynamic import in ${open.file} may reach it`); return "ALL"; }
    const reached = closure(file, graph.importers, root);
    if (reached.reason) { why(file, `unmapped: ${reached.reason}`); return "ALL"; }
    for (const test of reached.tests) picked.add(test);
    why(file, `closure: ${reached.tests.length} test(s)`);
  }
  return [...picked].sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const explain = args.includes("--explain") || process.env.AHUB_CHANGED_EXPLAIN === "1";
  const reasons = [];
  const selected = selectTests(changedFiles(args.find(arg => arg !== "--explain")), ".", reasons);
  if (explain) for (const line of reasons) console.error(line);
  console.log(selected === "ALL" ? "ALL" : selected.join("\n"));
}
