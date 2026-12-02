import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findProcessIdentityReads, staleAllowed } from "../scripts/check-process-identity.ts";

test("the tree passes and no allow-list entry is stale", () => {
  expect(findProcessIdentityReads(process.cwd())).toEqual([]);
  expect(staleAllowed(process.cwd())).toEqual([]);
});

test("a planted read in src/hub fails, a comment does not", () => {
  const root = mkdtempSync(join(tmpdir(), "pid-check-"));
  try {
    mkdirSync(join(root, "src/hub"), { recursive: true });
    writeFileSync(join(root, "src/hub/planted.ts"), "// process.cwd() in a comment\nexport const here = process.cwd();\nexport const s = process.env.AGENTHUB_STATE_DIR;\n");
    expect(findProcessIdentityReads(root, [])).toEqual(["src/hub/planted.ts:2", "src/hub/planted.ts:3"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
