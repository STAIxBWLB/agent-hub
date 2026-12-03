import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hubToolCall, text, type McpToolCallState } from "../src/hub/mcp-tool-call.ts";
import { realPath } from "../src/hub/project.ts";
import { syntheticClaudeParentEvidenceSetup } from "./fakes/claude-channel-parent.ts";

// #1780 T2a-2b: the extracted tools/call translation answers like the bridge process, and sends the bridge's control requests.
const OFFLINE = "hub is not running for this project (start it with: ahub up).";
const UNIDENTIFIED = "agent-hub tools refused: this process was not started by the hub (no AGENTHUB_PEER_ID), so it has no peer identity. Start the agent with ahub jcode (or the hub's own start) to use hub tools.";

type Hub = NonNullable<McpToolCallState["hub"]>;
function stateOf(over: Partial<{ hub: Hub; detached: string; toolsMode: boolean; channel: boolean; permissionTool: boolean; peerId: string; unidentified: boolean; own: boolean; sessionJoin: boolean; sessionSupported: boolean }> = {}): McpToolCallState & { sent: Record<string, unknown>[] } {
  const detached = over.detached;
  const state: McpToolCallState & { sent: Record<string, unknown>[] } = {
    sent: [],
    get hub() { return over.hub; }, get detached() { return detached; },
    offline: () => detached ?? OFFLINE,
    offlineToolResult: (suffix = "") => text(`${detached ?? OFFLINE}${suffix}`),
    unidentified: over.unidentified ?? false, own: over.own ?? true, sessionJoin: over.sessionJoin ?? false, sessionSupported: () => over.sessionSupported ?? true,
    permissionTool: over.permissionTool ?? false, toolsMode: over.toolsMode ?? false, channel: over.channel ?? false, deliveryOnly: false, peerId: over.peerId ?? "claude",
    invalidPermissionAttempts: 0, inbox: [], pendingQueued: undefined,
    HELD: "held", NO_PROJECT: "no project", NO_SESSION_SUPPORT: "no session support", UNIDENTIFIED,
  };
  return state;
}
const fakeHub = (answers: (msg: Record<string, unknown>) => Record<string, unknown>, features: string[] = []): { hub: Hub; sent: Record<string, unknown>[] } => {
  const sent: Record<string, unknown>[] = [];
  const hub = { standby: false, features, request: async (msg: Record<string, unknown>) => { sent.push(msg); return answers(msg); } } as unknown as Hub;
  return { hub, sent };
};
const call = (state: McpToolCallState, name: string, args?: Record<string, unknown>) => hubToolCall(state, { params: { name, ...(args ? { arguments: args } : {}) } });

const modes: { name: string; env: Record<string, string>; channelEvidence: boolean; state: Parameters<typeof stateOf>[0] }[] = [
  { name: "claude channel", env: { AGENTHUB_CHANNEL: "1", AGENTHUB_PEER_ID: "claude" }, channelEvidence: true, state: { channel: true } },
  { name: "claude pull-only", env: { AGENTHUB_PEER_ID: "claude" }, channelEvidence: false, state: {} },
  { name: "tools mode (kimi)", env: { AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "kimi" }, channelEvidence: false, state: { toolsMode: true, peerId: "kimi" } },
  { name: "tools mode with the permission tool (codex)", env: { AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "codex", AGENTHUB_PERMISSION_TOOL: "1" }, channelEvidence: false, state: { toolsMode: true, permissionTool: true, peerId: "codex" } },
  { name: "tools mode without an identity", env: { AGENTHUB_MODE: "tools" }, channelEvidence: false, state: { toolsMode: true, peerId: "", unidentified: true } },
];
const calls: [string, Record<string, unknown> | undefined][] = [
  ["hub_send", { text: "hello" }], ["hub_inbox", undefined], ["hub_task_list", {}], ["hub_delivery_done", { delivery_id: "d", delivery_generation: "g" }],
  ["hub_permission_request", { tool_name: "Bash", input: { command: "ls" } }], ["hub_permission_request", { tool_name: 7 }], ["no_such_tool", undefined],
];
for (const mode of modes) {
  test(`the extracted tools/call answers like the bridge with no hub running: ${mode.name}`, async () => {
    const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-call-parity-")));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AGENTHUB_") && k !== "CLAUDECODE" && k !== "CLAUDE_CODE_SESSION_ID") env[k] = v;
    Object.assign(env, { HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "memory-home"), CLAUDE_CONFIG_DIR: join(dir, "claude-home"), AGENTHUB_STATE_DIR: dir, AGENTHUB_PROJECT_DIR: dir }, mode.env);
    const wrapper = join(dir, "bridge-call-fixture.ts");
    writeFileSync(wrapper, `${mode.channelEvidence ? syntheticClaudeParentEvidenceSetup() : ""} await import(${JSON.stringify(join(import.meta.dir, "../src/adapters/claude-channel.ts"))});`);
    const client = new Client({ name: "fixture-call-parity", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [wrapper], env, cwd: dir, stderr: "ignore" }));
      for (const [name, args] of calls) {
        const bridge = JSON.parse(JSON.stringify(await client.callTool({ name, ...(args ? { arguments: args } : {}) })));
        const extracted = JSON.parse(JSON.stringify(await call(stateOf(mode.state), name, args)));
        expect({ name, result: extracted }).toEqual({ name, result: bridge });
      }
    } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
}

