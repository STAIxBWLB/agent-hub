import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addonState, detectTooling } from "../src/hub/tooling.ts";

// #2218: `lean` is a recorded add-on: the alean plugin or the first alean on PATH that answers `alean <version>`.

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (n: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), `ahub-lean-${n}-`))); dirs.push(d); return d; };
const home = (plugin: boolean) => {
  const h = temp("home");
  mkdirSync(join(h, ".claude", "plugins"), { recursive: true });
  writeFileSync(join(h, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: plugin ? { "alean@agent-lean": true } : {} }));
  writeFileSync(join(h, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "alean@agent-lean": [{ scope: "user", version: "0.3.1" }] } }));
  return h;
};
const bin = (out: string) => { const d = temp("bin"); writeFileSync(join(d, "alean"), `#!/bin/sh\necho '${out}'\n`); chmodSync(join(d, "alean"), 0o755); return d; };

test("plugin enabled gives lean with the inventory version", async () => {
  expect(await detectTooling("claude", { env: {}, home: home(true), path: "" })).toEqual([{ name: "lean", version: "0.3.1" }]);
});
test("binary on PATH only gives lean with the version it reports", async () => {
  expect(await detectTooling("pi", { env: {}, home: home(false), path: bin("alean 1.2.3") })).toEqual([{ name: "lean", version: "1.2.3" }]);
});
test("a program named alean that answers something else is not lean", async () => {
  expect(await detectTooling("pi", { env: {}, home: home(false), path: bin("something else 9") })).toEqual([]);
});
test("neither is off when every fingerprint is known", async () => {
  expect(addonState("lean", [await detectTooling("pi", { env: {}, home: home(false), path: "" })])).toBe("off");
});
