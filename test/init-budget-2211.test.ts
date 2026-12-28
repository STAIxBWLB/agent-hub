import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { init, planInit, ROLES_TRACKED, ROLES_UNTRACKED, specsBlock, upsertBlock } from "../src/cli/init.ts";
import { parseInitSettings } from "../src/cli/init-settings.ts";

const root = join(import.meta.dir, "..");
const read = (name: string) => readFileSync(name, "utf8");
const template = (name: string) => read(join(root, "templates", name));
const hub = template("AGENTS.block.md");
const previous = read(join(import.meta.dir, "fixtures/init-2211/previous.md"));
const render = (existing = "", body = hub) => specsBlock(upsertBlock(existing, body), true);
const size = (text: string) => Buffer.byteLength(text, "utf8");

let scratch: string;
let before: Record<string, string | undefined>;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "ahub-2211-"));
  const home = join(scratch, "home");
  mkdirSync(home);
  const env = { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", AGENTHUB_HOME: undefined };
  before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});
afterEach(() => {
  for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  rmSync(scratch, { recursive: true, force: true });
});
function project() {
  return mkdtempSync(join(scratch, "project-"));
}
function checkBudget(body: string) {
  const bytes = size(render("", body));
  if (bytes > 4608) throw new Error("default managed blocks exceed 4608 UTF-8 bytes");
  return bytes;
}

test("the default fits 4608 bytes with separators and both marker pairs, and the guard catches a single extra byte", () => {
  const bytes = checkBudget(hub);
  expect(size(previous)).toBe(7184);
  const exact = hub.trim() + "x".repeat(4608 - bytes);
  expect(checkBudget(exact)).toBe(4608);
  expect(() => checkBudget(exact + "x")).toThrow("4608 UTF-8 bytes");
  expect(() => checkBudget(exact.slice(0, -1) + "가")).toThrow("4608 UTF-8 bytes");
});

test("project and synthetic personal budgets include path headers, and oversized user text survives init", () => {
  const prefix = "한".repeat(2633) + "x";
  expect(size(prefix)).toBe(7900);
  const next = render(prefix);
  expect(size(next)).toBeLessThanOrEqual(12800);
  const headers = "<!-- From: /personal/AGENTS.md -->\n" + "가".repeat(4096) + "\n\n<!-- From: /project/AGENTS.md -->\n";
  expect(size(headers + next)).toBeLessThanOrEqual(32 * 1024);
  const dir = project(), file = join(dir, "AGENTS.md");
  const large = prefix.repeat(6);
  writeFileSync(file, large);
  init(dir);
  expect(read(file)).toBe(large + "\n\n" + render());
  expect(init(dir)).toEqual([]);
});

test("refresh replaces only the old managed ranges and preserves non-ASCII bytes across a second init", () => {
  const dir = project(), file = join(dir, "AGENTS.md");
  const prefix = "# 사용자\n\n작업 전  \r\n", between = "\n\n두 범위 사이  \r\n\n", tail = "\n\n마지막 부분  \n";
  const surround = (text: string) => prefix + text.trimEnd().replace("\n\n<!-- AGENT_HUB_SPECS:BEGIN", between + "<!-- AGENT_HUB_SPECS:BEGIN") + tail;
  const old = surround(previous);
  writeFileSync(file, old);
  expect(planInit(dir).some(change => change.path === file && change.action === "modify")).toBe(true);
  expect(read(file)).toBe(old);
  init(dir);
  expect(read(file)).toBe(surround(render()));
  expect(read(file)).toContain(between);
  expect(init(dir)).toEqual([]);
  expect(read(file)).toBe(surround(render()));
});

