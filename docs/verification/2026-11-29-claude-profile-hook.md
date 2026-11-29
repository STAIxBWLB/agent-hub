# Claude profile hook startup outside a hub

Measured on 2026-11-29 on macOS 27.2.1 arm64, Bun 1.4.4 (Refs #1783). The comparison used the same Bun binary and profile script for both forms. Each command ran through `/bin/sh -c` with empty stdin and only `HOME` and `PATH` in its environment, so none of the hub markers was present. Twenty alternating samples per command ran under `/usr/bin/time -l`. Wall time was measured around the subprocess with a monotonic clock, including the timing utility and shell. RSS is the utility's per-sample peak, shown as the median and maximum across samples.

| Command | Median wall | Median peak RSS | Highest peak RSS |
| --- | ---: | ---: | ---: |
| Legacy, Bun runs the hook script directly | 40.19 ms | 35,037,184 B | 37,044,224 B |
| Guarded, shell exits without starting Bun | 9.63 ms | 2,433,024 B | 2,457,600 B |

Both commands exited zero and emitted no hook output. The shell fixture separately confirms that the runtime is skipped unless both hub markers are present and the launch marker is unset, including the set-but-empty case. With a target it confirms the runtime receives the quoted script path, the `--run` argument and unchanged stdin.

The shell tests cover the POSIX command on macOS. Ubuntu is covered by the project CI shell fixtures. Hook command execution on any other host remains an owner decision before rollout there.
