# Per-project daemon heap on macOS (#2128)

**The largest repeatable cost was temporary.** On the 2,048-row fixture, median physical footprint went from 267.8 MiB at startup to 86.4 MiB after collection. After the full workload and collection it was 92.6 MiB, about 20 MiB above the empty floor. The unpaged task list produced the largest median physical increase among reads (+81.5 MiB). The local copy showed a different pattern, with status first (+63.9 MiB). Start with a bounded console read experiment and repeat the copy control before extrapolating. The named heap owners explain 55.9% of the incremental snapshot, short of the 70% target.

## Reproduction

The runtime is hub 0.64.0 at `613a3b1c5ace412e3ca159df507db76f49801486`, before the queue changes in #2200. The benchmark and fixture are the only new executable files. Measurements use macOS 27.2.1 on arm64 and Bun 1.4.4. No runtime setting or query in the product changed.

```sh
dot admit --project . -- bun scripts/benchmarks/daemon-heap.ts --synthetic
```

Each JSON line describes a fresh child after cleanup. There are three serial trials. Each includes an empty floor, 128, 768 and 2,048 tasks with as many completed deliveries, then a second 2,048-row run with `--smol`. Each child idles for ten minutes. Allow at least 150 minutes for the matrix. For a short isolation check use `--smoke 16` instead of `--synthetic`. Smoke results do not enter the tables.

The runner owns its child from launch, including while waiting for readiness. If startup stalls, it requests termination and escalates to a forced stop if necessary. Once the runner has identified the child image, it verifies that identity again before each signal. If it cannot confirm exit, it retains the private scratch directory and names it in a local error. Confirm the child has exited before deleting any retained copy.

- The fixture gives each task 2 KiB of detail and ten history entries with 1.5 KiB of filler each. Every sixteenth task is proposed and the rest are approved. Each delivery carries the same 4 KiB body in its original and outgoing envelopes.
- The driver creates private homes and an empty project outside Git. It starts a separate daemon process with an ephemeral control port, no native agents, no memory sync or inference and no outbound network access. The parent checks the child identity and uses only that child's loopback descriptor. The parent handles client transport and decoding. Only the daemon is sampled.
- The parent measures startup, then idle, then ten workloads in the order below. Each workload starts with a full collection and its own baseline. It makes 20 serial calls, samples immediately after the batch, forces another full collection and samples 500 ms later. The pause time covers only `Bun.gc(true)`. Automatic collections, normal timers and the fixed order can affect results. These are endpoint measurements, so a higher transient peak can go unobserved.
- Board means the first compact 50-row page. Detail reads the first task and is omitted on the empty board. Inbox is an empty pull through a simulated channel client with no agent. Console means the unpaged task list without histories in the response. Ready filters proposed tasks by dependencies. Task sweep calls `Tasks.sweep(0)` on the daemon's actual instance to scan candidates without advancing deadlines. Budget tick calls `Budget.tick()` with no synthetic quota pressure. Both use existing methods observed at startup. The original methods are restored before measurement.
- The child reports JSC counters. The parent reads RSS from `ps` and physical footprint from the kernel's `phys_footprint` field in `footprint`. They are distinct samples. The parser checks dirty and reclaimable category sums against both totals. Reclaimable bytes are shown separately and never added to the physical total. All memory figures use MiB.

## Floor and per-project cost (AC1, AC2)

Each pair is the median before / after a forced collection over three fresh processes. The final sample follows the last budget tick. The 15 idle intervals ranged from 599.999 to 600.004 seconds. File sizes for the empty, small, medium and large boards were 0.55, 4.12, 21.97 and 57.68 MiB.

