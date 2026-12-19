// #2336: the compiled `check-path --hook`. Claude Code runs the hook before every file edit, and from source it spends
// most of its time loading modules. `ahub check-path --compile` builds the whole CLI ahead of time (`bun build --compile
// --aot --no-compile-runtime`) into the hub home; `src/cli/main.js` runs that program for `check-path --hook` alone and
// falls back to the source path when there is none. The program is the same code, so the hook's output, exit status
// and CLI audit row do not change. Imports stay at node built-ins: `main.js` loads this module on every hook call.
import { closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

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

/** Where the program for this package, Bun build and platform lives. A program only runs on the Bun build that compiled it, so the key names that build. */
export function hookProgramPath(root: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const version = packageVersion(root);
  const home = env.AGENTHUB_HOME?.trim() || join(homedir(), ".agenthub");
  // A relative hub home names different folders from `main.js` (the caller's folder) and `main.ts` (the project root), so it gets no program.
  if (!version || !isAbsolute(home)) return undefined;
  const key = `${version}-${process.platform}-${process.arch}-bun${Bun.version}-${Bun.revision}-${Bun.hash(root).toString(16)}`;
  return join(home, "cache", "check-path-hook", key, "program");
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

function claimCompile(path: string, currentFolder: () => boolean): number {
  // The claim is the empty exclusive file itself. No observer unlinks a claim, even after timeout.
  const deadline = performance.now() + 90_000;
  for (;;) {
    if (!currentFolder()) throw new Error(`the cache folder for ${path} changed; nothing was built`);
    try { return openSync(path, "wx", 0o600); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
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
  if (existsSync(program)) {
    if (!trusted(program)) throw unusable();
    return { program, built: false, seconds: 0, leftover: [] };
  }
  const dir = resolve(program, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // An existing folder keeps its mode: build nothing where another user could swap the files.
  if (!privateFolders(program)) throw unusable();
  const folder = lstatSync(dir);
  const currentFolder = () => privateFolders(program) && sameEntry(dir, folder);
  const lock = join(dir, ".compile.lock"), claim = claimCompile(lock, currentFolder);
  const temporary = join(dir, `.program-${process.pid}-${crypto.randomUUID()}`);
  const started = performance.now();
  let result: CompileResult | undefined;
  try {
    if (!currentFolder()) throw unusable();
    if (lstatSync(program, { throwIfNoEntry: false })) {
      if (!trusted(program)) throw unusable();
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
    let published = true;
    try { linkSync(temporary, program); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; published = false; } // another build published the same key first
    // After publication, a failed check does not prove which program the path now names.
    if (!currentFolder() || !trusted(program)) throw unusable();
    // ponytail: programs of older versions stay until removed by hand (about 51 MB each); upgrade path: record the package root per key and drop keys whose root is gone.
    result = { program, built: published, seconds: published ? (performance.now() - started) / 1000 : 0, leftover: [] };
    return result; // the cleanup below adds to its leftover
  } finally {
    // Both removals are tried. A failed one is reported with a published program; a failed build keeps its own error.
    try {
      for (const path of [temporary, `${temporary}.tsconfig.json`, lock]) {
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
