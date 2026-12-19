// #2336: the compiled `check-path --hook`. Claude Code runs the hook before every file edit, and from source it spends
// most of its time loading modules. `ahub check-path --compile` builds the whole CLI ahead of time (`bun build --compile
// --aot --no-compile-runtime`) into the hub home; `src/cli/main.js` runs that program for `check-path --hook` alone and
// falls back to the source path when there is none. The program is the same code, so the hook's output, exit status
// and CLI audit row do not change. Imports stay at node built-ins: `main.js` loads this module on every hook call.
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

/** The package root this module ships in. */
export const PACKAGE_ROOT = resolve(import.meta.dir, "..", "..");

/** A source checkout changes without a version bump, so a program built from it would go stale silently: it neither builds nor uses one. */
export function isSourceCheckout(root: string): boolean {
  return existsSync(join(root, ".git"));
}

function packageVersion(root: string): string | undefined {
  try {
    const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? version : undefined;
  } catch { return undefined; }
}

function hookCacheRoot(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.AGENTHUB_HOME?.trim() || join(homedir(), ".agenthub");
  // A relative home resolves differently for main.js and main.ts.
  return isAbsolute(home) ? join(home, "cache", "check-path-hook") : undefined;
}

function rootKey(root: string): string {
  return Bun.hash(root).toString(16);
}

/** Where the program for this package, Bun build and platform lives. */
export function hookProgramPath(root: string, env: NodeJS.ProcessEnv = process.env, manifestRoot = root): string | undefined {
  const version = packageVersion(manifestRoot), cache = hookCacheRoot(env);
  if (!version || !cache) return undefined;
  const key = `${version}-${process.platform}-${process.arch}-bun${Bun.version}-${Bun.revision}-${rootKey(root)}`;
  return join(cache, key, "program");
}

/** Recovery can read the version from a preserved manifest after the global package has changed. */
export function hasCompiledHook(root: string, env: NodeJS.ProcessEnv, manifestRoot = root): boolean {
  const program = hookProgramPath(root, env, manifestRoot);
  return !isSourceCheckout(manifestRoot) && !!program && trusted(program);
}

// used-by: src/cli/main.js
/** Runs the compiled hook when this install has one and answers its exit status; undefined sends the call down the source path. */
export function runCompiledHook(root: string = PACKAGE_ROOT, env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (isSourceCheckout(root)) return undefined;
  const program = hookProgramPath(root, env);
  if (!program || !trusted(program)) return undefined;
  const run = Bun.spawnSync([process.execPath, "--aot-program-file", program, "check-path", "--hook"], { stdin: "inherit", stdout: "pipe", stderr: "inherit", env });
  const outcome = hookOutcome(run.exitCode, run.stdout);
  for (let at = 0; at < outcome.stdout.length;) at += writeSync(1, outcome.stdout, at);
  return outcome.status;
}

/**
 * The hook's status and stdout from the program's. The source hook always exits 0, so anything else is a crash. The
 * program read the hook's input, so the source path cannot run it again: the hook fails with 1, which Claude Code
 * reports without blocking the edit; a signal (null) and 2, which would block it, both become 1. A failed run passes
 * on no stdout, since Claude Code applies hook JSON even from a failed hook.
 */
export function hookOutcome(exitCode: number | null, stdout: Uint8Array): { status: number; stdout: Uint8Array } {
  return exitCode === 0 ? { status: 0, stdout } : { status: 1, stdout: new Uint8Array() };
}

/** The program and the folders the hook made for it: each a real entry, not a link, this user's, and not group- or world-writable. */
function cacheChain(program: string): string[] {
  const key = resolve(program, "..");
  return [program, key, resolve(key, ".."), resolve(key, "..", "..")];
}

function privateEntry(path: string, kind: "file" | "directory"): boolean {
  const uid = process.getuid?.();
  try {
    // lstat: a link is neither a file nor a folder here, so a linked program or folder never runs.
    const stat = lstatSync(path);
    return (kind === "file" ? stat.isFile() : stat.isDirectory()) && (uid === undefined || stat.uid === uid) && (stat.mode & 0o022) === 0;
  } catch { return false; }
}

/** Runs only a program no one else can replace: it and each folder up to the hub home's cache pass privateEntry. */
function trusted(program: string): boolean {
  return cacheChain(program).every((path, index) => privateEntry(path, index === 0 ? "file" : "directory"));
}

function privateFolders(program: string): boolean {
  return cacheChain(program).slice(1).every((path) => privateEntry(path, "directory"));
}

function sameEntry(path: string, original: Stats): boolean {
  const current = lstatSync(path, { throwIfNoEntry: false });
  return current?.dev === original.dev && current.ino === original.ino;
}

