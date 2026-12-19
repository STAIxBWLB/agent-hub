// #1830 S2c: the board-workflow control messages moved out of onMessage. Each function is one case group of the switch, unchanged apart from reading the daemon's names through `scope`.
import { conductorPeer } from "../conductor.ts";
import { readControl } from "../control-client.ts";
import { dogfoodLines } from "../dogfood-read.ts";
import { HUB, USER } from "../envelope.ts";
import type { LineageResult } from "../execution-lineage.ts";
import type { LineageLinkReceipt } from "../execution-links.ts";
import { EXECUTION_REFERENCE_LIMITS, executionText } from "../execution-reference.ts";
import { GuidanceProbeError, probeSessionGeneration } from "../guidance-probes.ts";
import type { ProbePublicReceipt, ProbePublicStatus, ProbeReceiptExport } from "../guidance-probes.ts";
import { HandoffRefusal } from "../handoff.ts";
import { IMPLEMENTER_HUB_TOOL_NAMES, LINEAGE_TOOL_NAMES } from "../hub-tools.ts";
import { CONDUCTOR_DAEMON_OPERATIONS, CONDUCTOR_TASK_OPS, OperationalAuthorityError, conductorLocalOperation } from "../operational-authority.ts";
import { inspectSelectedOrphans, orphanProcessPorts, stopSelectedOrphan } from "../orphan-process.ts";
import type { PeerAdapter } from "../peers.ts";
import type { Release } from "../planning.ts";
import { PreEffectToolRefusal } from "../tool-refusal.ts";
import { toolWriteOperation, toolWriteUnknownReply } from "../tool-request.ts";
import type { ActionMeta } from "@staix/agent-console/contract";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ControlMessage, DaemonScope, GuidanceProbeRequestContext } from "./scope.ts";

function publicReleaseShow(scope: DaemonScope, input: Record<string, any>) {
  const release = input.id !== undefined ? Number.isSafeInteger(input.id) && input.id > 0 ? scope.board.release(input.id) : undefined
    : scope.board.releases().find(row => row.name === input.name);
  if (!release) throw new PreEffectToolRefusal("no such release");
  return publicReleaseRow(scope, release);
}
/** #2257: the scoped public view of one release row, shared by `release show` and the delegated readback of a release edit. */
export function publicReleaseRow(scope: DaemonScope, release: Release): Record<string, unknown> {
  const shown = scope.tasks.publicRelease(release);
  return { id: shown.id, name: scope.publicReadValue(shown.name), goal: scope.publicReadValue(shown.goal), order: shown.order, state: shown.state,
    plannedStart: shown.plannedStart, cut: shown.cut, ship: shown.ship, activatedAt: shown.activatedAt, frozenAt: shown.frozenAt,
    shippedAt: shown.shippedAt, created: shown.created, updated: shown.updated, revision: shown.revision,
    public: true, complete: false, withheld: ["train", "tasks", "afterCut", "afterCutUnknown", "planner"] };
}
// conductor_operational
export function conductorOperational(scope: DaemonScope, m: ControlMessage): void {
  const { sock, msg, reply } = m;
  {
    try {
      if(!["authorize","admit","logs","export","orphans"].includes(msg.op))return void reply({ok:false,error:"unknown operational request"});
      const command=msg.op==="authorize"||msg.op==="admit"?msg.command:msg.op==="orphans"?"doctor orphans kill":msg.op;
      // #933: `admit` is the one audited admission of a form whose effect runs in the CLI process; `authorize` only checks the role for a form whose own request admits.
      if(msg.op==="admit"?!conductorLocalOperation(command):!(CONDUCTOR_DAEMON_OPERATIONS as readonly string[]).includes(command))return void reply({ok:false,error:"unknown operational command"});
      const current=msg.op==="authorize"?scope.operationalCurrent(sock):scope.admitOperational(sock,command);current();
      if(msg.op==="authorize"||msg.op==="admit")return void reply({ok:true,instanceId: scope.instanceId});
      if(msg.op==="logs" || msg.op==="export") {
        const lines=dogfoodLines(join(scope.opts.stateDir,msg.op==="logs"?"hub.log":"events.jsonl"),128*1024);
        if(!lines.available)return void reply({ok:false,error:"operational history unavailable"});
        const view=scope.publicOperationalView();current();
        if(msg.op==="logs") {
          if(msg.follow!==undefined && typeof msg.follow!=="boolean")return void reply({ok:false,error:"invalid log subscription"});
          if(msg.follow)scope.operationalLogSubscribers.set(sock,current);
          return void reply({ok:true,lines:lines.data.slice(-100).map(view.line),complete:lines.complete&&view.complete,...(!view.complete?{incompleteReason:view.incompleteReason}:!lines.complete?{incompleteReason:"history read limit"}:{}),truncated:!lines.complete || lines.data.length>100});
        }
        if(msg.since!==undefined && (typeof msg.since!=="number" || !Number.isFinite(msg.since) || msg.since<0))return void reply({ok:false,error:"invalid export window"});
        const records=lines.data.flatMap(line=>{try{const row=JSON.parse(line);return typeof row?.at==="string" && Date.parse(row.at)>=(msg.since??0)?[view.event(row)]:[];}catch{return [{type:"withheld"}];}});
        return void reply({ok:true,events:records.slice(-1000),complete:lines.complete&&view.complete,...(!view.complete?{incompleteReason:view.incompleteReason}:!lines.complete?{incompleteReason:"history read limit"}:{}),truncated:!lines.complete || records.length>1000});
      }
      if(msg.op!=="orphans")return void reply({ok:false,error:"unknown operational request"});
      const selection={root:scope.opts.cwd,projectId: scope.projectId,instanceId: scope.instanceId,pid:process.pid,executable:process.execPath,programs:[scope.CLI_ENTRY,fileURLToPath(new URL("../../cli/main.js",import.meta.url))]},ports={...orphanProcessPorts,current};
      const inspected=inspectSelectedOrphans(selection,undefined,readControl(scope.opts.stateDir),ports);
      void (async()=>{
        const stopped:number[]=[];let self=false,unknown=inspected.state==="unknown";
        for(const candidate of inspected.candidates){const result=await stopSelectedOrphan(candidate,selection,ports);current();if(result==="stopped")stopped.push(candidate.pid);else if(result==="self")self=true;else unknown=true;}
        current();reply({ok:true,stopped,unknown,self});
        if(self)setTimeout(()=>{try{
          const accepted=scope.operationalCurrent(sock,true);accepted();
          const fresh=inspectSelectedOrphans(selection,undefined,readControl(scope.opts.stateDir),{...ports,current:accepted});
          if(fresh.candidates.some(candidate=>candidate.pid===process.pid))void scope.stop().catch(()=>{});
        }catch{/* Changed authority, instance or ownership never stops the hub. */}},0);
      })().catch(error=>reply(scope.operationalFailure(error,"operational orphan cleanup unconfirmed")));
    } catch(error) {reply(scope.operationalFailure(error));}
    return;
  }
}

