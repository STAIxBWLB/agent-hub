import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #548: both OS CI legs are shards of the full suite. The partition itself is Bun's (`bun test --shard=i/n --timings=...`); what the repository owns, and what is pinned here, is that
// the workflow keeps the names the merge gate reads, that every shard runs under the Linux hang bound, that the once-only steps run exactly once, and that check.sh refuses a bad shard.
type Step = { name?: string; uses?: string; run?: string; if?: string; env?: Record<string, string> };
type Job = { name?: string; needs?: string | string[]; if?: string; "runs-on"?: string; "timeout-minutes"?: number; strategy?: { matrix: Record<string, unknown[]> }; steps: Step[] };
const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8")) as { jobs: Record<string, Job> };
const jobs = workflow.jobs;
const needs = (job: Job) => (Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : []);
const gateEnv = (job: Job) => job.steps.find(step => step.run?.trim() === "scripts/check.sh")?.env ?? {};

/** The job names a pull request shows, resolving the one matrix name template this workflow uses. */
function shownNames(): string[] {
  return Object.values(jobs).flatMap(job => {
    const name = job.name;
    if (!name) return [];
    const matrix = job.strategy?.matrix ?? {};
    const keys = Object.keys(matrix);
    if (!name.includes("${{ matrix.")) return [name];
    return keys.length === 1 ? matrix[keys[0]!]!.map(value => name.replace(/\$\{\{ matrix\.\w+ \}\}/g, String(value))) : [name];
  });
}

test("#548 the names the merge gate and the reuse proof read are all still produced: check (ubuntu-latest), check (macos-latest) and seeded guards", () => {
  const names = shownNames();
  for (const required of ["check (ubuntu-latest)", "check (macos-latest)", "seeded guards"]) expect(names.filter(name => name === required)).toHaveLength(1);
  for (const os of ["ubuntu", "macos"]) {
    expect(jobs[os]!.name).toBe(`check (${os}-latest)`);
    expect(needs(jobs[os]!)).toEqual(["decision", `${os}-shard`]);
  }
  expect(needs(jobs.seeded!)).toEqual(["decision", "seeded-shard"]);
});

