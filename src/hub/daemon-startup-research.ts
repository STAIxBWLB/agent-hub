import { join } from "node:path";
import { taskKey, type CandidateStore, type MemoryStore } from "@staix/agent-mem";
import type { createProjectAdapterCatalog } from "../adapters/registry.ts";
import { VERSION } from "../version.ts";
import type { Board } from "./board.ts";
import type { DaemonOptions } from "./daemon.ts";
import type { HubConfig } from "./config.ts";
import type { InstancesConfig } from "./instances.ts";
import { matchingPlanFails } from "./memory-plan-guard.ts";
import { memoryFigures, onlyTaskMemory, UNKNOWN_MEMORY_FIGURES, type MemoryFigures } from "./research-memory.ts";
import { readEvidence } from "./research-record.ts";
import { appendRecords, ResearchTail, taskRecords } from "./research.ts";
import type { Tasks } from "./tasks.ts";

interface StartupResearchScope {
  readonly opts: DaemonOptions;
  readonly config: HubConfig;
  readonly projectId: string;
  readonly adapterCatalog: ReturnType<typeof createProjectAdapterCatalog>;
  readonly declarations: InstancesConfig;
  readonly log: (line: string) => void;
  readonly board: Board;
  readonly candidates: CandidateStore | undefined;
  readonly memoryStore: MemoryStore | undefined;
  readonly tasks: Tasks;
  readonly memoryProject: string;
  readonly memoryRepo: string;
  readonly screenMemory: <T extends { title: string | null; text: string }>(rows: T[]) => T[];
  readonly turns: ReadonlyMap<string, { attribution: { task?: number } }>;
}

export function createStartupResearch(scope: StartupResearchScope) {
  const { opts, config, projectId, adapterCatalog, declarations, log } = scope;
  /**
   * #247: the approved task's research record, built from events.jsonl with the function `ahub research backfill` uses.
   * Never blocks or fails the task flow: a write error is one hub.log line per hub run.
   * Reads one slice of the events file per closure (`ResearchTail`, #1555): after a start the first closure scans the file once, later ones only the bytes appended since.
   */
  let researchLogged = false;
  // The approving turn ends after the approval and its usage arrives later still, so a record waits until no open turn
  // is attributed to the task, checking every grace period. ponytail: polling with a 30 min cap, a turn_end hook if the
  // wait ever matters. The first record written for a task is final (the store keeps one per task), so a hub that stops
  // first writes once its peers have stopped and their turns ended.
  const researchGraceMs = opts.researchGraceMs ?? 10_000;
  const researchPending = new Map<number, { since: number; timer: ReturnType<typeof setTimeout> }>();
  // #1555 AC5: a closing task reads the slice of events.jsonl from its own proposal, with the cross-task state carried up to there, not the file from byte 0 (`ResearchTail`; backfill keeps the whole-file pass).
  const researchTail = new ResearchTail(join(opts.stateDir, "events.jsonl"));
  /**
   * #1279: the counter figures of one task, read from agent-mem's sidecar at the moment the record is written (the sidecar, the store and the memory project are bound further down, and exist by
   * then). Undefined when memory or the sidecar is off, so the record's counters stay unknown; a task that is private reports none, whatever the sidecar holds.
   */
  const memoryFiguresFor = (taskId: number): MemoryFigures => {
    const row = scope.board.get(taskId);
    if (!scope.candidates || !scope.memoryStore || !row || scope.tasks.isPii(row)) return { ...UNKNOWN_MEMORY_FIGURES };
    try {
      const store = scope.memoryStore, project = scope.memoryProject;
      const planContext = { cwd: opts.cwd, project, repo: scope.memoryRepo, deny: config.local.deny };
      const briefTask = { id: row.id, created: row.created, title: "", refs: { paths: row.refs.paths ?? [] }, plan: { paths: row.plan?.paths ?? [], symbols: row.plan?.symbols ?? [] } };
      // The store has no read by id (`get` and `list` each rebuild the whole live view), so it is listed at most once per record, and only when the task has a rendered counter at all: a task with
      // none never touches it. Only the rendered entries are screened, not the store. A hidden or unreadable entry is simply absent, and the figures then call their fail counts unknown.
      let listed: Map<string, ReturnType<MemoryStore["list"]>[number]> | undefined;
      const view = (id: string) => {
        listed ??= new Map(store.list({ project, limit: Number.MAX_SAFE_INTEGER, includeSuperseded: true }).map(v => [v.id, v]));
        const found = listed.get(id);
        return found ? scope.screenMemory([found])[0] : undefined;
      };
      return memoryFigures({
        counters: scope.candidates.counters(project),
        taskKey: taskKey(project, row),
        view,
        matchingPlan: fails => matchingPlanFails(briefTask, fails, planContext),
      });
    } catch { return { ...UNKNOWN_MEMORY_FIGURES }; }
  };
  const writeResearch = (taskId: number) => {
    const pending = researchPending.get(taskId);
    if (pending) clearTimeout(pending.timer);
    researchPending.delete(taskId);
    try {
      // #1277: the board and journal are read through a read-only handle, so the record carries its v2 blocks; the family lookup is the project's own (instances resolve there).
      // Scoped to the one task: the live writer runs on the daemon thread and must not parse every task's history and the whole journal for one record (a backfill reads them all).
      const evidence = { ...readEvidence(opts.stateDir, projectId, taskId), familyOf: (peer: string) => adapterCatalog.familyOf(peer, declarations), memory: onlyTaskMemory(taskId, memoryFiguresFor) };
      const slice = researchTail.events(taskId);
      appendRecords(projectId, taskRecords(slice.events, projectId, { version: VERSION, source: "live" }, evidence, slice.start).filter((r) => r.task === taskId));
    } catch (error) {
      if (!researchLogged) log(`research record not written: ${(error as Error).message}`);
      researchLogged = true;
    }
  };
  const settleResearch = (taskId: number) => {
    const pending = researchPending.get(taskId);
    if (!pending) return;
    const open = [...scope.turns.values()].some((t) => t.attribution.task === taskId);
    if (open && Date.now() - pending.since < 30 * 60_000) pending.timer = setTimeout(() => settleResearch(taskId), researchGraceMs);
    else writeResearch(taskId);
  };
  const recordResearch = (taskId: number) => {
    if (!researchPending.has(taskId)) researchPending.set(taskId, { since: Date.now(), timer: setTimeout(() => settleResearch(taskId), researchGraceMs) });
  };

  return { researchPending, writeResearch, recordResearch };
}
