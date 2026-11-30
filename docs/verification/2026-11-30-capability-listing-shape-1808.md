# #1808 T2: do the capability listing shapes hold from their C0 pin to the installed version?

Date: 2026-11-30. Refs #1808 (T2, first step). Model-free, offline schema read only. This receipt decides whether a `line` may be added to the three capability entries. It does not: see the verdict.

## What was checked

The C0 receipt ([2026-10-30-445-capability-probes.md](2026-10-30-445-capability-probes.md)) probed three listings on exactly one version each: Kimi 2.3.2 and Qwen 0.26.1 (`available_commands_update` over ACP) and Codex 0.166.0 (`skills/list` over the app-server). The same workstation now runs Kimi 2.8.1, Qwen 0.27.1 and Codex 0.172.0. The question is whether each listing shape held across the versions between its pin and the installed one.

## Isolation

Two things happened outside that wrapper, and both are recorded as they were. First, `kimi --version`, `qwen --version` and `codex --version` were each run once with the person's real homes (no isolation), only to read the installed versions; nothing else was run that way. Second, the one isolated command below was run once, before the instruction not to run any probe. The wrapper: `env -i` with `PATH`, `HOME`, `CODEX_HOME`, `TMPDIR`, `LANG` and `TERM`, every home a fresh scratch directory, cwd a scratch directory, never the repository. The command was `codex --version` and `codex app-server generate-json-schema --out <scratch>`. No app-server was started, no session or thread was opened, no account, model or network leg was used, and the person's real homes were not read.

## Codex: schema comparison 0.166.0 against 0.172.0

| Definition | C0 (0.166.0) | Read at 0.172.0 |
| --- | --- | --- |
| `SkillsListParams` | `cwds?`, `forceReload?` | same two properties, none required |
| `SkillsListResponse` | `data` | `data`, required |
| `SkillsListEntry` | `cwd`, `errors[]`, `skills[]` | same three, all required |
| `SkillMetadata` | `name`, `description`, `path`, `scope`, `enabled`, optional `pluginId`, `interface`, `shortDescription`, `dependencies` | the same nine properties; required: `name`, `description`, `path`, `scope`, `enabled` |
| `SkillScope` | `user`, `repo`, `system`, `admin` | same four values |

Result: the schema of the `skills/list` request and answer at 0.172.0 matches the C0 description of 0.166.0.

## What this does not show

- Only the two end versions were compared. Codex 0.167.0 to 0.171.0 were not read, so the shape is not shown to hold across the line between them.
- A schema is not an answer: a live `skills/list` against 0.172.0 (no thread, no account) was not run here, and the `enabled` flag meaning was not re-observed.
- Kimi 2.8.1 and Qwen 0.27.1 were not probed. Their listing is an ACP update that needs a fixture-model session, and the versions between the pins and the installed ones were not read.

## Verdict

No `line` is added to `kimi-capabilities`, `qwen-capabilities` or `codex-capabilities`. Each stays on its one C0 version, so another version lists nothing unless the person trusts that exact version with `ahub agents trust` (owner choice, #1808; its note says what trust covers). A kind gets a `line` or another exact version only with a receipt that repeats the C0 leg against it (the manifest legs added with these entries describe that replay).

## The manifest legs

The `listing-shape` legs of `kimi-capabilities` and `qwen-capabilities` have a producer (`scripts/compat-receipts/proofs/capabilities.ts` with the driver `capabilities-acp.py`). It starts the exact installed candidate as an ACP agent with a fixture model on an unreachable loopback address, opens one session, sends no prompt, and compares the `available_commands_update` of that session with the shape the C0 receipt recorded. A pass needs the exact agent name and candidate version, no entry or field the record does not know, the recorded builtins first and in order (Kimi), exactly one fixture skill, a network log that is absent or a zero-byte regular file (a link, another file type, an oversized or an unreadable log never passes), a preload marker written from inside the candidate process (without it the leg is not-run, never a pass), and no surviving process. The driver signals the candidate's group only while its leader is unreaped and still leads it (SIGTERM, up to 3 s, then SIGKILL, up to 3 s) and sends only signal 0 probes afterwards, so a helper that outlives its leader is reported as a cleanup failure and never signalled by the driver. A PermissionError from a probe counts as not shown gone yet and probing goes on to the 3 s bound. If the driver itself is stopped mid-cleanup, the runner records what it started and stops it when the process table can be read; otherwise the disposable runner is the boundary. It was tested only with fake executables: no real candidate has been measured. It cannot prove that a skill runs, that an entry has the class its name suggests, or anything about a version it was not given. Its pass leaves `autoAdmit` false, so a pass adds a drift row and never a PR, a verified version or a `line`; a person reviews before `verified` changes. The Codex leg (`codex-capabilities` `skills-list-shape`) has a producer (`scripts/compat-receipts/proofs/codex-capabilities.ts` with `codex-listing.py` and `codex-sandbox-launcher.py`, macOS only). It starts `codex app-server` over stdio under the seatbelt profile of `src/local/sandbox.ts` with network false and `(deny network*)`, `CODEX_HOME`, `HOME` and `TMPDIR` in a private folder, and a launcher in the same process that becomes the candidate tries a loopback connection first. A pass needs the same listener to accept a connection from outside the sandbox, the launcher's attempt to fail with EPERM (a refusal, a timeout or another error proves nothing and the leg is not-run, and so is any error before that control is proved or an exit before the candidate's first answer; an exit after a valid answer is a failure), nothing to reach the listener from the launcher, the exact version, the recorded `skills/list` fields, the entry's `cwd` equal to the requested one and the one fixture user skill at its exact file (`skills/probe-fixture/SKILL.md` under the private `CODEX_HOME`, compared by real path) (both the exact file name and the exact `cwd` are inferred from how the C0 run was set up, not recorded in its answer) and a clean stop; only `initialize`, `initialized` and `skills/list` are sent. It was tested only with fake executables: no real Codex was measured, a real Codex may not start under this profile, and the sandbox does not log blocked network attempts. It cannot prove that a skill runs, that nothing else leaves the machine on a path the profile does not cover, or anything on another OS. `autoAdmit` stays false. The shape comparison in this record is a schema read of Codex 0.172.0 against 0.166.0 and nothing else; the producers above compare against the C0 receipt text, not against this record.

## One CLI release, several entries

One published CLI feeds several `COMPAT` ids: `@moonshot-ai/kimi-code` feeds `kimi-review`, `kimi-tui` and `kimi-capabilities`, `@qwen-code/qwen-code` feeds `qwen`, `qwen-dual` and `qwen-capabilities`, and `@openai/codex` feeds `codex-review` and `codex-capabilities`. A new release makes the watch list each id as a candidate and run one matrix job per id. It opens a pull request only for an id whose manifest entry has `autoAdmit` true, whose required legs all pass, and which is not `codex-review` or `agy`. The three listing ids, `kimi-tui`, `qwen-dual` and `codex-review` never open one: each gets a drift row. The eleven watched ids fit under the limit of sixteen.
