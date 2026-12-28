import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 } from "./helpers/until.ts";

// #548: both OS CI legs are shards of the full suite. The partition itself is Bun's (`bun test --shard=i/n --timings=...`); what the repository owns, and what is pinned here, is that
// the workflow keeps the names the merge gate reads, the once-only steps run exactly once, and check.sh refuses a bad shard.
// The total hang limit per shard is 1800 s on macOS and 1500 s on Ubuntu. Both stop a shard after 300 s without progress.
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

  // #2643: healthy macOS shards came close to the 25-minute limit; the job limit stays above the suite backstop to leave room for setup.
  const bounds = os === "macos" ? { hang: 1800, minutes: 35 } : { hang: 1500, minutes: 25 };
  test(`#548 #2643 every ${label} shard has a ${bounds.hang} s total and a 300 s quiet bound in a ${bounds.minutes}-minute job`, () => {
    const shard = jobs[`${os}-shard`]!;
    expect(shard["runs-on"]).toBe(`${os}-latest`);
    expect(needs(shard)).toEqual(["decision"]);
    expect(gateEnv(shard).AHUB_CHECK_HANG_S).toBe(String(bounds.hang));
    expect(gateEnv(shard).AHUB_CHECK_QUIET_S).toBe("300");
    expect(shard["timeout-minutes"]).toBe(bounds.minutes);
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
function prepareGate(env: Record<string, string | undefined>) {
  const repo = mkdtempSync(join(tmpdir(), "ahub-check-shard-run-")), log = join(repo, "steps.log"), bin = join(repo, "bin");
  mkdirSync(join(repo, "scripts")); mkdirSync(bin);
  for (const real of ["check.sh", "progress-tee.sh", "hang-watch.sh", "check-shard-runner.mjs", "process-ownership.mjs"]) copyFileSync(join(import.meta.dir, "../scripts", real), join(repo, "scripts", real));
  if (env.FAIL_SHARD_INVENTORY === "both") {
    const node = Bun.which("node");
    expect(node).toBeTruthy();
    const preload = join(repo, "inventory-failure.cjs");
    writeFileSync(preload, `
const { appendFileSync } = require("node:fs");
const childProcess = require("node:child_process");
const exec = childProcess.execFileSync;
childProcess.execFileSync = (file, args, options) => {
  if (args[0] === "-axo" && args[1] === "pid=,ppid=,pgid=,lstart=,args=") {
    appendFileSync(${JSON.stringify(join(repo, "ps-failed.txt"))}, file + ${JSON.stringify("\n")});
    throw Object.assign(new Error("fixture inventory timeout"), { code: "ETIMEDOUT" });
  }
  return exec(file, args, options);
};
require("node:module").syncBuiltinESMExports();
`);
    writeFileSync(join(bin, "node"), `#!/bin/sh
if [ "$1" = "scripts/check-shard-runner.mjs" ]; then exec ${JSON.stringify(node)} --require ${JSON.stringify(preload)} "$@"; fi
exec ${JSON.stringify(node)} "$@"
`, { mode: 0o755 });
  } else if (env.FAIL_SHARD_INVENTORY) {
    writeFileSync(join(bin, "ps"), `#!/bin/sh
if [ "$1" = "-axo" ] && [ "$2" = "pid=,ppid=,pgid=,lstart=,args=" ]; then
  echo failed >> ${JSON.stringify(join(repo, "ps-failed.txt"))}
  exit 1
fi
exec /bin/ps "$@"
`, { mode: 0o755 });
  }
  if (env.FAKE_BUN_HANG_SHARD) {
    copyFileSync(join(repo, "scripts/hang-watch.sh"), join(repo, "scripts/hang-watch-real.sh"));
    const watchdogs = JSON.stringify(join(repo, "watchdogs.txt"));
    writeFileSync(join(repo, "scripts/hang-watch.sh"), `#!/bin/sh
echo $$ >> ${watchdogs}
exec scripts/hang-watch-real.sh "$@"
`, { mode: 0o755 });
  }
  if (env.FAKE_SLOW_SAMPLE) writeFileSync(join(bin, "sample"), `#!/bin/sh
sleep 5
printf '%s\\n' 'Call graph:' 'Total number in stack' > "$4"
`, { mode: 0o755 });
  writeFileSync(join(repo, "scripts/test-timings.json"), JSON.stringify({ version: 1, files: env.FAKE_LONG_SERIAL ? { "test/one.test.ts": 1_400_000, "test/two.test.ts": 1_400_000 } : {} }));
  for (const name of ["check-docs.mjs", "check-package.mjs", "check-owned-processes.mjs"]) writeFileSync(join(repo, "scripts", name), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${name}\n`)});\n`);
  writeFileSync(join(repo, "scripts/record-test-process.mjs"), "");
  // Default to a two-file subset. The ALL fixture exercises the same path as an unmapped change.
  writeFileSync(join(repo, "scripts/changed-tests.mjs"), `${env.FAKE_SELECT_ALL ? 'console.log("ALL");' : 'console.log("test/one.test.ts");\nconsole.log("test/two.test.ts");'}\n`);
  writeFileSync(join(bin, "warm-git"), `#!/bin/sh\necho "warm-git $*" >> ${JSON.stringify(log)}\nexit ${env.WARM_GIT_EXIT ?? "0"}\n`, { mode: 0o755 });
  writeFileSync(join(bin, "uname"), `#!/bin/sh\necho "\${FAKE_UNAME_S:-Linux}"\n`, { mode: 0o755 });
  const ownedFixture = join(repo, "owned-child.test.ts");
  writeFileSync(ownedFixture, `
import { test } from "bun:test";
import { writeFileSync } from "node:fs";
test("owns a detached child", async () => {
  const child = Bun.spawn(["/bin/sleep", "10"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  writeFileSync(${JSON.stringify(join(repo, "child.pid"))}, String(child.pid));
  await child.exited;
});
`);
  if (env.FAKE_BUN_NO_REPORT) writeFileSync(join(repo, "unreported-child.cjs"), `
const { execFileSync, spawn } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const child = spawn("/bin/sleep", ["10"], { detached: true, stdio: "ignore" });
child.unref();
const pid = String(child.pid);
const started = execFileSync("/bin/ps", ["-p", pid, "-o", "lstart="], { encoding: "utf8" }).trim();
appendFileSync(process.env.AHUB_CHECK_PROCESS_LEDGER, JSON.stringify({
  kind: "owned_process", pid, pgid: pid, started, root: process.env.AHUB_CHECK_RUN_ROOT, runtime: "sleep", exclusive: true,
}) + ${JSON.stringify("\n")});
appendFileSync(${JSON.stringify(log)}, "unreported-shard-child " + pid + ${JSON.stringify("\n")});
`);
  // the fake bun: logs `bun <args>`; a `test` run prints a file header and one result line on stderr, which check.sh routes through its progress filter,
  // then the runner's own completion line. FAKE_BUN_NO_REPORT drops that line (#2399: a shard without it is not a pass), FAKE_BUN_FAIL_SHARD fails one
  // shard's slice, and FAKE_BUN_HANG_SHARD runs a real Bun fixture with a detached descendant.
  writeFileSync(join(bin, "bun"), `#!/bin/sh
echo "bun $*" >> ${JSON.stringify(log)}
case "$1" in
  check) exit "\${FAKE_AOT_EXIT:-0}" ;;
  x) echo "bun-tsc-sees NODE_OPTIONS=\${NODE_OPTIONS-unset}" >> ${JSON.stringify(log)} ;;
  test)
    echo "bun-test-sees AHUB_CHECK_SHARD=\${AHUB_CHECK_SHARD-unset}" >> ${JSON.stringify(log)}
    echo "bun-shards-sees AHUB_CHECK_SHARDS=\${AHUB_CHECK_SHARDS-unset}" >> ${JSON.stringify(log)}
    echo $$ >> ${JSON.stringify(join(repo, "runners.txt"))}
    case "\${FAKE_BUN_HANG_SHARD:-}" in
      "") ;;
      *) case "$*" in *--shard=\${FAKE_BUN_HANG_SHARD}/*) exec ${JSON.stringify(process.execPath)} test "$2" "$3" ./owned-child.test.ts ;; esac ;;
    esac
    case "\${FAKE_BUN_FAIL_SHARD:-}" in
      "") ;;
      *) case "$*" in *--shard=\${FAKE_BUN_FAIL_SHARD}/*) echo "test/fake-fail.test.ts:" >&2; echo "(fail) shard \${FAKE_BUN_FAIL_SHARD} breaks [5ms]" >&2; /bin/sleep 10 >/dev/null 2>&1 & echo "failed-shard-child $!" >> ${JSON.stringify(log)}; exit 1 ;; esac ;;
    esac
    echo "test/fake.test.ts:" >&2
    echo "(pass) fake [1ms]" >&2
    if [ -z "\${FAKE_BUN_NO_REPORT:-}" ]; then
      echo "Ran 1 test across 1 file. [1.00ms]" >&2
    else
      node ./unreported-child.cjs
    fi
    ;;
esac
exit 0
`, { mode: 0o755 });
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).exitCode).toBe(0);
  const runEnv: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AHUB_CHECK_LOCK_WAIT_S: "0", AHUB_CHECK_SHARD: undefined, AHUB_CHECK_SHARDS: "1", AHUB_CHECK_HANG_S: "60", AHUB_CHECK_WARM_GIT: join(bin, "warm-git"), ...env };
  for (const [key, value] of Object.entries(runEnv)) if (value === undefined) delete runEnv[key];
  return { repo, log, env: runEnv };
}

