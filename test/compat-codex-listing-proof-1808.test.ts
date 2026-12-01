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

function fixture(fault?: string, options: { version?: string; port?: number; packageVersion?: string; packageName?: string; id?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ahub-codex-receipt-")); roots.push(root);
  const home = join(root, "home"), prefix = join(root, "prefix"), cwd = join(root, "project");
  for (const folder of [home, cwd]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const packageRoot = join(prefix, "node_modules/@openai/codex");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(packageRoot, "fixture.json"), JSON.stringify({ version: options.version ?? VERSION, fault, port: options.port }));
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: options.packageName ?? "@openai/codex", version: options.packageVersion ?? VERSION }));
  copyFileSync(FAKE, join(packageRoot, "agent.cjs"));
  const command = join(packageRoot, "codex");
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(Bun.which("node")!)} "$(dirname "$0")/agent.cjs" "$@"\n`, { mode: 0o755 });
  chmodSync(command, 0o755);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  for (const name of ["TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME", "CODEX_HOME"]) { const folder = join(root, name.toLowerCase()); mkdirSync(folder, { mode: 0o700 }); env[name] = folder; }
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, ManifestEntry> };
  const context: ProofContext = { id: (options.id ?? "codex-capabilities") as ProofContext["id"], version: VERSION, root, home, prefix, cwd, env, signal: new AbortController().signal,
    limits: { totalMs: 30_000, installMs: 1000, legMs: 20_000, outputBytes: 1024 * 1024, artifactBytes: 1024 * 1024, expandedBytes: 2 * 1024 * 1024, archiveEntries: 10 },
    artifact: { method: "npm-exact", integrity: `sha512-${createHash("sha512").update("x").digest("base64")}`, packageRoot, command: [command] },
    entry: manifest.entries[options.id ?? "codex-capabilities"]!, run: runBoundedReceiptCommand };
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

real("a network attempt of the sandboxed candidate is blocked with a permission refusal and reaches no listener; the leg can still pass because blocked attempts are not logged", async () => {
  let connections = 0;
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open() { connections++; }, data() {}, close() {} } });
  try {
    const f = fixture("network", { port: listener.port });
    expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual(PASS);
    const note = JSON.parse(readFileSync(join(f.root, "capabilities-codex", "work", "codex-home", "net-result.json"), "utf8"));
    expect(note.code).toBe("EPERM");
    await Bun.sleep(200);
    expect(connections).toBe(0);
  } finally { listener.stop(true); }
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
  "fixture-elsewhere": "fixture-path", "fixture-dotdot": "fixture-path", "fixture-other": "fixture-path", "wrong-cwd": "entry-cwd", "entry-error": "entry-errors", "two-entries": "entries", "extra-result-key": "result-keys", "wrong-identity": "identity", "wrong-version": "identity", malformed: "malformed",
};
for (const [fault, shape] of Object.entries(EXPECTED)) {
  real(`${fault} is a failure named ${shape}, never a pass`, async () => {
    const f = fixture(fault);
    expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
    expect(resultOf(f.root).shape, fault).toBe(shape);
  }, 20_000);
}

real("an answer that never arrives is a timeout failure", async () => {
  const late = fixture("late"); late.context.limits.legMs = 18_000;
  expect((await runCodexCapabilityProofs(late.context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "timeout" });
}, 20_000);

real("an exit before any answer is not-run, an exit after a valid answer is a failure, and oversized output is a failure", async () => {
  expect((await runCodexCapabilityProofs(fixture("exit-early").context, REAL))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect((await runCodexCapabilityProofs(fixture("exit-after-init").context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect((await runCodexCapabilityProofs(fixture("exit-before-listing").context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect((await runCodexCapabilityProofs(fixture("oversized").context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
}, 20_000);

real("only a response to a request we sent counts as an answer: an unrelated id or a server request then an exit is not-run, and a server request with our id first changes nothing", async () => {
  expect((await runCodexCapabilityProofs(fixture("unrelated-then-exit").context, REAL))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect((await runCodexCapabilityProofs(fixture("request-then-exit").context, REAL))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect((await runCodexCapabilityProofs(fixture("request-first").context, REAL))["skills-list-shape"]).toEqual(PASS);
  expect((await runCodexCapabilityProofs(fixture("request-with-result-first").context, REAL))["skills-list-shape"]).toEqual(PASS); // a message with a method is never the response, whatever else it carries
  expect((await runCodexCapabilityProofs(fixture("both-then-exit").context, REAL))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" }); // result and error together is no response
}, 20_000);

real("a symlinked temp root that still names the fixture file is accepted", async () => {
  const f = fixture("fixture-via-link");
  expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual(PASS);
}, 20_000);

const helperMark = (root: string) => `${root.split("/").pop()}/capabilities-codex/work/codex-home/helper-ready`;
const helperStatus = (root: string): "alive" | "gone" => {
  const run = Bun.spawnSync(["pgrep", "-f", helperMark(root)]);
  if (run.exitCode === 0) return "alive";
  if (run.exitCode === 1) return "gone";
  throw new Error(`pgrep failed with status ${run.exitCode}`);
};
real("a helper of the candidate that outlives its stop is a cleanup failure, never a pass", async () => {
  const f = fixture("survivor");
  expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "cleanup" });
  expect(helperStatus(f.root)).toBe("alive");
  for (let i = 0; i < 120; i++) { if (helperStatus(f.root) === "gone") return; await Bun.sleep(100); }
  throw new Error("a fake helper is still running");
}, 20_000);

const faulted = (fault: string) => (f: ReturnType<typeof fixture>) => {
  const inner = f.context.run;
  f.context.run = async (argv, options) => inner([argv[0]!, join(import.meta.dir, "fakes/compat-driver-fault.py"), argv[argv.length - 2]!, argv[argv.length - 1]!, fault], options);
  return f;
};
real("a refused outside connection and a sandbox tool that cannot start are not-run, never a failure of the candidate", async () => {
  for (const fault of ["refuse-outside", "popen-fails"]) {
    const f = faulted(fault)(fixture());
    expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"], fault).toEqual({ status: "not-run", cause: "input" });
  }
}, 20_000);

real("a write that fails after a valid answer is a failure of the candidate, and an outside connection that was never made leaves the control unproved (not-run)", async () => {
  expect((await runCodexCapabilityProofs(faulted("write-fails")(fixture()).context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "proof-failed" });
  const quiet = faulted("outside-silent")(fixture());
  expect((await runCodexCapabilityProofs(quiet.context, REAL))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect(resultOf(quiet.root).control.outside).toBe(false);
}, 20_000);

test("the report wait is bounded by the rpc limit, not by its own 8 s: a launcher that never reports ends the leg within the reserve", async () => {
  const f = fixture(); f.context.limits.legMs = 15_000; // rpcSeconds is then 1
  const started = Date.now();
  expect((await runCodexCapabilityProofs(f.context, wrapped("hang")))["skills-list-shape"]).toEqual({ status: "not-run", cause: "input" });
  expect(Date.now() - started).toBeLessThan(5000);
}, 20_000);

real("after the reap a PermissionError is not shown gone yet: it keeps probing, only a lookup failure is gone, and PermissionError throughout is a cleanup failure", async () => {
  expect((await runCodexCapabilityProofs(faulted("perm-then-gone")(fixture()).context, REAL))["skills-list-shape"]).toEqual(PASS);
  expect((await runCodexCapabilityProofs(faulted("perm-always")(fixture()).context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "cleanup" });
}, 20_000);

test("a package of another name is refused before anything starts", async () => {
  const f = fixture(undefined, { packageName: "@other/codex" });
  expect((await runCodexCapabilityProofs(f.context, WRAPPER))["skills-list-shape"]).toEqual({ status: "fail", cause: "integrity" });
  expect(existsSync(join(f.root, "capabilities-codex"))).toBe(false);
}, 20_000);

test("a package.json with another version is refused before anything starts", async () => {
  const f = fixture(undefined, { packageVersion: "1.2.3" });
  expect((await runCodexCapabilityProofs(f.context, WRAPPER))["skills-list-shape"]).toEqual({ status: "fail", cause: "integrity" });
  expect(existsSync(join(f.root, "capabilities-codex"))).toBe(false);
}, 20_000);

real("an artifact changed during the run is an integrity failure", async () => {
  const f = fixture();
  const inner = f.context.run, target = join(f.dir, "package.json");
  f.context.run = async (argv, options) => { const out = await inner(argv, options); writeFileSync(target, readFileSync(target, "utf8") + " "); return out; };
  expect((await runCodexCapabilityProofs(f.context, REAL))["skills-list-shape"]).toEqual({ status: "fail", cause: "integrity" });
}, 20_000);

test("another id has no producer here", async () => {
  expect(await runCodexCapabilityProofs({ ...fixture().context, id: "kimi-capabilities" })).toEqual({});
}, 20_000);

// codex-appserver (#1808 T3): the same candidate, sandbox and control as the listing leg, with the handshake only: it never sends `initialized` or `skills/list` and compares the exact version in userAgent.
const shake = async (fault?: string) => {
  const f = fixture(fault, { id: "codex-appserver" });
  return { result: (await runCodexCapabilityProofs(f.context, REAL))["appserver-handshake"], f };
};
real("codex-appserver: the handshake passes under the real sandbox with the control shown, and compares no listing", async () => {
  const { result, f } = await shake();
  expect(result).toEqual(PASS);
  expect(resultOf(f.root)).toMatchObject({ status: "pass", counts: {}, control: { outside: true, launcher: "EPERM", inbound: 0, pid: true } });
}, 20_000);

real("codex-appserver: a wrong listing still passes, a wrong version or identity fails, and the control rules hold", async () => {
  expect((await shake("extra-key")).result).toEqual(PASS);
  expect((await shake("wrong-version")).result).toEqual({ status: "fail", cause: "proof-failed" });
  expect((await shake("wrong-identity")).result).toEqual({ status: "fail", cause: "proof-failed" });
  expect((await shake("exit-early")).result).toEqual({ status: "not-run", cause: "input" });
  const open = fixture(undefined, { id: "codex-appserver" });
  expect((await runCodexCapabilityProofs(open.context, wrapped("open")))["appserver-handshake"]).toEqual({ status: "not-run", cause: "input" });
}, 20_000);

real("codex-appserver: the handshake sends exactly initialize and nothing else: no initialized, no skills/list, no thread", async () => {
  const f = fixture(undefined, { id: "codex-appserver" });
  expect((await runCodexCapabilityProofs(f.context, REAL))["appserver-handshake"]).toEqual(PASS);
  const record = readFileSync(join(f.root, "capabilities-codex", "work", "codex-home", "methods.log"), "utf8").trim().split("\n"); // read after the run: the candidate is gone once the leg returned
  expect(record).toEqual(["initialize"]);
}, 20_000);

real("a non-integer id (true, 1.0) or a server request before the real answer is skipped, in both modes", async () => {
  for (const id of ["codex-capabilities", "codex-appserver"]) {
    const leg = id === "codex-appserver" ? "appserver-handshake" : "skills-list-shape";
    for (const fault of ["bool-first", "float-first", "request-first"]) expect((await runCodexCapabilityProofs(fixture(fault, { id }).context, REAL))[leg], `${id} ${fault}`).toEqual(PASS);
  }
}, 40_000);
