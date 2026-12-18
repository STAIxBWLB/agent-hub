// #1830 S2d: moved onMessage bodies and their private helpers. The daemon owns all state.
import { isWsPeer } from "../../adapters/channel-peer.ts";
import { isLocalPeer } from "../../adapters/local-worker.ts";
import { parseRemotePeerId } from "../../rooms/application.ts";
import { ASK_NOTE_TITLE, ask, taskEvidencePrivacy } from "../ask.ts";
import { isClosedTaskState } from "../board.ts";
import { Bus, ReviewInputHandoffError } from "../bus.ts";
import type { QueueMetadata } from "../queue-metadata.ts";
import { publicDeliveryBodies, publicDeliveryReason } from "../delivery-public.ts";
import { HUB, MAX_HOP, USER, newEnvelope, parseMarker, sanitize } from "../envelope.ts";
import { InboxPolling } from "../inbox-polling.ts";
import { sessionTitleText } from "../peer-doing.ts";
import { originOf } from "../provenance.ts";
import { detectSignals } from "../routing.ts";
import type { TaskEvidencePrivacy } from "../ask.ts";
import type { Sock } from "../daemon.ts";
import type { PeerId } from "../envelope.ts";
import type { Origin } from "../provenance.ts";
import type { View as MemoryView } from "@staix/agent-mem";
import type { ControlMessage, DaemonScope } from "./scope.ts";

function queueView(scope: DaemonScope, row: ReturnType<Bus["queueShow"]> | QueueMetadata, detail = false, publicOnly = false) {
  if (!row) return undefined;
  const full = "originals" in row ? row : undefined;

  return {
    id: row.id, peer: row.peer, state: row.state, revision: row.revision,
    ...(row.failureCause ? { failureCause: row.failureCause } : {}),
    // #1795: the stored reason of a failed or held delivery, through the same private and public rules as its bodies.
    ...(detail && full?.reason ? { reason: publicDeliveryReason(full.originals, full.reason, { publicOnly, taskPrivate: id => { const task = scope.board.get(Number(id)); return !task || scope.tasks.isPii(task); }, publicMetadataText: text => scope.tasks.publicMetadataText(text) }) } : {}),
    ...scope.roomChat.evidence(row.peer, row.id),
    ...(detail && scope.bus.deliveryResolution(row.id) ? { resolvedBy: scope.bus.deliveryResolution(row.id) } : {}),
    ...(!scope.membershipAllowed(row.peer) ? { rostered: false, holdReason: "off roster" } : {}),
    createdAt: row.createdAt, updatedAt: row.updatedAt,
    envelopeIds: "envelopeIds" in row ? row.envelopeIds.slice() : row.originals.map(env => env.id),
    important: "important" in row ? row.important : row.originals.some(env => env.priority === "important"),
    ...(detail && full ? { messages: publicDeliveryBodies(full.originals, { publicOnly, taskPrivate: id => { const task = scope.board.get(Number(id)); return !task || scope.tasks.isPii(task); }, publicMetadataText: text => scope.tasks.publicMetadataText(text) }) } : {}),
  };
}

