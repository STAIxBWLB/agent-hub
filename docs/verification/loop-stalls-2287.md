# Daemon loop stalls (#2287)

With record capture enabled, a synthetic 2,000-line body followed by one decision blocked the loop for a median **84.345 s** in the plain replay. The same bytes on one body line followed by the same decision took **0.720 s**. Removing the marker eliminated delays above the 250 ms reporting threshold. The extra work comes from synchronously resolving the memory project for each line. This explains the synthetic stall. It does not establish the cause of every field incident or implicate SQLite overflow reads.

## Reproduction

Base 46b4b43f042df1bf3bd6e709ad6bfa1fcae0f7f2, pinned Bun 1.5.0, agent-mem 0.67.0, macOS 27.2.1 arm64, M5 Max, 64 GiB, APFS, about 778 GiB free. Admission showed normal memory and thermal conditions and about 82% idle CPU at preflight. No cache flush. Each child used a fresh synthetic project and isolated homes under private scratch. No providers or real data. Run serially under admission with a 10 minute limit per child and a two hour total budget. Use a private output directory and isolated HOME, AMEM_HOME and AGENTHUB_HOME.

```sh
bench=scripts/benchmarks/loop-stalls-2287.ts
# 57acb155c39265549e1fa9bf18f6b4a55e643d61
dot admit -- bun "$bench" --baseline --only A-capture --seed 2287 --repeat 3 --window-s 1 --output "$scratch/base.json"
# 78bbb65c8b5faeda37fc1e6d9cd32f9fd14f00a1
dot admit -- bun "$bench" --case A --baseline-file "$scratch/base.json" --only A-capture --seed 2287 --repeat 3 --window-s 1 --output "$scratch/after.json"
bun "$bench" --check "$scratch/after.json"
# d1ff19dfc5e167a2d59021af2b74497d5b00b969
dot admit -- bun "$bench" --baseline --only B --seed 2287 --repeat 3 --window-s 60 --output "$scratch/b.json"
```

## A. One final answer

The earlier 36-run mixed workload reported no qualifying idle or active stalls. Its probe missed startup, so startup was unmeasured. Two preliminary attempts to combine retained history and capture timed out on connection and are excluded. To isolate the final answer, each new child seeded 2,000 synthetic notes before daemon startup, skipped queue seeding and periodic sync, and published one turn to a synthetic peer. Idle and active windows lasted at least one second, allowing the delayed sample to drain. Each variant ran three times plain and three with timing around the real policy closure, reversing pair order on the second repeat. The baseline and instrumented replay each completed 36 runs. The 10 s threshold was crossed in both, so the conditional checkpoint experiments were unnecessary.

Each body contains 100,000 ASCII bytes including newlines, followed by a 45-byte decision line or equal-length filler. Oversize uses 300,000 body bytes, beyond the parser's 256 KiB cap. Values are median maximum logged delays in milliseconds. Zero means no qualifying event. Calls include the whole final-answer handler.

| Body | Baseline plain | Baseline timed | Replay plain | Replay timed | current calls | Replay median child CPU s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 500 lines | 20391 | 20415 | 21491 | 21570 | 516 | 1.00 |
| 1000 lines | 39439 | 39213 | 42774 | 42795 | 1016 | 1.91 |
| 2000 lines | 79877 | 82195 | 84345 | 77395 | 2016 | 3.48 |
| No marker | 0 | 0 | 0 | 0 | 2 | 0.05 |
| One body line | 702 | 688 | 720 | 728 | 17 | 0.08 |
| Oversize | 272 | 254 | 262 | 263 | 6 | 0.06 |

The largest plain/timed difference for the long replay cells was -6.950 s at 2,000 lines. Timing noise and instrumentation cost cannot be separated from three pairs. The no-marker timed median handler took 91 ms. One line and oversize still caused short delays.

### Where the time went

In src/memory/records.ts, RecordCapture.finish passes a cancellation callback to parseRecordLines. In agent-mem's src/hook-record.ts the parser calls it per line. In src/hub/daemon.ts the bound current function revalidates the policy, binding and project. In src/hub/memory-profile.ts, memoryProjectFor resolves aliases and calls memoryProjectKey, which uses synchronous Git lookups including remote discovery. A short native sample during the pilot showed spawn and wait frames. Elapsed time includes waiting for Git and does not measure Git CPU.

