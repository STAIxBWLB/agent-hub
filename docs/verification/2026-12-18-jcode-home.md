# Jcode authentication for a second home

Issue #2293, T1. The 2026-12-20 decision keeps `JCODE_HOME='<hub home>' jcode login` as a person step. The hub can automate the switch after the new home has its own login.

The source inventory used [Jcode v1.11.6](https://github.com/1jehuang/jcode/tree/v1.11.6) at `023ecd0b853761ce606ce38c367c77847599a969`. The CLI inventory used installed Jcode v1.11.7 (`632b29e76`), with fresh scratch `HOME` and `JCODE_HOME`, a minimal environment and closed stdin.

| Candidate | Evidence | Result |
| --- | --- | --- |
| Jcode export and `jcode auth import --provider <provider> --stdin --json` | The [v1.11.6 auth CLI](https://github.com/1jehuang/jcode/blob/v1.11.6/src/cli/args_management.rs) exposes import, status and doctor. It exposes no local export there. The [import implementation](https://github.com/1jehuang/jcode/blob/v1.11.6/src/cli/auth_import.rs) describes a one-time copy. The [transfer contract](https://github.com/1jehuang/jcode/blob/v1.11.6/crates/jcode-base/src/auth/transfer.rs) warns that two refreshers can invalidate each other's credentials. | Import did not establish independent refresh. |
| Trusted external credentials, including `trusted_external_source_paths` | The [external auth source implementation](https://github.com/1jehuang/jcode/blob/v1.11.6/crates/jcode-base/src/external_auth.rs) controls which external client stores Jcode can consult. Sharing access to a source supplies no second independently issued login. | No independent refresh established. |
| Another documented interface | `jcode auth status` reports configured providers, and `jcode auth doctor` diagnoses them. Neither provisions a second login. A separate interactive login obtains credentials directly in the new home, as in the [previous separate-home probe](2026-11-22-jcode-separate-home.md). | The separate login remains the supported person step. |

Under the scratch environment, `jcode --version`, `jcode auth --help` and `jcode auth status --help` exited 0. `jcode auth status --json` also exited 0 against the empty scratch home, so an exit code alone does not establish login readiness.

No live import, transfer or refresh was attempted. The Jcode peer was busy when checked for the follow-up. The person's home was neither opened nor written by this inventory, and no byte comparison or live two-home refresh is claimed.

## Provider selection and status

The [provider preference tests](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-base/src/config_tests/default_provider.rs) use `[provider].default_provider` and `[provider].default_model`. Only these selection strings enter a new config. A profile, hook, provider table, key or account pool is outside this allowlist.

The [status formatter](https://github.com/1jehuang/jcode/blob/632b29e76/src/cli/commands/report_info.rs) maps an available provider to `available` and calls the [source label formatter](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-auth-types/src/lib.rs). OAuth stores report `jcode-managed file`. The upstream API key login test in the same status formatter reports `app config file`. With `JCODE_HOME` set, [app_config_dir](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-storage/src/lib.rs) places that configuration under `JCODE_HOME/config/jcode`. The hub accepts both labels only for an available provider in the isolated probe. A scratch Jcode 1.11.7 check returned a provider array with `not_configured` and `none` for unconfigured providers. No provider details were retained. This checks local readiness only. The normal launch still verifies the executable version and native identity.

## Launch provider resolution

T5 used [Jcode 1.11.7 at 632b29e76cfe615b0e34253b025a10447ad241c3](https://github.com/1jehuang/jcode/tree/632b29e76cfe615b0e34253b025a10447ad241c3). The check used source and fake CLI responses only. It made no live sign-in, credential read or process switch.

Each row of `loginNames` starts with the status id. The remaining names are alternative spellings for that id. The following sources cover the table.

| Entries | Source and comparison |
| --- | --- |
| All 55 status ids and login aliases | The [catalog](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-metadata/src/catalog.rs#L556) and [Muse descriptors](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-metadata/src/muse.rs#L44) give the ids and aliases. The [status surface](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-metadata/src/lib.rs#L73-L104) requires an auth status order. Google and auto-import have none. The [formatter](https://github.com/1jehuang/jcode/blob/632b29e76/src/cli/commands/report_info.rs#L180-L196) emits the descriptor id. |
| CLI choices, including `ai302`, `hugging-face`, `moonshot-ai`, `together-ai` | [ProviderChoice, as_arg_value and the login descriptor mapping](https://github.com/1jehuang/jcode/blob/632b29e76/src/cli/provider_init.rs#L22-L446) bind these to `302ai`, `huggingface`, `moonshotai`, `togetherai`. |
| Saved OAuth and API routes | [AuthRoute](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-core/src/auth_mode.rs#L142-L162) and its [login names](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-core/src/auth_mode.rs#L204-L250) distinguish `claude-oauth` and `anthropic` (claude), `claude-api` (anthropic-api), `openai-oauth` (openai) and `openai-api-key` (openai-api). The [model picker](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-tui/src/tui/app/inline_interactive_tests.rs#L457-L476) distinguishes the Claude routes. |

For `-p claude`, [provider initialization](https://github.com/1jehuang/jcode/blob/632b29e76/src/cli/provider_init.rs#L1469-L1482) and [activation](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-base/src/provider/activation.rs#L228-L232) set `JCODE_RUNTIME_PROVIDER` to `claude`. That [pins OAuth](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-core/src/auth_mode.rs#L255-L279). The [Anthropic transport](https://github.com/1jehuang/jcode/blob/632b29e76/crates/jcode-provider-anthropic-runtime/src/lib.rs#L998-L1015) permits API fallback only in automatic credential mode. An API-only status therefore leaves this launch waiting for Claude login.
