import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnMainCli } from "./helpers/cli-spawn.ts";
import { setupActionPolicyDefault } from "../src/cli/setup-action-policy.ts";
import { loadConfig } from "../src/hub/config.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";
import { Registry } from "../src/hub/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-action-policy-init-")); roots.push(root);
  const user = join(root, "user"), home = join(root, "hub"), scratch = join(root, "tmp");
  mkdirSync(user); mkdirSync(scratch);
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("AGENTHUB_") || key.startsWith("CODEX_") || key === "CLAUDECODE" || key === "CLAUDE_CODE_SESSION_ID" || key.startsWith("ORCA_") || key === "CI") delete env[key];
  Object.assign(env, { HOME: user, AGENTHUB_HOME: home, CLAUDE_CONFIG_DIR: join(user, "claude"), AMEM_HOME: join(root, "memory"), GIT_CONFIG_GLOBAL: "/dev/null", TMPDIR: scratch });
  const repo = (name: string) => {
    const cwd = join(root, name); mkdirSync(cwd);
    expect(hubGitSync(["init", "-q"], { cwd, env, encoding: "utf8", timeout: 3000 }).status).toBe(0);
    return cwd;
  };
  const plain = (name: string) => { const cwd = join(root, name); mkdirSync(cwd); return cwd; };
  const run = (cwd: string, args: string[]) => spawnMainCli(["init", ...args], { cwd, env }, 20000);
  const local = (cwd: string) => join(cwd, ".agenthub", "config.local.json");
  return { root, home, env, repo, plain, run, local };
}
const output = (result: { stdout: string; stderr: string }) => `${result.stdout}\n${result.stderr}`;

