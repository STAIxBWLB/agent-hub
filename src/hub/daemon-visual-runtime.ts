import type { ProjectAdapterCatalog } from "../adapters/registry-types.ts";
import type { VisualStore } from "./visual.ts";
import { validateVisualPayload, VISUAL_ID_PATTERN, type VisualRecord, type VisualSummary } from "./visual.ts";
import type { DeliverablePorts } from "./deliverable-files.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import { isDenied } from "../local/deny.ts";
import { policyPaths, policyRealPath, matchesPolicy } from "./path-policy.ts";
import { relative, resolve } from "node:path";
import { validateRawConfig } from "./config-apply.ts";
import { configSourceTexts } from "./config-reload.ts";
import { type RoleIdentity } from "./events.ts";
import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { type Board } from "./board.ts";
import { realPath } from "./project.ts";
import { type Tasks } from "./tasks.ts";
import { insideRoot } from "./path-policy.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { isHubWritePath } from "./permission-mode.ts";
import { mentionsPrivatePath } from "./memory-policy.ts";
import { CONFIG_FILES, type HubConfig } from "./config.ts";
import type { VisualFilePolicy } from "./control/scope.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { InstanceConfig } from "./instances.ts";

interface DaemonVisualRuntimeScope {
  readonly adapterCatalog: ProjectAdapterCatalog;
  readonly board: Board;
  readonly boundedSafe: (text: string) => boolean;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
  readonly declarations: Readonly<Record<string, InstanceConfig>>;
  readonly opts: DaemonOptions;
  readonly recoveryActive: () => boolean;
  readonly reviewObserverHeld: (peer: PeerId) => boolean;
  readonly reviewObserverInput: (peer: PeerId) => boolean;
  readonly stopping: boolean;
  readonly tasks: Tasks;
  readonly turns: Map<string, { capture?: boolean; id: string; start: number; tokens: number; tree?: string; head?: string | null; commit?: string | null; branches?: string; writeScope?: boolean; reflog?: HeadMoveCursor; snapshotMs?: number; private?: boolean; deliveryTask?: number; attribution: TaskAttribution; preparedRoles: RoleIdentity[] | null; writeTasks: { id: number; acceptance: number; }[]; taskEffect?: boolean; effectsPending?: number; }>;
  readonly visuals: VisualStore;
}

