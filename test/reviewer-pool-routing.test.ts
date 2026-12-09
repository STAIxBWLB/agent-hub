import { expect, test } from "bun:test";
import { assign, parseRouting } from "../src/hub/routing.ts";
import type { PeerState } from "../src/hub/envelope.ts";

const instances = {
  "claude-review": { kind: "claude", roles: ["reviewer"], start_mode: "headless" },
  "claude-two": { kind: "claude", roles: ["reviewer"], start_mode: "headless" },
  "claude-channel": { kind: "claude" },
};
const roles = { "claude-review": ["reviewer"], "claude-two": ["reviewer"], "claude-channel": ["reviewer"] };
const routing = parseRouting('[local]\nfixed_model="fixture"\n[classes.implement]\npeers=["codex"]\n[classes.review]\npeers=["claude", "codex"]\n');
const work = { id: 1, class: "implement" as const, signals: [] };
const states: Record<string, PeerState> = { codex: "idle", claude: "idle", "claude-review": "idle", "claude-two": "idle", "claude-channel": "idle" };
type Options = NonNullable<Parameters<typeof assign>[3]>;
const options: Options = { instances, roles, candidates: ["codex"], reviewPool: { pool: ["claude"] } };
const choose = (extra: Options = {}, state = states) => assign(work, state, routing, { ...options, ...extra });

test("declared reviewers leave automatic owner routing unchanged and produce no pool trace", () => {
  const result = choose();
  expect(result.owner).toBe("codex");
  expect(result.reviewer).toBeUndefined();
  expect(result.trace.some(line => /reviewer (pool|candidate)/.test(line))).toBe(false);
  expect(choose({ reviewPool: undefined })).toEqual(result);
});

test("explicit reviewer nominations retain the existing independence guard outside automatic pool selection", () => {
  const result = choose({ candidates: ["claude"], namedReviewer: "claude-review" });
  expect(result.reviewer).toBeUndefined();
  expect(result.refusals).toContainEqual(expect.objectContaining({ peer: "claude-review", code: "family" }));
  expect(result.trace.some(line => line.includes("reviewer pool"))).toBe(false);
});
test("PII routing stays outside the cloud reviewer pool", () => {
  const result = assign({ ...work, signals: ["pii"] }, states, routing, options);
  expect(result.reviewer).toBe("user");
  expect(result.trace.some(line => line.includes("reviewer pool"))).toBe(false);
});
test("unavailable adapter remains ineligible when explicitly named", () => {
  for (const kind of ["agy"]) {
    const id = `${kind}-review`, declarations = { [id]: { kind, roles: ["reviewer"], start_mode: "headless", review_mode: "fresh" as const } };
    const result = assign(work, { codex: "idle", [id]: "idle" }, routing, { candidates: ["codex"], roles: { [id]: ["reviewer"] }, instances: declarations, reviewPool: { pool: ["claude", "codex"] } });
    expect(result.reviewer).toBeUndefined();
    const named = assign(work, { codex: "idle", [id]: "idle" }, routing, { candidates: ["codex"], roles: { [id]: ["reviewer"] }, instances: declarations, namedReviewer: id });
    expect(named.reviewer).toBeUndefined();
    expect(named.trace.join("\n")).toContain("agy is an implementer peer (#485)");
  }
});
