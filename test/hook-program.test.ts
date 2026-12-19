import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { compileHookProgram, hookOutcome, hookProgramPath, isSourceCheckout, runCompiledHook } from "../src/cli/hook-program.ts";
import { realPath } from "../src/hub/project.ts";

// #2336: the compiled check-path hook answers exactly as the source path does, and main.js falls back when it has no program.
const REPO = join(import.meta.dir, "..");
const base = realPath(mkdtempSync(join(tmpdir(), "ahub-hook-program-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const aot = Bun.spawnSync([process.execPath, "build", "--help"], { stdout: "pipe", stderr: "pipe" }).stdout.toString().includes("--no-compile-runtime");
const quiet = (env: NodeJS.ProcessEnv) => {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(clean)) if (/^(?:AGENTHUB_|CLAUDECODE$|CLAUDE_CODE_|CODEX_)/.test(key)) delete clean[key];
  return clean;
};

test("the program's place names the package version, platform and Bun build, and a checkout never uses one", () => {
  const root = join(base, "key");
  mkdirSync(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  const path = hookProgramPath(root, { AGENTHUB_HOME: join(base, "home-key") })!;
  expect(path.startsWith(join(base, "home-key", "cache", "check-path-hook"))).toBe(true);
  expect(path).toContain(`1.2.3-${process.platform}-${process.arch}-bun${Bun.version}-${Bun.revision}-`);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "../1" }));
  expect(hookProgramPath(root, {})).toBeUndefined();
  expect(isSourceCheckout(root)).toBe(false);
  mkdirSync(join(root, ".git"));
  expect(isSourceCheckout(root)).toBe(true);
});

// A runner that copies the tree without .git has no checkout to refuse.
test.skipIf(!existsSync(join(REPO, ".git")))("--compile refuses in a source checkout and writes nothing", () => {
  const refused = Bun.spawnSync([process.execPath, join(REPO, "src/cli/main.js"), "check-path", "--compile"], { env: { ...quiet(process.env), AGENTHUB_HOME: join(base, "home-key") }, stdout: "pipe", stderr: "pipe" });
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain("source checkout");
  expect(existsSync(join(base, "home-key", "cache"))).toBe(false);
});

