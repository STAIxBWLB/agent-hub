import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { idFor } from "../../hub/project-id.ts";
import { hubHome, projectRoot } from "../../hub/project.ts";
import type { HubConfig } from "../../hub/config.ts";
import { readJcodeMcpServers, JCODE_MCP_NAME } from "./native-cli-jcode-mcp.ts";
import { checkJcodeInstanceHomes } from "../../hub/instances.ts";
import { shellQuote } from "../../cli/shell-quote.ts";
import { isNativeModelToken } from "../model-token.ts";
import { jcodeHomeLogin } from "../jcode.ts";
import { applyJcodeHome, hubJcodeHomePath, jcodeLoginCommand, sameJcodeHome, type JcodeHomePlan } from "./native-cli-jcode-home.ts";
import { installSkillsInJcodeHome, jcodeHomeBlocked, writeJcodeHomeConfig } from "./native-cli-jcode-home-init.ts";

type Selection = { default_provider?: string; default_model?: string };
function selection(file: string): Selection {
  if (!lstatSync(file, { throwIfNoEntry: false })) return {};
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error("unsafe config");
    const { provider } = Bun.TOML.parse(readFileSync(fd, "utf8")) as { provider?: Selection };
    const chosen: Selection = {};
    for (const key of ["default_provider", "default_model"] as const) {
      const value = provider?.[key];
      if (value === undefined) continue;
      if (key === "default_model") {
        if (typeof value !== "string" || !isNativeModelToken(value.replace(/\[1m\]$/, ""))) continue;
      } else if (!isNativeModelToken(value)) throw new Error("invalid provider");
      chosen[key] = value;
    }
    return chosen;
  } finally { closeSync(fd); }
}

const remedies = {
  "version refused": "Restore a supported Jcode version and check jcode_cmd",
  "command changed": "Check the new jcode_cmd with ahub doctor",
  "project MCP stale": "Repair the project MCP entry with ahub jcode",
  "unsafe directory": "Check the project home ownership and remove directory links",
  "instance conflict": "Choose separate, non-nested homes for the Jcode instances",
  "MCP drift": "Check the project mcp.json hub entry and jcode_mcp_allow",
  "skills unavailable": "Check the project skills directory and its permissions",
  "provider config unavailable": "Check config.toml syntax, ownership and permissions. Remove symbolic or hard links. A plain config.toml in the project home avoids reading the personal file",
  "provider not supported for automatic switching": "Use a built-in provider in jcode_cmd without a provider profile, or set jcode_home manually",
  "local config changed": "The previous home is active in memory. Check jcode_home and permissions in .agenthub/config.local.json before restarting",
  "setup failed": "Check project home permissions and the untracked .agenthub/config.local.json",
  "check failed": "Check the Jcode version and auth status in the project home",
  "start failed": "Check the Jcode version, provider profile and MCP store with ahub doctor",
};
export type HomeReason = keyof typeof remedies | "login needed" | "waiting for idle" | "terminal attached" | "next launch" | "waiting for exit";
export function homeNotice(reason: HomeReason, cwd: string, home: string) {
  const cd = "cd " + shellQuote(cwd) + " && ";
  const command = reason === "login needed" ? jcodeLoginCommand(home) + " && " + cd + "ahub init"
    : reason === "next launch" ? cd + "ahub jcode"
    : reason === "terminal attached" ? cd + "ahub stop jcode && ahub jcode"
    : reason === "waiting for exit" ? cd + "ahub jcode --mode headless"
    : reason === "waiting for idle" ? cd + "ahub status"
    : cd + "ahub init";
  const fix = Object.hasOwn(remedies, reason) ? remedies[reason as keyof typeof remedies] : undefined;
  return { reason: fix ? reason + ". " + fix + ", then retry" : reason, command };
}

