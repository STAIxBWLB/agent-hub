import { isAbsolute } from "node:path";
import { childEnv } from "../../hub/child-process.ts";
import { withoutOrcaEnv } from "../../hub/orca-env.ts";

const accountHomes = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  kimi: "KIMI_CODE_HOME",
  qwen: "QWEN_HOME",
  pi: "PI_CODING_AGENT_DIR",
} as const;

type GovernedKind = keyof typeof accountHomes;
type SuiteLaunchResult =
  | { status: "applied"; env: Record<string, string>; args: string[]; account: string | null }
  | { status: "off" | "missing" | "failed" | "timeout" };

const safeWord = (value: unknown): value is string => typeof value === "string" && !/\p{Cc}/u.test(value);
const codexConfig = /^(?:model|model_reasoning_effort)="[a-zA-Z0-9._:/-]+"$|^model_auto_compact_token_limit=[0-9]+$/;

function decode(kind: GovernedKind, output: string): SuiteLaunchResult {
  const plan: unknown = JSON.parse(output);
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return { status: "failed" };
  const { contract, env, args, account, off } = plan as Record<string, unknown>;
  if (Object.keys(plan).length !== 5 || contract !== 1 || typeof off !== "boolean"
    || !env || typeof env !== "object" || Array.isArray(env) || !Array.isArray(args)
    || !(account === null || typeof account === "string" && /^(?!org-)[a-z][a-z0-9-]{0,47}$/.test(account))) return { status: "failed" };

  const homes = accountHomes[kind];
  for (const [key, value] of Object.entries(env)) {
    if (!safeWord(value) || !value) return { status: "failed" };
    if (key === homes && isAbsolute(value)) continue;
    if (kind === "claude" && ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_SUBAGENT_MODEL"].includes(key)) continue;
    return { status: "failed" };
  }
  if ((account !== null) !== Object.hasOwn(env, homes)) return { status: "failed" };
  let mcpProfile = false;
  for (let index = 0; index < args.length;) {
    const flag = args[index++];
    if (kind === "claude" && flag === "--strict-mcp-config") {
      const next = args[index++], file = args[index++];
      if (mcpProfile || next !== "--mcp-config" || !safeWord(file) || !isAbsolute(file)) return { status: "failed" };
      mcpProfile = true;
      continue;
    }
    const value = args[index++];
    if (!safeWord(value) || !value || value.startsWith("-")) return { status: "failed" };
    if (kind === "claude" && (flag === "--model" || flag === "--effort")) continue;
    if (kind === "codex" && flag === "-c" && codexConfig.test(value)) continue;
    return { status: "failed" };
  }

  if (off) return { status: account === null && Object.keys(env).length === 0 && args.length === 0 ? "off" : "failed" };
  return { status: "applied", env: env as Record<string, string>, args, account };
}

async function readOutput(reader: { read(): Promise<{ done: true; value?: Uint8Array } | { done: false; value: Uint8Array }> }): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, output = "";
  for (;;) {
    const item = await reader.read();
    if (item.done) return output + decoder.decode();
    bytes += item.value.byteLength;
    if (bytes > 64 * 1024) throw new Error("suite apply output exceeded the read limit");
    output += decoder.decode(item.value, { stream: true });
  }
}

// used-by: test/suite-launch-plan.test.ts
export async function readSuiteLaunchPlan(
  kind: GovernedKind,
  cwd: string,
  launchArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<SuiteLaunchResult> {
  const binary = Bun.which("asuite", { PATH: env.PATH ?? "" });
  if (!binary) return { status: "missing" };
  const signal = AbortSignal.timeout(300);
  try {
    const proc = Bun.spawn([binary, "govern", "plan", kind, "--cwd", cwd, "--apply", "--json", "--", ...launchArgs], {
      cwd, env: withoutOrcaEnv(childEnv(env)), signal, killSignal: "SIGKILL", stdin: "ignore", stderr: "ignore", stdout: "pipe",
    });
    const reader = proc.stdout.getReader();
    const abort = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const [code, output] = await Promise.all([proc.exited, readOutput(reader)]);
      if (signal.aborted) return { status: "timeout" };
      return code === 0 ? decode(kind, output) : { status: "failed" };
    } finally {
      signal.removeEventListener("abort", abort);
      abort();
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }
  } catch {
    return { status: signal.aborted ? "timeout" : "failed" };
  }
}

