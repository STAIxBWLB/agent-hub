# Kimi ACP handshake stability

Between 2026-12-27 and 2027-01-02, the Kimi ACP handshake passed on five consecutive successful installations across two releases. This meets [the publisher threshold for #2473](https://github.com/STAIxBWLB/agent-hub/issues/2473) for `kimi-acp`. A later candidate still needs a passing receipt and a reviewed PR to enter the verified list. The gate stays `observe`.

## Scheduled evidence

These are all seven scheduled `agent-compat.yml` runs on `main` in that interval. Each head contains [the comparison control change](https://github.com/STAIxBWLB/agent-hub/commit/596cc2af8c0751a6b2d8fecba3c7cda719f57625). The earlier December 26 run predates it. Counts use each job's receipt summary, because a successful workflow can also report a failed or unrun proof.

| UTC date | Published version | Kimi ACP job |
| --- | --- | --- |
| [Dec 27](https://github.com/STAIxBWLB/agent-hub/actions/runs/52094248753) | 2.11.1 | [Passed](https://github.com/STAIxBWLB/agent-hub/actions/runs/52094248753/job/161080081013) |
| [Dec 28](https://github.com/STAIxBWLB/agent-hub/actions/runs/52286968184) | 2.11.1 | [Passed](https://github.com/STAIxBWLB/agent-hub/actions/runs/52286968184/job/161700965636) |
| [Dec 29](https://github.com/STAIxBWLB/agent-hub/actions/runs/52507105445) | 2.11.1 | [Install rate limited, excluded](https://github.com/STAIxBWLB/agent-hub/actions/runs/52507105445/job/162443593868) |
| [Dec 30](https://github.com/STAIxBWLB/agent-hub/actions/runs/52734251022) | 2.11.1 | [Passed](https://github.com/STAIxBWLB/agent-hub/actions/runs/52734251022/job/163211451838) |
| [Dec 31](https://github.com/STAIxBWLB/agent-hub/actions/runs/52952806238) | 2.12.0 | [Install rate limited, excluded](https://github.com/STAIxBWLB/agent-hub/actions/runs/52952806238/job/163946534987) |
| [Jan 1](https://github.com/STAIxBWLB/agent-hub/actions/runs/53130160882) | 2.12.0 | [Passed](https://github.com/STAIxBWLB/agent-hub/actions/runs/53130160882/job/164524746593) |
| [Jan 2](https://github.com/STAIxBWLB/agent-hub/actions/runs/53284643942) | 2.12.0 | [Passed](https://github.com/STAIxBWLB/agent-hub/actions/runs/53284643942/job/165015182332) |

The two rate limits occurred during installation, before the candidate ran. They neither count nor reset the sequence. The harness runs a comparison control only after a failed proof group. No counted handshake required one.

The macOS arm64 jobs installed exact release assets. The SHA-256 value was stable for each version across the counted jobs.

| Version | Receipt SHA-256 for the CLI asset |
| --- | --- |
| 2.11.1 | `fa6097e741d0d59f1de2dfa85a1930eaf9a82b68d47d123cd97afdfda2c0ce19` |
| 2.12.0 | `288f01ae766414e2053838733d3968310f328fc62c1d0bb6e7b5647abc5f90da` |

## What a pass means

The [producer](../../scripts/compat-receipts/proofs/capabilities.ts) and [driver](../../scripts/compat-receipts/proofs/capabilities-acp.py) ran the real CLI with a fixture model. They required the exact agent name and version, `loadSession` support, a session ID, a preload marker, no recorded network attempts, no prompt and a stopped process group. The receipts confirmed the owned stop. They marked lifetime cleanup unproven because a detached helper could outlive the group. The disposable runner provided the containment boundary.

This check does not establish listing compatibility, reviewer permission handling, account access or live inference. A shared Kimi draft still waits for the required source review.

## Other candidates

Over the same seven runs, `codex-capabilities` and `codex-appserver` each passed seven times on 0.180.0, and `claude-channel` passed seven times on 2.1.358. Each still needs another published version. The three most recent `kimi-capabilities` jobs failed the listing proof on 2.12.0, leaving zero consecutive passes. All four remain ineligible.
