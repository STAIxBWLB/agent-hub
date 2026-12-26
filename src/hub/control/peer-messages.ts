// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { JcodeOptionMismatch, JcodeTuiRefusal, isJcodePeer } from "../../adapters/jcode.ts";
import { jcodeMcpReady } from "../../cli/jcode-mcp.ts";
import { terminalLaunchCandidate } from "../../cli/terminal-recovery.ts";
import { conductorTerminalRestore } from "./recovery-messages.ts";
import { recoveryDenial, RecoveryAuthorityError } from "../recovery-refusal.ts";
import { USER } from "../envelope.ts";
import { valueAt } from "../settings.ts";
import type { Sock } from "../daemon.ts";
import type { PeerId } from "../envelope.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const includeRetainedLaunchConfig = (scope: DaemonScope, peer: string, result: Record<string, unknown>): Record<string, unknown> => {
  const values = retainedLaunchConfig(scope, peer);
  return values ? { ...result, retainedLaunchConfig: values } : result;
};

function retainedLaunchConfig(scope: DaemonScope, peer: string): Record<string, unknown> | undefined {
  const keys = scope.definitionOf(peer)?.cli.launchConfigKeys ?? [];
  const pending = scope.retainedConfig.filter(row => keys.some(key => row.key === key || row.key.startsWith(`${key}.`)));
  if (!pending.length) return;
  return Object.fromEntries(pending.map(row => [row.key, valueAt(scope.config, row.key.split("."))]));
}

export function peerTakeoverMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "peer_takeover", ok: false, error: "peer takeover is a person-only command; run it from the console or a terminal" });
  if (Object.keys(msg).some(key => !["t", "rid", "peer", "standbyId"].includes(key))
    || typeof msg.peer !== "string" || !scope.peerIdPattern.test(msg.peer)
    || msg.standbyId !== undefined && (typeof msg.standbyId !== "string" || msg.standbyId.length > 64 || /[\p{Cc}\p{Cf}]/u.test(msg.standbyId))) {
    return void reply({ t: "peer_takeover", ok: false, error: "peer takeover needs a peer id and optional live standby id; usage: ahub peer takeover <peer> [standby-id]" });
  }
  const peerId = msg.peer as PeerId;
  if (scope.stopping || scope.recoveryActive() || scope.rosterChanging === peerId || scope.requestedPeerStops.has(peerId) || scope.starting.has(peerId)
    || !scope.membershipAllowed(peerId) || !scope.recoveryPeerAllowed(peerId)) {
    return void reply({ t: "peer_takeover", ok: false, error: "peer takeover is unavailable while the hub, peer or roster is changing; retry ahub peer takeover <peer> once ahub status shows the peer attached and idle" });
  }
  const peer = scope.bus.peers.get(peerId), claim = peer?.takeover?.(msg.standbyId as string | undefined, socket => scope.channelTakeoverAdmission(peerId, socket as Sock));
  if (!peer || !claim) return void reply({ t: "peer_takeover", ok: false, error: "no eligible standby session is available; inspect ahub status and reconnect the intended standby session" });
  scope.revokeTerminalExecution(peerId);
  scope.startPeerTakeover(peer, claim);
  scope.event({ type: "person_op", op: "takeover", actor: "user", target: peerId });
  return void reply({ t: "peer_takeover", ok: true, outcome: "requested", standbyId: claim.standbyId });
}

export function kimiLaunchEndMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "Kimi launch cleanup is console only" });
  if (typeof msg.admissionId === "string" && msg.admissionId === scope.kimiAdmissionId) scope.clearKimiAdmission();
  return void reply({ ok: true });
}

export function terminalLaunchMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "terminal launch registration is console only" });
  if (scope.stopping || scope.recoveryActive() && !(scope.recoveryPhase === "restored" && msg.operationId === scope.recoveryOperationId)) return void reply({ ok: false, error: "recovery is holding terminal launches" });
  const row = terminalLaunchCandidate(msg.launch, scope.opts.cwd, scope.opts.stateDir, scope.instanceId);
  if (!row || !scope.membershipAllowed(row.peer) || !scope.definitionOf(row.peer)?.session.launchRecord || scope.recoveryActive() && !scope.recoveryPeerAllowed(row.peer)) return void reply({ ok: false, error: "terminal launch identity unavailable" });
  try {
    const restore = conductorTerminalRestore(scope, msg.operationId, row.peer, c.peer);
    if (restore && (row.env.CODEX_HOME !== restore.env.CODEX_HOME || row.env.CLAUDE_CONFIG_DIR !== restore.env.CLAUDE_CONFIG_DIR))
      throw new RecoveryAuthorityError("restore-binding");
  } catch (error) { return void reply(recoveryDenial(error)); }
  try { scope.terminalLaunches.register(row); return void reply({ ok: true }); }
  catch { return void reply({ ok: false, error: "terminal launch could not be registered; managed recovery is unavailable" }); }
}

