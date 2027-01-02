import { readFileSync } from "node:fs";
import { InstructedIpcSocket } from "./instructed-ipc.ts";
import { join, resolve } from "node:path";
import { projectContext } from "./project.ts";
import { newToolRequestId, TOOL_WRITE_FEATURE, toolWriteOperation, toolWriteUnknownReply, toolWriteRefusedReply } from "./tool-request.ts";
import { externalAdapterMetadata, externalInstanceCatalog, type ExternalInstanceCatalog, type ExternalAdapterMetadata } from "../adapters/external-metadata.ts";
import { negotiateProtocol, protocolWindow, type ProtocolWindow } from "./protocol-window.ts";
import { ControlWriteTelemetry, controlWriteMetadata, controlWriteSpan } from "./control-write-trace.ts";
import { VERSION } from "../version.ts";

// The client has no authoritative task privacy view. Keep kind/timing only, never its args or task id.
const clientWriteTelemetry = new ControlWriteTelemetry({ emit: line => {
  if (process.env.AHUB_CONTROL_WRITE_TIMING === "1") console.error(`[agent-hub] ${line}`);
} });
const publicClientTiming = () => true;

export function stateDirFor(cwd: string): string {
  return projectContext(cwd).stateDir;
}

/** Control WS wire version. 2 = `deliver` carries `envs` (digests); 3 = `tools` role and task messages; 4 = budget messages and `hub_checkpoint`; 5 = `ask`; 6 = console-only `ui` session bootstrap; 8 = controlled recovery; 9 = Pi bridge metadata; 10 = durable delivery receipts; 11 = queue hold diagnostics; 12 = generation-bound channel settlement and execution budgets; 13 = turn-free facts (`facts` with tool, session and transcript binding, `silenced`) and per-recipient send results (issue #108). 14 = native context-window status and session-bound context checkpoint request ids (issue #185). 15 = conductor tools and permission deadlines/closed events (issues #190, #194). 16 = a Claude session without channel evidence: hello `channel: false` and `inbox` (issue #205). The plugin is installed apart from the daemon, so they can drift. */
export const PROTOCOL = 17;
/** The descriptor's legacy protocol field remains this floor for previous published clients. */
export const PROTOCOL_MIN = 16;
// Literal metadata is read without executing a recovery target; consistency is pinned in tests.
export const DAEMON_FEATURES = ["instructed_intent", "instructed_exact", "roadmap", "roadmap_instructed", "roadmap_import_instructed", "guidance_views", "guidance_variants", "guidance_probes", "guidance_probe_receipts", "guidance_probe_live", "guidance_probe_served_model", "execution_lineage", "execution_lineage_turn", "task_evidence", "model_overrides", "visuals", "project_autonomy", "conductor_recovery", "conductor_project_lifecycle", "encrypted_rooms", "external_adapter_instances", "external_adapter_modules", "configured_acp", "configured_print", "native_hook_launch", "task_cancel", "invocation", "recovery_deferred_hub", "peer_instances", "role_stages", "task_planners", "release_trains", "reviewer_pool", "reviewer_quota", "native_tui_launch", "terminal_owner", "cli_audit_delegated", "action_policy_floor", "calendar_schedules", "task_auto_pull_unreserved", "research_records", "research_dispatch", "research_dropped_offers", "research_experiments", "research_comparisons", "research_runners", "task_handoff", "session_identity", "schema_guard", "design_specs", "queue_discard_states", "tool_write_idempotency", "research_evidence", "research_synthesis", "research_evidence_withdrawal", "advisor_surveys", "review_comments", "questions", "accepted_delivery_settlement", "completions", "review_observer_input_state", "task_handoff_key", "task_handoff_seq", "handoff_step", "peer_takeover", "spec_readbacks", "security_audit_named_auditor", "sdlc_person_steps", "private_receipts"] as const;
/** Protocols a current coordinator may authenticate while upgrading a running source. */
export const RECOVERY_SOURCE_PROTOCOLS = [9, 10, 11, 12, 13, 14, 15, 16, PROTOCOL] as const;

