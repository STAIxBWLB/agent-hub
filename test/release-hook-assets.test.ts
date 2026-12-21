import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { verifyHookAssets } from "../scripts/release-hook-assets.ts";

const mac = "aarch64-apple-darwin", linux = "x86_64-unknown-linux-gnu";
const version = "0.68.0", tag = `v${version}`, commit = "a".repeat(40);
const fixtures: string[] = [];
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "ahub-release-asset-test-"));
  fixtures.push(temp);
  const root = join(temp, "assets"), staging = join(temp, "staging");
  mkdirSync(root);
  mkdirSync(staging);
  writeFileSync(join(staging, "program"), "fake hook artifact");
  const write = (target: string, overrides: Record<string, unknown> = {}, members = ["program", "manifest.json"]) => {
    const dir = join(root, `ahub-check-path-${target}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(staging, "manifest.json"), JSON.stringify({
      version, commit, target, bunVersion: Bun.version, bunRevision: Bun.revision, format: "bun-aot-no-compile-runtime", ...overrides,
    }));
    const archive = join(dir, `ahub-check-path-${tag}-${target}.tar.gz`), checksum = `${archive}.sha256`;
    const result = Bun.spawnSync(["tar", "-czf", archive, "-C", staging, ...members], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    writeFileSync(checksum, `${digest}  ${basename(archive)}\n`);
    return { dir, archive, checksum };
  };
  const darwin = write(mac), gnu = write(linux);
  // Fake the existing release step. Validation must finish before any attachment is attempted.
  const attached: string[][] = [];
  const attach = () => attached.push(verifyHookAssets(root, tag, commit));
  return { root, darwin, gnu, write, attach, attached };
}

test("release attachment accepts the two documented archive and checksum pairs (#2347)", () => {
  const f = fixture();
  f.attach();
  expect(f.attached).toEqual([[f.darwin.archive, f.darwin.checksum, f.gnu.archive, f.gnu.checksum]]);
  expect(f.attached.flat().map(path => basename(path))).toEqual([
    `ahub-check-path-${tag}-${mac}.tar.gz`, `ahub-check-path-${tag}-${mac}.tar.gz.sha256`,
    `ahub-check-path-${tag}-${linux}.tar.gz`, `ahub-check-path-${tag}-${linux}.tar.gz.sha256`,
  ]);
});

test("release attachment refuses invalid archives and checksums (#2347)", () => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => unknown]> = [
    ["missing checksum", f => rmSync(f.gnu.checksum)],
    ["corrupt archive", f => writeFileSync(f.gnu.archive, "changed after hashing")],
    ["duplicate member", f => f.write(linux, {}, ["program", "manifest.json", "program"])],
    ["unexpected manifest field", f => f.write(linux, { extra: true })],
  ];
  for (const [name, change] of cases) {
    const f = fixture();
    change(f);
    expect(() => f.attach(), name).toThrow(linux);
    expect(f.attached, name).toEqual([]);
  }
});

function assetCli(...args: string[]) {
  const script = join(import.meta.dir, "../scripts/release-hook-assets.ts");
  return Bun.spawnSync([process.execPath, script, ...args]);
}

test("invalid artifact roots name the cause and the download and verification steps (#2347)", () => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => unknown]> = [
    ["missing hook assets", f => rmSync(f.root, { recursive: true })],
    [`missing ahub-check-path-${linux}`, f => rmSync(f.gnu.dir, { recursive: true })],
    [`unexpected or duplicate artifact ahub-check-path-${linux}-copy`, f => mkdirSync(join(f.root, `ahub-check-path-${linux}-copy`))],
    ["artifact directory is not a directory", f => { rmSync(f.root, { recursive: true }); writeFileSync(f.root, "not a directory"); }],
  ];
  for (const [cause, change] of cases) {
    const f = fixture();
    change(f);
    expect(() => f.attach(), cause).toThrow(cause);
    expect(f.attached, cause).toEqual([]);
    const result = assetCli("verify", tag, commit, f.root);
    expect(result.exitCode, cause).toBe(1);
    expect(result.stdout.toString(), cause).toBe("");
    const error = result.stderr.toString();
    expect(error).toContain(cause);
    expect(error).toContain(`Rebuild or download ahub-check-path-${mac} and ahub-check-path-${linux} from the hook-assets job for ${tag} (${commit}) into a clean directory`);
    expect(error).toContain('Rerun the "Verify both hook assets" step. If npm already published, retry only GitHub release attachment.');
  }
});

test("manifest mismatches name the fields and how to recover before attachment (#2347)", () => {
  const wrongFields = {
    version: "0.67.0", commit: "b".repeat(40), target: mac,
    bunVersion: "0.0.0", bunRevision: "c".repeat(40), format: "standalone-cli",
  };
  for (const [field, value] of Object.entries(wrongFields)) {
    const f = fixture();
    f.write(linux, { [field]: value });
    expect(() => f.attach(), field).toThrow(`${linux}: manifest fields missing or mismatched: ${field}.`);
    expect(f.attached, field).toEqual([]);
  }

  const f = fixture();
  f.write(linux, { version: undefined, bunRevision: wrongFields.bunRevision });
  const result = assetCli("verify", tag, commit, f.root);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  const error = result.stderr.toString();
  expect(error).toContain(`${linux}: manifest fields missing or mismatched: version, bunRevision.`);
  expect(error).toContain(`Rebuild or replace the ${linux} archive and checksum together from ${tag} (${commit}) with Bun ${Bun.version} (${Bun.revision})`);
  expect(error).toContain('Rerun the "Verify both hook assets" step. If npm already published, retry only GitHub release attachment.');
});

test("asset CLI reports how to recover from bad release inputs and an incompatible build runner (#2347)", () => {
  const f = fixture();
  const wrongRunner = process.platform === "darwin" && process.arch === "arm64" ? linux : mac;
  const cases = [
    { args: ["verify", version, commit, f.root], cause: "invalid release tag", next: "GITHUB_REF_NAME" },
    { args: ["verify", tag, "short", f.root], cause: "invalid tag commit", next: "GITHUB_SHA" },
    { args: ["build", tag, commit, f.root, f.root, "unsupported"], cause: "invalid command or arguments", next: "Supported targets" },
    { args: ["build", tag, commit, f.root, f.root, wrongRunner], cause: `${wrongRunner}: the runner is on a different platform or architecture`, next: `Rerun the hook-assets job for ${wrongRunner} on its native runner` },
  ];
  for (const { args, cause, next } of cases) {
    const result = assetCli(...args);
    expect(result.exitCode, cause).toBe(1);
    expect(result.stdout.toString(), cause).toBe("");
    expect(result.stderr.toString()).toContain(cause);
    expect(result.stderr.toString()).toContain(next);
  }
});

test("native jobs build read-only and only established jobs publish after validation (#2347)", () => {
  type Step = { if?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  type Job = { if?: string; permissions: Record<string, string>; needs: string | string[]; steps: Step[];
    strategy?: { matrix: { include: Array<{ runner: string; target: string }> } } };
  const workflow = Bun.YAML.parse(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")) as { jobs: Record<string, Job> };
  const native = workflow.jobs["hook-assets"]!, npm = workflow.jobs.publish!, github = workflow.jobs["github-release"]!;
  const executable = workflow.jobs["build-executable"]!;
  expect(native.permissions).toEqual({ contents: "read" });
  expect(native.needs).toBe("gate");
  expect(native.strategy?.matrix.include).toEqual([{ runner: "macos-latest", target: mac }, { runner: "ubuntu-latest", target: linux }]);
  expect(native.steps.some(step => step.run?.includes("AHUB_HOOK_TAGGED_PROGRAM"))).toBe(true);
  expect(native.steps.some(step => step.with?.["bun-version-file"] === ".bun-version")).toBe(true);
  expect(npm.permissions).toEqual({ contents: "read", "id-token": "write" });
  expect(npm.needs).toEqual(["gate", "hook-assets"]);
  expect(executable.permissions).toEqual({ contents: "read" });
  expect(executable.needs).toBe("gate");
  expect(executable.strategy?.matrix.include).toEqual(native.strategy?.matrix.include);
  expect(github.needs).toEqual(["publish", "build-executable"]);
  expect(github.if).toBe("${{ !cancelled() && needs.publish.result == 'success' }}");
  const executableDownload = github.steps.find(step => step.with?.pattern === "ahub-executable-*");
  expect(executableDownload?.if).toBe("needs.build-executable.result == 'success'");
  const executableVerify = github.steps.find(step => step.run?.includes("shasum -a 256"));
  expect(executableVerify?.if).toBe("needs.build-executable.result == 'success'");
  expect(github.permissions).toEqual({ contents: "write" });
  expect(github.steps.some(step => step.with?.["merge-multiple"] === false)).toBe(true);
  const commands = github.steps.map(step => step.run ?? "").join("\n");
  expect(commands).toMatch(/release-hook-assets\.ts verify[\s\S]+gh release create.+--verify-tag/);
  expect(github.steps.find(step => step.run?.includes("release-hook-assets.ts verify"))?.env?.GH_TOKEN).toBeUndefined();
  expect(commands).not.toMatch(/npm publish|--clobber/);
  expect(Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.["id-token"] === "write").map(([name]) => name)).toEqual(["publish"]);
  expect(Object.entries(workflow.jobs).filter(([, job]) => job.permissions?.contents === "write").map(([name]) => name)).toEqual(["github-release"]);
});
