import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { syntheticClaudeParentEvidenceSetup } from "./fakes/claude-channel-parent.ts";
import { untilExpectTriesParam400Sleep10P1 as until } from "./helpers/until.ts";

const config = { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } };
const text = (result: unknown) => ((result as { content: { text?: string }[] }).content ?? []).map(block => block.text ?? "").join("\n");

async function channelSession(dir: string) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AGENTHUB_") && k !== "CLAUDECODE" && k !== "CLAUDE_CODE_SESSION_ID") env[k] = v;
  Object.assign(env, { HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "memory-home"), CLAUDE_CONFIG_DIR: join(dir, "claude-home"),
    AGENTHUB_STATE_DIR: dir, AGENTHUB_PROJECT_DIR: dir, AGENTHUB_PEER_ID: "claude", AGENTHUB_CHANNEL: "1" });
  const client = new Client({ name: "fixture-claude", version: "1" });
  const entry = join(import.meta.dir, "../src/adapters/claude-channel.ts"), wrapper = join(dir, "claude-channel-fixture.ts");
  writeFileSync(wrapper, `${syntheticClaudeParentEvidenceSetup()} await import(${JSON.stringify(entry)});`);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [wrapper], env, cwd: dir, stderr: "ignore" }));
  return client;
}

test("a bridge tool call made while the hub is replaced waits for the new hub and runs there", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-channel-gap-")));
  let daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  const client = await channelSession(dir);
  try {
    await until(() => daemon.bus.peers.get("claude")?.state === "idle");
    await daemon.stop();
    const held = client.callTool({ name: "hub_task_list", arguments: {} });   // the link is closed: held, not failed at once
    await new Promise(resolve => setTimeout(resolve, 300));
    daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
    const result = text(await held);
    expect(result).not.toContain("being replaced");
    expect(result).not.toContain("hub is not running");
  } finally { await client.close(); await daemon.stop(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
