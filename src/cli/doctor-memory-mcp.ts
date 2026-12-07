import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { DOCTOR_MEMORY_MCP_LAYOUT } from "../adapters/registry.ts";
import { realPath } from "../hub/project.ts";

const MAX_CONFIG_BYTES = 256 * 1024;

// Canonicalize the parent, retaining the filename so the open still refuses a symlink at the final component.
function canonicalConfigPath(file: string): string | undefined {
  if (!isAbsolute(file)) return;
  try { return join(realPath(dirname(file)), basename(file)); } catch { return; }
}

export function isSuiteMemoryMcp(tool: keyof typeof DOCTOR_MEMORY_MCP_LAYOUT, previewFile?: string, env: NodeJS.ProcessEnv = process.env): boolean | "unknown" {
  const layout = DOCTOR_MEMORY_MCP_LAYOUT[tool];
  const personal = resolve(env.HOME?.trim() || homedir(), layout.homeDir, layout.file);
  const profileHome = env[layout.homeEnv];
  const profile = profileHome?.trim() ? resolve(profileHome, layout.file) : personal;
  // Follow the preview's selected file for Orca redirects, confined to the host's two known config paths.
  const requested = canonicalConfigPath(previewFile ?? profile);
  if (!requested) return "unknown";
  const file = [profile, personal].find(path => canonicalConfigPath(path) === requested);
  if (!file) return "unknown";
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return "unknown";
    const bytes = Buffer.alloc(stat.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== stat.size) return "unknown";
    const text = bytes.subarray(0, count).toString("utf8");
    const config = (layout.format === "toml" ? Bun.TOML.parse(text) : JSON.parse(text)) as {
      mcp_servers?: { amem?: { command?: unknown; args?: unknown } };
      mcpServers?: { amem?: { command?: unknown; args?: unknown } };
    } | null;
    const entry = config?.[layout.servers]?.amem;
    return typeof entry?.command === "string" && basename(entry.command) === "asuite"
      && Array.isArray(entry.args) && entry.args.length === 2 && entry.args[0] === "mcp-shim" && entry.args[1] === "amem";
  } catch {
    return "unknown";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