// review_comment_put, review_comment_delete, review_comment_send
export function reviewCommentWrite(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  {
    if (c.role !== "console") return void reply({ ok: false, error: "review comments are person-only; open the task in acon" });
    if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding review comments; refresh after it finishes" });
    if (msg.instanceId !== undefined && msg.instanceId !== scope.instanceId) return void reply({ ok: false, error: "hub restarted; refresh before acting" });
    const { t: _op, rid: _rid, instanceId: _instance, personMeta, ...input } = msg;
    let verified: ActionMeta | undefined;
    if (personMeta !== undefined) {
      if (!personMeta || typeof personMeta !== "object" || Array.isArray(personMeta)
        || Object.keys(personMeta).some(key => !["identity", "node", "via"].includes(key))
        || personMeta.via !== "console" || typeof personMeta.identity !== "string" || !personMeta.identity.trim()
        || Buffer.byteLength(personMeta.identity) > 256 || typeof personMeta.node !== "string" || !personMeta.node.trim() || Buffer.byteLength(personMeta.node) > 256) {
        return void reply({ ok: false, error: "verified console identity is invalid; reopen acon and retry" });
      }
      verified = { identity: personMeta.identity, node: personMeta.node, via: "console" };
    }
    void (async () => {
      if (msg.t === "review_comment_put") return await scope.tasks.reviewCommentPut(USER, input, verified);
      if (msg.t === "review_comment_delete") return await scope.tasks.reviewCommentDelete(USER, input, verified);
      return await scope.tasks.reviewCommentSend(USER, input, verified);
    })().then(result => reply({ ok: true, ...result }), error => reply({ ok: false, error: (error as Error).message }));
    return;
  }
}

// review_comments
export function reviewCommentsRead(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console") return void reply({ ok: false, error: "review comment details are a console read" });
    if (msg.instanceId !== undefined && msg.instanceId !== scope.instanceId) return void reply({ ok: false, error: "hub restarted; refresh before reading" });
    void scope.tasks.reviewCommentList(USER, { task: msg.task }).then(result => reply({ ok: true, ...result }), () => reply({ ok: false, error: "review comments unavailable; refresh the task" }));
    return;
}