/** Prepare only the project-owned home. No credential-file test or inherited provider environment. */
export async function provisionJcodeHome(plan: JcodeHomePlan, config: HubConfig, skills: string, cwd: string, launch: LoginOptions = {}): Promise<"ready" | HomeReason> {
  const { home, own } = plan;
  let failure: HomeReason = "unsafe directory";
  try {
    if (sameJcodeHome(home, own) || jcodeHomeBlocked(dirname(home)) || jcodeHomeBlocked(home)) return failure;
    if (plan.drift.length) return "MCP drift";
    failure = "instance conflict";
    checkJcodeInstanceHomes(config.instances, home);
    checkJcodeInstanceHomes({ personal: { kind: "jcode", jcode_home: own } }, home);
    failure = "unsafe directory";
    if (!plan.exists) applyJcodeHome(plan);
    const info = lstatSync(home);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return failure;
    failure = "MCP drift";
    const held = readJcodeMcpServers(home);
    if (held.unreadable || !Object.hasOwn(held.servers, JCODE_MCP_NAME)
      || Object.keys(held.servers).some(name => name !== JCODE_MCP_NAME && !config.jcode_mcp_allow?.includes(name))) return failure;
    failure = "skills unavailable";
    const directory = join(home, "skills");
    if (jcodeHomeBlocked(directory)) return failure;
    if (!lstatSync(directory, { throwIfNoEntry: false })) installSkillsInJcodeHome(skills, home);
    failure = "provider config unavailable";
    const file = join(home, "config.toml");
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      const lines = Object.entries(selection(join(own, "config.toml"))).map(([k, v]) => k + " = " + JSON.stringify(v));
      if (lines.length) writeFileSync(file, ["[provider]", ...lines, ""].join("\n"), { flag: "wx", mode: 0o600 });
    }
    return await checkJcodeLogin(config, home, cwd, launch);
  } catch { return failure; }
}

// Jcode 1.11.7 (632b29e76): ProviderChoice, as_arg_value and PROVIDER_CHOICE_LOGIN_PROVIDERS
// in src/cli/provider_init.rs, matched to the status ids in jcode-provider-metadata/src/{catalog,muse}.rs.
// First spelling is the status id, followed by CLI and saved aliases. See the T5 receipt for auth modes.
const loginNames = [
  ["jcode", "subscription", "jcode-subscription"],
  // 632b29e76 src/cli/provider_init.rs:1473 and crates/jcode-base/src/provider/activation.rs:228
  // pin "claude" in JCODE_RUNTIME_PROVIDER. crates/jcode-provider-core/src/auth_mode.rs:146,259
  // resolves it to OAuth. Only Auto falls back to a key (jcode-provider-anthropic-runtime/src/lib.rs:998).
  ["claude", "claude-subprocess", "claude-oauth", "anthropic", "anthropic-oauth"],
  ["anthropic-api", "claude-api", "anthropic-key", "claude-key", "anthropic-api-key", "claude-api-key"],
  ["openai", "openai-oauth"], ["openai-api", "openai-key", "openai-apikey", "openai-platform", "openai-api-key", "platform-openai"],
  ["openrouter"], ["bedrock", "aws-bedrock", "aws_bedrock"], ["azure", "azure-openai", "azure_openai", "aoai"],
  ["opencode", "opencode-zen", "zen"], ["opencode-go", "opencodego"], ["zai", "z.ai", "z-ai", "zai-coding", "zhipu"],
  ["kimi", "kimi-code", "kimi-coding", "kimi-coding-plan", "kimi-for-coding", "moonshot-coding"],
  ["302ai", "ai302", "302.ai"], ["baseten"], ["conifer", "conifer-api"], ["cortecs"],
  ["comtegra", "cgc", "comtegra-gpu-cloud"], ["deepseek"], ["fpt", "fpt-ai", "fptcloud", "fpt-cloud"],
  ["firmware"], ["huggingface", "hugging-face", "hf"], ["moonshotai", "moonshot-ai", "moonshot"],
  ["nebius"], ["scaleway"], ["stackit"], ["groq"], ["mistral", "mistralai"], ["perplexity", "pplx"],
  ["togetherai", "together", "together-ai"], ["deepinfra", "deep-infra"], ["fireworks", "fireworks-ai", "fireworks.ai"],
  ["novita", "novita-ai", "novita.ai"], ["minimax", "minimax-ai", "minimaxi"], ["xai", "x.ai", "x-ai", "grok"],
  ["grok-build"], ["nvidia-nim", "nvidia", "nim"], ["xiaomi-mimo", "xiaomi", "mimo", "xiaomi-mimo-api"],
  ["meta-muse", "meta", "muse", "muse-spark", "meta-model-api", "meta-ai"], ["muse-subscription", "muse-sub"],
  ["celeris", "celeris-ai", "celeris1", "celeris-1"], ["venice", "venice-ai", "veniceai", "venice.ai"],
  ["yolo-auto"], ["lmstudio", "lm-studio"], ["ollama"], ["chutes"], ["cerebras", "cerebrascode", "cerberascode"],
  ["belvedir", "belvedir.ai", "belvedir-ai"], ["orcarouter", "orca-router"],
  ["alibaba-coding-plan", "bailian", "aliyun-bailian", "coding-plan", "alibaba-coding"],
  ["openai-compatible", "openai_compatible", "compat", "custom"], ["cursor"], ["copilot"], ["gemini", "gemini-code-assist"],
  ["gemini-api", "gemini-key", "gemini-apikey", "google-ai-studio", "ai-studio"], ["antigravity"],
];

