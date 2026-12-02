# Receipt: can the hub prove the real Claude process started after a quota renewal (#1819 AC1)

Date: 2026-12-02. Method: reading the code on main plus fake processes in a scratch folder (nothing committed). No real session, account identity, credential or home path was read, printed or hashed.

## Verdict

**Not shown.** The hub holds process identity evidence (a pid and a hashed `ps` signature). That proves which process is which. It does not carry a start time the hub can compare with a renewal time, and nothing ties a process to an account. T2 is not started from this task.

## Evidence the hub has

| Evidence | Where | Proves | Does not prove |
|---|---|---|---|
| `processSignature(pid)`: sha256 of `ps -o lstart=,comm=` (C locale, UTC) | `@staix/agent-mem/platform`, re-exported by `src/pi/process-signature.ts` | The pid is still the same process that was signed. A reused pid gives a different signature, so `processLiveness` returns `gone`. | The start time: it is hashed and one-way, so it cannot be ordered against a renewal. `lstart` has whole-second resolution. It says nothing about the account. |
| `launcherPid` + `launcherSignature` in the claude-launch record (`src/hub/claude-launch-proof.ts`, `src/cli/launch.ts`) | written by `ahub claude` at launch | The wrapper process that the hub launched is the same one now. | That the wrapper is the real Claude process, or when it started relative to a renewal. |
| `nativePid` + `nativeSignature` (`recordClaudeNative`) | `src/cli/launch.ts` | The native child was recorded and is a descendant of the launcher (`descendantsOf` in `src/hub/terminal-launch.ts`). | Its start time against a renewal, or its account. |
| `launchId`, `nativeSessionId`, `forecastSession` | launch record, `src/hub/budget.ts` | One launch and its session id are the same ones across messages. | Anything about the process start. A session id is an id, not a clock. |

## Cases

| Case | Shown? | Reason |
|---|---|---|
| Session started before the renewal | Not shown | The signature is stable for that process but no stored timestamp exists to compare with the renewal instant. |
| Session started after the renewal | Not shown | Same. The hub cannot tell "after" from "before" without a recorded start time. A new session is never evidence of its account. |
| Resumed session (`--resume`, same `nativeSessionId`) | Not shown | A resume keeps the session id while the process is new. The id then says nothing about the process start, and a new process under a resumed id proves nothing about the account either. |
| Restarted hub | Partly | The launch record is on disk and the signature is recomputed from `ps`, so identity of a still-running process survives a hub restart. The start time is still not comparable. |
| Reused pid | Shown (identity only) | A different `lstart` or `comm` changes the hash, so `processLiveness` reports `gone`. Limit: two processes with the same pid, same command name and same whole second would collide, which is not a practical case. |

## Status-line tee readings since #1842 (base origin/main at or after c1f6f8a22)

The older claim that every session writes one `claude-usage.json` is out of date. `src/cli/statusline-tee.ts` now writes two files per redraw:

| File | Fields | Ties reading to |
|---|---|---|
| `claude-usage.json` | `at` (write time), `peer`, `sessionId`, `launchId` (both only when a valid UUID), `home` (hashed tag, default home when `CLAUDE_CONFIG_DIR` is unset), `rate_limits` | a session, a launch and a home, but only the last writer: any session of any home overwrites it |
| `claude-usage.<homeTag>.json` (only when `CLAUDE_CONFIG_DIR` is absolute) | `at`, `peer`, `rate_limits` | a home only. No session or launch id. Last writer within that home |

What this changes:
- A tagged reading proves a live Claude status line under that home emitted a reading at `at`. If `at` is after the renewal and `resets_at` moved, that process was running after the renewal. It does not say when it started.
- The untagged file adds `sessionId` and `launchId`, so one reading can be tied to a launch record (`launchId`) and through it to `nativePid` and its signature. That shows "this launch was alive after the renewal", and only while no other session overwrote the file.
- The home tag is a hash of the config dir. It tells homes apart. It does not identify an account: two homes may be one account, and one home may be re-logged into another account. So home is a proxy for account and never proof.
- `at` is the tee's own clock, not the process start. A session started before the renewal keeps writing readings after it, so a post-renewal reading cannot tell "started after" from "was running across it". This is the case that stays not shown.

Updated cases: started after the renewal is still not shown as a start. What is shown is liveness after the renewal, tied to a launch (untagged, last writer) or to a home (tagged). A resumed session writes the same `sessionId` from a new process, so `launchId` plus the native signature, not the session id, must separate the two processes.

## What would be needed (not built here)

The hub would have to record the raw process start (not only its hash) at launch, and a renewal instant from a source it trusts, then compare. That is product change, so it is out of this receipt and goes to T2 only if the person asks for it.

## Commands for the person (needs a real session, not run)

1. Start `ahub claude`, note the time, then wait for a renewal and start a second one.
2. In each, run `ps -p <native pid> -o lstart=` for the native process (read the pid from `ahub status`) and compare the two times with the renewal time. This shows process start only. It still does not show the account.

AC1 remains open for the real-process legs.
