import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore, realPath, type NoteInput } from "@staix/agent-mem";
import { memoryProjectFor } from "../src/hub/memory-profile.ts";
import { gitProject } from "./fakes/git-project.ts";
import { spawnMainCli } from "./helpers/cli-spawn.ts";
import { memorySyncNextStep } from "../src/hub/memory-sync-state.ts";

const CURRENT_AMEM = join(dirname(dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem")))), "bin/amem.js");
const CURRENT_WRITER = dirname(dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem"))));
const N1_AMEM = join(import.meta.dir, "fixtures/release-n-1/node_modules/@staix/agent-mem/bin/amem.js");
const N1_WRITER = dirname(dirname(N1_AMEM));
const cleanup: string[] = [];
afterEach(() => { for (const root of cleanup.splice(0).reverse()) rmSync(root, { recursive: true, force: true }); });

interface Fixture {
  root: string;
  home: string;
  memory: string;
  hubHome: string;
  project: string;
  projects: string[];
  remote: string;
  env: Record<string, string>;
  config: string;
}

function fixture(): Fixture {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-memory-sync-2166-cli-")));
  cleanup.push(root);
  const home = join(root, "home"), memory = join(root, "memory"), hubHome = join(root, "hub");
  const projects = [join(root, "project"), join(root, "project-two"), join(root, "project-three")], project = projects[0]!, remote = join(root, "remote.git");
  const testBin = join(root, "bin");
  for (const path of [home, memory, testBin, ...projects]) mkdirSync(path, { mode: 0o700 });
  for (const path of projects) gitProject(path);
  const remoteSetup = Bun.spawnSync(["git", "init", "-q", "--bare", remote], { stdout: "pipe", stderr: "pipe" });
  if (remoteSetup.exitCode !== 0) throw new Error(`synthetic remote setup failed: ${remoteSetup.stderr.toString()}`);
  // Isolate writer discovery only. Process identities, including the gate's ownership ledger, must be real.
  writeFileSync(join(testBin, "ps"), `#!/bin/sh
if [ "$*" = "-axo pid=,args=" ]; then exit 0; fi
PATH=/usr/bin:/bin exec ps "$@"
`, { mode: 0o700 });
  const env = { HOME: home, AMEM_HOME: memory, AGENTHUB_HOME: hubHome, PATH: `${testBin}:/usr/bin:/bin`, NO_COLOR: "1", TERM: "dumb" };
  const config = join(memory, "amem.config.json");
  writeFileSync(config, `${JSON.stringify({ privateRemotes: [remote] })}\n`, { mode: 0o600 });
  return { root, home, memory, hubHome, project, projects, remote, env, config };
}

const note = (text: string, scope: "project" | "shared" = "project"): NoteInput => ({
  op: "note", project: "fixture", scope, tier: "long", kind: "finding", peer: "person", source: "person", text, about: [],
});

function seed(f: Fixture, notes: readonly NoteInput[]): void {
  const store = new MemoryStore({ memoryDir: f.memory, deferPromotions: true });
  try {
    for (const item of notes) {
      const projects = item.scope === "shared" ? [f.project] : f.projects;
      for (const path of projects) store.note({ ...item, project: memoryProjectFor(path, { home: f.memory }) });
    }
  }
  finally { store.close(); }
}

async function run(command: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs = 8_000) {
  const child = Bun.spawn([process.execPath, command, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  } finally { clearTimeout(timer); await child.exited; }
}

async function amem(f: Fixture, bin: string, args: string[]): Promise<string> {
  const result = await run(bin, args, f.project, f.env, 7_000);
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
  writeFileSync(join(f.memory, "formats.json"), `${JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }])}\n`, { mode: 0o600 });
  const extra = fakeWriter(f.root);
  await amem(f, bin, ["migrate", "--sync-placement", "--apply", "--writer-root", writerRoot, "--writer-root", extra, "--json"]);
  return extra;
}

function shellQuote(value: string): string { return `'${value.replaceAll("'", `'\\''`)}'`; }

function installFirstPushWriterChange(f: Fixture, extraWriter: string): string {
  const marker = join(f.root, "first-push-seen");
  const source = join(extraWriter, "src/index.ts");
  const hook = join(f.remote, "hooks/pre-receive");
  writeFileSync(hook, `#!/bin/sh\nset -eu\nif [ ! -e ${shellQuote(marker)} ]; then\n  : > ${shellQuote(marker)}\n  printf '\\n// writer changed after first publication\\n' >> ${shellQuote(source)}\nfi\n`, { mode: 0o700 });
  chmodSync(hook, 0o700);
  return marker;
}

function treeDigest(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string, prefix = "") => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), relative = prefix ? `${prefix}/${name}` : name, stat = lstatSync(path);
      if (stat.isSymbolicLink()) hash.update(`link:${relative}:${readlinkSync(path)}\n`);
      else if (stat.isDirectory()) { hash.update(`dir:${relative}\n`); walk(path, relative); }
      else if (stat.isFile()) hash.update(`file:${relative}:${createHash("sha256").update(readFileSync(path)).digest("hex")}\n`);
      else hash.update(`other:${relative}\n`);
    }
  };
  walk(root);
  return hash.digest("hex");
}

