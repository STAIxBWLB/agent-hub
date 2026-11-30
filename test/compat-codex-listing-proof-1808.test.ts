import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCodexCapabilityProofs } from "../scripts/compat-receipts/proofs/codex-capabilities.ts";
import { runBoundedReceiptCommand } from "../scripts/compat-receipts/runner.ts";
import type { ManifestEntry, ProofContext } from "../scripts/compat-receipts/types.ts";
import { sandboxAvailable } from "../src/local/sandbox.ts";

// #1808: the skills-list-shape producer of codex-capabilities, driven ONLY by a fake executable (test/fakes/compat-receipt-codex.cjs). No real Codex, account, key, model or network
// is used. The real macOS sandbox runs the fake where it exists; a stand-in wrapper stands for a missing or ineffective sandbox. A pass shows the producer's logic, not any real Codex.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const FAKE = join(import.meta.dir, "fakes/compat-receipt-codex.cjs");
const WRAPPER = join(import.meta.dir, "fakes/compat-sandbox-wrapper.py");
const VERSION = "9.8.7";
const REAL = "/usr/bin/sandbox-exec";
const mac = sandboxAvailable();

function fixture(fault?: string, options: { version?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahub-codex-receipt-")); roots.push(root);
  const home = join(root, "home"), prefix = join(root, "prefix"), cwd = join(root, "project");
  for (const folder of [home, cwd]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const packageRoot = join(prefix, "node_modules/@openai/codex");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(packageRoot, "fixture.json"), JSON.stringify({ version: options.version ?? VERSION, fault }));
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@openai/codex", version: VERSION }));
  copyFileSync(FAKE, join(packageRoot, "agent.cjs"));
  const command = join(packageRoot, "codex");
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(Bun.which("node")!)} "$(dirname "$0")/agent.cjs" "$@"\n`, { mode: 0o755 });
  chmodSync(command, 0o755);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  for (const name of ["TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME", "CODEX_HOME"]) { const folder = join(root, name.toLowerCase()); mkdirSync(folder, { mode: 0o700 }); env[name] = folder; }
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, ManifestEntry> };
  const context: ProofContext = { id: "codex-capabilities", version: VERSION, root, home, prefix, cwd, env, signal: new AbortController().signal,
    limits: { totalMs: 30_000, installMs: 1000, legMs: 20_000, outputBytes: 1024 * 1024, artifactBytes: 1024 * 1024, expandedBytes: 2 * 1024 * 1024, archiveEntries: 10 },
    artifact: { method: "npm-exact", integrity: `sha512-${createHash("sha512").update("x").digest("base64")}`, packageRoot, command: [command] },
    entry: manifest.entries["codex-capabilities"]!, run: runBoundedReceiptCommand };
  return { context, root, dir: packageRoot };
}
const resultOf = (root: string) => JSON.parse(readFileSync(join(root, "capabilities-codex", "result.json"), "utf8"));
const PASS = { status: "pass", cause: "ok" } as const;
const real = mac ? test : test.skip;
const wrapped = (mode: string) => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-codex-wrapper-")); roots.push(dir);
  const file = join(dir, `wrapper-${mode}.py`);
  copyFileSync(WRAPPER, file); chmodSync(file, 0o755);
  return file;
};

real("a fake that matches the recorded shape passes under the real sandbox, with the control shown in the same run and no turn", async () => {
  const f = fixture();
  expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual(PASS);
  const output = resultOf(f.root);
  expect(output).toMatchObject({ status: "pass", cause: "ok", shape: "match", groupGone: true, survivor: false, promptsSent: 0, control: { outside: true, launcher: "EPERM", inbound: 0, pid: true } });
  expect(existsSync(join(f.dir, "prompt-seen.log"))).toBe(false);
  expect(Object.keys(output.counts).sort()).toEqual(["skills", "system", "user"]);
  expect(JSON.stringify(output)).not.toContain(f.root);
}, 20_000);

real("a network attempt of the candidate under the sandbox is not a pass and leaves nothing", async () => {
  const f = fixture("network");
  expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual(PASS);
}, 20_000);

test("no sandbox at the given path is not-run with cause platform, never a pass", async () => {
  const f = fixture();
  expect((await runCodexCapabilityProofs(f.context, "/nonexistent/sandbox-exec"))["skills-list-shape"]).toEqual({ status: "not-run", cause: "platform" });
}, 20_000);

test("a sandbox that lets the connection through (the control fails) is not-run, never a pass", async () => {
  const f = fixture();
  expect((await runCodexCapabilityProofs(f.context, wrapped("open")))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect(resultOf(f.root).control).toMatchObject({ launcher: "connected" });
}, 20_000);

test("a refused connection is not a permission refusal: the control proves nothing, so the leg is not-run", async () => {
  const f = fixture();
  expect((await runCodexCapabilityProofs(f.context, wrapped("refused")))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect(resultOf(f.root).control).toMatchObject({ launcher: "ECONNREFUSED" });
}, 20_000);

real("a connection that reaches the listener from the sandboxed tree makes the control fail, even when the launcher itself was refused", async () => {
  const f = fixture();
  expect((await runCodexCapabilityProofs(f.context, wrapped("leak")))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect(resultOf(f.root).control).toMatchObject({ launcher: "EPERM", pid: true, inbound: 1 });
}, 20_000);

real("a launcher whose pid is not the candidate's own process is not-run, never a pass", async () => {
  const f = fixture();
  const result = (await runCodexCapabilityProofs(f.context, wrapped("fork")))["skills-list-shape"];
  expect(result).toEqual({ status: "not-run", cause: "input" });
  expect(resultOf(f.root).control).toMatchObject({ launcher: "EPERM", pid: false });
}, 20_000);

const EXPECTED: Record<string, string> = {
  "no-fixture": "fixture-skill", "second-user": "fixture-skill", "extra-key": "skill-keys", "bad-scope": "skill-fields", "enabled-string": "skill-fields", duplicate: "duplicate",
  "fixture-elsewhere": "fixture-path", "entry-error": "entry-errors", "two-entries": "entries", "extra-result-key": "result-keys", "wrong-identity": "identity", "wrong-version": "identity", malformed: "malformed",
};
for (const [fault, shape] of Object.entries(EXPECTED)) {
  real(`${fault} is a failure named ${shape}, never a pass`, async () => {
    const f = fixture(fault);
    expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
    expect(resultOf(f.root).shape, fault).toBe(shape);
  }, 20_000);
}

real("an answer that never arrives is a timeout failure, an early exit is not-run and an oversized one a failure", async () => {
  const late = fixture("late"); late.context.limits.legMs = 18_000;
  const slow = (await runCodexCapabilityProofs(late.context, REAL))["skills-list-shape"];
  expect(slow?.status).toBe("fail");
  expect((await runCodexCapabilityProofs(fixture("exit-early").context, REAL))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect((await runCodexCapabilityProofs(fixture("oversized").context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
}, 20_000);

real("a helper of the candidate that outlives its stop is a cleanup failure, never a pass", async () => {
  const f = fixture("survivor");
  expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "cleanup" });
  for (let i = 0; i < 120; i++) { if (Bun.spawnSync(["pgrep", "-f", join(f.dir, "helper-ready")]).exitCode === 1) return; await Bun.sleep(100); }
  throw new Error("a fake helper is still running");
}, 20_000);

test("a wrong package, an artifact changed during the run and another id are refused", async () => {
  expect((await runCodexCapabilityProofs(fixture(undefined, { version: "1.2.3" }).context, WRAPPER))["skills-list-shape"]).toBeDefined();
  expect(await runCodexCapabilityProofs({ ...fixture().context, id: "kimi-capabilities" })).toEqual({});
}, 20_000);
