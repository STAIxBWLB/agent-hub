import type { ProofContext, ProofResults } from "./types.ts";

type ProofRunner = (context: ProofContext) => Promise<ProofResults>;
/** The one list of compat ids that have a committed proof producer. The worker dispatches through it and the receipt host asks it which legs an install failure really prevented (#2466), so the two cannot drift. Imports stay lazy: the host never loads a producer. */
const PROOF_RUNNERS: Readonly<Record<string, () => Promise<ProofRunner>>> = {
  "codex-review": async () => (await import("./proofs/reviewers.ts")).runReviewerProofs,
  "kimi-review": async () => (await import("./proofs/kimi.ts")).runKimiProofs,
  "qwen": async () => (await import("./proofs/qwen.ts")).runQwenProofs,
  "claude-implementer": async () => (await import("./proofs/claude.ts")).runClaudeProofs,
  "pi": async () => (await import("./proofs/pi.ts")).runPiProofs,
  "jcode": async () => (await import("./proofs/jcode.ts")).runJcodeProofs,
  "kimi-capabilities": async () => (await import("./proofs/capabilities.ts")).runCapabilityProofs,
  "qwen-capabilities": async () => (await import("./proofs/capabilities.ts")).runCapabilityProofs,
  "kimi-acp": async () => (await import("./proofs/capabilities.ts")).runCapabilityProofs,
  "claude-channel": async () => (await import("./proofs/claude-channel.ts")).runClaudeChannelProofs,
  "codex-capabilities": async () => (await import("./proofs/codex-capabilities.ts")).runCodexCapabilityProofs,
  "codex-appserver": async () => (await import("./proofs/codex-capabilities.ts")).runCodexCapabilityProofs,
};
export const hasProofProducer = (id: string): boolean => Object.hasOwn(PROOF_RUNNERS, id);
export async function proofRunnerFor(id: string): Promise<ProofRunner | undefined> { return Object.hasOwn(PROOF_RUNNERS, id) ? PROOF_RUNNERS[id]!() : undefined; }
