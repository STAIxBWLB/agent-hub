import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { hubGitSync } from "../../hub/git.ts";
import { bundleInStatus, mcpExecutableInStatus } from "../../hub/status-roster.ts";
import { bunCommand, isCompiledCli, mcpServerCommand } from "../../cli/self-command.ts";
import { VERSION } from "../../version.ts";
import { sameDirectory, shownValue } from "../same-directory.ts";

export const JCODE_MCP_FILE = ".jcode/mcp.json", JCODE_MCP_NAME = "agent-hub-jcode";
type Document = Record<string, unknown>;
const object = (value: unknown): value is Document => !!value && typeof value === "object" && !Array.isArray(value);

function document(file: string): Document {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 256 * 1024) throw new Error("Jcode MCP configuration must be a bounded regular file, not a link");
  let value: unknown; try { value = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("Jcode MCP configuration is invalid JSON"); }
  if (!object(value)) throw new Error("Jcode MCP configuration must be an object");
  if (value.servers !== undefined && value.mcpServers !== undefined) throw new Error("Jcode MCP configuration has ambiguous server maps");
  for (const key of ["servers", "mcpServers"]) if (value[key] !== undefined && !object(value[key])) throw new Error("Jcode MCP server map must be an object");
  return value;
}
const map = (doc: Document): Document => (doc.mcpServers ?? doc.servers ?? {}) as Document;
/**
 * The project's `.jcode/mcp.json` entry is shared by every Jcode in it, so it names no peer (#685): jcode gives an entry's own env
 * precedence over the process env (probed on 0.99.0), so a hardcoded `AGENTHUB_PEER_ID: "jcode"` would make an extra instance's
 * hub tools act as the base peer. Each owned launch path supplies its own id instead (peerChildEnv for serve and ACP, the TUI launch env).
 * An entry written before this still hardcodes the id: `jcodeMcpReady` is false for it, and the launcher rewrites it.
 */
/**
 * The first field that makes an existing entry not the hub's, or undefined when it is. The project dir is compared by real path (#1423): a project directory that was renamed, with the old
 * path left as a symlink, still names this directory, so the hub's own entry from before the move is rewritten rather than refused as foreign.
 */
function foreignField(entry: unknown, cwd: string): string | undefined {
  if (!object(entry)) return "the entry is not an object";
  if (!object(entry.env)) return "env is missing";
  if (entry.env.AGENTHUB_MODE !== "tools") return "AGENTHUB_MODE is not tools";
  if (entry.env.AGENTHUB_PEER_ID !== undefined && entry.env.AGENTHUB_PEER_ID !== "jcode") return "AGENTHUB_PEER_ID names another peer";
  if (!sameDirectory(entry.env.AGENTHUB_PROJECT_DIR, cwd)) {
    const named = shownValue(entry.env.AGENTHUB_PROJECT_DIR);
    return `AGENTHUB_PROJECT_DIR ${named ? `${named} ` : ""}is not this project (${cwd})`;
  }
  return undefined;
}

/** Status always names server.js. This daemon and the hub-owned home use the relay launcher beside it (#2137). */
function entry(cwd: string, stateDir: string, target: { command: string; args: string[] }) {
  return { ...target, shared: false, env: { AGENTHUB_MODE: "tools", AGENTHUB_DELIVERY_ONLY: "true", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd } };
}

export function jcodeMcpEntry(cwd: string, stateDir: string, bundle: string, format: "server" | "relay" = "relay") {
  const script = format === "server" ? bundle : join(dirname(bundle), "relay-launcher.js");
  return entry(cwd, stateDir, mcpServerCommand("bun", ["run", script]));
}

type JcodeMcpTarget = { version: unknown; pluginBundle: unknown; mcpExecutable?: unknown; fallback: string };
/** Who is writing: a compiled executable or a package CLI, and where it finds Bun. Tests pass it instead of mocking the module (#2495). */
interface JcodeMcpCaller { compiled: boolean; bun: () => string | undefined }
const CURRENT_CALLER: JcodeMcpCaller = { compiled: isCompiledCli, bun: bunCommand };