/** Modern descriptors advertise their maximum separately; old descriptors represent singleton windows. */
export function controlProtocolWindow(descriptor: { protocol?: unknown; protocolMin?: unknown; protocolMax?: unknown }): ProtocolWindow | undefined {
  const legacy = protocolWindow(descriptor.protocol);
  const window = protocolWindow(descriptor.protocolMax ?? descriptor.protocol, descriptor.protocolMin ?? descriptor.protocol);
  if (!legacy || !window || legacy.v < window.vMin || legacy.v > window.v) return undefined;
  return window;
}

/** Only a launch retries transient transport failures. Refusals and identity mismatches
 * remain terminal; every attempt rereads the descriptor and applies the instance pin. */
export async function retryLaunchConnect<T>(attempt: (timeoutMs: number) => Promise<T>, onRetry: () => void,
  ports: { now(): number; sleep(ms: number): Promise<unknown> } = { now: Date.now, sleep: ms => Bun.sleep(ms) }): Promise<T> {
  const until = ports.now() + 15_000;
  let backoff = 250, announced = false;
  for (;;) {
    try { return await attempt(Math.max(1, Math.min(3000, until - ports.now()))); }
    catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (!["AHUB_CONNECT_TIMEOUT", 1006].includes(code as string | number) || ports.now() >= until) throw error;
      if (!announced) { announced = true; onRetry(); }
      await ports.sleep(Math.min(backoff, until - ports.now()));
      if (ports.now() >= until) throw error;
      backoff = Math.min(1000, backoff * 2);
    }
  }
}

// used-by: test/terminal-launch-daemon.test.ts
export interface Hello {
  /** `tools`: acts for `peer` (task tools, hub_send) without being a delivery target: the MCP server Kimi and Codex run. */
  role: "peer" | "console" | "tools";
  peer?: string;
  /** `peer` only: false when the session cannot show channel pushes; its queue then waits for `inbox` (issue #205). */
  channel?: boolean;
  /** Closed, display-only evidence for Claude's channel attachment decision. */
  channelEvidence?: "development-channel-launch" | "inherited-marker" | "launch-unverified" | "unknown" | "unreported";
  /** Managed Claude launch identity; absent for plain or pre-daemon sessions. */
  launchId?: string;
  /** Claude Code marker; the daemon compares it against host-owned launch evidence. */
  claudeSessionId?: string;
  /** Optional canonical native execution cwd; ownership requires independent host proof. */
  cwd?: string;
  /**
   * agent-hub#1036: the plugin has no project of its own and its inherited state directory belongs to another project. It asks to join as a distinct session; the value is the origin label
   * (possibly empty). The daemon mints `<peer>~<label>` for it and never binds the peer id it names. A daemon without the `session_identity` feature ignores the field, so a client checks
   * `features` in `status.json` before sending it.
   */
  session?: string;
  /** Reclaim after replacement, never an intentional initial takeover. */
  standby?: boolean;
  /** Opt in to a retained, person-selectable standby connection when another session owns this peer. */
  retainStandby?: true;
  /** Display-only process id, never native-session or authorization evidence. */
  clientPid?: number;
  /** #1810: the configuration home the session runs under (`CLAUDE_CONFIG_DIR` or the default home). The daemon maps it to a declared label and keeps no path. */
  home?: string;
  /** #1385: the agent-hub version this client was built from. `connect` always sets it from `VERSION`; display only, never admission, compatibility or authorization evidence. */
  clientVersion?: string;
  projectId?: string;
  instanceId?: string;
  projectRoot?: string;
}

export interface ControlDescriptor {
  url: string;
  token: string;
  projectId?: string;
  instanceId?: string;
  cwd?: string;
  protocol?: number;
  protocolMin?: number;
  protocolMax?: number;
  pid?: number;
  features?: readonly string[];
  /** The daemon's accepted native start modes, used by launchers when the file value is retained. */
  startModes?: Readonly<Record<string, "tui" | "headless">>;
  externalAdapters?: readonly ExternalAdapterMetadata[];
  /** #226: the daemon's processSignature, written into status.json only (not the status reply); absent before 0.12.21. */
  pidSignature?: string;
}