type LoginOptions = { provider?: string; providerProfile?: string };
function requiredLogin(config: HubConfig, launch: LoginOptions, saved?: string): string | undefined | null {
  if (launch.providerProfile || (!launch.provider && config.jcode_provider_profile)) return null;
  let name = launch.provider;
  if (!name) {
    const args = config.jcode_cmd;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (arg === "--provider-profile" || arg.startsWith("--provider-profile=")) return null;
      if (arg === "-p" || arg === "--provider") name = args[++i] ?? "";
      else if (arg.startsWith("-p")) name = arg.slice(2).replace(/^=/, "");
      else if (arg.startsWith("--provider=")) name = arg.slice("--provider=".length);
    }
  }
  const selected = name ?? saved;
  if (selected === undefined || selected === "auto") return undefined;
  return loginNames.find(names => names.includes(selected))?.[0] ?? null;
}

export async function checkJcodeLogin(config: HubConfig, home: string, cwd: string, launch: LoginOptions = {}): Promise<"ready" | HomeReason> {
  let id;
  try { id = requiredLogin(config, launch, selection(join(home, "config.toml")).default_provider); }
  catch { return "provider config unavailable"; }
  if (id === null) return "provider not supported for automatic switching";
  try { return await jcodeHomeLogin(config.jcode_cmd, home, cwd, id); }
  catch { return "check failed"; }
}

// A pending first launch can outlive init. Never accept a pathname from a marker as a rollback target.
const pendingFile = (home: string) => join(home, ".ahub-first-launch");
export function stageJcodeHome(cwd: string, plan: JcodeHomePlan) {
  const file = join(cwd, ".agenthub", "config.local.json");
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("unsafe local config");
  const previous = info ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (previous.jcode_home_auto === false || (previous.jcode_home !== undefined && !sameJcodeHome(previous.jcode_home, plan.own)))
    throw new Error("jcode_home selection changed");
  const marker = pendingFile(plan.home);
  if (lstatSync(marker, { throwIfNoEntry: false })) {
    if (!pendingJcodeHome(plan.home)) throw new Error("unsafe pending home marker");
    unlinkSync(marker);
  }
  writeFileSync(marker, previous.jcode_home === undefined ? "unset" : "own", { flag: "wx", mode: 0o600 });
  try { writeJcodeHomeConfig(cwd, plan.home); }
  catch (error) { unlinkSync(marker); throw error; }
}

export function pendingJcodeHome(home: string) {
  const info = lstatSync(pendingFile(home), { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size > 5) return false;
  const value = readFileSync(pendingFile(home), "utf8");
  return value === "unset" || value === "own";
}

export function settleJcodeHome(cwd: string, home: string, own: string, ok: boolean) {
  const marker = pendingFile(home);
  let local: string | undefined;
  if (!ok) {
    const previous = readFileSync(marker, "utf8");
    if (previous !== "unset" && previous !== "own") throw new Error("invalid pending home");
    local = previous === "unset" ? undefined : own;
    writeJcodeHomeConfig(cwd, local, home);
  }
  unlinkSync(marker);
  return local;
}

export function jcodeHomeGuidance(cwd: string, reason: HomeReason) {
  const notice = homeNotice(reason, cwd, hubJcodeHomePath(hubHome(), idFor(projectRoot(cwd))));
  if (reason === "waiting for exit") return `Jcode is stopped because process exit is unconfirmed. After exit the hub restores the previous home only for a pending switch. An ordinary failed start leaves Jcode stopped and messages queued. To resume headless operation after confirmation, run: ${notice.command}`;
  return `Jcode home: ${notice.reason}. ${notice.command}`;
}
