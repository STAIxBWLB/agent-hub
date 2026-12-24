# Loop-stall baseline for #2287

Synthetic data only. Harness: `scripts/benchmarks/loop-stalls-2287.ts`. Aggregates only, no fix and no retention change.

## Method

- 12 cells, 3 repeats each (36 runs), 60 s idle and 60 s active windows, seed 2287, one cell at a time on one machine (darwin arm64, 64 GiB).
- Cells: A-large (about 2,000 deliveries, 17 MB payload), A-small, A-turn-end, A-memory (native memory on, 2,000 notes), and B snapshot on/off by target empty/full, each with and without the counted variant.

## Result

- All 36 runs completed. Stalls were 0 in the idle, active and startup windows of every cell. Max stall 0 ms.
- Blocked-loop samples: 0 everywhere except A-memory, 1 per repeat.
- Request p95 stayed between 64 and 124 ms in every cell, with no pattern by cell.
- Daemon CPU stayed under 1.1 s per cell. A-turn-end and A-memory were the highest.

## Reading

- No cell reproduced a loop stall, so AC1 to AC4 are not met by this baseline. The PR refs #2287 and does not close it.
- The single A-memory blocked-loop sample per run is the only signal. Recommendation: extend the memory cell with larger note counts and a concurrent reader before attributing it.
- Recommendation: replay from a real-size hub store, which this harness deliberately does not use.