test("a trusted machine false is previewed and inherited only by a fresh project's ignored local config", async () => {
  const p = fixture(), existing = p.repo("existing");
  const first = await p.run(existing, ["--no-jcode-home"]);
  expect(first.code, output(first)).toBe(0);
  const existingConfig = readFileSync(join(existing, ".agenthub/config.json"), "utf8");
  setupActionPolicyDefault(p.home, [existing], false);
  const existingAgain = await p.run(existing, ["--no-jcode-home"]);
  expect(existingAgain.code, output(existingAgain)).toBe(0);
  expect(readFileSync(join(existing, ".agenthub/config.json"), "utf8")).toBe(existingConfig);
  expect(existsSync(p.local(existing))).toBe(false);

  const fresh = p.repo("fresh");
  const dry = await p.run(fresh, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(dry.code, output(dry)).toBe(0);
  const preview = JSON.parse(dry.stdout) as { changes: { path: string; reason?: string }[]; actionPolicy: { enabled: boolean; source: string; effect: string; destination: string } };
  expect(preview.actionPolicy).toMatchObject({ enabled: false, source: "trusted machine preference", destination: "ignored .agenthub/config.local.json" });
  expect(preview.actionPolicy.effect).toContain("including floor-covered actions");
  expect(preview.changes.some(change => change.path === join(realPath(fresh), ".agenthub", "config.local.json"))).toBe(true);
  expect(existsSync(join(fresh, ".agenthub"))).toBe(false);

  const applied = await p.run(fresh, ["--no-jcode-home"]);
  expect(applied.code, output(applied)).toBe(0);
  const config = JSON.parse(readFileSync(join(fresh, ".agenthub/config.json"), "utf8"));
  const localText = readFileSync(p.local(fresh), "utf8");
  expect(config.action_policy).toBeUndefined();
  expect(JSON.parse(localText).action_policy.enabled).toBe(false);
  expect(loadConfig(fresh).action_policy?.enabled).toBe(false);
  expect(hubGitSync(["check-ignore", "-q", "--", ".agenthub/config.local.json"], { cwd: fresh, env: p.env, encoding: "utf8", timeout: 3000 }).status).toBe(0);

  const again = await p.run(fresh, ["--no-jcode-home"]);
  expect(again.code, output(again)).toBe(0);
  expect(readFileSync(p.local(fresh), "utf8")).toBe(localText);
});

test("an explicit machine true is inherited and a false choice preserves other local settings", async () => {
  const p = fixture();
  setupActionPolicyDefault(p.home, [], true);
  const enabled = p.repo("fresh-true"), enabledDry = await p.run(enabled, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(enabledDry.code, output(enabledDry)).toBe(0);
  expect(JSON.parse(enabledDry.stdout).actionPolicy).toMatchObject({ enabled: true, source: "trusted machine preference", destination: "ignored .agenthub/config.local.json" });
  expect((await p.run(enabled, ["--no-jcode-home"])).code).toBe(0);
  expect(JSON.parse(readFileSync(p.local(enabled), "utf8")).action_policy.enabled).toBe(true);
  expect(loadConfig(enabled).action_policy?.enabled).toBe(true);

  setupActionPolicyDefault(p.home, [enabled], false);
  const merged = p.repo("fresh-merge"), local = p.local(merged);
  mkdirSync(join(merged, ".agenthub"));
  writeFileSync(local, '{"start":{"agents":["codex"]}}\n');
  const mergedDry = await p.run(merged, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(mergedDry.code, output(mergedDry)).toBe(0);
  expect(JSON.parse(mergedDry.stdout).actionPolicy).toMatchObject({ enabled: false, source: "trusted machine preference" });
  expect((await p.run(merged, ["--no-jcode-home"])).code).toBe(0);
  const localConfig = JSON.parse(readFileSync(local, "utf8"));
  expect(localConfig.start.agents).toEqual(["codex"]);
  expect(localConfig.action_policy.enabled).toBe(false);
  expect(loadConfig(merged).start.agents).toEqual(["codex"]);
  expect(loadConfig(merged).action_policy?.enabled).toBe(false);
});

test("unset restores the shipped true fallback for future projects and local overrides remain authoritative", async () => {
  const p = fixture();
  setupActionPolicyDefault(p.home, [], false);
  const old = p.repo("old-false");
  expect((await p.run(old, ["--no-jcode-home"])).code).toBe(0);
  expect(loadConfig(old).action_policy?.enabled).toBe(false);

  setupActionPolicyDefault(p.home, [old], undefined);
  const fresh = p.repo("after-unset"), dry = await p.run(fresh, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(dry.code, output(dry)).toBe(0);
  expect(Array.isArray(JSON.parse(dry.stdout))).toBe(true);
  expect((await p.run(fresh, ["--no-jcode-home"])).code).toBe(0);
  expect(loadConfig(fresh).action_policy?.enabled ?? true).toBe(true);
  expect(existsSync(p.local(fresh))).toBe(false);
  expect(loadConfig(old).action_policy?.enabled).toBe(false);

  setupActionPolicyDefault(p.home, [fresh], false);
  const overridden = p.repo("local-override"), local = p.local(overridden);
  mkdirSync(join(overridden, ".agenthub"));
  writeFileSync(local, '{"action_policy":{"enabled":true}}\n');
  const overrideDry = await p.run(overridden, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(overrideDry.code, output(overrideDry)).toBe(0);
  expect(JSON.parse(overrideDry.stdout).actionPolicy).toMatchObject({ enabled: true, source: "project config.local.json" });
  const before = readFileSync(local, "utf8");
  expect((await p.run(overridden, ["--no-jcode-home"])).code).toBe(0);
  expect(readFileSync(local, "utf8")).toBe(before);
  expect(loadConfig(overridden).action_policy?.enabled).toBe(true);
});

test("untrusted preference falls back to true and a tracked local config refuses before init writes", async () => {
  const p = fixture(), untrusted = p.repo("untrusted");
  mkdirSync(p.home, { mode: 0o700 });
  writeFileSync(join(p.home, "action-policy-default.json"), '{"schema":1,"enabled":"false"}\n', { mode: 0o600 });
  const dry = await p.run(untrusted, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(dry.code, output(dry)).toBe(0);
  expect(JSON.parse(dry.stdout).actionPolicy).toMatchObject({ enabled: true });
  expect(JSON.parse(dry.stdout).actionPolicy.source).toContain("machine preference is untrusted and ignored");
  expect(existsSync(join(untrusted, ".agenthub"))).toBe(false);
  expect((await p.run(untrusted, ["--no-jcode-home"])).code).toBe(0);
  expect(loadConfig(untrusted).action_policy?.enabled ?? true).toBe(true);
  expect(existsSync(p.local(untrusted))).toBe(false);

  rmSync(join(p.home, "action-policy-default.json"));
  setupActionPolicyDefault(p.home, [untrusted], false);
  const tracked = p.repo("tracked-local"), local = p.local(tracked);
  mkdirSync(join(tracked, ".agenthub")); writeFileSync(local, "{}\n");
  expect(hubGitSync(["add", "--", ".agenthub/config.local.json"], { cwd: tracked, env: p.env, encoding: "utf8", timeout: 3000 }).status).toBe(0);
  const refused = await p.run(tracked, ["--no-jcode-home"]);
  expect(refused.code).not.toBe(0);
  expect(output(refused)).toContain(".agenthub/config.local.json is committed to git");
  expect(readFileSync(local, "utf8")).toBe("{}\n");
  expect(existsSync(join(tracked, ".agenthub/config.json"))).toBe(false);
  expect(existsSync(join(tracked, "AGENTS.md"))).toBe(false);
});

test("without a Git repository, init previews and loads the shipped true fallback without inheriting the machine choice", async () => {
  const p = fixture(), cwd = p.plain("no-repository");
  setupActionPolicyDefault(p.home, [cwd], false);

  const dry = await p.run(cwd, ["--dry-run", "--json", "--no-jcode-home"]);
  expect(dry.code, output(dry)).toBe(0);
  const preview = JSON.parse(dry.stdout) as { changes: { path: string }[]; actionPolicy: { enabled: boolean; source: string; destination: string } };
  expect(preview.actionPolicy).toMatchObject({ enabled: true, destination: "no local value is written" });
  expect(preview.actionPolicy.source).toContain("no Git repository");
  expect(preview.changes.some(change => change.path === p.local(cwd))).toBe(false);

  const applied = await p.run(cwd, ["--no-jcode-home"]);
  expect(applied.code, output(applied)).toBe(0);
  const shared = JSON.parse(readFileSync(join(cwd, ".agenthub/config.json"), "utf8"));
  const local = existsSync(p.local(cwd)) ? JSON.parse(readFileSync(p.local(cwd), "utf8")) as Record<string, unknown> : {};
  expect(shared.action_policy).toBeUndefined();
  expect(local.action_policy).toBeUndefined();
  expect(loadConfig(cwd).action_policy?.enabled ?? true).toBe(true);
});

test("init refuses machine inheritance when a nested ignore rule exposes config.local.json", async () => {
  const p = fixture(), cwd = p.repo("nested-ignore");
  setupActionPolicyDefault(p.home, [cwd], false);
  mkdirSync(join(cwd, ".agenthub"));
  writeFileSync(join(cwd, ".agenthub", ".gitignore"), "!config.local.json\n");

  const refused = await p.run(cwd, ["--no-jcode-home"]);
  expect(refused.code, output(refused)).not.toBe(0);
  expect(output(refused)).toContain(".agenthub/config.local.json would be exposed");
  expect(output(refused)).toContain("nothing was written");
  expect(existsSync(p.local(cwd))).toBe(false);
  expect(existsSync(join(cwd, ".agenthub/config.json"))).toBe(false);
  expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
  expect(existsSync(join(cwd, ".gitignore"))).toBe(false);
  expect(readFileSync(join(cwd, ".agenthub", ".gitignore"), "utf8")).toBe("!config.local.json\n");
});

test("init ignores a valid-looking preference when the hub home is inside another registered project", async () => {
  const p = fixture(), registered = p.repo("registered"), home = join(registered, ".agenthub", "hub-home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const registry = new Registry(join(home, "registry.db"));
  try { registry.register(registered); } finally { registry.close(); }
  writeFileSync(join(home, "action-policy-default.json"), '{"schema":1,"enabled":false}\n', { mode: 0o600 });

  const fresh = p.repo("outside"), env = { ...p.env, AGENTHUB_HOME: home };
  const dry = await spawnMainCli(["init", "--dry-run", "--json", "--no-jcode-home"], { cwd: fresh, env }, 20000);
  expect(dry.code, output(dry)).toBe(0);
  expect(JSON.parse(dry.stdout)).not.toHaveProperty("actionPolicy");
  expect(output(dry)).toContain("Machine action-policy default ignored");
  expect(output(dry)).toContain("hub home");

  const applied = await spawnMainCli(["init", "--no-jcode-home"], { cwd: fresh, env }, 20000);
  expect(applied.code, output(applied)).toBe(0);
  expect(existsSync(p.local(fresh))).toBe(false);
  expect(loadConfig(fresh).action_policy?.enabled ?? true).toBe(true);
});

test("init keeps the true fallback when it cannot read registered project roots", async () => {
  const p = fixture(), home = join(p.root, "broken-home");
  mkdirSync(join(home, "registry.db"), { recursive: true });
  writeFileSync(join(home, "action-policy-default.json"), '{"schema":1,"enabled":false}\n', { mode: 0o600 });
  const fresh = p.repo("registry-unavailable"), env = { ...p.env, AGENTHUB_HOME: home };

  const dry = await spawnMainCli(["init", "--dry-run", "--json", "--no-jcode-home"], { cwd: fresh, env }, 20000);
  expect(dry.code, output(dry)).toBe(0);
  expect(JSON.parse(dry.stdout).actionPolicy).toMatchObject({ enabled: true, destination: "no local value is written" });
  expect(output(dry)).toContain("registered project roots could not be checked");
  expect(existsSync(p.local(fresh))).toBe(false);
  expect(loadConfig(fresh).action_policy?.enabled ?? true).toBe(true);
});
