import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CLAUDE_CHANNEL } from "../../../src/cli/launch.ts"; // loaded first: the launch definition below needs this module initialized (a module cycle)
import { realPath } from "../../../src/hub/project.ts";
import { profile, sandboxAvailable } from "../../../src/local/sandbox.ts";
import { type Cause, type ProofContext, type ProofResult, type ProofResults } from "../types.ts";

// #1808 T3: the `channel-flag-parse` leg of claude-channel (watch only, gate observe). The installed Claude Code is started three times under the codex leg's setup: the macOS seatbelt
// (src/local/sandbox.ts profile(), network false, plus `(deny network*)`), a private HOME, TMPDIR and CLAUDE_CONFIG_DIR, no account, stdin closed, no prompt and the same-process network
// control of codex-sandbox-launcher.py before every run. claude-channel-parse.py holds the three runs and the rules: with random option names the error must name the FIRST of two
// invalid options and not the second (so a parser that reports the last or all of them is not-run), must name one invalid option, and with the launcher's channel flag and value placed
// before an invalid option must name only that option. The flag and value come from the launcher's own source (claudeNativeLaunch), never a copy. Only the third run can fail the leg,
// and only when the first two passed and it names the channel flag. A zero exit, a session start, a timeout, oversized output or a failed control is not-run. Option names are compared
// as whole tokens and nothing else of the output is compared, kept or written. This proves only that the parser still accepts the flag: not that a live session accepts channel
// messages. No real Claude parse error is recorded, so a real candidate may always be not-run; written from the rules and tested only with fake executables.
const LEG = "channel-flag-parse";
const FAILURE_CAUSES: readonly Cause[] = ["proof-failed", "timeout", "cancelled", "cleanup"];
const proof = (status: ProofResult["status"], cause: Cause): ProofResult => ({ status, cause });
const here = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));
const within = (root: string, value: string): boolean => {
  const suffix = relative(realPath(root), realPath(value));
  return suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix);
};
function read(file: string, maximum: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const info = fstatSync(fd); if (!info.isFile() || info.size > maximum) throw new Error("invalid file"); return readFileSync(fd); }
  finally { closeSync(fd); }
}
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
interface Driver { status: unknown; cause: unknown; version: unknown; promptsSent: unknown; kind: unknown; groupGone: unknown; survivor: unknown }

/** The flag and its value exactly as the launcher builds them. */
export async function launcherChannelArguments(): Promise<[string, string] | undefined> {
  const { claudeNativeLaunch } = await import("../../../src/adapters/definitions/native-cli-claude-launch.ts");
  const plan = claudeNativeLaunch({ instance: "compat", form: "interactive", projectRoot: "/", stateDir: "/", entrypoint: "compat", userArgs: [], unattended: false, preview: true, env: {} } as never);
  const [flag, value] = plan.args;
  return typeof flag === "string" && typeof value === "string" && /^--[a-z][a-z-]*$/.test(flag) && value === CLAUDE_CHANNEL && value.length <= 256 ? [flag, value] : undefined;
}

