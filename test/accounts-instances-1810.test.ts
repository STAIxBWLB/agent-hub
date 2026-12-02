import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstanceRoleConfig } from "../src/hub/instance-config.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(local: Record<string, unknown>) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-accounts-instances-")));
  roots.push(root);
  expect(hubGitSync(["init", "-q", root], { encoding: "utf8" }).status).toBe(0);
  mkdirSync(join(root, ".agenthub"));
  const home = (name: string) => { const path = join(root, name); mkdirSync(path); return path; };
  writeFileSync(join(root, ".agenthub", "config.json"), '{"memory":{"enabled":false}}\n');
  return { root, home, write: (extra: Record<string, unknown>) => writeFileSync(join(root, ".agenthub", "config.local.json"), JSON.stringify({ ...local, ...extra })) };
}

const message = (fn: () => unknown): string => { try { fn(); } catch (error) { return (error as Error).message; } return ""; };

test("#1810 AC3 two instances of one kind keep their own declared account, and an undeclared or other-kind account is refused at load without a path", () => {
  const p = project({});
  const claudeA = p.home("claude-a-home"), claudeB = p.home("claude-b-home"), codexHome = p.home("codex-home");
  const accounts = { alpha: { kind: "codex", home: codexHome }, beta: { kind: "codex", home: claudeB }, team: { kind: "claude", home: claudeA } };
  p.write({ accounts, instances: {
    "codex-one": { kind: "codex", account: "alpha", start_mode: "headless" },
    "codex-two": { kind: "codex", account: "beta", start_mode: "headless" },
    "codex-plain": { kind: "codex", start_mode: "headless" },
  } });
  const loaded = readInstanceRoleConfig(p.root);
  expect(loaded.instances?.["codex-one"]?.account).toBe("alpha");
  expect(loaded.instances?.["codex-two"]?.account).toBe("beta");
  expect(loaded.instances?.["codex-plain"]?.account).toBeUndefined();

  p.write({ accounts, instances: { "codex-one": { kind: "codex", account: "ghost", start_mode: "headless" } } });
  const undeclared = message(() => readInstanceRoleConfig(p.root));
  expect(undeclared).toContain('"ghost" is not a declared account');
  p.write({ accounts, instances: { "codex-one": { kind: "codex", account: "team", start_mode: "headless" } } });
  const wrongKind = message(() => readInstanceRoleConfig(p.root));
  expect(wrongKind).toContain("another kind");
  for (const text of [undeclared, wrongKind]) { expect(text).not.toContain(p.root); expect(text).not.toContain("-home"); }
  // A kind with no native home variable takes no account.
  p.write({ accounts, instances: { "kimi-one": { kind: "kimi", account: "alpha", start_mode: "headless" } } });
  expect(message(() => readInstanceRoleConfig(p.root))).toContain("unsupported field");
});
