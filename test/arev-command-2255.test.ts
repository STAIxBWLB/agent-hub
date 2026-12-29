import { expect, test } from "bun:test";
import * as core from "@staix/agent-review/core";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { arevInstruction, cleanArevCommandInput, parseArevArgs } from "../src/hub/arev-command.ts";
import { exactForm, instructedTaskOperation } from "../src/hub/instructed-exact.ts";
import { intentForm } from "../src/hub/instructed-intent.ts";
import { decisionCapable, matchedCapable } from "../src/hub/review-decision.ts";

const head = "1".repeat(40), base = "a".repeat(40), record = "b".repeat(64), revision = "d".repeat(64);
const pins = ["--head", head, "--base", base], bound = ["--pr", "7", ...pins, "--record", record, "--revision", revision];

test("#2255 a closed command matrix with no arbitrary subject, prompt or executable", () => {
  for (const op of ["show", "packet", "gate", "host", "run", "record", "resolve", "decide"]) {
    const args = ["1", op, ...(["run", "record"].includes(op) ? pins : []), ...(op === "record" ? ["--record", record] : [])];
    const request = parseArevArgs([...args, "--json"]);
    expect(request).toMatchObject({ id: 1, op });
    expect(classifyPeerCommand("arev", args)).toBe("conductor");
    for (const tail of [["--post"], ["--repo", "other/repo"], ["--exec", "sh"], ["--pr", "3"], ["--head", head], ["--prompt", "extra"]])
      expect(parseArevArgs([...args, ...tail])).toBeUndefined();
    expect(cleanArevCommandInput({ ...request, root: "/somewhere" })).toBeUndefined();
    if (op === "resolve" || op === "decide") expect(cleanArevCommandInput(request)).toBeUndefined();
    else expect(request).toEqual(cleanArevCommandInput(request));
  }
  for (const args of [["1", "run"], ["1", "record", ...pins], ["2", "ready"], ["1e1", "gate"], ["1", "run", "--head", "abc", "--base", base]])
    expect(parseArevArgs(args)).toBeUndefined();
});

test("#2255 only exact transcript operands can supply a disposition", () => {
  const args = ["arev", "1", "resolve", "bugs:case", ...bound, "--as", "accepted", "--rationale", "scope", "exception"];
  expect(instructedTaskOperation(args)).toMatchObject({ op: "arev", taskId: 1, input: {
    pr: 7, head, base, revision, record, as: "accepted", finding: "bugs:case", rationale: "scope exception" } });
  expect(exactForm(args)).toMatchObject({ screen: true, taskId: 1 });
  expect(intentForm(args)).toBeUndefined();
  expect(cleanArevCommandInput(arevInstruction(args.slice(1)))).toBeUndefined();
  for (const words of [args.slice(0, -2), [...args, "--post"], [...args, "--as", "fixed"], args.filter(w => w !== "--revision"),
    args.map(w => w === "accepted" ? "fixed" : w), args.map(w => w === record ? "none" : w)]) expect(exactForm(words)).toBeUndefined();
  const decide = ["arev", "1", "decide", ...bound, "--as", "continue", "--rationale", "narrow"];
  expect(instructedTaskOperation(decide.map(w => w === record ? "none" : w))).toMatchObject({ input: { record: null } });
  expect(exactForm(decide.map(w => w === "7" ? "none" : w))).toBeUndefined();
  expect(intentForm(decide)).toBeUndefined();
});

test("#2255 matched and reported capabilities have different floors and require both exports", () => {
  for (const version of ["2.0.0", "3.1.9", "3.2.0", "4.0.0", "4.3.0", "5.0.0", "4.bad"]) {
    const api = { ...core, CORE_CONTRACT: version } as typeof core;
    expect(matchedCapable(api)).toBe(["3.2.0", "4.0.0", "4.3.0"].includes(version));
    expect(decisionCapable(api)).toBe(version === "4.3.0");
  }
  for (const name of ["applyConductorAction", "conductorSnapshot"]) {
    const api = { ...core, [name]: undefined };
    expect(matchedCapable(api)).toBe(false);
    expect(decisionCapable(api)).toBe(false);
  }
});
