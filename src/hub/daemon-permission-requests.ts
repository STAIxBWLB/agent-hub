import { reviewDecisionInput } from "./memory-policy.ts";
import { type PermissionResult } from "./daemon-capability-runtime.ts";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { childEnv } from "./child-process.ts";
import { ACTION_BUDGET_OPTION, type PermissionRequest, type ActionGateVerdict } from "../adapters/acp.ts";
import { type ToolApproval, type ApprovalObserver } from "../local/tools.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { Sock } from "./daemon.ts";
import type { HubEvent } from "./events.ts";
import type { actionGate } from "./action-enforce.ts";

interface DaemonPermissionRequestsScope {
  readonly acpActionGate: (peer: PeerId) => ReturnType<typeof actionGate>;
  readonly actionSession: (peer: PeerId) => string | undefined;
  readonly config: HubConfig;
  readonly consoles: Set<Sock>;
  readonly currentExecutionOwner: (peer: string, fresh?: boolean) => { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; } | undefined;
  readonly event: (e: HubEvent) => boolean;
  readonly isExternalInstance: (peer: string) => boolean;
  readonly log: (line: string) => void;
  readonly membershipAllowed: (peer: string) => boolean;
  readonly notify: (line: string) => void;
  readonly opts: DaemonOptions;
  readonly permissions: Map<string, { push: string; peer: string; tool?: string; createdAt: number; expiresAt: number; done: (optionId: string | undefined, surface?: "console" | "dashboard" | "terminal", reason?: "expired" | "cancelled") => boolean; }>;
  readonly settleCheck: (peer: PeerId) => void;
  readonly stopping: boolean;
  readonly taskAttribution: (peer: PeerId, delivery?: number | undefined) => TaskAttribution;
  readonly writeStatus: () => void;
}

