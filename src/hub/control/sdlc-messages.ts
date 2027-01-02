// #1830 S2c: the `sdlc` control message moved out of onMessage, with the public-read helpers only it uses.
import { discoverInitChecks } from "../../cli/init-required-checks.ts";
import { parseReleaseGuardArgv, parseReleasePushUpdates } from "../../cli/sdlc-release-guard.ts";
import { VERSION } from "../../version.ts";
import type { Task } from "../board.ts";
import { conductorPeer } from "../conductor.ts";
import { CONVERSATION_ROUTE, USER, sanitize } from "../envelope.ts";
import { DepartureGrantEnded } from "../plan-departure.ts";
import { hubGitSync } from "../git.ts";
import { runSdlcCheck } from "../sdlc-check.ts";
import { requiredChecksFor } from "../sdlc-merge.ts";
import { releaseAuthorizationError } from "../sdlc-release-authorization.ts";
import { PERSON_STEP_ROUTE, PERSON_STEP_RUN, PERSON_STEP_TOOLS } from "../sdlc-person-step.ts";
import { planSdlcSync } from "../sdlc-sync.ts";
import { loadSdlc, readSpecEdit, sdlcGh } from "../sdlc.ts";
import type { SdlcGh } from "../sdlc.ts";
import { readbackAcceptField } from "../spec-readback.ts";
import { githubOriginRepository } from "../task-repository.ts";
import { isGitHubRepository } from "../spec-read.ts";
import { shellQuote } from "../../primitives.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ControlMessage, DaemonScope } from "./scope.ts";

