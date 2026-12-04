# Shared host fairness, handler attribution and footprint

Task 1332, [#1779](https://github.com/STAIxBWLB/agent-hub/issues/1779) T5a. Measured on 2026-12-05 KST at main base `5b85fa92f96a5b7a834369bec6c3dbd1099bab07` with agent-hub 0.52.0, Bun 1.4.4, macOS 27.2.1 (26B131), Darwin 27.2.0, arm64. Each child used an isolated home and clean environment. No native agent or model was started. Shared mode remains opt-in.

## Startup fairness (AC7)

A real child process ran `Host` and two actual daemons. B had an authenticated console connection before A started. A's existing startup `shellDefaultBranchProbe` seam supplied the five-second interval without doing a network lookup. The second case did synchronous work in 40 ms slices with an event-loop yield between slices. B's elapsed time is one authenticated `status` round trip, measured between markers recorded by A.

| A startup probe | Phase duration | Request after phase start | Response before phase end | B round trip | Limit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Awaited delay | 5,001 ms | 2 ms | 4,985 ms | 14.619333 ms | 250 ms |
| Chunked synchronous work | 5,000 ms | 8 ms | 4,904 ms | 88.302375 ms | 250 ms |

Both recorded round trips passed. Continuous synchronous work would have no yield point and was outside this fixture. These samples cover the named startup seam with one timing sample per case.

Reproduce with `env -u AGENTHUB_HOME bun test --timeout 20000 test/host-fairness.test.ts`. That test prints its own fresh measurements.

## Callback attribution (AC4 carry-over)

The fixture wrapped A's actual loopback Bun server callbacks. The WebSocket path authenticated normally with A's console token before the fixture threw at the callback boundary. The synthetic exception bypassed the production handler's request-level catch so the test could observe Bun and the installed host hook.

| Callback | Observed result |
| --- | --- |
| Bun fetch | HTTP 500. No host error-hook entry. A and B kept serving. |
| Control WebSocket message | Host hook logged an uncaught exception outside any project and stopped A and B. |

The existing AC4 tests separately cover project timers, `node:net` handlers and unhandled rejections. This receipt does not change the exception policy.

## Idle footprint (AC8)

One process ran five idle fixture projects through `Host`, then three separate processes ran one idle daemon each with the same daemon configuration. Each group settled for 5,000 ms after all its processes signalled readiness. The metric is the physical footprint reported by `/usr/bin/footprint --noCategories --format bytes --pid <pid>`. These are the raw bytes from one run.

| Group | Process | Physical footprint | Peak reported by footprint |
| --- | ---: | ---: | ---: |
| Shared host, five projects | 7394 | 97,928,152 B | 113,214,376 B |
| Isolated daemon | 7873 | 72,713,128 B | 111,444,880 B |
| Isolated daemon | 7875 | 73,253,824 B | 114,934,720 B |
| Isolated daemon | 7877 | 71,959,464 B | 118,129,576 B |
| Three isolated daemons combined | | 217,926,416 B | |

The five-project host used 119,998,264 fewer bytes than the three isolated daemons combined. This compares fixture processes after settling and leaves live repository dogfooding and the default switch to the owner.

Reproduce with `dot admit -- bun scripts/benchmarks/host-shared-footprint.ts`. The runner prints raw per-process output and uses RSS in KiB on Linux.