| Rows | Checkpoint | Physical | RSS | JSC size | JSC capacity | GC ms |
|---:|---|---:|---:|---:|---:|---:|
| 0 | start | 76.7 / 73.0 | 154.5 / 154.7 | 13.2 / 13.1 | 16.0 / 15.6 | 3.61 |
| 0 | idle | 69.2 / 69.3 | 156.8 / 156.8 | 10.4 / 10.7 | 13.7 / 13.9 | 1.84 |
| 0 | end | 72.3 / 72.4 | 163.0 / 163.0 | 14.2 / 14.2 | 18.2 / 18.1 | 2.16 |
| 128 | start | 92.9 / 74.2 | 167.6 / 167.9 | 16.9 / 13.3 | 23.5 / 16.4 | 3.89 |
| 128 | idle | 71.3 / 71.2 | 173.3 / 173.3 | 11.3 / 11.5 | 15.7 / 15.2 | 2.33 |
| 128 | end | 78.7 / 78.7 | 215.0 / 215.0 | 16.2 / 16.2 | 20.4 / 20.3 | 2.30 |
| 768 | start | 154.0 / 82.1 | 233.7 / 233.8 | 53.3 / 13.6 | 59.4 / 16.8 | 4.50 |
| 768 | idle | 80.8 / 79.8 | 249.7 / 249.7 | 31.4 / 11.7 | 41.7 / 15.7 | 3.58 |
| 768 | end | 86.1 / 86.1 | 358.0 / 358.1 | 17.2 / 17.2 | 21.9 / 21.8 | 2.27 |
| 2048 | start | 267.8 / 86.4 | 356.7 / 356.8 | 14.1 / 13.9 | 26.3 / 17.5 | 5.10 |
| 2048 | idle | 84.8 / 84.8 | 429.8 / 429.8 | 155.2 / 12.1 | 159.1 / 16.5 | 4.81 |
| 2048 | end | 92.6 / 92.6 | 640.9 / 640.9 | 19.0 / 18.8 | 24.1 / 23.9 | 2.59 |
| 2048 --smol | start | 242.3 / 85.9 | 341.5 / 341.6 | 55.0 / 13.9 | 66.5 / 17.5 | 4.89 |
| 2048 --smol | idle | 83.2 / 82.8 | 450.0 / 450.0 | 155.2 / 12.1 | 159.1 / 16.5 | 4.42 |
| 2048 --smol | end | 90.8 / 90.8 | 639.4 / 639.4 | 19.0 / 18.8 | 24.0 / 23.7 | 2.43 |

The table below uses **means of paired differences** after GC so the first three components add to the physical delta within rounding. Each trial uses its own empty daemon at the same checkpoint. The `--smol` rows also use the default-mode floor, so they include any fixed cost of that flag.

- Live heap is the post-collection JSC size, a proxy sampled after the settling delay.
- Heap not returned is estimated as dirty App-Specific Tag 1 minus that live proxy. This residual also includes engine structures and bytecode. JSC does not map individual objects to dirty pages, so it cannot isolate unreturned garbage in those bytes. A negative difference means less residual than on the empty board.
- Outside is physical footprint minus dirty Tag 1. Spare capacity (JSC capacity minus size) and reclaimable Tag 1 are independent cross-checks. Neither is an extra component.

| Rows | Checkpoint | Above floor | Live | Engine residual | Outside | Spare capacity | Reclaimable Tag 1 |
|---:|---|---:|---:|---:|---:|---:|---:|
| 128 | idle | 2.73 | 0.87 | 1.04 | 0.82 | 0.49 | 12.08 |
| 128 | end | 5.99 | 1.96 | 0.24 | 3.80 | 0.22 | 43.19 |
| 768 | idle | 10.96 | 1.04 | 2.23 | 7.69 | 0.82 | 71.66 |
| 768 | end | 14.01 | 2.96 | -0.03 | 11.08 | 0.72 | 177.51 |
| 2048 | idle | 15.31 | 1.43 | 4.42 | 9.46 | 1.22 | 245.77 |
| 2048 | end | 19.84 | 4.63 | 1.84 | 13.37 | 1.24 | 442.38 |
| 2048 --smol | idle | 14.02 | 1.40 | 3.14 | 9.48 | 1.21 | 257.09 |
| 2048 --smol | end | 18.39 | 4.54 | 0.61 | 13.23 | 1.04 | 420.39 |

On the large default board the last 19.84 MiB above the floor includes 13.37 MiB outside Tag 1. Dirty malloc increased from 7.4 to 18.9 MiB, JIT from 2.5 to 3.8 MiB and SQLite from 1.0 to 1.3 MiB. High RSS can persist when formerly dirty pages become reclaimable. For example, the large board's median RSS stayed at 640.7 MiB over the console collection while physical footprint fell from 183.7 to 92.9 MiB.

Selected region counters are dirty / reclaimable, in the default 2,048-row run. The JSON includes both figures at every checkpoint, also for stacks, WebAssembly and the remaining mappings.

