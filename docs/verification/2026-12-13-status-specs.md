# Live spec status measurements

For #2159, a live check of this checkout made 79 synchronous Git calls, down from 331 (76%). The median inspector time fell 27%. Freshness checks still account for most of the remaining Git time.

## Method

- Linux, Bun 1.4.4, isolated checkout based on 913cdd874. Use the same tree for both arms. Load the original `src/hub/specs.ts` for the baseline and the batched version for the candidate, in separate Bun processes.
- Wrap `SpecsEngine.git` to count calls and sum elapsed time. Reuse one default-config `SpecTaskInspector` for the checkout. Both arms reported 13 specs, 13 freshness rows, 12 stale, zero errors and no truncation.
- Separately, use the isolated daemon fixture in `test/specs-daemon.test.ts`. Add one module spec with 250 tracked TypeScript files. Issue a status request with specs and a concurrent quiet status from another client, in that order. Measure from dispatch until each reply. Assert zero spec errors and no specs on the quiet reply.
- Discard one warmup, take 20 sequential samples per arm and report nearest-rank percentiles in milliseconds.

| Operation | Before p50 | Before p95 | After p50 | After p95 |
|---|---:|---:|---:|---:|
| Inspector on checkout | 1155.47 | 1162.67 | 849.16 | 854.24 |
| Git portion | 1134.64 | 1140.70 | 828.56 | 833.11 |
| Fixture status with specs | 266.36 | 269.11 | 11.02 | 13.55 |
| Concurrent quiet status | 266.41 | 269.14 | 11.05 | 13.59 |

The fixture isolates literal path validation. Its times do not predict production CLI latency or cover terminal launch. The deterministic regression in `test/specs.test.ts` counts Git probes and checks fallback and live index changes.
