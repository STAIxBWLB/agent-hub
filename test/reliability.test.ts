import { emulatedBoundedTools } from "./fakes/bounded-capabilities.ts";
import { gitProject } from "./fakes/git-project.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { BasePeer } from "../src/hub/peers.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { summarize } from "../src/hub/report.ts";
import { startFakeModelServer } from "./fakes/model-server.ts";
import { until3000MsAt10Ms as until } from "./helpers/until.ts";

const clean: (() => unknown)[] = [];
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); });
async function hub(modelUrl?: string, snapshots = false) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-reliability-"));
  clean.push(() => rmSync(cwd, { recursive: true, force: true }));
  // #1129: implement work is offered to the hub-sandboxed `local` only where the hub can make its worktree, so every fixture project is a repository with a first commit.
  gitProject(cwd); // this is also the base commit the snapshot tests need (#661)
  const stateDir = join(cwd, ".agenthub", "state");
  const daemon = await startDaemon({ boundedTools: emulatedBoundedTools(), cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    ...(snapshots ? { snapshotClock: () => 0 } : {}), // #661: a held clock, so a slow runner cannot spend the shared snapshot budget (#576) before the end evidence is read
    config: {
    ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
    pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false },
    snapshots: { enabled: snapshots, keep: 20 },
    ...(modelUrl ? { omniroute: { urls: [modelUrl], access_hosts: [] } } : {}),
  } });
  clean.push(() => daemon.stop());
  const console_ = await ControlClient.connect(stateDir, { role: "console" });
  clean.push(() => console_.close());
  const notices: string[] = [];
  console_.onPush = (m) => { if (m.t === "notice") notices.push(m.line); };
  console_.send({ t: "tail" });
  const op = (op: string, args: unknown) => console_.request({ t: "task", op, args });
  return { cwd, stateDir, daemon, console_, notices, op };
}
class Peer extends BasePeer {
  held = false;
  mode: "completed" | "failed_safe" | "needs_review" = "completed";
  calls = 0;
  work?: () => void;
  got: Envelope[][] = [];
  finish?: () => void;
  async start() { this.setState("idle"); }
  async deliver(envs: Envelope[], id?: string) {
    this.setState("busy"); this.calls++; this.got.push(envs);
    this.onDelivery?.({ id: id!, state: "accepted" });
    const work = this.work; this.work = undefined; work?.();
    this.finish = () => {
      this.onDelivery?.({ id: id!, state: this.mode, reason: "provider unavailable" });
      this.setState("idle");
    };
    if (!this.held) setTimeout(() => this.finish?.(), 1);
  }
  async stop() { this.setState("offline"); }
}
async function attach(daemon: Awaited<ReturnType<typeof startDaemon>>, id: string) {
  const p = new Peer(id); daemon.bus.add(p); await p.start(); return p;
}

test("#95 an idle peer without work pauses without paying for a checkpoint turn", async () => {
  const h = await hub(); const p = await attach(h.daemon, "codex");
  await h.console_.request({ t: "budget", set: { peer: "codex", used: 0.99, resetsInMs: 3600000 } });
  await until(() => h.daemon.bus.stateOf("codex") === "paused");
  expect(p.calls).toBe(0);
  expect(readFileSync(join(h.stateDir, "hub.log"), "utf8")).toContain("no open work, no checkpoint");
});

test("#95 a reviewer with a pending review still receives a checkpoint", async () => {
  const h = await hub(); const owner = await attach(h.daemon, "kimi"); const reviewer = await attach(h.daemon, "codex");
  await h.op("hub_task_propose", { title: "reviewable work", class: "implement", owner: "kimi" });
  await until(() => owner.state === "idle" && owner.calls === 1);
  expect((await h.op("task_assign", { id: 1, peer: "codex", role: "reviewer" })).ok).toBe(true);
  await h.op("hub_task_accept", { id: 1 }); await h.op("hub_task_done", { id: 1, summary: "done" });
  await until(() => reviewer.state === "idle" && reviewer.calls > 0);
  const before = reviewer.calls;
  await h.console_.request({ t: "budget", set: { peer: "codex", used: 0.99, resetsInMs: 3600000 } });
  await until(() => reviewer.calls > before);
  expect(reviewer.got.flat().some((e) => e.kind === "budget")).toBe(true);
  const tools = await ControlClient.connect(h.stateDir, { role: "tools", peer: "codex" });
  await tools.request({ t: "task", op: "hub_checkpoint", args: { summary: "pending review" } }); tools.close();
});

