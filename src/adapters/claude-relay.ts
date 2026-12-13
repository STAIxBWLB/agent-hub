// The bundled plugin entry. The old stdio server is loaded only when the hub does not serve the endpoint.
import { lstatSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { channelProjectBase, type ChannelProject } from "../hub/channel-project-base.ts";
import { claudeGapText, claudeHeldReason, claudeOfflineText, createGapHold, claudeReconnectDelay, claudeTerminalClose, HELD_CLOSE, WIRE_MISMATCH_CLOSE, WIRE_MISMATCH_REASON, WIRE_MISMATCH_RETRY_MS } from "./claude-connection-policy.ts";

const LINE_LIMIT = 1024 * 1024;
const REPLY_LIMIT = 8 * LINE_LIMIT;
const CONNECT_TIMEOUT_MS = 3_000;
const MAX_PENDING = 128;

type RequestId = string | number;
type Frame = { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown; data?: { closeCode?: unknown } } };
interface Descriptor { projectId: string; instanceId: string; cwd: string; mcpSocket: string; mcpServing?: boolean }
interface ConnectionEnd { code?: number; message?: string; served: boolean }
interface Connection { admitted: Promise<boolean>; ended: Promise<ConnectionEnd>; flushEarly(): void }

function readDescriptor(project: ChannelProject): Descriptor | undefined {
  try {
    const row = JSON.parse(readFileSync(join(project.stateDir, "status.json"), "utf8")) as Partial<Descriptor>;
    if (typeof row.cwd !== "string" || typeof row.projectId !== "string" || typeof row.instanceId !== "string") return;
    return row as Descriptor;
  } catch { return undefined; }
}

function endpointPath(status: Descriptor): string | undefined {
  if (status.mcpServing !== true || typeof status.mcpSocket !== "string" || !isAbsolute(status.mcpSocket) || !/^[a-zA-Z0-9_-]+$/.test(status.projectId)
    || !status.mcpSocket.endsWith(`${sep}run${sep}${status.projectId}${sep}mcp.sock`)) return;
  try {
    const file = lstatSync(status.mcpSocket), parent = lstatSync(dirname(status.mcpSocket)), uid = process.getuid?.();
    if (!file.isSocket() || !parent.isDirectory() || (file.mode & 0o777) !== 0o600 || (parent.mode & 0o777) !== 0o700) return;
    if (uid !== undefined && (file.uid !== uid || parent.uid !== uid)) return;
    return status.mcpSocket;
  } catch { return undefined; }
}

function frame(line: string): Frame {
  try { return JSON.parse(line) ?? {}; } catch { return {}; }
}
function classify({ id, method }: Frame) {
  if (typeof id === "string" || typeof id === "number") {
    if (typeof method === "string") return { kind: "request", id, method } as const;
    if (method === undefined) return { kind: "response", id } as const;
  }
  return { kind: id === undefined && typeof method === "string" ? "notification" : "invalid" } as const;
}

/** StringDecoder (via setEncoding) keeps UTF-8 splits intact; buffer only the current incomplete line. */
function lineReader(limit: number, line: (value: string) => void, overflow: () => void) {
  let buffer = "", failed = false;
  return (chunk: string) => {
    if (failed) return;
    const lines = chunk.split("\n");
    buffer += lines.shift() ?? "";
    for (const next of lines) {
      if (Buffer.byteLength(buffer) > limit) { failed = true; return overflow(); }
      if (buffer) line(buffer);
      buffer = next;
    }
    if (Buffer.byteLength(buffer) > limit) { failed = true; overflow(); }
  };
}

