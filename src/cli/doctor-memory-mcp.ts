import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const MAX_CONFIG_BYTES = 256 * 1024;

export function isSuiteMemoryMcp(tool: "codex" | "kimi", env: NodeJS.ProcessEnv = process.env): boolean {
  const codex = tool === "codex";
  const home = (codex ? env.CODEX_HOME : env.KIMI_CODE_HOME)?.trim()
    || join(env.HOME?.trim() || homedir(), codex ? ".codex" : ".kimi-code");
  let fd: number | undefined;
  try {
    fd = openSync(join(home, codex ? "config.toml" : "mcp.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return false;
    const bytes = Buffer.alloc(stat.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== stat.size) return false;
    const text = bytes.subarray(0, count).toString("utf8");
    const config = (codex ? Bun.TOML.parse(text) : JSON.parse(text)) as {
      mcp_servers?: { amem?: { command?: unknown; args?: unknown } };
      mcpServers?: { amem?: { command?: unknown; args?: unknown } };
    } | null;
    const entry = (codex ? config?.mcp_servers : config?.mcpServers)?.amem;
    return typeof entry?.command === "string" && basename(entry.command) === "asuite"
      && Array.isArray(entry.args) && entry.args.length === 2 && entry.args[0] === "mcp-shim" && entry.args[1] === "amem";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
