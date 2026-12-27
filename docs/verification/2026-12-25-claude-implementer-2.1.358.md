# Claude Code 2.1.358 headless implementer impact review

2026-12-25. Refs [#888](https://github.com/STAIxBWLB/agent-hub/issues/888). Applies only to `claude-implementer` on macOS arm64.

**Verdict. Keep the wrapper review open.** The 2026-12-25 run failed to reproduce the previous day's wrapper pass on the same npm package. Both runs passed the 20 permission transport and Bash rewrite checks. The wrapper failure remains unexplained. Neither receipt establishes eligibility for admission or trust.

## Evidence binding

Both runs installed `@anthropic-ai/claude-code@2.1.358` on macOS arm64 with npm integrity `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==`. Both produced schema 1 receipts named `compat-receipt-claude-implementer-2.1.358`. The downloaded ZIP digests matched Actions metadata.

| Evidence | 2026-12-24 | 2026-12-25 |
| --- | --- | --- |
| Run and receipt time (UTC) | [51565531889](https://github.com/STAIxBWLB/agent-hub/actions/runs/51565531889), 10:30:25.913 | [51771884945](https://github.com/STAIxBWLB/agent-hub/actions/runs/51771884945), 10:42:28.360 |
| Producer revision | `18465475bbd1e9c112183588de54180e9a2eb00c` | `2b80ec935ad6f5c3a439a9d22fd0a92760e2f099` |
| Artifact and expiry (UTC) | [17759847546](https://github.com/STAIxBWLB/agent-hub/actions/runs/51565531889/artifacts/17759847546), Dec 31 at 10:30:26 | [17843447646](https://github.com/STAIxBWLB/agent-hub/actions/runs/51771884945/artifacts/17843447646), Jan 1, 2027 at 10:42:29 |
| ZIP SHA-256 | `eff032579decb7e95fb88a61256fd140677900b1ad9f58386e83e815b3160897` | `a0fd366c92199a87a19567f7317e5455a307d4d21cb50dc5eb05f4cf406b6e7c` |
| `summary.json` SHA-256 | `ce62f1a496ed135859067f67d06a2de3ab0eaa8c66d5975289f4d6145c9a1368` | `09244b321bf008c6d8565131284cd9ef126d9511664e08df8cd187eda1b91b90` |
| Required checks | 31 passed, 1 not run | 20 passed, 11 failed, 1 not run |
| Receipt outcome | `not-run` | `fail` |

I compared each receipt to the corresponding #888 snapshot. The December 24 block matched the first run. The issue update at 10:45:54 UTC on December 25 matched the second run and changed the cause to `proof-failed`. Each comparison covered the adapter, exact version and all 32 leg IDs, required flags, statuses and causes in order. Both artifacts mark `upstream-impact-review` as `not-run` with cause `source-review-required` and `eligible: false`.

## Why the wrapper result remains open

The [December 25 job](https://github.com/STAIxBWLB/agent-hub/actions/runs/51771884945/job/160051052699) successfully published a failing receipt. All 11 wrapper checks carry the same producer diagnostic, `exit-nonzero` with exit code 1. The [group evaluator](https://github.com/STAIxBWLB/agent-hub/blob/2b80ec935ad6f5c3a439a9d22fd0a92760e2f099/scripts/compat-receipts/proofs/claude.ts#L56-L68) assigns that failure to every wrapper ID and skips individual checks on a nonzero exit. The published evidence cannot distinguish a failure in the context case, the normalized case or producer setup.

The wrapper producer, its host fixture and group evaluator were unchanged between revisions. The installation and receipt code changed, including final process scanning. Both installs passed and both summaries confirmed owned stop. The evidence does not isolate a cause. A case-level diagnostic from an isolated repeat is needed before crediting the wrapper checks. This review ran no additional native probes.

The [previous baseline](2026-12-11-claude-implementer-2.1.345.md) used 22 native cases. CI maps the two wrapper cases to 11 checks, which explains the count of 31. Both artifacts name the [2.1.319 procedure](2026-11-06-claude-implementer-2.1.319.md). This review adds no local rerun or control comparison.

## Upstream changes since 2.1.345

I compared the [pinned changelog](https://github.com/anthropics/claude-code/blob/49394378c5431239292cd9091db22e319cd18b45/CHANGELOG.md) through 2.1.358 with the [launch arguments](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/src/adapters/claude-implementer.ts#L79-L83) and the [permission hook](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/src/adapters/definitions/native-launch-settings.ts#L63-L68). This path uses print mode, streaming JSON, default permissions, explicit settings, a command hook and a local MCP permission tool.

| Version | Impact on the tested path |
| --- | --- |
| 2.1.346 | Long command timeouts and dynamic MCP tool discovery changed. The probe uses a fixed tool list and short deadlines. Long jobs and changing tool lists remain outside the result. |
| 2.1.347 | Bash allow rules tightened for commands under `xargs`. Agent SDK apps and Claude Code GitHub Actions also require authorization for read-only shell expressions such as variable expansion or bracket tests. Whether this applies to the hub's `-p` launch with a host permission tool is open. If it does, more calls could wait for permission or be denied. The fixture writes a file and rewrites a direct `bun test` command. It exercises neither a read-only shell expression nor an `xargs` invocation. |
| 2.1.348 | Working-directory selection, stopping processes and fallback from `xargs` changed. Wrapper checks cover a prior directory change and exact executable selection. They do not simulate PID reuse or arbitrary shell startup files. |
| 2.1.349 | Deferred hooks on multiple calls and resume changed. The test issues one request at a time. Its failed command hook exercises neither deferral nor background output. |
| 2.1.350, 2.1.351 | observed behavior only. The notes give no component detail. |
| 2.1.352 | Shell initialization, early variable assignments and managed hook input validation changed. The tested rewrite comes from the permission tool. The host checks the resulting command and environment independently. |
| 2.1.353 | User hook settings gained precedence and MCP hook failure handling changed. The launch suppresses inherited setting sources. The hook is a command, distinct from the MCP permission tool. HTTP reconnection and managed overrides remain untested. |
| 2.1.354 | MCP hook retries, managed post-hook errors and termination during background work changed. This permission path has no MCP hook or post-hook. The pending cases verify a forced stop, not graceful shutdown or sandbox crash recovery. |
| 2.1.355, 2.1.356, 2.1.357 | observed behavior only. The notes give no component detail. |
| 2.1.358 | The documented change affects Windows Git Bash in auto mode. The macOS default-mode evidence cannot establish Windows behavior. |

## Coverage and limits

- **Permission MCP and hooks (9 Write, 9 Bash).** The [transport producer](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/docs/verification/claude-permission-transport-native.py) checks allow, deny, missing tool, failed command hook with both decisions, MCP error, disconnect, pending and deadline. It checks the tool name, input and fixture tool-use ID when called. Bash requires the ID in the schema and uses the production tool name. No release note specifies a new ID contract. This is single-call evidence.
- **Bash rewrite (2).** Allow must use the replacement command. Deny must leave the target untouched. The producer checks that the original command's marker stays absent in both cases.
- **Wrapper (11), passed December 24 only.** The [wrapper producer](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/docs/verification/claude-shell-wrapper-native.py) distinguishes persistent cwd from the enforced root. The normalized case checks executable identity, poisoned and host environments, temporary paths, quoted paths, replay refusal, a single effect, cleanup and the binary fence.
- **Cancellation and cleanup.** A delayed denial exercises the deadline. An unanswered request requires the harness to stop the native group. The December 25 wrapper failure leaves its group emptiness and host shutdown checks unconfirmed. Both summaries record `ownedStopConfirmed: true` and `processCleanup: unproven`. A detached helper can outlive the group. Containment ends with the disposable runner.

The evidence does not establish live authentication, inference, interactive approval, resume, daemon task binding or native sandbox confinement. This review used no account or model and changed no trust settings or compatibility entries.