test("#90 an uncertain delivery announces its hold once and assignment/explain identify it", async () => {
  const h = await hub(); const p = await attach(h.daemon, "kimi"); p.mode = "needs_review";
  await h.console_.request({ t: "send", to: ["kimi"], body: "uncertain work" });
  await until(() => h.daemon.bus.queueSummary("kimi").needsReview === 1);
  const id = h.daemon.bus.queueSummary("kimi").heldBy!;
  await h.op("hub_task_propose", { title: "queued followup", class: "implement", owner: "kimi" });
  const assigned = await h.op("task_assign", { id: 1, peer: "kimi" });
  expect(assigned.text).toContain(`held by needs_review ${id}`);
  expect((await h.op("route_explain", { id: 1 })).text).toContain(id);
  const status = await h.console_.request({ t: "status" });
  expect(status.status.peers.kimi.heldBy).toBe(id);
  expect(h.notices.filter((n) => n.includes(`queue held by needs_review ${id}`))).toHaveLength(1);
  expect(h.notices.find((n) => n.includes(`queue held by needs_review ${id}`))).toContain(`ahub queue resolve ${id}`);
});

test("#89 exhausted task deliveries escalate and three failures exclude the peer until completion", async () => {
  const h = await hub(); const p = await attach(h.daemon, "local"); p.mode = "failed_safe";
  const k = await attach(h.daemon, "kimi");
  await h.op("hub_task_propose", { title: "give up", class: "implement", owner: "local" });
  await until(() => h.notices.some((n) => n.includes("undeliverable to local")), 6000);
  expect(JSON.parse((await h.op("task_show", { id: 1 })).text).owner).toBe("kimi");
  for (let i = 0; i < 2; i++) {
    await h.console_.request({ t: "send", to: ["local"], body: `failure ${i}` });
    await until(() => summarize(readEvents(join(h.stateDir, "events.jsonl"))).messages.undeliverable >= i + 2, 6000);
  }
  expect(h.daemon.bus.failingPeers().local).toContain("provider unavailable");
  expect((await h.op("route_explain", { class: "implement", title: "next" })).text).toContain("skipped, failing:");
  p.mode = "completed";
  await h.console_.request({ t: "send", to: ["local"], body: "recovered" });
  await until(() => !h.daemon.bus.failingPeers().local);
  expect(k.calls).toBeGreaterThan(0);
}, 20000);

test("#89 local refuses absent and unserved gateways; #93 idle replacement changes the next model and busy refuses", async () => {
  const absent = await hub();
  expect((await absent.console_.request({ t: "start", peer: "local" })).error).toContain("no model gateway");
  const model = startFakeModelServer({ key: "k" }); clean.push(model.stop);
  const previous = process.env.OMNIROUTE_API_KEY; process.env.OMNIROUTE_API_KEY = "k";
  clean.push(() => { if (previous === undefined) delete process.env.OMNIROUTE_API_KEY; else process.env.OMNIROUTE_API_KEY = previous; });
  const h = await hub(model.url);
  expect((await h.console_.request({ t: "start", peer: "local", args: { model: "missing/model" } })).error).toContain("not served");
  expect((await h.console_.request({ t: "start", peer: "local", args: { model: "vllm/x" } })).ok).toBe(true);
  expect((await h.console_.request({ t: "start", peer: "local" })).already).toBe(true);
  expect((await h.console_.request({ t: "start", peer: "local", args: { model: "vllm/next" } })).model).toBe("vllm/next");
  let finish!: () => void;
  model.state.script = async () => { await new Promise<void>((r) => finish = r); return { content: "done" }; };
  await h.console_.request({ t: "send", to: ["local"], body: "use the new model" });
  await until(() => !!finish);
  expect(model.requests.at(-1)?.body.model).toBe("vllm/next");
  expect((await h.console_.request({ t: "start", peer: "local", args: { model: "vllm/x" } })).error).toBe("local is busy; retry when it is idle");
  finish(); await until(() => h.daemon.bus.stateOf("local") === "idle");
  await h.console_.request({ t: "pause", peer: "local" });
  model.state.healthy = false;
  const refusedResume = await h.console_.request({ t: "resume", peer: "local" });
  expect(refusedResume.ok).toBe(false);
  expect(h.daemon.bus.stateOf("local")).toBe("paused");
  model.state.healthy = true;
  expect((await h.console_.request({ t: "resume", peer: "local" })).ok).toBe(true);
  expect(h.daemon.bus.stateOf("local")).toBe("idle");
  model.state.script = () => ({ content: "task done" });
  const beforeTask = model.requests.length;
  await h.op("hub_task_propose", { title: "use the pinned model for a task too", class: "implement", owner: "local" });
  await until(() => model.requests.length > beforeTask);
  expect(model.requests.at(-1)?.body.model).toBe("vllm/next");
});

