import { applyResumableSuiteLaunchPlan } from "./definitions/native-suite-launch.ts";
import { nativeActivity, type ActivityTable } from "./definitions/native-activity.ts";
import { activityText, updateActivity, type Activity, type ActivityKind } from "../hub/activity.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { renderDigest, replyAudience, replyParent, sanitize, type Envelope, type PeerId, type PeerState } from "../hub/envelope.ts";
import { acpQuotaRefusal, type ACPQuotaRefusal } from "./acp-quota.ts";
import type { PermissionMode } from "../hub/permission-mode.ts";
import { KIMI_MODE_IDS } from "./definitions/kimi-native.ts";
import { QWEN_MODE_IDS, qwenNativeIdentity } from "./definitions/qwen-native.ts";
export { QwenIdentityError } from "./definitions/qwen-native.ts";
import { BasePeer } from "../hub/peers.ts";
import type { DeliveryFailureCause } from "../hub/delivery-failure.ts";
import { peerChildEnv, stopOwnedProcess, trackGroup } from "../hub/child-process.ts";
import { ACP_STOPPED_BEFORE_SETTLEMENT } from "../hub/delivery-hints.ts";
import { AcpOwnedGroup } from "./acp-owned-group.ts";
import type { StartForm, ModelOverrideSelection } from "./registry-types.ts";
import { assessVersion, readTrust } from "./compat.ts";
import { acpLogicalModelId, acpModelAdvertisement, type AcpModelAdvertisement, type AcpModelPolicy } from "./acp-model-policy.ts";
import { isNativeModelToken } from "./model-token.ts";
import { sessionModelId, updatedModelId } from "./acp-session-model.ts";
import type { ModelObservation } from "../hub/events.ts";
import type { CapabilityManifest } from "../hub/capabilities.ts";
import { acpManifest } from "./native-capabilities.ts";

/** Safe to reconstruct at the daemon boundary without copying native fields or messages. */
export class AcpSessionIdentityError extends Error {
  constructor(readonly missing: boolean) {
    const reason = missing ? "returned no usable ID" : "returned a different ID";
    super(`Native ACP load did not confirm the requested conversation. session/load ${reason}. Resume requires the exact requested sessionId. Preserve prior work before starting a separate session without --session-id.`);
  }
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string; // allow_once | allow_always | reject_once | reject_always
}
export interface PermissionRequest {
  peer: PeerId;
  title: string;
  options: PermissionOption[];
  /** Native ACP tool kind, when the request reports it. Never inferred from its title. */
  kind?: string;
  /** The tool's name alone, when the adapter knows it apart from the title (which can quote the payload). */
  tool?: string;
  /** An always-ask class call (#636): the host never answers it on its own, not even for an unattended hub. */
  classed?: true;
}

/** What the host's always-ask gate says about one request (#636): the approval text it must show, and a class-budget choice when one applies. */
export interface ActionGateVerdict {
  title: string;
  /** The person cannot see the complete command: no allow option or class-budget grant is valid. */
  denyOnly?: true;
  /** A person's explicit choice to approve the classes for the rest of the session's budget (`label` names them); never an ordinary allow. */
  budget?: { label: string; approve(): boolean };
}
/** The option id of that choice. The agent never sees it: it is answered with the agent's own allow_once. */
export const ACTION_BUDGET_OPTION = "agent-hub:action-budget";

export interface ACPUsageDiagnostic {
  source: "usage_update" | "prompt_result";
  availability: "known" | "unsupported" | "invalid";
  shape: "total" | "input-output" | "context-used" | "none";
  contextUsed?: number;
  contextCapacity?: number;
  total?: number;
}

/**
 * One prompt's own token counters from its result's `usage` (Jcode 0.99.1: `inputTokens`, `outputTokens`, optional `cachedReadTokens` and `cachedWriteTokens`; a result with several provider
 * calls carries their sum). Per turn, not a session total, and the provider's `totalTokens` is deliberately not read: Jcode adds the cached read on top of an input that already contains it for
 * OpenAI-style providers, so that total double counts. Input and output must both be non-negative safe integers, else the whole record is unknown; an optional bucket that is present but
 * malformed is dropped alone (unknown, never zero). Counters only: nothing else of the payload escapes.
 */
