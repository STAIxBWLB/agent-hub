# Compatibility receipt for Codex capability listing 0.174.0

Refs #888. Recorded 2026-12-06. The isolated schema read and live, account-free `skills/list` check both passed. Admit 0.174.0 for `codex-capabilities` as an exact version.

## Offline schema check

The installed `codex-cli 0.174.0` generated the app-server schema with `app-server generate-json-schema --out <scratch>`. The command ran in a scratch working directory with separate HOME, CODEX_HOME and TMPDIR and network denied by macOS Seatbelt. The surface matches the [0.166.0 baseline and 0.172.0 comparison](2026-11-30-capability-listing-shape-1808.md).

| Definition | 0.174.0 result |
| --- | --- |
| SkillsListParams | Optional `cwds` and `forceReload` |
| SkillsListResponse | Required `data` array |
| SkillsListEntry | Required `cwd`, `errors`, and `skills` |
| SkillMetadata | Required `name`, `description`, `path`, `scope`, and `enabled`. Optional `dependencies`, `interface`, `pluginId`, and `shortDescription` |
| SkillScope | `user`, `repo`, `system`, and `admin` |

The parser still reads enabled skills from `data[].skills`. Its contract and implementation are unchanged.

## Live listing check

- [Hosted compatibility job](https://github.com/STAIxBWLB/agent-hub/actions/runs/47517462302/job/145666140633) on a disposable macOS arm64 runner, executed on 2026-12-05 UTC from `dd3371d28c848b2b713bc5fa1ebbb60ef827f89a`.
- Exact `@openai/codex@0.174.0` npm artifact integrity `sha512-lPOTUPn9688OtXstkfYbllzTrvOjdQQO5n6Z9k6+H6R4G8Yn6ZIJULBlDoDCEmZkQkRhJB0eohT2i7PjjYjxTQ==` matched the registry. The `compat-receipt-codex-capabilities-0.174.0` artifact records the required `skills-list-shape` leg as passed.
- The producer checked the same-process network denial and then sent `initialize`, `initialized` and `skills/list` only. It observed the requested working directory and the fixture user skill at its expected path. Owned stop was confirmed. Lifetime cleanup remained unproven, with containment bounded by the disposable runner.

This receipt covers capability listing on macOS arm64. It establishes neither launch or reviewer compatibility nor skill execution, which needs a model turn. It adds no version range.