// review_blob
export function reviewBlob(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  {
    if (c.role !== "console") return void reply({ ok: false, error: "review material is a console read" });
    if (msg.instanceId !== undefined && msg.instanceId !== scope.instanceId) return void reply({ ok: false, error: "hub restarted; refresh before reading" });
    const task = Number.isSafeInteger(msg.task) ? scope.board.get(msg.task) : undefined;
    if (!task || (scope.tasks.isPii(task) || task.signals.includes("pii") || task.signals.includes("pii_path")) || typeof msg.path !== "string" || Buffer.byteLength(msg.path) > 4096 || msg.side !== undefined && !["base", "head"].includes(msg.side)) return void reply({ ok: false, error: "review material unavailable for this task scope; refresh and select a declared public task file" });
    void scope.reviewMaterials(task, [{ path: msg.path, side: msg.side ?? "head" }]).then(batch => {
      const material = batch.materials[0];
      if (!material || material.state !== "available") return reply({ ok: false, error: "review material unavailable for this task scope; refresh and select a declared public task file" });
      return reply({ ok: true, task: task.id, head: batch.head, doc: { kind: "text", path: material.path, text: material.text, contentHash: material.contentHash, ...(material.projection ? { projection: material.projection } : {}) } });
    }, () => reply({ ok: false, error: "review material unavailable; refresh the task" }));
    return;
  }
}

// task_catalog_role
export function taskCatalogRole(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  if (c.role !== "console" && (c.role !== "tools" || !c.peer || c.toolsOwner || c.externalOwner || scope.readOnlyPeer(c.peer) || scope.contextPii(c.peer))) return void reply({ ok: false, error: "task roles are a person command" });
    if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding task role changes" });
    try { const task = scope.tasks.setRole(c.role === "console" ? USER : c.peer!, msg.id, msg.role); return void reply({ ok: true, text: `task #${task.id}: catalog role ${task.role ?? "none"}` }); }
    catch (error) { return void reply({ ok: false, error: (error as Error).message }); }
}

// guidance_list, guidance_show, guidance_create, guidance_withdraw
export function guidanceMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  {
    const role = c.role, actor = role === "console" ? USER : role === "tools" && typeof c.peer === "string" && scope.peerIdPattern.test(c.peer) ? c.peer : undefined;
    if (!actor) return void reply({ ok: false, error: "guidance is unavailable for this caller; use an authorized current project session" });
    const { t: _t, rid: _rid, ...input } = msg;
    const ownedCurrent = c.toolsOwner ? scope.captureImplementerTools(c) : undefined;
    const current = () => {
      if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN || c.role !== role || role === "tools" && c.peer !== actor || scope.stopping)
        throw new PreEffectToolRefusal("guidance caller changed; reconnect in the current project session");
      if (c.externalOwner && !scope.currentExternalTools(c, true) || ownedCurrent && !ownedCurrent()) throw new PreEffectToolRefusal("guidance runtime owner changed; reconnect before retrying");
    };
    try { current(); } catch (error) { return void reply({ ok: false, error: (error as Error).message }); }
    if (msg.t === "guidance_list" || msg.t === "guidance_show") return void reply(scope.guidanceRead(actor, msg.t === "guidance_list" ? "list" : "show", input));
    const op = msg.t === "guidance_create" ? "hub_guidance_create" : "hub_guidance_withdraw";
    void scope.childToolAuthority.run({ by: actor, current: () => { try { current(); return true; } catch { return false; } } }, () => scope.taskOp(actor, op, input)).then(
      text => { try { current(); reply(JSON.parse(text)); } catch { reply({ ok: false, error: "guidance write is unconfirmed; inspect the task guidance before explicitly retrying" }); } },
      error => reply({ ok: false, error: error instanceof Error ? error.message : "guidance write is unconfirmed; inspect the task guidance before explicitly retrying" }));
    return;
  }
}

