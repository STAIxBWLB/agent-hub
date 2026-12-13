import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAutonomyDefaults } from "../src/hub/autonomy-defaults.ts";
import { readMachineActionPolicyDefault, writeMachineActionPolicyDefault } from "../src/hub/action-policy-defaults.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ahub-action-policy-default-")); roots.push(root);
  const home = join(root, "hub"), project = join(root, "project");
  mkdirSync(home, { mode: 0o700 }); mkdirSync(project);
  return { root, home, project, roots: [project] };
}
function privateFile(path: string, text: string) { writeFileSync(path, text, { mode: 0o600 }); chmodSync(path, 0o600); }

test("missing, false, true and unset choices keep a fail-closed shipped fallback", () => {
  const p = fixture();
  const missing = readMachineActionPolicyDefault(p.home, p.roots);
  expect(missing).toMatchObject({ enabled: true, source: "unset", fingerprint: "absent" });

  writeMachineActionPolicyDefault(p.home, false, missing.fingerprint, p.roots);
  const disabled = readMachineActionPolicyDefault(p.home, p.roots);
  expect(disabled).toMatchObject({ enabled: false, source: "machine" });
  expect(statSync(join(p.home, "action-policy-default.json")).mode & 0o777).toBe(0o600);

  writeMachineActionPolicyDefault(p.home, true, disabled.fingerprint, p.roots);
  const enabled = readMachineActionPolicyDefault(p.home, p.roots);
  expect(enabled).toMatchObject({ enabled: true, source: "machine" });

  writeMachineActionPolicyDefault(p.home, undefined, enabled.fingerprint, p.roots);
  expect(readMachineActionPolicyDefault(p.home, p.roots)).toMatchObject({ enabled: true, source: "unset" });
  expect(JSON.parse(readFileSync(join(p.home, "action-policy-default.json"), "utf8"))).toEqual({ schema: 1, enabled: null });
});

test("the action-policy sidecar leaves the established defaults file byte-for-byte readable", () => {
  const p = fixture(), defaults = join(p.home, "defaults.json"), bytes = '{\n  "schema": 1,\n  "autonomy": true,\n  "research": { "enabled": true }\n}\n';
  privateFile(defaults, bytes);
  const before = readAutonomyDefaults(p.home, p.roots);
  expect(before).toMatchObject({ enabled: true, researchEnabled: true });
  const absent = readMachineActionPolicyDefault(p.home, p.roots);
  writeMachineActionPolicyDefault(p.home, false, absent.fingerprint, p.roots);
  expect(readFileSync(defaults, "utf8")).toBe(bytes);
  expect(readAutonomyDefaults(p.home, p.roots)).toMatchObject({ enabled: true, researchEnabled: true });
});

test("invalid, linked, out-of-root and stale preferences fail closed without being overwritten", () => {
  const p = fixture(), file = join(p.home, "action-policy-default.json");
  privateFile(file, '{"schema":1,"enabled":"false"}\n');
  const invalid = readMachineActionPolicyDefault(p.home, p.roots);
  expect(invalid).toMatchObject({ enabled: true, source: "untrusted" });
  const invalidBytes = readFileSync(file, "utf8");
  expect(() => writeMachineActionPolicyDefault(p.home, false, invalid.fingerprint, p.roots)).toThrow("unsafe or changed");
  expect(readFileSync(file, "utf8")).toBe(invalidBytes);

  rmSync(file);
  const absent = readMachineActionPolicyDefault(p.home, p.roots);
  writeMachineActionPolicyDefault(p.home, false, absent.fingerprint, p.roots);
  const current = readMachineActionPolicyDefault(p.home, p.roots);
  expect(() => writeMachineActionPolicyDefault(p.home, true, absent.fingerprint, p.roots)).toThrow("unsafe or changed");
  expect(readMachineActionPolicyDefault(p.home, p.roots).enabled).toBe(false);
  expect(current.fingerprint).not.toBe(absent.fingerprint);

  const target = join(p.root, "outside.json");
  privateFile(target, '{"schema":1,"enabled":false}\n');
  rmSync(file); symlinkSync(target, file);
  expect(readMachineActionPolicyDefault(p.home, p.roots)).toMatchObject({ enabled: true, source: "untrusted" });

  const inside = join(p.project, ".agenthub-home"); mkdirSync(inside);
  expect(readMachineActionPolicyDefault(inside, p.roots)).toMatchObject({ enabled: true, source: "untrusted" });
});
