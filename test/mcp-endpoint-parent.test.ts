import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { claudeRelayParentEvidence } from "../src/adapters/claude-channel-evidence.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { realPath } from "../src/hub/project.ts";

const launcher = "/usr/bin/claude --dangerously-load-development-channels plugin:agent-hub@agent-hub";

for (const scenario of ["proven", "wrong parent", "print launch", "process gone", "real non-Claude parent", "tools", "session join"] as const) {
  test(`#1780 T3 endpoint uses host launch evidence: ${scenario}`, async () => {
    const root = realPath(mkdtempSync("/tmp/ahp3-"));
    const cwd = join(root, "project"), stateDir = join(cwd, "state"), home = join(root, "hub");
    mkdirSync(stateDir, { recursive: true });
    const observations: number[][] = [];
    const read = async (pid: number, ppid: number) => {
      observations.push([pid, ppid]);
      if (scenario === "process gone") return undefined;
      const childParent = scenario === "wrong parent" ? ppid + 1 : ppid;
      const command = scenario === "print launch" ? launcher + " --print" : launcher;
      return ` ${pid} ${childParent} relay\n ${ppid} 1 ${command}\n`;
    };
    let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let socket: ReturnType<typeof createConnection> | undefined;
    try {
      daemon = await startDaemon({ cwd, stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0, mcpHome: home, mcpServe: true,
        ...(scenario === "real non-Claude parent" ? {} : { mcpChannelEvidence: hello => claudeRelayParentEvidence(hello.pid, hello.ppid, read) }),
        config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
          inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } } });
      const token = readFileSync(join(stateDir, "control-token"), "utf8").trim();
      socket = createConnection(join(home, "run", "p1", "mcp.sock"));
      const connection = socket;
      connection.setEncoding("utf8");
      let buffer = "";
      const waiters = new Map<number, (reply: any) => void>();
      connection.on("data", chunk => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const reply = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          waiters.get(reply.id)?.(reply);
        }
      });
      await new Promise<void>((resolve, reject) => { connection.once("connect", resolve); connection.once("error", reject); });
      const request = (id: number, method: string, params: object) => new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("endpoint reply timed out")), 3000);
        waiters.set(id, reply => { clearTimeout(timer); waiters.delete(id); resolve(reply); });
        connection.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
      const tools = scenario === "tools", joinSession = scenario === "session join";
      connection.write(JSON.stringify({ v: 1, mode: tools ? "tools" : "channel", peer: "claude", pid: process.pid,
        ppid: process.ppid, cwd, token, ...(joinSession ? { session: "fixture" } : {}) }) + "\n");
      const initialize = await request(1, "initialize", { protocolVersion: "2025-06-18" });
      expect(initialize.result.capabilities.experimental?.["claude/channel"] !== undefined).toBe(scenario === "proven");
      expect(observations).toEqual(tools || joinSession || scenario === "real non-Claude parent" ? [] : [[process.pid, process.ppid]]);
      if (!tools && !joinSession && scenario !== "proven") {
        expect(initialize.result.instructions).toContain("pull-only");
        daemon.bus.publish(newEnvelope("user", "pull-only fixture message", { to: ["claude"] }));
        const inbox = await request(2, "tools/call", { name: "hub_inbox", arguments: {} });
        expect(inbox.result.content[0].text).toContain("pull-only fixture message");
      }
    } finally {
      socket?.destroy();
      await daemon?.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
