# Codex app-server 0.174.0 compatibility receipt

Refs #888, hub task 1393. Recorded 2026-12-06. The hosted model-free `codex-appserver` harness leg passed for the exact 0.174.0 artifact, so 0.174.0 joins `verified` for the `codex-appserver` entry. This entry is `observe`: it is watched and reported, never a gate, so the change makes `ahub agents` and `ahub doctor` stop reporting 0.174.0 as unverified and refuses or admits nothing.

## Evidence

- Scheduled `agent-compat` run [47646686741](https://github.com/STAIxBWLB/agent-hub/actions/runs/47646686741) on 2026-12-06, a disposable GitHub-hosted macOS arm64 runner. Artifact `compat-receipt-codex-appserver-0.174.0`.
- Exact `@openai/codex@0.174.0` npm artifact, integrity `sha512-lPOTUPn9688OtXstkfYbllzTrvOjdQQO5n6Z9k6+H6R4G8Yn6ZIJULBlDoDCEmZkQkRhJB0eohT2i7PjjYjxTQ==`, the same artifact as the capability-listing and reviewer receipts.
- Procedure: [the capability-listing procedure](2026-11-30-capability-listing-shape-1808.md). The one required leg, `appserver-handshake`, passed (`initialize` answered, no account, no model). Owned stop was confirmed. Lifetime process cleanup is reported unproven and containment is the disposable runner's lifetime.
- The publisher's own outcome is `pass` with `autoAdmit: false` and `eligible: false`: an `observe` entry never auto-admits, so the admission is this reviewed change, not the harness.

## Scope

This covers the app-server handshake on macOS arm64 for one exact version. It is not account, model, launch or reviewer evidence. The `codex-review` entry is unchanged (see the [reviewer isolation receipt](2026-12-06-codex-0174-reviewer-isolation.md)), and no version range is added.