function inboxHeldRead(scope: DaemonScope, c: Sock["data"], current: () => boolean) {
  try {
    const peer = c.peer;
    if (!peer || !current() || scope.contextPii(peer)) throw new Error("held inbox authority unavailable");
    const policy = scope.config, configVersion = scope.configRevision, boardVersion = scope.board.statusRevision();
    const held = scope.bus.heldInbox(peer);
    const launch = c.toolsOwner ? scope.currentImplementerTools(c) : undefined;
    const rows = held.rows.map(row => {
      if (!current() || scope.reviewOnlyPeer(peer) && row.originals.some(env => !scope.reviewOnlyItem(peer, env))) throw new Error("held inbox scope unavailable");
      if (c.toolsOwner && (!launch || row.originals.some(env => (env.refs?.task === undefined ? scope.implementerChatTask(peer) : Number(env.refs.task)) !== launch.task))) throw new Error("held inbox belongs to another task session");
      return { id: row.id, revision: row.revision, state: row.state, messages: publicDeliveryBodies(row.originals, {
        publicOnly: true, taskPrivate: id => { const task = scope.board.get(Number(id)); return !task || scope.tasks.isPii(task); },
        publicMetadataText: text => scope.tasks.publicMetadataText(text),
      }) };
    });
    // Screening may consult host ports. Revalidate the exact caller and current privacy before exposure.
    if (!current() || scope.contextPii(peer) || scope.config !== policy || scope.configRevision !== configVersion || scope.board.statusRevision() !== boardVersion) throw new Error("held inbox changed during projection");
    for (const row of held.rows) {
      if (scope.reviewInputHeld(peer, row.originals)) {
        const owner = scope.bus.peers.get(peer), active = scope.ownedObserverInputs.get(peer);
        if (active && active.owner === owner) active.supersededByReviewInput = true;
        scope.noteSteeredReviewInput(peer, row.originals); // RAM observation only: no ACK or durable handoff.
      }
    }
    if (!current() || scope.contextPii(peer)) throw new Error("held inbox authority changed");
    return { count: held.count, rows, truncated: held.truncated, ...(held.unavailable ? { unavailable: true } : {}) };
  } catch { return { unavailable: true, next: "Held bodies were not read; inspect ahub queue list for this peer, then retry hub_inbox after authority or storage recovers." }; }
}

function inboxHeldMetadata(scope: DaemonScope, peer: PeerId, includeAccepted = false) {
  try { return scope.bus.heldDeliveryHints(peer, includeAccepted) ?? { unavailable: true as const }; }
  catch { return { unavailable: true as const }; } // advisory failure is explicit without exposing an error or hiding a settled pull
}

const pauseReason = (scope: DaemonScope, id: PeerId) => {
  const r = scope.budget.record(id), hold = scope.conductorHolds.get(id);
  return r ? `paused by the budget coordinator: ${r.reason}; to override: ahub budget resume ${id}` : scope.manualPaused.has(id) ? `paused by the console user; ahub resume ${id}` : hold ? `held by the conductor ${hold.actor}; it releases it with hub_peer_release, or the console user with ahub resume ${id}` : "paused";
};

const rememberOrigin = (scope: DaemonScope, id: string, origin: Origin): void => { scope.envelopeOrigins.set(id, origin); if (scope.envelopeOrigins.size > 1024) scope.envelopeOrigins.delete(scope.envelopeOrigins.keys().next().value as string); };

export function titleMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console" || msg.liveTest === true) return void reply({ ok: false, reason: "invalid", error: "session titles are person console commands" });
  if (typeof msg.peer !== "string" || !scope.peerIdPattern.test(msg.peer)) return void reply({ ok: false, reason: "invalid", error: "invalid peer id; choose a Pi or local-worker peer from ahub status" });
  if (scope.definitionOf(msg.peer)?.title !== "hub") return void reply({ ok: false, reason: "invalid", error: "this peer has no hub-owned title slot; choose a Pi/local peer from ahub status or rename its session in its own UI" });
  if (!scope.bus.peers.has(msg.peer) || scope.bus.stateOf(msg.peer) === "offline") return void reply({ ok: false, reason: "invalid", error: `peer is offline; start it with ahub ${msg.peer}, then retry ahub title` });
  if (scope.stopping || scope.recoveryActive()) return void reply({ ok: false, reason: "invalid", error: "recovery or shutdown is holding titles; wait for ahub status to settle, then retry" });
  if (!sessionTitleText(msg.title)) return void reply({ ok: false, reason: "invalid", error: "title needs 1-80 normalized characters; enter a short public title" });
  const instruction = c.instructed;
  const titleOwner = scope.bus.peers.get(msg.peer), previousTitle = titleOwner?.sessionTitle;
  if (instruction && (!isLocalPeer(titleOwner) || !previousTitle || scope.titlePrivate(msg.peer, previousTitle))) return void reply({ ok: false, reason: "invalid", error: "this title cannot be safely restored or fenced; run the command in a terminal" });
  const instructionCurrent = instruction ? () => { try { instruction.current(); return titleOwner?.sessionTitle === previousTitle; } catch { return false; } } : undefined;
  void scope.setSessionTitle(msg.peer, msg.title, false, false, instructionCurrent).then(result => reply(result.ok && instruction ? { ...result, previousTitle } : result), () => reply({ ok: false, reason: "invalid", mayHaveApplied: true, error: "session title result is unconfirmed; the title may have been applied; check ahub status before retrying" }));
  return;
}

