// #2372 T1: isolated journal replay of a full bus snapshot (2,048 seen envelopes, about 3.2 MB).
// Separates validation, serialization, SQLite statement and WAL commit, then the full persistBus call.
// Run: bun scripts/benchmarks/journal-bus-snapshot.ts [iterations]
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DeliveryJournal } from "../../src/hub/delivery-journal.ts";
import { checkedJSON, validateBus } from "../../src/hub/delivery-journal-validation.ts";
import { newEnvelope } from "../../src/hub/envelope.ts";

const iterations = Number(process.argv[2] ?? 50);
const dir = mkdtempSync(join(tmpdir(), "ahub-bench-journal-"));
const file = join(dir, "hub.db");
const journal = new DeliveryJournal({ file, projectRoot: dir, projectId: "p", instanceId: "i" });
const seen = Array.from({ length: 2048 }, (_, i) => newEnvelope("codex", `${"x".repeat(1400)}${i}`, { to: ["claude"] }));
const bus = { schemaVersion: 1, seen, queues: {}, prefaces: {}, attempts: {}, withdrawn: [], manualPaused: [] };
const bytes = JSON.stringify(bus).length;
function time(name: string, fn: () => unknown): void {
  fn();
  const times: number[] = [];
  for (let i = 0; i < iterations; i++) { const s = performance.now(); fn(); times.push(performance.now() - s); }
  times.sort((a, b) => a - b);
  console.log(`${name.padEnd(34)} median ${times[Math.floor(times.length / 2)]!.toFixed(2)} ms  p95 ${times[Math.floor(times.length * 0.95)]!.toFixed(2)} ms`);
}
console.log(`snapshot bytes ${bytes}, iterations ${iterations}, ${process.platform}`);
const checked = validateBus(bus);
time("validateBus", () => validateBus(bus));
time("checkedJSON + stringify", () => JSON.stringify(checkedJSON(checked, "bus")));
const raw = new Database(join(dir, "raw.db"));
raw.run("PRAGMA journal_mode = WAL"); raw.run("PRAGMA synchronous = FULL");
raw.run("CREATE TABLE m (id TEXT PRIMARY KEY, v TEXT NOT NULL, r INTEGER NOT NULL)"); raw.run("INSERT INTO m VALUES ('p','{}',0)");
const encoded = JSON.stringify(bus);
let n = 0;
time("sqlite update of same size (FULL)", () => raw.query("UPDATE m SET v = ?, r = ? WHERE id = 'p'").run(encoded, ++n));
time("sqlite update of 100 bytes (FULL)", () => raw.query("UPDATE m SET v = ?, r = ? WHERE id = 'p'").run("{}", ++n));
time("journal.persistBus (full path)", () => journal.persistBus(bus, []));
// Same call with its coverage refresh and hardening timed from inside, to attribute the rest of the path.
const inner = journal as unknown as { review: { refreshReviewInputCoverage: (t?: boolean) => void }; harden: () => void };
let coverage = 0, harden = 0;
const refresh = inner.review.refreshReviewInputCoverage.bind(inner.review), hard = inner.harden.bind(inner);
inner.review.refreshReviewInputCoverage = (t?: boolean) => { const s = performance.now(); refresh(t); coverage += performance.now() - s; };
inner.harden = () => { const s = performance.now(); hard(); harden += performance.now() - s; };
time("journal.persistBus (instrumented)", () => journal.persistBus(bus, []));
console.log(`  per call: refreshReviewInputCoverage ${(coverage / (iterations + 1)).toFixed(2)} ms, harden ${(harden / (iterations + 1)).toFixed(2)} ms`);
console.log(`journal WAL bytes ${(() => { try { return statSync(`${file}-wal`).size; } catch { return 0; } })()}`);
journal.close(); raw.close(); rmSync(dir, { recursive: true, force: true });
