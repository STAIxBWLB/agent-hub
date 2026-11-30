import { effectiveInstanceRoles } from "../../hub/instances.ts";
import { resolveInstanceExecutionCwd } from "../../hub/instance-execution.ts";
import { readInstanceConfig } from "../../hub/instance-config.ts";
import { matchesPolicy } from "../../hub/path-policy.ts";
import { projectedDiff } from "../../hub/projected-diff.ts";
import { TextProjections } from "../../hub/text-projection.ts";
import { terminalText } from "../console-state.ts";
import { join } from "node:path";
import { realPath } from "../../hub/project.ts";
import { hasTree, planUndo, repoOf, restore } from "../../hub/snapshots.ts";
import { asciiMarkers } from "../console-state.ts";
import { renderLifecycleReceipt, renderUndoPlan } from "../reset-output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, cwd, printOutput, projectConfig, stateDir, taskOp, turnRecords, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    const id = args.find((a) => !a.startsWith("--")) ?? fail("usage: ahub undo <turn> [--yes] [--context]");
    const turn = turnRecords((t) => t.get(id), undefined) ?? fail(`no turn ${id} recorded (ahub turns lists them)`);
    if (!turn.ended) fail(`turn ${id} is still running`);
    const { start_tree: startTree, end_tree: endTree } = turn;
    if (!startTree || !endTree) fail(`turn ${id} has no ${startTree ? "end" : "start"} snapshot: the hub stopped during it, or a snapshot failed (see hub.log)`);
    const recordedWorkspace = turnRecords(t => t.workspace(id), undefined);
    const undoWorkspace = (): string => {
      // Old turns, including external peers and ids declared only later, belong to the canonical checkout.
      if (recordedWorkspace === undefined) return cwd;
      const { instances: declarations, catalog } = readInstanceConfig(cwd);
      if (!declarations || !Object.hasOwn(declarations, turn.peer)) fail(`turn ${id}'s recorded instance is no longer declared; nothing was restored`);
      const config = projectConfig();
      const current = resolveInstanceExecutionCwd(cwd, turn.peer, declarations, effectiveInstanceRoles(turn.peer, declarations, config.roles, catalog), catalog);
      if (realPath(current) !== realPath(recordedWorkspace)) fail(`turn ${id}'s recorded execution workspace changed; nothing was restored`);
      return current;
    };
    const undoCwd = undoWorkspace();
    const requireUndoWorkspace = () => {
      if (realPath(undoWorkspace()) !== realPath(undoCwd)) fail(`turn ${id}'s execution workspace changed; nothing was restored`);
    };
    const repo = repoOf(undoCwd) ?? fail(`${undoCwd} is not in a git work tree`);
    if (!hasTree(repo, startTree) || !hasTree(repo, endTree)) fail(`turn ${id}'s snapshots are gone from the git object store (git gc prunes them after two weeks)`);
    // Another peer's turn that overlapped this one in time has its changes in this turn's diff as well.
    const undoConfig = projectConfig();
    const keep = Math.max(1, Number(undoConfig.snapshots.keep) || 20);
    const overlapping = turnRecords((t) => t.overlapping(turn, keep), { paths: [] as string[], unknown: [] as string[] });
    if (overlapping.unknown.length) fail(`refusing to undo ${id}: these turns of other peers ran at the same time and their changes are not known (still running, cut short, or not snapshotted): ${overlapping.unknown.join(", ")}`);
    let reverted = false;
    const plan = () => {
      const p = planUndo(repo, { start_tree: startTree, end_tree: endTree, changed: turn.changed }, overlapping.paths);
      if (p.undone) return p;
      const why = [
        p.changedSince.length ? `these files changed again after it ended, and restoring them would lose that work:\n  ${p.changedSince.join("\n  ")}` : "",
        p.concurrent.length ? `these files were also changed by another peer's turn running at the same time, so the change may be theirs:\n  ${p.concurrent.join("\n  ")}` : "",
      ].filter(Boolean);
      if (why.length) fail(`refusing to undo ${id}: ${why.join("\n")}${reverted ? "\nCodex's conversation was already reverted; restore the files later with ahub undo without --context" : ""}`);
      return p;
    };
    // #798 D3: the hub saw these submodules dirty when the turn ended and cannot see inside them: they are never restored, and never counted as "no change".
    const unobserved = turn.unobserved ?? [];
    const first = plan();
    printOutput(renderUndoPlan({ id, restore: first.restore, unobserved, undone: first.undone }, undefined, undefined, asciiMarkers(process.env)), false);
    if (first.undone) return;
    const projections = new TextProjections({ cwd: undoCwd, stateDir, config: undoConfig.text_projection ?? {}, deny: undoConfig.local.deny, readAllow: undoConfig.local.read_allow, log: line => warn(line) });
    const preview = projectedDiff({ repo, from: endTree, to: startTree, paths: first.restore, projections, deny: undoConfig.local.deny, privatePath: path => matchesPolicy(undoCwd, join(repo.top, path), undoConfig.pii?.paths ?? []) });
    if (preview) printOutput(renderLifecycleReceipt({ lines: [terminalText("Undo preview (end snapshot to start snapshot):\n" + preview)] }), false);

    if (!args.includes("--yes")) return printOutput(renderLifecycleReceipt({ lines: ["nothing was changed; add --yes to restore these files"] }), false);
    requireUndoWorkspace();
    if (args.includes("--context")) {
      printOutput(renderLifecycleReceipt({ lines: [await taskOp("turn_revert", { turn: id })] }), false);
      reverted = true;
    }
    // A peer may have written meanwhile (the revert alone can take seconds): plan again right before restoring.
    const second = plan();
    if (second.restore.join("\0") !== first.restore.join("\0")) fail(`the project changed while undoing; nothing was restored, run ahub undo again${reverted ? " without --context (Codex's conversation was already reverted)" : ""}`);
    requireUndoWorkspace();
    restore(repo, startTree, second.restore);
    if (second.restore.length) printOutput(renderLifecycleReceipt({ lines: [`restored to their state before ${id}`] }), false);
  }