// guidance_probe_register, guidance_probe_start, guidance_probe_show, guidance_probe_receipts, guidance_probe_cancel
export function guidanceProbeMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  {
    const role = c.role, actor = role === "console" ? USER : role === "tools" && typeof c.peer === "string" && scope.peerIdPattern.test(c.peer) ? c.peer : undefined;
    if ((role !== "console" && role !== "tools") || !actor) return void reply({ ok: false, error: "guidance probes require a person or the current configured conductor" });
    if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) return void reply({ ok: false, error: "recovery or shutdown is holding guidance probe operations; inspect retained state after release" });
    const operation = msg.t === "guidance_probe_register" ? "guidance probe register" : msg.t === "guidance_probe_start" ? "guidance probe start"
      : msg.t === "guidance_probe_show" ? "guidance probe show" : msg.t === "guidance_probe_receipts" ? "guidance probe receipts" : "guidance probe cancel";
    let authorityCurrent: () => void;
    if (role === "tools") {
      try { authorityCurrent = scope.admitOperational(sock, operation); }
      catch (error) { return void reply(scope.operationalFailure(error)); }
    } else authorityCurrent = () => {
      if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN || c.role !== "console" || scope.stopping)
        throw new PreEffectToolRefusal("guidance probe console session changed; reconnect and inspect retained state");
    };
    const requestConnectionId = c.guidanceProbeConnectionId;
    if (!executionText(requestConnectionId, EXECUTION_REFERENCE_LIMITS.id))
      return void reply({ ok: false, error: "guidance probe request identity is unavailable; reconnect through the authenticated project connection" });
    let generation: string | number, nativeSession: string | null, owner: PeerAdapter | undefined;
    const claudeChannel = role === "tools" && scope.definitionOf(actor)?.transport === "claude-channel";
    const attestedClaude = () => {
      const peer = scope.claudeLaunchProof.owner(actor);
      return peer === owner && peer
        ? scope.claudeLaunchProof.attestedSession(actor, peer.managedLaunchId, c.claudeSessionId) : undefined;
    };
    if (role === "console") {
      generation = requestConnectionId;
      nativeSession = null;
    } else {
      owner = scope.bus.peers.get(actor);
      const peerGeneration = owner?.sessionGeneration, peerNativeSession = owner?.nativeSession;
      if (!owner || !("sessionGeneration" in owner) || !probeSessionGeneration(peerGeneration)
        || !("nativeSession" in owner) || typeof peerNativeSession !== "string"
        || !executionText(peerNativeSession, EXECUTION_REFERENCE_LIMITS.id))
        return void reply({ ok: false, error: claudeChannel
          ? "guidance probe conductor session identity is unavailable; start a new session with ahub claude"
          : "guidance probe conductor session identity is unavailable; reconnect the current native peer session" });
      if (claudeChannel && attestedClaude() !== peerNativeSession)
        return void reply({ ok: false, error: "guidance probe conductor session is not attested; start a new session with ahub claude" });
      generation = peerGeneration;
      nativeSession = peerNativeSession;
    }
    const current = (): void => {
      if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN || c.role !== role || c.guidanceProbeConnectionId !== requestConnectionId
        || role === "tools" && (c.peer !== actor || scope.bus.peers.get(actor) !== owner || owner!.sessionGeneration !== generation || owner!.nativeSession !== nativeSession
          || claudeChannel && attestedClaude() !== nativeSession))
        throw new PreEffectToolRefusal("guidance probe request connection or native peer session changed; inspect retained state and reconnect");
      authorityCurrent();
    };
    const requestContext: GuidanceProbeRequestContext = { actor, requestConnectionId, generation, nativeSession, current };
    const input = msg.registration;
    scope.taskOpsInFlight++;
    const run = () => {
      current();
      if (scope.recoveryActive() || scope.bus.isRecoveryHeld || scope.stopping) throw new PreEffectToolRefusal("recovery or shutdown is holding guidance probe operations; inspect retained state after release");
      const action = (): Promise<ProbePublicReceipt | ProbePublicStatus | ProbeReceiptExport> => msg.t === "guidance_probe_register" ? scope.tasks.guidanceProbeRegister(actor, input)
        : msg.t === "guidance_probe_start" ? scope.tasks.guidanceProbeStart(actor, msg.id, msg.revision, msg.variantId)
        : msg.t === "guidance_probe_show" ? scope.tasks.guidanceProbeShow(actor, msg.id)
        : msg.t === "guidance_probe_receipts" ? scope.tasks.guidanceProbeReceipts(actor, msg.id)
        : scope.tasks.guidanceProbeCancel(actor, msg.id, msg.revision);
      const withRequest = () => scope.guidanceProbeRequestContext.run(requestContext, action);
      return role === "tools" ? scope.operationalContext.run({ actor, current }, withRequest) : withRequest();
    };
    void Promise.resolve().then(run).then(value => reply(msg.t === "guidance_probe_show" ? { ok: true, status: value } : msg.t === "guidance_probe_receipts" ? { ok: true, receipts: value } : { ok: true, receipt: value }), error => {
      if (error instanceof PreEffectToolRefusal || error instanceof GuidanceProbeError) return reply({ ok: false, error: error.message });
      if (error instanceof OperationalAuthorityError) return reply(scope.operationalFailure(error));
      return reply({ ok: false, error: "guidance probe operation is unconfirmed; inspect retained state before retrying" });
    })
      .finally(() => { scope.taskOpsInFlight--; }).catch(() => {});
    return;
  }
}

