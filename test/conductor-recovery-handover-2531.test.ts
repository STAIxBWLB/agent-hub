import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preflightConductorRecovery } from "../src/cli/conductor-recovery.ts";
import type { UpgradePlan } from "../src/cli/upgrade.ts";
import { realPath } from "../src/hub/project.ts";
import { authorizeConductorRecovery, issueConductorRecoveryAuthority, type ConductorRecoveryBinding } from "../src/hub/recovery-authority.ts";
import { recoveryDenial } from "../src/hub/recovery-refusal.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(): ConductorRecoveryBinding {
  const root = realPath(mkdtempSync(join(tmpdir(), "recovery-proof-")));
  roots.push(root);
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  return {
    schema: 1, kind: "upgrade", peer: "claude", operationId: crypto.randomUUID(),
    projectId: "fixture", projectRoot: root, stateDir, sourceInstanceId: crypto.randomUUID(),
    targetRoot: root, targetDigest: "a".repeat(64), planFingerprint: "b".repeat(64),
    policyDigest: "c".repeat(64), boardDigest: "d".repeat(64),
  };
}

test("#2531 a missing key or grant never provisions a replacement", () => {
  const grant = fixture();
  const verify = () => authorizeConductorRecovery(grant.stateDir, grant, () => true);
  expect(verify).toThrow("[cause: grant-missing]");
  expect(readdirSync(grant.stateDir)).toEqual([]);
  issueConductorRecoveryAuthority(grant.stateDir, grant, () => true);
  unlinkSync(join(grant.stateDir, `conductor-recovery.${grant.operationId}.json`));
  expect(verify).toThrow("[cause: grant-missing]");
  expect(readdirSync(grant.stateDir)).toEqual(["conductor-recovery.key"]);
});

for (const [field, cause] of [
  ["policyDigest", "policy-changed"], ["boardDigest", "board-changed"], ["planFingerprint", "binding"],
] as const) test(`#2531 changing ${field} after issue refuses resume with its own cause`, () => {
  const grant = fixture();
  issueConductorRecoveryAuthority(grant.stateDir, grant, () => true);
  let checked = false;
  const resume = () => authorizeConductorRecovery(grant.stateDir, { ...grant, [field]: "f".repeat(64) }, () => {
    checked = true;
    return true;
  });
  expect(resume).toThrow(`[cause: ${cause}]`);
  expect(checked).toBe(false);
});

test("#2531 a failure outside any named check does not blame the caller or reveal the error", () => {
  const failure = recoveryDenial(Error("PRIVATE_PACKAGE_CANARY"));
  expect(failure.recoveryCause).toBe("unknown");
  expect(JSON.stringify(failure)).not.toContain("PRIVATE_PACKAGE_CANARY");
});

test("#2531 preflight identifies the conductor's own terminal before any control call", async () => {
  const grant = fixture();
  const projects = [{ project: { id: grant.projectId, root: grant.projectRoot, stateDir: grant.stateDir },
    terminals: [{ peer: grant.peer, projectRoot: grant.projectRoot }] }] as UpgradePlan["projects"];
  await expect(preflightConductorRecovery({ kind: "restart", projects }, grant.peer)).rejects.toThrow("[cause: own-terminal]");
  expect(readdirSync(grant.stateDir)).toEqual([]);
});
