import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Board } from "../../src/hub/board.ts";
import { DeliveryJournal } from "../../src/hub/delivery-journal.ts";

/** Only the driver creates the directories. Never seed into an existing board. */
export function seedHeapFixture(root: string, size: number): void {
  const file = join(root, "state", "hub.db");
  if (!Number.isSafeInteger(size) || size < 0 || size > 2048 || existsSync(file)) throw new Error("invalid synthetic fixture");
  const board = new Board(file);
  try {
    for (let n = 0; n < size; n++) {
      board.propose("user", { title: "Synthetic task " + n, class: "implement", detail: "d".repeat(2048) });
    }
  } finally { board.close(); }

  // Most rows are settled. Preserve a nonempty sweep and ready-list workload without assigning a peer.
  const db = new Database(file);
  try {
    const update = db.query("UPDATE tasks SET state=?,history=? WHERE id=?");
    db.transaction(() => {
      for (let id = 1; id <= size; id++) {
        const state = id % 16 === 0 ? "proposed" : "approved";
        const history = Array.from({ length: 10 }, (_, i) => ({
          by: "user", at: 1700000000000 + i, event: !i ? "proposed" : i === 9 ? state : "fixture",
          note: id + "-" + i + " " + "h".repeat(1536),
        }));
        update.run(state, JSON.stringify(history), id);
      }
    })();
  } finally { db.close(); }

  const journal = new DeliveryJournal({ file, projectRoot: join(root, "project"), projectId: "synthetic", instanceId: "seed" });
  try {
    journal.transaction(() => {
      for (let i = 0; i < size; i++) {
        const ts = 1700000000000 + i;
        const env = { id: "env" + i, trace: "trace" + i, from: "user", to: ["codex"], hop: 0, kind: "chat" as const,
          priority: "status" as const, ts, body: "x".repeat(4096) };
        journal.createDelivery({ id: "del-" + i, peer: "codex", state: "completed", createdAt: ts, updatedAt: ts, originals: [env], out: [env] });
      }
    });
  } finally { journal.close(); }
}

const regions = { app: /^App-Specific Tag 1$/, sqlite: /SQLite/i, jit: /JIT/, malloc: /^MALLOC/i,
  stack: /Stack/i, wasm: /WebAssembly/, other: /.*/ };
type Region = keyof typeof regions;
type RegionTotals = Record<Region, number>;
export interface Footprint { physical: number; dirty: RegionTotals; reclaimable: RegionTotals }

/** footprint --format bytes. Use the kernel total, and never put labels from process mappings into output. */
export function parseFootprint(text: string): Footprint {
  const totals = () => Object.fromEntries(Object.keys(regions).map(k => [k, 0])) as RegionTotals;
  const physical = Number(/^\s*phys_footprint:\s+(\d+) B\s*$/m.exec(text)?.[1]);
  const dirty = totals(), reclaimable = totals();
  let table = false;
  for (const line of text.split("\n")) {
    if (/^\s*Dirty\s+Clean\s+Reclaimable\s+Regions\s+Category/.test(line)) { table = true; continue; }
    if (!table) continue;
    const row = /^\s*(\d+) B\s+\d+ B\s+(\d+) B\s+\d+\s+(.+?)\s*$/.exec(line);
    if (!row) continue;
    if (row[3] === "TOTAL") {
      const sum = (values: RegionTotals) => Object.values(values).reduce((s, n) => s + n, 0);
      if (physical > 0 && sum(dirty) === Number(row[1]) && sum(reclaimable) === Number(row[2])) {
        return { physical, dirty, reclaimable };
      }
      break;
    }
    const key = (Object.keys(regions) as Region[]).find(k => regions[k].test(row[3]!))!;
    dirty[key] += Number(row[1]);
    reclaimable[key] += Number(row[2]);
  }
  throw new Error("incomplete footprint categories");
}
