import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { findForbiddenChains } from "../scripts/check-import-graph.ts";

// #1778 T2b: the Claude channel is bundled into plugins/agent-hub/server.js, so what it imports is what the bundle carries. Its configuration and role
// validation must not reach the task board, the conductor or the tooling probes. These are static imports; type-only imports are not followed.
const ROOT = resolve(import.meta.dir, "..");
const ENTRY = "src/adapters/claude-channel.ts";
// Not forbidden here: src/adapters/registry.ts (instance-config.ts still reaches it; a later slice of #1778 removes that).
const FORBIDDEN = ["src/hub/conductor.ts", "src/hub/tasks.ts", "src/hub/tooling.ts"];

test("the Claude channel does not reach the conductor, the task board or the tooling probes", () => {
  const chains = findForbiddenChains(ROOT, [ENTRY], FORBIDDEN);
  expect(chains.map(chain => `${chain.forbidden} <- ${chain.chain.join(" -> ")}`)).toEqual([]);
});

test("the scanner sees the real chains it is guarding against, so an empty result above is not a blind scan", () => {
  // tasks.ts still imports conductorPeer, requireConductor and taskShowAllowed from conductor.ts, so the scan must find that direct edge.
  const seen = findForbiddenChains(ROOT, ["src/hub/tasks.ts"], ["src/hub/conductor.ts"]);
  expect(seen.map(item => item.chain.join(" -> "))).toEqual(["src/hub/tasks.ts -> src/hub/conductor.ts"]);
});
