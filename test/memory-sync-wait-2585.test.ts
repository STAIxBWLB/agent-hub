import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryStore, memoryProjectKey, realPath, syncMemory, type SyncResult } from "@staix/agent-mem";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@staix/agent-mem"))));
const cli = join(packageRoot, "bin/amem.js");

function placement(root: string, cwd: string, memoryDir: string) {
  const remote = join(root, "remote.git");
  const env = { PATH: process.env.PATH, HOME: root, AMEM_HOME: memoryDir, AGENTHUB_HOME: join(root, "hub"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "file" };
  function run(...cmd: string[]) {
    const result = Bun.spawnSync(cmd, { cwd, env, stdin: "ignore", timeout: 15_000 });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || "fixture setup failed");
  }
  run("git", "init", "-q", "--bare", remote);
  run("git", "init", "-q");
  run("git", "remote", "add", "origin", "https://example.invalid/fixture/sync.git");
  const store = new MemoryStore({ memoryDir, deferPromotions: true });
  try {
    store.note({ op: "note", project: memoryProjectKey(cwd), scope: "project", tier: "long", kind: "contract",
      peer: "person", source: "person", text: "synthetic placement note", about: [] });
  } finally { store.close(); }
  // Use the installed CLI only inside the disposable fixture.
  const migrate = (...args: string[]) => run(process.execPath, cli, "migrate", "--apply", ...args);
  migrate("--shards");
  migrate("--public-prune-view");
  writeFileSync(join(memoryDir, "formats.json"), JSON.stringify([{ surface: "home", minReader: "0.22.0", since: "2026-11-06" }]), { mode: 0o600 });
  migrate("--sync-placement", "--writer-root", packageRoot);
  const directory = join(memoryDir, "shard-sync-placement");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { remote, env, lock: join(directory, "mutation-lock.db") };
}

for (const action of ["busy", "release", "stop", "uncertain"]) {
  test("#2585 periodic placement sync under contention: " + action, async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "hub-2585-")));
    const cwd = join(root, "project"), stateDir = join(root, "state"), memoryDir = join(root, "memory");
    const saved = { HOME: process.env.HOME, AGENTHUB_HOME: process.env.AGENTHUB_HOME, AMEM_HOME: process.env.AMEM_HOME };
    const cleanup: (() => unknown)[] = [];
    try {
      mkdirSync(cwd);
      mkdirSync(stateDir);
      Object.assign(process.env, { HOME: root, AGENTHUB_HOME: join(root, "hub"), AMEM_HOME: memoryDir });
      const { remote, lock, env } = placement(root, cwd, memoryDir);
      let trigger!: () => Promise<void>;
      const visible = Promise.withResolvers<void>();
      let calls = 0, result: SyncResult | undefined, received: Parameters<typeof syncMemory>[1];
      const daemon = await startDaemon({
        cwd, stateDir, projectId: "p-sync-wait", instanceId: "i-sync-wait",
        controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, agentDrift: false, arevReview: false,
        config: { ...DEFAULT_CONFIG, batch_ms: 0, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false },
          memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: true, sync_interval_min: 10 } },
        memorySyncTrigger: run => { trigger = run; },
        memorySync: async (store, options) => {
          calls++;
          received = options;
          if (store.profile.home !== memoryDir || store.profile.publicationFormat !== "agent-mem.sync-placement/v1")
            throw new Error("expected the fixture's active placement");
          if (action === "uncertain") return { ok: false, entries: 1, pushed: false, failure: { cause: "unknown-outcome" },
            placementPublication: { outcome: "unknown", withheld: 0, exported: 1, policyCeiling: "last-positive-check-before-in-flight-push" } };
          result = await syncMemory(store, { ...options, remote, visibility: async url => {
            if (url !== remote) throw new Error("unexpected remote");
            visible.resolve();
            return "private";
          } });
          return result;
        },
      });
      cleanup.push(() => daemon.stop());
      const status = async () => {
        const client = await ControlClient.connect(stateDir, { role: "console" });
        try {
          const reply = await client.request({ t: "status" });
          expect(reply.t).toBe("status");
          return reply.status.memoryProfile.sync;
        } finally { client.close(); }
      };
      if (action === "uncertain") {
        await trigger();
        expect(await status()).toMatchObject({ state: "failed", cause: "unknown-outcome", progress: { mayHavePublished: true } });
        expect(calls).toBe(1);
        return;
      }
      const holder = Bun.spawn([process.execPath, "-e", [
        'import { Database } from "bun:sqlite";',
        'const db = new Database(process.argv.at(-1), { create: true });',
        'db.run("BEGIN IMMEDIATE"); console.log("held");',
        'for await (const _ of Bun.stdin.stream()) break;',
        'db.close();',
      ].join("\n"), lock], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      const release = async () => {
        if (holder.exitCode === null) await holder.stdin.end();
        expect(await holder.exited).toBe(0);
      };
      cleanup.push(release);
      expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value).trim()).toBe("held");
      const pass = trigger();
      await Promise.race([visible.promise, pass.then(() => { throw new Error("sync ended before local visibility check: " + result?.failure?.cause); })]);
      // The root mutation lock follows visibility. Probe the socket after the transport has yielded.
      const start = performance.now();
      await Bun.sleep(150);
      const during = await status();
      const response = performance.now() - start;
      // Independent evidence from the public CLI, after the socket reply and before unlocking.
      const probe = Bun.spawn([process.execPath, cli, "sync", "--status", "--json"],
        { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
      const [json, code] = await Promise.all([new Response(probe.stdout).text(), probe.exited]);
      expect(code).toBe(0);
      const snapshot = JSON.parse(json);
      expect(holder.exitCode).toBeNull();
      if (action === "release") await release();
      if (action === "stop") await daemon.stop();
      await pass;
      const elapsed = performance.now() - start;
      console.log("#2585", action, "probe including 150ms timer", Math.round(response), "ms, pass", Math.round(elapsed), "ms");
      expect(during.activity?.state).toBe("running");
      expect(snapshot.operations[0]).toMatchObject({ state: "running", lockWait: true });
      expect(calls).toBe(1);
      expect(received).toMatchObject({ placementLockWaitMs: 3000 });
      if (action === "busy") {
        expect(result).toMatchObject({ ok: true, skipped: "busy", pushed: false });
        expect(await status()).toMatchObject({ lastAttempt: { state: "skipped", reason: "busy" } });
        expect(elapsed).toBeGreaterThanOrEqual(2900);
        expect(elapsed).toBeLessThan(6000);
      } else if (action === "release") {
        expect(result).toMatchObject({ ok: true });
        expect(result?.skipped).toBeUndefined();
        expect((await status()).state).toBe("ok");
      } else {
        expect(result?.failure?.cause).toBe("stopped");
        expect(elapsed).toBeLessThan(3000);
      }
    } finally {
      try { for (const fn of cleanup.reverse()) await fn(); }
      finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
      }
    }
  }, 60_000);
}