/** Where the daemon of this state dir listens. Re-read before every connect: port and token change per run. */
export function readControl(stateDir: string): ControlDescriptor | undefined {
  try {
    const status = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));
    const token = readFileSync(join(stateDir, "control-token"), "utf8").trim();
    if (!Number.isInteger(status.controlPort) || status.controlPort < 1 || status.controlPort > 65535 || !token) return undefined;
    const startModes = status.startModes && typeof status.startModes === "object" && !Array.isArray(status.startModes)
      ? Object.fromEntries(Object.entries(status.startModes).filter((entry): entry is [string, "tui" | "headless"] => entry[1] === "tui" || entry[1] === "headless"))
      : undefined;
    return { url: `ws://127.0.0.1:${status.controlPort}`, token, projectId: status.projectId,
      instanceId: status.instanceId, cwd: status.cwd, protocol: status.protocol, protocolMin: status.protocolMin, protocolMax: status.protocolMax, pid: status.pid, features: Array.isArray(status.features) ? status.features.filter((feature: unknown): feature is string => typeof feature === "string") : [],
      ...(startModes ? { startModes } : {}),
      ...(status.externalAdapters !== undefined ? { externalAdapters: externalAdapterMetadata(status.externalAdapters) } : {}),
      ...(typeof status.pidSignature === "string" && status.pidSignature ? { pidSignature: status.pidSignature } : {}) };
  } catch {
    return undefined;
  }
}

let instructedIpcClaimed = false;

const instancePins = new Map<string, { instanceId: string }>();

/** Maximum supported 3600 s approval plus admission/transport margin; applies to every hub_invoke client path. */
export const INVOCATION_CONTROL_TIMEOUT_MS = 3_665_000;
// used-by: test/questions-daemon.test.ts
export function controlRequestTimeout(msg: Record<string, unknown>, requested = 30_000): number {
  if (msg.t === "task" && msg.op === "hub_ask" && requested !== 0) return Math.max(Number.isFinite(requested) ? requested : 0, QUESTION_CONTROL_TIMEOUT_MS);
  if (msg.t === "task" && msg.op === "hub_task_handoff" && requested !== 0) return Math.max(Number.isFinite(requested) ? requested : 0, HANDOFF_CONTROL_TIMEOUT_MS);
  return msg.t === "task" && msg.op === "hub_invoke" && requested !== 0
    ? Math.max(Number.isFinite(requested) ? requested : 0, INVOCATION_CONTROL_TIMEOUT_MS) : requested;
}
/**
 * #731 (agent-hub#1203): `hub_task_handoff` can legitimately take longer than the default 30 s, because the origin's own recovery runs inside it: a connect and a request to the target, the same
 * again for the resend with the same key, then a connect and a request for the by-key lookup. The caller (the CLI and the MCP path alike) must outlast that, or it reports a generic timeout before
 * `outcome_unknown` can name the key to retry with. The budgets are shared with `handoffOut`, so changing one moves the deadline with it.
 */
export const HANDOFF_CONNECT_MS = 5_000;
export const HANDOFF_REQUEST_MS = 30_000;
export const HANDOFF_LOOKUP_CONNECT_MS = 3_000;
export const HANDOFF_LOOKUP_REQUEST_MS = 5_000;
/** Two attempts, one by-key lookup, and a margin for the hello and the reply to travel back. */
// used-by: test/handoff-core.test.ts
export const HANDOFF_CONTROL_TIMEOUT_MS = 2 * (HANDOFF_CONNECT_MS + HANDOFF_REQUEST_MS) + HANDOFF_LOOKUP_CONNECT_MS + HANDOFF_LOOKUP_REQUEST_MS + 12_000;
/**
 * #1053: `hub_ask` holds its request open for the daemon's bounded wait (at most `QUESTION_WAIT_MAX_MS`) plus a margin, so the client's own 30 s cap never turns a
 * working wait into "no answer from the hub". The daemon, not this bound, decides when the wait ends.
 */
const QUESTION_WAIT_MAX_MS = 600_000;
export const QUESTION_CONTROL_TIMEOUT_MS = QUESTION_WAIT_MAX_MS + 15_000;