/** Protocol 17 readers without the opt-in require a five-field declaration and four-field edges.
 * Project only the reply. A replay and a first write must describe the same stored link. */
function lineageReply(body: Record<string, unknown> & { link?: LineageLinkReceipt; lineage?: LineageResult }, turns: boolean): Record<string, unknown> {
  if (turns) return body;
  if (body.link?.strength === "host-observed") {
    const { id, taskId, reference, already } = body.link;
    return { ...body, link: { id, taskId, reference, strength: "declared", already } };
  }
  if (body.lineage?.state === "available") {
    const edges = body.lineage.edges.map(({ turn, ...edge }) => edge);
    return { ...body, lineage: { ...body.lineage, edges } };
  }
  return body;
}

// lineage_show, lineage_link
export function lineageMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  {
    const role = c.role, actor = role === "console" ? USER : role === "tools" && typeof c.peer === "string" && scope.peerIdPattern.test(c.peer) ? c.peer : undefined;
    if (!actor) return void reply({ ok: false, error: "execution lineage is unavailable for this caller; use an authorized project session" });
    const { t: _t, rid: _rid, lineageTurn, ...input } = msg;
    const ownedCurrent = c.toolsOwner ? scope.captureImplementerTools(c) : undefined;
    const current = () => {
      if (sock.data !== c || c.closed || sock.readyState !== WebSocket.OPEN || c.role !== role || (role === "tools" && c.peer !== actor) || scope.stopping) throw new PreEffectToolRefusal("execution lineage caller changed; reconnect and retry");
      if (c.externalOwner && !scope.currentExternalTools(c, true) || ownedCurrent && !ownedCurrent()) throw new PreEffectToolRefusal("execution lineage owner changed; reconnect in the current project session");
    };
    const op = msg.t === "lineage_show" ? "hub_lineage_show" : "hub_lineage_link";
    try { current(); } catch (error) { return void reply({ ok: false, error: (error as Error).message }); }
    // A pure read is checked and serialized in this stack, without a new policy-change await.
    // The page is budgeted on the legacy shape itself, so a small `--bytes` is not spent on a `turn` the reader never receives.
    if (op === "hub_lineage_show") return void reply(lineageReply(scope.executionLineageRead(actor, input, false, lineageTurn === true), lineageTurn === true));
    void scope.childToolAuthority.run({ by: actor, current: () => { try { current(); return true; } catch { return false; } } }, () => scope.taskOp(actor, op, input)).then(
      text => { try { current(); reply(lineageReply(JSON.parse(text), lineageTurn === true)); } catch { reply({ ok: false, error: "execution lineage caller changed; reconnect and retry" }); } },
      error => reply({ ok: false, error: error instanceof Error ? error.message : "execution lineage unavailable; inspect the project task and retry" }));
    return;
  }
}

