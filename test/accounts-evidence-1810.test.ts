import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { homeTag } from "../src/hub/home-tag.ts";
import { realPath } from "../src/hub/project.ts";

const readAll = (dir: string): string => {
  let out = "";
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) out += readAll(file);
    else if (!/\.(db|db-wal|db-shm)$/.test(name)) out += `${name}\n${readFileSync(file, "utf8")}\n`;
  }
  return out;
};

test("#1810 AC4 a declared and an undeclared home never appear in events, state files, status or budget replies; the label does", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-accounts-ac4-")));
  const stateDir = join(cwd, ".agenthub", "state");
  const teamHome = join(cwd, "FIXTURE_TEAM_HOME"), strayHome = join(cwd, "FIXTURE_STRAY_HOME");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(teamHome); mkdirSync(strayHome);
  writeFileSync(join(cwd, ".agenthub", "config.json"), '{"memory":{"enabled":false}}\n');
  let hub: Awaited<ReturnType<typeof startDaemon>> | undefined;
  const clients: ControlClient[] = [];
  try {
    hub = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false },
        accounts: { team: { kind: "claude", home: teamHome } } } });
    const person = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd }); clients.push(person);
    const replies: unknown[] = [];
    // A session under the declared home takes the claude peer, so its budget is `claude:team`.
    const declared = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", home: teamHome, projectRoot: cwd }); clients.push(declared);
    replies.push((await person.request({ t: "status" })));
    const set = await person.request({ t: "budget", set: { peer: "claude", used: 0.5 } });
    replies.push(set);
    const budget = (await person.request({ t: "budget" })).budget;
    replies.push(budget);
    expect(Object.keys(budget)).toContain("claude:team");
    declared.close();
    // An undeclared home hello: accepted, keyed by the bare kind, and its path goes nowhere either.
    const stray = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", home: strayHome, projectRoot: cwd }); clients.push(stray);
    replies.push(await person.request({ t: "status" }), await person.request({ t: "budget" }));
    const everything = JSON.stringify(replies) + readAll(stateDir);
    for (const path of [teamHome, strayHome, "FIXTURE_TEAM_HOME", "FIXTURE_STRAY_HOME"]) expect(everything).not.toContain(path);
    expect(everything).toContain("claude:team");
    expect(existsSync(join(stateDir, "events.jsonl"))).toBe(true);
  } finally {
    for (const client of clients) client.close();
    await hub?.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("#1810 AC2 a reading on one declared label pauses only that label's account while the other keeps working", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-accounts-ac2-"));
  const paused: string[] = [];
  // The daemon's resolver shape: a labelled peer maps to `claude:<label>`, a key maps to itself.
  const labels: Record<string, string> = { "claude-a": "a", "claude-b": "b" };
  const account = (peer: string): string => peer.includes(":") ? peer : labels[peer] ? `claude:${labels[peer]}` : peer;
  const budget = new Budget(join(dir, "hub.db"), DEFAULT_BUDGET, {
    pause: peer => { paused.push(peer); }, resume() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
    attached: () => false, canHandOff: () => false, handoff: async () => [], resumed() {}, notify() {}, account,
  });
  try {
    budget.report("claude:a", [{ id: "5h", used: 1, source: "fixture", resetsAt: Date.now() + 600_000 }], true);
    expect(budget.record("claude-a")).toBeDefined();
    expect(budget.record("claude:a")).toBeDefined();
    expect(budget.record("claude-b")).toBeUndefined();
    expect(budget.record("claude:b")).toBeUndefined();
    expect(budget.record("claude")).toBeUndefined();
    expect(paused).toEqual(["claude:a"]);
    budget.report("claude:b", [{ id: "5h", used: 0.1, source: "fixture", resetsAt: Date.now() + 600_000 }], false);
    expect(budget.record("claude-b")).toBeUndefined();
  } finally { budget.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#1810 AC8 the statusline tee under two homes keeps each home's own rate_limits and writes no path", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-accounts-ac8-"));
  const stateDir = join(dir, "state"); mkdirSync(stateDir);
  const homeA = join(dir, "TEE_HOME_A"), homeB = join(dir, "TEE_HOME_B");
  mkdirSync(homeA); mkdirSync(homeB);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENTHUB_|CLAUDE)/.test(key)));
  const run = (home: string, used: number) => spawnSync(process.execPath, [join(import.meta.dir, "../src/cli/statusline-tee.ts")], {
    input: JSON.stringify({ session_id: "11111111-1111-4111-8111-111111111111", rate_limits: { five_hour: { used_percentage: used, resets_at: 1_900_000_000 }, seven_day: { used_percentage: used / 2 } } }),
    encoding: "utf8", timeout: 10_000, env: { ...env, AGENTHUB_STATE_DIR: stateDir, CLAUDE_CONFIG_DIR: home },
  });
  try {
    expect(run(homeA, 91).status).toBe(0);
    expect(run(homeB, 12).status).toBe(0);
    const fileA = join(stateDir, `claude-usage.${homeTag(homeA)}.json`), fileB = join(stateDir, `claude-usage.${homeTag(homeB)}.json`);
    expect(fileA).not.toBe(fileB);
    expect(JSON.parse(readFileSync(fileA, "utf8")).rate_limits.five_hour.used_percentage).toBe(91);
    expect(JSON.parse(readFileSync(fileB, "utf8")).rate_limits.five_hour.used_percentage).toBe(12);
    const bare = JSON.parse(readFileSync(join(stateDir, "claude-usage.json"), "utf8"));
    expect(bare.home).toBe(homeTag(homeB));
    expect(bare.rate_limits.five_hour.used_percentage).toBe(12);
    const all = readdirSync(stateDir).join("\n") + readAll(stateDir);
    for (const path of [homeA, homeB, "TEE_HOME_A", "TEE_HOME_B"]) expect(all).not.toContain(path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
