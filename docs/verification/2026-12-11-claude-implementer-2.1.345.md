# Claude Code 2.1.345 headless implementer receipt

Date 2026-12-11 KST. Refs #888, hub task 1521. This repeats the [2.1.341 procedure](2026-12-10-claude-implementer-2.1.341.md) on macOS arm64 with Bun 1.4.4. Source base `63c64694b06fa104ecae64e2fc6511a5c3dba1ba`.

Claude Code 2.1.345 and the 2.1.341 control each passed all 22 cases. The results matched after excluding the version, binary hash and elapsed time. This qualifies exact `2.1.345` for `claude-implementer`.

## Binary and producer identity

The run used scratch copies of the installed binaries. The 2.1.341 control hash matched its prior receipt. The installed binaries, Claude config and credentials, and hub compatibility trust file had identical fingerprints before and after the run. The scratch hub home stayed empty.

| File | SHA-256 |
| --- | --- |
| Claude Code 2.1.341 | `d8764aa714ef64a5b11dfc56015586a1c93f9d013444c721a86d9bc8b1fbebcd` |
| Claude Code 2.1.345 | `5aa4a299fe6fc9d03003c1e98684b2f27ccb9ebf0f29fd0467e98eacd5ab737c` |
| `claude-permission-transport-native.py` | `c8e82c66a8cf2faf4f4930da21ca81e36166381fd932219cb60e3cec541af10b` |
| `claude-shell-wrapper-native.py` | `ad891f5b9663e14e3f44febd787500a8ced815125c489adadddcdeb279f64826` |
| `claude-shell-wrapper-host.ts` | `616e6711e392f0eee7e3fa1c7bdc47a537dfa86bcc8ffb30e549ca94e5a71cef` |

## Account-free runs

The four legs ran serially under `dot admit`, with a clean inherited environment, scratch homes and config, strict MCP settings and a deterministic loopback provider with a synthetic API key. The Bash transport legs used `--tool Bash --server-name agent-hub --permission-tool hub_permission_request --require-tool-use-id`. The rewrite leg also used `--rewrite-bash`. The host-wrapper leg used the pinned Bun through `--bun`. All eight reports returned `certified: true`, `account: false` and `inference: false`.

| Leg | 2.1.341 | 2.1.345 |
| --- | --- | --- |
| Write permission transport | 9/9 | 9/9 |
| Bash permission transport with tool-use ID | 9/9 | 9/9 |
| Bash transport with rewrite | 2/2 | 2/2 |
| Host shell wrapper | 2/2 | 2/2 |

## Receipt artifact hashes

| Local JSON receipt | 2.1.341 | 2.1.345 |
| --- | --- | --- |
| write | `4065f1883a7676013b51ab3ae2ece5c6ff2e1d53da3314c4b87b4fbb0fd3bec1` | `94374b959d61f7289319b607ff498a2f9ee8328520cdb688e44f597b8051655c` |
| bash | `b347257ac1b1917873e880629476216bcb8f8bba097e8dae283b00cc24581868` | `159d978d9a33f348b784add4883344c7bc4a5f6f66912183dbc217a1ecd99c01` |
| rewrite | `6d5a435e7bb43b85f88cd6f6a11dbcd7c1e627e84b28f04966e71bd4b119a85a` | `b6f685f04277b178fe639a0ab68f87b49f71206ed3b5cf085b61aef928a06a36` |
| wrapper | `9448f6527f444430f72d74e615b3a19b932afcf55aaa05ff0584f0fa3f56a8db` | `9f761350e5e1ca5b15144da08abbc059ffa73d6a4a3f3695eb9421809d9c1f9e` |

## Evidence boundaries

The receipt covers native permission transport and the host-wrapper contract on macOS arm64. Account authentication, live provider inference, person approval interaction, session resume, production-daemon task binding and native sandbox confinement remain unverified. The existing launch-time binary fence still applies.
