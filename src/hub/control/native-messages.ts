// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { isWsPeer } from "../../adapters/channel-peer.ts";
import { isLocalPeer } from "../../adapters/local-worker.ts";
import { isFixedBuiltinDefinition } from "../../adapters/registry.ts";
import type { NativeFactsInput, NativeHookDecision } from "../../adapters/registry-types.ts";
import { projectFileTool, scopedWriteBlocked } from "../../cli/facts-hook.ts";
import { classifyPeerCommand, cliCommandLabel } from "../../cli/identity.ts";
import { shellQuote } from "../../cli/terminal-recovery.ts";
import { ensureMlx } from "../../models/mlx.ts";
import { processLiveness } from "../../pi/process-signature.ts";
import { claudeActionClasses } from "../action-enforce.ts";
import { isClosedTaskState } from "../board.ts";
import { personEnv } from "../child-process.ts";
import { readClaudeLaunchProof } from "../claude-launch-proof.ts";
import { claudeStateFile } from "../claude-state.ts";
import { conductorPeer } from "../conductor.ts";
import { USER } from "../envelope.ts";
import { SCREEN_MAX_BYTES, SCREEN_TIMEOUT_MS, screenPii } from "../inference.ts";
import { isPlannerOnly } from "../instances.ts";
import { bindHandoff, exactHandoff, handoffAuthority, instructedHandoff } from "./handoff-instruction.ts";
import { executeInstructedTask, taskInstructionOrigin, TaskInstructionRefusal } from "./instructed-task.ts";
import { HandoffRefusal } from "../handoff.ts";
import { INSTRUCTION_CHILD_TIMEOUT_MS, exactForm, parseExactInstruction } from "../instructed-exact.ts";
import { intentForm, intentRefusal, literalInstructionIds } from "../instructed-intent.ts";
import { instructedRuntimeAllowed } from "../instructed-runtime.ts";
import { MAX_PROMPT_BYTES } from "../instruction-receipt.ts";
import { reviewCaptureExcluded } from "../memory-policy.ts";
import { nativeProtectedWriteReason } from "../native-write-policy.ts";
import { eventTurnId } from "../turn-attribution.ts";
import { ClaudeTodoSource, readAiTitle } from "../peer-doing.ts";
import { normalizeClaudeObservation } from "../progress.ts";
import { projectChildEnv, realPath } from "../project.ts";
import { Registry } from "../registry.ts";
import { readClaudeTranscriptCompletion, waitForClaudeCompletion } from "../usage.ts";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { TaskAttribution } from "../attribution.ts";
import type { Sock } from "../daemon.ts";
import type { PeerId } from "../envelope.ts";
import type { ExactForm, InstructedExecution } from "../instructed-exact.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const tallyHook = (scope: DaemonScope, peer: PeerId, callStarted: number, startedMs: unknown) => {
  const st = scope.hookStats.get(peer) ?? { n: 0, startupMs: 0, hubMs: 0, maxStartupMs: 0 };
  const startup = typeof startedMs === "number" && Number.isFinite(startedMs) ? Math.max(0, startedMs) : 0;
  scope.hookStats.set(peer, { n: st.n + 1, startupMs: st.startupMs + startup, hubMs: st.hubMs + (performance.now() - callStarted), maxStartupMs: Math.max(st.maxStartupMs, startup) });
};

const emitHookStats = (scope: DaemonScope, peer: PeerId) => {
  const st = scope.hookStats.get(peer);
  if (!st) return;
  scope.event({ type: "hook_stats", peer, n: st.n, startupMs: Math.round(st.startupMs), hubMs: Math.round(st.hubMs), maxStartupMs: Math.round(st.maxStartupMs) });
  scope.hookStats.delete(peer);
};

const effectiveInstructionMode = (scope: DaemonScope) => scope.instructionReceipts.mode();

async function launchInstructed(scope: DaemonScope, argv: string[], binding: InstructedExecution): Promise<Record<string, unknown>> {
  binding.current();
  if (!scope.instructedRuntime || !instructedRuntimeReady(scope)) return { ok: false, error: "instructed execution requires an installed hub outside project and peer write roots; install the hub package and restart this session with ahub claude" };
  const client: Sock["data"] = { authed: false, instructed: binding };
  let open = true;
  let child: ReturnType<typeof Bun.spawn>;
  const inherited = { data: client, get readyState() { return open ? WebSocket.OPEN : WebSocket.CLOSED; }, send: (text: string) => child.send(JSON.parse(text)), close: () => { open = false; child.disconnect(); }, getBufferedAmount: () => 0 } as unknown as Sock;
  child = Bun.spawn({ cmd: [scope.instructedRuntime.bun, join(scope.instructedRuntime.root, "src/cli/main.js"), ...argv],
    cwd: scope.opts.cwd, env: { ...personEnv(scope.ctx.env), AGENTHUB_INSTRUCTED_IPC: "1", ...projectChildEnv(scope.ctx) },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", serialization: "json",
    ipc(message) {
      try {
        if (!open || !message || typeof message !== "object" || Buffer.byteLength(JSON.stringify(message)) > 1024 * 1024) throw new Error("invalid instruction control message");
        scope.onControlMessage(inherited, message);
      } catch { open = false; child.disconnect(); }
    },
  });
  let output = Buffer.alloc(0), overflow = false, timedOut = false;
  const readers = [(child.stdout as ReadableStream<Uint8Array>).getReader(), (child.stderr as ReadableStream<Uint8Array>).getReader()];
  const cancel = () => { for (const reader of readers) void reader.cancel().catch(() => {}); };
  const drain = async (reader: (typeof readers)[number]) => {
    try {
      for (;;) {
        const part = await reader.read(); if (part.done) break;
        const bytes = Buffer.from(part.value);
        if (output.length + bytes.length > 64 * 1024) { overflow = true; child.kill(); cancel(); break; }
        output = Buffer.concat([output, bytes]);
      }
    } finally { reader.releaseLock(); }
  };
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); cancel(); }, INSTRUCTION_CHILD_TIMEOUT_MS);
  let code: number;
  try { [code] = await Promise.all([child.exited, ...readers.map(drain)]); }
  finally { clearTimeout(timer); open = false; client.closed = true; child.disconnect(); }
  if (timedOut) return { ok: false, error: "instruction timed out; inspect the target before retrying because the effect may have occurred" };
  return overflow ? { ok: false, error: "instruction output exceeded its limit; inspect the target before retrying because the effect may have occurred" } : { ok: code === 0, exitCode: code, output: output.toString("utf8") };
}

