import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("seeded CI checks the exact head with fetched history and an explicit event base (#684)", () => {
  const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8")) as {
    jobs: Record<string, { steps: { uses?: string; name?: string; with?: Record<string, unknown>; env?: Record<string, string>; run?: string }[] }>;
  };
  const steps = workflow.jobs["seeded-shard"]!.steps;
  const checkout = steps.find(step => step.uses?.startsWith("actions/checkout@"));
  expect(checkout?.with?.["fetch-depth"]).toBe(0);
  expect(checkout?.with?.ref).toContain("github.event.pull_request.head.sha");
  const run = steps.find(step => step.name === "Sequential green and seeded guard pairs");
  expect(run?.env?.SEED_BASE_REF).toContain("github.event.pull_request.base.sha");
  expect(run?.env?.SEED_BASE_REF).toContain("github.event.before");
  expect(run?.run).toContain('--base "$SEED_BASE_REF"');
  expect(run?.run).toContain("--shard");
});

test("#2624 scope reporting is a bounded PR-only last step with no authority or token", () => {
  const text = readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8");
  const { jobs } = Bun.YAML.parse(text) as { jobs: Record<string, {
    steps: { name?: string; run?: string; if?: string; "continue-on-error"?: boolean; "timeout-minutes"?: number }[];
    outputs?: Record<string, string>; if?: string;
  }> };
  const decision = jobs.decision!;
  expect(decision.steps.at(-2)?.name).toBe("Report stale documentation stamps");
  expect(decision.steps.at(-1)).toEqual({
    name: "Measure CI scope (shadow)", if: "github.event_name == 'pull_request'",
    "continue-on-error": true, "timeout-minutes": 1, run: "node scripts/ci-scope.mjs",
  });
  expect(decision.outputs).toEqual({
    run_gate: "${{ steps.reuse.outputs.run_gate }}", admission: "${{ steps.reuse.outputs.admission }}",
    verified_run: "${{ steps.reuse.outputs.verified_run }}",
  });
  expect(text.match(/ci-scope/g)).toHaveLength(1);
  for (const name of ["ubuntu-shard", "seeded-shard", "macos-shard"]) {
    expect(jobs[name]!.if).toContain("needs.decision.outputs.run_gate == 'true'");
    expect(jobs[name]!.if).not.toContain("scope");
  }
  expect(jobs["macos-shard"]!.if).toContain("github.event.pull_request.draft");
  expect(jobs.macos!.steps.some(step => step.name === "macOS shards deferred for a draft PR")).toBe(true);
});