| Phase | GC | Tag 1 | SQLite | JIT | Malloc |
|---|---|---:|---:|---:|---:|
| Idle | before | 61.5 / 311.6 | 1.2 / 16.5 | 1.5 / 0.2 | 15.7 / 0.0 |
| Idle | after | 61.4 / 311.7 | 1.2 / 16.5 | 1.5 / 0.2 | 15.7 / 0.0 |
| Queue | before | 92.9 / 311.7 | 9.5 / 8.3 | 2.0 / 0.0 | 18.6 / 0.0 |
| Queue | after | 62.1 / 342.5 | 9.2 / 8.5 | 2.0 / 0.0 | 18.6 / 0.0 |
| Console | before | 154.5 / 421.4 | 1.2 / 16.5 | 3.7 / 0.0 | 18.9 / 0.0 |
| Console | after | 63.7 / 505.8 | 1.3 / 16.4 | 3.7 / 0.0 | 18.9 / 0.0 |

## What stays live (AC3)

**The named owners account for about 56% of the additional snapshot bytes. The 70% target remains open.** A JSC v3 snapshot runs in memory only after the final timed sample. The script walks the graph from its root, repeats with all incoming references to the actual `Bus`, `Tasks` and `Budget` instances cut, and totals the shallow sizes of nodes that lost their last root path. The union avoids double counting. The method does not attribute shared retainers to individual modules.

| Structure | Empty count | Large count | Empty snapshot MiB | Large snapshot MiB | Large exclusively retained by the three objects, KiB |
|---|---:|---:|---:|---:|---:|
| Functions, executable code and module records | 45,427 | 46,215 | 18.98 | 20.69 | 102.35 |
| Structures, scopes and property storage | 22,446 | 22,950 | 2.37 | 2.73 | 202.23 |
| Strings | 17,179 | 21,581 | 0.58 | 2.80 | 2,242.09 |
| Collections and buffers | 2,735 | 3,320 | 0.13 | 0.14 | 11.68 |
| Plain objects | 3,956 | 6,532 | 0.21 | 0.40 | 193.33 |
| Other | 6,870 | 6,898 | 1.35 | 1.38 | 3.82 |

Counts come from the last post-GC `heapStats()`. For example, arrays rose from 2,099 to 2,681 and maps from 351 to 352. Snapshot size accounting includes executable storage and differs from JSC heap size (28.13 vs 18.83 MiB on the large board). Use the same source for numerator and denominator. The cut accounts for 2.69 MiB of 28.13 MiB in the whole snapshot (9.57%). Subtracting the empty cut and empty snapshot within each trial leaves 2.52 MiB out of about 4.50 MiB (median share 55.91%, range 55.73-56.15%). Strings dominate the retained increment. About 1.98 MiB still needs attribution, especially executable code and structures also reachable from module, callback or native roots. A type name alone cannot identify a module.

## Allocation steps and collection costs (AC4, AC5)

Each cell is the median change in physical footprint from that workload's own baseline to the end of its batch, before the forced collection. A negative value can reflect reclamation of earlier allocations. The steps do not add up to a single peak.

| Step | Empty | 128 | 768 | 2048 | 2048 --smol |
|---|---:|---:|---:|---:|---:|
| status | 1.08 | 1.25 | 6.55 | 8.89 | 8.95 |
| queue | 0.39 | 23.88 | 61.28 | 34.58 | 5.50 |
| board | 0.14 | 2.16 | -6.03 | -9.72 | -10.03 |
| detail | n/a | 3.30 | 1.53 | -0.81 | -0.95 |
| inbox | 0.73 | 0.59 | -1.55 | 2.30 | 1.28 |
| console | 2.66 | 9.66 | 43.30 | 81.50 | 66.22 |
| ready | -0.09 | 0.00 | 0.22 | -0.12 | -0.12 |
| budget | 0.00 | 0.00 | 0.14 | 0.02 | 0.00 |
| taskSweep | 0.11 | 0.94 | 6.50 | 8.23 | 8.23 |
| budgetTick | 0.06 | 0.02 | 0.02 | 0.02 | 0.02 |

Startup was the largest transient charge. On the large board, physical footprint fell by a paired median 182.30 MiB across the startup collection (5.10 ms GC) and by 155.88 MiB under `--smol` (4.89 ms GC). The same operation after idle reduced reported heap size by 143.14 MiB in default mode but physical footprint by just 0.05 MiB. Memory can move between dirty and reclaimable states independently of the logical heap counters.

