// #1778 T2b: the closed add-on list and the on/off/unknown reading, split from tooling.ts so the research records no longer import the adapter registry.
// tooling.ts re-exports all of it. No behavior change.
/**
 * #248: which add-ons a peer works with, from a closed list. Names and versions only, read from the machine's plugin
 * inventory and launch settings (Claude Code's installed plugins and `enabledPlugins`, Codex's `config.toml`) and from
 * the executables on PATH; never a plugin's content, settings values, hooks or paths.
 * ponytail: the inventory is the machine's, not the session's: a session started with its own `--settings` or plugin
 * flags can differ. Reading the launch record of each `ahub claude` / `ahub codex` would make it exact.
 */
export const ADDONS = ["claude-mem", "ponytail", "ripwire", "open-code-review", "codex-plugin", "dot-admit", "lean"] as const;
export type AddonName = (typeof ADDONS)[number];
export interface Addon { name: AddonName; version: string | null }

/** `on` when any of the peers has the add-on, `off` when every peer's fingerprint is known and none has it, else unknown. */
export function addonState(name: AddonName, fingerprints: (Addon[] | undefined)[]): "on" | "off" | "unknown" {
  if (fingerprints.some((f) => f?.some((a) => a.name === name))) return "on";
  return fingerprints.length && fingerprints.every((f) => f !== undefined) ? "off" : "unknown";
}

export const isAddon = (name: string): name is AddonName => (ADDONS as readonly string[]).includes(name);
