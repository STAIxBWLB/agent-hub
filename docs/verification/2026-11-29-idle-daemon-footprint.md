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

## Same-process measurements (credit: PR #1785)

Codex's earlier draft for this task (PR #1785, branch `docs/1779-idle-daemon-footprint`) measured one fresh idle daemon in a single process with `heapStats()` at three checkpoints. Its method and numbers are kept as written. Source `5dba20ee619295e556c88b35ffcb9929f3f1da3b`, an empty Git project and fresh SQLite state, no attached peers or control clients, ephemeral ports, memory integration, spec scanning and MLX disabled, its own `HOME`, `AGENTHUB_HOME` and `AMEM_HOME`.

A Bun driver paused at three checkpoints. It first loaded only the measurement imports (`bun:jsc`, `node:fs`, `node:path`), then dynamically imported `src/hub/daemon.ts`, then called `startDaemon` with a scratch project and waited five seconds after readiness. At each checkpoint it recorded `heapStats()` and waited for a file marker while the parent sampled the same PID with `top -l 1 -pid "$pid" -stats pid,command,mem` and `footprint -p "$pid" -f bytes`. At idle, `vmmap -summary` corroborated the total and `lsof -p "$pid" -F n` identified the open database, WAL and shared-memory files.

| Checkpoint | top MEM | Kernel physical footprint | JSC heap size | JSC heap capacity |
| --- | ---: | ---: | ---: | ---: |
| Bare driver | 13M | 13,419,072 B (12.80 MiB) | 352,379 B | 984,939 B |
| Daemon graph imported | 60M | 62,817,192 B (59.91 MiB) | 6,877,196 B | 11,026,476 B |
| One project open and idle | 70M | 73,352,128 B (69.95 MiB) | 13,016,846 B | 15,183,710 B |

The import step added 47.11 MiB of private footprint (module initialization, allocator state, runtime support; it does not isolate compiled code). Opening the idle project added 10.05 MiB. Peak startup footprint was 115.2 MiB and does not enter the idle estimate.

Idle attribution, same fixture (all `footprint`-based; JS heap counters overlap the private VM categories and cannot be added to them):

| Component | Observed at idle |
| --- | --- |
| JS heap | 12.41 MiB size, 14.48 MiB capacity |
| Loaded code | 0.41 MiB dirty JIT pages, 20.23 MiB clean executable text (tracked separately) |
| SQLite | 1.06 MiB dirty page cache, 0.55 MiB reclaimable |
| Other file mappings | 0.47 MiB clean, no dirty charge |
| Remaining private footprint | 68.50 MiB: 55.77 MiB dirty app-specific VM, 6.09 MiB dirty small malloc, plus stacks, page tables and other runtime categories |

So the JS heap is about 12 MiB of the 70 MiB idle daemon. The rest is engine, module and allocator state that the OS view does not split further.

## Expected saving per added project

- Per-process share (bare runtime plus loaded code): about 67 MB measured on module import alone, about 94 to 102 MB for a started daemon with no project data. Against the fleet mean of 185 MB that is 36 to 54 percent. Against the smallest live daemon (106 MB) it is nearly all of it.
- Project-dependent share: the fleet mean minus the idle floor, about 85 MB per daemon. Live daemons differ mainly in `App-Specific Tag 1` (85 to 272 MB) and Malloc Large (up to 40 MB). These are heap growth from board size, session state, caches and adapter catalogs, and a shared host would still carry them per project.
- Expected saving when one project joins an existing host of the same runtime: roughly 65 to 100 MB per added project, and about 1.2 to 1.8 GB over this workstation's 20 daemons if all shared one host. The saving does not reach the 3.69 GB total: about 85 MB times 20 of per-project state remains.

## Against the owner's gate

The owner's gate is "reconsider if the per-process share is under half of a daemon's footprint". The answer depends on which daemon is the denominator. Both readings are given and neither is chosen here; the owner decides.

| Reading | Per-process share | Source |
|---|---|---|
| Against a fresh idle daemon (same-process, one empty project) | 85.6 percent (59.91 of 69.95 MiB) | PR #1785 method above |
| Against the live fleet mean (185 MB, 20 daemons with real boards and attached sessions) | 36 to 54 percent (67 MB module graph, 100 MB fresh-start floor) | this receipt's fleet snapshot |

The fresh-daemon reading is above half. The fleet reading straddles half: it is above only if a started daemon's floor counts as per-process, and below if only the module graph does. The gap is the project-dependent footprint a populated daemon carries (about 85 MB on average, up to 250 MB), which a shared host would still hold per project.

## Limits

- Engine, module and allocator state is not split further than the same-process table above. The OS view does not separate live JS, parsed code and untagged native data within the app-specific categories.
- The fresh daemon had an empty board, no memory runtime sync and no peers. The live fleet's extra footprint is therefore a mix of project state, attached sessions and daemon age (peak footprints reach 708 MB); it was not attributed per cause.
- One fresh daemon and one snapshot of the live fleet. No repeated runs, so figures are about 10 percent indicative.
- The daemon ran from the installed 0.50.0 capture because a source checkout stops at the memory runtime identity check. The scratch hub home and project were outside the person's home and were stopped with `ahub kill`.
