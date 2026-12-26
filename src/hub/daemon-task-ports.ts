import { isCompiledCli } from "../cli/self-command.ts";
import { probeSha256 } from "./guidance-probes.ts";
import { type StartupTimings } from "./startup-timing.ts";
import type { ReleaseReportPolicy } from "./sdlc-release.ts";
import { baseAccount } from "./accounts.ts";
import { readReleaseHostAdmission } from "./release-admission.ts";
import { type ContainerRunner, type RunnerState } from "./check-runner.ts";
import { join } from "node:path";
import { type QuestionStore } from "./questions.ts";
import { SpecTaskInspector } from "./specs-task.ts";
import { startSpecsStatusWorker } from "./specs-status-worker.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type SandboxNetwork } from "../local/sandbox.ts";
import { createLiveGuidanceProbeLocalAdapter } from "../adapters/local-probe.ts";
import type { OmniRoute } from "../omniroute/client.ts";
import { type Task } from "./board.ts";
import { type Budget } from "./budget.ts";
import { type Tasks } from "./tasks.ts";
import { githubRemoteRepository } from "./task-repository.ts";
import { TaskWorktrees, originVerdict } from "./task-worktree.ts";
import { type Bus } from "./bus.ts";
import { USER, type PeerId } from "./envelope.ts";
import { type PeerAdapter } from "./peers.ts";
import { type HubConfig } from "./config.ts";
import type { DaemonOptions, Sock } from "./daemon.ts";
import type { AdapterDefinition } from "../adapters/registry-types.ts";

interface DaemonTaskPortsScope {
  readonly accountMembers: (account: string, keyOf?: (peer: string) => string) => string[];
  readonly accountOf: (peer: string) => string;
  readonly budget: Budget;
  readonly bus: Bus;
  readonly checkRunner: Pick<ContainerRunner, "available" | "start" | "result" | "consumeOutput" | "cancel" | "sweep" | "stopAll" | "markStale"> & Partial<Pick<ContainerRunner, "unknownReceipts" | "maintenanceUnavailable" | "compactTask">>;
  readonly config: HubConfig;
  readonly omni: OmniRoute;
  readonly currentExecutionOwner: (peer: string, fresh?: boolean) => { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; } | undefined;
  readonly definitionOf: (peer: string) => AdapterDefinition | undefined;
  readonly executionOwners: Map<string, { owner: PeerAdapter; cwd: string; socket?: Sock; launchId?: string; generation?: string | number; }>;
  readonly executionRoots: Map<string, string>;
  readonly log: (line: string) => void;
  readonly manualPaused: Set<string>;
  readonly may: (peer: PeerId, cap: "propose" | "assign" | "remember" | "memory_correct" | "memory_read" | "important" | "spec_read" | "check_run" | "invoke") => boolean;
  readonly opts: DaemonOptions;
  readonly ownerWriteRoot: (peer: string) => string | undefined;
  readonly recoveryActive: () => boolean;
  refreshingRunner: Promise<void> | undefined;
  readonly runnerRefreshAbort: AbortController;
  readonly runnerState: RunnerState;
  readonly runnerStateAt: number;
  readonly sandboxNetwork: SandboxNetwork;
  readonly settleRunner: (probe: Promise<RunnerState>) => Promise<void>;
  readonly shellProjectRepository: string | undefined;
  readonly specState: { available: boolean; reason?: string; };
  readonly startupTimings: StartupTimings;
  readonly stopping: boolean;
  readonly SUPPORTED_PEERS: readonly string[];
  readonly tasks: Tasks;
}

