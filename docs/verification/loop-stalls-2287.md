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

## Background work on a shared host

One synthetic run at `99407d14ae333c8ed2066b29f6641fc0be07e729` on Linux x86-64 with Bun 1.5.0 and agent-mem 0.68.3.
The first sync returned `busy` after 3,013.78 ms. The second project had a
2,961.81 ms delay in that window. Its own log had no matching span.
A parent process compared the two projects' intervals after shutdown and found that A's
work on the main thread during sync overlapped 99.66% of B's delay.

Run this case separately. The original A/B matrix retains its labels and baseline requirements.
The runner creates fresh private homes, a local bare Git remote and two synthetic boards, stops its
children and removes the scratch directories. It takes about a minute plus startup. The rerun
of the checker reads the joined intervals from the saved report.

```sh
bench=scripts/benchmarks/loop-stalls-2287.ts
scratch=$(mktemp -d)
bun "$bench" --background >"$scratch/background.json"
bun "$bench" --check "$scratch/background.json"
```

### Application timers and overlap

Two `Host` projects used one process and one monotonic clock. A started with 715 tasks
and 2,056 completed deliveries. A synthetic CLI version and an offline planner kept the
drift notice pending for 58 audience lookups. A recorded 62 drift observations
(including probe and card work), 1 startup recovery batch and 2 syncs.
Recovery covered discovery on a board with no pending repair backlog. The yield before a batch is
outside its span. Neither drift nor recovery produced a qualifying delay in this run.

A separate process held the mutation database's write lock for the first scheduled sync, then
released it. The one-minute periodic sync used the same store and local transport. B ran with
drift and sync off. The control for each comparison is the two seconds immediately before
the call, excluding any tick that straddled the start.

| A lock | Result | Sync ms | B overlapping samples | B max delay ms | Prior samples | Prior max ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Held | busy | 3,013.78 | 1 | 2,961.81 | 20 | 0.29 |
| Free | ok | 44.27 | 0 | no sample | 20 | 0.24 |

Sync time measures the full `syncMemory` call. The daemon's `memory-sync` span includes policy checks and
bookkeeping as well. Time inside the lock wait is unknown. These are two calls in fixed order,
so the difference also includes first-use effects. The unlocked call fell between B's samples, so there is no delay estimate for that window.

| Event | Delay ms | Local coverage | Joined coverage | Joined residual ms |
| --- | ---: | ---: | ---: | ---: |
| A-49 | 2,952.64 | 99.97% | 99.97% | 0.8 |
| B-48 | 2,961.81 | 0.00% | 99.66% | 9.98 |

**AC3.** The checker found no lost events. Each joined event met the 90% threshold. Local coverage alone failed for B.
The parent clips named synchronous spans to both delayed windows and counts their union once.
An async wait or an unreported span cannot add coverage. The join shows timing overlap only.
Neither hub reads the other's log. Live diagnostics remain per daemon. No delay in this run
reached the 10-second threshold for **AC1**. The earlier capture results stand separately.

### Snapshot walk control

The walk child ran the real `repoOf` and `snapshot` functions on 512 synthetic files in an ordinary
Git worktree and in a project with a shadow repository. Changing one file had to change the
snapshot tree ID before counting. Each row covers five iterations with a 100 ms pause per
iteration. The off control skips both calls. The active run checks that the tree ID stays stable.

| Trigger | Counted subtree | Wall ms | lstatSync | readdirSync | Combined calls/min | Process CPU |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Off | `src` | 500.84 | 0 | 0 | 0 | 0.18% |
| On | `src` | 569.88 | 0 | 0 | 0 | 2.14% |
| Off | `.agenthub/shadow.git` | 500.89 | 0 | 0 | 0 | 0.13% |
| On | `.agenthub/shadow.git` | 636.14 | 19,080 | 5,625 | 2,330,145 | 14.32% |

**AC2.** The positive control found a walk under `.agenthub/shadow.git`. In
`src/hub/snapshots.ts`, `repoOf` and `repoGitArgs` call `shadowStorageSafe`, which descends into
the metadata and rejects links. The ordinary tracked tree showed no matching JavaScript calls
under `src/`. Rates extrapolate from the short windows above. CPU is the Bun process's user plus
system time divided by elapsed time, including instrumentation and pauses. Git subprocesses
and native syscall counts are outside the measurement. The original macOS walk remains open.
There is no evidence here that it followed the ignored build tree or used a shadow repository.

### Recommendations (AC4)

- Test nonblocking lock acquisition under the same contention. Expect fewer delayed B ticks while
  preserving the busy outcome, policy checks and single-writer rule. Compare with the no-lock call
  and repeat in reversed order before estimating savings.
- Check for repeated shadow metadata scans in one burst. Evaluate an isolated capture worker to
  keep traversal off the daemon loop while preserving link checks and deadlines. Measure daemon
  delay and worker CPU separately. Leave the snapshot policy unchanged pending a field match.
- Keep drift and recovery as controls. Repeat with unresolved work across multiple batches before
  estimating startup cost. The one discovery batch here cannot predict repair throughput.

## Periodic sync with an active placement (#2585)

In an isolated Linux run with Bun 1.5.0, the daemon answered a new control connection
and its status request while a separate process still held the placement lock.
With agent-mem 0.68.3 the same probe completed only after the sync had stopped waiting.

