export type VerificationIdentity = { hash: string; looseHash: string; parts: Record<string, unknown>; missing: string[]; eligible: boolean; common: string };
export type VerificationReceipt = { version: number; identity: string; generation: number; token: string; status: "passed" | "failed" | "incomplete" | "cancelled"; exitCode: number | null; signal: string | null; startedAt: number; finishedAt: number; ownerPid: number; host: string; provenance: "produced" | "followed" | "independent"; role: "producer" | "follower" | "independent" };
export type VerificationInvocation = { cwd?: string; command?: string[]; dirty?: boolean; historySensitive?: boolean; wait?: string; base?: string; env?: Record<string, string | undefined> };
export type Launch = (args?: { signal?: AbortSignal }) => Promise<{ code?: number; signal?: string | null }>;
export function readVerificationIdentity(cwd: string, invocation?: VerificationInvocation, deps?: { readImage?: (root: string) => string; readSelection?: (root: string, base?: string) => string }): Promise<VerificationIdentity | undefined>;
export function coordinateVerification(identity: Pick<VerificationIdentity, "hash" | "eligible" | "common">, launch: Launch, options?: Record<string, unknown>): Promise<VerificationReceipt>;
export function runRemoteVerification(invocation?: VerificationInvocation, options?: Record<string, unknown>): Promise<VerificationReceipt>;
export function readRemoteImage(): string;