for (const [os, label] of [["ubuntu", "Ubuntu"], ["macos", "macOS"]] as const) {
  test(`#548 the ${label} aggregator fails unless every shard succeeded, and carries the identical-tree reuse marker`, () => {
    const aggregate = jobs[os!]!, shard = jobs[`${os}-shard`]!;
    const reuse = aggregate.steps.find(step => step.name === "Reuse verified identical-tree full gate");
    expect(reuse?.if).toBe("needs.decision.outputs.admission == 'reuse'");
    expect(reuse?.env?.VERIFIED_RUN).toBe("${{ needs.decision.outputs.verified_run }}");
    expect(reuse?.run).toContain('test -n "$VERIFIED_RUN"');
    expect(reuse?.run).toContain("Reused identical-tree full gate run");
    const all = aggregate.steps.find(step => step.name === `Every ${label} shard passed`);
    expect(all?.if).toBe("needs.decision.outputs.run_gate == 'true'");
    expect(all?.env?.SHARDS).toBe(`\${{ needs.${os}-shard.result }}`);
    expect(all?.run).toContain('test "$SHARDS" = success');
    for (const status of ["success", "failure", "cancelled", "skipped", ""]) {
      const run = Bun.spawnSync(["bash", "-c", all!.run!], { env: { ...process.env, SHARDS: status } });
      expect(run.exitCode === 0, `${os} aggregate: ${status}`).toBe(status === "success");
    }
    for (const proof of ["", "123"]) {
      const run = Bun.spawnSync(["bash", "-c", reuse!.run!], { env: { ...process.env, VERIFIED_RUN: proof } });
      expect(run.exitCode === 0, `${os} reuse: ${proof}`).toBe(proof !== "");
    }
    expect(aggregate.if).toBe("always() && needs.decision.result == 'success' && (needs.decision.outputs.admission == 'run' || needs.decision.outputs.admission == 'reuse')");
    expect(shard.if).toBe(os === "macos" ? MACOS_SHARD_IF : "needs.decision.outputs.run_gate == 'true'");
  });

  test(`#548 every ${label} shard retains 1500 s total and 300 s quiet bounds`, () => {
    const shard = jobs[`${os}-shard`]!;
    expect(shard["runs-on"]).toBe(`${os}-latest`);
    expect(needs(shard)).toEqual(["decision"]);
    expect(gateEnv(shard).AHUB_CHECK_HANG_S).toBe("1500");
    expect(gateEnv(shard).AHUB_CHECK_QUIET_S).toBe("300");
    expect(shard["timeout-minutes"]!).toBeLessThanOrEqual(25);
    expect(readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8")).not.toContain("'2400'");
  });

  test(`#548 the ${label} shard matrix covers 1..N exactly with matching check.sh denominator`, () => {
    const shard = jobs[`${os}-shard`]!;
    const count = shard.strategy!.matrix.shard!.length;
    expect(shard.strategy!.matrix.shard).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    expect(count).toBeGreaterThanOrEqual(2);
    expect(gateEnv(shard).AHUB_CHECK_SHARD).toBe(`\${{ matrix.shard }}/${count}`);
    expect(shard.name).toBe(`check (${os}-latest) shard \${{ matrix.shard }}/${count}`);
    expect(shard.steps.some(step => step.uses?.startsWith("actions/checkout@"))).toBe(true);
    expect(shard.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"))?.if).toContain("failure()");
  });
}

// #1307: GitHub runs at most 5 macOS jobs at once; a stacked PR's macOS shards wait until it targets the default branch, and the required aggregator fails for it, never passes or skips.
// #1490: a draft PR defers them the same way until `gh pr ready`.
const MACOS_SHARD_IF = "needs.decision.outputs.run_gate == 'true' && (github.event_name != 'pull_request' || github.event.pull_request.base.ref == github.event.repository.default_branch && github.event.pull_request.draft != true)";

test("#1490 AC1/AC2 a draft PR starts no macOS shard and its required macOS aggregate fails with the deferred message; marking it ready runs the shards", () => {
  const raw = readFileSync(new URL("../.github/workflows/check.yml", import.meta.url), "utf8");
  // `ready_for_review` is what starts the run that includes macOS once the PR leaves draft
  expect((workflow as unknown as { on: { pull_request: { types: string[] } } }).on.pull_request.types).toEqual(["opened", "synchronize", "reopened", "ready_for_review"]);
  expect(raw).toContain("github.event.pull_request.draft != true");
  const steps = jobs.macos!.steps;
  const deferred = steps.find(step => step.name === "macOS shards deferred for a draft PR");
  expect(deferred?.if).toBe("needs.decision.outputs.run_gate == 'true' && github.event_name == 'pull_request' && github.event.pull_request.draft == true");
  const run = Bun.spawnSync(["bash", "-c", deferred!.run!], { env: { ...process.env } });
  expect(run.exitCode).toBe(1); // never a success: a skip or a pass would be borrowed as proof (#1490)
  expect(run.stdout.toString()).toContain("::error title=macOS deferred::draft PR; macOS runs when the PR is marked ready (gh pr ready)");
  // it runs before the shard check, and the reuse step (run_gate false) is untouched
  expect(steps.indexOf(deferred!)).toBeLessThan(steps.findIndex(step => step.name === "Every macOS shard passed"));
  // Evaluate the shard condition: a draft PR on the default branch skips, a ready one runs, a push never depends on the draft flag.
  const evaluate = (event: string, draft: boolean | undefined, base: string) => {
    const expression = MACOS_SHARD_IF.replace(/needs\.decision\.outputs\.run_gate == 'true'/, "true").replace(/github\.event_name/g, JSON.stringify(event)).replace(/github\.event\.pull_request\.base\.ref/g, JSON.stringify(base))
      .replace(/github\.event\.repository\.default_branch/g, JSON.stringify("main")).replace(/github\.event\.pull_request\.draft/g, String(draft)).replace(/ == /g, " === ").replace(/ != /g, " !== ");
    return Function(`return (${expression});`)() as boolean;
  };
  expect(evaluate("pull_request", true, "main")).toBe(false);
  expect(evaluate("pull_request", false, "main")).toBe(true);
  expect(evaluate("pull_request", false, "feat/x")).toBe(false); // the stacked-PR deferral stays
  expect(evaluate("push", undefined, "main")).toBe(true);
  expect(evaluate("workflow_dispatch", undefined, "main")).toBe(true);
});

test("#1307 a stacked PR defers its macOS shards and the required macOS aggregator fails for it, naming the base, the default branch and the fix", () => {
  const steps = jobs.macos!.steps;
  const deferred = steps.find(step => step.name === "macOS shards deferred for a stacked PR");
  expect(deferred?.if).toBe("needs.decision.outputs.run_gate == 'true' && github.event_name == 'pull_request' && github.event.pull_request.base.ref != github.event.repository.default_branch");
  expect(deferred?.env).toEqual({ BASE: "${{ github.event.pull_request.base.ref }}", DEFAULT: "${{ github.event.repository.default_branch }}" });
  // It runs before the shard check, so a deferred run fails with its own cause, and the reuse step (run_gate false) is untouched.
  expect(steps.indexOf(deferred!)).toBeLessThan(steps.findIndex(step => step.name === "Every macOS shard passed"));
  const run = Bun.spawnSync(["bash", "-c", deferred!.run!], { env: { ...process.env, BASE: "feat/x", DEFAULT: "main" } });
  expect(run.exitCode).toBe(1);
  const out = run.stdout.toString();
  for (const part of ["feat/x", "not main", "push a commit, or close and reopen the PR"]) expect(out).toContain(part);
  // Ubuntu and seeded legs never wait on the base.
  expect(jobs["ubuntu-shard"]!.if).toBe("needs.decision.outputs.run_gate == 'true'");
  expect(jobs["seeded-shard"]!.if).toBe("needs.decision.outputs.run_gate == 'true'");
});

test("#548 the committed per-file timings have bun's shape, name only test files, and positive whole milliseconds", () => {
  const timings = JSON.parse(readFileSync(new URL("../scripts/test-timings.json", import.meta.url), "utf8")) as { version: number; files: Record<string, number> };
  expect(timings.version).toBe(1);
  const entries = Object.entries(timings.files);
  expect(entries.length).toBeGreaterThan(300);
  for (const [file, ms] of entries) { expect(file).toMatch(/^test\/.+\.test\.ts$/); expect(Number.isInteger(ms) && ms >= 1).toBe(true); }
  // slowest first, as bun writes it: the file doubles as a slow-test report
  expect(entries.map(([, ms]) => ms)).toEqual([...entries.map(([, ms]) => ms)].sort((a, b) => b - a));
});

test("#548 bun's shard contract on the pinned Bun: every file runs in exactly one shard, with and without timings, and a file with no timing entry still runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-shard-contract-"));
  try {
    mkdirSync(join(dir, "test/nested"), { recursive: true });
    const files = Array.from({ length: 11 }, (_, index) => (index % 4 === 3 ? `test/nested/n${index}.test.ts` : `test/t${index}.test.ts`));
    for (const file of files) writeFileSync(join(dir, file), `import { test } from "bun:test";\ntest("${file}", () => {});\n`);
    // weights chosen so one file dominates, and two files have no entry at all
    const weights: Record<string, number> = { [files[0]!]: 9000, [files[1]!]: 400, [files[2]!]: 400, [files[4]!]: 50, [files[5]!]: 50 };
    writeFileSync(join(dir, "timings.json"), JSON.stringify({ version: 1, files: weights }));
    for (const withTimings of [false, true]) for (const n of [2, 3, 4]) {
      const seen: string[] = [];
      for (let index = 1; index <= n; index++) {
        const xml = join(dir, `s-${withTimings}-${n}-${index}.xml`);
        const run = Bun.spawnSync(["bun", "test", `--shard=${index}/${n}`, ...(withTimings ? ["--timings=timings.json"] : []), "--reporter=junit", `--reporter-outfile=${xml}`], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_OPTIONS: "" } });
        expect(run.exitCode).toBe(0);
        seen.push(...[...readFileSync(xml, "utf8").matchAll(/<testsuite name="(test\/[^"]+\.test\.ts)"/g)].map(match => match[1]!));
      }
      expect([...seen].sort(), `n=${n} timings=${withTimings}`).toEqual([...files].sort());
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// check.sh from a copy in a scratch repo, as test/check-lock.test.ts does: the gate holds the real repo's slot, and nothing after the first steps exists here.
function checkSh(env: Record<string, string>, ...args: string[]) {
  const repo = mkdtempSync(join(tmpdir(), "ahub-check-shard-"));
  try {
    mkdirSync(join(repo, "scripts"));
    copyFileSync(join(import.meta.dir, "../scripts/check.sh"), join(repo, "scripts/check.sh"));
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).exitCode).toBe(0);
    const run = Bun.spawnSync(["bash", "scripts/check.sh", ...args], { cwd: repo, env: { ...process.env, AHUB_CHECK_LOCK_WAIT_S: "0", AHUB_CHECK_SHARD: "", ...env } });
    return { code: run.exitCode, err: run.stderr.toString() };
  } finally { rmSync(repo, { recursive: true, force: true }); }
}

