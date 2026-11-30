import { expect, test } from "bun:test";
import { readRecoveryVersionPreflight, type RecoveryVersionGate } from "../src/cli/recovery-version-preflight.ts";
import type { RunCommand } from "../src/cli/recovery-package.ts";

// #1808: a target whose policy for a restoreVersionGate id is an `observe` entry answers `ok: true, state: "observed"`. Recovery must treat that as accepted,
// because an observe entry never refuses. Before this change the observation stayed "unknown" and upgrade-runtime.ts:438 and :780 counted it as a blocker.
// Every command is synthetic, as in test/recovery-version-preflight.test.ts: no native executable or home is read.
const gate: RecoveryVersionGate = { peer: "pi", compatId: "pi" };
const target = "/synthetic-target", project = "/synthetic-project";
function fixture(assessment: unknown) {
  const run: RunCommand = async argv => {
    if (argv[2]?.startsWith("// recovery-version-policy")) return { code: 0, stdout: JSON.stringify({ probe: ["pi", "--version"] }), stderr: "" };
    if (argv[2]?.startsWith("// recovery-version-assess")) return { code: 0, stdout: typeof assessment === "string" ? assessment : JSON.stringify(assessment), stderr: "" };
    return { code: 0, stdout: "999.0.0\n", stderr: "NATIVE_ERROR_CANARY" };
  };
  return () => readRecoveryVersionPreflight(target, project, [gate], { run, current: () => true });
}

test("an observed version is accepted, so an observe entry never blocks recovery", async () => {
  const [row] = await fixture({ ok: true, state: "observed", version: "999.0.0" })();
  expect(row).toMatchObject({ peer: "pi", compatId: "pi", state: "accepted", version: "999.0.0" });
  expect(row!.message).not.toContain("refuse version");
  // The blocker rule of the upgrade runtime is "any row that is not accepted".
  expect([row!].filter(item => item.state !== "accepted")).toEqual([]);
});

test("an observed verdict for a version that could not be read is accepted and carries no invented version", async () => {
  const [row] = await fixture({ ok: true, state: "observed", version: "unknown" })();
  expect(row).toMatchObject({ state: "accepted" });
  expect(row).not.toHaveProperty("version");
});

test("only an ok observed verdict is accepted: refused, malformed and not-ok observed stay as before", async () => {
  expect((await fixture({ ok: false, state: "refused", version: "999.0.0" })())[0]).toMatchObject({ state: "refused", version: "999.0.0" });
  expect((await fixture({ ok: false, state: "observed", version: "999.0.0" })())[0]).toMatchObject({ state: "unknown" });
  expect((await fixture("not JSON")())[0]).toMatchObject({ state: "unknown" });
  expect((await fixture({ ok: false, state: "unknown" })())[0]).toMatchObject({ state: "unknown" });
});
