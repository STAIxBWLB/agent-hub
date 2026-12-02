# agy compatibility producers

The producers behind the agy receipts (`docs/verification/*-agy-*.md`), moved into the repository for hub task 1268. They are controlled by `run-probe.py`, which builds a fresh owned root, runs one native job and compares the real Gemini config entries and the binary before and after. Run it only on a scratch copy of the candidate binary, never on `~/.local/bin/agy`, and through the machine's admission tool (`dot admit`).

```
env -i PATH=/usr/bin:/bin:/opt/homebrew/bin HOME=<scratch>/home TMPDIR=<scratch>/tmp/ \
  XDG_CONFIG_HOME=<scratch>/home/.config XDG_CACHE_HOME=<scratch>/cache XDG_DATA_HOME=<scratch>/data \
  XDG_STATE_HOME=<scratch>/state AGENTHUB_HOME=<scratch>/hub AGY_CLI_DISABLE_AUTO_UPDATE=1 \
  python3 docs/verification/agy/run-probe.py --leg <leg> --bun <bun> --agy <scratch>/bin/agy \
  --expected-sha256 <sha256 of the copy> --version <exact version> --results-dir <scratch>/results --execute
```

Legs: `cli`, `hooks`, `permission` (the provider declarations `run_workflow`, `swarm` and `update_steps` must be seen by the PreToolUse hook or refused, with no effect), `helper` (tmux normal close) and `launcher` (actual `ahub agy` nonce). `--results-dir` must be outside the repository: the producers write their JSON there, and the launcher also writes `launcher-screen.txt` (raw screen text, never part of a receipt).

- The hooks leg compares the provider declarations against an exact list of 18 functions. An unknown name fails the leg and is reported by name in the result.
- The launcher leg checks that the stock gate still refuses the candidate, so run it before the version is added to `COMPAT.agy.verified`. It also pins the hash of `native-hooks.ts`: change both together.
- `originals/` holds the four historical producers with personal paths replaced by placeholders. `originals.json` records the original and the committed hash of each.
