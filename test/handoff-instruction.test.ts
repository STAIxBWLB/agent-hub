import { expect, test } from "bun:test";
import { exactHandoff } from "../src/hub/control/handoff-instruction.ts";
import { createDaemonHandoffRuntime } from "../src/hub/daemon-handoff-runtime.ts";

test("#2252 only the typed operation and full handoff request can match", () => {
  const args = ["--project", "/work/dev/other", "implement", "Raise", "the", "amem", "pin",
    "--path", "package.json", "--issue", "12", "--task", "5", "--detail", "detail", "--duplicate-ok", "reason", "--key", crypto.randomUUID()];
  const argv = ["task", "handoff", ...args];
  expect(exactHandoff(argv, args)).toMatchObject({ command: "task handoff", taskId: 5, args: { title: "Raise the amem pin" } });
  for (const i of [1, 2, 3, 8, 10, 12, 14, 16, 18]) {
    const edited = args.slice();
    edited[i] = i === 18 ? crypto.randomUUID() : "99";
    expect(exactHandoff(argv, edited)).toBeUndefined();
  }
  expect(exactHandoff(["task", "handoff", "--sync"], args)).toBeUndefined();
  expect(exactHandoff(["task", "handoff", "--list"])).toBeUndefined();
  expect(exactHandoff(["task", "handoff", "--sync", "--project", "/work/dev/other"])).toBeUndefined();
  expect(exactHandoff(["task", "handoff", "--project", "id", "--class", "implement", "title"])).toBeUndefined();
});

test("#2252 a manual sync queued behind another pass rechecks before selecting targets", async () => {
  let passes = 0, allowed = true;
  const pause = Promise.withResolvers<void>();
  const runtime = createDaemonHandoffRuntime({
    board: { handoffOutboundOpen: () => { passes++; return []; } },
    opts: { handoffCatchUpHold: () => pause.promise },
  } as unknown as Parameters<typeof createDaemonHandoffRuntime>[0]);
  const passive = runtime.handoffCatchUp();
  const manual = runtime.handoffCatchUp(undefined, true, () => { if (!allowed) throw new Error("revoked"); });
  allowed = false;
  pause.resolve();
  await passive;
  await expect(manual).rejects.toThrow("revoked");
  expect(passes).toBe(1);
  await runtime.handoffCatchUp();
  expect(passes).toBe(2);
});

test("#2252 losing a manual grant mid-pass keeps the independently queued watcher", async () => {
  let passes = 0, allowed = true;
  const pause = Promise.withResolvers<void>();
  const runtime = createDaemonHandoffRuntime({
    board: { handoffOutboundOpen: () => { passes++; return []; } },
    opts: { handoffCatchUpHold: () => pause.promise },
  } as unknown as Parameters<typeof createDaemonHandoffRuntime>[0]);
  const manual = runtime.handoffCatchUp(undefined, true, () => { if (!allowed) throw new Error("revoked"); });
  await runtime.handoffCatchUp(new Set(["target"]));
  allowed = false;
  pause.resolve();
  await expect(manual).rejects.toThrow("revoked");
  expect(passes).toBe(2);
});

test("#2252 a dual-role conductor cannot use a missing audit receipt or retain authority after role loss", async () => {
  const { createDaemonOperationalView } = await import("../src/hub/daemon-operational-view.ts");
  const roles = { claude: ["planner", "conductor"] };
  let retained = false, audits = 0;
  const view = createDaemonOperationalView({
    config: { roles }, membershipAllowed: () => true, contextPii: () => false, readOnlyPeer: () => false,
    openTurnId: () => undefined, event: () => retained, auditConduct: () => { audits++; },
  } as unknown as Parameters<typeof createDaemonOperationalView>[0]);
  const socket = { data: { role: "tools", peer: "claude" }, readyState: WebSocket.OPEN } as Parameters<typeof view.admitOperational>[0];
  const admit = () => view.admitOperational(socket, "task handoff", crypto.randomUUID());
  expect(admit).toThrow("CLI audit event was not retained");
  expect(audits).toBe(0);
  retained = true;
  const current = admit();
  expect(audits).toBe(1);
  roles.claude = ["planner"];
  expect(current).toThrow("conductor role");
});
