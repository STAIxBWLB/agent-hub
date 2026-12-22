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
 * The text with every comment blanked (newlines kept), so a commented-out import names no edge. A small lexer walks strings,
 * template literals (with nested `${}`), regex literals and comments. A regex literal is told from a division by the previous
 * significant character, which can be wrong; so anything the walk cannot close (an unterminated string, regex, template or
 * comment) returns the text unchanged. Keeping a comment can only add an edge, dropping live code could lose one.
 */
export function withoutComments(text) {
  const out = [];
  let i = 0, prev = "";
  const REGEX_AFTER = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
  const blank = (from, to) => out.push(text.slice(from, to).replace(/[^\n]/g, " "));
  const quoted = quote => {
    const start = i; i += 1;
    while (i < text.length && text[i] !== quote && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
    if (text[i] !== quote) return false;
    i += 1; out.push(text.slice(start, i)); return true;
  };
  // A template literal: text is copied, and inside `${...}` the code is lexed again, so a comment there is blanked too.
  const template = () => {
    out.push("`"); i += 1;
    while (i < text.length && text[i] !== "`") {
      if (text[i] === "\\") { out.push(text.slice(i, i + 2)); i += 2; }
      else if (text[i] === "$" && text[i + 1] === "{") {
        out.push("${"); i += 2; const braces = [true];
        while (i < text.length && braces.length) {
          const c = text[i];
          if (c === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); const to = end < 0 ? text.length : end; blank(i, to); i = to; continue; }
          if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end < 0) return false; blank(i, end + 2); i = end + 2; continue; }
          if (c === "'" || c === '"') { if (!quoted(c)) return false; continue; }
          if (c === "`") { if (!template()) return false; continue; }
          if (c === "{") braces.push(true); else if (c === "}") braces.pop();
          out.push(c); i += 1;
        }
        if (braces.length) return false;
      } else { out.push(text[i]); i += 1; }
    }
    if (text[i] !== "`") return false;
    out.push("`"); i += 1; return true;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { const end = text.indexOf("\n", i); const to = end < 0 ? text.length : end; blank(i, to); i = to; continue; }
    if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); if (end < 0) return text; blank(i, end + 2); i = end + 2; continue; }
    if (c === "'" || c === '"') { if (!quoted(c)) return text; prev = c; continue; }
    if (c === "`") { if (!template()) return text; prev = c; continue; }
    if (c === "/" && REGEX_AFTER.has(prev)) {
      const start = i; i += 1; let inClass = false;
      while (i < text.length && text[i] !== "\n" && (inClass || text[i] !== "/")) { if (text[i] === "\\") i += 1; else if (text[i] === "[") inClass = true; else if (text[i] === "]") inClass = false; i += 1; }
      if (text[i] !== "/") return text;
      i += 1; out.push(text.slice(start, i)); prev = "/"; continue;
    }
    out.push(c); if (!/\s/.test(c)) prev = c; i += 1;
  }
  return out.join("");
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
  // A relative or absolute prefix can still climb out of its directory through the computed part (`"./x/" + "../../src/a.ts"`),
  // so only a bare package or a `node:`/`bun:` style prefix is bounded: it names no repo file.
  // A `file:` URL names a repository file too, so it is as unbounded as a path.
  void file; void target;
  return prefix === null || prefix === "" || prefix.startsWith("/") || prefix.startsWith(".") || /^file:/i.test(prefix);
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
// ponytail (#2433): direct matches and file reads keep their narrowed selection (a test that names the file, or reads it by a path,
// is picked without asking whether a computed import() elsewhere could also reach it); PR CI runs the full suite. Ceiling: applying the
// dynamic fallback there would select ALL for almost every change (140 modules hold a computed import()). Upgrade path: #2433.
// ponytail: static literal imports only; a test that reaches a module through a path it reads, or any non-literal
// dynamic import whose literal prefix could name it, is unbounded and runs ALL (#2400). Ceiling: no type checker, so no tsconfig paths. Upgrade path: resolve those.
export function selectTests(changed, root = ".", reasons = []) {
  const why = (file, text) => reasons.push(`${file}: ${text}`);
  // Every changed file gets its own reason, so `--explain` names each fallback and not only the first one.
  const triggers = changed.filter(file => FULL.some(pattern => pattern.test(file)));
  for (const file of triggers) why(file, "full-suite trigger");
  if (triggers.length) { for (const file of changed) if (!triggers.includes(file)) why(file, "not read: a full-suite trigger already selects ALL"); return "ALL"; }
  const tests = allTests(root).map(test => ({ test, text: readFileSync(join(root, test), "utf8") }));
  const picked = new Set(changed.filter(file => TEST_FILE.test(file) && existsSync(join(root, file))));
  if (changed.some(file => STRUCTURE_PATH.test(file)) && existsSync(join(root, STRUCTURE_TEST))) picked.add(STRUCTURE_TEST);
  let graph, all = false;
  for (const file of changed) {
    if (DOCS.test(file)) { why(file, "docs"); continue; }
    if (TEST_FILE.test(file)) { why(file, "test"); continue; }
    const users = tests.filter(({ text }) => text.includes(`/${file}"`) || text.includes(`/${file}'`) || text.includes(`/${file}\``));
    if (users.length) {
      for (const { test } of users) picked.add(test);
      why(file, `direct: ${users.length} test(s)`);
      continue;
    }
    if (!CODE.test(file)) { why(file, "unmapped: not a code file"); all = true; continue; }
    graph ??= moduleGraph(root);
    const open = graph.dynamic.find(edge => mayReach(edge.file, edge.prefix, file));
    if (open) { why(file, `unmapped: dynamic import in ${open.file} may reach it`); all = true; continue; }
    const reached = closure(file, graph.importers, root);
    if (reached.reason) { why(file, `unmapped: ${reached.reason}`); all = true; continue; }
    for (const test of reached.tests) picked.add(test);
    why(file, `closure: ${reached.tests.length} test(s)`);
  }
  return all ? "ALL" : [...picked].sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const explain = args.includes("--explain") || process.env.AHUB_CHANGED_EXPLAIN === "1";
  const reasons = [];
  const selected = selectTests(changedFiles(args.find(arg => arg !== "--explain")), ".", reasons);
  if (explain) for (const line of reasons) console.error(line);
  console.log(selected === "ALL" ? "ALL" : selected.join("\n"));
}