/** What a client needs of its transport: a WebSocket, or the daemon's in-process stand-in for one (#1780 T2a-2c). */
type ControlLink = Pick<WebSocket, "readyState" | "send" | "close">;

/** One authenticated control connection. `request` correlates replies by `rid`; everything else goes to `onPush`. */
export class ControlClient {
  features: readonly string[] = [];
  /** A retained peer connection awaiting a person-requested takeover. */
  standby = false;
  standbyId?: string;
  /** The id the hub minted for a distinct session (agent-hub#1036); absent for every ordinary connection. */
  sessionId?: string;
  /** Selected wire version, checked against the welcome when that legacy-optional field is present. */
  protocol?: number;
  private welcomeInstanceId?: string;
  /** Identity from the authenticated welcome, never the unauthenticated descriptor alone. */
  get instanceId(): string | undefined { return this.welcomeInstanceId; }
  get isOpen(): boolean { return !this.closing && this.ws.readyState === WebSocket.OPEN; }
  private nextRid = 1;
  private readonly pending = new Map<number, (msg: any) => void>();
  private readonly invocations = new Set<number>();
  private closing = false;
  onPush: (msg: any) => void = () => {};
  /** `code`/`reason`: what the hub closed with, e.g. 4000 when another client attached as the same peer. */
  onClose: (code: number, reason: string) => void = () => {};

  private constructor(private readonly ws: WebSocket) {}

  /** Scope all helper-module connections in one CLI invocation to its authenticated audit consumer. */
  static pinInstance(stateDir: string, instanceId: string): () => void {
    const key = resolve(stateDir), pin = { instanceId };
    if (!instanceId || instancePins.has(key)) throw new Error("control instance is already pinned or unavailable");
    instancePins.set(key, pin);
    return () => { if (instancePins.get(key) === pin) instancePins.delete(key); };
  }