export function createDaemonTaskPorts(scope: DaemonTaskPortsScope) {
  scope.startupTimings.mark("task_checks");
  const refreshRunner = (): Promise<void> => {
    if (scope.stopping || scope.runnerRefreshAbort.signal.aborted) return Promise.resolve();
    if (Date.now() - scope.runnerStateAt < 60_000) return Promise.resolve();
    if (scope.refreshingRunner) return scope.refreshingRunner;
    return scope.refreshingRunner = scope.settleRunner(scope.checkRunner.available(scope.runnerRefreshAbort.signal));
  };
  // #1115: the hub makes, commits and clears the task worktree of a hub-sandboxed peer. The sandbox profile is unchanged; the record file lives in the hub's state dir, which no sandbox root contains.
  const taskWorktree = new TaskWorktrees({
    root: scope.opts.cwd, stateFile: join(scope.opts.stateDir, "task-worktrees.json"),
    applies: peer => scope.definitionOf(peer)?.trust.hubSandboxed === true,
    deny: () => scope.config.local.deny, protectInstructions: () => scope.config.protect_instruction_files,
    pushAllowed: urls => originVerdict(scope.shellProjectRepository, urls, url => githubRemoteRepository(url)),
    log: line => scope.log(line),
  });
  const peerCapabilities = () => {
    // Keep the last confirmed capability during a bounded, single-flight refresh; replace it only on a result.
    if (Date.now() - scope.runnerStateAt >= 60_000) void refreshRunner();
    return Object.fromEntries([...new Set([...scope.SUPPORTED_PEERS, ...scope.bus.peers.keys()])].map(peer => {
    if (!scope.definitionOf(peer)?.trust.hubSandboxed) return [peer, { tests: true, spec: true, network: true, worktree: true }];
    // #1081: Pi and the local worker run their shell under one sandbox network setting (`local.bash_network`): false is no network at all, an egress proxy or "direct" is some.
    const network = scope.sandboxNetwork !== false;
    // A hub sandbox never lets its shell run `git worktree add` (#270: it writes under the git common dir), so the hub makes the task worktree for such a peer (#1115): the capability is whether it can here.
    const hubWorktree = taskWorktree.available();
    return [peer, { tests: scope.runnerState.available && scope.may(peer, "check_run"), spec: scope.specState.available && scope.may(peer, "spec_read"), network, worktree: hubWorktree.ok,
      ...(hubWorktree.ok ? {} : { worktreeReason: `the hub cannot make a task worktree for it: ${hubWorktree.reason}; ${hubWorktree.next} (#1115)` }),
      ...(network ? {} : { networkReason: "local.bash_network is off, so its shell has no network (ahub settings local.bash_network)" }),
      testsReason: !scope.may(peer, "check_run") ? `capabilities.${peer}` : `runner unavailable: ${scope.runnerState.reason ?? "unknown"}`,
      specReason: !scope.may(peer, "spec_read") ? `capabilities.${peer}` : scope.specState.reason ?? "gh unauthenticated" }];
    }));
  };
  const releaseQuotaSnapshot = () => {
    const headroom = scope.budget.headroom(), rows = [...scope.bus.peers].filter(([, peer]) => peer.state !== "offline");
    const reasons: string[] = [], notes: string[] = [];
    for (const [id] of rows) {
      const definition = scope.definitionOf(id), account = scope.accountOf(id);
      if (scope.manualPaused.has(id)) reasons.push(`${id}: manual pause; ahub resume ${id}`);
      if (scope.budget.record(account)) reasons.push(`${id}: paused quota window; inspect ahub budget or ahub budget resume ${id}`);
      if (definition && (!definition.budget || definition.budget.quotaExempt)) continue;
      // Quota reader capability belongs to the kind, even if its offline base has no account label.
      // Read the pause and headroom under the exact account, including its label.
      const hasSource = scope.accountMembers(baseAccount(account), peer => baseAccount(scope.accountOf(peer))).some(member => {
        const policy = scope.definitionOf(member)?.budget;
        return !!policy?.reader || !!policy?.resetSoftTokensOnResume && scope.config.budget.kimi_tokens_5h > 0;
      });
      if (definition && !hasSource) {
        notes.push(`${id}: no quota source`);
        continue;
      }
      const reading = headroom[account];
      if (!reading || !Number.isFinite(reading.headroom)) reasons.push(`${id}: quota window unknown or stale; inspect ahub budget or ahub budget set ${id} <0..1>`);
      else if (reading.headroom <= 1 - scope.config.budget.gate) reasons.push(`${id}: quota window below release headroom; wait for reset or inspect ahub budget set ${id} <0..1>`);
    }
    const idle = rows.every(([, peer]) => peer.state === "idle");
    return { quota: reasons.length === 0, idle, reasons, notes, signature: JSON.stringify({ gate: scope.config.budget.gate, softTokens: scope.config.budget.kimi_tokens_5h, rows: rows.map(([id, peer]) => [id, peer.state]), headroom, paused: rows.map(([id]) => scope.manualPaused.has(id)), records: Object.entries(scope.budget.status()).map(([peer, row]) => [peer, row.paused?.since, row.paused?.resetsAt]) }) };
  };
  const releaseWindow = async () => {
    const host = await (scope.opts.releaseHostAdmission ?? readReleaseHostAdmission)(scope.opts.cwd), quota = releaseQuotaSnapshot();
    if (scope.stopping || scope.recoveryActive()) quota.reasons.push("recovery or shutdown is holding release planning");
    return { at: Date.now(), host: host.admitted && !scope.stopping && !scope.recoveryActive(), quota: quota.quota, idle: quota.idle, reasons: [...(host.reason ? [host.reason] : []), ...quota.reasons, ...quota.notes], close: host.close, current: () => host.current?.() !== false && !scope.stopping && !scope.recoveryActive() && releaseQuotaSnapshot().signature === quota.signature };
  };
  // Bind both legacy print transports and task-MCP calls to the child's original review request.
  type SpecRootSnapshot = { peer: PeerId; root: string; executionRoot: string; verifiedRoot?: string; owner?: PeerAdapter; attached?: PeerAdapter; cwd?: string; socket?: Sock; launchId?: string; generation?: string | number; repo?: string };
  const specInspectors = new Map<string, SpecTaskInspector>();
  const specInspectorAt = (root: string): SpecTaskInspector => {
    const cached = specInspectors.get(root);
    if (cached) { specInspectors.delete(root); specInspectors.set(root, cached); return cached; }
    const created = new SpecTaskInspector(root, () => scope.config.specs);
    specInspectors.set(root, created);
    if (specInspectors.size > 8) specInspectors.delete(specInspectors.keys().next().value!);
    return created;
  };
  const specRootSnapshot = (task: Task): SpecRootSnapshot => {
    const peer = task.owner ?? USER, binding = scope.executionOwners.get(peer), execution = scope.executionRoots.get(peer) ?? scope.opts.cwd;
    const root = binding?.socket && !scope.currentExecutionOwner(peer) ? scope.opts.cwd : execution;
    const verifiedRoot = scope.ownerWriteRoot(peer), attached = scope.bus.peers.get(peer);
    return { peer, root, executionRoot: execution, ...(verifiedRoot ? { verifiedRoot } : {}), ...(binding ? { owner: binding.owner, cwd: binding.cwd, ...(binding.socket ? { socket: binding.socket } : {}), ...(binding.launchId ? { launchId: binding.launchId } : {}), ...(binding.generation === undefined ? {} : { generation: binding.generation }) } : {}), ...(attached ? { attached } : {}), ...(task.refs.repo ? { repo: task.refs.repo } : {}) };
  };
  const sameSpecRoot = (left: SpecRootSnapshot, right: SpecRootSnapshot): boolean => left.peer === right.peer && left.root === right.root
    && left.executionRoot === right.executionRoot && left.verifiedRoot === right.verifiedRoot && left.owner === right.owner && left.attached === right.attached
    && left.cwd === right.cwd && left.socket === right.socket && left.launchId === right.launchId && left.generation === right.generation && left.repo === right.repo;
  const projectSpecs = specInspectorAt(scope.opts.cwd);
  // #2369: the live inspection behind `status` runs here, off the loop; the fixture gate reaches it from the host options.
  const specsStatus = startSpecsStatusWorker(scope.opts.specsStatusWorker);
  let specsMissingBlockHintShown = false;
  let releaseReportPolicy: ((head: string, repo: string) => ReleaseReportPolicy | undefined) | undefined;
  let questionStore!: QuestionStore;
  scope.startupTimings.mark("task_ports");
  const liveProbeId = process.env.AGENTHUB_LIVE_GUIDANCE_PROBE_ID;
  const liveProbe = probeSha256(liveProbeId) ? {
    id: liveProbeId,
    adapter: createLiveGuidanceProbeLocalAdapter({
      cwd: scope.opts.cwd, omni: scope.omni, permit: async () => false,
      current: () => {
        // refusal:by-design operator-knowledge: the operator must choose the npm runtime before starting a live probe
        if (isCompiledCli) throw new PreEffectToolRefusal("the live guidance probe needs the hub source tree; start the hub with the npm build before retrying");
        if (process.env.AGENTHUB_LIVE_GUIDANCE_PROBE_ID !== liveProbeId)
          // refusal:by-design human-authority: only the host operator can restore the startup selection
          throw new PreEffectToolRefusal("live guidance probe selection changed");
      },
    }),
  } : undefined;

  return {
    get questionStore() { return questionStore; },
    set questionStore(value: typeof questionStore) { questionStore = value; },
    liveProbe,
    releaseWindow,
    peerCapabilities,
    taskWorktree,
    specRootSnapshot,
    specInspectorAt,
    sameSpecRoot,
    projectSpecs,
    specsStatus,
    get releaseReportPolicy() { return releaseReportPolicy; },
    set releaseReportPolicy(value: typeof releaseReportPolicy) { releaseReportPolicy = value; },
    refreshRunner,
    get specsMissingBlockHintShown() { return specsMissingBlockHintShown; },
    set specsMissingBlockHintShown(value: typeof specsMissingBlockHintShown) { specsMissingBlockHintShown = value; },
  };
}
