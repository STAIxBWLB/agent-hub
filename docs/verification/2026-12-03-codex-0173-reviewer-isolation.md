# Codex 0.173.0 fresh-reviewer model-free receipt

Date 2026-12-03 KST. Refs #888, hub task 1294. The [0.172.0 preparation procedure](2026-11-25-codex-0172-reviewer-isolation.md) ran on macOS arm64 with Bun 1.4.4 at hub commit `79ed41ee54ec983f4991c0f4e51505907160ae70`.

The 0.173.0 candidate passed all 17 runnable preparation legs. The verified 0.169.0 control passed all 16 applicable legs. **0.173.0 remains unverified for `codex-review` pending a separately person-authorized model-backed hub tool-call receipt.** This run leaves both failures from the [0.172.0 model-backed receipt](2026-11-26-codex-0172-reviewer-tool-call.md) open. Persisting the synthetic marker in the verdict and observing the served model ID both require model-turn evidence.

## Artifact and preparation

The exact macOS arm64 platform packages were installed serially with `npm install --prefix` into separate private prefixes. For each package, the registry's `dist.integrity`, npm's installed lock record and the downloaded archive's computed SHA-512 matched. The installed native executable matched the archive member, reported the exact version and retained its hash through preparation and schema generation. The control hash matches the earlier receipt.

| Version | Platform archive SHA-512 | Native binary SHA-256 |
| --- | --- | --- |
| 0.169.0 control | `sha512-5WsWFBbVP78D+6FvNo1MMVxLPZdmcoQlqVJFrF4qx/TmvneLnMQKtLyXkUo54XOTDfoYKpNouTJ/F7gTVA8FnQ==` | `739cda86e15d30a6e2b40cf8dcbbfb988aaf48b305b27065573bb8e9fd41d002` |
| 0.173.0 candidate | `sha512-9Xiqrm1bVDOBQUfJudKTVQZDVZeCtiDUuShI0donyHGffi6aGMZZsf/FnSkvLyg6sL5SoVCBXpQ4dKremESHPw==` | `c1b28ffe0db1902e6b4e0c8c7df8c028cd0f4509e248ed13e0008bd3923df6f2` |

The committed proof worker called `runReviewerProofs` and the production `codexReviewerBackend.prepare` in empty inherited environments with separate `HOME`, `AGENTHUB_HOME`, `CODEX_HOME`, `AMEM_HOME`, XDG directories and `TMPDIR`. The unmodified version gate refused the candidate before the worker created temporary exact-version trust in its scratch hub home. Both trust files were absent after cleanup.

Both binaries passed empty-home and ambient preparation and all 14 attestation markers, covering effective MCP inventory, disabled Apps, plugins, hooks, legacy notify and web search, ephemeral and untrusted project settings, and native read/write canaries. The model-backed leg was recorded as `not-run` with cause `model-required`. App-server attachment and verdict delivery remain outside this evidence.

## Upstream source comparison

| Tag | Annotated tag object | Peeled commit |
| --- | --- | --- |
| `rust-v0.169.0` | `a41fe5b443652cbdbee57717fbb9fd78d8d8b32a` | `d32063f96c2dff1dc96af839b3952abb6acfeda4` |
| `rust-v0.172.0` | `fc3036dba44468096953f0e832f3fecd3adc0228` | `3d86e43b075adeba2193ec5c22ac92f55afd82e6` |
| [`rust-v0.173.0`](https://github.com/openai/codex/releases/tag/rust-v0.173.0) | `1920a2494b8717bb64337a9b49a3fac4af586109` | `fcff6f6317b59220fa4a928b10c8f75cc706960d` |

SHA-256 comparison of the seven tracked files at the peeled commits found all seven changed since 0.169.0 and three changed since 0.172.0.

| File under `codex-rs/` | 0.173.0 SHA-256 | Versus 0.172.0 |
| --- | --- | --- |
| `hooks/src/registry.rs` | `1875149dc3fbe79ecf667009f3fcde7b655961b0451840aec85dcb7879e58a8e` | Same |
| `exec/src/cli.rs` | `dc36955d295470e542e9677dddf8b757f8d3bbcd6530a601dbb908aeec2d1668` | Same |
| `config/src/mcp_types.rs` | `f9f4c78f71356114ff8286a88404d6426d0ba9ae5c71785da9d66437870839b6` | Same |
| `core/src/mcp.rs` | `08773c9073529e24b069acf0a9fac6593e473ea9036345855dfef2bafa2d3795` | Changed |
| `sandboxing/src/seatbelt.rs` | `f9f3ea86088ff3787ad7fdd5a746e79243851fb17fd38ef386388e849d171625` | Same |
| `core/src/session/mod.rs` | `20bec4bb1d6573d49e75c511d0a18de726a7d9562f106431ad9cc6dd8f67b422` | Changed |
| `core-plugins/src/manager.rs` | `449dcb1a5237e5b5769c0f4486ce063eb9785455d93493b254bfbbd0b75197f7` | Changed |

The source review covered the hook, CLI and MCP diffs and the reviewer-relevant regions of Seatbelt, session and plugin changes. The MCP runtime projection adds executor discovery results while still passing the disabled plugin IDs into runtime configuration. The session removes cumulative MCP attribution checkpoints and derives plugin configuration from the projected MCP config. Legacy notify still comes from `config.notify`, and the plugin manager retains its disable guards while changing recommendation caching. The prior Seatbelt and exec CLI changes are byte-identical to 0.172.0.

The additional comparison covered `features/src/lib.rs`, `exec/src/lib.rs` and `cli/src/mcp_cmd.rs` against both baselines. Since 0.172.0, MCP connection sharing became stable and enabled by default, hosted search policy was removed, and daemon updates gained a requirements-level gate. Exec now ignores cloud inventory change stream events. The MCP management CLI source is byte-identical to 0.172.0. The native inventory checks exercised preparation with these defaults. Connection sharing and attribution changes during model turns remain unmeasured.

## App-server schemas

Both binaries generated stable and experimental JSON schemas in their isolated homes. The comparison covers JSON files and top-level v2 definitions with direct properties, required fields and enums.

| View | Files | Shared files changed | v2 definitions |
| --- | --- | --- | --- |
| Stable | 329 to 332 | 40 | 700 to 718 |
| Experimental | 479 to 484 | 60 | 864 to 887 |

The stable set removed zero files. The experimental set removed `CurrentTimeReadParams.json` and `CurrentTimeReadResponse.json`. Both v2 bundles removed `WebSearchProvider` and the direct properties `AgentMessageDisplay.action`, `blockType`, `checkTrustedContacts`, `cyberTrustedAccess`, `Config.client_search_provider` and `Project.position`. The experimental `ThreadGuardianReviewResponse` newly requires `assessment`. The shared top-level definitions lost zero direct enum values.
