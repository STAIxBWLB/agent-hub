# Headless worker comparison (#2589)

**Keep the current defaults.** One model-free fixture per path establishes what counts as a working session. Live A/B performance is unverified for every adapter. The tests supply no estimate of memory saved, manual steps avoided or cost per task.

## Reproduce the comparison

Use the frozen dependencies in an isolated checkout. Start from the same project defaults, keep inference off and use only the tests' fake transports. The synthetic input is the same short message from the same sender. Each positive case has one recipient and one delivery ID. The terminal provider records requests without opening a window. All four focused tests passed on Linux on 2026-12-28.

```sh
env -u AGENTHUB_HOME bun test test/start-modes.test.ts test/codex.test.ts test/roles-output.test.ts -t '#2589'
```

| Fixture | Transport and setup | What happened | Keep or compare |
| --- | --- | --- | --- |
| Codex | Fake app-server and proxy only, then a client handshake | Both deliveries refused safely. No upstream turn started. | Keep a frontend. A running proxy cannot take the task. |
| Codex | Same client after thread creation | One upstream turn, one acceptance and one completion. | Keep the interactive path. No autonomous client was tested. |
| Pi | Managed RPC stub, headless, no watch pane | One acceptance. The stub sends no end event. Stopping it leaves one uncertain delivery for review. | Compare RPC first for eligible workers. Preserve the unresolved delivery. |
| Kimi | Fake ACP session, headless | One acceptance, one completion and one observer pane. | Count the pane. A pull-only TUI requires a separate comparison. |

Reading the preview twice launched nothing. Changing the Pi next start to TUI in the fixture left the running RPC adapter in place. The two Pi outcomes are intentionally distinct. The interrupted RPC stub cannot establish normal completion. The existing continuation fixture supplies a separate positive control for one logical completion across retries.

## Independent controls

- `test/codex-planner-sandbox.test.ts` checks the native sandbox on start and resume. `test/codex.test.ts` covers detach, reconnect and pending work interrupted by a new thread. Never forward an old answer to a new thread.
- `test/pi-prompt-continuation.test.ts` checks logical settlement. `test/daemon-pi-action-ask.test.ts` denies approval and verifies the operation leaves no marker. `test/delivery-retry.test.ts` checks explicit retry and second uncertainty. Stop for ambiguous effects and inspect the delivery before any retry.
- `test/task-planner-authority.test.ts` and `test/task-planner-board.test.ts` check independent review, offline holders and persisted bindings. `test/pii-screen.test.ts` checks private routing. `test/arev-review-2004.test.ts` checks review against the filed head. A worker preview confers no rights.

## Limits and recovery

The comparison covers no live interruptions or cross-transport recovery. For Pi and Kimi, reconcile accepted work before resuming. Keep Codex with its existing client and reattach the correct thread. Keep canonical and planner-only Claude on the channel. A separate Claude implementer retains its declared worktree and permission rules. Jcode ACP can outlive the TUI. Verify the existing owner before reconnecting and treat native permissions as unmanaged. Leave Qwen ACP and local workers on their existing paths. No recovery claim follows from their preview rows.

For a separately approved trial, restore the previous next-start setting or undo the trial's settings change. Verify the next form, holders and current session with `ahub roles --json`. Do not take over or restart a person's session. If ownership or the last effect is uncertain, pause the comparison.

## Measurements still needed

The fixture records delivery transitions and fake observer requests only. There are zero live pairs. Physical footprint, CPU time, manual interventions, time to first acceptance, end-to-end latency, rework, idle and busy intervals, offline time, second-planner availability, tokens and cost per successful task are all unmeasured. Keep missing values separate from zero. See the [operator procedure](../operations.md#compare-worker-starts-2589).