function remoteRefs(f: Fixture): string {
  const result = Bun.spawnSync(["git", "--git-dir", f.remote, "for-each-ref", "--format=%(refname) %(objectname)"], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`synthetic remote ref read failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

async function recoveryDryRun(f: Fixture, amemBin: string, writerRoot: string): Promise<void> {
  seed(f, [note("safe synthetic project record"), note("safe synthetic shared record", "shared")]);
  const extra = await activePlacement(f, amemBin, writerRoot);
  writeFileSync(join(extra, "src/index.ts"), "// changed synthetic writer after activation\n", { mode: 0o600 });
  const beforeHome = treeDigest(f.memory), beforeRefs = remoteRefs(f);
  const preview = await run(amemBin, ["migrate", "--sync-placement", "--dry-run"], f.project, f.env);
  expect(preview.code).toBe(0);
  expect(preview.stdout).toContain("sync placement: dry-run");
  expect(preview.stdout).toContain('"matches": false');
  expect(preview.stdout).toContain('"recoveryReady": true');
  expect(preview.stdout).toContain('"sequence": 0');
  expect(treeDigest(f.memory)).toBe(beforeHome);
  expect(remoteRefs(f)).toBe(beforeRefs);
  const result = await run(amemBin, ["migrate", "--sync-placement", "--dry-run", "--writer-root", writerRoot, "--writer-root", extra, "--json"], f.project, f.env);
  expect(result.code, result.stderr).toBe(0);
  const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(receipt).toMatchObject({ mode: "dry-run", active: true, renewalSupported: true, forwardOnly: true, recoveryReady: true });
  expect(memorySyncNextStep("writer")).toContain("amem migrate --sync-placement --dry-run");
  if (typeof receipt.applyCommand === "string") {
    expect(receipt.applyCommand).toContain("amem migrate --sync-placement --apply");
    expect(receipt.applyCommand).toContain(writerRoot);
    expect(receipt.applyCommand).toContain(extra);
  } else {
    expect(amemBin).toBe(N1_AMEM);
    expect(receipt).toMatchObject({ writers: { changedCategory: "declared writer", complete: true, matches: false, missingCategories: [] } });
  }
  expect(treeDigest(f.memory)).toBe(beforeHome);
  expect(remoteRefs(f)).toBe(beforeRefs);
}

test("current agent-mem recovery dry-run reports a renewal command without activating or publishing", async () => {
  const f = fixture();
  await recoveryDryRun(f, CURRENT_AMEM, CURRENT_WRITER);
});

test.skipIf(!existsSync(N1_AMEM))("N-1 agent-mem recovery dry-run diagnoses a changed writer without activating or publishing", async () => {
  const f = fixture();
  await recoveryDryRun(f, N1_AMEM, N1_WRITER);
});

async function runMidPassRefusal(json: boolean): Promise<{ f: Fixture; result: Awaited<ReturnType<typeof spawnMainCli>>; refsBefore: string; refsAfter: string }> {
  const f = fixture();
  seed(f, [note("SYNTHETIC-PARTIAL-PUBLICATION-CANARY", "shared"), note("safe project publication")]);
  const extra = await activePlacement(f, CURRENT_AMEM, CURRENT_WRITER);
  const marker = installFirstPushWriterChange(f, extra);
  const source = join(extra, "src/index.ts");
  const refsBefore = remoteRefs(f);
  // The real CLI verifies each writer and invokes Git for each batch. Keep its deadline inside the test budget.
  const result = await spawnMainCli(["memory", "sync", "--remote", f.remote, ...(json ? ["--json"] : [])],
    { cwd: f.project, env: f.env }, 30_000);
  expect(existsSync(marker), `first publication hook was not reached (CLI exit ${result.code})`).toBe(true);
  expect(readFileSync(source, "utf8")).toContain("writer changed after first publication");
  return { f, result, refsBefore, refsAfter: remoteRefs(f) };
}

test("JSON memory sync keeps safe progress when writer attestation refuses after a publication", async () => {
  const { f, result, refsBefore, refsAfter } = await runMidPassRefusal(true);
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
  expect(refsAfter).not.toBe(refsBefore);
  expect(refsAfter.trim()).not.toBe("");
  const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(receipt).toMatchObject({ ok: false, pushed: true, mayHavePublished: true,
    writerRefusal: { category: "declared writer", causeClass: "changed" },
    progress: { pushed: true, mayHavePublished: true } });
  expect(receipt.error).toContain("some data may already have been published");
  if (typeof receipt.entries !== "number") throw new Error("safe receipt entries count is missing");
  expect(receipt.entries).toBeGreaterThan(0);
  expect((receipt.progress as { entries?: number }).entries).toBe(receipt.entries);
  const visible = `${result.stdout}\n${result.stderr}`;
  expect(visible).not.toContain(f.root);
  expect(visible).not.toContain("SYNTHETIC-PARTIAL-PUBLICATION-CANARY");
  expect(visible).not.toContain("realm ");
}, 60_000);

test("text memory sync exits nonzero and safely warns that earlier data may have published", async () => {
  const { f, result, refsBefore, refsAfter } = await runMidPassRefusal(false);
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
  expect(refsAfter).not.toBe(refsBefore);
  expect(refsAfter.trim()).not.toBe("");
  expect(result.stderr).toContain("writer attestation refused: declared writer, changed");
  expect(result.stderr).toContain("some data may already have been published");
  expect(result.stderr).toContain("inspect sync status before retrying");
  expect(`${result.stdout}\n${result.stderr}`).not.toContain(f.root);
  expect(`${result.stdout}\n${result.stderr}`).not.toContain("SYNTHETIC-PARTIAL-PUBLICATION-CANARY");
  expect(`${result.stdout}\n${result.stderr}`).not.toContain("realm ");
}, 60_000);
