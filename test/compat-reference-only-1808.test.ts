import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { assessVersion, COMPAT, describe, referenceOnlyProblems, type CompatPolicy } from "../src/adapters/compat.ts";
import { watchRows } from "../scripts/agent-compat-watch.ts";
import { patchCompatSource, readCompatVerified } from "../scripts/compat-publish-files.ts";
import { readFileSync } from "node:fs";

// #1808: `claude-channel` keeps one install reference in `verified` that no leg proved. Fakes only: no real CLI, account or network.
const ID = "claude-channel" as const;
const REFERENCE = COMPAT[ID].verified[0]!;

test("the entry is reference-only on an observe gate, and a reference-only entry on any other gate is refused", () => {
  expect(COMPAT[ID]).toMatchObject({ gate: "observe", referenceOnly: true, verified: ["2.1.332"] });
  expect(referenceOnlyProblems(COMPAT)).toEqual([]);
  const base = COMPAT[ID] as CompatPolicy;
  for (const gate of ["contract", "isolation"] as const) expect(referenceOnlyProblems({ bad: { ...base, gate } }), gate).toEqual(["bad"]);
  expect(referenceOnlyProblems({ ok: base, other: { ...base, referenceOnly: undefined, gate: "contract" } })).toEqual([]);
});

test("assessVersion says observed at the reference and at any other version, never verified, and the note names the reference", () => {
  for (const version of [REFERENCE, "2.1.333", "9.9.9", "1.0.0"]) {
    const verdict = assessVersion(ID, version, []);
    expect(verdict, version).toMatchObject({ ok: true, state: "observed", version });
    expect(verdict.ok && verdict.note, version).toContain(`is only a reference version, not verified`);
    expect(verdict.ok && verdict.note, version).toContain(REFERENCE);
  }
  expect(assessVersion(ID, undefined, [])).toMatchObject({ ok: true, state: "observed", version: "unknown" });
});

test("describe prints the reference as not verified, and a normal entry still prints verified", () => {
  expect(describe(ID)).toBe("reference 2.1.332 (not verified)");
  expect(describe(ID)).not.toContain("verified 2.1.332");
  expect(describe("kimi-capabilities")).toBe("verified 2.3.2, 2.9.0, 2.10.0");
});

function fetchServing(version: string): typeof fetch {
  return ((url: string) => Promise.resolve({ json: async () => (String(url).includes("anthropic-ai/claude-code") ? { version } : { version: "0.0.1" }) })) as unknown as typeof fetch;
}
test("the daily watch: the reference as the latest version is settled, a newer one is ahead", async () => {
  const settled = await watchRows(fetchServing(REFERENCE));
  expect(settled.verified).toContain(ID);
  expect(settled.ahead.find(row => row.id === ID)).toBeUndefined();
  expect(settled.drift.find(row => row.id === ID)).toBeUndefined();
  const newer = await watchRows(fetchServing("2.1.400"));
  expect(newer.verified).not.toContain(ID);
  expect(newer.ahead).toContainEqual({ id: ID, version: "2.1.400" });
  const row = newer.drift.find(item => item.id === ID);
  expect(row?.line).toContain("reference 2.1.332 (not verified)");
  expect(row?.line).not.toContain("verified 2.1.332");
  const unreadable = await watchRows((() => Promise.reject(new Error("offline"))) as unknown as typeof fetch);
  expect(unreadable.verified).not.toContain(ID);
});

test("the publisher never adds a version to a reference-only entry and leaves a normal entry patchable", () => {
  const source = readFileSync(join(import.meta.dir, "../src/adapters/compat.ts"), "utf8");
  expect(readCompatVerified(source, ID)).toEqual(["2.1.332"]);
  const receipt = "docs/verification/2026-11-07-candidate-9.8.7.md";
  expect(() => patchCompatSource(source, ID, "9.8.7", receipt)).toThrow("compat publish file input invalid");
  expect(patchCompatSource(source, ID, "2.1.332", receipt)).toContain(receipt); // the reference itself is no addition
  expect(readCompatVerified(patchCompatSource(source, "kimi-capabilities", "9.8.7", receipt), "kimi-capabilities")).toEqual(["2.3.2", "2.9.0", "2.10.0", "9.8.7"]);
});

// The real commands, with a fake claude at the reference version: nothing prints the reference as verified.
async function view(command: "agents" | "doctor") {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-reference-only-")));
  try {
    mkdirSync(join(root, "bin")); mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/config.json"), "{}");
    writeFileSync(join(root, ".agenthub/config.local.json"), JSON.stringify({ memory: { enabled: false }, mlx: { enabled: false }, omniroute: { urls: [], access_hosts: [] } }));
    for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "dot", "pi"]) writeFileSync(join(root, "bin", name), `#!/bin/sh\ncase "$1" in --version) ${name === "bun" ? 'echo "1.4.4"' : name === "claude" ? 'echo "2.1.332 (Claude Code)"' : 'echo "99.0.0"'};; plug*) ;; esac\n`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, AGENTHUB_HOME: join(root, "home"), AMEM_HOME: join(root, "mem"), PATH: `${join(root, "bin")}:${process.env.PATH}` };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR"]) delete env[marker];
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), command, "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [, stdout] = await Promise.all([run.exited, new Response(run.stdout).text()]);
    return JSON.parse(stdout) as { id?: string; name?: string; state?: string; policy?: string; detail?: string; note?: string }[];
  } finally { rmSync(root, { recursive: true, force: true }); }
}
test("ahub agents and ahub doctor never print the reference as verified", async () => {
  const agents = await view("agents");
  const row = agents.find(item => item.id === ID);
  expect(row).toMatchObject({ state: "observed", version: "2.1.332", policy: "reference 2.1.332 (not verified)" });
  expect(JSON.stringify(agents)).not.toContain("verified 2.1.332");
  const doctor = await view("doctor");
  expect(JSON.stringify(doctor)).not.toContain("verified 2.1.332");
  expect(JSON.stringify(doctor)).toContain("claude-channel version");
}, 60_000);

// AC1 is no longer a step of scripts/check.sh (a new step ages the unchanged step-list tests of test/macos-shard.test.ts): this test runs the same script against the real repository.
test("no native CLI version constant lives outside the version table: scripts/check-compat-single-source.ts exits 0 on the real repository", async () => {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/check-compat-single-source.ts")], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
  expect(code, `exit ${code}\n${stdout}\n${stderr}`).toBe(0);
  expect(stdout).toContain("compat single source: OK");
});
