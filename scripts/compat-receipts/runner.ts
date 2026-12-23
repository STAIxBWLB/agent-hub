import { spawn } from "node:child_process";
import { descendantsOf, parseProcessTable, stopOwnedProcess, trackGroup, type ProcRow } from "../../src/hub/child-process.ts";
import { dirname } from "node:path";
import type { CommandResult, ReceiptCommand } from "./types.ts";

// Operational cleanup bounds; diagnostics never inherit the caller's credential environment.
const TABLE_MS = 2_000, TERM_MS = 250, KILL_MS = 1_000;
export const RECEIPT_CLEANUP_MS = 10_000;
async function cleanProcessTable(): Promise<ProcRow[] | undefined> {
  const executable = Bun.which("ps", { PATH: "/usr/bin:/bin" });
  if (!executable) return;
  const child = Bun.spawn([executable, "-axo", "pid=,ppid=,pgid=,stat=,lstart=,command="], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, stdout: "pipe", stderr: "ignore",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), TABLE_MS);
  try {
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) return;
    const rows = parseProcessTable(text);
    return rows.some(row => row.pid === process.pid) ? rows : undefined;
  } finally { clearTimeout(timer); }
}

/** Commands of this process that are still running or tearing down. Two proof groups may run at once under one run root (#2466), so a command must not read a sibling's live process as its own survivor. */
const runningCommands = new Set<number>();
/** The whole-run check after every group has settled: anything still running whose command line names the run root is a real leftover, whichever group left it. `undefined` when the process table cannot be read. */
export async function runRootHasSurvivor(runRoot: string): Promise<boolean | undefined> {
  const table = await cleanProcessTable();
  return table?.some(row => row.pid !== process.pid && row.command.includes(`${runRoot}/`));
}
/** Uses the production owned-group/descendant teardown, including on normal exit. */
export const runBoundedReceiptCommand: ReceiptCommand = async (argv, options) => {
  if (!argv.length || options.signal.aborted) return { exitCode: null, stdout: "", stderr: "", timedOut: false, ownedStopConfirmed: true, processCleanup: "proven", processCleanupReason: "No process was started." };
  return new Promise<CommandResult>(resolve => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    trackGroup(child);
    if (child.pid) runningCommands.add(child.pid);
    let stdout = "", stderr = "", bytes = 0, overflow = false, timedOut = false, settled = false;
    const cap = options.maxBytes ?? 1024 * 1024;
    const finish = async (exitCode: number | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); options.signal.removeEventListener("abort", aborted);
      let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
      let survivorDetected = false;
      const ownedStopConfirmed = await Promise.race([
        (async () => {
          try {
            const before = await cleanProcessTable();
            const known = child.pid && before ? descendantsOf(before, child.pid) : [];
            await stopOwnedProcess(child, { group: true, termMs: TERM_MS, killMs: KILL_MS, table: cleanProcessTable });
            const after = await cleanProcessTable();
            const privateHome = options.env.AGENTHUB_HOME ?? options.env.HOME;
            const runRoot = privateHome ? dirname(privateHome) : undefined;
            // Observed identities or a private-run path are sufficient to report a
            // survivor, never authority to signal an otherwise unowned process.
            // A sibling command still running under the same run root is its own to stop and judge, not this command's survivor.
            const siblings = new Set((after && child.pid ? [...runningCommands].filter(pid => pid !== child.pid).flatMap(pid => [pid, ...descendantsOf(after, pid).map(row => row.pid)]) : []));
            survivorDetected = !!after?.some(row => known.some(owned => owned.pid === row.pid && owned.started === row.started) ||
              row.pid !== process.pid && !siblings.has(row.pid) && runRoot?.includes("/ahub-compat-receipt-") && row.command.includes(options.ownedMarker ?? `${runRoot}/`));
            return !!before && !!after && !survivorDetected;
          } catch { return false; }
        })(),
        new Promise<false>(done => { cleanupTimer = setTimeout(() => done(false), RECEIPT_CLEANUP_MS); }),
      ]);
      if (cleanupTimer) clearTimeout(cleanupTimer);
      // An exited leader and an empty original PGID cannot prove that no helper
      // detached into a new group with ignored pipes. Runner destruction supplies
      // containment; a portable process supervisor is outside T1.
      if (child.pid) runningCommands.delete(child.pid);
      resolve({ exitCode: overflow ? 1 : exitCode, stdout, stderr, timedOut, ownedStopConfirmed, survivorDetected,
        processCleanup: "unproven", processCleanupReason: "Detached helpers can outlive an exited leader outside its original process group; disposable runner destruction is the containment boundary." });
    };
    const aborted = () => { void finish(null); };
    const timer = setTimeout(() => { timedOut = true; void finish(null); }, options.timeoutMs);
    options.signal.addEventListener("abort", aborted, { once: true });
    const accept = (chunk: Buffer, error: boolean) => {
      bytes += chunk.length;
      if (bytes > cap) { overflow = true; void finish(null); return; }
      if (error) stderr += chunk.toString("utf8"); else stdout += chunk.toString("utf8");
    };
    child.stdout.on("data", chunk => accept(chunk, false));
    child.stderr.on("data", chunk => accept(chunk, true));
    child.once("error", () => { void finish(1); });
    child.once("close", code => { void finish(code); });
    child.once("spawn", () => { if (options.signal.aborted) aborted(); });
  });
};