export function queueMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  if (c.role !== "console" && msg.op === "list") {
    try { scope.publicReadCurrent(sock)(); } catch { return void reply({ ok: false, error: "public queue read unavailable for this caller" }); }
  } else if(c.role!=="console") {
    try {if(!["show","resolve","discard"].includes(msg.op))throw new Error("queue inspection and resolution are console-only");const current=msg.op==="show"?scope.operationalCurrent(sock):scope.admitOperational(sock,`queue ${msg.op}`);current();}catch(error){return void reply(scope.operationalFailure(error));}
  }
  if(c.role!=="console" && msg.reason!==undefined && (typeof msg.reason!=="string" || !scope.tasks.publicMetadataText(msg.reason)))return void reply({ok:false,error:"queue reason withheld by privacy policy"});
  if (msg.op === "list") {
    if (msg.peer !== undefined && (typeof msg.peer !== "string" || !scope.peerIdPattern.test(msg.peer) && !parseRemotePeerId(msg.peer))) return void reply({ ok: false, error: "invalid peer" });
    if (msg.all !== undefined && typeof msg.all !== "boolean") return void reply({ ok: false, error: "all is true or false" });
    // #1096: a row an operator action already settled (a retry parent left `failed` for good, a discarded or completed row) is history, not open work: hidden unless `all`.
    const everything = scope.bus.queueMetadata(msg.peer), settled = msg.all === true ? new Set<string>() : scope.bus.settledIds();
    const shown = everything.filter((row) => !settled.has(row.id));
    return void reply({ ok: true, deliveries: shown.map((row) => queueView(scope, row,false,c.role!=="console")), ...(shown.length < everything.length ? { hiddenSettled: everything.length - shown.length } : {}) });
  }
  if (msg.op === "discard") {
    // #713: the person's bulk clear of one peer's backlog. Without `confirmed` it only counts; with it, every queued (or needs_review) delivery of that peer is discarded
    // through the same `resolveDelivery` as one by one, each with the reason, so the journal records each as a `resolve ... discard`. Push peers' queues are never touched
    // because only the named peer is read. Refused while recovery or shutdown holds queue mutations, like every queue resolution.
    if (typeof msg.peer !== "string" || !scope.peerIdPattern.test(msg.peer) && !parseRemotePeerId(msg.peer)) return void reply({ ok: false, error: "peer must be a peer id" });
    if (msg.peer.includes("@") && c.role !== "console") return void reply({ ok: false, error: "remote delivery disposition is person-only" });
    // #1096: `states` (a list of queued, needs_review, failed) clears several kinds in one call, and a `failed` row counts only while no resolution settled it. The older single `state` keeps its meaning.
    const KINDS = ["queued", "needs_review", "failed"] as const;
    if (msg.states !== undefined && msg.state !== undefined) return void reply({ ok: false, error: "give state or states, not both" });
    if (msg.states !== undefined && (!Array.isArray(msg.states) || !msg.states.length || msg.states.some((entry: unknown) => !(KINDS as readonly unknown[]).includes(entry)) || new Set(msg.states).size !== msg.states.length)) return void reply({ ok: false, error: `states is a list of ${KINDS.join(", ")}` });
    if (msg.states === undefined && msg.state !== undefined && msg.state !== "queued" && msg.state !== "needs_review") return void reply({ ok: false, error: "state is queued or needs_review" });
    const wanted: readonly string[] = msg.states ?? [msg.state === undefined ? "queued" : msg.state];
    const settledRows = wanted.includes("failed") ? scope.bus.settledIds() : new Set<string>();
    const rows = scope.bus.queueList(msg.peer).filter((row) => wanted.includes(row.state) && !(row.state === "failed" && settledRows.has(row.id)));
    const byState = Object.fromEntries(wanted.map((kind) => [kind, rows.filter((row) => row.state === kind).length]));
    const state = wanted.length === 1 ? wanted[0]! : wanted.join("+");
    const many = msg.states !== undefined ? { states: wanted, byState } : {};
    if (msg.confirmed !== true) return void reply({ ok: true, op: "discard", peer: msg.peer, state, ...many, count: rows.length, discarded: 0, refused: 0 });
    if (typeof msg.reason !== "string" || !msg.reason.trim() || msg.reason.length > 2000) return void reply({ ok: false, error: "discard needs a reason" });
    if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding queue mutations" });
    let discarded = 0; const refused: Record<string, number> = {};
    for (const row of rows) {
      // A queued row with no journal record of its own carries the journal's global revision, which every discard moves: read the row's current revision just before
      // discarding it, so the 12th discard is not refused as stale because of the 11 before it. A row that is gone or changed state meanwhile is counted as refused.
      const current = scope.bus.queueShow(row.id) ?? scope.bus.queueList(msg.peer).find((r) => r.id === row.id);
      try {
        if (!current || current.state !== row.state) throw new Error("unknown delivery");
        scope.bus.resolveDelivery(row.id, current.revision, "discard", msg.reason.trim());
        if (row.peer.includes("@")) scope.roomChat.disposition(row.peer, row.id, "discard");
        discarded++;
      }
      catch (error) { const why = scope.resolutionRefusal(error).split(":")[0]!; refused[why] = (refused[why] ?? 0) + 1; }
    }
    scope.writeStatus();
    if (discarded > 0) scope.event({ type: "person_op", op: "queue-discard", actor: c.role === "console" ? "user" : "conductor", count: discarded });
    return void reply({ ok: true, op: "discard", peer: msg.peer, state, ...many, count: rows.length, discarded, refused: rows.length - discarded, ...(rows.length - discarded ? { refusedBy: refused } : {}) });
  }
  if (typeof msg.id !== "string" || !msg.id || msg.id.length > 256) return void reply({ ok: false, error: "invalid delivery ID" });
  if (msg.op === "show") {
    const row = scope.bus.queueShow(msg.id);
    return void reply(row ? { ok: true, delivery: queueView(scope, row, true,c.role!=="console") } : { ok: false, error: "delivery not found" });
  }
  if (msg.op !== "resolve" || !["completed", "retry", "discard"].includes(msg.action) || !Number.isSafeInteger(msg.revision) || msg.revision < 0 || typeof msg.reason !== "string" || !msg.reason.trim() || msg.reason.length > 2000) return void reply({ ok: false, error: "resolution needs an action, observed revision and reason" });
  if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding queue mutations" });
  try {
    const before = scope.bus.queueShow(msg.id);
    if (before?.peer.includes("@") && c.role !== "console") return void reply({ ok: false, error: "remote delivery disposition is person-only" });
    scope.bus.resolveDelivery(msg.id, msg.revision, msg.action, msg.reason.trim());
    if (before?.peer.includes("@")) scope.roomChat.disposition(before.peer, msg.id, msg.action);
    scope.writeStatus();
    scope.event({ type: "person_op", op: "queue-resolve", actor: c.role === "console" ? "user" : "conductor", count: 1 });
    return void reply({ ok: true, delivery: queueView(scope, scope.bus.queueShow(msg.id),false,c.role!=="console") });
  } catch (error) { return void reply({ ok: false, error: scope.resolutionRefusal(error) }); }
}

