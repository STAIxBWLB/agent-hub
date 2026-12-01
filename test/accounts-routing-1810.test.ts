import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey, baseAccount, homeTag, labelForHome } from "../src/hub/accounts.ts";

test("a declared home maps to its label, anything else to default, and the key stays bare for default", () => {
  const root = mkdtempSync(join(tmpdir(), "acc-"));
  const team = join(root, "team"), other = join(root, "other");
  mkdirSync(team); mkdirSync(other);
  const accounts = { team: { kind: "claude", home: team } } as never;
  expect(labelForHome(team, "claude", accounts)).toBe("team");
  expect(labelForHome(team, "codex", accounts)).toBe("default");
  expect(labelForHome(other, "claude", accounts)).toBe("default");
  expect(labelForHome(undefined, "claude", accounts)).toBe("default");
  expect(labelForHome(team, "claude", undefined)).toBe("default");
  expect(accountKey("claude", "default")).toBe("claude");
  expect(accountKey("claude", undefined)).toBe("claude");
  expect(accountKey("claude", "team")).toBe("claude:team");
  expect(baseAccount("claude:team")).toBe("claude");
  expect(homeTag(team)).toMatch(/^[0-9a-f]{16}$/);
  expect(homeTag(team)).not.toBe(homeTag(other));
});

import { isDeclaredReading } from "../src/hub/accounts.ts";
test("a 99% bare reading from the declared home is skipped by the bare key, a default-home one is not", () => {
  const root = mkdtempSync(join(tmpdir(), "acc-"));
  const team = join(root, "team"), dflt = join(root, "dflt");
  mkdirSync(team); mkdirSync(dflt);
  const accounts = { team: { kind: "claude", home: team } } as never;
  expect(isDeclaredReading(homeTag(team), accounts, homeTag)).toBe(true);
  expect(isDeclaredReading(homeTag(dflt), accounts, homeTag)).toBe(false);
  expect(isDeclaredReading(undefined, accounts, homeTag)).toBe(false);
  expect(isDeclaredReading(homeTag(team), undefined, homeTag)).toBe(false);
});
