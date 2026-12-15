import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinDeclarationOf } from "../src/adapters/declaration-catalog.ts";
import { DEFAULT_CONFIG, loadConfig } from "../src/hub/config.ts";
import { hubGitSync } from "../src/hub/git.ts";

test("repeated memory sync policy reads with no config layers launch no Git processes (#1260)", () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-empty-config-"));
  const original = process.env.PATH, marker = join(root, "git.called");
  try {
    writeFileSync(join(root, "git"), '#!/bin/sh\n: > "$0.called"\nexit 1\n', { mode: 0o700 });
    process.env.PATH = `${root}:${original}`;
    hubGitSync(["--version"], { encoding: "utf8" });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);

    expect(loadConfig(root)).toBe(DEFAULT_CONFIG);
    expect(loadConfig(root, undefined, ["retired setting"]).retired).toEqual(["retired setting"]);
    expect(loadConfig(root)).toBe(DEFAULT_CONFIG);
    expect(existsSync(marker)).toBe(false);

    // Explicit definitions still require validation, even without files.
    expect(() => loadConfig(root, [], [], [builtinDeclarationOf("codex")!])).toThrow("collision");
    mkdirSync(join(root, ".agenthub"));
    for (const name of ["config.json", "config.local.json"]) {
      const file = join(root, ".agenthub", name);
      writeFileSync(file, JSON.stringify({ pii: { paths: ["private"] } }));
      expect(loadConfig(root).pii?.paths).toEqual(["private"]);
      writeFileSync(file, "{");
      expect(() => loadConfig(root)).toThrow();
      rmSync(file);
      expect(loadConfig(root)).toBe(DEFAULT_CONFIG);
    }
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    rmSync(root, { recursive: true, force: true });
  }
});