export function createDaemonPermissionRequests(scope: DaemonPermissionRequestsScope) {
  const approvalTimeoutS = (() => {
    const s = scope.config.approvals.timeout_s;
    if (typeof s === "number" && s >= 30 && s <= 3600) return s;
    scope.log(`approvals.timeout_s ${JSON.stringify(s)} is outside 30-3600 seconds; using 120`);
    return 120;
  })();
  let notifierBroken = false;
  // Peer and tool name only: a title can quote what a PII turn is about to write (issue #5).
  const desktop = scope.opts.notifier ?? ((title: string, body: string) => {
    const quote = (t: string) => `"${t.replace(/[\\"]/g, "\\$&")}"`;
    const child = spawn("osascript", ["-e", `display notification ${quote(body)} with title ${quote(title)}`], { stdio: "ignore", env: childEnv(process.env) });
    const kill = setTimeout(() => child.kill(), 5000);
    kill.unref?.();
    const failed = (why: string) => {
      if (!notifierBroken) scope.log(`desktop notification failed (${why}); later ones are not reported`);
      notifierBroken = true;
    };
    child.on("error", (e: Error) => (clearTimeout(kill), failed(e.message)));
    child.on("exit", (code: number | null, signal: string | null) => (clearTimeout(kill), code || signal ? failed(signal ? `osascript stopped by ${signal}` : `osascript exit ${code}`) : undefined));
  });

  const permissionAnswerEpochs = new Map<string, number>();
  const permissionAnswerEpoch = (peer: string) => permissionAnswerEpochs.get(peer) ?? 0;
  async function onPermission(req: PermissionRequest, signal?: AbortSignal): Promise<string | undefined> {
    const external = scope.isExternalInstance(req.peer) ? scope.currentExecutionOwner(req.peer, true) : undefined;
    if (scope.isExternalInstance(req.peer) && !external) return undefined;
    const result = await requestPermission(req, signal);
    if (external && (scope.currentExecutionOwner(req.peer, true) !== external || !scope.membershipAllowed(req.peer))) return undefined;
    return result.outcome === "answered" ? result.optionId : undefined;
  }
  /** The managed local/Pi execution boundary: a classed call asks before any native mode or tool-wide grant. */
  async function classedToolPermission(peer: string, root: string, title: string, tool: string | undefined, input: unknown, signal: AbortSignal | undefined, current: () => boolean, observe?: ApprovalObserver): Promise<ToolApproval | undefined> {
    if (!tool || input === undefined) return undefined;
    if (scope.stopping || signal?.aborted || !current()) return "aborted";
    // runTool executes in this host root and ignores model-supplied cwd/workdir fields.
    const effective = input && typeof input === "object" && !Array.isArray(input) ? { ...input, cwd: root, workdir: root } : input;
    let gate: ActionGateVerdict | undefined;
    try { gate = scope.acpActionGate(peer)({ names: [tool], input: effective }, scope.actionSession(peer) ?? "", title); }
    catch { gate = { title: "Action approval: the always-ask check failed; command withheld", denyOnly: true }; }
    if (!gate) return undefined;
    const options: PermissionRequest["options"] = [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
    if (gate.denyOnly) options.splice(0, 1);
    if (!gate.denyOnly && gate.budget) options.push({ optionId: ACTION_BUDGET_OPTION, name: `Allow ${gate.budget.label} for this session`, kind: "allow_once" });
    const picked = await requestPermission({ peer, title: gate.title, tool, classed: true, options }, signal, observe);
    if (picked.outcome === "expired") return "expired";
    if (scope.stopping || signal?.aborted || !current()) return "aborted";
    if (picked.outcome !== "answered") return false;
    if (!gate.denyOnly && picked.optionId === ACTION_BUDGET_OPTION) {
      try { return gate.budget?.approve() === true; } catch { return false; }
    }
    return !gate.denyOnly && picked.optionId === "allow";
  }
  async function requestPermission(req: PermissionRequest & { personOnly?: boolean }, signal?: AbortSignal, observe?: ApprovalObserver, requirePerson = false, lifecycle?: { registered(id: string): void; expired(id: string): void }): Promise<PermissionResult> {
    const requestEpoch = permissionAnswerEpoch(req.peer);
    const observed = (source: "person" | "automatic" | "expired" | "aborted") => {
      try { observe?.({ source, answerEpoch: permissionAnswerEpoch(req.peer), ...(source === "expired" ? { eligibleExpiry: requestEpoch === permissionAnswerEpoch(req.peer) } : {}) }); }
      catch { try { scope.log(`permission observer failed for ${req.peer}`); } catch { /* settlement is authoritative */ } }
    };
    if (scope.stopping || signal?.aborted || reviewDecisionInput(req.tool ?? "", req.title)) { observed("aborted"); return { outcome: "cancelled" }; }
    if (req.personOnly && scope.opts.unattended) { observed("aborted"); return { outcome: "cancelled" }; }
    // Always-ask (#636): a classed call is never answered for the person, `--unattended` included; it waits for a person and expires as a denial.
    if (scope.opts.unattended && !req.classed && !requirePerson && !req.personOnly) { observed("automatic"); return { outcome: "answered", optionId: req.options.find((o) => o.kind === "allow_once")?.optionId }; }
    const id = randomUUID().slice(0, 8);
    // The title is written by an agent and read by the person approving it: escape sequences and carriage returns
    // could repaint the terminal line, so everything but newline and tab is made visible.
    const title = req.title.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
    // The title can quote what a PII turn is about to write. It is for the person approving, on the console; the log
    // (which `ahub ask` reads as evidence) only records that a request was made.
    const timeoutMs = scope.opts.permissionTimeoutMs ?? approvalTimeoutS * 1000;
    const createdAt = Date.now();
    const expiresAt = createdAt + timeoutMs;
    // #1278: the task this request belongs to, resolved once when it opens by the rule `turn_end` and `tokens` use. The settle event reuses it, because the turn can have ended by then and the
    // peer's open tasks changed. Ids and a closed rule name only; unattributed stays unattributed.
    const requestAttribution = scope.taskAttribution(req.peer);
    const publicTool = typeof req.tool === "string" && /^[A-Za-z][A-Za-z0-9_.:/-]{0,127}$/.test(req.tool) && !/\s/.test(req.tool) ? req.tool : undefined;
    scope.log(`permission ${id} requested by ${req.peer} (${title.length} chars, shown on the console; cancelled after ${timeoutMs / 1000}s)`);
    // The tool name is for the desktop notice only: the console push keeps its shape.
    const { tool: _tool, ...shown } = req;
    const push = JSON.stringify({ t: "permission", id, ...shown, title, createdAt, expiresAt });
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const aborted = () => done(undefined, undefined, "cancelled");
      const done = (optionId: string | undefined, surface?: "console" | "dashboard" | "terminal", reason: "expired" | "cancelled" = "cancelled"): boolean => {
        if (!scope.permissions.has(id)) return false;
        if (signal?.aborted && optionId !== undefined) { aborted(); return false; }
        const option = optionId === undefined ? undefined : req.options.find(o => o.optionId === optionId);
        if (optionId !== undefined && (!option || Date.now() >= expiresAt)) {
          if (Date.now() >= expiresAt) done(undefined, undefined, "expired");
          return false;
        }
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        scope.permissions.delete(id); // withdrawal happens before any observer, resolution or late grant
        scope.writeStatus(); // token-free readers must observe withdrawal before settlement callbacks
        queueMicrotask(() => scope.settleCheck(req.peer)); // #1054: a closed permission may be the last thing a run waited on
        if (!option && reason === "expired") { try { lifecycle?.expired(id); } catch { /* Host diagnostics never change approval settlement. */ } }
        const outcome = option ? "answered" : reason;
        if (surface) permissionAnswerEpochs.set(req.peer, permissionAnswerEpoch(req.peer) + 1);
        observed(surface ? "person" : outcome === "expired" ? "expired" : "aborted");
        if (outcome === "expired") { try { scope.notify(`permission ${id} from ${req.peer} was not answered within ${Math.round(timeoutMs / 1000)}s and was cancelled`); } catch { /* registry withdrawal already completed */ } }
        const latencyMs = Math.max(0, Date.now() - createdAt);
        const optionKind = option?.kind === "allow_once" || option?.kind === "allow_always" || option?.kind === "reject_once" || option?.kind === "reject_always" ? option.kind : undefined;
        try { scope.event({ type: "permission", id, peer: req.peer, event: outcome, latencyMs, ...(surface ? { surface } : {}), ...(optionKind ? { option: optionKind } : {}), ...requestAttribution }); } catch { try { scope.log(`permission event recording failed at settlement for ${req.peer}`); } catch { /* settlement remains authoritative */ } }
        try { scope.notify(`permission ${id} from ${req.peer} ${outcome} option ${optionKind ?? "none"} by ${surface ?? "hub"} (${latencyMs}ms)`); } catch { /* no reporting failure strands the caller */ }
        for (const c of scope.consoles) if (c.data.tail) { try { c.send(JSON.stringify({ t: "permission_closed", id, peer: req.peer, outcome: outcome === "expired" ? "cancelled" : outcome, ...(outcome === "expired" ? { reason: "expired" } : {}), latencyMs })); } catch { /* another surface can still observe the closure */ } }
        resolve({ outcome, ...(option ? { optionId: option.optionId, ...(surface ? { approvalId: id } : {}) } : {}) });
        return true;
      };
      scope.permissions.set(id, { push, done, peer: req.peer, ...(publicTool ? { tool: publicTool } : {}), createdAt, expiresAt });
      try { lifecycle?.registered(id); } catch { /* Host diagnostics never change approval admission. */ }
      scope.writeStatus(); // an approval can wait without any subsequent bus event
      timer = setTimeout(() => done(undefined, undefined, "expired"), timeoutMs);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) { aborted(); return; }
      try { scope.event({ type: "permission", id, peer: req.peer, event: "requested", ...requestAttribution }); } catch { /* optional observer */ }
      for (const c of scope.consoles) if (c.data.tail) { try { c.send(push); } catch { /* next tail gets the registered request */ } }
      if (scope.config.approvals.notify) { try { desktop("agent-hub", `${req.peer} asks for approval${req.tool ? `: ${req.tool}` : ""} (ahub tail)`); } catch { /* optional desktop */ } }
    });
  }

  return {
    requestPermission,
    onPermission,
    classedToolPermission,
    permissionAnswerEpoch,
  };
}
