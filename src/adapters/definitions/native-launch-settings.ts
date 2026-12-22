import { isCompiledCli } from "../../cli/self-command.ts";

export const CLAUDE_CHANNEL = "plugin:agent-hub@agent-hub";
/** The timeout registered for the start entry; the total above must stay under it with room for the process to start. */
export const START_HOOK_TIMEOUT_S = 5;

export const UNATTENDED_WARNING =
  "WARNING: --unattended disables permission prompts. Other agents' messages are untrusted input and this agent will act on its own judgment without asking you.";

export interface Launch {
  cmd: string;
  args: string[];
  warning?: string;
  permissionHook?: boolean;
  hookPurpose?: FactsHook["purpose"];
  settingsFile?: string;
  unattended?: boolean;
}

export interface StatusLineTee {
  /** absolute path of src/cli/statusline-tee.ts */
  script: string;
  stateDir: string;
  /** the user's own statusLine setting, wrapped so the status line looks the same */
  original?: { command?: string; refreshInterval?: number; padding?: number };
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function hookEntry(script: string, entry: "__facts-hook" | "__statusline-tee"): string {
  return isCompiledCli ? `${sh(process.execPath)} ${entry}` : `bun ${sh(script)}`;
}

/**
 * Settings for one session that put the tee in front of the user's status line command. Claude Code's status line
 * input carries `rate_limits`; this is the hub's Claude quota source. `~/.claude/settings.json` is never edited.
 */
export function statusLineSettings(tee: StatusLineTee): string {
  const command = `AGENTHUB_STATE_DIR=${sh(tee.stateDir)} AGENTHUB_STATUSLINE_CMD=${sh(tee.original?.command ?? "")} ${hookEntry(tee.script, "__statusline-tee")}`;
  return JSON.stringify({ statusLine: { type: "command", command, refreshInterval: tee.original?.refreshInterval ?? 10, ...(tee.original?.padding !== undefined ? { padding: tee.original.padding } : {}) } });
}

/** Shared facts, native observation and permission hook transport. */
export interface FactsHook {
  script: string;
  stateDir: string;
  /** The same hook transport can observe native turns without injecting facts. */
  purpose?: "facts" | "idle" | "facts-and-idle" | "permission";
  /** Observe native sessions/turns for every enabled facts, idle or conductor hook configuration. */
  observeNative?: boolean;
  /**
   * #1798 T3: add the session-start Hub check entry. Opt-in: only the interactive `ahub claude` entry and its preview set it.
   * `claudeObservationHooks` never does, and the headless implementer and benchmarks call `sessionSettings` without it.
   */
  startCheck?: boolean;
}

/**
 * The one `--settings` value of a hub-launched Claude session: the status line tee, and in a turn-free project the
 * facts hook before and after every tool call and at the end of each turn (issue #108; the turn end is the quiescence
 * evidence of issue #107).
 */
export function sessionSettings(tee?: StatusLineTee, facts?: FactsHook): string {
  const settings = (tee ? JSON.parse(statusLineSettings(tee)) : {}) as Record<string, unknown>;
  if (facts) {
    const hooks = [{ type: "command", command: `AGENTHUB_STATE_DIR=${sh(facts.stateDir)} AGENTHUB_HOOK_PURPOSE=${sh(facts.purpose ?? "facts")} ${hookEntry(facts.script, "__facts-hook")}`, timeout: 5 }];
    settings.hooks = { PreToolUse: [{ matcher: "*", hooks }], ...(facts.purpose !== "permission" ? { PostToolUse: [{ matcher: "*", hooks }], Stop: [{ hooks }] } : {}) };
    if (facts.observeNative) Object.assign(settings.hooks as object, { SessionStart: [{ matcher: "*", hooks }], UserPromptSubmit: [{ hooks }] });
  }
  if (facts?.startCheck) {
    // Reads and prints only: its own command, so it records no native session or turn facts and turns on no idle, facts or sweep behavior. Where the
    // observation entry also fires on SessionStart the notice is a second, separate entry in the same array (the check appears once per session start).
    const check = { type: "command", command: `AGENTHUB_STATE_DIR=${sh(facts.stateDir)} AGENTHUB_HOOK_PURPOSE='start-check' ${hookEntry(facts.script, "__facts-hook")}`, timeout: START_HOOK_TIMEOUT_S };
    const hooks = (settings.hooks ?? (settings.hooks = {})) as Record<string, unknown[]>;
    hooks.SessionStart = [...(hooks.SessionStart ?? []), { matcher: "startup|resume", hooks: [check] }];
  }
  return JSON.stringify(settings);
}
