import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CandidateStore, CaptureStore, MemoryStore } from "@staix/agent-mem";
import { MemoryClient } from "../src/memory/client.ts";

/** One capture client on its own home, with the clock stopped. */
function rig() {
  const home = mkdtempSync(join(tmpdir(), "ahub-same-clock-"));
  const store = new MemoryStore({ home }), candidates = new CandidateStore({ home });
  const client = new MemoryClient({ project: "project-a", store, candidates, check() {}, screen: rows => rows, publicText: () => true, log() {}, capture: () => ({ home }) });
  const append = (event: { excerpt: string; paths?: string[]; sourceId?: string; toolUseId?: string }) => client.appendCapture({ project: "project-a", agent: "local", event: "PostToolUse", ...event });
  const stored = <T>(read: (store: CaptureStore) => T): T => {
    const opened = new CaptureStore({ home, project: "project-a" });
    try { return read(opened); } finally { opened.close(); }
  };
  setSystemTime(new Date("2026-12-27T00:00:00.000Z"));
  return {
    base: store.dir, append, excerpts: () => stored(opened => opened.rows().map(row => row.excerpt.trim()).sort()),
    spoolIds() {
      const db = new Database(join(stored(opened => opened.dir), "capture.db"), { readonly: true });
      try { return db.query<{ spool_id: string | null }, []>("SELECT spool_id FROM rows ORDER BY id").all().map(row => row.spool_id); } finally { db.close(); }
    },
    end() { setSystemTime(); client.close(); candidates.close(); store.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("#2523 events without a source or tool id all stay stored at one clock tick", async () => {
  const r = rig();
  try {
    for (const event of [{ excerpt: "first" }, { excerpt: "first" }, { excerpt: "second" }, { excerpt: "<privateer>alpha" }, { excerpt: "<privateer>beta" }]) await r.append(event);
    expect(r.excerpts()).toEqual(["<privateer>alpha", "<privateer>beta", "first", "first", "second"]);
    expect(r.spoolIds()).toEqual([null, null, null, null, null]);
  } finally { r.end(); }
});

test("#2523 a repeat of one identified call is kept once, and a different call at the same clock tick stays", async () => {
  const r = rig();
  try {
    for (const event of [{ sourceId: "source-1" }, { sourceId: "source-1" }, { sourceId: "source-2" }, { toolUseId: "tool-1" }, { toolUseId: "tool-1" }]) await r.append({ excerpt: "same text", ...event });
    expect(r.excerpts()).toEqual(["same text", "same text", "same text"]);
  } finally { r.end(); }
});

for (const [name, texts] of [
  ["a value the home's screen withholds", ["shown WITHHELD-one", "shown WITHHELD-two"]],
  ["the text of a private span", ["shown <private>one</private>", "shown <private>two</private>"]],
] as const) test(`#2523 ${name} never decides the stored capture identity`, async () => {
  const identity = async (excerpt: string) => {
    const r = rig();
    try {
      writeFileSync(join(r.base, "amem.config.json"), JSON.stringify({ piiPatterns: ["WITHHELD-"] }));
      await r.append({ excerpt, sourceId: "source-1" });
      await r.append({ excerpt });
      expect(r.excerpts().join()).not.toMatch(/one|two/);
      return r.spoolIds();
    } finally { r.end(); }
  };
  const ids = await identity(texts[0]);
  expect(ids).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), null]);
  expect(await identity(texts[1])).toEqual(ids);
});
