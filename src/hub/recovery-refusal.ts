import { OperationalAuthorityError } from "./operational-authority.ts";

/** Only these codes may cross a tools connection. Never forward the source's error text. */
// used-by: test/conductor-recovery-cli.test.ts
export const RECOVERY_CAUSES = [
  "actor-privacy", "attestation", "audit", "binding", "board-changed", "board-file", "board-limit", "board-signals",
  "caller-authority", "checkpoint", "conductor-role", "configuration-changed", "continuation-caller",
  "continuation-id", "descriptor-feature", "directory-changed", "external-adapter", "grant-io",
  "grant-missing", "grant-retired", "grant-seal", "grant-size", "grant-stale", "launch-command",
  "managed-terminal", "operation-conflict", "operation-exists", "operation-id", "operation-missing", "operation-override",
  "operation-phase", "operation-plan", "operation-read", "own-terminal", "package-read", "peer-snapshot", "plan-fingerprint",
  "policy-changed", "policy-file", "policy-file-changed", "policy-read", "policy-shape", "policy-size", "policy-sources",
  "prepare-plan", "private-file", "private-file-changed", "project-scope", "reconnect-changed",
  "reconnect-list", "reconnect-session", "recovery-busy", "registry", "replacement", "request-kind", "restore-binding",
  "restore-peer", "restore-phase", "roster", "routing-changed", "routing-default", "source-claim",
  "source-connect", "source-descriptor", "source-digest", "source-feature", "source-instance",
  "source-process", "source-refused", "source-request", "source-root", "source-running", "startup-binding",
  "state-directory", "target-digest", "target-feature", "target-integrity", "target-ownership",
  "target-package", "target-root", "target-startup", "target-version", "terminal-inventory", "unknown",
] as const;
export type RecoveryAuthorityCause = typeof RECOVERY_CAUSES[number];

export function recoveryCause(value: unknown, fallback: RecoveryAuthorityCause): RecoveryAuthorityCause {
  return RECOVERY_CAUSES.find(code => code === value) ?? fallback;
}

/** Map untyped failures at the proof boundary, before outer layers lose their source. */
export function recoveryProof<T>(cause: RecoveryAuthorityCause, read: () => T): T {
  try { return read(); } catch (error) { throw recoveryRefusal(error, cause); }
}

export class RecoveryAuthorityError extends Error {
  readonly code = "AHUB_RECOVERY_AUTHORITY";
  constructor(readonly causeCode: RecoveryAuthorityCause) {
    super(`conductor recovery authority unavailable; the person runs it in ahub console or a terminal [cause: ${recoveryCause(causeCode, "unknown")}]`);
    this.name = "RecoveryAuthorityError";
  }
}

export function recoveryRefusal(error: unknown, fallback: RecoveryAuthorityCause): RecoveryAuthorityError {
  if (error instanceof OperationalAuthorityError) return new RecoveryAuthorityError(error.scope === "conductor" ? "conductor-role" : "caller-authority");
  return new RecoveryAuthorityError(error instanceof RecoveryAuthorityError ? recoveryCause(error.causeCode, fallback) : fallback);
}

export function recoveryDenial(error: unknown, fallback: RecoveryAuthorityCause = "unknown") {
  const refusal = recoveryRefusal(error, fallback);
  return { ok: false, error: refusal.message, recoveryCause: refusal.causeCode };
}
