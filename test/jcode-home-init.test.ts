import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubGitSync } from "../src/hub/git.ts";
import { loadConfig } from "../src/hub/daemon.ts";
import { idFor } from "../src/hub/registry.ts";
import { projectRoot, realPath } from "../src/hub/project.ts";
import { HUB_SKILL_NAMES } from "../src/adapters/definitions/native-cli-claude-setup.ts";
import { hubJcodeHomePath, jcodeOwnHome, planJcodeHome, sameJcodeHome } from "../src/adapters/definitions/native-cli-jcode-home.ts";
import { installHubSkillsInJcodeHomes, installSkillsInJcodeHome, jcodeHomeApplicable, jcodeHomeSkillStates, jcodeSkillHomes, planJcodeHomeInit } from "../src/adapters/definitions/native-cli-jcode-home-init.ts";

// #1627 A: init creates a separate hub-owned jcode home. Every test uses fixture homes only and never reads or writes the person's real ~/.jcode.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SOURCE = join(import.meta.dir, "..", "plugins", "agent-hub", "skills");
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-jcode-home-"))); roots.push(root); // macOS tmpdir is a symlink: compare real paths
  const user = join(root, "user"), hub = join(root, "hub"), own = join(user, ".jcode"), project = join(root, "project");
  mkdirSync(own, { recursive: true }); mkdirSync(join(project, ".agenthub"), { recursive: true });
  writeFileSync(join(own, "mcp.json"), JSON.stringify({ servers: { amem: { command: "amem", args: ["mcp"] }, vmem: { command: "vmem" }, ares: { command: "ares" }, "computer-use": { command: "cu" } } }));
  writeFileSync(join(own, "auth.json"), "SECRET-AUTH");
  writeFileSync(join(own, "config.toml"), "model = \"x\"\n");
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH"]) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, { HOME: user, AGENTHUB_HOME: hub, GIT_CONFIG_GLOBAL: "/dev/null" });
  expect(hubGitSync(["init", "-q"], { cwd: project, env, encoding: "utf8", timeout: 3000 }).status).toBe(0);
  // Only the fake Jcode sees the fixture login marker. The hub gets a status report, never the marker.
  const bin = join(root, "fake-auth-bin"); mkdirSync(bin);
  writeFileSync(join(bin, "jcode"), `#!/bin/sh
if [ "$1 $2 $3" = "auth status --json" ]; then
  if [ -f "$JCODE_HOME/refuse" ]; then echo CANARY-STATUS-SECRET >&2; exit 1; fi
  if [ -f "$JCODE_HOME/report" ]; then cat "$JCODE_HOME/report"; exit; fi
  if [ -f "$JCODE_HOME/auth.json" ]; then
    echo '{"providers":[{"id":"claude","status":"available","credential_source":"jcode-managed file"}]}'
  else echo '{"providers":[]}'; fi
else echo '1.5.0'; fi
`, { mode: 0o700 });
  env.PATH = bin + ":" + env.PATH;
  const run = (args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: project, env, stdin: null });
  const digest = (dir: string): string => {
    const hash = createHash("sha256");
    const walk = (path: string) => { for (const name of readdirSync(path).sort()) { const full = join(path, name), info = lstatSync(full); hash.update(full.slice(dir.length)); if (info.isDirectory()) walk(full); else hash.update(readFileSync(full)); } };
    walk(dir); return hash.digest("hex");
  };
  return { root, user, hub, own, project, env, run, digest, home: hubJcodeHomePath(hub, idFor(projectRoot(project))) };
}
const text = (result: { stdout: Buffer; stderr: Buffer }) => `${result.stdout.toString()}${result.stderr.toString()}`;
const stageJcode = (project: string, extra: Record<string, unknown> = {}) => writeFileSync(join(project, ".agenthub", "config.local.json"), JSON.stringify({ roster: { jcode: true }, jcode_mcp_allow: ["amem", "ares", "vmem"], ...extra }));

