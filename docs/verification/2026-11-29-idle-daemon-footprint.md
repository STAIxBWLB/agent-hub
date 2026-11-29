# Idle daemon physical footprint

Measured on 2026-11-29 on macOS arm64 with Bun 1.4.4 and agent-hub 0.50.0 source at `5dba20ee619295e556c88b35ffcb9929f3f1da3b` (Refs #1779). The fixture ran one real daemon with an empty Git project and fresh SQLite state, no attached peers or control clients, and ephemeral ports. Memory integration, spec scanning and MLX were disabled. The fixture used its own `HOME`, `AGENTHUB_HOME` and `AMEM_HOME`. No existing daemon was restarted or instrumented.

## Same-process measurements

A Bun driver paused at three checkpoints. It first loaded only the measurement imports (`bun:jsc`, `node:fs`, `node:path`), then dynamically imported `src/hub/daemon.ts`, then called `startDaemon` with a scratch project and waited five seconds after readiness. At each checkpoint it recorded `heapStats()` and waited for a file marker while the parent sampled the same PID with `top -l 1 -pid "$pid" -stats pid,command,mem` and `footprint -p "$pid" -f bytes`. At idle, `vmmap -summary "$pid"` corroborated the total and `lsof -p "$pid" -F n` identified the open database, WAL and shared-memory files. The driver then called the daemon's normal stop function.

| Checkpoint | top MEM | Kernel physical footprint | JSC heap size | JSC heap capacity |
| --- | ---: | ---: | ---: | ---: |
| Bare driver | 13M | 13,419,072 B (12.80 MiB) | 352,379 B | 984,939 B |
| Daemon graph imported | 60M | 62,817,192 B (59.91 MiB) | 6,877,196 B | 11,026,476 B |
| One project open and idle | 70M | 73,352,128 B (69.95 MiB) | 13,016,846 B | 15,183,710 B |

The import step added 49,398,120 B (47.11 MiB) of private footprint, including module initialization, allocator state and runtime support. That delta does not isolate compiled code. Opening the idle project added 10,534,936 B (10.05 MiB), including the daemon's project initialization and any host services first initialized at startup.

## Idle attribution

| Component | Observed at idle | Accounting |
| --- | ---: | --- |
| JS heap | 12.41 MiB size, 14.48 MiB capacity | JSC allocation counters. These can overlap private VM categories below, and cannot be added to footprint. |
| Loaded code | 0.41 MiB dirty JIT pages, 20.23 MiB clean executable text in `footprint` | Dirty JIT pages count toward footprint. Clean text is tracked separately. Interpreted code and module metadata share allocator categories, so the graph delta above is the available combined estimate. |
| SQLite | 1.06 MiB dirty tagged page cache, 0.55 MiB reclaimable in that tag | Dirty cache counts toward footprint. SQLite allocations in general allocator categories are unseparated. Open file descriptors do not measure resident bytes. |
| Other file mappings | 0.47 MiB clean, zero dirty charges in the `mapped file` category | Clean mappings are tracked separately. `vmmap` showed 34.5 MiB virtual address space for that category, with 480 KiB resident. |
| Remaining private footprint | 68.50 MiB after subtracting the disjoint dirty JIT and SQLite categories | Includes 55.77 MiB of dirty app-specific VM and 6.09 MiB of dirty small malloc pages, plus stacks, page tables and other allocator/runtime categories. The OS view does not separate live JS, parsed code and untagged native data within those categories. |

## Expected saving per added idle project

The pre-project baseline was **59.91 MiB, 85.6% of this fixture's idle physical footprint**. If a shared host pays that cost once and each additional comparable idle project costs the observed 10.05 MiB startup increment, the projected saving is about **60 MiB per added idle project** versus a separate 69.95 MiB daemon. This is a staged estimate on one empty project. It does not measure how much a second context actually costs or establish the fraction for a populated daemon with memory enabled. Peak startup footprint was 115.2 MiB and does not enter the idle estimate.

The measured share is above the issue's 50% reconsideration threshold for this fixture. A multi-project memory comparison remains future work and no daemon changes are included in this receipt.
