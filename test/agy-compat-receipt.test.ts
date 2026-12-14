import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COMPAT, assessVersion } from "../src/adapters/compat.ts";
import { agyVersionGate } from "../src/adapters/agy/entry.ts";

// #843 AC5: agy 1.4.7 is receipt-verified, and the receipt names every leg it repeated.
test("agy 1.4.7 is receipt-verified next to 1.4.2, and other 1.4.x patches stay unverified (#843 AC5)", () => {
  expect(COMPAT.agy.verified).toEqual(["1.4.2", "1.4.7", "1.4.12", "1.5.3", "1.5.21", "1.5.24", "1.5.25", "1.5.27", "1.5.30"]); // #888 added 1.4.12
  expect(COMPAT.agy.line).toEqual({ min: "1.4.0", below: "1.5.0" });
  for (const version of ["1.4.2", "1.4.7"]) expect(assessVersion("agy", version, []), version).toMatchObject({ ok: true, state: "verified", version });
  for (const version of ["1.4.3", "1.4.8", "1.4.0"]) expect(assessVersion("agy", version, []), version).toMatchObject({ ok: true, state: "in-line" });
  for (const version of ["1.5.0", "1.3.9", "2.0.0"]) expect(assessVersion("agy", version, []).ok, version).toBe(false);
  // The launcher gate: a verified version launches without a warning, an unverified patch with one.
  expect(agyVersionGate("1.4.7\n")).toEqual({ ok: true });
  const patch = agyVersionGate("1.4.8\n");
  expect(patch.ok).toBe(true); expect(patch.ok && patch.message).toContain("agy 1.4.8");
});

test("the agy 1.4.7 receipt records the exact binary, the isolation and every repeated leg (#843 AC5)", () => {
  const receipt = readFileSync(join(import.meta.dir, "../docs/verification/2026-10-26-agy-1.4.7.md"), "utf8");
  expect(receipt).toMatch(/[0-9a-f]{64}/); // the exact binary: agy self-updates
  for (const leg of ["--acp", "--new", "agy mcp list", "hub_inbox", "SessionStart", "PreToolUse", "PostToolUse", "Stop", "read_file", "call_mcp_tool", "Normal close", "Not verified", "ahub agy"]) expect(receipt, leg).toContain(leg);
  expect(receipt).toContain("No real account"); // account-free: a leg that needs an account is named, never faked
});

// #888: 1.4.12 joins verified only with the launcher-driven nonce leg; the #681 producer bypassed the launch slot.
test("agy 1.4.12 is receipt-verified with a launcher-driven nonce leg (#888)", () => {
  expect(COMPAT.agy.verified).toEqual(["1.4.2", "1.4.7", "1.4.12", "1.5.3", "1.5.21", "1.5.24", "1.5.25", "1.5.27", "1.5.30"]);
  expect(assessVersion("agy", "1.4.12", [])).toMatchObject({ ok: true, state: "verified", version: "1.4.12" });
  for (const version of ["1.4.11", "1.4.13"]) expect(assessVersion("agy", version, []), version).toMatchObject({ ok: true, state: "in-line" });
  expect(assessVersion("agy", "1.5.0", []).ok).toBe(false);
  expect(agyVersionGate("1.4.12\n")).toEqual({ ok: true });
  const receipt = readFileSync(join(import.meta.dir, "../docs/verification/2026-11-03-agy-1.4.12-launcher-nonce.md"), "utf8");
  expect(receipt).toMatch(/[0-9a-f]{64}/);
  for (const leg of ["ahub --live-test --project", "native_hook_launch", "AGY_CLI_DISABLE_AUTO_UPDATE=1", "Seatbelt", "nonceInModelRequest: true", "Not verified", "No account"]) expect(receipt, leg).toContain(leg);
});


test("agy 1.5.3 is exactly receipt-verified without widening the 1.4.x line (#843)", () => {
  expect(assessVersion("agy", "1.5.3", [])).toEqual({ ok: true, state: "verified", version: "1.5.3" });
  expect(agyVersionGate("1.5.3\n")).toEqual({ ok: true });
  expect(COMPAT.agy.line).toEqual({ min: "1.4.0", below: "1.5.0" });
  for (const version of ["1.5.0", "1.5.2", "1.5.4", "1.6.0"]) expect(assessVersion("agy", version, []).ok, version).toBe(false);
  expect(COMPAT.agy.receipt).toBe("docs/verification/2026-12-15-agy-1.5.30.md"); // #1268 moved the pointer to the newest receipt; the 1.5.3 receipt is still read below
  expect(COMPAT.agy.trustNote).toContain("1.5.3");
  const receipt = readFileSync(join(import.meta.dir, "../docs/verification/2026-11-08-agy-1.5.3.md"), "utf8");
  for (const leg of ["CLI surface: passed", "Synthetic plugin MCP and hooks: passed", "normalExit: true", "nonceAfterInbox: true", "AGY_CLI_DISABLE_AUTO_UPDATE=1", "Seatbelt", "No real account", "1.5.2", "1.5.4"]) expect(receipt, leg).toContain(leg);
});

test("agy 1.5.21 is exactly receipt-verified with the three new provider declarations gated (#843)", () => {
  expect(assessVersion("agy", "1.5.21", [])).toEqual({ ok: true, state: "verified", version: "1.5.21" });
  expect(agyVersionGate("1.5.21\n")).toEqual({ ok: true });
  for (const version of ["1.5.20", "1.5.22", "1.5.2"]) expect(assessVersion("agy", version, []).ok, version).toBe(false);
  expect(COMPAT.agy.trustNote).toContain("1.5.21");
  const receipt = readFileSync(join(import.meta.dir, "../docs/verification/2026-12-02-agy-1.5.21.md"), "utf8");
  expect(receipt).toContain("fcfb9a1f8858539d5614be91dd7466becaeeb7df48ef046c6bfa13594478c905");
  for (const leg of ["CLI surface", "Permission leg for the new functions", "run_workflow", "swarm", "update_steps", "no file change", "normal exit", "nonce read back", "AGY_CLI_DISABLE_AUTO_UPDATE=1", "Seatbelt", "No real account".replace("No real account", "Real accounts"), "originals.json"]) expect(receipt, leg).toContain(leg);
});