/** Claude's transcript for this session: the one the status line reported, or the hook's own, inside Claude's projects. */
const claudeTranscript = (scope: DaemonScope, sessionId: string | undefined, fromHook: unknown, peer: string): string | undefined => {
  if (scope.definitionOf(peer)?.transport !== "claude-channel") return undefined; // #624: no Claude transcript for another kind
  const reported = scope.claudeSession(peer);
  if (reported.transcriptPath && (!sessionId || reported.sessionId === sessionId)) return reported.transcriptPath;
  if (!sessionId || typeof fromHook !== "string" || !isAbsolute(fromHook) || basename(fromHook) !== `${sessionId}.jsonl`) return undefined;
  try {
    const projects = realPath(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects"));
    const real = realPath(fromHook);
    return real.startsWith(`${projects}/`) && statSync(real).isFile() ? real : undefined;
  } catch { return undefined; }
};

const observeClaudeDoing = (scope: DaemonScope, peer: PeerId, session: string, transcript: string | undefined, tool: string, input: Record<string, unknown>) => {
  let source = scope.claudeDoing.get(peer);
  if (source?.session !== session) {
    scope.observeDoing(peer, "reset");
    scope.claudeDoing.set(peer, source = { session, cursor: { path: "", offset: 0, skip: false }, todos: new ClaudeTodoSource() });
  }
  if (transcript) {
    // ponytail: one bounded read per hook call, so a long transcript first seen mid-session catches up over several calls.
    if (source.cursor.path !== transcript) source.cursor = { path: transcript, offset: 0, skip: false };
    const title = readAiTitle(source.cursor);
    if (title !== undefined) scope.observeDoing(peer, "title", title);
  }
  const item = tool ? source.todos.item(tool, input, subject => scope.contextPii(peer) || !scope.tasks.publicMetadataText(subject)) : undefined;
  if (item !== undefined) scope.observeDoing(peer, "todo", item?.text, item?.private === true);
};

const readbacks = (scope: DaemonScope, peer: PeerId, transcript: string | undefined) => {
  const pending = scope.factsFor(peer).pending(peer).filter((o) => o.toolUseId);
  if (!pending.length || !transcript) return;
  readTranscript(scope, transcript);
  for (const o of pending) if (scope.injected.get(o.toolUseId!)?.includes(`[${o.id}]`)) scope.acked(peer, o.id, "hook");
};

function instructedRuntimeReady(scope: DaemonScope): boolean {
  if (!scope.instructedRuntime) return false;
  let registry: Registry | undefined;
  try {
    registry = new Registry();
    const roots = [scope.opts.cwd, ...registry.list().map(project => project.root), ...scope.executionRoots.values(), ...Object.values(scope.declarations).flatMap(instance => instance.worktree ? [resolve(scope.opts.cwd, instance.worktree)] : [])];
    return instructedRuntimeAllowed(scope.instructedRuntime.root, roots);
  } catch { return false; }
  finally { registry?.close(); }
}

const readTranscript = (scope: DaemonScope, path: string) => {
  try {
    if (scope.transcriptRead.path !== path) scope.transcriptRead = { path, offset: 0 };
    const st = statSync(path);
    if (st.size < scope.transcriptRead.offset) scope.transcriptRead.offset = 0;
    if (st.size === scope.transcriptRead.offset) return;
    const fd = openSync(path, "r");
    try {
      const start = Math.max(scope.transcriptRead.offset, st.size - 4 * 1024 * 1024);
      const buf = Buffer.alloc(st.size - start);
      readSync(fd, buf, 0, buf.length, start);
      // Lines end at a newline byte: decoding first would misplace the offset after a split multi-byte character.
      const end = buf.lastIndexOf(10);
      if (end === -1) return;
      const lines = buf.subarray(0, end).toString("utf8").split("\n");
      if (start > scope.transcriptRead.offset) lines.shift(); // the window began inside a line
      scope.transcriptRead.offset = start + end + 1;
      for (const line of lines) {
        if (!line.includes("hook_additional_context")) continue;
        try {
          const a = JSON.parse(line)?.attachment;
          if (a?.type !== "hook_additional_context" || typeof a.toolUseID !== "string") continue;
          scope.injected.set(a.toolUseID, Array.isArray(a.content) ? a.content.join("\n") : String(a.content ?? ""));
          if (scope.injected.size > 512) scope.injected.delete(scope.injected.keys().next().value as string);
        } catch { /* a partial or foreign line */ }
      }
    } finally { closeSync(fd); }
  } catch { /* no transcript yet: no readback */ }
};

export function nativeHookLaunchMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  if (c.role !== "console" || typeof msg.peer !== "string" || !scope.definitionOf(msg.peer)?.hooks?.factsHook) return void reply({ ok: false, error: "managed native launch requires the person and a supported hook adapter" });
  if (msg.op === "end") {
    const launch = scope.nativeHookLaunches.get(msg.peer, msg.launchId);
    if (!launch) return void reply({ ok: false });
    const run = scope.runs.get(msg.peer);
    if (run) {
      if (scope.budget.record(msg.peer)) scope.completionStore.dropRun(run.runTurn);
      else scope.completionDone(msg.peer, run, "interrupted");
      scope.runs.close(msg.peer);
    }
    return void reply({ ok: scope.nativeHookLaunches.end(msg.peer, msg.launchId) });
  }
  if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding native launches" });
  if (!scope.membershipAllowed(msg.peer)) return void reply({ ok: false, error: "peer is off roster" });
  if (msg.op !== "begin") return void reply({ ok: false, error: "unknown native launch operation" });
  if (msg.nativeHome !== undefined && (typeof msg.nativeHome !== "string" || !isAbsolute(msg.nativeHome) || msg.nativeHome.length > 4096 || /[\u0000-\u001f\u007f]/.test(msg.nativeHome))) return void reply({ ok: false, error: "native home must be an absolute control-free path" });
  const owner = scope.bus.peers.get(msg.peer);
  if (owner && owner.state !== "offline") return void reply({ ok: false, error: "native peer is already attached; end it in its terminal first" });
  try { return void reply({ ok: true, launchId: scope.nativeHookLaunches.begin(msg.peer, sock, typeof msg.nativeHome === "string" ? msg.nativeHome : undefined).id, instanceId: scope.instanceId }); }
  catch (error) { return void reply({ ok: false, error: (error as Error).message }); }
}

function observeNativeDoing(scope: DaemonScope, peer: PeerId, native: NativeFactsInput): void {
  try {
    if (native.event === "SessionStart") { scope.observeDoing(peer, "reset"); return; }
    if (native.event === "PreToolUse" && native.tool === "update_steps" && Array.isArray(native.input.steps)) {
      const active = native.input.steps.find(step => step && typeof step === "object" && !Array.isArray(step)
        && (step as Record<string, unknown>).status === "in_progress"
        && typeof (step as Record<string, unknown>).title === "string"
        && ((step as Record<string, unknown>).title as string).trim().length > 0) as Record<string, unknown> | undefined;
      scope.observeDoing(peer, "todo", active ? active.title : undefined);
    }
  } catch { /* display observation never breaks a native hook reply */ }
}

