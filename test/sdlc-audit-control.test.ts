import { expect, test } from "bun:test";
import { sdlcMessage } from "../src/hub/control/sdlc-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";

test("audit-start control refusal preserves its full recovery command inside the error cap", async () => {
  const command = 'ahub task cancel 123 --reason "security audit ledger creation failed"';
  const cause = "storage failure details ".repeat(18);
  const message = `security audit ledger could not be created for task 123: ${cause}; cancellation failed: ${cause}; task 123 remains on the board without an audit ledger; cancel it with ${command} before retrying`;
  expect(message.length).toBeGreaterThan(300);
  const scope = {
    tasks: { auditStart: async () => { throw new Error(message); } },
    recoveryActive: () => false,
    stopping: false,
    taskOpsInFlight: 0,
  } as unknown as DaemonScope;
  const response = new Promise<Record<string, unknown>>(resolve => {
    const control = {
      sock: {} as never,
      c: { role: "console" } as never,
      msg: { op: "audit-start" },
      reply: resolve,
    } as ControlMessage;
    sdlcMessage(scope, control);
  });

  const reply = await response;
  expect(reply.ok).toBe(false);
  expect(reply.error).toStartWith(command);
  expect(String(reply.error).length).toBeLessThanOrEqual(300);
});
