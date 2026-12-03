import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { newEnvelope } from "../src/hub/envelope.ts";
import { mcpEndpointRig } from "./helpers/mcp-endpoint-rig.ts";

// #1780 T2 closer: the bridge's pending-count footer on tool results, and the tools/list_changed re-announcement after a reconnect of the same peer (#221, #493, #490).
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleep(20); return condition(); };

const { boot: bootRig, open } = mcpEndpointRig(cleanup);
const boot = (evidence: "development-channel-launch" | "unknown" = "unknown") => bootRig({ evidence });
const channelHello = (token: string, over: Record<string, unknown> = {}) => ({ v: 1, mode: "channel", peer: "claude", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token, ...over });


const toolsHello = (token: string, over: Record<string, unknown> = {}) => ({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid, cwd: "/work/project", token, ...over });

test("a tool result carries the bridge's footer for important work waiting at the hub", async () => {
  const { bus, token, path } = await boot("unknown");
  const session = await open(path, channelHello(token));
  await session.call(1, "initialize", { protocolVersion: "2025-06-18" });
  bus.publish(newEnvelope("user", "urgent", { to: ["claude"], priority: "important" }));
  expect(await until(() => bus.queued("claude") === 1)).toBe(true);
  const sent = (await session.call(2, "tools/call", { name: "hub_send", arguments: { text: "[FYI] note", to: ["codex"] } })).result;
  const text = sent.content.map((block: { text: string }) => block.text).join("\n");
  expect(text).toContain("1 queued hub message(s), 1 important hub message(s) waiting: call hub_inbox before starting long local work");
  // The inbox itself says how many remain unread once, and never repeats the count in a footer.
  const inbox = (await session.call(3, "tools/call", { name: "hub_inbox", arguments: {} })).result;
  expect(inbox.content[0].text).toContain("urgent");
}, 40_000);

test("a new session of the same peer is told to list tools again only when the list differs from what the host last listed", async () => {
  const { token, path } = await boot();
  const first = await open(path, toolsHello(token));
  await first.call(1, "tools/list");
  first.socket.destroy();
  await first.closed;
  const same = await open(path, toolsHello(token));
  await sleep(1800);
  expect(same.lines.filter(line => line.method === "notifications/tools/list_changed")).toEqual([]);
  same.socket.destroy();
  await same.closed;
  const changed = await open(path, toolsHello(token, { permissionTool: true }));
  expect(await until(() => changed.lines.some(line => line.method === "notifications/tools/list_changed"))).toBe(true);
  // A peer whose host never listed gets no notification.
  const stranger = await open(path, toolsHello(token, { peer: "claude" }));
  await sleep(1800);
  expect(stranger.lines).toEqual([]);
}, 60_000);
