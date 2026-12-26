import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { autonomyHomeStatus } from "../src/cli/autonomy-homes.ts";
import { installClaudeProfileHook, checkClaudeProfileHook } from "../src/cli/claude-profile-hook.ts";
import type { ClaudeHomeProbe } from "../src/cli/claude-homes.ts";
import type { Registry } from "../src/hub/registry.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const registry = { list: () => [] } as unknown as Registry;
const packageRoot = resolve(import.meta.dir, "..");

function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "doctor-2566-"))); roots.push(root);
  const home = join(root, "user"), selected = join(root, "selected"), fallback = join(home, ".claude");
  for (const dir of [home, selected, fallback]) mkdirSync(dir, { mode: 0o700 });
  return { root, home, selected, fallback, env: { HOME: home, CLAUDE_CONFIG_DIR: selected } };
}

test("#2566 instruction diagnostics name each absent, stale or duplicate event without executing or repairing settings", () => {
  const f = fixture(), options = { instruction: true };
  const home = { path: f.selected, exists: true, sources: ["environment" as const] };
  const file = join(f.selected, "settings.json");
  expect(installClaudeProfileHook(home, options).state).toBe("installed");
  const original = JSON.parse(readFileSync(file, "utf8")), marker = join(f.root, "unexpected");
  for (const event of ["UserPromptSubmit", "Stop"]) {
    const entry = original.hooks[event][0];
    for (const hooks of [[], [entry, entry], [{ hooks: [{ type: "command", command: "touch " + marker }] }]]) {
      writeFileSync(file, JSON.stringify({ hooks: { ...original.hooks, [event]: hooks } }));
      const before = readFileSync(file, "utf8");
      const result = checkClaudeProfileHook(home, options);
      expect(result.state).toBe("missing");
      expect(result.reason).toContain(event);
      expect(result.reason).not.toContain(event === "Stop" ? "UserPromptSubmit" : "Stop");
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(existsSync(marker)).toBe(false);
    }
  }
});

test("#2566 doctor checks instruction events in both homes when the plugin probe exceeds its deadline", async () => {
  const f = fixture();
  for (const path of [f.selected, f.fallback]) {
    const home = { path, exists: true, sources: ["environment" as const] };
    expect(installClaudeProfileHook(home).state).toBe("installed");
  }
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const probe: ClaudeHomeProbe = () => { clock.mockReturnValue(7000); return { status: 0, stdout: "[]" }; };
  const status = await autonomyHomeStatus(registry, f.home, f.env, packageRoot, probe, { instruction: true })
    .finally(() => clock.mockRestore());
  expect(status.complete).toBe(false);
  expect(status.homes[1]?.plugin).toMatchObject({ state: "unknown", reason: expect.stringContaining("time bound") });
  expect(status.homes).toHaveLength(2);
  for (const row of status.homes) {
    expect(row.hook.state).toBe("missing");
    expect(row.hook.reason).toContain("UserPromptSubmit");
    expect(row.hook.reason).toContain("Stop");
  }
});