Across nine timed replay delays of at least 10 s, current occupied 99.284% of delayed time. Its components occupied 98.638% for memoryProjectFor (39.49 ms per call), 0.192% for recordPolicy, 0.108% for memorySyncPolicyVersion and 0.074% for binding.assertCurrent. These are nested in current. The following table gives clipped capture time for every long replay event. The residual includes all time outside capture. The second table splits the timed subset into non-overlapping component totals. Plain twins had no internal timers.

| Lines / run | Delay ms | Capture ms (%) | Outside ms |
| --- | ---: | ---: | ---: |
| 2000 r1 plain | 75008.6 | 74840.8 (99.78%) | 167.8 |
| 2000 r1 counted | 74005.0 | 73923.8 (99.89%) | 81.2 |
| 500 r1 plain | 18945.6 | 18905.7 (99.79%) | 39.9 |
| 500 r1 counted | 20082.0 | 20068.3 (99.93%) | 13.6 |
| 1000 r1 plain | 39570.4 | 39489.6 (99.80%) | 80.8 |
| 1000 r1 counted | 39461.2 | 39376.0 (99.78%) | 85.2 |
| 2000 r2 counted | 77394.9 | 77321.3 (99.90%) | 73.6 |
| 2000 r2 plain | 84344.7 | 84259.1 (99.90%) | 85.6 |
| 500 r2 counted | 21592.5 | 21577.6 (99.93%) | 14.9 |
| 500 r2 plain | 21704.5 | 21686.0 (99.91%) | 18.5 |
| 1000 r2 counted | 42795.0 | 42723.3 (99.83%) | 71.7 |
| 1000 r2 plain | 42774.4 | 42698.9 (99.82%) | 75.5 |
| 2000 r3 plain | 84856.8 | 84683.2 (99.80%) | 173.6 |
| 2000 r3 counted | 86400.9 | 86325.3 (99.91%) | 75.6 |
| 500 r3 plain | 21491.3 | 21476.0 (99.93%) | 15.3 |
| 500 r3 counted | 21569.6 | 21555.2 (99.93%) | 14.4 |
| 1000 r3 plain | 44219.7 | 44124.3 (99.78%) | 95.3 |
| 1000 r3 counted | 42883.5 | 42808.7 (99.83%) | 74.8 |

| Lines / run | Project ms (%) | Policy ms (%) | Version ms (%) | Binding ms (%) | Other ms (%) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2000 r1 counted | 72983.0 (98.62%) | 144.8 (0.20%) | 83.1 (0.11%) | 55.0 (0.07%) | 739.1 (1.00%) |
| 500 r1 counted | 19799.3 (98.59%) | 41.0 (0.20%) | 23.3 (0.12%) | 15.6 (0.08%) | 202.7 (1.01%) |
| 1000 r1 counted | 38866.0 (98.49%) | 80.1 (0.20%) | 44.5 (0.11%) | 31.5 (0.08%) | 439.1 (1.11%) |
| 2000 r2 counted | 76352.4 (98.65%) | 149.0 (0.19%) | 85.9 (0.11%) | 60.0 (0.08%) | 747.6 (0.97%) |
| 500 r2 counted | 21304.2 (98.67%) | 41.7 (0.19%) | 23.3 (0.11%) | 15.6 (0.07%) | 207.7 (0.96%) |
| 1000 r2 counted | 42202.1 (98.61%) | 79.8 (0.19%) | 44.8 (0.10%) | 30.4 (0.07%) | 437.8 (1.02%) |
| 2000 r3 counted | 85299.4 (98.73%) | 158.2 (0.18%) | 85.6 (0.10%) | 62.8 (0.07%) | 794.9 (0.92%) |
| 500 r3 counted | 21288.0 (98.69%) | 41.2 (0.19%) | 23.1 (0.11%) | 15.6 (0.07%) | 201.7 (0.94%) |
| 1000 r3 counted | 42283.5 (98.60%) | 81.3 (0.19%) | 47.6 (0.11%) | 30.9 (0.07%) | 440.1 (1.03%) |

### Project lookup breakdown

A second replay at e2b5eb31fbc96d1fdec44292870a5602ecbc450e used the same case A command with --only A-capture-2000 and a fresh output file. All six events passed. Minimum coverage by the union of eligible synchronous spans was 99.95%. Record capture alone covered at least 99.87% of each stall. In the three timed runs, each of 6,048 current calls performed one project lookup. memoryProjectKey took 220,056.6 ms total (36.385 ms/call), resolveAlias took 107.0 ms (0.018 ms/call), and the containing memoryProjectFor took 220,214.9 ms (36.411 ms/call). The isolated child counted 24,192 synchronous Git launches returning a positive PID inside key calculation, four per call on average. This synthetic repository had no origin remote. The Git fallback chain and alias log can differ on a populated profile.

