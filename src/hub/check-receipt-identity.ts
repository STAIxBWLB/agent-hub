import { createHash } from "node:crypto";
import type { RunReceipt } from "./check-runner.ts";

// #2505 T2: what a remote check receipt is bound to, what happened to it (its disposition) and whether it may be evidence (its admission).
// Pure: no run is launched, nothing is stored, and no raw argument, host name or account is kept, only digests.

/** The identity of one run's plan. Every field is bound or the identity is incomplete: two blanks are never agreement. */
// used-by: test/check-runner-remote.test.ts
export interface RunIdentity {
  repo: string; task: number; goalRevision: number; owner: string; generation: number; attempt: number;
  base: string; head: string; tree: string; lockfile: string; contract: string; verifier: string;
  /** Digest of the selected files, see `filesDigest`. */
  files: string;
  /** Digest of the effective command, see `commandDigest`. The raw arguments are never kept. */
  command: string;
  image: string;
}
const NUMBER_FIELDS: readonly (keyof RunIdentity)[] = ["task", "goalRevision", "generation", "attempt"];
const FIELDS: readonly (keyof RunIdentity)[] = ["repo", "task", "goalRevision", "owner", "generation", "attempt", "base", "head", "tree", "lockfile", "contract", "verifier", "files", "command", "image"];
/** A change in who owns the work or which attempt of which goal this is: the receipt is for a run that has been replaced. */
const REPLACED_BY: readonly (keyof RunIdentity)[] = ["task", "goalRevision", "owner", "generation", "attempt"];
const DIGEST = /^[0-9a-f]{64}$/;
const DIGEST_FIELDS: readonly (keyof RunIdentity)[] = ["command", "files"];

/** The launch half of the caller-owned pair. The environment identity names where it will run, and is not an identity of what ran. */
// used-by: test/check-runner-remote.test.ts
export interface RunPreflight { run: string; identity: RunIdentity; environment: string; authorization: string; outcome: "ready" | "deferred" | "mismatch" }
/** The actual execution, as observed. */
interface RunExecution { run: string; exit: number | null; timedOut: boolean; cancelled: boolean; interrupted: boolean }
/** The completion half of the pair. Environment, execution and authorization stay three separate fields. */
// used-by: test/check-runner-remote.test.ts
export interface RunCompletion { identity: RunIdentity; environment: string; authorization: string; execution?: RunExecution }
/** The binding the receipt is judged against now. */
// used-by: test/check-runner-remote.test.ts
export interface CurrentBinding { identity: RunIdentity; cancelled: boolean }

export type RunDisposition = "ran" | "deferred" | "prelaunch-mismatch" | "missing" | "lost" | "cancelled" | "timed-out" | "contradictory" | "late" | "unusable" | "incomplete";
interface RunJudgment {
  /** What happened to the receipt. Never evidence by itself. */
  disposition: RunDisposition;
  /** Whether it may be taken as evidence of a passing run. Only a run that exited 0 under the current identity is admitted. */
  admission: { admitted: boolean; reason?: string };
  /** The command did not run (a deferral), whatever else is wrong with the receipt: a late or unusable deferral still costs no attempt. */
  deferred?: true;
  /** Identity fields that differ from the current binding. Names only, never values. */
  changed?: (keyof RunIdentity)[];
  /** Fields that are blank, missing or of the wrong type on some side. Names only. */
  unbound?: string[];
}

/** One-way digest of an effective command's arguments. */
// used-by: test/check-runner-remote.test.ts
export const commandDigest = (argv: readonly string[]): string => createHash("sha256").update(JSON.stringify(["command-v1", argv])).digest("hex");
/** One-way digest of the selected files, order independent. No selection is its own digest. */
// used-by: test/check-runner-remote.test.ts
export const filesDigest = (files: readonly string[] | undefined): string => createHash("sha256").update(JSON.stringify(["files-v1", files ? [...files].sort() : null])).digest("hex");

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
function unboundIn(identity: Partial<RunIdentity> | undefined): string[] {
  return FIELDS.filter(field => {
    const value = identity?.[field];
    if (NUMBER_FIELDS.includes(field)) return typeof value !== "number" || !Number.isSafeInteger(value) || value < 0;
    return !text(value) || DIGEST_FIELDS.includes(field) && !DIGEST.test(value);
  });
}
const incomplete = (unbound: string[]): RunJudgment => ({ disposition: "incomplete", admission: { admitted: false, reason: "identity-incomplete" }, unbound });
const refused = (disposition: RunDisposition, reason: string, extra: Partial<RunJudgment> = {}): RunJudgment => ({ disposition, admission: { admitted: false, reason }, ...extra });

/**
 * Judge the preflight and completion pair against the current binding. A deferral and a mismatch before launch are not a command result, a command that
 * exits 78 is a result, and missing, lost, cancelled, timed-out, contradictory and late receipts never pass.
 */
