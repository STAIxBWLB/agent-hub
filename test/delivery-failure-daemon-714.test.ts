import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";

class RefusingPeer extends BasePeer {
  handed?: string;
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(_envs: Envelope[], id?: string) {
    this.setState("busy"); this.handed = id;
    if (id) this.onDelivery?.({ id, state: "failed_safe", reason: "native error text is not a cause" });
  }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("real queue JSON and status expose fixed cause and unresolved count, then discard clears count without leaking a private body (#1178)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-failure-daemon-")), stateDir = join(root, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, snapshots: { enabled: false } }));
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
  const peer = new RefusingPeer("codex");
  try {
    await peer.start(); daemon.bus.add(peer);
    const canary = "PRIVATE_BODY_CANARY_714";
    daemon.bus.publish(newEnvelope("user", canary, { private: true, to: [peer.id] }));
    await until(() => !!peer.handed && daemon.bus.queueShow(peer.handed)?.state === "failed");
    const list = await person.request({ t: "queue", op: "list" });
    expect(list.deliveries.find((row: { id: string }) => row.id === peer.handed).failureCause).toBe("adapter refused");
    const show = await person.request({ t: "queue", op: "show", id: peer.handed });
    expect(show.delivery.failureCause).toBe("adapter refused");
    expect(JSON.stringify(show)).not.toContain(canary);
    const cliEnv: Record<string, string | undefined> = { ...process.env, HOME: join(root, "home"), AMEM_HOME: join(root, "amem"), AGENTHUB_HOME: join(root, "hub-home") };
    for (const marker of ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR", "AGENTHUB_UNATTENDED", "AGENTHUB_RECOVERY_OPERATION"]) delete cliEnv[marker];
    for (const args of [["queue", "list", "--json"], ["queue", "show", peer.handed!, "--json"]]) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: root, env: cliEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(stderr).not.toContain(canary);
      expect(code).toBe(0);
      const json = JSON.parse(stdout);
      const delivery = args[1] === "list" ? json.find((row: { id: string }) => row.id === peer.handed) : json;
      expect(delivery.failureCause).toBe("adapter refused");
      expect(stdout).not.toContain(canary);
    }
    const before = await person.request({ t: "status" });
    expect(before.status.deliveryFailures).toEqual({ codex: 1 });
    expect(JSON.stringify(before)).not.toContain(canary);
    const resolved = await person.request({ t: "queue", op: "resolve", id: peer.handed, revision: show.delivery.revision, action: "discard", reason: "person inspected" });
    expect(resolved.ok).toBe(true);
    expect((await person.request({ t: "status" })).status.deliveryFailures).toEqual({});
    const history = await person.request({ t: "queue", op: "show", id: peer.handed });
    expect(history.delivery.failureCause).toBe("adapter refused");
    expect(history.delivery.resolvedBy).toBe("discard");
  } finally { person.close(); await daemon.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("queue show prints the stored failure reason, as the public stub for a private delivery (#1795 AC2)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-failure-reason-")), stateDir = join(root, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, snapshots: { enabled: false } }));
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false } } });
  const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
  const peer = new RefusingPeer("codex");
  try {
    await peer.start(); daemon.bus.add(peer);
    daemon.bus.publish(newEnvelope("user", "public body", { to: [peer.id] }));
    await until(() => !!peer.handed && daemon.bus.queueShow(peer.handed)?.state === "failed");
    const shown = await person.request({ t: "queue", op: "show", id: peer.handed });
    expect(shown.delivery.reason).toBe("native error text is not a cause");
    const listed = await person.request({ t: "queue", op: "list" });
    expect(JSON.stringify(listed)).not.toContain("native error text");
    const first = peer.handed;
    const second = new RefusingPeer("kimi");
    await second.start(); daemon.bus.add(second);
    daemon.bus.publish(newEnvelope("user", "PRIVATE_REASON_CANARY", { private: true, to: [second.id] }));
    await until(() => !!second.handed && daemon.bus.queueShow(second.handed)?.state === "failed");
    const hidden = await person.request({ t: "queue", op: "show", id: second.handed });
    expect(hidden.delivery.reason).toBe("[private: inspect the associated task with ahub task show]");
    expect(JSON.stringify(hidden)).not.toContain("PRIVATE_REASON_CANARY");
    // The text view prints it too.
    const textEnv: Record<string, string | undefined> = { ...process.env, HOME: join(root, "home"), AGENTHUB_HOME: join(root, "hub-home"), AMEM_HOME: join(root, "amem") };
    for (const marker of ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_STATE_DIR", "AGENTHUB_PROJECT_DIR", "AGENTHUB_UNATTENDED"]) delete textEnv[marker];
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "queue", "show", first!], { cwd: root, env: textEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(stdout + stderr).toContain("native error text is not a cause");
  } finally { person.close(); await daemon.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("an owned channel notification refusal records push error without taking a cause from client text (#1178)", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-channel-cause-"));
  const daemon = await startDaemon({ cwd: root, stateDir: root, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    configWatch: false, agentDrift: false,
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
  let peer: ControlClient | undefined;
  try {
    peer = await ControlClient.connect(root, { role: "peer", peer: "claude", channel: true });
    const pushes: { deliveryId: string; generation: string }[] = [];
    peer.onPush = message => { if (message.t === "deliver") pushes.push(message); };
    await until(() => daemon.bus.peers.get("claude")?.state === "idle");
    daemon.bus.publish(newEnvelope("user", "channel body canary", { to: ["claude"], private: true }));
    await until(() => pushes.length === 1);
    const push = pushes[0]!;
    const result = await peer.request({ t: "delivery_receipt", deliveryId: push.deliveryId, generation: push.generation, state: "needs_review", reason: "untrusted reason canary", failureCause: "untrusted cause canary" });
    expect(result.ok).toBe(true);
    expect(daemon.bus.queueShow(push.deliveryId)).toMatchObject({ state: "needs_review", failureCause: "push error" });
    expect(daemon.bus.failedDeliveryCounts()).toEqual({});
  } finally { peer?.close(); await daemon.stop(); rmSync(root, { recursive: true, force: true }); }
});
