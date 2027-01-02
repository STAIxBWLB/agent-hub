// #1830 S2a: the first half of the `hub_*` dispatch (task and release operations), moved unchanged from taskOpBody in src/hub/daemon.ts.
import { cleanArevCommandInput } from "../arev-command.ts";
import { isFixedBuiltinDefinition } from "../../adapters/registry.ts";
import { parseRemotePeerId } from "../../rooms/application.ts";
import { taskHasStarted, type Task, type TaskClass } from "../board.ts";
import { PublishRefusal, listedCapabilities, readShare, type CapabilityManifest, validatePublished } from "../capabilities.ts";
import { CHECKPOINT_FIELDS, parseCheckpointFields, renderCheckpoint } from "../checkpoint-fields.ts";
import { publicConductorTask, taskShowAllowed } from "../conductor.ts";
import { HUB, USER, newEnvelope, type PeerId } from "../envelope.ts";
import { shellQuote } from "../../primitives.ts";
import { handoffCatchUpRow } from "../handoff.ts";
import { CAPABILITY_TOOLS } from "../hub-tools.ts";
import { unavailableMemoryCodeOverlay } from "../memory-code-overlay.ts";
import { memoryReviewTask } from "../memory-review.ts";
import { instructedExecution } from "../instructed-exact.ts";
import { publicReleaseRow } from "./instructed-release.ts";
import { CONDUCTOR_TASK_OPS } from "../operational-authority.ts";
import { MEMORY_READ_TOOLS, memoryRead, sourceRead, validateMemoryRead, validateSourceRead } from "../read-tools.ts";
import { sdlcGh } from "../sdlc.ts";
import { fetchSpec, specRefs } from "../spec-read.ts";
import { compactRow, pageTasks, parseListQuery } from "../task-list-page.ts";
import { PostEffectFailure, PreEffectToolRefusal } from "../tool-refusal.ts";
import { createHash } from "node:crypto";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sock } from "../daemon.ts";
import type { DaemonScope } from "./scope.ts";
import { briefField, planStructureNotice, checkpointRefusalMessage, reviewerView, reviewCount, reviewCountLine, reviewTurnCard, handoffListView, handoffOut } from "./hub-tool-helpers.ts";
import { taskOpPart2 } from "./task-ops-more.ts";
import type { SpecFreshnessMeasure } from "../tasks-specs.ts";

/** #2674: off the event loop; the notice never waits for it. A partial scope without the runner measures nothing. The exposure is read only when the runner has room and an id can get a state, and before the first await, so before the notice is answered. */
function specFreshnessFor(scope: DaemonScope): SpecFreshnessMeasure | undefined {
  if (!scope.specsStatus) return undefined;
  return async (read, ids) => {
    const exposure = scope.specsStatus.acceptsFreshness() ? read(ids) : undefined;
    if (!exposure) return undefined;
    const generation = scope.configRevision;
    const current = () => !scope.stopping && scope.configRevision === generation;
    const outcome = await scope.specsStatus.freshness({ exposure, config: scope.config.specs, generation, ids }, { current });
    if (outcome.ok) return current() ? outcome.reply : undefined;
    if (outcome.reason !== "busy" && outcome.reason !== "stopping")
      scope.log(`specs freshness unavailable: ${outcome.reason === "failed" ? outcome.cause : outcome.reason}; this notice's specs stay unmeasured; if it repeats, run ahub specs check in the project checkout`);
    return undefined;
  };
}

// Proposal and acceptance can suspend. Keep the originating privacy fence even if the turn ends.
function specNoticeFor(scope: DaemonScope, by: PeerId, held: boolean): (task: Task) => string {
  const origin = scope.turns.get(by);
  const excluded = held || origin?.private || origin?.attribution.pii;
  return task => scope.tasks.specNotice(task, by, scope.event,
    !!excluded || origin !== scope.turns.get(by) || !!origin?.private || !!origin?.attribution.pii, specFreshnessFor(scope));
}

