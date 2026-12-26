import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as coordinator from "../src/cli/upgrade-coordinator.ts";
import { realPath } from "../src/hub/project.ts";
import { projectRuntimeFile, writeProjectRuntimeState } from "../src/hub/project-runtime-state.ts";
import { Registry } from "../src/hub/registry.ts";
import { shellQuote } from "../src/primitives.ts";
import { VERSION } from "../src/version.ts";

test("compiled restart delegates only exact agent previews to the package coordinator (#2524)", () => {
  const base = realPath(mkdtempSync(join(tmpdir(), "compiled-restart-")));
  const prior = process.env.AGENTHUB_HOME;
  const home = join(base, "home"), root = join(base, "team's project");
  process.env.AGENTHUB_HOME = home;
  mkdirSync(root);
  const registry = new Registry(join(home, "registry.db"));
  try {
    const project = registry.register(root);
    const select = (version: string, compiled = false) => registry.runtimeCaptureLocked(() =>
      writeProjectRuntimeState(project, {
        root: base, version, digest: "a".repeat(64), kind: "restart",
        ...(compiled ? { executable: { mode: 0o755, size: 1 } } : {}),
      }, "fixture"));
    const snapshot = () => [readdirSync(base, { recursive: true }).sort(), readFileSync(projectRuntimeFile(project), "utf8")] as const;
    select(VERSION);
    expect(coordinator.packageRestart(root)).toBe(true);
    const before = snapshot();
    const command = `cd ${shellQuote(root)} && ahub restart`;
    for (const args of [["--dry-run"], ["--dry-run", "--json"]]) {
      expect(coordinator.compiledRestartRoute(root, "tools", false, args)).toBe("delegate");
    }
    for (const args of [[], ["--yes"], ["--dry-run", "--yes"], ["--dry-run", "--json", "--yes"], ["--dry-run", "--dry-run"], ["--json", "--dry-run"]]) {
      const reason = coordinator.compiledRestartRoute(root, "tools", false, args);
      expect(reason).toContain("agent");
      expect(reason).toContain("compiled CLI");
      expect(reason).toContain("own terminal");
      expect(reason?.endsWith(command + (args.includes("--dry-run") ? " --dry-run" : ""))).toBe(true);
    }
    expect(coordinator.compiledRestartRoute(root, "console", false, [])).toBeUndefined();
    expect(coordinator.compiledRestartRoute(root, "tools", true, ["--dry-run"])).toBeUndefined();
    expect(snapshot()).toEqual(before);
    // The npm preview audits the agent call, but does not start recovery or replace the selected runtime.
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.js"), "restart", "--dry-run", "--json"], {
      cwd: root, env: { PATH: process.env.PATH, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: base, AGENTHUB_HOME: home, AGENTHUB_PEER_ID: "claude" },
    });
    expect(JSON.parse(result.stdout.toString()).kind).toBe("restart");
    const audit = join(project.stateDir, "cli-audit");
    expect(readdirSync(audit).map(file => JSON.parse(readFileSync(join(audit, file), "utf8")))).toMatchObject([{ command: "restart", outcome: "run" }]);
    expect(readdirSync(base, { recursive: true }).filter(file => !file.includes("cli-audit")).sort()).toEqual(before[0]);
    expect(readFileSync(projectRuntimeFile(project), "utf8")).toEqual(before[1]);
    select("0.0.1");
    expect(coordinator.compiledRestartRoute(root, "tools", false, [])).toBeUndefined();
    select(VERSION, true);
    expect(coordinator.compiledRestartRoute(root, "tools", false, [])).toBeUndefined();
  } finally {
    registry.close();
    if (prior === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = prior;
    rmSync(base, { recursive: true, force: true });
  }
});
