import { hubHome } from "../../hub/project.ts";
import type { CommandContext } from "../command-context.ts";
import { Report, asciiMarkers, resolveColor, streamEnv, terminalText } from "../console-state.ts";
import { listReleases, pruneReleases, RELEASE_KINDS, type PruneResult, type ReleaseEntry, type ReleaseInventory, type ReleaseKind } from "../../hub/releases-inventory.ts";

/** #1781: `ahub releases list` and `ahub releases prune`. Applying is Console authority: classifyPeerCommand has no entry, so an agent shell is refused before this runs, except the preview form `ahub releases prune` without --apply (#2245). */
export const RELEASES_USAGE = "usage: ahub releases list [--json] | ahub releases prune [--kind <capture|coordinator-source|registry-install>] [--older-than <days>] [--apply] [--json]";
export interface ReleasesOutcome { code: number; error?: string; next?: string }
interface Parsed { op: "list" | "prune"; json: boolean; apply: boolean; kind?: ReleaseKind; olderThanDays?: number; color?: string; ascii: boolean }

export function parseReleasesArgs(args: readonly string[]): Parsed | string {
  const op = args[0];
  if (op !== "list" && op !== "prune") return RELEASES_USAGE;
  const parsed: Parsed = { op, json: false, apply: false, ascii: false };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" && !parsed.json) parsed.json = true;
    else if (arg === "--ascii") parsed.ascii = true;
    else if (arg.startsWith("--color=") && parsed.color === undefined) parsed.color = arg.slice("--color=".length);
    else if (op === "prune" && arg === "--apply" && !parsed.apply) parsed.apply = true;
    else if (op === "prune" && arg === "--kind" && parsed.kind === undefined) {
      const value = args[++i];
      if (!value || !(RELEASE_KINDS as readonly string[]).includes(value)) return RELEASES_USAGE;
      parsed.kind = value as ReleaseKind;
    } else if (op === "prune" && arg === "--older-than" && parsed.olderThanDays === undefined) {
      const value = args[++i];
      if (!value || !/^(0|[1-9][0-9]{0,5})$/.test(value)) return RELEASES_USAGE;
      parsed.olderThanDays = Number(value);
    } else return RELEASES_USAGE;
  }
  return parsed;
}

