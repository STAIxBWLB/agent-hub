import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validateLineageLink, validateLineageReply } from "../src/cli/lineage.ts";
import { taskOpBody } from "../src/hub/control/hub-tools.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { parseExecutionLinkInput } from "../src/hub/execution-links.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { roadmapDaemonRig } from "./helpers/roadmap-daemon-rig.ts";
import { LINEAGE_LIMITS, readExecutionLineage, type ExecutionLineageSource, type LineageEdge, type LineageNode } from "../src/hub/execution-lineage.ts";
import { type ExecutionReferenceV1 } from "../src/hub/execution-reference.ts";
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

async function protocol17Turn() {
  const prior = (file: string) => pathToFileURL(join(import.meta.dir, "fixtures/release-n-1/node_modules/@staix/agent-hub/src", file)).href;
  const { ControlClient, DAEMON_FEATURES } = await import(prior("hub/control-client.ts")) as typeof import("../src/hub/control-client.ts");
  const cli = await import(prior("cli/lineage.ts")) as typeof import("../src/cli/lineage.ts");
  const f = await roadmapDaemonRig(cleanup)({ prefix: "ahub-link-wire-", projectId: "link-wire", opTimeoutMs: 3000, columns: "120", cliTimeoutMs: 8000 });
  const peer = new TurnPeer("codex");
  f.daemon.bus.add(peer);
  await peer.start();
  const old = await ControlClient.connect(f.stateDir, { role: "tools", peer: peer.id, projectRoot: f.cwd }, 3000, 17);
  cleanup.push(() => old.close());
  const viewer = await ControlClient.connect(f.stateDir, { role: "console", projectRoot: f.cwd }, 3000, 17);
  cleanup.push(() => viewer.close());
  expect(old.protocol).toBe(17);
  expect(viewer.protocol).toBe(17);
  // Once N-1 gains the new capability, keep exercising the no-opt-in path.
  if ((DAEMON_FEATURES as readonly string[]).includes("execution_lineage_turn")) {
    for (const client of [old, viewer]) client.features = client.features.filter(f => f !== "execution_lineage_turn");
  }
  const task = f.board.propose("user", { title: "Link compatibility", class: "implement" });
  const current = f.board.update(task.id, "user", "accepted", { owner: peer.id, state: "in_progress" });
  const input = { taskId: task.id, taskCreated: task.created, flowRevision: current.history.length, reference };
  f.daemon.bus.publish(newEnvelope("user", "dispatch", { to: [peer.id], refs: { task: String(task.id) } }));
  await until(() => peer.state === "busy");
  return { old, viewer, cli, input, ordinary: f.ordinary, board: f.board };
}

test("#1732 protocol 17 confirms the original link and its replay after an observed write", async () => {
  const { old, ordinary, cli, input, board } = await protocol17Turn();
  const request = { t: "lineage_link", ...input };
  const first = await old.request(request);
  expect<boolean>(first.ok, first.error).toBe(true);
  const saved = board.executionReferencesIntegrity();
  expect(saved.count).toBe(1);
  expect(board.hasExecutionReferenceTurns()).toBe(true);
  const expected = { id: first.link.id, taskId: input.taskId, reference, strength: "declared", already: false } as const;
  expect(cli.validateLineageLink(first.link, input)).toEqual(expected);
  const replay = await old.request(request);
  expect(cli.validateLineageLink(replay.link, input)).toEqual({ ...expected, already: true });
  const tool = await old.request({ t: "task", op: "hub_lineage_link", args: input });
  expect(cli.validateLineageLink(JSON.parse(tool.text).link, input)).toEqual({ ...expected, already: true });
  const current = validateLineageLink((await ordinary.request(request)).link, input);
  expect(current).toMatchObject({ id: expected.id, strength: "host-observed", already: true });
  expect(current.turn).toStartWith("codex#");
  expect(board.executionReferencesIntegrity()).toEqual(saved);
}, 20_000);

