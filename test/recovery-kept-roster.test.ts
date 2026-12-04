import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWsPeer } from "../src/adapters/channel-peer.ts";
import { ControlClient, DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { SESSION_CONTRACT } from "../src/version.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";

class RestartedPeer extends BasePeer {
  async start() { this.setState("busy"); }
  async stop() { this.setState("offline"); }
  async deliver() {}
}

async function exercise(action: (fixture: {
  request: (op: string, keptRoster?: unknown) => ReturnType<ControlClient["request"]>;
  kept: { peerId: string; sessionId: string; sessionContract: number };
  replace: () => Promise<void>;
  addRestartedPeer: () => Promise<void>;
}) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-kept-roster-")), stateDir = join(cwd, "state");
  const daemon = await startDaemon({
    cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false }, approvals: { ...DEFAULT_CONFIG.approvals, notify: false } },
  });
  const clients: ControlClient[] = [];
  try {
    const console = await ControlClient.connect(stateDir, { role: "console" });
    clients.push(console);
    const instance = (await console.request({ t: "status" })).status.instanceId;
    const attach = async (sessionId: string) => {
      const client = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", claudeSessionId: sessionId });
      clients.push(client);
      await until(() => {
        const peer = daemon.bus.peers.get("claude");
        return isWsPeer(peer) && peer.reportedClaudeSessionId === sessionId;
      });
      return client;
    };
    const sessionId = randomUUID(), claude = await attach(sessionId);
    const peer = daemon.bus.peers.get("claude");
    if (!isWsPeer(peer)) throw new Error("fixture Claude did not attach");
    peer.nativeStarted(sessionId);
    const request = (op: string, keptRoster?: unknown) => console.request({
      t: "recovery", op, operationId: "keep-test", expectedInstanceId: instance, targetFeatures: DAEMON_FEATURES,
      ...(keptRoster === undefined ? {} : { keptRoster, targetSessionContract: SESSION_CONTRACT }),
    });
    await action({
      request, kept: { peerId: "claude", sessionId, sessionContract: SESSION_CONTRACT.claude },
      replace: async () => {
        claude.close();
        await until(() => !peer.attached);
        await attach(randomUUID());
      },
      addRestartedPeer: async () => { const restarted = new RestartedPeer("local"); daemon.bus.add(restarted); await restarted.start(); },
    });
  } finally {
    for (const client of clients.reverse()) client.close();
    await daemon.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("a busy kept Claude does not block prepare or commit", () => exercise(async ({ request, kept }) => {
  expect(await request("prepare", [kept])).toMatchObject({ ok: true, recovery: { ready: true, blockers: [] } });
  expect(await request("commit")).toMatchObject({ ok: true, committed: true });
}));

test("a busy peer outside the kept roster remains a blocker and an empty roster waits for Claude", () => exercise(async ({ request, kept, addRestartedPeer }) => {
  await addRestartedPeer();
  expect(await request("prepare", [kept])).toMatchObject({ ok: true, recovery: { ready: false, blockedPeers: ["local"], blockers: ["local is busy"] } });
  expect(await request("commit")).toMatchObject({ ok: false });
  expect(await request("abort")).toMatchObject({ ok: true });
  expect(await request("prepare", [])).toMatchObject({ ok: true, recovery: { ready: false, blockedPeers: ["claude", "local"] } });
}));

test("prepare rejects wrong roster entries and commit rechecks the live Claude identity", () => exercise(async ({ request, kept, replace }) => {
  for (const wrong of [{ ...kept, peerId: "local" }, { ...kept, sessionId: randomUUID() }, { ...kept, sessionContract: SESSION_CONTRACT.claude + 1 }]) {
    const result = await request("prepare", [wrong]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(wrong.peerId);
  }
  expect(await request("prepare", [kept])).toMatchObject({ ok: true, recovery: { ready: true } });
  await replace();
  const changed = await request("commit");
  expect(changed).toMatchObject({ ok: false });
  expect(changed.error).toContain("claude");
  expect(changed.error).toContain("run ahub upgrade again");
}));
