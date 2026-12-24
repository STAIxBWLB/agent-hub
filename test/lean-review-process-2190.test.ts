import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processTable } from "../src/hub/child-process.ts";
import { CodeFacts } from "../src/hub/code-facts.ts";
import { realPath } from "../src/hub/project.ts";
import { gitProject } from "./fakes/git-project.ts";

const unavailable = { state: "unknown", provider: "alean" } as const;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });

function fixture(options: { local?: "directory" | "target"; timeoutMs?: number } = {}) {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-lean-process-")));
  const repo = join(home, "repo"), bin = join(home, "bin"), log = join(home, "calls");
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  const facts = new CodeFacts({ env, timeoutMs: options.timeoutMs });
  cleanup.push(async () => { await facts.close(); rmSync(home, { recursive: true, force: true }); });
  mkdirSync(repo);
  gitProject(repo);
  const target = join(options.local === "target" ? repo : home, "suite");
  if (options.local === "directory") symlinkSync(repo, bin);
  else mkdirSync(bin);
  symlinkSync(target, join(bin, "alean"));
  const base = "a".repeat(40), head = "b".repeat(40);
  function install(name: string) {
    const answer = {
      v: 1, kind: "lean.facts", status: "known", root: repo, base, head, engine: "native 0.5.0", floor: true,
      query: { verb: "pr-context", arg: base, scope: "changed-lines" },
      skipped: { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 },
      symbols: [{ name, kind: "fn", path: "a.ts", line: 1, end_line: 1, ambiguous: false }],
    };
    const staged = join(home, "next");
    writeFileSync(staged, `#!/bin/sh
set -eu
if [ "$1" = --warm ]; then exit 0; fi
echo "$1" >> "$HOME/calls"
if [ "$1" = --version ]; then echo 'alean 0.5.0'; exit 0; fi
if [ -p "$HOME/gate" ]; then
  echo $$ > "$HOME/pid"
  read -r token < "$HOME/gate"
fi
cat <<'JSON'
${JSON.stringify(answer)}
JSON
`, { mode: 0o755 });
    renameSync(staged, target);
    // Warm the exact executable outside CodeFacts' deadline on macOS.
    expect(Bun.spawnSync([target, "--warm"], { env, cwd: repo }).exitCode).toBe(0);
  }
  install("before");
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  let selection: Awaited<ReturnType<CodeFacts["selectLeanVersion"]>>;
  const read = (policy: Parameters<CodeFacts["changedSymbolsLean"]>[5] = {}) =>
    facts.changedSymbolsLean(repo, repo, base, head, ["a.ts"], { binding: "task-1", selection, ...policy });
  return { home, install, calls, read, select: async () => (selection = await facts.selectLeanVersion(repo, head)) };
}

for (const local of ["directory", "target"] as const) {
  test(`alean refuses a repository-local ${local} behind an external PATH alias before the version probe`, async () => {
    const f = fixture({ local });
    expect(await f.read()).toEqual(unavailable);
    expect(f.calls()).toEqual([]);
  });
}

test("alean revalidates the Suite target and task binding on the same review range", async () => {
  const f = fixture();
  expect(await f.read()).toMatchObject({ state: "known", value: [{ name: "before" }] });
  f.install("after");
  expect(await f.read()).toMatchObject({ state: "known", value: [{ name: "after" }] });
  expect((await f.read({ binding: "task-2" })).state).toBe("known");
  expect(f.calls().filter(call => call === "facts")).toHaveLength(3);
}, 20_000);

for (const stage of ["--version", "facts"]) {
  test(`alean discards a binding revoked during ${stage} and retries without a stale cache hit`, async () => {
    const f = fixture();
    // The fake records its call before returning a valid response. No scheduler race.
    expect(await f.read({ current: () => !f.calls().includes(stage) })).toEqual(unavailable);
    const interrupted = stage === "--version" ? ["--version"] : ["--version", "facts"];
    expect(f.calls()).toEqual(interrupted);
    expect((await f.read()).state).toBe("known");
    expect(f.calls()).toEqual([...interrupted, "--version", "facts"]);
  }, 20_000);
}

test("alean rechecks privacy and metadata policy before returning a cached result", async () => {
  const f = fixture();
  expect((await f.select())?.version).toBe("0.5.0");              // #2485: only a call that follows a selected version is cached
  expect((await f.read()).state).toBe("known");
  let current = true;
  const pending = f.read({ current: () => current });
  current = false;
  expect(await pending).toEqual(unavailable);
  expect(f.calls()).toEqual(["--version", "--version", "facts"]);
  const screened = await f.read({ allowed: text => !text.includes("before") });
  expect(JSON.stringify(screened)).not.toContain("before");
}, 20_000);

test("alean's configured deadline stops a blocked provider before returning unknown", async () => {
  // #559 measured 1.4 s to reach the child marker under load. The warmed shell blocks on a FIFO with no writer.
  const f = fixture({ timeoutMs: 2_000 });
  expect(Bun.spawnSync(["mkfifo", join(f.home, "gate")]).exitCode).toBe(0);
  expect(await f.read()).toEqual(unavailable);
  const pid = Number(readFileSync(join(f.home, "pid"), "utf8"));
  expect(pid).toBeGreaterThan(1);
  expect(processTable()?.some(row => row.pid === pid)).toBe(false);
}, 20_000);