Large-board controls below are medians at baseline / after 20 requests / after collection. Round trip is the median of the three per-run request medians. The last column is the median paired physical drop between the last two samples. It includes the settling interval. Differences of column medians can differ from paired medians.

| Mode | Read | Physical | RSS | JSC size | Capacity | Round trip ms | GC ms | Drop |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| default | status | 84.8 / 93.6 / 93.6 | 429.8 / 430.4 / 430.4 | 12.1 / 15.1 / 15.3 | 16.5 / 20.5 / 19.6 | 35.06 | 2.00 | 0.02 |
| default | queue | 93.6 / 128.2 / 97.2 | 430.4 / 473.1 / 473.1 | 15.3 / 49.7 / 15.7 | 19.5 / 69.0 / 19.9 | 30.64 | 5.39 | 30.98 |
| default | console | 99.0 / 183.7 / 92.9 | 477.3 / 640.7 / 640.7 | 18.7 / 56.2 / 18.8 | 23.8 / 107.1 / 24.0 | 43.77 | 8.74 | 90.50 |
| --smol | status | 82.8 / 91.8 / 91.5 | 450.0 / 450.8 / 450.8 | 12.1 / 12.1 / 15.2 | 16.5 / 22.5 / 19.7 | 35.61 | 2.22 | 0.19 |
| --smol | queue | 91.5 / 98.3 / 95.2 | 450.8 / 456.2 / 456.2 | 15.3 / 49.6 / 15.6 | 19.6 / 68.7 / 19.9 | 30.24 | 5.84 | 1.80 |
| --smol | console | 97.7 / 163.9 / 90.8 | 459.6 / 639.2 / 639.3 | 18.6 / 94.0 / 18.7 | 23.6 / 139.7 / 23.7 | 41.71 | 7.23 | 73.14 |

The full console list and queue list left only 0.08 and 0.38 MiB of additional JSC size respectively after collection. Their pre-collection physical steps varied widely (28.20-118.38 and 34.13-61.36 MiB). In small and medium runs, the queue produced the larger step. Only three trials and the timing of automatic collection make a monotonic size trend hard to establish.

The `--smol` queue step ranged from 5.27 to 19.39 MiB and the full console step from 59.63 to 117.05 MiB. Median child startup took 606 ms with the flag and 625 ms without. The sum of timed operations in a trial was 3,721 ms with the flag (3,719-3,788 ms) and 3,778 ms without (3,726-3,792 ms). The ten post-batch collections cost 33.39 and 34.57 ms respectively, excluding deliberate waits. The final median physical saving was only 1.8 MiB. With overlapping times and near-identical final heap sizes, these runs offer little evidence for a default flag change.

## After #2200

**The queue burst fell on every nonempty fixture.** At 2,048 rows the median physical increase over 20 queue reads fell from 34.58 to 1.66 MiB by default and from 5.50 to 1.52 MiB with `--smol`. In both modes every new trial was below every earlier trial. **The post-GC floor and the empty-queue control are inconclusive.**

The same synthetic matrix ran once at `ddff329e91f7c802dd2b56113a3f74b227af1ba8`, the main commit at launch. It includes the queue metadata change at `a46eb47d4`. The comparison uses the original three trials at `613a3b1c5` and three new trials per cell on the same macOS and Bun versions. All 15 new children completed and cleaned up. Idle intervals ranged from 599.996 to 600.003 seconds. This run used no project copy.

### Queue allocation

Each trial's step is physical footprint after the batch minus that trial's baseline, before the forced collection. Changes are new minus original medians. Spread is maximum minus minimum across three trials. All differences use unrounded measurements in MiB.

| Queue step | Empty | 128 | 768 | 2048 | 2048 `--smol` |
|---|---:|---:|---:|---:|---:|
| Original median | 0.39 | 23.88 | 61.28 | 34.58 | 5.50 |
| New median | 0.59 | 3.17 | 3.52 | 1.66 | 1.52 |
| Change | +0.20 | -20.70 | -57.77 | -32.92 | -3.98 |
| New spread | 0.97 | 3.11 | 0.84 | 0.55 | 0.89 |
| Original range | 0.31-0.50 | 19.92-25.28 | 39.27-63.55 | 34.13-61.36 | 5.27-19.39 |
| New range | 0.50-1.47 | 0.72-3.83 | 3.52-4.36 | 1.41-1.95 | 1.30-2.19 |