// task
export function taskMessage(ds: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  // #2257: every task op is answered by its string name. `Object.hasOwn` coerces a non-string key, so an array payload
  // could pass a name test here and then fail an `===` comparison, or the reverse. Refuse it before any dispatch.
  if (typeof msg.op !== "string") return void reply({ t: "task", ok: false, error: "a task operation is named by a string" });
  const runTaskRequest = (run: () => Promise<string>, extraCurrent: () => void = () => {}, formatError: (error: unknown) => Record<string, unknown> = error => ({ t: "task", ok: false, error: error instanceof Error ? error.message : "task write refused" })): void => {
    const operation = toolWriteOperation(msg);
    const payload = { t: "task", op: msg.op, args: msg.args ?? {} };
    const actor = c.peer ?? USER, args = payload.args && typeof payload.args === "object" && !Array.isArray(payload.args) ? payload.args as Record<string, unknown> : {};
    const prReply = operation === "hub_task_pr_reply";
    if (prReply && msg.requestId === undefined) return void reply({ t: "task", ok: false, outcome: "refused",
      error: "PR replies require a replay request id; use hub_task_pr_reply through the connected hub tools" });
    const replyTask = () => {
      const id = ds.taskWriteId(args.id);
      return id === undefined ? undefined : ds.board.get(id);
    };
    const replyPrivacyRefusal = (row: ReturnType<typeof replyTask>) => {
      if (ds.turns.get(actor)?.private || ds.contextPii(actor))
        return "task PR replies are unavailable in a private or PII turn; call from a public turn";
      if (row?.owner === actor && (row.signals.includes("pii") || ds.tasks.isPii(row)))
        return "task PR replies are unavailable on a PII task; use a public task with a recorded PR";
    };
    if (prReply) {
      const error = replyPrivacyRefusal(replyTask());
      if (error) return void reply({ t: "task", ok: false, outcome: "refused", requestId: msg.requestId, error });
    }
    const replyBinding = () => {
      const row = replyTask();
      if (!row || row.owner !== actor || !row.sdlc?.repo || row.sdlc.pr !== args.pr || !row.sdlc.localHead ||
          replyPrivacyRefusal(row)) return undefined;
      return JSON.stringify([row.created, row.sdlc.repo, row.sdlc.pr, row.sdlc.localHead]);
    };
    const knownPreEffectRefusal = operation !== undefined && (
      ds.readOnlyPeer(actor) && !ds.readOnlyHubTools.has(operation)
      || operation === "hub_task_propose" && (!ds.may(actor, "propose") || (() => {
        const owner = typeof args.owner === "string" ? args.owner.trim().toLowerCase() : "";
        return !!owner && ds.peerIdPattern.test(owner) && ![actor, USER, HUB, "digest"].includes(owner) && !ds.may(actor, "assign");
      })())
      || operation === "hub_review" && actor !== USER && (() => {
        const id = ds.taskWriteId(args.id);
        if (id === undefined || id < 1) return false;
        const task = ds.board.get(id);
        return !!task && task.reviewer !== actor;
      })()
    );
    if (!operation || msg.requestId === undefined || knownPreEffectRefusal) {
      void run().then(text => reply({ t: "task", ok: true, text }), error => reply(formatError(error)));
      return;
    }
    const scope = ds.toolWriteScope(c, operation);
    const binding = prReply ? replyBinding() : undefined;
    void ds.toolWriteRegistry.run({ id: msg.requestId, scope: binding === undefined ? scope : JSON.stringify([scope, binding]), bucket: actor, payload,
      current: result => ds.toolWriteCurrent(c, sock, operation, payload, scope, prReply ? undefined : result) && (!prReply || binding !== undefined && binding === replyBinding()) && (() => { try { extraCurrent(); return true; } catch { return false; } })(),
    }, async () => {
      try { return { t: "task", ok: true, text: await run() }; }
      catch (error) {
        if (error instanceof PreEffectToolRefusal || error instanceof OperationalAuthorityError) return formatError(error);
        throw error;
      }
    }).then(result => reply(result), () => reply(toolWriteUnknownReply(payload, typeof msg.requestId === "string" ? msg.requestId : undefined)));
  };
  if (c.role === "tools" && msg.op === "task_unassign") {
      if (conductorPeer(ds.config.roles) !== c.peer) return void reply({ t: "task", ok: false, error: "task_unassign is a console command" });
      try {
        const current = ds.admitOperational(sock, "task unassign");
        void ds.childToolAuthority.run({ by: c.peer!, current: () => { current(); return true; } },
          () => ds.taskOp(c.peer!, "task_unassign", msg.args ?? {})).then(
            text => reply({ t: "task", ok: true, text }),
            error => reply({ t: "task", ok: false, error: error instanceof Error ? error.message : "unassign refused" }));
      } catch (error) { reply({ t: "task", ok: false, error: error instanceof Error ? error.message : "unassign refused" }); }
      return;
    }
    if (c.role === "tools" && msg.op === "release_show") {
      try { const current = ds.publicReadCurrent(sock); current(); const release = publicReleaseShow(ds, msg.args ?? {}); current(); return void reply({ t: "task", ok: true, text: JSON.stringify(release) }); }
      catch { return void reply({ t: "task", ok: false, error: "public release read unavailable" }); }
    }
    // #601: ahub study is the person's. A tools connection (any agent) may use the hub_study_* tools, never these op names, whatever Tasks would answer.
    if ((msg.op === "study_evidence" || msg.op === "study_check") && c.role !== "console") return void reply({ t: "task", ok: false, error: "task inventory and synthesis checks are console commands; ask the person to run ahub study evidence --task or ahub study check; a single link is readable through hub_evidence_read" });
    if (String(msg.op).startsWith("study_") && c.role !== "console") return void reply({ t: "task", ok: false, error: "ahub study draft, revise, approve and close are console commands; agents use the hub_study_* tools" });
    if (msg.op === "hub_ask_answer" && c.role !== "tools") return void reply({ t: "task", ok: false, error: "instructed answers require the conductor tools connection; the person can use ahub console" });
    if (msg.op === "hub_ask_answer" && (c.toolsOwner || c.externalOwner)) return void reply({ t: "task", ok: false, error: "delegated runs cannot record person answers; use ahub console" });
    if (c.toolsOwner && !IMPLEMENTER_HUB_TOOL_NAMES.includes(String(msg.op))) return void reply({ t: "task", ok: false, error: "tool is not available to this Claude implementer child" });
    if (ds.recoveryActive() && ds.recoveryPhase !== "preparing" && String(msg.op) !== "hub_checkpoint") return void reply({ t: "task", ok: false, error: msg.op === "hub_visual" || msg.op === "hub_visual_show" ? ds.visualOperational("recovery").message : "recovery is holding mutations" });
    // #2257: a release write exists only inside the person's instructed step (`sdlc` step message); an ordinary tools connection has no delegated effect, instructed mode on or off.
    if (c.role === "tools" && (msg.op === "release_new" || msg.op === "release_change")) return void reply({ t: "task", ok: false, error: `${msg.op} is a console command; the person runs it in a terminal, or types it to the configured conductor in its own session` });
    if (c.role === "tools" && c.peer && Object.hasOwn(CONDUCTOR_TASK_OPS, String(msg.op))) {
      // #933: a console task op the conductor may run: admitted (role recheck and one audit row) before Tasks sees it; Tasks asks `operational` again.
      let current: () => void;
      try { current = ds.admitOperational(sock, CONDUCTOR_TASK_OPS[String(msg.op)]!); } catch (error) { return void reply({ t: "task", ...ds.operationalFailure(error) }); }
      runTaskRequest(() => ds.operationalContext.run({ actor: c.peer!, current }, () => ds.taskOp(c.peer!, String(msg.op), msg.args ?? {})), current,
        error => ({ t: "task", ...ds.operationalFailure(error) }));
      return;
    }
    let invocation: AbortController | undefined;
    if (msg.op === "hub_invoke" || msg.op === "hub_ask") {
      if (!Number.isSafeInteger(msg.rid) || msg.rid < 1) return void reply({ t: "task", ok: false, error: msg.op === "hub_ask" ? "a question requires a request id; call hub_ask through the hub's tool, not a raw message" : "invocation requires a request id" });
      c.invocationRequests ??= new Map();
      const previous = c.invocationRequests.get(msg.rid);
      if (previous) { previous.abort(); return void reply({ t: "task", ok: false, error: "duplicate invocation request id" }); }
      if (c.closed || sock.readyState !== WebSocket.OPEN || c.invocationRequests.size >= 64) return void reply({ t: "task", ok: false, error: "invocation request connection unavailable" });
      invocation = new AbortController(); c.invocationRequests.set(msg.rid, invocation);
    }
    // A reader without `execution_lineage_turn` gets its page built and budgeted on the shape it receives, tool calls included.
    const legacyLineage = msg.lineageTurn !== true && LINEAGE_TOOL_NAMES.has(String(msg.op));
    const dispatch = () => ds.taskOp(c.peer ?? USER, String(msg.op), msg.args ?? {}, false, false, sock, legacyLineage ? false : undefined);
    const run = async () => c.externalOwner ? ds.childToolAuthority.run({ by: c.peer!, current: () => ds.currentExternalTools(c, true) }, dispatch) : c.toolsOwner ? ds.childToolAuthority.run({ by: c.peer!, current: ds.captureImplementerTools(c) }, dispatch) : dispatch();
    const execute = () => (invocation ? ds.invocationRequestSignal.run({ signal: invocation.signal, current: () => {
      const live = !c.closed && sock.readyState === WebSocket.OPEN && c.invocationRequests?.get(msg.rid) === invocation;
      if (!live) invocation?.abort();
      return live;
    } }, run) : run());
    if (invocation) void execute().then(text => reply({ t: "task", ok: true, text }), (error: Error) => reply({ t: "task", ok: false, error: error.message }))
      .finally(() => { if (c.invocationRequests?.get(msg.rid) === invocation) c.invocationRequests.delete(msg.rid); });
    // The page is already built on the legacy shape, but a link receipt is produced from the stored link, so a reader without
    // `execution_lineage_turn` must still be shown the declared receipt. Projecting twice is a no-op.
    else if (msg.lineageTurn !== true && LINEAGE_TOOL_NAMES.has(String(msg.op)))
      runTaskRequest(async () => JSON.stringify(lineageReply(JSON.parse(await execute()), false)));
    else runTaskRequest(execute);
    return;
}

