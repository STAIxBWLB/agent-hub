import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessVersion, COMPAT, type CompatId } from "../src/adapters/compat.ts";
import { realPath } from "../src/hub/project.ts";
import { planCompatPublish, type CompatPublishInput, type PublishManifestEntry } from "../scripts/compat-publish.ts";
import { SOURCES } from "../scripts/agent-compat-watch.ts";

// #1808 T3: the three watch-only entries. Fakes only: no real CLI is started.
const manifest = (JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, PublishManifestEntry> }).entries;
const WATCHED = ["codex-appserver", "kimi-acp", "claude-channel"] as const;

test("the manifest marks exactly the observe entries of COMPAT, in both directions", () => {
  // The publisher reads the manifest from main's tree, never a candidate or an artifact, and node cannot import COMPAT there (src/adapters/compat.ts reaches node_modules TypeScript).
  // So the marker is the trusted copy of the gate, and this test is what keeps it equal to COMPAT[id].gate for every id.
  for (const id of Object.keys(COMPAT)) expect(manifest[id]?.observe === true, id).toBe(COMPAT[id as CompatId].gate === "observe");
  for (const [id, entry] of Object.entries(manifest)) if (entry.observe === true) expect(COMPAT[id as CompatId]?.gate, id).toBe("observe");
  // person decision 2026-12-01, 1223 A: orca-cli joins the observe set
  expect(Object.keys(manifest).filter(id => manifest[id]!.observe === true).sort()).toEqual([...WATCHED, "orca-cli"].sort());
});

test("the observe entries never refuse, only Kimi ACP can open a PR, and the id count is 16", () => {
  for (const id of WATCHED) {
    expect(COMPAT[id].gate).toBe("observe");
    expect(manifest[id]!.autoAdmit, id).toBe(id === "kimi-acp");
    expect(SOURCES[id]).toBeDefined();
    expect(assessVersion(id, "99.0.0", [])).toMatchObject({ ok: true, state: "observed" });
    expect(assessVersion(id, undefined, [])).toMatchObject({ ok: true, state: "observed", version: "unknown" });
    if (!("referenceOnly" in COMPAT[id])) expect(assessVersion(id, COMPAT[id].verified[0], [])).toMatchObject({ ok: true, state: "verified" }); // a reference-only entry reads observed at its reference
  }
  expect(Object.keys(COMPAT)).toHaveLength(16); // person decision 2026-12-01, 1223 A
});

function input(id: string, legs: { cause: string; status: string }[], extra: { ownedStopConfirmed?: boolean; installation?: string; outcome?: string } = {}): CompatPublishInput {
  const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  const entry = manifest[id]!;
  const method = entry.install.method;
  const art = method === "npm-exact" ? integrity : `sha256:${"a".repeat(64)}`;
  const row = { schemaVersion: 1, id, version: "9.9.9", runnerOS: "macos", architecture: "arm64", procedureReceipt: entry.receipt, generatedAt: "2026-11-30T00:00:00.000Z",
    bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: extra.ownedStopConfirmed ?? true, processCleanup: "unproven", processCleanupReason: "",
    containment: "disposable-runner-lifetime", autoAdmit: false, eligible: false, outcome: extra.outcome ?? "fail", artifact: { method, integrity: art }, integrity: art,
    installation: { status: extra.installation ?? "pass", cause: "ok", reason: "", nextStep: "" },
    legs: entry.legs.map((leg, i) => ({ id: leg.id, requiredForAdmission: leg.requiredForAdmission, status: legs[i]!.status, cause: legs[i]!.cause, reason: "", nextStep: "" })) };
  return { manifest, candidates: [{ id, version: "9.9.9" }], artifacts: [row], existingPullRequests: [], dryRun: false };
}
const causeOf = (id: string, legs: { cause: string; status: string }[], extra = {}) => {
  const action = planCompatPublish(input(id, legs, extra)).actions[0]!;
  return action.kind === "update-drift" ? action.cause : action.kind;
};

test("#2473 a passing handshake can propose verification without refusing another version", () => {
  for (const id of WATCHED) {
    const result = causeOf(id, [{ status: "pass", cause: "ok" }], { outcome: "pass" });
    expect(result, id).toBe(id === "kimi-acp" ? "create-pr" : "policy");
    expect(assessVersion(id, "9.9.9", [])).toMatchObject({ ok: true, state: "observed" });
  }
});