test("the hook runs only a program no one else can swap, and a crash fails the hook without blocking the edit", () => {
  // A signal (null) and 2, which would block the edit in Claude Code, fail the hook with 1 as every other crash does,
  // and a failed run's stdout never reaches Claude Code, which would apply hook JSON even from a failed hook.
  const json = new TextEncoder().encode(JSON.stringify({ systemMessage: "agent-hub: src/a.ts belongs to other open work:" }));
  expect([0, null, 2, 1, 137].map((code) => hookOutcome(code, json))).toEqual([{ status: 0, stdout: json }, ...[null, 2, 1, 137].map(() => ({ status: 1, stdout: new Uint8Array() }))]);
  const root = join(base, "trust");
  mkdirSync(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  const env = { AGENTHUB_HOME: join(base, "home-trust") };
  const program = hookProgramPath(root, env)!;
  const key = dirname(program);
  // Before Bun 1.5.0, --compile names the remedy before anything else; the hook's own checks need no compiler.
  const refusal = (reason: string) => aot ? reason : "install Bun 1.5.0 or later";
  // A relative hub home has no program: main.js and main.ts would resolve it from different folders.
  expect(hookProgramPath(root, { AGENTHUB_HOME: "hub-home" })).toBeUndefined();
  expect(() => compileHookProgram(root, { AGENTHUB_HOME: "hub-home" })).toThrow(refusal("absolute path"));
  // A linked program in a private folder never runs, nor does compile accept it, wherever it points.
  const elsewhere = join(base, "shared");
  mkdirSync(elsewhere, { mode: 0o777 });
  chmodSync(elsewhere, 0o777);
  writeFileSync(join(elsewhere, "program"), "", { mode: 0o700 });
  mkdirSync(key, { recursive: true, mode: 0o700 });
  symlinkSync(join(elsewhere, "program"), program);
  expect(runCompiledHook(root, env)).toBeUndefined();
  expect(() => compileHookProgram(root, env)).toThrow(refusal("would never run"));
  rmSync(program);
  // A group-writable key folder: compile refuses before it writes or runs anything there, and the hook ignores a program in it.
  chmodSync(key, 0o770);
  expect(() => compileHookProgram(root, env)).toThrow(refusal("would never run"));
  expect(readdirSync(key)).toEqual([]);
  writeFileSync(program, "", { mode: 0o700 });
  expect(runCompiledHook(root, env)).toBeUndefined();
});

test.skipIf(!aot)("an installed package compiles the hook once, answers as the source path does and records the same audit row", () => {
  // An installed copy: the package's files without .git, and the checkout's dependencies.
  const pkg = join(base, "pkg");
  mkdirSync(pkg);
  for (const entry of ["src", "plugins", "templates", "package.json"]) cpSync(join(REPO, entry), join(pkg, entry), { recursive: true });
  symlinkSync(join(REPO, "node_modules"), join(pkg, "node_modules"));
  const home = join(base, "home");
  // Bun 1.5 rejects the test runner's external --preload in a compiled program, including the version smoke check.
  const env = { ...quiet(process.env), BUN_OPTIONS: "", HOME: home, AGENTHUB_HOME: join(home, ".agenthub") };
  mkdirSync(home);

  const compile = () => Bun.spawnSync([process.execPath, join(pkg, "src/cli/main.js"), "check-path", "--compile"], { env, stdout: "pipe", stderr: "pipe" });
  const built = compile();
  expect(built.stderr.toString()).toBe("");
  expect(built.exitCode).toBe(0);
  expect(built.stdout.toString()).toStartWith("compiled the check-path hook in ");
  const program = hookProgramPath(realPath(pkg), env)!;
  expect(existsSync(program)).toBe(true);
  expect(readdirSync(dirname(program))).toEqual(["program"]); // nothing left of the build
  expect(compile().stdout.toString()).toStartWith("the check-path hook is already compiled: ");

  const root = join(base, "proj");
  const stateDir = join(root, ".agenthub", "state");
  mkdirSync(stateDir, { recursive: true });
  Bun.spawnSync(["git", "-C", root, "init", "-q"]);
  const board = new Board(join(stateDir, "hub.db"));
  const t = board.propose("kimi", { title: "bus", class: "implement", refs: { paths: ["src/hub/bus.ts"] } });
  board.update(t.id, "hub", "assigned", { owner: "kimi" });
  board.close();
  mkdirSync(join(root, "src/hub"), { recursive: true });
  writeFileSync(join(root, "src/hub/bus.ts"), "");
  symlinkSync("src/hub/bus.ts", join(root, "alias.ts"));

  const audit = () => {
    const dir = join(stateDir, "cli-audit");
    const rows = existsSync(dir) ? readdirSync(dir).map(name => JSON.parse(readFileSync(join(dir, name), "utf8"))) : [];
    rmSync(dir, { recursive: true, force: true });
    return rows.map(({ peer, command, outcome }) => ({ peer, command, outcome }));
  };
  const hook = (main: string, input: string, caller: NodeJS.ProcessEnv = {}) => {
    const r = Bun.spawnSync([process.execPath, main, "check-path", "--hook"], { cwd: root, env: { ...env, AGENTHUB_STATE_DIR: stateDir, ...caller }, stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), audit: audit() };
  };
  const inputs = [
    JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(root, "src/hub/bus.ts") }, cwd: root }),
    JSON.stringify({ tool_name: "Write", tool_input: { file_path: join(root, "README.md") } }),
    JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(root, "alias.ts") } }),
    "not json",
  ];
  for (const caller of [{}, { CLAUDECODE: "1" }]) for (const input of inputs) {
    const source = hook(join(REPO, "src/cli/main.js"), input, caller);
    expect(hook(join(pkg, "src/cli/main.js"), input, caller)).toEqual(source);
  }
  expect(JSON.parse(hook(join(pkg, "src/cli/main.js"), inputs[0]!).out).systemMessage).toBe("agent-hub: src/hub/bus.ts belongs to other open work:");
  expect(hook(join(pkg, "src/cli/main.js"), inputs[0]!, { CLAUDECODE: "1" }).audit).toEqual([{ peer: "claude", command: "check-path", outcome: "run" }]);

  // main.js runs the program, not the source: a broken program fails the hook, and without one the source path answers.
  writeFileSync(program, "not a program");
  expect(hook(join(pkg, "src/cli/main.js"), inputs[1]!).code).toBe(1);
  rmSync(program);
  expect(hook(join(pkg, "src/cli/main.js"), inputs[0]!)).toEqual(hook(join(REPO, "src/cli/main.js"), inputs[0]!));
}, 20_000);