export function nativeFactsMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const peer = c.peer, port = peer ? scope.definitionOf(peer)?.hooks?.factsHook : undefined;
  if (!peer || c.role !== "tools" || !port || msg.nativeInstanceId !== scope.instanceId) return void reply({ ok: false });
  const launch = scope.nativeHookLaunches.get(peer, msg.nativeLaunchId);
  const native = typeof msg.event === "string" ? port.decode(msg.event, msg.payload) : undefined;
  if (!launch || !native || !native.workspacePaths.every(root => { try { return realPath(root) === realPath(scope.opts.cwd); } catch { return false; } })) return void reply({ ok: false });
  if (launch.home && native.transcriptPath !== join(launch.home, "session_index.jsonl")) return void reply({ ok: false });
  if (launch.session && launch.session !== native.sessionId) return void reply({ ok: false });
  launch.session = native.sessionId;
  const owner = scope.bus.peers.get(peer);
  if (!isWsPeer(owner) || owner.state === "offline" && !owner.claiming) return void reply({ ok: false });
  if (launch.generation && launch.generation !== owner.sessionGeneration) return void reply({ ok: false });
  launch.generation = owner.sessionGeneration;
  launch.transcript = native.transcriptPath;
  if (native.model) scope.hookModels.set(peer, native.model);
  const callStarted = performance.now();
  const tally = () => tallyHook(scope, peer, callStarted, msg.startedMs);
  const current = () => !scope.stopping && scope.nativeHookLaunches.get(peer, msg.nativeLaunchId) === launch && scope.bus.peers.get(peer) === owner && owner.sessionGeneration === launch.generation && owner.state !== "offline";
  // Preserve the start baseline at observation, even if native output is flushed before recall allows attach.
  // Skip transcript I/O on PostToolUse, PostInvocation, Stop, and active-turn PreToolUse with no pending fact offers (#1280).
  const needsBaseline = (native.event === "PreInvocation" || native.event === "PreToolUse") && (!launch.active || native.event === "PreInvocation" && native.invocation === 0)
    || native.event === "TurnStarted" || native.event === "Stop" || native.event === "StopFailure" || native.event === "Interrupt";
  const needsAck = scope.factsOn() && (native.event === "SessionStart" || native.event === "PreInvocation" || native.event === "PreToolUse" && scope.factsFor(peer).pending(peer).length > 0);
  const since = launch.transcriptPath === native.transcriptPath && launch.transcriptOffset !== undefined ? { sinceOffset: launch.transcriptOffset } : {};
  const readback: ReturnType<typeof port.read> = needsBaseline
    ? port.read(native.sessionId, native.transcriptPath, since)
    : needsAck
      ? port.read(native.sessionId, native.transcriptPath, { completion: false, ...since })
      : { factIds: [] };
  // ponytail: an unacknowledged fact row followed by >4 MiB of output before the next readback hits the 4 MiB lookback cap in readAgyTranscript.
  const acknowledge = (read: ReturnType<typeof port.read>, turnCtx?: { hubTurnId?: string; baseline: number; attribution: TaskAttribution }) => {
    for (const u of read.usage ?? []) {
      if (scope.agyNativeUsageSeen.has(u.id)) continue;
      scope.agyNativeUsageSeen.add(u.id);
      const producedByTurn = !!turnCtx && u.index > turnCtx.baseline;
      const attr: TaskAttribution = producedByTurn ? turnCtx.attribution : { attribution: "unattributed" };
      if (u.totalTokens > 0) {
        if (scope.noQuotaPeer(peer)) scope.hubTokenWindow(peer).add(Date.now(), Math.round(u.totalTokens));
        const supervisionTurn = scope.supervisionTurns.get(peer);
        if (producedByTurn && supervisionTurn && turnCtx.hubTurnId && supervisionTurn.id === turnCtx.hubTurnId) {
          supervisionTurn.tokens = (supervisionTurn.tokens ?? 0) + u.totalTokens;
        }
        scope.event({ type: "tokens", peer, n: u.totalTokens, ...attr });
        const openTurn = scope.turns.get(peer);
        if (producedByTurn && openTurn && turnCtx.hubTurnId && openTurn.id === turnCtx.hubTurnId) {
          openTurn.tokens += u.totalTokens;
        }
      }
      scope.event({ type: "usage", peer, source: "agy_transcript", id: u.id, inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, totalTokens: u.totalTokens, ...attr, ...(u.at ? { measuredAt: u.at } : {}) });
    }
    if (scope.factsOn()) {
      scope.factSession(peer, native.sessionId);
      for (const id of read.factIds) scope.acked(peer, id, "native-hook");
    }
    if (read.size !== undefined && read.scannedFrom !== undefined) {
      const prev = launch.transcriptPath === native.transcriptPath ? (launch.transcriptOffset ?? 0) : 0;
      if (read.scannedFrom <= prev) {
        launch.transcriptPath = native.transcriptPath;
        launch.transcriptOffset = read.size;
      }
    }
  };
  const apply = () => {
    if (!current()) return void reply({ ok: false });
    if (native.event === "TurnStarted") {
      const started = readback.started;
      if (!started) return void reply({ ok: false });
      if (launch.active && launch.turn === started.id) return void reply({ ok: true });
      if (readback.completion && readback.completion.index >= started.index) return void reply({ ok: true });
      launch.active = true; launch.turn = started.id; launch.baseline = started.index - 1;
      scope.pendingNativePerson.delete(peer);
      if (started.origin === "user") scope.pendingNativePerson.add(peer);
      scope.activeAt.set(peer, Date.now()); owner.nativeStarted(native.sessionId);
    }
    owner.bindNativeSession(native.sessionId);
    observeNativeDoing(scope, peer, native);
    const startsTurn = (native.event === "PreInvocation" || native.event === "PreToolUse") && (!launch.active || native.event === "PreInvocation" && native.invocation === 0);
    if (native.event === "PreInvocation" || native.event === "PreToolUse") {
      if (startsTurn) {
        // Credit any leftover rows read at turn start to the preceding turn that produced them, never the new turn.
        acknowledge(readback, scope.agyTurnContext.get(launch));
        launch.active = true; launch.turn = crypto.randomUUID(); launch.baseline = readback.completion?.index ?? -1;
        scope.activeAt.set(peer, Date.now()); owner.nativeStarted(native.sessionId);
        scope.agyTurnContext.set(launch, { hubTurnId: scope.turns.get(peer)?.id, baseline: launch.baseline, attribution: scope.taskAttribution(peer) });
      } else {
        scope.activeAt.set(peer, Date.now()); owner.nativeStarted(native.sessionId);
        const activeCtx = { hubTurnId: scope.turns.get(peer)?.id ?? scope.agyTurnContext.get(launch)?.hubTurnId, baseline: launch.baseline ?? -1, attribution: scope.taskAttribution(peer) };
        scope.agyTurnContext.set(launch, activeCtx);
        acknowledge(readback, activeCtx);
      }
    } else if (native.event !== "Stop") {
      const activeCtx = launch.active ? { hubTurnId: scope.turns.get(peer)?.id ?? scope.agyTurnContext.get(launch)?.hubTurnId, baseline: launch.baseline ?? -1, attribution: scope.taskAttribution(peer) } : scope.agyTurnContext.get(launch);
      if (launch.active && activeCtx) scope.agyTurnContext.set(launch, activeCtx);
      acknowledge(readback, activeCtx);
    }
    const stopCtx = { hubTurnId: scope.turns.get(peer)?.id ?? scope.agyTurnContext.get(launch)?.hubTurnId, baseline: launch.baseline ?? -1, attribution: scope.taskAttribution(peer) };
    if (launch.active) scope.agyTurnContext.set(launch, stopCtx);
    if (native.event === "Stop" && native.terminationReason !== undefined) {
      if (!launch.active || native.fullyIdle !== true) return void reply({ ok: false });
      const terminalReason = ({ USER_CANCELED: "user_canceled", ERROR: "error", MAX_INVOCATIONS: "max_invocations", MAX_FORCED_INVOCATIONS: "max_forced_invocations", MAX_TOKEN_BUDGET_EXCEEDED: "max_token_budget_exceeded", TERMINAL_STEP_TYPE: "terminal_step_type", TERMINAL_CUSTOM_HOOK: "terminal_custom_hook" } as const)[native.terminationReason];
      if (terminalReason) {
        acknowledge(port.read(native.sessionId, native.transcriptPath, { completion: false, ...since }), stopCtx);
        launch.active = false; scope.turnEnded.set(peer, Date.now()); scope.tasks.cohorts.turnEnded(peer);
        tally(); emitHookStats(scope, peer);
        scope.event({ type: "native_turn_end", peer, reason: terminalReason }); owner.nativeStopped(native.sessionId);
        // #1054: pull-only agy opens no run (`settles(peer)` is false); if a future native-hook peer does, settle an open run by its closed reason.
        try {
          const run = scope.runs.get(peer);
          if (run) {
            if (terminalReason === "user_canceled") { scope.completionDone(peer, run, "interrupted"); scope.runs.close(peer); }
            else { scope.runs.note(peer, terminalReason === "error" || terminalReason === "terminal_step_type" || terminalReason === "terminal_custom_hook" ? { failed: true } : { limit: true }); scope.runs.signalled(peer); scope.settleCheck(peer); }
          }
        } catch { scope.log(`completion settle for ${peer} failed`); }
        return void reply({ ok: true });
      }
      if (native.terminationReason !== "NO_TOOL_CALL") return void reply({ ok: false });
      tally();
    }
    if (native.event === "Stop" || native.event === "StopFailure" || native.event === "Interrupt") {
      if (!launch.active || native.event === "Stop" && native.terminationReason !== undefined && native.fullyIdle !== true) return void reply({ ok: false });
      // A hook is only the candidate. The final native turn and prompt rows, correlated by id and reason, are the completion evidence.
      const turn = launch.turn, baseline = launch.baseline ?? -1, expected = native.event === "StopFailure" ? "failed" : native.event === "Interrupt" ? "cancelled" : "completed";
      reply({ ok: true, pending: true });
      void (async () => {
        const deadline = Date.now() + 2000;
        let delay = 5;
        let lastStat: { size: number; mtimeMs: number } | undefined;
        while (current() && launch.active && launch.turn === turn) {
          const pollSince = launch.transcriptPath === native.transcriptPath && launch.transcriptOffset !== undefined ? { sinceOffset: launch.transcriptOffset } : {};
          const polled = port.read(native.sessionId, native.transcriptPath, { ...(lastStat ? { unchanged: lastStat } : {}), ...pollSince });
          if (polled.size !== undefined && polled.mtimeMs !== undefined) lastStat = { size: polled.size, mtimeMs: polled.mtimeMs };
          acknowledge(polled, stopCtx);
          const completion = polled.completion;
          if (completion && completion.index > baseline && completion.id !== launch.completed && (completion.reason ?? "completed") === expected) {
            scope.completeNativeTurn(peer, launch, completion);
            emitHookStats(scope, peer);
            return;
          }
          if (Date.now() >= deadline) { scope.settleCheck(peer); emitHookStats(scope, peer); scope.notify(`${peer}: native completion could not be verified; it stays busy until a verified turn end or detach`); return; }
          await Bun.sleep(delay); delay = Math.min(50, delay * 2);
        }
      })().catch(() => scope.log("managed native completion unavailable"));
      return;
    }
    if (native.event === "TaskStarted") scope.activeAt.set(peer, Date.now());
    if (native.event === "TaskStarted" || native.event === "Notification") { scope.nativeBackgroundBackoff.delete(peer); scope.settleCheck(peer); }
    queueMicrotask(tally);
    const offeredFacts = scope.factsOn() && (native.event === "PreInvocation" || native.event === "SessionStart") ? scope.offerFor(peer, native.toolUseId ?? `${native.sessionId}:invocation`) : undefined;
    // #1280 P2: agy is pull-only, so a model boundary is the one place the hub can tell it mail waits. Counts only, never a body or sender.
    const modelBoundary = native.event === "PreInvocation" || native.event === "SessionStart";
    const waiting = scope.bus.queued(peer), important = scope.bus.queuedImportant(peer);
    const inboxHint = modelBoundary && waiting ? `[agent-hub: ${waiting} message(s) waiting${important ? ` (${important} important)` : ""}; call hub_inbox]` : undefined;
    const offered = offeredFacts || inboxHint ? { ...(offeredFacts ?? {}), text: [offeredFacts?.text, inboxHint].filter(Boolean).join("\n") } : undefined;
    let decision: NativeHookDecision | undefined;
    if (native.event === "PreToolUse" && port.preToolPolicy === true) {
      const writeRoot = scope.executionRoot(peer) ?? scope.opts.cwd;
      const protectedWrite: NativeHookDecision | undefined = native.unverifiedCwd
        ? { decision: "force_ask", reason: "agent-hub policy: working directory could not be verified. Check the absolute directory and retry." }
        : nativeProtectedWriteReason(native.tool, native.input, writeRoot, scope.config.protect_instruction_files, scope.config.data?.readonly ?? []);
      if (protectedWrite) {
        decision = protectedWrite;
      } else {
        try {
          const classes = claudeActionClasses(scope.actionBudgets, native.tool, native.input, writeRoot, scope.floorFacts(peer));
          if (classes.length) decision = { decision: "force_ask", reason: `agent-hub always-ask: ${classes.join(", ")}; approve it, or revise the command` };
        } catch {
          decision = { decision: "force_ask", reason: "agent-hub always-ask: policy check failed; inspect the command and retry" };
        }
      }
    }
    // The decoded native read (agy view_file or read_file, as `Read`) is a peer fact: its target is observed before it runs and the
    // view moves after it. Nothing is offered here: agy's hook encodes an offer only on SessionStart/PreInvocation.
    if (launch.active && current() && (native.event === "PreToolUse" || native.event === "PostToolUse"))
      scope.tasks.skillReads?.hook(scope.turns.get(peer), native.phase, native.toolUseId, native.tool, native.input);
    if (scope.factsOn() && native.event === "PreToolUse" && decision?.decision !== "deny") scope.factsFor(peer).preTool(peer, native.toolUseId, native.tool, native.input);
    if (scope.factsOn() && native.event === "PostToolUse") scope.factsFor(peer).postTool(peer, native.toolUseId, native.tool, native.input);
    return void reply({ ok: true, ...(offered ? { text: offered.text } : {}), ...(decision ? { decision } : {}) });
  };
  if (owner.claiming) {
    void owner.waitForAttach(launch.generation).then(attached => {
      if (attached) apply(); else reply({ ok: false });
    }).catch(() => { scope.log("managed native observation unavailable"); reply({ ok: false }); });
    return;
  }
  return apply();
}

