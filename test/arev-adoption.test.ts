import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEventLine } from "../src/hub/events.ts";
import { parseExecutionReference } from "../src/hub/execution-reference.ts";

let home: string;
let previousHome: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ahub-arev-adoption-"));
  previousHome = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.AGENTHUB_HOME;
  else process.env.AGENTHUB_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

test("AREV review records round-trip as opaque execution references", () => {
  const ref = { v: 1, tool: "arev", projectKey: "fixture-project", kind: "review", id: "review-record-1", revision: "a".repeat(40) } as const;
  expect(parseExecutionReference(JSON.parse(JSON.stringify(ref)))).toEqual(ref);
});

test("historical OCR tooling events still parse", () => {
  const event = { v: 1, at: "2026-10-12T00:00:00.000Z", type: "tooling", peer: "claude", addons: [{ name: "open-code-review", version: "2.0.0" }] } as const;
  expect(parseEventLine(JSON.stringify(event)) as unknown).toEqual(event);
});
