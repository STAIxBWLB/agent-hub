import { afterEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WsPeer } from "../src/adapters/channel-peer.ts";
import { claudeRelayParentEvidence } from "../src/adapters/claude-channel-evidence.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { realPath } from "../src/hub/project.ts";
import { mcpEndpointRig } from "./helpers/mcp-endpoint-rig.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const child = " 42 21\n";
const parent = " 21 1 /private/claude --dangerously-load-development-channels plugin:agent-hub@agent-hub --resume fixture-session\n";
const snapshot = " 42 21 relay\n" + parent;
const unknown = (cause: string) => ["Claude relay parent evidence unknown: " + cause];

function mockPs(rows: readonly (string | undefined)[]) {
  const calls: string[][] = [];
  const mock = spyOn(childProcess, "execFile").mockImplementation(((file: string, args: string[], _options: unknown, done: (error: null, stdout: string) => void) => {
    calls.push([file, ...args]);
    const row = rows[calls.length - 1];
    if (row !== undefined) done(null, row);
  }) as unknown as typeof childProcess.execFile);
  cleanup.push(() => mock.mockRestore());
  return calls;
}

function ps(pid: number) {
  const args = ["/bin/ps", "-ww", "-p", String(pid), "-o", "pid=", "-o", "ppid="];
  if (pid === 21) args.push("-o", "command=");
  return args;
}

for (const [scenario, rows, cause] of [
  ["stable parent", [child, parent, child], ""],
  ["reparented", [child, parent, "42 22\n"], "parent mismatch"],
  ["wrong relay", ["43 21\n"], "parent mismatch"],
  ["wrong parent", [child, parent.replace("21 1", "22 1")], "parent mismatch"],
  ["two rows", [child + parent, child + parent], "missing row"],
  ["oversized row", ["42 21".padEnd(8193), "42 21".padEnd(8193)], "missing row"],
] as const) {
  test("#2593 one PID per ps call, command only for the parent: " + scenario, async () => {
    const calls = mockPs(rows);
    const logs: string[] = [];
    const result = await claudeRelayParentEvidence(42, 21, undefined, line => logs.push(line));
    expect(result).toBe(cause ? "unknown" : "development-channel-launch");
    const pids = cause === "missing row" ? [42, 42] : [42, 21, 42].slice(0, rows.length);
    expect(calls).toEqual(pids.map(ps));
    expect(logs).toEqual(cause ? unknown(cause) : []);
  });
}

test("#2593 a hung parent read restarts the observation from the relay once", async () => {
  const calls = mockPs([child, undefined, child, parent, child]);
  const logs: string[] = [];
  expect(await claudeRelayParentEvidence(42, 21, undefined, line => logs.push(line))).toBe("development-channel-launch");
  expect(calls).toEqual([42, 21, 42, 21, 42].map(ps));
  expect(logs).toEqual([]);
});

test("#2593 invalid candidate PIDs never reach ps", async () => {
  const calls = mockPs([]);
  for (const [pid, ppid] of [[1, 21], [42, 0], [42, 42], [42.5, 21], [42, Infinity]] as const) {
    expect(await claudeRelayParentEvidence(pid, ppid)).toBe("unknown");
  }
  expect(calls).toEqual([]);
});

test("#2593 a 16 KiB relay argument cannot mask a parent mismatch", async () => {
  const script = `
    import { claudeRelayParentEvidence } from "./src/adapters/claude-channel-evidence.ts";
    await claudeRelayParentEvidence(process.pid, process.ppid + 1000, undefined, console.log);
  `;
  const relay = Bun.spawn([process.execPath, "-e", script, "x".repeat(16 * 1024)], {
    cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "inherit",
  });
  const output = await new Response(relay.stdout).text();
  expect(await relay.exited).toBe(0);
  expect(output.trim()).toBe("Claude relay parent evidence unknown: parent mismatch");
});

test("#2593 a timed out observation restarts once and a classified launch never retries", async () => {
  const logs: string[] = [];
  let calls = 0;
  expect(await claudeRelayParentEvidence(42, 21, async () => {
    if (++calls === 1) throw new DOMException("private", "TimeoutError");
    return snapshot;
  }, line => logs.push(line))).toBe("development-channel-launch");
  expect(calls).toBe(2);
  calls = 0;
  expect(await claudeRelayParentEvidence(42, 21, async () => {
    calls++;
    return snapshot.trimEnd() + " --print";
  }, line => logs.push(line))).toBe("launch-unverified");
  expect(calls).toBe(1);
  expect(logs).toEqual([]);
});

