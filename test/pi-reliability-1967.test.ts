import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assign, loadRouting } from "../src/hub/routing.ts";
import { PiRestartLedger, piExitReason, piRestartableReason } from "../src/hub/pi-exit-policy.ts";
import { TASK_STALL_CODES } from "../src/hub/board.ts";
import { PiRouteProbe } from "../src/hub/pi-route-probe.ts";
import { piMaxStepsWarning } from "../src/cli/pi-steps-warning.ts";

const WINDOW = 10 * 60_000, ROUTE_UNAVAILABLE = "route_unavailable";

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
  expect(ledger.allow("pi", "signal:SIGKILL", WINDOW - 1)).toBe(false);
  ledger.record("pi", "session_shutdown", 5);
  expect(ledger.allow("pi", "session_shutdown", 6)).toBe(false); // each cause keeps its own window
  expect(ledger.allow("pi", "signal:SIGKILL", 7)).toBe(false); // and the second cause did not erase the first
  expect(ledger.allow("pi", "code:0", 1)).toBe(true); // another cause restarts
  expect(ledger.allow("other", "signal:SIGKILL", 1)).toBe(true); // another peer restarts
  expect(ledger.allow("pi", "signal:SIGKILL", WINDOW)).toBe(true);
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

test("AC4 a failing or not-yet-probed route keeps implement work from Pi as a structured route_unavailable refusal, cached for 60 s, and a success clears it", async () => {
  let calls = 0, settledCalls = 0, verdict: "ok" | "fail" | "skip" = "fail", clock = 1_000_000;
  const probe = new PiRouteProbe(async () => { calls++; return verdict; }, undefined, () => { settledCalls++; });
  expect(probe.failing(clock)).toBe("probe pending"); // never offered before the route is known
  await probe.settled();
  expect(settledCalls).toBe(1); // the daemon sweeps again here, so waiting work is offered after the answer
  expect(probe.failing(clock + 1)).toBe("probe failed");
  expect(probe.failing(clock + 59_000)).toBe("probe failed");
  expect(calls).toBe(1);
  const routing = loadRouting(mkdtempSync(join(tmpdir(), "agenthub-route-")));
  const task = { class: "implement" as const, signals: [] };
  const assignment = assign(task, { local: "idle", codex: "idle" }, routing, { routeUnavailable: { local: probe.failing(clock + 2)! } });
  expect(assignment.owner).toBe("codex");
  expect(assignment.refusals).toContainEqual({ peer: "local", role: "owner", code: ROUTE_UNAVAILABLE, reason: "route_unavailable: probe failed" });
  expect(TASK_STALL_CODES).toContain(ROUTE_UNAVAILABLE);
  const alone = assign(task, { local: "idle" }, routing, { routeUnavailable: { local: "probe failed" } });
  expect(alone.owner).toBeUndefined();
  expect(alone.refusals?.find(row => row.peer === "local")?.code).toBe(ROUTE_UNAVAILABLE);
  verdict = "ok"; clock += 61_000;
  expect(probe.failing(clock)).toBe("probe failed"); // a stale answer holds until the fresh one lands
  await probe.settled();
  expect(probe.failing(clock + 1)).toBeUndefined();
  expect(calls).toBe(2);
  const skipped = new PiRouteProbe(async () => "skip");
  skipped.failing(0); await skipped.settled();
  expect(skipped.failing(1)).toBeUndefined(); // no gateway or an MLX route is not a failed route
  const throwing = new PiRouteProbe(async () => { throw new Error("boom"); });
  throwing.failing(0); await throwing.settled();
  expect(throwing.failing(1)).toBe("probe failed");
});

test("AC4 a route change drops the cached verdict and the answer of a probe still in flight", async () => {
  let release!: () => void, calls = 0;
  const probe = new PiRouteProbe(() => { calls++; return new Promise(resolve => { release = () => resolve("ok"); }); });
  expect(probe.failing(0)).toBe("probe pending");
  probe.reset(); // the launch route changed while the first probe was in flight
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(probe.failing(1)).toBe("probe pending"); // the old route's answer was not kept, and a fresh probe started
  expect(calls).toBe(2);
});
