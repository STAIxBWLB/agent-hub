import { realPath } from "../src/hub/project.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { ControlClient, DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { ACCEPTED_SETTLE_TIMEOUT_REASON } from "../src/hub/delivery-journal.ts";
import { hubToolCall, text, type McpToolCallState } from "../src/hub/mcp-tool-call.ts";
import { untilExpectTries200Sleep5P1 as until } from "./helpers/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });


test("#1172 the daemon expires accepted channel deliveries once and sends an ids-only status to the conductor", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-channel-settlement-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const settleMs = 1000;
  let now = Date.now();
  const config = {
    ...DEFAULT_CONFIG,
    roles: { ...DEFAULT_CONFIG.roles, codex: ["conductor"] },
    bus: { ...DEFAULT_CONFIG.bus, accepted_settle_ms: settleMs },
    batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false },
  };
  const daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config, configWatch: false, agentDrift: false, invocationSweepMs: 10, acceptedSettlementNow: () => now });
  cleanup.push(() => daemon.stop());
  const peer = await ControlClient.connect(dir, { role: "peer", peer: "claude", channel: true });
  cleanup.push(() => peer.close());
  const person = await ControlClient.connect(dir, { role: "console", projectRoot: dir });
  cleanup.push(() => person.close());
  const instanceId = (await person.request({ t: "status" })).status.instanceId;
  const olderTarget = DAEMON_FEATURES.filter(feature => feature !== "accepted_delivery_settlement");
  expect((await person.request({ t: "recovery", op: "inspect", expectedInstanceId: instanceId, targetFeatures: olderTarget })).ok).toBe(true);
  const pushes: { deliveryId: string; generation: string }[] = [];
  peer.onPush = message => { if (message.t === "deliver") pushes.push(message); };
  await until(() => daemon.bus.peers.get("claude")?.state === "idle");

  const sent = newEnvelope("user", "private-looking original body", { to: ["claude"], kind: "review", priority: "important" });
  daemon.bus.publish(sent);
  await until(() => pushes.length === 1);
  const push = pushes[0]!;
  expect((await peer.request({ t: "delivery_receipt", deliveryId: push.deliveryId, generation: push.generation, state: "accepted" })).ok).toBe(true);
  expect(daemon.bus.queueShow(push.deliveryId)?.state).toBe("accepted");
  const activeInbox = await peer.request({ t: "inbox" });
  expect(activeInbox.ok).toBe(true);
  expect(activeInbox.held).toMatchObject({ count: 1, rows: [{ id: push.deliveryId, revision: daemon.bus.queueShow(push.deliveryId)?.revision, state: "accepted" }] });
  daemon.bus.pause("claude");
  const pausedInbox = await peer.request({ t: "inbox" });
  expect(pausedInbox.ok).toBe(false);
  expect(pausedInbox.error).toBe("paused");
  expect(pausedInbox.held).toMatchObject({ count: 1, rows: [{ id: push.deliveryId, state: "accepted" }] });
  daemon.bus.resume("claude");

  const acceptedAt = daemon.bus.queueShow(push.deliveryId)!.updatedAt;
  now = acceptedAt + settleMs;
  await until(() => daemon.bus.queueShow(push.deliveryId)?.state === "needs_review");
  expect(daemon.bus.queueShow(push.deliveryId)?.reason).toBe(ACCEPTED_SETTLE_TIMEOUT_REASON);
  const incompatible = await person.request({ t: "recovery", op: "inspect", expectedInstanceId: instanceId, targetFeatures: olderTarget });
  expect(incompatible).toMatchObject({ ok: false });
  expect(incompatible.error).toContain("accepted_delivery_settlement");

  const timeoutRows = () => daemon.bus.queueList("codex", true).filter(row => row.originals.some(env => env.refs?.supervisionKey?.startsWith("accepted-timeout:")));
  await until(() => timeoutRows().length === 1);
  const notice = timeoutRows()[0]!.originals[0]!;
  expect(notice).toMatchObject({ from: "hub", kind: "status", priority: "status" });
  expect(notice.body).toContain(push.deliveryId);
  expect(notice.body).toContain("claude");
  expect(notice.body).toContain(`ahub queue show ${push.deliveryId}`);
  expect(notice.body).not.toContain("private-looking original body");

  await Bun.sleep(30);
  expect(timeoutRows()).toHaveLength(1);
  const conductorNotices = daemon.bus.queueList("codex", true).filter(row => row.originals.some(env => typeof env.refs?.supervisionKey === "string" && env.refs.supervisionKey.includes(":hold:")));
  expect(conductorNotices).toEqual([]); // no second generic needs_review notice
});

test("#1172 conductor.feed=off suppresses accepted-timeout conductor notices", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-channel-settlement-off-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const settleMs = 1000;
  let now = Date.now();
  const config = {
    ...DEFAULT_CONFIG,
    roles: { ...DEFAULT_CONFIG.roles, codex: ["conductor"] },
    conductor: { ...DEFAULT_CONFIG.conductor, feed: "off" as const },
    bus: { ...DEFAULT_CONFIG.bus, accepted_settle_ms: settleMs },
    batch_ms: 0,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false },
  };
  const daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config, configWatch: false, agentDrift: false, invocationSweepMs: 10, acceptedSettlementNow: () => now });
  cleanup.push(() => daemon.stop());
  const peer = await ControlClient.connect(dir, { role: "peer", peer: "claude", channel: true });
  cleanup.push(() => peer.close());
  const pushes: { deliveryId: string; generation: string }[] = [];
  peer.onPush = message => { if (message.t === "deliver") pushes.push(message); };
  await until(() => daemon.bus.peers.get("claude")?.state === "idle");

  daemon.bus.publish(newEnvelope("user", "task body", { to: ["claude"], kind: "task" }));
  await until(() => pushes.length === 1);
  const push = pushes[0]!;
  expect((await peer.request({ t: "delivery_receipt", deliveryId: push.deliveryId, generation: push.generation, state: "accepted" })).ok).toBe(true);
  now = daemon.bus.queueShow(push.deliveryId)!.updatedAt + settleMs;
  await until(() => daemon.bus.queueShow(push.deliveryId)?.state === "needs_review");
  expect(daemon.bus.queueList("codex", true).some(row => row.originals.some(env => env.refs?.supervisionKey?.startsWith("accepted-timeout:")))).toBe(false);
});

