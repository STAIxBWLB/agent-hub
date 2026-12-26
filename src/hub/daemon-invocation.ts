import { type RunReceipt } from "./check-runner.ts";
import { specAvailable } from "./spec-read.ts";
import { CLASSES } from "./board.ts";
import { type CapabilityManifest } from "./capabilities.ts";
import { type Bus } from "./bus.ts";
import { type PeerId } from "./envelope.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { ProjectProfile } from "./profiles.ts";

interface DaemonInvocationScope {
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly connectionGeneration: (id: string) => string | undefined;
  readonly log: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly resolvedProfile: ProjectProfile;
}

export function createDaemonInvocation(scope: DaemonInvocationScope) {
  // Completion checks (issue #7): only from a config file git does not track, one at a time, killed on stop.
  const allowedChecks = new Set([...CLASSES, ...Object.keys(scope.resolvedProfile.classes)]);
  const checkCommands = Object.fromEntries(Object.entries(scope.config.checks).filter(([k, v]) => k !== "runner" && k !== "remote" && allowedChecks.has(k) && typeof v === "string" && v.trim())) as Record<string, string>;
  const strayChecks = Object.keys(scope.config.checks).filter((k) => k !== "timeout_s" && k !== "runner" && k !== "remote" && !(k in checkCommands));
  if (strayChecks.length) scope.log(`checks ignored for ${strayChecks.join(", ")}: not a task class with a command (classes: ${CLASSES.join(", ")})`);
  // Commands and the other machine-local fields came only from a file git vouched for (loadConfig, issue #17).
  for (const line of scope.config.ignored ?? []) scope.log(`${line}; only a config file nobody committed may set it`);
  for (const line of scope.config.releasePolicyNotices ?? []) scope.log(`config: ${line}`);
  for (const line of scope.config.retired ?? []) scope.log(`config: ${line}`);
  const checksAllowed = Object.keys(checkCommands).length > 0;
  const checkTimeoutS = typeof scope.config.checks.timeout_s === "number" && scope.config.checks.timeout_s >= 1 ? Math.min(scope.config.checks.timeout_s, 3600) : 600;
  // A screen may never return. Cancel only its wait and finish the fail-closed
  // settlement before shutdown releases the ledger, bus and board.
  const answers = new Map<Promise<void>, () => void>();
  function trackAnswer(settle: (cancelled: Promise<undefined>) => Promise<void>): void {
    const cancel = Promise.withResolvers<undefined>();
    // Even the final attempt to withhold can fail if the ledger is unavailable.
    const pending = settle(cancel.promise).catch(() => {
      scope.log("Invocation settlement failed. Check the invocation history before retrying.");
    });
    answers.set(pending, () => cancel.resolve(undefined));
    void pending.then(() => answers.delete(pending));
  }
  async function stopAnswers(): Promise<void> {
    for (const cancel of answers.values()) cancel();
    await Promise.allSettled(answers.keys());
  }
  const runningChecks = new Set<() => void>();
  let checksClosed = false; // set on stop: a check still queued then must not start and outlive the hub
  const interrupted = { code: null, timedOut: false, interrupted: true, tail: "" };
  // Bounded capabilities (#418): inactive sandboxed peers need no host account probe.
  // A config-file daemon probes configured Pi/runner at startup; embeddings opt in or probe lazily on use.
  let specState: Awaited<ReturnType<typeof specAvailable>> = { available: false, reason: "gh unavailable: not probed" };
  let specProbe: Promise<void> | undefined, specProbeSettled = false;
  const ensureSpec = (refresh = false): Promise<void> => {
    if (specProbe && (!refresh || !specProbeSettled)) return specProbe;
    specProbeSettled = false;
    specProbe = Promise.resolve().then(() => (scope.opts.boundedTools?.specAvailable ?? specAvailable)({ projectDir: scope.opts.cwd }))
      .then(value => { specState = value; }, () => { specState = { available: false, reason: "gh unavailable" }; })
      .finally(() => { specProbeSettled = true; });
    return specProbe;
  };
  const checkPending = new Set<string>();
  const checkConnections = new WeakMap<object, string>();
  const checkBindings = new Map<string, Pick<RunReceipt, "task" | "owner" | "generation" | "updated" | "revision">>();
  /**
   * #445 C1: what a session published about itself, bound to the connection that published it. A reconnect, a restart or going offline drops it, so a list never
   * outlives the session it described. A peer the hub reads natively (ACP, Codex) never publishes: its own source is the only one.
   */
  const publishedCaps = new Map<PeerId, { generation: string; manifest: CapabilityManifest }>();
  const manifestOf = async (id: PeerId): Promise<CapabilityManifest | undefined> => {
    const peer = scope.bus.peers.get(id);
    if (!peer || peer.state === "offline") return undefined;
    if (peer.capabilityManifest) { try { return await peer.capabilityManifest(); } catch { return undefined; } } // an unanswered native list is no list, never a stale one
    const held = publishedCaps.get(id);
    return held && held.generation === scope.connectionGeneration(id) ? held.manifest : undefined;
  };

  return {
    trackAnswer, stopAnswers,
    checkBindings,
    ensureSpec,
    get specState() { return specState; },
    set specState(value: typeof specState) { specState = value; },
    checksAllowed,
    checkCommands,
    get checksClosed() { return checksClosed; },
    set checksClosed(value: typeof checksClosed) { checksClosed = value; },
    interrupted,
    checkTimeoutS,
    runningChecks,
    checkConnections,
    manifestOf,
    checkPending,
    publishedCaps,
    get specProbe() { return specProbe; },
    set specProbe(value: typeof specProbe) { specProbe = value; },
  };
}