The empty queue's +0.20 MiB change is smaller than its 0.97 MiB spread. At 2,048 rows, the median JSC size increase during the batch fell from 34.39 to 0.96 MiB by default and from 34.34 to 0.96 MiB with `--smol`. After collection, the median increase over baseline was 0.32 MiB in both modes, compared with 0.38 and 0.33 MiB originally.

The 2,048-row queue rows below show medians at baseline / after 20 reads / after collection. Round trip is the median of the per-trial median latencies. Drop is the median within-trial decrease in physical footprint across collection.

| Mode | Queue | Physical | RSS | JSC size | Capacity | Round trip ms | GC ms | Drop |
|---|---|---|---|---|---|---:|---:|---:|
| default | Original | 93.6 / 128.2 / 97.2 | 430.4 / 473.1 / 473.1 | 15.3 / 49.7 / 15.7 | 19.5 / 69.0 / 19.9 | 30.64 | 5.39 | 30.98 |
| default | New | 95.2 / 96.8 / 96.2 | 431.1 / 432.6 / 432.6 | 16.1 / 17.1 / 16.4 | 20.6 / 45.2 / 20.9 | 1.31 | 2.49 | 0.84 |
| `--smol` | Original | 91.5 / 98.3 / 95.2 | 450.8 / 456.2 / 456.2 | 15.3 / 49.6 / 15.6 | 19.6 / 68.7 / 19.9 | 30.24 | 5.84 | 1.80 |
| `--smol` | New | 94.2 / 95.8 / 95.3 | 432.5 / 433.9 / 433.9 | 16.0 / 17.0 / 16.4 | 20.5 / 45.2 / 20.8 | 1.38 | 2.74 | 0.42 |

### Startup and idle at 2,048 rows

Each pair is the median before / after forced collection. The last two columns compare the change in median post-GC physical footprint with the new post-GC spread at that checkpoint, both in MiB.

| Mode | Checkpoint | Physical | RSS | JSC size | JSC capacity | GC ms | Change | Spread |
|---|---|---|---|---|---|---:|---:|---:|
| default | Original start | 267.8 / 86.4 | 356.7 / 356.8 | 14.1 / 13.9 | 26.3 / 17.5 | 5.10 | | |
| default | New start | 287.8 / 88.0 | 376.5 / 376.7 | 84.3 / 14.7 | 96.6 / 18.5 | 6.38 | +1.56 | 1.03 |
| default | Original idle | 84.8 / 84.8 | 429.8 / 429.8 | 155.2 / 12.1 | 159.1 / 16.5 | 4.81 | | |
| default | New idle | 87.1 / 85.9 | 429.9 / 429.9 | 189.1 / 12.9 | 193.0 / 17.5 | 5.82 | +1.14 | 6.28 |
| `--smol` | Original start | 242.3 / 85.9 | 341.5 / 341.6 | 55.0 / 13.9 | 66.5 / 17.5 | 4.89 | | |
| `--smol` | New start | 253.7 / 87.3 | 346.2 / 346.3 | 33.4 / 14.7 | 41.5 / 18.5 | 5.03 | +1.44 | 1.09 |
| `--smol` | Original idle | 83.2 / 82.8 | 450.0 / 450.0 | 155.2 / 12.1 | 159.1 / 16.5 | 4.42 | | |
| `--smol` | New idle | 87.3 / 84.6 | 430.8 / 430.8 | 189.1 / 12.8 | 192.9 / 17.4 | 5.39 | +1.80 | 4.25 |

The startup medians rose by more than the new startup spreads. At idle, the default increase of 1.14 MiB was smaller than the 6.28 MiB spread. With `--smol`, the 4.25 MiB idle spread exceeded both the 1.80 MiB increase and the 3.98 MiB queue saving. **These results neither confirm nor rule out a rise in the retained floor.** One matrix per revision cannot separate retained metadata from other changes between commits, collection timing or run-to-run variation. Endpoint samples can miss peaks, and the synthetic results do not establish savings on a live board.

The local copy and candidate estimates below describe the original measurements at `613a3b1c5`.

## Local copy and limits (AC7)