export function nativeTuiLaunchMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "native TUI launch is console only" });
  const peer = String(msg.peer), owner = scope.bus.peers.get(peer);
  // #1085: every refusal names its cause class, in the reply and as one hub.log line. The class is a closed word: never a session id, launch id, socket or path.
  const refuseTui = (code: string, error: string, resumed?: boolean) => { scope.log(`native_tui_launch jcode refused: ${code}${resumed ? " (resumed session)" : ""}`); return void reply({ ok: false, code, ...(resumed ? { resumed: true } : {}), error }); };
  if (scope.stopping || scope.recoveryActive() || !scope.membershipAllowed(peer) || scope.rosterChanging === peer || scope.requestedPeerStops.has(peer)) return refuseTui("hub_busy", "owned native TUI launch is unavailable");
  if (peer !== scope.definitionOf(peer)?.kind || !isJcodePeer(owner)) return refuseTui("not_running", "owned native TUI launch is unavailable");
  if (!jcodeMcpReady(scope.opts.cwd, scope.opts.stateDir, scope.SERVER_JS)) return refuseTui("mcp_stale", "owned native TUI launch is unavailable");
  try {
    if (msg.binding !== undefined && (!msg.binding || typeof msg.binding.launchId !== "string" || typeof msg.binding.sessionId !== "string")) throw new Error("invalid binding");
    const options = msg.args ?? {};
    for (const key of ["model", "providerProfile", "sessionId"]) if (options[key] !== undefined && typeof options[key] !== "string") throw new Error("invalid option");
    const launch = owner.tuiLaunch(msg.binding, options);
    owner.trackTuiWait(c, launch.state === "waiting");
    return void reply({ ok: true, ...launch });
  } catch (error) {
    if (error instanceof JcodeOptionMismatch) return void reply({ ok: false, option: error.option, error: `owned Jcode launch differs from its running session in ${error.option}; start without it or stop jcode first` });
    if (error instanceof JcodeTuiRefusal) return refuseTui(error.code, "owned Jcode launch or saved session could not be verified; details withheld", owner.resumedSession);
    return refuseTui("bad_request", "owned Jcode launch or saved session could not be verified; details withheld");
  }
}

export function peerStartMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "peer_start is a console command; use hub_peer_start with the conductor role" });
  void scope.hubStart(msg.peer, "the console", true).then(result => reply(includeRetainedLaunchConfig(scope, String(msg.peer), result)), (error) => { scope.log(`peer_start ${String(msg.peer)} failed: ${(error as Error).message}`); reply({ ok: false, error: "peer start failed; inspect ahub status and hub.log" }); });
  return;
}

export function peerStopMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  let stopCurrent:(()=>void)|undefined = c.instructed?.current;
  if(c.role!=="console")try{stopCurrent=scope.admitOperational(sock,"stop");}catch(error){return void reply(scope.operationalFailure(error));}
  void scope.stopPeer(msg.peer,false,stopCurrent?{actor:c.instructed ? USER : c.peer!,current:stopCurrent}:undefined).then(reply).catch(error => reply(scope.operationalFailure(error,"peer stop failed; inspect ahub status and logs before retrying")));
  return;
}

export function startMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "started", ok: false, error: "start is a console command; use hub_peer_start with the conductor role" });
  if (scope.recoveryActive() && !(scope.recoveryPhase === "restored" && msg.operationId === scope.recoveryOperationId)) return void reply({ t: "started", ok: false, error: scope.startHeldByRecovery(msg.peer) });
  if (scope.recoveryActive() && !scope.recoveryPeerAllowed(String(msg.peer))) return void reply({ t: "started", ok: false, error: "peer is not part of the recovery roster" });
  let start: ReturnType<typeof scope.startPeer>;
  try {
    const restore = conductorTerminalRestore(scope, msg.operationId, String(msg.peer), c.peer);
    start = restore
      ? scope.startPeer(String(msg.peer), restore.args, undefined, restore.current).catch(error => recoveryDenial(error, "restore-peer"))
      : scope.startPeer(String(msg.peer), msg.args ?? {}, msg.args?.replaceSession === true ? scope.piReplacementAuthority : undefined);
  } catch (error) { return void reply({ t: "started", ...recoveryDenial(error) }); }
  start.catch((e: Error) => ({ ok: false, error: e.message }))
    .then((r) => {
      if (!r.ok) scope.log(`start ${msg.peer} failed: ${r.error}`);
      else if (msg.args?.mode === "tui") {
        // Cover the interval between the start reply and the first launch poll.
        const owner = scope.bus.peers.get(msg.peer);
        if (isJcodePeer(owner) && msg.peer === scope.definitionOf(msg.peer)?.kind) owner.trackTuiWait(c, true);
      }
      reply({ t: "started", ...includeRetainedLaunchConfig(scope, String(msg.peer), r) });
    });
  return;
}

export function resumeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: msg.t, ok: false, error: "pause/resume is a console command; use the conductor hold/release tools" });
  if (scope.recoveryActive()) return void reply({ t: msg.t, ok: false, error: "recovery is holding mutations" });
  void scope.holdPeer(msg.t, String(msg.peer)).then((result) => reply({ t: msg.t, ...result }), () => reply({ t: msg.t, ok: false, error: "peer resume validation failed" }));
  return;
}

export function killMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "kill is a console command" });
  if (msg.instanceId !== undefined && msg.instanceId !== scope.instanceId) return void reply({ ok: false, error: "hub restarted; refresh before stopping" });
  reply({ t: "stopping", ok: true, instanceId: scope.instanceId });
  // Let the acknowledgement flush before closing the control listener.
  setTimeout(() => void scope.stop().catch((error) => scope.log(`shutdown incomplete: ${(error as Error).message}`)), 0);
  return;
}
