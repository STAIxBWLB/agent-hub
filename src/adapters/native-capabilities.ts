// #445 C1: what the hub can read of a native peer's own skills and commands, and the only versions it was probed on (C0 receipt, 2026-10-30).
// Vendor identities and listing shapes live here, in the adapter layer, never in the core rules of `src/hub/capabilities.ts` (the #451 registry guard).
import { COMPAT, assessVersion } from "./compat.ts";
import { buildManifest, type Candidate, type CapabilityManifest, type FlatSchema } from "../hub/capabilities.ts";

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

// used-by: src/adapters/native-capabilities.ts
/** The vendor names of the three listings and the version their C0 receipt probed, read from the `COMPAT` entry (`verified[0]`), never held here (#1808). */
export const NATIVE_PINS = Object.freeze({
  kimi: { agent: "Kimi Code CLI", version: COMPAT["kimi-capabilities"].verified[0] },
  qwen: { agent: "qwen-code", version: COMPAT["qwen-capabilities"].verified[0] },
  codex: { agent: "codex", version: COMPAT["codex-capabilities"].verified[0] },
} as const);
/**
 * The one decision whether a capability listing of this version may be shown (#1808, owner choice): a verified version, or an exact version this machine's person trusted
 * with `ahub agents trust`. The trust record is read on every call and never cached, so a revoke works without a restart; an unreadable record trusts nothing, and a
 * version that is refused or cannot be read lists nothing.
 */
export function listable(id: "kimi-capabilities" | "qwen-capabilities" | "codex-capabilities", version: unknown): boolean {
  return assessVersion(id, version).ok;
}
const STRING_INPUT: FlatSchema = { type: "object", properties: { input: { type: "string" } }, additionalProperties: false };
const QWEN_SKILL_SOURCES = ["bundled-skill", "skill-dir-command"];

/**
 * An ACP `available_commands_update` as the capabilities of a probed Kimi or Qwen. Only entries that can be told apart as skills are listed (Qwen by
 * `_meta.source`, Kimi by its `skill:` prefix): a builtin such as `compact` or `clear` changes session or host state and is never listed. A native
 * listing carries no schema and no class, so each entry takes the one-string input and declares no class at all (`sideEffect` is absent, not `read`): the
 * person's share class is then the only one that counts, and with none it is `destructive` and refused (O6). Any other agent or version gives an empty manifest.
 */
export function acpManifest(agent: unknown, version: unknown, update: unknown, observedAt: number): CapabilityManifest {
  const empty: CapabilityManifest = { capabilities: [], observedAt };
  const kind = agent === NATIVE_PINS.kimi.agent && listable("kimi-capabilities", version) ? "kimi"
    : agent === NATIVE_PINS.qwen.agent && listable("qwen-capabilities", version) ? "qwen" : undefined;
  if (!kind || !object(update) || !Array.isArray(update.availableCommands)) return empty;
  const candidates: Candidate[] = [];
  for (const command of update.availableCommands) {
    if (!object(command) || typeof command.name !== "string") continue;
    const meta = object(command._meta) ? command._meta : {};
    const skill = kind === "kimi" ? command.name.startsWith("skill:") : typeof meta.source === "string" && QWEN_SKILL_SOURCES.includes(meta.source);
    if (skill) candidates.push({ kind: "command", name: command.name, description: command.description, inputSchema: STRING_INPUT, source: "acp", invoke: "native" });
  }
  return buildManifest(candidates, observedAt);
}

/** A Codex `skills/list` answer as capabilities, on a verified version, or an exact version the person trusted with `ahub agents trust`, only. Only a skill that says `enabled: true` is listed: a flag that is missing or unreadable is not consent. */
export function codexSkillsManifest(version: unknown, result: unknown, observedAt: number): CapabilityManifest {
  const candidates: Candidate[] = [];
  if (listable("codex-capabilities", version) && object(result) && Array.isArray(result.data)) {
    for (const entry of result.data) {
      if (!object(entry) || !Array.isArray(entry.skills)) continue;
      for (const skill of entry.skills) {
        if (!object(skill) || skill.enabled !== true) continue;
        candidates.push({ kind: "skill", name: skill.name, description: skill.shortDescription ?? skill.description, inputSchema: STRING_INPUT, source: "codex-skills", invoke: "native" });
      }
    }
  }
  return buildManifest(candidates, observedAt);
}