export async function runClaudeChannelProofs(context: ProofContext, sandboxExec = "/usr/bin/sandbox-exec"): Promise<ProofResults> {
  if (context.id !== "claude-channel") return {};
  const fail = (cause: Cause, status: ProofResult["status"] = "fail"): ProofResults => ({ [LEG]: proof(status, cause) });
  const python = Bun.which("python3", { PATH: context.env.PATH ?? "" });
  if (!python) return fail("install-unavailable", "not-run");
  if (!sandboxAvailable() && sandboxExec === "/usr/bin/sandbox-exec") return fail("platform", "not-run");
  try {
    for (const key of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME", "CLAUDE_CONFIG_DIR"]) {
      const value = context.env[key];
      if (!value || !isAbsolute(value) || !within(context.root, value)) return fail("input", "not-run");
    }
    if (realPath(context.env.HOME!) !== realPath(context.home)) return fail("input", "not-run");
    const command = context.artifact.command, binary = command[0];
    if (command.length !== 1 || !binary || !isAbsolute(binary) || !within(context.prefix, binary)) return fail("input", "not-run");
    if (context.artifact.method !== "npm-exact" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(context.artifact.integrity)) return fail("input", "not-run");
    const packageRoot = realPath(context.artifact.packageRoot);
    if (!within(context.prefix, packageRoot)) return fail("input", "not-run");
    const metadata = JSON.parse(read(join(packageRoot, "package.json"), context.limits.outputBytes).toString("utf8")) as { name?: unknown; version?: unknown };
    if (metadata.name !== "@anthropic-ai/claude-code" || metadata.version !== context.version) return fail("integrity", "fail");
    const channel = await launcherChannelArguments();
    if (!channel) return fail("input", "not-run");
    const watched = [binary, join(packageRoot, "package.json")];
    const before = watched.map(file => digest(read(file, context.limits.artifactBytes)));
    const directory = join(context.root, "capabilities-claude-channel");
    const work = join(directory, "work"), claudeHome = join(work, "claude-home"), tmp = join(work, "tmp"), launcherDir = join(directory, "launcher");
    for (const dir of [directory, work, claudeHome, tmp, launcherDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const launcher = join(launcherDir, "codex-sandbox-launcher.py");
    copyFileSync(here("codex-sandbox-launcher.py"), launcher);
    const nodePath = Bun.which("node", { PATH: context.env.PATH ?? "" });
    // The codex leg's rule: the profile starts from `(deny default)`, so only what the candidate and the launcher need is readable and `work` is the only writable folder.
    const readAllow = [context.prefix, launcherDir, dirname(realPath(python)), ...(nodePath ? [dirname(realPath(nodePath))] : [])];
    const sandboxProfile = `${profile(work, false, readAllow)}\n(deny network*)`;
    const output = join(directory, "result.json"), config = join(directory, "input.json");
    const env: Record<string, string> = { PATH: context.env.PATH ?? "", HOME: join(work, "home"), CLAUDE_CONFIG_DIR: claudeHome, TMPDIR: `${tmp}/`, NO_COLOR: "1", CI: "1" };
    mkdirSync(env.HOME!, { recursive: true, mode: 0o700 });
    writeFileSync(config, JSON.stringify({ root: directory, output, version: context.version, sandboxExec, profile: sandboxProfile, python, launcher, argv: [binary], env, cwd: work,
      channelFlag: channel[0], channelValue: channel[1], maxBytes: context.limits.outputBytes, runSeconds: Math.max(1, Math.min(10, Math.floor(context.limits.legMs / 1000 / 4))) }), { flag: "wx", mode: 0o600 });
    const run = await context.run([python, "-I", here("claude-channel-parse.py"), config], {
      cwd: context.cwd, env: { PATH: context.env.PATH ?? "", HOME: context.home, TMPDIR: context.env.TMPDIR ?? tmp, LANG: "C", LC_ALL: "C" }, signal: context.signal,
      timeoutMs: context.limits.legMs, maxBytes: context.limits.outputBytes,
    });
    if (!run.ownedStopConfirmed || run.survivorDetected) return fail("cleanup");
    if (context.signal.aborted) return fail("cancelled");
    if (run.timedOut) return fail("timeout");
    const after = watched.map(file => digest(read(file, context.limits.artifactBytes)));
    if (before.some((hash, index) => hash !== after[index])) return fail("integrity");
    let result: Partial<Driver>;
    try { result = JSON.parse(read(output, context.limits.outputBytes).toString("utf8")) as Partial<Driver>; } catch { return fail("proof-failed"); }
    if (!result || typeof result !== "object" || result.kind !== "claude-channel" || result.version !== context.version || result.promptsSent !== 0) return fail("proof-failed");
    if (result.groupGone !== true || result.survivor !== false) return fail("cleanup");
    if (result.status === "not-run") return fail(result.cause === "platform" ? "platform" : "input", "not-run");
    if (result.status === "pass" && result.cause === "ok" && run.exitCode === 0) return { [LEG]: proof("pass", "ok") };
    const cause = typeof result.cause === "string" && (FAILURE_CAUSES as readonly string[]).includes(result.cause) ? result.cause as Cause : "proof-failed";
    return fail(cause);
  } catch { return fail(context.signal.aborted ? "cancelled" : "proof-failed"); }
}
