// #1780 T1: the per-project MCP endpoint socket. The daemon listens on `<hub home>/run/<projectId>/mcp.sock`, validates one hello line per connection
// before any MCP byte is read, and keeps a session record for T2. Nothing here serves MCP yet: a request after a valid hello gets a JSON-RPC error.
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

type McpMode = "channel" | "tools";
/** What the hub keeps of one relay session: never the home path, only the account label it maps to. */
interface McpSession { id: string; peer: string; mode: McpMode; pid: number; ppid: number; accountLabel?: string; connectedAt: number }
export interface McpEndpoint { path: string; sessions(): McpSession[]; stop(): Promise<void> }
interface McpEndpointOptions {
  home: string; projectId: string; /** The control token a hello must carry. */ token: string;
  /** Maps a hello's `home` to a declared account label and returns it, or undefined for the default; a path never leaves this call. */
  accountLabel(home: unknown, peer: string): string | undefined;
  log(line: string): void;
  /** Tests replace the platform reads; the defaults ask the OS. */
  daemonUid?: number; uidOfPid?: (pid: number) => number | undefined; helloTimeoutMs?: number;
  onSession?: (session: McpSession, socket: Socket) => void; onClose?: (session: McpSession) => void;
}
type McpEndpointResult = { ok: true; endpoint: McpEndpoint } | { ok: false; refusal: string };

const HELLO_BYTES = 8192, LINE_BYTES = 1024 * 1024, HELLO_MS = 5000, PEER = /^[a-z][a-z0-9-]{0,31}$/;

type Hello = { v: 1; mode: McpMode; peer: string; pid: number; ppid: number; cwd: string; home?: string; token: string };

/** One hello line, parsed. Anything unexpected is a refusal; the caller closes the connection without a reply. */
function validateHello(line: string, token: string): Hello | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const hello = value as Record<string, unknown>;
  if (hello.v !== 1 || (hello.mode !== "channel" && hello.mode !== "tools")) return undefined;
  if (typeof hello.peer !== "string" || !PEER.test(hello.peer) || ["user", "hub", "digest"].includes(hello.peer)) return undefined;
  for (const key of ["pid", "ppid"] as const) if (!Number.isSafeInteger(hello[key]) || (hello[key] as number) <= 0 || (hello[key] as number) > 2_147_483_647) return undefined;
  if (typeof hello.cwd !== "string" || hello.cwd.length === 0 || hello.cwd.length > 4096) return undefined;
  if (hello.home !== undefined && (typeof hello.home !== "string" || hello.home.length > 4096)) return undefined;
  if (typeof hello.token !== "string") return undefined;
  const given = Buffer.from(hello.token), expected = Buffer.from(token);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  return value as Hello;
}

/** The owner of a process id, from `ps`; undefined when the process is gone or ps is unavailable. */
function uidOfProcess(pid: number): number | undefined {
  const result = spawnSync("ps", ["-o", "uid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
  const uid = result.status === 0 ? Number(String(result.stdout).trim()) : NaN;
  return Number.isSafeInteger(uid) ? uid : undefined;
}

/** `0700`, owned by this user, a real directory: the one rule for the run directory and the project directory. */
function privateDirectory(path: string, uid: number | undefined, label: string): string | undefined {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) return `the MCP ${label} ${path} is not a plain directory; remove it and restart the hub`;
  if (uid !== undefined && info.uid !== uid) return `the MCP ${label} ${path} belongs to another user; remove it and restart the hub`;
  if ((info.mode & 0o077) !== 0) return `the MCP ${label} ${path} is group or world accessible (mode ${(info.mode & 0o777).toString(8)}); run chmod 700 ${path} and restart the hub`;
  return undefined;
}

function ensurePrivateDirectory(path: string, uid: number | undefined, label: string): string | undefined {
  if (!existsSync(path)) { mkdirSync(path, { mode: 0o700 }); chmodSync(path, 0o700); }
  return privateDirectory(path, uid, label);
}

/** Whether something answers on the socket path: a live hub already owns it. */
function answers(path: string): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createConnection(path);
    const done = (alive: boolean) => { probe.destroy(); resolve(alive); };
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
    probe.setTimeout(1000, () => done(false));
  });
}