  /** `protocol` is used only by the upgrade coordinator for an authenticated, explicitly supported source contract. */
  static connect(stateDir: string, hello: Hello, timeoutMs = 3000, protocol?: number): Promise<ControlClient> {
    if (protocol !== undefined && !RECOVERY_SOURCE_PROTOCOLS.includes(protocol as (typeof RECOVERY_SOURCE_PROTOCOLS)[number])) return Promise.reject(new Error(`unsupported recovery source protocol ${protocol}`));
    const control = readControl(stateDir);
    if (!control) return Promise.reject(new Error(`no hub running for ${stateDir} (run: ahub up)`));
    const pin = instancePins.get(resolve(stateDir));
    if (pin && (control.instanceId !== pin.instanceId || hello.instanceId !== undefined && hello.instanceId !== pin.instanceId)) {
      return Promise.reject(new Error("delegated audit consumer changed; refusing a connection to its replacement"));
    }
    const local = protocolWindow(protocol ?? PROTOCOL, protocol ?? PROTOCOL_MIN)!;
    const versioned = control.protocol !== undefined || control.protocolMin !== undefined || control.protocolMax !== undefined;
    const remote = versioned ? controlProtocolWindow(control) : undefined;
    const selected = versioned ? remote && negotiateProtocol(local, remote) : protocol ?? PROTOCOL_MIN;
    const mismatch = () => Object.assign(new Error(`wire version mismatch: hub speaks ${control.protocolMax ?? control.protocol}, CLI speaks ${protocol ?? PROTOCOL}; stop it with its matching CLI, then upgrade and restart`), { code: 4426 });
    if (selected === undefined) return Promise.reject(mismatch());
    if ((hello.projectId && hello.projectId !== control.projectId) ||
        (hello.instanceId && hello.instanceId !== control.instanceId) ||
        (hello.projectRoot && hello.projectRoot !== control.cwd)) {
      return Promise.reject(Object.assign(new Error("hub project or instance does not match the selected project"), { code: 4404 }));
    }
    const expected = { projectId: hello.projectId ?? control.projectId, instanceId: pin?.instanceId ?? hello.instanceId ?? control.instanceId,
      projectRoot: hello.projectRoot ?? control.cwd };
    const instructedIpc = process.env.AGENTHUB_INSTRUCTED_IPC;
    if (instructedIpc !== undefined && (instructedIpc !== "1" || hello.role !== "console" || instructedIpcClaimed)) return Promise.reject(new Error("invalid or already used instructed control channel"));
    if (instructedIpc !== undefined) instructedIpcClaimed = true;
    return new Promise((resolve, reject) => {
      // A daemon-launched instructed CLI can use only its inherited socket, never a WebSocket.
      const ws = instructedIpc === undefined ? new WebSocket(control.url) : new InstructedIpcSocket(1024 * 1024) as unknown as WebSocket;
      const client = new ControlClient(ws);
      const timer = setTimeout(() => refuse(Object.assign(new Error(`hub connection timed out at ${control.url}`), { code: "AHUB_CONNECT_TIMEOUT" })), timeoutMs);
      const refuse = (error: Error) => { clearTimeout(timer); reject(error); ws.close(); };
      ws.onerror = () => refuse(Object.assign(new Error(`cannot reach hub at ${control.url}`), { code: "AHUB_CONNECT_UNREACHABLE" }));
      ws.onclose = (ev) => {
        clearTimeout(timer);
        // A refused hello carries its reason (bad token, wire version, peer id); say that, not a guess.
        reject(Object.assign(new Error(`hub closed the connection: ${ev.reason || "stale token?"}`), { code: ev.code }));
        for (const done of client.pending.values()) done({ ok: false, error: "hub connection closed" });
        client.pending.clear();
        client.onClose(ev.code, ev.reason);
      };
      ws.onmessage = (ev) => {
        let msg: any;
        try { msg = JSON.parse(String(ev.data)); } catch { return refuse(new Error("invalid hub response")); }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return refuse(new Error("invalid hub response"));
        const done = msg.rid !== undefined ? client.pending.get(msg.rid) : undefined;
        if (!done) {
          if (msg.t === "peer_attached" && msg.standbyId === client.standbyId) {
            client.standby = false;
            client.standbyId = undefined;
          }
          return client.onPush(msg);
        }
        client.pending.delete(msg.rid);
        done(msg);
      };
      ws.onopen = () => void client.request({ t: "hello", token: control.token, ...(hello.role === "tools" && hello.clientPid === undefined ? { clientPid: process.pid } : {}), ...hello, ...expected, clientVersion: VERSION, v: selected, vMin: remote?.vMin === undefined ? selected : Math.max(local.vMin, remote.vMin) }, timeoutMs).then((reply) => {
        if (reply.t !== "welcome" || reply.ok === false) return refuse(new Error(reply.error ?? "hub refused handshake"));
        if ((expected.projectId && reply.projectId !== expected.projectId) ||
            (expected.instanceId && reply.instanceId !== expected.instanceId) ||
            (expected.projectRoot && reply.cwd !== expected.projectRoot)) {
          return refuse(Object.assign(new Error("connected hub has a different project or instance"), { code: 4404 }));
        }
        if (reply.protocol !== undefined && reply.protocol !== selected) return refuse(mismatch());
        client.protocol = selected;
        client.features = Object.freeze(Array.isArray(reply.features) ? reply.features.filter((feature: unknown): feature is string => typeof feature === "string") : []);
        client.welcomeInstanceId = typeof reply.instanceId === "string" && reply.instanceId ? reply.instanceId : undefined;
        client.sessionId = typeof reply.session === "string" && reply.session.length <= 64 ? reply.session : undefined;
        client.standby = reply.standby === true;
        client.standbyId = client.standby && typeof reply.standbyId === "string" ? reply.standbyId : undefined;
        clearTimeout(timer);
        resolve(client);
      });
    });
  }

