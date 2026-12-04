import { expect, test } from "bun:test";
import { claudeGapText, createGapHold, GAP_HOLD_MS } from "../src/adapters/claude-connection-policy.ts";

test("a held item that waits the whole hold expires once, and the text names the upgrade and its next step", async () => {
  const expired: string[] = [];
  const hold = createGapHold<string>({ holdMs: 20, expire: item => expired.push(item) });
  expect(GAP_HOLD_MS).toBe(30_000);
  expect(hold.add("a", 4)).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(expired).toEqual(["a"]);
  expect(hold.size).toBe(0);
  expect(claudeGapText("claude")).toContain("being replaced (upgrade or restart)");
  expect(claudeGapText("claude")).toContain("check ahub status");
});

test("release returns held items in arrival order and cancels their expiry", async () => {
  const expired: string[] = [];
  const hold = createGapHold<string>({ holdMs: 20, expire: item => expired.push(item) });
  hold.add("a", 4); hold.add("b", 4); hold.add("c", 4);
  expect(hold.release()).toEqual(["a", "b", "c"]);
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(expired).toEqual([]);
});

test("nothing is held past the room it is given", () => {
  const hold = createGapHold<string>({ holdMs: 1000, expire: () => {} });
  expect(hold.add("a", 1)).toBe(true);
  expect(hold.add("b", 1)).toBe(false);
  expect(hold.release()).toEqual(["a"]);
});
