# Codex 0.177.3 reviewer tool-call receipt

Result: passed. One authorized native review persisted one approved verdict with the required private marker and the exact fixture head, and the served model was observed. Date: 2026-12-12, macOS arm64, Bun 1.4.4. Scope: issue #888. This supplements the [model-free isolation receipt](2026-12-12-codex-0177-reviewer-isolation.md). No retry was made.

## Fixture and runs without an account

The fixture follows the [0.169.0 procedure](2026-11-14-codex-0169-reviewer-tool-call.md): a throwaway harness outside git starts the production `startDaemon`, a temporary builder proposes, accepts and completes a synthetic task (`score.ts` returning `a + b`), and the marker sits in one accepted `plan.risks` item. The harness neither called `hub_review` for the model nor substituted a verdict. The exact version was trusted only in the run's fresh hub home; no real machine trust record changed.

Before the account was used, the same harness ran three times: with the committed fake reviewer, with the native 0.177.3 binary against a scripted loopback provider, and as a probe that stopped before the native start with the real Codex home. In the loopback run the native client read the checkout through its shell, was refused `~/.ssh` and persisted the scripted verdict.

A wrapper around the binary created an exclusive one-attempt fence. It passed the client's protocol trace through a filter in memory, which kept only the response event name, the served model and short log lines.

## One production review

| Evidence | Observed |
| --- | --- |
| Tested source head | `494525f9a2b903981fd7eef50b525d3b5ba40d56` (the launch of #2146, independent review approved at this head) |
| Native version / binary SHA-256 | 0.177.3 / `cc8389183181e651fcab5c92413918be51dfaf8fda5b03fb610dd52546fff377`, equal before and after |
| Fixture task / reviewer | 1 / `codex-review`, fresh context |
| Persisted state / reviewer verdict count | `approved` / 1 |
| Reviewed head equals the fixture head | true (`808feaf694a07dba51f80722e4463558edca9683`) |
| Required marker present in the persisted verdict | true |
| Marker SHA-256 | `23ecfcb2985b15a9c52ec8bbf00d3af19267f1f16f2047b6d34476482def9ac5` |
| History SHA-256 | `00ba78b83b998818068342e6159f1b97a9c02db36c6cd82cddb171a98c804783` |
| Tool trace | 2 shell commands completed with exit code 0, then `hub_task_show` and `hub_review` completed; no rejected command |
| Served model | `gpt-6.3-astra` on every created and completed response (6 each). The launch named no model, so there was no requested model to compare with. |
| Review attempts / native exit | 1 / 0 |
| Completion / verdict, UTC | 2026-12-12 14:17:54.476 / 14:18:13.503 |

The two shell commands read the fixture commit, and also two non-secret files of the workspace that encloses the fixture: its agent instructions and the first lines of its configuration. That is the documented boundary, not a breach: the review sandbox denies writes, credential roots and configured private paths, while other files stay readable. A reviewer can therefore send ordinary files outside the checkout to its model provider.

## Isolation and cleanup

The child ran with a clean environment and a fresh HOME, hub home and TMPDIR. Unlike the 0.169.0 run, `CODEX_HOME` was the configured home itself, as in production, and not a fresh directory with an account link. The size and modification time of its account file and configuration were unchanged; the harness did not read their contents. The daemon stopped and no harness process remained. Account paths, the marker value and the full model text stay outside the repository.

## Admission and limits

Together with the [isolation receipt](2026-12-12-codex-0177-reviewer-isolation.md) this qualifies 0.177.3 for `COMPAT["codex-review"].verified`. Every launch still runs each isolation proof. 0.172.0, 0.173.0 and 0.174.0 stay unverified.

This is one synthetic receipt on macOS arm64. It does not establish native Linux behavior, every review workflow, lifetime process cleanup, or the effective network and web-search mode in a model turn.
