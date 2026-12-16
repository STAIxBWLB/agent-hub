import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore, type NoteInput } from "@staix/agent-mem";
import { processSignature } from "@staix/agent-mem/platform";
import { memoryProjectFor } from "../src/hub/memory-profile.ts";
import { gitProject } from "./fakes/git-project.ts";
import { spawnMainCli } from "./helpers/cli-spawn.ts";

const MAIN = join(import.meta.dir, "../src/cli/main.ts");
const CURRENT_AGENT_MEM_ENTRY = fileURLToPath(import.meta.resolve("@staix/agent-mem"));
const CURRENT_AGENT_MEM_ROOT = dirname(dirname(CURRENT_AGENT_MEM_ENTRY));
const N1_MODULES = join(import.meta.dir, "fixtures/release-n-1/node_modules");
const N1_HUB_MAIN = join(N1_MODULES, "@staix/agent-hub/src/cli/main.js");
const N1_AGENT_MEM_ROOT = join(N1_MODULES, "@staix/agent-mem");
const N1_AMEM = join(N1_AGENT_MEM_ROOT, "bin/amem.js");
const cleanup: string[] = [];
afterEach(() => { for (const root of cleanup.splice(0).reverse()) rmSync(root, { recursive: true, force: true }); });

interface Fixture {
  root: string;
  home: string;
  memory: string;
  hubHome: string;
  project: string;
  remote: string;
  env: Record<string, string>;
  config: string;
}

