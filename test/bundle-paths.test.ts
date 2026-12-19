import { expect, test } from "bun:test";
import { hoistedModulePaths } from "../scripts/bundle-paths.mjs";

// #2341: a bundle built under Bun's isolated linker matches the hoisted build CI checks for freshness.
test("isolated module comments are rewritten to the hoisted path and nothing else changes", () => {
  const isolated = [
    "// node_modules/.bun/@staix+cli-output@0.1.6/node_modules/@staix/cli-output/src/index.ts",
    "var a = 1;",
    "// node_modules/.bun/zod@4.6.5/node_modules/zod/v4/core/core.js",
    "const p = \"node_modules/.bun/zod@4.6.5/node_modules/zod\";",
    "// node_modules/zod/v4/classic/schemas.js",
    "// src/adapters/claude-relay.ts",
  ].join("\n");
  expect(hoistedModulePaths(isolated)).toBe([
    "// node_modules/@staix/cli-output/src/index.ts",
    "var a = 1;",
    "// node_modules/zod/v4/core/core.js",
    "const p = \"node_modules/.bun/zod@4.6.5/node_modules/zod\";",
    "// node_modules/zod/v4/classic/schemas.js",
    "// src/adapters/claude-relay.ts",
  ].join("\n"));
});
