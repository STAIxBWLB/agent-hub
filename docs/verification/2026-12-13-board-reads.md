# Board reads and periodic work

For #2161, #2160 and #2158. On a synthetic 1,500-task board, the median full CLI read fell 75.3% and the filtered text read for three in-progress tasks fell 80.5%. Filtered JSON was already fast and measured a few milliseconds slower.

## Method

- Run matched CLI and daemon code on Linux with Bun 1.4.4. Compare 913cdd874 with the candidate in separate processes on the same runner. Discard one warmup before each sequence of 20 reads, then compute nearest-rank p50 and p95 in milliseconds.
- Use the isolated agent-shell setup in `test/board-agent-paged.test.ts`. Seed 1,495 approved, three in-progress and two proposed tasks. Give the last five dependencies on the first two approved tasks. Include 196 risk receipts (11 low, 172 medium and 13 high). Use 240-character details and a 160-character acceptance note, without native agents, inference, memory or snapshots.
- Time a full `readAllTasks` over an open tools connection separately from fresh CLI processes. Count the results of full-row list and ID lookups, and count verifier reads separately. These are decoded task rows, not total SQLite rows examined. The structural key query still scans the table per page.
- For the sweep, use a fresh in-memory board with five active tasks and the indicated number of cancelled tasks. Measure `Tasks.sweep(0)` with no actions due. Exclude setup and history seeding.

| Read | Before p50 | Before p95 | After p50 | After p95 | CLI stdout bytes in both arms |
|---|---:|---:|---:|---:|---:|
| Open connection, all pages | 567.86 | 584.71 | 27.10 | 30.81 | n/a |
| Board JSON | 703.58 | 715.17 | 173.91 | 179.86 | 1,146,682 |
| In progress, text | 718.16 | 735.66 | 140.39 | 142.82 | 456 |
| In progress, JSON | 132.91 | 134.89 | 136.01 | 137.50 | 2,250 |
| Ready, text | 698.62 | 723.18 | 139.06 | 141.18 | 355 |
| Ready, JSON | 133.14 | 134.63 | 135.36 | 138.76 | 1,471 |

The open connection returned eight pages and 918,747 bytes of response text in both arms. The last measured traversal decoded 306,000 full rows before and 1,500 after. The 196 full-board verifier lookups became one narrow read on the page containing the high receipts. The in-progress text command went from nine list requests to one. Ready text went from nine to two, including one request for the two distinct dependencies.

## Sweep cost

| Cancelled rows | Before p50 | Before p95 | After p50 | After p95 | Candidate rows decoded before and after |
|---|---:|---:|---:|---:|---:|
| 0 | 0.02 | 0.03 | 0.02 | 0.06 | 5 to 5 |
| 1,500 | 2.31 | 4.58 | 0.12 | 0.14 | 1,505 to 5 |
| 10,000 | 15.45 | 19.41 | 0.69 | 0.72 | 10,005 to 5 |

The filtered query still examines state for closed rows. Owner recovery and reassignment have separate deterministic tests. These measurements do not estimate live heap retention or account for concurrent production work.
