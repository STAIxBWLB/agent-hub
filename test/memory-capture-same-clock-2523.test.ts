import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore, CaptureStore, MemoryStore } from "@staix/agent-mem";
import { MemoryClient } from "../src/memory/client.ts";

test("#2523 captures at one clock tick stay separate when their content differs, and an exact replay is kept once", async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-same-clock-"));
  const store = new MemoryStore({ home }), candidates = new CandidateStore({ home });
  const client = new MemoryClient({ project: "project-a", store, candidates, check() {}, screen: rows => rows, publicText: () => true, log() {}, capture: () => ({ home }) });
  setSystemTime(new Date());
  try {
    const event = { project: "project-a", agent: "local", event: "PostToolUse", excerpt: "first" };
    for (const change of [{}, {}, { paths: [] }, { excerpt: "second" }, { paths: ["source.ts"] }]) await client.appendCapture({ ...event, ...change });
    const stored = new CaptureStore({ home, project: "project-a" });
    try { expect(stored.rows().map(row => [row.excerpt, row.paths.length] as const).sort()).toEqual([["first", 0], ["first", 1], ["second", 0]]); }
    finally { stored.close(); }
  } finally {
    setSystemTime();
    client.close(); candidates.close(); store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("#2523 the text of a private span never reaches the stored capture identity", async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-private-receipt-"));
  const store = new MemoryStore({ home }), candidates = new CandidateStore({ home });
  const client = new MemoryClient({ project: "project-a", store, candidates, check() {}, screen: rows => rows, publicText: () => true, log() {}, capture: () => ({ home }) });
  setSystemTime(new Date());
  try {
    for (const excerpt of ["shown <private>one</private>", "shown <private>two</private>", "shown < PRIVATE class='x'>three", "other <private>one</private>"])
      await client.appendCapture({ project: "project-a", agent: "local", event: "PostToolUse", excerpt });
    const stored = new CaptureStore({ home, project: "project-a" });
    try { expect(stored.rows().map(row => row.excerpt.trim()).sort()).toEqual(["other", "shown"]); }
    finally { stored.close(); }
  } finally {
    setSystemTime();
    client.close(); candidates.close(); store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
