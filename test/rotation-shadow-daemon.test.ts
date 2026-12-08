import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpPeer } from "../src/adapters/acp.ts";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { DeliveryJournal } from "../src/hub/delivery-journal.ts";
import { USER, newEnvelope } from "../src/hub/envelope.ts";
import { untilExpectDeadlineTimeoutSleep10AsyncP1 as until } from "./helpers/until.ts";

const id = "shadow-rotation";
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

async function fixture(idle = false) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-shadow-rotation-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const daemon = await startDaemon({
    cwd: dir, stateDir: dir, projectId: id, instanceId: id, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: {
      ...DEFAULT_CONFIG,
      batch_ms: 0,
      peers: { kimi: { start_mode: "headless" } },
      kimi_cmd: ["bun", join(import.meta.dir, "fakes/acp-server.ts")],
      context: { gate: 0, stale_min: idle ? 0.015 : 1 },
      budget: { ...DEFAULT_CONFIG.budget, rotate: { mode: "shadow", at_tokens: 100_000, ...(idle ? { after_idle_min: 0.022 } : {}) } },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false },
      snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false },
    },
  });
  cleanup.push(daemon.stop);
  const control = await ControlClient.connect(dir, { role: "console" });
  cleanup.push(() => control.close());
  expect((await control.request({ t: "start", peer: "kimi" })).ok).toBe(true);
  const peer = daemon.bus.peers.get("kimi");
  if (!(peer instanceof AcpPeer)) throw new Error("expected a hub-owned ACP peer");

  const log = () => readFileSync(join(dir, "hub.log"), "utf8");
  const shadow = () => log().split("\n").filter(line => line.includes("rotation (shadow): kimi would rotate:"));
  const status = async () => (await control.request({ t: "status" })).status.peers.kimi;
  const openWork = async () => {
    expect((await control.request({ t: "task", op: "hub_task_propose", args: { title: "work to resume", owner: "kimi", class: "implement" } })).ok).toBe(true);
    await until(() => daemon.bus.stateOf("kimi") === "idle" && !daemon.bus.hasUnsettledDelivery("kimi"), "task assignment settled");
  };
  const reading = async (high: boolean, beforeReport?: () => void) => {
    const env = newEnvelope(USER, high ? "OCCUPANCY_HIGH: context sample" : "OCCUPANCY: context sample", { to: ["kimi"] });
    daemon.bus.publish(env);
    await until(() => daemon.bus.stateOf("kimi") === "idle" && !daemon.bus.hasUnsettledDelivery("kimi"), "sample turn settled");
    beforeReport?.();
    // The fake releases its trailing usage update before acknowledging this mode request.
    await peer.setPermissionMode("ask");
    expect((await status()).context.tokens).toBe(high ? 180_000 : 90_000);
  };
  return { dir, daemon, peer, log, shadow, status, openWork, reading };
}

test("#1972 shadow rotation observes context with context.gate off and re-arms below threshold", async () => {
  const f = await fixture();
  await f.openWork();
  const session = f.peer.nativeSession;
  await f.reading(true);
  expect(f.shadow()).toHaveLength(1);
  await f.reading(true);
  expect(f.shadow()).toHaveLength(1);
  await f.reading(false);
  await f.reading(true);
  expect(f.shadow()).toHaveLength(2);
  expect(f.peer.nativeSession).toBe(session);
  expect(readFileSync(join(f.dir, "events.jsonl"), "utf8")).not.toContain("Checkpoint request:");
});

test("#1972 shadow rotation waits for durably accepted delivery even when the live queue is empty", async () => {
  const f = await fixture();
  await f.openWork();
  const journal = new DeliveryJournal({ file: join(f.dir, "hub.db"), projectRoot: f.dir, projectId: id, instanceId: id });
  cleanup.push(() => journal.close());
  await f.reading(true, () => {
    const env = newEnvelope(USER, "awaiting explicit settlement", { to: ["kimi"] });
    journal.createDelivery({ id: "unsettled", peer: "kimi", state: "accepted", createdAt: env.ts, originals: [env], out: [env] });
    expect(f.daemon.bus.queued("kimi")).toBe(0);
    expect(f.daemon.bus.hasInFlight("kimi")).toBe(false);
  });
  expect(f.shadow()).toHaveLength(0);
  journal.completeDelivered("unsettled", "kimi", "adapter");
  await until(() => f.shadow().length === 1, "fresh retained sample reconsidered after settlement");
});

test("#1972 shadow rotation follows the shared checkpoint eligibility as the work state changes", async () => {
  const f = await fixture();
  await f.reading(true);
  expect(f.shadow()).toHaveLength(0);
  await f.openWork();
  await until(() => f.shadow().length === 1, "checkpoint eligibility restored with open work");
  await f.reading(false);

  const board = new Board(join(f.dir, "hub.db"));
  cleanup.push(() => board.close());
  const work = board.list().find(task => task.owner === "kimi");
  if (!work) throw new Error("expected open work owned by Kimi");
  board.update(work.id, "hub", "fixture PII signal", { signals: [...work.signals, "pii"] });
  await f.reading(true);
  expect(f.shadow()).toHaveLength(1);
  board.update(work.id, "hub", "fixture privacy cleared", { signals: work.signals });
  await until(() => f.shadow().length === 2, "checkpoint eligibility restored after PII clears");
  expect(readFileSync(join(f.dir, "events.jsonl"), "utf8")).not.toContain("Checkpoint request:");
});

test("#1972 a person-attached peer gets one notice at a crossing, even with a headless adapter", async () => {
  const f = await fixture();
  await f.openWork();
  // A proxy can appear on an adapter whose launch form still says headless.
  let readable = false;
  Object.defineProperty(f.peer, "frontendProxy", {
    get() { return readable ? { attached: true } : undefined; },
  });
  const notices = () => f.log().split("\n").filter(line => line.includes("rotation: kimi:"));
  await f.reading(true);
  expect(notices()).toHaveLength(1);
  readable = true;
  await f.reading(true);
  expect(notices()).toHaveLength(1);
  expect(f.shadow()).toHaveLength(0);
});


for (const scenario of ["above", "below", "activity"] as const) {
  test(`#1972 idle crossing with ${scenario} context evidence`, async () => {
    const f = await fixture(true);
    await f.openWork();
    await f.reading(scenario !== "below");
    const idleLogs = () => f.shadow().filter(line => line.includes("after_idle_min"));
    if (scenario === "activity") {
      await Bun.sleep(10);
      f.daemon.bus.publish(newEnvelope(USER, "another turn without an occupancy sample", { to: ["kimi"] }));
      await until(() => f.daemon.bus.stateOf("kimi") === "idle" && !f.daemon.bus.hasUnsettledDelivery("kimi"), "later turn settled");
    }
    if (scenario === "above") {
      await until(() => idleLogs().length === 1, "idle threshold after occupancy became stale");
      expect((await f.status()).context.freshness).toBe("stale");
    }
    await Bun.sleep(scenario === "above" ? 1100 : 2400);
    expect(idleLogs()).toHaveLength(scenario === "above" ? 1 : 0);
  });
}