Mean current cost was 36.654 ms including 0.072 ms for recordPolicy, 0.042 ms for memorySyncPolicyVersion and 0.028 ms for binding.assertCurrent. Neither field CPU attribution nor resident memory growth was measured.

| Run | Delay ms | Capture ms (%) | Outside ms |
| --- | ---: | ---: | ---: |
| r1 plain | 75730.3 | 75636.5 (99.88%) | 93.9 |
| r1 counted | 74227.3 | 74160.0 (99.91%) | 67.3 |
| r2 counted | 76857.8 | 76763.8 (99.88%) | 93.9 |
| r2 plain | 73964.6 | 73892.8 (99.90%) | 71.8 |
| r3 plain | 77186.7 | 77108.5 (99.90%) | 78.2 |
| r3 counted | 72200.6 | 72107.7 (99.87%) | 92.9 |

## B. Ignored build tree

Each of 24 fresh runs used 206 deliveries, 715 tasks, 1,789,360 bytes of payload and a 4,001,792-byte initial database. The full tree had 12,657 ignored sparse files under target/debug with 2,099,998,812 logical bytes and zero allocated data bytes. Each pair ran 60 s idle then 60 s active with 27 scheduled requests including queue reads, task reads and proposals, expected misses and status. All requests met their response checks. No delay crossed 250 ms.

| Snapshots | Tree | Idle JS calls/min | Active JS calls/min | Child CPU s/s plain / counted | Median request p95 ms plain / counted |
| --- | --- | ---: | ---: | ---: | ---: |
| Off | Absent | 187.7 | 253.6 | 0.00375 / 0.00405 | 77.85 / 89.87 |
| Off | Full | 187.7 | 253.6 | 0.00389 / 0.00454 | 90.34 / 73.53 |
| On | Absent | 187.7 | 253.6 | 0.00347 / 0.00355 | 84.68 / 81.38 |
| On | Full | 187.7 | 253.6 | 0.00345 / 0.00391 | 75.86 / 106.02 |

Rates divide total calls by observed minutes. In each condition drainCliAudits in src/cli/identity-audit.ts read the state cli-audit directory about 60 times/min and the channel context reader in src/hub/daemon.ts read state about 60 times/min. No counted call named target. Switching snapshots off or removing the tree made no measurable difference to these rates.

The child wrapped selected synchronous node:fs functions and Bun.file. Calls made inside native modules, Git, SQLite, workers, unwrapped APIs and previously bound imports can escape these JS counters. One JS call can trigger many syscalls. Three two-second main-thread samples of counted children with snapshots enabled showed kevent waits in 1537/1545 idle samples without the tree, 1533/1543 idle with the tree and 1552/1561 active with the tree. No sampled stack identified a sustained tree walk. These are wall samples. Site CPU shares and syscall rates remain unknown.

## Coverage and decisions

- **AC1 met for synthetic capture.** Both matrices for A produced 18 events of at least 10 s. Only the synchronous capture gap justified a new phase. The synthetic profile does not establish live per-pass cost, memory growth or the cause of stalls without a final answer.
- **AC2 open.** Neither contrast reproduced the suspected filesystem load. Keep snapshot behavior unchanged. Repeat with a synthetic tracked tree and a known snapshot trigger to distinguish a missing trigger from ignored-directory pruning. A snapshot walk should disappear when snapshots are off and scale with the tracked file count.
- **AC3 met for the observed replay.** The new record-capture span retains the peer privacy guard, log bounds and sampling rate. The checker matches emitted names to the same daemon tick, clips completed synchronous intervals to the delayed window and takes their union. It rejects loss, malformed clocks and truncation. Of 28 qualifying replay events, none failed, with minimum 94.88%, median 99.93%, p90 99.98% and mean 99.18%. No lost events. Fixture construction precedes the startup probe. The older baseline cannot establish startup behavior. B had no events to score.
- **AC4 recommendation.** Remove the per-line policy callback in a separate change. Preserve checks before and after synchronous parsing and at record admission and persistence. At 39.49 ms per lookup, avoiding 2,000 lookups could save about 79 s per answer here. Reject the prediction if policy checks still grow with line count or a revocation during parsing permits any write. Repeat the same cell and investigate remaining checks if delay reaches one second. No caching, retention, scheduling or parser change in this measurement.
