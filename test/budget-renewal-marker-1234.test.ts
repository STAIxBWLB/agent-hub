import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";

const hooks = { pause() {}, resume() {}, resumed() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined, attached: () => false, canHandOff: () => false, handoff: async () => [], notify() {} };
const SECRET = "row-secret-1234";

/** A hub.db whose budget_renewals holds one row built from `over`, closed so the constructor reopens it. */
function seeded(over: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-marker-1234-"));
  const path = join(dir, "hub.db");
  new Budget(path, DEFAULT_BUDGET, hooks).close(); // creates the tables
  const row = { peer: SECRET, at: 1_800_000_000_000, mode: "reset", discarded: "{}", runtime: "rt", ordering: 1, ...over };
  const db = new Database(path);
  db.run("INSERT INTO budget_renewals (peer, at, mode, discarded, runtime, ordering) VALUES (?, ?, ?, ?, ?, ?)", [row.peer as string, row.at as number, row.mode as string, row.discarded as string, row.runtime as string, row.ordering as number]);
  const before = db.query("SELECT * FROM budget_renewals").all();
  db.close();
  return { dir, path, before };
}

const RECOVERY = "stop the hub and restore a trusted hub.db backup before retrying";

for (const [name, over] of [
  ["malformed JSON in discarded", { discarded: `{${SECRET}` }],
  ["an invalid mode", { mode: "bogus" }],
  ["a non-integer ordering", { ordering: 1.5 }],
  ["an empty runtime", { runtime: "" }],
  ["discarded that is not an object", { discarded: "[1]" }],
] as const) {
  test(`#1234 a corrupt renewal marker (${name}) fails closed with the recovery step, no row content, and leaves the row unchanged`, () => {
    const f = seeded(over);
    try {
      let message = "";
      try { new Budget(f.path, DEFAULT_BUDGET, hooks).close(); } catch (error) { message = (error as Error).message; }
      expect(message).toContain("invalid stored budget renewal marker");
      expect(message).toContain(RECOVERY);
      expect(message).not.toContain(SECRET);
      const db = new Database(f.path, { readonly: true });
      expect(db.query("SELECT * FROM budget_renewals").all()).toEqual(f.before);
      db.close();
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
}