export async function startMcpEndpoint(options: McpEndpointOptions): Promise<McpEndpointResult> {
  const uid = options.daemonUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const uidOf = options.uidOfPid ?? uidOfProcess;
  const run = join(options.home, "run"), directory = join(run, options.projectId), path = join(directory, "mcp.sock");
  // The socket path limit (104 on macOS, 108 on Linux) is checked before anything is created.
  if (Buffer.byteLength(path) > 100) return { ok: false, refusal: `the MCP socket path ${path} is longer than the platform allows; set AGENTHUB_HOME to a shorter path and restart the hub` };
  try {
    mkdirSync(options.home, { recursive: true, mode: 0o700 });
    const refused = ensurePrivateDirectory(run, uid, "run directory") ?? ensurePrivateDirectory(directory, uid, "socket directory");
    if (refused) return { ok: false, refusal: refused };
  } catch (error) { return { ok: false, refusal: `the MCP socket directory ${directory} could not be prepared (${(error as NodeJS.ErrnoException).code ?? "error"}); fix its permissions and restart the hub` }; }

  const sessions = new Map<string, McpSession>(), sockets = new Set<Socket>();
  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0), session: McpSession | undefined, closed = false;
    const close = () => { closed = true; socket.destroy(); };
    const timer = setTimeout(close, options.helloTimeoutMs ?? HELLO_MS);
    timer.unref?.();
    socket.on("error", () => close());
    socket.on("close", () => { clearTimeout(timer); if (session) { sessions.delete(session.id); options.onClose?.(session); } });
    socket.on("data", chunk => {
      if (closed) return;
      buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      for (;;) {
        const end = buffer.indexOf(0x0a);
        if (end < 0) { if (buffer.length > (session ? LINE_BYTES : HELLO_BYTES)) close(); return; }
        const line = buffer.subarray(0, end).toString("utf8");
        buffer = buffer.subarray(end + 1);
        if (!session) {
          // Nothing but a valid hello from this user's own process opens a session; every other outcome closes with no reply.
          const hello = line.length <= HELLO_BYTES ? validateHello(line, options.token) : undefined;
          if (!hello) return close();
          const owner = uidOf(hello.pid);
          if (uid !== undefined && owner !== uid) return close();
          clearTimeout(timer);
          const label = options.accountLabel(hello.home, hello.peer);
          session = { id: randomUUID(), peer: hello.peer, mode: hello.mode, pid: hello.pid, ppid: hello.ppid, ...(label ? { accountLabel: label } : {}), connectedAt: Date.now() };
          sessions.set(session.id, session);
          options.onSession?.(session, socket);
          continue;
        }
        // T2 serves JSON-RPC; until then every request is answered with an error and a notification is dropped.
        let id: unknown = null, isRequest = false;
        try { const message = JSON.parse(line); if (message && typeof message === "object" && "id" in message && message.method !== undefined) { id = message.id; isRequest = true; } } catch { isRequest = true; }
        if (isRequest) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "not served yet" } })}\n`);
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, () => { server.off("error", reject); resolve(); }); });
  } catch (error) {
    // bind() is the claim: an existing path is never unlinked here (no check-then-unlink race). A live owner is named, a stale one is left for the person.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE")
      return { ok: false, refusal: await answers(path) ? `another hub already serves the MCP socket ${path}; stop it before starting this one` : `a stale MCP socket ${path} is left from a hub that did not stop cleanly; delete that file and restart the hub` };
    return { ok: false, refusal: `the MCP socket ${path} could not be opened (${(error as NodeJS.ErrnoException).code ?? "error"}); check the directory and restart the hub` };
  }
  try { chmodSync(path, 0o600); } catch { server.close(); return { ok: false, refusal: `the MCP socket ${path} could not be made private; check the directory and restart the hub` }; }
  options.log(`mcp endpoint listening on ${path}`);
  return { ok: true, endpoint: {
    path, sessions: () => [...sessions.values()],
    stop: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  } };
}