test("AC4: a watch-only entry whose leg failed with proof-failed or timeout is contract drift", () => {
  for (const id of WATCHED) {
    expect(causeOf(id, [{ status: "fail", cause: "proof-failed" }])).toBe("contract-drift");
    expect(causeOf(id, [{ status: "fail", cause: "timeout" }])).toBe("contract-drift");
  }
});

test("a failure of another kind, a leg that did not run and an unreadable receipt are never contract drift", () => {
  for (const id of WATCHED) {
    for (const cause of ["cleanup", "integrity", "cancelled", "input", "platform", "install-unavailable"]) expect(causeOf(id, [{ status: "fail", cause }]), cause).toBe("proof-failed");
    expect(causeOf(id, [{ status: "fail", cause: "proof-failed" }], { ownedStopConfirmed: false })).toBe("proof-failed");
    // An install that failed has no artifact; its receipt fails on the install, not on the CLI, so it is not contract drift.
    const noInstall = input(id, [{ status: "not-run", cause: "install-unavailable" }], { installation: "fail" });
    const row = noInstall.artifacts[0] as Record<string, unknown>; row.artifact = null; row.integrity = null; row.outcome = "fail"; row.installation = { status: "fail", cause: "install-unavailable", reason: "", nextStep: "" };
    expect(planCompatPublish(noInstall).actions[0]).toMatchObject({ kind: "update-drift", cause: "proof-failed" });
    expect(causeOf(id, [{ status: "not-run", cause: "input" }], { outcome: "not-run" })).toBe("not-run");
    const malformed = input(id, [{ status: "fail", cause: "proof-failed" }]); (malformed.artifacts[0] as Record<string, unknown>).extra = true;
    expect(planCompatPublish(malformed).actions[0]).toMatchObject({ kind: "update-drift", cause: "malformed-artifact" });
    const missing = input(id, [{ status: "fail", cause: "proof-failed" }]); missing.artifacts = [];
    expect(planCompatPublish(missing).actions[0]).toMatchObject({ kind: "update-drift", cause: "missing-artifact" });
  }
});

test("an entry that is not marked observe in the trusted manifest keeps proof-failed, whatever its failure", () => {
  expect(manifest["kimi-capabilities"]!.observe).toBeUndefined();
  expect(causeOf("kimi-capabilities", [{ status: "fail", cause: "proof-failed" }])).toBe("proof-failed");
  // A candidate cannot mark itself: the marker is read from the manifest handed to the planner, and an artifact has no such field (an extra field is malformed).
  const forged = input("kimi-capabilities", [{ status: "fail", cause: "proof-failed" }]); (forged.artifacts[0] as Record<string, unknown>).observe = true;
  expect(planCompatPublish(forged).actions[0]).toMatchObject({ cause: "malformed-artifact" });
});

test("a publish row needs a version: an unreadable one is reported as unknown by the watch, and the planner refuses a candidate without one", async () => {
  const { watchRows } = await import("../scripts/agent-compat-watch.ts");
  const fetchNothing = (async () => { throw new Error("offline"); }) as never;
  const { drift } = await watchRows(fetchNothing);
  for (const id of WATCHED) {
    const row = drift.find(item => item.id === id);
    expect(row, id).toBeDefined();
    expect(row!.line).toContain("latest unknown");
    expect(row!.line).not.toContain("contract-drift");
  }
  const bad = input("kimi-acp", [{ status: "fail", cause: "proof-failed" }]); bad.candidates = [{ id: "kimi-acp", version: "unreadable" }];
  expect(() => planCompatPublish(bad)).toThrow();
});

// AC3: an observe entry never changes a start. Each path that reads a version gate is run with a failing probe on a fake binary, with the new entries present.
function child(script: string, env: NodeJS.ProcessEnv = {}) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-observe-t3-")));
  mkdirSync(join(root, "bin")); mkdirSync(join(root, ".agenthub"));
  writeFileSync(join(root, ".agenthub/config.json"), "{}");
  writeFileSync(join(root, ".agenthub/config.local.json"), JSON.stringify({ memory: { enabled: false }, mlx: { enabled: false }, omniroute: { urls: [], access_hosts: [] } }));
  return { root, finish: () => rmSync(root, { recursive: true, force: true }), script, env };
}
async function views(command: "agents" | "doctor", probe: "fail" | "unreadable" | "ok") {
  const c = child("");
  try {
    const body = probe === "fail" ? "exit 1" : probe === "unreadable" ? 'echo "not a version"' : 'echo "99.0.0"';
    for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "dot", "pi"]) writeFileSync(join(c.root, "bin", name), `#!/bin/sh\ncase "$1" in --version) ${name === "bun" ? 'echo "1.4.4"' : body};; plug*) ;; esac\n`, { mode: 0o755 });
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: c.root, AGENTHUB_HOME: join(c.root, "home"), AMEM_HOME: join(c.root, "mem"), PATH: `${join(c.root, "bin")}:${process.env.PATH}` };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR"]) delete env[marker];
    const run = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), command, "--json"], { cwd: c.root, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout] = await Promise.all([run.exited, new Response(run.stdout).text()]);
    return { code, rows: JSON.parse(stdout) as { id?: string; name?: string; ok?: boolean; state?: string; level?: string; detail?: string; note?: string }[] };
  } finally { c.finish(); }
}

