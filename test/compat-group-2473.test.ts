import { expect, test } from "bun:test";
import { CompatPublishInputError, compatBranch, planCompatPublish, type CompatPublishInput, type CompatPullRequest, type PublishManifestEntry } from "../scripts/compat-publish.ts";

// #2473 E1: ids of one upstream release that all qualify share one branch and one PR. Singles keep their legacy actions.
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
function summary(id: string, version: string, entry: PublishManifestEntry, pass = true) {
  return { schemaVersion: 1, id, version, runnerOS: "macos", architecture: "arm64", procedureReceipt: entry.receipt,
    generatedAt: "2026-11-07T00:00:00.000Z", bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1,
    ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "", containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false,
    outcome: pass ? "pass" : "fail", artifact: { method: "npm-exact", integrity }, integrity,
    installation: { status: "pass", cause: "ok", reason: "", nextStep: "" },
    legs: entry.legs.map(leg => ({ id: leg.id, requiredForAdmission: leg.requiredForAdmission, status: pass ? "pass" : "fail", cause: pass ? "ok" : "proof-failed", reason: "", nextStep: "" })) };
}
function group(ids: string[], version = "2.0.0", failing: string[] = []) {
  const manifest: Record<string, PublishManifestEntry> = {};
  for (const id of ids) manifest[id] = { receipt: `docs/verification/${id}.md`, autoAdmit: true, nativePlatform: "macos-arm64", runnerOS: ["macos"], install: { method: "npm-exact" },
    legs: [{ id: "native-identity", category: "macos-runner", requiredForAdmission: true, runnerOS: ["macos"] }] };
  const upstreams = Object.fromEntries(ids.map(id => [id, "npm:@vendor/cli"]));
  const input: CompatPublishInput = { manifest, candidates: ids.map(id => ({ id, version })), artifacts: ids.map(id => summary(id, version, manifest[id]!, !failing.includes(id))),
    existingPullRequests: [], dryRun: false, upstreams };
  return input;
}

test("two or three qualifying ids of one release give one branch and one PR carrying every receipt (AC1)", () => {
  for (const ids of [["pi", "qwen"], ["pi", "qwen", "zed"]]) {
    const plan = planCompatPublish(group([...ids].reverse()));
    expect(plan.actions).toHaveLength(1);
    const action = plan.actions[0]!;
    if (action.kind !== "create-group-pr") throw Error("expected a group PR");
    expect(action.ids).toEqual(ids);
    expect(action.branch).toBe(compatBranch(ids, "2.0.0"));
    expect(action.branch).toBe(`compat/${ids.join("+")}-2.0.0`);
    expect(action.receipts.map(r => r.id)).toEqual(ids);
    expect(action.unlisted).toEqual([]);
  }
});

test("for every subset of ids, planned PRs never share an upstream release (AC1)", () => {
  const ids = ["a1", "b2", "c3", "d4"];
  for (let mask = 1; mask < 1 << ids.length; mask++) {
    const subset = ids.filter((_, i) => mask >> i & 1), input = group(subset);
    const prs = planCompatPublish(input).actions.filter(a => a.kind !== "update-drift" && a.kind !== "supersede-pr");
    expect(prs).toHaveLength(1);
  }
});

test("a failed id is listed with its cause and gets no receipt or row change; the passing id still publishes (AC2)", () => {
  const plan = planCompatPublish(group(["pi", "qwen", "zed"], "2.0.0", ["qwen"]));
  const prs = plan.actions.filter(a => a.kind === "create-group-pr");
  expect(prs).toHaveLength(1);
  const pr = prs[0]!; if (pr.kind !== "create-group-pr") throw Error();
  expect(pr.ids).toEqual(["pi", "zed"]);
  expect(pr.unlisted).toEqual([{ id: "qwen", cause: "proof-failed" }]);
  expect(plan.actions.filter(a => a.kind === "update-drift").map(a => a.id)).toEqual(["qwen"]);
});

test("one passing id with a failed same-release peer takes the one-id group form on the single-id branch, listing the peer", () => {
  const plan = planCompatPublish(group(["pi", "qwen"], "2.0.0", ["qwen"]));
  expect(plan.actions.find(a => a.kind === "create-pr")).toBeUndefined();
  expect(plan.actions.find(a => a.kind === "create-group-pr")).toMatchObject({ ids: ["pi"], branch: "compat/pi-2.0.0", unlisted: [{ id: "qwen", cause: "proof-failed" }] });
});

