import { ACTION_POLICY_HOME_SCOPE_REFUSAL, readMachineActionPolicyDefault, writeMachineActionPolicyDefault } from "../hub/action-policy-defaults.ts";

export { ACTION_POLICY_HOME_SCOPE_REFUSAL };

export const ACTION_POLICY_SETUP_HELP = "set only the machine action_policy.enabled default for new projects (person only; true|false|unset; existing projects and live settings are unchanged)";
export const ACTION_POLICY_SETUP_USAGE = "[--action-policy-enabled true|false|unset]";

interface ParsedActionPolicyDefaultArgs { provided: boolean; enabled?: boolean; rest: string[] }

function choice(text: string): boolean | undefined {
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "unset") return undefined;
  throw new Error(`--action-policy-enabled must be true, false or unset; nothing was written`);
}

/** Removes the one person-only preference flag before the rest of ahub setup parses its options. */
export function parseActionPolicyDefaultArgs(args: readonly string[]): ParsedActionPolicyDefaultArgs {
  let provided = false, enabled: boolean | undefined;
  const rest: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--action-policy-enabled") {
      if (provided) throw new Error("--action-policy-enabled may be given once; nothing was written");
      const value = args[++index];
      if (value === undefined || value.startsWith("-")) throw new Error("--action-policy-enabled needs true, false or unset; nothing was written");
      provided = true;
      enabled = choice(value);
    } else if (arg.startsWith("--action-policy-enabled=")) {
      if (provided) throw new Error("--action-policy-enabled may be given once; nothing was written");
      provided = true;
      enabled = choice(arg.slice("--action-policy-enabled=".length));
    } else rest.push(arg);
  }
  return { provided, ...(provided && enabled !== undefined ? { enabled } : {}), rest };
}

/** Saves an explicitly chosen true, false or unset value with the standard machine-file fingerprint check. */
export function setupActionPolicyDefault(home: string, roots: readonly string[], enabled: boolean | undefined, expectedFingerprint?: string): string {
  const fingerprint = expectedFingerprint ?? readMachineActionPolicyDefault(home, roots).fingerprint;
  writeMachineActionPolicyDefault(home, enabled, fingerprint, roots);
  if (enabled === undefined) return "Machine action-policy default cleared; fresh projects use enabled=true, so always-ask prompts stay on.";
  return `Machine action-policy default for new projects: enabled=${enabled}; ${enabled ? "always-ask prompts stay on" : "all always-ask prompts turn off, including floor-covered actions"}.`;
}