/** The entry a package daemon compares with JSON.stringify in jcodeMcpReady: the literal Bun form, whoever writes it (#2495). */
function packageEntry(cwd: string, stateDir: string, bundle: string, format: "server" | "relay") {
  const script = format === "server" ? bundle : join(dirname(bundle), "relay-launcher.js");
  return entry(cwd, stateDir, { command: "bun", args: ["run", script] });
}

/** A compiled CLI cannot rely on its own files: the daemon's script must be a real file on disk and Bun must exist. Refuse before any write. */
function checkCompiledCaller(bundle: string | undefined, format: "server" | "relay", caller: JcodeMcpCaller): void {
  const stay = "The project file was not changed.";
  if (!bundle) throw new Error(`the running hub is a package daemon but reports no plugin bundle, and this compiled ahub has no plugin files of its own. ${stay} Run ahub status --json, then retry ahub jcode with the installation that started the daemon.`);
  if (bundle.includes("/$bunfs/")) throw new Error(`the running hub reports a plugin bundle inside a compiled executable (${bundle}). ${stay} Restart the hub with the current compiled ahub so it advertises its executable, then retry ahub jcode.`);
  const script = format === "server" ? bundle : join(dirname(bundle), "relay-launcher.js");
  const info = lstatSync(script, { throwIfNoEntry: false });
  let readable = !!info?.isFile();
  if (readable) { try { closeSync(openSync(script, "r")); } catch { readable = false; } }
  if (!readable) throw new Error(`the MCP script ${script} named by the running hub is not a readable file. ${stay} Reinstall the plugin package the daemon runs from, or retry ahub jcode with the installation that started it.`);
  if (!caller.bun()) throw new Error(`Bun was not found on PATH, and the running hub's package entry runs "bun". ${stay} Install Bun or put it on PATH, then retry ahub jcode.`);
}