export function createDaemonVisualRuntime(scope: DaemonVisualRuntimeScope) {
  const visualUnavailable = () => new PreEffectToolRefusal("visual unavailable under the current privacy or project policy; use a public visual in an ordinary context and retry");
  const visualOperational = (cause: "stopping" | "recovery" | "authority" | "role" | "membership" | "observer" | "storage" | "concurrency" | "screen" | "policy") => new PreEffectToolRefusal({
    stopping: "visual unavailable: hub is stopping; wait for the hub to restart and retry",
    recovery: "visual operation is held by controlled recovery; check ahub status, wait for recovery release and retry",
    authority: "visual request authority changed; reconnect your current peer session and retry",
    role: "visual publication requires remember capability and a writable peer role; ask the person to update the peer role or capability and retry",
    membership: "visual peer is off roster; ask the person to enable it and retry",
    observer: "visual publication is held by an open review observer scope; finish or settle the review and start an ordinary turn",
    storage: "visual delivery storage is unavailable; inspect ahub status and retry after storage recovers",
    concurrency: "visual generation, task or policy changed while checking; inspect current task/session and retry",
    screen: "visual privacy screen is unavailable or returned no clear verdict; shorten the visual if it exceeds the screen limit, or restore the configured screen, check ahub status and retry",
    policy: "visual file policy is unavailable; repair the project configuration and retry",
  }[cause]);
  let visualPolicyCache: { key: string; value: VisualFilePolicy } | undefined;
  // These two non-machine-local path policies use ordinary per-key local-over-shared precedence.
  // Reading a candidate cannot relax accepted runtime restrictions until they are actually adopted.
  const visualFilePolicy = (): VisualFilePolicy => {
    try {
      const texts = configSourceTexts(scope.opts.cwd);
      const key = JSON.stringify([texts["config.json"], texts["config.local.json"], scope.config.pii?.paths ?? [], scope.config.local.deny]);
      if (visualPolicyCache?.key === key) return visualPolicyCache.value;
      let pii: string[] = [], deny: string[] = [];
      for (const name of CONFIG_FILES) {
        if (texts[name] === null) continue;
        const raw: unknown = JSON.parse(texts[name]!);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw visualOperational("policy");
        const input = raw as Record<string, unknown>;
        if (input.pii !== undefined) {
          const policies: Record<string, unknown> = { pii: input.pii };
          validateRawConfig(policies, scope.declarations, scope.adapterCatalog);
          const value = input.pii as Record<string, unknown>;
          if (Object.hasOwn(value, "paths")) pii = policyPaths(value.paths, "pii.paths");
        }
        if (input.local !== undefined) {
          if (!input.local || typeof input.local !== "object" || Array.isArray(input.local)) throw visualOperational("policy");
          const value = input.local as Record<string, unknown>;
          if (Object.hasOwn(value, "deny")) {
            const localPolicy: Record<string, unknown> = { deny: value.deny }, policies: Record<string, unknown> = {};
            policies.local = localPolicy;
            validateRawConfig(policies, scope.declarations, scope.adapterCatalog);
            deny = value.deny as string[];
          }
        }
      }
      const value = { pii: [...new Set([...(scope.config.pii?.paths ?? []), ...pii])], deny: [...new Set([...scope.config.local.deny, ...deny])] };
      visualPolicyCache = { key, value }; return value;
    } catch { throw visualOperational("policy"); }
  };
  const visualSafeText = (text: string, policy: VisualFilePolicy): boolean => scope.boundedSafe(text) && scope.tasks.publicMetadataText(text)
    && !mentionsPrivatePath(text, [], [...policy.pii, ...policy.deny], scope.opts.cwd);
  const visualPathPublic = (path: string, policy: VisualFilePolicy): boolean => {
    try {
      const root = realPath(scope.opts.cwd), typed = resolve(root, path);
      const publicName = (value: string) => {
        const name = relative(root, value);
        return insideRoot(name) && !isHubWritePath(name) && !isDenied(name, policy.deny) && !isDenied(value, policy.deny)
          && !matchesPolicy(root, name, policy.pii, true) && visualSafeText(name, policy);
      };
      return publicName(typed) && publicName(policyRealPath(typed));
    } catch { return false; }
  };
  const visualTaskPublic = (task?: number, captured?: VisualFilePolicy): boolean => {
    try {
      const policy = captured ?? visualFilePolicy();
      if (task === undefined) return true;
      const current = scope.board.get(task);
      return !!current && !scope.tasks.isPii(current) && [...(current.refs.paths ?? []), ...(current.plan?.paths ?? [])].every(path =>
        visualPathPublic(path, policy));
    } catch { return false; }
  };
  const visualPorts = (policy = visualFilePolicy()): DeliverablePorts => ({ cwd: scope.opts.cwd, deny: policy.deny, private: path =>
    !visualPathPublic(path, policy) });
  const visualPublic = (record: VisualRecord | VisualSummary, policy?: VisualFilePolicy): boolean => {
    try {
      return !scope.stopping && (record.task !== undefined || record.created >= Date.now() - scope.config.visuals.retention_days * 86_400_000) && !scope.turns.get(record.from)?.private && !scope.contextPii(record.from) && visualTaskPublic(record.task, policy)
        && visualSafeText(record.title, policy ?? visualFilePolicy()) && visualSafeText(record.from, policy ?? visualFilePolicy());
    } catch { return false; }
  };
  const visualRecord = (id: unknown, captured?: VisualFilePolicy): VisualRecord | undefined => {
    if (typeof id !== "string" || !new RegExp(VISUAL_ID_PATTERN).test(id)) return undefined;
    try {
      const policy = captured ?? visualFilePolicy(), record = scope.visuals.get(id);
      if (!record || !visualPublic(record, policy)) return undefined;
      validateVisualPayload(record.payload, text => visualSafeText(text, policy));
      const ports = visualPorts(policy);
      for (const file of record.files) {
        if (ports.private(file.path)) return undefined;
      }
      return record;
    } catch { return undefined; }
  };
  const visualView = (record: VisualRecord) => ({ id: record.id, ...(record.task === undefined ? {} : { task: record.task }), from: record.from,
    kind: record.kind, title: record.title, payload: record.payload, created: record.created });
  const visualList = (task?: number): VisualSummary[] => {
    try { const policy = visualFilePolicy(); return scope.visuals.list({ ...(task === undefined ? {} : { task }), limit: 20 },
      (record, paths) => visualPublic(record, policy) && paths.every(path => visualPathPublic(path, policy))); }
    catch { return []; }
  };
    function executionLineageRead(by: PeerId, input: unknown, piiTurn = false): Record<string, unknown> {
    const excluded = piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by) || scope.reviewObserverHeld(by) || scope.reviewObserverInput(by) || scope.bus.lastDeliveredTo(by).some(isReviewObserverExcluded);
    return { ok: true, lineage: excluded || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld ? { state: "unavailable" } : scope.tasks.executionLineage(by, input) };
  }
  function guidanceRead(by: PeerId, op: "list" | "show", input: unknown, piiTurn = false): Record<string, unknown> {
    const excluded = piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by) || scope.reviewObserverHeld(by) || scope.reviewObserverInput(by) || scope.bus.lastDeliveredTo(by).some(isReviewObserverExcluded);
    return { ok: true, guidance: excluded || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld ? { state: "unavailable" }
      : op === "list" ? scope.tasks.guidanceVariantList(by, input) : scope.tasks.guidanceVariantDiff(by, input) };
  }

  return {
    visualOperational,
    executionLineageRead,
    guidanceRead,
    visualFilePolicy,
    visualPathPublic,
    visualPorts,
    visualPublic,
    visualRecord,
    visualSafeText,
    visualTaskPublic,
    visualUnavailable,
    visualView,
    visualList,
  };
}