test("#548 check.sh refuses a malformed, out-of-range or --changed-combined shard before any work, with exit 2", () => {
  for (const bad of ["x", "1", "1/", "/4", "0/4", "5/4", "a/4", "1/b", "1/4/2", "01/4", "-1/4"]) {
    const run = checkSh({ AHUB_CHECK_SHARD: bad });
    expect(run.code, bad).toBe(2);
    expect(run.err, bad).toContain("AHUB_CHECK_SHARD");
    expect(run.err, bad).not.toContain("check-docs.mjs"); // refused before the first step
  }
  const combined = checkSh({ AHUB_CHECK_SHARD: "1/4" }, "--changed");
  expect(combined.code).toBe(2);
  expect(combined.err).toContain("cannot be combined");
});

/**
 * check.sh run for real against a scratch repo: every step script is a stub that logs its name, and `bun` is a fake that logs its arguments and passes, so what is asserted is which steps
 * ran, with which test arguments, and what the last line says, for each shard. progress-tee.sh and hang-watch.sh are the real ones.
 */
function runGate(env: Record<string, string>, ...args: string[]) {
  const repo = mkdtempSync(join(tmpdir(), "ahub-check-shard-run-")), log = join(repo, "steps.log"), bin = join(repo, "bin");
  try {
    mkdirSync(join(repo, "scripts")); mkdirSync(bin);
    for (const real of ["check.sh", "progress-tee.sh", "hang-watch.sh"]) copyFileSync(join(import.meta.dir, "../scripts", real), join(repo, "scripts", real));
    writeFileSync(join(repo, "scripts/test-timings.json"), JSON.stringify({ version: 1, files: {} }));
    for (const name of ["check-docs.mjs", "check-package.mjs", "check-owned-processes.mjs"]) writeFileSync(join(repo, "scripts", name), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${name}\n`)});\n`);
    writeFileSync(join(repo, "scripts/record-test-process.mjs"), "");
    writeFileSync(join(bin, "warm-git"), `#!/bin/sh\necho "warm-git $*" >> ${JSON.stringify(log)}\nexit ${env.WARM_GIT_EXIT ?? "0"}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "uname"), `#!/bin/sh\necho "\${FAKE_UNAME_S:-Linux}"\n`, { mode: 0o755 });
    // the fake bun: logs `bun <args>`; a `test` run prints one result line on stderr, which check.sh routes through its progress filter
    writeFileSync(join(bin, "bun"), `#!/bin/sh\necho "bun $*" >> ${JSON.stringify(log)}\ncase "$1" in x) echo "bun-tsc-sees NODE_OPTIONS=\${NODE_OPTIONS-unset}" >> ${JSON.stringify(log)} ;; test) echo "bun-test-sees AHUB_CHECK_SHARD=\${AHUB_CHECK_SHARD-unset}" >> ${JSON.stringify(log)}; echo "(pass) fake [1ms]" >&2 ;; esac\nexit 0\n`, { mode: 0o755 });
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).exitCode).toBe(0);
    const run = Bun.spawnSync(["bash", "scripts/check.sh", ...args], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AHUB_CHECK_LOCK_WAIT_S: "0", AHUB_CHECK_SHARD: "", AHUB_CHECK_HANG_S: "60", AHUB_CHECK_WARM_GIT: join(bin, "warm-git"), ...env } });
    const all = (() => { try { return readFileSync(log, "utf8").split("\n").filter(Boolean); } catch { return [] as string[]; } })();
    // `steps` are the commands run; `seen` are the observations the fake bun made about its environment (kept apart so the step-order tests stay about order)
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString(), steps: all.filter(line => !line.startsWith("bun-test-sees") && !line.startsWith("bun-tsc-sees")), seen: all.filter(line => line.startsWith("bun-test-sees")), tsc: all.filter(line => line.startsWith("bun-tsc-sees")) };
  } finally { rmSync(repo, { recursive: true, force: true }); }
}
const ONCE = ["check-docs.mjs", "bun x tsc --noEmit", "bun scripts/check-roles.ts", "bun scripts/inventory-hardcoded-values.ts --check", "bun scripts/unused-exports.ts --check", "bun scripts/check-import-graph.ts --check", "bun scripts/cli-output-inventory.ts --check", "bun scripts/refusal-inventory.ts --check", "bun scripts/readme-facts.ts", "bun scripts/build.mjs --check", "check-package.mjs"];