function runGate(env: Record<string, string | undefined>, ...args: string[]) {
  const gate = prepareGate(env);
  try {
    const run = Bun.spawnSync(["bash", "scripts/check.sh", ...args], { cwd: gate.repo, env: gate.env });
    const all = (() => { try { return readFileSync(gate.log, "utf8").split("\n").filter(Boolean); } catch { return [] as string[]; } })();
    // `steps` are the commands run; `seen`, `shards` and `tsc` are the observations the fake bun made about its environment (kept apart so the step-order tests stay about order)
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString(), steps: all.filter(line => !line.startsWith("bun-test-sees") && !line.startsWith("bun-shards-sees") && !line.startsWith("bun-tsc-sees")), seen: all.filter(line => line.startsWith("bun-test-sees")), shards: all.filter(line => line.startsWith("bun-shards-sees")), tsc: all.filter(line => line.startsWith("bun-tsc-sees")) };
  } finally { rmSync(gate.repo, { recursive: true, force: true }); }
}
const ONCE = ["check-docs.mjs", "bun x tsc --noEmit", "bun check --aot src/cli/main.js", "bun scripts/compat-source-review.ts", "bun scripts/check-roles.ts", "bun scripts/inventory-hardcoded-values.ts --check", "bun scripts/unused-exports.ts --check", "bun scripts/check-import-graph.ts --check", "bun scripts/cli-output-inventory.ts --check", "bun scripts/refusal-inventory.ts --check", "bun scripts/readme-facts.ts", "bun scripts/build.mjs --check", "check-package.mjs"];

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
  expect(run.steps.filter(step => !step.startsWith("check-owned"))).toEqual(["check-docs.mjs", "bun install --frozen-lockfile", "bun x tsc --noEmit", "bun check --aot src/cli/main.js", "bun scripts/compat-source-review.ts", "bun scripts/check-roles.ts", "bun scripts/inventory-hardcoded-values.ts --check", "bun scripts/unused-exports.ts --check", "bun scripts/check-import-graph.ts --check", "bun scripts/cli-output-inventory.ts --check", "bun scripts/refusal-inventory.ts --check", "bun scripts/readme-facts.ts", "bun scripts/build.mjs --check", "check-package.mjs", "bun test --timeout 20000"]);
  expect(run.out).toContain("check: OK");
  expect(run.out).not.toContain("shard");
});

