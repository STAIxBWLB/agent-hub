import { expect, test } from "bun:test";
import { preflightConductorRecovery } from "../src/cli/conductor-recovery.ts";
import type { UpgradePlan } from "../src/cli/upgrade.ts";

function preflight(projects: unknown[]) {
  return preflightConductorRecovery({ kind: "restart", projects: projects as UpgradePlan["projects"] }, "codex");
}

test("preflight distinguishes missing scope, unknown inventory and a managed terminal before connecting", async () => {
  await expect(preflight([])).rejects.toThrow("[cause: project-scope]");
  await expect(preflight([{}])).rejects.toThrow("[cause: terminal-inventory]");
  await expect(preflight([{ terminals: [{}] }])).rejects.toThrow("[cause: managed-terminal]");
});

test("changed config, routing and invalid authority never forward private text", async () => {
  const { assertRecoveryConfiguration, assertRecoveryRouting } = await import("../src/hub/recovery-policy.ts");
  const { assertConductorRecovery } = await import("../src/hub/recovery-authority.ts");
  const { recoveryDenial } = await import("../src/hub/recovery-refusal.ts");
  const privateText = "/PRIVATE_CANARY/package";
  expect(() => assertRecoveryConfiguration({} as never, { privateText } as never)).toThrow("[cause: configuration-changed]");
  expect(() => assertRecoveryRouting({} as never, { privateText } as never)).toThrow("[cause: routing-changed]");
  expect(() => assertConductorRecovery({} as never)).toThrow("[cause: grant-missing]");
  expect(JSON.stringify(recoveryDenial(new Error(privateText)))).not.toContain(privateText);
});