async function relay(project: ChannelProject, initial: Descriptor, peer: string): Promise<boolean> {
  const tools = process.env.AGENTHUB_MODE === "tools";
  const configuredHome = process.env.CLAUDE_CONFIG_DIR;
  const cwd = process.cwd(), channelRequested = process.env.AGENTHUB_CHANNEL === "1";
  const home = configuredHome && isAbsolute(configuredHome) ? configuredHome : join(homedir(), ".claude");
  const nativeSession = process.env.CLAUDE_CODE_SESSION_ID, launchId = process.env.AGENTHUB_LAUNCH_ID;
  const readyId = `ahub-relay-${crypto.randomUUID()}`;
  let socket: Socket | undefined, ready = false, initialized = false, ownsStdio = false, stopped = false;
  let previousInstance: string | undefined, terminal: string | undefined, standby = false, delayedReason: string | undefined;
  let wake: (() => void) | undefined;
  const pending = new Map<RequestId, string>();
  // #1807 T4: while a served connection is being re-established, a new tool call waits instead of failing at once.
  let reconnecting = false;
  const gap = createGapHold<{ line: string; id: RequestId }>({ expire: held => fail(held.id, "tools/call", claudeGapText(peer)) });
  const output = (line: string) => {
    const current = socket;
    if (!process.stdout.write(line + "\n") && current) {
      current.pause();
      process.stdout.once("drain", () => { if (!current.destroyed) current.resume(); });
    }
  };
  const fail = (id: RequestId, method: unknown, message: string, sent = false) => {
    const response = method === "tools/call" && !sent
      ? { result: { content: [{ type: "text", text: message }], ...(terminal === "detached by the person" ? { isError: true } : {}) } }
      : { error: { code: -32000, message } };
    output(JSON.stringify({ jsonrpc: "2.0", id, ...response }));
  };
  const offline = () => claudeOfflineText(peer, terminal ?? delayedReason);
  const forward = (line: string, message: ReturnType<typeof classify>) => {
    if (!socket || socket.destroyed || !ready || socket.writableLength > LINE_LIMIT || (message.kind === "request" && pending.size >= MAX_PENDING)) {
      if (message.kind !== "request") return;
      const { id, method } = message;
      if (reconnecting && !terminal && method === "tools/call" && gap.add({ line, id }, MAX_PENDING - pending.size)) return;
      fail(id, method, offline());
      return;
    }
    if (message.kind === "request") pending.set(message.id, message.method);
    socket.write(line + "\n");
  };
  const end = () => {
    stopped = true;
    process.stdin.pause();
    wake?.();
    socket?.destroy();
  };
  const delay = (ms: number) => new Promise<void>(resolve => {
    const timer = setTimeout(() => { wake = undefined; resolve(); }, ms);
    wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
  });

  const connect = (status: Descriptor, path: string, token: string): Connection => {
    let admit!: (value: boolean) => void, finish!: (value: ConnectionEnd) => void;
    const admitted = new Promise<boolean>(resolve => { admit = resolve; });
    const ended = new Promise<ConnectionEnd>(resolve => { finish = resolve; });
    const link = createConnection(path);
    socket = link;
    let served = false, code: number | undefined, message: string | undefined, refused = false;
    const earlyLines: string[] = [];
    let earlyBytes = 0;
    const flushEarly = () => {
      if (!ownsStdio || link.destroyed) return;
      earlyBytes = 0;
      for (const early of earlyLines.splice(0)) output(early);
    };
    link.setEncoding("utf8");
    const deadline = setTimeout(() => link.destroy(), CONNECT_TIMEOUT_MS);
    link.on("error", () => link.destroy());
    link.once("connect", () => {
      const hello = { v: 1, mode: tools ? "tools" : "channel", relay: true, peer, pid: process.pid, ppid: process.ppid, cwd, home, token,
        projectId: initial.projectId, instanceId: status.instanceId, projectRoot: initial.cwd, channelRequested, standby, reconnect: initialized,
        ...(project.session ? { session: project.session.label } : {}),
        ...(nativeSession && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(nativeSession) ? { claudeSessionId: nativeSession } : {}),
        ...(launchId && launchId.length <= 128 ? { launchId } : {}),
        ...(tools && process.env.AGENTHUB_PERMISSION_TOOL === "1" ? { permissionTool: true } : {}),
        ...(process.env.AGENTHUB_DELIVERY_ONLY === "true" ? { deliveryOnly: true } : {}),
      };
      link.write(JSON.stringify(hello) + "\n" + JSON.stringify({ jsonrpc: "2.0", id: readyId, method: "ping" }) + "\n");
    });
    link.on("data", lineReader(REPLY_LIMIT, line => {
      if (refused || link.destroyed) return;
      const response = frame(line);
      if (response.id === null && response.error?.code === -32000) {
        code = Number.isSafeInteger(response.error.data?.closeCode) ? response.error.data?.closeCode as number : undefined;
        message = typeof response.error.message === "string" ? response.error.message : undefined;
        refused = true;
        link.destroy();
        return;
      }
      const messageFrame = classify(response);
      if (messageFrame.kind === "response" && messageFrame.id === readyId) {
        if (response.error || response.result === undefined) { link.destroy(); return; }
        if (served) return;
        clearTimeout(deadline);
        ready = served = true;
        admit(true);
        delayedReason = undefined;
        reconnecting = false;
        if (initialized && previousInstance !== undefined && previousInstance !== status.instanceId)
          output(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
        previousInstance = status.instanceId;
        flushEarly();
        // Held calls were never written to a socket: run them now, in arrival order.
        if (ownsStdio) for (const held of gap.release()) forward(held.line, { kind: "request", id: held.id, method: "tools/call" });
        return;
      }
      if (!served || !ownsStdio) {
        earlyBytes += Buffer.byteLength(line);
        if (earlyBytes > REPLY_LIMIT) { link.destroy(); return; }
        earlyLines.push(line);
        return;
      }
      if (messageFrame.kind === "response") {
        if (pending.get(messageFrame.id) === "initialize" && !response.error) initialized = true;
        pending.delete(messageFrame.id);
      }
      output(line);
    }, () => link.destroy()));
    link.once("close", () => {
      clearTimeout(deadline);
      ready = false;
      socket = undefined;
      admit(false);
      finish({ served, code, message });
    });
    return { admitted, ended, flushEarly };
  };

  const connectTarget = (status: Descriptor | undefined): Connection | undefined => {
    const path = status && endpointPath(status);
    if (!status || !path) return;
    try {
      const token = readFileSync(join(project.stateDir, "control-token"), "utf8").trim();
      return token ? connect(status, path, token) : undefined;
    } catch { return undefined; }
  };

  // Choose before reading stdin. A stale descriptor or refused probe must leave initialize for the bridge.
  if (project.root && project.root !== initial.cwd) return false;
  let connection = connectTarget(initial);
  if (!connection) return false;
  if (!(await connection.admitted) || !ready) { await connection.ended; return false; }

  ownsStdio = true;
  process.stdin.setEncoding("utf8");
  process.stdin.once("end", end);
  process.stdin.once("close", end);
  process.stdin.on("error", end);
  process.stdout.on("error", end);
  process.stdin.on("data", lineReader(LINE_LIMIT, line => forward(line, classify(frame(line))), end));
  connection.flushEarly();

  for (let attempt = 0; !stopped && !terminal; attempt++) {
    const ended = await connection?.ended;
    if (stopped) break;
    if (ended?.served) attempt = 0;
    terminal = claudeTerminalClose(ended?.code, peer);
    if (ended?.code === HELD_CLOSE) {
      standby = true;
      delayedReason = ended.message?.includes("off roster") ? `${peer} is off roster; a person can add it with ahub roster add ${peer}` : claudeHeldReason(peer);
    } else if (ended?.code === WIRE_MISMATCH_CLOSE) delayedReason = WIRE_MISMATCH_REASON;
    for (const [id, method] of pending) {
      fail(id, method, terminal ? offline() : "Hub connection closed; the outcome may be unknown. Inspect the hub before repeating the request.", true);
    }
    pending.clear();
    // A served connection that closed without a terminal, standby or wire-mismatch reason is a gap; the hold lasts until the next one is ready.
    reconnecting = !terminal && ended?.code !== HELD_CLOSE && ended?.code !== WIRE_MISMATCH_CLOSE && (reconnecting || ended?.served === true);
    if (!reconnecting) for (const held of gap.release()) fail(held.id, "tools/call", offline());
    if (terminal) break;
    await delay(ended?.code === WIRE_MISMATCH_CLOSE ? WIRE_MISMATCH_RETRY_MS : claudeReconnectDelay(attempt));
    if (stopped) break;
    const status = readDescriptor(project);
    if (status && (status.projectId !== initial.projectId || status.cwd !== initial.cwd)) {
      terminal = claudeTerminalClose(4404, peer);
      for (const held of gap.release()) fail(held.id, "tools/call", offline());
      break;
    }
    connection = connectTarget(status);
  }
  if (terminal && !stopped) console.error(`[agent-hub] stopped reconnecting: ${terminal}`);
  return true;
}

async function resolveProject(): Promise<ChannelProject | undefined> {
  const peer = process.env.AGENTHUB_PEER_ID;
  if (process.env.AGENTHUB_MODE !== "tools" && peer && peer !== "claude" && process.env.AGENTHUB_PROJECT_DIR) {
    const { channelProject, channelProjectRoles } = await import("../hub/channel-project.ts");
    return channelProject(process.cwd(), process.env, channelProjectRoles);
  }
  return channelProjectBase(process.cwd(), process.env);
}

const project = await resolveProject();
const status = project && readDescriptor(project);
const peer = process.env.AGENTHUB_PEER_ID ?? (process.env.AGENTHUB_MODE === "tools" ? "" : "claude");
if (!project || !status || !/^[a-z][a-z0-9-]{0,31}$/.test(peer) || !(await relay(project, status, peer)))
  await import("./claude-channel.ts");
