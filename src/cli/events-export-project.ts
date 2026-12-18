import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { idFor } from "../hub/project-id.ts";
import { declaredStateDir, realPath } from "../hub/project.ts";

function readOptional(file: string): string | undefined {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function gitConfig(root: string): string | undefined {
  const marker = join(root, ".git");
  const metadata = lstatSync(marker, { throwIfNoEntry: false });
  if (!metadata) return undefined;
  let dir = marker;
  if (metadata.isFile()) {
    const pointer = /^gitdir: (.+)\r?\n?$/.exec(readFileSync(marker, "utf8"))?.[1]?.trim();
    if (!pointer) throw new Error("invalid worktree Git directory pointer");
    dir = resolve(root, pointer);
  }
  const common = readOptional(join(dir, "commondir"))?.trim();
  return readOptional(join(common ? resolve(dir, common) : dir, "config"));
}

/** The local config only. Ignore includes, rewrites and inherited Git environment. */
function readOrigin(config: string): string | undefined {
  let origin = false;
  let url: string | undefined;
  for (const line of config.replace(/\\\r?\n/g, "").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const section = /^\s*\[([^\]]+)\]/.exec(line)?.[1]?.trim();
      origin = !!section && (/^remote\s+"origin"$/.test(section.replace(/^remote/i, "remote")) || /^remote\.origin$/i.test(section));
      continue;
    }
    if (!origin) continue;
    const raw = /^\s*url\s*=\s*(.*)$/i.exec(line)?.[1];
    if (raw === undefined) continue;
    let value = "", quoted = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      if (ch === '"') { quoted = !quoted; continue; }
      if (!quoted && (ch === ";" || ch === "#") && (i === 0 || /\s/.test(raw[i - 1]!))) break;
      if (ch === "\\") {
        const next = raw[++i];
        if (next !== '"' && next !== "\\") throw new Error("unsupported escape in origin URL");
        value += next;
      } else value += ch;
    }
    if (quoted) throw new Error("unterminated origin URL");
    url = value.trim();
  }
  return url;
}

// URL strips defaults for its built-in schemes. Apply Git's transport defaults to the others.
const GIT_DEFAULT_PORT = new Map([
  ["ssh:", "22"],
  ["git+ssh:", "22"],
  ["ssh+git:", "22"],
  ["git:", "9418"],
]);

function canonicalOrigin(raw: string): string {
  let host: string, path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const url = new URL(raw);
    const port = url.port === GIT_DEFAULT_PORT.get(url.protocol) ? "" : url.port;
    // Hash host and path only, so SSH transport aliases share the same identity.
    host = url.hostname.toLowerCase() + (port ? ":" + port : "");
    path = url.pathname;
  } else {
    const scp = /^(?:[^/@]+@)?(\[[^\]]+\]|[^/:]+):(.*)$/.exec(raw);
    host = scp?.[1]?.toLowerCase() ?? "";
    path = (scp?.[2] ?? raw).split(/[?#]/, 1)[0]!;
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return host + "/" + path;
}

export function exportProjectId(config: string | undefined, localProjectId: string): string {
  const origin = config && readOrigin(config);
  return origin ? createHash("sha256").update(canonicalOrigin(origin)).digest("hex") : "local:" + localProjectId;
}

export function readOnlyExportProject(cwd: string, env: NodeJS.ProcessEnv = process.env): { file: string; projectId: string } {
  const start = realPath(cwd);
  let root: string | undefined, gitRoot: string | undefined;
  for (let dir = start; ; dir = dirname(dir)) {
    if (!root && lstatSync(join(dir, ".agenthub", "config.json"), { throwIfNoEntry: false })) root = dir;
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) { gitRoot = dir; break; }
    if (dirname(dir) === dir) break;
  }
  root ??= gitRoot ?? start;
  // #2313: a root inside a declared tree keeps every state write under the base, so its events live there and not in the tree.
  const stateDir = declaredStateDir(root, env) ?? join(root, ".agenthub", "state");
  return {
    file: join(stateDir, "events.jsonl"),
    projectId: exportProjectId(gitRoot && gitConfig(gitRoot), idFor(root)),
  };
}
