import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CLAUDE_LAUNCH_POLICY, CODEX_LAUNCH_POLICY } from "../adapters/definitions/native-launch-policy.ts";
import { shellQuote } from "./shell-quote.ts";

/** The oldest daemon whose `status` a launch line may rest on: companion CLI contract v2 shipped in 0.53.0 (#1963). */
export const LAUNCH_LINE_MIN_DAEMON = "0.53.0";

/** ahub's own control flags: a companion's launch may not carry them through to `ahub <kind>` (#1963). The native flags the hub owns come from each adapter's launch policy, the list `nativeLaunchArguments` rejects with. */
const HUB_OWNED = new Set(["--as", "--project", "--live-test", "--print-command", "--dry-run"]);

interface LaunchLineRequest { kind: string; exec?: string; launchArgs: string[] }

const USAGE = "usage: ahub launch-line <kind> --json [--exec <absolute-path|self>] [-- <launch arguments>]";

/** `args` is everything after `launch-line`. Returns the request, or the fixed refusal text. */
export function parseLaunchLineArgs(args: readonly string[]): LaunchLineRequest | { refusal: string } {
  const [kind, format, ...tail] = args;
  if (!kind || format !== "--json") return { refusal: USAGE };
  let exec: string | undefined, launchArgs: string[] = [];
  for (let index = 0; index < tail.length; index++) {
    const arg = tail[index]!;
    if (arg === "--") { launchArgs = tail.slice(index + 1); break; }
    if (arg !== "--exec" || exec !== undefined) return { refusal: USAGE };
    exec = tail[++index];
    if (!exec) return { refusal: USAGE };
  }
  const refused = refuseLaunchArgs(kind, launchArgs);
  return refused ? { refusal: refused } : { kind, ...(exec !== undefined ? { exec } : {}), launchArgs };
}

/** A launch whose options cannot be kept is refused, never shortened. */
function refuseLaunchArgs(kind: string, launchArgs: readonly string[]): string | undefined {
  const owned = kind === "codex" ? CODEX_LAUNCH_POLICY.ownedFlags : kind === "claude" ? CLAUDE_LAUNCH_POLICY.ownedFlags : [];
  for (const arg of launchArgs) {
    if (/[\x00-\x1f\x7f-\x9f]/.test(arg)) return "launch options cannot be kept: an argument contains a control character";
    const nativeOwned = owned.find(flag => arg === flag || arg.startsWith(`${flag}=`));
    if (nativeOwned) return `launch options cannot be kept: ${nativeOwned} is owned by ahub; remove it from the launch`;
    const name = arg.startsWith("--") ? arg.split("=", 1)[0]! : arg;
    if (HUB_OWNED.has(name)) return `launch options cannot be kept: ${name} is owned by ahub; remove it from the launch`;
  }
  return undefined;
}

/** The executable words of the printed command. `self` is this process's runtime and entry file, which runs without `ahub` on PATH. */
export function resolveLaunchExecutable(exec: string | undefined, self: { runtime: string; entry: string }): string[] | { refusal: string } {
  if (exec === undefined) return ["ahub"];
  const target = exec === "self" ? [self.runtime, self.entry] : [exec];
  for (const path of target) {
    if (!path.trim() || !isAbsolute(path)) return { refusal: "--exec must be an absolute path or self" };
    try {
      if (!statSync(path).isFile()) return { refusal: `--exec ${path} is not a file` };
      if (path === target[0]) accessSync(path, constants.X_OK);
      else accessSync(path, constants.R_OK);
    } catch { return { refusal: `--exec ${path} is not runnable` }; }
  }
  return target;
}

const core = (version: string): { parts: [number, number, number]; pre: boolean } | undefined => {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  return match ? { parts: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] !== undefined } : undefined;
};

/** The daemon reports its version in `status`; an unreadable or older one never yields a join line. A prerelease sorts below its release, so 0.53.0-rc.1 does not meet 0.53.0; build metadata is ignored. */
export function daemonMeetsContract(daemonVersion: unknown, minimum: string = LAUNCH_LINE_MIN_DAEMON): boolean {
  const have = typeof daemonVersion === "string" ? core(daemonVersion) : undefined, need = core(minimum);
  if (!have || !need) return false;
  for (let index = 0; index < 3; index++) if (have.parts[index]! !== need.parts[index]!) return have.parts[index]! > need.parts[index]!;
  return !have.pre || need.pre; // ponytail: a prerelease floor compares equal to any prerelease of itself; the floor is a plain release, so the case never arises. Upgrade: compare prerelease identifiers per semver if a prerelease floor is ever set.
}

// A word that starts with `=` is quoted: zsh expands `=word` to a command's path.
const plain = (value: string): string => /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(value) ? value : shellQuote(value);

/** The command a terminal runs. Throws rather than ever returning a blank one. */
export function buildLaunchLineCommand(project: string, kind: string, executable: readonly string[], launchArgs: readonly string[]): string {
  if (!executable.length || executable.some(word => !word.trim())) throw new Error("launch line would be blank");
  const command = [...executable.map(plain), "--project", shellQuote(project), kind, ...launchArgs.map(plain)].join(" ");
  if (!command.trim()) throw new Error("launch line would be blank");
  return command;
}
