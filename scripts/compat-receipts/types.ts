import type { CompatId } from "../../src/adapters/compat.ts";

export type LegStatus = "pass" | "fail" | "not-run";
export const CAUSES = ["ok", "proof-failed", "timeout", "cancelled", "platform", "model-required", "tui-required", "producer-not-committed", "producer-not-importable", "not-applicable", "disposable-required", "process-cleanup-unproven", "source-review-required", "install-unavailable", "integrity", "input", "cleanup", "organization-prompt"] as const;
export type Cause = typeof CAUSES[number];
export interface ManifestLeg { id: string; label: string; category: string; runnerOS: string[]; requiredForAdmission: boolean }
export interface ManifestEntry {
  receipt: string;
  runnerOS: string[];
  nativePlatform: string;
  autoAdmit: boolean;
  install: { method: string; package?: string; repository?: string; tagTemplate?: string; asset?: string; checksumAsset?: string; executable?: string };
  legs: ManifestLeg[];
}
export interface ReceiptLimits { totalMs: number; installMs: number; legMs: number; /** The limit of one proof group; the proof context's legMs carries it to a worker. */ groupMs?: number; outputBytes: number; artifactBytes: number; expandedBytes: number; archiveEntries: number }
export interface CommandOptions { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs: number; maxBytes?: number;
  /** A path only this command and its helpers carry in their argv. When set, a process counts as this command's survivor only if its command line names it, so a sibling group under the same run root is never mistaken for one (#2466). */
  ownedMarker?: string }
export interface CommandResult { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; ownedStopConfirmed: boolean; processCleanup: "proven" | "unproven"; processCleanupReason: string; survivorDetected?: boolean }
export type ReceiptFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;
export type ReceiptCommand = (argv: readonly string[], options: CommandOptions) => Promise<CommandResult>;
export interface ReceiptContext {
  id: CompatId;
  version: string;
  root: string;
  home: string;
  prefix: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  limits: ReceiptLimits;
  run: ReceiptCommand;
}
export interface InstalledArtifact {
  method: string;
  integrity: string;
  packageRoot: string;
  command: string[];
}
/** Closed codes for a failed leg (#2466). Nothing a candidate CLI printed is ever a code: an assertion is a leg id the manifest already names, and the rest are these lists. */
export const DIAGNOSTIC_PHASES = ["install", "worker", "producer", "receipt", "assertion", "cleanup"] as const;
export const DIAGNOSTIC_CLASSES = ["install-failed", "timeout", "aborted", "exit-nonzero", "output-malformed", "receipt-unreadable", "assertion-failed", "cleanup-unconfirmed", "proof-error",
  "http-4xx", "http-5xx", "rate-limit", "network", "missing-asset", "digest-mismatch", "checksum-mismatch", "extraction"] as const;
export interface Diagnostic { phase: typeof DIAGNOSTIC_PHASES[number]; errorClass: typeof DIAGNOSTIC_CLASSES[number]; exitCode?: number; assertion?: string }
/** The one reader of a diagnostic from untrusted JSON: exact keys, closed phase and class, an exit code in 0..255, an assertion that is a known leg id. Null means refuse. */
export function parseDiagnostic(value: unknown, assertions: ReadonlySet<string>): Diagnostic | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !["phase", "errorClass", "exitCode", "assertion"].includes(key))) return null;
  if (!DIAGNOSTIC_PHASES.includes(row.phase as never) || !DIAGNOSTIC_CLASSES.includes(row.errorClass as never)) return null;
  if (row.exitCode !== undefined && (!Number.isInteger(row.exitCode) || (row.exitCode as number) < 0 || (row.exitCode as number) > 255)) return null;
  if (row.assertion !== undefined && (typeof row.assertion !== "string" || !assertions.has(row.assertion))) return null;
  return { phase: row.phase as Diagnostic["phase"], errorClass: row.errorClass as Diagnostic["errorClass"],
    ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode as number }), ...(row.assertion === undefined ? {} : { assertion: row.assertion as string }) };
}
export interface ProofResult { status: LegStatus; cause: Cause; diagnostic?: Diagnostic }
/** `group` names the proof group a run covers when an id has several; its `entry.legs` are only that group's legs. */
export interface ProofContext extends ReceiptContext { artifact: InstalledArtifact; entry: ManifestEntry; group?: string }
export type ProofResults = Record<string, ProofResult>;
export type ReceiptProofs = (context: ProofContext) => Promise<ProofResults>;
export interface LegResult extends ProofResult { id: string; requiredForAdmission: boolean; reason: string; nextStep: string }
export interface ReceiptSummary {
  control?: import("../compat-publish.ts").ControlOutcome;
  schemaVersion: 1;
  id: CompatId;
  version: string;
  runnerOS: string;
  architecture: string;
  procedureReceipt: string;
  generatedAt: string;
  bounds: { totalMs: number; legMs: number; cleanupMs: number; outputMs: number };
  ownedStopConfirmed: boolean;
  processCleanup: "proven" | "unproven";
  processCleanupReason: string;
  containment: "disposable-runner-lifetime";
  installation: ProofResult & { reason: string; nextStep: string };
  artifact: { method: string; integrity: string } | null;
  integrity: string | null;
  autoAdmit: boolean;
  eligible: boolean;
  outcome: LegStatus;
  /** Execution/owned-stop elapsed before receipt publication; output has its own bounded allowance. */
  elapsedMs: number;
  legs: LegResult[];
}
export interface ReceiptPorts {
  /** Trusted fake-runner attestation, never selectable through CLI/config. */
  disposable?: boolean;
  fetch?: ReceiptFetch;
  run?: ReceiptCommand;
  /** The whole-run survivor check after every named group settled. `undefined` means the process table could not be read. */
  scanRoot?: (root: string) => Promise<boolean | undefined>;
  install?: (context: ReceiptContext, entry: ManifestEntry, fetcher: ReceiptFetch) => Promise<InstalledArtifact>;
  proofs?: ReceiptProofs;
  entry?: ManifestEntry;
  platform?: string;
  architecture?: string;
  limits?: Partial<ReceiptLimits>;
}

/** Closed diagnostic cause only: native stdout/config text is never an error message. */
export class ReceiptError extends Error {
  // Plain fields: agent-compat loads this module with Node, which strips types but refuses parameter properties.
  readonly causeCode: Cause;
  readonly diagnostic: Diagnostic | undefined;
  /** What a proof had already reported when the error ended its group. Untrusted: the receipt host validates it and keeps only the failures (#2569). */
  settled: unknown;
  constructor(causeCode: Cause, diagnostic?: Diagnostic) { super(causeCode); this.name = "ReceiptError"; this.causeCode = causeCode; this.diagnostic = diagnostic; }
}