function publicDeliveryQueue(scope: DaemonScope, report: Awaited<ReturnType<typeof scope.tasks.deliveryQueue>>) {
  const privateTasks = scope.board.list().filter(task => scope.tasks.isPii(task));
  const privateIds = new Set(privateTasks.map(task => task.id));
  const privatePrs = new Set([...report.rows.filter(row => row.private).map(row => row.pr), ...privateTasks.filter(task => task.sdlc?.repo?.toLowerCase() === report.repo.toLowerCase()).flatMap(task => task.sdlc?.pr ? [task.sdlc.pr] : [])]);
  const mixed = privatePrs.size > 0;
  // ponytail: mixed private repositories expose no dependency/readiness evidence. A typed per-dependency privacy projection can restore independent evidence later.
  return scope.publicReadValue({ repo: report.repo, complete: report.complete && !mixed, truncated: report.truncated,
    rows: report.rows.map(row => row.private || privatePrs.has(row.pr) ? { private: true, ready: false, tasks: [], after: [], blockers: ["private lifecycle evidence unavailable"] }
      : mixed ? { pr: row.pr, tasks: row.tasks.filter(id => !privateIds.has(id)), ready: false, after: [], blockers: ["private dependency evidence unavailable"] }
      : { pr: row.pr, tasks: row.tasks, head: row.head, ready: row.ready, blockers: row.blockers, after: row.after,
        ...(row.findings ? { findings: row.findings } : {}), ...(row.planConformance ? { planConformance: row.planConformance } : {}), ...(row.testIntegrity ? { testIntegrity: row.testIntegrity } : {}), ...(row.evalGate ? { evalGate: row.evalGate } : {}), ...(row.securityPass ? { securityPass: row.securityPass } : {}) }),
    order: mixed ? [] : report.order, ...(report.unordered ? { unordered: mixed ? [] : report.unordered } : {}), conflicts: mixed ? [] : report.conflicts });
}
/** A public read may use host GitHub authentication only for this project's current public scope. */
function publicDeliveryRepository(scope: DaemonScope, repo: unknown): repo is string {
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.startsWith("-") || !scope.tasks.publicMetadataText(repo)) return false;
  const identity = repo.toLowerCase();
  return Object.keys(scope.lifecycleConfig.repos ?? {}).some(key => key.toLowerCase() === identity)
    || scope.board.list().some(task => !scope.tasks.isPii(task) && task.external?.repo.toLowerCase() === identity)
    || githubOriginRepository(scope.opts.cwd) === identity;
}
function publicReadPrivacy(scope: DaemonScope) { return JSON.stringify(scope.board.list().map(task => [task.id, scope.tasks.isPii(task), task.history.length])); }
// sdlc
export function sdlcMessage(scope: DaemonScope, m: ControlMessage): void {
  const { sock, c, msg, reply } = m;
  {
    if (msg.op === "release-guard" || msg.op === "release-guard-hook") {
      if (c.role !== "console" && c.role !== "tools" && c.role !== "peer" || c.peer && (!!scope.turns.get(c.peer)?.private || scope.contextPii(c.peer))) return void reply({ ok: false, error: "release guard unavailable for this caller" });
      if (msg.op === "release-guard") {
        const parsed = parseReleaseGuardArgv(msg.argv);
        if (!parsed.ok) return void reply({ ok: false, error: parsed.reason });
        void scope.releaseAuthorizations.guardRequest(parsed.request).then(reply, () => reply({ ok: false, error: "release guard evidence unavailable" }));
      } else {
        const parsed = parseReleasePushUpdates(msg.remoteName, msg.remoteUrl, msg.stdin);
        if (!parsed.ok) return void reply({ ok: false, error: parsed.reason });
        reply(scope.releaseAuthorizations.guardPush(parsed.remoteName, parsed.remoteUrl, parsed.updates));
      }
      return;
    }
    if (msg.op === "adopt-merge") {
      const asker = c.role === "console" ? USER : c.role === "tools" && c.peer ? c.peer : undefined;
      if (!asker) return void reply({ ok: false, error: "only the person or the current configured conductor may adopt a merge; ask the person to run ahub sdlc adopt-merge" });
      let actorCurrent: () => void;
      const externalOwner = c.externalOwner;
      try {
        const sessionCurrent = c.role === "console" ? () => {
          if (sock.data !== c || sock.readyState !== WebSocket.OPEN || c.role !== "console") throw new Error("person session changed");
        } : scope.operationalCurrent(sock);
        actorCurrent = () => {
          sessionCurrent();
          if (externalOwner && !scope.currentExternalTools(c, true)) throw new Error("actor execution root changed");
          sessionCurrent(); // A fresh execution-root probe can service callbacks before it returns.
          if (c.peer !== (asker === USER ? undefined : asker) || c.externalOwner !== externalOwner) throw new Error("actor session changed");
        };
        actorCurrent();
      }
      catch { return void reply({ ok: false, error: "current person or configured conductor session unavailable; reconnect the conductor or ask the person to run ahub sdlc adopt-merge" }); }
      const fence = () => {
        try { actorCurrent(); } catch { return "person or conductor session changed; reconnect and retry ahub sdlc adopt-merge"; }
        return scope.recoveryActive() || scope.stopping || c.peer && scope.turns.get(c.peer)?.private ? "recovery, shutdown or a private turn holds adoption; retry ahub sdlc adopt-merge after it ends" : undefined;
      };
      scope.taskOpsInFlight++;
      void scope.tasks.adoptMerge(asker, msg.id, msg.pr, fence).then(
        result => reply({ ok: true, ...result }),
        (error: Error) => reply({ ok: false, error: sanitize(error.message) }),
      ).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    if (msg.op === "survey-start" || msg.op === "survey-show") {
      if (Object.keys(msg).some(key => !["t", "rid", "op", "focus", "id"].includes(key))) return void reply({ ok: false, error: "survey accepts only its task id or focus; remove unknown fields" });
      const asker = c.role === "console" ? USER : c.role === "tools" && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
      if (!asker) return void reply({ ok: false, error: "only the person or current configured conductor may start or show advisor surveys" });
      const externalOwner = c.externalOwner;
      const sessionCurrent = c.role === "console" ? () => { if (sock.data !== c || sock.readyState !== WebSocket.OPEN || c.role !== "console") throw new Error("person session changed"); } : scope.operationalCurrent(sock);
      const fence = () => {
        try {
          sessionCurrent();
          if (externalOwner && !scope.currentExternalTools(c, true)) return "survey execution root changed; reconnect and retry";
          sessionCurrent();
          if (c.peer !== (asker === USER ? undefined : asker) || c.externalOwner !== externalOwner || c.toolsOwner) return "survey actor changed; reconnect and retry";
          if (c.peer && (scope.turns.get(c.peer)?.private || scope.contextPii(c.peer))) return "survey unavailable during private input";
          return scope.recoveryActive() || scope.stopping ? "recovery or shutdown holds survey writes; retry after release" : undefined;
        } catch { return "survey person or conductor session changed; reconnect and retry"; }
      };
      const refusal = fence(); if (refusal) return void reply({ ok: false, error: refusal });
      if (msg.op === "survey-show") {
        try { return void reply({ ok: true, survey: scope.tasks.surveyShow(asker, msg.id) }); }
        catch (error) { return void reply({ ok: false, error: sanitize(error instanceof Error ? error.message : "survey read unavailable").slice(0, 300) }); }
      }
      scope.taskOpsInFlight++;
      void scope.tasks.surveyStart(asker, { focus: msg.focus }, fence).then(result => reply({ ok: true, ...result }),
        (error: Error) => reply({ ok: false, error: sanitize(error.message).slice(0, 300) })).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    if (msg.op === "readback-start" || msg.op === "readback-show") {
      // #1658: the person or the current conductor starts and reads a spec read-back; every request gets a reply.
      if (Object.keys(msg).some(key => !["t", "rid", "op", "id"].includes(key))) return void reply({ ok: false, error: "a read-back accepts only its task id; remove unknown fields" });
      const asker = c.role === "console" ? USER : c.role === "tools" && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
      if (!asker) return void reply({ ok: false, error: "only the person or the current configured conductor may use spec read-backs; ask the person to run ahub sdlc readback start" });
      const externalOwner = c.externalOwner;
      const sessionCurrent = c.role === "console" ? () => { if (sock.data !== c || sock.readyState !== WebSocket.OPEN || c.role !== "console") throw new Error("person session changed"); } : scope.operationalCurrent(sock);
      const fence = () => {
        try {
          sessionCurrent();
          if (externalOwner && !scope.currentExternalTools(c, true)) return "read-back execution root changed; reconnect and retry";
          sessionCurrent();
          if (c.peer !== (asker === USER ? undefined : asker) || c.externalOwner !== externalOwner || c.toolsOwner) return "read-back actor changed; reconnect and retry";
          if (c.peer && (scope.turns.get(c.peer)?.private || scope.contextPii(c.peer))) return "read-back unavailable during private input";
          return scope.recoveryActive() || scope.stopping ? "recovery or shutdown holds read-back writes; retry after release" : undefined;
        } catch { return "read-back person or conductor session changed; reconnect and retry"; }
      };
      const refusal = fence(); if (refusal) return void reply({ ok: false, error: refusal });
      if (msg.op === "readback-show") {
        try { return void reply({ ok: true, readback: scope.tasks.specReadbackShow(asker, msg.id) }); }
        catch (error) { return void reply({ ok: false, error: sanitize(error instanceof Error ? error.message : "read-back read unavailable").slice(0, 300) }); }
      }
      scope.taskOpsInFlight++;
      void scope.tasks.specReadbackStart(asker, msg.id, fence).then(result => reply({ ok: true, ...result }),
        (error: Error) => reply({ ok: false, error: sanitize(error.message).slice(0, 300) })).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    if (msg.op === "audit-start" || msg.op === "audit-show") {
      // #1403 A4: the person or the one configured conductor starts and reads a security audit. Every request gets a reply, a refusal included.
      const asker = c.role === "console" ? USER : c.role === "tools" && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
      if (!asker) return void reply({ ok: false, error: "only the console user or the configured conductor may use security audits; ask the person to run ahub sdlc audit" });
      if (msg.op === "audit-show") {
        try { return void reply({ ok: true, audit: scope.tasks.auditShow(asker, msg.id) ?? null }); }
        catch (error) { return void reply({ ok: false, error: sanitize(error instanceof Error ? error.message : "audit readback unavailable").slice(0, 300) }); }
      }
      if (scope.recoveryActive() || scope.stopping) return void reply({ ok: false, error: "recovery or shutdown is holding task writes; retry ahub sdlc audit start after it ends" });
      scope.taskOpsInFlight++;
      void scope.tasks.auditStart(asker, { profile: msg.profile, since: msg.since, auditor: msg.auditor }, () => scope.recoveryActive() || scope.stopping ? "recovery or shutdown is holding task writes; retry ahub sdlc audit start after it ends" : undefined).then(
        result => reply({ ok: true, ...result }),
        (error: Error) => reply({ ok: false, error: sanitize(error.message).slice(0, 300) }),
      ).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    if (msg.op === "merge") {
      // #786 T1: the person or the one configured conductor applies a guarded merge. Every request gets a reply, a refusal included.
      const conductor = c.role === "tools" && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
      // #2245: `--dry-run` re-reads every gate and writes nothing, so any tools peer may ask for it under the same public read a lifecycle read uses; the applying merge keeps the conductor gate.
      const asker = c.role === "console" ? USER : conductor ?? (msg.dryRun === true && c.role === "tools" && c.peer ? c.peer : undefined);
      if (!asker) return void reply({ ok: false, error: `only the console user or the configured conductor may merge; ahub sdlc merge ${Number.isSafeInteger(msg.id) && (msg.id as number) > 0 ? msg.id : "<task>"} --dry-run prints the gates and applies nothing` });
      if (scope.recoveryActive()) return void reply({ ok: false, error: "recovery is holding mutations" });
      if (!Number.isSafeInteger(msg.id) || msg.id <= 0 || (msg.dryRun !== undefined && typeof msg.dryRun !== "boolean")) return void reply({ ok: false, error: "usage: ahub sdlc merge <task> [--dry-run]" });
      if (asker !== USER && asker !== conductor) { try { scope.publicReadCurrent(sock)(); } catch { return void reply({ ok: false, error: "merge preview unavailable for this caller" }); } }
      scope.tasks.guardedMerge(asker, msg.id, { dryRun: msg.dryRun === true, trigger: "command" }).then(
        result => {
          // #2245: the dry run returns before guardedMerge's own fresh fence, so the asker's public read is proved again after the await, at the same gate the apply form reaches.
          if (asker !== USER && asker !== conductor) { try { scope.publicReadCurrent(sock)(); } catch { return reply({ ok: false, error: "merge preview unavailable for this caller" }); } }
          return reply({ ok: true, ...result });
        },
        (error: Error) => reply({ ok: false, error: sanitize(error.message).slice(0, 200) }),
      );
      return;
    }
    if (msg.op === "configure") {
      const asker = c.role === "console" ? USER : c.role === "tools" && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
      if (!asker) return void reply({ ok: false, error: "only the console user or current configured conductor may configure SDLC" });
      if (Object.keys(msg).some(key => !["t", "rid", "op", "mode", "required_checks", "instructionClaim"].includes(key)))
        return void reply({ ok: false, error: "sdlc configure accepts only mode and required_checks; protected settings remain person-only" });
      const externalOwner = c.externalOwner;
      const session = c.role === "console" ? () => { if (sock.data !== c || sock.readyState !== WebSocket.OPEN || c.role !== "console") throw new Error("person session changed; reconnect before configuring SDLC"); } : scope.operationalCurrent(sock);
      const current = () => {
        session();
        if (c.toolsOwner || c.externalOwner !== externalOwner || externalOwner && !scope.currentExternalTools(c, true)) throw new Error("SDLC caller or execution root changed; reconnect before configuring");
        session();
        if (asker !== USER && (c.peer !== asker || conductorPeer(scope.config.roles) !== asker || scope.turns.get(asker)?.private || scope.contextPii(asker) || scope.reviewObserverHeld(asker) || scope.reviewObserverInput(asker)))
          throw new Error("SDLC configuration unavailable for private, observer or changed conductor input");
        if (scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld) throw new Error("recovery or shutdown holds SDLC configuration; retry after release");
      };
      try { current(); } catch { return void reply({ ok: false, error: "SDLC configuration authority unavailable; reconnect in a public current conductor session" }); }
      scope.taskOpsInFlight++;
      void scope.configEditor!.configureSdlc(asker, { ...(Object.hasOwn(msg, "mode") ? { mode: msg.mode } : {}), ...(Object.hasOwn(msg, "required_checks") ? { required_checks: msg.required_checks } : {}), instructionClaim: msg.instructionClaim }, current)
        .then(reply, () => reply({ ok: false, error: "SDLC configuration could not be completed; inspect the file and event log before retrying" })).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    if (msg.op === "authorize-release") {
      const asker = c.role === "console" ? USER : c.role === "tools" && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
      if (!asker) return void reply({ ok: false, error: `only the console user or the configured conductor may authorize a release. ${PERSON_STEP_ROUTE}` });
      void scope.releaseAuthorizations.authorize(asker, msg.version, msg.commit).then(
        authorization => reply({ ok: true, authorization }),
        error => reply({ ok: false, error: releaseAuthorizationError(error) }),
      );
      return;
    }
    if (c.role !== "console" && ["status", "explain", "queue", "release"].includes(msg.op)) {
      let current: () => void;
      try { current = scope.publicReadCurrent(sock); current(); } catch { return void reply({ ok: false, error: "public lifecycle read unavailable for this caller" }); }
      if (msg.op === "queue" || msg.op === "release") {
        if (!publicDeliveryRepository(scope, msg.repo)) return void reply({ ok: false, error: "public repository unavailable for this project" });
        current(); // An isolated Git probe can service pending callbacks before it returns.
        if (!Array.isArray(msg.liveIssues ?? []) || (msg.liveIssues ?? []).length > 32) return void reply({ ok: false, error: "invalid delivery readback arguments" });
        const before = publicReadPrivacy(scope);
        const read = msg.op === "queue" ? scope.tasks.deliveryQueue(msg.repo) : scope.tasks.releaseReadiness(msg.repo, msg.liveIssues ?? []);
        void read.then(report => {
          current();
          if (!publicDeliveryRepository(scope, msg.repo)) return void reply({ ok: false, error: "public repository unavailable for this project" });
          current();
          if (before !== publicReadPrivacy(scope)) throw new Error("privacy changed");
          reply({ ok: true, public: true, report: msg.op === "queue" ? publicDeliveryQueue(scope, report as Awaited<ReturnType<typeof scope.tasks.deliveryQueue>>) : scope.publicReadValue(report) });
        }).catch(() => reply({ ok: false, error: "public delivery readback unavailable" }));
        return;
      }
      const selected = msg.id === undefined ? scope.board.list().filter(task => (task.sdlc || scope.lifecycleConfig.mode !== "off" || scope.lifecycleConfig.workflow === "gsd-lite") && task.state !== "backlog") : [scope.board.get(Number(msg.id))].filter((task): task is Task => !!task);
      if (msg.id !== undefined && (!Number.isSafeInteger(msg.id) || msg.id <= 0 || !selected.length || selected.some(task => task.state === "backlog"))) return void reply({ ok: false, error: "invalid public lifecycle task id" });
      void (async () => {
        const statuses = new Map<number, Awaited<ReturnType<typeof scope.tasks.lifecycleStatus>>>();
        for (const task of selected.slice(0, 100)) {
          current(); const now = scope.board.get(task.id); if (!now || now.state === "backlog") throw new Error("task changed");
          if (!scope.tasks.isPii(now)) statuses.set(task.id, await scope.tasks.lifecycleStatus(task.id, msg.id !== undefined));
          current();
        }
        const rows = selected.slice(0, 100).map(task => {
          const now = scope.board.get(task.id); if (!now || now.state === "backlog") throw new Error("task changed");
          if (scope.tasks.isPii(now)) return { id: now.id, title: scope.tasks.publicTitle(now), private: true };
          if (task.history.length !== now.history.length || !statuses.has(task.id)) throw new Error("task changed");
          const status = statuses.get(task.id)!;
          const safeStatus = Object.fromEntries(["mode", "stage", "blockers", "ready", "actor", "next", "display", "spec", "playbook", "criteria", "definition", "entry", "exit", "planConformance", "testIntegrity", "evalGate", "securityPass", "findings"].filter(key => key in status).map(key => [key, scope.publicReadValue(status[key as keyof typeof status])]));
          return { id: now.id, title: scope.tasks.publicTitle(now), receipt: scope.publicReadValue(scope.tasks.publicView(now).sdlc), ...safeStatus };
        });
        current(); reply({ ok: true, public: true, mode: scope.lifecycleConfig.mode, rows, truncated: selected.length > 100 });
      })().catch(() => reply({ ok: false, error: "public lifecycle readback unavailable" }));
      return;
    }
    if (msg.op === "sync") {
      // #1856 T3: a preview writes nothing; apply re-plans and refuses before any write unless the fingerprint still matches.
      if (c.role !== "console" && c.role !== "tools") return void reply({ ok: false, error: "ahub sdlc sync is for the person or a tools session; run it from a terminal" });
      if (c.peer && (!!scope.turns.get(c.peer)?.private || scope.contextPii(c.peer))) return void reply({ ok: false, error: "ahub sdlc sync is unavailable in a private turn; finish it and retry" });
      const apply = msg.apply === true, asker = c.role === "console" ? USER : c.peer;
      if (apply && (!asker || typeof msg.confirm !== "string" || !/^[a-f0-9]{64}$/.test(msg.confirm))) return void reply({ ok: false, error: "apply needs the fingerprint of a preview; run ahub sdlc sync, then ahub sdlc sync --apply --confirm <fingerprint>" });
      const repository = githubOriginRepository(scope.opts.cwd);
      const writeRoadmap = msg.writeRoadmap === true, closeSettled = msg.closeSettled === true;
      if (closeSettled) { try { scope.tasks.closeSettledGate(asker ?? USER); } catch (error) { return void reply({ ok: false, error: sanitize(error instanceof Error ? error.message : "closing settled issues is not permitted") }); } }
      const planNow = () => planSdlcSync({
        ...(writeRoadmap ? { roadmap: { tracked: msg.roadmapTracked === true, render: () => scope.tasks.roadmapExport(asker ?? USER) } } : {}),
        ...(closeSettled ? { closeSettled: { cards: scope.board.list().map(task => ({ id: task.id, state: task.state, pii: scope.tasks.isPii(task), ...(task.sdlc?.repo ? { repo: task.sdlc.repo } : {}), ...(task.sdlc?.issue ? { issue: task.sdlc.issue } : {}), ...(task.sdlc?.pr ? { pr: task.sdlc.pr } : {}) })) } } : {}),
        repository, authority: asker === USER ? "person" : `conductor:${asker ?? "none"}:${scope.lifecycleConfig.mode}`,
        gh: (args, timeout, _cwd, bound) => sdlcGh(args, timeout, scope.opts.cwd, bound),
        tasks: scope.board.list().filter(task => ["proposed", "in_progress", "in_review", "changes_requested"].includes(task.state)).map(task => {
          const pii = scope.tasks.isPii(task);
          return { id: task.id, state: task.state, // not tasks.publicTitle: it prefixes `#<id> `, which the title parser would read as an issue.
            title: pii ? "" : task.title, pii, ...(task.refs.repo && !pii ? { refsRepo: task.refs.repo } : {}),
            branches: !pii && task.refs.branch ? [task.refs.branch] : [], historyLength: task.history.length,
            ...(task.sdlc && !pii ? { sdlc: { ...(task.sdlc.repo ? { repo: task.sdlc.repo } : {}), ...(task.sdlc.issue ? { issue: task.sdlc.issue } : {}), ...(task.sdlc.pr ? { pr: task.sdlc.pr } : {}), ...(task.sdlc.localHead ? { localHead: task.sdlc.localHead } : {}), ...(task.sdlc.reviewedHead ? { reviewedHead: task.sdlc.reviewedHead } : {}) } } : {}) };
        }),
      });
      if (!apply) {
        void planNow().then(plan => reply({ ok: true, apply: false, options: { writeRoadmap, closeSettled }, ...plan }), error => reply({ ok: false, error: `sync plan unavailable (${error instanceof Error ? error.name : "unknown error"}); run ahub sdlc check and retry` }));
        return;
      }
      scope.taskOpsInFlight++;
      void (async () => {
        const plan = await planNow();
        if (plan.fingerprint !== msg.confirm) return reply({ ok: false, error: `the board, origin or authority changed since the preview; review ahub sdlc sync and confirm the new fingerprint ${plan.fingerprint}`, fingerprint: plan.fingerprint });
        const results: { task: number; kind: string; ok: boolean; error?: string }[] = [];
        for (const op of plan.operations) {
          try {
            if (op.kind === "link") scope.tasks.recordSyncRepair(asker!, op.task, { repo: op.repo, issue: op.issue });
            else if (op.kind === "bind") scope.tasks.recordSyncRepair(asker!, op.task, { repo: op.repo, pr: op.pr, localHead: op.localHead });
            else await scope.tasks.adoptMerge(asker!, op.task, op.pr);
            results.push({ task: op.task, kind: op.kind, ok: true });
          } catch (error) { results.push({ task: op.task, kind: op.kind, ok: false, error: sanitize(error instanceof Error ? error.message : "refused") }); }
        }
        for (const close of plan.closes) {
          try { await scope.tasks.closeSettledIssue(asker!, close.repo, close.issue); results.push({ task: 0, kind: `close #${close.issue}`, ok: true }); }
          catch (error) { results.push({ task: 0, kind: `close #${close.issue}`, ok: false, error: sanitize(error instanceof Error ? error.message : "refused") }); }
        }
        let roadmapFiles: { json: string; markdown: string } | undefined;
        if (plan.roadmap) {
          try { const files = await scope.tasks.roadmapExport(asker!); roadmapFiles = { json: files.json, markdown: files.markdown }; } catch { results.push({ task: 0, kind: "roadmap refresh", ok: false, error: "the roadmap could not be rendered; run ahub roadmap export" }); }
        }
        reply({ ok: true, apply: true, fingerprint: plan.fingerprint, results, ambiguous: plan.ambiguous, headMoved: plan.headMoved, withheld: plan.withheld, ...(roadmapFiles ? { roadmapFiles } : {}) });
      })().catch((error: Error) => reply({ ok: false, error: sanitize(error.message) })).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    // #2248: spec and plan-departure acceptance are the person's steps, also run by the one configured conductor on the person's instruction.
    const step = msg.op === "step" && typeof msg.tool === "string" && Object.hasOwn(PERSON_STEP_TOOLS, msg.tool) ? PERSON_STEP_TOOLS[msg.tool] : undefined;
    const personStep = msg.op === "accept" || msg.op === "accept-departure" || msg.op === "step";
    const stepAsker = c.role === "console" ? USER : personStep && c.role === "tools" && !c.externalOwner && c.peer && conductorPeer(scope.config.roles) === c.peer && !c.toolsOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer) ? c.peer : undefined;
    const stepCurrent = () => {
      if (stepAsker === USER) { if (sock.data !== c || sock.readyState !== WebSocket.OPEN || c.role !== "console") throw new Error("person session changed"); return; }
      if (!stepAsker || c.externalOwner || c.toolsOwner || c.peer !== stepAsker || scope.turns.get(stepAsker)?.private || conductorPeer(scope.config.roles) !== stepAsker) throw new Error("conductor session changed");
      scope.operationalCurrent(sock)();
    };
    if (!stepAsker) {
      if (!personStep) return void reply({ ok: false, error: "SDLC readback is console only; task owners record ids through hub_sdlc_record" });
      if (msg.op === "accept") {
        const fallback = "If unavailable, ask the person to run it in a terminal.";
        if (c.role === "tools" && c.peer && !c.toolsOwner && !c.externalOwner && conductorPeer(scope.config.roles) === c.peer && (scope.turns.get(c.peer)?.private || scope.contextPii(c.peer)))
          return void reply({ ok: false, error: CONVERSATION_ROUTE + " Private work is active. Finish it and retry in a public turn. " + fallback });
        const command = c.role === "tools" && c.peer && !c.toolsOwner && !c.externalOwner && !scope.turns.get(c.peer)?.private && !scope.contextPii(c.peer)
          && Number.isSafeInteger(msg.id) && msg.id > 0 && Number.isSafeInteger(msg.issue) && msg.issue > 0 && (msg.repo === undefined || isGitHubRepository(msg.repo))
          ? `\n\ncd ${shellQuote(scope.opts.cwd)} && ahub sdlc accept ${msg.id} --issue ${msg.issue}${msg.repo ? " --repo " + msg.repo : ""}` : "";
        return void reply({ ok: false, error: CONVERSATION_ROUTE + " Access is restricted because only the console user or the configured conductor may run this SDLC step. " + fallback + command });
      }
      const admitted = msg.op !== "step" || step !== undefined;
      return void reply({ ok: false, error: admitted
        ? `only the console user or the configured conductor may run this SDLC step. ${PERSON_STEP_ROUTE} If unavailable, ask the person to run it in a terminal.`
        : "only the console user or the configured conductor may run this SDLC step; ask the person to run it in a terminal" });
    }
    if (msg.op === "queue" || msg.op === "release") {
      if (typeof msg.repo !== "string" || !Array.isArray(msg.liveIssues ?? []) || (msg.liveIssues ?? []).length > 32) return void reply({ ok: false, error: "invalid delivery readback arguments" });
      const read = msg.op === "queue" ? scope.tasks.deliveryQueue(msg.repo) : scope.tasks.releaseReadiness(msg.repo, msg.liveIssues ?? []);
      void read.then(report => reply({ ok: true, report: msg.op === "release" ? scope.releaseAuthorizations.report(report as Awaited<ReturnType<typeof scope.tasks.releaseReadiness>>) : report }), () => reply({ ok: false, error: "delivery readback unavailable" }));
      return;
    }
    if (msg.op === "export") {
      try { return void reply({ ok: true, export: scope.tasks.workflowExport(msg.id) }); } catch { return void reply({ ok: false, error: "workflow export unavailable" }); }
    }
    if (msg.op === "step") {
      // #2248: record, release-assign, train and plan-review run the hub tool of the same name as the person's step. Only this message carries the person's authority to the conductor, never the tool call itself.
      if (!step || !msg.args || typeof msg.args !== "object" || Array.isArray(msg.args)) return void reply({ ok: false, error: "unknown SDLC step" });
      try { stepCurrent(); } catch { return void reply({ ok: false, error: "the conductor session changed; retry the step" }); }
      scope.taskOpsInFlight++;
      void scope.tasks.conductorStep(stepAsker, step, PERSON_STEP_RUN, () => scope.taskOp(stepAsker, msg.tool, msg.args)).then(
        text => reply({ ok: true, text }),
        (error: Error) => reply({ ok: false, error: sanitize(error.message) }),
      ).finally(() => { scope.taskOpsInFlight--; });
      return;
    }
    if (msg.op === "accept-departure") {
      const session = stepAsker === USER ? stepCurrent : scope.operationalCurrent(sock);
      const current = () => {
        if (stepAsker !== USER && (sock.data !== c || sock.readyState !== WebSocket.OPEN || c.role !== "tools" || c.toolsOwner
          || c.peer !== stepAsker || conductorPeer(scope.config.roles) !== stepAsker || scope.turns.get(stepAsker)?.private || scope.contextPii(stepAsker)))
          throw new Error("conductor session changed");
        session();
      };
      try { current(); } catch {
        return void reply({ ok: false, error: stepAsker === USER ? "plan departure not accepted: the person session changed" : DepartureGrantEnded.explanation });
      }
      void scope.tasks.acceptPlanDeparture(stepAsker, msg.id, msg.head, msg.reason, current).then(
        () => reply({ ok: true }),
        (error: unknown) => reply({ ok: false, error: error instanceof DepartureGrantEnded ? DepartureGrantEnded.explanation
          : "plan departure not accepted: task changed, current complete file evidence unavailable, or arguments invalid" }),
      );
      return;
    }
    if (msg.op === "accept") {
      // #481 S1: the person's spec acceptance, bound to the issue's body edit time; no body is read.
      if (!Number.isSafeInteger(msg.id) || msg.id <= 0 || !Number.isSafeInteger(msg.issue) || msg.issue <= 0 || (msg.repo !== undefined && typeof msg.repo !== "string")) return void reply({ ok: false, error: "usage: ahub sdlc accept <task> --issue <n> [--repo owner/repository]" });
      const task = scope.board.get(msg.id);
      const repo = msg.repo ?? task?.sdlc?.repo;
      if (!task || typeof repo !== "string") return void reply({ ok: false, error: task ? "spec acceptance needs --repo owner/repository (the task's receipt names none)" : "invalid lifecycle task id" });
      const linked = `${task.sdlc?.repo ?? ""}#${task.sdlc?.issue ?? ""}`;
      const expected = { created: task.created, flowRevision: task.history.length, repo: task.sdlc?.repo, issue: task.sdlc?.issue,
        ...(task.sdlc?.acceptance ? { acceptance: { ...task.sdlc.acceptance } } : {}) };
      void readSpecEdit(repo, msg.issue, scope.opts.boundedTools?.specEdit ?? ((args, timeout, _cwd, bound) => sdlcGh(args, timeout, scope.opts.cwd, bound))).then(edit => {
        if (!edit) return reply({ ok: false, error: "issue edit time unavailable; nothing was recorded" });
        // The readback is for the receipt read before it; a relink meanwhile makes it someone else's evidence.
        const current = scope.board.get(msg.id), now = current?.sdlc;
        const concurrent = current?.history[expected.flowRevision]?.event === "spec accepted"
          && now?.repo?.toLowerCase() === repo.toLowerCase() && now?.issue === msg.issue;
        if (!current || current.created !== expected.created || (!concurrent && `${now?.repo ?? ""}#${now?.issue ?? ""}` !== linked)) return reply({ ok: false, error: "the task's spec link changed during the readback; nothing was recorded, run ahub sdlc accept again" });
        try {
          // #1658 AC6: the read-back line prints before the acceptance is recorded, and the acceptance proceeds in every state.
          const accepted = current;
          // A read-back row whose bytes fail their hash is a storage defect, not a reason to refuse the person's
          // acceptance: the line then says the state is unknown, and the acceptance is recorded as in any other state.
          let readback: string | undefined;
          try { readback = readbackAcceptField(scope.tasks.readbackView({ ...accepted, sdlc: { ...(accepted.sdlc ?? { stage: "spec" as const }), repo, issue: msg.issue } }, edit), msg.id).readback; }
          catch { readback = "spec read-back: storage unreadable (the acceptance is recorded and no state is known; restore a trusted hub.db backup to read it)"; }
          stepCurrent();
          const next = scope.tasks.acceptSpec(stepAsker, msg.id, { repo, issue: msg.issue, edit, expected });
          const originalActor = next.acceptedBy;
          reply({ ok: true, acceptance: next.sdlc?.acceptance, ...(next.unchanged ? { unchanged: true, acceptedAt: next.acceptedAt, ...(originalActor ? { acceptedBy: originalActor } : {}) } : {}), ...(readback ? { readback } : {}) });
        } catch (error) { reply({ ok: false, error: (error as Error).message }); }
      }, () => reply({ ok: false, error: "issue edit time unavailable; nothing was recorded" }));
      return;
    }
    // #1856 T2: the read-only audit. Open to the person and to agents; it writes nothing, shows public titles only and counts private tasks.
    if (msg.op === "check") {
      const offline = msg.offline === true, repository = githubOriginRepository(scope.opts.cwd);
      const checkGh: SdlcGh = (args, timeout, _cwd, bound) => sdlcGh(args, timeout, scope.opts.cwd, bound);
      const roleHolders = (role: string) => Object.keys(scope.config.roles).filter(peer => scope.config.roles[peer]!.includes(role) && scope.projectRosterAllows(scope.config.roster, peer, scope.config.pi.enabled)).sort();
      const unsettled = scope.board.list().filter(task => ["proposed", "in_progress", "in_review", "changes_requested"].includes(task.state));
      const tracked = hubGitSync(["ls-files", "--error-unmatch", "docs/roadmap.json"], { cwd: scope.opts.cwd, encoding: "utf8", timeout: 5000 }).status === 0;
      void runSdlcCheck({
        offline, repository, gh: checkGh,
        leanQuality: scope.leanReview ? id => {
          const task = unsettled.find(row => row.id === id);
          const current = scope.board.get(id);
          if (!task || !current || current.state !== "in_review" || scope.tasks.isPii(current)) return null;
          return scope.leanReview?.quality(task, scope.executionRoot(task.owner ?? ""));
        } : undefined,
        running: { mode: scope.lifecycleConfig.mode, requiredChecks: scope.lifecycleConfig.requiredChecks, effectiveChecks: requiredChecksFor(scope.lifecycleConfig, repository) },
        file: () => { const exists = existsSync(join(scope.opts.cwd, ".agenthub", "sdlc.toml")); return { present: exists, config: loadSdlc(scope.opts.cwd, VERSION) }; },
        holders: { planner: roleHolders("planner"), reviewer: roleHolders("reviewer"), conductor: roleHolders("conductor") },
        discover: run => discoverInitChecks(scope.opts.cwd, run),
        securityScan: () => ({ configured: !!scope.lifecycleConfig.securityScan, counts: scope.tasks.securityScanCounts() }),
        tasks: unsettled.map(task => { const pii = scope.tasks.isPii(task); return { id: task.id, state: task.state, title: pii ? "" : scope.tasks.publicTitle(task), pii, ...(task.refs.branch && !pii ? { branch: task.refs.branch } : {}), ...(task.sdlc && !pii ? { sdlc: { ...(task.sdlc.repo ? { repo: task.sdlc.repo } : {}), ...(task.sdlc.issue ? { issue: task.sdlc.issue } : {}), ...(task.sdlc.pr ? { pr: task.sdlc.pr } : {}), ...(task.sdlc.localHead ? { localHead: task.sdlc.localHead } : {}) } } : {}) }; }),
        ...(scope.board.milestones().length || tracked ? { roadmap: {
          drift: () => scope.tasks.roadmapCheck(USER),
          unplaced: () => scope.tasks.roadmapUnplaced(USER, {}, checkGh),
        } } : {}),
      }).then(report => reply({ ok: true, ...report }), error => reply({ ok: false, error: `lifecycle audit unavailable (${error instanceof Error ? error.name : "unknown error"}); run ahub sdlc status and retry` }));
      return;
    }
    if (msg.op !== "status" && msg.op !== "explain") return void reply({ ok: false, error: "unknown SDLC operation" });
    const listed = msg.id === undefined ? scope.board.list().filter(task => task.state !== "backlog" && (task.sdlc || scope.lifecycleConfig.mode !== "off" || scope.lifecycleConfig.workflow === "gsd-lite")) : [scope.board.get(Number(msg.id))].filter((task): task is Task => !!task);
    if (msg.id !== undefined && (!Number.isSafeInteger(msg.id) || msg.id <= 0 || !listed.length)) return void reply({ ok: false, error: "invalid lifecycle task id" });
    // #1856 T1: a bare status lists the unsettled tasks and those of a release train not yet shipped; `all` keeps the historical first-100 slice, a task id is unchanged.
    const unsettledOnly = msg.op === "status" && msg.id === undefined && msg.all !== true;
    const openTrains = unsettledOnly ? new Set(scope.board.releases().filter(release => release.state !== "shipped" && release.state !== "dropped").map(release => release.id)) : undefined;
    const selected = unsettledOnly ? listed.filter(task => ["proposed", "in_progress", "in_review", "changes_requested"].includes(task.state) || (task.release != null && openTrains!.has(task.release))) : listed;
    void (async () => {
      const rows = [];
      for (const task of selected.slice(0, 100)) {
        const status = await scope.tasks.lifecycleStatus(task.id, msg.id !== undefined);
        const current = scope.board.get(task.id) ?? task;
        rows.push({ id: task.id, title: scope.tasks.publicTitle(current), ...(scope.tasks.isPii(current) ? {} : { receipt: scope.tasks.publicView(current).sdlc }), ...status });
      }
      reply({ ok: true, mode: scope.lifecycleConfig.mode, rows, ...(scope.tasks.securityScanCounts() ? { securityScan: scope.tasks.securityScanCounts() } : {}), truncated: selected.length > 100, ...(unsettledOnly ? { unsettledOnly: true, hiddenSettled: listed.length - selected.length } : {}) });
    })().catch(() => reply({ ok: false, error: "lifecycle readback unavailable" }));
    return;
  }
}
