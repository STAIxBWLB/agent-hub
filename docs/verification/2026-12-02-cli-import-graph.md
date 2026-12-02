# CLI import graph verification

AC3 misses its targets of under 40 ms and under 40 MB peak RSS. The measured build was 0.51.0 at `1f5261dd1` on the same macOS arm64 workstation as the 0.50.0 baseline.

| Command | Before wall time | Before peak RSS | After wall time | After peak RSS |
| --- | ---: | ---: | ---: | ---: |
| `ahub version` | 150 ms | 89,882,624 bytes | 80 ms | 63,291,392 bytes |
| `ahub instruction-hook` (non-tools, empty stdin) | 160 ms | 90,472,448 bytes | 80 ms | 63,651,840 bytes |

The baseline is the AC3/AC4 comment on [#1778](https://github.com/STAIxBWLB/agent-hub/issues/1778). For the after runs, a tarball from this checkout was installed in a scratch directory with agent-mem 0.45.0 and cli-output 0.1.5. The installed binary was invoked five times per command with empty stdin and `/usr/bin/time -l env -i`. The scratch installation's binary directory was first on PATH, and HOME, AGENTHUB_HOME and AMEM_HOME pointed inside the scratch directory. The fastest reported wall time wins, with peak RSS breaking ties at the timer's 10 ms resolution.

Both commands still enter the common path in `src/cli/main.ts` before dispatch, including its static imports of `src/hub/config.ts` and `src/cli/console-state.ts`. These are remaining imports, and the timing measurement does not isolate their individual cost.

## AC4 resident processes

| Process | Before | After |
| --- | ---: | ---: |
| Resident `ahub codex` wrapper | 52M | 43M |
| Resident `ahub up` console | 65M | 44M |

Both columns use the physical footprint reported by `top -l 1 -pid <pid> -stats pid,command,mem` on macOS. The baseline sampled existing sessions. The after sample used the same scratch installation as AC3. Codex connected to a loopback fixture and stayed resident while a shell stub slept. The console ran `ahub up --no-agents` in a scratch PTY with memory and inference disabled. The sample covers the console process, excluding the daemon and stub. The scratch hub was stopped after sampling. No live agent account was started.
