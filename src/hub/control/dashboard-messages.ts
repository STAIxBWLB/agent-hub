// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { isAcpPeer } from "../../adapters/acp.ts";
import { isWsPeer } from "../../adapters/channel-peer.ts";
import { isRemotePeerId } from "../routing.ts";
import { conductorPeer } from "../conductor.ts";
import { OPERATIONAL_PERSON_GUIDANCE, OperationalAuthorityError, operationalRosterSetting, operationalSetting } from "../operational-authority.ts";
import { loadSdlc } from "../sdlc.ts";
import { NEVER_EDITABLE } from "../settings.ts";
import { specsStatusFields, specsUnavailableText, type SpecsStatusFields } from "../specs-status.ts";
import { dashboardView, startDashboard } from "../ui.ts";
import type { ControlMessage, DaemonScope } from "./scope.ts";

const specRequests = new WeakMap<ControlMessage["c"], Set<AbortController>>();

export function abortSpecsStatusRequests(connection: ControlMessage["c"]): void {
  for (const request of specRequests.get(connection) ?? []) request.abort();
  specRequests.delete(connection);
}

function publicSettingsView(scope: DaemonScope) {
  const view = scope.settingsView();
  const rows = view.rows.flatMap(row => {
    if (!scope.tasks.publicMetadataText(row.key)) return [];
    const def = scope.settingDef(row.key);
    if (typeof def === "string") return [];
    // Program/credential/location configuration is never a public value, even when its text passes screening.
    // Route ids locate person-defined execution configuration; keep them opaque too.
    const opaque = NEVER_EDITABLE.some(key => def.key === key || def.key.startsWith(`${key}.`))
      || def.store === "routing" && def.path.at(-1) === "route";
    const safeValue = (value: unknown): unknown => {
      if (opaque) return "[withheld]";
      if (typeof value === "string" && (!/^[A-Za-z0-9_.:-]{1,128}$/.test(value) || !scope.tasks.publicMetadataText(value))) return "[withheld]";
      if (Array.isArray(value)) return value.slice(0, 128).map(safeValue);
      return scope.publicReadValue(value);
    };
    return [{ key: row.key, group: row.group, label: scope.publicReadValue(row.label), type: row.type,
      file: "[withheld]", source: "[withheld]", applies: row.applies, risk: row.risk,
      value: safeValue(row.value), fileValue: safeValue(row.fileValue),
      ...(row.pending !== undefined ? { pending: safeValue(row.pending) } : {}),
      ...(row.values ? { values: opaque ? [] : row.values.map(safeValue) } : {}),
      ...(row.min !== undefined ? { min: row.min } : {}), ...(row.max !== undefined ? { max: row.max } : {}),
      ...(row.locked ? { locked: "read-only" } : {}), ...(opaque ? { withheld: true } : {}) }];
  });
  return { rows, sdlc: Object.fromEntries(Object.entries(sdlcSettingsView(scope)).map(([key, value]) => [key, scope.publicReadValue(value)])), roster: scope.rosterView().map(row => ({ peer: row.peer, on: row.on, startMode: row.startMode, state: row.state, queued: row.queued, tasks: row.tasks })), public: true, withheld: ["file", "source", "notes", "undo", "configEdit"] };
}

function sdlcSettingsView(scope: DaemonScope) {
  let file: ReturnType<typeof loadSdlc> | undefined;
  try { file = scope.readSdlcFile(); } catch { /* unreadable file stays unknown */ }
  return {
    "sdlc.mode": { value: scope.lifecycleConfig.mode, fileValue: file?.mode ?? null, ...(!file ? { problem: "file unavailable" } : {}) },
    "sdlc.required_checks": { value: scope.lifecycleConfig.requiredChecks, fileValue: file?.requiredChecks ?? null, ...(!file ? { problem: "file unavailable" } : {}) },
  };
}

export function silencedMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  // `ahub check-path` (issue #107): which of these owners the asking peer shares a silent cohort with.
  if (!c.peer) return void reply({ t: "silenced", ok: false, error: "silenced is for a peer" });
  const owners = Array.isArray(msg.owners) ? msg.owners.filter((o: unknown): o is string => typeof o === "string").slice(0, 20) : [];
  return void reply({ t: "silenced", ok: true, owners: owners.filter((o: string) => !!scope.tasks.silenced(c.peer!, o)) });
}

