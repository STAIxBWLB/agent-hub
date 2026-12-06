import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign, loadRouting } from "../src/hub/routing.ts";
import { PI_SAME_CAUSE_WINDOW_MS, PiRestartLedger, piExitReason, piRestartableReason } from "../src/hub/pi-exit-policy.ts";
import { PiRouteProbe, ROUTE_UNAVAILABLE, type RouteVerdict } from "../src/hub/pi-route-probe.ts";
import { piMaxStepsWarning } from "../src/cli/pi-steps-warning.ts";

test("AC1 an owner killed by a signal or ended by ctx.shutdown() gets a distinct cause, and the same cause restarts once per ten minutes", () => {
  const base = { cause: "process_exit" as const, code: null, signal: null, modelProvider: undefined };
  expect(piExitReason({ ...base, signal: "SIGKILL" })).toBe("signal:SIGKILL");
  expect(piExitReason({ ...base, cause: "session_shutdown" })).toBe("session_shutdown");
  expect(piExitReason({ ...base, cause: "session_shutdown", modelProvider: "openai" })).toBe("model_select:openai");
  expect(piExitReason({ ...base, code: 0 })).toBe("code:0");
  expect(["signal:SIGKILL", "session_shutdown", "model_select:openai"].every(piRestartableReason)).toBe(true);
  expect(piRestartableReason("code:0")).toBe(false); // a plain exit keeps the inspect-first rule
  const ledger = new PiRestartLedger();
  expect(ledger.allow("pi", "signal:SIGKILL", 0)).toBe(true);
  ledger.record("pi", "signal:SIGKILL", 0);
  expect(ledger.allow("pi", "signal:SIGKILL", PI_SAME_CAUSE_WINDOW_MS - 1)).toBe(false);
  expect(ledger.allow("pi", "session_shutdown", 1)).toBe(true); // another cause restarts
  expect(ledger.allow("other", "signal:SIGKILL", 1)).toBe(true); // another peer restarts
  expect(ledger.allow("pi", "signal:SIGKILL", PI_SAME_CAUSE_WINDOW_MS)).toBe(true);
});

test("AC3 doctor warns on pi.max_steps below the default, naming the file and key, and stays silent otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-pi-steps-"));
  try {
    mkdirSync(join(dir, ".agenthub"));
    expect(piMaxStepsWarning(dir)).toBeUndefined();
    writeFileSync(join(dir, ".agenthub/config.json"), JSON.stringify({ pi: { max_steps: 30 } }));
    expect(piMaxStepsWarning(dir)).toContain(".agenthub/config.json key pi.max_steps = 30");
    writeFileSync(join(dir, ".agenthub/config.json"), JSON.stringify({ pi: { max_steps: 100 } }));
    writeFileSync(join(dir, ".agenthub/config.local.json"), JSON.stringify({ pi: { max_steps: 50 } }));
    const warning = piMaxStepsWarning(dir)!;
    expect(warning).toContain(".agenthub/config.local.json key pi.max_steps = 50");
    expect(warning).not.toContain("config.json key");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC4 a failing route keeps implement work from Pi with reason route_unavailable, cached for 60 s, and a success clears it", async () => {
  let calls = 0, verdict: RouteVerdict = "fail", clock = 1_000_000;
  const probe = new PiRouteProbe(async () => { calls++; return verdict; });
  expect(probe.failing(clock)).toBeUndefined(); // the first read starts the refresh; nothing is known yet
  await probe.settled();
  expect(probe.failing(clock + 1)).toBe(ROUTE_UNAVAILABLE);
  expect(probe.failing(clock + 59_000)).toBe(ROUTE_UNAVAILABLE);
  expect(calls).toBe(1);
  const routing = loadRouting(mkdtempSync(join(tmpdir(), "agenthub-route-")));
  const assignment = assign({ class: "implement" as const, signals: [] }, { local: "idle", codex: "idle" }, routing, { failing: { local: probe.failing(clock + 2)! } });
  expect(assignment.owner).toBe("codex");
  expect(assignment.trace.join("\n")).toContain("owner candidate local: skipped, failing: route_unavailable");
  verdict = "ok"; clock += 61_000;
  expect(probe.failing(clock)).toBe(ROUTE_UNAVAILABLE); // a stale failure holds until the fresh answer lands
  await probe.settled();
  expect(probe.failing(clock + 1)).toBeUndefined();
  expect(calls).toBe(2);
  const throwing = new PiRouteProbe(async () => { throw new Error("boom"); });
  throwing.failing(0); await throwing.settled();
  expect(throwing.failing(1)).toBe(ROUTE_UNAVAILABLE);
});