/** #2163: the authenticated daemon status selects the entry it compares exactly. Both scripts can exist in either package. */
function targetEntry(cwd: string, stateDir: string, target: JcodeMcpTarget, existing: unknown, caller: JcodeMcpCaller) {
  // An advertised executable (compiled daemon) is used as is. A field that is present but malformed is refused for every caller.
  const executable = mcpExecutableInStatus(target);
  if (executable) return entry(cwd, stateDir, { command: executable, args: ["mcp-server"] });
  if (target.mcpExecutable !== undefined) {
    throw new Error("cannot verify the running hub's MCP executable. The project file was not changed. Retry ahub jcode with the installation that started the daemon.");
  }
  // A missing field means a package daemon (#2495): build its own literal Bun entry, never from this process's executable.
  const { version } = target, bundle = bundleInStatus(target);
  // #502: keep first-time setup for an unversioned hub, but never guess over a working entry.
  if (version === undefined && existing === undefined && (bundle || target.pluginBundle === undefined)) {
    if (caller.compiled) checkCompiledCaller(bundle, "relay", caller);
    return packageEntry(cwd, stateDir, bundle ?? target.fallback, "relay");
  }
  // #685 introduced the peer-independent shape in 0.13.0. #2137 switched the script in 0.62.0.
  if (bundle && typeof version === "string" && /^0\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) && Bun.semver.satisfies(version, `>=0.13.0 <=${VERSION}`)) {
    if (caller.compiled) checkCompiledCaller(bundle, Bun.semver.order(version, "0.62.0") < 0 ? "server" : "relay", caller);
    return packageEntry(cwd, stateDir, bundle, Bun.semver.order(version, "0.62.0") < 0 ? "server" : "relay");
  }
  throw new Error("cannot verify the running hub's Jcode MCP entry format or bundle. The project file was not changed. Run ahub status --json and retry ahub jcode with the CLI matching the daemon version.");
}
/** The native loader reads later project files last. Never shadow a foreign definition. */
function inspect(cwd: string): Document {
  const directory = lstatSync(join(cwd, ".jcode"), { throwIfNoEntry: false });
  if (directory && (!directory.isDirectory() || directory.isSymbolicLink())) throw new Error(".jcode must be a project directory, not a link");
  for (const relative of [".mcp.json", ".claude/mcp.json"]) {
    const parent = relative.startsWith(".claude/") ? lstatSync(join(cwd, ".claude"), { throwIfNoEntry: false }) : undefined;
    if (parent?.isSymbolicLink()) throw new Error("Jcode MCP override layer is a link; inspect it before launching");
    if (Object.hasOwn(map(document(join(cwd, relative))), JCODE_MCP_NAME)) throw new Error("a later project MCP layer overrides agent-hub-jcode; resolve it in your editor");
  }
  return document(join(cwd, JCODE_MCP_FILE));
}
export function jcodeMcpReady(cwd: string, stateDir: string, bundle: string): boolean {
  const entry = map(inspect(cwd))[JCODE_MCP_NAME];
  return JSON.stringify(entry) === JSON.stringify(jcodeMcpEntry(cwd, stateDir, bundle));
}
/** Only the console launcher calls this; daemon starts use jcodeMcpReady read-only. */
export function configureJcodeMcp(cwd: string, stateDir: string, target: string | JcodeMcpTarget, remove = false, caller: JcodeMcpCaller = CURRENT_CALLER): { changed: boolean; tracked: boolean } {
  const current = inspect(cwd), servers = { ...map(current) }, existing = servers[JCODE_MCP_NAME];
  const why = existing === undefined ? undefined : foreignField(existing, cwd);
  if (why !== undefined) throw new Error(`agent-hub-jcode is a foreign MCP entry (${why}); it was not changed. If it is the hub's own entry from before the project moved, remove the ${JCODE_MCP_NAME} key from ${JCODE_MCP_FILE} and run ahub jcode again.`);
  if (remove) delete servers[JCODE_MCP_NAME];
  else servers[JCODE_MCP_NAME] = typeof target === "string" ? jcodeMcpEntry(cwd, stateDir, target) : targetEntry(cwd, stateDir, target, existing, caller);
  const key = current.servers !== undefined ? "servers" : "mcpServers";
  const next = { ...current, ...(current[key] !== undefined || !remove ? { [key]: servers } : {}) };
  const tracked = hubGitSync(["ls-files", "--error-unmatch", "--", JCODE_MCP_FILE], { cwd, encoding: "utf8", timeout: 3000 }).status === 0;
  if (JSON.stringify(next) === JSON.stringify(current)) return { changed: false, tracked };
  mkdirSync(join(cwd, ".jcode"), { recursive: true });
  const file = join(cwd, JCODE_MCP_FILE), temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`); } finally { closeSync(fd); }
    renameSync(temporary, file);
  } finally { if (existsSync(temporary)) unlinkSync(temporary); }
  return { changed: true, tracked };
}

/**
 * #572 AC4: jcode 0.99.0 has no flag or environment variable that chooses which MCP servers its `serve` and `acp`
 * load (`--mcp-tools` and `JCODE_MCP_TOOLS` only change how their tools are exposed, and `JCODE_DISABLE_CLAUDE_MCP`
 * does not stop a project `.mcp.json`). The hub-owned jcode therefore starts every server these files name, besides
 * the hub's own. This lists their names for `ahub doctor`. It reads only `<JCODE_HOME>/mcp.json` and the project's
 * `.jcode/mcp.json`, `.mcp.json` and `.claude/mcp.json`: no other path, no home search.
 * Links are refused below the trusted root (ceiling: per-component `lstat` plus `O_NOFOLLOW` does not pin a directory against a concurrent same-user swap; that would need fd-relative traversal): each controlled directory component (`.jcode`, `.claude`) and the
 * file itself must be a real directory or a real regular file, and the file is opened without following a link and
 * checked again after the open (review I3). The project root and the home are the hub's own configured paths, so a
 * system alias at or above them (macOS `/var`) stays legitimate. Names only: a command, url, header or environment
 * value never leaves the file.
 */
function readBoundedJson(root: string, parts: string[]): unknown | undefined {
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return undefined; // absent: nothing to list
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe directory");
  }
  const file = join(dir, parts[parts.length - 1]!), info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 256 * 1024) throw new Error("unsafe file");
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const open = fstatSync(fd);
    if (!open.isFile() || open.nlink !== 1 || open.size > 256 * 1024 || open.dev !== info.dev || open.ino !== info.ino) throw new Error("unsafe file");
    const bytes = Buffer.alloc(open.size);
    let offset = 0;
    while (offset < bytes.length) { const n = readSync(fd, bytes, offset, bytes.length - offset, offset); if (!n) break; offset += n; }
    return JSON.parse(bytes.subarray(0, offset).toString("utf8"));
  } finally { closeSync(fd); }
}

/** One `mcp.json` in a jcode home: its server map (entries included), whether the file exists, and whether it was unreadable or unsafe. Used by init's home plan, never by doctor's names-only listing. */
export function readJcodeMcpServers(home: string): { servers: Record<string, unknown>; present: boolean; unreadable: boolean } {
  try {
    const doc = readBoundedJson(home, ["mcp.json"]);
    if (doc === undefined) return { servers: {}, present: false, unreadable: false };
    const servers = object(doc) ? (doc.mcpServers ?? doc.servers) : undefined;
    if (!object(doc) || (servers !== undefined && !object(servers))) return { servers: {}, present: true, unreadable: true };
    return { servers: { ...servers }, present: true, unreadable: false };
  } catch { return { servers: {}, present: true, unreadable: true }; }
}

/** Where an extra server is defined (#2271): the Jcode home, the project's Jcode file, the root MCP file or the project Claude file. */
type McpSourceCategory = "home" | "project-jcode" | "root-mcp" | "project-claude";
const SOURCES: readonly { category: McpSourceCategory; label: string; root: "home" | "cwd"; parts: string[] }[] = [
  { category: "home", label: "mcp.json (JCODE_HOME)", root: "home", parts: ["mcp.json"] },
  { category: "project-jcode", label: JCODE_MCP_FILE, root: "cwd", parts: [".jcode", "mcp.json"] },
  { category: "root-mcp", label: ".mcp.json", root: "cwd", parts: [".mcp.json"] },
  { category: "project-claude", label: ".claude/mcp.json", root: "cwd", parts: [".claude", "mcp.json"] },
];
const mcpSourceLabel = (category: McpSourceCategory): string => SOURCES.find(source => source.category === category)!.label;
interface JcodeMcpInventory { servers: { name: string; sources: McpSourceCategory[] }[]; unreadable: McpSourceCategory[] }

/** Every extra server with ALL the sources that define it, and each source that was unreadable or unsafe. Names only, read-only. */
export function jcodeMcpInventory(cwd: string, home: string, planned: readonly string[] = []): JcodeMcpInventory {
  const found = new Map<string, McpSourceCategory[]>(), unreadable: McpSourceCategory[] = [];
  // A home that does not exist yet: the entries its creation would copy count as the home's own contribution, beside any project file's.
  for (const name of planned) if (name !== JCODE_MCP_NAME) found.set(name, ["home"]);
  for (const source of SOURCES) {
    try {
      const doc = readBoundedJson(source.root === "home" ? home : cwd, source.parts);
      if (doc === undefined) continue;
      // A present map must be an object (null is not), and both maps present is the launch reader's own ambiguity refusal: never an all-clear here either.
      const present = object(doc) ? ["mcpServers", "servers"].filter(key => Object.hasOwn(doc, key)) : [];
      if (!object(doc) || present.length > 1 || (present.length === 1 && !object(doc[present[0]!]))) { unreadable.push(source.category); continue; }
      const servers = present.length ? doc[present[0]!] as Document : undefined;
      for (const name of Object.keys(servers ?? {})) if (name !== JCODE_MCP_NAME) found.set(name, [...(found.get(name) ?? []), source.category]);
    } catch { unreadable.push(source.category); }
  }
  return { servers: [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, sources]) => ({ name, sources })), unreadable };
}

export function jcodeExtraMcpServers(cwd: string, home: string): { servers: string[]; unreadable: string[] } {
  const inventory = jcodeMcpInventory(cwd, home);
  return { servers: inventory.servers.map(server => server.name), unreadable: inventory.unreadable.map(mcpSourceLabel) };
}

/** A server name is the person's own text: print only a short, plain label, never anything that could carry a path or a value. */
export const safeName = (name: string): string => (/^[\w.@+-]{1,64}$/.test(name) ? name : "<unsafe name>");
const origin = (sources: readonly McpSourceCategory[]): string => sources.map(mcpSourceLabel).join(" + ");

interface JcodeMcpReport { clear: boolean; refused: string[]; allowed: string[]; /** Servers that a clean home would NOT remove: they come from a project file too. */ survivesHomeSwitch: string[]; lines: string[] }
/**
 * One read for `ahub doctor` and the home-init preflight (#2271). `clear` is true only when every source was readable and
 * no extra server remains: an unreadable or unsafe source is never an all-clear, and an allowance never hides an origin.
 * The allowance is a diagnostic preference by name; the hub's Jcode still starts every server these files name.
 */
export function jcodeMcpReport(cwd: string, home: string, options: { allow?: readonly string[]; inheritedHome?: boolean; planned?: readonly string[] } = {}): JcodeMcpReport {
  const { servers, unreadable } = jcodeMcpInventory(cwd, home, options.planned);
  const allow = new Set(options.allow ?? []);
  const allowed = servers.filter(server => allow.has(server.name)).map(server => server.name), refused = servers.filter(server => !allow.has(server.name)).map(server => server.name);
  const survives = servers.filter(server => server.sources.some(source => source !== "home"));
  const lines: string[] = [];
  const describe = (list: typeof servers) => list.map(server => `${safeName(server.name)} (${origin(server.sources)})`).join(", ");
  if (refused.length) lines.push(`${refused.length} besides the hub's own would load in the hub-owned jcode and are not named in jcode_mcp_allow: ${describe(servers.filter(server => !allow.has(server.name)))}`);
  if (allowed.length) lines.push(`named in jcode_mcp_allow (a diagnostic preference by name only; jcode still starts them, and they stay listed with their origin): ${describe(servers.filter(server => allow.has(server.name)))}`);
  if (survives.length) lines.push(`a clean home would not remove: ${describe(survives)}; remove them from the project file named, not from the home`);
  if (options.inheritedHome && servers.some(server => server.sources.includes("home"))) lines.push("the home is your own: every server you add there reaches the hub-owned jcode; use a dedicated home");
  if (unreadable.length) lines.push(`unreadable or unsafe, so this is not an all-clear: ${unreadable.map(mcpSourceLabel).join(", ")}`);
  return { clear: servers.length === 0 && unreadable.length === 0, refused, allowed, survivesHomeSwitch: survives.map(server => server.name), lines };
}

/**
 * Split the extra servers by the person's machine-local allowlist (#1621). Doctor policy only: launch is unchanged.
 * ponytail: matching is by name only (the doctor contract reads names, never a command or args), so a different server registered under an allowed name also passes. Upgrade path: compare a command fingerprint once the inventory carries one.
 */
export function splitJcodeMcpServers(servers: readonly string[], allow: readonly string[]): { allowed: string[]; refused: string[] } {
  const ok = new Set(allow);
  return { allowed: servers.filter(name => ok.has(name)), refused: servers.filter(name => !ok.has(name)) };
}
