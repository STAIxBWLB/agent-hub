import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init, planInit } from "../src/cli/init.ts";
import { INIT_USAGE, parseInitSettings } from "../src/cli/init-settings.ts";
import { loadConfig } from "../src/hub/config.ts";
import { realPath } from "../src/hub/project.ts";
import { spawnMainCli } from "./helpers/cli-spawn.ts";

let root: string, cwd: string, file: string, config: string;
beforeEach(() => {
  root = realPath(mkdtempSync(join(tmpdir(), "ahub-2540-")));
  cwd = join(root, "project");
  mkdirSync(cwd);
  mkdirSync(join(root, "bin"));
  symlinkSync(Bun.which("git")!, join(root, "bin/git"));
  execFileSync("git", ["init", "-q"], { cwd });
  file = join(cwd, "AGENTS.md");
  config = join(cwd, ".agenthub/config.json");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const read = (name: string) => readFileSync(name, "utf8");
const apply = (...args: string[]) => init(cwd, undefined, false, false, parseInitSettings(args).request);
const run = (args: string[], extra = {}) => spawnMainCli(args, { cwd, env: {
  HOME: root, AGENTHUB_HOME: join(root, "hub"), AMEM_HOME: join(root, "memory"), CLAUDE_CONFIG_DIR: join(root, "claude"),
  PATH: join(root, "bin"), GIT_CONFIG_GLOBAL: "/dev/null", ...extra,
} }, 20_000);

test("#2540 defaults omit tool keys and each switch changes only its own block and shared choice", () => {
  init(cwd, undefined, false, true);
  expect(read(config)).toBe(read(join(import.meta.dir, "../templates/config.json")));
  expect(JSON.parse(read(config)).tools).toBeUndefined();
  expect(loadConfig(cwd).tools).toEqual({ alean: { enabled: false }, arev: { enabled: false } });
  const outside = "## 내 지침  \r\n" + read(file) + "\n    literal  \r\n\r\n";
  writeFileSync(file, outside);
  apply("--alean");
  const one = read(file);
  expect(one.startsWith(outside)).toBe(true);
  expect(one).toContain("AGENT_HUB_ALEAN:BEGIN");
  expect(one).not.toContain("AGENT_HUB_AREV:");
  expect(JSON.parse(read(config)).tools).toEqual({ alean: { enabled: true } });
  apply("--arev");
  expect(read(file).startsWith(one)).toBe(true);
  expect(read(file)).toContain("AGENT_HUB_AREV:BEGIN");
  expect(apply("--arev", "--alean")).toEqual([]);
  expect(planInit(cwd)).toEqual([]);
  apply("--no-alean");
  expect(read(file)).not.toContain("AGENT_HUB_ALEAN:");
  expect(read(file)).toContain("AGENT_HUB_AREV:BEGIN");
  expect(loadConfig(cwd).tools).toEqual({ alean: { enabled: false }, arev: { enabled: true } });
  apply("--no-arev");
  expect(read(file)).toBe(outside);
  expect(planInit(cwd)).toEqual([]);
});

test("#2540 adding and removing a guide preserves an unterminated final line", () => {
  apply();
  const outside = read(file) + "\nKeep trailing spaces  ";
  writeFileSync(file, outside);
  apply("--arev");
  apply("--no-arev");
  expect(read(file)).toBe(outside);
});

test("#2540 refuse incomplete or overlapping ranges before any write, even when disabling", () => {
  for (const marker of ["<!-- AGENT_HUB_ALEAN:BEGIN -->", "<!-- AGENT_HUB_AREV:END -->",
    "<!-- AGENT_HUB_AREV:BEGIN -->\n<!-- AGENT_HUB_ALEAN:BEGIN -->\n<!-- AGENT_HUB_AREV:END -->\n<!-- AGENT_HUB_ALEAN:END -->"]) {
    writeFileSync(file, marker);
    expect(() => apply("--no-arev", "--alean")).toThrow("nothing was written");
    expect(read(file)).toBe(marker);
    expect(readdirSync(cwd).sort()).toEqual([".git", "AGENTS.md"]);
  }
});

test("#2540 bad switches are refused, and local choice of one tool preserves the shared sibling", () => {
  expect(() => parseInitSettings(["--arev", "--no-arev"])).toThrow();
  apply("--alean");
  writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({ tools: { arev: { enabled: true } } }));
  expect(loadConfig(cwd).tools).toEqual({ alean: { enabled: true }, arev: { enabled: true } });
  apply();
  expect(read(file)).toContain("AGENT_HUB_AREV:BEGIN");
  const before = read(file);
  writeFileSync(config, JSON.stringify({ tools: { alean: { enabled: "yes" } } }));
  expect(() => loadConfig(cwd)).toThrow("tools.alean.enabled");
  expect(() => apply()).toThrow("tools.alean.enabled");
  expect(read(file)).toBe(before);
});

test("#2540 peer preview shows both settings and AGENTS.md without prompting or writing. Absent tools only produce advice", async () => {
  const flags = ["--alean", "--arev"];
  const dry = await run(["init", ...flags, "--dry-run", "--json"], { AGENTHUB_PEER_ID: "codex" });
  expect(dry.code, dry.stderr).toBe(0);
  const preview = JSON.parse(dry.stdout);
  expect(preview.settings).toEqual(["alean", "arev"].map(tool => ({ key: `tools.${tool}.enabled`, file: "config.json", to: true })));
  expect(preview.changes).toContainEqual(expect.objectContaining({ path: file, action: "create" }));
  expect(existsSync(file)).toBe(false);
  expect(existsSync(config)).toBe(false);
  const result = await run(["init", ...flags, "--yes"]);
  expect(result.code, result.stderr).toBe(0);
  const help = await run(["init", "--help"]);
  for (const tool of ["alean", "arev"]) {
    expect(result.stderr).toContain(`asuite install ${tool}`);
    expect(read(file)).toContain(`AGENT_HUB_${tool.toUpperCase()}:BEGIN`);
    expect(help.stdout).toContain(`--no-${tool}`);
    expect(INIT_USAGE).toContain(`--${tool}|--no-${tool}`);
  }
  expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
  expect(readdirSync(join(root, "bin"))).toEqual(["git"]);
}, 60_000);

test("#2540 doctor is quiet by default, reports stale guidance and init repairs it in place", async () => {
  apply();
  const doctor = async () => (await run(["doctor", "--json"])).stdout;
  expect(await doctor()).toContain("AGENTS.md managed block matches");
  apply("--arev");
  const current = read(file);
  writeFileSync(file, current.replace("arev run", "stale command"));
  expect(await doctor()).toContain("managed block in AGENTS.md differs");
  apply();
  expect(read(file)).toBe(current);
}, 60_000);

const localConfig = () => join(cwd, ".agenthub/config.local.json");
const guideFiles = () => [file, config, localConfig(), join(cwd, ".gitignore")].map(read);

for (const tool of ["alean", "arev"]) for (const enabled of [true, false]) {
  const flag = enabled ? "--no-" + tool : "--" + tool;
  test(`#2540 ${flag} refuses an opposite local value before writing or previewing`, () => {
    apply(enabled ? "--" + tool : "--no-" + tool);
    writeFileSync(localConfig(), JSON.stringify({ tools: { [tool]: { enabled } } }));
    const before = guideFiles();
    const request = parseInitSettings([flag]).request;
    for (const attempt of [() => planInit(cwd, undefined, false, false, request), () => apply(flag)]) {
      expect(attempt).toThrow(`tools.${tool}.enabled`);
      expect(guideFiles()).toEqual(before);
    }
  });
}

test("#2540 init apply and both dry runs explain a local conflict without changing files", async () => {
  apply("--alean");
  writeFileSync(localConfig(), JSON.stringify({ tools: { alean: { enabled: true } } }));
  const before = guideFiles();
  for (const flags of [["--dry-run"], ["--dry-run", "--json"], ["--yes"]]) {
    const result = await run(["init", "--no-alean", "--arev", ...flags]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("tools.alean.enabled");
    expect(result.stderr).toContain(".agenthub/config.local.json");
    expect(result.stderr).toMatch(/change or remove.*run ahub init again.*nothing was written/i);
    expect(guideFiles()).toEqual(before);
  }
}, 20_000);

test("#2540 equal local values and omitted sibling keys allow a stable refresh", () => {
  apply("--arev");
  writeFileSync(localConfig(), JSON.stringify({ tools: { alean: { enabled: true }, arev: {} } }));
  apply("--alean", "--no-arev");
  expect(read(file)).toContain("AGENT_HUB_ALEAN:BEGIN");
  expect(read(file)).not.toContain("AGENT_HUB_AREV:");
  expect(apply()).toEqual([]);
  writeFileSync(localConfig(), JSON.stringify({ tools: { arev: { enabled: false } } }));
  apply("--no-alean", "--no-arev");
  expect(read(file)).not.toContain("AGENT_HUB_ALEAN:");
  expect(apply()).toEqual([]);
});

for (const name of ["config.json", "config.local.json"]) {
  test(`#2540 invalid guide values in ${name} name the file and repair step before writes`, () => {
    apply();
    writeFileSync(localConfig(), "{}");
    writeFileSync(join(cwd, ".agenthub", name), JSON.stringify({ tools: { arev: { enabled: "yes" } } }));
    const before = guideFiles();
    for (const attempt of [() => planInit(cwd), () => apply()]) {
      expect(attempt).toThrow(`.agenthub/${name}`);
      expect(attempt).toThrow("tools.arev.enabled: must be a boolean");
      expect(attempt).toThrow("fix it in your editor, then run ahub init again; nothing was written");
      expect(guideFiles()).toEqual(before);
    }
  });
}
