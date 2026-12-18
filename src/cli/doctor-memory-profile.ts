import { memorySyncLine } from "./status-lines.ts";
import { isMemoryCause } from "../hub/memory-profile.ts";

/**
 * Show closed guidance for an unbound profile or a paused automatic sync on a bound profile.
 * Raw package errors and home paths stay out of the row.
 *
 * A command module may export only `run` (`test/cli-command-table.test.ts`), so this lives beside `doctor-memory-mcp.ts`.
 */
// used-by: test/memory-profile-shards.test.ts
export function hubMemoryRow(memory: unknown): { ok: boolean | undefined; name: string; detail: string } | undefined {
  if (!memory || typeof memory !== "object") return undefined;
  const { profile, state, error } = memory as { profile?: unknown; state?: unknown; error?: unknown };
  if (profile !== undefined) {
    const { sync } = memory as { sync?: Parameters<typeof memorySyncLine>[0] };
    if (sync && (sync.blocked === true || Number.isSafeInteger(sync.retryAt)))
      return { ok: undefined, name: "hub memory sync", detail: memorySyncLine(sync) };
    return undefined;
  }
  const cause = isMemoryCause(error) ? error : `memory handle ${typeof state === "string" ? state : "unknown"}; quiesced`;
  return { ok: undefined, name: "hub memory", detail: `${cause}; inspect with ahub memory profile-check` };
}
