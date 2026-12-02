import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { DEFAULT_ROLES } from "../src/hub/hub-tools.ts";
import { mcpServerOptions, mcpToolList, type McpSurface } from "../src/hub/mcp-bridge-core.ts";
import { projectProfile } from "../src/hub/profiles.ts";
import { catalogAssignments, loadRoleCatalog, selectedRoles } from "../src/hub/roles.ts";
import { realPath } from "../src/hub/project.ts";
import { syntheticClaudeParentEvidenceSetup } from "./fakes/claude-channel-parent.ts";

// #1780 T2a-1: the shared core's initialize options and tools/list equal what the bridge process answers, for each peer and mode. No daemon runs,
// so the bridge lists the tools it offers without lifecycle facts, which is what the core is given here too.
const modes: { name: string; env: Record<string, string>; channelEvidence: boolean; surface: Omit<McpSurface, "roles" | "sessionRoles" | "profile"> }[] = [
  { name: "claude channel", env: { AGENTHUB_CHANNEL: "1", AGENTHUB_PEER_ID: "claude" }, channelEvidence: true, surface: { peerId: "claude", toolsMode: false, channel: true, permissionTool: false, deliveryOnly: false } },
  { name: "claude pull-only", env: { AGENTHUB_PEER_ID: "claude" }, channelEvidence: false, surface: { peerId: "claude", toolsMode: false, channel: false, permissionTool: false, deliveryOnly: false } },
  { name: "claude channel, delivery-only", env: { AGENTHUB_CHANNEL: "1", AGENTHUB_PEER_ID: "claude", AGENTHUB_DELIVERY_ONLY: "true" }, channelEvidence: true, surface: { peerId: "claude", toolsMode: false, channel: true, permissionTool: false, deliveryOnly: true } },
  { name: "tools mode (kimi)", env: { AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "kimi" }, channelEvidence: false, surface: { peerId: "kimi", toolsMode: true, channel: false, permissionTool: false, deliveryOnly: false } },
  { name: "tools mode with the permission tool (codex)", env: { AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "codex", AGENTHUB_PERMISSION_TOOL: "1" }, channelEvidence: false, surface: { peerId: "codex", toolsMode: true, channel: false, permissionTool: true, deliveryOnly: false } },
  { name: "tools mode without an identity", env: { AGENTHUB_MODE: "tools" }, channelEvidence: false, surface: { peerId: "", toolsMode: true, channel: false, permissionTool: false, deliveryOnly: false } },
];

for (const mode of modes) {
  test(`the shared MCP core answers like the bridge: ${mode.name}`, async () => {
    const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-core-parity-")));
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AGENTHUB_") && k !== "CLAUDECODE" && k !== "CLAUDE_CODE_SESSION_ID") env[k] = v;
    Object.assign(env, { HOME: dir, AGENTHUB_HOME: join(dir, "hub-home"), AMEM_HOME: join(dir, "memory-home"), CLAUDE_CONFIG_DIR: join(dir, "claude-home"), AGENTHUB_STATE_DIR: dir, AGENTHUB_PROJECT_DIR: dir }, mode.env);
    const entry = join(import.meta.dir, "../src/adapters/claude-channel.ts"), wrapper = join(dir, "bridge-parity-fixture.ts");
    writeFileSync(wrapper, `${mode.channelEvidence ? syntheticClaudeParentEvidenceSetup() : ""} await import(${JSON.stringify(entry)});`);
    const client = new Client({ name: "fixture-core-parity", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [wrapper], env, cwd: dir, stderr: "ignore" }));
      const profile = projectProfile("dev");
      const roles = { ...DEFAULT_ROLES };
      const sessionRoles = mode.surface.toolsMode ? [] : selectedRoles(mode.surface.peerId, roles, catalogAssignments({ ...profile.catalog_roles }), loadRoleCatalog(dir));
      const surface: McpSurface = { ...mode.surface, roles, sessionRoles, profile };
      const options = JSON.parse(JSON.stringify(mcpServerOptions(surface)));
      expect(client.getInstructions()).toBe(options.instructions);
      expect(client.getServerCapabilities()).toEqual(options.capabilities);
      expect((await client.listTools()).tools).toEqual(JSON.parse(JSON.stringify(mcpToolList(surface, undefined))).tools);
    } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);
}
