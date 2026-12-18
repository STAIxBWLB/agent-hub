// #1280: the write policy a managed native pre-tool hook (agy) applies before a call runs. The hub's own write rules
// live here so the control handler keeps only the decision it sends back.
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { nativePath, shellCommandTargets, type ShellTarget } from "./shell-targets.ts";
import { insideRoot, matchesPolicy, policyRealPath } from "./path-policy.ts";
import { hardLinked, isAgentConfigPath, isHubWritePath, isInstructionPath } from "./permission-paths.ts";
import { realPath } from "./project.ts";

type NativeWritePolicy = { decision: "deny" | "force_ask"; reason: string };
const POLICY_PROTECTED = "agent-hub policy: .git and .agenthub paths are protected; choose an unprotected target";
const POLICY_AGENT_CONFIG = "agent-hub policy: agent configuration paths are protected; choose an unprotected target";
const POLICY_INSTRUCTIONS = "agent-hub policy: instruction files are protected; choose an unprotected target";
const POLICY_HARD_LINK = "agent-hub policy: hard-linked file writes are blocked; choose an unprotected target";
const POLICY_READ_ONLY = "agent-hub policy: path is read-only; ask the person to change the read-only setting";
const POLICY_UNVERIFIED = "agent-hub policy: target path could not be verified; inspect the target before retrying";
const POLICY_SHELL_UNVERIFIED = "agent-hub policy: shell write targets could not be verified; inspect the target before retrying";

// Resolve the existing directory before each parent step. The suffix after the last step may be a new file.
// Keep the ordinary lexical spelling too, including names protected by the project even when aliased.
function* nativeSpellings(absolute: string): Generator<string> {
  const typed = resolve(absolute);
  yield typed;
  const parts = absolute.split(sep);
  let base: string = sep, start = 0;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== "..") continue;
    if (i > start) base = realPath(join(base, parts.slice(start, i).join(sep)));
    base = dirname(base);
    start = i + 1;
  }
  if (!start) return;
  const physical = join(base, parts.slice(start).join(sep));
  if (physical !== typed) yield physical;
}

/**
 * #1280: one path judged against the hub's write policy. `write` is a target the call writes; `word` is only a word a
 * command names, so a protected match asks the person instead of denying a command that may only read it.
 */
function nativeTargetReason(path: string, projectRoot: string, base: string, protectInstructions: boolean, readOnly: string[], mode: "write" | "word"): NativeWritePolicy | undefined {
  const decision = mode === "word" ? "force_ask" as const : "deny" as const;
  try {
    const root = realPath(projectRoot);
    const inside = (rel: string) => rel !== "" && insideRoot(rel);
    for (const requested of nativeSpellings(nativePath(base, path))) {
      const lexical = relative(root, requested);
      const resolvedTarget = policyRealPath(requested), canonical = relative(root, resolvedTarget);
      if (isHubWritePath(resolvedTarget) || (inside(lexical) && isHubWritePath(lexical)) || (inside(canonical) && isHubWritePath(canonical))) return { decision, reason: POLICY_PROTECTED };
      // An alias outside the project can still write the project's own file.
      if (mode === "write" && hardLinked(resolvedTarget)) return { decision, reason: POLICY_HARD_LINK };
      if (!inside(lexical) && !inside(canonical)) continue;
      if ((inside(lexical) && isAgentConfigPath(lexical)) || (inside(canonical) && isAgentConfigPath(canonical))) return { decision, reason: POLICY_AGENT_CONFIG };
      if (protectInstructions && ((inside(lexical) && isInstructionPath(lexical)) || (inside(canonical) && isInstructionPath(canonical)))) return { decision, reason: POLICY_INSTRUCTIONS };
      if (matchesPolicy(root, requested, readOnly, true)) return { decision, reason: POLICY_READ_ONLY };
    }
    return undefined;
  } catch {
    // A path the hub cannot resolve is unread in either mode: a write is denied, a command word asks (#1280 AREV round 3).
    return { decision: mode === "write" ? "deny" : "force_ask", reason: POLICY_UNVERIFIED };
  }
}

/**
 * The shell's own cwd when the call reports one the hub can read literally, else the project root. A call that REPORTS a cwd the hub cannot
 * read (a substitution, a backtick, a relative or over-long value) answers `undefined`: judging its relative writes from the project root is
 * the bypass AREV round 3 found (`unreadable-shell-cwd-uses-project-root`), so the line is unverified instead and asks.
 */
function nativeShellBase(input: Record<string, unknown>, projectRoot: string): string | undefined {
  const location = input.cwd ?? input.workdir;
  if (location === undefined) return projectRoot;
  return typeof location === "string" && isAbsolute(location) && location.length <= 4096 && !/[$`]/.test(location) ? location : undefined;
}

/**
 * #1280: a shell call's write policy. A redirect target is a write the hub can read (`>`, `>|`, `>>`), so a protected one is
 * denied; every other word is only judged as a possible target and asks.
 * ponytail: no per-program operand position is inferred, so a command that merely names a protected path asks too
 * (`cat .git/config`). Ceiling: a read of a protected path asks. Upgrade path: mark each program's write operands
 * (`cp`/`mv`/`tee`/`install`/`sed -i`) and deny those, and stop asking for a word that is only read.
 */
function nativeShellWriteReason(input: Record<string, unknown>, projectRoot: string, protectInstructions: boolean, readOnly: string[]): NativeWritePolicy | undefined {
  const base = nativeShellBase(input, projectRoot);
  if (base === undefined) return { decision: "force_ask", reason: POLICY_SHELL_UNVERIFIED };
  const targets = shellCommandTargets("Bash", input, [base]);
  if (!targets) return { decision: "force_ask", reason: POLICY_SHELL_UNVERIFIED };
  // A target is judged under every cwd its line may have reached: an absolute one needs none, a relative one under an unsettled cwd
  // asks rather than passing, and a protected one under any settled cwd is denied (and asks, for a word).
  const judge = (item: ShellTarget, mode: "write" | "word"): NativeWritePolicy | undefined => {
    if (isAbsolute(item.target)) return nativeTargetReason(item.target, projectRoot, base, protectInstructions, readOnly, mode);
    if (!item.cwds.length || item.cwds.includes("")) return { decision: "force_ask", reason: POLICY_SHELL_UNVERIFIED };
    for (const cwd of item.cwds) {
      const reason = nativeTargetReason(item.target, projectRoot, cwd, protectInstructions, readOnly, mode);
      if (reason) return reason;
    }
    return undefined;
  };
  for (const item of targets.writes) { const reason = judge(item, "write"); if (reason) return reason; }
  for (const item of targets.inputs) { const reason = judge(item, "word"); if (reason) return reason; }
  for (const item of targets.words) { const reason = judge(item, "word"); if (reason) return reason; }
  return undefined;
}

export function nativeProtectedWriteReason(tool: string, input: Record<string, unknown>, projectRoot: string, protectInstructions: boolean, readOnly: string[]): NativeWritePolicy | undefined {
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit") {
    const filePath = input.file_path;
    if (typeof filePath !== "string" || !filePath) return undefined;
    return nativeTargetReason(filePath, projectRoot, projectRoot, protectInstructions, readOnly, "write");
  }
  // Only a call that carries a shell command line is judged as a shell (the same shape `classifyAction` reads).
  if (typeof input.command !== "string" && typeof input.cmd !== "string") return undefined;
  return nativeShellWriteReason(input, projectRoot, protectInstructions, readOnly);
}