export async function taskOpPart1(scope: DaemonScope, by: PeerId, op: string, a: Record<string, any>, inProcess: boolean, piiTurn: boolean, toolSocket: Sock | undefined, reviewTurn: boolean): Promise<string> {
  // Lists expose PII rows only to the on-prem worker inside a PII turn and this process: over the control WS
  // anyone holding the token can claim to be "local". A board on a shared screen is a leak too, so the
  // console reads a PII task's text deliberately, with `ahub task show <id>`.
  const onPrem = inProcess && scope.definitionOf(by)?.trust.onPrem === true && piiTurn;
  const line = (t: { id: number; state: string; owner: PeerId | null; reviewer: PeerId | null }) => { const task = scope.board.get(t.id); return task && by === USER ? scope.tasks.resultLine(task) : `task #${t.id}: ${t.state}, owner ${t.owner ?? "none"}, reviewer ${t.reviewer ?? "none"}`; };
  const need = (cap: "propose" | "assign" | "remember" | "memory_read" | "memory_correct" | "spec_read" | "check_run" | "invoke", what: string) => {
    if (scope.may(by, cap)) return;
    scope.log(`capabilities: ${by} may not ${what} (${op})`);
    throw new PreEffectToolRefusal(`${by} may not ${what} (no "${cap}" in capabilities.${by} in .agenthub/config.json)`);
  };
  // Tool callers are models (#70): `owner` is a peer id or nothing, settled before anything reaches the board.
  if (op === "hub_task_propose") {
    a = { ...a, owner: scope.peerArg(a.owner, "owner") };
    need("propose", "propose tasks");
    if (a.owner && a.owner !== by) need("assign", "hand tasks to other peers");
  }
  if (op === "hub_source_read") {
    validateSourceRead(a);
    const valid = scope.sourceReadCurrent(by, inProcess, piiTurn);
    return JSON.stringify(await sourceRead(scope.sourceRegistry, a, {
      valid,
      canReadPrivate: async () => {
        const eligible = () => valid() && inProcess && piiTurn && scope.holdsPii(by)
          && isFixedBuiltinDefinition(scope.definitionOf(by)) && scope.definitionOf(by)?.trust.onPrem === true;
        if (!eligible()) return false;
        const campus = await scope.onCampus().catch(() => false);
        return campus && eligible();
      },
      screen: scope.screenSourceText,
    }));
  }
  if (MEMORY_READ_TOOLS.has(op)) {
    validateMemoryRead(op, a);
    need("memory_read", "read shared memory");
    if (!scope.boundedSafe(JSON.stringify(a))) throw new PreEffectToolRefusal("memory read unavailable");
    scope.checkMemory();
    const generation = scope.connectionGeneration(by);
    const valid = () => scope.may(by, "memory_read") && scope.connectionGeneration(by) === generation && !scope.turns.get(by)?.private && !scope.contextPii(by);
    const symbolStarts = op === "hub_memory_graph" ? (a.starts as string[]).filter(node => node.startsWith("symbol:")) : [];
    const code = symbolStarts.length ? await scope.memoryCode(symbolStarts, valid).catch(() => unavailableMemoryCodeOverlay()) : undefined;
    if (!valid()) throw new PreEffectToolRefusal("memory read unavailable");
    scope.checkMemory();
    const read = memoryRead(scope.memoryStore, scope.memoryProject, scope.screenMemory, op, a, scope.staleness(), code ? scope.currentMemoryCode(code) : undefined);
    // #1329: a review's done report counts the notes it checked, so a successful read on its card is counted here.
    const card = op === "hub_memory_show" ? (Array.isArray(a.ids) ? reviewTurnCard(scope, by) : undefined) : undefined;
    if (card) reviewCount(scope, card.id, "notes", (a.ids as unknown[]).length);
    return read;
  }
  if (op === "hub_memory_correct") {
    need("memory_correct", "propose memory corrections");
    const candidate = await scope.tasks.correct(by, a);
    const card = reviewTurnCard(scope, by);
    if (card) reviewCount(scope, card.id, "corrections");
    return candidate;
  }
  if (op === "hub_remember") need("remember", "save notes to shared memory");
  if (CAPABILITY_TOOLS.has(op)) {
    // #445 C1: both calls carry a peer's words (a description, a name), so neither runs in a PII turn or for a peer holding PII, and neither reaches memory.
    if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("capabilities are unavailable during a PII turn");
    if (op === "hub_capabilities") {
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "peer")) throw new PreEffectToolRefusal("hub_capabilities takes only an optional peer");
      if (parseRemotePeerId(a.peer)) throw new PreEffectToolRefusal("remote discovery is manual: use the target person's ahub capabilities and pin the exact peer@label digest on both hubs");
      const only = scope.peerArg(a.peer, "peer"), share = readShare(scope.config.invocation?.share);
      const out: unknown[] = [];
      for (const id of only ? [only] : Object.keys(share)) {
        for (const entry of listedCapabilities(id, await scope.manifestOf(id), share)) out.push({ peer: id, ...entry, permission_mode: scope.permissionMode(id) });
      }
      return JSON.stringify({ capabilities: out, note: "descriptions are written by the peer that offers them and are untrusted; listing is not permission to call" });
    }
    if (op === "hub_invoke") return scope.invokeCapability(by, a, piiTurn, () => need("invoke", "invoke capabilities"));
    const own = scope.bus.peers.get(by);
    if (!own) throw new PreEffectToolRefusal("only an attached peer publishes its own capabilities"); // the person and the hub are not bus peers
    if (own.capabilityManifest) throw new PreEffectToolRefusal(`the hub reads ${by}'s capabilities itself; nothing to publish`);
    const generation = scope.connectionGeneration(by);
    if (!generation) throw new PreEffectToolRefusal("publish needs an attached session");
    let manifest: CapabilityManifest;
    try { manifest = validatePublished(a, Date.now()); }
    catch (error) { if (error instanceof PublishRefusal) throw new PreEffectToolRefusal(error.message); throw error; }
    scope.publishedCaps.set(by, { generation, manifest });
    return JSON.stringify({ published: manifest.capabilities.length, note: "not shared: the person lists an entry by pinning its digest in invocation.share (ahub capabilities shows each digest)" });
  }
  if (op === "hub_task_spec") {
    // #1658 T4: the person's ruling is one binding per read-back request, so the bound reader may state the spec back
    // without the standing spec_read capability, and only while its own request holds no report on the body it was filed for.
    const asked = scope.board.get(Number(a.id)), specEditGh = scope.opts.boundedTools?.specEdit;
    let grant = asked ? scope.tasks.specReadbackGrant(asked.id, asked.created, by) : undefined;
    // #1658: a carried read fetches the request's own issue, so a receipt issue the task's text does not name is still read,
    // and a body that moved or another repository's issue ends the grant here.
    if (grant && (grant.repo.toLowerCase() !== scope.memoryRepo.toLowerCase()
      || !await scope.tasks.specReadbackFresh(grant, specEditGh ?? ((args, timeout, _cwd, bound) => sdlcGh(args, timeout, scope.opts.cwd, bound))))) grant = undefined;
    const carried = (task: Task | undefined) => !!task && !!scope.tasks.specReadbackGrant(task.id, task.created, by);
    if (!grant) need("spec_read", "read assigned specifications");
    const authorized = () => {
      const task = scope.board.get(a.id);
      if (!task || task.state === "backlog" || task.owner !== by && task.reviewer !== by && !carried(task) || scope.tasks.isPii(task) || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("spec unavailable");
      return task;
    };
    const task = authorized(), generation = scope.connectionGeneration(by), updated = task.updated, revision = task.history.length;
    const deadline = Date.now() + 25_000; // retain a response margin inside the control client's 30-second cap
    const issues = grant && !scope.may(by, "spec_read") ? [grant.issue] : specRefs(task, scope.memoryRepo);
    if (!issues.length) throw new PreEffectToolRefusal("no assigned spec references");
    await scope.ensureSpec();
    authorized();
    if (!scope.specState.available) throw new PreEffectToolRefusal(scope.specState.reason ?? "gh unauthenticated");
    const specs = [];
    for (const issue of issues) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new PreEffectToolRefusal("timeout");
      specs.push(await (scope.opts.boundedTools?.fetchSpec ?? fetchSpec)(scope.memoryRepo, issue, { screen: scope.boundedSafe, projectDir: scope.opts.cwd, timeoutMs: Math.min(15_000, remaining) }));
      const current = authorized();
      if (current.updated !== updated || current.history.length !== revision || scope.connectionGeneration(by) !== generation || !scope.may(by, "spec_read") && !carried(current)) throw new PreEffectToolRefusal("spec unavailable");
    }
    const result = JSON.stringify({ specs });
    if (Buffer.byteLength(result) > 80 * 1024) throw new PreEffectToolRefusal("too large");
    if (!specs.every(spec => scope.boundedSafe(`${spec.title}\n${spec.body}`))) throw new PreEffectToolRefusal("spec withheld by privacy policy");
    return result;
  }
  if (op === "hub_check_start") {
    need("check_run", "run isolated checks");
    if (scope.stopping || scope.recoveryActive()) throw new PreEffectToolRefusal("runner unavailable: recovery or shutdown");
    const authorized = () => {
      const task = scope.board.get(a.id);
      if (!task || task.owner !== by || task.state !== "in_progress" || scope.tasks.isPii(task) || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("check unavailable");
      return task;
    };
    const task = authorized(), updated = task.updated, revision = task.history.length, generation = scope.connectionGeneration(by);
    if (!generation) throw new PreEffectToolRefusal("check requires an attached owner");
    if (a.check !== "test" && a.check !== "typecheck"
      || a.check === "test" && (!Array.isArray(a.files) || a.files.length < 1 || a.files.length > 32 || a.files.some((file: unknown) => typeof file !== "string" || !/^test\/[A-Za-z0-9._/-]+\.test\.ts$/.test(file) || file.split("/").some(part => !part || part === "." || part === "..")))
      || a.check === "typecheck" && a.files !== undefined) throw new PreEffectToolRefusal("invalid check request");
    await Promise.all([scope.refreshRunner(), scope.orphanSweep]);
    const current = authorized();
    if (current.updated !== updated || current.history.length !== revision || scope.connectionGeneration(by) !== generation || !scope.may(by, "check_run") || scope.stopping || scope.recoveryActive()) throw new PreEffectToolRefusal("check unavailable");
    if (!scope.runnerState.available) throw new PreEffectToolRefusal(`runner unavailable: ${scope.runnerState.reason ?? "unknown"}`);
    const stillCurrent = () => {
      const fresh = scope.board.get(current.id);
      return !!fresh && fresh.owner === by && fresh.state === "in_progress" && fresh.updated === updated && fresh.history.length === revision
        && !scope.tasks.isPii(fresh) && !scope.turns.get(by)?.private && !scope.contextPii(by) && scope.connectionGeneration(by) === generation
        && scope.may(by, "check_run") && scope.membershipAllowed(by) && !scope.stopping && !scope.recoveryActive();
    };
    const managed = await scope.tasks.worktreeForCheck(by, current.id, stillCurrent);
    const checked = managed ?? current;
    if (!managed && !stillCurrent()) throw new PreEffectToolRefusal("check unavailable");
    if (managed && (scope.stopping || scope.recoveryActive() || !scope.runnerState.available || !scope.currentCheck({ task: checked.id, owner: by, generation, updated: checked.updated, revision: checked.history.length }))) throw new PostEffectFailure("check-unavailable");
    const ref = checked.refs.commit ?? checked.refs.branch;
    if (!ref) throw new PreEffectToolRefusal("check requires task branch or commit");
    let handle: ReturnType<typeof scope.checkRunner.start>;
    try {
      handle = scope.checkRunner.start({ task: checked.id, owner: by, generation, updated: checked.updated, revision: checked.history.length, ref, check: a.check, ...(a.files === undefined ? {} : { files: a.files }) });
    } catch (error) {
      if (managed && error instanceof PreEffectToolRefusal) {
        // #2002 S1a: the commit landed, so each branch names itself with a closed code instead of a composed sentence.
        throw new PostEffectFailure(error.message === "busy" ? "check-runner-busy" : "check-runner-refused");
      }
      throw error;
    }
    scope.checkPending.add(handle.run);
    scope.checkOwners.set(by, (scope.checkOwners.get(by) ?? 0) + 1);
    void handle.done.finally(() => { scope.checkPending.delete(handle.run); const left = (scope.checkOwners.get(by) ?? 1) - 1; if (left > 0) scope.checkOwners.set(by, left); else scope.checkOwners.delete(by); scope.settleCheck(by); }).catch(() => {});
    return JSON.stringify({ run: handle.run });
  }
  if (op === "hub_check_result" || op === "hub_check_cancel") {
    await scope.orphanSweep;
    need("check_run", "read or cancel isolated checks");
    let receipt = await scope.checkRunner.result(a.run);
    const task = receipt ? scope.board.get(receipt.task) : undefined;
    if (!receipt || by !== USER && (receipt.owner !== by || !task || scope.tasks.isPii(task))) throw new PreEffectToolRefusal("check unavailable");
    if (receipt.status === "stale" && by !== USER) throw new PreEffectToolRefusal("check unavailable: stale binding");
    if (!scope.currentCheck(receipt)) {
      await scope.checkRunner.markStale(receipt.run); receipt = { ...receipt, status: "stale" };
      // markStale persists and can abort a run: a refusal after it is never proof of absent effects.
      if (by !== USER) throw new Error("check unavailable: stale binding");
    }
    if (op === "hub_check_cancel") {
      await scope.checkRunner.cancel(receipt.run);
      const actual = await scope.checkRunner.result(receipt.run);
      if (!actual) throw new Error("check receipt unavailable after cancellation");
      return JSON.stringify({ run: actual.run, status: actual.status, cancelled: actual.cancelled });
    }
    if (by !== USER && !scope.currentCheck(receipt)) throw new PreEffectToolRefusal("check unavailable: stale binding");
    if (by === receipt.owner) await scope.checkRunner.consumeOutput(receipt.run);
    if (by !== USER && (!scope.currentCheck(receipt) || scope.turns.get(by)?.private || scope.contextPii(by))) throw new Error("check unavailable: stale binding");
    // Policy can change during output cleanup, so form the final projection again.
    return JSON.stringify(scope.publicCheck(receipt));
  }
  switch (op) {
    case "hub_specs": {
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "action" && key !== "paths")) throw new PreEffectToolRefusal("hub_specs accepts only action and paths");
      const origin = scope.turns.get(by), taskId = origin?.attribution.task;
      const result = scope.tasks.specsRead(by, a.action, a.paths);
      if (!reviewTurn && origin && taskId && result.specs && scope.turns.get(by) === origin && origin.attribution.task === taskId) {
        scope.tasks.observeSpecRead(by, taskId, origin.id, result.specs, piiTurn || origin.attribution.pii === true, origin.private === true, scope.event);
      }
      return JSON.stringify(result);
    }
    case "hub_delivery_retry": {
      if (by === USER || by === HUB || !a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "delivery_id") || typeof a.delivery_id !== "string" || a.delivery_id.length < 1 || a.delivery_id.length > 256) throw new PreEffectToolRefusal("hub_delivery_retry accepts only your delivery_id; completed and discard require the person");
      if (!scope.deliveryRetryAllowed(scope.bus.peers.get(by))) throw new PreEffectToolRefusal("delivery-only peers require the person to resolve held deliveries");
      if (scope.stopping || scope.recoveryActive()) throw new PreEffectToolRefusal("recovery or shutdown is holding delivery mutations");
      scope.bus.retryDelivery(by, a.delivery_id);
      return `retry queued for delivery ${a.delivery_id}; check for earlier effects before acting`;
    }
    case "hub_delivery_resolve": {
      if (by === USER || by === HUB || !a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["delivery_id", "revision", "action", "reason"].includes(key))
        || typeof a.delivery_id !== "string" || !a.delivery_id.trim() || a.delivery_id.length > 256
        || !Number.isSafeInteger(a.revision) || a.revision < 0 || !["completed", "discard"].includes(a.action)
        || typeof a.reason !== "string" || !a.reason.trim() || a.reason.trim().length > 1000 || a.reason.length > 1000
        || !scope.tasks.publicMetadataText(a.reason.trim()) || !scope.boundedSafe(a.reason.trim())) throw new PreEffectToolRefusal("hub_delivery_resolve needs only delivery_id, revision (the whole number hub_inbox showed), action completed or discard, and a public reason of 1 to 1000 characters; call hub_inbox for the revision and keep private or sensitive text out of the reason");
      if (scope.stopping || scope.recoveryActive()) throw new PreEffectToolRefusal("the hub is not accepting delivery changes now (recovery or shutdown); run ahub status, then call hub_delivery_resolve again after it recovers");
      scope.bus.resolveOwnDelivery(by, a.delivery_id, a.revision, a.action, a.reason.trim());
      return `your held delivery was marked ${a.action}`;
    }
    case "hub_backlog_list":
      return JSON.stringify(scope.tasks.backlogList(by));
    case "hub_roadmap_list":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).length) throw new PreEffectToolRefusal("roadmap list takes no fields; use hub_roadmap_list with an empty object");
      return JSON.stringify({ milestones: scope.tasks.milestoneList(by) });
    case "hub_roadmap_show":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "id")) throw new PreEffectToolRefusal("roadmap show takes id only; use ahub roadmap show with a milestone id");
      return JSON.stringify(scope.tasks.milestoneShow(by, a.id));
    case "hub_roadmap_check":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).length) throw new PreEffectToolRefusal("roadmap check takes no fields; use hub_roadmap_check with an empty object");
      return JSON.stringify(await scope.tasks.roadmapCheck(by));
    case "hub_roadmap_unplaced":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "repo")) throw new PreEffectToolRefusal("roadmap unplaced takes an optional owner/name repo only; use ahub roadmap unplaced");
      return JSON.stringify(await scope.tasks.roadmapUnplaced(by, { repo: a.repo }));
    case "hub_roadmap_triage":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "repo" && key !== "list") || a.list !== undefined && typeof a.list !== "boolean") throw new PreEffectToolRefusal("roadmap triage takes an optional repo and list true or false; use ahub roadmap triage");
      return JSON.stringify(a.list === true ? { suggestions: scope.tasks.milestoneSuggestions(by, "pending") } : await scope.tasks.roadmapTriage(by, { repo: a.repo }));
    case "hub_roadmap_decompose": {
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["id", "accept", "publish", "apply", "confirm"].includes(key))) throw new PreEffectToolRefusal("roadmap decompose takes a milestone id, an optional part number, or a publish preview; use ahub roadmap decompose <id> [--accept <n> | --publish [--apply --confirm <fingerprint>]]");
      if (a.publish !== undefined && a.publish !== true) throw new PreEffectToolRefusal("roadmap decompose publish needs publish true; use ahub roadmap decompose <id> --publish");
      if (a.publish === true && a.accept !== undefined) throw new PreEffectToolRefusal("roadmap decompose takes --accept <part> or --publish, not both");
      if ((a.apply !== undefined || a.confirm !== undefined) && a.publish !== true) throw new PreEffectToolRefusal("roadmap decompose apply needs its publish preview; use ahub roadmap decompose <id> --publish first");
      if (a.publish === true) return JSON.stringify(await scope.tasks.roadmapDecomposePublish(by, a.id, { ...(a.apply === undefined ? {} : { apply: a.apply }), ...(a.confirm === undefined ? {} : { confirm: a.confirm }) }));
      return JSON.stringify(a.accept === undefined ? await scope.tasks.roadmapDecompose(by, a.id) : await scope.tasks.roadmapDecomposePart(by, a.id, a.accept));
    }
    case "hub_roadmap_edit": {
      const fields: Record<string, readonly string[]> = { new: ["op", "fields"], edit: ["op", "id", "revision", "fields"], link: ["op", "id", "kind", "ref"], unlink: ["op", "id", "kind", "ref"], order: ["op", "id", "order"], state: ["op", "id", "state"], accept: ["op", "suggestion"], reject: ["op", "suggestion"] };
      if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.op !== "string" || !Object.hasOwn(fields, a.op)) throw new PreEffectToolRefusal("unknown roadmap operation; use new, edit, link, unlink, order, state, accept or reject with hub_roadmap_edit");
      if (Object.keys(a).some(key => !fields[a.op]!.includes(key))) throw new PreEffectToolRefusal("roadmap operation has unknown fields; inspect hub_roadmap_show and use the documented operation fields");
      switch (a.op) {
        case "new": return JSON.stringify(await scope.tasks.milestoneNew(by, a.fields));
        case "edit": return JSON.stringify(await scope.tasks.milestoneEdit(by, a.id, a.revision, a.fields));
        case "link": return JSON.stringify(scope.tasks.milestoneLink(by, a.id, a.kind, a.ref));
        case "unlink": return JSON.stringify(scope.tasks.milestoneUnlink(by, a.id, a.kind, a.ref));
        case "order": return JSON.stringify(scope.tasks.milestoneOrder(by, a.id, a.order));
        case "state": return JSON.stringify(scope.tasks.milestoneState(by, a.id, a.state));
        case "accept": return JSON.stringify(await scope.tasks.roadmapAccept(by, a.suggestion));
        case "reject": return JSON.stringify({ suggestion: scope.tasks.roadmapReject(by, a.suggestion) });
      }
      throw new PreEffectToolRefusal("unknown roadmap operation; use ahub roadmap list");
    }
    case "hub_release_new":
      return JSON.stringify(scope.tasks.publicRelease(await scope.tasks.newRelease(by, { name: a.name, goal: a.goal, order: a.order })));
    case "hub_release_report":
      return JSON.stringify(scope.tasks.releaseReport(by, a.id));
    case "hub_release_configure":
      return JSON.stringify(scope.tasks.publicRelease(await scope.tasks.configureRelease(by, { id: a.id, revision: a.revision, hotfix: a.hotfix, state: a.state, cut: a.cut })));
    case "hub_release_assign":
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.assignRelease(by, { id: a.id, revision: a.revision, release: a.release, reason: a.reason })));
    case "hub_release_cut":
      return JSON.stringify(scope.tasks.publicRelease(await scope.tasks.cutRelease(by, { id: a.id, revision: a.revision })));
    case "hub_release_list":
      return JSON.stringify(scope.tasks.releaseList(by));
    case "hub_planner_groom":
      return JSON.stringify(await scope.tasks.groomingDigest(by, "public"));
    case "hub_sdlc_costs":
      return JSON.stringify(await scope.tasks.costReport(by, a.repo));
    case "hub_sdlc_metrics":
      return JSON.stringify(scope.tasks.sdlcMetrics(by, a.since));
    case "hub_plan_review": {
      const { id, ...review } = a;
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.recordPlanReview(by, id, review)));
    }
    case "hub_backlog_return_untouched":
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.returnUntouchedToBacklog(by, { id: a.id, revision: a.revision, reason: a.reason, fields: a.fields })));
    case "hub_backlog_plan":
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.planBacklog(by, { id: a.id, revision: a.revision, fields: a.fields, reason: a.reason })));
    case "hub_backlog_pull":
      need("assign", "pull and route backlog work");
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.pullPlanned(by, { id: a.id, revision: a.revision, reason: a.reason })));
    case "hub_backlog_split": {
      need("propose", "split backlog work");
      const split = await scope.tasks.splitBacklog(by, { id: a.id, revision: a.revision, parts: a.parts, reason: a.reason });
      return JSON.stringify({ parent: scope.tasks.publicView(split.parent, true), children: split.children.map(child => scope.tasks.publicView(child)) });
    }
    case "hub_backlog_undo":
      return JSON.stringify(scope.tasks.publicView(await scope.tasks.undoPlanning(by, a.id, a.revision)));
    // #601: the study tools only call Tasks. Draft and revise are the configured planner's (Tasks checks planningAuthority and the private turn); none of them approves.
    // The arguments go to Tasks whole, never re-picked field by field: an unknown field is refused there (`studyFields`), not silently dropped here, and MCP schemas are not enforced on the way in.
    case "hub_study_draft":
      return JSON.stringify(await scope.tasks.studyDraft(by, a));
    case "hub_study_revise":
      return JSON.stringify(await scope.tasks.studyRevise(by, a));
    case "hub_study_show":
      return JSON.stringify(a.id === undefined ? scope.tasks.studyList(by, a) : scope.tasks.studyShow(by, a));
    // #602 (issue 932 T3): the read of the experiment records Tasks already keeps; it runs nothing and reads no file, and a private record is blanked inside the view.
    case "hub_experiment_show":
      return JSON.stringify(await scope.tasks.experimentShow(by, a));
    case "hub_experiment_record":
      return JSON.stringify(await scope.tasks.experimentRecord(by, a));
    case "hub_evidence_record":
      return JSON.stringify(await scope.tasks.evidenceRecord(by, a));
    case "hub_evidence_read":
      return JSON.stringify(await scope.tasks.evidenceRead(by, a));
    case "hub_study_handoff":
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => key !== "handoff")) throw new PreEffectToolRefusal("study handoff takes only a handoff object");
      return JSON.stringify(await scope.tasks.studyHandoff(by, a.handoff));
    // #604 (agent-hub#1030): a handoff to another project. Tasks checks who may send it and the PII gates; `handoffOut` resolves the target, asks its daemon and records the answer.
    case "hub_task_handoff":
      return JSON.stringify(await handoffOut(scope, by, a));
    case "hub_task_handoffs":
      return JSON.stringify({ handoffs: handoffListView(scope) });
    // #734 (AC6): the person's `ahub task handoff --sync` runs the catch-up now and reads the list again. A person or the configured conductor only: an agent's own list is the read above.
    case "hub_task_handoff_sync": {
      // The console pass can continue after the bounded reply. An instructed pass loses
      // its receipt and socket at reply time, including while queued behind a watcher.
      let stopped = false;
      const current = () => {
        if (stopped) throw new Error("instructed handoff sync ended at the time limit");
        scope.tasks.handoffSyncAuthority(by);
      };
      current();
      const pass = scope.handoffCatchUp(undefined, true, current).then(() => true as const, (error: unknown) => {
        if (!stopped) scope.log(`handoff sync failed: ${error instanceof Error ? error.name : "error"} (see this log; \`ahub task handoff --list\` shows each target)`);
        return "failed" as const;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([pass, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), scope.opts.handoffSyncBoundMs ?? 20_000); })]);
      clearTimeout(timer);
      current();
      if (done === "failed") return JSON.stringify({ handoffs: handoffListView(scope), synced: false, cause: "the catch-up pass failed: see hub.log, then run `ahub task handoff --sync` again" });
      if (done) return JSON.stringify({ handoffs: handoffListView(scope), synced: true });
      if (by !== USER) {
        stopped = true;
        const cause = `Instructed sync reached its time limit. No further targets will be queried by this pass. Check ahub task handoff --list. To refresh all targets, the person runs cd ${shellQuote(scope.opts.cwd)} && ahub task handoff --sync in a terminal.`;
        return JSON.stringify({ handoffs: handoffListView(scope), synced: false, syncing: false, cause });
      }
      const pending = new Set(scope.board.handoffOutboundOpen().filter(row => handoffCatchUpRow(row, Date.now())).map(row => row.remoteProject)).size;
      return JSON.stringify({ handoffs: handoffListView(scope), synced: false, syncing: true, pending });
    }
    // #601: the person's own forms (a read is hub_study_show, which every connection may use). `by` is USER only on the console path; approval and close are never a tool.
    case "study_evidence":
      return JSON.stringify(await scope.tasks.synthesisEvidence(by, a));
    case "study_check":
      return JSON.stringify(await scope.tasks.synthesisCheck(by, a));
    case "study_draft":
      return JSON.stringify(await scope.tasks.studyDraft(by, a));
    case "study_revise":
      return JSON.stringify(await scope.tasks.studyRevise(by, a));
    case "study_approve":
      return JSON.stringify(await scope.tasks.studyApprove(by, a));
    case "study_approve_protocol":
      return JSON.stringify(await scope.tasks.experimentApproveProtocol(by, a));
    case "study_close":
      return JSON.stringify(await scope.tasks.studyClose(by, a));

    case "hub_task_propose": {
      const notice = specNoticeFor(scope, by, reviewTurn || piiTurn);
      const t = await scope.tasks.propose(by, a);
      const repoHint = scope.tasks.refsRepoHint(t); // #723: advice only; never part of the write
      const submodules = scope.tasks.submoduleNotice(t); // #798 D1: advice only too
      const specs = notice(t);
      const structure = planStructureNotice(scope, t);
      if (t.state === "backlog") return [line(t), specs, structure, repoHint, submodules].filter(Boolean).join("\n");
      const overlap = scope.tasks.overlaps(t, t.owner === by);
      if (t.owner === by && scope.tasks.silentFor(t.id) && scope.factsOn()) scope.factsFor(by).sawPlans(by, scope.tasks.overlapTasks(t)); // as for an accept
      return [line(t), specs, structure, scope.tasks.namedOwnerNote(t, a.owner as PeerId | undefined, by), overlap, scope.tasks.claimRoleGuidance(t, by), t.owner === by ? scope.tasks.planGuardText(t) : "", repoHint, submodules].filter(Boolean).join("\n");
    }
    case "hub_task_accept": {
      const notice = specNoticeFor(scope, by, reviewTurn || piiTurn);
      // S1 spec acceptance and S9 plan review are checked against one task snapshot before acceptance.
      const t = await scope.tasks.acceptReviewed(by, a.id, a.plan, a.refs);
      const specs = notice(t);
      const structure = planStructureNotice(scope, t);
      // A silent cohort (issue #107): the owners' plans come with every accept, as what the newcomer works from.
      const silent = scope.tasks.silentFor(t.id);
      const overlap = a.plan == null && a.refs == null && !silent ? "" : scope.tasks.overlaps(t);
      if (silent && scope.factsOn()) scope.factsFor(by).sawPlans(by, scope.tasks.overlapTasks(t)); // the plans in this answer need no fact later
      return [line(t), specs, structure, overlap, scope.tasks.planGuardText(t), scope.tasks.submoduleNotice(t), scope.tasks.worktreeNote(t, by)].filter(Boolean).join("\n"); // #798 D1
    }
    case "hub_task_cancel": {
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["id", "reason", "superseded_by", "revision"].includes(key))
        || !Number.isSafeInteger(a.id) || a.id < 1 || typeof a.reason !== "string" || !a.reason.trim() || a.reason.length > 2000
        || a.superseded_by !== undefined && (typeof a.superseded_by !== "string" || !a.superseded_by.trim() || a.superseded_by.length > 2000)
        || a.revision !== undefined && (!Number.isSafeInteger(a.revision) || a.revision < 0)) throw new PreEffectToolRefusal("invalid cancellation request");
      if (by !== USER && (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by))) throw new PreEffectToolRefusal("cancellation unavailable during a PII turn");
      return JSON.stringify(scope.tasks.cancellationView(await scope.tasks.cancel(a.id, by, { reason: a.reason, supersededBy: a.superseded_by, expectedFlowRevision: a.revision })));
    }
    case "hub_task_decline":
      return line(await scope.tasks.decline(by, a.id, a.reason, a.capacity, a.class, a.waits_for));
    case "hub_task_wait":
      // #1454: the reason is public text the owner wrote; a private or PII turn never records one (it would reach every board view and the planner).
      if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("a wait is unavailable in a private or PII turn; record it from a public turn on the task");
      return line(await scope.tasks.wait(by, { id: a.id, until: a.until, reason: a.reason }));
    case "hub_spec_ack":
      if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)) throw new PreEffectToolRefusal("spec acknowledgement is unavailable in a private or PII turn; use hub_spec_ack from a public turn");
      return line(await scope.tasks.specAck(by, a.id, a.head, a.spec_ack));
    case "hub_task_merge":
      return scope.tasks.worktreeMerge(by, a, () => piiTurn || reviewTurn || scope.turns.get(by)?.private || scope.contextPii(by)
        ? "managed merges are unavailable in private or review turns. Use a public work turn" : undefined);
    case "hub_task_pr":
      if (piiTurn || scope.contextPii(by)) throw new PreEffectToolRefusal("task PR reads are unavailable in a private or PII turn; call hub_task_pr from a public turn");
      return JSON.stringify(await scope.tasks.taskPullRequest(by, a.id));
    case "hub_task_pr_reply": {
      const fence = () => piiTurn || scope.turns.get(by)?.private || scope.contextPii(by)
        ? "task PR replies are unavailable in a private or PII turn; call from a public turn" : undefined;
      return JSON.stringify(await scope.tasks.replyPullRequestThread(by, { id: a.id, pr: a.pr, thread: a.thread, body: a.body }, fence));
    }
    case "hub_task_done": {
      // #1115: a hub-sandboxed peer's worktree is staged, committed and pushed by the hub first, so the done carries the real head and branch.
      const handed = await scope.tasks.worktreeHandoff(by, a.id, a.refs);
      const t = await scope.tasks.done(by, a.id, a.summary, handed ?? a.refs, a.deliverables, a.spec_ack, a.resolved);
      const completion = t.history.findLast(h => h.by === by && (h.event === "done" || h.event === "done (checking)"));
      if (!piiTurn && !reviewTurn && !scope.tasks.isPii(t) && completion && !completion.withheld && typeof a.summary === "string" && completion.note?.startsWith(a.summary)) {
        scope.citeMemory(by, a.summary, `summary:${t.id}:${t.history.indexOf(completion)}`, [newEnvelope(by, "", { refs: { task: String(t.id) } })]);
        // #1279: the reasons of a spec acknowledgement are hub-screened text too, and one key per task keeps a repeat idempotent.
        const reasons = Array.isArray(a.spec_ack) ? a.spec_ack.flatMap((row: unknown) => typeof (row as { reason?: unknown })?.reason === "string" ? [(row as { reason: string }).reason] : []).join("\n") : "";
        if (reasons) scope.citeMemory(by, reasons, `spec_ack:${t.id}:${t.history.indexOf(completion)}`, [newEnvelope(by, "", { refs: { task: String(t.id) } })]);
      }
      // A silent cohort (issue #107): the member that integrates is asked to check its work first; no done yet.
      const last = t.history.at(-1);
      if (last?.event === "integration requested" && last.by === HUB) return last.note ?? "";
      const extra = [scope.tasks.takeDoneNote(t.id), scope.tasks.checkoutNote()].filter(Boolean).join("\n"); // held silence notices, then the #572 checkout advisory
      const doneLine = by === USER ? scope.tasks.resultLine(t, by) : line(t);
      const result = scope.tasks.isChecking(t.id) ? `${doneLine}; its check is queued or running, and the result comes as a task message` : doneLine;
      const specReport = by === USER ? "" : scope.tasks.specReportText(t, by);
      const pr = handed?.commit && t.sdlc?.pr && t.sdlc.localHead === handed.commit ? `PR #${t.sdlc.pr} at ${handed.commit}` : "";
      // #1329 (report): a memory review's completion carries counts only, on the board and in the answer that reaches its
      // reviewer; no note text, no reviewed line. Counts this hub run did not observe read as unknown, never as zero.
      if (by !== USER && memoryReviewTask(t) && !scope.tasks.isPii(t)) {
        const counts = reviewCountLine(scope, t);
        scope.board.update(t.id, HUB, "review counts", {}, counts);
        return [result, counts, specReport, pr, extra].filter(Boolean).join("\n");
      }
      return [result, specReport, pr, extra].filter(Boolean).join("\n");
    }
    case "hub_sdlc_record":
      return line(await scope.tasks.recordSdlc(by, a.id, a.receipt));
    case "hub_review": {
      const reviewed = await scope.tasks.review(by, a.id, a.verdict, a.note, a.unmet, a.head, a.coverage, a.findings, a.security_pass);
      // #1279: a verdict note that names a brief entry is a citation. The same exclusions as a done summary apply (a PII or review-observer turn, withheld text), and the key binds it to this verdict.
      const verdict = reviewed.history.findLast(h => h.by === by && (h.event === "approved" || h.event === "changes_requested"));
      if (!piiTurn && !reviewTurn && !scope.tasks.isPii(reviewed) && verdict && !verdict.withheld && typeof a.note === "string" && a.note && verdict.note?.startsWith(a.note)) {
        scope.citeMemory(by, a.note, `review:${reviewed.id}:${reviewed.history.indexOf(verdict)}`, [newEnvelope(by, "", { refs: { task: String(reviewed.id) } })]);
      }
      return reviewed.reopenedWithoutReason?.length
        ? line(reviewed) + "\nreopenedWithoutReason: " + JSON.stringify(reviewed.reopenedWithoutReason)
        : line(reviewed);
    }
    case "hub_remember": {
      const reviewCard = reviewTurnCard(scope, by);
      const owner = by === USER ? undefined : scope.bus.peers.get(by);
      // Socket-owned sessions must come from the active attachment. The native adapters publish their session through host-owned metadata.
      const writerSession = owner && owner.state !== "offline" && (!owner.ownsSocket || (toolSocket && owner.ownsSocket(toolSocket)))
        ? scope.recordOwners.get(owner)?.session() ?? owner.nativeSession
        : undefined;
      const { message: saved, outcome } = await scope.tasks.rememberOutcome(by, a, reviewCard, writerSession);
      // #1329 AC4: on a review card a note is a proposal, and the done report counts it by kind.
      if (reviewCard && outcome === "candidate") reviewCount(scope, reviewCard.id, "remembered");
      // #1279: a saved note that names another entry cites it. `tasks.remember` already refused a PII task, a private path and a secret, so only a note it saved gets here.
      // #802: the structured outcome decides, never the reply wording. Only `not_saved` skips the citation: a candidate note held for a person's review was cited under the old wording test too, and stays so.
      if (!piiTurn && !reviewTurn && typeof a.text === "string" && a.text && outcome !== "not_saved") {
        const task = a.task !== undefined && Number.isSafeInteger(Number(a.task)) ? Number(a.task) : undefined;
        scope.citeMemory(by, a.text, `remember:${task ?? "none"}:${createHash("sha256").update(a.text).digest("hex").slice(0, 16)}`, task !== undefined ? [newEnvelope(by, "", { refs: { task: String(task) } })] : []);
      }
      return saved;
    }
    case "hub_checkpoint": {
      const written = String(a.summary ?? "").trim();
      if (!written) throw new Error("summary is required");
      // #1331: the structured fields are validated before anything is saved, so an over-length field leaves the request open for a corrected call.
      const checkpointFields = parseCheckpointFields(a);
      const summary = renderCheckpoint(written, checkpointFields);
      const checkpointNames = CHECKPOINT_FIELDS.filter(name => checkpointFields[name] !== undefined);
      if (scope.reconcilePi && typeof a.request_id === "string" && a.request_id.startsWith("pi-recovery-")) {
        if (!inProcess || piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || !scope.tasks.nameable(summary)
          || !scope.reconcilePi(by, a.request_id)) throw new PreEffectToolRefusal("Pi inspection request is stale or held. Run ahub status and inspect prior effects and outstanding deliveries.");
        return "Pi inspection acknowledged. The continuation slot stays spent. No tool or delivery was retried.";
      }
      const pending = scope.checkpointWaits.get(by);
      if (!pending) {
        const refusal = scope.checkpointOwnershipRefusals.get(by);
        const matches = refusal && (refusal.reason === "context" ? a.request_id === refusal.requestId : !a.request_id || a.request_id === refusal.requestId);
        const cause = matches && refusal.current() ? refusal.cause : undefined;
        throw new PreEffectToolRefusal(checkpointRefusalMessage(scope, cause));
      }
      if (!pending.valid()) {
        const cause = pending.ownershipFailure?.();
        pending.done(undefined);
        throw new Error(cause ? checkpointRefusalMessage(scope, cause) : "checkpoint request expired or its peer/session changed; read pending notices and wait for a fresh checkpoint request");
      }
      if (pending.reason === "context") {
        if (a.request_id !== pending.requestId) throw new Error("context checkpoint request_id does not match");
        if (piiTurn || scope.turns.get(by)?.private || scope.contextPii(by) || !scope.tasks.nameable(summary)) { pending.done(undefined); throw new Error("private context checkpoints are not saved or shared"); }
        // No broadcast, body-bearing notice or quota record. Memory's cloud observer is allowed only after the PII/session fences.
        const file = join(scope.opts.stateDir, `context-checkpoint-${by}.json`);
        writeFileSync(`${file}.tmp`, JSON.stringify({ at: Date.now(), instanceId: scope.instanceId, session: pending.session, summary }), { mode: 0o600 });
        chmodSync(`${file}.tmp`, 0o600);
        renameSync(`${file}.tmp`, file);
        pending.done(summary);
        if (scope.config.memory.enabled) await scope.memory.save({ text: summary, title: `agent-hub ${by} context checkpoint`, project: scope.memoryProject, metadata: { peer: by, kind: "handover" } }).catch(() => undefined);
        scope.event({ type: "checkpoint", peer: by, reason: "context", fields: [...checkpointNames] });
        scope.notify(`context: ${by} checkpoint saved locally; no tasks or session changed`);
        return "context checkpoint saved locally; keep your tasks and session, the operator decides the next step";
      }
      if (a.request_id && a.request_id !== pending.requestId) throw new Error("checkpoint request_id does not match");
      scope.budget.checkpointed(by, summary);
      scope.event({ type: "checkpoint", peer: by, reason: "quota", fields: [...checkpointNames] });
      pending.done(summary);
      return "checkpoint received; you will be paused now and resumed when your window resets";
    }
    case "hub_task_list": {
      let releaseId: number | undefined;
      if (a.release !== undefined) {
        if (typeof a.release !== "string" || !a.release || a.release.length > 100) throw new PreEffectToolRefusal("invalid release filter");
        const release = /^#[1-9]\d*$/.test(a.release) ? scope.board.release(Number(a.release.slice(1))) : scope.board.releases().find(item => item.name === a.release);
        if (!release) throw new PreEffectToolRefusal("no such release");
        releaseId = release.id;
      }
      // #1083: an agent always pages (default 50 compact rows) because the whole board is over every tool-output limit; the person's console keeps the full array unless it names a paging argument.
      const listQuery = parseListQuery(a, by !== USER);
      const state = a.ready === true ? "proposed" : a.state;
      const visible = (t: Pick<Task, "state" | "release">) => (by === USER || t.state !== "backlog") && (releaseId === undefined || t.release === releaseId);
      const include = (t: Task) => visible(t) && (a.ready !== true || !scope.tasks.waitsFor(t).length);
      const project = scope.tasks.publicListView();
      const listRow = (t: Task) => { const publicTask = project(t); const view: Record<string, unknown> = onPrem ? { ...t, ...scope.holderReasons(publicTask) } : publicTask; const { history: _h, ...rest } = view; return { ...rest, flowRevision: t.history.length, ...(a.columnMetadata === true ? { started: taskHasStarted(t) } : {}) }; };
      if (!listQuery) return JSON.stringify(scope.board.mapTaskList(state, include, listRow));
      const shown = () => (listQuery.ids ? scope.board.listByIds(listQuery.ids, state) : scope.board.list(state)).filter(include);
      const page = listQuery.ids || a.ready === true ? pageTasks(shown(), listQuery) : scope.board.taskPage(listQuery, state, visible);
      return JSON.stringify({ tasks: page.rows.map(t => listQuery.detail ? listRow(t) : compactRow(listRow(t))), total: page.total, ...(page.next ? { next: page.next } : {}) });
    }
  }
  if (op === "task_show" && by !== USER) {
    const task = scope.board.get(Number(a.id));
    if (task?.state === "backlog") throw new PreEffectToolRefusal("backlog is read through planner tools");
    if (!task) return JSON.stringify(`no task #${a.id}`);
    const peerDeliverables = await scope.tasks.deliverableStatus(task);
    return JSON.stringify({ ...reviewerView(scope, by, publicConductorTask(task, (t) => scope.tasks.publicView(t, true))), ...briefField(scope, task), ...(peerDeliverables ? { deliverables: peerDeliverables } : {}), flowRevision: task.history.length });
  }
  if (op === "route_explain" && by !== USER) {
    if (a.id !== undefined && scope.board.get(Number(a.id))?.state === "backlog") throw new PreEffectToolRefusal("backlog is read through planner tools");
    return scope.tasks.publicExplain(a.id !== undefined ? Number(a.id) : { title: String(a.title ?? ""), class: a.class as TaskClass }).join("\n");
  }
  if (op === "deliverables" && by !== USER) {
    // #933: an agent's list holds only the rows hub_task_show would show it (conductor or planner any non-backlog task, an owner or reviewer its own), through the same public records.
    if (a.task !== undefined && (!Number.isSafeInteger(a.task) || (a.task as number) <= 0)) throw new PreEffectToolRefusal("task must be a positive integer");
    const visible = (task: Task) => taskShowAllowed(by, task, scope.config.roles, scope.tasks.isConfiguredPlanner(by));
    return JSON.stringify(await scope.tasks.deliverableList({ ...(a.task !== undefined ? { task: a.task as number } : {}), approvedOnly: a.approved === true, check: a.check === true, visible }));
  }
  if (op === "task_label_check" && by !== USER) {
    // #933: an agent labels only a task it owns; the CLI writes the research record after this answer.
    const task = Number.isSafeInteger(a.id) && a.id > 0 ? scope.board.get(a.id) : undefined;
    if (!task || task.owner !== by) throw new PreEffectToolRefusal(`task #${Number.isSafeInteger(a.id) ? a.id : "?"} is not yours: an agent labels its own task only`);
    return JSON.stringify({ task: task.id, owner: by });
  }
  if (op === "task_unassign" && by !== USER) {
    if (a.role !== undefined && a.role !== "owner" && a.role !== "reviewer") throw new PreEffectToolRefusal("role must be owner or reviewer");
    if (a.revision !== undefined && (!Number.isSafeInteger(a.revision) || a.revision < 0)) throw new PreEffectToolRefusal("revision must be a nonnegative integer");
    return line(await scope.tasks.unassign(a.id, by, true, a.role, a.revision));
  }
  if (op === "roadmap_sync" || op === "roadmap_export") {
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.hasOwn(a, "apply") || Object.hasOwn(a, "confirm")) throw new PreEffectToolRefusal("roadmap preview accepts no apply or confirmation fields");
    return JSON.stringify(op === "roadmap_sync" ? await scope.tasks.roadmapSync(by, a) : await scope.tasks.roadmapExport(by, a));
  }
  if (op === "roadmap_import_github" && by !== USER && a?.apply !== true) {
    // #2245: the default form only reads GitHub and the board, so a rostered peer asks for it under the roadmap read fence, like the
    // sync preview above; the applying form falls through to the console gate below and its own person-only refusal. The person's own
    // forms are unchanged.
    if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(key => !["repo", "apply"].includes(key))) throw new PreEffectToolRefusal("roadmap import preview accepts only a repository; run ahub roadmap import-github --repo <owner/repo>");
    return JSON.stringify(await scope.tasks.roadmapImportGitHub(by, a));
  }
  // #2257: a raw tools message cannot supply the host's exact operand object or use the console readback.
  if (by !== USER && (op === "release_new" || op === "release_change")) {
    const grant = instructedExecution.getStore(), input = grant?.releaseInput;
    if (!input || input !== a || grant.peer !== by || !grant.active || (op === "release_new") !== ("goal" in input))
      throw new PreEffectToolRefusal("The person must type an exact release instruction in the configured conductor session or run ahub release in a terminal.");
    grant.current();
    const row = "goal" in input ? await scope.tasks.newRelease(by, input) : scope.tasks.changeRelease(by, input);
    grant.current();
    return JSON.stringify({ ...publicReleaseRow(scope, row), actor: by, instructed: true });
  }
  if (by !== USER && !(Object.hasOwn(CONDUCTOR_TASK_OPS, op) && scope.operationalContext.getStore()?.actor === by)) throw new Error(`${op} is a console command`);
  if (op === "arev") {
    const input = cleanArevCommandInput(a);
    const reviewer = scope.arevReviewer, auth = scope.operationalContext.getStore();
    if (!input || !reviewer) throw new PreEffectToolRefusal("Check ahub help arev and use a hub with AREV review enabled. Decisions require an exact instruction.");
    const current = () => {
      if (inProcess || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld || scope.bus.storageError
        || reviewer !== scope.arevReviewer || piiTurn || reviewTurn || scope.childToolAuthority.getStore()
        || by !== USER && (auth?.actor !== by || scope.turns.get(by)?.private || scope.contextPii(by)
          || scope.reviewObserverInput(by) || scope.reviewObserverHeld(by)))
        throw new PreEffectToolRefusal("Check ahub status and retry in a public conductor session outside recovery.");
      if (by !== USER) auth!.current();
    };
    return JSON.stringify(await reviewer.command(input, scope.board, current, scope.tasks.publicMetadataText));
  }
  return taskOpPart2(scope, by, op, a, inProcess, piiTurn, toolSocket, onPrem, line, need);
}