test("AC1: init creates the hub-owned home with only the hub entry plus allowed entries, sets jcode_home, and leaves the person's home byte-identical", () => {
  const f = fixture(); stageJcode(f.project);
  const before = f.digest(f.own);
  const done = f.run(["init", "--yes"]);
  expect(done.exitCode, text(done)).toBe(0);
  expect(existsSync(f.home)).toBe(true);
  const servers = JSON.parse(readFileSync(join(f.home, "mcp.json"), "utf8")).servers;
  expect(Object.keys(servers).sort()).toEqual(["agent-hub-jcode", "amem", "ares", "vmem"]); // computer-use is not allowed, so it is not copied
  expect(servers.amem).toEqual({ command: "amem", args: ["mcp"] });
  expect(existsSync(join(f.home, "auth.json"))).toBe(false); // no login, session or history is copied
  expect(readdirSync(f.home).sort()).toEqual(["mcp.json", "skills"]);
  expect(lstatSync(join(f.home, "mcp.json")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(f.project, ".agenthub", "config.local.json"), "utf8")).jcode_home).toBeUndefined(); // no login there yet: a working jcode is not switched to an unauthenticated home
  expect(text(done)).toContain("jcode_home is left unchanged");
  expect(f.digest(f.own)).toBe(before); // the person's own home is byte-identical
  expect(text(done)).toContain(`jcode login && cd '${f.project}' && ahub init`);
  expect(text(done)).toContain(`JCODE_HOME='${f.home}' jcode login`); // the complete person step
  expect(readFileSync(join(f.project, ".agenthub", "config.json"), "utf8")).not.toContain("jcode_home"); // never the tracked config
});

test("a rerun writes jcode_home once the hub-owned home holds a login, and only then", () => {
  const f = fixture(); stageJcode(f.project);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  const local = join(f.project, ".agenthub", "config.local.json");
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBeUndefined();
  const again = f.run(["init", "--yes"]);
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBeUndefined(); // still no login
  expect(text(again)).toContain("stays your own home");
  writeFileSync(join(f.home, "auth.json"), "FIXTURE-LOGIN"); // the person ran jcode login there
  const switched = f.run(["init", "--yes"]);
  expect(switched.exitCode, text(switched)).toBe(0);
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBe(f.home);
  expect(f.digest(f.own)).toBe(f.digest(f.own));
  const dry = f.run(["init", "--dry-run"]); expect(text(dry)).not.toContain("jcode_home ->"); // already switched: nothing more to write
});

test("AC1b: the hub-owned home and every instance home get the hub skill trees, and the doctor read reports them", async () => {
  const f = fixture(); stageJcode(f.project);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  writeFileSync(join(f.home, "auth.json"), "FIXTURE-LOGIN"); expect(f.run(["init", "--yes"]).exitCode).toBe(0); // logged in: the rerun points jcode_home at it
  const instance = join(f.root, "instance-home"); mkdirSync(instance);
  const config = { ...loadConfig(f.project), instances: { "jcode-two": { kind: "jcode", jcode_home: instance } } } as ReturnType<typeof loadConfig>;
  const homes = jcodeSkillHomes(config, f.env, f.user);
  expect(homes.sort()).toEqual([f.home, instance].sort());
  const lines: string[] = [];
  await installHubSkillsInJcodeHomes({ source: SOURCE, homes, yes: true, print: line => lines.push(line) });
  for (const home of homes) expect(HUB_SKILL_NAMES.every(name => existsSync(join(home, "skills", name, ".ahub-skill.json")))).toBe(true);
  expect(jcodeHomeSkillStates(homes, HUB_SKILL_NAMES).map(state => state.state)).toEqual(["installed", "installed"]);
  // A tree the person edited is reported and left alone.
  writeFileSync(join(instance, "skills", HUB_SKILL_NAMES[0], "SKILL.md"), "edited\n");
  expect(jcodeHomeSkillStates([instance], HUB_SKILL_NAMES)[0]!.state).toBe("modified");
  // The person's own home never receives them from this path.
  expect(existsSync(join(f.own, "skills"))).toBe(false);
  // Undo removes only the unmodified trees.
  await installHubSkillsInJcodeHomes({ homes: [f.home], undo: true, yes: true, print: line => lines.push(line) });
  expect(HUB_SKILL_NAMES.some(name => existsSync(join(f.home, "skills", name)))).toBe(false);
});

