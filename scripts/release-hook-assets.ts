import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { hookProgramPath } from "../src/cli/hook-program.ts";

const targets = ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"] as const;
type Target = (typeof targets)[number];
type Release = { version: string; commit: string };
const format = "bun-aot-no-compile-runtime";
const retryAttachment = 'Rerun the "Verify both hook assets" step. If npm already published, retry only GitHub release attachment.';

function releaseRef(tag: string, commit: string): Release {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(tag))
    throw new Error("invalid release tag. Pass the existing v-prefixed package tag from GITHUB_REF_NAME.");
  if (!/^[0-9a-f]{40}$/.test(commit))
    throw new Error("invalid tag commit. Pass the full lowercase commit for that tag from GITHUB_SHA.");
  if (Bun.semver.order(Bun.version, "1.5.0") < 0 || !Bun.revision)
    throw new Error("hook assets require a Bun build with a revision and version 1.5.0 or later. Use the tagged checkout's .bun-version and rerun.");
  return { version: tag.slice(1), commit };
}

function targetDirectory(target: Target): string {
  return `ahub-check-path-${target}`;
}

function manifest(release: Release, target: Target) {
  return { ...release, target, bunVersion: Bun.version, bunRevision: Bun.revision, format };
}

function assetPaths(release: Release, target: Target, root: string) {
  const dir = join(root, targetDirectory(target));
  const archive = join(dir, `ahub-check-path-v${release.version}-${target}.tar.gz`);
  return { dir, archive, checksum: `${archive}.sha256` };
}

function requireEntries(directory: string, expected: readonly string[]): void {
  if (!lstatSync(directory).isDirectory()) throw new Error("artifact directory is not a directory");
  const names = readdirSync(directory);
  const missing = expected.filter(name => !names.includes(name));
  const extra = names.filter(name => !expected.includes(name));
  if (missing.length) throw new Error(`missing ${missing.join(", ")}`);
  if (extra.length) throw new Error(`unexpected or duplicate artifact ${extra.join(", ")}`);
}

function requireFile(path: string): void {
  if (!lstatSync(path).isFile()) throw new Error(`${basename(path)} is not a regular file`);
}

function checksumLine(archive: string): string {
  const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
  return `${digest}  ${basename(archive)}\n`;
}

function tar(args: string[]): Buffer {
  const result = Bun.spawnSync(["tar", ...args], { env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C" }, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("tar could not read or write the hook archive");
  return result.stdout;
}

function verifyAsset(release: Release, target: Target, root: string): string[] {
  try {
    const { dir, archive, checksum } = assetPaths(release, target, root);
    requireEntries(dir, [basename(archive), basename(checksum)]);
    requireFile(archive);
    requireFile(checksum);
    if (readFileSync(checksum, "utf8") !== checksumLine(archive)) throw new Error("SHA-256 checksum or archive name does not match");
    const members = tar(["-tzf", archive]).toString().replace(/\n$/, "").split("\n").sort();
    const types = tar(["-tvzf", archive]).toString().replace(/\n$/, "").split("\n");
    if (members.length !== 2 || members[0] !== "manifest.json" || members[1] !== "program" ||
        types.length !== members.length || !types.every(line => line.startsWith("-"))) throw new Error("expected exactly one regular program and one regular manifest.json");
    const manifestJson = tar(["-xOzf", archive, "manifest.json"]).toString();
    let actual: Record<string, unknown> | null;
    try {
      actual = JSON.parse(manifestJson);
    } catch {
      throw new Error("manifest.json is not valid JSON");
    }
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) throw new Error("manifest.json must be a JSON object");
    const expected = Object.entries(manifest(release, target));
    const mismatched = expected.filter(([field, value]) => actual[field] !== value).map(([field]) => field);
    if (mismatched.length) throw new Error(`manifest fields missing or mismatched: ${mismatched.join(", ")}`);
    if (Object.keys(actual).length !== expected.length) throw new Error("manifest.json has unexpected fields");
    return [archive, checksum];
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`${target}: ${cause}. Rebuild or replace the ${target} archive and checksum together ` +
      `from v${release.version} (${release.commit}) with Bun ${Bun.version} (${Bun.revision}). ${retryAttachment}`);
  }
}

