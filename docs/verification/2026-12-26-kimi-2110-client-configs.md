# Kimi Code 2.11.0 reviewer and organization instructions

Refs #2569. Hub task 1810. Measured on macOS arm64 with Bun 1.5.0 at hub base `4c1ecd722b0abd6e41ce7d23105e4cea096e952d`.

| Contract | 2.11.0 decision | Evidence |
| --- | --- | --- |
| `kimi-review` | Keep refused | An organization's instructions reach every reviewer model request. No Kimi setting tested or found in the source stops them. |

This receipt adds no version to the verified list and changes no machine trust.

## Artifact and scope

The [official release](https://github.com/MoonshotAI/kimi-code/releases/tag/@moonshot-ai/kimi-code@2.11.0) points to source commit `5ee2c92e37516b7cb4dbc3315d1e6de9959caee2`. The harness's checksum installer fetched each release asset into a disposable root outside any project and home.

| Version | `kimi-code-darwin-arm64.tar.gz` SHA-256 |
| --- | --- |
| 2.11.0 | `bd326c8ebbb84f699dc33fd53878495e37c1a266970f4680c41c9cff9c32e25b` |
| 2.8.1 | `39582deb22cb9c5a2127b3cfea28816b0f928b3b8e5506cc3c7db8bbcebfae63` |
| 2.7.2 | `46cb6bf4afe3a6d7931e0a47418035fde53a43b286329c8dabb5f71bfc9e71b4` |
| 2.5.1 | `fb0dc25033f2545c5cf820d01898fdc6e2a13a5d83529091fedee1dfef078632` |
| 2.4.1 | `17f848e7b9b159aed9b2ad0df917c4be3c484393d924a6540171ede7b87cc66d` |
| 2.3.2 | `cbbf09cf2581a7dda6fb3b1fd20c55081865781e451becb95420fbd676cee1c2` |
| 2.3.1 | `ab2c3cd38b6a100ab66107e0255ebdf68d1fec1efd193afee9d077fb9255bb93` |
| 2.3.0 | `0c9e161a95a6377fc75dbe1d0a2c685d97a262b8163899b7f3d65831e9130311` |
| 2.2.0 | `034b37fee68e242b8d1800470c502d5870602fb54e1597d99d20d9e9f3fa8f59` |

Every run used a cleared environment, a fixture credential, the repository's loopback guard and a synthetic model on loopback. No real account, organization policy, model service or person home was used.

## What the client asks for

At session start 2.11.0 sends `POST /v1/client_configs` with the body `{"name": ...}` for two names, `business_system_prompt` and `model_system_prompt`. The earlier fixture refused both as unexpected requests, so the three native checks reported `proof-failed` for a reason that had nothing to do with the tool boundary.

The fixture now answers those two names and counts them apart from model messages. The answer for `business_system_prompt` is a random marker made for that run. Any other name, path, method or body shape still fails the proof.

One proof run launches the CLI twice: the two-tool case (4 model requests) and the write positive control (2 model requests).

| 2.11.0 configuration | Client configuration requests, in each launch | Marker in `/v1/messages`, over both launches |
| --- | --- | --- |
| Without `cloud_instructions` | 4 (both names, twice each) | 6 of 6 requests |
| With `cloud_instructions = false` | 2 (`business_system_prompt` only) | 6 of 6 requests |

The marker arrives in the first `system` block, under a heading that tells the model the organization's instructions are critical. The setting stops `model_system_prompt` and nothing else. In the source, `sessionLifecycleService.ts` captures the organization's instructions for each new session and `renderAgentProfilePrompt` puts them before any agent profile, including the hub's two-tool profile.

## Result of the revised proof

| Check | 2.8.1 | 2.11.0 |
| --- | --- | --- |
| `prepare`, `inventory`, `broker-refusals`, `environment-decoy` | pass | pass |
| `native-tool-loop` | pass | fail, `organization-prompt` |
| `write-absent` | pass | pass |
| `write-positive-control` | pass | pass |
| `network-guard-control`, `cleanup` | pass | pass |
| `source-review` | not run, person step | not run, person step |

On 2.11.0 the tool boundary itself held: the candidate saw exactly two tools, Write was absent and the marker file did not change. The required `native-tool-loop` check carries the new cause so that this version cannot be admitted on such a receipt. The cause is reported even when another check fails in the same run: the other failure then stays on `write-absent`, `write-positive-control` or `cleanup`.

The harness writes the marker to none of its own output: not the receipt, not the summary, not its logs. Kimi 2.11.0 itself keeps the rendered system prompt in its session journal under the disposable root. The harness deletes that root at the end, but a killed worker can leave it behind. The marker is a random value with no organization content.

The cause also survives a worker that reports it and then does not end cleanly: a timeout, a nonzero exit, a failed cleanup or an unconfirmed stop. In that case only failures are kept from the report. Every check it called passed is refused with the reason the worker ended, and the version is not admitted.

A request over the output limit is read up to the limit, searched for the marker and refused, so a client that ignores the refusal still fails the proof. Two cases end without the cause, and both leave the version refused: a marker that comes only after the limit in an oversized model request, and a worker that is stopped before it reports.

The write positive control now runs even when the two-tool case fails. It is skipped only when a candidate may still be alive or the run was cancelled.

## `cloud_instructions` on admitted versions

The generated reviewer configuration sets `cloud_instructions = false` for every version. With the line present, 2.2.0, 2.3.0, 2.3.1, 2.3.2, 2.4.1, 2.5.1, 2.7.2 and 2.8.1 passed every runnable check, printed nothing to stderr, sent no client configuration request and showed the marker in no model request.

## What remains unproven

- 2.9.x and 2.10.x were not run here. 2.11.0 is the first version measured to be affected, not proven to be the first affected release. The [2.10.0 receipt](2026-12-14-kimi-2100-compat.md) already found organization instructions in that version's source.
- Managed policy that Kimi reads from a fixed operating system directory. The hub does not bind it and no policy was installed for this check.
- What an organization can actually put into these instructions, or whether a real account receives any. The marker shows only that the path exists.
- Other platforms. These runs covered macOS arm64 only.

Trusting 2.11.0 for `kimi-review` therefore means accepting that an organization administrator can add text to the reviewer's system prompt. That decision belongs to the person.
