import { type Board, isClosedTaskState, type Task } from "./board.ts";
import { HUB } from "./envelope.ts";
import { type Tasks } from "./tasks.ts";
import { type Bus } from "./bus.ts";
import { newEnvelope, USER, type PeerId } from "./envelope.ts";
import { conflictsOf } from "./conflicts.ts";
import { type Turns, type TurnRecord } from "./snapshots.ts";
import { type HubConfig } from "./config.ts";
import type { HubEvent } from "./events.ts";

interface DaemonConflictTrackingScope {
  readonly board: Board;
  readonly bus: Bus;
  readonly config: HubConfig;
  readonly event: (e: HubEvent) => boolean;
  readonly notify: (line: string) => void;
  readonly tasks: Tasks;
  readonly turnLog: Turns | undefined;
}

export function createDaemonConflictTracking(scope: DaemonConflictTrackingScope) {
  // Early conflict detection (issue #32): the files a turn changed, against what other owners' open tasks changed
  // before it. Warns both owners once per file and task; never blocks a write.
  const conflictSeen = new Set<string>();
  // #264 (phase 3): recent conflicts as dashboard warning links. A conflict is a moment at a turn's end, so the
  // daemon keeps a short in-memory list; ids only, and the snapshot drops a link once a task of it is no longer open.
  const recentConflicts: { tasks: [number, number]; peers: string[] }[] = [];
  const recordConflictLink = (a: number, b: number, peers: string[]) => {
    const pair = [a, b].sort((x, y) => x - y).join(":");
    const stale = recentConflicts.findIndex((c) => [...c.tasks].sort((x, y) => x - y).join(":") === pair);
    if (stale >= 0) recentConflicts.splice(stale, 1);
    recentConflicts.push({ tasks: [a, b], peers: [...new Set(peers)].sort() });
    if (recentConflicts.length > 12) recentConflicts.shift();
  };
  const turnTasks = new Map<string, number[]>();
  /** Work a conflict notice is about: open tasks and tasks in review (#91); a notice for anything else is dropped (#106). */
  const CONFLICT_STATES: Task["state"][] = ["proposed", "in_progress", "changes_requested", "in_review"];
  const detectConcurrentConflicts = (record: TurnRecord, mine: Task[]) => {
    const hits: { ours: Task; theirs: Task; paths: string[]; turn: TurnRecord }[] = [];
    for (const otherTurn of scope.turnLog!.concurrentWith(record)) {
      const otherTasks = (turnTasks.get(otherTurn.id) ?? []).flatMap((id) => { const task = scope.board.get(id); return task ? [task] : []; });
      if (otherTasks.some(scope.tasks.isPii)) continue;
      const theirs = new Set(otherTurn.changed);
      const shared = record.changed.filter(path => theirs.has(path));
      for (const ours of mine) for (const theirs of otherTasks) {
        if (ours.id === theirs.id) continue;
        const pair = [ours.id, theirs.id].sort((a, b) => a - b).join(":");
        const paths = shared.filter(path => !conflictSeen.has(`concurrent:${pair}:${path}`));
        if (!paths.length) continue;
        for (const path of paths) conflictSeen.add(`concurrent:${pair}:${path}`);
        hits.push({ ours, theirs, paths, turn: otherTurn });
      }
    }
    if (!hits.length) return;
    const paths = [...new Set(hits.flatMap(hit => hit.paths))];
    const named = paths.filter(scope.tasks.nameable), visible = new Set(named);
    const files = (shared: string[]) => {
      const shown = shared.filter(path => visible.has(path));
      return [...shown, ...(shared.length > shown.length ? [`${shared.length - shown.length} file(s) whose names are withheld (they match a PII pattern)`] : [])].join(", ");
    };
    const affected = new Map<string, Map<number, Task>>();
    const add = (owner: string, task: Task) => {
      if (!affected.has(owner)) affected.set(owner, new Map());
      affected.get(owner)!.set(task.id, task);
    };
    for (const hit of hits) { add(record.peer, hit.ours); add(hit.turn.peer, hit.theirs); }
    const labels = (rows: Task[]) => `${rows.length === 1 ? "task" : "tasks"} ${rows.map(task => `#${task.id}`).join(", ")}`;
    const descriptions = [`${record.id} (${labels([...affected.get(record.peer)!.values()])}): ${files(paths)}`];
    const byTurn = new Map<string, { tasks: Map<number, Task>; paths: Set<string> }>();
    for (const hit of hits) {
      if (!byTurn.has(hit.turn.id)) byTurn.set(hit.turn.id, { tasks: new Map(), paths: new Set() });
      const group = byTurn.get(hit.turn.id)!;
      group.tasks.set(hit.theirs.id, hit.theirs);
      for (const path of hit.paths) group.paths.add(path);
    }
    for (const [id, group] of byTurn) descriptions.push(`${id} (${labels([...group.tasks.values()])}): ${files([...group.paths])}`);
    const rows = [...affected.values()].flatMap(group => [...group.values()]);
    const together = rows.every(task => scope.tasks.silentFor(task.id)) ? "Check the working tree before continuing; do not message the other owner (you are in one turn-free cohort: the hub shows you its changes)." : rows.some(task => scope.tasks.silentFor(task.id)) ? "Check the working tree before continuing. Do not message another owner for tasks in the same turn-free cohort; the hub shows their changes. Check other work together." : "Check the working tree together before continuing.";
    const text = `Concurrent edit: shared changes by turn: ${descriptions.join("; ")}. These snapshots do not attribute the changes to any peer. ${together}`;
    scope.notify(`conflict: ${text}`);
    // Research retains task-pair evidence. Durable notices are computed once across all overlapping turns,
    // and each affected task gets only one owner-fenced notice for this change set.
    for (const hit of hits) {
      scope.event({ type: "conflict", peer: record.peer, task: hit.ours.id, other: hit.theirs.id, owner: hit.turn.peer, paths: hit.paths.filter(path => visible.has(path)), concurrent: true, turns: [record.id, hit.turn.id] });
      recordConflictLink(hit.ours.id, hit.theirs.id, [record.peer, hit.turn.peer]);
    }
    for (const [owner, group] of affected) {
      if (owner !== USER && owner !== HUB) for (const task of group.values()) scope.tasks.whileOpen(owner, task.id, text, CONFLICT_STATES);
    }
  };
  const detectConflicts = (peer: PeerId, turnId: string, since: number, changed: string[]) => {
    // Candidates are owned cards in those states, selected without decoding any other row's history (#2375).
    const open = scope.board.ownedInStates(CONFLICT_STATES);
    const mine = (turnTasks.get(turnId) ?? []).flatMap((id) => { const task = scope.board.get(id); return task ? [task] : []; });
    if (mine.some((t) => scope.tasks.isPii(t))) return; // a PII turn's files are nobody else's business
    const visible = open.filter((t) => !scope.tasks.isPii(t));
    const found = conflictsOf(peer, changed, scope.turnLog!.touchesFor(visible.map((t) => t.id)), visible);
    // A turn's diff holds whatever changed while it ran. Only what no overlapping turn of another peer changed is
    // recorded as this peer's; while such a turn's changes are unknown (still running, say), nothing is (review of #49).
    const record = scope.turnLog!.get(turnId);
    const overlap = record ? scope.turnLog!.overlapping(record, Math.max(1, Number(scope.config.snapshots.keep) || 20)) : { paths: [], unknown: [] };
    if (!overlap.unknown.length) {
      const theirs = new Set(overlap.paths);
      const own = changed.filter((p) => !theirs.has(p));
      for (const t of mine) if (!isClosedTaskState(t.state)) scope.turnLog!.touch(t.id, peer, own); // a task that closed during the turn keeps no rows (#1555 AC6)
    }
    if (record) detectConcurrentConflicts(record, mine);
    if (!found.length) return;
    const others = scope.turnLog!.busySince(peer, since);
    const concurrent = others.length ? ` Concurrent: ${others.join(", ")} also worked during that turn, so some of these changes may be theirs.` : "";
    const ours = mine.length ? ` (task ${mine.map((t) => `#${t.id}`).join(", ")})` : "";
    for (const { task, paths: all } of found) {
      const paths = all.filter((p) => !conflictSeen.has(`${peer}\0${task.id}\0${p}`));
      if (!paths.length) continue;
      for (const p of paths) conflictSeen.add(`${peer}\0${task.id}\0${p}`);
      const owner = task.owner!;
      // As with overlaps (#31): a file name that matches a PII pattern is never named to peers, the log or telemetry.
      const named = paths.filter(scope.tasks.nameable);
      const hidden = paths.length - named.length;
      const files = [...named, ...(hidden ? [`${hidden} file(s) whose names are withheld (they match a PII pattern)`] : [])].join(", ");
      scope.notify(`conflict: ${peer}${ours} changed ${files}, which #${task.id} (owner ${owner}) changed before${others.length ? ` (concurrent: ${others.join(", ")})` : ""}`);
      scope.event({ type: "conflict", peer, ...(mine[0] ? { task: mine[0].id } : {}), other: task.id, owner, paths: named, concurrent: others.length > 0 });
      if (mine[0]) recordConflictLink(mine[0].id, task.id, [peer, owner]);
      // Both notices are about an open task of their recipient: dropped at delivery once it is closed (issue #106).
      const settle = mine[0] && scope.tasks.silentFor(mine[0].id) && scope.tasks.silentFor(task.id) ? `; do not message ${owner} (you are in one turn-free cohort): the hub shows you its changes` : `, and settle it with ${owner} via hub_send`;
      const toPeer = `Your last turn${ours} changed ${files}, which ${owner}'s open task (${scope.tasks.publicTitle(task)}) changed before it. Check that you did not overwrite that work${settle}.${concurrent}`;
      if (mine[0]) scope.tasks.whileOpen(peer, mine[0].id, toPeer, CONFLICT_STATES);
      else scope.bus.publish(newEnvelope(HUB, toPeer, { to: [peer], kind: "task" }));
      if (owner !== USER && owner !== HUB) scope.tasks.whileOpen(owner, task.id, `${peer}'s last turn${ours} changed ${files}, which your open task #${task.id} changed before it. Check that your work there is intact.${concurrent}`, CONFLICT_STATES);
    }
  };

  return {
    turnTasks,
    detectConflicts,
    recentConflicts,
    CONFLICT_STATES,
  };
}