test("AC2: init is idempotent and reports drift", () => {
  const f = fixture(); stageJcode(f.project);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  const homeDigest = f.digest(f.home), config = readFileSync(join(f.project, ".agenthub", "config.local.json"), "utf8");
  const again = f.run(["init", "--yes"]);
  expect(again.exitCode, text(again)).toBe(0);
  expect(f.digest(f.home)).toBe(homeDigest); expect(readFileSync(join(f.project, ".agenthub", "config.local.json"), "utf8")).toBe(config);
  expect(text(again)).toContain("drift"); // no login there yet
  expect(text(again)).toContain(`JCODE_HOME='${f.home}' jcode login`);
  // An allowed server missing from the hub-owned home is named with its fix.
  const mcp = JSON.parse(readFileSync(join(f.home, "mcp.json"), "utf8")); delete mcp.servers.vmem;
  writeFileSync(join(f.home, "mcp.json"), JSON.stringify(mcp));
  const drifted = f.run(["init", "--yes"]);
  expect(text(drifted)).toContain("lacks vmem");
  expect(JSON.parse(readFileSync(join(f.home, "mcp.json"), "utf8")).servers.vmem).toBeUndefined(); // reported, never rewritten
});

test("AC2: --no-jcode-home and --dry-run write nothing for the jcode home", () => {
  const f = fixture(); stageJcode(f.project);
  const skipped = f.run(["init", "--yes", "--no-jcode-home"]);
  expect(skipped.exitCode, text(skipped)).toBe(0);
  expect(text(skipped)).toContain("this run only");
  expect(text(skipped)).toContain("later daemon start");
  expect(text(skipped)).toContain("jcode_home_auto: false in .agenthub/config.local.json");
  expect(existsSync(f.home)).toBe(false);
  expect(readFileSync(join(f.project, ".agenthub", "config.local.json"), "utf8")).not.toContain("jcode_home");
  const dry = f.run(["init", "--dry-run", "--json"]);
  expect(dry.exitCode, text(dry)).toBe(0);
  expect(existsSync(f.home)).toBe(false);
  const plan = JSON.parse(dry.stdout.toString()) as { path: string; reason: string }[];
  expect(plan.some(row => row.path === f.home)).toBe(true);
  expect(JSON.stringify(plan)).not.toContain("SECRET");
});

test("init offers nothing when jcode is neither installed nor rostered, or when jcode_home is already separate", () => {
  const f = fixture();
  const config = loadConfig(f.project);
  const base = { ...config, jcode_home: f.own, roster: {} } as ReturnType<typeof loadConfig>;
  expect(jcodeHomeApplicable(base, f.env, false, f.user)).toBe(false);
  expect(jcodeHomeApplicable(base, f.env, true, f.user)).toBe(true);
  expect(jcodeHomeApplicable({ ...base, jcode_home: join(f.root, "elsewhere") } as typeof base, f.env, true, f.user)).toBe(false);
  const alias = join(f.root, "alias"); symlinkSync(f.own, alias);
  expect(sameJcodeHome(alias, f.own)).toBe(true); // a link spelling the person's home is still the person's home
  const plan = planJcodeHomeInit({ cwd: f.project, stateDir: join(f.project, ".agenthub", "state"), bundle: "/x/server.js", hubHome: f.hub, config: { ...base, jcode_home: join(f.root, "elsewhere") } as typeof base, env: f.env, installed: true, user: f.user });
  expect(plan.plan?.home).toBe(join(f.root, "elsewhere")); // an existing separate home is kept and only checked
});

test("a tracked config.local.json is never written for jcode_home", () => {
  const f = fixture(); stageJcode(f.project);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0); writeFileSync(join(f.home, "auth.json"), "FIXTURE-LOGIN"); // the switch is the write that must be refused
  expect(hubGitSync(["add", "-f", ".agenthub/config.local.json"], { cwd: f.project, encoding: "utf8", env: f.env }).status).toBe(0);
  const done = f.run(["init", "--yes"]);
  expect(text(done)).toContain("committed to git");
  expect(done.exitCode).toBe(1);
  expect(readFileSync(join(f.project, ".agenthub", "config.local.json"), "utf8")).not.toContain("jcode_home");
});

test("the planner copies only allowed entries and names an allowed server the person's mcp.json lacks", () => {
  const f = fixture();
  const plan = planJcodeHome({ home: join(f.root, "new"), own: jcodeOwnHome({}, f.user), cwd: f.project, stateDir: "/s", bundle: "/b.js", allow: ["amem", "missing-one"] });
  expect(Object.keys(plan.servers).sort()).toEqual(["agent-hub-jcode", "amem"]);
  expect(plan.absentAllowed).toEqual(["missing-one"]);
  expect(plan.exists).toBe(false);
  expect(installSkillsInJcodeHome).toBeTypeOf("function");
});