// used-by: test/check-runner-remote.test.ts
export function judgeRun(input: { preflight?: RunPreflight; completion?: RunCompletion; current: CurrentBinding }): RunJudgment {
  const { preflight, completion, current } = input;
  if (!preflight && !completion) return incomplete(["preflight", "completion"]);
  const unbound = [
    ...unboundIn(current.identity).map(field => field),
    ...(preflight ? unboundIn(preflight.identity) : []),
    ...(completion ? unboundIn(completion.identity) : []),
    ...(preflight ? (["run", "environment", "authorization"] as const).filter(field => !text(preflight[field])) : ["preflight"]),
    ...(completion ? (["environment", "authorization"] as const).filter(field => !text(completion[field])) : []),
  ];
  if (unbound.length) return incomplete([...new Set(unbound)]);
  if (!preflight) return incomplete(["preflight"]);
  if (completion && FIELDS.some(field => completion.identity[field] !== preflight.identity[field])) return refused("contradictory", "pair-disagrees");
  // the environment and the grant are separate from the identity, but a completion from another environment or under another grant is not this launch's
  if (completion && completion.environment !== preflight.environment) return refused("contradictory", "environment-differs");
  if (completion && completion.authorization !== preflight.authorization) return refused("contradictory", "authorization-differs");
  if (preflight.outcome === "deferred") return completion ? refused("contradictory", "completion-after-deferral") : refused("deferred", "deferred-before-launch");
  if (preflight.outcome === "mismatch") return completion ? refused("contradictory", "completion-after-mismatch") : refused("prelaunch-mismatch", "mismatch-before-launch");
  if (!completion) return refused("missing", "no-completion");
  const changed = FIELDS.filter(field => completion.identity[field] !== current.identity[field]);
  const nothingRan = completion.execution?.run === preflight.run && isDeferral(completion.execution) ? { deferred: true as const } : {};
  if (current.cancelled) return refused("late", "cancelled-before-receipt", { ...(changed.length ? { changed } : {}), ...nothingRan });
  if (changed.length) return refused(changed.some(field => REPLACED_BY.includes(field)) ? "late" : "unusable", "identity-changed", { changed, ...nothingRan });
  return executionJudgment(completion.execution, preflight.run);
}

/** Exit 75 is a deferral (host admission was busy): the command did not run. */
const DEFERRED_EXIT = 75;

/** An exit 75 with no stop flag: host admission deferred the command, so it never ran. */
const isDeferral = (execution: RunExecution | undefined): boolean => !!execution && execution.exit === DEFERRED_EXIT && !execution.cancelled && !execution.timedOut && !execution.interrupted;

/** The disposition and admission of the observed execution alone. */
function executionJudgment(execution: RunExecution | undefined, run?: string): RunJudgment {
  if (!execution) return refused("lost", "no-execution-record");
  if (run !== undefined && execution.run !== run) return refused("contradictory", "run-differs");
  const exited = typeof execution.exit === "number" && Number.isSafeInteger(execution.exit) && execution.exit >= 0;
  if (exited && (execution.cancelled || execution.timedOut || execution.interrupted)) return refused("contradictory", "exit-with-stop");
  if (execution.cancelled) return refused("cancelled", "cancelled");
  if (execution.timedOut) return refused("timed-out", "timed-out");
  if (!exited) return refused("lost", "no-exit");
  if (execution.exit === DEFERRED_EXIT) return refused("deferred", "deferred-by-host");
  if (execution.exit === 0) return { disposition: "ran", admission: { admitted: true } };
  return refused("ran", "nonzero-exit");
}

/** What a corrective attempt costs: a deferral and a mismatch before launch cost none, a run that started costs one, and an unreadable receipt is unknown. */
// used-by: test/check-runner-remote.test.ts
export function attemptCost(judgment: { disposition: RunDisposition; deferred?: boolean }): 0 | 1 | null {
  if (judgment.deferred || judgment.disposition === "deferred" || judgment.disposition === "prelaunch-mismatch") return 0;
  return judgment.disposition === "incomplete" ? null : 1;
}

/** The disposition of one finished check from its observed result alone, for a reader that has no identity. The exit code keeps its meaning: 78 is a command result. */
export function checkDisposition(result: { code: number | null; timedOut?: boolean; interrupted?: boolean; cancelled?: boolean }): RunDisposition {
  return executionJudgment({ run: "", exit: result.code, timedOut: !!result.timedOut, cancelled: !!result.cancelled, interrupted: !!result.interrupted }).disposition;
}

/** What a native receipt can say when it is consumed. */
export interface NativeConsumption { disposition: RunDisposition; deferred?: true; admitted: false; reason: "identity-incomplete"; unbound: string[] }
const NATIVE_HAS: Partial<Record<keyof RunIdentity, keyof RunReceipt>> = { task: "task", owner: "owner", generation: "generation", head: "sha", tree: "tree", lockfile: "lockfile", image: "image" };

/**
 * A native (#793) receipt carries no full run identity, so it is reported with its disposition and reads as identity incomplete: it is not reusable as
 * evidence for another run. It is never guessed from the fields it has. Its own lifecycle and the existing readers of `exit` are unchanged.
 */
// used-by: test/check-runner-remote.test.ts
export function nativeConsumption(receipt: Partial<RunReceipt>): NativeConsumption {
  const lacks = FIELDS.filter(field => {
    const source = NATIVE_HAS[field];
    const value = source ? receipt[source] : undefined;
    return NUMBER_FIELDS.includes(field) ? typeof value !== "number" || !Number.isSafeInteger(value) : !text(value);
  });
  const stale = receipt.status === "stale";
  const started = receipt.status === "finished" || receipt.status === "stale";
  const disposition: RunDisposition = stale ? "late" : !started ? "missing"
    : executionJudgment({ run: "", exit: receipt.exit ?? null, timedOut: !!receipt.timed_out, cancelled: !!receipt.cancelled, interrupted: !!receipt.interrupted }).disposition;
  const nothingRan = receipt.exit === DEFERRED_EXIT && !receipt.cancelled && !receipt.timed_out && !receipt.interrupted && (started || stale);
  return { disposition, ...(nothingRan && disposition !== "deferred" ? { deferred: true as const } : {}), admitted: false, reason: "identity-incomplete", unbound: lacks };
}