export interface ACPTurnUsage { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
export function acpTurnUsage(result: unknown): ACPTurnUsage | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const usage = (result as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (!count(u.inputTokens) || !count(u.outputTokens)) return undefined;
  return { inputTokens: u.inputTokens, outputTokens: u.outputTokens, ...(count(u.cachedReadTokens) ? { cacheReadTokens: u.cachedReadTokens } : {}), ...(count(u.cachedWriteTokens) ? { cacheWriteTokens: u.cachedWriteTokens } : {}) };
}

/** Counter-only projection: no source payload, text, tools or metadata escapes. */
export function normalizeACPUsage(value: unknown, source: ACPUsageDiagnostic["source"] = "usage_update"): ACPUsageDiagnostic {
  const unknown: ACPUsageDiagnostic = { source, availability: "unsupported", shape: "none" };
  if (!value || typeof value !== "object" || Array.isArray(value)) return unknown;
  const raw = value as Record<string, unknown>;
  const f = raw.usage && typeof raw.usage === "object" && !Array.isArray(raw.usage) ? raw.usage as Record<string, unknown> : raw;
  const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  for (const key of ["totalTokens", "total_tokens"]) {
    if (f[key] === undefined) continue;
    const shape = "total";
    return valid(f[key]) ? { source, availability: "known", shape, total: f[key] } : { source, availability: "invalid", shape };
  }
  for (const [input, output] of [["inputTokens", "outputTokens"], ["input_tokens", "output_tokens"]]) {
    if (f[input!] === undefined && f[output!] === undefined) continue;
    const a = f[input!], b = f[output!];
    return valid(a) && valid(b) && Number.isFinite(a + b) ? { source, availability: "known", shape: "input-output", total: a + b } : { source, availability: "invalid", shape: "input-output" };
  }
  // Either half of the pair names an occupancy update: one with `size` but no `used` (or the reverse) is a malformed reading, which must invalidate the previous value, not vanish as unrelated.
  if (f.used !== undefined || f.size !== undefined) {
    if (!valid(f.used) || !valid(f.size) || !Number.isSafeInteger(f.used) || !Number.isSafeInteger(f.size) || f.size <= 0) return { source, availability: "invalid", shape: "context-used" };
    // Qwen 0.24.7 derives this from collectContextData: occupancy is not cumulative consumption.
    return { source, availability: "unsupported", shape: "context-used", contextUsed: f.used, contextCapacity: f.size };
  }
  return unknown;
}

export interface AcpOptions {
  /** Fixed Qwen factory only. Configured transports never consult the governor. */
  suiteProjectRoot?: string;
  /** Trusted host declaration, never inferred from an instance suffix or advertised agent text. */
  kind?: string;
  /** e.g. ["kimi", "acp"]. `opencode acp` fits the same adapter. */
  cmd: string[];
  /** Coordinator-visible selected model only; contains no prompts or command arguments. */
  launchModel?: string;
  /** Fixed factory receipt policy only; absent means live model changes are unavailable. */
  modelPolicy?: AcpModelPolicy;
  /** Testing/host deadline seam; defaults to the existing ACP handshake bound. */
  modelSetterTimeoutMs?: number;
  /** Host/test trust-record path; omitted uses the existing person-owned compatibility record. */
  modelTrustFile?: string;
  getModelOverride?: () => ModelOverrideSelection | undefined;
  permissionMode?: PermissionMode;
  /** Presence replaces all identity-inferred native mode and quota policy. */
  nativePolicy?: { modes?: Partial<Record<PermissionMode, string>>; readOnly?: string; lockedReadOnly?: boolean };
  /** Configured ACP execution requires a host-captured process-group ownership proof. */
  requireOwnedGroup?: boolean;
  /** Production Qwen only; legacy benchmark adapters retain their own native policy. */
  qwen025?: boolean;
  /** A production adapter's source-pinned identity; no table is inferred from it. */
  expectedAgent?: { name: string; version: string | ((version: unknown) => boolean) };
  /** Vendors with uncertain load semantics must explicitly echo the restored identity. */
  requireLoadSessionEcho?: boolean;
  /** Bound for native mode acknowledgement; defaults to the handshake deadline. */
  permissionModeTimeoutMs?: number;
  /** Load this earlier session (ACP `session/load`) instead of starting a new one: crash recovery, issue #37. */
  resumeSessionId?: string;
  suiteNotice?: (message: string) => void;
  cwd: string;
  /** Optional launch environment; recovery authority is always removed before spawn. */
  env?: NodeJS.ProcessEnv;
  watchdogMs?: number;
  /** #542 D4: how long an open tool call keeps a silent turn alive; defaults to 30 minutes, never below the watchdog. */
  toolCeilingMs?: number;
  /** Activity display coalescing; captured by the host at the next adapter start. */
  activityBatchMs?: number;
  /** Bound for a journal-less watchdog cancellation to report its prompt; defaults to the 30 s ACP handshake cap. */
  cancelWaitMs?: number;
  /** ACP stdio MCP servers for the session (the hub's task tools). */
  mcpServers?: { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[];
  /** Appended to the standing instruction of the first delivery (role contract). */
  preamble?: string;
  /** The session's running token total from `usage_update` (checked totalTokens or input/output pair; `used` context occupancy is diagnostic only). Cumulative, not a delta. */
  onTokens?: (sessionTotal: number, sessionId: string) => void;
  /** One finished prompt's own counters (see `acpTurnUsage`), once per prompt that reported them; never a session total, so it never feeds `onTokens`. The sessionId is the adapter's own. */
  onTurnUsage?: (usage: ACPTurnUsage, sessionId: string) => void;
  /** The prompt rejected or ended without normal completion, even when it streamed partial text.
   *  Same shape as Pi's onTurnFailure; a stale cancelled turn never reports. */
  onTurnFailure?: (envs: Envelope[], reason: string) => Promise<void> | void;
  /** The sessionId is the adapter's own: the daemon binds a context reading to it, not to a lookup of its own (#285). */
  onUsageDiagnostic?: (observation: ACPUsageDiagnostic, sessionId: string) => void;
  /** Return true only when the current-session refusal has an authoritative quota pause; otherwise hold delivery. */
  onQuotaRefusal?: (window: ACPQuotaRefusal) => boolean;
  /** Resolve with an optionId, or undefined to cancel. Absent = every request is cancelled.
   *  A request whose payload could not be resolved is titled as such and carries no session-wide allow option. */
  onPermission?: (req: PermissionRequest, signal?: AbortSignal) => Promise<string | undefined>;
  /** Tool titles approved once without asking: the hub's own tools, as Codex gets them (issue #72). Exact names only. */
  autoApprove?: (toolTitle: string) => boolean;
  /**
   * Always-ask (#636): given a request's tool names, kind and arguments, a verdict only when a person must be asked, else undefined (the
   * request then follows the permission mode as before). A verdict beats `autoApprove`, withholds `allow_always` and carries the approval text.
   */
  actionGate?: (call: { names: readonly string[]; kind?: string; input: unknown }, session: string) => ActionGateVerdict | undefined;
  /**
   * #1601: the open-tool ceiling cancelled this turn. Carries the ceiling in milliseconds and nothing else, so a host can log the
   * cause class and its minutes for a kind whose own log lines are withheld, without a tool title or any native text.
   */
  onToolCeiling?: (info: { ceilingMs: number }) => void;
  /** Transient person-only stream; no native update escapes through another observer. */
  onActivity?: (item: Activity) => void;
  activityKinds?: ActivityTable;
  isPrivateTurn?: () => boolean;
  log?: (line: string) => void;
}

const HANDSHAKE_MS = 30_000;
/** Tool calls whose arguments are remembered until their permission request arrives. */
/** Sessions whose command list may wait for the bind (see `earlyCommands`). */
const EARLY_COMMANDS_MAX = 8;
const TOOL_INPUT_CAP = 64;
/** #1601: 60 minutes, not the legacy 30, because this repository's own instructions expect a gate run to wait up to 50
 *  (`dot remote verify . --wait 50m`). A tool call that reports no progress for that long is still cancelled here. */
export const TOOL_CEILING_MS = 60 * 60_000;
export const ACTIVITY_BATCH_MS = 50;

export interface ManagedAcpLaunch {
  readonly generation: string;
  readonly cwd: string;
  readonly sessionId: string;
}
interface ManagedAcpLaunchRecord {
  readonly id: PeerId;
  readonly options: AcpOptions;
  readonly proc: ChildProcessWithoutNullStreams;
  readonly proof: AcpOwnedGroup;
  readonly receipt: Readonly<ManagedAcpLaunch>;
}
// Host evidence is deliberately outside runtime properties: copied metadata, private-field names
// and an overridden start/recovery getter cannot manufacture a verified managed spawn.
const managedLaunches = new WeakMap<object, ManagedAcpLaunchRecord>();
function currentManagedLaunch(peer: unknown, expectedOptions: AcpOptions): ManagedAcpLaunchRecord | undefined {
  if (!peer || (typeof peer !== "object" && typeof peer !== "function")) return undefined;
  const record = managedLaunches.get(peer);
  if (!record) return undefined;
  const id = Object.getOwnPropertyDescriptor(peer, "id");
  if (id?.value !== record.id || record.options !== expectedOptions || record.proc.exitCode !== null || record.proc.signalCode !== null) return undefined;
  return record;
}
/** Exact host options identity is required; a factory that copies/replaces those options has no host binding. */
export function managedAcpLaunch(peer: unknown, expectedOptions: AcpOptions): Readonly<ManagedAcpLaunch> | undefined {
  return currentManagedLaunch(peer, expectedOptions)?.receipt;
}
/** Recheck the actual captured owned group after an await, then require the same current launch. */
export async function verifyManagedAcpLaunch(peer: unknown, expectedOptions: AcpOptions): Promise<boolean> {
  const record = currentManagedLaunch(peer, expectedOptions);
  if (!record) return false;
  try { await record.proof.verify(); }
  catch {
    if (peer && typeof peer === "object" && managedLaunches.get(peer) === record) managedLaunches.delete(peer);
    return false;
  }
  return currentManagedLaunch(peer, expectedOptions) === record;
}

/**
 * The canonical tool binding (#138): an announced `<tool> (<server> MCP Server)` title resolves to
 * `mcp__<server>__<tool>` only when <server> is one this session was configured with. A title that
 * quotes argument JSON or names an unconfigured server resolves to nothing.
 */
export function canonicalMcpToolName(announcedTitle: string | undefined, serverNames: readonly string[] | undefined): string | undefined {
  const m = announcedTitle?.match(/^([\w-]{1,80}) \((.+) MCP Server\)$/);
  return m && serverNames?.some((name) => name === m[2]) ? `mcp__${m[2]}__${m[1]}` : undefined;
}

class RpcTimeoutError extends Error {}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/** Streamed argument text as a payload: a complete JSON object, or nothing (a partial stream is not what will run). */
function jsonObject(text: string | undefined): object | undefined {
  try {
    const v = text === undefined ? undefined : JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** ACP client (JSON-RPC 2.0, newline-delimited, over the child's stdio). One session, one prompt in flight. */
export class AcpPeer extends BasePeer {
  readonly deliveryOnly: boolean = true;
  readonly hubOwned: boolean = true;
  readonly form: StartForm = "headless";
  private permissionMode: PermissionMode;
  private readonly nativePolicy: AcpOptions["nativePolicy"];
  private modeUnknown = false;
  private modelUnknown = false;
  private readonly modelPolicy: AcpModelPolicy | undefined;
  private modelAdvertisement: AcpModelAdvertisement | undefined;
  private modelBaseline: string | undefined;
  private modelSelected: string | undefined;
  private modelObservation: object = {};
  /** #1402: the model id the session reports now, kept whatever the override policy; `turnModel` is its value when the turn's prompt was sent. Neither is ever invented. */
  private sessionModel: string | undefined;
  private turnModel: string | undefined;
  private modelBinding: { proc: ChildProcessWithoutNullStreams; session: string; proof: AcpOwnedGroup } | undefined;
  private modelTurn: { turn: number; selection: ModelOverrideSelection; target: string; sent: boolean; acknowledged: boolean } | undefined;
  private kimiAgent = false;
  private qwenAgent = false;
  /** #445 C1: the agent identity from `initialize`, and the latest `available_commands_update` of the CURRENT session (an update that arrives before the session id is bound waits in `earlyCommands`). */
  private agentIdentity: { name: unknown; version: unknown } | undefined;
  private commands: { sessionId: string; update: unknown; at: number } | undefined;
  private binding = false;
  /**
   * Lists that arrive while the session is being bound, by the session they name. `readline` hands every line of one stdout chunk to `onLine` before `start()` resumes
   * from `await session/new`, so on a loaded machine the reply, the bound session's list and another session's list can all arrive while `binding` is still true. A
   * single slot let the last of them win; keyed by session, a list for another session can neither replace nor stand in for the bound one. Bounded: an agent that names
   * more sessions than this only loses the oldest.
   */
  private earlyCommands = new Map<string, { sessionId: string; update: unknown; at: number }>();
  private availableModes = new Set<string>();
  private proc: ChildProcessWithoutNullStreams | undefined;
  private ownedGroup: { proc: ChildProcessWithoutNullStreams; proof: AcpOwnedGroup } | undefined;
  private sessionId = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private chunks: string[] = [];
  private readonly toolInputs = new Map<string, unknown>();
  private readonly toolText = new Map<string, string>(); // streamed argument text, per call, until it finishes
  private readonly toolTitles = new Map<string, string>(); // the title a call was announced with, per call id (#138)
  private readonly openTools = new Map<string, string>(); // this turn's started, unfinished tool calls (#542 D4)
  private readonly staleCalls = new Set<string>(); // calls a closed turn left unfinished, so their late frames name that turn, not this one (#2274)
  private lastSignAt = 0;
  private primed = false;
  private turn = 0; // generation: a prompt cancelled by the watchdog must not touch the turn that followed it
  private stopping = false;
  private activeDeliveryId: string | undefined;
  private activeLegacy: { turn: number; envs: Envelope[] } | undefined;
  private deliveryAccepted = false;
  /** What the running turn answers: its delivery plus whatever the transport took into it mid-turn (#572). */
  private turnEnvs: Envelope[] = [];
  private steerIds: string[] = [];
  private cancelWait: { turn: number; successor: number; timer: ReturnType<typeof setTimeout>; reported: boolean; released: Promise<void>; release: () => void } | undefined;
  private promptActivity = false;
  private activityOpen = false;
  private activityPrivate = false;
  private activityStub = false;
  private activityStarted = 0;
  private activityPending: { kind: "message" | "thought"; text: string } | undefined;
  private activityTimer: ReturnType<typeof setTimeout> | undefined;
  private emitActivity(kind: ActivityKind, text: string): void {
    if (!this.opts.onActivity || !this.activityOpen) return;
    // Privacy latches for the whole turn, even when the associated task closes mid-turn.
    try { this.activityPrivate ||= this.opts.isPrivateTurn?.() === true; } catch { this.activityPrivate = true; }
    if (this.activityPrivate) {
      if (this.activityStub) return;
      this.activityStub = true; kind = "private"; text = "Private turn: activity withheld";
    }
    try { this.opts.onActivity({ kind, text: activityText(text), at: Date.now(), turn: this.turn }); } catch { /* watch cannot affect delivery */ }
  }
  private flushActivity(): void {
    clearTimeout(this.activityTimer); this.activityTimer = undefined;
    const pending = this.activityPending; this.activityPending = undefined;
    if (pending) this.emitActivity(pending.kind, pending.text);
  }
  private updateWatch(u: unknown): void {
    if (!this.opts.onActivity) return;
    const item = updateActivity(u);
    if (!item) return;
    if (item.kind === "message" || item.kind === "thought") {
      if (this.activityPending?.kind !== item.kind || (this.activityPending.text.length + item.text.length > 4096)) this.flushActivity();
      if (this.activityPending) this.activityPending.text += item.text;
      else this.activityPending = { kind: item.kind, text: item.text };
      this.activityTimer ??= setTimeout(() => this.flushActivity(), this.opts.activityBatchMs ?? ACTIVITY_BATCH_MS);
      this.activityTimer.unref?.();
    } else { this.flushActivity(); this.emitActivity(item.kind, item.text); }
  }
  private clearActivity(): void {
    clearTimeout(this.activityTimer); this.activityTimer = undefined; this.activityPending = undefined;
  }
  private endActivity(reason: string, discardPending = false): void {
    if (discardPending) this.clearActivity(); else this.flushActivity();
    this.emitActivity("turn_end", `${reason}; ${Date.now() - this.activityStarted} ms`);
    this.activityOpen = false;
  }
  private readonly permissionWaits = new Set<AbortController>();

  protected override setState(next: PeerState): void {
    if (next === "offline") { managedLaunches.delete(this); this.clearActivity(); this.cancelPermissions(); }
    super.setState(next);
  }

  private cancelPermissions(): void {
    for (const wait of this.permissionWaits) wait.abort();
    this.permissionWaits.clear();
  }

  constructor(
    id: PeerId,
    private readonly opts: AcpOptions,
    private readonly activityKinds = opts.activityKinds,
  ) {
    super(id, opts.watchdogMs);
    this.modelPolicy = opts.modelPolicy ? Object.freeze({ ...opts.modelPolicy, admission: Object.freeze({ ...opts.modelPolicy.admission }) }) : undefined;
    if (opts.modelSetterTimeoutMs !== undefined && (!Number.isSafeInteger(opts.modelSetterTimeoutMs) || opts.modelSetterTimeoutMs <= 0 || opts.modelSetterTimeoutMs > HANDSHAKE_MS)) throw new Error("ACP model acknowledgement deadline must fit the handshake bound");
    this.nativePolicy = opts.nativePolicy === undefined ? undefined : { ...opts.nativePolicy, ...(opts.nativePolicy.modes === undefined ? {} : { modes: { ...opts.nativePolicy.modes } }) };
    this.permissionMode = this.nativePolicy?.lockedReadOnly ? "ask" : opts.permissionMode ?? "ask";
  }

  recoveryMetadata(): Record<string, unknown> {
    return { launch: { kind: "acp", ...(this.opts.launchModel ? { model: this.opts.launchModel } : {}) }, ...(this.sessionId ? { sessionId: this.sessionId } : {}) };
  }
  get rotationQuiescence() {
    return {
      turnEnded: this.state === "idle" && !this.cancelWait && !this.activeDeliveryId && !this.activeLegacy,
      toolCallOpen: this.openTools.size > 0 || this.permissionWaits.size > 0,
    };
  }
  get nativeSession(): string | undefined {
    const session = this.recoveryMetadata().sessionId;
    return typeof session === "string" ? session : undefined;
  }

  async start(): Promise<void> {
    managedLaunches.delete(this);
    this.modelBinding = undefined; this.modelAdvertisement = undefined; this.modelBaseline = undefined; this.modelSelected = undefined; this.modelUnknown = false; this.modelTurn = undefined;
    if (this.opts.requireOwnedGroup && this.proc) throw new Error("Configured ACP still has a process; stop it before starting another");
    this.stopping = false;
    this.staleCalls.clear(); this.openTools.clear(); // #2383: a fresh process opens a fresh session, so no call id of the old one can name it
    this.binding = true; this.earlyCommands.clear(); // #445 C1: a new process starts a new session (the bind below drops the old list)
    const launchedId = this.id;
    const launchedCwd = this.opts.cwd;
    const [bin, ...args] = this.opts.cmd;
    const launchEnv = peerChildEnv(this.id, { ...process.env, ...(this.opts.env ?? {}) });
    const plan = this.opts.suiteProjectRoot ? await applyResumableSuiteLaunchPlan("qwen", this.opts.suiteProjectRoot,
      [...args.filter(arg => arg !== "acp"), ...(this.opts.resumeSessionId ? ["--resume", this.opts.resumeSessionId] : [])],
      launchEnv, line => (this.opts.suiteNotice ?? this.opts.log)?.(line)) : undefined;
    if (this.stopping) return;
    // Its own process group, stopped as a whole (#115, as Codex's in #113): an agent CLI may be a launcher with a native child.
    const proc = spawn(bin!, args, { cwd: launchedCwd, env: { ...plan?.env, ...launchEnv }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    this.proc = proc;
    trackGroup(proc);
    proc.on("error", (e) => { if (!this.opts.requireOwnedGroup || this.proc === proc) this.down(`spawn failed: ${e.message}`); });
    proc.on("exit", (code) => { if (!this.opts.requireOwnedGroup || this.proc === proc) this.down(`exited with code ${code}`); });
    proc.stdin.on("error", () => {}); // EPIPE from a child that died; `exit` / `error` already report it
    proc.stderr.on("data", (d) => this.opts.log?.(this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP stderr output withheld" : `[${this.id}] ${String(d).trimEnd()}`));
    createInterface({ input: proc.stdout }).on("line", (line) => { if (!this.modelPolicy || this.proc === proc) this.onLine(line); });

    const handshake = async () => {
      const init = await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      // The configured peer id and command are labels, not an agent-specific mode contract.
      // Installed Kimi Code CLI's ACP initialize advertises this exact name.
      this.kimiAgent = this.nativePolicy === undefined && init?.agentInfo?.name === "Kimi Code CLI";
      this.agentIdentity = { name: init?.agentInfo?.name, version: init?.agentInfo?.version };
      const expected = this.opts.expectedAgent, version = init?.agentInfo?.version;
      if (expected && (init?.agentInfo?.name !== expected.name || !(typeof expected.version === "function" ? expected.version(version) : version === expected.version))) throw new Error("native ACP identity is not verified for this production adapter");
      const qwen = qwenNativeIdentity(this.id, this.opts.qwen025, init, this.opts.kind);
      this.qwenAgent = this.nativePolicy === undefined && qwen;
      const resume = this.opts.resumeSessionId;
      if (!resume) return this.request("session/new", { cwd: this.opts.cwd, mcpServers: this.opts.mcpServers ?? [] });
      // The agent replays the session as updates while it loads; they arrive before the peer is idle, so none of
      // them is taken for an answer.
      if (!init?.agentCapabilities?.loadSession) throw new Error(`${this.id} cannot load an earlier session (the agent offers no loadSession)`);
      const loaded = await this.request("session/load", { sessionId: resume, cwd: this.opts.cwd, mcpServers: this.opts.mcpServers ?? [] });
      if ((loaded?.sessionId !== undefined && loaded.sessionId !== resume) || (this.opts.requireLoadSessionEcho && loaded?.sessionId !== resume)) {
        if (this.nativePolicy === undefined) throw new Error("native ACP load did not confirm the requested conversation; no restored session is claimed");
        throw new AcpSessionIdentityError(typeof loaded?.sessionId !== "string" || !loaded.sessionId);
      }
      return { ...loaded, sessionId: resume };
    };
    try {
      if (this.opts.requireOwnedGroup) {
        const proof = await AcpOwnedGroup.capture(proc);
        this.ownedGroup = { proc, proof };
        if (this.proc !== proc || this.stopping) throw new Error("Configured ACP process ownership could not be verified");
      }
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`${this.id} did not complete the ACP handshake within ${HANDSHAKE_MS / 1000} s`)), HANDSHAKE_MS).unref();
      });
      const session = await Promise.race([handshake(), timeout]);
      const nativeSession = session?.sessionId;
      if (this.nativePolicy !== undefined && (typeof session?.sessionId !== "string" || !session.sessionId.trim()
        || Buffer.byteLength(session.sessionId) > 4096 || /[\p{Cc}\p{Cf}]/u.test(session.sessionId))) {
        throw new Error("Configured ACP did not provide a valid native session identity");
      }
      this.sessionId = session.sessionId;
      this.sessionModel = sessionModelId(session, this.modelPolicy); this.turnModel = undefined;
      const modelPolicy = this.modelPolicy;
      if (modelPolicy && this.modelAdmitted()) {
        const advertisement = acpModelAdvertisement(modelPolicy, session);
        if (advertisement && typeof this.sessionId === "string" && this.sessionId.length > 0) {
          try {
            const proof = await AcpOwnedGroup.capture(proc);
            await proof.verify();
            if (this.proc === proc && !this.stopping) {
              this.modelBinding = { proc, session: this.sessionId, proof };
              this.modelAdvertisement = advertisement;
              this.modelSelected = advertisement.current;
              this.modelBaseline = this.opts.launchModel === undefined ? advertisement.current : advertisement.available.includes(this.opts.launchModel) ? this.opts.launchModel : undefined;
            }
          } catch {
            this.opts.log?.("ACP model process ownership is unverified; live model changes are unavailable, inspect status and restart before retrying");
          }
        }
      }
      this.binding = false;
      this.adoptEarlyCommands(session.sessionId);
      this.onDoing?.("reset");
      const modes: unknown = session.modes?.availableModes;
      this.availableModes = new Set(Array.isArray(modes) ? modes.flatMap((mode) => typeof mode?.id === "string" ? [mode.id] : []) : []);
      // A recovered session can retain a previous runtime opt-in. An advertised non-default mode
      // must be reset for the configured ask default before any prompt; a fresh ask session stays untouched.
      const resetResumed = this.opts.resumeSessionId && typeof session.modes?.currentModeId === "string" && session.modes.currentModeId !== KIMI_MODE_IDS.ask;
      // Other ACP vendors retain their native policy, including reported non-default modes on resume.
      if (this.nativePolicy?.lockedReadOnly) await this.applyNativeMode(this.nativePolicy.readOnly, "ask");
      else if (this.nativePolicy?.modes !== undefined || this.qwenAgent || (this.kimiAgent && (this.permissionMode !== "ask" || resetResumed))) await this.setPermissionMode(this.permissionMode);
      if (this.opts.requireOwnedGroup) {
        const owned = this.ownedGroup;
        if (!owned || owned.proc !== proc || this.proc !== proc || this.stopping) throw new Error("Configured ACP process ownership could not be verified");
        await owned.proof.verify();
        if (this.proc !== proc || this.stopping) throw new Error("Configured ACP process ownership could not be verified");
        if (typeof nativeSession !== "string" || !nativeSession.trim() || Buffer.byteLength(nativeSession) > 4096 || /[\p{Cc}\p{Cf}]/u.test(nativeSession)) throw new Error("Configured ACP did not provide a valid native session identity");
        if (this.id !== launchedId || this.opts.cwd !== launchedCwd || this.sessionId !== nativeSession) throw new Error("Configured ACP peer identity changed during startup");
        managedLaunches.set(this, { id: launchedId, options: this.opts, proc, proof: owned.proof,
          receipt: Object.freeze({ generation: randomUUID(), cwd: launchedCwd, sessionId: nativeSession }) });
      }
    } catch (e) {
      managedLaunches.delete(this);
      this.setState("offline");
      if (this.proc === proc) {
        if (this.opts.requireOwnedGroup) {
          const owned = this.ownedGroup;
          if (owned?.proc === proc) {
            await owned.proof.stop().then(() => { if (this.proc === proc) { this.proc = undefined; this.ownedGroup = undefined; } }, () => this.opts.log?.("Configured ACP process group shutdown incomplete"));
          } else {
            proc.stdin.end(); // No ownership proof: only close our pipe, never fall back to signals or tree discovery.
            if (await AcpOwnedGroup.confirmGone(proc) && this.proc === proc) { this.proc = undefined; this.ownedGroup = undefined; }
            else this.opts.log?.("Configured ACP process ownership could not be verified; no process signals were sent");
          }
        } else await stopOwnedProcess(proc, { group: true }).then(() => { if (this.proc === proc) this.proc = undefined; }, (stop: Error) => this.opts.log?.(`[${this.id}] ${stop.message}`));
      }
      throw e;
    }
    this.setState("idle");
  }

  private modelAdmitted(): boolean {
    const policy = this.modelPolicy;
    if (!policy || !policy.receipt || this.agentIdentity?.name !== policy.agentName || this.agentIdentity.version !== policy.version) return false;
    if (policy.admission.compatId !== undefined) {
      // Verified and compatible-line admission does not depend on a trust record. A trusted exception is re-read,
      // so revocation during a setter await cannot authorize the following prompt.
      return assessVersion(policy.admission.compatId, policy.version, []).ok
        || assessVersion(policy.admission.compatId, policy.version, readTrust(this.opts.modelTrustFile)).ok;
    }
    return policy.admission.nativeIdentity === true;
  }
  /** Current owned-session readiness, not an assertion about a provider's served model. */
  get modelOverrideState(): Readonly<{ available: boolean; version?: string; baseline?: string }> {
    const binding = this.modelBinding;
    const version = this.agentIdentity?.version;
    const available = !!binding && this.modelAdmitted() && !this.modelUnknown && !this.stopping && this.state !== "offline"
      && this.proc === binding.proc && binding.proc.exitCode === null && binding.proc.signalCode === null
      && this.sessionId === binding.session && !!this.modelAdvertisement && !!this.modelBaseline;
    return { available, ...(available ? { baseline: this.modelBaseline! } : {}),
      ...(isNativeModelToken(version) && /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version) ? { version } : {}) };
  }
  acceptsModelOverride(model: string): boolean {
    return this.modelOverrideState.available && isNativeModelToken(model) && this.modelAdvertisement!.available.includes(model);
  }
  /** #1402: the model the session was on when the turn that just ended started, read once at its `turn_end` (`session`: the agent's own current model id, not a per-response one). Absent records nothing. */
  observedModel(): ModelObservation | undefined {
    const model = this.turnModel; this.turnModel = undefined;
    return model ? { model, evidence: "session" } : undefined;
  }
  private observeModelId(model: unknown): void {
    this.modelObservation = {};
    const logical = this.modelPolicy && acpLogicalModelId(this.modelPolicy, model);
    if (!logical || !this.modelAdvertisement?.available.includes(logical)) {
      this.modelAdvertisement = undefined; this.modelSelected = undefined;
    } else this.modelSelected = logical;
  }
  private acknowledgeModel(): void {
    const selected = this.modelTurn;
    if (!selected || !selected.sent || selected.acknowledged || selected.turn !== this.turn || this.stopping || this.modelUnknown
      || !this.modelOverrideState.available || this.modelSelected !== selected.target) return;
    selected.acknowledged = true;
    selected.selection.applied();
  }
  private async selectTurnModel(turn: number): Promise<void> {
    const selected = this.modelTurn, binding = this.modelBinding, policy = this.modelPolicy;
    if (!selected || !binding || !policy) throw new Error("ACP model setter is unavailable; restart this peer before retrying");
    const current = () => turn === this.turn && this.modelTurn === selected && this.modelBinding === binding
      && this.proc === binding.proc && this.sessionId === binding.session && !this.stopping && !this.modelUnknown;
    const verify = async () => {
      try { await binding.proof.verify(); }
      catch {
        if (this.modelBinding === binding) this.modelBinding = undefined;
        throw new Error("ACP model process ownership could not be verified; restart this peer before retrying");
      }
    };
    await verify();
    if (!current() || !this.acceptsModelOverride(selected.target)) throw new Error("ACP model session or advertisement changed; inspect status and retry");
    if (this.modelSelected === selected.target) return;
    const observation = this.modelObservation;
    const wire = this.modelAdvertisement?.wire[selected.target];
    if (!wire) throw new Error("ACP model has no exact advertised wire binding; inspect model choices and retry");
    try {
      const result = await this.request(policy.setter === "set_model" ? "session/set_model" : "session/set_config_option",
        policy.setter === "set_model" ? { sessionId: binding.session, modelId: wire } : { sessionId: binding.session, configId: "model", value: wire }, this.opts.modelSetterTimeoutMs ?? HANDSHAKE_MS);
      if (policy.setter === "set_config_option" && this.modelObservation === observation && result?.configOptions !== undefined) {
        this.modelAdvertisement = acpModelAdvertisement(policy, result);
        this.modelSelected = this.modelAdvertisement?.current;
        this.modelObservation = {};
      }
    } catch (error) {
      if (error instanceof RpcTimeoutError && current()) {
        if (this.activeDeliveryId) this.delivery({ id: this.activeDeliveryId, state: "failed_safe", reason: "ACP model acknowledgement timed out before a prompt was sent; restart this peer before retrying", failureCause: "timeout" });
        this.activeDeliveryId = undefined; this.activeLegacy = undefined;
        this.modelUnknown = true; this.turn++; this.setState("offline");
        await this.stop();
        throw new Error("ACP model change was not acknowledged; native selection is unknown, restart this peer before sending work");
      }
      throw new Error("ACP model setter refused the change; inspect model status and retry");
    }
    if (this.modelObservation === observation) this.modelSelected = selected.target;
    await verify();
    if (!current() || !this.acceptsModelOverride(selected.target) || this.modelSelected !== selected.target) throw new Error("ACP model session or advertisement changed; inspect status and retry");
  }

  getPermissionMode(): PermissionMode { return this.permissionMode; }

  /** Whether this peer's permission requests pass through an always-ask gate (#636). */
  get actionGated(): boolean { return this.opts.actionGate !== undefined; }
  /** Offline does not certify shutdown: retain the original runtime until its owned group is confirmed gone. */
  get pendingOwnedProcess(): boolean { return this.opts.requireOwnedGroup === true && this.proc !== undefined; }
  get permissionModeState(): PermissionMode | "unknown" | "unmanaged" {
    return this.nativePolicy?.lockedReadOnly || this.nativePolicy?.modes !== undefined || this.kimiAgent || this.qwenAgent
      ? this.modeUnknown ? "unknown" : this.permissionMode : "unmanaged";
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (this.nativePolicy?.lockedReadOnly) throw new Error(`${this.id} permission mode is locked read-only; runtime changes are refused`);
    const modes = this.nativePolicy !== undefined ? this.nativePolicy.modes : this.qwenAgent ? QWEN_MODE_IDS : this.kimiAgent ? KIMI_MODE_IDS : undefined;
    if (modes === undefined) throw new Error(`${this.id} permission mode ${mode} unmanaged: this ACP agent has no verified mode mapping; use Kimi Code CLI or add an agent-specific mapping`);
    await this.applyNativeMode(modes[mode], mode);
  }

  private async applyNativeMode(id: string | undefined, mode: PermissionMode): Promise<void> {
    if (this.modeUnknown) throw new Error(`${this.id} permission mode unknown after an unanswered change; restart the peer before changing modes`);
    if (typeof id !== "string" || !id || !this.sessionId || !this.proc || !this.availableModes.has(id)) throw new Error(`${this.id} permission mode ${mode} unavailable: session does not offer ${id}`);
    try {
      await this.request("session/set_mode", { sessionId: this.sessionId, modeId: id }, this.opts.permissionModeTimeoutMs ?? HANDSHAKE_MS);
    } catch (error) {
      if (error instanceof RpcTimeoutError) {
        // No reply means the native mode may have changed. Invalidate the turn before stopping
        // our verified process group; neither a late prompt result nor a late mode ack restores idle.
        this.modeUnknown = true;
        this.turn++;
        this.setState("offline");
        await this.stop().catch((stop: Error) => this.opts.log?.(`[${this.id}] ${stop.message}`));
        throw new Error(this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP native permission mode unknown; peer is offline, restart it before sending work" : `${this.id} permission mode ${mode} unknown: ${error.message}; peer is offline, restart it before sending work`);
      }
      throw new Error(this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP native permission mode refused" : `${this.id} permission mode ${mode} refused: ${(error as Error).message}`);
    }
    // A mode reply after a cancelled prompt must also observe its queued cleanup.
    if (this.cancelWait?.reported) await this.cancelWait.released;
    if (this.modeUnknown) throw new Error(`${this.id} permission mode unknown; restart the peer`);
    this.permissionMode = mode;
  }

  /** The bind replaces the old process's list with the one that arrived for THIS session while it was being bound, if any; lists for other sessions are dropped with the rest. */
  private adoptEarlyCommands(sessionId: string): void {
    this.commands = this.earlyCommands.get(sessionId);
    this.earlyCommands.clear();
  }

  /** #445 C1: the capabilities of the current session's last command list, on a probed Kimi or Qwen version only. Offline or no list yet is empty. */
  async capabilityManifest(): Promise<CapabilityManifest> {
    const held = this.commands;
    if (this.state === "offline" || !held || held.sessionId !== this.sessionId) return { capabilities: [], observedAt: Date.now() };
    return acpManifest(this.agentIdentity?.name, this.agentIdentity?.version, held.update, held.at);
  }

  async stop(reason?: string): Promise<void> {
    managedLaunches.delete(this);
    if (this.activityOpen) this.endActivity("stopped", true);
    this.stopping = true;
    this.cancelPermissions();
    this.clearCancelWait();
    const legacy = this.activeLegacy;
    this.activeLegacy = undefined;
    // Journal-less work has no durable receipt: return it before a requested stop
    // invalidates its generation, while stopping still prevents a drain.
    if (legacy?.turn === this.turn) this.onFailed?.(legacy.envs);
    if (reason !== undefined) this.turn++; // a requested stop cannot escalate or complete the cancelled turn
    if (this.activeDeliveryId) this.delivery({ id: this.activeDeliveryId, state: "needs_review", reason: reason ?? ACP_STOPPED_BEFORE_SETTLEMENT, failureCause: "turn aborted", ...(reason === undefined ? { holdsSelf: true as const } : {}) }); // #1946: only this host path marks a row self-held; a requested stop keeps its peer-wide hold
    this.settleSteers("needs_review", reason ?? ACP_STOPPED_BEFORE_SETTLEMENT, undefined, reason === undefined); // #1946: an accepted steer is part of the same unrequested stop
    this.activeDeliveryId = undefined;
    const proc = this.proc;
    if (!proc) { this.setState("offline"); return; }
    if (this.opts.requireOwnedGroup) {
      this.setState("offline");
      const owned = this.ownedGroup;
      if (!owned) {
        if (await AcpOwnedGroup.confirmGone(proc) && this.proc === proc) { this.proc = undefined; return; }
        throw new Error("Configured ACP process ownership could not be verified");
      }
      if (owned.proc !== proc) throw new Error("Configured ACP process ownership could not be verified");
      await owned.proof.stop();
      if (this.ownedGroup === owned) this.ownedGroup = undefined;
    } else await stopOwnedProcess(proc, { group: true }); // Builtins keep their existing verified descendant-tree stop.
    if (this.proc === proc) this.proc = undefined;
    this.setState("offline");
  }

  /** Resolves once the prompt is in flight; the turn result arrives on its own. */
  async deliver(envs: Envelope[], deliveryId?: string): Promise<void> {
    if (this.state !== "idle" || this.stopping) {
      if (deliveryId) this.delivery({ id: deliveryId, state: "failed_safe", reason: `${this.id} is ${this.state}`, failureCause: this.state === "offline" ? "peer offline" : "adapter refused" });
      throw new Error(`${this.id} is ${this.state}`);
    }
    let selection: ModelOverrideSelection | undefined;
    try { selection = this.opts.getModelOverride?.(); }
    catch {
      if (deliveryId) this.delivery({ id: deliveryId, state: "failed_safe", reason: "ACP retained model selection is unavailable; inspect model status, clear the override or restart before retrying", failureCause: "adapter refused" });
      throw new Error("ACP retained model selection is unavailable; inspect model status, clear the override or restart before retrying");
    }
    const target = selection?.model ?? this.modelBaseline;
    if (selection && (!target || !this.acceptsModelOverride(target))) {
      selection.rejected?.();
      if (deliveryId) this.delivery({ id: deliveryId, state: "failed_safe", reason: "ACP model is not advertised by this verified session; inspect model status and retry", failureCause: "adapter refused" });
      throw new Error("ACP model is not advertised by this verified session; inspect model status and retry");
    }
    const turn = ++this.turn;
    this.modelTurn = selection && target ? { turn, selection, target, sent: false, acknowledged: false } : undefined;
    this.activeDeliveryId = deliveryId;
    this.activeLegacy = deliveryId ? undefined : { turn, envs };
    this.turnEnvs = envs; this.steerIds = [];
    this.deliveryAccepted = false;
    this.promptActivity = false;
    this.chunks = [];
    // #2274: ACP frames carry no turn id, so the calls this turn started and never finished are the only ids that can still name it.
    for (const id of this.openTools.keys()) this.staleCalls.add(id);
    while (this.staleCalls.size > TOOL_INPUT_CAP) this.staleCalls.delete(this.staleCalls.keys().next().value as string);
    this.openTools.clear();
    this.activityOpen = true;
    this.activityPrivate = envs.some(env => env.private === true);
    try { this.activityPrivate ||= this.opts.isPrivateTurn?.() === true; } catch { this.activityPrivate = true; }
    this.activityStub = false; this.activityStarted = Date.now();
    this.setState("busy");
    this.emitActivity("delivery", envs.map(env => `${env.from} ${env.id}`).join(", "));

    if (selection) {
      try {
        await this.selectTurnModel(turn);
        if (turn !== this.turn || this.stopping || !this.modelOverrideState.available
          || this.modelTurn?.turn !== turn || this.modelSelected !== target) throw new Error("ACP model owner or selection changed before prompt admission; inspect status and retry");
      }
      catch (error) {
        if (turn === this.turn && !this.modelTurn?.sent) {
          selection.rejected?.();
          if (deliveryId && this.activeDeliveryId === deliveryId) this.delivery({ id: deliveryId, state: "failed_safe", reason: "ACP model change did not admit a prompt; inspect status and retry", failureCause: "adapter refused" });
          this.activeDeliveryId = undefined; this.activeLegacy = undefined; this.modelTurn = undefined;
          this.endActivity("model change refused", true);
          if (!this.stopping && (this.state as PeerState) === "busy") this.setState("idle");
        }
        throw error;
      }
      if (this.modelTurn?.turn === turn) this.modelTurn.sent = true;
    }
    const fixedPreamble = this.turnRecordPrompt(this.primed ? "" : this.opts.preamble ?? "");
    this.turnModel = this.sessionModel; // the session's model at the turn start
    // session/prompt answers only when the turn ends, so deliver resolves now and failures come back through onFailed.
    const prompt = this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: fixedPreamble ? `${fixedPreamble}\n\n${renderDigest(envs, this.primed)}` : renderDigest(envs, this.primed) }] });
    const reported = () => { if (this.cancelWait?.turn === turn) this.cancelWait.reported = true; };
    void prompt.then(reported, reported);
    prompt
      .then((result) => {
        if (turn !== this.turn) return; // superseded: these chunks belong to a later turn
        // This prompt has reported. A synchronous observer stop must not return
        // completed work as if its native request were still in flight.
        if (this.activeLegacy?.turn === turn) this.activeLegacy = undefined;
        this.endActivity(typeof result?.stopReason === "string" ? result.stopReason : "unknown", result?.stopReason === "cancelled");
        this.observeUsage(result, "prompt_result");
        const turnUsage = acpTurnUsage(result);
        if (turnUsage) try { this.opts.onTurnUsage?.(turnUsage, this.sessionId); } catch { /* a counter sink never costs a turn */ }
        if (result?.stopReason === "end_turn") this.acknowledgeModel();
        this.primed = true;
        const body = this.chunks.join("").trim();
        // What was steered into the turn is answered by it too: its senders hear back, and the hop cap still holds.
        const answering = this.turnEnvs.length ? this.turnEnvs : envs;
        if (body) this.finalAnswer(body, { inReplyTo: replyParent(answering), to: replyAudience(answering) }, result?.stopReason === "end_turn");
        // Partial output cannot certify normal completion (#160).
        if (result?.stopReason !== "end_turn") this.reportTurnFailure(envs, `ACP prompt ended without normal completion (${String(result?.stopReason ?? "unknown")})`);
        if (deliveryId && this.activeDeliveryId === deliveryId) {
          this.acceptDelivery();
          this.delivery({ id: deliveryId, state: result?.stopReason === "end_turn" ? "completed" : "needs_review", ...(result?.stopReason === "end_turn" ? {} : { reason: "ACP prompt ended without normal completion", failureCause: "turn aborted" as const }) });
        }
        this.settleSteers(result?.stopReason === "end_turn" ? "completed" : "needs_review", "ACP prompt ended without normal completion", "turn aborted");
      })
      .catch((e: Error) => {
        if (turn !== this.turn) {
          if (this.cancelWait?.turn === turn) this.opts.log?.(this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP cancelled prompt rejected; native details withheld" : `[${this.id}] cancelled prompt rejected: ${sanitize(e.message)}`);
          return; // cancelled prompt errors are discarded, like their late results
        }
        if (!this.modelTurn?.acknowledged) this.modelTurn?.selection.rejected?.();
        this.endActivity("failed", true);
        const reason = this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP prompt failed" : sanitize(e.message);
        this.settleSteers("needs_review", reason, "push error");
        this.opts.log?.(this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP prompt failed; native details withheld" : `[${this.id}] prompt failed: ${reason}`);
        const quota = !this.stopping && this.kimiAgent ? acpQuotaRefusal(e.message) : undefined;
        if (quota) {
          let paused = false;
          try { paused = this.opts.onQuotaRefusal?.(quota) === true; }
          catch (error) { this.opts.log?.(`[${this.id}] quota pause failed: ${sanitize(error instanceof Error ? error.message : String(error))}`); }
          const safe = paused && !this.deliveryAccepted && !this.promptActivity;
          if (deliveryId && this.activeDeliveryId === deliveryId) this.delivery({ id: deliveryId, state: safe ? "failed_safe" : "needs_review", reason, failureCause: safe ? "adapter refused" : "push error", ...(safe ? { quota: true as const } : {}) });
          else if (!deliveryId && this.activeLegacy?.turn === turn) { this.activeLegacy = undefined; this.onFailed?.(envs, safe ? { quota: true } : undefined); }
          return; // quota relay owns reassignment, not the ordinary turn-failure path
        }
        this.reportTurnFailure(envs, reason);
        if (deliveryId && this.activeDeliveryId === deliveryId) this.delivery({ id: deliveryId, state: "needs_review", reason, failureCause: "push error" });
        else if (!deliveryId && this.activeLegacy?.turn === turn) { this.activeLegacy = undefined; this.onFailed?.(envs); }
      })
      .finally(() => {
        const waiting = this.cancelWait;
        if (waiting?.turn === turn) {
          this.clearCancelWait();
          if (!this.stopping && this.turn === waiting.successor && this.state === "busy") this.setState("idle");
          return;
        }
        if (this.modelTurn?.turn === turn) this.modelTurn = undefined;
        if (turn === this.turn && !this.stopping && this.state === "busy") this.setState("idle");
        if (this.activeLegacy?.turn === turn) this.activeLegacy = undefined;
        if (turn === this.turn && this.activeDeliveryId === deliveryId) this.activeDeliveryId = undefined;
      });
  }

  private reportTurnFailure(envs: Envelope[], reason: string): void {
    try {
      const result = this.opts.onTurnFailure?.(envs, this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? "Configured ACP prompt failed" : reason);
      if (result) void result.catch(() => this.opts.log?.("ACP failure handoff could not be completed"));
    } catch {
      this.opts.log?.("ACP failure handoff could not be completed");
    }
  }

  protected override onWatchdog(): void {
    if (this.state !== "busy") return;
    if (this.cancelWait) { this.clearWatchdog(); return; }
    // #542 D4: a tool call that started and has not finished is running, not silent, up to its own ceiling.
    if (this.openTools.size) {
      const ceiling = Math.max(this.watchdogMs, this.opts.toolCeilingMs ?? TOOL_CEILING_MS);
      const remaining = ceiling - (Date.now() - this.lastSignAt);
      if (remaining > 0) { this.touch(Math.min(this.watchdogMs, remaining)); return; }
      // #1601: the host side of the cause, fired before anything that can throw or withhold. A configured kind replaces every one
      // of this adapter's log lines with a fixed withheld sentence, so this port is how the ceiling and its minutes reach hub.log.
      try { this.opts.onToolCeiling?.({ ceilingMs: ceiling }); } catch { /* a diagnostics sink never decides the cancellation */ }
      // Privacy latches for the turn and fails closed, as in emitActivity; the title is agent-written, so one quoted line.
      try { this.activityPrivate ||= this.opts.isPrivateTurn?.() === true; } catch { this.activityPrivate = true; }
      const tools = this.activityPrivate ? "a tool call" : [...new Set(this.openTools.values())].map(title => JSON.stringify(activityText(title).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 80))).join(", ");
      this.opts.log?.(`[${this.id}] open tool call (${tools}) silent past the ${Math.round(ceiling / 60_000)} min tool ceiling; cancelling the turn`);
    }
    this.endActivity("watchdog cancelled", true);
    const cancelledTurn = this.turn;
    this.cancelPermissions();
    this.activeLegacy = undefined; // the cancelled prompt is discarded, never returned by a later stop
    const durable = !!this.activeDeliveryId;
    if (this.activeDeliveryId) this.delivery({ id: this.activeDeliveryId, state: "needs_review", reason: "ACP turn watchdog timeout", failureCause: "timeout" });
    this.settleSteers("needs_review", "ACP turn watchdog timeout", "timeout");
    this.activeDeliveryId = undefined;
    this.notify("session/cancel", { sessionId: this.sessionId });
    this.turn++; // whatever the cancelled prompt still reports is stale
    // ACP updates carry only a session ID, not a turn ID. After a durable turn times out,
    // keep the adapter offline until it is restarted so late chunks cannot contaminate a new turn.
    if (durable) this.setState("offline");
    else {
      this.clearWatchdog(); // waiting for cancellation is not a second inactive model turn
      const successor = this.turn;
      const timer = setTimeout(() => {
        const waiting = this.cancelWait;
        if (!waiting || waiting.turn !== cancelledTurn || waiting.successor !== successor) return;
        this.clearCancelWait();
        if (!this.stopping && this.turn === successor) {
          this.setState("offline"); // keep queued work until restart
          this.opts.log?.(`[${this.id}] cancelled prompt did not report within the cancellation deadline; peer offline, queued work retained; stop and restart the peer to resume delivery`);
        }
      }, this.opts.cancelWaitMs ?? HANDSHAKE_MS);
      timer.unref?.();
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      this.cancelWait = { turn: cancelledTurn, successor, timer, reported: false, released, release };
    }
  }

  private clearCancelWait(): void {
    const waiting = this.cancelWait;
    this.cancelWait = undefined;
    if (waiting) { clearTimeout(waiting.timer); waiting.release(); }
  }

  private observeUsage(value: unknown, source: ACPUsageDiagnostic["source"]): void {
    const observation = normalizeACPUsage(value, source);
    this.opts.onUsageDiagnostic?.(observation, this.sessionId);
    if (observation.availability === "known") this.opts.onTokens?.(observation.total!, this.sessionId);
  }

  /** The running turn's generation, for a transport that must adopt into exactly this turn after an async step (#572). */
  protected currentTurn(): number { return this.turn; }

  /**
   * A transport that took envelopes into the running turn (#572) reports them here, once it has acknowledged them. The
   * turn now answers their senders too, and their receipts settle with the turn: completed on a normal end, held for
   * review on anything else. Only the busy turn the caller named (`currentTurn()` before sending) can adopt.
   */
  protected adoptIntoTurn(turn: number, envs: Envelope[], deliveryId?: string): void {
    // Fenced to the exact turn the caller saw before it sent anything: a later turn on the same session is never adopted into.
    if (turn !== this.turn || this.state !== "busy" || this.cancelWait || this.stopping) throw new Error(`${this.id} is ${this.state}, or its turn changed`);
    this.turnEnvs = [...this.turnEnvs, ...envs];
    this.activityPrivate ||= envs.some(env => env.private === true);
    this.primed = true;
    if (deliveryId) { this.steerIds.push(deliveryId); this.delivery({ id: deliveryId, state: "accepted" }); }
  }

  private settleSteers(state: "completed" | "needs_review", reason?: string, failureCause?: DeliveryFailureCause, holdsSelf = false): void {
    const ids = this.steerIds; this.steerIds = [];
    for (const id of ids) this.delivery({ id, state, ...(state === "needs_review" ? { reason: reason ?? "steered turn did not complete normally", ...(failureCause ? { failureCause } : {}), ...(holdsSelf ? { holdsSelf: true as const } : {}) } : {}) });
  }

  private acceptDelivery(): void {
    if (!this.activeDeliveryId || this.deliveryAccepted) return;
    this.deliveryAccepted = true;
    this.delivery({ id: this.activeDeliveryId, state: "accepted" });
  }

  private down(reason: string): void {
    managedLaunches.delete(this);
    this.clearCancelWait();
    if (this.nativePolicy !== undefined || this.opts.requireOwnedGroup) reason = "Configured ACP transport stopped";
    this.opts.log?.(`[${this.id}] ${reason}`);
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    if (this.activeDeliveryId) this.delivery({ id: this.activeDeliveryId, state: "needs_review", reason, failureCause: "push error" });
    this.settleSteers("needs_review", reason, "push error");
    this.activeDeliveryId = undefined;
    this.setState("offline");
  }

  private onLine(line: string): void {
    if (this.stopping) return; // buffered native callbacks cannot recreate approvals after peer_stop
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not protocol output
    }
    if (this.state === "busy" && !this.cancelWait) { this.lastSignAt = Date.now(); this.touch(); }

    if (msg.method === "qwen/notify/session/model-update" && msg.params?.v === 1 && msg.params.sessionId === this.sessionId) this.sessionModel = updatedModelId(msg.params, this.modelPolicy) ?? this.sessionModel;
    if (this.modelPolicy && msg.method === "qwen/notify/session/model-update") {
      if (this.modelPolicy.modelUpdate === "qwen/notify/session/model-update" && msg.params?.v === 1 && msg.params.sessionId === this.sessionId) this.observeModelId(msg.params.currentModelId);
      return; // A setter/control notification is never prompt admission.
    }
    if (msg.method === "session/update") {
      // #445 C1: the command list is the session's, sent right after `session/new` and again when skills change, whatever the turn state. Only the current session's counts.
      if (msg.params?.update?.sessionUpdate === "available_commands_update" && typeof msg.params.sessionId === "string") {
        const held = { sessionId: msg.params.sessionId, update: msg.params.update, at: Date.now() };
        if (this.binding) {
          this.earlyCommands.delete(held.sessionId); // the newest list of a session replaces its earlier one, and moves it to the newest end
          this.earlyCommands.set(held.sessionId, held);
          while (this.earlyCommands.size > EARLY_COMMANDS_MAX) this.earlyCommands.delete(this.earlyCommands.keys().next().value as string);
        }
        else if (held.sessionId === this.sessionId) this.commands = held;
        return;
      }
      if (msg.params?.sessionId && msg.params.sessionId !== this.sessionId) return;
      const u = msg.params?.update;
      if (u?.sessionUpdate === "current_model_update" || u?.sessionUpdate === "config_option_update") this.sessionModel = updatedModelId(u, this.modelPolicy) ?? this.sessionModel;
      // Occupancy is the session's, not the turn's: 2.1.1's source text emits usage_update after the prompt
      // resolves, when the peer may already be idle (read from the source, not observed live; #285). So a
      // context-used update is accepted while idle too, but then it must name the current session; in a turn the
      // lenient session check above stands, as before. Every other update stays behind the busy gate, and a
      // watchdog-cancelled turn's late chunks still lose their turn (the prompt result path is turn-fenced); an
      // occupancy reading carries no turn state.
      if (u?.sessionUpdate === "usage_update" && this.state !== "offline") {
        const observation = normalizeACPUsage(u, "usage_update");
        if (observation.shape === "context-used") {
          if ((this.state === "busy" && !this.cancelWait) || msg.params?.sessionId === this.sessionId) this.opts.onUsageDiagnostic?.(observation, this.sessionId);
          return;
        }
      }
      if (this.modelPolicy && (u?.sessionUpdate === "current_model_update" || u?.sessionUpdate === "config_option_update")) {
        if (msg.params?.sessionId === this.sessionId && this.modelPolicy.modelUpdate === u.sessionUpdate) {
          this.modelObservation = {};
          if (u.sessionUpdate === "config_option_update") {
            this.modelAdvertisement = acpModelAdvertisement(this.modelPolicy, { configOptions: u.configOptions });
            this.modelSelected = this.modelAdvertisement?.current;
          }
          else this.observeModelId(u.currentModelId);
        }
        return;
      }
      if (this.state !== "busy" || this.cancelWait || this.modelTurn && !this.modelTurn.sent) return;
      if (msg.params?.sessionId === this.sessionId && ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(u?.sessionUpdate)) this.acknowledgeModel();
      this.promptActivity = true;
      this.acceptDelivery();
      // #2274: a tool_call or tool_call_update naming a call a closed turn left unfinished is that turn's late frame. The frame goes
      // to neither the watch nor the status, so the check sits above both; ACP carries no turn id, and the open call is the only id
      // that names it. A call in flight updates as well as announces, so one frame kind is not the whole of its traffic.
      const late = (u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update") && typeof u?.toolCallId === "string" && this.staleCalls.has(u.toolCallId);
      if (!late) this.updateWatch(u);
      if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") this.chunks.push(u.content.text);
      // The permission request that follows may carry no `rawInput` (Kimi 2.0.1 does not), and then the
      // console would be asked to approve a bare tool name. Keep what the call said it would run (issue #31).
      // Kimi 2.1.1 sends no rawInput before the answer either: the argument JSON streams as content text (issue #72).
      else if ((u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update") && typeof u.toolCallId === "string") {
        if (!late && this.activityKinds && typeof this.sessionId === "string" && msg.params?.sessionId === this.sessionId && u.sessionUpdate === "tool_call" && u.status !== "completed" && u.status !== "failed")
          this.onActivity?.(nativeActivity(this.activityKinds, u.kind), this.busyGeneration);
        // A new call starts clean, so a reused id can never show the arguments or identity of the call before it.
        if (u.sessionUpdate === "tool_call") (this.toolInputs.delete(u.toolCallId), this.toolText.delete(u.toolCallId), this.toolTitles.delete(u.toolCallId));
        if (u.rawInput !== undefined) this.toolInputs.set(u.toolCallId, u.rawInput);
        // Identity is bound at the announcement only: a later update's display title is mutable and must
        // never rewrite what the call was announced as (#138 review).
        if (u.sessionUpdate === "tool_call" && typeof u.title === "string") this.toolTitles.set(u.toolCallId, u.title);
        const text = Array.isArray(u.content) ? u.content.map((c: any) => (c?.type === "content" && c.content?.type === "text" ? String(c.content.text) : "")).join("") : "";
        if (text) this.toolText.set(u.toolCallId, text);
        if (u.status === "completed" || u.status === "failed") {
          this.toolInputs.delete(u.toolCallId); this.toolText.delete(u.toolCallId); this.toolTitles.delete(u.toolCallId); this.openTools.delete(u.toolCallId);
          // Only a frame of the open turn retires the name: a late completion that erased it would let the frames still in flight
          // behind it pass as this turn's.
          if (!late) this.staleCalls.delete(u.toolCallId);
        }
        else if (!late && (u.sessionUpdate === "tool_call" || this.openTools.has(u.toolCallId))) this.openTools.set(u.toolCallId, this.toolTitles.get(u.toolCallId) ?? "tool");
        while (this.openTools.size > TOOL_INPUT_CAP) this.openTools.delete(this.openTools.keys().next().value as string);
        for (const map of [this.toolInputs, this.toolText, this.toolTitles]) while (map.size > TOOL_INPUT_CAP) map.delete(map.keys().next().value as string);
      }
      else if (u?.sessionUpdate === "usage_update") this.observeUsage(u, "usage_update");
      // #878: the plan's in-progress entry, for the hub's DOING column only.
      else if (u?.sessionUpdate === "plan") this.onDoing?.("todo", Array.isArray(u.entries) ? u.entries.find((e: any) => e?.status === "in_progress")?.content : undefined);
    } else if (msg.method === "session/request_permission") {
      if (this.cancelWait || this.state === "offline") { this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }); return; }
      if (this.state === "busy" && (!msg.params?.sessionId || msg.params.sessionId === this.sessionId)) this.promptActivity = true;
      if (this.state === "busy" && !this.cancelWait && msg.params?.sessionId === this.sessionId) this.acknowledgeModel();
      void this.answerPermission(msg);
    } else if (msg.method && msg.id !== undefined) {
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not supported by agent-hub" } });
    } else if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message ?? "rpc error"));
      else p?.resolve(msg.result);
    }
  }

  private async answerPermission(msg: any): Promise<void> {
    this.flushActivity();
    const call = msg.params?.toolCall ?? {};
    const kind = typeof call.kind === "string" ? call.kind : undefined;
    if (this.nativePolicy?.lockedReadOnly && !["read", "search", "think"].includes(kind ?? "")) {
      const rejected = (msg.params?.options ?? []).find((option: PermissionOption) => option.kind === "reject_once");
      return this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome: rejected ? { outcome: "selected", optionId: rejected.optionId } : { outcome: "cancelled" } } });
    }
    const once = (msg.params?.options ?? []).find((o: PermissionOption) => o.kind === "allow_once");
    const id = typeof call.toolCallId === "string" ? call.toolCallId : undefined;
    const announced = id === undefined ? undefined : this.toolTitles.get(id);
    // Qwen 0.24.7 announces an MCP call as `<tool> (<server> MCP Server)` and then titles the permission
    // request with the serialized arguments (#138). Identity comes back from the announced title, bound to
    // the call id, and only when the server half is a server this session was configured with: the canonical
    // `mcp__<server>__<tool>` name is the only derived candidate the exact-match whitelist ever sees, and
    // argument text is never one.
    const canonical = canonicalMcpToolName(announced, this.opts.mcpServers?.map((s) => s.name));
    // Configured ACP titles are not trusted MCP identity, even when they spell a hub tool exactly.
    const identity = this.nativePolicy !== undefined || this.opts.requireOwnedGroup ? undefined
      : [typeof call.title === "string" ? call.title : undefined, canonical].find((candidate) => candidate !== undefined && this.opts.autoApprove?.(candidate));
    // Always-ask (#636): classed before anything may answer for the person. A call whose arguments the agent did not report is not classed
    // (unknown follows the permission mode); a classed call is never auto-approved, whatever its title says.
    const rawInput = call.rawInput ?? (id === undefined ? undefined : this.toolInputs.get(id) ?? jsonObject(this.toolText.get(id)));
    let gate: ActionGateVerdict | undefined;
    try {
      gate = rawInput === undefined || !this.sessionId ? undefined : this.opts.actionGate?.({ names: [call.title, announced, canonical].filter((name): name is string => typeof name === "string"), ...(kind ? { kind } : {}), input: rawInput }, this.sessionId);
    } catch { gate = { title: "Action approval: the always-ask check failed; command withheld", denyOnly: true }; } // a failing gate asks, never allows
    if (once && identity && !gate) {
      this.opts.log?.(`permission auto-approved for ${this.id}: ${identity}`); // the name only: arguments may quote a PII turn
      this.emitActivity("ask", `${String(msg.id)}: ${activityText(announced ?? call.title)} (automatic)`);
      this.emitActivity("answered", `${String(msg.id)}: allow_once (automatic)`);
      return this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: once.optionId } } });
    }
    // The approver has to see what runs, not only the tool's name ("Bash"). The request itself carries it
    // for some agents; for the rest it was on the `tool_call` update that announced the call, as rawInput or,
    // failing that, as streamed argument text that only counts once it is a complete JSON object.
    const raw = rawInput;
    const full = raw === undefined ? "" : typeof raw === "string" ? raw : JSON.stringify(raw);
    // A cut payload hides its tail, and a tail can change what runs: it is marked and buys no session-wide grant.
    const cut = full.length > 600;
    const input = raw === undefined ? "" : `: ${cut ? `${full.slice(0, 600)} [cut, ${full.length} chars]` : full}`;
    // A request titled with the argument JSON is no title at all: display what the call was announced as.
    const named = typeof call.title === "string" && jsonObject(call.title) === undefined ? call.title : announced;
    // An unknown payload is never dressed up as a description, and it must not buy a blanket grant.
    const title: string = gate ? gate.title : raw === undefined ? `${named ?? "tool call"} (payload not reported by the agent)` : `${named ?? "tool call"}${input}`;
    this.emitActivity("ask", `${String(msg.id)}: ${activityText(title)}; answer in ahub console`);
    let options: PermissionOption[] = (msg.params?.options ?? []).filter((o: PermissionOption) => o.kind !== "allow_always" || !gate && !this.nativePolicy?.lockedReadOnly && raw !== undefined && !cut);
    if (gate?.denyOnly) options = options.filter(o => o.kind === "reject_once" || o.kind === "reject_always");
    // The class-budget choice is the hub's own option: answered to the agent as its allow_once once the ledger has recorded the grant.
    const budgetOption: PermissionOption | undefined = !gate?.denyOnly && gate?.budget && once ? { optionId: ACTION_BUDGET_OPTION, name: `Allow ${gate.budget.label} for this session`, kind: "allow_once" } : undefined;
    if (budgetOption) options = [...options, budgetOption];
    // Only a bare tool name travels on its own (a desktop notice shows it); anything prose-like stays in the title.
    const tool = typeof named === "string" && /^[\w.:@-]{1,80}$/.test(named) ? named : undefined;
    // Waiting for a person is not the agent going silent: keep the watchdog from cancelling the turn meanwhile.
    const turn = this.turn;
    const alive = setInterval(() => this.state === "busy" && turn === this.turn && this.touch(), Math.max(10, Math.min(30_000, Math.floor(this.watchdogMs / 3))));
    const controller = new AbortController();
    this.permissionWaits.add(controller);
    let picked: string | undefined;
    try {
      const cancelled = new Promise<undefined>(resolve => controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      picked = await Promise.race([this.opts.onPermission?.({ peer: this.id, title, options, ...(tool ? { tool } : {}), ...(kind ? { kind } : {}), ...(gate ? { classed: true as const } : {}) }, controller.signal).catch(() => undefined), cancelled]);
    } finally {
      clearInterval(alive); // also when there is no handler at all
      this.permissionWaits.delete(controller);
    }
    let valid = !controller.signal.aborted && this.state !== "offline" && turn === this.turn && !this.stopping && options.some((o) => o.optionId === picked);
    let answer = picked;
    // A class-budget grant is recorded only for a still-current session and policy; if the ledger refuses it, nothing is allowed (fail closed).
    if (valid && budgetOption && picked === budgetOption.optionId) {
      let granted = false;
      try { granted = gate!.budget!.approve(); } catch { /* not granted */ }
      if (granted && once) answer = once.optionId; else valid = false;
    }
    if (turn === this.turn) this.emitActivity("answered", `${String(msg.id)}: ${valid ? options.find(o => o.optionId === picked)?.kind : "cancelled"}`);
    this.send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { outcome: valid ? { outcome: "selected", optionId: answer } : { outcome: "cancelled" } },
    });
  }

  private request(method: string, params: unknown, timeoutMs?: number): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcTimeoutError(`${method} did not answer within ${timeoutMs / 1000} s`));
      }, timeoutMs);
      timer?.unref();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(msg: unknown): void {
    if (this.proc?.stdin.writable) this.proc.stdin.write(`${JSON.stringify(msg)}\n`);
  }
}

export function isAcpPeer(value: unknown): value is AcpPeer {
  return value instanceof AcpPeer;
}
