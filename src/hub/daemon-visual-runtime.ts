import type { VisualStore } from "./visual.ts";
import { validateVisualPayload, VISUAL_ID_PATTERN, type VisualRecord, type VisualSummary } from "./visual.ts";
import type { DeliverablePorts } from "./deliverable-files.ts";
import { isReviewObserverExcluded } from "./memory-policy.ts";
import { isDenied } from "../local/deny.ts";
import { policyRealPath, matchesPolicy } from "./path-policy.ts";
import { relative, resolve } from "node:path";
import { type RoleIdentity } from "./events.ts";
import { type Board } from "./board.ts";
import { realPath } from "./project.ts";
import { type Tasks } from "./tasks.ts";
import { insideRoot } from "./path-policy.ts";
import { type Bus } from "./bus.ts";
import { type TaskAttribution } from "./attribution.ts";
import { type PeerId } from "./envelope.ts";
import { type HeadMoveCursor } from "./snapshots.ts";
import { isHubWritePath } from "./permission-mode.ts";
import { type HubConfig } from "./config.ts";
import type { VisualFilePolicy } from "./control/scope.ts";
import type { DaemonOptions } from "./daemon.ts";

interface DaemonVisualRuntimeScope {
  readonly visualFilePolicy: () => VisualFilePolicy;
  readonly visualSafeText: (text: string, policy: VisualFilePolicy) => boolean;
  readonly board: Board;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly contextPii: (peer: PeerId) => boolean;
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
  const visualPathPublic = (path: string, policy: VisualFilePolicy): boolean => {
    try {
      const root = realPath(scope.opts.cwd), typed = resolve(root, path);
      const publicName = (value: string) => {
        const name = relative(root, value);
        return insideRoot(name) && !isHubWritePath(name) && !isDenied(name, policy.deny) && !isDenied(value, policy.deny)
          && !matchesPolicy(root, name, policy.pii, true) && scope.visualSafeText(name, policy);
      };
      return publicName(typed) && publicName(policyRealPath(typed));
    } catch { return false; }
  };
  const visualTaskPublic = (task?: number, captured?: VisualFilePolicy): boolean => {
    try {
      const policy = captured ?? scope.visualFilePolicy();
      if (task === undefined) return true;
      const current = scope.board.get(task);
      return !!current && !scope.tasks.isPii(current) && [...(current.refs.paths ?? []), ...(current.plan?.paths ?? [])].every(path =>
        visualPathPublic(path, policy));
    } catch { return false; }
  };
  const visualPorts = (policy = scope.visualFilePolicy()): DeliverablePorts => ({ cwd: scope.opts.cwd, deny: policy.deny, private: path =>
    !visualPathPublic(path, policy) });
  const visualPublic = (record: VisualRecord | VisualSummary, policy?: VisualFilePolicy): boolean => {
    try {
      return !scope.stopping && (record.task !== undefined || record.created >= Date.now() - scope.config.visuals.retention_days * 86_400_000) && !scope.turns.get(record.from)?.private && !scope.contextPii(record.from) && visualTaskPublic(record.task, policy)
        && scope.visualSafeText(record.title, policy ?? scope.visualFilePolicy()) && scope.visualSafeText(record.from, policy ?? scope.visualFilePolicy());
    } catch { return false; }
  };
  const visualRecord = (id: unknown, captured?: VisualFilePolicy): VisualRecord | undefined => {
    if (typeof id !== "string" || !new RegExp(VISUAL_ID_PATTERN).test(id)) return undefined;
    try {
      const policy = captured ?? scope.visualFilePolicy(), record = scope.visuals.get(id);
      if (!record || !visualPublic(record, policy)) return undefined;
      validateVisualPayload(record.payload, text => scope.visualSafeText(text, policy));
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
    try { const policy = scope.visualFilePolicy(); return scope.visuals.list({ ...(task === undefined ? {} : { task }), limit: 20 },
      (record, paths) => visualPublic(record, policy) && paths.every(path => visualPathPublic(path, policy))); }
    catch { return []; }
  };
    function executionLineageRead(by: PeerId, input: unknown, piiTurn = false, turns = true): Record<string, unknown> {
    const excluded = piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by) || scope.reviewObserverHeld(by) || scope.reviewObserverInput(by) || scope.bus.lastDeliveredTo(by).some(isReviewObserverExcluded);
    return { ok: true, lineage: excluded || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld ? { state: "unavailable" } : scope.tasks.executionLineage(by, input, turns) };
  }
  function guidanceRead(by: PeerId, op: "list" | "show", input: unknown, piiTurn = false): Record<string, unknown> {
    const excluded = piiTurn || !!scope.turns.get(by)?.private || scope.contextPii(by) || scope.reviewObserverHeld(by) || scope.reviewObserverInput(by) || scope.bus.lastDeliveredTo(by).some(isReviewObserverExcluded);
    return { ok: true, guidance: excluded || scope.stopping || scope.recoveryActive() || scope.bus.isRecoveryHeld ? { state: "unavailable" }
      : op === "list" ? scope.tasks.guidanceVariantList(by, input) : scope.tasks.guidanceVariantDiff(by, input) };
  }

  return {
    executionLineageRead,
    guidanceRead,
    visualPathPublic,
    visualPorts,
    visualPublic,
    visualRecord,
    visualTaskPublic,
    visualView,
    visualList,
  };
}
