import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { newEnvelope } from "../src/hub/envelope.ts";
import { channelPush } from "../src/hub/mcp-channel-push.ts";
import { mcpEndpointRig } from "./helpers/mcp-endpoint-rig.ts";

// #1780 T2b (AC2): a delivery for a channel-mode endpoint session is written to that session's connection only, receipted accepted, and what cannot be written is kept for the peer across a reconnect.
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(20); return condition(); };

const { boot: bootRig, open } = mcpEndpointRig(cleanup);
const boot = (evidence: "development-channel-launch" | "unknown") => bootRig({ evidence });
const channelHello = (token: string, over: Record<string, unknown> = {}) => ({ v: 1, mode: "channel", peer: "claude", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token, ...over });

test("a push addressed to the channel session is written to its connection and to no other, and its receipt is accepted", async () => {
  const { bus, token, path } = await boot("development-channel-launch");
  const claude = await open(path, channelHello(token));
  const other = await open(path, { v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token });
  const init = (await claude.call(1, "initialize", { protocolVersion: "2025-06-18" })).result;
  expect(init.capabilities.experimental).toEqual({ "claude/channel": {} });
  await other.call(1, "initialize", { protocolVersion: "2025-06-18" });
  const env = newEnvelope("user", "hello channel", { to: ["claude"] });
  bus.publish(env);
  expect(await until(() => claude.notifications().length === 1)).toBe(true);
  expect(claude.notifications()[0].params).toEqual(channelPush([env as never], claude.notifications()[0].params.meta.delivery_id, claude.notifications()[0].params.meta.delivery_generation));
  expect(claude.notifications()[0].params.content).toBe("hello channel");
  await sleep(200);
  expect(other.notifications()).toEqual([]);
  expect(await until(() => bus.queued("claude") === 0)).toBe(true);
}, 40_000);

test("with the session disconnected a delivery waits at the hub and reaches the session that reconnects", async () => {
  const { bus, token, path } = await boot("development-channel-launch");
  const first = await open(path, channelHello(token));
  await first.call(1, "initialize", { protocolVersion: "2025-06-18" });
  first.socket.destroy();
  await first.closed;
  expect(await until(() => bus.stateOf("claude") === "offline")).toBe(true);
  bus.publish(newEnvelope("user", "while away", { to: ["claude"] }));
  await sleep(100);
  const second = await open(path, channelHello(token));
  await second.call(1, "initialize", { protocolVersion: "2025-06-18" });
  expect(await until(() => second.notifications().length === 1)).toBe(true);
  expect(second.notifications()[0].params.content).toBe("while away");
  expect(first.notifications()).toEqual([]);
}, 40_000);

test("a session without channel evidence is pull-only: no notification, and its message waits for hub_inbox", async () => {
  const { bus, token, path } = await boot("unknown");
  const session = await open(path, channelHello(token));
  const init = (await session.call(1, "initialize", { protocolVersion: "2025-06-18" })).result;
  expect(init.capabilities.experimental).toBeUndefined();
  bus.publish(newEnvelope("user", "pull me", { to: ["claude"] }));
  await sleep(300);
  expect(session.notifications()).toEqual([]);
  const inbox = (await session.call(2, "tools/call", { name: "hub_inbox", arguments: {} })).result;
  expect(inbox.content[0].text).toContain("pull me");
}, 40_000);

import { serveMcpSession } from "../src/hub/mcp-endpoint-serve.ts";
test("receipts and the 200-entry buffer: written is accepted, an unwritable delivery is needs_review, an unwritable push without an id is buffered up to 200", async () => {
  const requests: any[] = [];
  const client = { features: ["session_identity"], standby: false, onPush: (_msg: any) => {}, onClose: () => {}, close() {}, request: async (msg: any) => { requests.push(msg); return { ok: true }; } };
  const buffer: string[] = [];
  let connected = true;
  const server = serveMcpSession({ client: client as never, channel: true, buffer, log: () => {}, mode: "channel", peer: "claude", permissionTool: false, deliveryOnly: false, sessionJoin: false, surface: () => ({}) as never, write: () => connected, close: () => {} });
  const env = (n: number) => newEnvelope("user", `m${n}`, { to: ["claude"] });
  client.onPush({ t: "deliver", envs: [env(1)], deliveryId: "d1", generation: "g1" });
  await sleep(20);
  expect(requests).toEqual([{ t: "delivery_receipt", deliveryId: "d1", generation: "g1", state: "accepted" }]);
  connected = false;
  client.onPush({ t: "deliver", envs: [env(2)], deliveryId: "d2", generation: "g1" });
  await sleep(20);
  expect(requests[1]).toMatchObject({ deliveryId: "d2", state: "needs_review" });
  for (let n = 0; n < 205; n++) client.onPush({ t: "deliver", envs: [env(n)] });
  await sleep(50);
  expect(buffer.length).toBe(200);
  expect(buffer[199]).toContain("m204");
  expect(buffer[0]).toContain("m5");
  server.close();
});

import { PushBuffers } from "../src/hub/mcp-endpoint-serve.ts";
test("a session-join never shares the peer's failed-push buffer, so its hub_inbox cannot drain it", () => {
  const buffers = new PushBuffers();
  const real = buffers.forSession("claude", false);
  real.push("[agent-hub message from \"user\"] kept for the peer's own session");
  expect(buffers.forSession("claude", false)).toBe(real);
  const joined = buffers.forSession("claude", true);
  expect(joined).toEqual([]);
  expect(joined).not.toBe(real);
  expect(buffers.forSession("claude", true)).not.toBe(joined);
  expect(real.length).toBe(1);
});
