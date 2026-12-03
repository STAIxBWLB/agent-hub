// #1780 T1: the per-project MCP endpoint socket. The daemon listens on `<hub home>/run/<projectId>/mcp.sock`, validates one hello line per connection
// before any MCP byte is read, and keeps a session record for T2. Nothing here serves MCP yet: a request after a valid hello gets a JSON-RPC error.
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { isClaudeSessionUuid } from "./claude-state.ts";
import type { ClaudeChannelEvidence } from "../adapters/claude-channel-evidence.ts";

type McpMode = "channel" | "tools";
/** What the hub keeps of one relay session: never the home path, only the account label it maps to. */
interface McpSession { id: string; peer: string; mode: McpMode; pid: number; ppid: number; accountLabel?: string; connectedAt: number }
/** #1780 T2a-2c: what serves one session once its hello is admitted. `handle` takes one line and answers through the `write` the endpoint gave `serve`; it is not awaited, so a slow call never blocks a later line. */
export interface McpSessionServer { handle(line: string): void; close(): void }
export interface McpEndpoint { path: string; sessions(): McpSession[]; stop(): Promise<void> }
interface McpEndpointOptions {
  home: string; projectId: string; /** The control token a hello must carry. */ token: string;
  /** Maps a hello's `home` to a declared account label and returns it, or undefined for the default; a path never leaves this call. */
  accountLabel(home: unknown, peer: string): string | undefined;
  log(line: string): void;
  /** Tests replace the platform reads; the defaults ask the OS. */
  daemonUid?: number; uidOfPid?: (pid: number) => number | undefined | Promise<number | undefined>; helloTimeoutMs?: number;
  /** #1780 T2a: set only by a daemon that holds its project's fixed control port, which one daemon per project can bind; it alone lets a stale socket file be replaced. */
  exclusiveOwner?: boolean;
  /** #1780 T2a-2c: serves the session's JSON-RPC. Without it every request after the hello gets -32601 "not served yet". Returning undefined closes the connection (the serve step wrote its own reason). */
  serve?: (session: McpSession, hello: McpHello, write: (line: string) => boolean, close: () => void, evidence: ClaudeChannelEvidence) => Promise<McpSessionServer | undefined>;
  channelEvidence?: (hello: McpHello) => ClaudeChannelEvidence | Promise<ClaudeChannelEvidence>;
  onSession?: (session: McpSession, socket: Socket) => void; onClose?: (session: McpSession) => void;
}
type McpEndpointResult = { ok: true; endpoint: McpEndpoint } | { ok: false; refusal: string };

const HELLO_BYTES = 8192, LINE_BYTES = 1024 * 1024, HELLO_MS = 5000, PEER = /^[a-z][a-z0-9-]{0,31}$/;

/** The hello's optional fields mirror what the bridge sends on its control connect; roles, profile and catalog are never taken from it. */
export type McpHello = { v: 1; mode: McpMode; peer: string; pid: number; ppid: number; cwd: string; home?: string; token: string;
  session?: string; claudeSessionId?: string; launchId?: string; projectRoot?: string; permissionTool?: boolean; deliveryOnly?: boolean; relay?: boolean; channelRequested?: boolean; standby?: boolean; reconnect?: boolean; projectId?: string; instanceId?: string };
type Hello = McpHello;
const HELLO_KEYS = new Set(["v", "mode", "peer", "pid", "ppid", "cwd", "home", "token", "session", "claudeSessionId", "launchId", "projectRoot", "permissionTool", "deliveryOnly", "relay", "channelRequested", "standby", "reconnect", "projectId", "instanceId"]);

/** One hello line, parsed. Anything unexpected is a refusal; the caller closes the connection without a reply. */
function validateHello(line: string, token: string): Hello | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const hello = value as Record<string, unknown>;
  if (Object.keys(hello).some(key => !HELLO_KEYS.has(key))) return undefined;
  if (hello.v !== 1 || (hello.mode !== "channel" && hello.mode !== "tools")) return undefined;
  if (typeof hello.peer !== "string" || !PEER.test(hello.peer) || ["user", "hub", "digest"].includes(hello.peer)) return undefined;
  for (const key of ["pid", "ppid"] as const) if (!Number.isSafeInteger(hello[key]) || (hello[key] as number) <= 0 || (hello[key] as number) > 2_147_483_647) return undefined;
  if (typeof hello.cwd !== "string" || hello.cwd.length === 0 || hello.cwd.length > 4096) return undefined;
  if (hello.home !== undefined && (typeof hello.home !== "string" || hello.home.length > 4096)) return undefined;
  // The same limits the control path applies: a session label, a Claude session uuid, a launch id of at most 128 characters, a project root of at most 4096.
  if (hello.session !== undefined && (typeof hello.session !== "string" || hello.session.length > 64)) return undefined;
  if (hello.claudeSessionId !== undefined && !isClaudeSessionUuid(hello.claudeSessionId)) return undefined;
  if (hello.launchId !== undefined && (typeof hello.launchId !== "string" || hello.launchId.length === 0 || hello.launchId.length > 128)) return undefined;
  if (hello.projectRoot !== undefined && (typeof hello.projectRoot !== "string" || hello.projectRoot.length === 0 || hello.projectRoot.length > 4096)) return undefined;
  for (const key of ["projectId", "instanceId"] as const) {
    const value = hello[key];
    if (value !== undefined && (typeof value !== "string" || !value || value.length > 128 || /[\p{Cc}\p{Cf}]/u.test(value))) return undefined;
  }
  for (const key of ["permissionTool", "deliveryOnly", "relay", "channelRequested", "standby", "reconnect"] as const) if (hello[key] !== undefined && typeof hello[key] !== "boolean") return undefined;
  if (typeof hello.token !== "string") return undefined;
  const given = Buffer.from(hello.token), expected = Buffer.from(token);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  return value as Hello;
}