test("ids without an upstream identity are never grouped", () => {
  const input = group(["pi", "qwen"]); delete (input as { upstreams?: unknown }).upstreams;
  expect(planCompatPublish(input).actions.map(a => a.kind)).toEqual(["create-pr", "create-pr"]);
});

test("an open group PR at the same version is updated, and an older single or group PR is superseded", () => {
  const input = group(["pi", "qwen"], "2.0.0");
  const old: CompatPullRequest = { number: 4, id: "pi", version: "1.0.0", state: "open", branch: "compat/pi-1.0.0" };
  const oldGroup: CompatPullRequest = { number: 5, id: "pi", ids: ["pi", "qwen"], version: "1.5.0", state: "open", branch: "compat/pi+qwen-1.5.0" };
  const cur: CompatPullRequest = { number: 9, id: "pi", ids: ["pi", "qwen"], version: "2.0.0", state: "open", branch: "compat/pi+qwen-2.0.0" };
  const plan = planCompatPublish({ ...input, existingPullRequests: [old, oldGroup, cur] });
  expect(plan.actions.map(a => a.kind)).toEqual(["update-group-pr", "supersede-pr", "supersede-pr"]);
  expect(plan.actions[0]).toMatchObject({ number: 9, branch: "compat/pi+qwen-2.0.0" });
  expect(plan.actions.slice(1).map(a => a.kind === "supersede-pr" ? a.number : 0)).toEqual([4, 5]);
});

test("a merged or newer PR for one member drops only that id from the group", () => {
  const input = group(["pi", "qwen", "zed"], "2.0.0");
  const merged: CompatPullRequest = { number: 3, id: "zed", version: "2.0.0", state: "merged", branch: "compat/zed-2.0.0" };
  const plan = planCompatPublish({ ...input, existingPullRequests: [merged] });
  expect(plan.actions.find(a => a.kind === "create-group-pr")).toMatchObject({ ids: ["pi", "qwen"] });
  expect(plan.actions.find(a => a.kind === "update-drift")).toMatchObject({ id: "zed", cause: "already-published" });
});

test("a malformed group PR record is refused: unsorted ids, a wrong branch or an empty list", () => {
  const input = group(["pi", "qwen"]);
  const bad = (pr: Partial<CompatPullRequest>) => () => planCompatPublish({ ...input, existingPullRequests: [{ number: 1, id: "pi", version: "1.0.0", state: "open", branch: "compat/pi+qwen-1.0.0", ids: ["pi", "qwen"], ...pr }] });
  expect(bad({ ids: ["qwen", "pi"], id: "qwen" })).toThrow(CompatPublishInputError);
  expect(bad({ branch: "compat/pi-1.0.0" })).toThrow(CompatPublishInputError);
  expect(bad({ ids: [], branch: "compat/pi-1.0.0" })).toThrow(CompatPublishInputError);
  expect(bad({ ids: ["pi"], branch: "compat/pi-1.0.0" })).not.toThrow();
  expect(bad({})).not.toThrow();
});

test("two newer PRs of different versions jointly cover one old group PR: one supersede names both replacement branches, so neither close can run before both exist", () => {
  const base = group(["pi", "qwen"], "98.0.0");
  const input: CompatPublishInput = { ...base, upstreams: {}, candidates: [{ id: "pi", version: "100.0.0" }, { id: "qwen", version: "99.0.0" }],
    artifacts: [summary("pi", "100.0.0", base.manifest.pi!), summary("qwen", "99.0.0", base.manifest.qwen!)],
    existingPullRequests: [{ number: 9, id: "pi", ids: ["pi", "qwen"], version: "98.0.0", branch: "compat/pi+qwen-98.0.0", state: "open" } as CompatPullRequest] };
  const closes = planCompatPublish(input).actions.filter(a => a.kind === "supersede-pr");
  expect(closes).toHaveLength(1);
  const close = closes[0]!;
  if (close.kind !== "supersede-pr") throw Error("expected a supersede");
  expect(close.number).toBe(9);
  expect([...close.replacementBranches ?? []].sort()).toEqual(["compat/pi-100.0.0", "compat/qwen-99.0.0"]);
});
