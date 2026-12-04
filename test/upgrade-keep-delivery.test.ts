import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { realPath } from "../src/hub/project.ts";
import { untilExpectTries200Sleep5P1 as until } from "./helpers/until.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

test("AC8 (#1807): a push queued while a kept Claude is detached is delivered once after it reattaches, with one receipt", async () => {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-keep-delivery-")));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } };
  const daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config, configWatch: false, agentDrift: false });
  cleanup.push(() => daemon.stop());
  const attach = async (pushes: { deliveryId: string; generation: string }[]) => {
    const client = await ControlClient.connect(dir, { role: "peer", peer: "claude", channel: true });
    cleanup.push(() => client.close());
    client.onPush = message => { if (message.t === "deliver") pushes.push(message); };
    await until(() => daemon.bus.peers.get("claude")?.state === "idle");
    return client;
  };
  const first: { deliveryId: string; generation: string }[] = [];
  const old = await attach(first);
  old.close();
  await until(() => daemon.bus.peers.get("claude")?.state !== "idle");
  const sent = newEnvelope("user", "queued during the gap", { to: ["claude"], kind: "review", priority: "important" });
  daemon.bus.publish(sent);
  expect(first).toHaveLength(0);
  const second: { deliveryId: string; generation: string }[] = [];
  const next = await attach(second);
  await until(() => second.length === 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(second).toHaveLength(1);
  const push = second[0]!;
  expect((await next.request({ t: "delivery_receipt", deliveryId: push.deliveryId, generation: push.generation, state: "accepted" })).ok).toBe(true);
  expect(daemon.bus.queueShow(push.deliveryId)?.state).toBe("accepted");
}, 30_000);
