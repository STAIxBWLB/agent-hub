import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_COMPAT_ISSUE_TITLE } from "../scripts/agent-compat-issue.ts";

const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/agent-compat.yml", import.meta.url), "utf8")) as {
  on: { workflow_dispatch: { inputs: Record<string, { description: string; type: string; default: unknown }> } };
  permissions: Record<string, string>;
  jobs: Record<string, { permissions: Record<string, string>; "timeout-minutes": number; "runs-on": string;
    strategy?: { "max-parallel": number }; outputs?: Record<string, string>;
    steps: { name?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, unknown> }[] }>;
};

test("candidate receipt jobs are read-only, credential-free, bounded hosted disposable runners", () => {
  expect(workflow.permissions).toEqual({ contents: "read" });
  const job = workflow.jobs.harness!;
  expect(job.permissions).toEqual({ contents: "read" });
  expect(job["timeout-minutes"]).toBe(20); expect(job.strategy?.["max-parallel"]).toBe(2);
  expect(job["runs-on"]).toBe("${{ matrix.runner }}");
  expect(job.steps.filter(step => step.uses?.startsWith("actions/checkout@")).every(step => step.with?.["persist-credentials"] === false)).toBe(true);
  const contents = JSON.stringify(job);
  expect(contents).not.toContain("secrets."); expect(contents).not.toContain("github.token");
  const proof = job.steps.find(step => step.name === "Run the isolated candidate receipt")!;
  expect(proof.run).toContain('--disposable-runner');
  expect(proof.run).toContain('"$COMPAT_ID" "$COMPAT_VERSION"');
  expect(proof.run).not.toContain("${{ matrix.");
  expect(job.steps.some(step => step.uses?.startsWith("actions/upload-artifact@") && step.if === "always()")).toBe(true);
});

test("trusted bundle preparation has no GitHub write credential and publish reads only its immutable artifact", () => {
  const prepare = workflow.jobs.prepare!, publish = workflow.jobs.publish!;
  expect(prepare.permissions).toEqual({ contents: "read" });
  expect(JSON.stringify(prepare)).not.toContain("github.token"); expect(JSON.stringify(prepare)).not.toContain("secrets.");
  expect(prepare.steps.some(step => step.run?.includes("scripts/compat-prepare.ts"))).toBe(true);
  expect(prepare.outputs?.prepared_artifact).toBe("${{ steps.prepared_files.outputs.artifact-id }}");
  expect(publish.steps.find(step => step.uses?.startsWith("actions/download-artifact@"))?.with?.["artifact-ids"]).toBe("${{ needs.prepare.outputs.prepared_artifact }}");
  expect(publish.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write", actions: "write" });
  for (const step of publish.steps) {
    expect(step.run ?? "").not.toMatch(/\b(?:bun|npm)\s+(?:install|run|x)\b/);
    expect(JSON.stringify(step)).not.toContain("compat-receipt.ts");
    expect(JSON.stringify(step)).not.toContain("secrets.");
  }
});

test("manual dry run is the default and every publisher mutation is guarded", () => {
  expect(workflow.on.workflow_dispatch.inputs.dry).toEqual({ description: "Run isolated proofs and prepare artifacts, print GitHub changes without applying them", type: "boolean", default: true });
  const publisher = workflow.jobs.publish!, legacy = publisher.steps.find(step => step.name === "Keep the agent-compat issue current")!;
  expect(legacy.if).toBe("github.event_name != 'workflow_dispatch' || !inputs.dry");
  expect(legacy.env?.COMPAT_VERIFIED).toBe("${{ steps.report.outputs.verified_ids }}");
  expect(legacy.env?.COMPAT_CANDIDATES).toBe("${{ steps.report.outputs.candidate_ids }}");
  expect(legacy.run).toContain('--verified-ids "$COMPAT_VERIFIED" --candidate-ids "$COMPAT_CANDIDATES"');
  for (const step of publisher.steps.filter(step => step.run?.includes("scripts/compat-publish-run.ts") && step.name !== legacy.name)) {
    expect(step.env?.COMPAT_DRY).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.dry }}");
    expect(step.run).toContain('args+=(--dry-run)');
  }
  expect(publisher.steps.find(step => step.name === "Validate the prepared publication before any mutation")?.run).toContain("--validate-only");
});

test("#2466 exactly two retries repeat read-only preparation and consume only that attempt's artifact", () => {
  const jobs = workflow.jobs;
  expect(Object.keys(jobs).filter(name => name.startsWith("publish"))).toEqual(["publish", "publish2", "publish3"]);
  for (const attempt of [2, 3]) {
    const prepare = jobs["prepare" + attempt]!, publish = jobs["publish" + attempt]!;
    expect(prepare.permissions).toEqual({ contents: "read" });
    expect(prepare.steps).toEqual(jobs.prepare!.steps);
    expect(prepare.steps.find(step => step.run?.includes("scripts/compat-prepare.ts"))?.run)
      .toContain('if [ "$GITHUB_JOB" = prepare2 ] || [ "$GITHUB_JOB" = prepare3 ]; then args+=(--retry); fi');
    expect(JSON.stringify(prepare)).toContain((attempt === 2 ? "publish" : "publish2") + ".outputs.retry");
    expect(publish.permissions).toEqual(jobs.publish!.permissions);
    expect(publish.steps).toEqual(jobs.publish!.steps);
    expect(JSON.stringify(publish)).toContain("prepare" + attempt + ".outputs.prepared_artifact");
  }
});

