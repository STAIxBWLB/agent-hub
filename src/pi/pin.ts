import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { hubHome, realPath } from "../hub/project.ts";

export const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const MAX_PIN_BYTES = 4096;
export const piInstallRoot = (home = hubHome()): string => join(home, "agents", "pi");

function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

/** The launcher and installer accept pins only from the same user-owned directories. */
export function ownedPiDirectory(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isDirectory() && (stat.mode & 0o022) === 0 && (!process.getuid || stat.uid === process.getuid());
}

export function piInstalledCommand(prefix: string, version: string): string | undefined {
  try {
    if (!ownedPiDirectory(prefix)) return;
    const packageRoot = realPath(join(prefix, "node_modules", PI_PACKAGE));
    if (!inside(realPath(prefix), packageRoot)) return;
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    const bin: unknown = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
    if (manifest.name !== PI_PACKAGE || manifest.version !== version || typeof bin !== "string") return;
    const command = join(prefix, "node_modules", ".bin", "pi");
    const actual = realPath(command);
    if (!inside(packageRoot, actual) || actual !== realPath(resolve(packageRoot, bin))) return;
    const file = statSync(actual);
    if (file.isFile() && file.mode & 0o111) return command;
  } catch { /* a missing or incomplete install is not launch authority */ }
}

export function readPiPin(verified: readonly string[], home = hubHome()): { version: string; command: string } | undefined {
  try {
    const root = piInstallRoot(home), file = join(root, "current.json");
    if (!existsSync(file) || !ownedPiDirectory(join(home, "agents")) || !ownedPiDirectory(root)) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PIN_BYTES || (stat.mode & 0o077) !== 0
      || (process.getuid && stat.uid !== process.getuid())) return;
    const { version, integrity } = JSON.parse(readFileSync(file, "utf8"));
    if (typeof version !== "string" || !verified.includes(version)
      || typeof integrity !== "string" || !/^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) return;
    const command = piInstalledCommand(join(root, version), version);
    if (command) return { version, command };
  } catch { /* invalid records do not select an executable */ }
}
