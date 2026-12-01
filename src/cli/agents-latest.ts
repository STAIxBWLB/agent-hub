import { COMPAT, type CompatId, type CompatPolicy } from "../adapters/compat.ts";
import { agentVersions, type AgentVersionRow } from "./agents.ts";
import { renderAgentsLatest, type LatestRow } from "./agents-output.ts";
import { Report, asciiMarkers, resolveColor, streamEnv } from "./console-state.ts";
import { outputWidth } from "./output.ts";

/**
 * #1808 T5: a release publishes its `COMPAT` table as data (`plugins/agent-hub/compat.json`, written by `scripts/build.mjs`), and `ahub agents --latest` reads the newest release's copy to say which
 * release verifies the version installed here. It is advice only: it writes nothing, admits nothing and never changes a verdict on the running hub (admission stays per hub release). It is a person-run
 * command (`src/cli/identity.ts` keeps an agent shell out), and the daemon never imports this file: no hub path makes a network request for it (test/compat-published-table-1808.test.ts).
 */
export const COMPAT_TABLE_PATH = "plugins/agent-hub/compat.json";
const REPO = "STAIxBWLB/agent-hub";
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 64;
const MAX_VERSIONS = 512;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ID = /^[a-z][a-z0-9-]{0,63}$/;

export interface PublishedEntry { verified: string[]; gate: string; referenceOnly?: true; line?: { min: string; below: string } }
export interface PublishedTable { schemaVersion: 1; release: string; entries: Record<string, PublishedEntry> }

/** The table a release publishes. Only data a reader needs to compare versions; no trust note, receipt path or executable. */
// used-by: scripts/build.mjs
export function publishedCompatTable(release: string, table: Record<string, CompatPolicy> = COMPAT): PublishedTable {
  const entries: Record<string, PublishedEntry> = {};
  for (const [id, policy] of Object.entries(table)) {
    entries[id] = { verified: [...policy.verified], gate: policy.gate, ...(policy.referenceOnly ? { referenceOnly: true as const } : {}), ...(policy.line ? { line: { min: policy.line.min, below: policy.line.below } } : {}) };
  }
  return { schemaVersion: 1, release, entries };
}
/** The bytes `scripts/build.mjs` writes and `--check` compares. */
// used-by: scripts/build.mjs
export const publishedCompatText = (release: string): string => `${JSON.stringify(publishedCompatTable(release), null, 2)}\n`;

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A table from the network, checked as strictly as a file: anything unexpected is refused as a whole, never partly read. */
export function parsePublishedTable(value: unknown): PublishedTable | undefined {
  if (!plain(value) || value.schemaVersion !== 1 || typeof value.release !== "string" || !SEMVER.test(value.release) || value.release.length > 64 || !plain(value.entries)) return undefined;
  const raw = Object.entries(value.entries);
  if (raw.length > MAX_ENTRIES) return undefined;
  const entries: Record<string, PublishedEntry> = {};
  for (const [id, entry] of raw) {
    if (!ID.test(id) || !plain(entry) || typeof entry.gate !== "string" || entry.gate.length > 16 || !Array.isArray(entry.verified) || entry.verified.length > MAX_VERSIONS
      || entry.verified.some(version => typeof version !== "string" || version.length > 64 || !SEMVER.test(version))
      || entry.referenceOnly !== undefined && entry.referenceOnly !== true) return undefined;
    entries[id] = { verified: entry.verified as string[], gate: entry.gate, ...(entry.referenceOnly === true ? { referenceOnly: true as const } : {}) };
  }
  return { schemaVersion: 1, release: value.release, entries };
}

export type FetchText = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;
const realFetch: FetchText = url => fetch(url, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json", "user-agent": "ahub-agents-latest" } });

async function readJson(fetchText: FetchText, url: string): Promise<unknown> {
  const response = await fetchText(url);
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error("the answer is larger than expected");
  try { return JSON.parse(text); } catch { throw new Error("the answer is not JSON"); }
}

/**
 * The newest published release's table: the GitHub release names the tag, and the table is read at that tag from the committed plugin directory. Two reads, both GitHub, both public.
 * It throws a short sentence (no body text) when either read fails or the table is not the expected shape, so the command never shows more than that.
 */
export async function readLatestTable(fetchText: FetchText = realFetch): Promise<PublishedTable> {
  const release = await readJson(fetchText, `https://api.github.com/repos/${REPO}/releases/latest`).catch((error: Error) => { throw new Error(`could not read the newest release (${error.message})`); });
  const name = plain(release) && typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
  if (!SEMVER.test(name) || name.length > 64) throw new Error("the newest release has no usable version tag");
  const table = parsePublishedTable(await readJson(fetchText, `https://raw.githubusercontent.com/${REPO}/v${name}/${COMPAT_TABLE_PATH}`).catch((error: Error) => { throw new Error(`could not read compat.json of ${name} (${error.message})`); }));
  if (!table) throw new Error(`compat.json of ${name} is not a table this ahub can read`);
  if (table.release !== name) throw new Error(`compat.json of ${name} names another release`);
  return table;
}

/** Only a refused or trusted version needs the answer; the rest are shown as they are. A reference-only entry verifies no version. */
export function latestRows(rows: readonly AgentVersionRow[], table: PublishedTable): LatestRow[] {
  return rows.map(row => {
    const version = row.verdict.version, state = row.verdict.state;
    if (!row.executable || version === undefined || !(state === "refused" || state === "trusted")) return { id: row.id, ...(version === undefined ? {} : { version }), state, answer: "-" };
    const entry = table.entries[row.id];
    return { id: row.id, version, state, answer: entry && entry.referenceOnly !== true && entry.verified.includes(version) ? `verified in ${table.release}` : "not verified in any release" };
  });
}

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