test("#1318 Darwin typecheck alone gets the measured 5120 MiB heap and preserves existing NODE_OPTIONS", () => {
  const darwin = runGate({ FAKE_UNAME_S: "Darwin", NODE_OPTIONS: "--trace-warnings" });
  expect(darwin.code).toBe(0);
  expect(darwin.tsc).toEqual(["bun-tsc-sees NODE_OPTIONS=--trace-warnings --max-old-space-size=5120"]);
  const cleanDarwin = runGate({ FAKE_UNAME_S: "Darwin", NODE_OPTIONS: "" });
  expect(cleanDarwin.code).toBe(0);
  expect(cleanDarwin.tsc).toEqual(["bun-tsc-sees NODE_OPTIONS=--max-old-space-size=5120"]);
  const linux = runGate({ FAKE_UNAME_S: "Linux", NODE_OPTIONS: "--trace-warnings" });
  expect(linux.code).toBe(0);
  expect(linux.tsc).toEqual(["bun-tsc-sees NODE_OPTIONS=--trace-warnings"]);
});

test("#548 an unsharded gate runs every step once, in order, then the whole suite, and ends `check: OK`, as before", () => {
  const run = runGate({});
  expect(run.code).toBe(0);
  expect(run.steps.filter(step => !step.startsWith("check-owned"))).toEqual(["check-docs.mjs", "bun install --frozen-lockfile", "bun x tsc --noEmit", "bun scripts/check-roles.ts", "bun scripts/inventory-hardcoded-values.ts --check", "bun scripts/unused-exports.ts --check", "bun scripts/check-import-graph.ts --check", "bun scripts/cli-output-inventory.ts --check", "bun scripts/refusal-inventory.ts --check", "bun scripts/readme-facts.ts", "bun scripts/build.mjs --check", "check-package.mjs", "bun test --timeout 20000"]);
  expect(run.out).toContain("check: OK");
  expect(run.out).not.toContain("shard");
});