  /**
   * #1780 T2a-2c: a client over a link inside the daemon process, for an MCP endpoint session. `open` builds the link and gets the two functions the link calls: `receive` with each message the hub
   * sends it, `closed` when the hub closes it. The hello and welcome are the control path's own; a refusal rejects with the close code and reason, as `connect` does.
   */
  static inProcess(open: (receive: (msg: any) => void, closed: (code: number, reason: string) => void) => ControlLink, hello: Record<string, unknown>, timeoutMs = 3000): Promise<ControlClient> {
    let client!: ControlClient;
    const refusedOnClose: { fail?: (error: Error) => void } = {};
    const receive = (msg: any) => {
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
      const done = msg.rid !== undefined ? client.pending.get(msg.rid) : undefined;
      if (!done) {
        if (msg.t === "peer_attached" && msg.standbyId === client.standbyId) { client.standby = false; client.standbyId = undefined; }
        return client.onPush(msg);
      }
      client.pending.delete(msg.rid);
      done(msg);
    };
    const closed = (code: number, reason: string) => {
      refusedOnClose.fail?.(Object.assign(new Error(`hub closed the connection: ${reason || "refused"}`), { code }));
      for (const done of client.pending.values()) done({ ok: false, error: "hub connection closed" });
      client.pending.clear();
      client.onClose(code, reason);
    };
    const link = open(receive, closed);
    client = new ControlClient(link as unknown as WebSocket);
    return new Promise((resolve, reject) => {
      // Every refusal closes the link, as `connect` does: a hello that timed out must not leave a Sock the daemon may still admit and attach a peer to.
      const refuse = (error: Error) => { try { link.close(); } catch { /* the link is already gone */ } reject(error); };
      refusedOnClose.fail = refuse;
      void client.request({ t: "hello", ...hello }, timeoutMs).then(reply => {
        if (reply.t !== "welcome" || reply.ok === false) return refuse(new Error(reply.error ?? "hub refused handshake"));
        client.protocol = typeof reply.protocol === "number" ? reply.protocol : undefined;
        client.features = Object.freeze(Array.isArray(reply.features) ? reply.features.filter((feature: unknown): feature is string => typeof feature === "string") : []);
        client.welcomeInstanceId = typeof reply.instanceId === "string" && reply.instanceId ? reply.instanceId : undefined;
        client.sessionId = typeof reply.session === "string" && reply.session.length <= 64 ? reply.session : undefined;
        client.standby = reply.standby === true;
        client.standbyId = client.standby && typeof reply.standbyId === "string" ? reply.standbyId : undefined;
        refusedOnClose.fail = undefined;
        resolve(client);
      });
    });
  }

  /** Read inert instance policy only from this authenticated, still-current daemon connection. */
  async readExternalInstanceCatalog(projectRoot: string, timeoutMs = 3000): Promise<ExternalInstanceCatalog> {
    const epoch = this.instanceId;
    if (!epoch || !this.isOpen || !["external_adapter_instances", "external_adapter_modules", "peer_instances"].every(feature => this.features.includes(feature))) throw new Error("running hub lacks a live external instance catalog");
    const reply = await this.request({ t: "status" }, timeoutMs);
    const status = reply.status;
    if (!this.isOpen || this.instanceId !== epoch || reply.ok === false || !status || status.instanceId !== epoch || status.cwd !== projectRoot) throw new Error("external instance catalog observation changed");
    const catalog = externalInstanceCatalog(status.externalInstanceCatalog);
    if (catalog.epoch !== epoch || catalog.projectRoot !== projectRoot) throw new Error("external instance catalog binding changed");
    return catalog;
  }

  /** `timeoutMs`: for calls a person waits on. The hub has its own budget; this one only makes sure the CLI never hangs. */
  request(msg: Record<string, unknown>, timeoutMs = 30_000, signal?: AbortSignal): Promise<any> {
    if (process.env.AHUB_CONTROL_WRITE_TIMING !== "1") return this.requestBody(msg, timeoutMs, signal);
    const metadata = controlWriteMetadata(msg);
    if (!metadata) return this.requestBody(msg, timeoutMs, signal);
    return clientWriteTelemetry.run({ kind: metadata.kind }, publicClientTiming, () => controlWriteSpan("client-wait", () =>
      this.requestBody(msg, timeoutMs, signal)));
  }

