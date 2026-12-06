import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { COMPAT } from "../adapters/compat.ts";
import { fetchExactNpmArtifact, PublicArtifactError, type ArtifactFetch } from "../npm-artifact.ts";
import { hubHome, realPath } from "../hub/project.ts";
import { PI_PACKAGE, ownedPiDirectory, piInstalledCommand, piInstallRoot } from "./pin.ts";

const FETCH_MS = 30_000, INSTALL_MS = 180_000;
const LIMITS = { metadataBytes: 1024 * 1024, artifactBytes: 64 * 1024 * 1024 };

async function installArchive(prefix: string, archive: string, scratch: string): Promise<void> {
  const userConfig = join(scratch, "user.npmrc"), globalConfig = join(scratch, "global.npmrc");
  const home = join(scratch, "home"), cache = join(scratch, "cache");
  mkdirSync(home, { mode: 0o700 });
  for (const config of [userConfig, globalConfig]) writeFileSync(config, "", { flag: "wx", mode: 0o600 });
  const npm = Bun.which("npm");
  if (!npm) throw new PublicArtifactError("install-unavailable");
  const child = Bun.spawn([npm, "install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", archive], {
    cwd: scratch,
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: scratch, LANG: "C", npm_config_userconfig: userConfig,
      npm_config_globalconfig: globalConfig, npm_config_cache: cache, npm_config_registry: "https://registry.npmjs.org/", npm_config_update_notifier: "false" },
    stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: INSTALL_MS, killSignal: "SIGKILL",
  });
  if (await child.exited !== 0) throw new PublicArtifactError("install-unavailable");
}

async function matchingInstall(prefix: string, version: string, data: Buffer): Promise<string> {
  const command = piInstalledCommand(prefix, version);
  if (!command) throw new PublicArtifactError("integrity");
  const packageRoot = realPath(join(prefix, "node_modules", PI_PACKAGE));
  const files = await new Bun.Archive(data).files();
  if (!files.has("package/package.json")) throw new PublicArtifactError("integrity");
  for (const [name, file] of files) {
    if (!name.startsWith("package/")) throw new PublicArtifactError("integrity");
    const candidate = join(packageRoot, name.slice("package/".length)), actual = realPath(candidate);
    const rel = relative(packageRoot, actual);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || actual !== candidate) throw new PublicArtifactError("integrity");
    const stat = lstatSync(actual);
    if (!stat.isFile() || stat.size !== file.size || !readFileSync(actual).equals(Buffer.from(await file.arrayBuffer()))) throw new PublicArtifactError("integrity");
  }
  return command;
}

export async function installPinnedPi(version: string, ports: {
  home?: string; fetch?: ArtifactFetch; install?: typeof installArchive;
} = {}): Promise<{ version: string; command: string }> {
  if (!(COMPAT.pi.verified as readonly string[]).includes(version)) throw new PublicArtifactError("input");
  const { data, integrity } = await fetchExactNpmArtifact(PI_PACKAGE, version, ports.fetch ?? fetch, AbortSignal.timeout(FETCH_MS), LIMITS);
  const home = ports.home ?? hubHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const root = piInstallRoot(realPath(home));
  for (const dir of [join(realPath(home), "agents"), root]) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (!ownedPiDirectory(dir)) throw new PublicArtifactError("integrity");
  }
  const prefix = join(root, version);
  let scratch: string | undefined;
  try {
    if (!existsSync(prefix)) {
      scratch = mkdtempSync(join(root, ".install-"));
      const staging = join(scratch, "prefix"), archive = join(scratch, "pi.tgz");
      mkdirSync(staging, { mode: 0o700 });
      writeFileSync(archive, data, { flag: "wx", mode: 0o600 });
      await (ports.install ?? installArchive)(staging, archive, scratch);
      await matchingInstall(staging, version, data);
      try { renameSync(staging, prefix); } catch (error) { if (!existsSync(prefix)) throw error; }
    }
    const command = await matchingInstall(prefix, version, data);
    const pending = join(root, `.current-${randomUUID()}`);
    try {
      writeFileSync(pending, JSON.stringify({ version, integrity }) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(pending, join(root, "current.json"));
    } finally { rmSync(pending, { force: true }); }
    return { version, command };
  } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
}
