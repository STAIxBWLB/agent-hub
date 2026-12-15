import { isMemoryCause } from "../hub/memory-profile.ts";

/**
 * #2155 AC2: doctor's row for the authenticated hub memory profile. Only an unbound profile adds one, and it carries the
 * closed cause when the hub recorded one; a raw package error or a home path never reaches the row.
 *
 * A command module may export only `run` (`test/cli-command-table.test.ts`), so this lives beside `doctor-memory-mcp.ts`.
 */
// used-by: test/memory-profile-shards.test.ts
export function hubMemoryRow(memory: unknown): { ok: boolean | undefined; name: string; detail: string } | undefined {
  if (!memory || typeof memory !== "object") return undefined;
  const { profile, state, error } = memory as { profile?: unknown; state?: unknown; error?: unknown };
  if (profile !== undefined) return undefined;
  const cause = isMemoryCause(error) ? error : `memory handle ${typeof state === "string" ? state : "unknown"}; quiesced`;
  return { ok: undefined, name: "hub memory", detail: `${cause}; inspect with ahub memory profile-check` };
}