// goal_link
export function goalLink(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  if (c.role !== "console" && c.role !== "tools") return void reply({ t: msg.t, ok: false, error: "goal_link is a console command" });
    try {
      if (c.role === "tools") scope.admitOperational(sock, "goal link");
      const text = scope.tasks.linkGoal(c.role === "console" ? USER : c.peer!, msg.task, msg.goal);
      const linked = scope.board.get(Number(msg.task));
      if (linked?.state === "in_progress" && !scope.tasks.isPii(linked)) scope.renewLeases(linked); // already being worked on: hold it now
      return void reply({ t: msg.t, ok: true, text });
    }
    catch (e) { return void reply({ t: msg.t, ...scope.operationalFailure(e) }); }
}

// board_revision
export function boardRevision(scope: DaemonScope, m: ControlMessage): void {
  const { c, reply } = m;
  {
    if (c.role !== "console") return void reply({ t: "board_revision", ok: false, error: "the board revision is read by the console" });
    return void reply({ t: "board_revision", ok: true, boardRevision: scope.board.statusRevision() });
  }
}

// task_handoff
export function taskHandoff(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  {
    if (c.role !== "console") return void reply({ t: "task_handoff", ok: false, error: "a handoff comes from another project's hub, not from an agent connection" });
    if (scope.recoveryActive()) return void reply({ t: "task_handoff", ok: false, error: "recovery is holding mutations; hand the task off again after it ends" });
    // Counted like a task op: a recovery commit waits for it (`recoveryReady` reads `taskOpsInFlight`), and the fence is asked again right before the board write, after the PII screen.
    scope.taskOpsInFlight++;
    const recoveryFence = (): string | undefined => scope.recoveryActive() || scope.stopping ? "recovery or shutdown is holding mutations; hand the task off again after it ends" : undefined;
    void Promise.resolve(scope.startupSpecPending() ? scope.firstSpecProbe : undefined).then(() => scope.tasks.handoffIn(msg.origin ?? {}, msg.request, recoveryFence)).then(
      result => reply({ t: "task_handoff", ok: true, ...result }),
      error => reply({ t: "task_handoff", ok: false, error: error instanceof HandoffRefusal ? error.message : "the handoff was refused" })).finally(() => { scope.taskOpsInFlight--; });
    return;
  }
}

