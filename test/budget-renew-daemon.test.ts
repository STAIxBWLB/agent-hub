import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";

test("#1806 person control renewal compares the next Codex home before changing the pause", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-budget-renew-control-")));
  const stateDir = join(cwd, ".agenthub", "state");
  const homeA = join(cwd, "RENEW_HOME_A"), homeB = join(cwd, "RENEW_HOME_B"), alias = join(cwd, "alias");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(homeA); mkdirSync(homeB); symlinkSync(homeA, alias);
  writeFileSync(join(cwd, ".agenthub", "config.json"), '{"memory":{"enabled":false}}\n');
  const originalHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = homeA;
  const budget = new Budget(join(stateDir, "hub.db"), DEFAULT_BUDGET, {
    pause() {}, resume() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
    attached: () => false, canHandOff: () => false, handoff: async () => [], resumed() {}, notify() {},
  });
  budget.report("codex", [{ id: "5h", used: 1, source: "fixture", resetsAt: Date.now() + 600_000 }], true);
  budget.close();
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined;
  let person: ControlClient | undefined, tools: ControlClient | undefined;
  try {
    hub = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    tools = await ControlClient.connect(stateDir, { role: "tools", peer: "codex", projectRoot: cwd });
    const before = (await person.request({ t: "budget" })).budget.codex.paused;
    expect(before).toBeDefined();
    const blocked = await tools.request({ t: "budget_renew", peer: "not-registered", mode: "switched", callerHome: homeB });
    expect(blocked).toMatchObject({ ok: false, error: expect.stringContaining("only the person") });
    expect(blocked.homes).toBeUndefined();
    for (const [callerHome, result] of [[homeB, "different"], [join(cwd, "RENEW_HOME_MISSING"), "unknown"], ["relative", "unknown"], [undefined, "unknown"]] as const) {
      const denied = await person.request({ t: "budget_renew", peer: "codex", mode: "switched", callerHome });
      expect(denied).toMatchObject({ ok: false, homes: [{ peer: "codex", result }] });
      expect(JSON.stringify(denied)).not.toContain("RENEW_HOME");
      expect((await person.request({ t: "budget" })).budget.codex.paused).toEqual(before);
    }
    const renewed = await person.request({ t: "budget_renew", peer: "codex", mode: "switched", callerHome: alias });
    expect(renewed).toMatchObject({ ok: true, account: "codex", homeComparison: "same", moved: [] });
    expect((await person.request({ t: "budget" })).budget.codex?.paused).toBeUndefined();
    for (const peer of ["claude", "codex"]) for (const mode of ["reset", "switched"]) {
      const renewal = await person.request({ t: "budget_renew", peer, mode, callerHome: alias });
      expect(renewal.ok).toBe(true);
      if (peer === "claude" && mode === "switched") {
        expect(renewal.softQuota).toContain("Its soft gate is off.");
        expect(renewal.softQuota).toContain("ahub budget set");
        expect(renewal.pending).toBeUndefined();
      }
      const manual = await person.request({ t: "budget", set: { peer, used: 1 } });
      expect(manual.ok).toBe(true);
      expect(manual.budget[peer].windows).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "manual", used: 1 })]));
      let paused = manual.budget[peer].paused;
      for (let attempt = 0; attempt < 30 && !paused; attempt++) {
        await Bun.sleep(10);
        paused = (await person.request({ t: "budget" })).budget[peer].paused;
      }
      expect(paused).toBeDefined();
    }
    expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain("RENEW_HOME");
  } finally {
    tools?.close(); person?.close(); await hub?.stop();
    if (originalHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = originalHome;
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const configured of ["set", "blank", "missing"] as const) {
  test(`#1806 a declared Codex peer compares its actual app-server home (${configured})`, async () => {
    const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-renew-codex-instance-")));
    const stateDir = join(cwd, "state"), capture = join(cwd, "spawn.json");
    const home = join(cwd, "fixture-home"), otherHome = join(cwd, "changed-home"), override = join(cwd, "fixture-override");
    const fake = join(import.meta.dir, "../src/adapters/conformance/fakes/app-server.ts");
    const bin = join(cwd, "codex"), script = join(cwd, "codex.ts");
    const savedHome = process.env.HOME, savedCodexHome = process.env.CODEX_HOME;
    let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
    try {
      for (const dir of [stateDir, join(home, ".codex"), join(otherHome, ".codex"), override]) mkdirSync(dir, { recursive: true });
      writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
      writeFileSync(script, `
        import { startFakeAppServer } from ${JSON.stringify(fake)};
        const url = new URL(process.argv[process.argv.indexOf("--listen") + 1]!);
        await Bun.write(${JSON.stringify(capture)}, JSON.stringify({ HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, peer: process.env.AGENTHUB_PEER_ID }));
        startFakeAppServer(1, Number(url.port));
      `);
      process.env.HOME = home;
      if (configured === "missing") delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = configured === "set" ? override : "";
      const callerHome = configured === "set" ? override : join(home, ".codex");
      hub = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
        config: { ...DEFAULT_CONFIG, codex_bin: bin, instances: { "codex-renewal": { kind: "codex", roles: ["verifier"] } },
          roster: { ...DEFAULT_CONFIG.roster, "codex-renewal": true }, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
          pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
      person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
      const renew = () => person!.request({ t: "budget_renew", peer: "codex-renewal", mode: "switched", callerHome });
      expect(await renew()).toMatchObject({ ok: true, account: "codex", homeComparison: "same" });
      expect(await person.request({ t: "start", peer: "codex-renewal" })).toMatchObject({ ok: true });
      const expectedCodexHome = configured === "set" ? override : configured === "blank" ? "" : undefined;
      expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({ HOME: home, peer: "codex-renewal",
        ...(expectedCodexHome === undefined ? {} : { CODEX_HOME: expectedCodexHome }) });
      process.env.HOME = otherHome;
      process.env.CODEX_HOME = join(otherHome, ".codex");
      const refused = await renew();
      expect(refused).toMatchObject({ ok: false, homes: [{ peer: "codex", result: "different" }] });
      expect(JSON.stringify(refused)).not.toContain(cwd);
    } finally {
      person?.close();
      await hub?.stop();
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 10_000);
}

const CLAUDE_FIXTURE_TIMEOUT_MS = 10_000;
test("#1806 the daemon keeps Claude forecast sources and their cached warnings separate", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-renew-warning-")));
  const stateDir = join(cwd, "state"), minute = 60_000, hour = 60 * minute;
  const baselineAt = Date.now() - 16 * minute;
  const pollUntil = performance.now() + CLAUDE_FIXTURE_TIMEOUT_MS - 1500; // Reserve the end of the test for cleanup.
  mkdirSync(stateDir);
  const seed = new Budget(join(stateDir, "hub.db"), DEFAULT_BUDGET, {
    pause() {}, resume() {}, resumed() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
    attached: () => false, canHandOff: () => false, handoff: async () => [], notify() {},
  }, () => baselineAt - 1);
  await seed.renew("claude", "reset"); seed.close();

  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
  try {
    hub = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      claudeUsagePollMs: 20, config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    const reset = Math.ceil((baselineAt + 2 * hour) / 1000);
    const current = "00000000-0000-4000-8000-000000000011", old = "00000000-0000-4000-8000-000000000022";
    let serial = 0;
    const report = async (at: number, percentage: number, sessionId = current, clearsPause = false) => {
      const marker = ++serial;
      writeFileSync(join(stateDir, "claude-usage.json"), JSON.stringify({
        at, sessionId, rate_limits: { five_hour: { used_percentage: percentage, resets_at: reset },
          seven_day: { used_percentage: marker, resets_at: reset + 24 * 3600 } },
      }));
      for (let left = pollUntil - performance.now(); left > 0; left = pollUntil - performance.now()) {
        const reply = await person!.request({ t: "budget" }, Math.ceil(left));
        if (!reply.ok) throw new Error(`Claude quota fixture budget request failed for sample ${marker}`);
        const row = reply.budget.claude, window = row?.windows.find((w: { id: string }) => w.id === "5h");
        if (clearsPause && !row?.paused) return { window, warnings: row?.warnings, paused: undefined };
        if (window && row.windows.some((w: { id: string; used: number }) => w.id === "week" && Math.round(w.used * 100) === marker)) {
          return { window, warnings: row.warnings, paused: row.paused };
        }
        await Bun.sleep(10);
      }
      throw new Error(`Claude quota fixture timed out waiting for sample ${marker}`);
    };
    const first = await report(baselineAt, 40);
    expect(first.window.projection).toEqual({ state: "unknown", cause: "unknown_usage" });
    expect(first.warnings ?? []).toEqual([]);
    const second = await report(Date.now(), 45);
    expect(second.window.projection).toEqual({ state: "unknown", cause: "reset_first" });
    expect(second.warnings ?? []).toEqual([]);
    const sameStamp = Date.now();
    const oldSample = await report(sameStamp, 90, old);
    expect(oldSample.window.projection).toEqual({ state: "unknown", cause: "unknown_usage" });
    expect(oldSample.warnings ?? []).toEqual([]);
    const warning = await report(sameStamp, 90);
    expect(warning.window.projection).toMatchObject({ state: "projected", basis: "renewal" });
    expect(warning.warnings).toEqual([{ window: "5h", at: warning.window.projection.at }]);
    expect(warning.window.projection.at - Date.now()).toBeLessThan(hour);
    for (let i = 0; i < 2; i++) {
      const { status } = await person.request({ t: "status" });
      expect(status.attentionItems.filter((item: { kind: string; peer: string; id: string }) =>
        item.kind === "budget" && item.peer === "claude" && item.id === "5h")).toHaveLength(1);
      expect(JSON.stringify(status)).not.toContain(current);
      expect(JSON.stringify(status)).not.toContain(old);
    }
    const oldAgain = await report(sameStamp, 90, old);
    expect(oldAgain.window.projection).toEqual({ state: "unknown", cause: "unknown_usage" });
    expect(oldAgain.warnings ?? []).toEqual([]);

    const high = await report(Date.now(), 99, old);
    expect(high.paused).toBeDefined();
    expect((await report(Date.now(), 95)).paused).toEqual(high.paused);
    expect((await report(Date.now(), 45, current, true)).paused).toBeUndefined();
    expect((await report(Date.now(), 99, old)).paused).toBeDefined();
    const resumed = await person.request({ t: "budget", resume: "claude" });
    expect(resumed.ok).toBe(true);
    expect(resumed.budget.claude?.paused).toBeUndefined();
    for (const name of ["hub.db", "hub.db-wal", "events.jsonl", "hub.log"]) {
      const path = join(stateDir, name);
      if (!existsSync(path)) continue;
      const raw = readFileSync(path);
      expect(raw.includes(current)).toBe(false);
      expect(raw.includes(old)).toBe(false);
    }
  } finally {
    person?.close(); await hub?.stop(); rmSync(cwd, { recursive: true, force: true });
  }
}, CLAUDE_FIXTURE_TIMEOUT_MS);

test("#1806 renewal ports fail closed at both home checks and keep a saved renewal on read failure", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-renew-ports-")));
  const stateDir = join(cwd, "state"), home = join(cwd, "fixture-home");
  const previous = process.env.CODEX_HOME;
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
  let comparisons = 0, reads = 0;
  let mode: "throw" | "change" | "same" = "throw";
  try {
    mkdirSync(stateDir); mkdirSync(home);
    process.env.CODEX_HOME = home;
    hub = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    const renew = () => person!.request({ t: "budget_renew", peer: "codex", mode: "switched", callerHome: home });
    expect(await renew()).toMatchObject({ ok: true, homeComparison: "same" });
    hub.bus.add({
      id: "codex", state: "offline", async start() {}, async stop() {}, async deliver() {},
      compareQuotaHome() {
        comparisons++;
        if (mode === "throw") throw new Error(home);
        return mode === "change" && comparisons === 2 ? "different" : "same";
      },
      readQuotaNow() { reads++; throw new Error(home); },
    });
    const unknown = await renew();
    expect(unknown).toMatchObject({ ok: false, homes: [{ peer: "codex", result: "unknown" }] });
    expect(JSON.stringify(unknown)).not.toContain(home);
    expect(comparisons).toBe(1);
    expect(reads).toBe(0);
    mode = "change"; comparisons = 0;
    expect(await renew()).toMatchObject({ ok: false, homes: [{ peer: "codex", result: "different" }] });
    expect(comparisons).toBe(2);
    expect(reads).toBe(0);
    mode = "same"; comparisons = 0;
    expect(await renew()).toMatchObject({ ok: true, account: "codex", homeComparison: "same" });
    expect(comparisons).toBe(2);
    expect(reads).toBe(1);
  } finally {
    person?.close();
    await hub?.stop();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);

test("#1806 real Codex runtime port compares live process homes", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-renew-live-port-")));
  const stateDir = join(cwd, "state"), home = join(cwd, "fixture-home"), other = join(cwd, "other-home");
  const fake = join(import.meta.dir, "../src/adapters/conformance/fakes/app-server.ts");
  const bin = join(cwd, "codex"), script = join(cwd, "codex.ts");
  const previous = process.env.CODEX_HOME;
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
  try {
    mkdirSync(stateDir); mkdirSync(home); mkdirSync(other);
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    writeFileSync(script, `import { startFakeAppServer } from ${JSON.stringify(fake)};
      const url = new URL(process.argv[process.argv.indexOf("--listen") + 1]!);
      startFakeAppServer(1, Number(url.port));`);
    process.env.CODEX_HOME = home;
    hub = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, codex_bin: bin, instances: { "codex-renewal": { kind: "codex", roles: ["verifier"] } },
        roster: { ...DEFAULT_CONFIG.roster, "codex-renewal": true }, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
        pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    expect(await person.request({ t: "start", peer: "codex-renewal" })).toMatchObject({ ok: true });
    const renew = (callerHome: string) => person!.request({ t: "budget_renew", peer: "codex-renewal", mode: "switched", callerHome });
    expect(await renew(home)).toMatchObject({ ok: true, homeComparison: "same" });
    process.env.CODEX_HOME = other;
    expect(await renew(other)).toMatchObject({ ok: false, homes: [{ peer: "codex-renewal", result: "different" }] });
    expect((await renew(join(cwd, "missing"))).homes).toContainEqual({ peer: "codex-renewal", result: "unknown" });
  } finally {
    person?.close();
    await hub?.stop();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);
