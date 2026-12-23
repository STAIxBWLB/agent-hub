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

test("the standalone dashboard embeds the entire typed guidance table unchanged", () => {
  const literal = html.slice(start, end).match(/const guidance = (\{[\s\S]*?\n  \});/);
  if (!literal?.[1]) throw new Error("dashboard sync guidance literal missing");
  expect(JSON.parse(literal[1])).toEqual(syncState.MEMORY_SYNC_GUIDANCE);
  expect(Object.keys(syncState.MEMORY_SYNC_GUIDANCE.categories).sort()).toEqual([...new Set(syncState.MEMORY_SYNC_FAILURE_CATEGORIES)].map(category => "category:" + category).sort());
});

test("every cause and category agrees across status, the actual log formatter and the standalone dashboard", () => {
  const causes = Object.keys(syncState.MEMORY_SYNC_GUIDANCE.causes) as syncState.MemorySyncCause[];
  for (const cause of causes) {
    for (const category of [undefined, ...new Set(syncState.MEMORY_SYNC_FAILURE_CATEGORIES)]) {
      for (const progress of [undefined, { mayHavePublished: true as const }]) {
        const { state } = syncState.reduceMemorySync(syncState.initialMemorySyncState(), { type: "failure", at: 1, cause, category, progress });
        const view = syncState.memorySyncView(state, "enabled");
        const expected = syncState.memorySyncNextStep(cause, category, progress);
        expect(expected.trim()).not.toBe("");
        expect(view.nextStep).toBe(expected);
        const untrusted = { ...view, nextStep: canary, writerCategory: canary, writerCauseClass: canary, error: canary, label: canary };
        const cli = memorySyncLine(untrusted), ui = dashboard(untrusted), log = syncState.memorySyncFailureLine(untrusted);
        const label = cli.match(/^failed \(([^)]+)\)/)?.[1];
        if (!label) throw new Error("missing failure wording for " + cause);
        expect(ui).toContain("failed (" + label + ")");
        expect(log).toStartWith("hub memory sync failed: " + label + "; next: " + expected);
        for (const line of [cli, ui, log]) {
          expect(line).toContain("next: " + expected);
          expect(line).not.toContain(canary);
          expect(line).not.toContain("attestation refused");
          expect(line.includes("some data may already have been published")).toBe(!!progress);
        }
        expect(cli).toEndWith("next: " + expected);
        expect(ui).toEndWith("next: " + expected);
      }
    }
  }
});

test("the pinned refusal categories and non-refusal causes choose their own recovery", () => {
  for (const [cause, category, action] of [
    ["binding", "epoch", "active epoch"],
    ["binding", "source-selection", "close other memory writers"],
    ["policy", "policy", "reload the host"],
    ["remote", "remote", "private and reachable"],
    ["writer", "writer-pin", "--writer-root"],
    ["bound", "size-bound", "retain the inputs"],
    ["lock", "lock", "wait for its owner"],
    ["unknown", "other", "report the category and phase"],
    ["unknown", "refusal", "report the category and phase"],
    ["unknown", "local", "profile-check"],
    ["transport", undefined, "run ahub memory sync as a person"],
    ["unknown-outcome", "policy", "recheck amem sync --status and the private remote"],
    ["unavailable", "unavailable", "held projects"],
    ["checkpoint-pending", "checkpoint-pending", "--checkpoint --resume"],
    ["checkpoint-refused", "checkpoint-refused", "--checkpoint --discovered-writers"],
  ] as const) expect(syncState.memorySyncNextStep(cause, category)).toContain(action);
  expect(syncState.memorySyncStructuredFailure({ failure: { cause: "writer-renewal", category: "writer-pin" } }))
    .toEqual({ cause: "writer", category: "writer-renewal" });
});

