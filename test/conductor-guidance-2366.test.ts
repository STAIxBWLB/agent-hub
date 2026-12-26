import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { conductorOperation } from "../src/hub/operational-authority.ts";
import { ROLE_TEXT } from "../src/hub/hub-tools.ts";
import { PERSON_COMMAND_INSTRUCTION } from "../src/hub/envelope.ts";
import { renderHeldHint } from "../src/hub/delivery-hints.ts";

const block = readFileSync(new URL("../templates/AGENTS.block.md", import.meta.url), "utf8");

test("#2402 the role and shipped instructions distinguish AREV from a peer reviewer", () => {
  for (const text of [block, ROLE_TEXT.conductor!]) {
    expect(text).toContain("AREV records the verdict on filing");
    expect(text).toContain("conductor or person readies and merges");
    expect(text).toContain("peer reviewer handles both");
  }
  expect(ROLE_TEXT.conductor).toContain("hub_task_assign (role reviewer)");
});

test("#2366 the shipped person steps match CLI admission and require direct instructions", () => {
  for (const form of ["accept", "accept-departure", "record", "release-assign", "train", "plan-review", "authorize-release"]) {
    expect(classifyPeerCommand("sdlc", [form])).toBe("conductor");
    expect(block).toContain("`" + form + "`");
  }
  expect(classifyPeerCommand("sdlc", ["train", "report"])).toBe("console");
  expect(classifyPeerCommand("arev", ["decide"])).toBe("console");
  expect(block).toContain("/agent-hub:ahub");
  for (const text of [block, PERSON_COMMAND_INSTRUCTION]) {
    expect(text).toContain("options and evidence");
    expect(text).toContain("naming the target");
    expect(text).toContain("never count");
  }
});

test("#2292 peers can list public metadata, only the person or conductor can inspect details", () => {
  expect(classifyPeerCommand("queue", ["list", "--json"])).toBe("allowed");
  expect(classifyPeerCommand("queue", ["show", "delivery"])).toBe("conductor");
  expect(conductorOperation("queue", ["show", "delivery"])).toBe("queue show");
  for (const text of [block, PERSON_COMMAND_INSTRUCTION]) {
    expect(text).toContain("ahub queue list --json");
    expect(text).toContain("person or conductor");
    expect(text).not.toContain("queue show <");
  }
  for (const state of ["accepted", "needs_review"]) {
    const row = { id: "held", state, createdAt: 1000, senders: ["user"], kinds: ["task"], secret: "WITHHELD" };
    const hint = renderHeldHint({ count: 1, rows: [row], truncated: false }, 2000);
    expect(hint).toContain("person or conductor");
    expect(hint).not.toMatch(/WITHHELD|revision \d|<shown revision>|hub_delivery_resolve/);
  }
});
