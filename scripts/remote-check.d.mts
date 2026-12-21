export type VerificationIdentity = Record<string, unknown>;

export type IdentityRead = { identity?: VerificationIdentity; digest?: string; uncertain?: string };

export type VerificationReceipt = {
  kind: string;
  digest: string;
  identity?: VerificationIdentity;
  exit: number;
  verdict: "passed" | "failed";
  finishedAt: number;
  producer?: Record<string, unknown>;
  summary?: string[];
};

export type VerificationOutcome = {
  reused: boolean;
  deferred?: boolean;
  independent?: boolean;
  exit: number;
  result?: VerificationReceipt;
  holder?: Record<string, unknown>;
};

export function readVerificationIdentity(
  cwd: string,
  invocation: { command: string[]; dirty?: boolean; historySensitive?: boolean },
  options?: { env?: Record<string, string>; runner?: string },
): Promise<IdentityRead>;

export function coordinateVerification(
  identity: VerificationIdentity,
  launch: () => Promise<{ exit: number; summary?: string[] }>,
  options?: { now?: () => number; waitMs?: number; resultTtlMs?: number; settleMs?: number; digest?: string; dir?: string },
): Promise<VerificationOutcome>;

export function runRemoteVerification(
  invocation: { command: string[]; dirty?: boolean; historySensitive?: boolean },
  options?: Record<string, unknown>,
): Promise<VerificationOutcome>;