export function watchMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "watch is a person-only console command" });
  if (typeof msg.peer !== "string" || !scope.definitionOf(msg.peer)?.capabilities?.watch) return void reply({ ok: false, error: "watch supports headless kimi and qwen only" });
  const peer = msg.peer;
  // Judged by the live owner: a headless Kimi started by --mode headless is watchable under a TUI start mode.
  const owner = scope.bus.peers.get(peer);
  const admission = scope.definitionOf(peer)?.attach?.admission;
  if (admission && !isAcpPeer(owner) && (isWsPeer(owner) || (scope.kimiSessionMode ?? scope.startMode(peer)) === "tui")) return void reply({ ok: false, error: admission.watchRefusal });
  if (!scope.membershipAllowed(peer)) return void reply({ ok: false, error: `${peer} is off roster` });
  c.watch?.();
  c.watch = scope.activityRings[peer]!.subscribe(item => {
    // Bound slow observers instead of accumulating command output on the socket.
    if (sock.getBufferedAmount() > 256 * 1024) { sock.close(1013, "watch observer is too slow"); return; }
    sock.send(JSON.stringify({ t: "activity", peer, item }));
  });
  return void reply({ ok: true, t: "watch", peer });
}

export function tailMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c } = m;
  if (c.role !== "console" || c.tail) return;
  c.tail = scope.bus.tap((e) => sock.send(JSON.stringify({ t: "event", e: scope.redact(e) })));
  for (const p of scope.permissions.values()) sock.send(p.push);
  for (const peer of scope.bus.knownPeers()) sock.send(JSON.stringify({ t: "context", peer, reading: scope.contexts.view(peer, scope.contextSession(peer), scope.bus.peers.has(peer) && ["idle", "busy", "paused"].includes(scope.bus.stateOf(peer))) }));
  return;
}

export function uiMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ t: "ui", ok: false, error: "ui is a console command" });
  try {
    scope.dashboard ??= startDashboard({ snapshot: scope.dashboardSnapshot, action: scope.uiAction });
    scope.writeStatus();
    // #269: `ahub ui --settings` is the same person's command; its ticket marks the session it opens.
    if (msg.settings === true) scope.notify("settings session opened from ahub ui --settings: for 15 minutes that dashboard session may change permission modes, routing and start settings");
    return void reply({ t: "ui", ok: true, url: scope.dashboard.issue(msg.settings === true, msg.liveTest === true), ...(msg.settings === true ? { settings: true } : {}), ...(msg.liveTest === true ? { liveTest: true } : {}) });
  } catch {
    return void reply({ t: "ui", ok: false, error: "could not start the dashboard" });
  }
}

export function statusMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  // Only the daemon can attest the requesting turn. Old status responders omit this acknowledgement.
  if (msg.profileCheck === true && c.role === "tools") {
    if (!c.peer || isRemotePeerId(c.peer) || scope.contextPii(c.peer))
      return void reply({ t: "status", ok: false, profileCheck: "refused" });
    return void reply({ t: "status", profileCheck: "public", status: { memoryProfile: scope.status(false).memoryProfile } });
  }
  const sendStatus = (fields: SpecsStatusFields = {}) => {
    const current = scope.status(c.role === "console", false, true, c.role === "console" || (c.role === "tools" || c.role === "peer") && c.peer === conductorPeer(scope.config.roles), c.role === "console");
    if (c.role === "console" && msg.companion === true) for (const [id, row] of Object.entries(current.peers)) {
      const label = scope.peerAccountLabel(id);
      if (label !== undefined) Object.assign(row, { accountLabel: label });
    }
    // #1798 T3, display only: whether this tools connection runs under the launch the peer's current channel socket attached with. It labels a startup
    // notice and decides nothing: not admission, routing, delivery or permissions. Anyone holding the control token can send any launch id, so it is
    // a hint, never evidence. Per request, never cached or stored; the launch id itself is never returned, logged or recorded. Absent for every
    // other requester: a console, a minted session, a hub-owned tools child, a connection with no launch id, or a peer that is not a Claude channel.
    const thisLaunch = c.role === "tools" && !c.session && !c.toolsOwner && c.peer && c.launchId && scope.definitionOf(c.peer)?.transport === "claude-channel"
      ? { thisLaunch: (scope.bus.peers.get(c.peer) as { managedLaunchId?: unknown } | undefined)?.managedLaunchId === c.launchId } : {};
    return void reply({ t: "status", status: { ...current, ...thisLaunch, ...(fields.specs ? { specs: fields.specs } : {}), ...(fields.unavailable ? { specsUnavailable: specsUnavailableText(fields.unavailable) } : {}) } });
  };
  const wantsSpecs = (c.role === "console" || c.role === "tools") && msg.specs === true;
  // #2369: the live spec inspection runs off this loop, so a display refresh lets every other socket and timer run.
  // One request is answered exactly once, after re-reading the socket, the hub and the config generation it started
  // under; a saturated, timed-out, failed or reclaimed job answers with an explicit unavailable outcome.
  const inspect = async (ready: boolean) => {
    if (!ready) await Promise.all([scope.orphanSweep, scope.firstSpecProbe]);
    if (scope.stopping) return void reply({ ok: false, error: "hub stopping; run ahub status again after it restarts" });
    // Every other request keeps the plain reply it always got: no inspection, and no waiting behind one.
    if (!wantsSpecs) return sendStatus();
    const generation = scope.configRevision;
    if (c.closed || sock.data !== c || sock.readyState !== WebSocket.OPEN) return;
    const request = new AbortController();
    const requests = specRequests.get(c) ?? new Set<AbortController>();
    specRequests.set(c, requests);
    requests.add(request);
    const outcome = await scope.specsStatus.status({ root: scope.opts.cwd, config: scope.config.specs, generation }, {
      signal: request.signal,
      current: () => sock.data === c && !c.closed && sock.readyState === WebSocket.OPEN && !scope.stopping && scope.configRevision === generation,
    }).finally(() => {
      requests.delete(request);
      if (!requests.size) specRequests.delete(c);
    });
    // The caller left while the inspection ran: the runner reclaimed the job and there is no socket left to answer.
    if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN) return;
    if (scope.stopping) return void reply({ ok: false, error: "hub stopping; run ahub status again after it restarts" });
    if (scope.configRevision !== generation) return sendStatus({ unavailable: "changed" });
    if (!outcome.ok) {
      if (outcome.reason === "stopping") return;
      if (outcome.reason !== "busy") scope.log(`specs status unavailable: ${outcome.reason === "failed" ? outcome.cause : outcome.reason}`);
      return sendStatus({ unavailable: outcome.reason });
    }
    const fields = specsStatusFields(outcome.reply, scope.specsMissingBlockHintShown);
    if (fields.specs?.missingBlockHint) scope.specsMissingBlockHintShown = true;
    sendStatus(fields);
  };
  const ready = !!scope.orphanChecks && !scope.startupSpecPending();
  if (ready && !wantsSpecs) return sendStatus();
  void inspect(ready).catch(error => scope.controlOperationFailed(sock, msg, error));
  return;
}

