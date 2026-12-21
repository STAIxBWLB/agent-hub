import { sep } from "node:path";
import { COMPAT } from "../adapters/compat.ts";

/**
 * #1808 T4: a read-only check of the Orca CLI answers the upgrade recovery depends on (`src/cli/terminal-recovery.ts`, `src/cli/upgrade-runtime.ts`).
 * It runs `orca --version`, `orca terminal list --json` and `orca worktree list --json` and compares field NAMES and types only: a handle, a path or an id never
 * appears in a result, a message or a log. It changes nothing in Orca and decides nothing by itself: a caller turns a shape problem into a doctor row or a plan blocker.
 * A command that failed, or an answer that is not Orca's `ok: true` JSON, is `unreadable`, never a shape problem: the recovery's own Orca calls report that.
 * #2353: only the rows the recovery would act on are checked. A disconnected pane, and a row whose worktree is neither a project root nor inside one, is never
 * closed or restored by the recovery, so its fields cannot wrongly be read: Orca 1.4.315 leaves `incarnationId` out of panes that are no longer connected, and one
 * dead pane of another project must not refuse every project's upgrade.
 */
interface OrcaProbeResult {
  /** `orca --version` as plain semver, or undefined when it could not be read. */
  version?: string;
  /** The version is newer than the last one in `COMPAT["orca-cli"].verified`. Never a refusal. */
  newer: boolean;
  /** Each names a command and a missing or mistyped field. Empty when every answered shape is what the recovery reads. */
  problems: string[];
  /** Commands that did not answer with Orca's JSON; they are not shape problems. */
  unreadable: string[];
}
type OrcaProbeRunner = (argv: string[]) => Promise<{ code: number | null | undefined; stdout: string | undefined }>;

const MAX_ROWS = 2000;
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const triple = (version: string): number[] | undefined => /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);

/** The newest version a receipt covers. */
export const orcaLastChecked = (): string => COMPAT["orca-cli"].verified.reduce((best, version) => {
  const a = triple(version), b = triple(best);
  return a && b && (a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!) > 0 ? version : best;
});

/** Whether `version` is newer than the last Orca version a receipt checked. An unreadable or non-semver one is never newer. */
function orcaVersionIsNewer(version: string | undefined): boolean {
  const seen = version === undefined ? undefined : triple(version), known = triple(orcaLastChecked());
  return !!seen && !!known && (seen[0]! - known[0]! || seen[1]! - known[1]! || seen[2]! - known[2]!) > 0;
}

/** Only this host's separator is read, and only trailing ones are dropped: `/p/x` is inside `/p`, the sibling `/p2` is not, and a backslash in a POSIX name (`/p\2`) is a character, not a separator. */
const TRAILING_SEPARATOR = sep === "/" ? /\/+$/ : /[\\/]+$/;
function withinProject(path: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    const at = root.replace(TRAILING_SEPARATOR, ""), value = path.replace(TRAILING_SEPARATOR, "");
    return value === at || value.startsWith(`${at}${sep}`);
  });
}

/**
 * #2353: whether the recovery would act on this row, which is what decides if its fields must be there.
 * A disconnected pane is never closed or restored, and a row whose worktree is neither a project root nor inside one belongs to another project.
 * A row the probe cannot read, and a row whose worktree path cannot be told, is still checked: fail closed.
 */
function actedOn(row: unknown, pathFields: readonly string[], roots: readonly string[]): boolean {
  if (!plain(row)) return true;
  if (row.connected === false) return false;
  const path = pathFields.map(name => row[name]).find(text);
  return path === undefined || withinProject(path, roots);
}

/** `answer` is a parsed `--json` answer; undefined means the command was not read, and nothing is checked for it. */
function rowProblems(command: string, list: unknown, names: readonly string[], listKeys: readonly string[], rowFields: readonly (readonly [string, ...string[]])[], listRequired: boolean, roots: readonly string[], pathFields: readonly string[]): string[] {
  if (!plain(list) || list.ok !== true) return [];
  const result = plain(list.result) ? list.result : {};
  const key = listKeys.find(name => Array.isArray(result[name]));
  // ponytail: `worktree list` is read by the start path only, and fakes of it in older tests answer with another list, so a missing list is a problem for `terminal list` alone; a row field is checked on both.
  if (key === undefined) return listRequired ? [`orca ${command}: the answer has no ${names.join(" or ")} list`] : [];
  // #2353: filter before the cap, so a very long answer cannot hide an acted-on row behind the first MAX_ROWS rows.
  const rows = (result[key] as unknown[]).filter(row => actedOn(row, pathFields, roots)).slice(0, MAX_ROWS);
  const problems: string[] = [];
  for (const alternatives of rowFields) {
    const missing = rows.filter(row => !plain(row) || !alternatives.some(name => text(row[name]))).length;
    if (missing) problems.push(`orca ${command}: ${alternatives.length === 1 ? `field ${alternatives[0]}` : `field ${alternatives.join(" or ")}`} is missing or not text on ${missing} of ${rows.length} rows`);
  }
  return problems;
}

