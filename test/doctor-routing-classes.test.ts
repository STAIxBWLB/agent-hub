import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeModelServer } from "./fakes/model-server.ts";

const template = readFileSync(join(import.meta.dir, "../templates/routing.toml"), "utf8");
const roots: string[] = [];

/** A fixture project with the roster and roles the row reads, and either its own routing.toml or none at all (the shipped default). */
function project(roster: Record<string, boolean>, peers?: readonly string[]): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "ahub-routing-classes-"));
  roots.push(dir);
  const bin = join(dir, "bin"), home = join(dir, "home");
  mkdirSync(bin); mkdirSync(home); mkdirSync(join(dir, ".agenthub"));
  writeFileSync(join(dir, ".agenthub", "config.json"), JSON.stringify({ roster, roles: Object.fromEntries(Object.keys(roster).map(peer => [peer, ["implementer"]])) }));
  if (peers) writeFileSync(join(dir, ".agenthub", "routing.toml"), template.replace(/\[classes\.implement\]\npeers = \[[^\]]*\]/, `[classes.implement]\npeers = ${JSON.stringify(peers)}`));
  const inventory = JSON.stringify([{ id: "agent-hub@agent-hub", scope: "user", version: "fixture", installPath: join(dir, "plugin") }]);
  for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "pi", "amem"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\ncase "$1" in --version) echo fixture;; plugin) echo '${inventory}';; esac\n`, { mode: 0o755 });
  }
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(dir, "claude"), AGENTHUB_HOME: join(dir, "hub"), AMEM_HOME: join(dir, "mem"), PATH: `${bin}:/usr/bin:/bin`, AGENTHUB_OMNIROUTE_URL: "http://127.0.0.1:9/v1" };
  // The row reads the roster and routing only, so every host and session variable the runner may carry is cleared.
  for (const key of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_HOME", "KIMI_CODE_HOME", "QWEN_HOME", "JCODE_HOME", "PI_CODING_AGENT_DIR"]) delete env[key as keyof typeof env];
  return { dir, env };
}

async function doctorRows(fixture: { dir: string; env: NodeJS.ProcessEnv }): Promise<{ name: string; level: string; detail: string }[]> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "doctor", "--json"], { cwd: fixture.dir, env: fixture.env, stdout: "pipe", stderr: "pipe" });
  const [output] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return JSON.parse(output);
}

const routingRow = async (fixture: { dir: string; env: NodeJS.ProcessEnv }) =>
  (await doctorRows(fixture)).find(item => item.name === "routing classes")!;

test("routing classes warns for a rostered implementer that no class list names", async () => {
  try {
    const missing = project({ jcode: true, codex: true }, ["codex"]);
    const warned = await routingRow(missing);
    expect(warned.level).toBe("warn");
    expect(warned.detail).toContain("jcode can implement but no [classes.*].peers list names it");
    expect(warned.detail).toContain("the hub never offers it a task automatically");
    expect(warned.detail).toContain(join(missing.dir, ".agenthub", "routing.toml"));
    expect(warned.detail).toContain("[classes.implement].peers");
    expect(warned.detail).not.toContain("codex can implement");

    const listed = project({ jcode: true, codex: true }, ["codex", "jcode"]);
    const ok = await routingRow(listed);
    expect(ok.level).toBe("ok");
    expect(ok.detail).toBe("every rostered implementer is in a class peer list");

    // A peer the person took off the roster is not routed work anyway, so it is not reported.
    const offRoster = project({ jcode: false, codex: true }, ["codex"]);
    expect((await routingRow(offRoster)).level).toBe("ok");

    // No routing.toml: the shipped default is what the loader read, and it names no jcode.
    const absent = project({ jcode: true }, undefined);
    const unshipped = await routingRow(absent);
    expect(unshipped.level).toBe("warn");
    expect(unshipped.detail).toContain("no such file yet, so the shipped default is in use");
  } finally { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("doctor names enforce routes and checks their candidate-only aliases", async () => {
  const model = startFakeModelServer({ models: ["fast", "coding"] });
  try {
    const fixture = project({ codex: true }, ["codex"]);
    fixture.env.AGENTHUB_OMNIROUTE_URL = model.url;
    fixture.env.OMNIROUTE_API_KEY = "fixture";
    writeFileSync(join(fixture.dir, ".agenthub", "config.local.json"), JSON.stringify({
      mlx: { enabled: false }, omniroute: { urls: [model.url], access_hosts: [] },
    }));
    const path = join(fixture.dir, ".agenthub", "routing.toml");
    writeFileSync(path, readFileSync(path, "utf8") + `