const PACKAGE_ROOT_RECORD = "package-root";
const COMPILE_LOCK = ".compile.lock";

function tryClaimCompile(path: string): number | undefined {
  try { return openSync(path, "wx", 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

function missingRoot(root: string): boolean {
  try { lstatSync(root); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Inspect and delete only this user's complete, unclaimed cache entries with a confirmed missing package. */
export function pruneHookPrograms(env: NodeJS.ProcessEnv = process.env): void {
  const cache = hookCacheRoot(env);
  if (!process.getuid || !cache || !privateEntry(cache, "directory") || !privateEntry(resolve(cache, ".."), "directory")) return;
  let keys: string[];
  try { keys = readdirSync(cache); } catch { return; }
  for (const key of keys) {
    try { pruneHookKey(join(cache, key)); }
    catch { /* A changed or inaccessible entry can be reconsidered at the next compile. */ }
  }
}

function pruneHookKey(dir: string): void {
  const program = join(dir, "program"), record = join(dir, PACKAGE_ROOT_RECORD);
  if (!trusted(program) || !privateEntry(record, "file")) return;
  const folder = lstatSync(dir), metadata = lstatSync(record), compiled = lstatSync(program);
  if (metadata.nlink !== 1 || compiled.nlink !== 1) return;
  const root = readFileSync(record, "utf8");
  if (!isAbsolute(root) || !basename(dir).endsWith(`-${rootKey(root)}`) || !missingRoot(root)) return;
  const currentFolder = () => privateFolders(program) && sameEntry(dir, folder);
  if (!currentFolder()) return;
  const lock = join(dir, COMPILE_LOCK), claim = tryClaimCompile(lock);
  if (claim === undefined) return;
  try {
    if (!currentFolder() || !sameEntry(lock, fstatSync(claim)) || !trusted(program) || !privateEntry(record, "file") ||
        !sameEntry(record, metadata) || !sameEntry(program, compiled) || !missingRoot(root)) return;
    if (readdirSync(dir).some(name => name !== COMPILE_LOCK && name !== PACKAGE_ROOT_RECORD && name !== "program")) return;
    unlinkSync(program);
    unlinkSync(record);
  } finally {
    try { if (currentFolder() && sameEntry(lock, fstatSync(claim))) unlinkSync(lock); }
    finally { closeSync(claim); }
  }
  // Another build can take the claim after release. rmdir refuses any new entry.
  if (currentFolder()) rmdirSync(dir);
}

function recordPackageRoot(record: string, temporary: string, root: string): void {
  if (!isAbsolute(root)) return;
  if (!lstatSync(record, { throwIfNoEntry: false })) {
    writeFileSync(temporary, root, { mode: 0o600, flag: "wx" });
    linkSync(temporary, record);
  }
  if (!privateEntry(record, "file") || readFileSync(record, "utf8") !== root)
    throw new Error(`the cache record ${record} does not identify this package; remove it and retry`);
}

function claimCompile(path: string, currentFolder: () => boolean): number {
  // The claim is the empty exclusive file itself. No observer unlinks a claim, even after timeout.
  const deadline = performance.now() + 90_000;
  for (;;) {
    if (!currentFolder()) throw new Error(`the cache folder for ${path} changed; nothing was built`);
    const claim = tryClaimCompile(path);
    if (claim !== undefined) return claim;
    if (performance.now() >= deadline)
      throw new Error(`the compile claim ${path} is still held; once no check-path compile is running, remove the file and try again`);
    Bun.sleepSync(50);
  }
}

/** The repository's compiler settings (tsconfig.json) with the type check off: `bun x tsc --noEmit` checks this code in CI. */
const BUILD_TSCONFIG = JSON.stringify({ compilerOptions: { target: "ESNext", module: "Preserve", moduleResolution: "bundler", strict: true, noCheck: true, skipLibCheck: true, allowImportingTsExtensions: true, verbatimModuleSyntax: true, resolveJsonModule: true, noEmit: true } });

/** leftover: build files the cleanup could not remove; the program itself is published. */
/** The first Bun with `build --compile --aot --no-compile-runtime` and `--aot-program-file`. */
const AOT_BUN = "1.5.0";

export type CompileResult = { program: string; built: boolean; seconds: number; leftover: string[] };

// used-by: src/cli/commands/check-path.ts
/** Builds the program and publishes it whole (temp file, smoke run, then link(2)); an existing program is kept. */
export function compileHookProgram(root: string = PACKAGE_ROOT, env: NodeJS.ProcessEnv = process.env): CompileResult {
  if (Bun.semver.order(Bun.version, AOT_BUN) < 0) throw new Error(`Bun ${Bun.version} cannot compile ahead of time; install Bun ${AOT_BUN} or later and rerun ahub check-path --compile`);
  const home = env.AGENTHUB_HOME?.trim();
  if (home && !isAbsolute(home)) throw new Error(`AGENTHUB_HOME must be an absolute path, not ${home}`);
  const program = hookProgramPath(root, env);
  if (!program) throw new Error(`no package version in ${join(root, "package.json")}`);
  const unusable = () => new Error(`${program} would never run: it, or a folder above it up to cache, is a link, another user's, or group- or world-writable; remove it`);
  pruneHookPrograms(env);
  const dir = resolve(program, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // An existing folder keeps its mode: build nothing where another user could swap the files.
  if (!privateFolders(program)) throw unusable();
  const folder = lstatSync(dir);
  const currentFolder = () => privateFolders(program) && sameEntry(dir, folder);
  const lock = join(dir, COMPILE_LOCK), claim = claimCompile(lock, currentFolder);
  const temporary = join(dir, `.program-${process.pid}-${crypto.randomUUID()}`);
  const record = join(dir, PACKAGE_ROOT_RECORD), temporaryRecord = `${temporary}.root`;
  const started = performance.now();
  let result: CompileResult | undefined;
  try {
    if (!currentFolder()) throw unusable();
    if (lstatSync(program, { throwIfNoEntry: false })) {
      if (!trusted(program)) throw unusable();
      recordPackageRoot(record, temporaryRecord, root);
      result = { program, built: false, seconds: 0, leftover: [] };
      return result;
    }
    // `--aot` type-checks what it compiles, and an install has neither the dev types nor tsconfig.json, so the build gets its own settings with the check off.
    writeFileSync(`${temporary}.tsconfig.json`, BUILD_TSCONFIG, { mode: 0o600, flag: "wx" });
    const build = Bun.spawnSync([process.execPath, "build", "--compile", "--aot", "--no-compile-runtime", `--tsconfig-override=${temporary}.tsconfig.json`, join(root, "src", "cli", "main.js"), "--outfile", temporary],
      { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(`bun build --aot failed (exit ${build.exitCode}): ${lastLines(build.stderr.toString())}`);
    if (!privateEntry(temporary, "file")) throw new Error(`the compiler wrote ${temporary} group- or world-writable; nothing was published`);
    smoke(temporary, root, env);
    if (!currentFolder()) throw unusable();
    recordPackageRoot(record, temporaryRecord, root);
    let published = true;
    try { linkSync(temporary, program); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; published = false; } // another build published the same key first
    // After publication, a failed check does not prove which program the path now names.
    if (!currentFolder() || !trusted(program)) throw unusable();
    result = { program, built: published, seconds: published ? (performance.now() - started) / 1000 : 0, leftover: [] };
    return result; // the cleanup below adds to its leftover
  } finally {
    // Both removals are tried. A failed one is reported with a published program; a failed build keeps its own error.
    try {
      for (const path of [temporary, `${temporary}.tsconfig.json`, temporaryRecord, lock]) {
        if (!currentFolder()) break;
        if (path === lock && !sameEntry(lock, fstatSync(claim))) break;
        try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") result?.leftover.push(path); }
      }
    } finally {
      closeSync(claim);
    }
  }
}

/** The new program must answer as this package does before anything runs it: its version, and a silent exit 0 for input that is not a hook payload. */
function smoke(program: string, root: string, env: NodeJS.ProcessEnv): void {
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (/^(?:AGENTHUB_(?:PEER_ID|PROJECT_DIR|INSTRUCTED|RECOVERY|STATE_DIR)|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|CODEX_THREAD_ID$)/.test(key)) delete clean[key];
  const version = Bun.spawnSync([process.execPath, "--aot-program-file", program, "--version"], { env: clean, stdout: "pipe", stderr: "pipe" });
  if (version.exitCode !== 0 || version.stdout.toString().trim() !== packageVersion(root)) throw new Error(`compiled program failed its version check: ${lastLines(version.stdout.toString() + version.stderr.toString())}`);
  // An empty folder outside any project, so the check touches no hub and writes nothing into the package.
  const cwd = mkdtempSync(join(tmpdir(), "ahub-hook-smoke-"));
  let code: number | null, out: string;
  try {
    const hook = Bun.spawnSync([process.execPath, "--aot-program-file", program, "check-path", "--hook"], { cwd, env: clean, stdin: new TextEncoder().encode("not json"), stdout: "pipe", stderr: "pipe" });
    code = hook.exitCode; out = hook.stdout.toString() + hook.stderr.toString();
  } finally { rmSync(cwd, { recursive: true, force: true }); }
  if (code !== 0 || out !== "") throw new Error(`compiled program failed its hook check: ${lastLines(out)}`);
}

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-3).join(" | ").slice(0, 600);
}