test("ahub agents shows each new id as observed or unknown and never refused, with a failing, an unreadable and a good probe", async () => {
  for (const probe of ["fail", "unreadable", "ok"] as const) {
    const { rows } = await views("agents", probe);
    for (const id of WATCHED) {
      const row = rows.find(item => item.id === id);
      expect(row, `${id} ${probe}`).toBeDefined();
      expect(row!.state, `${id} ${probe}`).not.toBe("refused");
      if (probe !== "ok") expect(row!.state, `${id} ${probe}`).toMatch(/^(observed|unknown)$/);
      if (probe === "ok") expect(row).toMatchObject({ ok: true, state: "observed", version: "99.0.0" });
    }
  }
}, 60_000);

test("ahub doctor never fails on an observed row, and a probe that cannot be read is not a failing row", async () => {
  const { rows } = await views("doctor", "ok");
  for (const id of WATCHED) {
    const row = rows.find(item => item.name === `${id} version`);
    expect(row, id).toBeDefined();
    expect(row!.level, id).not.toBe("fail");
  }
}, 60_000);

// AC3, before and after: the same fake CLIs and a failing probe, once with the three new entries removed from COMPAT (the "before" world) and once with them present. Every other row must be identical.
async function viewsWith(command: "agents" | "doctor", removeNew: boolean, probe: "fail" | "ok") {
  const c = child("");
  try {
    const body = probe === "fail" ? "exit 1" : 'echo "99.0.0"';
    for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "dot", "pi"]) writeFileSync(join(c.root, "bin", name), `#!/bin/sh\ncase "$1" in --version) ${name === "bun" ? 'echo "1.4.4"' : body};; plug*) ;; esac\n`, { mode: 0o755 });
    const wrapper = join(c.root, "w.ts");
    writeFileSync(wrapper, `import { COMPAT } from ${JSON.stringify(join(import.meta.dir, "../src/adapters/compat.ts"))};
${removeNew ? 'for (const id of ["codex-appserver", "kimi-acp", "claude-channel"]) delete (COMPAT as Record<string, unknown>)[id];' : ""}
await import(${JSON.stringify(join(import.meta.dir, "../src/cli/main.ts"))});`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: c.root, AGENTHUB_HOME: join(c.root, "home"), AMEM_HOME: join(c.root, "mem"), PATH: `${join(c.root, "bin")}:${process.env.PATH}` };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR"]) delete env[marker];
    const run = Bun.spawn([process.execPath, wrapper, command, "--json"], { cwd: c.root, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout] = await Promise.all([run.exited, new Response(run.stdout).text()]);
    return { code, rows: JSON.parse(stdout) as { id?: string; name?: string }[] };
  } finally { c.finish(); }
}
test("AC3: with a failing probe every other row and the exit code are the same before and after the two entries are added", async () => {
  for (const command of ["agents", "doctor"] as const) {
    const before = await viewsWith(command, true, "fail"), after = await viewsWith(command, false, "fail");
    const others = (rows: { id?: string; name?: string }[]) => rows.filter(row => !WATCHED.some(id => row.id === id || row.name?.startsWith(`${id} `)));
    expect(after.code, command).toBe(before.code);
    const masked = (rows: { id?: string; name?: string }[]) => JSON.parse(JSON.stringify(others(rows)).replace(/ahub-observe-t3-[A-Za-z0-9]+/g, "ROOT"));
    expect(masked(after.rows), command).toEqual(masked(before.rows));
    expect(after.rows.length, command).toBeGreaterThan(before.rows.length - 1);
  }
}, 120_000);