test("#548 shard 1 runs the once-only steps and its slice of the suite on the committed timings; its last line names the shard", () => {
  const run = runGate({ AHUB_CHECK_SHARD: "1/4" });
  expect(run.code).toBe(0);
  const steps = run.steps.filter(step => !step.startsWith("check-owned"));
  expect(steps).toEqual(["check-docs.mjs", "bun install --frozen-lockfile", "bun x tsc --noEmit", "bun scripts/check-roles.ts", "bun scripts/inventory-hardcoded-values.ts --check", "bun scripts/unused-exports.ts --check", "bun scripts/check-import-graph.ts --check", "bun scripts/cli-output-inventory.ts --check", "bun scripts/refusal-inventory.ts --check", "bun scripts/readme-facts.ts", "bun scripts/build.mjs --check", "check-package.mjs", "warm-git --version", "bun test --timeout 20000 --shard=1/4 --timings=scripts/test-timings.json"]);
  expect(run.out.trim().split("\n").at(-1)).toBe("check: OK (shard 1/4)");
});

for (const index of [2, 3, 4]) test(`#548 shard ${index} installs and tests its slice and runs none of the once-only steps`, () => {
  const run = runGate({ AHUB_CHECK_SHARD: `${index}/4` });
  expect(run.code).toBe(0);
  const steps = run.steps.filter(step => !step.startsWith("check-owned"));
  expect(steps).toEqual(["bun install --frozen-lockfile", "warm-git --version", `bun test --timeout 20000 --shard=${index}/4 --timings=scripts/test-timings.json`]);
  for (const once of ONCE) expect(steps).not.toContain(once);
  expect(run.out.trim().split("\n").at(-1)).toBe(`check: OK (shard ${index}/4)`);
});

