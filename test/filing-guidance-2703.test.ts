import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { profileTaskTools } from "../src/hub/hub-tools.ts";
import { PROFILE_NAMES } from "../src/hub/profiles.ts";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

test("every profile's hub_task_done asks for the PR's full head commit in every filing (#2703 AC1)", () => {
  for (const profile of PROFILE_NAMES) {
    const done = profileTaskTools(profile).find(tool => tool.name === "hub_task_done")!;
    expect([profile, done.description]).toEqual([profile, expect.stringContaining("With a PR, set refs.commit to its full 40-character head commit in every filing, the first one included")]);
  }
});

test("the managed block asks for it where it asks for the filing, and AGENTS.md says the same (#2703 AC1)", () => {
  const line = (path: string) => read(path).split("\n").find(row => row.startsWith("- After pushing a PR, call `hub_task_done`"));
  expect(line("templates/AGENTS.block.md")).toContain("stating the PR, its head commit and the CI state, then end your turn. Always put the full SHA in `refs.commit`.");
  expect(line("AGENTS.md")).toBe(line("templates/AGENTS.block.md")!);
});
