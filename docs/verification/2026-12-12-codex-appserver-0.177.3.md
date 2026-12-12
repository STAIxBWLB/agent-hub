# Codex app-server 0.177.3 compatibility receipt

Refs #888. Recorded 2026-12-12. The hosted model-free `codex-appserver` harness leg passed for the exact 0.177.3 artifact, so 0.177.3 joins `verified` for the `codex-appserver` entry. This entry is `observe`: it is watched and reported, never a gate, so the change makes `ahub agents` and `ahub doctor` stop reporting 0.177.3 as unverified and refuses or admits nothing.

## Evidence

- Dispatched (dry) `agent-compat` run [48962421872](https://github.com/STAIxBWLB/agent-hub/actions/runs/48962421872) on 2026-12-12, a disposable GitHub-hosted macOS arm64 runner. Artifact `compat-receipt-codex-appserver-0.177.3`.
- Exact `@openai/codex@0.177.3` npm artifact, integrity `sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==`, equal to the integrity the npm registry reports for that version.
- Procedure: [the capability-listing procedure](2026-11-30-capability-listing-shape-1808.md). The one required leg, `appserver-handshake`, passed (`initialize` answered, no account, no model). Owned stop was confirmed. Lifetime process cleanup is reported unproven and containment is the disposable runner's lifetime.
- The harness outcome is `pass` with `autoAdmit: false` and `eligible: false`: an `observe` entry never auto-admits, so the admission is this reviewed change, not the harness.

## Scope

This covers the app-server handshake on macOS arm64 for one exact version. It is not account, model, launch or reviewer evidence. The `codex-review` entry is unchanged: in the same run its source-impact, tag-binding and control legs were not run. No version range is added.
