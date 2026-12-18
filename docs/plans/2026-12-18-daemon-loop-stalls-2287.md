# Daemon stall attribution plan

[Issue #2287](https://github.com/STAIxBWLB/agent-hub/issues/2287) asks which main-thread work accounts for two patterns of event-loop delay. This plan uses v0.66.0 at `e3dd3e0b74393cdff97699173e3fb4d03caef699`. **Implementation, profiling and replay require the owner's go-ahead.** The commands below describe the proposed runner. No measurements were collected for this plan.

## Questions and evidence

| Case | Field observation | Question the replay must answer |
| --- | --- | --- |
| A | 51 stalls in 38 minutes, up to 47 s. Samples show SQLite overflow reads. | Which JS callers account for stalls of at least 10 s, and what share belongs to each caller? |
| B | 2,018 stalls in about six hours. Samples show directory reads, opens and file metadata calls. | Which feature walks which tree, at what rate and CPU cost? |

The field observations come from the issue. The queue burst, memory activity, snapshot exhaustion and ignored build tree are leads. Timing alone cannot establish which one caused a stall. Keep [queue projection](https://github.com/STAIxBWLB/agent-hub/issues/2200), [heap attribution](https://github.com/STAIxBWLB/agent-hub/issues/2128), retention, scheduling and all optimizations out of this work.

## Prepare an isolated replay

1. After approval, create a dedicated worktree at the base above. Record the base and harness commits, Bun 1.4.4, macOS arm64, filesystem, available disk space, CPU and memory pressure, cache state and seed 2287. Check admission before running. Run one case at a time. Stop on pressure or missing telemetry.
2. Build `scripts/benchmarks/loop-stalls-2287.ts` beside `control-write-latency.ts`. Reuse its synthetic peer and control-client patterns. Give each cell a fresh private home, temp Git project, hub state, memory store and loopback endpoints. Clear inherited hub settings and credentials. Use synthetic records with deterministic sizes. Refuse a path outside scratch, a registered project, a live daemon, a provider, or a real peer. A project DB copy would need separate approval.
3. Keep profiles, trace files and databases local in a mode-0700 directory. Record only bounded phase names, relative directory buckets and numeric aggregates. Preserve native log privacy checks. On success, error or interruption, stop each owned process, verify it exited and remove the raw artifacts. Refuse further runs if cleanup fails. Keep only sanitized summaries.
4. Pair an unprofiled control with a profiled baseline and a run with the measured span gaps instrumented. Use identical inputs per pair. Record run order, elapsed time, CPU time, throughput, log drops, wall-clock drift, sampling loss and the change in latency from the profiler. Separate startup, idle and active windows. Use three repetitions per cell, alternate paired order, allow up to ten minutes per cell and two hours total. Stop with an incomplete result when a bound is reached.

## Case A

Seed 2,056 deliveries including 1,957 completed rows, about 10 MB of retained JSON and a largest row near 55 KB. Seed 715 tasks with about 5.7 MB of history, plan and detail, a peak history near 43 KB and 76,367 rollup entries. Report actual payload distributions, page size, DB and WAL sizes. Pair this with a smaller retained history at the same live queue depth, active tasks and request schedule.

Capture startup with three synthetic recall passes. After warm-up, run an idle control, then isolated operations and their combined sequence. Schedule 27 queue list and resolution calls over one minute with hit and missing-ID lookups, task proposal and acceptance, synthetic record forwarding and recall, and snapshot capture. Record the chosen mix, deadlines, actual start times and completions. Restore the deterministic fixture between repetitions. A delayed request must not compress the next minute into a larger burst.

Align main-thread Bun CPU samples with monotonic phase boundaries and OS stack samples. Follow `Bus.queueList` and `queueShow` through `bus-queue.ts`, `DeliveryJournal` and `delivery-journal-storage.ts`. Also inspect task reads, startup and memory work, and snapshot and status hooks in `daemon.ts`. Separate SQL stepping, JSON decoding and downstream work. Require a matching JS call chain and wall-time interval for an overflow-read attribution. Report CPU sample shares separately from blocked wall time. For every stall of at least 10 s, give each site's exclusive milliseconds and percentage, the residual and the difference between matched cells. If none reproduces, AC1 remains unverified.

## Case B

Keep a small synthetic board near 16 MB and use the same tracked files and control traffic in four cells. Cross snapshots enabled and disabled with an empty and a populated ignored `target/` tree. Give the populated tree 12,657 files and 2.1 GB of logical content. Verify ignore status with `git check-ignore target/`. Record allocated bytes and file count. Keep a separate small directory as a negative control.

Compare 60 s idle and active windows after warm-up in each cell. Use a process- and thread-filtered syscall counter with main-thread samples to count `lstat`, `openat` and `getdirentries` variants by relative directory. Normalize counts by observed seconds times 60. Report site CPU samples divided by all main-thread CPU samples, alongside process CPU seconds per wall second. Exclude child and worker activity from main-thread counts. Samples alone cannot provide syscall rates. If counters need unavailable privileges, leave AC2 open.

Confirm the walker by its JS stack and an independent feature-disable or tree-removal contrast. If disabling snapshots has no effect, follow the measured caller and repeat the contrast with that feature isolated. Do not assign the walk to snapshots or `target/` without both kinds of evidence.

## Coverage and report

At the base, `ControlWriteTelemetry.sample` in `src/hub/control-write-trace.ts` samples every 100 ms and reports delay from 250 ms. It deduplicates phases and displays up to eight spans. Displayed durations can overlap or extend beyond the delay. Their sum cannot establish coverage.

1. Use one monotonic time origin. In the benchmark, capture the expected and actual tick and the original synchronous intervals before rounding. Map every main-thread section longer than 100 ms to its call site. Add bounded named spans only around gaps the baseline demonstrates, including background and startup work where measured. Preserve the public size, rate, privacy and cardinality limits.
2. For each logged stall, intersect eligible synchronous intervals with `[expected, actual)`. Use only names represented in that event. Exclude open async waits. Merge overlaps for coverage and assign nested time once to the deepest supported caller for the site breakdown. Leave ambiguous intervals unassigned. Divide the union duration by `actual - expected`. Require **at least 90% for every event**. Report the minimum, distribution and failing rows. Flag lost events, truncation, clock mismatches or no qualifying observations as incomplete.
3. Publish `docs/verification/loop-stalls-2287.md` with the environment, fixture sizes, command lines, comparison rows, overhead, uncertainty, cleanup outcome and a separate verdict for each AC. For every supported finding recommend a follow-up fix, estimate the removable milliseconds or calls/minute from the paired contrast and give a falsification test. Keep proposed savings distinct from measured improvements. File implementation separately.

## Proposed verification sequence

After approval, run these commands from the dedicated worktree with the host's resource admission. The runner must create its own isolated child environments. The output directory holds only sanitized aggregates.

```sh
set -eu
umask 077
scratch=$(mktemp -d)
unset AGENTHUB_HOME
bun test test/loop-stalls-2287.test.ts test/control-write-trace.test.ts test/control-write-telemetry.test.ts
bun scripts/benchmarks/loop-stalls-2287.ts --baseline --seed 2287 --repeat 3 --output "$scratch/base.json"
```

After adding the measured spans, replay against the baseline and check each case independently.

```sh
bun scripts/benchmarks/loop-stalls-2287.ts --case A --baseline-file "$scratch/base.json" --seed 2287 --repeat 3 --output "$scratch/A.json"
bun scripts/benchmarks/loop-stalls-2287.ts --case B --baseline-file "$scratch/base.json" --seed 2287 --repeat 3 --output "$scratch/B.json"
bun scripts/benchmarks/loop-stalls-2287.ts --check "$scratch/A.json"
bun scripts/benchmarks/loop-stalls-2287.ts --check "$scratch/B.json"
node scripts/check-docs.mjs
scripts/check.sh --changed
```

The tests must cover nested and clipped intervals, async overlap, missing names, suppressed events, cleanup and privacy. The checker must reject an isolated 89% event even when the mean exceeds 90%, and reject an empty run. Check docs and the changed-file gate before submitting a report. A passing code gate alone provides no attribution evidence.