export function deliveryHoldsMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, reply } = m;
  if (!c.peer || (c.role !== "peer" && c.role !== "tools")) return void reply({ ok: false, error: "held metadata requires a peer identity" });
  try {
    const held = scope.bus.heldDeliveryHints(c.peer);
    return void reply(held ? { ok: true, held, queued: scope.bus.queued(c.peer), important: scope.bus.queuedImportant(c.peer) } : { ok: false, error: "held metadata unavailable" });
  } catch { return void reply({ ok: false, error: "held metadata unavailable" }); }
}

export function deliveryReceiptMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  const peer = c.peer ? scope.bus.peers.get(c.peer) : undefined;
  if (c.role !== "peer" || !isWsPeer(peer) || typeof msg.deliveryId !== "string" || !peer.ownsDelivery(sock, msg.generation, msg.deliveryId) || !["accepted", "needs_review", "failed_safe"].includes(msg.state)) return void reply({ ok: false, error: "invalid delivery receipt" });
  if (msg.state === "failed_safe" && (!peer.pullOnly || scope.bus.queueShow(msg.deliveryId)?.state !== "dispatching")) return void reply({ ok: false, error: "safe failure requires an unseen push to a pull-only session" });
  const reason = typeof msg.reason === "string" ? sanitize(msg.reason).replace(/\s+/g, " ").trim().slice(0, 300) : "";
  scope.bus.deliveryReceipt(peer.id, { id: msg.deliveryId, state: msg.state, ...(msg.state !== "accepted" ? { reason: reason || "Claude bridge could not confirm notification delivery", failureCause: msg.state === "failed_safe" ? "adapter refused" : "push error" } : {}) });
  return void reply({ ok: true });
}

