# Idle daemon footprint attribution (#1779 T1, AC1)

Measured 2026-11-29 on macOS arm64, Bun 1.4.4, hub 0.50.0 (capture `source-c17b647e...`), with `footprint(1)` (physical footprint, the number `top` shows as MEM), never `ps` RSS. Measurement only: no daemon code changed.

## Result

| What | Physical footprint |
|---|---|
| Bare `bun` process, idle | 4 MB |
| Bun after importing the hub module graph (`src/hub/daemon.ts`, nothing started) | 67 MB |
| Fresh idle daemon, empty project, no agents, 20 s after `ahub up` | 94 MB |
| Same daemon 80 s after start | 102 MB |
| Fleet of 20 live daemons on this workstation (registered projects, sessions attached) | 106 to 352 MB, mean 185 MB, total 3.69 GB |

Attribution of the fresh idle daemon (94 MB):

| Category (footprint category) | MB | Reading |
|---|---|---|
| Loaded code and engine heap (`App-Specific Tag 1`, JSC heap, bytecode, parsed modules) | 75 | 59 MB of it exists after only importing the module graph, so about 60 MB is code, not data |
| Malloc small and large | 8 | runtime allocations |
| JIT generated code | 2 | |
| SQLite page cache | 1.5 | an empty board; 10 to 14 MB on the busy daemons |
| WebAssembly | 1.5 | |
| Stacks (26 threads) | 1.3 | |
| `__TEXT` (clean, file backed) | 22 | counted separately, not in the dirty figure |

## Expected saving per added project

- Per-process share (bare runtime plus loaded code): about 67 MB measured on module import alone, about 94 to 102 MB for a started daemon with no project data. Against the fleet mean of 185 MB that is 36 to 55 percent. Against the smallest live daemon (106 MB) it is nearly all of it.
- Project-dependent share: the fleet mean minus the idle floor, about 85 MB per daemon. Live daemons differ mainly in `App-Specific Tag 1` (85 to 272 MB) and Malloc Large (up to 40 MB). These are heap growth from board size, session state, caches and adapter catalogs, and a shared host would still carry them per project.
- Expected saving when one project joins an existing host of the same runtime: roughly 65 to 100 MB per added project, and about 1.2 to 1.8 GB over this workstation's 20 daemons if all shared one host. The saving does not reach the 3.69 GB total: about 85 MB times 20 of per-project state remains.

## Against the owner's gate

The owner said to reconsider if the per-process share is under half of a daemon's footprint. The measured share is at the boundary: 54 percent of the fleet mean when taking the fresh-start floor (100 MB of 185 MB), 36 percent when taking only the module graph (67 MB). It is above half only if the loaded daemon's code is counted as per-process. The decision is the owner's.

## Limits

- `App-Specific Tag 1` is not split further here. Separating JS heap from compiled code needs an in-process probe (`heapStats`, a heap snapshot), which T1 does not add. The 2026-11-27 receipt's 23 MB JS heap inside 124 MB is consistent with most of this region being code and engine overhead.
- The fresh daemon had an empty board, no memory runtime sync and no peers. The live fleet's extra footprint is therefore a mix of project state, attached sessions and daemon age (peak footprints reach 708 MB); it was not attributed per cause.
- One fresh daemon and one snapshot of the live fleet. No repeated runs, so figures are about 10 percent indicative.
- The daemon ran from the installed 0.50.0 capture because a source checkout stops at the memory runtime identity check. The scratch hub home and project were outside the person's home and were stopped with `ahub kill`.
