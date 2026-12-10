# Claude Code 2.1.341 headless implementer receipt

Date 2026-12-10 UTC. Refs #888, hub task 1509. This repeats the [2.1.337 procedure](2026-12-05-claude-implementer-2.1.337.md) on macOS arm64 with Bun 1.4.4, with 2.1.337 as the control and 2.1.341 as the candidate. Source base `7ce5faf84c21d96920208378cdd30dde7d5b3e96`.

Both binaries passed all 26 cases, 13 per binary. The case results were identical after excluding the version, binary hash, paths and elapsed time. This qualifies exact `2.1.341` for `claude-implementer`.

## Binary and producer identity

Both binaries were scratch copies (`cp -p`) of the installed Claude Code versions, checked by exact version. The 2.1.337 control matched the SHA-256 recorded in the 2.1.337 receipt. The real installed `claude` was never run or overwritten. Both binaries kept their SHA-256 across the runs (each case reported `binaryUnchanged`). The three producers kept the SHA-256 recorded in the 2.1.337 receipt.

| File | SHA-256 |
| --- | --- |
| `Claude Code 2.1.337 control` | `75b51a9f6ec341865954479a8ea2096e4831222816712b51bb32ace1ee45657f` |
| `Claude Code 2.1.341 candidate` | `d8764aa714ef64a5b11dfc56015586a1c93f9d013444c721a86d9bc8b1fbebcd` |
| `claude-permission-transport-native.py` | `c8e82c66a8cf2faf4f4930da21ca81e36166381fd932219cb60e3cec541af10b` |
| `claude-shell-wrapper-native.py` | `ad891f5b9663e14e3f44febd787500a8ced815125c489adadddcdeb279f64826` |
| `claude-shell-wrapper-host.ts` | `616e6711e392f0eee7e3fa1c7bdc47a537dfa86bcc8ffb30e549ca94e5a71cef` |

## Model-free runs

Each leg ran serially through `dot admit`, one native job at a time, with no admission deferral. The producer ran with an empty inherited environment, scratch `HOME`, `AGENTHUB_HOME` and Claude config, and a fixed PATH. The native children had fresh fixture homes and configs, strict MCP settings, and a deterministic loopback provider with a synthetic API key. Each scratch hub home stayed empty, and the person's `~/.agenthub/agent-compat.json` kept its SHA-256 across the runs. Each leg ran once per binary with `--claude` and `--expected-version`. The Bash legs used `--tool Bash --server-name agent-hub --permission-tool hub_permission_request --require-tool-use-id`, and the wrapper leg used `--bun` with the resolved Bun 1.4.4.

| Leg | 2.1.337 | 2.1.341 |
| --- | --- | --- |
| Write permission transport | 9/9 | 9/9 |
| Bash transport with `mcp__agent-hub__hub_permission_request` and required tool-use ID | 9/9 | 9/9 |
| Bash transport with `--rewrite-bash` | 2/2 | 2/2 |
| Host shell wrapper | 2/2 | 2/2 |

The wrapper context case and the normalized case matched across both binaries. Every leg reported `certified: true` with no account and no inference.

## Receipt artifact hashes

| Local JSON receipt | 2.1.337 | 2.1.341 |
| --- | --- | --- |
| write | `a074b473e503b5207e5912c9c803fad96cc16df7d18be9039c603494519b8ace` | `acd0c57446d79c9f931a6ccdc5315cc04b793b46394afe03362571e075857a24` |
| bash | `1e3df2febfd8265a541e42338b3f2e813ac91c1c9856bc37c30ff9b83eb883fe` | `21e2976266cb9845d955766f38f9730accde39d69a00a63853a3c073a5f6587f` |
| rewrite | `79181f75836b79076679d7c61c74704368646f319fb78ac9741aad42192b9def` | `483853633cd7d51b94fd88963e23e02e0615ee010af724507e4ddb482f121f8b` |
| wrapper | `16f06d09c61f598c0bd51597b8ef2003247f9df9b77a725137b1c13a6445ee4e` | `9448f6527f444430f72d74e615b3a19b932afcf55aaa05ff0584f0fa3f56a8db` |

The 2.1.337 wrapper receipt hash equals the one recorded in the 2.1.337 receipt, so the control reproduced. The other control hashes differ because the receipts embed fixture paths.

## Evidence boundaries

The run covers the native transport and host-wrapper contract on macOS arm64. Account authentication, real provider inference, person approval interaction, session resume, production-daemon task binding and native sandbox confinement remain unverified. Monitor, mod-initiated calls and opt-in Code Mode were outside the fixture scope. The existing launch-time binary fence still applies.
