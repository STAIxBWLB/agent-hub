import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectTests } from "../scripts/changed-tests.mjs";

test("a daemon source change selects the structure test alongside its direct test", () => {
  const root = mkdtempSync(join(tmpdir(), "structure-selection-"));
  try {
    mkdirSync(join(root, "test"));
    mkdirSync(join(root, "src/hub"), { recursive: true });
    // #2400: the changed module has to exist, or the selector reads it as deleted and runs everything.
    writeFileSync(join(root, "src/hub/daemon.ts"), "export const daemon = 1;\n");
    writeFileSync(join(root, "test/daemon.test.ts"), 'import "../src/hub/daemon.ts";');
    writeFileSync(join(root, "test/structure-budget.test.ts"), 'import "../src/hub/structure-budget.ts";');
    expect(selectTests(["src/hub/daemon.ts"], root)).toEqual([
      "test/daemon.test.ts",
      "test/structure-budget.test.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true });
  }
});
