import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { Envelope } from "../src/hub/envelope.ts";
import { assign, parseRouting } from "../src/hub/routing.ts";
import { selectReviewerPool } from "../src/hub/reviewer-pool.ts";
import { reviewerPoolConfig } from "../src/hub/reviewer-pool-config.ts";
import type { PeerState } from "../src/hub/envelope.ts";

// #820: review.same_family = "never" keeps a reviewer of the owner's family from ever being assigned.
type Options = NonNullable<Parameters<typeof assign>[3]>;
const routing = parseRouting('[local]\nfixed_model="fixture"\n[classes.implement]\npeers=["codex"]\n[classes.review]\npeers=["claude", "codex"]\n');
const work = { id: 7, class: "implement" as const, signals: [] };
const states: Record<string, PeerState> = { codex: "idle", claude: "idle", "codex-review": "idle" };
const fresh = { "codex-review": { kind: "codex", roles: ["reviewer"], start_mode: "headless" as const, review_mode: "fresh" as const } };
const siblings = { "codex-a": { kind: "codex" }, "codex-b": { kind: "codex" } };
const ownerOk = { ownerIsolation: { "codex-a": true } };
const planner = { claude: ["planner", "reviewer"], "codex-review": ["reviewer"], codex: ["implementer"] };

const pool = (sameFamily?: "fallback" | "never", extra: Options = {}, state = states) =>
  assign(work, state, routing, { instances: fresh, roles: planner, candidates: ["codex"], reviewPool: { pool: ["codex"], ...(sameFamily ? { sameFamily } : {}) }, ...extra });
const legacyStates: Record<string, PeerState> = { "codex-a": "idle", "codex-b": "idle", claude: "idle" };

test("same-family policy does not nominate an automatic reviewer", () => {
  for (const mode of [undefined, "fallback", "never"] as const) {
    const result = pool(mode);
    expect(result.owner).toBe("codex");
    expect(result.reviewer).toBeUndefined();
    expect(result.trace.some(line => line.includes("reviewer candidate") || line.includes("reviewer pool"))).toBe(false);
  }
});

test("AC3 never refuses a manually named same-family reviewer with the stated text, in both paths", () => {
  const refused = (result: ReturnType<typeof assign>, peer: string, owner = "codex") => {
    expect(result.reviewer).toBeUndefined();
    expect(result.refusals).toContainEqual(expect.objectContaining({ peer, role: "reviewer", code: "family", reason: `same family as ${owner}; review.same_family is never` }));
  };
  refused(pool("never", { namedReviewer: "codex-review" }), "codex-review");
  refused(assign(work, legacyStates, routing, { instances: siblings, ...ownerOk, roles: { "codex-a": ["implementer"], "codex-b": ["reviewer"] }, candidates: ["codex-a"], namedReviewer: "codex-b", reviewPool: { pool: ["claude"], sameFamily: "never" } }), "codex-b", "codex-a");
  // fallback: the same nomination is allowed only when no other family is eligible (today's rule)
  expect(pool("fallback", { namedReviewer: "codex-review" }).reviewer).toBeUndefined();
  expect(pool("fallback", { namedReviewer: "codex-review" }, { ...states, claude: "offline" }).reviewer).toBe("codex-review");
  expect(pool("never", { namedReviewer: "codex-review" }, { ...states, claude: "offline" }).reviewer).toBeUndefined();
  // an other-family nomination is untouched
  expect(pool("never", { namedReviewer: "claude" }).reviewer).toBe("claude");
});

test("the selector skips its last-resort same-family loop only under never", () => {
  const candidates = [{ id: "codex-review", kind: "codex", family: "codex" }];
  expect(selectReviewerPool({ pool: ["codex"], candidates, implementerFamily: "codex", seed: 1 })).toMatchObject({ reviewer: "codex-review", reason: "same-family fallback" });
  expect(selectReviewerPool({ pool: ["codex"], candidates, implementerFamily: "codex", seed: 1, sameFamily: "never" })).toMatchObject({ reviewer: null, blocked: "no reviewer can run" });
});

test("AC4 config: same_family validates as fallback or never and stays out of the result unless never", async () => {
  const defaults = ["alpha"];
  expect(reviewerPoolConfig({}, defaults, defaults)).toEqual({ pool: defaults, rerotate: false });
  expect(reviewerPoolConfig({ same_family: "fallback" }, defaults, defaults)).toEqual({ pool: defaults, rerotate: false });
  expect(reviewerPoolConfig({ same_family: "never" }, defaults, defaults)).toEqual({ pool: defaults, rerotate: false, sameFamily: "never" });
  for (const bad of ["always", true, 1, null]) expect(() => reviewerPoolConfig({ same_family: bad }, defaults, defaults)).toThrow("review.same_family");
  const { validateRawConfig } = await import("../src/hub/config-apply.ts");
  expect(() => validateRawConfig({ review: { same_family: "never" } })).not.toThrow();
  expect(() => validateRawConfig({ review: { same_family: "sometimes" } })).toThrow("review.same_family");
});

// The board boundary passes the policy to explicit reviewer assignment.

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
class Quiet extends BasePeer {
  readonly seen: Envelope[] = [];
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver(envs: Envelope[]) { this.seen.push(...envs); }
}
async function rig(sameFamily: "fallback" | "never", claudeUp = true) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-same-family-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  const tasks = new Tasks({
    cwd, board, bus, project: "fixture", instances: () => fresh, roles: planner, notify: () => {},
    review: { adaptive: false, min_reviews: 5, same_family: sameFamily },
    routing: () => parseRouting('[local]\nfixed_model="fixture"\n[classes.summarize]\npeers=["codex"]\n[classes.review]\npeers=["claude", "codex"]\n'), reviewOnly: () => true,
  });
  for (const id of ["codex", "claude", "codex-review"]) { const peer = new Quiet(id); bus.add(peer); await peer.start(); if (id === "claude" && !claudeUp) await peer.stop(); }
  const task = board.propose("user", { title: "Review implementation", class: "summarize" });
  board.update(task.id, "codex", "accepted", { owner: "codex", state: "in_progress", refs: { commit: "a".repeat(40) } });
  cleanups.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { tasks, task };
}

test("AC3 Tasks.assignTo refuses a same-family reviewer under never with the stated text", async () => {
  const { tasks, task } = await rig("never");
  await expect(tasks.assignTo(task.id, "codex-review", "user", true, "reviewer")).rejects.toThrow("same family as codex; review.same_family is never");
  expect(await tasks.assignTo(task.id, "claude", "user", true, "reviewer")).toMatchObject({ reviewer: "claude" });
});

test("route explain emits no reviewer selection under either same-family setting", async () => {
  for (const mode of ["never", "fallback"] as const) {
    const { tasks, task } = await rig(mode);
    expect(tasks.explain(task.id).some(line => /^\s*(reviewer candidate|reviewer pool|reviewer:)/.test(line))).toBe(false);
  }
});