function fixture(remoteExists = true): Fixture {
  const root = mkdtempSync(join(tmpdir(), "ahub-memory-sync-2165-"));
  cleanup.push(root);
  const home = join(root, "home"), memory = join(root, "memory"), hubHome = join(root, "hub");
  const project = join(root, "project"), remote = join(root, remoteExists ? "remote.git" : "missing.git");
  for (const path of [home, memory, project]) mkdirSync(path, { mode: 0o700 });
  gitProject(project);
  if (remoteExists) {
    const result = Bun.spawnSync(["git", "init", "-q", "--bare", remote], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(`fixture remote setup failed: ${result.stderr.toString()}`);
  }
  const env = {
    HOME: home,
    AMEM_HOME: memory,
    AGENTHUB_HOME: hubHome,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    NO_COLOR: "1",
    TERM: "dumb",
  };
  const config = join(memory, "amem.config.json");
  writeFileSync(config, `${JSON.stringify({ privateRemotes: [remote], piiPatterns: ["DECLINED_CANARY"] })}\n`, { mode: 0o600 });
  return { root, home, memory, hubHome, project, remote, env, config };
}

function seed(f: Fixture, notes: readonly NoteInput[]): void {
  const project = memoryProjectFor(f.project, { home: f.memory });
  const store = new MemoryStore({ memoryDir: f.memory, deferPromotions: true });
  try { for (const note of notes) store.note({ ...note, project }); }
  finally { store.close(); }
}

const note = (text: string, scope: "project" | "shared" = "project"): NoteInput => ({
  op: "note", project: "fixture", scope, tier: "long", kind: "finding", peer: "person", source: "person", text, about: [],
});

async function run(command: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs = 8000) {
  const child = Bun.spawn([process.execPath, command, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); await child.exited; }
}

async function amem(f: Fixture, bin: string, args: string[]): Promise<string> {
  const result = await run(bin, args, f.project, f.env, 7000);
  if (result.code !== 0) throw new Error(`synthetic amem setup failed: ${result.stderr}`);
  return result.stdout;
}

function fakeWriter(root: string): string {
  const writer = join(root, "synthetic-writer-root");
  for (const dir of [writer, join(writer, "src"), join(writer, "bin")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(writer, "package.json"), `${JSON.stringify({ name: "@staix/agent-mem", version: "0.22.0" })}\n`, { mode: 0o600 });
  writeFileSync(join(writer, "src/index.ts"), "// synthetic writer\n", { mode: 0o600 });
  writeFileSync(join(writer, "bin/amem.js"), "// synthetic writer\n", { mode: 0o700 });
  return writer;
}

async function activePlacement(f: Fixture, bin: string, writerRoot: string): Promise<string> {
  await amem(f, bin, ["migrate", "--shards", "--apply", "--json"]);
  await amem(f, bin, ["migrate", "--public-prune-view", "--apply", "--json"]);
  writeFileSync(join(f.memory, "formats.json"), `${JSON.stringify([{ surface: "home", minReader: "0.21.0", since: "2026-11-06" }])}\n`, { mode: 0o600 });
  const extra = fakeWriter(f.root);
  await amem(f, bin, ["migrate", "--sync-placement", "--apply", "--writer-root", writerRoot, "--writer-root", extra, "--json"]);
  return extra;
}

async function ahub(f: Fixture, args: string[], timeoutMs = 8000) {
  return spawnMainCli(args, { cwd: f.project, env: f.env }, timeoutMs);
}

test("the source CLI attests each active placement sync and exits nonzero on a changed writer", async () => {
  const f = fixture();
  seed(f, [note("allowed synthetic project fact"), note("allowed synthetic shared fact", "shared")]);
  const extra = await activePlacement(f, join(CURRENT_AGENT_MEM_ROOT, "bin/amem.js"), CURRENT_AGENT_MEM_ROOT);
  const policy = readFileSync(f.config);

  const success = await ahub(f, ["memory", "sync", "--remote", f.remote, "--json"]);
  expect(success.code, success.stderr).toBe(0);
  expect(JSON.parse(success.stdout)).toMatchObject({ ok: true, pushed: true });
  const textSuccess = await ahub(f, ["memory", "sync", "--remote", f.remote]);
  expect(textSuccess.code, textSuccess.stderr).toBe(0);
  expect(textSuccess.stdout).toContain("synced:");

  writeFileSync(join(extra, "src/index.ts"), "// changed synthetic writer\n", { mode: 0o600 });
  const refusedJson = await ahub(f, ["memory", "sync", "--remote", f.remote, "--json"]);
  expect(refusedJson.code).toBe(1);
  const refused = JSON.parse(refusedJson.stdout) as Record<string, unknown>;
  expect(refused).toMatchObject({ ok: false, writerRefusal: { category: "declared writer", causeClass: "changed" } });
  expect(refused.error).toContain("amem migrate --sync-placement --dry-run");
  expect(JSON.stringify(refused)).not.toContain(extra);
  const refusedText = await ahub(f, ["memory", "sync", "--remote", f.remote]);
  expect(refusedText.code).toBe(1);
  expect(refusedText.stderr).toContain("writer attestation refused: declared writer, changed");
  expect(refusedText.stderr).toContain("amem migrate --sync-placement --dry-run");
  expect(refusedText.stderr).not.toContain(extra);

  rmSync(extra, { recursive: true });
  const missingJson = await ahub(f, ["memory", "sync", "--remote", f.remote, "--json"]);
  expect(missingJson.code).toBe(1);
  expect(JSON.parse(missingJson.stdout)).toMatchObject({ ok: false, writerRefusal: { category: "declared writer", causeClass: "unavailable" } });
  expect(missingJson.stdout).not.toContain(extra);
  const missingText = await ahub(f, ["memory", "sync", "--remote", f.remote]);
  expect(missingText.code).toBe(1);
  expect(missingText.stderr).toContain("writer attestation refused: declared writer, unavailable");
  expect(missingText.stderr).not.toContain(extra);
  expect(readFileSync(f.config)).toEqual(policy);
});

test("declined and transport-failed JSON and text syncs return nonzero without changing policy", async () => {
  const declined = fixture();
  seed(declined, [note("DECLINED_CANARY_SECRET")]);
  const policy = readFileSync(declined.config);
  const declinedJson = await ahub(declined, ["memory", "sync", "--remote", declined.remote, "--json"]);
  expect(declinedJson.code).toBe(1);
  expect(JSON.parse(declinedJson.stdout)).toMatchObject({ ok: false, pushed: false });
  expect(declinedJson.stdout).not.toContain("DECLINED_CANARY_SECRET");
  const declinedText = await ahub(declined, ["memory", "sync", "--remote", declined.remote]);
  expect(declinedText.code).toBe(1);
  expect(declinedText.stderr).toContain("configured privacy policy declines");
  expect(declinedText.stderr).not.toContain("DECLINED_CANARY_SECRET");
  expect(readFileSync(declined.config)).toEqual(policy);

  const failed = fixture(false);
  seed(failed, [note("safe synthetic fact")]);
  const failedPolicy = readFileSync(failed.config);
  const failedJson = await ahub(failed, ["memory", "sync", "--remote", failed.remote, "--json"]);
  expect(failedJson.code).toBe(1);
  expect(JSON.parse(failedJson.stdout)).toMatchObject({ ok: false, pushed: false });
  const failedText = await ahub(failed, ["memory", "sync", "--remote", failed.remote]);
  expect(failedText.code).toBe(1);
  expect(failedText.stderr).toContain("fetch failed");
  expect(readFileSync(failed.config)).toEqual(failedPolicy);
});

test("a successful busy skip keeps exit status zero in JSON and text", async () => {
  const f = fixture();
  seed(f, [note("busy skip synthetic fact"), note("busy skip shared fact", "shared")]);
  await activePlacement(f, join(CURRENT_AGENT_MEM_ROOT, "bin/amem.js"), CURRENT_AGENT_MEM_ROOT);
  const syncRoot = join(f.memory, "shard-sync-placement");
  const syncLock = join(syncRoot, "sync.lock");
  mkdirSync(syncRoot, { recursive: true, mode: 0o700 });
  const policy = readFileSync(f.config);
  const signature = processSignature(process.pid);
  expect(signature).toBeTruthy();
  writeFileSync(syncLock, JSON.stringify({ pid: process.pid, signature, token: "synthetic-live-owner" }), { mode: 0o600 });
  try {
    const skippedJson = await ahub(f, ["memory", "sync", "--remote", f.remote, "--json"]);
    expect(skippedJson.code, skippedJson.stderr).toBe(0);
    expect(JSON.parse(skippedJson.stdout)).toMatchObject({ ok: true, skipped: "busy" });
    const skippedText = await ahub(f, ["memory", "sync", "--remote", f.remote]);
    expect(skippedText.code, skippedText.stderr).toBe(0);
    expect(skippedText.stdout).toContain("sync skipped: another placement pass holds a lock");
    expect(readFileSync(f.config)).toEqual(policy);
  } finally {
    rmSync(syncLock, { force: true });
  }
});

test.skipIf(!existsSync(N1_HUB_MAIN) || !existsSync(N1_AMEM))("the published N-1 CLI, which carries the #2179 fix since 0.64.0, completes the active placement sync", async () => {
  const f = fixture();
  seed(f, [note("N-1 synthetic project fact"), note("N-1 synthetic shared fact", "shared")]);
  await activePlacement(f, N1_AMEM, N1_AGENT_MEM_ROOT);
  // The published CLI runs the whole publication without the source's later lookup savings, so it gets a longer deadline.
  // Worst case: three 7 s amem setup children plus the 20 s sync child stay inside the 60 s test timeout, so cleanup never races a live child.
  const n1 = await run(N1_HUB_MAIN, ["memory", "sync", "--remote", f.remote, "--json"], f.project, f.env, 20000);
  expect(n1.code, n1.stderr).toBe(0);
  expect(JSON.parse(n1.stdout)).toMatchObject({ ok: true, pushed: true });
}, 60000);
