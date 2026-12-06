import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAUNCH_LINE_MIN_DAEMON, buildLaunchLineCommand, daemonMeetsContract, parseLaunchLineArgs, resolveLaunchExecutable } from "../src/cli/launch-line-plan.ts";

const SELF = { runtime: process.execPath, entry: join(import.meta.dir, "../src/cli/main.js") };
const text = (r: unknown): string => (r && typeof r === "object" && "refusal" in r ? (r as { refusal: string }).refusal : "");

test("AC4 the contract file records the daemon floor the code enforces and every refusal reason", () => {
  const v3 = JSON.parse(readFileSync(join(import.meta.dir, "../docs/contracts/companion-cli-v3.json"), "utf8"));
  expect(v3.launchLine.minDaemon).toBe(LAUNCH_LINE_MIN_DAEMON);
  const reasons: string[] = v3.launchLine.refusals.reasons;
  for (const refusal of [text(parseLaunchLineArgs(["claude", "--json", "--", "a\nb"])), text(parseLaunchLineArgs(["claude", "--json", "--", "--as", "x"])),
    text(resolveLaunchExecutable("ahub", SELF)), text(resolveLaunchExecutable("/nonexistent/ahub", SELF)), text(resolveLaunchExecutable(import.meta.dir, SELF))]) {
    expect(refusal).not.toBe("");
    expect(reasons.some(reason => refusal.startsWith(reason.split("<")[0]!.trim()))).toBe(true);
  }
});

test("AC1 options after -- are kept in order, hub-owned flags and control characters are refused, never dropped", () => {
  expect(parseLaunchLineArgs(["claude", "--json", "--", "--model", "opus", "--resume"])).toEqual({ kind: "claude", launchArgs: ["--model", "opus", "--resume"] });
  expect(parseLaunchLineArgs(["claude", "--json"])).toEqual({ kind: "claude", launchArgs: [] });
  for (const flag of ["--as", "--project", "--live-test", "--print-command", "--dry-run", "--project=/x"]) expect(parseLaunchLineArgs(["claude", "--json", "--", flag])).toHaveProperty("refusal");
  expect(parseLaunchLineArgs(["claude", "--json", "--", "a\0b"])).toHaveProperty("refusal");
  expect(parseLaunchLineArgs(["claude", "--json", "--exec"])).toHaveProperty("refusal");
  expect(parseLaunchLineArgs(["claude", "--json", "stray"])).toHaveProperty("refusal");
  expect(buildLaunchLineCommand("/p q", "claude", ["ahub"], ["--model", "o p", ""])).toBe("ahub --project '/p q' claude --model 'o p' ''");
});

test("AC2 a daemon below the contract floor, or one with no readable version, is refused", () => {
  expect(daemonMeetsContract("0.53.0")).toBe(true);
  expect(daemonMeetsContract("0.54.0-rc.1")).toBe(true);
  expect(daemonMeetsContract("1.0.0")).toBe(true);
  for (const old of ["0.52.9", "0.9.0", "", undefined, null, 53, "latest"]) expect(daemonMeetsContract(old)).toBe(false);
});

test("AC3 and never blank: self resolves to an absolute runtime and entry; a blank or relative executable is refused", () => {
  const exe = resolveLaunchExecutable("self", SELF);
  expect(exe).toEqual([SELF.runtime, SELF.entry]);
  expect(buildLaunchLineCommand("/p", "codex", exe as string[], []).startsWith(`${SELF.runtime} `)).toBe(true);
  for (const blank of ["", "   ", "ahub", "./ahub"]) expect(resolveLaunchExecutable(blank, SELF)).toHaveProperty("refusal");
  expect(() => buildLaunchLineCommand("/p", "claude", [" "], [])).toThrow();
  expect(() => buildLaunchLineCommand("/p", "claude", [], [])).toThrow();
});
