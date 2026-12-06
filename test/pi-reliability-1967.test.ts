import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiRestartLedger, piExitReason, piRestartableReason } from "../src/hub/pi-exit-policy.ts";
import { piMaxStepsWarning } from "../src/cli/pi-steps-warning.ts";

const WINDOW = 10 * 60_000;

test("AC1 an owner killed by a signal or ended by ctx.shutdown() gets a distinct cause, and the same cause restarts once per ten minutes", () => {
  const base = { cause: "process_exit" as const, code: null, signal: null, modelProvider: undefined };
  expect(piExitReason({ ...base, signal: "SIGKILL" })).toBe("signal:SIGKILL");
  expect(piExitReason({ ...base, cause: "session_shutdown" })).toBe("session_shutdown");
  expect(piExitReason({ ...base, cause: "session_shutdown", modelProvider: "openai" })).toBe("model_select:openai");
  expect(piExitReason({ ...base, code: 0 })).toBe("code:0");
  expect(piExitReason({ ...base, cause: "session_shutdown", code: 1 })).toBe("code:1"); // a shutdown that carries an exit code is not masked
  expect(piRestartableReason("code:1")).toBe(false);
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
