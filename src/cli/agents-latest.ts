import type { CompatId } from "../adapters/compat.ts";
import { agentVersions } from "./agents.ts";
import { latestRows, readLatestTable, type FetchText } from "./agents-latest-table.ts";
import { renderAgentsLatest } from "./agents-output.ts";
import { Report, asciiMarkers, resolveColor, streamEnv } from "./console-state.ts";
import { outputWidth } from "./output.ts";

/**
 * The person-run command. `fetchText` is injectable so a test never reaches the network. It writes nothing and changes no verdict. Only `src/cli/commands/agents.ts` imports this file: the daemon
 * imports `agents.ts` for its drift probe and never this, so no hub path can reach the network reader (AC7).
 */
export async function runAgentsLatest(args: readonly string[], commands: Partial<Record<CompatId, readonly string[]>>, fail: (message: string) => never, fetchText?: FetchText): Promise<void> {
  if (args.some(arg => arg !== "--latest" && arg !== "--json")) return fail("usage: ahub agents --latest [--json]");
  const isTTY = !!process.stdout.isTTY;
  const columns = outputWidth({ isTTY, columns: process.stdout.columns, COLUMNS: process.env.COLUMNS });
  let table;
  try { table = await readLatestTable(fetchText); } catch (error) { return fail(`ahub agents --latest: ${(error as Error).message}; nothing was changed`); }
  const rows = latestRows(agentVersions(commands), table);
  if (args.includes("--json")) return console.log(JSON.stringify({ release: table.release, agents: rows }, null, 2));
  const ascii = asciiMarkers(process.env), color = resolveColor(undefined, streamEnv(isTTY), "ahub") === true;
  console.log(new Report(columns, ascii).append(renderAgentsLatest(rows, table.release, columns, ascii)).render(color).join("\n"));
}
