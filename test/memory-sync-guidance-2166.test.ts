import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { memorySyncLine } from "../src/cli/status-lines.ts";
import { memorySyncErrorText, type WriterRefusal } from "../src/hub/memory-sync-attestation.ts";
import * as syncState from "../src/hub/memory-sync-state.ts";

const html = readFileSync(new URL("../src/ui/index.html", import.meta.url), "utf8");
const start = html.indexOf("function memorySyncLine(sync) {"), end = html.indexOf("function renderMemory(", start);
const time = html.split("\n").find(line => line.startsWith("const time ="));
if (start < 0 || end <= start || !time) throw new Error("bind the dashboard memory sync renderer and its time dependency");
const dashboard = runInNewContext(`${time}\n${html.slice(start, end)}\nmemorySyncLine`) as (sync: unknown) => string;
const canary = "PRIVATE-2166";

// Exercise the same refusal renderers as the real multi-batch CLI tests, with pinned package wire shapes
// that do not require a live import-only publication. JSON must create ordinary objects in the host realm.
function refusalRenderers() {
  const source = readFileSync(new URL("../src/cli/memory.ts", import.meta.url), "utf8");
  const from = source.indexOf("function writerRefusalText("), to = source.indexOf("function commandStores(", from);
  if (from < 0 || to <= from) throw new Error("bind the CLI writer refusal renderers");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(from, to) +
    "\nglobalThis.render = { json: writerRefusalJson, text: (error, refusal) => writerRefusalText(refusal, syncProgressFromFailure(error)) };");
  return runInNewContext(code + "\nrender", { JSON, ...syncState, memorySyncErrorText }) as {
    json(text: string, refusal: WriterRefusal): string;
    text(error: Error, refusal: WriterRefusal): string;
  };
}

for (const outcome of ["committed", "unknown", "not-needed", "not-run", "failed", "committed-extra"] as const) {
  test(`writer refusal after realm outcome ${outcome} with no push agrees in text and JSON`, () => {
    const render = refusalRenderers();
    const refusal: WriterRefusal = { category: "declared writer", causeClass: "changed" };
    const shouldWarn = outcome === "committed" || outcome === "unknown";
    for (const publication of [1, undefined]) {
      const realm = "0123456789abcdef";
      const first = { realm, outcome, publication };
      const second = { realm: "user", outcome: "failed", publication: 2 };
      const json = render.json(JSON.stringify({ ok: false, pushed: false, entries: 0, error: canary,
        placementRealms: [first, second], placementPublication: { outcome: "not-needed", exported: 0, withheld: 0 } }), refusal);
      const text = render.text(new Error(`${canary}\nrealm ${realm}: ${outcome}${publication ? " (publication 1)" : ""}\nrealm user: failed (publication 2)`), refusal);
      const receipt = JSON.parse(json);
      expect(receipt).toMatchObject({ ok: false, pushed: false, entries: 0, writerRefusal: refusal });
      expect(receipt.error).toBe(text);
      expect(text.includes("some data may already have been published")).toBe(shouldWarn);
      expect(receipt.mayHavePublished === true).toBe(shouldWarn);
      expect(receipt.progress?.mayHavePublished === true).toBe(shouldWarn);
      expect(json + text).not.toContain(canary);
      expect(json + text).not.toContain(realm);
    }
  });
}

test("dashboard keeps the seven new sync causes and follows the CLI's closed advice", () => {
  for (const cause of ["bound", "policy", "lock", "unknown-outcome", "unavailable", "checkpoint-pending", "checkpoint-refused"] as const) {
    const sync = { state: "failed", cause, category: canary, phase: canary, error: canary, nextStep: canary };
    const line = dashboard(sync);
    expect(line).toContain(`failed (${cause})`);
    expect(line).toContain(syncState.memorySyncNextStep(cause));
    expect(line).not.toContain(canary);
  }
  const unknown = dashboard({ state: "failed", cause: canary, category: canary, nextStep: canary });
  expect(unknown).toContain("failed (unknown)");
  expect(unknown).not.toContain(canary);
});

test("typed placement refusals distinguish remote access, source drift and unverifiable lock ownership", () => {
  for (const [category, cause, advice] of [
    ["remote", "remote", "private and reachable"],
    ["source-selection", "binding", "other memory writers"],
    ["lock", "unknown-outcome", "verify its owner or repair the lock"],
  ] as const) {
    const failure = syncState.memorySyncStructuredFailure({ failure: { cause: category === "lock" ? cause : "refusal", category } });
    if (!failure) throw new Error("missing structured failure");
    expect(failure.cause).toBe(cause);
    const { state } = syncState.reduceMemorySync(syncState.initialMemorySyncState(), { type: "failure", ...failure, at: 10 });
    const view = syncState.memorySyncView(state, "enabled");
    expect(view.nextStep).toContain(advice);
    const untrusted = { ...view, nextStep: canary, error: canary };
    for (const line of [dashboard(untrusted), memorySyncLine(untrusted)]) {
      expect(line).toContain(view.nextStep!);
      expect(line).not.toContain(canary);
    }
  }
  expect(syncState.memorySyncNextStep("remote")).toBe("configure a private sync remote");
  expect(syncState.memorySyncNextStep("binding")).toBe("ahub memory profile-check");
});