/** Return the only files the release job can attach, after validating both independent artifacts. */
export function verifyHookAssets(root: string, tag: string, commit: string): string[] {
  const release = releaseRef(tag, commit);
  const artifactNames = targets.map(targetDirectory);
  try {
    if (!existsSync(root)) throw new Error(`missing hook assets for ${targets.join(" and ")}`);
    requireEntries(root, artifactNames);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`${cause}. Rebuild or download ${artifactNames.join(" and ")} from the hook-assets job ` +
      `for ${tag} (${commit}) into a clean directory with one subdirectory per artifact. ${retryAttachment}`);
  }
  return targets.flatMap(target => verifyAsset(release, target, root));
}

function nativeTarget(): Target | undefined {
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  if (process.platform === "linux" && process.arch === "x64") return "x86_64-unknown-linux-gnu";
}

async function buildHookAsset(install: string, root: string, tag: string, commit: string, target: Target): Promise<string> {
  const release = releaseRef(tag, commit);
  if (nativeTarget() !== target) throw new Error(`${target}: the runner is on a different platform or architecture`);
  const installed = join(install, "node_modules", "@staix", "agent-hub");
  const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  if (pkg.name !== "@staix/agent-hub" || pkg.version !== release.version || existsSync(join(installed, ".git")) || existsSync(join(installed, "node_modules")))
    throw new Error(`${target}: expected the tagged package installed with hoisted dependencies`);

  const { realPath } = await import("../src/hub/project.ts");
  const scratch = realPath(mkdtempSync(join(tmpdir(), "ahub-release-hook-")));
  try {
    const producer = join(scratch, "installed-package"), home = join(scratch, "home");
    cpSync(installed, producer, { recursive: true });
    symlinkSync(join(install, "node_modules"), join(producer, "node_modules"));
    mkdirSync(home, { mode: 0o700 });
    const env = { PATH: process.env.PATH, HOME: home, AGENTHUB_HOME: join(home, ".agenthub") };
    const compiled = Bun.spawnSync([process.execPath, join(producer, "src", "cli", "main.js"), "check-path", "--compile"], {
      cwd: home, env, stdout: "pipe", stderr: "pipe",
    });
    if (compiled.exitCode !== 0) throw new Error(`${target}: hook compilation or smoke check failed: ${compiled.stderr.toString().trim()}`);
    const program = hookProgramPath(producer, env);
    if (!program) throw new Error(`${target}: compiled program path unavailable`);
    requireFile(program);
    renameSync(program, join(scratch, "program"));
    rmSync(producer, { recursive: true });
    rmSync(home, { recursive: true });
    writeFileSync(join(scratch, "manifest.json"), JSON.stringify(manifest(release, target)) + "\n", { flag: "wx" });
    const { dir, archive, checksum } = assetPaths(release, target, root);
    mkdirSync(root, { recursive: true });
    mkdirSync(dir);
    tar(["-czf", archive, "-C", scratch, "program", "manifest.json"]);
    writeFileSync(checksum, checksumLine(archive), { flag: "wx" });
    verifyAsset(release, target, root);
    return archive;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, tag, commit, root, install, target, ...extra] = process.argv.slice(2);
  try {
    if (tag && commit && root && command === "verify" && !install && !target) console.log(verifyHookAssets(resolve(root), tag, commit).join("\n"));
    else if (command === "build" && tag && commit && root && install && (target === targets[0] || target === targets[1]) && extra.length === 0) {
      try {
        console.log(await buildHookAsset(resolve(install), resolve(root), tag, commit, target));
      } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        throw new Error(`${cause}\nRerun the hook-assets job for ${target} on its native runner with the tagged checkout's ` +
          ".bun-version, a fresh hoisted install of the tagged package and an empty artifact destination for that target.");
      }
    } else throw new Error("invalid command or arguments. Run release-hook-assets.ts verify <tag> <commit> <asset-root> " +
      `or release-hook-assets.ts build <tag> <commit> <asset-root> <install-root> <target>. Supported targets: ${targets.join(", ")}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