One additional default-mode run used `--project-copy` through the same admission tool. The only input was a read-only SQLite `VACUUM INTO` from this project's own database. The runner checked the project binding on the copy, changed the copy's root for the scratch project, and denied the child access to the original state directory. No live daemon was inspected or contacted. No native agent, external service, account or memory sync was used. The copy had no peer or inbox simulation. Its idle interval was 600.001 s.

The copy held 1,570 tasks, 19,582 history records and 2,053 delivery rows in 56.33 MiB. The counts and size are close to the largest fixture, but the distribution differs. For example, combined delivery payloads were 9.04 MiB versus 16.53 MiB. No event log or project configuration was copied.

| Checkpoint | Physical before / after GC | RSS before / after GC | JSC size before / after GC | Capacity before / after GC | GC ms |
|---|---:|---:|---:|---:|---:|
| Start | 349.2 / 124.9 | 510.0 / 510.2 | 38.0 / 21.2 | 61.1 / 26.4 | 9.29 |
| Idle | 114.2 / 114.2 | 575.5 / 575.5 | 18.2 / 18.2 | 24.7 / 24.6 | 2.42 |
| End | 118.5 / 118.5 | 744.6 / 744.6 | 22.6 / 22.6 | 29.0 / 29.0 | 3.07 |

Each change is measured from that step's own baseline. The final two columns show per-request median time and the full collection after the batch.

| Step | Physical change | Physical change after GC | RSS change | JSC change | JSC change after GC | Call ms | GC ms |
|---|---:|---:|---:|---:|---:|---:|---:|
| status | 63.92 | 9.25 | 94.86 | 7.07 | 1.48 | 30.11 | 3.62 |
| queue | 0.95 | 0.53 | 0.62 | 22.75 | 0.22 | 23.18 | 5.79 |
| board | -6.80 | -7.12 | 1.62 | 1.34 | 1.00 | 6.63 | 4.66 |
| detail | 1.31 | 0.70 | 1.33 | 55.19 | 0.94 | 20.05 | 11.39 |
| console | 9.75 | 0.95 | 70.47 | 63.30 | 0.30 | 88.47 | 16.60 |
| ready | -0.23 | 0.06 | 0.02 | 0.00 | 0.02 | 0.66 | 3.01 |
| budget | 0.00 | 0.00 | 0.00 | 0.00 | 0.04 | 0.17 | 2.86 |
| taskSweep | -0.22 | -0.22 | 0.09 | 0.00 | 0.24 | 0.58 | 3.49 |
| budgetTick | 0.00 | 0.00 | 0.00 | 0.00 | 0.01 | 0.00 | 3.07 |

The copy reproduces temporary heap growth, including 22.75 MiB on queue reads and 63.30 MiB on the full task list. It does **not** reproduce the same ranking of physical steps. Status added 63.92 MiB here versus 8.89 MiB on the large fixture. Differences in payload mix, other tables, warmed allocations and automatic collections are plausible confounders. A single offline run cannot explain the fleet's high-water marks after hours of activity.

Only numeric counters, timings and mode flags left the runner. The copied database and all scratch projects were deleted. All synthetic snapshots existed only in child memory and were released on child exit. No copy snapshot was taken. After the runs, checks found zero remaining measurement children and zero scratch project directories.

## Candidates for the owner (AC6)

The estimates below are ceilings on observed bursts. They are neither additive nor promises of steady-state savings. No optimization was made here.

1. **Measure a paged console default first.** The unpaged path in `hub_task_list` hydrates all histories through `Board.list` before dropping them. Use the existing `Board.taskPage` path where the caller only needs one page. The large synthetic batch grew by 81.50 MiB physical and the copy by 9.75 MiB. The potential saving is up to those amounts for a first-page read. Callers expecting a full array could miss rows if pagination is implicit.
2. **Recheck the queue change in #2200 with this same workload.** The pre-change large run spent 34.39 MiB of additional JSC size on queue reads, the copy 22.75 MiB. Avoiding repeated payload decoding could remove part of that burst, with little post-GC saving. Retaining metadata can raise the floor and stale metadata could hide a change. This experiment did not measure the new implementation.
3. **Test bounded startup validation.** Read retained rows in batches within one consistent snapshot. Even half the startup physical drop would be about 91 MiB on the large fixture and 112 MiB on the copy. These are scenarios, since the startup sample also includes imports, opening stores and recovery. First separate those costs. Batching must preserve validation of every row, journal consistency and startup latency.

