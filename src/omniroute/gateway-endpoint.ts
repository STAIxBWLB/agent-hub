import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { insideRoot } from "../hub/path-policy.ts";
import { canonicalPath, hubHome } from "../hub/project.ts";
import { registeredProjects } from "../hub/registry.ts";

const MAX_ENDPOINT_BYTES = 64 * 1024;
interface Endpoint { urls: string[]; warning?: string; gateway?: string }
const ignored = (why: string): Endpoint => ({ urls: [], warning: "machine gateway ignored: " + why });
const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.size === b.size;

export function validUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#@]+(?:\/[^?#]*)?\/v1$/i.test(value)
    || !value.endsWith("/v1") || /[\s\\\p{Cc}]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.pathname.endsWith("/v1");
  } catch { return false; }
}

function parseEndpoint(bytes: Buffer): Endpoint {
  try {
    const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (doc?.schema !== "dot.ai.gateway.endpoint/v1" || typeof doc.gateway !== "string" || !doc.gateway.trim()
      || typeof doc.updated_at !== "string" || !/^\d{4}-\d\d-\d\dT/.test(doc.updated_at) || !Number.isFinite(Date.parse(doc.updated_at))
      || !Array.isArray(doc.urls) || !doc.urls.length) return ignored("invalid endpoint schema");
    if (!doc.urls.every(validUrl)) return ignored("each URL must use http or https and end in /v1 without credentials");
    return { urls: doc.urls, gateway: doc.gateway };
  } catch { return ignored("invalid endpoint JSON"); }
}

export function projectLocation(file: string, projects = registeredProjects()): boolean {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".agenthub", "config.local.json"), { throwIfNoEntry: false })
      || lstatSync(join(dir, ".git"), { throwIfNoEntry: false })
      || lstatSync(join(dir, ".agenthub", "config.json"), { throwIfNoEntry: false })) return true;
    if (dir === dirname(dir)) break;
  }
  return projects.some(project => insideRoot(relative(canonicalPath(project.root), file)));
}

// Only a transient read failure can reuse this process's last trusted list for the same file.
let previous: { file: string; registry: string; urls: string[]; warned: boolean } | undefined;
export function readGatewayEndpoint(log: (line: string) => void): Endpoint {
  const file = process.env.DOT_AI_GATEWAY_ENDPOINT ?? join(process.env.HOME || homedir(), ".local/share/dotfiles/ai/gateway/endpoint.json");
  const registry = hubHome();
  if (previous && (previous.file !== file || previous.registry !== registry)) previous = undefined;
  const reject = (why: string) => { previous = undefined; return ignored(why); };
  const fallback = () => {
    const warning = previous?.urls.length ? "machine gateway read failed; using last good list" : "machine gateway read failed";
    previous ??= { file, registry, urls: [], warned: false };
    if (!previous.warned) { log(warning); previous.warned = true; }
    return { urls: previous.urls.slice(), warning };
  };
  if (!isAbsolute(file)) return reject("endpoint path must be absolute");
  let fd: number | undefined;
  try {
    const named = lstatSync(file, { throwIfNoEntry: false });
    if (!named) return previous ? fallback() : { urls: [] };
    if (named.isSymbolicLink()) return reject("endpoint is a symlink");
    if (!named.isFile() || named.nlink !== 1) return reject("expected a single regular file");
    if (named.uid !== process.getuid?.()) return reject("wrong file owner");
    if (named.mode & 0o022) return reject("file is group- or world-writable");
    if (named.size > MAX_ENDPOINT_BYTES) return reject("file exceeds 64 KiB");
    const parent = lstatSync(dirname(file));
    if (!parent.isDirectory() || parent.uid !== named.uid || parent.mode & 0o022) return reject("unsafe endpoint directory");
    const resolved = canonicalPath(file);
    if (projectLocation(file) || resolved !== file && projectLocation(resolved)) return reject("endpoint is inside a project tree");
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(named, fstatSync(fd))) return fallback();
    const bytes = Buffer.alloc(named.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== named.size || !same(named, fstatSync(fd)) || !same(named, lstatSync(file))) return fallback();
    const result = parseEndpoint(bytes);
    previous = result.warning ? undefined : { file, registry, urls: result.urls.slice(), warned: false };
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") return reject("endpoint is a symlink");
    return fallback();
  } finally { if (fd !== undefined) closeSync(fd); }
}
