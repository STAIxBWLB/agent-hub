# Codex 0.177.3 fresh-reviewer isolation receipt

Date: 2026-12-12. Refs #888. Scope: the model-free, tag and source legs of the `codex-review` entry for 0.177.3. The one model-backed review is a separate [tool-call receipt](2026-12-12-codex-0177-reviewer-tool-call.md).

Result: every machine leg passed on a disposable hosted runner, the tag is bound, and the source review found no change that weakens what the hub's isolation relies on.

## Hosted model-free legs

Dispatched (dry) `agent-compat` run [48962421872](https://github.com/STAIxBWLB/agent-hub/actions/runs/48962421872), a disposable GitHub-hosted macOS arm64 runner, exact `@openai/codex@0.177.3`, integrity `sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==`.

Passed (17): `version-negative`, `empty-home-prepare`, `ambient-prepare`, `model-free-mcp-inventory-disabled-ambient`, `hub-tools-exact-allowlist`, `plugins-and-hooks-disabled`, `legacy-notify-disabled`, `apps-disabled-effective-feature-readback`, `web-search-disabled`, `project-untrusted`, `native-public-read-private-deny-write-deny`, `native-glob-and-symlink-private-deny`, `portable-core-name-and-state-deny`, `standard-host-credential-roots-denied`, `binary-config-stable`, `binary-hash-once-metadata-fence`, `session-ephemeral`.

Not run by the harness: `source-impact` and `tag-binding` (done below), `control` (see below), `model-backed-hub-call` (the tool-call receipt). The harness outcome is therefore `not-run`, never an automatic admission. Lifetime process cleanup is unproven; containment is the runner's lifetime.

That run predates the launch change of #2146, which adds `-c approval_policy="never"`. The launch with that argument was checked separately, see below.

**No paired control run.** The earlier receipts also ran a verified version through the same harness. This one did not: the hosted workflow selects only versions ahead of the verified set, and a local run would need the harness's disposable-runner gate bypassed. The latest control is 0.169.0 in the [0.174.0 receipt](2026-12-06-codex-0174-reviewer-isolation.md), with 16 applicable legs passed; that run bypassed the gate. The one before it is 0.169.0 in the [0.173.0 receipt](2026-12-03-codex-0173-reviewer-isolation.md), with the same 16. So a harness fault that passes every version would not show up here.

## Artifact and tag binding

| Item | Value |
| --- | --- |
| `@openai/codex@0.177.3-darwin-arm64` integrity (registry value equals the downloaded tarball) | `sha512-/4rFPacshtHKmpRinmg62hWbwsz0B6Wyg9obRGdqMxrRzMMIGIgaqudqZ7mJQY2GbOa7dG251WDX8Lwq1zGEow==` |
| Native binary SHA-256 (registry package equals the installed binary of the live review) | `cc8389183181e651fcab5c92413918be51dfaf8fda5b03fb610dd52546fff377` |
| Production binary identity | `sha256:83d6f3fe596a1c44f4263745eb5c36c4e75ccf54d75fb37577dfeb8a6acfaca3` |
| `rust-v0.177.3` annotated tag object | `2fa942ab837a7506bdaba759072956717f496a9d` |
| Peeled commit | `58a34cdec07973026e933ce8ee6d436df11d22b9` |
| Control `rust-v0.169.0` tag object, peeled commit | `a41fe5b443652cbdbee57717fbb9fd78d8d8b32a`, `d32063f96c2dff1dc96af839b3952abb6acfeda4` (equal to its receipt) |

The tag binds the source to a release name. It does not prove that the npm binary was built from that commit.

## Source impact, 0.169.0 to 0.177.3

SHA-256 of the seven tracked files at the peeled 0.177.3 commit:

| File under `codex-rs/` | 0.177.3 SHA-256 | Changed lines versus 0.169.0 |
| --- | --- | --- |
| `hooks/src/registry.rs` | `605e8a2b0320f5f3c0680c7369ddd7448a5d1803b245194678daa80a656ab7fc` | 31 |
| `exec/src/cli.rs` | `1e961cca9351851b0fa70b7b3294fdc9fe4d5cfc2d09ac2472bb2ab641dddb67` | 27 |
| `config/src/mcp_types.rs` | `6042df3fb88f729fedab9c4cb56ef8b01b4953eae21636526b3473bc0f0844d5` | 40 |
| `core/src/mcp.rs` | `2dc7f9980ef91d0d0c4e65821214df39b2bd331d28f2f833d5ed251f754434f1` | 197 |
| `sandboxing/src/seatbelt.rs` | `660bf65cc8a08a19318b7ff3ea16066ffe9327c5cc1e565ab23e9fc7de41e799` | 225 |
| `core/src/session/mod.rs` | `f30870e6e9783c42b06362165dd08979ee4c30b773e5e1843dd2a258cc125ba0` | 2349 |
| `core-plugins/src/manager.rs` | `552a825ac9f3412ff48fe7b0247dc79fb45087a8e43a751d362a46b6a889e5ca` | 912 |

| What the hub relies on | Finding |
| --- | --- |
| Legacy notify needs an explicit `notify=[]` | `legacy_notify_argv: config.notify.clone()` is unchanged (line 6756). The registry diff adds two matcher queries and a model-request callback and does not touch legacy notify. The hub still passes `notify=[]`. |
| Exec switches | The diff adds `--cloud`, `--remote` and `--remote-auth-token-env`, which the hub never passes. `--ephemeral`, `--ignore-user-config` and `--ignore-rules` are not in it. |
| Plugins off | All sixteen `plugins_enabled` checks in `manager.rs` sit in the same functions and return the same defaults as in 0.169.0. `mcp.rs` still requires `Feature::Plugins` before it selects a plugin. |
| Apps off | The implicit Apps server is still registered only under `apps_enabled` and never for an isolated session. The session no longer adds the Apps server as a required server for web search; search through MCP is now chosen by a `use_search_mcp` override, which `codex exec` always passes as `None`. |
| MCP inventory strict | The MCP type diff adds an environment grant for the optional HTTP header helper, which the hub's stdio server does not use. |
| Seatbelt | Proxy ports now come only from the prepared managed-network context instead of the environment. Two later fail-closed returns were removed; the branch above them already returns for both of their conditions, so they were unreachable. New rules deny unlinking protected entries. A disabled network still yields no network rule. |
| Approvals | With no policy set, an untrusted project gets `UnlessTrusted`, and headless `codex exec` rejects every command that asks. This is why shell reads failed in the 0.174.0 turn. #2146 sets `never`, under which a command runs in the sandbox and an escalation is rejected. |

Review depth: the diffs of `registry.rs`, `cli.rs`, `mcp_types.rs`, `mcp.rs` and `seatbelt.rs` were read in full. `manager.rs` was compared at its `plugins_enabled` checks, and `session/mod.rs` at its notify, Apps, search, approval and ephemeral sites, not line by line. Files outside the seven were not reviewed, apart from the `codex exec` overrides and the approval default. The runtime legs carry the weight for the sandbox, MCP, plugins, hooks, notify, Apps and ephemeral claims.

## The launch with `approval_policy="never"`

Checked on macOS arm64 at `494525f9a2b903981fd7eef50b525d3b5ba40d56`, with the production launch, the native 0.177.3 binary and a scripted loopback provider, so without an account or a model:

- A shell read of a checkout file succeeded.
- A read of a `.env` file and a write into the checkout were denied by the sandbox, and a loopback `curl` failed.
- A command that asked for escalation was rejected with the reason that the approval policy is `Never`.
- `hub_task_show` and `hub_review` both completed.

## Boundaries

macOS arm64 and one exact version. No native Linux claim. The effective network and web-search mode inside a model turn were not separately measured.