## Unpaged console task list after #2200

**At 2,048 tasks the median physical increase across 20 console reads fell from 102.77 to 19.48 MiB by default and from 78.58 to 29.13 MiB with `--smol`.** All three new trials in each mode were below every trial in both earlier runs for that mode. The 128-task median rose by 5.36 MiB against the more recent run, with overlapping ranges.

The console still returns the complete bare array. The board reads one SQLite row at a time in ID order. It parses each history, applies the existing visibility and privacy rules and keeps the projected row for serialization. This lets the runtime collect discarded histories while the cursor is still open. The response still scales with the visible rows. `test/console-task-list-2128.test.ts` compares the serialized bytes with the original full read, including PII, backlog, filters and column metadata.

The original run at `613a3b1c5` predates the queue change. **Before** uses the console samples from the same matrix as the queue follow-up at `ddff329e9`. **After** uses `3a741c44939518cdb3234b6a90f6054011a9f8a3` on the same macOS and Bun versions. All 15 synthetic children completed, with 599.997-600.002 seconds idle. Cleanup left no benchmark child or temporary project. The project copy was not rerun.

Each step is the physical footprint after 20 reads minus that trial's baseline, before forced collection. The change uses unrounded medians in MiB. Ranges cover the three trials.

| Console step | Empty | 128 | 768 | 2048 | 2048 `--smol` |
|---|---:|---:|---:|---:|---:|
| Original median | 2.66 | 9.66 | 43.30 | 81.50 | 66.22 |
| Before median | 3.33 | 15.91 | 125.84 | 102.77 | 78.58 |
| After median | 2.20 | 21.27 | 52.98 | 19.48 | 29.13 |
| After minus before | -1.13 | +5.36 | -72.86 | -83.28 | -49.45 |
| Original range | 1.95-2.73 | 7.06-10.47 | 29.36-68.00 | 28.20-118.38 | 59.63-117.05 |
| Before range | 2.64-4.42 | 13.89-21.83 | 93.20-168.27 | 82.14-128.64 | 69.05-121.72 |
| After range | 2.17-2.77 | 19.28-23.11 | 51.17-58.48 | 11.80-23.39 | -3.31 to 38.73 |

The 2,048-task samples below give medians at baseline / after 20 reads / after collection in MiB. Round trip is the median of per-trial request medians. Drop is the median physical decrease across collection within each trial. Subtracting column medians can give a different result.

| Mode | Console | Physical | RSS | JSC size | Capacity | Round trip ms | GC ms | Drop |
|---|---|---|---|---|---|---:|---:|---:|
| default | Before | 97.7 / 192.1 / 91.3 | 436.1 / 644.4 / 644.4 | 19.5 / 130.3 / 19.6 | 24.6 / 178.6 / 24.7 | 43.39 | 8.77 | 100.78 |
| default | After | 94.9 / 109.0 / 89.1 | 429.0 / 458.4 / 458.5 | 19.5 / 46.0 / 19.6 | 24.6 / 68.5 / 24.7 | 43.84 | 5.47 | 19.84 |
| `--smol` | Before | 92.1 / 170.7 / 89.7 | 437.3 / 619.3 / 619.3 | 19.4 / 136.8 / 19.5 | 24.5 / 179.3 / 24.6 | 44.11 | 8.32 | 76.91 |
| `--smol` | After | 94.1 / 115.5 / 87.3 | 436.4 / 470.9 / 471.0 | 19.5 / 66.7 / 19.6 | 24.6 / 86.5 / 24.7 | 42.69 | 5.41 | 28.78 |

At 2,048 tasks, median JSC growth during the batch fell from 110.71 to 26.44 MiB by default and from 117.40 to 47.29 MiB with `--smol`. After collection, median growth stayed within 0.12 MiB of baseline in both runs and modes. These samples show a smaller temporary increase on the large fixture. They do not establish a lower steady-state footprint or measure the peak within a request.

At 768 tasks the new median was below the recent run but above the original. The empty and 128-task ranges overlap the recent run. Automatic collections can lower the endpoint even below baseline, as in one `--smol` trial. Other changes landed between runs, including lineage and config changes. Three trials per cell cannot isolate their effects, establish a gain at every size or predict the result on a live board.
