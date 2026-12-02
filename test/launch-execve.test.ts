import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #1778 T6a (AC6 for jcode): the wrapper replaces itself with the agent. Stub binaries only, never a live jcode. The harness is a separate Bun process that calls replaceProcess exactly as execWithEnv does.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const MODULE = join(import.meta.dir, "..", "src", "cli", "replace-process.ts");

function rig(stubBody: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ahub-execve-"))); dirs.push(dir);
  const bin = join(dir, "bin"), work = join(dir, "work"); mkdirSync(bin); mkdirSync(work);
  const stub = join(bin, "stub-agent");
  writeFileSync(stub, `#!/bin/sh\n${stubBody}\n`); chmodSync(stub, 0o755);
  const harness = join(dir, "harness.ts");
  writeFileSync(harness, `import { replaceProcess } from ${JSON.stringify(MODULE)};
const [bin, cwd, hasExecve, ...argv] = process.argv.slice(2);
console.log("WRAPPER " + process.pid);
const env = { PATH: ${JSON.stringify(bin)} + ":/usr/bin:/bin", AGENTHUB_STATE_DIR: "/state", AGENTHUB_PROJECT_DIR: "/project", KEPT: "yes" };
replaceProcess(bin, argv, env, cwd, (message) => { console.log("FAIL " + message); process.exit(9); }, hasExecve === "yes" ? undefined : false);
console.log("RETURNED");
`);
  const run = async (name: string, argv: string[] = [], hasExecve = "yes") => {
    const child = Bun.spawn([process.execPath, harness, name, work, hasExecve, ...argv], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: dir } });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    return { out, err, code: child.exitCode, signal: child.signalCode, pid: child.pid, work, stub };
  };
  return { run, stub, work, dir };
}
const field = (out: string, key: string) => out.split("\n").find(line => line.startsWith(`${key} `))?.slice(key.length + 1);

test("the process at the wrapper's pid becomes the agent, found through PATH, in the execution directory, with the spawn path's env", async () => {
  const { run } = rig(`echo "STUB $$"; echo "ARGV0 $0"; echo "ARGS $*"; echo "CWD $(pwd -P)"; echo "STATE $AGENTHUB_STATE_DIR"; echo "PROJECT $AGENTHUB_PROJECT_DIR"; echo "KEPT $KEPT"; echo "OP=\${AGENTHUB_RECOVERY_OPERATION-unset} UN=\${AGENTHUB_UNATTENDED-unset}"; echo "CMD $(ps -o command= -p $$)"`);
  const result = await run("stub-agent", ["--model", "m"]);
  expect(result.code).toBe(0);
  expect(field(result.out, "STUB")).toBe(field(result.out, "WRAPPER"));
  expect(Number(field(result.out, "STUB"))).toBe(result.pid);
  expect(result.out).not.toContain("RETURNED");
  expect(field(result.out, "ARGS")).toBe("--model m");
  expect(field(result.out, "CWD")).toBe(result.work);
  expect(field(result.out, "STATE")).toBe("/state");
  expect(field(result.out, "PROJECT")).toBe("/project");
  expect(field(result.out, "KEPT")).toBe("yes");
  expect(field(result.out, "CMD")).toContain("stub-agent");
  expect(field(result.out, "CMD")).not.toContain("replace-process");
  expect(field(result.out, "CMD")).not.toContain("harness.ts");
});

test("the agent's exit status and a terminating signal reach the caller unchanged", async () => {
  const { run } = rig(`case "$1" in term) kill -TERM $$; sleep 5;; *) exit "$1";; esac`);
  expect((await run("stub-agent", ["7"])).code).toBe(7);
  expect((await run("stub-agent", ["0"])).code).toBe(0);
  const killed = await run("stub-agent", ["term"]);
  expect(killed.signal).toBe("SIGTERM");
});

test("an absolute or relative path with a slash is resolved against the execution directory", async () => {
  const { run, stub } = rig(`echo "STUB $$"`);
  expect(field((await run(stub)).out, "STUB")).toBeDefined();
  const relative = await run("../bin/stub-agent");
  expect(relative.code).toBe(0);
  expect(field(relative.out, "STUB")).toBe(field(relative.out, "WRAPPER"));
});

test("a runtime without execve, or a program that cannot be found or run, returns so the caller spawns", async () => {
  const { run } = rig(`echo "STUB $$"`);
  const noExecve = await run("stub-agent", [], "no");
  expect(noExecve.out).toContain("RETURNED");
  expect(noExecve.out).not.toContain("STUB");
  const missing = await run("no-such-agent");
  expect(missing.out).toContain("RETURNED");
  const plain = rig(`echo x`); chmodSync(plain.stub, 0o644);
  expect((await plain.run("stub-agent")).out).toContain("RETURNED");
});

test("a failed execve is reported through fail, naming the program", async () => {
  const { run, stub } = rig(`echo x`);
  writeFileSync(stub, "not a program\n"); chmodSync(stub, 0o755);
  const result = await run("stub-agent");
  expect(result.out).toContain("FAIL cannot run stub-agent");
  expect(result.code).toBe(9);
});
