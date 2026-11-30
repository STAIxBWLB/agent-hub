import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandLoaders } from "../src/cli/command-table.ts";

const mainJs = join(import.meta.dir, "../src/cli/main.js");
const mainTs = join(import.meta.dir, "../src/cli/main.ts");

test("each lazy dispatcher entry resolves the command's run export", async () => {
  const names = Object.keys(commandLoaders);
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const module = await commandLoaders[name]!();
    expect(typeof module.run, name).toBe("function");
    expect(Object.keys(module).sort(), name).toEqual(name === "releases"
      ? ["RELEASES_USAGE", "parseReleasesArgs", "run", "runReleasesCommand"] : ["run"]);
  }
  expect(Object.hasOwn(commandLoaders, "__internal_unknown__")).toBe(false);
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
