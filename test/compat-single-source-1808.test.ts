import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { COMPAT } from "../src/adapters/compat.ts";
import { NATIVE_PINS } from "../src/adapters/native-capabilities.ts";
import { treeVersionConstants, versionConstants } from "../scripts/check-compat-single-source.ts";

// #1808 AC1: no file other than compat.ts holds a native CLI version constant. The check's reach is whole-semver string literals in src/ (see the script header).
const ROOT = resolve(import.meta.dir, "..");

test("AC1: no file other than compat.ts holds a native CLI version constant on the tree", () => {
  expect(treeVersionConstants(ROOT).map(item => `${item.file}:${item.line} ${item.symbol} ${item.value}`)).toEqual([]);
});

test("AC1: the check fails on a planted constant in a plain, template and array form, and passes inside compat.ts and the conformance fakes", () => {
  expect(versionConstants("src/adapters/x.ts", 'export const PIN = "2.3.2";\n').map(item => [item.symbol, item.value])).toEqual([["PIN", "2.3.2"]]);
  expect(versionConstants("src/hub/y.ts", "const t = { kimi: { version: `0.26.1` } };\n")).toHaveLength(1);
  expect(versionConstants("src/hub/z.ts", 'function f() { return ["0.166.0"].includes(v); }\n')).toHaveLength(1);
  expect(versionConstants("src/adapters/compat.ts", 'export const PIN = "2.3.2";\n')).toEqual([]);
  expect(versionConstants("src/adapters/conformance/fakes/k.ts", 'console.log("2.3.2");\n')).toEqual([]);
  // A literal that is not a whole semver is out of the stated reach: prose and help text are not constants.
  expect(versionConstants("src/hub/w.ts", 'const text = "needs kimi 2.3.2 or newer";\n')).toEqual([]);
});

test("a classified non-CLI constant passes only at its exact file, symbol and value", () => {
  expect(versionConstants("src/rooms/crypto.ts", 'export const ROOM_MIN_BUN_VERSION = "1.4.2";\n')).toEqual([]);
  expect(versionConstants("src/rooms/crypto.ts", 'export const ROOM_MIN_BUN_VERSION = "2.3.2";\n')).toHaveLength(1);
  expect(versionConstants("src/rooms/other.ts", 'export const ROOM_MIN_BUN_VERSION = "1.4.2";\n')).toHaveLength(1);
});

test("the capability listings read their probed versions from the COMPAT entries", () => {
  expect(NATIVE_PINS.kimi.version).toBe(COMPAT["kimi-capabilities"].verified[0]);
  expect(NATIVE_PINS.qwen.version).toBe(COMPAT["qwen-capabilities"].verified[0]);
  expect(NATIVE_PINS.codex.version).toBe(COMPAT["codex-capabilities"].verified[0]);
  expect([NATIVE_PINS.kimi.version, NATIVE_PINS.qwen.version, NATIVE_PINS.codex.version]).toEqual(["2.3.2", "0.26.1", "0.166.0"]);
});