const size = (bytes: number): string => bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(1)} GiB` : bytes >= 1 << 20 ? `${(bytes / (1 << 20)).toFixed(1)} MiB` : `${Math.ceil(bytes / 1024)} KiB`;
/** Sum only leaf entries: a legacy install already measures the captures and registry/ listed beside it. */
const total = (entries: readonly ReleaseEntry[]) => size(entries.filter(entry => !entries.some(other => other !== entry && other.path.startsWith(`${entry.path}/`))).reduce((sum, entry) => sum + entry.bytes, 0));
const view = (entry: ReleaseEntry) => ({ name: entry.name, path: entry.path, kind: entry.kind, version: entry.version, digest: entry.digest, bytes: entry.bytes,
  modified: new Date(entry.modified).toISOString(), referencedBy: entry.referencedBy, removable: !entry.kept, ...(entry.kept ? { kept: entry.kept } : {}) });

function renderInventory(inventory: ReleaseInventory, report: Report, title: string): Report {
  report.titled("ahub", title, `${inventory.entries.length} entries, ${total(inventory.entries)}`);
  if (!inventory.complete) report.section("Attention").bullet("warn", `${terminalText(inventory.cause ?? "references could not be read")}; every entry is kept`).next(inventory.next ?? "ahub doctor");
  // #2245: a preview reads no process table, so a path a running process holds can look removable here; say so rather than let it read as settled.
  if (inventory.processTableSkipped) report.note("the process table was not read, so an entry a running process holds may be listed as removable; ahub console reads it");
  for (const kind of [...RELEASE_KINDS, "unknown"] as const) {
    const rows = inventory.entries.filter(entry => entry.kind === kind);
    if (!rows.length) continue;
    report.section(kind, `${rows.length}, ${total(rows)}`);
    for (const entry of rows) report.bullet(entry.kept ? "active" : "ok", `${terminalText(entry.name)}  ${size(entry.bytes)}  ${entry.kept ? terminalText(entry.kept) : "unreferenced"}`);
  }
  return report;
}

export async function runReleasesCommand(args: readonly string[], home: string, env: NodeJS.ProcessEnv = process.env, deps: Parameters<typeof listReleases>[1] = {}): Promise<ReleasesOutcome> {
  const parsed = parseReleasesArgs(args);
  if (typeof parsed === "string") return { code: 2, error: parsed };
  const color = resolveColor(parsed.color, streamEnv(!!process.stdout.isTTY), "ahub");
  if (color instanceof Error) return { code: 2, error: RELEASES_USAGE };
  const out = (text: string) => { process.stdout.write(text.endsWith("\n") ? text : `${text}\n`); };
  const report = () => new Report(undefined, asciiMarkers(env, parsed.ascii));
  if (parsed.op === "list") {
    const inventory = listReleases(home, deps);
    if (parsed.json) out(JSON.stringify({ home: inventory.home, complete: inventory.complete, ...(inventory.processTableSkipped ? { processTableSkipped: true } : {}), ...(inventory.cause ? { cause: inventory.cause, next: inventory.next } : {}), entries: inventory.entries.map(view) }, null, 2));
    else out(renderInventory(inventory, report(), "Releases").render(color === true).join("\n"));
    return { code: 0 };
  }
  const result: PruneResult = pruneReleases(home, { apply: parsed.apply, ...(parsed.kind ? { kinds: [parsed.kind] } : {}), ...(parsed.olderThanDays !== undefined ? { olderThanDays: parsed.olderThanDays } : {}) }, deps);
  const failed = !result.complete || result.skipped.length > 0;
  if (parsed.json) {
    out(JSON.stringify({ home: result.home, applied: result.applied, complete: result.complete, ...(result.processTableSkipped ? { processTableSkipped: true } : {}), ...(result.cause ? { cause: result.cause, next: result.next } : {}),
      candidates: result.candidates, removed: result.removed, quarantined: result.quarantined, skipped: result.skipped, kept: result.entries.filter(entry => entry.kept).map(view) }, null, 2));
  } else {
    const r = renderInventory({ ...result, entries: result.entries.filter(entry => entry.kept) }, report(), "Releases prune");
    const names = (paths: readonly string[]) => paths.map(path => result.entries.find(entry => entry.path === path)).filter((entry): entry is ReleaseEntry => !!entry);
    r.section(result.applied ? "Removed" : "Would remove", `${result.applied ? result.removed.length : result.candidates.length}`);
    for (const entry of names(result.applied ? result.removed : result.candidates)) r.bullet("ok", `${terminalText(entry.name)}  ${size(entry.bytes)}`);
    if (result.skipped.length) {
      r.section("Skipped", `${result.skipped.length}`);
      for (const item of result.skipped) r.bullet("warn", `${terminalText(item.path)}: ${terminalText(item.why)}`);
      r.next("ahub doctor");
    }
    if (!result.applied) r.note(result.candidates.length ? "nothing was changed; add --apply to remove these" : "nothing to remove");
    out(r.render(color === true).join("\n"));
  }
  return { code: failed && parsed.apply || !result.complete ? 1 : 0 };
}


export async function run({ args, fail, identity }: CommandContext): Promise<void> {
  // #2245: an agent shell may run the preview, and a preview starts no process, so its listing reads no process table. Applying is Console class and never carries this.
  const outcome = await runReleasesCommand(args, hubHome(), process.env, identity.role === "tools" ? { skipProcessTable: true } : {});
  if (outcome.error) fail("usage: ahub releases list [--json] | ahub releases prune [--kind <capture|coordinator-source|registry-install>] [--older-than <days>] [--apply] [--json]");
  if (outcome.code) process.exit(outcome.code);
}