test("#89 inventory membership cannot mask a provider credential failure", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new URL(req.url).pathname.endsWith("/models") ? Response.json({ data: [{ id: "served-but-broken" }] }) : new Response("secret provider detail", { status: 401 }) });
  clean.push(() => server.stop(true));
  const before = process.env.OMNIROUTE_API_KEY; process.env.OMNIROUTE_API_KEY = "k";
  clean.push(() => { if (before === undefined) delete process.env.OMNIROUTE_API_KEY; else process.env.OMNIROUTE_API_KEY = before; });
  const h = await hub(`http://127.0.0.1:${server.port}/v1`);
  const result = await h.console_.request({ t: "start", peer: "local", args: { model: "served-but-broken" } });
  expect(result.ok).toBe(false); expect(result.error).toContain("not usable"); expect(result.error).not.toContain("secret provider detail");
  expect(h.daemon.bus.peers.has("local")).toBe(false);
});


test("#91 concurrent edits of a task already moved to review notify both owners once with turn ids", async () => {
  const h = await hub(undefined, true); const k = await attach(h.daemon, "kimi"); const c = await attach(h.daemon, "codex");
  await h.op("hub_task_propose", { title: "first", class: "implement", owner: "kimi", refs: { paths: ["shared.txt"] } });
  await h.op("hub_task_propose", { title: "second", class: "implement", owner: "codex", refs: { paths: ["shared.txt"] } });
  await until(() => k.state === "idle" && c.state === "idle" && !h.daemon.bus.queued("kimi") && !h.daemon.bus.queued("codex"));
  await h.op("hub_task_accept", { id: 1 }); await h.op("hub_task_accept", { id: 2 });
  k.held = true; k.work = () => writeFileSync(join(h.cwd, "shared.txt"), "kimi");
  await h.console_.request({ t: "send", to: ["kimi"], body: "first edit" });
  await until(() => k.state === "busy");
  c.held = true; c.work = () => writeFileSync(join(h.cwd, "shared.txt"), "codex");
  await h.console_.request({ t: "send", to: ["codex"], body: "second edit" });
  await until(() => c.state === "busy");
  expect((await h.op("task_assign", { id: 1, peer: "codex", role: "reviewer" })).ok).toBe(true);
  await h.op("hub_task_done", { id: 1, summary: "ready for review" });
  expect(JSON.parse((await h.op("task_show", { id: 1 })).text).state).toBe("in_review");
  c.held = false; c.finish!(); k.held = false; k.finish!();
  const file = join(h.stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "conflict" && e.concurrent));
  const concurrent = readEvents(file).filter((e) => e.type === "conflict" && e.concurrent);
  expect(concurrent).toHaveLength(1);
  expect(concurrent[0]).toMatchObject({ paths: ["shared.txt"], turns: expect.arrayContaining([expect.stringContaining("kimi#"), expect.stringContaining("codex#")]) });
  await until(() => k.got.flat().some((e) => e.body.includes("Concurrent edit:")) && c.got.flat().some((e) => e.body.includes("Concurrent edit:")));
  expect(summarize(readEvents(file)).conflicts).toBe(1);
});

test("#91 sequential overwrite of an in_review task is still a conflict", async () => {
  const h = await hub(undefined, true); const k = await attach(h.daemon, "kimi"); const c = await attach(h.daemon, "codex");
  await h.op("hub_task_propose", { title: "first", class: "implement", owner: "kimi" });
  await h.op("hub_task_propose", { title: "second", class: "implement", owner: "codex" });
  await until(() => k.state === "idle" && c.state === "idle" && k.calls > 0 && c.calls > 0);
  await h.op("hub_task_accept", { id: 1 }); await h.op("hub_task_accept", { id: 2 });
  k.work = () => writeFileSync(join(h.cwd, "shared.txt"), "kimi");
  await h.console_.request({ t: "send", to: ["kimi"], body: "first edit" });
  await until(() => k.state === "idle");
  expect((await h.op("task_assign", { id: 1, peer: "codex", role: "reviewer" })).ok).toBe(true);
  await h.op("hub_task_done", { id: 1, summary: "ready for review" });
  await until(() => c.state === "idle" && !h.daemon.bus.queued("codex"));
  c.work = () => writeFileSync(join(h.cwd, "shared.txt"), "codex");
  await h.console_.request({ t: "send", to: ["codex"], body: "overwrite" });
  const file = join(h.stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "conflict"));
  expect(readEvents(file).find((e) => e.type === "conflict")).toMatchObject({ peer: "codex", other: 1, owner: "kimi", concurrent: false, paths: ["shared.txt"] });
}, 20_000); // #661: the budget clock is held, so a slow git only makes this longer, never wrong; the limit is the gate's 20 s per-test ceiling (docs/agent-notes/tests.md), stated instead of the 5 s default