export function cliAuditAckMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "cli_audit_ack is a console command" });
  if (typeof msg.auditId !== "string" || !/^[a-f0-9-]{36}$/.test(msg.auditId)) return void reply({ ok: false, error: "invalid audit id" });
  try { scope.drainCliAuditsNow(); }
  catch { return void reply({ ok: false, error: "CLI audit was not retained" }); }
  return void reply({ ok: scope.retainedCliAudits.has(msg.auditId), auditId: msg.auditId, instanceId: scope.instanceId });
}

export function uiSnapshotMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "ui_snapshot is a console command" });
  if (!Number.isSafeInteger(msg.after ?? 0) || (msg.after ?? 0) < 0) return void reply({ ok: false, error: "invalid cursor" });
  void scope.dashboardSnapshot(msg.after ?? 0, msg.memory !== undefined || msg.reviewRefresh === true || dashboardView(msg.view) || msg.visual !== undefined || msg.visualTask !== undefined || msg.visualAsset !== undefined ? { ...(msg.visual !== undefined ? { visual: msg.visual } : {}), ...(msg.visualTask !== undefined ? { visualTask: msg.visualTask } : {}), ...(msg.visualAsset !== undefined ? { visualAsset: msg.visualAsset } : {}), ...(msg.memory !== undefined ? { memory: msg.memory } : {}), ...(msg.reviewRefresh === true && msg.reviewTask !== undefined ? { reviewTask: msg.reviewTask, reviewRefresh: true } : {}), ...(dashboardView(msg.view) ? { view: msg.view } : {}) } : undefined).then(value => reply(value), () => reply({ ok: false, error: "memory view unavailable" }));
  return;
}

export function uiActionMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "ui_action is a console command" });
  if (scope.recoveryActive()) return void reply({ ok: false, error: "recovery is holding mutations" });
  if (msg.instanceId !== scope.instanceId) return void reply({ ok: false, error: "hub restarted; refresh before acting" });
  if (!msg.action || typeof msg.action !== "object" || Array.isArray(msg.action)) return void reply({ ok: false, error: "invalid dashboard action" });
  void scope.uiAction(msg.action).then((result) => reply(result as Record<string, unknown>), () => reply({ ok: false, error: "dashboard action failed; check its inputs" }));
  return;
}

