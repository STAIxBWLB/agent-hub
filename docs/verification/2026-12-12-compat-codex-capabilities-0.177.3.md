# Compatibility receipt for Codex capability listing 0.177.3

Refs #888. Recorded 2026-12-12. The isolated schema read and live, account-free `skills/list` check both passed. Admit 0.177.3 for `codex-capabilities` as an exact version.

## Offline schema check

The installed `codex-cli 0.177.3` generated the app-server schema with `app-server generate-json-schema --out <scratch>`. The command ran in a scratch working directory with separate HOME, CODEX_HOME and TMPDIR and network denied by macOS Seatbelt. The surface matches the [0.174.0 receipt](2026-12-06-compat-codex-capabilities-0.174.0.md).

| Definition | 0.177.3 result |
| --- | --- |
| SkillsListParams | Optional `cwds` and `forceReload` |
| SkillsListResponse | Required `data` array |
| SkillsListEntry | Required `cwd`, `errors`, and `skills` |
| SkillMetadata | Required `name`, `description`, `path`, `scope`, and `enabled`. Optional `dependencies`, `interface`, `pluginId`, and `shortDescription` |
| SkillScope | `user`, `repo`, `system`, and `admin` |

The parser still reads enabled skills from `data[].skills`. Its contract and implementation are unchanged.

## Live listing check

- [Hosted compatibility job](https://github.com/STAIxBWLB/agent-hub/actions/runs/48962421872/job/150594514283) on a disposable macOS arm64 runner, dispatched as a dry run and executed on 2026-12-12 UTC from `ff53024a088b88341e37c872ff46848784f397e5`.
- Exact `@openai/codex@0.177.3` npm artifact integrity `sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==` matched the registry. The `compat-receipt-codex-capabilities-0.177.3` artifact records the required `skills-list-shape` leg as passed.
- The producer checked the same-process network denial and then sent `initialize`, `initialized` and `skills/list` only. It observed the requested working directory and the fixture user skill at its expected path. Owned stop was confirmed. Lifetime cleanup remained unproven, with containment bounded by the disposable runner.

This receipt covers capability listing on macOS arm64. Versions between 0.174.0 and 0.177.3 are not admitted. It establishes neither launch or reviewer compatibility nor skill execution, which needs a model turn. It adds no version range.
