import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { validateLineageLink, validateLineageReply } from "../src/cli/lineage.ts";
import { taskOpBody } from "../src/hub/control/hub-tools.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { parseExecutionLinkInput } from "../src/hub/execution-links.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { roadmapDaemonRig } from "./helpers/roadmap-daemon-rig.ts";
import { untilExpectDeadline3000Sleep5P1 as until } from "./helpers/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const reference = { v: 1, tool: "ares", projectKey: "foreign-project", kind: "attempt", id: "attempt-1" } as const;
class TurnPeer extends BasePeer {
  hint?: number;
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver() { this.setState("busy", { task: this.hint }); }
}

test.each(["delivery", "launch_env"])("#1732 a %s turn is stored on the link while the CLI shows a declared edge", async basis => {
  const f = await roadmapDaemonRig(cleanup)({ prefix: "ahub-link-turn-", projectId: "link-turn", opTimeoutMs: 3000, columns: "120", cliTimeoutMs: 8000 });
  const peer = new TurnPeer("codex");
  f.daemon.bus.add(peer);
  await peer.start();
  const task = f.board.propose("user", { title: "Synthetic dispatch", class: "implement" });
  const current = f.board.update(task.id, "user", "accepted", { owner: peer.id, state: "in_progress" });
  const input = { taskId: task.id, taskCreated: task.created, flowRevision: current.history.length, reference };
  const link = async (args: object) => {
    const response = await f.op(f.ordinary, "hub_lineage_link", args);
    expect<boolean>(response.ok, response.error).toBe(true);
    return JSON.parse(response.text).link;
  };
  const before = { ...input, reference: { ...reference, id: "before" } };
  expect(await link(before)).toMatchObject({ strength: "declared", already: false });
  // Exercise the host boundary with a synthetic peer. Only a task-free delivery may use the adapter hint.
  if (basis === "launch_env") peer.hint = task.id;
  const refs = basis === "delivery" ? { task: String(task.id) } : undefined;
  f.daemon.bus.publish(newEnvelope("user", "synthetic dispatch", { to: [peer.id], refs }));
  await until(() => peer.state === "busy");
  const start = readEvents(join(f.stateDir, "events.jsonl")).findLast(e => e.type === "turn_start" && e.peer === peer.id);
  if (start?.type !== "turn_start") throw new Error("missing synthetic turn");
  const turn = start.turn;
  expect(await link(before)).not.toHaveProperty("turn");
  const saved = validateLineageLink(await link(input), input);
  expect(saved).toMatchObject({ strength: "host-observed", turn, already: false });
  const page = validateLineageReply((await f.person.request({ t: "lineage_show", taskId: task.id })).lineage);
  if (page.state !== "available") throw new Error("missing lineage");
  const edge = page.edges.find(e => e.to.id === reference.id)!;
  expect(edge).toMatchObject({ relation: "declared-external", strength: "declared", turn });
  expect(f.board.executionReferences(edge.from.projectKey, task.id, task.created).find(r => r.id === saved.id))
    .toMatchObject({ strength: "host-observed", turn, recordedBy: peer.id });
  await peer.start();
  const end = readEvents(join(f.stateDir, "events.jsonl")).find(e => e.type === "turn_end" && e.turn === turn);
  expect(end).toMatchObject({ attribution: basis, task: task.id });
  expect(await link(input)).toEqual({ ...saved, already: true });
  const cli = await f.cli(["lineage", "show", "--task", String(task.id)]);
  expect(cli.code, cli.err).toBe(0);
  expect(cli.out).toContain("declared-external, declared, turn " + turn);
  for (const patch of [{ turn: 12 }, { turn: "bad/path" }, { strength: "host-observed" }, { relation: "produced" }]) {
    expect(() => validateLineageReply({ ...page, edges: [{ ...edge, ...patch }] })).toThrow();
  }
  for (const patch of [{ turn: null }, { strength: "declared" }, { turn: "bad/path" }]) {
    expect(() => validateLineageLink({ ...saved, ...patch }, input)).toThrow();
  }
  expect(() => parseExecutionLinkInput({ ...input, turn })).toThrow();
  expect(() => parseExecutionLinkInput({ ...input, strength: "host-observed" })).toThrow();
}, 20_000);

test("#1732 the host only observes the same peer, task and open turn through admission", async () => {
  const first = { id: "worker#abc.1", attribution: { task: 7, attribution: "launch_env" } };
  const turns = new Map([["worker", first]]);
  const scope = {
    turns, startupSpecPending: () => false, reviewObserverHeld: () => false, reviewObserverInput: () => false,
    bus: { lastDeliveredTo: () => [] }, contextPii: () => false, recoveryActive: () => false,
    tasks: { async linkExecutionReference(_by: string, input: { taskId: number }, observed: (id: number) => string | undefined) {
      await Promise.resolve();
      return { turn: observed(input.taskId) };
    } },
  };
  const seen = async (taskId: number, by = "worker") =>
    JSON.parse(await taskOpBody(scope as never, by, "hub_lineage_link", { taskId })).link.turn;
  expect(await seen(7)).toBe(first.id);
  expect(await seen(8)).toBeUndefined();
  expect(await seen(7, "other")).toBeUndefined();
  const replaced = seen(7);
  turns.set("worker", { ...first, id: "worker#abc.2" });
  expect(await replaced).toBeUndefined();
  const closed = seen(7);
  turns.clear();
  expect(await closed).toBeUndefined();
  for (const attribution of ["single_open", "unattributed"]) {
    turns.set("worker", { ...first, attribution: { task: 7, attribution } });
    expect(await seen(7)).toBeUndefined();
  }
});