test("hub_send sends the bridge's control request and words every outcome as the bridge does", async () => {
  const answers: Record<string, unknown>[] = [{ ok: true, targets: ["codex", "kimi"] }, { ok: true, recorded: true }, { ok: true, dropped: "hop", notice: "hop cap" }, { ok: false, error: "queue full" }, { ok: true, targets: [], notice: "n" }];
  const { hub, sent } = fakeHub(() => answers.shift()!);
  const state = stateOf({ hub });
  const args = { text: "hi", to: ["codex"], reply_to: "m1" };
  expect((await call(state, "hub_send", args)).content[0]!.text).toBe("sent to: codex, kimi");
  expect(sent[0]).toEqual({ t: "send", body: "hi", to: ["codex"], reply_to: "m1" });
  expect((await call(state, "hub_send", args)).content[0]!.text).toContain("recorded only ([FYI])");
  expect((await call(state, "hub_send", args)).content[0]!.text).toBe("hop cap");
  expect((await call(state, "hub_send", args)).content[0]!.text).toBe("not sent: queue full");
  expect((await call(state, "hub_send", args)).content[0]!.text).toBe("sent to: (no other peers attached); n");
});

test("a task tool sends {t:task, op, args} with request_id moved out, an unknown outcome is worded for the caller, and a missing feature is refused before any request", async () => {
  const { hub, sent } = fakeHub(msg => msg.op === "hub_review" ? { ok: false, outcome: "unknown" } : { ok: true, text: "listed" });
  const state = stateOf({ hub, toolsMode: true, peerId: "codex" });
  expect((await call(state, "hub_task_list", { state: "proposed" })).content[0]!.text).toBe("listed");
  expect(sent[0]).toEqual({ t: "task", op: "hub_task_list", args: { state: "proposed" } });
  const done = await call(state, "hub_review", { id: 1, request_id: "r1" });
  expect(done.content[0]!.text).toContain("Write outcome unknown");
  expect(sent[1]).toMatchObject({ t: "task", op: "hub_review", args: { id: 1 }, requestId: "r1" });
  const refused = await call(state, "hub_invoke", { peer: "x" });
  expect(refused).toMatchObject({ isError: true });
  expect((refused as { content: { text: string }[] }).content[0]!.text).toContain("does not support invocations");
  expect(sent.length).toBe(2);
});

test("hub_delivery_done completes a channel delivery and words a refusal; a standby session gets the held text first", async () => {
  const { hub, sent } = fakeHub(() => ({ ok: true }));
  const state = stateOf({ hub, channel: true });
  expect((await call(state, "hub_delivery_done", { delivery_id: "d1", delivery_generation: "g1" })).content[0]!.text).toBe("delivery completed");
  expect(sent[0]).toEqual({ t: "delivery_complete", deliveryId: "d1", generation: "g1" });
  const standby = stateOf({ hub: { standby: true, features: [], request: async () => ({}) } as unknown as Hub });
  expect((await call(standby, "hub_send", { text: "x" })).content[0]!.text).toBe("held");
});

test("the identity refusals come before any hub request", async () => {
  const { hub, sent } = fakeHub(() => ({ ok: true }));
  expect(await call(stateOf({ hub, unidentified: true, toolsMode: true, peerId: "" }), "hub_send", { text: "x" })).toMatchObject({ isError: true });
  expect(await call(stateOf({ hub, own: false }), "hub_send", { text: "x" })).toMatchObject({ isError: true });
  expect(await call(stateOf({ hub, sessionJoin: true, sessionSupported: false }), "hub_send", { text: "x" })).toMatchObject({ isError: true });
  expect(await call(stateOf({ hub, permissionTool: true, toolsMode: true }), "hub_roadmap_list", {})).toMatchObject({ isError: true });
  expect(sent).toEqual([]);
});