function launchNotice(log: (message: string) => void, message: string): void {
  try { log(message); } catch { /* A diagnostic must not prevent the native launch. */ }
}

export async function applySuiteLaunchPlan(
  kind: GovernedKind,
  cwd: string,
  launchArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  log: (message: string) => void,
  protectMcp = false,
): Promise<{ env: Record<string, string>; args: string[]; account: string | null; notice?: string }> {
  const plan = await readSuiteLaunchPlan(kind, cwd, launchArgs, env);
  if (plan.status === "applied") {
    const overrides = Object.fromEntries(Object.entries(plan.env).filter(([key]) => env[key] === undefined));
    const args = [...plan.args];
    const profile = protectMcp ? args.indexOf("--strict-mcp-config") : -1;
    const kimiHomeHeld = kind === "kimi" && Object.hasOwn(plan.env, "KIMI_CODE_HOME") && !Object.hasOwn(overrides, "KIMI_CODE_HOME");
    let notice: string | undefined;
    if (profile !== -1) {
      args.splice(profile, 3);
      notice = "Suite MCP profile suppressed because this launch uses the hub-managed MCP binding. The suite's enforced MCP restrictions do not apply to this session.";
    } else if (kimiHomeHeld) {
      notice = "Suite Kimi home was not applied because the managed peer and quota reader share the hub's current Kimi home.";
    }
    if (notice) launchNotice(log, notice);
    return { env: overrides, args, account: Object.hasOwn(overrides, accountHomes[kind]) ? plan.account : null, ...(notice ? { notice } : {}) };
  }
  if (plan.status !== "off") launchNotice(log, `suite launch plan ${plan.status}; using the current launch settings (check asuite govern status)`);
  return { env: {}, args: [], account: null };
}

export async function applyResumableSuiteLaunchPlan(
  kind: "codex" | "qwen", cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, log: (message: string) => void,
): Promise<Awaited<ReturnType<typeof applySuiteLaunchPlan>>> {
  const plan = await applySuiteLaunchPlan(kind, cwd, args, env, log, true);
  const home = accountHomes[kind];
  if (!Object.hasOwn(plan.env, home)) return plan;
  delete plan.env[home];
  launchNotice(log, `Suite ${kind} home was not applied because this managed session resumes in the launcher's home.`);
  return { ...plan, account: null };
}
export const applyCodexSuiteLaunchPlan = applyResumableSuiteLaunchPlan.bind(undefined, "codex");
export const applyPiSuiteLaunchPlan = applySuiteLaunchPlan.bind(undefined, "pi");

export async function applyManagedAcpSuiteLaunchPlan(
  kind: string, cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, log: (message: string) => void,
): Promise<Awaited<ReturnType<typeof applySuiteLaunchPlan>> | undefined> {
  // Qwen resolves its plan at the native ACP spawn, where its account label is bound.
  if (kind === "kimi") return applySuiteLaunchPlan(kind, cwd, args, env, log, true);
}

// used-by: test/suite-launch-plan.test.ts
export async function prepareQwenTerminalSuitePlan(
  cwd: string, args: string[], env: NodeJS.ProcessEnv, log: (message: string) => void, homePreset?: boolean,
): Promise<Awaited<ReturnType<typeof applySuiteLaunchPlan>>> {
  // This Qwen process runs in the caller's terminal, whose preset is reported separately.
  const { QWEN_HOME: _daemonHome, ...governorEnv } = env;
  const plan = await applySuiteLaunchPlan("qwen", cwd, args, governorEnv, log, true);
  if (homePreset === false || !Object.hasOwn(plan.env, "QWEN_HOME")) return plan;
  delete plan.env.QWEN_HOME;
  const notice = homePreset === true
    ? "Suite Qwen home was not applied because this terminal already sets QWEN_HOME."
    : "Suite Qwen home was not applied because the terminal did not report its QWEN_HOME preset. Upgrade ahub before relaunching.";
  if (homePreset !== true) launchNotice(log, notice); // Older launchers ignore the notice in the reply.
  return { ...plan, account: null, notice };
}
