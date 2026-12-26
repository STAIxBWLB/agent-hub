import { execFile, spawnSync } from "node:child_process";

export type ClaudeChannelEvidence = "development-channel-launch" | "inherited-marker" | "launch-unverified" | "unknown" | "unreported";
type ClaudeAttachMode = "channel" | "tools-only";

/** Internal host-observer seam; tests may replace only the raw process row. */
// used-by: test/fakes/claude-channel-parent.ts
export const claudeParentCommandPort: { read: (ppid: number) => string | undefined } = { read: readClaudeParentCommand };

const TARGETS = new Set(["plugin:agent-hub@agent-hub", "server:agent-hub"]);
const DISABLING = new Set(["-p", "--print", "--output-format", "--background", "--detach", "--daemon", "daemon", "bg", "bg-spare"]);

// ponytail: current native launches expose only a flattened direct-parent argv row; this does not prove registration or authenticate the host. Replace it with an explicit per-server client opt-in when Claude publishes one.
/** Classify a flattened `ps` command only when its leading argv tokens are unambiguous. */
export function classifyClaudeParentCommand(command: string, rejectedArgument?: (position: number) => void): ClaudeChannelEvidence {
  if (!command || command.length > 4096 || /[\n\r\0]/.test(command)) return "launch-unverified";
  const argv = command.trim().split(/\s+/);
  const executable = argv[0]?.split("/").at(-1);
  const reject = (position: number): ClaudeChannelEvidence => { rejectedArgument?.(position); return "launch-unverified"; };
  if (executable !== "claude") return reject(0);
  if (argv[1] !== "--dangerously-load-development-channels") return reject(1);
  if (argv.length < 3 || !TARGETS.has(argv[2]!)) return reject(2);
  // The channel flag is ignored by print/background/daemon forms. A later repeated
  // flag can change the selected channels, so those commands fail closed as well.
  const rejected = argv.slice(3).findIndex(arg => DISABLING.has(arg) || arg.startsWith("--print=") || arg.startsWith("--output-format=") || arg.startsWith("-p") || arg === "--dangerously-load-development-channels" || arg.startsWith("--dangerously-load-development-channels="));
  if (rejected >= 0) return reject(rejected + 3);
  return "development-channel-launch";
}

function readClaudeParentCommand(ppid: number): string | undefined {
  try {
    const result = spawnSync("/bin/ps", ["-ww", "-p", String(ppid), "-o", "command="], {
      encoding: "utf8", timeout: 1500, maxBuffer: 4096,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string" || !result.stdout.trim() || result.stdout.trim().includes("\n")) return undefined;
    return result.stdout.trim();
  } catch {
    return undefined;
  }
}

/** The plugin's direct parent is Claude Code. Failure to read its bounded process row is unknown. */
// used-by: test/claude-channel-evidence.test.ts
export function claudeChannelEvidence(env: NodeJS.ProcessEnv = process.env, ppid = process.ppid, read: (pid: number) => string | undefined = claudeParentCommandPort.read): ClaudeChannelEvidence {
  if (env.AGENTHUB_CHANNEL !== "1") return "unknown";
  if (!Number.isSafeInteger(ppid) || ppid <= 1) return "unknown";
  try {
    const command = read(ppid);
    if (!command || process.ppid !== ppid) return "unknown";
    return classifyClaudeParentCommand(command);
  } catch { return "unknown"; }
}

/** Tests may substitute the raw parent row, but this function always checks the inherited marker and classifier. */
export function currentClaudeChannelEvidence(): ClaudeChannelEvidence {
  return claudeChannelEvidence();
}

// The relay allows 3 s to connect. The endpoint can spend 2 s on the uid lookup alone.
const RELAY_ATTEMPT_MS = 400;
type RelayFailure = "timeout" | "ps failure" | "missing row" | "parent mismatch";
type SnapshotReader = (pid: number, ppid: number) => Promise<string | undefined>;

function readClaudeRelayRow(pid: number, signal: AbortSignal, includeCommand: boolean): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const args = ["-ww", "-p", String(pid), "-o", "pid=", "-o", "ppid="];
    if (includeCommand) args.push("-o", "command=");
    execFile("/bin/ps", args, {
      encoding: "utf8", signal, maxBuffer: 8192, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || (error.code === 1 && !stdout && !stderr)) resolve("");
      else reject(error);
    });
  });
}

function processRow(raw: string, includeCommand: boolean) {
  const format = includeCommand ? /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\S[^\r\n]*)\n?$/ : /^[ \t]*(\d+)[ \t]+(\d+)[ \t]*\n?$/;
  const row = raw.length <= 8192 && format.exec(raw);
  if (!row) return undefined;
  return { pid: Number(row[1]), ppid: Number(row[2]), command: row[3] ?? "" };
}

/** A snapshot reader supplies both rows at once. Separate ps calls must bracket the parent with two relay checks. */
async function readClaudeRelayRows(pid: number, ppid: number, signal: AbortSignal, until: number, read?: SnapshotReader):
  Promise<{ command: string } | { cause: RelayFailure }> {
  if (read) {
    const snapshot = await read(pid, ppid);
    if (!snapshot || snapshot.length > 8192) return { cause: "missing row" };
    const rows = snapshot.trimEnd().split("\n").map(raw => processRow(raw, true));
    if (rows.length !== 2 || rows.some(row => !row)) return { cause: "missing row" };
    const parent = rows.find(row => row?.pid === ppid);
    if (!parent || !rows.some(row => row?.pid === pid && row.ppid === ppid)) return { cause: "parent mismatch" };
    return { command: parent.command };
  }
  let command = "";
  for (const target of [pid, ppid, pid]) {
    if (performance.now() >= until) return { cause: "timeout" };
    const isParent = target === ppid;
    const row = processRow(await readClaudeRelayRow(target, signal, isParent), isParent);
    if (!row) return { cause: "missing row" };
    if (row.pid !== target || (target === pid && row.ppid !== ppid)) return { cause: "parent mismatch" };
    if (isParent) command = row.command;
  }
  return { command };
}

/** The hello supplies candidate pids only. Bound the whole observation, including one retry. */
export async function claudeRelayParentEvidence(pid: number, ppid: number, read?: SnapshotReader, log?: (line: string) => void): Promise<ClaudeChannelEvidence> {
  const unknown = (cause: RelayFailure): ClaudeChannelEvidence => {
    log?.(`Claude relay parent evidence unknown: ${cause}`);
    return "unknown";
  };
  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 1 || ppid <= 1 || pid === ppid) return unknown("parent mismatch");
  // A delayed timer must not extend the retry or admit stale evidence.
  const deadline = performance.now() + 2 * RELAY_ATTEMPT_MS;
  let failure: RelayFailure = "missing row";
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = performance.now();
    if (now >= deadline) return unknown("timeout");
    const until = Math.min(deadline, now + RELAY_ATTEMPT_MS);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), until - now);
    const expired = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason)));
    try {
      const result = await Promise.race([readClaudeRelayRows(pid, ppid, controller.signal, until, read), expired]);
      if ("cause" in result && result.cause === "parent mismatch") return unknown(result.cause);
      if (performance.now() >= until) { failure = "timeout"; continue; }
      if ("command" in result) return classifyClaudeParentCommand(result.command);
      // A snapshot is definitive. A missing ps row can be transient.
      if (read) return unknown(result.cause);
      failure = result.cause;
    } catch (error) {
      failure = performance.now() >= until || controller.signal.aborted || (error instanceof Error && error.name === "TimeoutError") ? "timeout" : "ps failure";
    } finally {
      clearTimeout(timer);
    }
  }
  return unknown(failure);
}
