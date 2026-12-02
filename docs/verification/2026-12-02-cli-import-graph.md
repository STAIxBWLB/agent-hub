# CLI import graph verification

AC3 targets are under 40 ms and under 40 MB peak RSS. After T5 both commands missed them (80 ms, 63 MB). After T7 both meet them (10 ms, under 23 MB). The measured build was 0.51.0 on the same macOS arm64 workstation as the 0.50.0 baseline: T5 at `1f5261dd1`, T7 at its pull request head on top of `b0655e993`.

| Command | Before wall time | Before peak RSS | After T5 wall time | After T5 peak RSS | After T7 wall time | After T7 peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `ahub version` | 150 ms | 89,882,624 bytes | 80 ms | 63,291,392 bytes | 10 ms | 16,662,528 bytes |
| `ahub instruction-hook` (non-tools, empty stdin) | 160 ms | 90,472,448 bytes | 80 ms | 63,651,840 bytes | 10 ms | 22,757,376 bytes |

The baseline is the AC3/AC4 comment on [#1778](https://github.com/STAIxBWLB/agent-hub/issues/1778). For the after runs, a tarball from this checkout was installed in a scratch directory with agent-mem 0.45.0 and cli-output 0.1.5. The installed binary was invoked five times per command with empty stdin and `/usr/bin/time -l env -i`. The scratch installation's binary directory was first on PATH, and HOME, AGENTHUB_HOME and AMEM_HOME pointed inside the scratch directory. The fastest reported wall time wins, with peak RSS breaking ties at the timer's 10 ms resolution. No live account was used.

T7 added `src/cli/light-dispatch.ts`. `main.js` calls it after the Bun version check and the instructed-child WebSocket fence, which stay unconditional and first. For exactly `ahub version`, `ahub --version` or `ahub instruction-hook`, with none of the caller markers `detectCliIdentity` reads (`AGENTHUB_PEER_ID`, `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`) and no recovery, instructed-child or project marker, it loads the command module through `command-table.ts` and never loads `main.ts`, `src/hub/config.ts` or `src/cli/console-state.ts`. Every other invocation falls through to `main.ts` unchanged: the same version run with `CLAUDECODE=1` still takes that path and measured 80 ms and 63,094,784 bytes in this run. `scripts/check-import-graph.ts` now also fails, naming the import path, if `main.ts` or `src/hub/config.ts` becomes reachable from `light-dispatch.ts`, `commands/version.ts` or `commands/instruction-hook.ts`.

Remaining on the shared path: an agent-marked `instruction-hook` (the tools role, which connects to the hub) and every flagged or other command still load `main.ts` with its static imports of `src/hub/config.ts` and `src/cli/console-state.ts`. AC3 names the non-tools caller, so those are outside the budget, and their cost stays as measured in T5.

## AC4 resident processes

| Process | Before | After |
| --- | ---: | ---: |
| Resident `ahub codex` wrapper | 52M | 43M |
| Resident `ahub up` console | 65M | 44M |

Both columns use the physical footprint reported by `top -l 1 -pid <pid> -stats pid,command,mem` on macOS. The baseline sampled existing sessions. The after sample used the same scratch installation as AC3. Codex connected to a loopback fixture and stayed resident while a shell stub slept. The console ran `ahub up --no-agents` in a scratch PTY with memory and inference disabled. The sample covers the console process, excluding the daemon and stub. The scratch hub was stopped after sampling. No live agent account was started.

## AC5 bundle contents

| Bundle | Before lines | Before bytes | After lines | After bytes |
| --- | ---: | ---: | ---: | ---: |
| `server.js` | 43,380 | 1,849,835 | 23,422 | 954,919 |
| `kimi-hook.js` | 2,426 | 107,959 | 2,081 | 92,044 |
| `kimi-review-policy-worker.js` | 222 | 8,161 | 222 | 8,161 |

The before bundles come from main at `269643767`. The after build uses Bun 1.4.4 and frozen dependencies. The regenerated `server.js` has no source markers for `src/adapters/acp.ts`, `src/adapters/codex-appserver.ts` or `src/adapters/pi.ts`. `bun scripts/build.mjs --check` enforces that rule and prints the line and byte count of each bundle.