// #2271: the preflight and the init preview read the same source-aware report as the doctor.
import { rosterPreflight } from "../src/adapters/definitions/native-cli-jcode-home-init.ts";
import { jcodeMcpReport } from "../src/adapters/definitions/native-cli-jcode-mcp.ts";

test("AC2: the init preview names a project extra a clean home would not remove, and base and instance use their own home and allowlist (#2271)", () => {
  const f = fixture(); stageJcode(f.project);
  writeFileSync(join(f.project, ".mcp.json"), JSON.stringify({ mcpServers: { "project-extra": { command: "SECRET-CMD" } } }));
  const dry = f.run(["init", "--dry-run"]);
  expect(text(dry)).toContain("a clean home would not remove: project-extra (.mcp.json)");
  expect(text(dry)).not.toContain("SECRET-CMD");
  const config = loadConfig(f.project);
  const instanceHome = join(f.root, "instance-home");
  mkdirSync(instanceHome, { recursive: true }); writeFileSync(join(instanceHome, "mcp.json"), JSON.stringify({ mcpServers: { "instance-only": {} } }));
  const withInstance = { ...config, jcode_home: f.own, instances: { extra: { kind: "jcode", jcode_home: instanceHome, jcode_mcp_allow: ["instance-only"] } } } as typeof config;
  const base = rosterPreflight("jcode", "jcode", f.project, withInstance, f.env, f.user).map(finding => finding.text).join("\n");
  const extra = rosterPreflight("extra", "jcode", f.project, withInstance, f.env, f.user).map(finding => finding.text).join("\n");
  expect(base).toContain("computer-use (mcp.json (JCODE_HOME))");
  expect(base).not.toContain("instance-only");
  expect(extra).toContain("instance-only (mcp.json (JCODE_HOME))");
  expect(extra).toContain("diagnostic preference by name only");
});

test("AC3: dry-run and the inventory leave files byte-identical and run no helper (#2271)", () => {
  const f = fixture(); stageJcode(f.project);
  const helper = join(f.root, "helper-ran"), shim = join(f.root, "bin"); mkdirSync(shim);
  writeFileSync(join(shim, "jcode"), `#!/bin/sh\ntouch ${helper}\n`, { mode: 0o755 });
  f.env.PATH = `${shim}:${f.env.PATH ?? ""}`;
  const before = [f.digest(f.own), f.digest(f.project)];
  const dry = f.run(["init", "--dry-run"]);
  expect(dry.exitCode, text(dry)).toBe(0);
  jcodeMcpReport(f.project, f.own, { allow: ["amem"] }); // the inventory entry point runs in-process and starts nothing; the CLI path above ran with the shim on PATH
  expect([f.digest(f.own), f.digest(f.project)]).toEqual(before);
  expect(existsSync(f.home)).toBe(false);
  expect(existsSync(helper)).toBe(false);
});

test("the init preview shows an unallowed helper already in an existing target home, and remediation prints no name or path (#2271 review)", () => {
  const f = fixture(); stageJcode(f.project);
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, "mcp.json"), JSON.stringify({ servers: { "agent-hub-jcode": { command: "bun" }, "leftover-helper": { command: "SECRET-CMD" } } }));
  const dry = f.run(["init", "--dry-run"]);
  expect(text(dry)).toContain("leftover-helper (mcp.json (JCODE_HOME))");
  expect(text(dry)).not.toContain("SECRET-CMD");
  writeFileSync(join(f.project, ".mcp.json"), JSON.stringify({ mcpServers: { "private/name-here": {} } }));
  const config = loadConfig(f.project);
  const findings = rosterPreflight("jcode", "jcode", f.project, { ...config, jcode_home: f.home, instances: { extra: { kind: "jcode", jcode_home: f.home, jcode_mcp_allow: [] } } } as typeof config, f.env, f.user);
  const base = findings.map(finding => `${finding.text} ${finding.fix ?? ""}`).join("\n");
  expect(base).not.toContain("private/name-here"); expect(base).not.toContain(f.project);
  expect(base).toContain("append to the existing list");
  const extra = rosterPreflight("extra", "jcode", f.project, { ...config, jcode_home: f.home, instances: { extra: { kind: "jcode", jcode_home: f.home, jcode_mcp_allow: [] } } } as typeof config, f.env, f.user).map(finding => finding.fix ?? "").join("\n");
  expect(extra).toContain("instances.extra.jcode_mcp_allow");
});