export function instructionExecuteMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  const words = (value: unknown) => Array.isArray(value) && value.every(word => typeof word === "string") && Buffer.byteLength(JSON.stringify(value)) <= MAX_PROMPT_BYTES;
  if (c.role !== "tools" || !c.peer || c.toolsOwner || c.externalOwner || Object.keys(msg).some(key => !["t", "rid", "session", "argv", "handoff"].includes(key)) || typeof msg.session !== "string"
    || msg.argv !== undefined && !words(msg.argv) || msg.handoff !== undefined && (msg.argv !== undefined || !words(msg.handoff))) return void reply({ ok: false, error: "instruction unavailable" });
  const peer = c.peer, session = msg.session, socket = sock;
  const originatingTurn = scope.turns.get(peer);
  const originStamp = originatingTurn ? { id: originatingTurn.id, startedAt: originatingTurn.start } : undefined;
  let initialMode: ReturnType<typeof effectiveInstructionMode>;
  try { initialMode = effectiveInstructionMode(scope); }
  catch { return void reply({ ok: false, error: "instructed.mode is unavailable; inspect hub status and run the command in a terminal" }); }
  const initialSession = scope.claudeSession(peer), owner = scope.claudeLaunchProof.owner(peer), generation = owner?.sessionGeneration;
  const launch = readClaudeLaunchProof(scope.opts.stateDir, peer, scope.instanceId);
  class InstructionRefusal extends Error {}
  const sessionRefusal = `this Claude session changed or was not started by ahub claude. The person starts a managed session in this project:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub claude\n\`\`\`\n\nSuccess: a new managed Claude session starts; type the instruction again there.`;
  const requestedMode = msg.argv === undefined ? "exact" : "intent";
  const modeRefusal = `instructed.mode is off. The person turns it on in a terminal:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub settings set instructed.mode ${requestedMode}\n\`\`\`\n\nSuccess: the command reports witness ${requestedMode}; type the instruction again.`;
  const receiptRefusal = "no usable instruction receipt; type the /agent-hub:ahub command again. A receipt is used once and expires after 10 minutes.";
  const runtimeRefusal = "the installed hub runtime is unavailable or inside a project or peer write root; install the hub package and start a new managed session with ahub claude";
  const current = () => {
    const observed = scope.claudeSession(peer), latest = readClaudeLaunchProof(scope.opts.stateDir, peer, scope.instanceId);
    const checks = { socket: socket.readyState === WebSocket.OPEN && socket.data === c && !c.closed && c.role === "tools" && c.peer === peer, lifecycle: !scope.stopping && !scope.recoveryActive() && !scope.bus.isRecoveryHeld, policy: scope.membershipAllowed(peer) && !scope.readOnlyPeer(peer) && !scope.turns.get(peer)?.private && !scope.contextPii(peer) && !scope.board.peerTaskSignals(peer).some(task => !isClosedTaskState(task.state) && (task.signals.includes("pii") || task.signals.includes("pii_path"))), owner: !!owner && owner.attached && owner.state !== "offline" && !owner.claiming && scope.bus.peers.get(peer) === owner && !!generation && owner.sessionGeneration === generation, session: observed.sessionId === session && observed.sessionId === initialSession.sessionId && observed.transcriptPath === initialSession.transcriptPath && observed.launchId === initialSession.launchId, launch: !!launch?.privateRecord && !!launch.launcherPid && !!launch.launcherSignature && launch.launchId === observed.launchId && !!latest?.privateRecord && latest.launchId === launch.launchId && latest.launcherPid === launch.launcherPid && latest.launcherSignature === launch.launcherSignature && processLiveness(launch.launcherPid, launch.launcherSignature) === "live", mode: initialMode !== "off" && effectiveInstructionMode(scope) === initialMode };
    if (!checks.mode) throw new InstructionRefusal(effectiveInstructionMode(scope) === "off" ? modeRefusal : "instructed.mode changed; type the instruction again in the current mode");
    if (!checks.lifecycle) throw new InstructionRefusal("the hub is stopping or recovering; retry after ahub status shows it running");
    if (!checks.policy) throw new InstructionRefusal("a private turn or private task is active for this peer, or its access is restricted; run the command in a terminal");
    if (!checks.socket || !checks.owner || !checks.session || !checks.launch) throw new InstructionRefusal(sessionRefusal);
  };
  void (async () => {
    try {
      if (!launch?.privateRecord || !launch.launcherPid || !launch.launcherSignature || processLiveness(launch.launcherPid, launch.launcherSignature) !== "live") return { ok: false, error: `this Claude session was not started by ahub claude. The person starts a managed session in this project:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub claude\n\`\`\`\n\nSuccess: a new Claude session starts under the hub; type the instruction again there.` };
      if (!initialSession.sessionId || !initialSession.transcriptPath) return { ok: false, error: "no session evidence for this Claude session yet; send one ordinary prompt in this session, then type the /agent-hub:ahub command again" };
      current();
      if (!instructedRuntimeReady(scope)) return { ok: false, error: `the loaded hub runtime is inside a project or peer write root, or its location is unknown. The person installs the hub package before restarting the session:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && bun add -g @staix/agent-hub\n\`\`\`\n\nSuccess: the package is installed globally. The person then starts the managed session:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub claude\n\`\`\`\n\nSuccess: the installed hub starts Claude; type the instruction again.` };
      if (initialMode === "exact" && msg.argv !== undefined) return { ok: false, error: "exact mode takes no agent-selected command; type the exact /agent-hub:ahub run command again" };
      const taskOrigin = taskInstructionOrigin(scope);
      const receipt = await (initialMode === "intent" ? scope.instructionReceipts.forPeer(peer).confirmIntent(session, Date.now()) : scope.instructionReceipts.forPeer(peer).confirmReceipt(session, Date.now()));
      current();
      if (!receipt) return { ok: false, error: receiptRefusal };
      const typedExact = /^run(?:\s|$)/u.test(receipt.args);
      if (typedExact && msg.argv !== undefined) return { ok: false, error: "the person typed an exact command; run it without an agent-selected command" };
      const argv: string[] | undefined = typedExact || initialMode === "exact" ? parseExactInstruction(receipt.args) : msg.argv;
      const handoff = typedExact && argv ? exactHandoff(argv, msg.handoff) : undefined;
      if (msg.handoff !== undefined && !handoff) return { ok: false, error: "handoff does not match an exact instruction, type /agent-hub:ahub run task handoff again with the intended target and operands" };
      const form = argv && (handoff ? { argv, screen: true, taskId: handoff.taskId } as ExactForm : typedExact || initialMode === "exact" ? exactForm(argv) : intentForm(argv));
      if (!argv) {
        const raw = receipt.args.startsWith("run ") ? receipt.args.slice("run ".length).trim() : "";
        if (!raw || /[\p{Cc}\p{Cf}]/u.test(raw) || raw.includes("~~~")) return { ok: false, error: "instruction syntax is not supported for exact mode; the original command cannot be rendered safely" };
        return { ok: false, error: `this syntax is not proven for instructed exact mode. The person runs the original command in a terminal:\n\n~~~sh\ncd ${shellQuote(scope.opts.cwd)} && ahub ${raw}\n~~~\n\nSuccess: the command reports its result in that terminal.` };
      }
      if (!form && argv[0] === "specs" && argv[1] === "stamp") return { ok: false, error: "unsupported stamp instruction. Review the documents and use ordinary ahub specs stamp in your own terminal" };
      if (!form || (typedExact || initialMode === "exact") && !["console", "conductor"].includes(classifyPeerCommand(argv[0]!, argv.slice(1), scope.adapterCatalog))) return { ok: false, error: `${typedExact || initialMode === "exact" ? "this form is not proven for instructed exact mode" : intentRefusal(argv)}. The person runs the same command in a terminal:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub ${argv.map(shellQuote).join(" ")}\n\`\`\`\n\nSuccess: the command reports its result in that terminal.` };
      if ("verdictIds" in form && Array.isArray(form.verdictIds) && !literalInstructionIds(receipt.args, form.verdictIds)) return { ok: false, error: "the verdict's item id or slot is not written in the person's instruction; type it in a new instruction" };
      if (initialMode === "intent" && !typedExact && !scope.tasks.publicMetadataText(JSON.stringify(argv))) return { ok: false, error: "the selected command may contain private information; run the command in a terminal" };
      const conductor = handoff ? handoffAuthority(scope, sock, handoff, argv) : undefined;
      conductor?.current();
      const targets = handoff ? bindHandoff(scope, handoff) : undefined;
      const screened = "screen" in form && form.screen === true;
      // #2258: echoing the typed words cannot recover a form whose typed syntax is not the CLI's (`release new` joins a multiword
      // goal into one operand), and those words are the ones the screen just refused. Show the CLI's shape instead.
      const screenRefusal = `instruction privacy screening did not clear the command. The person runs it in a terminal:\n\n\`\`\`sh\ncd ${shellQuote(scope.opts.cwd)} && ahub ${(form as ExactForm).terminal ?? argv.map(shellQuote).join(" ")}\n\`\`\`\n\nSuccess: the command reports its result in that terminal.`;
      const titleOwner = (form as ExactForm).titleTarget && form.targetPeer ? scope.bus.peers.get(form.targetPeer) : undefined;
      const previousTitle = titleOwner?.sessionTitle;
      const titleSession = titleOwner?.titleSession;
      if ((form as ExactForm).titleTarget && (!isLocalPeer(titleOwner) || !previousTitle || scope.titlePrivate(form.targetPeer!, previousTitle))) throw new InstructionRefusal("this title cannot be safely restored or fenced; run the command in a terminal");
      const study = (form as ExactForm).study;
      const campaign = study ? scope.board.researchCampaign(study.id, study.revision) : undefined;
      if (study && (!campaign || campaign.project !== scope.chain.at(-1) || campaign.private)) throw new InstructionRefusal("the study is unavailable or private; run the command in a terminal");
      const taskId = form.taskId ?? campaign?.parentTaskId;
      const studySources = campaign ? [...new Set([...campaign.contract.sourceIds, ...campaign.contract.units.flatMap(unit => unit.sourceIds)])] : [];
      const studyBindings = () => campaign ? JSON.stringify(campaign.contract.units.map(unit => scope.board.researchLatestUnitBinding(campaign.id, unit.id))) : "";
      const initialStudyBindings = studyBindings();
      const studyTasks = campaign ? [...new Set([campaign.parentTaskId, ...campaign.contract.units.flatMap(unit => { const previous = scope.board.researchLatestUnitBinding(campaign.id, unit.id); return [...(unit.adoptTaskId === undefined ? [] : [unit.adoptTaskId]), ...(previous ? [previous.taskId] : [])]; }), ...scope.board.researchCampaignBindings(campaign.id, campaign.revision).map(unit => unit.taskId)])] : [];
      const studyHash = campaign?.hash;
      const screenedInputs = screened ? [receipt.args, JSON.stringify(argv), ...(campaign ? [JSON.stringify(campaign.contract)] : previousTitle ? [previousTitle] : [])] : [];
      let studyEffectStarted = false;
      const guarded = () => {
        current();
        conductor?.current();
        targets?.();
        if (!instructedRuntimeReady(scope)) throw new InstructionRefusal(runtimeRefusal);
        if (screenedInputs.some(input => Buffer.byteLength(input) > SCREEN_MAX_BYTES || !scope.tasks.publicMetadataText(input))) throw new InstructionRefusal(screenRefusal);
        if (taskId !== undefined) { const task = scope.board.get(taskId); if (!task || task.signals.includes("pii") || task.signals.includes("pii_path") || scope.tasks.isPii(task)) throw new InstructionRefusal("the command targets unavailable or private work; run the command in a terminal"); }
        if (study && (!campaign || (() => { const latest = scope.board.researchCampaign(study.id, study.revision); return !latest || latest.private || latest.hash !== studyHash; })() || !studyEffectStarted && studyBindings() !== initialStudyBindings || studyTasks.some(id => { const task = scope.board.get(id); return !task || task.signals.includes("pii") || task.signals.includes("pii_path") || scope.tasks.isPii(task) || !scope.tasks.publicMetadataText(JSON.stringify(task.refs)); }) || studySources.some(id => { const source = scope.sourceRegistry.get(id); return !source || source.private; }))) throw new InstructionRefusal("the study changed or refers to private work; run the command in a terminal");
        if ((form as ExactForm).titleTarget && (!form.targetPeer || !isLocalPeer(titleOwner) || scope.bus.peers.get(form.targetPeer) !== titleOwner || titleOwner.titleSession !== titleSession || titleOwner.sessionTitle !== previousTitle || scope.titlePrivate(form.targetPeer, previousTitle))) throw new InstructionRefusal("the session or previous title changed; run the command in a terminal");
        if ("review" in form && form.review && (taskId === undefined || scope.board.get(taskId)?.reviewer !== USER)) throw new InstructionRefusal("only a task assigned to the person as reviewer can receive this verdict; run the command in a terminal");
        if (form.targetPeer && scope.board.list().some(task => (task.signals.includes("pii") || task.signals.includes("pii_path") || scope.tasks.isPii(task)) && (task.owner === form.targetPeer || task.reviewer === form.targetPeer || task.reserved === form.targetPeer))) throw new InstructionRefusal("the command targets private work; run the command in a terminal");
      };
      const decision = typedExact && executeInstructedTask(scope, sock, peer, argv, taskOrigin, receipt.id, guarded, receiptRefusal);
      if (decision) return decision;
      guarded();
      if (screened) {
        const screen = scope.opts.piiScreen ?? ((text: string) => screenPii(text, { ...(scope.config.mlx.enabled === false ? {} : { device: () => ensureMlx(scope.config.mlx) }), onCampus: scope.onCampus, omni: scope.omni, fixedModel: () => scope.activeRouting().local.fixed_model }));
        for (const input of screenedInputs) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const verdict = await Promise.race([screen(input).catch(() => undefined), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), SCREEN_TIMEOUT_MS); })]).finally(() => clearTimeout(timer));
          guarded();
          if (verdict?.label !== "clear") throw new InstructionRefusal(screenRefusal);
          const fresh = await scope.instructionReceipts.forPeer(peer).confirmIntent(session, Date.now());
          guarded();
          if (!fresh || fresh.id !== receipt.id || fresh.args !== receipt.args) throw new InstructionRefusal(receiptRefusal);
        }
      }
      if (!(initialMode === "intent" && !typedExact ? scope.instructionReceipts.consumeIntent(receipt.id, Date.now()) : scope.instructionReceipts.consumeExact(receipt.id, Date.now()))) return { ok: false, error: receiptRefusal };
      const currentTurn = scope.turns.get(peer);
      const turn = eventTurnId(originStamp, currentTurn ? { id: currentTurn.id, startedAt: currentTurn.start } : undefined, Date.now());
      if (handoff) {
        try {
          const admitted = conductor!.admit(receipt.id);
          const output = await instructedHandoff(scope, peer, handoff, () => {
            guarded();
            admitted();
            if (!scope.instructionReceipts.exactCurrent(receipt.id, Date.now())) throw new InstructionRefusal(receiptRefusal);
          });
          return { ok: true, exitCode: 0, output };
        } finally { scope.instructionReceipts.finishExact(receipt.id); }
      }
      // #2257: a release write is the configured conductor's. The role is checked before admission is recorded, so the person's
      // instruction is audited as a denied authority instead of an admitted run; a stale revision stays an ordinary step error.
      const releaseWrite = argv[0] === "release" && ["new", "plan", "activate", "freeze", "ship", "drop"].includes(argv[1] ?? "");
      if (releaseWrite && conductorPeer(scope.config.roles) !== peer) {
        scope.event({ type: "agent_cli", peer, command: cliCommandLabel(argv[0]!, argv.slice(1), scope.adapterCatalog), refused: true, instructed: true, instructionReceipt: receipt.id, ...(turn ? { turn } : {}) });
        scope.instructionReceipts.finishExact(receipt.id);
        return { ok: false, error: "a release change needs the person's instruction to the configured conductor in its own session; run the command in a terminal" };
      }
      if (!scope.event({ type: "agent_cli", peer, command: cliCommandLabel(argv[0]!, argv.slice(1), scope.adapterCatalog), refused: false, instructed: true, instructionReceipt: receipt.id, ...(turn ? { turn } : {}) })) { scope.instructionReceipts.finishExact(receipt.id); return { ok: false, error: "instruction audit is unavailable; check hub status and run the command in a terminal" }; }
      let revoked = false;
      const binding: InstructedExecution = { peer, receipt: receipt.id, active: true,
        stamp: typedExact && argv[0] === "specs" && argv[1] === "stamp" ? { digest: argv[3]!, targets: argv.slice(4) } : null,
        ...(taskId === undefined ? {} : { taskId }), ...(study ? { beginStudy: () => { guarded(); studyEffectStarted = true; } } : {}), current: () => {
        if (revoked) throw new Error("instruction authority revoked");
        try { guarded(); if (!scope.instructionReceipts.exactCurrent(receipt.id, Date.now())) throw new InstructionRefusal(receiptRefusal); }
        catch (error) { revoked = true; throw error; }
      } };
      try { return await launchInstructed(scope, (form as ExactForm).launch ?? argv, binding); }
      catch (error) {
        if (error instanceof InstructionRefusal) throw error;
        throw new InstructionRefusal("the hub could not complete instructed execution; inspect the target before running the command in a terminal because an effect may have occurred");
      }
      finally { binding.active = false; scope.instructionReceipts.finishExact(receipt.id); }
    } catch (error) { return { ok: false, error: error instanceof InstructionRefusal || error instanceof HandoffRefusal || error instanceof TaskInstructionRefusal ? error.message : "instruction execution failed unexpectedly; inspect hub status and run the command in a terminal" }; }
  })().then(reply, () => reply({ ok: false, error: "instruction unavailable" }));
  return;
}

