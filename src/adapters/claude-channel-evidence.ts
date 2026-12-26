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

// The relay allows 3 s to connect, including up to 2 s for the endpoint's uid lookup.
const RELAY_ATTEMPT_MS = 400;
type RelayFailure = "timeout" | "ps failure" | "missing row" | "parent mismatch";

function readClaudeRelayRow(pid: number, signal: AbortSignal, includeCommand: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["-ww", "-p", String(pid), "-o", "pid=", "-o", "ppid="];
    if (includeCommand) args.push("-o", "command=");
    execFile("/bin/ps", args, {
      encoding: "utf8", signal, maxBuffer: 8192, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    }, (error, stdout, stderr) => {
      if (!error) resolve(stdout);
      else if (error.code === 1 && !stdout && !stderr) resolve("");
      else reject(error);
    });
  });
}

/** The hello supplies candidate pids only. Bracket the parent read with two checks of the relay. */
export async function claudeRelayParentEvidence(pid: number, ppid: number, read = readClaudeRelayRow, log?: (line: string) => void): Promise<ClaudeChannelEvidence> {
  const unknown = (cause: RelayFailure): ClaudeChannelEvidence => {
    log?.(`Claude relay parent evidence unknown: ${cause}`);
    return "unknown";
  };
  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || pid <= 1 || ppid <= 1 || pid === ppid) return unknown("parent mismatch");
  // Timers can run late when the daemon is busy. A retry gets only the time left.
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
      let command = "";
      for (const target of [pid, ppid, pid]) {
        const isParent = target === ppid;
        const raw = await Promise.race([read(target, controller.signal, isParent), expired]);
        const format = isParent ? /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\S[^\r\n]*)\n?$/ : /^[ \t]*(\d+)[ \t]+(\d+)[ \t]*\n?$/;
        const row = raw.length <= 8192 && format.exec(raw);
        if (!row) { failure = "missing row"; break; }
        if (Number(row[1]) !== target || (target === pid && Number(row[2]) !== ppid)) return unknown("parent mismatch");
        if (performance.now() >= until) { failure = "timeout"; break; }
        if (isParent) command = row[3]!;
        else if (command) return classifyClaudeParentCommand(command);
      }
    } catch (error) {
      failure = performance.now() >= until || controller.signal.aborted || (error instanceof Error && error.name === "TimeoutError") ? "timeout" : "ps failure";
    } finally {
      clearTimeout(timer);
    }
  }
  return unknown(failure);
}