test("a new home's planned copies merge with project origins and print only bounded labels (#2271 review)", () => {
  const f = fixture();
  writeFileSync(join(f.own, "mcp.json"), JSON.stringify({ servers: { amem: { command: "amem" }, "/private/odd name": { command: "x" } } }));
  stageJcode(f.project, { jcode_mcp_allow: ["amem", "/private/odd name"] });
  writeFileSync(join(f.project, ".mcp.json"), JSON.stringify({ mcpServers: { amem: {} } }));
  const dry = text(f.run(["init", "--dry-run"]));
  expect(dry).toContain("amem (mcp.json (JCODE_HOME) + .mcp.json)");
  expect(dry).not.toContain("/private/odd name");
  expect(dry).toContain("<unsafe name>");
});

test("inventory notes stay out of the change plan, and an unsafe personal mcp.json and a raw missing name are reported safely (#2271 review)", () => {
  const f = fixture(); stageJcode(f.project, { jcode_mcp_allow: ["/private/odd name"] });
  writeFileSync(join(f.project, ".mcp.json"), JSON.stringify({ mcpServers: { "project-extra": {} } }));
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, "mcp.json"), JSON.stringify({ servers: { "agent-hub-jcode": { command: "bun" } } }));
  const json = f.run(["init", "--dry-run", "--json"]);
  const changes = JSON.parse(json.stdout.toString()) as { path: string; reason: string }[];
  expect(JSON.stringify(changes)).not.toContain("a clean home would not remove");
  expect(json.stderr.toString()).toContain("a clean home would not remove: project-extra (.mcp.json)");
  expect(JSON.stringify(changes)).not.toContain("/private/odd name");
  rmSync(f.home, { recursive: true, force: true });
  rmSync(join(f.own, "mcp.json")); symlinkSync(join(f.root, "elsewhere.json"), join(f.own, "mcp.json"));
  const unsafe = text(f.run(["init", "--dry-run"]));
  expect(unsafe).toContain("unreadable or unsafe, so nothing can be copied");
  expect(unsafe).not.toContain("nothing to copy");
});

test("#2293 init requires managed status for the selected provider and copies only provider defaults", () => {
  const f = fixture(); stageJcode(f.project);
  writeFileSync(join(f.own, "config.toml"), '[provider]\ndefault_provider="claude"\ndefault_model="claude-sonnet-4"\napi_key="CANARY-CONFIG"\n[hooks]\nstart="never"\n');
  const before = f.digest(f.own);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  const local = join(f.project, ".agenthub", "config.local.json");
  writeFileSync(join(f.home, "auth.json"), "CANARY-LOGIN");
  for (const [id, status, source] of [["claude", "expired", "jcode-managed file"], ["openai", "available", "jcode-managed file"], ["claude", "available", "trusted external file"]]) {
    writeFileSync(join(f.home, "report"), JSON.stringify({ providers: [{ id, status, credential_source: source, health: "CANARY-REPORT" }] }));
    const result = f.run(["init", "--yes"]);
    expect(text(result)).not.toContain("CANARY");
    expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBeUndefined();
  }
  rmSync(join(f.home, "report"));
  writeFileSync(join(f.home, "refuse"), "");
  expect(text(f.run(["init", "--yes"]))).not.toContain("CANARY");
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBeUndefined();
  rmSync(join(f.home, "refuse"));
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBe(f.home);
  expect(Bun.TOML.parse(readFileSync(join(f.home, "config.toml"), "utf8"))).toEqual({ provider: { default_provider: "claude", default_model: "claude-sonnet-4" } });
  expect(f.digest(f.own)).toBe(before);
});

test("#2293 machine opt-out skips home provisioning", () => {
  const f = fixture(); stageJcode(f.project, { jcode_home_auto: false });
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  expect(existsSync(f.home)).toBe(false);
});