test("#91 self-claims after both turns start still associate concurrent edits with their tasks", async () => {
  const h = await hub(undefined, true); const k = await attach(h.daemon, "kimi"); const c = await attach(h.daemon, "codex");
  k.held = true; c.held = true;
  await h.console_.request({ t: "send", to: ["kimi"], body: "claim your own work" });
  await h.console_.request({ t: "send", to: ["codex"], body: "claim your own work too" });
  await until(() => k.state === "busy" && c.state === "busy");
  for (const peer of ["kimi", "codex"]) {
    const tools = await ControlClient.connect(h.stateDir, { role: "tools", peer });
    const result = await tools.request({ t: "task", op: "hub_task_propose", args: { title: `${peer} self-claimed work`, class: "implement", owner: peer, refs: { paths: ["shared.txt"] } } });
    expect(result.text).toContain("in_progress"); tools.close();
  }
  writeFileSync(join(h.cwd, "shared.txt"), "kimi then codex");
  // #634: this tests association, not the cumulative snapshot budget. Both turns stay open over the edit, but each end
  // capture gets its own I/O turn: two captures in one synchronous burst share the 250 ms budget and, on a slow
  // runner, can correctly record unknown evidence (the #617 cause).
  c.held = false; c.finish!(); await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve))); k.held = false; k.finish!();
  const file = join(h.stateDir, "events.jsonl");
  await until(() => readEvents(file).some((e) => e.type === "conflict" && e.concurrent));
  expect(readEvents(file).filter((e) => e.type === "conflict" && e.concurrent)).toHaveLength(1);
  await until(() => k.got.flat().some((e) => e.body.includes("Concurrent edit:")) && c.got.flat().some((e) => e.body.includes("Concurrent edit:")));
});

test("#100 live Claude acceptance survives a newer reply; explicit settlement is generation-bound", async () => {
  const h = await hub();
  const claude = await ControlClient.connect(h.stateDir, { role: "peer", peer: "claude" });
  clean.push(() => claude.close());
  const deliveries: any[] = [];
  claude.onPush = m => { if (m.t === "deliver") deliveries.push(m); };
  await h.op("hub_task_propose", { title: "handle workflow", class: "implement", owner: "claude" });
  await until(() => deliveries.length === 1);
  const task = deliveries[0];
  const receipt = (d: any) => claude.request({ t: "delivery_receipt", deliveryId: d.deliveryId, generation: d.generation, state: "accepted" });
  expect((await receipt(task)).ok).toBe(true);
  await h.console_.request({ t: "send", to: ["claude"], body: "direct followup" });
  await until(() => deliveries.length === 2);
  const chat = deliveries[1]; expect((await receipt(chat)).ok).toBe(true);
  expect((await claude.request({ t: "send", body: "[FYI] handled followup", reply_to: chat.envs.at(-1).id })).ok).toBe(true);
  await claude.request({ t: "task", op: "hub_task_accept", args: { id: 1 } });
  expect((await claude.request({ t: "task", op: "hub_task_done", args: { id: 1, summary: "workflow handled" } })).ok).toBe(true);
  expect(h.daemon.bus.queueShow(task.deliveryId)?.state).toBe("accepted");
  expect(h.daemon.bus.queueShow(chat.deliveryId)?.state).toBe("completed");
  expect(h.daemon.bus.queueSummary("claude").heldBy).toBeUndefined();
  expect(h.daemon.bus.queueSummary("claude").liveAccepted).toContain(task.deliveryId);
  const complete = (id: string, generation: string) => claude.request({ t: "delivery_complete", deliveryId: id, generation });
  expect((await complete(task.deliveryId, "stale-generation")).ok).toBe(false);
  expect((await complete("unrelated-id", task.generation)).ok).toBe(false);
  const wrong = await ControlClient.connect(h.stateDir, { role: "peer", peer: "claude-other" });
  clean.push(() => wrong.close());
  expect((await wrong.request({ t: "delivery_complete", deliveryId: task.deliveryId, generation: task.generation })).ok).toBe(false);
  expect((await complete(task.deliveryId, task.generation)).ok).toBe(true);
  expect((await complete(task.deliveryId, task.generation)).ok).toBe(true); // idempotent same-generation retry
  expect(h.daemon.bus.queueShow(task.deliveryId)?.state).toBe("completed");
  const count = deliveries.length;
  await h.console_.request({ t: "send", to: ["claude"], body: "[IMPORTANT] later request" });
  await until(() => deliveries.length > count);
});

