import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { Board } from "../src/hub/board.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { WsPeer } from "../src/adapters/channel-peer.ts";
import { ClaudePrintPeer } from "../src/adapters/claude-print.ts";
import { untilThrowLoopSleepIntervalAsyncP1 as until } from "./helpers/until.ts";

async function rig(softLimit: number, run: (r: {
  daemon: Awaited<ReturnType<typeof startDaemon>>; person: ControlClient; board: Board; id: number; root: string;
  cut: () => Promise<any>;
}) => Promise<void>, declaredClaude = false) {
  const root = mkdtempSync(join(tmpdir(), "ahub-train-quota-")), stateDir = join(root, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined, board: Board | undefined;
  try {
    mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/sdlc.toml"), 'mode = "advise"\n');
    const lab = join(root, "claude-lab");
    if (declaredClaude) mkdirSync(lab);
    daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      releaseHostAdmission: async () => ({ admitted: true, current: () => true, close: async () => {} }),
      config: { ...DEFAULT_CONFIG, batch_ms: 0, budget: { ...DEFAULT_CONFIG.budget, kimi_tokens_5h: softLimit },
        ...(declaredClaude ? { accounts: { lab: { kind: "claude", home: lab } } } : {}),
        instances: { "claude-review": { kind: "claude", roles: ["reviewer"], start_mode: "headless", ...(declaredClaude ? { account: "lab" } : {}) },
          ...(declaredClaude ? { "claude-2": { kind: "claude" as const, roles: ["reviewer" as const] } } : {}) },
        roster: { claude: true, "claude-review": true, ...(declaredClaude ? { "claude-2": true } : {}), codex: true, kimi: true, qwen: true, jcode: true, pi: true, local: false },
        memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, snapshots: { enabled: false, keep: 1 },
        inference: { ...DEFAULT_CONFIG.inference, enabled: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
    person = await ControlClient.connect(stateDir, { role: "console" });
    board = new Board(join(stateDir, "hub.db"));
    const release = board.newRelease("quota", "Train", 1);
    board.updateRelease(release.id, { state: "active", train: { history: [] } }, 0);
    const task = board.propose("user", { title: "fix", class: "implement" });
    board.update(task.id, "user", "accepted", { state: "in_progress" }); board.update(task.id, "user", "approved", { state: "approved" });
    board.plan(task.id, "user", { release: release.id }, 0);
    await run({ daemon, person, board, id: release.id, root, cut: () => person!.request({ t: "task", op: "hub_release_cut", args: { id: release.id, revision: 1 } }) });
  } finally { board?.close(); person?.close(); await daemon?.stop(); rmSync(root, { recursive: true, force: true }); }
}

const idle = (id: string) => ({ id, state: "idle" as const, start: async () => {}, stop: async () => {}, deliver: async () => {} });

test("source-less builtins allow cut and recovery, real readers still need evidence, manual holds remain binding", async () => {
  await rig(0, async ({ daemon, person, board, id, cut }) => {
    for (const peer of ["kimi", "pi", "qwen", "jcode"]) daemon.bus.add(idle(peer));
    daemon.bus.add(idle("claude"));
    expect(await cut()).toMatchObject({ ok: false, error: expect.stringContaining("claude: quota window unknown") });
    daemon.bus.peers.delete("claude");
    expect(await person.request({ t: "pause", peer: "kimi" })).toMatchObject({ ok: true });
    const paused = await cut();
    expect(paused.error).toContain("ahub resume");
    expect(paused).toMatchObject({ ok: false, error: expect.stringContaining("manual pause") });
    expect(await person.request({ t: "resume", peer: "kimi" })).toMatchObject({ ok: true });
    expect(await cut()).toMatchObject({ ok: true });
    expect(board.release(id)?.state).toBe("frozen");
    expect(await person.request({ t: "pause", peer: "kimi" })).toMatchObject({ ok: true });
    const status = (await person.request({ t: "status" })).status;
    const operation = { t: "recovery", operationId: "source-less", expectedInstanceId: status.instanceId, targetFeatures: status.features };
    expect(await person.request({ ...operation, op: "prepare" })).toMatchObject({ ok: true });
    expect(await person.request({ ...operation, op: "commit" })).toMatchObject({ ok: true, committed: true });
    await daemon.stopped;
  });
});

test("enabled soft quota requires a reading and manual evidence can admit the train", async () => {
  await rig(1000, async ({ daemon, person, cut }) => {
    daemon.bus.add(idle("kimi"));
    const unknown = await cut();
    expect(unknown.error).toContain("ahub budget set");
    expect(unknown).toMatchObject({ ok: false, error: expect.stringContaining("kimi: quota window unknown") });
    expect(await person.request({ t: "budget", set: { peer: "kimi", used: 0.1, resetsInMs: 60_000 } })).toMatchObject({ ok: true });
    expect(await cut()).toMatchObject({ ok: true });
  });
});

test("a recorded account pause remains binding without a native quota source", async () => {
  await rig(0, async ({ daemon, person, cut }) => {
    daemon.bus.add(idle("pi"));
    expect(await person.request({ t: "budget", set: { peer: "pi", used: 0.99, resetsInMs: 60_000 } })).toMatchObject({ ok: true });
    let paused = false;
    for (let i = 0; i < 40 && !paused; i++) {
      paused = !!(await person.request({ t: "budget" })).budget.pi?.paused;
      if (!paused) await Bun.sleep(5);
    }
    expect(paused).toBe(true);
    const deferred = await cut();
    expect(deferred.error).toContain("ahub budget resume pi");
    expect(deferred.error).toContain("pi: no quota source");
    expect(deferred).toMatchObject({ ok: false, error: expect.stringContaining("paused quota window") });
  });
});

test("a headless reviewer retains its shared account quota source when the base peer is offline", async () => {
  await rig(0, async ({ daemon, person, cut }) => {
    daemon.bus.add(idle("claude-review"));
    expect(await cut()).toMatchObject({ ok: false, error: expect.stringContaining("claude-review: quota window unknown") });
    expect(await person.request({ t: "budget", set: { peer: "claude-review", used: 0.1, resetsInMs: 60_000 } })).toMatchObject({ ok: true });
    expect(await cut()).toMatchObject({ ok: true });
  });
});

test("#1941 release quota uses the default account's headroom and pause beside a declared Claude account", async () => {
  await rig(0, async ({ daemon, person, cut }) => {
    // The base session keeps its named account even while offline. The unaccounted channel is the only release participant.
    const namedBase = { ...idle("claude"), state: "offline" as const, accountLabel: "lab" };
    daemon.bus.add(namedBase);
    daemon.bus.add(idle("claude-2"));
    const set = (used: number) => person.request({ t: "budget", set: { peer: "claude-2", used, resetsInMs: 60_000 } });
    expect(await cut()).toMatchObject({ ok: false, error: expect.stringContaining("claude-2: quota window unknown") });

    expect(await set(0.99)).toMatchObject({ ok: true });
    await until(async () => !!(await person.request({ t: "budget" })).budget["claude:default"]?.paused, "default account pause");
    const paused = await cut();
    const pausedError = String(paused.error);
    expect(paused.ok).toBe(false);
    expect(pausedError).toContain("claude-2: paused quota window");
    expect(pausedError).not.toContain("claude-2: no quota source");

    expect(await person.request({ t: "budget", resume: "claude-2" })).toMatchObject({ ok: true });
    expect(await set(0.1)).toMatchObject({ ok: true });
    expect(await cut()).toMatchObject({ ok: true });
  }, true);
});

test("#1941 a named headless reviewer still requires its own quota when its base is offline and unlabelled", async () => {
  await rig(0, async ({ daemon, person, cut, root }) => {
    const base = new WsPeer("claude");
    const reviewer = new ClaudePrintPeer("claude-review", {
      cwd: root, command: [process.execPath, join(import.meta.dir, "fakes/fake-claude-print.ts")],
      mcpConfig: "{}", systemPrompt: "Fixture", watchdogMs: 5_000, verdictSince: () => false,
    });
    daemon.bus.add(base);
    daemon.bus.add(reviewer);
    await reviewer.start();
    expect(base.state).toBe("offline");
    expect(base.accountLabel).toBeUndefined();
    expect(reviewer.state).toBe("idle");
    const set = (peer: string) => person.request({ t: "budget", set: { peer, used: 0.1, resetsInMs: 60_000 } });
    expect(await set("claude")).toMatchObject({ ok: true });
    expect((await person.request({ t: "budget" })).budget["claude:default"]?.windows[0]?.used).toBe(0.1);

    const noLabQuota = await cut(), reason = String(noLabQuota.error);
    expect(noLabQuota.ok).toBe(false);
    expect(reason).toContain("claude-review: quota window unknown or stale");
    expect(reason).not.toContain("no quota source");

    expect(await set("claude-review")).toMatchObject({ ok: true });
    expect((await person.request({ t: "budget" })).budget["claude:lab"]?.windows[0]?.used).toBe(0.1);
    expect(await cut()).toMatchObject({ ok: true });
  }, true);
});
