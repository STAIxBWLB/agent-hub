# Claude Code 2.1.358 wrapper investigation, 2026-12-25

Refs #888. Follow-up to [the upstream review](https://github.com/STAIxBWLB/agent-hub/pull/2538).

**Keep 2.1.358 refused.** One wrapper producer exited with code 1. The evaluator applied that exit to all 11 wrapper checks. I reproduced this reporting behavior at both revisions. I could not reproduce the native failure or identify the failing inner case from the retained evidence. There is no basis to classify the underlying failure as an upstream regression, a hub regression, a runner fault or a flake.

## What the jobs retained

| UTC date | Job and revision | Receipt ZIP and SHA-256 | Result |
| --- | --- | --- | --- |
| Dec 24 | [51565531889](https://github.com/STAIxBWLB/agent-hub/actions/runs/51565531889/job/159371298800) at `18465475bbd1e9c112183588de54180e9a2eb00c` | [17759847546](https://github.com/STAIxBWLB/agent-hub/actions/runs/51565531889/artifacts/17759847546) `eff032579decb7e95fb88a61256fd140677900b1ad9f58386e83e815b3160897` | 31 passed, 1 not run |
| Dec 25 | [51771884945](https://github.com/STAIxBWLB/agent-hub/actions/runs/51771884945/job/160051052699) at `2b80ec935ad6f5c3a439a9d22fd0a92760e2f099` | [17843447646](https://github.com/STAIxBWLB/agent-hub/actions/runs/51771884945/artifacts/17843447646) `a0fd366c92199a87a19567f7317e5455a307d4d21cb50dc5eb05f4cf406b6e7c` | 20 passed, 11 failed, 1 not run |

Both downloaded ZIP hashes matched the artifact API. Each ZIP contained only `summary.json` and `receipt.md`. Each summary matched its job log's JSON. Both jobs used macos-26-arm64 image 20261215.0569.1, Bun 1.5.0 and npm integrity `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==`. Both installations and all 20 write, Bash and rewrite checks passed. Both left upstream-impact-review unrun, reported owned stop confirmed and marked process cleanup unproven.

The Dec 25 job successfully published a failing receipt. Every wrapper diagnostic specifies `phase=producer`, `errorClass=exit-nonzero`, `exitCode=1`. The [evaluator](https://github.com/STAIxBWLB/agent-hub/blob/2b80ec935ad6f5c3a439a9d22fd0a92760e2f099/scripts/compat-receipts/proofs/claude.ts#L52-L90) omits the first unpassed assertion for this group and skips case scoring on nonzero exit. The [producer](https://github.com/STAIxBWLB/agent-hub/blob/2b80ec935ad6f5c3a439a9d22fd0a92760e2f099/docs/verification/claude-shell-wrapper-native.py#L124-L145) can exit 1 after a case or cleanup failure. An earlier exception can also exit 1. Neither log includes a traceback or the private case receipt.

## Controlled replay

I extracted `scripts/compat-receipts/proofs/claude.ts` with `git show` at each revision. Both files hashed to SHA-256 `ce726dc0b69fe2107a4a5003ece50b4156b4b73c9c65cc4fb953d764be0d9958`. I invoked `runClaudeProofs` with group `wrapper` and a synthetic run port. It wrote fixture cases to the requested receipt directory, returned the selected exit code and confirmed owned stop. The control used version 2.1.358, both cases passing, all expected flags true and one effect. Each injected case failure changed only its passed flag. I compared each check ID, status, cause and diagnostic to the two job summaries.

| Synthetic input | Exit | Passed / 11 at both heads | Comparison |
| --- | --- | --- | --- |
| Both passed | 0 | 11 | Exact Dec 24 match |
| No receipt, context failed alone, normalized failed alone, or both passed (four trials) | 1 | 0 | Exact Dec 25 match in all four trials |
| Context failed alone | 0 | 10 | Only the cwd check failed |
| Normalized failed alone | 0 | 1 | Only the cwd check passed |

The zero-exit cases with a failed flag isolate the scoring branch. They are artificial controls. The unchanged producer, host fixture and evaluator plus matching image and package identifiers narrow the comparison but cannot establish cause. The final process scan runs after the group results and cannot account for the recorded producer exit.

## Recommendation

Repeat on disposable macOS arm64 runners with the exact artifact at both revisions. Capture a bounded stage identifier for version preflight, context, normalized, cleanup or missing receipt and the exit code before teardown. Keep raw errors, commands and environment values private. Compare repeated outcomes before proposing a behavior change.

No disposable macOS runner was available locally. The existing scheduled workflow retains only the aggregate result, so an unchanged rerun would lose the same case evidence. I did not run the native CLI on a personal host, use an account, make a model call or change admission, trust or wrapper behavior.
