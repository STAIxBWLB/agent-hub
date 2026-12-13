import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyPeerCommand, liveTestRefusal } from "../src/cli/identity.ts";
import { parseActionPolicyDefaultArgs, setupActionPolicyDefault } from "../src/cli/setup-action-policy.ts";
import { readMachineActionPolicyDefault } from "../src/hub/action-policy-defaults.ts";
import { Registry } from "../src/hub/registry.ts";
import { spawnMainCli } from "./helpers/cli-spawn.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-action-policy-setup-")); roots.push(root);
  const user = join(root, "user"), home = join(root, "hub"), cwd = join(root, "project");
  mkdirSync(user); mkdirSync(cwd);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENTHUB_") || key.startsWith("CODEX_") || key === "CLAUDECODE" || key === "CLAUDE_CODE_SESSION_ID" || key.startsWith("ORCA_") || key === "CI") delete env[key];
  Object.assign(env, { HOME: user, AGENTHUB_HOME: home, CLAUDE_CONFIG_DIR: join(user, "claude"), AMEM_HOME: join(root, "memory"), GIT_CONFIG_GLOBAL: "/dev/null" });
  const run = (args: string[], overrides: NodeJS.ProcessEnv = {}) => spawnMainCli(args, { cwd, env: { ...env, ...overrides } }, 15000);
  return { root, home, cwd, env, run };
}
const output = (result: { stdout: string; stderr: string }) => `${result.stdout}\n${result.stderr}`;

test("the setting parser accepts only one explicit true, false or unset choice", () => {
  expect(parseActionPolicyDefaultArgs(["--action-policy-enabled", "false", "--yes"])).toEqual({ provided: true, enabled: false, rest: ["--yes"] });
  expect(parseActionPolicyDefaultArgs(["--action-policy-enabled=true"])).toEqual({ provided: true, enabled: true, rest: [] });
  expect(parseActionPolicyDefaultArgs(["--action-policy-enabled", "unset"])).toEqual({ provided: true, rest: [] });
  expect(() => parseActionPolicyDefaultArgs(["--action-policy-enabled", "maybe"])).toThrow("true, false or unset");
  expect(() => parseActionPolicyDefaultArgs(["--action-policy-enabled", "true", "--action-policy-enabled", "false"])).toThrow("may be given once");
  expect(classifyPeerCommand("setup", ["--action-policy-enabled", "false"])).toBe("console");
  expect(liveTestRefusal("setup", ["--action-policy-enabled", "false"])).toBe(true);
});

test("setup writes or clears the machine preference only for the person", async () => {
  const p = fixture();
  const set = await p.run(["setup", "--action-policy-enabled", "false"]);
  expect(set.code, set.stderr).toBe(0);
  expect(set.stdout).toContain("all always-ask prompts turn off, including floor-covered actions");
  const file = join(p.home, "action-policy-default.json"), beforePeer = readFileSync(file, "utf8");
  expect(readMachineActionPolicyDefault(p.home, [p.cwd])).toMatchObject({ enabled: false, source: "machine" });

  const refused = await p.run(["setup", "--action-policy-enabled", "true"], { AGENTHUB_PEER_ID: "codex" });
  expect(refused.code).not.toBe(0);
  expect(readFileSync(file, "utf8")).toBe(beforePeer);

  const combined = await p.run(["setup", "--action-policy-enabled", "true", "--research"]);
  expect(combined.code).not.toBe(0);
  expect(readFileSync(file, "utf8")).toBe(beforePeer);

  const enable = await p.run(["setup", "--action-policy-enabled", "true"]);
  expect(enable.code, enable.stderr).toBe(0);
  expect(readMachineActionPolicyDefault(p.home, [p.cwd])).toMatchObject({ enabled: true, source: "machine" });

  const clear = await p.run(["setup", "--action-policy-enabled", "unset"]);
  expect(clear.code, clear.stderr).toBe(0);
  expect(clear.stdout).toContain("Machine action-policy default cleared");
  expect(readMachineActionPolicyDefault(p.home, [p.cwd])).toMatchObject({ enabled: true, source: "unset" });
});

test("two setup writers with the same fingerprint cannot both publish", () => {
  const p = fixture(), roots = [p.cwd];
  setupActionPolicyDefault(p.home, roots, true);
  const fingerprint = readMachineActionPolicyDefault(p.home, roots).fingerprint;
  const registry = new Registry(join(p.root, "registry.db"));
  try {
    const first = registry.runtimeCaptureLocked(() => setupActionPolicyDefault(p.home, roots, false, fingerprint));
    expect(first).toContain("enabled=false");
    expect(() => registry.runtimeCaptureLocked(() => setupActionPolicyDefault(p.home, roots, true, fingerprint))).toThrow("unsafe or changed");
    expect(readMachineActionPolicyDefault(p.home, roots)).toMatchObject({ enabled: false, source: "machine" });
  } finally { registry.close(); }
});

test("setup syntax failures keep the CLI usage exit status", async () => {
  const p = fixture();
  for (const args of [
    ["setup", "--action-policy-enabled"],
    ["setup", "--action-policy-enabled", "maybe"],
    ["setup", "--action-policy-enabled", "false", "--action-policy-enabled=true"],
  ]) {
    const result = await p.run(args);
    expect(result.code, output(result)).toBe(2);
    expect(output(result)).toContain("usage:");
    expect(existsSync(join(p.home, "action-policy-default.json"))).toBe(false);
  }
});

test("the delegated live-test setup flag is refused in both spellings before a write", async () => {
  const p = fixture(), file = join(p.home, "action-policy-default.json");
  for (const choice of [["--action-policy-enabled", "false"], ["--action-policy-enabled=false"]]) {
    const result = await p.run(["--live-test", "setup", ...choice]);
    expect(result.code, output(result)).not.toBe(0);
    expect(output(result)).toContain("only the person may choose the machine action-policy default");
    expect(existsSync(file)).toBe(false);
  }
});

test("setup explains when its hub home is inside the current project folder", async () => {
  const p = fixture(), cwd = join(p.root, "home-folder");
  mkdirSync(cwd);
  const home = join(cwd, ".agenthub"), env = { ...p.env, AGENTHUB_HOME: home };
  const refused = await spawnMainCli(["setup", "--action-policy-enabled", "false"], { cwd, env }, 15000);
  expect(refused.code).not.toBe(0);
  expect(`${refused.stdout}\n${refused.stderr}`).toContain("hub home must be outside the project folder");
  expect(`${refused.stdout}\n${refused.stderr}`).toContain("run ahub setup from another folder");
  expect(existsSync(join(home, "action-policy-default.json"))).toBe(false);
  expect(readdirSync(cwd)).toEqual([]);
});

test("setup reports registry read failures without blaming the preference file", async () => {
  const p = fixture();
  mkdirSync(p.home, { recursive: true });
  writeFileSync(join(p.home, "registry.db"), "not a sqlite database");
  const result = await p.run(["setup", "--action-policy-enabled", "false"]);
  expect(result.code, output(result)).not.toBe(0);
  expect(output(result)).toContain("project registry could not be read");
  expect(output(result)).toContain("database");
  expect(output(result)).toContain("inspect and restore valid registry state");
  expect(output(result)).toContain("rerun ahub setup");
  expect(output(result)).not.toContain("sidecar is unsafe or changed");
  expect(existsSync(join(p.home, "action-policy-default.json"))).toBe(false);
});
