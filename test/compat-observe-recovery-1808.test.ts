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

// ---- a failed version probe of an observe entry (claude's review of 29b201510) ----
type Probe = "ok" | "exit" | "throw" | "huge";
function probeFixture(policy: unknown, probe: Probe, opts: { currentAfterProbe?: boolean } = {}) {
  let state = true;
  const run: RunCommand = async argv => {
    if (argv[2]?.startsWith("// recovery-version-policy")) return { code: 0, stdout: JSON.stringify(policy), stderr: "" };
    if (argv[2]?.startsWith("// recovery-version-assess")) return { code: 0, stdout: JSON.stringify({ ok: true, state: "observed", version: "999.0.0" }), stderr: "" };
    if (probe === "throw") { if (opts.currentAfterProbe === false) state = false; throw new Error("NATIVE_EXCEPTION_CANARY /secret/path"); }
    if (probe === "exit") return { code: 1, stdout: "", stderr: "x" };
    if (probe === "huge") return { code: 0, stdout: "9".repeat(70_000), stderr: "" };
    return { code: 0, stdout: "999.0.0\n", stderr: "" };
  };
  return () => readRecoveryVersionPreflight(target, project, [gate], { run, current: () => state });
}
const observePolicy = { probe: ["pi", "--version"], gate: "observe" };

test("an observe target whose version probe fails, exits non-zero, overflows or throws is accepted with no version, and says the version could not be read", async () => {
  for (const probe of ["exit", "throw", "huge"] as const) {
    const [row] = await probeFixture(observePolicy, probe)();
    expect(row, probe).toMatchObject({ state: "accepted" });
    expect(row, probe).not.toHaveProperty("version");
    expect(row!.message, probe).toContain("could not be read");
    expect(JSON.stringify(row), probe).not.toContain("CANARY");
  }
});

test("an older target (no gate in its policy), another gate or an unreadable policy stays unknown when the probe fails", async () => {
  for (const policy of [{ probe: ["pi", "--version"] }, { probe: ["pi", "--version"], gate: "contract" }, { probe: ["pi", "--version"], gate: "isolation" }, { probe: ["pi", "--version"], gate: "Observe" }, { probe: ["pi", "--version"], gate: ["observe"] }])
    for (const probe of ["exit", "throw", "huge"] as const) expect((await probeFixture(policy, probe)())[0], `${JSON.stringify(policy)} ${probe}`).toMatchObject({ state: "unknown" });
  for (const policy of [null, "text", { gate: "observe" }, { probe: [], gate: "observe" }]) expect((await probeFixture(policy, "exit")())[0], JSON.stringify(policy)).toMatchObject({ state: "unknown" });
});

test("a changed authority or target after a failed observe probe is unknown, never accepted", async () => {
  expect((await probeFixture(observePolicy, "throw", { currentAfterProbe: false })())[0]).toMatchObject({ state: "unknown" });
  let calls = 0;
  const run: RunCommand = async argv => {
    if (argv[2]?.startsWith("// recovery-version-policy")) return { code: 0, stdout: JSON.stringify(observePolicy), stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  const rows = await readRecoveryVersionPreflight(target, project, [gate], { run, current: () => ++calls < 4 });
  expect(rows[0]).toMatchObject({ state: "unknown" });
});

test("an observe target with a readable version but a failed or malformed assessment stays unknown", async () => {
  const run = (assess: () => { code: number; stdout: string; stderr: string }): RunCommand => async argv => {
    if (argv[2]?.startsWith("// recovery-version-policy")) return { code: 0, stdout: JSON.stringify(observePolicy), stderr: "" };
    if (argv[2]?.startsWith("// recovery-version-assess")) return assess();
    return { code: 0, stdout: "999.0.0\n", stderr: "" };
  };
  for (const assess of [() => ({ code: 1, stdout: "", stderr: "" }), () => ({ code: 0, stdout: "not json", stderr: "" }), () => ({ code: 0, stdout: "null", stderr: "" })])
    expect((await readRecoveryVersionPreflight(target, project, [gate], { run: run(assess), current: () => true }))[0]).toMatchObject({ state: "unknown" });
});

// ---- an authority change is never a probe failure, even when it changes back (claude's review of 17d5abe4f) ----
const gates2: RecoveryVersionGate[] = [gate, { peer: "pi-2", compatId: "pi" }];
function blinkFixture(probe: "exit" | "throw" | "ok", falseAt: number, list: RecoveryVersionGate[]) {
  let calls = 0;
  const run: RunCommand = async argv => {
    if (argv[2]?.startsWith("// recovery-version-policy")) return { code: 0, stdout: JSON.stringify(observePolicy), stderr: "" };
    if (argv[2]?.startsWith("// recovery-version-assess")) return { code: 0, stdout: JSON.stringify({ ok: true, state: "observed", version: "999.0.0" }), stderr: "" };
    if (probe === "throw") throw new Error("NATIVE_EXCEPTION_CANARY");
    if (probe === "exit") return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: "999.0.0\n", stderr: "" };
  };
  // Exactly one call of current() answers false: the one at position `falseAt`. Every other call, before and after it, answers true.
  return { read: () => readRecoveryVersionPreflight(target, project, list, { run, current: () => ++calls !== falseAt }), calls: () => calls };
}

for (const probe of ["exit", "throw"] as const) for (const list of [[gate], gates2]) {
  test(`one false answer of current() at any position leaves every row unknown (${probe} probe, ${list.length} gate${list.length === 1 ? "" : "s"})`, async () => {
    const total = (() => { let n = 0; const f = blinkFixture(probe, 0, list); return f.read().then(() => (n = f.calls())); })();
    const max = await total;
    expect(max).toBeGreaterThanOrEqual(list.length * 4);
    for (let falseAt = 1; falseAt <= max; falseAt++) {
      const rows = await blinkFixture(probe, falseAt, list).read();
      expect(rows.map(row => row.state), `${probe} false at call ${falseAt} of ${max}`).toEqual(list.map(() => "unknown"));
    }
  });
}

test("with no blink an observe target whose probe exits or throws is accepted for every gate, so the sweep above is not vacuous", async () => {
  for (const probe of ["exit", "throw"] as const) for (const list of [[gate], gates2]) {
    const rows = await blinkFixture(probe, 0, list).read();
    expect(rows.map(row => row.state), `${probe} ${list.length}`).toEqual(list.map(() => "accepted"));
  }
});
