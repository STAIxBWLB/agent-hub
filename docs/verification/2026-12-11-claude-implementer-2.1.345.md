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
| write | `c6214d4d6bef29ba742fb4d92c16f5daf21cdcec1fe28cbe6f300ef04c990a1b` | `29d056f1a6d14bbbd9c3d073e9a669b3eb3030268ca945ea49f879e83ffc7cf3` |
| bash | `e95b647c42aa71674d59b598aba3f676f6280e751fff5b7e027883189948544a` | `a357834c15991868201ff12237e00bcf06a4934f2aa3600ef1872d50d8867987` |
| rewrite | `f16bd450fe1ddc4dfbe77ea2592694e9d06abed535748af229defb9bfddbfc2a` | `47ac73985143a3201d9eccd73f6cf1864dc89070d9052a25a3440b4c4eaa4112` |
| wrapper | `9448f6527f444430f72d74e615b3a19b932afcf55aaa05ff0584f0fa3f56a8db` | `9f761350e5e1ca5b15144da08abbc059ffa73d6a4a3f3695eb9421809d9c1f9e` |

## Evidence boundaries

The receipt covers native permission transport and the host-wrapper contract on macOS arm64. Account authentication, live provider inference, person approval interaction, session resume, production-daemon task binding and native sandbox confinement remain unverified. The existing launch-time binary fence still applies.
