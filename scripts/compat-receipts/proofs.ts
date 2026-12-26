import { constants, openSync, closeSync, writeFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAUSES, ReceiptError, type Cause, type Diagnostic, type ProofContext, type ProofResults } from "./types.ts";

/** A proof group is the unit that gets its own time limit and keeps its own results (#2466). An id with one group is run whole, as before. */
export interface ProofGroup { name: string; legs: string[] }
/** Claude's producers write one receipt per group, so each is a group; a leg no group names stays in "rest", which no proof fills. */
const CLAUDE_GROUPS: readonly [string, (id: string) => boolean][] = [
  ["write", id => id.startsWith("write-")],
  ["rewrite", id => id.startsWith("bash-rewrite-")],
  ["bash", id => id.startsWith("bash-") && !id.startsWith("bash-rewrite-")],
  ["wrapper", id => id.startsWith("wrapper-")],
];
/** Only Claude's groups may run two at a time, and only when they do not fit the budget one after the other. */
export const PARALLEL_GROUP_IDS: ReadonlySet<string> = new Set(["claude-implementer"]);
export function proofGroups(id: string, legIds: readonly string[]): ProofGroup[] {
  if (id !== "claude-implementer") return [{ name: "all", legs: [...legIds] }];
  const groups: ProofGroup[] = [];
  for (const [name, match] of CLAUDE_GROUPS) { const legs = legIds.filter(leg => match(leg)); if (legs.length) groups.push({ name, legs }); }
  const rest = legIds.filter(leg => !CLAUDE_GROUPS.some(([, match]) => match(leg)));
  if (rest.length) groups.push({ name: "rest", legs: rest });
  return groups;
}

/** Proof imports happen in a worker whose environment is already isolated, never in the caller. */
export async function runManifestProofs(context: ProofContext): Promise<ProofResults> {
  const request = join(context.root, `request-${randomUUID()}.json`);
  const fd = openSync(request, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ id: context.id, version: context.version, root: context.root, home: context.home, prefix: context.prefix,
      cwd: context.cwd, limits: context.limits, artifact: context.artifact, entry: context.entry, ...(context.group ? { group: context.group } : {}) }));
  } finally { closeSync(fd); }
  try {
    const result = await context.run([process.execPath, fileURLToPath(new URL("./proof-worker.ts", import.meta.url)), request], {
      cwd: context.cwd, env: context.env, signal: context.signal, timeoutMs: context.limits.legMs, maxBytes: context.limits.outputBytes,
      ...(context.group ? { ownedMarker: request } : {}),
    });
    const exitCode = typeof result.exitCode === "number" && Number.isInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 255 ? result.exitCode : undefined;
    let parsed: unknown, malformed = false;
    try { parsed = JSON.parse(result.stdout); } catch { malformed = true; }
    // The worker may have reported in full before the stop failed or the time ran out. The report goes with the error, so the host can keep its failures.
    const refused = (cause: Cause, diagnostic: Diagnostic): ReceiptError => {
      const error = new ReceiptError(cause, diagnostic);
      if (parsed && typeof parsed === "object") error.settled = "failure" in parsed ? (parsed as { settled?: unknown }).settled : parsed;
      return error;
    };
    if (!result.ownedStopConfirmed) throw refused("cleanup", { phase: "cleanup", errorClass: "cleanup-unconfirmed" });
    if (result.timedOut || context.signal.aborted) throw refused("timeout", { phase: "worker", errorClass: result.timedOut ? "timeout" : "aborted" });
    if (malformed) throw new ReceiptError("proof-failed", { phase: "worker", errorClass: "output-malformed", ...(exitCode === undefined ? {} : { exitCode }) });
    if (result.exitCode !== 0) {
      const failure = (parsed as { failure?: unknown })?.failure;
      throw refused(typeof failure === "string" && CAUSES.includes(failure as Cause) ? failure as Cause : "proof-failed",
        { phase: "worker", errorClass: "exit-nonzero", ...(exitCode === undefined ? {} : { exitCode }) });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ReceiptError("proof-failed", { phase: "worker", errorClass: "output-malformed" });
    return parsed as ProofResults;
  } catch (error) {
    if (error instanceof ReceiptError) throw error;
    throw new ReceiptError("proof-failed");
  } finally { unlinkSync(request); }
}
