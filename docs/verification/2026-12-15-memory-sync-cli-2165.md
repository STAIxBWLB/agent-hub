# First placement sync on macOS (Refs #1260)

The first JSON sync in `test/memory-sync-cli-2165.test.ts` used 286 Git processes just to look up optional adapter metadata. Removing those lookups when both hub config files are absent left **5,764 ms** of the existing 8,000 ms child deadline in a local run.

## Evidence from CI

macOS shard 3/5 reported exit 137 at line 112 on [PR #2204](https://github.com/STAIxBWLB/agent-hub/actions/runs/49423639321/job/152130581885) and [PR #2209](https://github.com/STAIxBWLB/agent-hub/actions/runs/49455611067/job/152240059084). Both passed on the second attempt at the same respective commits. The logs time the whole test, including three migration children. They cannot tell us the duration of an individual Git call on either runner.

## Local measurements

Compared `ddff329e91f7c802dd2b56113a3f74b227af1ba8` and the change to `loadConfig` on arm64 macOS with Bun 1.4.4 and agent-mem 0.55.0. Each run used the test's fresh synthetic project, two notes, private memory home and local bare remote. The parent measured elapsed time from spawning the first sync through child exit. Each row below is a separate run per revision.

| First JSON sync | Base (ms) | Change (ms) |
| --- | ---: | ---: |
| Parent timer only | 5,446 | 2,236 |
| Child with timing probes | 5,713 | 2,330 |
| Child with an extra 12 ms per Git root lookup | 8,006 (exit 137) | 2,182 (exit 0) |

The delay experiment used a temporary Bun preload in the sync child. It called `Bun.sleepSync(12)` immediately before each real synchronous `git rev-parse --show-toplevel` invocation. This reproduced the same failure on the base. The delay models a slower runner. It was never measured on CI.

The timing preload recorded the following spans using `performance.now()`. Nested rows overlap. Git covers child launch through completion. SQLite covers query, execution and close calls.

| Span or count | Base | Change |
| --- | ---: | ---: |
| Child start to CLI memory command | 253 ms | 202 ms |
| Project and store setup through initial binding check | 93 ms | 66 ms |
| agent-mem command including host callbacks and Git transport | 5,356 ms | 2,052 ms |
| Git processes across the child | 351 / 3,844 ms | 65 / 898 ms |
| Git root lookups from adapter discovery | 286 | 0 |
| Host policy input reads in the version callback | 284 / 2,930 ms | 284 / 25 ms |
| Binding assertions in that callback | 284 / 397 ms | 284 / 319 ms |
| Writer attestation callbacks | 31 / 449 ms | 29 / 359 ms |
| SQLite calls | 19 ms | 15 ms |

Each policy version check called `loadConfig`. Before returning defaults it built an instance catalog, which called `stateDirFor` and launched Git to locate the project root. Opening the store and constructing the screen added two more lookups. The loader now reads both config layers on every call and skips discovery only when there are no layers and no explicit adapter definitions. Writer checks and the memory core are unchanged. The core renews proofs based on elapsed time as well as publication boundaries.

## Regression checks

Run `bun test --timeout 20000 test/config-empty-layers-1260.test.ts test/memory-sync-cli-2165.test.ts` with the locked dependencies installed. The new test detects Git launches without a timing threshold, checks that newly created or malformed config files take effect immediately and exercises explicit adapter validation. The original test retains its child deadline, successful push and changed or missing writer assertions.
