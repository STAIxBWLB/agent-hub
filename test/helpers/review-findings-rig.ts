// #1830 S5j: the review-findings rig that security-findings and structured-review declared with identical text. The caller passes its own `cleanups` list (its afterEach drains it), so the caller still owns teardown.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../../src/hub/board.ts";
import { Bus } from "../../src/hub/bus.ts";
import { Tasks, type TasksDeps } from "../../src/hub/tasks.ts";
import { loadRouting } from "../../src/hub/routing.ts";
import { sdlcConfig, type SdlcMode } from "../../src/hub/sdlc.ts";

const A = "a".repeat(40);
export const securityFinding = (id = "missing-origin-check", extra: Record<string, unknown> = {}) => ({ id, pass: "security" as const, severity: "important" as const, disposition: "open" as const, path: "src/server.ts", ...extra });

export function reviewFindingsRig(cleanups: (() => void)[]) {
  function rig(mode: SdlcMode = "off", options: Partial<TasksDeps> = {}) {
    const cwd = mkdtempSync(join(tmpdir(), "ahub-structured-review-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
    const notices: string[] = [], shared: string[] = [], policy = { mode, maxNits: 5, head: A };
    const routing = loadRouting(cwd);
    const deps: TasksDeps = { cwd, project: "fixture", repository: "o/r", board, bus, routing: () => routing,
      notify: text => notices.push(text), share: (_by, text) => shared.push(text),
      sdlc: { config: () => ({ ...sdlcConfig({ mode: policy.mode, required_checks: ["gate"] }), maxNits: policy.maxNits }),
        gh: async args => {
          const issueArg = args.find(arg => arg.startsWith("issue="));
          return { code: 0, stdout: JSON.stringify(args[0] === "pr"
            ? { headRefOid: policy.head, state: "OPEN", reviewDecision: "APPROVED", reviewRequests: [], statusCheckRollup: [{ name: "gate", conclusion: "SUCCESS" }], files: [], changedFiles: 0, unresolvedThreads: 0 }
            : { data: { repository: {
              pullRequest: { headRefOid: policy.head, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
              ...(issueArg ? { issue: { number: Number(issueArg.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}),
            } } }) };
        } }, ...options };
    const tasks = new Tasks(deps);
    cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
    const create = (pii = false) => {
      const row = board.propose("user", { title: "review fixture", class: "implement", plan: { paths: ["src/hub/tasks.ts"] }, ...(pii ? { signals: ["pii"] } : {}) });
      board.update(row.id, "user", "accepted", { state: "in_progress", owner: "codex", reviewer: "claude" });
      return board.update(row.id, "codex", "done", { state: "in_review", refs: { commit: policy.head }, sdlc: { stage: "review", repo: "o/r", issue: 1, pr: 100 + row.id, localHead: policy.head, localResult: "passed" } });
    };
    const reopen = (id: number) => {
      board.update(id, "codex", "accepted", { state: "in_progress" });
      return board.update(id, "codex", "done", { state: "in_review", refs: { commit: policy.head }, sdlc: { ...board.get(id)!.sdlc!, localHead: policy.head } });
    };
    return { cwd, board, bus, tasks, deps, policy, routing, notices, shared, create, reopen };
  }
  return rig;
}