export function inboxMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  if (msg.peer !== undefined && msg.peer !== c.peer) return void reply({ ok: false, error: "hub_inbox reads only your authenticated peer; omit peer and ask the person to inspect another peer's queue" });
  if (scope.stopping || scope.recoveryActive()) return void reply({ ok: false, error: "the hub is not serving inbox reads now (recovery or shutdown); run ahub status, then call hub_inbox again after it recovers" });
  if (c.toolsOwner) {
    const peer = c.peer!, current = scope.captureImplementerTools(c), launch = scope.currentImplementerTools(c);
    const heldRead = () => inboxHeldRead(scope, c, current);
    try {
      // Inspect the still-pending batch before pull commits/removes it: private work never reaches this native child.
      const pending = scope.bus.pendingEnvelopes(peer);
      if (!current() || pending.some(env => { const task = env.refs?.task === undefined ? undefined : scope.board.get(Number(env.refs.task)); return env.private || scope.contextPii(peer) || !!task && scope.tasks.isPii(task); })) return void reply({ ok: false, error: "private inbox delivery refused" });
      if (!launch || pending.some(env => (env.refs?.task === undefined ? scope.implementerChatTask(peer) : Number(env.refs.task)) !== launch.task)) return void reply({ ok: false, error: "inbox delivery belongs to another task session" });
      const envs = scope.bus.pull(peer, { allowNeedsReviewHold: true });
      if (!envs) return void reply({ ok: false, error: scope.queueHold(peer) ?? "delivery held", held: inboxHeldMetadata(scope, peer, true), heldRead: heldRead(), waiting: scope.bus.queued(peer), waitingImportant: scope.bus.queuedImportant(peer) });
      return void reply({ ok: true, envs, held: inboxHeldMetadata(scope, peer, true), heldRead: heldRead(), waiting: scope.bus.queued(peer), waitingImportant: scope.bus.queuedImportant(peer) });
    } catch (error) {
      if (error instanceof ReviewInputHandoffError) return void reply({ ok: false, error: error.message, held: inboxHeldMetadata(scope, peer, true), heldRead: heldRead(), waiting: scope.bus.queued(peer), waitingImportant: scope.bus.queuedImportant(peer) });
      return void reply({ ok: false, error: "delivery journal unavailable" });
    }
  }
  // The attached session can explicitly claim queued work even during a native turn (#493).
  // Pull and push share holds and journal settlement; work read here is completed, never pushed again.
  const peer = c.peer ? scope.bus.peers.get(c.peer) : undefined;
  if (c.role !== "peer" || !isWsPeer(peer) || !peer.owns(sock)) return void reply({ ok: false, error: "not attached to the hub yet; retry hub_inbox in a moment" });
  const current = () => sock.data === c && sock.readyState === WebSocket.OPEN && c.role === "peer" && c.peer === peer.id && scope.membershipAllowed(peer.id) && scope.bus.peers.get(peer.id) === peer && peer.owns(sock) && !scope.stopping && !scope.recoveryActive();
  const heldRead = () => inboxHeldRead(scope, c, current);
  try {
    const envs = scope.bus.pull(peer.id, { allowNeedsReviewHold: true });
    if (!envs) {
      const held = inboxHeldMetadata(scope, peer.id, true);
      const heldRows = held && typeof held === "object" && !Array.isArray(held) && Array.isArray((held as { rows?: unknown }).rows)
        ? (held as { rows: { state?: unknown }[] }).rows : undefined;
      const accepted = heldRows?.some(row => row.state === "accepted") === true;
      const blockingCause = scope.queueHold(peer.id)
        ?? (scope.bus.isRecoveryHeld ? "recovery is holding deliveries" : undefined)
        ?? (scope.bus.stateOf(peer.id) === "paused" ? pauseReason(scope, peer.id) : undefined);
      const error = blockingCause ?? (accepted ? "an accepted delivery is awaiting your explicit confirmation" : "delivery held");
      return void reply({ ok: false, error, held, heldRead: heldRead(), waiting: scope.bus.queued(peer.id), waitingImportant: scope.bus.queuedImportant(peer.id) });
    }
    peer.lastInboxAt = Date.now();
    let polling: ReturnType<InboxPolling["read"]>;
    try {
      const assigned = peer.pullOnly && scope.board.statusTasks().some(task => !isClosedTaskState(task.state) && task.state !== "backlog" && (task.owner === peer.id || task.reviewer === peer.id));
      polling = peer.pullOnly ? scope.inboxPolling.read(peer.id, envs.length === 0, assigned, peer.lastInboxAt) : undefined;
      if (polling?.notice) scope.notify(`${peer.id} is polling an empty inbox with no task (${polling.count} empty reads in ${polling.minutes} min)`);
    } catch { polling = undefined; } // The pull already completed: advice must never discard its envelopes.
    scope.writeStatus();
    if (envs.length) scope.log(`${peer.id} read ${envs.length} queued message(s) through hub_inbox`);
    return void reply({ ok: true, envs, held: inboxHeldMetadata(scope, peer.id, true), heldRead: heldRead(), waiting: scope.bus.queued(peer.id), waitingImportant: scope.bus.queuedImportant(peer.id), ...(polling ? { pollingAdvice: { count: polling.count, minutes: polling.minutes } } : {}) });
  } catch (error) {
    if (error instanceof ReviewInputHandoffError) return void reply({ ok: false, error: error.message, held: inboxHeldMetadata(scope, peer.id, true), heldRead: heldRead(), waiting: scope.bus.queued(peer.id), waitingImportant: scope.bus.queuedImportant(peer.id) });
    return void reply({ ok: false, error: "delivery journal unavailable" });
  }
}

