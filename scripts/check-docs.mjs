import { existsSync, readFileSync, readdirSync, statSync, lstatSync, readlinkSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Stamps record a human source review, not an automatic proof of the prose.
const args = process.argv.slice(2);
const requireFresh = args.includes("--require-fresh");
const jsonOutput = args.includes("--json");
const committed = args.includes("--committed");
const root = resolve(args.find((arg) => !["--require-fresh", "--json", "--committed"].includes(arg)) ?? fileURLToPath(new URL("..", import.meta.url)));
const errors = [];
const reports = [];
const documents = [];
let headId;
let packageVersion;
// Node-side equivalent of hub/git.ts: a readback must not execute repository-configured helpers.
const safeGitConfig = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "diff.external=", "core.pager=cat", "credential.helper=", "core.askpass="];
const GIT_BUFFER_BYTES = 256 * 1024;
const runGit = (args, input) => spawnSync("git", ["--no-pager", ...safeGitConfig.flatMap(value => ["-c", value]), ...args], { cwd: root, input, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 2000, maxBuffer: GIT_BUFFER_BYTES });
const git = (...args) => runGit(args);
const read = (path) => {
  if (!committed) return readFileSync(join(root, path), "utf8");
  const result = git("show", `${headId}:${path}`);
  if (result.status !== 0) throw new Error("committed documentation evidence unavailable");
  return result.stdout;
};
const safePath = (path) => typeof path === "string" && path.length > 0 && !path.includes("\0") && !path.startsWith("/") && !path.startsWith("-") && !path.split("/").includes("..") && !path.includes("\\") && !path.includes(":");
const objectTypes = new Map();
const invalidBatch = () => { throw new Error("committed documentation object types unavailable"); };
// A missing reply echoes the entire name plus " missing\n", longer than the NUL-terminated
// request or any type reply. Budget that worst case per Git call, across whole UTF-8 names.
function batchTypes(paths) {
  const pending = [];
  let bytes = 0;
  for (const path of paths) {
    if (objectTypes.has(path)) continue;
    const size = Buffer.byteLength(`${headId}:${path} missing\n`);
    if (size > GIT_BUFFER_BYTES) invalidBatch();
    if (bytes + size > GIT_BUFFER_BYTES) {
      readTypeBatch(pending);
      pending.length = 0;
      bytes = 0;
    }
    pending.push(path);
    bytes += size;
  }
  if (pending.length) readTypeBatch(pending);
}
// Never treat a partial or misaligned answer as evidence, even in the last batch.
function readTypeBatch(pending) {
  const queries = pending.map(path => `${headId}:${path}`);
  const input = queries.join("\0") + "\0";
  const result = runGit(["cat-file", "--batch-check=%(objecttype)", "-z"], input);
  if (result.status !== 0 || result.error) invalidBatch();
  let rest = result.stdout;
  for (const [index, query] of queries.entries()) {
    const missing = `${query} missing\n`;
    if (rest.startsWith(missing)) {
      objectTypes.set(pending[index], null);
      rest = rest.slice(missing.length);
    } else {
      const match = /^(blob|tree|commit|tag)\n/.exec(rest);
      if (!match) invalidBatch();
      objectTypes.set(pending[index], match[1]);
      rest = rest.slice(match[0].length);
    }
  }
  if (rest) invalidBatch();
}
const evidenceExists = (path) => committed ? !!objectTypes.get(path) : existsSync(join(root, path));
const documentExists = (path) => {
  if (!committed) return existsSync(join(root, path)) && statSync(join(root, path)).isFile();
  return objectTypes.get(path) === "blob";
};
const wildcard = path => /[?*\[]/.test(path);
const selections = new Map();
function matchingFiles(path) {
  if (selections.has(path)) return selections.get(path);
  const files = git("ls-files", ...(committed ? [`--with-tree=${headId}`] : []), "-z", "--", path);
  const matches = files.status === 0 && files.stdout.endsWith("\0") ? files.stdout.split("\0").filter(Boolean) : [];
  selections.set(path, matches);
  return matches;
}
const stamps = new Map();
function stampState(stamp) {
  if (typeof stamp !== "string" || !/^[0-9a-f]{40}$/.test(stamp)) return "missing";
  if (!stamps.has(stamp)) {
    const state = git("cat-file", "-e", `${stamp}^{commit}`).status !== 0 ? "missing"
      : git("merge-base", "--is-ancestor", stamp, headId).status === 0 ? "ancestor" : "nonancestor";
    stamps.set(stamp, state);
  }
  return stamps.get(stamp);
}
/** Never refresh the index through git status: it can run configured clean/process filters. */
const dirtiness = (paths) => {
  const unknown = { status: 1, stdout: "" }, dirty = { status: 0, stdout: "dirty" };
  const staged = git("diff-index", "--cached", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...paths);
  if (staged.status === 1) return dirty;
  if (staged.status !== 0) return unknown;
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z", "--", ...paths);
  if (untracked.status !== 0) return unknown;
  if (untracked.stdout) return dirty;
  const tracked = git("ls-files", "--stage", "-z", "--", ...paths);
  if (tracked.status !== 0) return unknown;
  const entries = tracked.stdout.split("\0").filter(Boolean);
  if (entries.length > 4096) return unknown;
  try {
    for (const entry of entries) {
      const match = /^([0-7]{6}) ([0-9a-f]{40}) ([0-3])\t([\s\S]+)$/.exec(entry);
      if (!match) return unknown;
      const [, mode, oid, stage, path] = match;
      if (stage !== "0") return dirty;
      // ponytail: gitlinks/large or transformed files stay unverified; never invoke a filter to establish equivalence.
      if (!["100644", "100755", "120000"].includes(mode)) return unknown;
      const file = resolve(root, path), within = relative(root, file);
      if (!within || within.startsWith("../") || within === "..") return unknown;
      for (let parent = dirname(file); parent !== root; parent = dirname(parent)) if (!lstatSync(parent).isDirectory() || lstatSync(parent).isSymbolicLink()) return unknown;
      if (!existsSync(file) && mode !== "120000") return dirty;
      const info = lstatSync(file);
      let bytes;
      if (mode === "120000") { if (!info.isSymbolicLink()) return dirty; bytes = readlinkSync(file, { encoding: "buffer" }); }
      else { if (!info.isFile() || info.isSymbolicLink()) return dirty; if (info.size > 4 * 1024 * 1024) return unknown; bytes = readFileSync(file); }
      const hash = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      if (hash !== oid || mode !== "120000" && !!(info.mode & 0o111) !== (mode === "100755")) return dirty;
    }
    return { status: 0, stdout: "" };
  } catch { return unknown; }
};

try {
  if (committed) {
    const head = git("rev-parse", "--verify", "HEAD");
    if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error("HEAD does not resolve");
    headId = head.stdout.trim();
    const dirty = dirtiness(["docs", "README.md", "package.json"]);
    if (dirty.status !== 0 || dirty.stdout) errors.push("documentation evidence files are dirty or unavailable");
  }
  const manifest = JSON.parse(read("docs/verified.json"));
  if (manifest.schemaVersion !== 1 || !manifest.documents || typeof manifest.documents !== "object" || Array.isArray(manifest.documents)) throw new Error("invalid docs/verified.json schema");
  let noteNames;
  if (committed) {
    const notes = git("ls-tree", "-z", "--name-only", `${headId}:docs/agent-notes`);
    if (notes.status !== 0) throw new Error("committed agent notes unavailable");
    noteNames = notes.stdout.split("\0").filter(Boolean);
  } else noteNames = readdirSync(join(root, "docs/agent-notes"));
  // #1268: every user-facing page directly under docs/ and docs/addons/ needs a stamp too; an absent directory lists nothing.
  // The smoke ledger and the retired GSD analysis are dated records with their own evidence, like specs and the changelog.
  const records = new Set(["docs/smoke.md", "docs/gsd-collaboration-analysis.md", "docs/roadmap.md"]);
  const pages = (dir) => {
    if (!committed) return existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : [];
    const listed = git("ls-tree", "-z", "--name-only", `${headId}:${dir}`);
    if (listed.status === 0) return listed.stdout.split("\0").filter(Boolean);
    if (git("cat-file", "-e", `${headId}:${dir}`).status === 0) throw new Error(`committed ${dir} unavailable`);
    return [];
  };
  const userDocs = ["docs", "docs/addons"].flatMap((dir) => pages(dir).filter((name) => name.endsWith(".md")).map((name) => `${dir}/${name}`)).filter((path) => !records.has(path));
  const required = [...new Set(["README.md", "docs/security.md", "docs/operations.md", "docs/quickstart.md", ...userDocs, ...noteNames.filter((name) => name.endsWith(".md")).map((name) => `docs/agent-notes/${name}`)])];
  for (const path of required.sort()) if (!Object.hasOwn(manifest.documents, path)) errors.push(`missing manifest entry: ${path}`);
  const pkg = JSON.parse(read("package.json"));
  if (typeof pkg.version === "string" && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:[+][0-9A-Za-z.-]+)?$/.test(pkg.version)) packageVersion = pkg.version;
  const version = read("README.md").match(/^Status: ([^,\s]+),/m)?.[1];
  if (version !== pkg.version) errors.push(`README status version ${version ?? "missing"} differs from package.json ${pkg.version}`);
  const head = git("rev-parse", "--verify", "HEAD");
  if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error("HEAD does not resolve");
  if (committed && headId !== head.stdout.trim()) throw new Error("HEAD changed during documentation readback");
  headId = head.stdout.trim();
  if (committed) {
    const paths = new Set();
    for (const [doc, entry] of Object.entries(manifest.documents)) {
      if (!safePath(doc)) continue;
      paths.add(doc);
      if (!Array.isArray(entry?.paths)) continue;
      for (const path of entry.paths) {
        if (!safePath(path)) continue;
        if (wildcard(path)) {
          for (const file of matchingFiles(path)) paths.add(file);
        } else paths.add(path);
      }
    }
    batchTypes(paths);
  }
  for (const [doc, entry] of Object.entries(manifest.documents).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const record = { ...(safePath(doc) ? { path: doc } : {}), state: "unknown" }; documents.push(record);
    if (!safePath(doc) || !documentExists(doc)) { errors.push(`missing or invalid document: ${doc}`); continue; }
    const stamp = entry?.verifiedAgainst;
    const state = stampState(stamp);
    if (state === "missing") { errors.push(`${doc}: verified commit does not resolve: ${String(stamp)}`); continue; }
    record.verifiedAgainst = stamp;
    if (state === "nonancestor") { record.state = "nonancestor"; errors.push(`${doc}: verified commit is not an ancestor of HEAD: ${stamp}`); continue; }
    if (!Array.isArray(entry.paths) || entry.paths.length === 0 || entry.paths.some((path) => !safePath(path))) { errors.push(`${doc}: invalid covered paths`); continue; }
    let valid = true;
    for (const path of entry.paths) {
      // Git pathspecs let a scope cover a directory or an explicit wildcard (upgrade*.ts).
      if (!wildcard(path) && evidenceExists(path)) continue;
      // Preserve Git pathspec matching; every selected entry must exist in the captured committed tree.
      const matches = matchingFiles(path);
      if (committed && !wildcard(path)) batchTypes(matches); // a literal may also name a Git pathspec
      if (matches.length === 0 || matches.some((file) => !evidenceExists(file))) { errors.push(`${doc}: covered path no longer exists: ${path}`); valid = false; }
    }
    if (!valid) continue;
    const count = git("rev-list", "--count", `${stamp}..HEAD`, "--", ...entry.paths);
    const dirty = dirtiness(entry.paths);
    if (count.status !== 0 || dirty.status !== 0) { errors.push(`${doc}: cannot compute source drift`); continue; }
    const commits = Number(count.stdout.trim());
    if (!Number.isSafeInteger(commits) || commits < 0) { errors.push(`${doc}: invalid source commit count`); continue; }
    record.commits = commits; record.dirty = !!dirty.stdout; record.state = commits || dirty.stdout ? "stale" : "fresh";
    if (commits || dirty.stdout) reports.push(`${doc}: stale (${commits} source commit${commits === 1 ? "" : "s"}${dirty.stdout ? "; uncommitted source changes" : ""})`);
  }
} catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
// The gate opts into the roadmap validator; standalone release evidence stays self-contained.
if (process.env.AHUB_CHECK_ROADMAP === "1") {
  const validator = join(dirname(fileURLToPath(import.meta.url)), "check-roadmap.mjs");
  const result = spawnSync(process.execPath, [validator, root, ...(committed ? ["--committed"] : [])], { encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024, env: process.env });
  if (result.status !== 0) errors.push("roadmap validation failed");
  if (!jsonOutput && result.stdout) process.stdout.write(result.stdout);
  if (!jsonOutput && result.stderr) process.stderr.write(result.stderr);
}
if (!jsonOutput) for (const report of reports) console.log(`docs: ${report}`);
if (requireFresh && reports.length) errors.push("release requires fresh documentation stamps");
if (requireFresh && errors.length) errors.push("release refused: merge the release PR with a merge commit and verify all documentation stamps before tagging");
if (jsonOutput) console.log(JSON.stringify({ schemaVersion: 1, ...(headId ? { head: headId } : {}), ...(packageVersion ? { version: packageVersion } : {}), documents, errors: errors.length, fresh: !errors.length && !reports.length, ...(committed && errors.length ? { messages: errors.slice(0, 3).map(message => message.slice(0, 300)) } : {}) }));
else for (const error of errors) console.error(`docs: ERROR ${error}`);
if (errors.length) process.exitCode = 1;
else if (!jsonOutput) console.log(`docs: OK (${reports.length} stale document${reports.length === 1 ? "" : "s"})`);