test("#1732 protocol 17 CLI, console and tool readers keep their closed edge shape", async () => {
  const { old, viewer, ordinary, cli, input } = await protocol17Turn();
  const link = await ordinary.request({ t: "lineage_link", ...input });
  const query = { taskId: input.taskId };
  const request = { t: "lineage_show", ...query };
  const current = validateLineageReply((await ordinary.request(request)).lineage);
  if (current.state !== "available") throw new Error("missing current page");
  expect(current.edges[0]?.turn).toStartWith("codex#");
  expect(current.edges[0]?.turn).toBe(link.link.turn);
  const legacy = { ...current, edges: current.edges.map(({ turn, ...edge }) => edge) };
  const tools = await old.request({ t: "task", op: "hub_lineage_show", args: query });
  for (const page of [(await old.request(request)).lineage, (await viewer.request(request)).lineage, JSON.parse(tools.text).lineage]) {
    expect(cli.validateLineageReply(page)).toEqual(legacy);
  }
  // In the other direction an older daemon would reject an extra selector. With only
  // execution_lineage advertised, even the current client must send the old request.
  ordinary.features = ["execution_lineage"];
  expect(cli.validateLineageReply((await ordinary.request(request)).lineage)).toEqual(legacy);
  const replay = await ordinary.request({ t: "lineage_link", ...input });
  expect(cli.validateLineageLink(replay.link, input)).toMatchObject({ strength: "declared", already: true });
}, 20_000);

test("#1732 a legacy reader's page is budgeted on the shape it receives, not on one that still carries turn", () => {
  // Ids long enough that a full page exceeds the reader's minimum byte budget, so the cut falls inside it.
  const ref = (kind: string): ExecutionReferenceV1 => ({ v: 1, tool: "ahub", projectKey: "project-a", kind, id: `${kind}-${"x".repeat(200)}` });
  const chain = ["task", "dispatch", "attempt", "output", "review", "merge", "release", "maintain"];
  const relations: LineageEdge["relation"][] = ["dispatched", "declared-external", "produced", "reviewed", "dispatched", "produced", "reviewed"];
  const nodes: LineageNode[] = chain.map((kind, index) => ({ ref: ref(kind), state: index === 0 ? "approved" : "recorded", strength: "host-observed" }));
  const edges: LineageEdge[] = chain.slice(1).map((kind, index) => ({ from: ref(chain[index]!), to: ref(kind), relation: relations[index]!,
    strength: relations[index] === "declared-external" ? "declared" : "host-observed", ...(relations[index] === "declared-external" ? { turn: "worker#turn1.1" } : {}) }));
  const source: ExecutionLineageSource = { id: "fixture", revision: "1", scope: "public-reader", projectKey: "project-a", cursorKey: "fixture-only-not-a-credential-0001",
    authorized: true, diagnostics: false, health: "ready", nodes, edges };
  const root = ref("task");
  const stripped = readExecutionLineage(source, { root }, false);
  if (stripped.state !== "available") throw new Error("fixture unavailable");
  expect(stripped.truncated).toBe(false);
  const limit = Math.max(LINEAGE_LIMITS.minimumBytes, Buffer.byteLength(JSON.stringify(stripped), "utf8"));
  // The legacy page fits the budget it was measured at; the same budget cuts the page that still carries `turn`, which is the advisory:
  // a protocol-17 reader must not lose rows to a field it never receives.
  expect(readExecutionLineage(source, { root, bytes: limit }, false)).toEqual(stripped);
  const withTurn = readExecutionLineage(source, { root, bytes: limit }, true);
  expect(withTurn.state).toBe("available");
  expect((withTurn as { edges: readonly unknown[] }).edges.length).toBeLessThan(stripped.edges.length);
});

test("#1732 a protocol 17 tool reader's page is budgeted on the shape it receives", async () => {
  const { old, cli, input, ordinary } = await protocol17Turn();
  // Enough long references that the page outgrows the reader's minimum byte budget, so a `bytes` limit cuts inside it.
  for (let index = 0; index < 7; index++) {
    const reference = { ...input.reference, id: `https://example.invalid/${index}/${"x".repeat(200)}` };
    const linked = await ordinary.request({ t: "lineage_link", ...input, reference });
    expect<boolean>(linked.ok, linked.error).toBe(true);
  }
  const query = { taskId: input.taskId };
  const legacy = validateLineageReply((await old.request({ t: "lineage_show", ...query })).lineage);
  if (legacy.state !== "available") throw new Error("missing legacy page");
  const size = Buffer.byteLength(JSON.stringify(legacy), "utf8");
  expect(size).toBeGreaterThan(4096);
  const budget = { ...query, bytes: size };
  expect(validateLineageReply((await old.request({ t: "lineage_show", ...budget })).lineage)).toEqual(legacy);
  // The tool reader reaches the same projection; budgeted with `turn` still on the rows it used to come back short.
  expect(validateLineageReply(JSON.parse((await old.request({ t: "task", op: "hub_lineage_show", args: budget })).text).lineage)).toEqual(legacy);
}, 30_000);