test("#548 across the four shards each once-only step runs exactly once", () => {
  const all = [1, 2, 3, 4].flatMap(index => runGate({ AHUB_CHECK_SHARD: `${index}/4` }).steps);
  for (const once of ONCE) expect(all.filter(step => step === once), once).toHaveLength(1);
});

// A shard starts the suite cold: on a fresh hosted macOS runner the first execs of the system git exceed the 1000 ms timeout several tests give it (hosted shards 3 and 4 of PR #954),
// so one unbounded exec of it runs before the tests. It is an advice, never a gate: its failure or absence does not fail the shard, and an unsharded gate does not run it.
test("#548 a shard warms the system git once before its tests, and a failing or absent warm-up never fails the shard; an unsharded gate does not warm", () => {
  for (const index of [1, 3]) { // the first (which also runs the once-only steps) and one other; shards 2 to 4 share a path and test/macos-shard.test.ts runs them all above
    const run = runGate({ AHUB_CHECK_SHARD: `${index}/4` });
    const steps = run.steps.filter(step => !step.startsWith("check-owned"));
    expect(steps.filter(step => step === "warm-git --version"), `shard ${index}`).toHaveLength(1);
    expect(steps.indexOf("warm-git --version")).toBe(steps.findIndex(step => step.startsWith("bun test")) - 1); // immediately before the tests
  }
  const failing = runGate({ AHUB_CHECK_SHARD: "2/4", WARM_GIT_EXIT: "7" });
  expect(failing.code).toBe(0);
  expect(failing.out.trim().split("\n").at(-1)).toBe("check: OK (shard 2/4)");
  const absent = runGate({ AHUB_CHECK_SHARD: "2/4", AHUB_CHECK_WARM_GIT: "/nonexistent/git" });
  expect(absent.code).toBe(0);
  expect(absent.steps.filter(step => step.startsWith("warm-git"))).toHaveLength(0);
  expect(runGate({}).steps.filter(step => step.startsWith("warm-git"))).toHaveLength(0);
}, 20_000); // five real check.sh runs against stubs: the gate's own limit (scripts/check.sh --timeout 20000), not Bun's 5 s default

// The shard belongs to check.sh: the test runner, and every scratch check.sh a test spawns with { ...process.env } (test/check-lock.test.ts), must not inherit it. Inherited, a shard other than 1
// would skip the docs step that test expects and fail, and a rebalance of the timings would turn the macOS gate red (connector review of PR #954).
test("#548 the shard is not exported to the test runner, in any shard, and the unsharded gate sees none either", () => {
  for (const index of [1, 2, 3, 4]) {
    const run = runGate({ AHUB_CHECK_SHARD: `${index}/4` });
    expect(run.code, `shard ${index}`).toBe(0);
    expect(run.seen, `shard ${index}`).toEqual(["bun-test-sees AHUB_CHECK_SHARD=unset"]);
    expect(run.out.trim().split("\n").at(-1)).toBe(`check: OK (shard ${index}/4)`); // the shard is still known to check.sh itself
  }
  expect(runGate({}).seen).toEqual(["bun-test-sees AHUB_CHECK_SHARD=unset"]);
}, 30_000);

test("#548 a scratch check.sh spawned from a test in a sharded gate runs its own steps as an unsharded gate (the check-lock case)", () => {
  // what a sharded run's test environment is: AHUB_CHECK_SHARD removed by check.sh. The scratch run below inherits that environment, so it behaves as an unsharded gate and its docs step runs.
  const inherited = checkSh({ AHUB_CHECK_SHARD: "" });
  expect(inherited.err).toContain("check-docs.mjs");
  // and the contrary, the leak this fixes: the same scratch run with the shard still in its environment skips the docs step
  const leaked = checkSh({ AHUB_CHECK_SHARD: "2/4" });
  expect(leaked.err).not.toContain("check-docs.mjs");
});