test("#2293 model variants are preserved and an unsupported model cannot block the login check", () => {
  for (const model of ["claude-opus-4-6[1m]", "family@version+variant"]) {
    const f = fixture(); stageJcode(f.project);
    writeFileSync(join(f.own, "config.toml"), '[provider]\ndefault_provider = "claude"\ndefault_model = ' + JSON.stringify(model));
    expect(f.run(["init", "--yes"]).exitCode).toBe(0);
    const file = join(f.home, "config.toml");
    expect(Bun.TOML.parse(readFileSync(file, "utf8"))).toMatchObject({ provider: { default_model: model } });
    writeFileSync(file, '[provider]\ndefault_provider = "claude"\ndefault_model = "other model"');
    writeFileSync(join(f.home, "auth.json"), "FIXTURE-LOGIN");
    expect(f.run(["init", "--yes"]).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(f.project, ".agenthub/config.local.json"), "utf8")).jcode_home).toBe(f.home);
  }
});

test("#2293 init accepts the selected provider's home-local API key login without an OAuth store", () => {
  const f = fixture(); stageJcode(f.project);
  writeFileSync(join(f.own, "config.toml"), '[provider]\ndefault_provider="cerebras"\n');
  const before = f.digest(f.own);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  const local = join(f.project, ".agenthub", "config.local.json");
  const report = (id: string, status: string, source: string) => {
    writeFileSync(join(f.home, "report"), JSON.stringify({ providers: [
      { id, status, auth_kind: "API key", credential_source: source, health: "CANARY-REPORT" },
    ] }));
    const result = f.run(["init", "--yes"]);
    expect(result.exitCode).toBe(0);
    expect(text(result)).not.toContain("CANARY");
    return JSON.parse(readFileSync(local, "utf8")).jcode_home;
  };
  expect(report("openai", "available", "app config file")).toBeUndefined();
  expect(report("cerebras", "not_configured", "app config file")).toBeUndefined();
  expect(report("cerebras", "available", "environment variable")).toBeUndefined();
  expect(report("cerebras", "available", "app config file")).toBe(f.home);
  expect(existsSync(join(f.home, "auth.json"))).toBe(false);
  expect(f.digest(f.own)).toBe(before);
});

test("#2293 init refuses a missing explicit home without promising creation or changing the selection", () => {
  const f = fixture(), home = join(f.root, "chosen");
  stageJcode(f.project, { jcode_home: home });
  const preview = f.run(["init", "--dry-run", "--json"]);
  expect(JSON.parse(preview.stdout.toString()).some((row: { path: string }) => row.path === home)).toBe(false);
  expect(preview.stderr.toString()).toContain("Restore the configured Jcode home");
  const result = f.run(["init", "--yes"]);
  expect(result.exitCode).not.toBe(0);
  expect(text(result)).toContain("Restore the configured Jcode home");
  expect(text(result)).not.toContain(`create ${home}`);
  expect(existsSync(home)).toBe(false);
  expect(loadConfig(f.project).jcode_home).toBe(home);
});

for (const label of ["app config file", "jcode-managed file"]) test("#2293 login requires the selected home for " + label, () => {
  const f = fixture(); stageJcode(f.project);
  const local = join(f.project, ".agenthub/config.local.json");
  const report = JSON.stringify({ providers: [{ id: "claude", status: "available", credential_source: label }] });
  writeFileSync(join(f.own, "report"), report);
  f.env.JCODE_HOME = f.own;
  f.env.ANTHROPIC_API_KEY = "CANARY-ENV";
  const command = join(f.root, "fake-auth-bin/jcode");
  writeFileSync(command, `#!/bin/sh
if [ "$1 $2 $3" != "auth status --json" ]; then echo '1.5.0'; exit; fi
if [ -n "$ANTHROPIC_API_KEY" ] || [ "$HOME" != "$JCODE_HOME" ]; then echo '${report}'; exit; fi
if [ -f "$JCODE_HOME/report" ]; then cat "$JCODE_HOME/report"; else echo '{"providers":[]}'; fi
`);
  const first = f.run(["init", "--yes"]);
  expect(text(first)).toContain("login needed");
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBeUndefined();
  writeFileSync(join(f.home, "report"), report);
  expect(f.run(["init", "--yes"]).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(local, "utf8")).jcode_home).toBe(f.home);
});
