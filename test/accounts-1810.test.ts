import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAccounts } from "../src/hub/accounts.ts";
import { loadConfig } from "../src/hub/config.ts";
import { hubGitSync } from "../src/hub/git.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function scratch() {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-accounts-1810-")));
  roots.push(root);
  const homes = (...names: string[]) => names.map(name => { const home = join(root, name); mkdirSync(home); return home; });
  return { root, homes };
}

test("#1810 T1 readAccounts accepts declared labels with existing, distinct homes and names the label, never the path, when it refuses", () => {
  const { root, homes } = scratch();
  const [team, personal, codex] = homes("team", "personal", "codex-home");
  const accounts = readAccounts({ team: { kind: "claude", home: team! }, personal: { kind: "claude", home: personal! }, "personal-codex": { kind: "codex", home: codex! } });
  expect(Object.keys(accounts)).toEqual(["team", "personal", "personal-codex"]);
  expect(accounts.team).toEqual({ kind: "claude", home: team! });
  expect(readAccounts(undefined)).toEqual({});
  const refused = (raw: unknown): string => { try { readAccounts(raw); } catch (error) { return (error as Error).message; } return ""; };
  const message = (raw: unknown, needle: string) => { const text = refused(raw); expect(text).toContain(needle); expect(text).not.toContain(root); return text; };
  message({ default: { kind: "claude", home: team! } }, "not \"default\"");
  message({ "Bad Label": { kind: "claude", home: team! } }, "lowercase word");
  message({ a: { kind: "kimi", home: team! } }, "must be one of claude, codex");
  message({ a: { kind: "claude", home: "relative/path" } }, "absolute");
  message({ a: { kind: "claude", home: join(root, "missing") } }, "not an existing directory");
  message({ a: { kind: "claude", home: team!, email: "x@y" } }, "only kind and home");
  message({ a: { kind: "claude", home: team! }, b: { kind: "claude", home: team! } }, "same directory as accounts.a");
  const link = join(root, "link"); symlinkSync(team!, link);
  message({ a: { kind: "claude", home: team! }, b: { kind: "claude", home: link } }, "same directory");
  const inner = join(team!, "inner"); mkdirSync(inner);
  message({ a: { kind: "claude", home: team! }, b: { kind: "claude", home: inner } }, "nested");
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => { const home = join(root, `many-${i}`); mkdirSync(home); return [`m${i}`, { kind: "claude", home }]; }));
  message(many, "at most 8 claude accounts");
  expect(refused([])).toContain("plain own-data object");
});

test("#1810 AC1 a project without accounts loads exactly as before, and declared accounts come only from config.local.json", () => {
  const { root, homes } = scratch();
  const project = join(root, "project"); mkdirSync(project);
  expect(hubGitSync(["init", "-q", project], { encoding: "utf8" }).status).toBe(0);
  const [team] = homes("team");
  expect(loadConfig(project).accounts).toBeUndefined();
  mkdirSync(join(project, ".agenthub"));
  // a tracked config.json may not declare accounts: the key is dropped and a notice is recorded elsewhere, never honoured
  writeFileSync(join(project, ".agenthub/config.json"), JSON.stringify({ accounts: { team: { kind: "claude", home: team! } } }));
  expect(loadConfig(project).accounts).toBeUndefined();
  writeFileSync(join(project, ".agenthub/config.local.json"), JSON.stringify({ accounts: { team: { kind: "claude", home: team! } } }));
  expect(loadConfig(project).accounts).toEqual({ team: { kind: "claude", home: team! } });
  writeFileSync(join(project, ".agenthub/config.local.json"), JSON.stringify({ accounts: { team: { kind: "claude", home: join(root, "nope") } } }));
  expect(() => loadConfig(project)).toThrow("not an existing directory");
});
