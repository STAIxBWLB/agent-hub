# Claude Code 2.1.334 headless implementer receipt

Date 2026-12-02 UTC. Refs #888, hub task 1266. This repeats the [2.1.332 procedure](2026-11-25-claude-implementer-2.1.332.md) on macOS arm64 with Bun 1.4.4. Source base `3d2b0f1b7c55a7a39b3f1b90b276d3a2a5de2bd4`.

Both binaries passed all 44 cases, 22 per binary. The case results were identical after excluding the version, binary hash, paths and elapsed time. This qualifies exact `2.1.334` for `claude-implementer`.

## Binary and producer identity

The 2.1.332 control came from the npm `@anthropic-ai/claude-code-darwin-arm64` package. Its package SHA-512 matched the npm integrity value, and its binary SHA-256 matched the previous receipt. The 2.1.334 candidate was a scratch copy of the installed binary, checked by exact version. The real installed `claude` was never run. Both binaries kept their SHA-256 across the runs.

| File | SHA-256 |
| --- | --- |
| `Claude Code 2.1.332 control` | `5b8214f8f082f3187420b27b4063b9b4f4d9412cd66ea436d6d1966ad582700f` |
| `Claude Code 2.1.334 candidate` | `99400f510692e6ff7ce1a5b816c2e88ad5ac8f67e4aac6dfca57d3ac6f6a127d` |
| `claude-permission-transport-native.py` | `c8e82c66a8cf2faf4f4930da21ca81e36166381fd932219cb60e3cec541af10b` |
| `claude-shell-wrapper-native.py` | `ad891f5b9663e14e3f44febd787500a8ced815125c489adadddcdeb279f64826` |
| `claude-shell-wrapper-host.ts` | `616e6711e392f0eee7e3fa1c7bdc47a537dfa86bcc8ffb30e549ca94e5a71cef` |

## Model-free runs

Resource admission allowed one native job at a time. The producer ran with an empty inherited environment, scratch `HOME`, `AGENTHUB_HOME` and Claude config, and a fixed PATH. The native children had fresh fixture homes and configs, strict MCP settings, and a deterministic loopback provider with a synthetic API key. The scratch hub home stayed empty. The wrapper producer fences one exact version per run, so it ran once per binary with `--expected-version`.

| Leg | 2.1.332 | 2.1.334 |
| --- | --- | --- |
| Write permission transport | 9/9 | 9/9 |
| Bash transport with `mcp__agent-hub__hub_permission_request` and required tool-use ID | 9/9 | 9/9 |
| Bash transport with `--rewrite-bash` | 2/2 | 2/2 |
| Host shell wrapper | 2/2 | 2/2 |

The wrapper context case and the normalized case matched across both binaries. Every leg reported `certified: true` with no account and no inference.

## Receipt artifact hashes

| Local JSON receipt | SHA-256 |
| --- | --- |
| write (both binaries) | `81c7e51dbacfac4db8c258bbe7fe25b1436ab1dc9d459b022c764f5d1fa97364` |
| bash (both binaries) | `4b6c6827132348757543b23ff10d09a0ae67a919ed7862bb604e13e244693acc` |
| rewrite (both binaries) | `0d2079dceecc9327d8e6c9267036e72d8bb963d78c7c822ed33e82961a66b974` |
| wrapper, 2.1.332 | `a562d1e52159f6171d1a60bb0fec99670d506df0db1c9d4005ee23e25957be64` |
| wrapper, 2.1.334 | `912890c14492da32c390dbf83837efbbaea124596769303baa1e6f39e7a4b058` |

## Evidence boundaries

The run covers the native transport and host-wrapper contract on macOS arm64. Account authentication, real provider inference, person approval interaction, session resume, production-daemon task binding and native sandbox confinement remain unverified. Monitor, mod-initiated calls and opt-in Code Mode were outside the fixture scope. The existing launch-time binary fence still applies.
