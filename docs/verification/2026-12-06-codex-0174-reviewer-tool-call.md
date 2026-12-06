# Codex 0.174.0 reviewer tool-call receipt

Date 2026-12-06 KST. Refs #888, hub task 1368. **Containment caveat: this was a live run of the production daemon on a personal host with the person's real default Codex home, outside the disposable-runner containment contract the [isolation receipt](2026-12-06-codex-0174-reviewer-isolation.md) states; process cleanup was checked by hand, not proven by the harness.** The [model-free receipt](2026-12-06-codex-0174-reviewer-isolation.md) qualified native preparation. One person-authorized account turn on the default Codex home ran through the production daemon. **It produced no verdict, so 0.174.0 remains unverified for `codex-review` and `verified` is unchanged.** One attempt only, no retry, as authorized.

## Fixture

A scratch harness outside git (not a supported command) started the production `startDaemon` with the headless `codex-review` instance (`review_mode: fresh`), the exact native 0.174.0 binary (SHA-256 `5a636cfee64f3f39399a37ba9808fdeb737c6d90c5534dfa90deab7b8b9126c7`, unchanged before and after; it equals the binary in the registry's `@openai/codex@0.174.0-darwin-arm64` package, `dist.integrity` `sha512-ie0JZzv1LN9jfbD8qNHYFSFNKdcaupfzHyxlXEyIpmyImAOq3Hf5Gj0FvQybgPIj7whAbypDM7Ym8ykf2AVANA==`, checked 2026-12-07) behind a bash wrapper, and the committed `Tasks` flow. A temporary builder proposed, accepted and finished a synthetic one-file task (`score.ts`, `add(a, b)`), with the instruction and a random marker in one accepted `plan.risks` item. The wrapper did three things only: set `RUST_LOG=error,codex_core::session=info` for the review child, tee its stderr to a file, and create an exclusive (`O_EXCL`) one-attempt fence before the first `codex exec`. The harness started from an empty inherited environment with scratch `HOME`, `AGENTHUB_HOME`, `AMEM_HOME`, `XDG_CONFIG_HOME` and `TMPDIR`, and `CODEX_HOME` set to the person's real default home. Exact-version trust was written only into the scratch hub home.

Before the live turn, with no model request: an account-free run with the committed fake reviewer persisted one approved verdict and showed the marker and fixture head in the review envelope; a live-binary probe reached the review `exec`, showed the child's environment names (no ambient variables beyond the harness's own) and that the default home's `auth.json` was reachable, and exited before the fence. A first probe was run with the full ambient shell environment and was stopped; the live turn used the empty environment.

## One native review

| Evidence | Observed |
| --- | --- |
| Hub source head | `f120ef02145704adff02eeee07027d31bbf76dc8` (plus a main merge) |
| Fixture head | `8e43ef7f5a64b9553fdfb06f21e086039f00490b` |
| Reviewer start | `ok`, isolation admitted |
| Review envelope | Delivered to `codex-review` with the commit and the withheld summary |
| Attempts / native exit | 1 / 0 |
| Tool calls | `hub_task_show` only. No `hub_review` call |
| Persisted verdicts | 0. Task stayed `in_review`, then the hub withdrew the request and set the reviewer to `user` |
| Marker in persisted history | No |
| Served model ID | Not observed. The scoped stderr (1021 bytes) held no `server reported model` line |
| Default account file size and mtime | Unchanged |

The native stderr shows the turn trying `exec_command` twice. `codex exec` rejected both approval requests ("runs non-interactively and immediately rejects approval requests"), and the session shut down about six seconds after it started. The hub log recorded `no verdict exit=0; last hub tool hub_task_show; no hub_review call`. So the model read the task, tried shell reads it could not get approved, and ended the turn without calling `hub_review`.

## Do the 0.172.0 and 0.173.0 causes recur?

The 0.172.0 cause (verdict stored without the marker) did not recur, because no verdict was stored at all. The 0.173.0 cause (no served model ID) did recur: none was observed. A third cause is new here: no `hub_review` call. I cannot say whether that is a 0.174.0 behavior change or a property of this fixture (a model that tries shell reads before reviewing), because the single authorized attempt is spent. This fixture was rebuilt from the receipts' description, not the 0.173.0 harness, so a difference in the fixture cannot be excluded.

## Cleanup

The daemon stopped, no fixture process remained, the fixture roots under the system temp directory and the private npm prefix were removed, and no credential content was read or copied. The run bypassed no containment gate: it used the production daemon on a personal host as the 0.173.0 live run did, with the person's authorization for the account turn. A new attempt needs a new authorization.
