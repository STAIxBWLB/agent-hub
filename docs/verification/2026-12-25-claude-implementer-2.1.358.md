# Claude Code 2.1.358 headless implementer impact review

2026-12-25. Refs [#888](https://github.com/STAIxBWLB/agent-hub/issues/888). Applies only to `claude-implementer` on macOS arm64.

**Verdict.** The published changes reveal no unexplained break in the permission transport or host wrapper exercised by the 2.1.358 receipt. The review supports those observed behaviors. Five releases lack specific notes, so the claim of source continuity across the full range stays open. The artifact still reports `eligible: false`. Admission and local trust remain the person's decision.

## Evidence binding

[agent-compat run 51565531889](https://github.com/STAIxBWLB/agent-hub/actions/runs/51565531889) started on 2026-12-24 at 10:27:23 UTC. Its [producer](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/scripts/compat-receipts/proofs/claude.ts) ran at `18465475bbd1e9c112183588de54180e9a2eb00c`. The issue omits a run link. I compared the downloaded [artifact](https://github.com/STAIxBWLB/agent-hub/actions/runs/51565531889/artifacts/17759847546) with the issue's machine-readable block. The adapter, version and all 32 leg IDs, required flags, statuses and causes match in order.

| Evidence | Value |
| --- | --- |
| Archive | `compat-receipt-claude-implementer-2.1.358`, expires 2026-12-31 10:30:26 UTC |
| ZIP SHA-256, matched against Actions metadata | `eff032579decb7e95fb88a61256fd140677900b1ad9f58386e83e815b3160897` |
| Uncompressed `summary.json` SHA-256 | `ce62f1a496ed135859067f67d06a2de3ab0eaa8c66d5975289f4d6145c9a1368` |
| Exact npm install | `@anthropic-ai/claude-code@2.1.358`, `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==` |
| Generated | 2026-12-24 10:30:25.913 UTC, macOS arm64, schema 1 |
| Required checks | 31 passed. Only `upstream-impact-review` was `not-run` with cause `source-review-required`. |

The [previous baseline](2026-12-11-claude-implementer-2.1.345.md) used 22 native cases. CI maps the two wrapper cases to 11 checks, which explains the count of 31. The artifact names the [2.1.319 procedure](2026-11-06-claude-implementer-2.1.319.md). This review adds no local rerun or control comparison.

## Upstream changes since 2.1.345

I compared the [pinned changelog](https://github.com/anthropics/claude-code/blob/49394378c5431239292cd9091db22e319cd18b45/CHANGELOG.md) through 2.1.358 with the [launch arguments](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/src/adapters/claude-implementer.ts#L79-L83) and the [permission hook](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/src/adapters/definitions/native-launch-settings.ts#L63-L68). This path uses print mode, streaming JSON, default permissions, explicit settings, a command hook and a local MCP permission tool.

| Version | Impact on the tested path |
| --- | --- |
| 2.1.346 | Long command timeouts and dynamic MCP tool discovery changed. The probe uses a fixed tool list and short deadlines. Long jobs and changing tool lists remain outside the result. |
| 2.1.347 | Bash rules tightened for commands nested under `xargs`. The host sees the actual requested input. The rewrite checks exercise a direct command and confer no permission on nested commands. |
| 2.1.348 | Working-directory selection, stopping processes and fallback from `xargs` changed. Wrapper checks cover a prior directory change and exact executable selection. They do not simulate PID reuse or arbitrary shell startup files. |
| 2.1.349 | Deferred hooks on multiple calls and resume changed. The test issues one request at a time. Its failed command hook exercises neither deferral nor background output. |
| 2.1.350, 2.1.351 | observed behavior only. The notes give no component detail. |
| 2.1.352 | Shell initialization, early variable assignments and managed hook input validation changed. The tested rewrite comes from the permission tool. The host checks the resulting command and environment independently. |
| 2.1.353 | User hook settings gained precedence and MCP hook failure handling changed. The launch suppresses inherited setting sources. The hook is a command, distinct from the MCP permission tool. HTTP reconnection and managed overrides remain untested. |
| 2.1.354 | MCP hook retries, managed post-hook errors and termination during background work changed. This permission path has no MCP hook or post-hook. The pending cases verify a forced stop, not graceful shutdown or sandbox crash recovery. |
| 2.1.355, 2.1.356, 2.1.357 | observed behavior only. The notes give no component detail. |
| 2.1.358 | The documented change affects Windows Git Bash in auto mode. The macOS default-mode evidence cannot establish Windows behavior. |

## What the passing checks establish

- **Permission MCP and hooks (9 Write, 9 Bash).** The [transport producer](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/docs/verification/claude-permission-transport-native.py) checks allow, deny, missing tool, failed command hook with both decisions, MCP error, disconnect, pending and deadline. It checks the tool name, input and fixture tool-use ID when called. Bash requires the ID in the schema and uses the production tool name. No release note specifies a new ID contract. This is single-call evidence.
- **Bash rewrite (2).** Allow must use the replacement command. Deny must leave the target untouched. The producer checks that the original command's marker stays absent in both cases.
- **Wrapper (11).** The [wrapper producer](https://github.com/STAIxBWLB/agent-hub/blob/18465475bbd1e9c112183588de54180e9a2eb00c/docs/verification/claude-shell-wrapper-native.py) distinguishes persistent cwd from the enforced root. The normalized case checks executable identity, poisoned and host environments, temporary paths, quoted paths, replay refusal, a single effect, cleanup and the binary fence.
- **Cancellation and cleanup.** A delayed denial exercises the deadline. An unanswered request requires the harness to stop the native group. The producer checks group emptiness and wrapper host shutdown. The summary records `ownedStopConfirmed: true` and `processCleanup: unproven`. A detached helper can outlive the group. Containment ends with the disposable runner.

The evidence does not establish live authentication, inference, interactive approval, resume, daemon task binding or native sandbox confinement. No account, model, trust setting or compatibility table was used or changed by this review.