| Action after the probe | 0.68.3 probe (ms) | 0.70.0 probe (ms) | 0.70.0 outcome |
| --- | ---: | ---: | --- |
| Keep the lock | 3,038 | 157 | One busy skip |
| Release the lock | 3,033 | 155 | Same pass succeeded |
| Stop the daemon | 3,039 | 155 | Wait interrupted before release |

Run `env -u AGENTHUB_HOME bun test --timeout 120000 test/memory-sync-wait-2585.test.ts`
at `c77d61d949e52b85edeeafac32738cb662717746` for the failing control, then on the
updated branch with its own frozen install. Each row is one observation per version.
The timer starts at the local Git remote visibility check. It includes a deliberate
150 ms delay, the hello handshake and the status reply. The test checks ordering.
It then reads `amem sync --status --json` in the disposable home to confirm that the
0.70.0 transport still reports `lockWait`. This separate read is outside the probe time.
A fourth test injects an uncertain publication and checks for one transport call.

This fixture uses active placement. The earlier two-project replay uses a legacy
store and a different lock. The 3,000 ms budget applies to pre-dispatch placement
lock contention per publication. It does not bound the duration of the whole sync.
The additional 2.5 to 3.5 seconds in the original observations remain **open under
#2287**. The hub still times the whole pass. A separate lock-wait phase depends on
the public observer requested in [agent-mem#1256](https://github.com/STAIxBWLB/agent-mem/issues/1256).
A busy result alone gives no duration.

## Roadmap spec check and lease renewal

One observation per host at `3e0f217fd084c244e52e54fcde61c557ac5aad12` with Bun 1.5.0 and agent-mem 0.70.0:
macOS 27.2.1 arm64 and Linux x86-64. A roadmap read by a person or a peer checks every
design spec on the daemon's loop, and so do a roadmap edit and the unplaced list. That check
blocked the loop for 1.10 to 1.21 s with 13 specs on macOS and for 4.24 to 4.65 s with 52. In a
fresh store with eight leased tasks, lease renewal blocked it for at most 16.2 ms here and
45.4 ms in an earlier run. That rules renewal out for this fixture only.

```sh
bench=scripts/benchmarks/loop-stalls-2287.ts
scratch=$(mktemp -d)
bun "$bench" --roadmap >"$scratch/roadmap.json"
bun "$bench" --check "$scratch/roadmap.json"
```

The case starts a real daemon in a fresh private home and a local Git repository. Each spec
carries a verified stamp and covers 24 files of 4 KiB. The daemon log names the two new spans
`background:spec-check` and `background:lease-renewal`. Times are the span intervals the daemon
recorded for its log, so they exclude writing the log line.

| Caller | Checks | 13 specs, macOS (ms) | 13 specs, Linux (ms) | 52 specs, macOS (ms) | 52 specs, Linux (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dashboard poll, another view | 0 | none | none | none | none |
| Dashboard poll, roadmap view (three) | 1 each | 1,137 to 1,215 | 126 to 128 | 4,273 to 4,647 | 480 to 507 |
| Roadmap edit | 1 | 1,097 | 120 | 4,236 | 478 |
| First hub sweep | 1 | 1,121 | 125 | 4,489 | 474 |
| Hub sweep after a commit | 1 | 1,153 | 121 | 4,349 | 492 |
| Hub sweep, nothing changed | 0 | none | none | none | none |
| Unplaced list | 1, after a list | 189 + 1,140 | 19 + 119 | 619 + 4,284 | 73 + 544 |

| Lease renewal, eight leased tasks | macOS (ms) | Linux (ms) |
| --- | ---: | ---: |
| Memory profile ready (three) | 4.1 to 16.2 | 14.9 to 19.0 |
| Memory profile unavailable (three) | 0.3 to 0.5 | 0.2 to 0.6 |

Three polls in a row cost the same because only the hub's own sweep keeps the answer.
`Tasks` gives the hub a cached result and everyone else a new check. The cost grows with the
number of stamped specs: each one needs several Git commands and a read of every covered file.
The macOS host took about ten times as long as the Linux host for the same fixture. The two
machines differ in more than the operating system, so this does not isolate a cause.

The saved reports pass the coverage check with no lost events. The lowest coverage was 98.84%
on macOS and 98.46% on Linux. The reports keep every delay the daemon logged, from startup on,
so a delay that no span covers fails the case. None was logged at startup. The case also fails
unless every caller ran the expected number of checks, each of those checks read every spec as
fresh and the list returned all of them, and each renewal moved all eight shortened leases
while the profile was ready and none while it was unavailable. An earlier macOS run at
`667f85fc1`, which did not check every pass, took 0.93 to 1.00 s with 13 specs, so expect
single runs to differ by about a third.

Limits: the memory store holds only the eight tasks, so renewal against a store of real size is
not measured. The passes run seconds apart, not ten minutes apart as in the daemon, so later
ones can reuse a recent profile check. The fixture has no uncommitted files. No live delay has
been matched to a `background:spec-check` span, because that needs a release with the new
names.

### Recommendation for the spec check (AC4)

Test roadmap reads by people and peers on the hub's existing cached result. Its key follows
the repository state but misses an unstaged edit in the daemon's checkout for up to an hour,
which is why these reads are fresh today. So decide first whether a person may see an unstaged
spec edit late, or test a short reuse window for people instead. Expect one check after a change
and none for a repeated poll, with the same states and links on the page.

Caching does not shorten the first check after a change. To remove it from the loop as well,
test the check in the existing spec status worker and compare the daemon's delay with this
table. Nothing here supports a change to lease renewal. Time it against a store of real size
before ruling it out there.