test("#100 disconnected accepted notifications retain an actionable recovery hold", async () => {
  const h = await hub();
  const first = await ControlClient.connect(h.stateDir, { role: "peer", peer: "claude" });
  let delivery: any;
  first.onPush = m => { if (m.t === "deliver") delivery = m; };
  await h.console_.request({ t: "send", to: ["claude"], body: "possibly applied work" });
  await until(() => !!delivery);
  await first.request({ t: "delivery_receipt", deliveryId: delivery.deliveryId, generation: delivery.generation, state: "accepted" });
  first.close(); await until(() => h.daemon.bus.queueSummary("claude").needsReview === 1);
  const second = await ControlClient.connect(h.stateDir, { role: "peer", peer: "claude" }); clean.push(() => second.close());
  expect((await second.request({ t: "delivery_complete", deliveryId: delivery.deliveryId, generation: delivery.generation })).ok).toBe(false);
  await h.console_.request({ t: "send", to: ["claude"], body: "[IMPORTANT] do not replay uncertain work" });
  expect(h.daemon.bus.queueSummary("claude").heldBy).toBe(delivery.deliveryId);
  expect(h.daemon.bus.queueShow(delivery.deliveryId)?.state).toBe("needs_review");
  const status = await h.console_.request({ t: "status" });
  expect(status.status.peers.claude.holdNote).toContain("ahub queue resolve");
});

test("#102 control config meters a local peer across turns without resetting its shared run", async () => {
  const previous = process.env.OMNIROUTE_API_KEY; process.env.OMNIROUTE_API_KEY = "fixture-key";
  clean.push(() => { if (previous === undefined) delete process.env.OMNIROUTE_API_KEY; else process.env.OMNIROUTE_API_KEY = previous; });
  const model = startFakeModelServer({ key: "fixture-key" }); clean.push(model.stop);
  const h = await hub(model.url);
  const configured = await h.console_.request({ t: "execution_budget", op: "configure", config: { id: "repeat", kind: "run", peers: ["local"], limits: { model_calls: 1 } } });
  expect(configured.ok).toBe(true);
  expect((await h.console_.request({ t: "start", peer: "local", args: { model: "m" } })).ok).toBe(true);
  await h.console_.request({ t: "send", to: ["local"], body: "first actual call" });
  await until(() => model.requests.length === 1 && h.daemon.bus.stateOf("local") === "idle");
  await h.console_.request({ t: "send", to: ["local"], body: "second turn exhausted" });
  await until(() => h.daemon.bus.queueSummary("local").needsReview === 1);
  expect(model.requests).toHaveLength(1);
  const status = await h.console_.request({ t: "execution_budget", op: "status", id: "repeat" });
  expect(status.budgets.used.model_calls).toBe(1);
  expect((await h.console_.request({ t: "execution_budget", op: "configure", config: { id: "native", kind: "run", peers: ["codex"], limits: { tool_calls: 1 } } })).ok).toBe(false);
});

test("#297 a saved escalation whose assignment publish fails is noticed as unconfirmed, never as a failed escalation", async () => {
  const h = await hub();
  const p = await attach(h.daemon, "local"); p.mode = "failed_safe";
  await attach(h.daemon, "kimi");
  // The escalation's assignment envelope (to kimi) throws after the board write, as with a latched journal error.
  const publish = h.daemon.bus.publish.bind(h.daemon.bus);
  h.daemon.bus.publish = (env) => { if (env.kind === "task" && env.refs?.task === "1" && env.to?.includes("kimi")) throw new Error("delivery journal unavailable"); return publish(env); };
  try {
    await h.op("hub_task_propose", { title: "give up", class: "implement", owner: "local" });
    await until(() => h.notices.some((n) => n.includes("task #1 give up") && n.includes("delivery is not confirmed") && n.includes("ahub task assign 1 kimi")), 8000);
    // A control round trip proves every microtask of the failed escalation settled; only then the absence of a
    // contradicting line is an assertion, not a race.
    expect(JSON.parse((await h.op("task_show", { id: 1 })).text).owner).toBe("kimi");
  } finally {
    h.daemon.bus.publish = publish;
  }
  expect(h.notices.filter((n) => n.includes("delivery is not confirmed"))).toHaveLength(1);
  expect(h.notices.some((n) => n.includes("could not be escalated"))).toBe(false);
});