test("#2593 only the last cause class reaches the log", async () => {
  for (const [cause, error] of [
    ["timeout", new DOMException("/private/ps", "TimeoutError")],
    ["ps failure", new Error(snapshot)],
  ] as const) {
    const logs: string[] = [];
    let calls = 0;
    expect(await claudeRelayParentEvidence(42, 21, async () => { calls++; throw error; }, line => logs.push(line))).toBe("unknown");
    expect(calls).toBe(2);
    expect(logs).toEqual(unknown(cause));
  }
});

test("#2593 a delayed event loop cannot renew the budget or admit a late result", async () => {
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    for (const late of ["first failure", "last row"]) {
      const logs: string[] = [];
      let calls = 0;
      const result = await claudeRelayParentEvidence(42, 21, async () => {
        if (++calls === 1) {
          now += late === "first failure" ? 810 : 390;
          throw new Error("transient failure");
        }
        now += 420;
        return snapshot;
      }, line => logs.push(line));
      expect(result).toBe("unknown");
      expect(calls).toBe(late === "first failure" ? 1 : 2);
      expect(logs).toEqual(unknown("timeout"));
    }
  } finally { clock.mockRestore(); }
});

test("#2593 the daemon logs only the cause when the relay reports the wrong parent", async () => {
  const rig = mcpEndpointRig(cleanup);
  const f = await rig.boot();
  const session = await rig.open(f.path, { v: 1, mode: "channel", peer: "claude", pid: process.pid,
    ppid: process.ppid + 1, cwd: f.project, token: f.token });
  const init = await session.call(1, "initialize", { protocolVersion: "2025-06-18" });
  expect(init.result.instructions).toContain("pull-only");
  const lines = readFileSync(join(f.stateDir, "hub.log"), "utf8").split("\n").filter(line => line.includes("Claude relay parent evidence"));
  expect(lines.map(line => line.slice(line.indexOf(" ") + 1))).toEqual(unknown("parent mismatch"));
});

test("#2593 a hung parent reader leaves the bundled relay attached for inbox pulls", async () => {
  const root = realPath(mkdtempSync("/tmp/ah2593-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project"), stateDir = join(project, ".agenthub", "state"), home = join(root, "hub");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(project, ".agenthub", "config.json"), "{}");
  const logs: string[] = [];
  let reads = 0, elapsed = Infinity;
  const daemon = await startDaemon({ cwd: project, stateDir, projectId: "p1", controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    mcpHome: home, mcpServe: true, mcpChannelEvidence: async hello => {
      const start = performance.now();
      const result = await claudeRelayParentEvidence(hello.pid, hello.ppid, () => {
        reads++;
        return new Promise<string>(() => {});
      }, line => logs.push(line));
      elapsed = performance.now() - start;
      return result;
    },
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } } });
  cleanup.push(() => daemon.stop());
  const client = new Client({ name: "fixture", version: "1" });
  cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "../plugins/agent-hub/server.js")],
    cwd: project, stderr: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"),
      AGENTHUB_PROJECT_DIR: project, AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PEER_ID: "claude", AGENTHUB_CHANNEL: "1" } }));
  expect(reads).toBe(2);
  expect(elapsed).toBeLessThan(2_000);
  expect(logs).toEqual(["Claude relay parent evidence unknown: timeout"]);
  const peer = daemon.bus.peers.get("claude");
  if (!(peer instanceof WsPeer)) throw new Error("missing channel peer");
  expect(peer.claudeRelay).toBe(true);
  expect(peer.attachMode).toBe("tools-only");
  expect(peer.attachEvidence).toBe("unknown");
  const owner = peer.ownerAttachment;
  expect(owner).toBeDefined();
  daemon.bus.publish(newEnvelope("user", "fixture after timeout", { to: ["claude"] }));
  const reply = await client.callTool({ name: "hub_inbox", arguments: {} });
  expect(JSON.stringify(reply)).toContain("fixture after timeout");
  expect(peer.claudeRelay).toBe(true);
  expect(peer.ownerAttachment).toEqual(owner);
}, 15_000);