export function autonomyMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "autonomy is a person-only command; run ahub autonomy in a person's terminal" });
  void scope.autonomyCommand(msg.action, msg.environment, msg.confirmed, msg.confirmation).then(reply, () => reply({ ok: false, error: "project autonomy could not be changed" }));
  return;
}

export function modelMessage(ds: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  if (c.role !== "console") return void reply(ds.modelFailure("model overrides are person-only; run ahub model in a person's terminal"));
  return void reply(ds.modelCommandSafe(msg, { source: "cli", scope: c, current: () => { try { c.instructed?.current(); } catch { return false; } return c.authed === true && !c.closed && c.role === "console" && sock.readyState === WebSocket.OPEN; } }));
}

export function settingsGetMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, reply } = m;
  if (c.role !== "console") {
    try { const current = scope.publicReadCurrent(sock); current(); const view = publicSettingsView(scope); current(); return void reply({ ok: true, ...view }); }
    catch { return void reply({ ok: false, error: "public settings read unavailable for this caller" }); }
  }
  return void reply({ ok: true, ...scope.settingsView(), sdlc: sdlcSettingsView(scope), roster: scope.rosterView(), configEdit: (() => { const view = scope.configEditor!.view(); return { revisions: view.revisions, known: view.known }; })() });
}

export function settingsReloadMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "settings are a person command" });
  return void scope.reloadConfig("terminal", undefined, msg.confirm).then(reply, () => reply({ ok: false, error: "configuration reload could not be confirmed; inspect hub.log" }));
}

export function settingsPreviewMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  // #2245: a preview computes the lines a set would print and writes nothing, so a public tools read is enough; the apply request still admits one.
  if(c.role!=="console")try {const def=scope.settingDef(msg.key);if(msg.undo===true || typeof def==="string" || !(operationalSetting(def)||operationalRosterSetting(def)))throw new OperationalAuthorityError(`this setting is reserved for the person; ${OPERATIONAL_PERSON_GUIDANCE}`,"person");scope.publicReadCurrent(sock)();}catch(error){return void reply(scope.operationalFailure(error));}
  return void reply(msg.undo === true ? scope.settingsUndoPreview() : scope.settingsPreview(msg.key, msg.value));
}

export function settingsSetMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  let settingsCurrent:(()=>void)|undefined;
  if(c.role!=="console")try {const def=scope.settingDef(msg.key);if(typeof def==="string" || !(operationalSetting(def)||operationalRosterSetting(def)))throw new OperationalAuthorityError(`this setting is reserved for the person; ${OPERATIONAL_PERSON_GUIDANCE}`,"person");settingsCurrent=scope.admitOperational(sock,"settings set");}catch(error){return void reply(scope.operationalFailure(error));}
  void scope.operationalContext.run(settingsCurrent?{actor:c.peer!,current:settingsCurrent}:undefined,()=>scope.settingsSet(msg.key,msg.value,settingsCurrent?"conductor":"terminal",msg.confirm,msg.now,msg.reason)).then(reply, error => reply(scope.operationalFailure(error,"the setting could not be changed; inspect hub.log")));
  return;
}

export function settingsUndoMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "settings are a person's: run ahub settings in a terminal" });
  return void scope.settingsUndo("terminal", msg.confirm, msg.now, msg.reason, msg.key, msg.undoDigest).then(reply, () => reply({ ok: false, error: "the setting could not be undone; inspect hub.log" }));
}

export function configEditGetMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, sock, reply } = m;
  // #2245: a preview needs the file's current revision and nothing else, so a peer reads exactly that under the public read fence;
  // the person's console keeps the whole view, and the applying operation below stays theirs.
  if (c.role !== "console") {
    try { scope.publicReadCurrent(sock)(); } catch { return void reply({ ok: false, error: "config edit preview unavailable for this caller" }); }
    return void reply({ ok: true, revisions: scope.configEditor!.view().revisions });
  }
  return void reply({ ok: true, ...scope.configEditor!.view() });
}

export function configEditPreviewMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, sock, msg, reply } = m;
  // #2245: `ahub settings edit ... --preview` reads the plan and prints the diff; it never writes and never asks for the confirmation.
  if (c.role !== "console") {
    try { scope.publicReadCurrent(sock)(); } catch { return void reply({ ok: false, error: "config edit preview unavailable for this caller" }); }
  }
  return void reply(scope.configEditor!.preview(msg.edit, "terminal"));
}

export function configEditApplyMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "config edits are a person's: run ahub settings edit in a terminal" });
  void scope.configEditor!.apply(msg.edit, "terminal", msg.confirm, msg.reason).then(reply, () => reply({ ok: false, error: "the config edit could not be completed; inspect hub.log" }));
  return;
}