test("a latched refusal outranks renewal, but renewal alone never fabricates attestation fields", () => {
  const failure = { type: "failure", cause: "writer", category: "writer-renewal", at: 1 } as const;
  for (const writer of [{}, { writerCategory: "host package", writerCauseClass: "changed" }]) {
    const { state } = syncState.reduceMemorySync(syncState.initialMemorySyncState(), { ...failure, ...writer });
    const view = syncState.memorySyncView(state, "enabled");
    const latched = !!view.writerCategory;
    const label = latched ? "writer attestation refused: host package, changed" : "writer renewal pending";
    expect(view.nextStep).toContain(latched ? "repair the amem install" : "amem migrate --sync-placement --resume");
    for (const line of [memorySyncLine(view), dashboard(view)]) expect(line).toContain(label);
    const log = syncState.memorySyncFailureLine(view);
    expect(log).toContain(latched ? "writer (host package, changed)" : label);
    for (const line of [memorySyncLine(view), dashboard(view), log]) {
      expect(line).toContain(view.nextStep!);
      expect(line.includes("--abandon")).toBe(!latched);
    }
  }
});

test("unknown fields and prototype keys never supply sync guidance", () => {
  for (const key of [canary, "__proto__", "constructor", "toString"]) {
    const sync = { state: "failed", cause: key, category: key, writerCategory: canary, writerCauseClass: canary, nextStep: canary };
    for (const line of [memorySyncLine(sync), dashboard(sync)]) {
      expect(line).toContain("failed (unknown)");
      expect(line).not.toContain(key);
      expect(line).not.toContain(canary);
    }
  }
});

test("a configured legacy remote that fails lookup gets reachability guidance", () => {
  const failure = syncState.classifyMemorySyncFailure("generation remote lookup failed");
  expect(syncState.memorySyncGuidance(failure).nextStep).toContain("private and reachable");
});

test("the daemon log ignores malformed diagnostics as well as payload advice", () => {
  const payload = JSON.parse(JSON.stringify({ state: "failed", cause: canary, origin: canary, phase: canary, category: canary,
    bound: { kind: canary, observed: 2, limit: 1 }, nextStep: canary, declinedCount: canary, progress: { entries: canary,
      exportedCount: canary, withheldCount: canary, completedPublications: canary, publications: canary } }));
  for (const line of [syncState.memorySyncFailureLine(payload), memorySyncLine(payload), dashboard(payload)]) {
    expect(line).not.toContain(canary);
    expect(line).toContain("run ahub memory sync as a person");
  }
});

test("unrecognized writer details keep the legacy fallback without claiming a refusal or renewal", () => {
  const sync = { state: "failed", cause: "writer", writerCategory: canary, nextStep: canary } as const;
  for (const line of [memorySyncLine(sync), dashboard(sync), syncState.memorySyncFailureLine(sync)]) {
    expect(line).toContain("unknown, unavailable");
    expect(line).not.toContain("attestation refused");
    expect(line).not.toContain("renewal pending");
    expect(line).not.toContain(canary);
  }
});

// #2454 item 2: the manual `ahub memory sync` gives the same next step as `ahub status`, and claims no layout of its own (the CLI is not the daemon).
test("host package, missing: the CLI text and JSON give the upgrade remedy and name no layout (#2454 AC2)", () => {
  const render = refusalRenderers();
  const refusal: WriterRefusal = { category: "host package", causeClass: "missing" };
  const text = render.text(new Error(canary), refusal);
  const json = JSON.parse(render.json(JSON.stringify({ ok: false, pushed: false, entries: 0, error: canary }), refusal)) as { error: string; nextStep: string };
  for (const line of [text, json.error, json.nextStep]) {
    expect(line).toContain("not an admitted writer");
    expect(line).toContain("ahub upgrade --to");
    expect(line).not.toContain("repair the amem install");
    expect(line).not.toContain("source-<digest>");
  }
});

test("the other writer refusals keep their text (#2454 AC2)", () => {
  const render = refusalRenderers();
  for (const refusal of [{ category: "host package", causeClass: "changed" }, { category: "running CLI", causeClass: "missing" }, { category: "declared writer", causeClass: "changed" }] as WriterRefusal[]) {
    expect(render.text(new Error(canary), refusal)).toContain("repair the amem install");
    expect(JSON.parse(render.json(JSON.stringify({ ok: false, pushed: false, entries: 0 }), refusal)).nextStep).toContain("repair the amem install");
  }
});
