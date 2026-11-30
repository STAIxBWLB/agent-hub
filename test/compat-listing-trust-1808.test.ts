import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessVersion, readTrust, trustFile, writeTrust } from "../src/adapters/compat.ts";
import { acpManifest, codexSkillsManifest, listable, NATIVE_PINS } from "../src/adapters/native-capabilities.ts";

// #1808, OPEN QUESTION for the person: does a trusted CLI version list capabilities? Until it is answered, only the exact C0 versions list, whatever the trust record says.
// These expectations are the interim answer and may be reversed by the ruling.
const UNTESTED = { "kimi-capabilities": "9.9.9", "qwen-capabilities": "9.9.8", "codex-capabilities": "9.9.7" } as const;
let home: string;
const previous = process.env.AGENTHUB_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "listing-trust-1808-"));
  process.env.AGENTHUB_HOME = home;
  for (const [id, version] of Object.entries(UNTESTED)) writeTrust(id as keyof typeof UNTESTED, version, false, trustFile());
});
afterAll(() => { if (previous === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previous; rmSync(home, { recursive: true, force: true }); });

const commands = { availableCommands: [{ name: "skill:review", description: "d", _meta: { source: "skill-dir-command" } }] };
const codexAnswer = { data: [{ skills: [{ name: "s", enabled: true, shortDescription: "d" }] }] };

test("the isolated trust record is read, and the default assessment trusts those versions", () => {
  expect(readTrust().map(entry => entry.version).sort()).toEqual(["9.9.7", "9.9.8", "9.9.9"]);
  for (const [id, version] of Object.entries(UNTESTED)) expect(assessVersion(id as keyof typeof UNTESTED, version)).toMatchObject({ ok: true, state: "trusted" });
});

test("kimi: a trusted untested version lists nothing and the probed version lists", () => {
  expect(acpManifest(NATIVE_PINS.kimi.agent, UNTESTED["kimi-capabilities"], commands, 1).capabilities).toEqual([]);
  expect(acpManifest(NATIVE_PINS.kimi.agent, NATIVE_PINS.kimi.version, { availableCommands: [{ name: "skill:review", description: "d" }] }, 1).capabilities).toHaveLength(1);
});

test("qwen: a trusted untested version lists nothing and the probed version lists", () => {
  expect(acpManifest(NATIVE_PINS.qwen.agent, UNTESTED["qwen-capabilities"], commands, 1).capabilities).toEqual([]);
  expect(acpManifest(NATIVE_PINS.qwen.agent, NATIVE_PINS.qwen.version, commands, 1).capabilities).toHaveLength(1);
});

test("codex: a trusted untested version lists nothing and the probed version lists", () => {
  expect(codexSkillsManifest(UNTESTED["codex-capabilities"], codexAnswer, 1).capabilities).toEqual([]);
  expect(codexSkillsManifest(NATIVE_PINS.codex.version, codexAnswer, 1).capabilities).toHaveLength(1);
});

test("listable ignores the trust record for all three ids", () => {
  for (const [id, version] of Object.entries(UNTESTED)) expect(listable(id as keyof typeof UNTESTED, version)).toBe(false);
});
