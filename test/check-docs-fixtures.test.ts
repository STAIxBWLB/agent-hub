import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import cases from "./fixtures/repo-tools-check-docs/cases.json";
import { fixture } from "./fixtures/repo-tools-check-docs/repository.mjs";
import { applyScenario } from "./fixtures/repo-tools-check-docs/scenarios.ts";

// #1938: the shared @staix/repo-tools check-docs cases run against the hub's own scripts/check-docs.mjs, so the two cannot drift.
// The hub keeps its script (the npm package ships it and `sdlc-release` reads it); the fixtures decide what a stamp state means.
const script = resolve(import.meta.dir, "../scripts/check-docs.mjs");

for (const example of cases) {
  test(`repo-tools check-docs fixture: ${example.name}`, () => fixture((root, stamp, git) => {
    applyScenario(example.setup, root, stamp, git);
    const flags: string[] = example.flags;
    const result = spawnSync(process.execPath, [script, root, ...flags, "--json"], { encoding: "utf8" });
    // The checker exits 0 or 1 and states freshness in its JSON evidence, which is what the fixtures record.
    expect(result.status, result.stderr || result.stdout).toBe(example.status);
    if (example.setup !== "invalid" && example.setup !== "missing-notes") {
      expect(JSON.parse(result.stdout).fresh, result.stdout).toBe(example.fresh);
    }
    // The state the fixtures record is the README's own stamp state.
    if ("state" in example) {
      const readme = JSON.parse(result.stdout).documents.find((doc: { path?: string }) => doc.path === "README.md");
      expect(readme?.state, result.stdout).toBe(example.state);
    }
  }));
}