test("#2540 each optional guide has a UTF-8 budget including markers and the combined project fits with the release guard", () => {
  const dir = project(), file = join(dir, "AGENTS.md");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const prefix = "가".repeat(1800);
  writeFileSync(file, prefix);
  init(dir, undefined, false, true);
  let previous = read(file);
  for (const [tool, limit] of [["alean", 768], ["arev", 512]] as const) {
    init(dir, undefined, false, false, parseInitSettings([`--${tool}`]).request);
    const next = read(file);
    expect(next).toContain(template(`${tool}.block.md`).trim());
    expect(size(next) - size(previous)).toBeLessThanOrEqual(limit);
    previous = next;
  }
  expect(previous).toContain("AGENT_HUB_RELEASE_GUARD:BEGIN");
  expect(previous).toContain("AGENT_HUB_SPECS:BEGIN");
  expect(size(previous)).toBeLessThanOrEqual(12800);
});

test("the six shipped variants retain the role, profile, override, specs and guard contracts", () => {
  const research = JSON.parse(template("profiles/research.json")).agents;
  const normal = render();
  const variants = [
    ["default", normal],
    ["no-specs", upsertBlock("", hub)],
    ["research", render("", hub.trim() + "\n\n" + research)],
    ["untracked", normal.replace(ROLES_TRACKED, ROLES_UNTRACKED)],
    ["override", render("", "Local instructions.")],
    ["guard", normal + "\n<!-- AGENT_HUB_RELEASE_GUARD:BEGIN (managed by `ahub init --release-guard`) -->\n" + template("release-guard.block.md").trim() + "\n<!-- AGENT_HUB_RELEASE_GUARD:END -->\n"],
  ] as const;
  const report: Record<string, number> = {};
  for (const [name, expected] of variants) {
    const dir = project(), file = join(dir, "AGENTS.md");
    if (name === "guard") execFileSync("git", ["init", "-q"], { cwd: dir });
    if (name === "override") {
      mkdirSync(join(dir, ".agenthub"));
      writeFileSync(join(dir, ".agenthub/config.local.json"), JSON.stringify({ profile_overrides: { agents: "Local instructions." } }));
    }
    const settings = name === "no-specs" || name === "untracked" ? parseInitSettings([name === "no-specs" ? "--no-specs" : "--no-track-config"]).request : undefined;
    init(dir, name === "research" ? name : undefined, false, name === "guard", settings);
    const text = read(file);
    expect(text).toBe(expected);
    if (name === "untracked") expect(text).toContain(ROLES_UNTRACKED);
    report[name] = size(text);
    writeFileSync(file, text.replace(upsertBlock("", name === "override" ? "Local instructions." : hub).split("\n")[1]!, "previous instructions"));
    init(dir);
    expect(read(file)).toBe(expected);
    expect(init(dir)).toEqual([]);
  }
  console.log("AGENTS UTF-8 bytes", JSON.stringify(report));
});

test("the offline npm archive carries both exact templates used by the repository", () => {
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, npm_config_cache: join(scratch, "cache"), npm_config_userconfig: "/dev/null" };
  const pack = execFileSync("npm", ["pack", "--offline", "--silent", "--pack-destination", scratch], { cwd: root, env, encoding: "utf8", timeout: 15000 }).trim();
  expect(pack).toMatch(/^[a-z0-9.-]+\.tgz$/);
  const block = (name: string) => execFileSync("tar", ["-xOf", join(scratch, pack), "package/templates/" + name], { cwd: scratch, env, encoding: "utf8" });
  const shipped = block("AGENTS.block.md"), specs = block("specs.block.md");
  expect(shipped).toBe(hub);
  expect(specs).toBe(template("specs.block.md"));
  const own = read(join(root, "AGENTS.md"));
  expect(render(own, shipped)).toBe(own);
  expect(own).toContain("\n" + shipped.trim() + "\n<!-- AGENT_HUB:END -->");
  expect(own).toContain("\n" + specs.trim() + "\n<!-- AGENT_HUB_SPECS:END -->");
  expect(size(own)).toBeLessThanOrEqual(12000);
}, 20000);
