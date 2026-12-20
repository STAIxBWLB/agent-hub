# Jcode authentication for a second home

Issue #2293, T1. The 2026-12-20 decision keeps `JCODE_HOME='<hub home>' jcode login` as a person step. The hub can automate the switch after the new home has its own login.

The source inventory used [Jcode v1.11.6](https://github.com/1jehuang/jcode/tree/v1.11.6) at `023ecd0b853761ce606ce38c367c77847599a969`. The CLI inventory used installed Jcode v1.11.7 (`632b29e76)), with fresh scratch `HOME` and `JCODE_HOME`, a minimal environment and closed stdin.

| Candidate | Evidence | Result |
| --- | --- | --- |
| Jcode export and `jcode auth import --provider <provider> --stdin --json` | The [v1.11.6 auth CLI](https://github.com/1jehuang/jcode/blob/v1.11.6/src/cli/args_management.rs) exposes import, status and doctor. It exposes no local export there. The [import implementation](https://github.com/1jehuang/jcode/blob/v1.11.6/src/cli/auth_import.rs) describes a one-time copy. The [transfer contract](https://github.com/1jehuang/jcode/blob/v1.11.6/crates/jcode-base/src/auth/transfer.rs) warns that two refreshers can invalidate each other's credentials. | Import did not establish independent refresh. |
| Trusted external credentials, including `trusted_external_source_paths` | The [external auth source implementation](https://github.com/1jehuang/jcode/blob/v1.11.6/crates/jcode-base/src/external_auth.rs) controls which external client stores Jcode can consult. Sharing access to a source supplies no second independently issued login. | No independent refresh established. |
| Another documented interface | `jcode auth status` reports configured providers, and `jcode auth doctor` diagnoses them. Neither provisions a second login. A separate interactive login obtains credentials directly in the new home, as in the [previous separate-home probe](2026-11-22-jcode-separate-home.md). | The separate login remains the supported person step. |

Under the scratch environment, `jcode --version`, `jcode auth --help` and `jcode auth status --help` exited 0. `jcode auth status --json` also exited 0 against the empty scratch home, so an exit code alone does not establish login readiness.

No live import, transfer or refresh was attempted. The Jcode peer was busy when checked for the follow-up. The person's home was neither opened nor written by this inventory, and no byte comparison or live two-home refresh is claimed.
