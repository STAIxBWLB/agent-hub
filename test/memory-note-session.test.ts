import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSessionKey } from "@staix/agent-mem";
import { isWsPeer } from "../src/adapters/channel-peer.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";

test("hub_remember stores only the host-bound writer session key", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-note-session-")));
  const cwd = join(root, "project"), stateDir = join(root, "state"), memoryDir = join(root, "memory");
  const prior = { AMEM_HOME: process.env.AMEM_HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  const clients: ControlClient[] = [];
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    mkdirSync(cwd);
    process.env.AMEM_HOME = memoryDir;
    process.env.AGENTHUB_HOME = join(root, "hub");
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 0 } } });
    const peer = await ControlClient.connect(stateDir, { role: "peer", peer: "worker" });
    clients.push(peer);
    const person = await ControlClient.connect(stateDir, { role: "console" });
    clients.push(person);
    const owner = daemon.bus.peers.get("worker");
    if (!isWsPeer(owner)) throw new Error("fixture peer did not attach");
    const remember = async (client: ControlClient, text: string) => {
      const reply = await client.request({ t: "task", op: "hub_remember",
        args: { text, horizon: "short", session: "client-supplied-session" } });
      expect(reply.ok).toBe(true);
      expect(reply.text).toContain("saved to shared memory");
    };
    await remember(peer, "Fixture note before the host observes a session.");
    const session = "fixture-owner-session";
    owner.bindNativeSession(session);
    await remember(peer, "Fixture note from the current writer.");
    const legacy = await ControlClient.connect(stateDir, { role: "tools", peer: "worker" });
    clients.push(legacy);
    await remember(legacy, "Fixture note through an unbound tools connection.");
    await remember(person, "Fixture note from the console.");

    const dir = join(memoryDir, "local");
    const rows = readdirSync(dir).filter(name => name.endsWith(".jsonl")).flatMap(name =>
      readFileSync(join(dir, name), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    const notes = rows.filter(row => row.op === "note");
    expect(notes).toHaveLength(4);
    expect(notes.find(row => row.text === "Fixture note from the current writer.")).toMatchObject({
      peer: "worker", session: captureSessionKey(session),
    });
    expect(notes.filter(row => Object.hasOwn(row, "session"))).toHaveLength(1);
    expect(JSON.stringify(notes)).not.toContain(session);
    expect(JSON.stringify(notes)).not.toContain("client-supplied-session");
  } finally {
    for (const client of clients.reverse()) client.close();
    await daemon?.stop();
    for (const key of ["AMEM_HOME", "AGENTHUB_HOME"] as const) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
    rmSync(root, { recursive: true, force: true });
  }
});