export function instructionHookMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  const peer = c.peer;
  const adapter = peer ? scope.definitionOf(peer) : undefined;
  const fields = msg.op === "stop" ? ["t", "rid", "op", "session"] : ["t", "rid", "op", "session", "promptId", "transcript", "home", "cwd", "hash"];
  if (Object.keys(msg).some(key => !fields.includes(key))) return void reply({ ok: false });
  if (c.role !== "tools" || !peer || !isFixedBuiltinDefinition(adapter) || adapter?.transport !== "claude-channel" || scope.stopping || scope.recoveryActive()) return void reply({ ok: false });
  if (msg.op === "stop") {
    if (typeof msg.session !== "string" || scope.claudeSession(peer).sessionId !== msg.session || scope.bus.stateOf(peer) === "offline") return void reply({ ok: false });
    scope.instructionReceipts.stop(msg.session, peer);
    return void reply({ ok: true });
  }
  if (msg.op !== "pending" || typeof msg.session !== "string" || typeof msg.promptId !== "string" || typeof msg.transcript !== "string"
    || typeof msg.home !== "string" || typeof msg.cwd !== "string" || typeof msg.hash !== "string") return void reply({ ok: false });
  const current = scope.claudeSession(peer);
  const attached = current.sessionId === msg.session && current.transcriptPath === msg.transcript && scope.bus.stateOf(peer) !== "offline";
  try {
    const ok = scope.instructionReceipts.pending({ session: msg.session, promptId: msg.promptId, transcript: msg.transcript, home: msg.home, cwd: msg.cwd, project: scope.opts.cwd,
      hash: msg.hash, ...(attached ? { peer } : {}) }, Date.now());
    return void reply({ ok });
  } catch { return void reply({ ok: false }); }
}

