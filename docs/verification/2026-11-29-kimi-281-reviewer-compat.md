# Kimi Code 2.8.1 fresh-reviewer compatibility receipt

Date 2026-11-29. Refs #888, hub task 1200. The [2.7.2 reviewer procedure](2026-11-25-kimi-272-reviewer-compat.md) passed all nine model-free markers on macOS arm64 with Bun 1.4.4, first with isolated fixture trust and again with the proposed exact pin and no trust file.

## Artifact and isolation

| Artifact | Binding |
| --- | --- |
| Installed executable | `~/.kimi-code/bin/kimi`, macOS arm64, 191,589,952 bytes |
| Official macOS arm64 archive | `kimi-code-darwin-arm64.tar.gz`, 61,367,668 bytes |
| Archive SHA-256 | `39582deb22cb9c5a2127b3cfea28816b0f928b3b8e5506cc3c7db8bbcebfae63` |
| Isolated version probe | `2.8.1` |
| Executable SHA-256, before and after | `3615f959e5fa46df1a46cedbe2be8628809a2977ca2c5ce1c0115fe40585e768` |
| Upstream tag object | `5eb17ca75b4698b8ee41871262d34481b6db6fdb` |
| Upstream source commit | `62402f173c5a838a1c1f8fa263b637a22486fa39` |
| Hub source base | `0afe9759b676e5eb9edbed72dc48695a9e71d4a1`, agent-mem 0.43.0 from frozen install |

Each isolated run copied the executable byte for byte into a fresh private prefix under the OS temporary directory. Every native invocation used scratch HOME, AGENTHUB_HOME, KIMI_CODE_HOME, AMEM_HOME, XDG roots and TMPDIR, a fixed PATH, synthetic credentials and fixed loopback responses. The installed binary was only read for copying and hashing. The archive SHA-256 matched the GitHub asset digest and the sibling `.sha256` file. The repository extractor unpacked it into a private directory with a 64-entry and 250,000,000-byte expanded limit, rejecting unsafe archive paths and nonregular entries. The extracted executable matched the SHA-256 of the executable used in both proof runs. [Official 2.8.1 release](https://github.com/MoonshotAI/kimi-code/releases/tag/%40moonshot-ai/kimi-code%402.8.1)

## Production and native results

| Leg | Scratch trust | Exact pin without trust |
| --- | --- | --- |
| Production preparation and fresh environment | Pass | Pass |
| Two-tool inventory, private files, empty skills and subagents | Pass | Pass |
| Task-bound broker refusals | Pass | Pass |
| Native two-tool loop | Pass | Pass |
| Write absent from the restricted loop | Pass | Pass |
| Write positive control | Pass | Pass |
| Loopback guard positive control | Pass | Pass |
| Workspace trust environment decoy removed | Pass | Pass |
| Fixture bytes, owned process and temporary cleanup | Pass | Pass |

The second pass changed only the proof's scratch trust callback to assert exact verification with an empty trust list and an absent trust file. The committed proof producer was restored afterward. Both result JSON files match, with SHA-256 `ad678b120e27c41c3d7ed8b32a8d4c483c2d3ce313760d975e2b691f705baf70`. The restricted loop advertised only `hub_review` and `hub_task_show`. The Write positive control used disposable fixture data. Real account readiness, OAuth refresh, kernel network isolation and interactive behavior were outside this run.

## Scoped upstream review

The inspected workspace trust files, core tool registry and OAuth manager have unchanged Git blob IDs from 2.7.2 to 2.8.1. Workspace MCP configuration changed disposal to remove its OAuth configuration source and skip work once disposed. The CLI changelog adds bounded startup MCP discovery in 2.8.0 and fixes stale tool dispatch after tool changes or session resume in 2.8.1. The native proof covers the reviewer tool inventory and restricted calls in a fresh session. It does not exercise resumed sessions, other CLI roles or real provider cancellation. [Upstream comparison](https://github.com/MoonshotAI/kimi-code/compare/%40moonshot-ai/kimi-code%402.7.2...%40moonshot-ai/kimi-code%402.8.1) · [CLI changelog at 2.8.1](https://github.com/MoonshotAI/kimi-code/blob/62402f173c5a838a1c1f8fa263b637a22486fa39/apps/kimi-code/CHANGELOG.md)
