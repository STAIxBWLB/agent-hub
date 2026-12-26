import { expect, test } from "bun:test";
import { initialConsoleState, reduceConsole } from "../src/cli/console-state.ts";

test("#2588 planner preview includes every pinned holder, including a disconnected one", () => {
  const s = initialConsoleState(true);
  s.peers = { "codex-plan": { state: "idle", planner: "setting", eligibleRoles: ["planner"] } };
  s.plannerPool = ["claude", "codex-plan"];
  const preview = reduceConsole(s, "l", 0);
  expect(preview.effects).toEqual([]);
  expect(preview.state.confirm).toMatchObject({ args: ["settings", "set", "planner", "codex-plan"],
    prompt: "replace planners [claude, codex-plan] with [codex-plan]" });
  expect(s.plannerPool).toEqual(["claude", "codex-plan"]);
  expect(reduceConsole(preview.state, "n", 1).effects).toEqual([]);
});

test("#2588 a static ceiling cannot override a negative eligibility result", () => {
  const s = initialConsoleState(true);
  s.plannerPool = ["claude"];
  s.peers = { codex: { state: "idle", capableRoles: ["planner"], eligibleRoles: [] } };
  const preview = reduceConsole(s, "l", 0);
  expect(preview.effects).toEqual([]);
  expect(preview.state.confirm).toBeUndefined();
  expect(preview.state.notice).toContain("cannot plan");
});

test("#2588 a stale replacement preview cannot overwrite a changed pool", () => {
  const s = initialConsoleState(true);
  s.peers = { codex: { state: "idle", eligibleRoles: ["planner"] } };
  s.plannerPool = ["claude", "jcode"];
  const preview = reduceConsole(s, "l", 0).state;
  expect(preview.confirm).toBeDefined();
  preview.plannerPool = ["jcode"];
  const result = reduceConsole(preview, "y", 1);
  expect(result.effects).toEqual([]);
  expect(result.state.notice).toContain("preview again");
});