test("#2466 three stale preparations update only the tracker once and fail the run", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "compat-moving-"));
  try {
    const output = join(cwd, "output"), summary = join(cwd, "summary");
    symlinkSync(join(import.meta.dir, "../scripts"), join(cwd, "scripts"));
    mkdirSync(join(cwd, "prepared"));
    const tracker = { number: 888, title: AGENT_COMPAT_ISSUE_TITLE };
    writeFileSync(join(cwd, "gh"), `#!${process.execPath}
      import { appendFileSync } from "node:fs";
      import { createHash } from "node:crypto";
      const args = process.argv.slice(2);
      appendFileSync("calls", args.join(" ") + "\\n");
      if (args[0] === "api") {
        if (args[3] !== "GET") process.exit(2);
        const route = args[4], main = "f".repeat(40), tree = "e".repeat(40);
        const bytes = Buffer.from(JSON.stringify({ entries: { pi: {} } }));
        const sha = createHash("sha1").update("blob " + bytes.length + String.fromCharCode(0)).update(bytes).digest("hex");
        const body = route.endsWith("/main") ? { object: { sha: main } }
          : route.includes("/issues?") ? [${JSON.stringify(tracker)}]
          : route.endsWith("/issues/888") ? { ...${JSON.stringify(tracker)}, state: "open", body: "previous report" }
          : route.includes("/git/commits/") ? { sha: main, tree: { sha: tree } }
          : route.includes("/git/trees/") ? { sha: tree, truncated: false, tree: [{ path: "scripts/compat-receipts/manifest.json", mode: "100644", type: "blob", sha }] }
          : route.includes("/git/blobs/") ? { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") }
          : { full_name: "example/repo", default_branch: "main" };
        console.log("HTTP/2 200 OK\\r\\n\\r\\n" + JSON.stringify(body));
      } else if (args[1] === "list") console.log(JSON.stringify([${JSON.stringify(tracker)}]));
      else if (args[1] !== "edit") process.exit(3);
    `, { mode: 0o755 });
    const steps = workflow.jobs.publish!.steps;
    const validate = steps.find(step => step.name?.startsWith("Validate the prepared"))!.run!;
    const maintain = steps.find(step => step.name === "Keep the agent-compat issue current")!.run!;
    for (const attempt of [1, 2, 3]) {
      const sourceBaseSha = String(attempt).repeat(40);
      const watch = { report: "watch only", candidates: [], verified: [], code: 3 };
      writeFileSync(join(cwd, "prepared/index.json"), JSON.stringify({ schemaVersion: 1, sourceBaseSha, dryRun: false, watch, artifacts: [], rejectedBatch: false, plan: {}, projections: [], bundles: [] }));
      writeFileSync(output, "");
      const env = { PATH: cwd + ":" + process.env.PATH, HOME: cwd, GITHUB_TOKEN: "fixture", GITHUB_REPOSITORY: "example/repo", GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary, SOURCE_BASE_SHA: sourceBaseSha, COMPAT_DRY: "false", COMPAT_REPREPARE: "true", AHEAD: "true", COMPAT_PREPARED: "prepared", COMPAT_VERIFIED: "[]", COMPAT_CANDIDATES: "[]", NODE_NO_WARNINGS: "1" };
      const run = async (script: string, extra = {}) => {
        const proc = Bun.spawn(["bash", "-eo", "pipefail", "-c", script], { cwd, env: { ...env, ...extra }, stderr: "pipe" });
        const error = await new Response(proc.stderr).text();
        return { code: await proc.exited, error };
      };
      expect(await run(validate)).toEqual({ code: 0, error: "" });
      expect(readFileSync(output, "utf8")).toBe("retry=true\n");
      writeFileSync(join(cwd, "report.md"), watch.report);
      const result = await run(maintain, { MAIN_MOVED: "true", FINAL_ATTEMPT: String(attempt === 3) });
      expect(result.code, result.error).toBe(attempt === 3 ? 1 : 0);
      const writes = readFileSync(join(cwd, "calls"), "utf8").trim().split("\n").filter(line => !line.startsWith("api --include --method GET ") && !line.startsWith("issue list "));
      expect(writes).toEqual(attempt === 3 ? ["issue edit 888 --body-file report.md"] : []);
    }
    expect(readFileSync(summary, "utf8")).toContain("main-moved after two retries");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}, 20_000);
