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

test("check-path refuses conflicting hook and compile flags without a hook veto (#2355)", () => {
  const env = { ...quiet(process.env), AGENTHUB_HOME: join(base, "home-conflict") };
  for (const flags of [["--hook", "--compile"], ["--compile", "--hook"]]) {
    const refused = Bun.spawnSync([process.execPath, join(REPO, "src/cli/main.js"), "check-path", ...flags], { env, stdout: "pipe", stderr: "pipe" });
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout.toString()).toBe("");
    expect(refused.stderr.toString()).toContain("run ahub check-path --compile separately from --hook");
  }
  expect(existsSync(join(env.AGENTHUB_HOME, "cache"))).toBe(false);
});

// Fresh processes let each compiler fixture replace its own ports without touching the test runner.
function compileFixture(name: string) {
  const root = join(base, name);
  mkdirSync(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
  const env = { ...quiet(process.env), BUN_OPTIONS: "", AGENTHUB_HOME: join(root, "home") };
  const program = hookProgramPath(root, env)!;
  const worker = join(root, "worker.ts");
  writeFileSync(worker, `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    import { dirname, join } from "node:path";
    const [role, program] = process.argv.slice(2);
    const root = import.meta.dir;
    const ready = join(root, "second-ready");
    const sleep = Bun.sleepSync;
    Bun.sleepSync = ms => {
      if (role === "second") fs.writeFileSync(ready, "waiting for the claim");
      sleep(ms);
    };
    Bun.spawnSync = args => {
      if (args[1] === "build") {
        fs.appendFileSync(join(root, "builds"), role + "\\n");
        if (role === "second") fs.writeFileSync(ready, "started a redundant build");
        if (role === "first") {
          const deadline = Date.now() + 8000;
          while (!fs.existsSync(ready) && Date.now() < deadline) sleep(10);
          if (!fs.existsSync(ready)) throw new Error("second caller did not reach staging");
        }
        fs.writeFileSync(args[args.indexOf("--outfile") + 1], "fixture program", { mode: 0o600 });
      }
      return { exitCode: 0, stdout: Buffer.from(args.at(-1) === "--version" ? "1.2.3\\n" : ""), stderr: Buffer.alloc(0) };
    };
    if (role === "replace") {
      const link = fs.linkSync;
      mock.module("node:fs", () => ({ ...fs, linkSync(from, to) {
        link(from, to);
        if (to !== program) return;
        const key = dirname(program);
        fs.renameSync(key, key + "-original");
        fs.mkdirSync(key, { mode: 0o700 });
        fs.chmodSync(key, 0o770);
        fs.writeFileSync(program, "replacement");
      } }));
    }
    const modulePath = ${JSON.stringify(join(REPO, "src/cli/hook-program.ts"))};
    const { compileHookProgram } = await import(modulePath);
    if (role === "warning") {
      mock.module(modulePath, () => ({
        PACKAGE_ROOT: root, isSourceCheckout: () => false,
        compileHookProgram: () => ({ program, built: false, seconds: 0, leftover: ["fixture-temp"] }),
      }));
      const { run } = await import(${JSON.stringify(join(import.meta.dir, "../src/cli/commands/check-path.ts"))});
      await run({
        args: ["--compile"], splitPresentation: args => ({ operands: args, flags: [] }),
        outputOptions: () => ({ color: false }),
        printOutput: lines => console.log(lines.map(line => line.map(span => span.text).join("")).join("\\n")),
        warn: line => console.error(line),
      });
      process.exit(0);
    }
    try {
      console.log(JSON.stringify(compileHookProgram(root)));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  `);
  const run = (role: string) => Bun.spawn([process.execPath, worker, role, program], { env, stdout: "pipe", stderr: "pipe" });
  return { root, program, run };
}

test("check-path compile reports cleanup warnings separately from success (#2355)", async () => {
  const child = compileFixture("warning").run("warning");
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code).toBe(0);
  expect(out).toStartWith("the check-path hook is already compiled:");
  expect(out).not.toContain("fixture-temp");
  expect(err).toContain("could not remove the build file fixture-temp");
});

test.skipIf(!aot)("a failed post-publish trust check preserves a replacement program (#2355)", async () => {
  const fixture = compileFixture("replacement");
  const child = fixture.run("replace");
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code).toBe(1);
  expect(error).toContain("would never run");
  expect(readFileSync(fixture.program, "utf8")).toBe("replacement");
});

test.skipIf(!aot)("two callers of a cold key run exactly one compiler (#2355)", async () => {
  const fixture = compileFixture("concurrent");
  const first = fixture.run("first");
  let second: ReturnType<typeof fixture.run> | undefined;
  try {
    const builds = join(fixture.root, "builds"), deadline = Date.now() + 5000;
    while (!existsSync(builds) && Date.now() < deadline) await Bun.sleep(10);
    expect(readFileSync(builds, "utf8")).toBe("first\n");
    second = fixture.run("second");
    for (const [child, built] of [[first, true], [second, false]] as const) {
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({ built, program: fixture.program });
    }
    expect(readFileSync(builds, "utf8")).toBe("first\n");
    expect(readdirSync(dirname(fixture.program))).toEqual(["program"]);
  } finally {
    // Release the gated fake compiler on assertion failure too.
    writeFileSync(join(fixture.root, "second-ready"), "done");
    await Promise.all([first.exited, second?.exited]);
  }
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

  const compile = (columns?: string) => Bun.spawnSync([process.execPath, join(pkg, "src/cli/main.js"), "check-path", "--compile", "--color=never"], { env: { ...env, COLUMNS: columns }, stdout: "pipe", stderr: "pipe" });
  const built = compile();
  expect(built.stderr.toString()).toBe("");
  expect(built.exitCode).toBe(0);
  expect(built.stdout.toString()).toStartWith("compiled the check-path hook in ");
  const program = hookProgramPath(realPath(pkg), env)!;
  expect(existsSync(program)).toBe(true);
  expect(readdirSync(dirname(program))).toEqual(["program"]); // nothing left of the build
  expect(compile().stdout.toString()).toStartWith("the check-path hook is already compiled: ");
  const wrapped = compile("80");
  expect(wrapped.exitCode).toBe(0);
  expect(wrapped.stderr.toString()).toBe("");
  const lines = wrapped.stdout.toString().trimEnd().split("\n");
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.every(line => line.length <= 80)).toBe(true);
  expect(lines.map(line => line.trim()).join("").endsWith(program)).toBe(true);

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