export function deliveryCompleteMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  const peer = c.peer ? scope.bus.peers.get(c.peer) : undefined;
  if (c.role !== "peer" || !isWsPeer(peer) || typeof msg.deliveryId !== "string" || !peer.ownsDelivery(sock, msg.generation, msg.deliveryId)) return void reply({ ok: false, error: "delivery does not belong to this connection generation" });
  return void reply(scope.bus.completeDelivery(peer.id, msg.deliveryId) ? { ok: true } : {
    ok: false,
    error: "No live accepted delivery to confirm. If already settled, take no action. "
      + "Check your held rows with hub_inbox. This can also read later queued work. "
      + "If listed and permitted, check earlier effects before using hub_delivery_resolve with the shown delivery_id "
      + "and revision, action completed or discard, and a public reason. Do not repeat the work. "
      + "If unsure or restricted, ask the person or conductor. Only the person can settle an invocation.",
  });
}

export function sendMessage(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (scope.recoveryActive()) return void reply({ t: "sent", ok: false, error: "recovery is holding new deliveries" });
  // A human at the console should not wait out the batch window; agents default to status.
  const { priority, body } = parseMarker(String(msg.body ?? ""), c.peer ? "status" : "important");
  if (!body) return void reply({ t: "sent", ok: false, error: "empty body" });
  const recipients = typeof msg.to === "string" && msg.to.length ? [msg.to] : msg.to;
  if (Object.hasOwn(msg, "to") && (!Array.isArray(recipients) || recipients.some(id => typeof id !== "string" || !id.length))) {
    return void reply({ t: "sent", ok: false, error: "to must be an array of peer ids" });
  }
  const to: PeerId[] | undefined = Array.isArray(recipients) && recipients.length ? [...new Set<string>(recipients)] : undefined;
  const unknown = to?.filter((id) => !scope.bus.knownPeers().includes(id) && scope.membershipAllowed(id)) ?? [];
  if (unknown.length) return void reply({ t: "sent", ok: false, error: `unknown peer: ${unknown.join(", ")}` });
  const inReplyTo = msg.reply_to ? scope.bus.get(String(msg.reply_to)) : undefined;
  // #445 C2: an explicit hub_send that answers an invocation request is the answer, not a message: it is settled like any other answer and published nowhere.
  if (c.peer && inReplyTo?.kind === "invocation" && inReplyTo.from === HUB) {
    scope.bus.onAnswer?.(c.peer, body, [inReplyTo]);
    scope.bus.completeReply(c.peer, inReplyTo.id);
    return void reply({ t: "sent", ok: true, targets: [], recorded: false });
  }
  // Built first: limits count the audience it really has (a reply goes to the parent's sender).
  let env = newEnvelope(c.peer ?? USER, body, { priority, ...(to ? { to } : {}), ...(inReplyTo ? { inReplyTo } : {}) });
  if (c.session) env = { ...env, session: true };   // agent-hub#1036: sent by a distinct session; `from` is its minted id, and the header a recipient reads shows it as is
  env = scope.bus.reviewResponse(env, inReplyTo?.id);
  rememberOrigin(scope, env.id, originOf({ role: c.role, peer: c.peer, launchId: c.launchId, ...(c.session ? { session: true } : {}) })); // the connection that sent it, for events.jsonl (never a path or text)
  try { scope.bus.checkRemotePublication(env); }
  catch (error) { return void reply({ t: "sent", ok: false, error: error instanceof Error && /^(?:room|remote) /.test(error.message) ? sanitize(error.message).slice(0, 8192) : "message admission unavailable" }); }
  const offRoster = scope.bus.offRosterRecipients(env);
  if (offRoster.length && offRoster.length === new Set(env.to?.filter(id => id !== env.from)).size) return void reply({ t: "sent", ok: false, error: `off roster: ${offRoster.join(", ")}` });
  const admittedEnv = offRoster.length ? { ...env, to: env.to!.filter(id => !offRoster.includes(id)) } : env;
  // A silent cohort (issue #107): the members it is held back from are left out, the rest get it; the sender is
  // told. Held back from everyone, it costs the sender nothing against its limits.
  const hushed = scope.bus.hushed(env);
  const heldBack = hushed.length > 0 && hushed.length === scope.bus.audience(env).length;
  const refused = c.peer && !heldBack ? scope.admit(admittedEnv, inReplyTo?.id) : undefined;
  if (refused) return void reply({ t: "sent", ok: false, error: refused });
  let published: ReturnType<Bus["publishResult"]>;
  try { published = scope.bus.publishResult(env); }
  catch (error) { return void reply({ t: "sent", ok: false, error: error instanceof Error && /^(?:room|remote) /.test(error.message) ? sanitize(error.message).slice(0, 8192) : "message admission unavailable" }); }
  const { targets, dropped } = published;
  if (c.peer && inReplyTo) scope.bus.completeReply(c.peer, inReplyTo.id); // the delivery it answers was handled all the same
  if (dropped === "hop") return void reply({ t: "sent", ok: true, targets, dropped, recorded: priority === "fyi",
    notice: `not delivered: reply chain reached the hop cap (${MAX_HOP}); send a new message without reply_to` });
  if (hushed.length && !targets.length) return void reply({ t: "sent", ok: false, error: `not delivered to ${hushed.map((h) => h.peer).join(", ")}: ${hushed[0]!.reason}` });
  return void reply({ t: "sent", ok: true, targets, recorded: priority === "fyi", ...(offRoster.length ? { offRoster } : {}), ...(hushed.length ? { hushed: hushed.map((h) => h.peer) } : {}), ...((offRoster.length || hushed.length) ? { notice: [offRoster.length ? `retained off roster for ${offRoster.join(", ")}` : "", hushed.length ? `not delivered to ${hushed.map((h) => h.peer).join(", ")}: ${hushed[0]!.reason}` : ""].filter(Boolean).join("; ") } : {}) });
}