// task_handoff_event
export function taskHandoffEvent(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  {
    if (c.role !== "console") return void reply({ t: "task_handoff_event", ok: false, error: "a handoff event comes from another project's hub, not from an agent connection" });
    try { reply({ t: "task_handoff_event", ok: true, ...scope.tasks.handoffEvent(msg.event) }); }
    catch (error) { reply({ t: "task_handoff_event", ok: false, error: error instanceof HandoffRefusal ? error.message : "the handoff event was refused" }); }
    return;
  }
}

// task_handoff_by_key
export function taskHandoffByKey(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  {
    // #731: the origin whose request got no answer asks where the task its key made stands. Console role only, only for the asking project's own key, and nothing is written.
    if (c.role !== "console") return void reply({ t: "task_handoff_by_key", ok: false, error: "a handoff key lookup comes from another project's hub, not from an agent connection" });
    try { const found = scope.tasks.handoffStateByKey(msg.projectId, msg.key); reply({ t: "task_handoff_by_key", ok: true, found: found !== undefined, ...(found ?? {}) }); }
    catch (error) { reply({ t: "task_handoff_by_key", ok: false, error: error instanceof HandoffRefusal ? error.message : "the handoff key lookup was refused" }); }
    return;
  }
}

// task_handoff_states
export function taskHandoffStates(scope: DaemonScope, m: ControlMessage): void {
  const { c, msg, reply } = m;
  {
    // #604: the origin asks, after a restart, where the tasks it handed us stand now. Console role only, and only for tasks whose recorded origin is the asking project.
    if (c.role !== "console") return void reply({ t: "task_handoff_states", ok: false, error: "a handoff state request comes from another project's hub, not from an agent connection" });
    try { reply({ t: "task_handoff_states", ok: true, states: scope.tasks.handoffStatesFor(msg.projectId, msg.tasks) }); }
    catch (error) { reply({ t: "task_handoff_states", ok: false, error: error instanceof HandoffRefusal ? error.message : "the handoff state request was refused" }); }
    return;
  }
}