[hub_routes."hub/decision"]
type = "decision"
decision_backend = "adec"
decision_mode = "enforce"
policy_id = "test"
candidates = [{ alias = "candidate-only", efforts = ["low", "medium"] }]

[hub_routes."hub/shadow"]
type = "decision"
decision_backend = "adec"
decision_mode = "shadow"
policy_id = "test"
candidates = [{ alias = "shadow-only", efforts = ["low"] }]
`);
    const rows = await doctorRows(fixture);
    expect(rows.find(row => row.name === "adec route")).toMatchObject({ level: "ok", detail: '"hub/decision": enforce' });
    expect(rows.filter(row => row.name === "routing model").map(({ level, detail }) => [level, detail]))
      .toEqual([["fail", "candidate-only is not served by the gateway"]]);
    expect(rows.some(row => row.name === "routing models" && row.level === "ok")).toBe(false);
  } finally {
    model.stop();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("#2233 doctor resolves planner overrides without changing conductor or reviewer", async () => {
  try {
    const fixture = project({ claude: true, codex: true });
    // The loader only accepts instance declarations from a verified untracked local file.
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: fixture.dir }).exitCode).toBe(0);
    const shared = join(fixture.dir, ".agenthub", "config.json"), local = join(fixture.dir, ".agenthub", "config.local.json");
    const config = { roles: { claude: ["conductor", "planner", "reviewer"], codex: ["implementer"] }, planner: "codex" };
    writeFileSync(shared, JSON.stringify(config));
    const row = async () => (await doctorRows(fixture)).find(item => item.name === "roles")!;
    const expected = (names: string) => ({ level: "ok", detail: `conductor claude; planner ${names}; reviewer claude` });

    writeFileSync(local, JSON.stringify({ planner: ["codex", "claude"] }));
    expect(await row()).toMatchObject(expected("claude, codex"));
    writeFileSync(local, "{}");
    expect(await row()).toMatchObject(expected("codex"));
    writeFileSync(local, JSON.stringify({
      instances: { "codex-plan": { kind: "codex", roles: ["planner"], start_mode: "headless" } },
      planner: ["codex-plan", "claude"],
    }));
    expect(await row()).toMatchObject(expected("claude, codex-plan"));
    writeFileSync(local, JSON.stringify({ roster: { codex: false } }));
    const unavailable = await row();
    expect(unavailable.level).toBe("unknown");
    expect(unavailable.detail).toContain("planner none; reviewer claude");
    expect(unavailable.detail).toContain("no rostered planner is eligible");
    expect(unavailable.detail).not.toContain("falls back");
    expect(readFileSync(shared, "utf8")).toBe(JSON.stringify(config));
  } finally { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("#2233 doctor uses the roster fallback only when no planner is designated", async () => {
  try {
    const fixture = project({ claude: true, codex: true });
    const local = join(fixture.dir, ".agenthub", "config.local.json");
    const row = async () => (await doctorRows(fixture)).find(item => item.name === "roles")!;
    writeFileSync(local, JSON.stringify({
      roles: { claude: ["reviewer"], codex: ["planner", "conductor", "implementer"] },
      peers: { codex: { start_mode: "headless" } },
    }));
    const designated = await row();
    expect(designated.detail).toContain("planner codex; reviewer claude");
    expect(designated.detail).toContain("conductor codex is ignored");
    writeFileSync(local, JSON.stringify({ roster: { codex: false } }));
    const fallback = await row();
    expect(fallback.level).toBe("ok");
    expect(fallback.detail).toContain("planner claude;");
  } finally { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
}, 20_000);