/**
 * The fields the recovery reads. `terminal list`: the handle, incarnation and worktree ids it binds a terminal to, and the worktree path it matches (`worktreePath`,
 * else `projectRoot`). `worktree list`: the id and path it matches a project root with. A field that is optional for the recovery (`agentIdentity`, `orphaned`) is not checked.
 * An empty list has no row to check and is not a problem.
 */
function orcaShapeProblems(terminalList: unknown, worktreeList: unknown, roots: readonly string[]): string[] {
  return [
    ...rowProblems("terminal list --json", terminalList, ["terminals", "items"], ["terminals", "items"], [["handle"], ["incarnationId"], ["worktreeId"], ["worktreePath", "projectRoot"]], true, roots, ["worktreePath", "projectRoot"]),
    ...rowProblems("worktree list --json", worktreeList, ["worktrees"], ["worktrees"], [["id"], ["path"]], false, roots, ["path"]),
  ];
}

const parsed = (stdout: string | undefined): unknown => { try { return stdout === undefined ? undefined : JSON.parse(stdout); } catch { return undefined; } };

/** One probe over a runner the caller supplies (a child process, or the upgrade's injected command port). `roots` are the projects whose terminals the recovery acts on. Never throws. */
export async function readOrcaProbe(run: OrcaProbeRunner, roots: readonly string[]): Promise<OrcaProbeResult> {
  const answer = async (argv: string[]): Promise<{ ok: boolean; stdout: string }> => {
    try { const result = await run(argv); return { ok: result.code === 0 && typeof result.stdout === "string", stdout: result.stdout ?? "" }; }
    catch { return { ok: false, stdout: "" }; }
  };
  const unreadable: string[] = [];
  const versionAnswer = await answer(["--version"]);
  const rawVersion = versionAnswer.ok ? versionAnswer.stdout.trim().split("\n")[0]!.trim() : "";
  const version = triple(rawVersion) ? rawVersion : undefined;
  if (version === undefined) unreadable.push("orca --version");
  const read = async (argv: string[]): Promise<unknown> => {
    const result = await answer(argv), value = result.ok ? parsed(result.stdout) : undefined;
    if (!plain(value) || value.ok !== true) { unreadable.push(`orca ${argv.slice(0, 2).join(" ")} --json`); return undefined; }
    return value;
  };
  const terminals = await read(["terminal", "list", "--json"]);
  const worktrees = await read(["worktree", "list", "--json"]);
  return { ...(version === undefined ? {} : { version }), newer: orcaVersionIsNewer(version), problems: orcaShapeProblems(terminals, worktrees, roots), unreadable };
}

const PROBE_OUTPUT_CAP = 4 * 1024 * 1024;
/** A runner over one Orca executable with a deadline and an output cap, for `ahub doctor`. The upgrade preflight passes its own command port instead. */
export function orcaProbeRunner(executable: string, timeoutMs = 5_000): OrcaProbeRunner {
  return async argv => {
    const child = Bun.spawn([executable, ...argv], { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: timeoutMs, killSignal: "SIGKILL" });
    const reader = child.stdout.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0, overflow = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > PROBE_OUTPUT_CAP) { overflow = true; child.kill("SIGKILL"); break; }
        chunks.push(value);
      }
    } catch { /* a failed read ends the probe with what was counted */ }
    const code = await child.exited;
    return { code: overflow ? 1 : code, stdout: overflow ? undefined : Buffer.concat(chunks).toString("utf8") };
  };
}

/** The `ahub doctor` row for an Orca that is installed: failed (a field the recovery reads is missing), a note (newer version, or an answer that could not be read), or ok. */
export function orcaDoctorRow(result: OrcaProbeResult): { ok: boolean | undefined; name: string; detail: string } {
  const seen = result.version ?? "version unreadable";
  if (result.problems.length) return { ok: false, name: "orca cli", detail: `${seen}: ${result.problems.join("; ")}; the upgrade recovery would read these answers wrongly and blocks its Orca terminals until this is fixed (update ahub or Orca)` };
  const last = orcaLastChecked();
  if (result.newer) return { ok: undefined, name: "orca cli", detail: `${seen} is newer than ${last}, the last version checked; the commands the recovery reads still have the fields it needs` };
  if (result.unreadable.length) return { ok: undefined, name: "orca cli", detail: `${seen}: could not read ${result.unreadable.join(", ")} (is Orca running?); nothing was changed` };
  return { ok: true, name: "orca cli", detail: `${seen}: the commands the recovery reads have the fields it needs` };
}