  private requestBody(msg: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.ws.readyState !== WebSocket.OPEN || this.closing && msg.t !== "request_cancel") return Promise.resolve({ ok: false, error: "hub connection is not open" });
    const invocation = msg.t === "task" && (msg.op === "hub_invoke" || msg.op === "hub_ask");
    const operation = toolWriteOperation(msg), write = operation !== undefined;
    const keyedWrite = write && msg.t === "task";
    if (keyedWrite && msg.args && typeof msg.args === "object" && !Array.isArray(msg.args) && Object.hasOwn(msg.args, "request_id")) {
      const { request_id: key, ...args } = msg.args as Record<string, unknown>;
      if (typeof key !== "string" || !key || key.length > 256 || /[\p{Cc}\p{Cf}]/u.test(key)
        || msg.requestId !== undefined && msg.requestId !== key) {
        return Promise.resolve(toolWriteRefusedReply(msg, undefined, "request_id must be a non-empty echoed request key and agree with requestId"));
      }
      msg = { ...msg, args, requestId: key };
    }
    if (keyedWrite && msg.requestId !== undefined && !this.features.includes(TOOL_WRITE_FEATURE)) {
      return Promise.resolve(toolWriteRefusedReply(msg, typeof msg.requestId === "string" ? msg.requestId : undefined,
        "this daemon does not advertise replay protection; nothing was resubmitted"));
    }
    let wire = msg;
    if (keyedWrite && this.features.includes(TOOL_WRITE_FEATURE) && msg.requestId === undefined) {
      try { wire = { ...msg, requestId: newToolRequestId(this.instanceId ?? "") }; }
      catch { return Promise.resolve({ ok: false, error: "write request identity is unavailable; inspect ahub status before retrying" }); }
    }
    // Protocol 17 has closed lineage replies. Only opt in when the daemon also knows this request field.
    const lineage = msg.t === "lineage_link" || msg.t === "lineage_show"
      || msg.t === "task" && (msg.op === "hub_lineage_link" || msg.op === "hub_lineage_show");
    if (lineage && this.features.includes("execution_lineage_turn")) wire = { ...wire, lineageTurn: true };
    const requestId = typeof wire.requestId === "string" ? wire.requestId : undefined;
    const uncertain = (cause: string) => toolWriteUnknownReply(wire, requestId,
      this.features.includes(TOOL_WRITE_FEATURE) ? cause : `${cause}; this daemon does not advertise replay protection`);
    timeoutMs = controlRequestTimeout(msg, timeoutMs);
    if (signal?.aborted) return Promise.resolve({ ok: false, error: "hub request cancelled before sending" });
    const rid = this.nextRid++;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (reply: any) => {
        this.pending.delete(rid); this.invocations.delete(rid); clearTimeout(timer); signal?.removeEventListener("abort", aborted); resolve(write && reply?.error === "hub connection closed" ? uncertain(reply.error) : reply);
      };
      const abandon = (error: string) => {
        if (!this.pending.has(rid)) return;
        if (invocation && this.ws.readyState === WebSocket.OPEN) {
          try { this.ws.send(JSON.stringify({ t: "request_cancel", request: rid })); } catch { /* Socket close also withdraws admission. */ }
        }
        done(write ? uncertain(error) : { ok: false, error: invocation ? `${error}; ${msg.op === "hub_ask" ? "the question may still be open: it is answered later as a message of kind answer, or never" : "invocation admission unconfirmed, inspect before retrying"}` : error });
      };
      const aborted = () => abandon("hub request cancelled");
      this.pending.set(rid, done);
      if (invocation) this.invocations.add(rid);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) { aborted(); return; }
      timer = timeoutMs ? setTimeout(() => abandon(`no answer from the hub within ${Math.round(timeoutMs / 1000)} s`), timeoutMs) : undefined;
      try { controlWriteSpan("client-send", () => this.ws.send(JSON.stringify({ ...wire, rid }))); }
      catch { abandon("hub request could not be sent"); }
    });
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    if (!this.invocations.size || this.ws.readyState !== WebSocket.OPEN) { this.ws.close(); return; }
    // Withdraw admissions before reporting a graceful close to callers. An abrupt transport loss is fenced by the daemon close handler.
    void Promise.allSettled([...this.invocations].map(request => this.request({ t: "request_cancel", request }, 3000))).finally(() => this.ws.close());
  }
}