export function factsMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  // Turn-free facts (issue #108) for Claude's hooks: `pre` before a tool runs (the fact rides back as additional
  // context), `post` after it (its effect, and the readback of what went in before), `stop` when its turn ends.
  // The hook never shows an error: on any failure the answer is just empty.
  if (!c.peer || c.role === "console") return void reply({ t: "facts", ok: false, error: "facts are for a peer" });
  if (scope.definitionOf(c.peer)?.hooks?.factsHook) return void reply({ t: "facts", ok: false, error: "managed native hooks require native_facts" });
  const phase: "session" | "start" | "pre" | "post" | "stop" = ["session", "start", "post", "stop"].includes(msg.phase) ? msg.phase : "pre";
  const tool = typeof msg.tool === "string" ? msg.tool.slice(0, 64) : "";
  const input = msg.input && typeof msg.input === "object" && !Array.isArray(msg.input) ? msg.input : {};
  const toolUseId = typeof msg.toolUseId === "string" && msg.toolUseId ? msg.toolUseId.slice(0, 128) : undefined;
  const sessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId.slice(0, 128) : undefined;
  const callStarted = performance.now();
  const tally = (peer: PeerId) => tallyHook(scope, peer, callStarted, msg.startedMs);
  try {
    const peer = c.peer;
    if (scope.definitionOf(peer)?.start.daemonPort === "claude-implementer") {
      const launch = scope.currentImplementerTools(c), root = scope.ownerWriteRoot(peer);
      if (!launch || !root || root === scope.opts.cwd || sessionId !== launch.sessionId || msg.nativeLaunchId !== launch.launchId || msg.nativeInstanceId !== scope.instanceId) return void reply({ t: "facts", ok: false });
      if (typeof msg.transcriptPath === "string" && isAbsolute(msg.transcriptPath) && basename(msg.transcriptPath) === `${launch.sessionId}.jsonl`) {
        try {
          const projects = realPath(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects")), transcript = realPath(msg.transcriptPath);
          if (transcript.startsWith(`${projects}/`) && statSync(transcript).isFile() && launch.task !== undefined) scope.implementerTranscripts.set(`${peer}:${launch.task}:${launch.sessionId}`, transcript);
        } catch { /* Exact path is not yet present or is unreadable: unknown preserves session identity. */ }
      }
      const mode = scope.permissionMode(peer);
      if (mode !== "ask" && mode !== "ask-when-needed") return void reply({ t: "facts", ok: false });
      const blocked = scopedWriteBlocked(phase, mode, msg.tool, () => projectFileTool(msg.tool, msg.input, root, scope.config.protect_instruction_files, scope.config.data?.readonly));
      const actionClasses = phase === "pre" && typeof msg.tool === "string" ? claudeActionClasses(scope.actionBudgets, msg.tool, msg.input, root, scope.floorFacts(peer)) : [];
      return void reply({ t: "facts", ok: true, ...(phase === "pre" ? { permission: mode === "ask-when-needed" && blocked ? "ask" : mode, projectRoot: root, protectInstructionFiles: scope.config.protect_instruction_files, ...(actionClasses.length ? { actionClasses } : {}) } : {}) });
    }
    let nativeClaude = false, nativeTranscript: string | undefined;
    if (scope.definitionOf(peer)?.transport === "claude-channel" && sessionId && msg.nativeInstanceId === scope.instanceId) {
      const expectedLaunch = scope.claudeLaunchProof.expectedLaunch(peer);
      const current = scope.claudeSession(peer);
      if ((phase === "stop" || phase === "post") && current.sessionId && current.sessionId !== sessionId) return void reply({ t: "facts", ok: false });
      if (!expectedLaunch || msg.nativeLaunchId === expectedLaunch) {
        const transcript = nativeTranscript = claudeTranscript(scope, sessionId, msg.transcriptPath, peer);
        const launchId = typeof msg.nativeLaunchId === "string" ? msg.nativeLaunchId : undefined;
        const file = join(scope.opts.stateDir, claudeStateFile("claude-session", peer));
        writeFileSync(`${file}.hook.tmp`, JSON.stringify({ at: Date.now(), instanceId: scope.instanceId, sessionId, ...(launchId ? { launchId } : {}), ...(transcript ? { transcriptPath: transcript } : {}) }), { mode: 0o600 });
        chmodSync(`${file}.hook.tmp`, 0o600); renameSync(`${file}.hook.tmp`, file);
        nativeClaude = true;
      }
      if (!nativeClaude) return void reply({ t: "facts", ok: false });
    }
    if (scope.definitionOf(peer)?.transport === "claude-channel" && msg.nativeInstanceId !== undefined && msg.nativeInstanceId !== scope.instanceId) return void reply({ t: "facts", ok: false });
    if (nativeClaude && (phase === "pre" || phase === "stop")) {
      try { observeClaudeDoing(scope, peer, sessionId!, nativeTranscript, phase === "pre" ? tool : "", input); } catch { /* #878: a display value never costs the hook its answer */ }
    }
    const nativePeer = nativeClaude ? scope.claudeLaunchProof.owner(peer) : undefined;
    const permissionLaunch = scope.definitionOf(peer)?.transport === "claude-channel" ? scope.claudeLaunchProof.permissionLaunch(peer) : undefined;
    const writeRoot = scope.declarations[peer]?.worktree ? scope.ownerWriteRoot(peer) : scope.executionRoot(peer);
    if (scope.declarations[peer]?.worktree && writeRoot === undefined) return void reply({ t: "facts", ok: false });
    const permission = nativeClaude && permissionLaunch && !permissionLaunch.unattended && msg.nativeLaunchId === permissionLaunch.launchId && writeRoot !== undefined ? scope.permissionMode(peer) : undefined;
    if (permission !== undefined && nativePeer) scope.claudeLaunchProof.bindGeneration(peer, nativePeer.sessionGeneration);
    const protectedWrite = scopedWriteBlocked(phase, permission, msg.tool, () => projectFileTool(msg.tool, msg.input, writeRoot ?? scope.opts.cwd, scope.config.protect_instruction_files, scope.config.data?.readonly));
    // Always-ask (#636): a classed call is asked about in every permission mode. The hub names only the classes, under the same verified root as the file policy above; the hook turns them into `ask`.
    const actionClasses = phase === "pre" && permission !== undefined && typeof msg.tool === "string" ? claudeActionClasses(scope.actionBudgets, msg.tool, msg.input, writeRoot ?? scope.opts.cwd, scope.floorFacts(peer)) : [];
    const plannerOnly = !!scope.declarations[peer] && scope.definitionOf(peer)?.transport === "claude-channel" && isPlannerOnly(scope.config.roles[peer] ?? []);
    // Older hooks do not know mutationGrants; the existing permission field must also withhold their mutation grant.
    const plannerMutation = plannerOnly && !["Read", "LS", "Glob", "Grep"].includes(tool);
    const permissionReply = phase === "pre" && permission !== undefined ? { permission: plannerMutation || permission === "ask-when-needed" && protectedWrite ? "ask" : permission, projectRoot: writeRoot ?? scope.opts.cwd, protectInstructionFiles: scope.config.protect_instruction_files, ...(plannerOnly ? { mutationGrants: false } : {}), ...(actionClasses.length ? { actionClasses } : {}) } : {};
    // Permission-only hooks carry no native-turn evidence and must never drive busy state.
    const purpose = permissionLaunch?.hookPurpose ?? msg.hookPurpose;
    const observesNative = purpose === "facts" || purpose === "idle" || purpose === "facts-and-idle" || (purpose === undefined && (scope.config.coordination === "turn-free" || scope.config.task_sweep.enabled || scope.config.roles[peer]?.includes("conductor")));
    if (nativeClaude && !observesNative) return void reply({ t: "facts", ok: true, ...permissionReply });
    if (phase === "session") { scope.recordSessions(); return void reply({ t: "facts", ok: true }); }
    if ((phase === "start" || phase === "pre") && nativePeer) {
      const previous = scope.nativeTurnStart.get(peer);
      const current = scope.claudeSession(peer);
      if (phase === "start" || nativePeer.state !== "busy" || previous?.generation !== nativePeer.sessionGeneration || previous?.session !== sessionId || previous?.launch !== (current.launchId ?? "")) {
        const session = scope.claudeSession(peer);
        const baseline = session.sessionId && session.transcriptPath ? readClaudeTranscriptCompletion(session.sessionId, session.transcriptPath)?.id : undefined;
        scope.nativeTurnStart.set(peer, { at: Date.now(), ...(baseline ? { baseline } : {}), generation: nativePeer.sessionGeneration, session: sessionId!, launch: session.launchId ?? "" });
      }
      nativePeer.nativeStarted(sessionId!);
    }
    if (phase === "start") { scope.activeAt.set(peer, Date.now()); return void reply({ t: "facts", ok: true }); }
    // Quiescence evidence is kept in every regime: a PII window must not make an active peer look stopped. Only
    // a tool call starting is new activity: a PostToolUse of an earlier call can arrive after the Stop.
    if (phase === "stop") {
      const finishStop = (id?: string) => {
        if (id) {
          scope.collectClaudeUsage(); scope.finishSupervisionTurn(peer); scope.nativeCompletedAt.set(peer, Date.now());
          scope.event({ type: "native_turn_end", peer, id });
          try { if (scope.runs.get(peer)) { scope.runs.signalled(peer); scope.settleCheck(peer); } } catch { scope.log(`completion settle for ${peer} failed`); } // #1054: the verified native Stop
        }
        scope.turnEnded.set(peer, Date.now()); scope.tasks.cohorts.turnEnded(peer); tally(peer); emitHookStats(scope, peer);
        if (id && nativePeer) nativePeer.nativeStopped(sessionId!);
        if (scope.factsOn()) { scope.factSession(peer, sessionId); readbacks(scope, peer, claudeTranscript(scope, sessionId, msg.transcriptPath, peer)); }
      };
      if (!nativeClaude) { finishStop(); reply({ t: "facts", ok: true }); return; } // legacy bookkeeping cannot certify native completion
      const session = scope.claudeSession(peer);
      let transcript = session.transcriptPath ?? claudeTranscript(scope, sessionId, msg.transcriptPath, peer);
      const readCompletion = () => { transcript ??= claudeTranscript(scope, sessionId, msg.transcriptPath, peer); return session.sessionId && transcript ? readClaudeTranscriptCompletion(session.sessionId, transcript) : undefined; };
      const completionId = (id: string) => createHash("sha256").update(`${sessionId}:${session.launchId ?? "legacy"}:${id}`).digest("hex");
      const started = scope.nativeTurnStart.get(peer);
      const activeStart = !!started && started.session === sessionId && started.launch === (session.launchId ?? "") && !!nativePeer && started.generation === nativePeer.sessionGeneration;
      // A seen previous completion is a duplicate only outside an active start. During B it is B's baseline.
      if (!activeStart) {
        const latest = readCompletion();
        if (latest?.at && scope.nativeStopsSeen.has(completionId(latest.id))) return void reply({ t: "facts", ok: true });
      }
      if (!started || !activeStart || !nativePeer) { scope.log("native Stop refused for claude: current native turn start unavailable"); return void reply({ t: "facts", ok: false }); }
      const scopeCurrent = () => {
        const now = scope.claudeSession(peer);
        return !scope.stopping && scope.bus.peers.get(peer) === nativePeer && nativePeer.sessionGeneration === started.generation && now.sessionId === started.session && (now.launchId ?? "") === started.launch;
      };
      const current = () => scopeCurrent() && scope.nativeTurnStart.get(peer) === started;
      let pending = scope.nativeStopWaits.get(peer);
      // Claude flushes final transcript rows after its command hook returns. ACK is observation, not completion.
      reply({ t: "facts", ok: true, pending: true });
      if (pending?.start === started) return;
      pending = { start: started, wait: (async () => { await Bun.sleep(0); return waitForClaudeCompletion(readCompletion, current, started); })() };
      scope.nativeStopWaits.set(peer, pending);
      const ownWait = pending;
      void ownWait.wait.then(result => {
        if (scope.nativeStopWaits.get(peer) === ownWait) scope.nativeStopWaits.delete(peer);
        if (!result.record) {
          const reason = ({ unavailable: "completed transcript message unavailable", baseline: "completion still matches start baseline", "before-start": "completion timestamp precedes native start", superseded: "native start superseded during completion wait", verified: "completed transcript message unavailable" } as const)[result.reason];
          scope.log(`native Stop refused for claude: ${reason}`);
          // #517: a peer left busy receives no pushed messages; say so where the person looks, once per turn.
          if (result.reason === "unavailable" && !scope.stopUnconfirmedNoticed.has(started)) {
            scope.stopUnconfirmedNoticed.add(started);
            scope.notify(`${peer}: its turn end could not be confirmed from its transcript, so it stays busy and messages to it wait in its queue (hub_inbox reads them)`);
          }
          return;
        }
        const id = completionId(result.record.id);
        if (scopeCurrent() && scope.nativeStopsSeen.has(id)) return;
        if (!current()) { scope.log("native Stop refused for claude: native start superseded during completion wait"); return; }
        scope.nativeStopsSeen.add(id); scope.nativeTurnStart.delete(peer); // consume before idle admits another native turn
        if (transcript && !session.transcriptPath) {
          const file = join(scope.opts.stateDir, claudeStateFile("claude-session", peer));
          writeFileSync(`${file}.hook.tmp`, JSON.stringify({ at: Date.now(), instanceId: scope.instanceId, sessionId, launchId: session.launchId, transcriptPath: transcript }), { mode: 0o600 });
          chmodSync(`${file}.hook.tmp`, 0o600); renameSync(`${file}.hook.tmp`, file);
        }
        finishStop(id);
      }).catch(() => { if (scope.nativeStopWaits.get(peer) === ownWait) scope.nativeStopWaits.delete(peer); scope.log("native Stop refused for claude: completion wait unavailable"); });
      return;
    } else {
      if (phase === "pre") scope.activeAt.set(peer, Date.now());
      queueMicrotask(() => tally(peer)); // after this call's own work below
    }
    if (nativeClaude && nativePeer && nativePeer.sessionGeneration === scope.nativeTurnStart.get(peer)?.generation)
      scope.tasks.skillReads?.hook(scope.turns.get(peer), phase, msg.toolUseId, tool, input);
    if (!scope.factsOn()) {
      if (nativeClaude && scope.editObservationOn(peer) && !reviewCaptureExcluded(tool, JSON.stringify(input ?? {}))) {
        scope.factSession(peer, sessionId);
        if (phase === "pre") scope.factsFor(peer).preTool(peer, toolUseId, tool, input);
        if (phase === "post") scope.factsFor(peer).postTool(peer, toolUseId, tool, input);
      }
      return void reply({ t: "facts", ok: true, ...permissionReply });
    }
    if (scope.definitionOf(peer)?.transport === "claude-channel" && phase === "pre" && !reviewCaptureExcluded(tool, JSON.stringify(input ?? {}))) scope.observeProgress(peer, normalizeClaudeObservation(tool, input));
    scope.factSession(peer, sessionId);
    const transcript = claudeTranscript(scope, sessionId, msg.transcriptPath, peer);
    if (phase === "post") {
      scope.factsFor(peer).postTool(peer, toolUseId, tool, input);
      readbacks(scope, peer, transcript);
      return void reply({ t: "facts", ok: true });
    }
    readbacks(scope, peer, transcript);
    scope.checkCapability(peer);
    const started = performance.now();
    scope.factsFor(peer).preTool(peer, toolUseId, tool, input);
    // Without a transcript nothing offered could ever be read back: a verified path is lost, and nothing is offered
    // (the same diff would otherwise go in at every tool call).
    if (!transcript) {
      if (scope.capable.delete(peer)) scope.loseCapability(peer, "its transcript cannot be found");
      return void reply({ t: "facts", ok: true, ...permissionReply });
    }
    const offered = scope.offerFor(peer, toolUseId);
    if (offered) scope.event({ type: "fact", peer, id: offered.id, files: offered.files, plans: offered.plans, unknown: offered.unknown, named: offered.named, bytes: offered.bytes, via: "hook", ms: Math.round(performance.now() - started), ...(typeof msg.startedMs === "number" && Number.isFinite(msg.startedMs) ? { hookMs: Math.round(msg.startedMs) } : {}), ...(offered.probe ? { probe: true } : {}), ...(offered.coverage ? { coverage: true } : {}) });
    return void reply({ t: "facts", ok: true, ...permissionReply, ...(offered ? { text: offered.text, id: offered.id } : {}) });
  } catch (error) {
    scope.log(`facts for ${c.peer}: ${(error as Error).message}`);
    return void reply({ t: "facts", ok: true });
  }
}
