import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRotate, personAttached, RotationPolicy, type AttachmentFacts } from "../src/hub/rotation.ts";

type RotationInput = Parameters<RotationPolicy["evaluate"]>[1];
const DEFAULT_ROTATE = parseRotate(undefined);

const input = (over: Partial<RotationInput> = {}): RotationInput => ({ tokens: 250_000, session: "s1", turnEnded: true, toolCallOpen: false, pendingDeliveries: 0, personAttached: false, checkpointRefused: false, ...over });
const policy = (mode: "off" | "shadow" | "enforce") => new RotationPolicy(() => ({ ...DEFAULT_ROTATE, mode }));

test("rotation is off by default with the specified thresholds", () => {
  expect(DEFAULT_ROTATE).toEqual({ mode: "off", at_tokens: 200_000 });
  expect(parseRotate(undefined)).toEqual(DEFAULT_ROTATE);
  expect(parseRotate({ mode: "shadow" })).toEqual({ ...DEFAULT_ROTATE, mode: "shadow" });
  expect(parseRotate({ mode: "bogus", at_tokens: -1 })).toEqual(DEFAULT_ROTATE);
  expect(policy("off").evaluate("p", input())).toEqual({ action: "none", reason: "off" });
});

test("AC1: shadow logs each crossing once and a fresh crossing again", () => {
  const p = policy("shadow");
  expect(p.evaluate("p", input()).action).toBe("shadow");
  expect(p.evaluate("p", input()).action).toBe("none");
  expect(p.evaluate("p", input({ tokens: 10_000, session: "s2" })).reason).toBe("below");
  expect(p.evaluate("p", input({ session: "s2" })).action).toBe("shadow");
  expect(p.evaluate("p", input({ tokens: null })).reason).toBe("unknown");
});

test("only at_tokens triggers: the call-count and idle inputs are gone from the config and the policy", () => {
  expect(Object.keys(parseRotate({ mode: "shadow", after_calls: 1, after_idle_min: 1 }))).toEqual(["mode", "at_tokens"]);
  const p = policy("shadow");
  expect(p.evaluate("p", input({ tokens: 1000 })).reason).toBe("below");
});

test("AC3: never rotates with a turn, tool call or delivery open, and rotates once they clear", () => {
  const p = policy("enforce");
  expect(p.evaluate("p", input({ turnEnded: false }))).toMatchObject({ action: "wait", reason: "turn_open" });
  expect(p.evaluate("p", input({ toolCallOpen: true }))).toMatchObject({ action: "wait", reason: "tool_call_open" });
  expect(p.evaluate("p", input({ pendingDeliveries: 1 }))).toMatchObject({ action: "wait", reason: "delivery_pending" });
  expect(p.evaluate("p", input()).action).toBe("rotate");
});

test("shadow waits too and logs only once the safe point is reached", () => {
  const p = policy("shadow");
  expect(p.evaluate("p", input({ pendingDeliveries: 2 })).action).toBe("wait");
  expect(p.evaluate("p", input()).action).toBe("shadow");
});

test("AC4: a person-attached session is never rotated, with one notice per crossing", () => {
  for (const mode of ["shadow", "enforce"] as const) {
    const p = policy(mode);
    expect(p.evaluate("p", input({ personAttached: true })).action).toBe("notice");
    expect(p.evaluate("p", input({ personAttached: true })).action).toBe("none");
  }
});

test("a refused checkpoint (private turn or PII) means no rotation", () => {
  expect(policy("enforce").evaluate("p", input({ checkpointRefused: true }))).toEqual({ action: "refused", reason: "checkpoint_refused" });
  expect(policy("shadow").evaluate("p", input({ checkpointRefused: true })).action).toBe("refused");
});

test("shadow observation does not depend on context.gate: ContextWindows reports every fresh current-session reading", async () => {
  const { ContextWindows } = await import("../src/hub/context-window.ts");
  const seen: number[] = [];
  const windows = new ContextWindows({ gate: 0, stale_min: 30 }, () => true, () => 1_000_000, (_peer, reading) => { seen.push(reading.tokens ?? -1); });
  const reading = (tokens: number, sessionId = "s1") => ({ source: "codex_token_usage" as const, sessionId, measuredAt: 1_000_000, tokens, window: 400_000, used: 0.5 });
  windows.report("codex", reading(250_000), "s1");
  windows.report("codex", reading(260_000, "other"), "s1"); // another session: ignored
  expect(seen).toEqual([250_000]);
});

const headless: AttachmentFacts = { owned: true, claudeChannel: false, controlWs: false, ownerAttachment: false, standbySessions: 0, jcodeUnowned: false, headless: true, frontendProxy: "none" };

test("a hub-owned headless session is rotatable; a Codex peer configured headless with a live TUI on its frontend proxy is a person's", () => {
  expect(personAttached(headless)).toBe(false);
  expect(personAttached({ ...headless, frontendProxy: "detached" })).toBe(false);
  expect(personAttached({ ...headless, frontendProxy: "attached" })).toBe(true);
  expect(personAttached({ ...headless, frontendProxy: "unknown" })).toBe(true);
  for (const over of [{ owned: false }, { claudeChannel: true }, { controlWs: true }, { ownerAttachment: true }, { standbySessions: 1 }, { jcodeUnowned: true }, { headless: false }]) expect(personAttached({ ...headless, ...over })).toBe(true);
});

test("shadow mode asks the checkpoint request's own eligibility check (a probe), not a copy of its conditions", () => {
  const source = readFileSync(join(import.meta.dir, "../src/hub/daemon.ts"), "utf8");
  const start = source.indexOf("const apply = (checkpointRefused: boolean)");
  const hook = source.slice(start, start + 2200);
  expect(hook).toContain('requestCheckpoint(peer, "context", true)');
  expect(hook).not.toContain("contextSession(peer)");
  expect(hook).not.toContain("contextPii(peer)");
  expect(source.slice(source.indexOf("const requestCheckpoint ="), source.indexOf("const requestCheckpoint =") + 2600)).toContain('if (probe) return Promise.resolve("eligible")');
});
