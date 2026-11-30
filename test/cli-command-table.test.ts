import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { commandLoader } from "../src/cli/command-table.ts";
import { BUILTIN_CLI_ENTRIES } from "../src/adapters/registry.ts";

const mainJs = join(import.meta.dir, "../src/cli/main.js");
const mainTs = join(import.meta.dir, "../src/cli/main.ts");

test("each lazy dispatcher entry resolves the command's run export", async () => {
  const source = parseCli("command-table.ts");
  const declaration = source.statements.flatMap(statement =>
    ts.isVariableStatement(statement) ? Array.from(statement.declarationList.declarations) : [],
  ).find(entry => ts.isIdentifier(entry.name) && entry.name.text === "commandLoaders");
  const initializer = declaration?.initializer;
  const table = initializer && ts.isCallExpression(initializer) ? initializer.arguments[0] : initializer;
  if (!table || !ts.isObjectLiteralExpression(table)) throw new Error("missing command loader object");
  const names = table.properties.map(entry => {
    if (!ts.isPropertyAssignment(entry) || !(ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name))) {
      throw new Error(`unexpected command loader entry: ${entry.getText(source)}`);
    }
    return entry.name.text;
  });
  names.push(...BUILTIN_CLI_ENTRIES.map(entry => entry.command));
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const module = await commandLoader(name, BUILTIN_CLI_ENTRIES)!();
    expect(typeof module.run, name).toBe("function");
    expect(Object.keys(module).sort(), name).toEqual(name === "releases"
      ? ["RELEASES_USAGE", "parseReleasesArgs", "run", "runReleasesCommand"] : ["run"]);
  }
  expect(commandLoader("__internal_unknown__", BUILTIN_CLI_ENTRIES)).toBeUndefined();
}, 10_000);

function isolatedRun<T>(run: (cwd: string, env: Record<string, string>) => T): T {
  const root = mkdtempSync(join(tmpdir(), "ahub-cli-entry-"));
  try {
    return run(root, { HOME: root, AGENTHUB_HOME: join(root, "hub"), PATH: process.env.PATH ?? "", TERM: "dumb" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the real instructed entry refuses a WebSocket before completion returns", () => {
  isolatedRun((cwd, env) => {
    const probe = join(cwd, "probe.ts");
    writeFileSync(probe, `
      globalThis.WebSocket = class { };
      process.once("beforeExit", () => {
        try {
          new WebSocket("ws://127.0.0.1:1");
          process.stderr.write("WebSocket fence absent\\n");
        } catch (error) {
          process.stderr.write(String(error.message) + "\\n");
        }
      });
    `);
    const result = Bun.spawnSync([process.execPath, "--preload", probe, mainJs, "__complete", "--", "vers"],
      { cwd, env: { ...env, AGENTHUB_INSTRUCTED_IPC: "fixture" }, timeout: 5000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("version");
    expect(result.stderr.toString()).toBe("WebSocket unavailable in an instructed child\n");
  });
}, 7_000);

for (const [name, exitCode] of [["version", 0], ["fixture-unknown-command", 2]] as const) {
  test(`the entry, a symlink and direct TypeScript agree on ${name}`, () => {
    isolatedRun((cwd, env) => {
      const link = join(cwd, "ahub");
      symlinkSync(mainJs, link);
      const run = (file: string) => {
        const result = Bun.spawnSync([process.execPath, file, name], { cwd, env, timeout: 5000 });
        return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
      };
      const direct = run(mainJs);
      expect(direct.code).toBe(exitCode);
      expect(run(link)).toEqual(direct);
      expect(run(mainTs)).toEqual(direct);
    });
  }, 20_000);
}

function parseCli(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(new URL(`../src/cli/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
}

function functionBody(source: ts.SourceFile, name: string): ts.Block {
  const declaration = source.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!declaration?.body) throw new Error(`missing ${name} body in ${source.fileName}`);
  return declaration.body;
}

test("setup clears doctor exit behavior before dispatch creates the doctor context", () => {
  const setup = parseCli("commands/setup.ts"), setupBody = functionBody(setup, "run");
  expect(setupBody.statements[3]?.getText(setup)).toBe(
    'const commands = { doctor: () => { setDoctorExit(doctorSetsExit); return dispatchCommand("doctor"); } };',
  );
  const last = setupBody.statements.at(-1);
  expect(last && ts.isIfStatement(last) && last.elseStatement?.getText(setup)).toBe(
    "{ doctorSetsExit = false; await commands.doctor!(); }",
  );

  const main = parseCli("main.ts");
  expect(functionBody(main, "setDoctorExit").getText(main)).toBe("{ doctorSetsExit = enabled; }");
  const contextBody = functionBody(main, "createCommandContext");
  expect(contextBody.statements).toHaveLength(1);
  const context = contextBody.statements[0];
  if (!context || !ts.isReturnStatement(context) || !context.expression || !ts.isObjectLiteralExpression(context.expression)) {
    throw new Error("missing command context object");
  }
  const doctorBindings = ["doctorSetsExit", "setDoctorExit"];
  expect(context.expression.properties.filter(prop => doctorBindings.includes(prop.name?.getText(main) ?? ""))
    .map(prop => prop.getText(main))).toEqual(doctorBindings);
  expect(functionBody(main, "dispatchCommand").statements.at(-1)?.getText(main)).toBe(
    "await (await load()).run(createCommandContext(), receiptOutput);",
  );
});

const expectedContext = {
  sdlc: "SDLC_READ, connect, cwd, outputArguments, outputOptions, printOutput, sdlcOperands, showToolText, splitPresentation, takeFlags, taskOp",
  task: "args, connect, contract, identity, missingTaskText, outputOptions, projectConfig, researchProject, showToolText, splitPresentation, stateDir, takeFlags, taskOp, warn",
  up: "args, caller, connect, consoleInstalled, continuationId, continuationPeer, cwd, identity, liveTest, recoveryLauncherCurrent, registeredProject, stateDir, unattendedEnv, upHubCheck, upJsonDocument, warn",
  doctor: "args, cliDir, connect, cwd, doctorSetsExit, healthy, identity, inspectDoctorRouting, orphanDoctor, outputOptions, printOutput, readMemorySetup, stateDir",
};

for (const [command, destructuring] of Object.entries(expectedContext)) {
  test(`${command} fixture skips only the two context bindings`, () => {
    const source = parseCli(`commands/${command}.ts`), body = functionBody(source, "run");
    expect(body.statements.slice(0, 2).map(statement => statement.getText(source))).toEqual([
      `const { ${destructuring} } = context;`,
      'const fail: CommandContext["fail"] = context.fail;',
    ]);
    if (command === "up") {
      const anchor = "    // #1798: --wait";
      expect(source.text.split(anchor)).toHaveLength(2);
      expect(body.statements[2]?.getFullText(source)).toContain(anchor);
    }
  });
}
