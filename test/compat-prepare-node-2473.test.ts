import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #2473 E1: the preparation script runs under Node. Its upstream map must come from a data-only module, not the Bun-only watcher.
test("the prepare CLI under Node reads the upstream map and reaches its own input refusal with complete arguments", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-prepare-node-"));
  try {
    writeFileSync(join(dir, "watch.json"), "{}");
    const run = spawnSync("node", ["--experimental-strip-types", "scripts/compat-prepare.ts", "--watch", join(dir, "watch.json"), "--summaries", join(dir, "none"), "--out", join(dir, "out"),
      "--source-base", "a".repeat(40), "--date", "2026-11-07"], { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, NODE_NO_WARNINGS: "1" } });
    expect(run.stderr).toContain("compat preparation input");
    expect(run.stderr).not.toMatch(/ERR_|SyntaxError|parameter propert|Cannot find module/i);
    expect(run.status).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