test("#2385 an AOT diagnostic error stops the verification before tests", () => {
  const run = runGate({ FAKE_AOT_EXIT: "7" });
  expect(run.code).toBe(7);
  expect(run.err).toContain("check: FAILED step 'ahead-of-time check' (exit 7)");
  expect(run.steps.at(-1)).toBe("bun check --aot src/cli/main.js");
  expect(run.steps.some(step => step.startsWith("bun test"))).toBe(false);
});

test("#548 shard 1 runs the once-only steps and its slice of the suite on the committed timings; its last line names the shard", () => {
  const run = runGate({ AHUB_CHECK_SHARD: "1/4" });
  expect(run.code).toBe(0);
  const steps = run.steps.filter(step => !step.startsWith("check-owned"));
  expect(steps).toEqual(["check-docs.mjs", "bun install --frozen-lockfile", "bun x tsc --noEmit", "bun check --aot src/cli/main.js", "bun scripts/compat-source-review.ts", "bun scripts/check-roles.ts", "bun scripts/inventory-hardcoded-values.ts --check", "bun scripts/unused-exports.ts --check", "bun scripts/check-import-graph.ts --check", "bun scripts/cli-output-inventory.ts --check", "bun scripts/refusal-inventory.ts --check", "bun scripts/readme-facts.ts", "bun scripts/build.mjs --check", "check-package.mjs", "warm-git --version", "bun test --timeout 20000 --shard=1/4 --timings=scripts/test-timings.json"]);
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

test("#1490 AC6 every test file runs in exactly one of six shards, and the real suite's files are partitioned by the committed timings at two shards too (#2399 AC1)", () => {
  const files = [...new Bun.Glob("test/**/*.test.ts").scanSync({ cwd: join(import.meta.dir, "..") })].sort();
  expect(files.length).toBeGreaterThan(300);
  const timings = JSON.parse(readFileSync(new URL("../scripts/test-timings.json", import.meta.url), "utf8")) as { files: Record<string, number> };
  // Bun's own partition on a stand-in tree with the real file names and weights (the contract test above proves it on a tree it can run): every name lands in one shard of n,
  // for the six CI shards and for the two-way fan-out a local gate runs (#2399). Files with no weight participate too.
  const dir = mkdtempSync(join(tmpdir(), "ahub-shard-six-"));
  try {
    for (const file of files) { mkdirSync(join(dir, file, ".."), { recursive: true }); writeFileSync(join(dir, file), `import { test } from "bun:test";\ntest("${file}", () => {});\n`); }
    writeFileSync(join(dir, "timings.json"), JSON.stringify({ version: 1, files: Object.fromEntries(files.filter(file => timings.files[file] !== undefined).map(file => [file, timings.files[file]])) }));
    for (const count of [6, 2]) {
      const seen: string[] = [], sizes: number[] = [];
      for (let index = 1; index <= count; index++) {
        const xml = join(dir, `shard-${count}-${index}.xml`);
        const run = Bun.spawnSync(["bun", "test", `--shard=${index}/${count}`, "--timings=timings.json", "--reporter=junit", `--reporter-outfile=${xml}`], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_OPTIONS: "" } });
        expect(run.exitCode, `shard ${index}/${count}`).toBe(0);
        const these = [...readFileSync(xml, "utf8").matchAll(/<testsuite name="(test\/[^"]+\.test\.ts)"/g)].map(match => match[1]!);
        sizes.push(these.length);
        seen.push(...these);
      }
      expect([...seen].sort(), `${count} shards`).toEqual(files);
      expect(Math.min(...sizes), `${count} shards`).toBeGreaterThan(0);
    }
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

// #2399: a local fan-out sits inside one admitted run. The full selection is split by the committed weights (Bun's --shard over
// scripts/test-timings.json), the once-only steps and the warm-up run once, each shard gets its own directory, and the run has one verdict. Without
// an explicit fan-out the default depends on the platform (#2434).
test("#2399 a two-way fan-out runs the full suite as two weighted shards under one gate, and ends `check: OK (2 shards)`", () => {
  const run = runGate({ AHUB_CHECK_SHARDS: "2" });
  expect(run.code).toBe(0);
  const steps = run.steps.filter(step => !step.startsWith("check-owned"));
  expect(steps.filter(step => step.startsWith("bun test")).sort()).toEqual([
    "bun test --timeout 20000 --shard=1/2 --timings=scripts/test-timings.json",
    "bun test --timeout 20000 --shard=2/2 --timings=scripts/test-timings.json",
  ]);
  for (const once of ONCE) expect(steps.filter(step => step === once), once).toHaveLength(1); // one admission, one set of once-only steps
  expect(steps.filter(step => step === "warm-git --version")).toHaveLength(1); // once, before the first shard
  expect(steps.indexOf("warm-git --version")).toBe(steps.findIndex(step => step.startsWith("bun test")) - 1);
  expect(run.out.trim().split("\n").at(-1)).toBe("check: OK (2 shards)");
  for (const index of [1, 2]) expect(run.err).toContain(`check: shard ${index}/2: 1 test files, 0 failing, `);
  expect(run.out).not.toContain("check: shard "); // the per-shard report is stderr: stdout carries the one verdict
}, 20_000);

for (const [os, count] of [["Linux", 4], ["Darwin", 2]] as const) {
  for (const changed of [false, true]) {
    test(`#2434 ${os} full selection defaults to ${count} suites (changed=${changed})`, () => {
      const run = runGate({ FAKE_UNAME_S: os, AHUB_CHECK_SHARDS: undefined, FAKE_SELECT_ALL: "1" }, ...(changed ? ["--changed"] : []));
      expect(run.code).toBe(0);
      expect(run.steps.filter(step => step.startsWith("bun test")).sort()).toEqual(
        Array.from({ length: count }, (_, index) => `bun test --timeout 20000 --shard=${index + 1}/${count} --timings=scripts/test-timings.json`),
      );
      expect(run.out.trim().split("\n").at(-1)).toBe(`check: OK (${changed ? "changed, " : ""}${count} shards)`);
    });
  }
}

test("#2434 a default changed-file subset stays serial without a fan-out notice", () => {
  const run = runGate({ AHUB_CHECK_SHARDS: undefined }, "--changed");
  expect(run.code).toBe(0);
  expect(run.steps.filter(step => step.startsWith("bun test"))).toEqual(["bun test --timeout 20000 test/one.test.ts test/two.test.ts"]);
  expect(run.err).not.toContain("needs the full suite");
  expect(run.out.trim().split("\n").at(-1)).toBe("check: OK (changed)");
});

test("#2434 an explicit serial full selection requires overriding a too-short backstop", () => {
  const env = { FAKE_LONG_SERIAL: "1", AHUB_CHECK_HANG_S: undefined };
  const refused = runGate(env);
  expect(refused.code).toBe(2);
  expect(refused.err).toMatch(/AHUB_CHECK_SHARDS=1.*2800.*AHUB_CHECK_HANG_S.*2700/);
  expect(refused.steps.some(step => step.startsWith("bun test"))).toBe(false);

  const allowed = runGate({ ...env, AHUB_CHECK_HANG_S: "3000" });
  expect(allowed.code).toBe(0);
  expect(allowed.steps.filter(step => step.startsWith("bun test"))).toEqual(["bun test --timeout 20000"]);
});

test("#2399 AC1 a changed-file subset stays serial even when a fan-out is asked for", () => {
  const run = runGate({ AHUB_CHECK_SHARDS: "2" }, "--changed");
  expect(run.code).toBe(0);
  expect(run.steps.filter(step => step.startsWith("bun test"))).toEqual(["bun test --timeout 20000 test/one.test.ts test/two.test.ts"]);
  expect(run.err).toContain("needs the full suite, not 2 selected test files; running them serially");
  expect(run.out.trim().split("\n").at(-1)).toBe("check: OK (changed)");
});

for (const inventoryFailure of ["", "both"]) test(`#2399 AC2 one failing shard fails the whole run, is named and reaped${inventoryFailure ? " when both inventories fail" : ""}`, () => {
  const run = runGate({ AHUB_CHECK_SHARDS: "2", FAKE_BUN_FAIL_SHARD: "2", FAIL_SHARD_INVENTORY: inventoryFailure });
  expect(run.code).toBe(1);
  expect(run.err).toContain("check: FAILED step 'bun test' (exit 1) [shard 2/2]: 1 failing test(s), first: (fail) shard 2 breaks [5ms]");
  expect(run.err).not.toContain("[shard 1/2]: 1 failing test(s)");
  expect(run.steps.filter(step => step.startsWith("bun test"))).toHaveLength(2);
  const child = run.steps.find(line => line.startsWith("failed-shard-child "))?.split(" ")[1];
  expect(child).toMatch(/^\d+$/);
  const probe = Bun.spawnSync(["ps", "-p", child!, "-o", "stat="]);
  expect(probe.stderr.toString()).toBe("");
  expect(probe.exitCode === 1 || /^Z/.test(probe.stdout.toString().trim())).toBe(true);
  expect(run.out).not.toContain("check: OK");
}, 20_000);

test("#2399 AC2 a shard that stops printing is stopped by its own watchdog and named, and the run fails", () => {
  // A macOS stack sample can carry the watchdog past Bun's own 5 s default.
  // The fixture runner must inherit the gate's timeout and leave the watchdog in control.
  const run = runGate({ AHUB_CHECK_SHARDS: "2", FAKE_BUN_HANG_SHARD: "1", FAKE_SLOW_SAMPLE: "1", AHUB_CHECK_QUIET_S: "1", AHUB_CHECK_HANG_S: "20" });
  expect(run.code, run.err).toBe(143);
  expect(run.err).toContain("check: hang-watch: cause=quiet");
  expect(run.err).toContain("check: FAILED step 'bun test' (exit 143) [shard 1/2]: the test runner was stopped by signal 15");
  expect(run.err).toContain("check: shard 1/2: 1 test files, 0 failing, ");
  expect(run.out).not.toContain("check: OK");
}, 20_000);

for (const inventoryFailure of ["", "both"]) test(`#2399 AC2 an unreported shard fails and reaps its ledgered detached child${inventoryFailure ? " when both inventories fail" : ""}`, () => {
  const run = runGate({ AHUB_CHECK_SHARDS: "2", FAKE_BUN_NO_REPORT: "1", FAIL_SHARD_INVENTORY: inventoryFailure });
  expect(run.code).toBe(1);
  for (const index of [1, 2]) expect(run.err).toContain(`check: FAILED step 'bun test' (exit 0) [shard ${index}/2]: no completion report`);
  expect(run.err).toContain("completion report missing");
  expect(run.out).not.toContain("check: OK");
  const children = run.steps.filter(line => line.startsWith("unreported-shard-child ")).map(line => line.split(" ")[1]!);
  expect(children).toHaveLength(2);
  for (const pid of children) {
    const probe = Bun.spawnSync(["ps", "-p", pid, "-o", "stat="]);
    expect(probe.stderr.toString()).toBe("");
    expect(probe.exitCode === 1 || /^Z/.test(probe.stdout.toString().trim()), `unreported shard child ${pid} is stopped`).toBe(true);
  }
}, 20_000);

for (const inventoryFailure of ["", "path", "both"]) test(`#2399 AC2 an interrupt reaps every owned child and gives no verdict${inventoryFailure ? ` (${inventoryFailure} inventory failure)` : ""}`, async () => {
  const gate = prepareGate({ AHUB_CHECK_SHARDS: "2", FAKE_BUN_HANG_SHARD: "1", FAIL_SHARD_INVENTORY: inventoryFailure });
  const proc = Bun.spawn(["bash", "scripts/check.sh"], { cwd: gate.repo, env: gate.env, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const outside = Bun.spawn(["/bin/sleep", "19"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try {
    const read = (name: string) => {
      try { return readFileSync(join(gate.repo, name), "utf8").trim(); }
      catch { return ""; }
    };
    await untilExpectDeadlineTimeoutSleep10AsyncP1(
      () => read("runners.txt").split("\n").length === 2 &&
        read("watchdogs.txt").split("\n").length === 2 && /^\d+$/.test(read("child.pid")),
      "both runners, their watchdogs and the detached fixture child start",
    );
    const child = read("child.pid");
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(143);
    expect((await output).join("\n")).not.toContain("check: OK");
    if (inventoryFailure === "path") expect(read("ps-failed.txt")).toContain("failed");
    if (inventoryFailure === "both") expect(read("ps-failed.txt").split("\n")).toEqual(expect.arrayContaining(["ps", "/bin/ps"]));
    for (const pid of [...read("runners.txt").split("\n"), ...read("watchdogs.txt").split("\n"), child]) {
      await untilExpectDeadlineTimeoutSleep10AsyncP1(async () => {
        const probe = Bun.spawn(["ps", "-p", pid, "-o", "stat="], { stdout: "pipe", stderr: "pipe" });
        const [code, out, err] = await Promise.all([probe.exited, new Response(probe.stdout).text(), new Response(probe.stderr).text()]);
        return err === "" && (code === 1 || /^Z/.test(out.trim()));
      }, `owned process ${pid} exits after the interrupt`);
    }
    expect(outside.exitCode).toBeNull();
  } finally {
    outside.kill();
    await outside.exited;
    proc.kill("SIGTERM");
    await proc.exited;
    rmSync(gate.repo, { recursive: true, force: true });
  }
}, 20_000);

test("#2399 the fan-out count is the gate's own, never inherited by the runners it starts", () => {
  const fanout = runGate({ AHUB_CHECK_SHARDS: "2" });
  expect(fanout.code).toBe(0);
  expect(fanout.shards).toEqual(["bun-shards-sees AHUB_CHECK_SHARDS=1", "bun-shards-sees AHUB_CHECK_SHARDS=1"]);
  expect(runGate({}).shards).toEqual(["bun-shards-sees AHUB_CHECK_SHARDS=1"]);
}, 30_000);