// person decision 2026-12-01, macOS shard A
// #1490 AC6: the Ubuntu leg runs six shards and the macOS leg five. The matrix, the name and the denominator agree (the generic #548 tests above read the count from the workflow), every
// file runs in exactly one of six shards, and check.sh runs the once-only steps on shard 1 of six only.
// person decision 2026-12-01, macOS shard A
test("#1490 AC6 the Ubuntu leg has six shards and the macOS leg five, with the stable aggregate names unchanged", () => {
  expect(jobs["ubuntu-shard"]!.strategy!.matrix.shard).toEqual([1, 2, 3, 4, 5, 6]);
  expect(jobs["macos-shard"]!.strategy!.matrix.shard).toEqual([1, 2, 3, 4, 5]); // person decision 2026-12-01, macOS shard A
  expect(jobs["ubuntu-shard"]!.name).toBe("check (ubuntu-latest) shard ${{ matrix.shard }}/6");
  expect(gateEnv(jobs["ubuntu-shard"]!).AHUB_CHECK_SHARD).toBe("${{ matrix.shard }}/6");
  expect(gateEnv(jobs["macos-shard"]!).AHUB_CHECK_SHARD).toBe("${{ matrix.shard }}/5"); // person decision 2026-12-01, macOS shard A
  expect(shownNames().filter(name => name.startsWith("check (ubuntu-latest) shard"))).toEqual([1, 2, 3, 4, 5, 6].map(index => `check (ubuntu-latest) shard ${index}/6`));
  expect(jobs.ubuntu!.name).toBe("check (ubuntu-latest)");
});

test("#1490 AC6 every test file runs in exactly one of six shards, and the real suite's files are partitioned by the committed timings", () => {
  const files = [...new Bun.Glob("test/**/*.test.ts").scanSync({ cwd: join(import.meta.dir, "..") })].sort();
  expect(files.length).toBeGreaterThan(300);
  const timings = JSON.parse(readFileSync(new URL("../scripts/test-timings.json", import.meta.url), "utf8")) as { files: Record<string, number> };
  // Bun's own partition on a stand-in tree with the real file names and weights (the contract test above proves it on a tree it can run): every name lands in one shard of six.
  const dir = mkdtempSync(join(tmpdir(), "ahub-shard-six-"));
  try {
    for (const file of files) { mkdirSync(join(dir, file, ".."), { recursive: true }); writeFileSync(join(dir, file), `import { test } from "bun:test";\ntest("${file}", () => {});\n`); }
    writeFileSync(join(dir, "timings.json"), JSON.stringify({ version: 1, files: Object.fromEntries(files.filter(file => timings.files[file] !== undefined).map(file => [file, timings.files[file]])) }));
    const seen: string[] = [], sizes: number[] = [];
    for (let index = 1; index <= 6; index++) {
      const xml = join(dir, `shard-${index}.xml`);
      const run = Bun.spawnSync(["bun", "test", `--shard=${index}/6`, "--timings=timings.json", "--reporter=junit", `--reporter-outfile=${xml}`], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_OPTIONS: "" } });
      expect(run.exitCode, `shard ${index}`).toBe(0);
      const these = [...readFileSync(xml, "utf8").matchAll(/<testsuite name="(test\/[^"]+\.test\.ts)"/g)].map(match => match[1]!);
      sizes.push(these.length);
      seen.push(...these);
    }
    expect([...seen].sort()).toEqual(files);
    expect(Math.min(...sizes)).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);

for (const index of [2, 3, 4, 5, 6]) test(`#1490 AC6 shard ${index}/6 installs and tests its slice and runs none of the once-only steps`, () => {
  const run = runGate({ AHUB_CHECK_SHARD: `${index}/6` });
  expect(run.code).toBe(0);
  const steps = run.steps.filter(step => !step.startsWith("check-owned"));
  expect(steps).toEqual(["bun install --frozen-lockfile", "warm-git --version", `bun test --timeout 20000 --shard=${index}/6 --timings=scripts/test-timings.json`]);
  for (const once of ONCE) expect(steps).not.toContain(once);
  expect(run.out.trim().split("\n").at(-1)).toBe(`check: OK (shard ${index}/6)`);
});

test("#1490 AC6 across the six Ubuntu shards each once-only step runs exactly once", () => {
  const all = [1, 2, 3, 4, 5, 6].flatMap(index => runGate({ AHUB_CHECK_SHARD: `${index}/6` }).steps);
  for (const once of ONCE) expect(all.filter(step => step === once), once).toHaveLength(1);
  expect(checkSh({ AHUB_CHECK_SHARD: "7/6" }).code).toBe(2); // i must be between 1 and n
}, 30_000); // seven real check.sh runs against stubs, as the #548 test above
