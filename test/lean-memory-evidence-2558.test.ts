import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeFacts } from "../src/hub/code-facts.ts";
import { eventLog, readEvents } from "../src/hub/events.ts";
import { exportEvents } from "../src/hub/events-export.ts";
import { realPath } from "../src/hub/project.ts";

const head = "b".repeat(40);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture(duplicate?: "callers" | "callees") {
  const home = realPath(mkdtempSync(join(tmpdir(), "ahub-2558-")));
  const root = join(home, "repo"), log = join(home, "events.jsonl");
  mkdirSync(root);
  const facts = new CodeFacts({ leanMemory: true, env: { HOME: home, PATH: home + ":/usr/bin:/bin" }, evidence: eventLog(log) });
  cleanup.push(async () => { await facts.close(); rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(home, "alean"), `#!/bin/sh
echo "$1" >> "$HOME/calls"
if [ "$1" = --version ]; then echo 'alean 0.10.0'; exit 0; fi
cat "$HOME/$2"
`, { mode: 0o755 });
  const def = { path: "a.ts", owner: "Box", kind: "method", line: 1, end_line: 2 };
  for (const verb of ["callers", "callees"]) {
    const definitions = verb === duplicate ? [def, { ...def, line: 5, end_line: 6 }] : [def];
    writeFileSync(join(home, verb), JSON.stringify({
      kind: "lean.facts", v: 1, root, head, engine: "native 0.10.0", status: "known", floor: true,
      query: { verb, arg: "run", in: def.path }, defs: definitions.length, definitions, symbols: [],
      skipped: { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 },
    }));
  }
  return { home, root, log, facts };
}

test("#2558 rejected memory names start no process and emit nothing", async () => {
  const { facts, root, home, log } = fixture();
  expect(await facts.exists(root, head, "Box->run", { file: "a.ts" })).toEqual({ state: "unknown" });
  expect(await facts.neighbours(root, head, "a.ts:-bad")).toEqual({ state: "unknown" });
  expect(existsSync(join(home, "calls"))).toBe(false);
  expect(readEvents(log)).toEqual([]);
});

for (const verb of ["callers", "callees"] as const) {
  test(`#2558 multiple definitions in ${verb} produce one ambiguous memory event`, async () => {
    const { facts, root, log } = fixture(verb);
    expect(await facts.neighbours(root, head, "a.ts:run")).toEqual({ state: "unknown" });
    const events = readEvents(log);
    expect(events).toHaveLength(1);
    expect(events).toMatchObject([{ type: "lean_evidence", query: "memory", state: "unknown",
      reason: "ambiguous", ms: expect.any(Number), bytes: expect.any(Number), version: "0.10.0" }]);
    const { rows } = exportEvents(log, { projectId: "fixture", limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("lean_evidence");
    expect(rows[0]).not.toHaveProperty("reason");
  });
}

test("#2558 an existence lookup can still report multiple definitions as known", async () => {
  const { facts, root, log } = fixture("callers");
  expect(await facts.exists(root, head, "run", { file: "a.ts" })).toMatchObject({
    state: "known", value: { exists: true, ambiguous: true },
  });
  const events = readEvents(log);
  expect(events).toMatchObject([{ query: "memory", state: "known" }]);
  expect(events[0]).not.toHaveProperty("reason");
});

test("#2558 a malformed reply claiming multiple definitions still reports format", async () => {
  const { facts, root, log, home } = fixture();
  writeFileSync(join(home, "callers"), '{"defs":2}');
  expect(await facts.neighbours(root, head, "a.ts:run")).toEqual({ state: "unknown" });
  expect(readEvents(log)).toMatchObject([{ query: "memory", state: "unknown", reason: "format" }]);
});