for (const kind of ["review", "invocation"] as const) test(`#2201 late channel completion guides an ordinary recipient without replay (${kind})`, async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-channel-late-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const config = {
    ...DEFAULT_CONFIG, batch_ms: 0,
    roles: { ...DEFAULT_CONFIG.roles, codex: ["conductor"], claude: ["implementer"] },
    bus: { ...DEFAULT_CONFIG.bus, accepted_settle_ms: 1000 },
    memory: { ...DEFAULT_CONFIG.memory, enabled: false },
    inference: { ...DEFAULT_CONFIG.inference, enabled: false },
  };
  const daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config, configWatch: false, agentDrift: false, invocationSweepMs: 10, acceptedSettlementNow: () => now });
  cleanup.push(() => daemon.stop());
  const peer = await ControlClient.connect(dir, { role: "peer", peer: "claude", channel: true });
  cleanup.push(() => peer.close());
  const session: McpToolCallState = {
    hub: peer, peerId: "claude", channel: true, own: true, toolsMode: false, deliveryOnly: false, unidentified: false,
    detached: undefined, offline: () => "offline", offlineToolResult: () => text("offline"), permissionTool: false,
    sessionJoin: false, sessionSupported: () => true, invalidPermissionAttempts: 0, inbox: [], pendingQueued: undefined,
    HELD: "held", NO_PROJECT: "no project", NO_SESSION_SUPPORT: "unsupported", UNIDENTIFIED: "unidentified",
  };
  const pushes: { deliveryId: string; generation: string }[] = [];
  peer.onPush = message => { if (message.t === "deliver") pushes.push(message); };
  const { bus } = daemon;
  await until(() => bus.stateOf("claude") === "idle");
  bus.publish(newEnvelope("hub", "held body canary", { to: ["claude"], kind, priority: "important" }));
  await until(() => pushes.length === 1);
  const { deliveryId, generation } = pushes[0]!;
  expect((await peer.request({ t: "delivery_receipt", deliveryId, generation, state: "accepted" })).ok).toBe(true);
  now = bus.queueShow(deliveryId)!.updatedAt + config.bus.accepted_settle_ms;
  await until(() => bus.queueShow(deliveryId)?.state === "needs_review");
  const held = bus.queueShow(deliveryId)!;
  expect(held.reason).toBe(ACCEPTED_SETTLE_TIMEOUT_REASON);
  expect(await peer.request({ t: "queue", op: "show", id: deliveryId })).toMatchObject({ ok: false, authorityRefused: true });
  expect(await peer.request({ t: "delivery_complete", deliveryId, generation: "stale" }))
    .toMatchObject({ ok: false, error: "delivery does not belong to this connection generation" });
  const done = async () => (await hubToolCall(session, { params: { name: "hub_delivery_done",
    arguments: { delivery_id: deliveryId, delivery_generation: generation } } })).content[0]!.text;
  const guidance = await done();
  expect(guidance).toStartWith("not completed:");
  expect(bus.queueShow(deliveryId)).toEqual(held);

  const later = newEnvelope("user", "later work", { to: ["claude"] });
  bus.publish(later);
  bus.pause("claude");
  expect(bus.isPaused("claude")).toBe(true);
  expect(await peer.request({ t: "inbox" })).toMatchObject({ ok: false, waiting: 1 });
  bus.resume("claude");
  bus.setRecoveryHold(true);
  expect((await peer.request({ t: "inbox" })).ok).toBe(false);
  bus.setRecoveryHold(false);
  const read = await peer.request({ t: "inbox" });
  expect(read).toMatchObject({ ok: true, held: { count: 1, rows: [{ id: deliveryId, revision: held.revision, state: "needs_review" }] } });
  expect(read.envs.map((env: { id: string }) => env.id)).toEqual([later.id]);
  expect(await peer.request({ t: "inbox" })).toMatchObject({ ok: true, envs: [] });
  expect(bus.queueShow(deliveryId)).toEqual(held);
  expect(pushes).toHaveLength(1);

  const disposition = await peer.request({ t: "task", op: "hub_delivery_resolve", args: {
    delivery_id: deliveryId, revision: read.held.rows[0].revision, action: "discard", reason: "checked earlier effects",
  } });
  if (kind === "invocation") {
    expect(disposition.ok).toBe(false);
    expect(disposition.error).toContain("only the person");
    expect(bus.queueShow(deliveryId)).toEqual(held);
  } else {
    expect(disposition.ok).toBe(true);
    const settled = bus.queueShow(deliveryId)!;
    expect(settled.state).toBe("discarded");
    expect(await done()).toBe(guidance);
    expect(bus.queueShow(deliveryId)).toEqual(settled);
  }
  for (const part of ["hub_inbox", "already settled", "effects", "hub_delivery_resolve", "revision", "reason", "person", "conductor"]) {
    expect(guidance).toContain(part);
  }
  expect(guidance).not.toContain("ahub queue show");
  expect(guidance).not.toContain("held body canary");
});
