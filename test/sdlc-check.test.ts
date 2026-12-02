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
  for (const row of report.rows) if (row.state !== "ok") { expect(row.cause).toBeTruthy(); expect(row.next).toBeTruthy(); };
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

const prList = [
  { number: 11, state: "OPEN", headRefName: "feat/a", headRefOid: "bbb" },
  { number: 12, state: "MERGED", headRefName: "feat/b", headRefOid: "ccc" },
  { number: 13, state: "OPEN", headRefName: "feat/c", headRefOid: "ddd" },
];
const fakeGh = (over: { auth?: number; prs?: unknown } = {}) => (async (args: string[]) => {
  if (args[0] === "auth") return { code: over.auth ?? 0, stdout: "" };
  if (args[0] === "pr") return { code: 0, stdout: JSON.stringify(over.prs ?? prList) };
  return { code: 1, stdout: "" };
}) as never;
const live = (over: Record<string, unknown> = {}) => base({
  offline: false, repository: "o/r", gh: fakeGh(), running: { mode: "enforce", requiredChecks: ["check"] },
  file: () => ({ present: true, config: { mode: "enforce", requiredChecks: ["check"] } as never }),
  discover: async () => ({ names: ["other"], source: "run 1" }),
  tasks: [
    { id: 1, state: "in_review", title: "work for #5", pii: false, sdlc: { pr: 11, localHead: "aaa" } },
    { id: 2, state: "in_progress", title: "plain", pii: false, branch: "feat/c" },
    { id: 3, state: "in_review", title: "merged one", pii: false, sdlc: { pr: 12, localHead: "ccc" } },
    { id: 4, state: "in_progress", title: "SECRET-PII-TITLE", pii: true },
  ],
  roadmap: {
    drift: async () => ({ findings: [], unknown: [] }),
    unplaced: async () => ({ tasks: [{ id: 2 }], issues: [], partial: false, unavailable: [], more: { issues: 0, tasks: 0 } }),
  }, ...over,
});
const find = (report: { rows: { id: string; state: string; detail: string }[] }, id: string) => report.rows.find(row => row.id === id);

test("online sections: every warn and fail row, without a network", async () => {
  const report = await runSdlcCheck(live({ gh: fakeGh({ auth: 1 }) }));
  expect(find(report, "gh auth")?.state).toBe("fail");
  expect(sdlcCheckExitCode(report)).toBe(1);
  const ok = await runSdlcCheck(live());
  expect(find(ok, "required_checks")?.state).toBe("warn");
  expect(find(ok, "issue binding")?.state).toBe("warn");
  expect(find(ok, "pr binding")?.state).toBe("warn");
  expect(find(ok, "merged PR")?.state).toBe("warn");
  expect(sdlcCheckExitCode(ok)).toBe(0);
});

test("a lagging head is found without a branch and in review", async () => {
  const report = await runSdlcCheck(live());
  const row = find(report, "head binding");
  expect(row?.state).toBe("warn");
  expect(row?.detail).toContain("1");
});

test("roadmap: a task placed through its issue is not flagged, and an unread placement is unknown", async () => {
  const placed = await runSdlcCheck(live({ roadmap: { drift: async () => ({ findings: [], unknown: [] }), unplaced: async () => ({ tasks: [], issues: [], partial: false, unavailable: [], more: { issues: 0, tasks: 0 } }) } }));
  expect(find(placed, "unplaced tasks")?.state).toBe("ok");
  const flagged = await runSdlcCheck(live());
  expect(find(flagged, "unplaced tasks")?.state).toBe("warn");
  const unread = await runSdlcCheck(live({ roadmap: { drift: async () => ({ findings: [], unknown: [] }), unplaced: async () => { throw new Error("x"); } } }));
  expect(find(unread, "unplaced tasks")?.state).toBe("unknown");
});

test("private tasks are counted and never described", async () => {
  const report = await runSdlcCheck(live());
  expect(report.withheld).toBe(1);
  expect(JSON.stringify(report.rows)).not.toContain("SECRET-PII-TITLE");
});

test("a partial placement read with no unplaced issue is one unknown row, not a failed audit", async () => {
  const report = await runSdlcCheck(live({ roadmap: { drift: async () => ({ findings: [], unknown: [] }), unplaced: async () => ({ tasks: [], issues: [], partial: true, unavailable: [], more: { issues: 0, tasks: 3 } }) } }));
  expect(find(report, "unplaced issues")?.state).toBe("unknown");
  expect(report.rows.length).toBeGreaterThan(5);
});
