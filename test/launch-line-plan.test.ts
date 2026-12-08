import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_LAUNCH_POLICY, CODEX_LAUNCH_POLICY } from "../src/adapters/definitions/native-launch-policy.ts";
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
  // zsh expands a word that starts with = to a command path, so such a value is quoted; = inside a word stays plain
  expect(buildLaunchLineCommand("/p", "claude", ["ahub"], ["=foo", "--effort=high", "a=b"])).toBe("ahub --project '/p' claude '=foo' --effort=high a=b");
});

test("AC2 a daemon below the contract floor, or one with no readable version, is refused", () => {
  expect(daemonMeetsContract("0.53.0")).toBe(true);
  expect(daemonMeetsContract("0.54.0-rc.1")).toBe(true);
  expect(daemonMeetsContract("0.53.0+build.7")).toBe(true); // build metadata is ignored
  expect(daemonMeetsContract("0.53.0-rc.1")).toBe(false); // a prerelease at the floor sorts below it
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

test("a launch carrying a flag the adapter owns is refused from the adapter policy, per kind, and every C0 control and DEL is refused", () => {
  const claude = [...CLAUDE_LAUNCH_POLICY.ownedFlags], codex = [...CODEX_LAUNCH_POLICY.ownedFlags];
  expect(claude).toContain("--dangerously-skip-permissions"); expect(codex).toContain("--remote");
  for (const flag of claude) { expect(text(parseLaunchLineArgs(["claude", "--json", "--", flag]))).toContain(flag); expect(text(parseLaunchLineArgs(["claude", "--json", "--", `${flag}=x`]))).toContain(flag); }
  for (const flag of codex) { expect(text(parseLaunchLineArgs(["codex", "--json", "--", flag]))).toContain(flag); expect(text(parseLaunchLineArgs(["codex", "--json", "--", `${flag}=x`]))).toContain(flag); }
  expect(parseLaunchLineArgs(["codex", "--json", "--", "--dangerously-skip-permissions"])).toHaveProperty("launchArgs"); // not codex's flag
  expect(parseLaunchLineArgs(["claude", "--json", "--", "--unattended", "--model", "opus"])).toHaveProperty("launchArgs"); // a hub switch is consumed by the launcher and stays allowed
  for (const code of [0, 7, 9, 27, 31, 127, 0x80, 0x85, 0x9f]) expect(text(parseLaunchLineArgs(["claude", "--json", "--", `a${String.fromCharCode(code)}b`]))).toContain("control character");
  expect(parseLaunchLineArgs(["claude", "--json", "--", "a b\u00e9"])).toHaveProperty("launchArgs");
});

// #2064: companion CLI v4 takes the companion's one-string launch command.
const v4 = JSON.parse(readFileSync(join(import.meta.dir, "../docs/contracts/companion-cli-v4.json"), "utf8"));
const listed = (refusal: string): boolean => (v4.launchLine.refusals.reasons as string[]).some(reason => [reason, reason.replace(/ \([^()]*\)$/, "")].some(form =>
  new RegExp(`^${form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/<[^>]+>/g, ".+")}$`).test(refusal)));
const fromCommand = (kind: string, command: string) => parseLaunchLineArgs([kind, "--json", "--command", command]);

test("#2064 AC1 and AC3: a plain launch command keeps the same options as the -- form, quoted words as one", () => {
  expect(fromCommand("claude", "claude --model opus")).toEqual(parseLaunchLineArgs(["claude", "--json", "--", "--model", "opus"]) as never);
  expect(fromCommand("codex", "codex -c model_reasoning_effort=high")).toEqual(parseLaunchLineArgs(["codex", "--json", "--", "-c", "model_reasoning_effort=high"]) as never);
  expect(fromCommand("claude", "claude --append-system-prompt 'a b'")).toEqual({ kind: "claude", launchArgs: ["--append-system-prompt", "a b"] });
  expect(fromCommand("claude", `/opt/bin/claude  "it's \\"x\\"" a\\ b '' 'p'"q" --x='$(y)' a=b`)).toEqual({ kind: "claude", launchArgs: [`it's "x"`, "a b", "", "pq", "--x=$(y)", "a=b"] });
  expect(fromCommand("codex", "codex")).toEqual({ kind: "codex", launchArgs: [] });
  expect(parseLaunchLineArgs(["claude", "--json", "--exec", "self", "--command", "claude -r"])).toEqual({ kind: "claude", exec: "self", launchArgs: ["-r"] });
  expect(buildLaunchLineCommand("/p", "claude", ["ahub"], (fromCommand("claude", "claude --append-system-prompt 'a b'") as { launchArgs: string[] }).launchArgs)).toBe("ahub --project '/p' claude --append-system-prompt 'a b'");
});

test("#2064 AC2 and AC4: anything a shell would chain, expand or redirect, a wrapper, another executable or an env assignment is refused with a listed reason", () => {
  const refused = ["claude; rm -rf x", "claude | tee x", "claude && x", "claude & x", "claude $(x)", "claude `x`", "claude $HOME", "claude > out", "claude < in", "claude 2>&1",
    "VAR=x claude", "env claude", "sudo claude", "npx claude", "codex", "./claude", "bin/claude", "/opt/claude-code", "claude *", "claude ~/x", "claude {a,b}", "claude #c",
    "claude =foo", "claude \"$x\"", "claude \"`x`\"", "claude \"!x\"", "claude 'a", "claude \"a", "claude a\\", "claude \u00e9", "claude\tx", "claude\nx", "", "   ",
    "claude --as x", "claude --project=/x", "claude --dangerously-skip-permissions"];
  for (const command of refused) {
    const refusal = text(fromCommand("claude", command));
    expect(refusal, command).not.toBe("");
    expect(listed(refusal), refusal).toBe(true);
  }
  for (const both of [["--command", "claude", "--"], ["--command", "claude", "--", "-r"], ["--command"], ["--command", "claude", "--command", "claude"]]) {
    const refusal = text(parseLaunchLineArgs(["claude", "--json", ...both]));
    expect(refusal, both.join(" ")).toStartWith("usage: ");
  }
  expect(v4.version).toBe(4);
  expect(v4.launchLine.minDaemon).toBe(LAUNCH_LINE_MIN_DAEMON);
  expect(Object.keys(v4.launchLine.input)).toEqual(["--exec", "--command", "--"]);
});