/** The owner of a process id, from `ps`, asked without blocking the daemon's loop; undefined when the process is gone or ps is unavailable. */
function uidOfProcess(pid: number): Promise<number | undefined> {
  return new Promise(resolve => {
    execFile("ps", ["-o", "uid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }, (error, stdout) => {
      const uid = error ? NaN : Number(String(stdout).trim());
      resolve(Number.isSafeInteger(uid) ? uid : undefined);
    });
  });
}

/** `0700`, owned by this user, a real directory: the one rule for the run directory and the project directory. */
function privateDirectory(path: string, uid: number | undefined, label: string): string | undefined {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) return `the MCP ${label} ${path} is not a plain directory; remove it and restart the hub`;
  if (uid !== undefined && info.uid !== uid) return `the MCP ${label} ${path} belongs to another user; remove it and restart the hub`;
  if ((info.mode & 0o077) !== 0) return `the MCP ${label} ${path} is group or world accessible (mode ${(info.mode & 0o777).toString(8)}); run chmod 700 ${path} and restart the hub`;
  return undefined;
}

/** Create-or-verify without a check first: a second hub creating the same directory is not an error, and whoever made it, `privateDirectory` judges what is there. */
function ensurePrivateDirectory(path: string, uid: number | undefined, label: string): string | undefined {
  try { mkdirSync(path, { mode: 0o700 }); chmodSync(path, 0o700); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return privateDirectory(path, uid, label);
}

/** What a probe of the socket path found: a hub that connected, a path nobody serves (only ECONNREFUSED or ENOENT), or a result that cannot be judged (a timeout, EACCES or any other error), which keeps the refusal and names itself. */
type Probe = { state: "live" } | { state: "stale" } | { state: "unknown"; detail: string };
function answers(path: string): Promise<Probe> {
  return new Promise(resolve => {
    const probe = createConnection(path);
    const done = (result: Probe) => { probe.destroy(); resolve(result); };
    probe.once("connect", () => done({ state: "live" }));
    probe.once("error", error => {
      const code = (error as NodeJS.ErrnoException).code ?? "error";
      done(["ECONNREFUSED", "ENOENT"].includes(code) ? { state: "stale" } : { state: "unknown", detail: code });
    });
    probe.setTimeout(1000, () => done({ state: "unknown", detail: "no answer within 1 s" }));
  });
}

/** The refusal for a probe that found a live hub or could not judge the path; undefined when the path is stale. */
function probeRefusal(path: string, probe: Probe): string | undefined {
  if (probe.state === "live") return `another hub already serves the MCP socket ${path}; stop it before starting this one`;
  if (probe.state === "unknown") return `the MCP socket ${path} could not be probed (${probe.detail}) and was left in place; check the socket's permissions or which process listens on it, then restart the hub`;
  return undefined;
}

/** Recoverers of one socket path in this process, so they run one after another. */
const recovering = new Map<string, Promise<void>>();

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
    let buffer = Buffer.alloc(0), session: McpSession | undefined, closed = false, served: McpSessionServer | undefined;
    const close = () => { closed = true; socket.destroy(); };
    const timer = setTimeout(close, options.helloTimeoutMs ?? HELLO_MS);
    timer.unref?.();
    socket.on("error", () => close());
    socket.on("close", () => { closed = true; clearTimeout(timer); served?.close(); if (session) { sessions.delete(session.id); options.onClose?.(session); } });
    // Lines are handled one at a time: the uid check awaits, and bytes that arrive meanwhile wait in the buffer.
    let draining = false;
    const drain = async () => {
      if (draining) return;
      draining = true;
      try {
        for (;;) {
          if (closed) return;
          const end = buffer.indexOf(0x0a);
          if (end < 0) { if (buffer.length > (session ? LINE_BYTES : HELLO_BYTES)) close(); return; }
          const line = buffer.subarray(0, end).toString("utf8");
          buffer = buffer.subarray(end + 1);
          if (!session) {
            // Nothing but a valid hello from this user's own process opens a session; every other outcome closes with no reply.
            const hello = line.length <= HELLO_BYTES ? validateHello(line, options.token) : undefined;
            if (!hello) return close();
            const owner = await uidOf(hello.pid);
            if (closed || socket.destroyed) return;
            if (uid !== undefined && owner !== uid) return close();
            const evidence = options.serve && hello.mode === "channel" && hello.session === undefined && hello.channelRequested !== false
              ? await options.channelEvidence?.(hello) ?? "unknown" : "unknown";
            if (closed || socket.destroyed) return;
            clearTimeout(timer);
            const label = options.accountLabel(hello.home, hello.peer);
            session = { id: randomUUID(), peer: hello.peer, mode: hello.mode, pid: hello.pid, ppid: hello.ppid, ...(label ? { accountLabel: label } : {}), connectedAt: Date.now() };
            sessions.set(session.id, session);
            options.onSession?.(session, socket);
            if (options.serve) {
              served = await options.serve(session, hello, text => { if (closed || socket.destroyed) return false; socket.write(`${text}\n`); return true; }, () => { closed = true; socket.end(); }, evidence);
              // The serve step wrote its own reason; end the connection after it so the line is flushed.
              if (!served) { closed = true; socket.end(); return; }
              // The connection may have closed while the session was admitted: the close handler ran before `served` existed.
              if (closed) { served.close(); return; }
            }
            continue;
          }
          if (served) { served.handle(line); continue; }
          // Without a `serve` step every request is answered with an error and a notification is dropped.
          let id: unknown = null, isRequest = false;
          try { const message = JSON.parse(line); if (message && typeof message === "object" && "id" in message && message.method !== undefined) { id = message.id; isRequest = true; } } catch { isRequest = true; }
          if (isRequest) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "not served yet" } })}\n`);
        }
      } finally { draining = false; }
    };
    socket.on("data", chunk => {
      if (closed) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      // The same bound drain() applies to one line also holds while it awaits the uid check: a hello plus one request before the session, two lines after it.
      if (buffer.length + bytes.length > (session ? LINE_BYTES + LINE_BYTES : HELLO_BYTES + LINE_BYTES)) return close();
      buffer = Buffer.concat([buffer, bytes]);
      void drain();
    });
  });

  const bind = () => new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(path, () => { server.off("error", reject); resolve(); }); });
  try { await bind(); }
  catch (error) {
    // bind() is the claim, and an existing path is replaced in one case only: a daemon that holds its project's fixed control port (`exclusiveOwner`) is the one process that can create this
    // socket, so no second recoverer exists; it still refuses anything that answers, is not a socket of this user, or changed between the two looks (#329, #1780 T2a).
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE")
      return { ok: false, refusal: `the MCP socket ${path} could not be opened (${(error as NodeJS.ErrnoException).code ?? "error"}); check the directory and restart the hub` };
    // Recoverers in this process take turns: a second one looks only after the first has bound, and then finds a socket that answers. A recoverer in another process cannot exist; the port is the lock.
    const previous = recovering.get(path) ?? Promise.resolve();
    let release = () => {};
    const mine = new Promise<void>(resolve => { release = resolve; });
    recovering.set(path, mine);
    await previous;
    try {
      const found = probeRefusal(path, await answers(path));
      if (found) return { ok: false, refusal: found };
      const stale = `a stale MCP socket ${path} is left from a hub that did not stop cleanly; delete that file and restart the hub`;
      if (!options.exclusiveOwner) return { ok: false, refusal: stale };
      try {
        const first = lstatSync(path);
        if (!first.isSocket() || (uid !== undefined && first.uid !== uid)) return { ok: false, refusal: stale };
        const again = probeRefusal(path, await answers(path));
        if (again) return { ok: false, refusal: again };
        const second = lstatSync(path);
        if (second.ino !== first.ino || second.dev !== first.dev) return { ok: false, refusal: stale };
        unlinkSync(path);
      } catch { return { ok: false, refusal: stale }; }
      // The file is gone: a failed retry is its own error, not the stale-file instruction.
      try { await bind(); }
      catch (error) { return { ok: false, refusal: `the MCP socket ${path} could not be opened after replacing a stale file (${(error as NodeJS.ErrnoException).code ?? "error"}); check the directory and restart the hub` }; }
    } finally { release(); if (recovering.get(path) === mine) recovering.delete(path); }
    options.log(`mcp endpoint replaced a stale socket at ${path}`);
  }
  try { chmodSync(path, 0o600); } catch { server.close(); return { ok: false, refusal: `the MCP socket ${path} could not be made private; check the directory and restart the hub` }; }
  options.log(`mcp endpoint listening on ${path}`);
  return { ok: true, endpoint: {
    path, sessions: () => [...sessions.values()],
    stop: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  } };
}
