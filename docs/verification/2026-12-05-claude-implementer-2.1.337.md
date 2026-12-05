# Claude Code 2.1.337 headless implementer receipt

Date 2026-12-05 UTC. Refs #888, hub task 1339. This repeats the [2.1.334 procedure](2026-12-02-claude-implementer-2.1.334.md) on macOS arm64 with Bun 1.4.4, with 2.1.334 as the control and 2.1.337 as the candidate. Source base `11ffbced9aa0e9af5c5c49d0bec097457a4a67e4`.

Both binaries passed all 44 cases, 22 per binary. The case results were identical after excluding the version, binary hash, paths and elapsed time. This qualifies exact `2.1.337` for `claude-implementer`.

## Binary and producer identity

The 2.1.334 control came from the npm `@anthropic-ai/claude-code-darwin-arm64` package. Its package SHA-512 matched the npm integrity value, and its binary SHA-256 matched the 2.1.334 receipt. The 2.1.337 candidate was a scratch copy (`cp -p`) of the installed binary, checked by exact version. The real installed `claude` was never run or overwritten. Both binaries kept their SHA-256 across the runs. The three producers kept the SHA-256 recorded in the 2.1.334 receipt.

| File | SHA-256 |
| --- | --- |
| `Claude Code 2.1.334 control` | `99400f510692e6ff7ce1a5b816c2e88ad5ac8f67e4aac6dfca57d3ac6f6a127d` |
| `Claude Code 2.1.337 candidate` | `75b51a9f6ec341865954479a8ea2096e4831222816712b51bb32ace1ee45657f` |
| `claude-permission-transport-native.py` | `c8e82c66a8cf2faf4f4930da21ca81e36166381fd932219cb60e3cec541af10b` |
| `claude-shell-wrapper-native.py` | `ad891f5b9663e14e3f44febd787500a8ced815125c489adadddcdeb279f64826` |
| `claude-shell-wrapper-host.ts` | `616e6711e392f0eee7e3fa1c7bdc47a537dfa86bcc8ffb30e549ca94e5a71cef` |

## Model-free runs

Each leg ran serially through resource admission, one native job at a time. The producer ran with an empty inherited environment, scratch `HOME`, `AGENTHUB_HOME` and Claude config, and a fixed PATH. The native children had fresh fixture homes and configs, strict MCP settings, and a deterministic loopback provider with a synthetic API key. The scratch hub home stayed empty. Each leg ran per binary with `--claude` and `--expected-version`. The Bash legs used `--tool Bash --server-name agent-hub --permission-tool hub_permission_request --require-tool-use-id`, and the wrapper leg used `--bun` with the resolved Bun 1.4.4. One admission deferral (exit 75) hit the 2.1.337 rewrite leg before it started. That leg was rerun unchanged and passed.

| Leg | 2.1.334 | 2.1.337 |
| --- | --- | --- |
| Write permission transport | 9/9 | 9/9 |
| Bash transport with `mcp__agent-hub__hub_permission_request` and required tool-use ID | 9/9 | 9/9 |
| Bash transport with `--rewrite-bash` | 2/2 | 2/2 |
| Host shell wrapper | 2/2 | 2/2 |

The wrapper context case and the normalized case matched across both binaries. Every leg reported `certified: true` with no account and no inference.

## Receipt artifact hashes

| Local JSON receipt | 2.1.334 | 2.1.337 |
| --- | --- | --- |
| write | `526e721dda7d7bbaff640d976a2a84b6ed5a0963c44481ae621a1c409fd67070` | `4e8ae345fde782f7e31a894e402d6f78545da781d3f58d70e7df37edcd32b106` |
| bash | `a6554252f731247770b213d85743f5af10af3540e3fbe97a6f64ca7b931a8298` | `08bc1d960e6db4efb9030edaeab530cf4268ec1a520bc0934c081e40c081ee7a` |
| rewrite | `677a63b0c7bed10bf076afd91a8a4e748554882001a15b1ac8028d8380778bdb` | `b6f76a1e3077ef4b23aa43d792c1e893b0d15eaf9753101bd7948062adbf1eda` |
| wrapper | `912890c14492da32c390dbf83837efbbaea124596769303baa1e6f39e7a4b058` | `16f06d09c61f598c0bd51597b8ef2003247f9df9b77a725137b1c13a6445ee4e` |

## Evidence boundaries

The run covers the native transport and host-wrapper contract on macOS arm64. Account authentication, real provider inference, person approval interaction, session resume, production-daemon task binding and native sandbox confinement remain unverified. Monitor, mod-initiated calls and opt-in Code Mode were outside the fixture scope. The existing launch-time binary fence still applies.
