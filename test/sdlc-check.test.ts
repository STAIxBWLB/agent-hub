import { expect, test } from "bun:test";
import { runSdlcCheck, sdlcCheckExitCode } from "../src/hub/sdlc-check.ts";
import { sdlcDoctorRow } from "../src/cli/sdlc-doctor.ts";
import { renderSdlcCheck } from "../src/cli/sdlc-output.ts";

const base = (over: Record<string, unknown> = {}) => ({
  offline: true, repository: undefined, gh: (async () => { throw new Error("network used"); }) as never,
  running: { mode: "advise", requiredChecks: [] },
  file: () => ({ present: true, config: { mode: "advise", requiredChecks: [] } as never }),
  holders: { planner: ["claude"], reviewer: ["claude"], conductor: ["claude"] },
  discover: async () => { throw new Error("network used"); },
  securityScan: () => ({ configured: false }), tasks: [], ...over,
}) as never;

test("offline check makes no GitHub call and every non-ok row has a next step", async () => {
  const report = await runSdlcCheck(base({ holders: { planner: [], reviewer: [], conductor: [] } }));
  expect(report.offline).toBe(true);
  expect(report.rows.some(row => row.state !== "ok")).toBe(true);
  for (const row of report.rows) if (row.state !== "ok") expect(row.cause || row.next).toBeTruthy();
  expect(report.rows.some(row => row.section === "repository")).toBe(false);
});

test("exit code is 1 only on a fail row", () => {
  expect(sdlcCheckExitCode({ counts: { ok: 3, warn: 2, fail: 0, unknown: 1 } })).toBe(0);
  expect(sdlcCheckExitCode({ counts: { ok: 3, warn: 0, fail: 1, unknown: 0 } })).toBe(1);
});

test("renderer prints sections and the withheld count without task text", async () => {
  const report = await runSdlcCheck(base());
  const text = renderSdlcCheck({ ...report, withheld: 2 }, 100, 0, true).map(line => line.map(span => span.text).join("")).join("\n");
  expect(text).toContain("SDLC check");
  expect(text).toContain("2 private unsettled tasks counted");
});

test("doctor row fails only on a parse error and never needs a network", () => {
  expect(sdlcDoctorRow({ file: { present: true, error: "bad toml" }, hubUp: true }).level).toBe("fail");
  const row = sdlcDoctorRow({ file: { present: true, mode: "enforce" }, hubUp: false });
  expect(row.level).toBe("warn");
  expect(row.detail).toContain("ahub sdlc check");
  expect(sdlcDoctorRow({ report: { rows: [], withheld: 0 }, file: { present: true, mode: "advise" }, hubUp: true }).level).toBe("ok");
});
