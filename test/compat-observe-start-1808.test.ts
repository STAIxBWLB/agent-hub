import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { readRecoveryVersionPreflight, recoveryVersionGates, type RecoveryVersionGate } from "../src/cli/recovery-version-preflight.ts";
import type { RunCommand } from "../src/cli/recovery-package.ts";
import { ADAPTERS } from "../src/adapters/registry.ts";
import { COMPAT } from "../src/adapters/compat.ts";

// #1808 T3 AC3: the start paths that could read a version gate, run through the production code with fakes and a version probe that exits 1, once with the three watch-only ids removed
// from COMPAT (before) and once with them present (after). Every start that succeeded before must still succeed and the outcomes must be equal. No vendor CLI, account or network.
const CHILD = join(import.meta.dir, "fakes/compat-observe-start-child.ts");
const WATCH = ["codex-appserver", "kimi-acp", "claude-channel"] as const;

async function child(which: string, mode: "keep" | "remove") {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-observe-start-")));
  try {
    mkdirSync(join(root, "bin"));
    for (const name of ["claude", "codex", "kimi"]) writeFileSync(join(root, "bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 }); // a version probe that exits 1
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, AGENTHUB_HOME: join(root, "home"), AMEM_HOME: join(root, "mem"), PATH: `${join(root, "bin")}:${process.env.PATH}` };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_INSTANCE_ID"]) delete env[marker];
    const run = Bun.spawn([process.execPath, CHILD, which, mode, root], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout] = await Promise.all([run.exited, new Response(run.stdout).text()]);
    const line = stdout.split("\n").find(row => row.startsWith("RESULT "));
    return { code, result: line ? JSON.parse(line.slice(7)) as Record<string, unknown> : undefined };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const which of ["kimi", "codex"] as const) {
  test(`AC3: the production ${which === "kimi" ? "Kimi headless ACP" : "Codex app-server"} start gives the same result before and after the watch-only entries, with a failing version probe`, async () => {
    const before = await child(which, "remove"), after = await child(which, "keep");
    expect(before.result, `${which} before`).toBeDefined();
    expect(after.result, `${which} after`).toBeDefined();
    expect(before.result!.ok, `${which} start succeeded before`).toBe(true);
    expect(after.result).toEqual(before.result!);
    expect(after.code).toBe(before.code);
  }, 90_000);
}

test("AC3: the Claude launch plan and its dry-run are identical before and after, with a failing version probe", async () => {
  const run = async (mode: "keep" | "remove") => {
    const root = realPath(mkdtempSync(join(tmpdir(), "ahub-observe-claude-")));
    try {
      mkdirSync(join(root, "bin")); mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/config.json"), "{}");
      writeFileSync(join(root, "bin/claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const wrapper = join(root, "w.ts");
      writeFileSync(wrapper, `import { COMPAT } from ${JSON.stringify(join(import.meta.dir, "../src/adapters/compat.ts"))};
${mode === "remove" ? 'for (const id of ["codex-appserver", "kimi-acp", "claude-channel"]) delete (COMPAT as Record<string, unknown>)[id];' : ""}
await import(${JSON.stringify(join(import.meta.dir, "../src/cli/main.ts"))});`);
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, AGENTHUB_HOME: join(root, "home"), AMEM_HOME: join(root, "mem"), PATH: `${join(root, "bin")}:${process.env.PATH}` };
      for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR"]) delete env[marker];
      const proc = Bun.spawn([process.execPath, wrapper, "claude", "--print-command"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
      const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      return { code, stdout: stdout.replaceAll(root, "ROOT").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "UUID") };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const before = await run("remove"), after = await run("keep");
  expect(after).toEqual(before);
  expect(before.code).toBe(0);
  expect(before.stdout).toContain("--dangerously-load-development-channels");
}, 60_000);

// The real recovery preflight functions with each new id as the gate: the policy and assessment commands are the real ones run by bun against the repository's compat.ts, and only the vendor probe is a fake.
type Probe = "exit" | "throw" | "garbage" | "good";
function preflight(id: (typeof WATCH)[number], probe: Probe) {
  const gate: RecoveryVersionGate = { peer: "probe-peer", compatId: id };
  const run: RunCommand = async (argv, options) => {
    if (argv[2]?.startsWith("// recovery-version-")) {
      const real = Bun.spawn(argv, { cwd: options?.cwd, env: options?.env as Record<string, string>, stdin: options?.input === undefined ? "ignore" : new Blob([options.input]), stdout: "pipe", stderr: "pipe" });
      const [code, stdout] = await Promise.all([real.exited, new Response(real.stdout).text()]);
      return { code, stdout, stderr: "" };
    }
    if (probe === "throw") throw new Error("NATIVE_EXCEPTION_CANARY");
    if (probe === "exit") return { code: 1, stdout: "", stderr: "x" };
    return { code: 0, stdout: probe === "garbage" ? "not a version\n" : "99.0.0\n", stderr: "" };
  };
  return readRecoveryVersionPreflight(join(import.meta.dir, ".."), join(import.meta.dir, ".."), [gate], { run, current: () => true });
}
for (const id of WATCH) {
  test(`AC3: the real recovery preflight accepts ${id} as an observe gate when its probe fails, throws, is unreadable or is good`, async () => {
    for (const probe of ["exit", "throw", "garbage", "good"] as const) {
      const [row] = await preflight(id, probe);
      expect(row, `${id} ${probe}`).toMatchObject({ peer: "probe-peer", compatId: id, state: "accepted" });
      expect(JSON.stringify(row)).not.toContain("NATIVE_EXCEPTION_CANARY");
    }
  }, 60_000);
}

test("AC3: the real recovery gate list never selects the watch-only ids: no adapter names one as its restoreVersionGate", () => {
  const gates = ADAPTERS.map(definition => definition.session.restoreVersionGate).filter(Boolean);
  for (const id of WATCH) expect(gates, id).not.toContain(id);
  expect(recoveryVersionGates).toBeDefined();
  for (const id of WATCH) expect(COMPAT[id].gate).toBe("observe");
});