export function askMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  // Console only: the evidence may hold PII task text (on campus), and the answer is for the person at the terminal.
  if (c.role !== "console") return void reply({ t: "ask", ok: false, error: "ask is a console command" });
  const client = sock.data, revision = scope.configRevision, policy = scope.corpusPolicyVersion();
  const callerPrivate = () => !!client.peer && scope.contextPii(client.peer);
  const initialPrivate = callerPrivate();
  const isPiiText = (text: string) => scope.activeRouting().constraints.pii === "local_only" && detectSignals({ title: text, detail: "", refs: {} }, scope.activeRouting(), scope.opts.cwd).includes("pii");
  let evidencePrivacy: readonly TaskEvidencePrivacy[] = [];
  const askCurrent = () => !scope.stopping && sock.data === client && sock.readyState === WebSocket.OPEN
    && scope.configRevision === revision && scope.corpusPolicyVersion() === policy && callerPrivate() === initialPrivate
    && evidencePrivacy.every(previous => {
      const latest = scope.board.get(previous.id);
      if (!latest || latest.created !== previous.created) return false;
      const privacy = taskEvidencePrivacy(latest, { isPii: task => scope.tasks.isPii(task), isPiiText });
      return privacy.pii === previous.pii && privacy.notePii === previous.notePii;
    });
  ask(String(msg.question ?? ""), {
    board: scope.board,
    isPii: (t) => scope.tasks.isPii(t),
    onCampus: scope.onCampus,
    current: askCurrent,
    privateContext: callerPrivate,
    bindTaskEvidence: rows => { evidencePrivacy = rows; },
    corpus: keys => scope.publicCorpus(keys.join(" "), askCurrent),
    isPiiText,
    ...(scope.config.memory.enabled ? { memory: scope.memory } : {}),
    // #258: entries that match the question, then the graph neighbourhood of what they are about.
    ...(scope.memoryStore ? { native: (keys: string[]) => {
      scope.checkMemory();
      const score = (v: MemoryView) => keys.filter((k) => `${v.title ?? ""} ${v.text} ${v.about.join(" ")}`.toLowerCase().includes(k)).length;
      // Screened before the caps: withheld entries never crowd out readable evidence.
      const hits = scope.screenMemory(scope.memoryStore!.list({ project: scope.memoryProject, limit: Number.MAX_SAFE_INTEGER })).map((v) => [v, score(v)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([v]) => v);
      const near = scope.screenMemory(scope.memoryStore!.related(scope.memoryProject, [...new Set(hits.flatMap((v) => v.about))], Number.MAX_SAFE_INTEGER)).slice(0, 6);
      return [...hits, ...near].map((v) => ({ id: `mem:${v.id}`, text: scope.memoryLine(v).slice(13) }));
    } } : {}),
    project: scope.chain.at(-1)!,
    logFile: scope.logFile,
    ...(scope.inference ? { inference: scope.inference } : {}),
  })
    .then(async (res) => {
      if (!askCurrent()) return void reply({ t: "ask", ok: true, found: false, evidence: [], pii: true, note: "evidence context changed" });
      let saved: string | undefined;
      if (msg.remember) {
        if (res.pii) saved = "not saved: PII is involved";
        else if (!res.found) saved = "not saved: there was no answer to save";
        else if (!scope.config.memory.enabled) saved = "not saved: memory is disabled";
        else {
          // Saved as what it is: a model's answer, attributed to the hub, under a title later asks exclude from their evidence.
          const ok = await scope.memory.save({
            title: `${ASK_NOTE_TITLE}: ${String(msg.question).slice(0, 80)}`,
            text: `Model-written answer from ahub ask, not a person's own finding.\nQ: ${String(msg.question).slice(0, 300)}\nA: ${res.answer}\nEvidence ids: ${res.evidence.map((e) => e.id).join(", ").slice(0, 600)}`,
            project: scope.chain.at(-1)!,
            metadata: { peer: "hub", asked_by: USER, kind: "finding", source: "ahub ask" },
          });
          saved = ok ? "saved as a candidate model-written answer; a person must review it" : "memory store unavailable; nothing saved";
        }
      }
      reply({ t: "ask", ok: true, ...res, ...(saved ? { saved } : {}) });
    })
    .catch((e: Error) => reply({ t: "ask", ok: false, error: e.message }));
  return;
}
