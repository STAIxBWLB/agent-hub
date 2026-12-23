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
  "provider config unavailable": "Check config.toml syntax, ownership and permissions in both homes",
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
export async function provisionJcodeHome(plan: JcodeHomePlan, config: HubConfig, skills: string): Promise<"ready" | HomeReason> {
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
    return await checkJcodeLogin(config, home);
  } catch { return failure; }
}

export async function checkJcodeLogin(config: HubConfig, home: string) {
  let provider;
  try { provider = selection(join(home, "config.toml")).default_provider; }
  catch { return "provider config unavailable" as const; }
  try {
    return await jcodeHomeLogin(config.jcode_cmd, home, provider);
  } catch { return "check failed" as const; }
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
