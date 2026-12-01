import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launcherChannelArguments, runClaudeChannelProofs } from "../scripts/compat-receipts/proofs/claude-channel.ts";
import { runBoundedReceiptCommand } from "../scripts/compat-receipts/runner.ts";
import type { ManifestEntry, ProofContext } from "../scripts/compat-receipts/types.ts";
import { sandboxAvailable } from "../src/local/sandbox.ts";

// #1808 T3: the channel-flag-parse leg of claude-channel, driven ONLY by a fake executable (test/fakes/compat-receipt-claude-channel.cjs). No real Claude, account, key or network.
// The real macOS sandbox runs the fake where it exists. A pass shows the producer's logic, not any real Claude, and no real parse error is recorded.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const FAKE = join(import.meta.dir, "fakes/compat-receipt-claude-channel.cjs");
const WRAPPER = join(import.meta.dir, "fakes/compat-sandbox-wrapper.py");
const VERSION = "9.8.7";
const REAL = "/usr/bin/sandbox-exec";
const LEG = "channel-flag-parse";
const mac = sandboxAvailable();
const real = mac ? test : test.skip;

function fixture(fault?: string, options: { legMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahub-claude-channel-")); roots.push(root);
  const home = join(root, "home"), prefix = join(root, "prefix"), cwd = join(root, "project");
  for (const folder of [home, cwd]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const packageRoot = join(prefix, "node_modules/@anthropic-ai/claude-code");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(packageRoot, "fixture.json"), JSON.stringify({ fault }));
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: VERSION }));
  copyFileSync(FAKE, join(packageRoot, "agent.cjs"));
  const command = join(packageRoot, "claude");
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(Bun.which("node")!)} "$(dirname "$0")/agent.cjs" "$@"\n`, { mode: 0o755 });
  chmodSync(command, 0o755);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  for (const name of ["TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME", "CLAUDE_CONFIG_DIR"]) { const folder = join(root, name.toLowerCase()); mkdirSync(folder, { mode: 0o700 }); env[name] = folder; }
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, ManifestEntry> };
  const context: ProofContext = { id: "claude-channel", version: VERSION, root, home, prefix, cwd, env, signal: new AbortController().signal,
    limits: { totalMs: 60_000, installMs: 1000, legMs: options.legMs ?? 30_000, outputBytes: 1024 * 1024, artifactBytes: 1024 * 1024, expandedBytes: 2 * 1024 * 1024, archiveEntries: 10 },
    artifact: { method: "npm-exact", integrity: `sha512-${createHash("sha512").update("x").digest("base64")}`, packageRoot, command: [command] },
    entry: manifest.entries["claude-channel"]!, run: runBoundedReceiptCommand };
  return { context, root, dir: packageRoot };
}
const resultOf = (root: string) => JSON.parse(readFileSync(join(root, "capabilities-claude-channel", "result.json"), "utf8"));
const NOT_RUN = { status: "not-run", cause: "input" } as const;
const wrapped = (mode: string) => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-claude-wrapper-")); roots.push(dir);
  const file = join(dir, `wrapper-${mode}.py`);
  copyFileSync(WRAPPER, file); chmodSync(file, 0o755);
  return file;
};
const leg = async (fault?: string, options: { legMs?: number } = {}) => { const f = fixture(fault, options); return { f, got: (await runClaudeChannelProofs(f.context, REAL))[LEG] }; };

test("the channel flag and value come from the launcher's own source", async () => {
  expect(await launcherChannelArguments()).toEqual(["--dangerously-load-development-channels", "plugin:agent-hub@agent-hub"]);
});

real("a parser that names the first unknown option only passes all three runs, with the control shown and nothing but codes in the result", async () => {
  const { f, got } = await leg();
  expect(got).toEqual({ status: "pass", cause: "ok" });
  const output = resultOf(f.root);
  expect(output).toMatchObject({ status: "pass", cause: "ok", promptsSent: 0, groupGone: true, survivor: false, runs: { "first-only": "pass", single: "pass", channel: "pass" } });
  expect(JSON.stringify(output)).not.toMatch(/--zq|unknown option|plugin:agent-hub/);
}, 40_000);

real("a parser that reports only the last unknown option fails control (i): not-run, never a pass", async () => {
  expect((await leg("last-only")).got).toEqual(NOT_RUN);
}, 40_000);

real("a parser that reports all unknown options fails control (i): not-run", async () => {
  expect((await leg("all")).got).toEqual(NOT_RUN);
}, 40_000);

real("an error that names the channel flag fails the leg, because both controls passed", async () => {
  const { f, got } = await leg("names-flag");
  expect(got).toEqual({ status: "fail", cause: "proof-failed" });
  expect(resultOf(f.root).runs).toEqual({ "first-only": "pass", single: "pass", channel: "names-flag" });
}, 40_000);

real("a zero exit is not-run", async () => { expect((await leg("zero-exit")).got).toEqual(NOT_RUN); }, 40_000);
real("a parser that passes the first control but names nothing for a single invalid option is not-run: control (ii)", async () => { expect((await leg("needs-two")).got).toEqual(NOT_RUN); }, 40_000);
real("a second name glued to letters is not that name: tokens are whole", async () => { expect((await leg("glued-second")).got).toEqual({ status: "pass", cause: "ok" }); }, 40_000);
real("neither option named is not-run", async () => { expect((await leg("silent")).got).toEqual(NOT_RUN); }, 40_000);

real("a start that hangs is not-run once the bound passes, and its group is stopped", async () => {
  const { f, got } = await leg("hang", { legMs: 16_000 });
  expect(got).toEqual(NOT_RUN);
  expect(resultOf(f.root)).toMatchObject({ groupGone: true, survivor: false, runs: { "first-only": "timeout" } });
}, 40_000);

real("a longer name that contains the channel flag is not the channel flag: whole tokens only", async () => {
  expect((await leg("flag-substring")).got).toEqual({ status: "pass", cause: "ok" });
}, 40_000);

real("a name that only extends the second option is not the second option: whole tokens only", async () => {
  expect((await leg("suffix-second")).got).toEqual({ status: "pass", cause: "ok" });
}, 40_000);

real("oversized output is not-run", async () => { expect((await leg("oversized")).got).toEqual(NOT_RUN); }, 40_000);

real("a helper that outlives its stop is a cleanup failure, never a pass", async () => {
  const { got } = await leg("survivor");
  expect(got).toEqual({ status: "fail", cause: "cleanup" });
  await Bun.sleep(9000); // the fake helper ends by itself
}, 60_000);

real("a failed network control is not-run: no sandbox, a refusal that is not a permission refusal, a hung launcher", async () => {
  for (const mode of ["open", "refused", "hang"]) {
    const f = fixture();
    expect((await runClaudeChannelProofs(f.context, wrapped(mode)))[LEG], mode).toEqual(NOT_RUN);
  }
}, 120_000);

test("an id other than claude-channel runs nothing", async () => {
  expect(await runClaudeChannelProofs({ ...fixture().context, id: "pi" })).toEqual({});
});

real("a wrong package version fails as integrity before anything runs (needs the real sandbox)", async () => {
  const f = fixture();
  writeFileSync(join(f.dir, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "1.0.0" }));
  expect((await runClaudeChannelProofs(f.context, REAL))[LEG]).toEqual({ status: "fail", cause: "integrity" });
});
