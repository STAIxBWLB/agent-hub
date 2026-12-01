import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";

const cliRoot = join(import.meta.dir, "..");
const preload = `
import { plugin } from "bun";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const forbidden = new Set([
  "src/hub/daemon.ts",
  "src/adapters/definitions/builtin-metadata.ts",
  "src/cli/console.ts",
].map(path => join(process.env.AHUB_PROBE_ROOT, path)));

plugin({
  name: "light-entry-load-guard",
  setup(build) {
    build.onLoad({ filter: /(?:daemon|builtin-metadata|console)\\.ts$/ }, ({ path }) => {
      if (forbidden.has(path)) throw new Error("Light entry loaded forbidden module: " + path);
      return { contents: readFileSync(path, "utf8"), loader: "ts" };
    });
  },
});
`;

function scratchProject(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "ahub-light-startup-"));
  try {
    writeFileSync(join(root, "load-guard.ts"), preload);
    run(root);
  } finally {
    rmSync(root, { recursive: true });
  }
}

function launch(root: string, entry: string, args: string[], guardRoot?: string, input = "") {
  const preloadArgs = guardRoot ? ["--preload", join(root, "load-guard.ts")] : [];
  return Bun.spawnSync([process.execPath, ...preloadArgs, entry, ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      AGENTHUB_HOME: join(root, "hub"),
      ...(guardRoot ? { AHUB_PROBE_ROOT: realPath(guardRoot) } : {}),
    },
    stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", timeout: 3000,
  });
}

test("the light-entry load guard catches an executed dynamic import", () => {
  scratchProject(root => {
    mkdirSync(join(root, "src/hub"), { recursive: true });
    writeFileSync(join(root, "src/hub/daemon.ts"), "export const reached = true;\n");
    const entry = join(root, "entry.ts");
    writeFileSync(entry, 'await import("./src/hub/daemon.ts");\n');
    expect(launch(root, entry, []).exitCode).toBe(0);
    const guarded = launch(root, entry, [], root);
    expect(guarded.exitCode).toBe(1);
    expect(guarded.stderr.toString()).toContain("Light entry loaded forbidden module:");
  });
});

const directHooks = [
  { name: "facts-hook", args: [], input: "{}", output: "" },
  { name: "statusline-tee", args: [], input: '{"rate_limits":{"five_hour":{"used_percentage":12},"seven_day":{"used_percentage":34}}}', output: "agent-hub  5h 12%  wk 34%\n" },
  { name: "claude-profile-hook", args: ["--run"], input: "{}", output: "" },
];

for (const hook of directHooks) {
  test(`${hook.name} keeps its direct entry point without loading forbidden modules`, () => {
    scratchProject(root => {
      const entry = join(cliRoot, "src/cli", hook.name + ".ts");
      const run = launch(root, entry, hook.args, cliRoot, hook.input);
      expect(run.exitCode, run.stderr.toString()).toBe(0);
      expect(run.stdout.toString()).toBe(hook.output);
      expect(run.stderr.toString()).toBe("");
    });
  });

  test(`ahub continues to refuse ${hook.name} as a CLI command`, () => {
    scratchProject(root => {
      const run = launch(root, join(cliRoot, "src/cli/main.js"), [hook.name]);
      expect(run.exitCode).toBe(2);
      expect(run.stderr.toString()).toBe(`ahub: unknown command "${hook.name}"; run ahub help\n`);
    });
  });
}
