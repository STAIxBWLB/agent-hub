# Quickstart

agent-hub lets the coding agents on one machine work as peers in one project directory: Claude Code, Codex, Kimi Code, and `local`, a worker the hub runs itself on a model you host. You talk to all of them from the hub console.

## Install

Needs [Bun](https://bun.sh) <!-- facts:bun-floor -->1.5.0<!-- /facts:bun-floor --> or newer and macOS (Linux works without the `local` worker's `bash` and `git` tools, which need the macOS sandbox).

### Install with asuite

With [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) on macOS or Linux, preview the selection, then install and check which executable your shell finds.

```sh
export PATH="$HOME/.local/bin:$PATH"
asuite install ahub --dry-run
asuite install ahub
command -v ahub
ahub version
```

Keep `$HOME/.local/bin` first on `PATH` in new shells. If you have a standalone Bun copy, [switch to the managed launcher](#switch-from-a-standalone-bun-install) before running `ahub setup`. Use `asuite update ahub` for the Suite-managed copy. Run `ahub setup` in your terminal after installation, then continue with project initialization. If Suite installed the standalone executable, `ahub setup` runs through the matching npm package in the same Suite installation and needs Bun on PATH. If either is missing, or the executable was downloaded on its own, setup prints the versioned npm command to run instead. This applies to every `ahub setup` step below. Skip the standalone commands below.

### Standalone install

Keep the directory printed by `bun pm bin -g` on `PATH` in new shells.

Node alone is not supported. Keep `bun` on PATH even if you install with npm.
The registry package uses the `staix` organization scope. Install from npm:

```bash
bun add -g @staix/agent-hub                 # installs `ahub` (also as `agent-hub`)
command -v ahub
ahub version
```

Alternatively, use the matching GitHub release. Run the first line alone, then check `command -v ahub` and `ahub version` before running the setup line.

<!-- facts:install-tag -->
```bash
bun add -g github:STAIxBWLB/agent-hub#v0.76.0
ahub setup
```
<!-- /facts:install-tag -->

From a clone instead, use `git clone`, `bun install` and `bun link`, then check `command -v ahub` and `ahub version`.

After verifying your chosen install, run `ahub setup` once in your terminal. It installs the channel plugin, a project-neutral hook and the instruction hooks in each Claude home in use, installs the hub skills on other agent hosts, then runs doctor.

### Installed with dotfiles

Current `dot ai family` commands delegate to `asuite`. Install the manager once with `dot ai suite install`. Keep `$HOME/.local/bin` first on `PATH` in new shells. Choose one path before running `ahub setup`.

- For an older dotfiles store, preview the migration with `asuite adopt`. Check `ls -l "$HOME/.local/bin/ahub"` and review any conflicts. Only if the link points to the old dotfiles store and you intend to replace it, run `dot ai family install ahub --adopt` to switch just this launcher. Stop if ownership is unclear. A plain install can leave the old link in place.
- For a new installation, run `dot ai family install ahub`. If you previously installed with Bun, [switch launchers](#switch-from-a-standalone-bun-install) after the managed install and before setup.

Check `command -v ahub` and the launcher target with `ls -l "$HOME/.local/bin/ahub"`. Compare `ahub version` with the active version in `asuite list`. Once the managed launcher is selected, run `ahub setup` in your terminal.

- To update the managed CLI, run `dot ai family update ahub`, then `ahub setup` and restart affected Claude sessions. To restore the previous managed version, use `dot ai family rollback ahub`.

### Switch from a standalone Bun install

Before running `ahub setup` with Suite or dotfiles, confirm that `asuite list` shows an active `ahub`. Check `command -v ahub` and `bun pm bin -g`. If you previously installed the package globally with Bun, remove that copy with `bun remove -g @staix/agent-hub` before setup. Keep the Bun runtime installed.

Open a fresh shell with `$HOME/.local/bin` first on `PATH`. If the installer preserved the old executable, rerun `asuite install ahub` or `dot ai family install ahub` after removing the Bun copy. Verify the managed launcher with `command -v ahub` and compare `ahub version` with `asuite list`. Run `ahub setup` only after these checks pass, then restart affected Claude sessions.

- Moving from a bun install to dotfiles, `ahub setup` can refuse with `refused marketplace removal ... non-user plugin rows were preserved`. Claude still lists an older project- or local-scope agent-hub row (`claude plugin list --json`; after 0.33.0 the refusal names each row). Hub-launched sessions do not load it.
  - Remove it with `claude plugin uninstall agent-hub@agent-hub --scope project`, run from that row's project directory.
  - If the row's project path is your home directory, do not: there the project settings file is `~/.claude/settings.json`. Instead back up `<claude home>/plugins/installed_plugins.json` and delete only that row from it.
  - Then run `ahub setup` again (#1245).
- If Claude then reports `PreToolUse ... hook error ... Module not found ... claude-profile-hook.ts`, a hook from the removed copy is left behind.
  - After 0.33.0, `ahub setup` replaces it and `ahub doctor` names the home that needs it.
  - With 0.33.0 or earlier, delete that one entry from `hooks.PreToolUse` in that home's `settings.json`; `ahub setup` has already installed the current one (#1245).

On macOS and Linux, `ahub setup` installs a shell guard for the Claude profile
`PreToolUse` hook. It starts Bun only when both hub state and peer markers are
present and the launch marker is unset. Run `ahub setup` in the intended Claude
home to refresh a legacy hook that doctor reports as outdated.

`ahub doctor` tells you what is installed, running and configured. Rows you do not need can stay red: the hub works with any subset of the peers.

Choose who conducts and plans. The reviewer role is audit-only. AREV reviews submitted task heads. A configured conductor can assign a task reviewer with `hub_task_assign` (`role: reviewer`). If the review is assigned to you, see [how to record a verdict](#a-new-project-with-sdlc-advise-or-enforce). See also [choosing who conducts, plans and reviews](roles.md#choosing-who-conducts-plans-and-reviews).

For managed launchers, two-agent task/review work, approvals, graceful shutdown,
and upgrade or crash recovery, see the [operations guide](operations.md). To
move a running project to a newer release later, run `ahub upgrade` in a
terminal in that project: it reviews the plan with you, applies it and follows
it. From 0.71.0, Suite's compiled CLI uses Bun
and its matching npm package for project upgrades. `asuite update ahub`
updates the CLI separately. Other projects keep their version. If your CLI or plugin is older than
the daemon, follow the [installer-specific steps](#choose-the-matching-upgrade-command).
A project whose hub is stopped is upgraded without starting it: `ahub upgrade
--to <version>` in it only retargets its runtime selection, and `ahub upgrade
--all-stopped --to <version>` does that for every stopped project at once
(`--dry-run` lists each one first).

### Choose the matching upgrade command

The `bun add -g` commands in the version notes below apply only to standalone Bun installs. For Suite or dotfiles, substitute the matching command whenever a note, `ahub upgrade` or `ahub doctor` suggests a global Bun install or asks you to update the CLI "the way it was installed". Do not add a second copy with Bun.

| Installer | Current release | Exact release example |
|---|---|---|
| Agent Suite | `asuite update ahub` | `asuite install ahub --version 0.64.0` |
| dotfiles | `dot ai family update ahub` | `dot ai family install ahub --version 0.64.0` |

Replace `0.64.0` with the requested version. Check `ahub version` and run `ahub setup` in your terminal after either update.

### Refresh project instructions

New projects get the current Hub and design-spec blocks from `ahub init`. An upgrade alone leaves existing files untouched. In the project root, save your edits and run `ahub init --dry-run` to see which files would change. Check the whole plan, since init can refresh configuration and other files too. Run `ahub init --yes` to apply the plan. Use `git status --short` and `git diff -- AGENTS.md` to review the result, or compare with your saved copy outside Git.

Check that only the intended managed ranges changed. Text you keep inside the markers can be overwritten. Keep project instructions outside them. A shipped profile appends its guidance, while a local `profile_overrides.agents` replaces the Hub body. Refresh respects the existing role-tracking choice, specs opt-out and release guard. Run the preview again to check for further changes.

For code lookup or review guidance in `AGENTS.md`, select alean or arev when
initializing a new project. Both default to off. To add both later, preview
with `ahub init --alean --arev --dry-run` and apply with
`ahub init --alean --arev --yes`. Use `--no-alean` or `--no-arev` to remove
one guide. These settings leave tool installation to each developer.
If a guide flag conflicts with the corresponding `tools.alean.enabled` or
`tools.arev.enabled` in `.agenthub/config.local.json`, even the preview stops.
Change or remove that local key before retrying.

## Upgrading to 0.76.0

Run `ahub upgrade --to 0.76.0` in the project. After the next start, verify the running version with `ahub status --json`. On a Suite installation, run `asuite update ahub` first. The agent-mem and agent-review requirements are the same as for 0.75.0. No configuration change is needed. The [changelog](../CHANGELOG.md#0760) lists every change.

**If you push events to an agent-server, update it first.** The server and the `asrv` CLI on every machine that pushes must be 0.7.8 or later: older ones refuse rows with the new optional `specsFreshness` field ([read-only event export](events.md#read-only-event-export), #2674).

`ahub upgrade` does not update the global CLI or the shared Claude plugin. Without a Suite installation, run `bun add -g @staix/agent-hub@0.76.0`. Then run `ahub setup` yourself in both cases. `ahub doctor` warns while either is older than a running daemon.

The hub block in `AGENTS.md` has new wording. After `ahub version` prints 0.76.0, run `ahub init` once per project to refresh it, and commit the change through that project's own review (#2702, #2703). An older CLI writes its own older block.

Three changes apply on upgrade without new use:

- AREV reviews a PR head for the peer that filed it as the change (#2693). Name the full 40-character commit in every `hub_task_done`. A PR that was in review before the upgrade is held, and one notice names the task to file. File the same head again if the card does not already hold its full commit, otherwise push a new commit.
- A task handed off from another project waits for the configured conductor before the hub offers it to anyone (#2498). Without a conductor nothing changes, and tasks already on the board are not held. Reminders for a waiting task need `task_sweep.enabled`, which is off by default.
- The configured conductor can run an SDLC step or a handoff you instruct from a standby session or a session opened in another project. The hub that runs the step checks its own conductor role, and a message from a peer or the hub never counts as your instruction (#2702).

Three features need a step from you:

- To resolve a conflict on a managed task branch, the owner or conductor calls `hub_task_merge`. Restart agent sessions so they load the new tool ([start a project](operations.md#start-a-project), #2698).
- To keep spent Pi continuation slots across restarts, set `pi.continuation_recovery` to `true` and restart the hub ([Pi](operations.md#pi-with-dgx-and-mlx), #2507). It is off by default.
- To see a task's execution lineage or the criteria that still lack an execution pass, use **Read lineage** or **Read evidence** in the Guidance panel ([execution lineage](operations.md#execution-lineage-1220-t2), #1632, #2509). Both need a console that supports these reads, such as agent-console 0.4.4.

Rolling back to 0.75.0 keeps the board readable: no table and no protocol change. Before rolling back, make these checks with the 0.76.0 CLI, because the 0.75.0 text output shows neither the Pi holds nor the tasks that wait for the conductor:

- Remove `pi.continuation_recovery` from `.agenthub/config.json` and `.agenthub/config.local.json`. 0.75.0 starts with the key but refuses configuration reloads and settings writes that validate those files.
- Inspect the Pi holds that `ahub status` lists. 0.75.0 does not read them.
- Finish or undo every merge prepared with `hub_task_merge`. 0.75.0 does not have the tool and would commit the prepared files with one parent, without the merge.
- Decide every handed-off task that waits for the conductor. 0.75.0 offers it like any other proposal.

After a rollback, run `ahub init` with the 0.75.0 CLI. Its block asks you to instruct SDLC steps in the project's own conductor session, a rule the daemon cannot check. Its CLI handoff needs an instruction you type in the conductor's managed session. It also takes the owner of the task that starts an AREV review as the implementer and keeps no record of who filed which head, so a head filed while it runs must be filed again after the next upgrade.

## Upgrading to 0.75.0

Run `ahub upgrade --to 0.75.0` in the project and verify the running version with `ahub status --json`. On a Suite installation, run `asuite update ahub` first. The agent-mem and agent-review requirements are the same as for 0.74.0. No configuration change is needed. The [changelog](../CHANGELOG.md#0750) lists every change.

`ahub upgrade` does not update the global CLI or the shared Claude plugin, and the new commands and flags below need the 0.75.0 CLI. Without a Suite installation, run `bun add -g @staix/agent-hub@0.75.0`. Then run `ahub setup` yourself in both cases. `ahub doctor` warns while either is older than a running daemon.

One change applies on upgrade without new use. Agent CLI drift cards now belong only to the agent-hub source project (#2633). In any other project the hub files none and withdraws the ones nobody has touched before its first version check, without announcing them to planners (#2646). A card that someone started or edited stays open for you to finish or cancel.

Five features need a step from you:

- To add code lookup or review guidance to `AGENTS.md`, run `ahub init --alean --arev --dry-run`, check the plan and apply it with `--yes` ([project instructions](#refresh-project-instructions), #2540). If teammates share the tracked `config.json`, have them all upgrade first.
- To follow a task's review from one place, use `ahub arev <id> show` and the related commands ([a task and its AREV review](operations.md#a-task-and-its-arev-review), #2255).
- To have the configured conductor record your review of another peer's task, set `instructed.mode` to `intent`, be the task's assigned reviewer, and give the task, one literal verdict (`approved` or `changes_requested`) and the full commit in the conductor's own managed Claude session. When the review brief requires path coverage, the verdict is refused and the reply gives you the terminal command ([worked instruction](operations.md#claude-plugin-skills), #2252).
- To get a private receipt when you create a task, add the owner-only `receipt-scope.key` ([private creation receipts](operations.md#private-creation-receipts-2597-1824)). It stays off without that file.
- To see how each worker would start next, run `ahub roles` (#2589).

Rolling back to 0.74.0 keeps the board readable: this release adds one table, `receipt_rows`, which 0.74.0 does not read, and does not change the hub protocol. First remove the whole `tools` key from `.agenthub/config.json` and `.agenthub/config.local.json` wherever it appears, even if both guides are off (`--no-alean` and `--no-arev` also write it): 0.74.0 starts with the key but refuses configuration reloads and settings writes that validate those files. Also look up every private receipt whose outcome is unknown with `ahub task receipt-show` before rolling back: a 0.75.0 CLI cannot create or look up receipts through a 0.74.0 daemon, and `ahub arev` is not available there. Do not have the conductor record your reviews while a 0.74.0 daemon runs: it records the verdict under your name and can accept an approval when the PR's current head cannot be read. Run `ahub review` in your own terminal instead, after checking the PR's current commit. `ahub roles --json` still answers but leaves out each peer's `worker` data. After a rollback the hub can file drift cards in every project again.

## Upgrading to 0.74.0

Run `ahub upgrade --to 0.74.0` in the project and verify the running version with `ahub status --json`. On a Suite installation, run `asuite update ahub` first. This release needs agent-mem 0.70.0 or later (0.73.0 accepted 0.68.2). No configuration change is needed. The [changelog](../CHANGELOG.md#0740) lists every change.

These apply on upgrade without new use. First, the hub keeps answering requests while a periodic memory sync waits for local locks. Each publication waits up to three seconds in total, and a sync that cannot get the locks before it publishes anything is reported as skipped (#2585). Second, an approval replies before its task memory is settled. The hub settles it afterwards in at most three attempts, and `ahub status --verbose` shows a `memory settlement` line while any task is pending, failed or unresolved. Plain `ahub status` warns only about unresolved tasks. `ahub status --json` includes `memorySettlement` with all five counts unless they are all zero. The hub never repeats an unresolved settlement, because the store may already have written it ([memory settlement](memory.md), #2371). Third, the CI watcher normally waits for a rerun's aggregate check before reporting a pass or merge readiness (#2537). Until that check appears, the older pass can still show if every visible shard of the rerun was cancelled or skipped. A finished shard also leaves the pass in place if the watcher cannot tell which result is newer. Fourth, when a planner cannot cancel a task and no conductor can help, the refusal prints the command for you to run (#2546).

The required agent-mem also closes the gap described in the 0.73.0 note. If agent-mem refuses the home `settings.json`, because it is not a JSON object or gives a known key an invalid value, automatic eviction by age and size now pauses until you correct the file and the store reopens. Until then a capture store can grow past its size limit. A misspelled or unknown key does not pause anything: agent-mem ignores it with a warning and evicts under the remaining settings or the defaults. Run `amem config show` after each edit and before the hub appends again. It exits with an error if the file is refused. If it succeeds, check its warnings and the effective capture windows it prints. An agent-mem older than 0.70.0 that shares the same memory home still evicts, so update the `amem` command as well.

`ahub upgrade` does not update the global CLI or the shared Claude plugin. Without a Suite installation, run `bun add -g @staix/agent-hub@0.74.0`. Then run `ahub setup` yourself in both cases. `ahub doctor` warns while either is older than a running daemon.

Rolling back to 0.73.0 keeps the board and the memory home readable: this release adds no table, configuration key or tool, and does not change the hub protocol. After a rollback a sync can again delay the hub's replies while it waits for local locks.

## Upgrading to 0.73.0

Run `ahub upgrade --to 0.73.0` in the project and verify the running version with `ahub status --json`. On a Suite installation, run `asuite update ahub` first. This release needs agent-mem 0.68.2 or later (0.72.0 accepted 0.67.0). No configuration change is needed. The [changelog](../CHANGELOG.md#0730) lists every change.

These apply on upgrade without new use. First, hub memory no longer turns off when a sync creates or extends its publication slot during the profile check (#2523). The required agent-mem also deletes tool events past the tool window (14 days by default) as it appends, on shards that 0.68.0 or later created, compacted or purged. To keep them longer, set `capture.tool_retention_days` before you upgrade ([capture windows](memory.md)). If 0.72.0 had already disabled memory, the restart in this upgrade opens it again. Second, OmniRoute follows the machine gateway unless an environment or project setting takes precedence; `ahub doctor` shows the source (#2396). Third, once Jcode reports a separate login in its project home, the next daemon start, upgrade or init moves it there. Set `jcode_home_auto` to `false` in `.agenthub/config.local.json` to opt out (#2293). Fourth, the hub stores no captures or Records while one of agent-mem's capture settings files is unreadable, is invalid JSON or is over 64 KiB, and it starts again once the file is repaired (#2523). One case is not caught: if the home `settings.json` is readable JSON with an invalid key, value or shape, agent-mem ignores the whole file and applies its defaults, including the 14-day tool window. Run `amem config show` after each edit: it exits with an error if the file is invalid ([agent-mem#1249](https://github.com/STAIxBWLB/agent-mem/issues/1249)).

Three features need a step from you. After this upgrade, tell the configured conductor in its own session to restart this project's hub, or to upgrade it to a named version, and it runs the command itself (#2531). Both versions must support this, so run this upgrade from 0.72.0 yourself. Before a Claude conductor records your review decisions, update every agent-review reader to 0.37.0 or later (#2465). Following dot's adopted model combos stays off until you opt in; preview it with `ahub doctor --preview-managed-routes` (#2552).

`ahub upgrade` does not update the global CLI or the shared Claude plugin. Without a Suite installation, run `bun add -g @staix/agent-hub@0.73.0`. Then run `ahub setup` yourself in both cases. `ahub doctor` warns while either is older than a running daemon.

The hub block in `AGENTS.md` has new wording. After `ahub version` prints 0.73.0, run `ahub init` once per project to refresh it, and commit the change through that project's own review (#2531). An older CLI writes its own older block.

Rolling back to 0.72.0 keeps the board readable: this release adds one table, `review_decisions`, which 0.72.0 does not read, and does not change the hub protocol. If you set `jcode_home_auto`, remove it from `.agenthub/config.local.json` first: 0.72.0 starts with the key but refuses every settings change and configuration reload as an unknown key.

## Upgrading to 0.72.0

Run `ahub upgrade --to 0.72.0` in the project and verify the running version with `ahub status --json`. On a Suite installation, run `asuite update ahub` first. The agent-mem requirement stays at 0.67.0 or later, and no configuration change is needed. The [changelog](../CHANGELOG.md#0720) lists every change.

These apply on upgrade without new use. First, the configured conductor can cancel another agent's open public task after it reads the card. A task you own, one reserved for you and one marked for a person to run stay your decision. A task reserved for an agent does not, whoever reserved it. Work that has started or holds evidence needs the current revision, and the reply names what is left in place (#2464). Second, an agent in a public local turn can run `ahub memory profile-check` for its own running hub. Migration still needs you (#2532). Third, restart and upgrade refusals name the recovery check that failed (#2531), and a hub that disables native memory names the first cause in its log and status (#2523). Fourth, with alean in advise mode the background quality check may run for 35 seconds instead of 5 (#2543). A project in that mode needs alean 0.8.1 or later first. The hub still accepts 0.8.0, but there an interrupted quality check can leave its engine running and a copy of the source in the temporary directory.

The local macOS account and desktop check stays off until you set `compat_local.enabled` in the project's `.agenthub/config.local.json` (#2473).

`ahub upgrade` does not update the global CLI or the shared Claude plugin. Without a Suite installation, run `bun add -g @staix/agent-hub@0.72.0`. Then run `ahub setup` yourself in both cases. `ahub doctor` warns while either is older than a running daemon.

The hub block in `AGENTS.md` has new wording. After `ahub version` prints 0.72.0, run `ahub init` once per project to refresh it, and commit the change through that project's own review (#2402). An older CLI writes its own older block.

Rolling back to 0.71.0 keeps the board and shared memory readable: this release changes no board schema and no hub protocol. If you set `compat_local`, remove the whole block from `.agenthub/config.local.json` before you roll back. 0.71.0 starts with it, but then refuses `ahub settings reload` and other settings changes while the block is there, even with `enabled` set to false.

## Upgrading to 0.71.0

**Check your capture retention first.** This release requires agent-mem 0.67.0 or later. Since agent-mem 0.65.0 the built-in capture retention is 45 days for authored rows and 14 days for tool events, where the older default was 90 days for both. Capture appends delete rows older than the authored window. Tool events past their own window leave search and briefs at once, and `amem gc --confirm` deletes them. A 0.70.0 install that already resolved agent-mem 0.65.0 or later has this behavior today. To keep longer windows, set `capture.retention_days` and `capture.tool_retention_days` in the memory home's `settings.json` before you upgrade. A shard's `config.json`, the home's `capture-config.json` and `capture` fields in `amem.config.json` override that file, and agent-mem 0.65.0 ignores it. After the upgrade, `amem config show` prints the home's windows and where each comes from. That command does not read shard overrides, so after a capacity split also check `projects/<key>/machine/<id>/config.json` in the memory home. See [Memory](memory.md).

Then run `ahub upgrade --to 0.71.0` in the project and verify the running version with `ahub status --json`. With the compiled 0.70.0 CLI, run `asuite update ahub` first, or use `bun x --package @staix/agent-hub@0.71.0 ahub upgrade --to 0.71.0`. The [changelog](../CHANGELOG.md#0710) lists every change. These apply on upgrade without new use. First, a placement sync pass whose store and remote are unchanged can reuse agent-mem's cached result instead of screening every row again. A set `pii.paths` or an unreadable policy input keeps the full screening (#2483). Second, record capture from a long final answer checks the policy before and after parsing and before each record instead of once per line, which had stalled the daemon (#2513). Third, daemon loop-delay logs also name the time spent capturing final-answer records (#2287).

From this release the Suite executable runs `ahub upgrade`, a matching package restart and full `ahub setup` through Bun and the npm package in its own version directory. Without Bun or that package it prints the versioned npm command instead. A standalone download has no such package.

Rolling back to 0.70.0 keeps the board and shared memory readable. 0.70.0 accepts agent-mem 0.54.0 or later. Every install sharing a memory home must run agent-mem 0.67.0 before you set `ui.*`, `skills.*` or `mcp.max_sessions`, because 0.66.0 rejects the whole `settings.json`. The compiled 0.70.0 CLI again refuses `ahub upgrade` and full `ahub setup`.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.71.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.70.0

With the compiled 0.70.0 CLI, run `bun x --package @staix/agent-hub@0.70.0 ahub upgrade --to 0.70.0` in the project. With the npm CLI, run `ahub upgrade --to 0.70.0` and verify the running version with `ahub status --json`. Most changes apply only when you use something new; the [changelog](../CHANGELOG.md#0700) lists every change. These apply on upgrade without new use. First, where `github_review = "arev"` lets an AREV approval stand in for the GitHub one, that approval counts only while the PR keeps the merge base it was reviewed against: a target that advances without moving the merge base keeps the approval, while a retarget or rebase that moves it needs a new review (#2394). Second, an approved AREV record that still carries unresolved findings from earlier heads keeps its task in review until the owner resolves them (#2306). Third, the daily agent CLI drift check also files one unaccepted backlog card per upstream CLI for a rostered planner (#2466). Fourth, a peer's newest capacity decline replaces its older one (#2383). Fifth, a package restart uses the versioned runtime, which memory sync needs to verify its writer (#2450).

Releases now include a standalone `ahub` executable for macOS arm64 and Linux x64 that needs no Bun on PATH. The 0.70.0 executable refuses `ahub upgrade` and full `ahub setup`. Update the executable with `asuite update ahub`. See [compiled CLI assets](operations.md#compiled-cli-assets) for its limits. The npm package remains available.

For compiled 0.70.0, install Bun and run `bun x --package @staix/agent-hub@0.70.0 ahub setup` to refresh the Claude plugin. In later releases, run `ahub setup` in your terminal with Bun on PATH and the matching Suite package installed. If either is missing, follow the versioned npm command in the refusal after installing Bun. Neither `asuite sync` nor upgrading the CLI installs the plugin. Check the user row in `claude plugin list --json` and compare it with the running daemon in `ahub doctor`.

Upgrade the hub before the global CLI and plugin if the configured conductor will list releases or run an exact release or goal instruction: a 0.69.0 daemon refuses them from the conductor, as before. Rolling back to 0.69.0 keeps the board readable. The upgraded daemon converts the usage roll-up's `rollup_seen` table in slices, and 0.69.0 reads and writes either layout. 0.69.0 refuses a project runtime selection that names the standalone executable, so a project started with that executable cannot be rolled back to 0.69.0 in place. A rollback also restores two 0.69.0 review rules. An AREV approval again counts as the GitHub one after the PR's merge base moves, so check the reviewed merge base yourself. An approved AREV record with unresolved findings from earlier heads again returns the task to its owner as changes requested.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.70.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.69.0

Run `ahub upgrade --to 0.69.0` in the project and verify the running version with `ahub status --json`. Most changes apply only when you use something new; the [changelog](../CHANGELOG.md#0690) lists every change. These apply on upgrade without new use. First, after a failed or voided AREV run of a public task, the hub now keeps that run's output under the hub home. It prunes to the last three runs per task on a best-effort basis, so a failed prune can leave more. The output can hold source text; see [security](security.md) and [inspect a failed AREV run](sdlc.md#inspect-a-failed-arev-run-2299). Second, a capacity decline, including a client that still sends `capacity: true` to `hub_task_decline`, now holds across idle and restart until the plan changes materially or an accepted task leaves the peer's load, instead of clearing when the peer next reports idle (#2308). Third, with `task_sweep.enabled` and `.auto_reassign` on, a task the person assigned stays with its idle owner for `task_sweep.person_owner_min` minutes (default 1440) from that assignment, including assignments made before the upgrade. Agent CLI drift notices now wait until a rostered planner can receive them, and an Orca pane of another project no longer blocks this project's recovery or upgrade.

Upgrade the hub before the global CLI if the configured conductor will run backlog decisions (`ahub backlog plan`, `pull`, `pull-ready`, `split`, `return`, `undo`) or an exact cross-owner cancel: a 0.68.0 daemon refuses them from the conductor, as before. Rolling back to 0.68.0 keeps the board readable. It ignores the new `accepted_departures` table and the decline classes and review stops recorded in task history, so capacity holds and review stops written by 0.69.0 no longer apply.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.69.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.68.0

Run `ahub upgrade --to 0.68.0` in the project and verify the running version with `ahub status --json`. Nothing changes until you use something new. Upgrade staging now uses a hoisted Bun install, so a Bun configuration that selects the isolated linker no longer fails the dependency check.

If the previous installation had a compiled check-path hook, a global install completed by upgrade recovery rebuilds it with the new CLI. A failed rebuild leaves the upgrade complete and the hook on source; `ahub recovery status` says so, and `ahub check-path --compile` retries. Compilation and recovery also remove trusted cache entries whose package root is gone. Tagged releases now attach verified macOS arm64 and Linux x64 hook programs with checksums. See [Edit conflicts](operations.md#edit-conflicts) and [Release hook assets](operations.md#release-hook-assets).

Upgrade the hub before using the new CLI to apply an instructed GitHub milestone import (`ahub roadmap import-github --apply`). The milestone it creates and the links it adds record the peer that ran the instruction, under the new `roadmap_import_instructed` daemon feature. A 0.67.0 daemon cannot read those rows, and a downgrade does not rewrite them. Roll back to 0.67.0 only while the hub holds no instructed import row; recovery refuses a target without the feature while one is retained.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.68.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

A project-scoped upgrade keeps the CLI on the hook's PATH, so a compiled check-path hook keeps working. Replacing that CLI by hand does not rebuild the hook: the old program no longer matches, and the hook falls back to source. After `bun add -g`, check `ahub version` from the hook's PATH and run `ahub check-path --compile`.

## Upgrading to 0.67.0

**Install Bun 1.5.0 or newer on each host first.** Check `bun --version` in the environment that starts the hub. Run `ahub upgrade --to 0.67.0` in the project and verify the running version with `ahub status --json`. Upgrade the hub before switching the CLI. A 0.67.0 CLI connected to a 0.66.0 hub refuses instructed SDLC steps that require the new `sdlc_person_steps` feature. A person at the console can still use the older task operations.

With shared hosting, an unhandled promise rejection attributed to one project now stops only that project. An unattributed socket handler error still stops the shared host.

The hub accepts AREV core contract majors 2, 3 and 4. Upgrade the hub before using a core that reports major 4. Version 0.67.0 also records an instructed plan departure under the configured conductor's name at the current PR head.

Before rolling back to 0.66.0, use a review core reporting major 2 or 3. Restore a compatible `.agenthub/sdlc.toml` without the new `github_review` key. The older parser rejects the key even when set to `"required"`. Confirm where state will live because the older hub ignores `AGENTHUB_STATE_TREE` and `AGENTHUB_STATE_BASE`.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.67.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

For a package install, optionally run `ahub check-path --compile` on each host after setup. Rebuild after a package or Bun upgrade. Without a matching trusted program, the edit hook runs from source. Source checkouts always use the source hook. If the compiled program crashes after reading the input, the hook reports failure and discards its output without replaying that input.

## Upgrading to 0.66.0

Public `spec_read` rows in `ahub export --format jsonl --read-only` gain the optional hashed `specsCovering` field. Before upgrading, check that a collector that refuses unknown fields accepts it.

1. In the project, run `ahub upgrade --to 0.66.0` and let the hub upgrade finish. This leaves the global CLI and shared Claude plugin unchanged. The 0.65.0 CLI still works with a 0.66.0 hub.
2. Update the global CLI. For a standalone Bun install, run `bun add -g @staix/agent-hub@0.66.0`. For Suite or dotfiles, use the [matching installer](#choose-the-matching-upgrade-command). Check that `ahub version` prints `0.66.0`, then run `ahub setup` to update the shared Claude plugin. `ahub doctor` warns if the CLI or plugin is older than the running daemon.
3. Refresh the project instructions from the project root. `ahub init` reads templates from the CLI you run. The shipped Hub and design-spec blocks changed wording and may use 4,608 B. Preview with `ahub init --dry-run`, review the changes, then apply with `ahub init --yes`. See [Refresh project instructions](#refresh-project-instructions).

With the matching 0.66.0 CLI and hub, the configured conductor may run `ahub sdlc accept`, `record`, `release-assign`, `train` (except `report`) and `plan-review` when the person instructs it in the conductor's own ordinary session. On 0.66.0 the board requires the person to record `accept-departure` from a terminal. Live-test delegation is refused. Board history names the conductor for its own steps.

If the project hub still runs 0.65.0, the 0.66.0 CLI sends `record`, `release-assign`, `train configure`, `train cut` and `plan-review` as a new `step` message. The console gets `unknown SDLC operation`. The conductor gets `SDLC readback is console only`, including for `accept` and `accept-departure`. Ask the person to run the command with a 0.65.0 CLI in that project.

AREV approves a task only when the gate passes and the record's verdict is `approved`. A `changes_requested` verdict requires rework even if the gate passes and no Important findings are open. The owner notice lists any open Important finding IDs, including pre-existing ones. If a privacy pattern or the review screen withholds the note, the owner sees a stub without IDs.

Before rolling back to 0.65.0, note Pi tool calls you abandoned with `ahub pi --abandon-receipts`: 0.65.0 counts them as unsettled and cannot settle them, so offline Pi replacement stays blocked on that `hub.db`. To replace Pi offline, stay on or return to 0.66.0. The added `hub.db` column and audit table are ignored by 0.65.0.

## Upgrading to 0.65.0

Decision profiles and the `[lean]` evidence are opt-in and stay off by default. `hub.db` gains an additive spec read ledger and a lineage turn column, which 0.64.0 ignores after a rollback.

Without any opt-in, `ahub export --format jsonl --read-only` gains `skill_read` rows from ordinary task turns and `spec_read` rows from covering-spec notices, both under `agent-hub.events-export/v1` (see [the export](events.md#read-only-event-export)). A collector that refuses unknown kinds or fields stops at them: Agent Server 0.7.0's `asrv push --ahub` refuses the whole page while parsing it locally, before anything reaches its server. A 0.64.0 export CLI skips them as unparsed and moves its cursor past them, so they are lost to it. Before upgrading, pause such a collector or check that both the collector and its server accept the new kinds.

Before rolling back to 0.64.0:

- Remove the whole `[lean]` table from `.agenthub/sdlc.toml`. 0.64.0 refuses `sdlc.lean` as an unknown field and its daemon does not start, even with `mode = "off"`. Its `ahub bench` also refuses `--addon lean=on` and `lean=off`.
- Replace a route that has a `profile` with a reviewed route without one, and check its candidates and tier defaults. 0.64.0 ignores `profile.targets` and its `available = false` marks, so it can select a model you held out.
- Check the Antigravity version. The 0.64.0 CLI verifies 1.5.x releases only through 1.5.27. Its `ahub agy` refuses to start 1.5.30 unless you have trusted that exact version on this machine.
- Recovery to a 0.64.0 daemon is refused once a peer recorded an observed turn on a lineage link, whether or not the client asked for turn fields, because 0.64.0 does not advertise `execution_lineage_turn`. Projects with only declared links can still be recovered.

To shorten an existing project's managed instructions, preview with `ahub init --dry-run` and apply with `ahub init --yes`, as described under [Refresh project instructions](#refresh-project-instructions).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.65.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.64.0

Before upgrading, check these settings and integrations.

- Shared hosts require an owner-only `hosts` directory in the hub home. If startup refuses it, verify its owner and permissions as described in [Security](security.md). The hub leaves existing permissions alone.
- A periodic memory sync now runs every 10 minutes when `memory.sync_interval_min` is omitted. An explicit zero still disables it. A busy or recently successful sync can skip a pass without replacing the previous outcome. Scripts that use `ahub memory sync --json` should handle a nonzero exit on refusal and check for partial publication before retrying.
- JSONL consumers that reject unknown fields must accept optional `adecId` and `adecApplied` on route rows. A rollback to 0.63.0 removes these fields and the expanded sync diagnostics.

To choose the action prompt default for future Git projects, run `ahub setup --action-policy-enabled true|false|unset` separately. Existing projects keep their settings. Older CLIs ignore the machine choice.

Use the [matching upgrade command](#choose-the-matching-upgrade-command) for Agent Suite or dotfiles. For a standalone Bun install, run `bun add -g @staix/agent-hub@0.64.0`. Then run `ahub setup` to refresh the shared Claude plugin. `ahub upgrade` updates only the project runtime. `ahub doctor` warns while the global CLI or plugin is older than a running daemon.

## Upgrading to 0.63.0

Nothing changes until you use something new, with four exceptions that apply on upgrade. First, review-class work no longer finds an owner by itself (#2004). A schedule or folder trigger of class `review` runs only when it names an `owner` that can take the task, and the scheduled memory review runs only when `memory.review.peer` names an eligible, attached peer. Without one, no card is created: the schedule records the refusal and the folder trigger keeps the file for the next poll. Check `ahub schedule list` and those two settings before you upgrade. Second, a `[classes.review]` table in `routing.toml` still loads but no longer picks an owner or a reviewer, with one deprecation notice. The shipped template no longer has the table, but a `routing.toml` that an earlier `ahub init` wrote does, so it prints the notice until you delete the table there. Its `route`, `fixed_model`, `pi_backend` and `local_allowed` still apply to a review card you give to a named owner, so keep the table if you set one of them. Pi and the local worker take a review card only with `local_allowed = true` (unquoted) in that table; leaving the key or the table out now refuses them, and with it a card whose named owner is paused or leaves the roster can also move to them. `ahub sdlc audit start` gives the audit to the configured conductor, or to the peer you name with `--auditor`; without either it is refused. Third, export rows for `permission`, `question`, `agent_cli`, `tokens` and `usage` can carry the optional `turnId` (never on a PII row of those kinds); a collector that rejects it on those rows must accept it before you upgrade (#1732). Fourth, the Pi offer check reads the model override in effect at that offer, so `ahub model set` or `clear` on an idle Pi counts at once (#1973).

Pi 1.10.0 is a verified version and needs no `ahub agents trust` (#2153). The board and `ahub status` read less on a project with many tasks or tracked files (#2161, #2160, #2158, #2159).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: use the [matching upgrade command](#choose-the-matching-upgrade-command) or, for a standalone Bun install, `bun add -g @staix/agent-hub@0.63.0`. Then run `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.62.0

Nothing changes until you use something new, with five exceptions that apply on upgrade. First, the fresh Codex reviewer starts on Codex 0.177.3 without `ahub agents trust` (#888) and can read the checkout with its shell there; commands stay inside the read-only review sandbox and escalation stays refused (#2146). Second, an agent CLI you trusted outside the verified versions is no longer listed as refused until the next daily check: `ahub status` follows the current trust record (#2141). Third, rows of `ahub export --format jsonl --read-only` can carry the optional fields `event`, `state`, `class`, `provider` and `servedModel`; a collector that rejects unknown fields must accept them before you upgrade (#2129). Fourth, the Codex and Jcode hub tools start through the relay launcher, as Claude's do: with an agent-suite on PATH that advertises relay contract v1 they use its native relay, otherwise the bundled one. Codex takes this on its next start. In a project that uses Jcode, run `ahub jcode` once: its existing hub entry is stale, and the hub's own Jcode starts are refused until that command rewrites it (#2137). Fifth, `hub_review` refuses an open finding that has no rationale when the AREV ledger has no earlier description of it (#2143).

`ahub status` and the console's Peers panel now say when a running daemon is older than the global `ahub`, with the restart command for that project (#2109). A daemon that started on an earlier release keeps that release's own messages until you restart it.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.62.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.61.0

Nothing changes until you use something new, with four exceptions that apply on upgrade. First, the hub loads its review core at agent-review contract major 3 as well as 2 (#2131). Upgrade every registered project's hub to 0.61.0 before agent-review 0.26.0 is installed: `ahub upgrade --to 0.61.0` in each running project, then `ahub upgrade --all-stopped --to 0.61.0 --yes`; a 0.60.x hub refuses AREV writes while a contract 3 core is installed. Second, the 0.61.0 Pi offer check uses launch settings and the task class; the route-admission fix also checks the current runtime override for the next offer. A model set or cleared while Pi is idle therefore determines which route must answer within the last four minutes. Without an answer the hub skips Pi for that offer and starts a probe, and a task no other owner can take stalls as `route_unavailable` until the route recovers (#1973). Third, the hub reviews a PR with AREV from the base commit the PR records on GitHub, so a PR opened before `main` moved no longer needs a rebase to be reviewed (#2134). Fourth, a conductor in a private turn can no longer assign or escalate a task or start a peer (#2124).

When AREV stops after two failed runs of a head, the notice now gives the last reason, and `ahub task assign <id> arev --role reviewer` (or the conductor's `hub_task_assign`) starts one more run (#2124).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.61.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.60.2

Nothing changes until you use something new. A new guidance probe registration can declare the served model name the provider reports apart from the requested routing name, and the live pilot compares every response with that name exactly; register a new probe after the upgrade, because the runtime hash in an earlier registration no longer matches (#1226). Once a manifest with the new name is stored, recovery refuses a target without `guidance_probe_served_model`, so the project cannot go back to 0.60.1 or older while it is kept.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.60.2` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.60.1

Nothing changes until you use something new. `ahub roadmap check` no longer reports an issue labelled `tracking` as open drift, and the optional machine-local `roadmap.spec_ack_since` (a UTC date in `.agenthub/config.local.json`) limits the unacknowledged-spec rule to tasks merged from that date; without it every merged task counts, as before (#2118). Cancelling a held guidance probe now frees the project lane once its sessions settle, and Claude Code 2.1.345 is verified for the headless implementer.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.60.1` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.60.0

Nothing changes until you use something new, with three exceptions that apply on upgrade. First, a peer without its own `tasks.wip_limits` entry may now hold two planner tasks instead of one; the person-only setting `tasks.wip_default` (0-32) changes that default. Second, a `[classes.review]` table in `routing.toml` prints one deprecation notice (it chooses no reviewer since 0.58.0), and `ahub doctor` reports the `reviewer` role as audit-only. Third, the hub declares agent-review `>=0.25.0 <1.0.0` and loads its review core only at contract major 2; with an older or unsupported install, AREV writes, packets and reviewer selection refuse with a repair command while other hub commands keep working, so run `asuite update arev ahub` and check that `arev --version` is at least 0.25.0 and below 1.0.0 (a 1.x install is outside the range; pin `bun add -g @staix/agent-review@0.25.0` if the update picks one). The version alone does not prove the contract: an unsupported contract major shows as that repair refusal. Before the updated arev writes to the review ledger, bring every registered project to 0.60.0: `ahub upgrade --to 0.60.0` in each running project, then `ahub upgrade --all-stopped --to 0.60.0 --yes`. The roadmap sweep also stops re-running its spec check every five minutes while HEAD, the index and the specs config are unchanged, which removes a periodic 2-3 s stall on large repositories.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.60.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.59.0

Nothing changes unless agent-suite v0.1.20 or later is installed with its governor enabled. Then each hub-managed launch of Claude, Codex, Kimi, Qwen or Pi asks `asuite govern plan` (Jcode, agy and configured ACP or print peers are not planned) for model, effort, environment and account defaults (300 ms deadline; a missing, failed or off governor leaves the launch unchanged; a missing or failed one says so once, an off one is silent). Your own options and the hub's protected settings win: terminal Claude, the Qwen TUI, managed Codex, headless Qwen, managed Kimi and a persistent headless Claude task keep their launcher home, and a hub-managed Claude MCP binding keeps precedence over a suite MCP profile; a suppressed suite home or MCP profile is reported at launch, while a managed Pi keeps its hub-owned agent directory without a notice (see `docs/contracts/govern-apply-v1-consumer.md`). Release N-1 for 0.59.x is 0.58.0, and it reads the same AREV ledger (see `docs/operations.md`, release N-1).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.59.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.58.0

Nothing changes until you use something new, with two exceptions that apply on upgrade. First, task review runs through AREV on submission; assignment and `ahub route explain` do not nominate a peer reviewer from `review.pool` or the planner. The reviewer role remains audit-only, and a `[classes.review]` table routes no work. If an AREV run is unavailable, the task stays in review; the person can record a verdict with `hub_review` after `arev resolve`. A configured conductor can explicitly assign a task reviewer with `hub_task_assign` (`role: reviewer`), and that reviewer can record the verdict with `hub_review`. `review.pool` remains accepted but does not choose a PR reviewer, and `ahub roles` reports AREV with no peer reviewer assigned automatically when the hub version supports that policy. Second, automatic AREV review skips a head whose changed paths match the project privacy policy and logs only the cause and the commit ID; review such a head yourself. New: `ahub export --format jsonl --read-only` resumes a content-free event export without a daemon, and `ahub launch-line <kind> --json --command <string>` takes a companion's one-string launch command. Release N-1 for 0.58.x is 0.57.0, and it reads the same AREV ledger (see `docs/operations.md`, release N-1).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.58.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.57.0

Nothing changes until you use something new, with three exceptions that apply on upgrade. First, a managed task worktree's `git ls-remote` probe and push keep your credential helper, so an HTTPS push no longer fails with an auth error, and the hub runs no git for a managed task worktree when the repository's own git config (`.git/config`, or `config.worktree`) sets `credential.*`, `core.askpass`, `url.*.insteadof`, `url.*.pushinsteadof`, `remote.*.uploadpack` or `remote.*.pushurl`, besides the keys it already refused; move such settings to your global config or out of the repository. Second, `hub_task_done` from a sandboxed owner with a managed task worktree pushes the branch, opens a draft PR (or reuses the open PR for that branch and head) and records the PR and head; only the reviewer marks the approved draft ready, and the owner reads threads and checks with `hub_task_pr` and replies with the new `hub_task_pr_reply`. Third, the AREV core is pinned to `@staix/agent-review` 0.24.0 (`CORE_CONTRACT` 2.0.x): `arev gate` fails a record whose reviewer family arev cannot name unless `REVIEW.md` allows same-family reviews, the round signal no longer counts a changes_requested head whose blockers were resolved as accepted or false positive, and a no-PR task takes its verdict only from its own no-PR record. A re-filed `hub_task_done` also accepts a branch rebased onto the default branch with the same patch. Optional settings `budget.rotate.after_calls` and `budget.rotate.after_idle_min` are added for shadow rotation; a 0.56.0 hub refuses both, so set them only once every hub on the project runs 0.57.0. Release N-1 for 0.57.x is 0.56.0, and it reads the same AREV ledger (see `docs/operations.md`, release N-1).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.57.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon. The daemon starts the `arev` executable from its PATH, which `ahub upgrade` does not install either: run `asuite update arev ahub` (or `bun add -g @staix/agent-review@0.24.0`) and check that `arev --version` prints 0.24.0 before the upgraded hub writes to the ledger.

## Upgrading to 0.56.0

Nothing changes until you use something new, with three exceptions that apply on upgrade. First, the hub now runs AREV itself on a task filed for review: one `arev run` per head under the repository heavy-job slot, and the ledger record becomes the verdict (approved when `arev gate` passes, else changes_requested naming the open blocking finding ids, reviewer `arev`). An unavailable AREV leaves the task `in_review` with one notice and retries; after two failed runs for a head (a missing reviewer host does not count as one), or when the record would approve a PR that needs a security pass, the person can give the verdict through `hub_review`. A configured conductor can name a task reviewer with `hub_task_assign` (`role: reviewer`), and that task's current reviewer then records the verdict with `hub_review` (a changes_requested record still returns the task to its owner) ([task board](design/task-board.md#arev-runs-the-review-2004-part-1)). A `[pii]` task starts no run; the run screens only the task's declared paths, not the diff, so a head that touches a `pii.paths` path outside them still goes to the reviewer host ([data policy](data-policy.md#private-task-flow)). Second, the AREV core is pinned to `@staix/agent-review` 0.22.0 (`CORE_CONTRACT` 1.3.x): a hub review's ledger verdict is `approved` only when no mapped finding is open and blocking, and `hub_review` refuses a code-task verdict whose coverage accounts for none of the brief's reviewable paths in advise as well as enforce. Third, where `task_sweep.enabled` and `task_sweep.auto_reassign` are both on, the idle sweep can also move an offer that was never accepted away from an owner that went offline, while accepted work stays with its owner and is flagged for the conductor and console. Optional settings are added (`tasks.auto_pull_unreserved`, machine-local and off by default, which offers unreserved work only when `tasks.auto_pull` (default false) is also on, and `budget.rotate`, off by default); a 0.55.0 hub refuses both, so set them only once every hub on the project runs 0.56.0. Release N-1 for 0.56.x is 0.55.0, and it reads the same AREV ledger (see `docs/operations.md`, release N-1).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.56.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

The daemon starts the `arev` executable from its PATH, which `ahub upgrade` does not install either. Run `asuite update arev ahub` (or `bun add -g @staix/agent-review@0.24.0`) and check that `arev --version` prints 0.24.0 (contract 2.0.0: a record whose reviewer model family arev cannot name fails the gate unless REVIEW.md sets `[gate] same_family = "allow"`). The daemon does not check the version: with no `arev` on PATH a filed task stays `in_review` with a notice, and an older one reviews with its own rules. Upgrade each running hub that shares the AREV ledger (`ahub upgrade --to 0.56.0`, confirmed by `ahub status --json`) and the stopped ones (`ahub upgrade --all-stopped --to 0.56.0 --yes`) before the new `arev` writes to that ledger.

## Upgrading to 0.55.0

Nothing changes until you use something new, with two exceptions that apply on upgrade. First, hub review escalation now follows the AREV round signal. When a linked PR reaches `stop_after` `changes_requested` heads (default 5, `[review] stop_after` in `REVIEW.md`) and the last two each named a new blocking finding, the task stays with its owner and the person decides, instead of moving to the next peer on `tasks.escalate_after`. The hold is kept in memory: a hub restart clears it, and `tasks.escalate_after` can then move the task once more. Second, a memory home that already set `syncPlacement.checkpointOnBound: true` in `amem.config.json` now gets a placement checkpoint from the hub's periodic sync when the journal object size bound is reached (off by default). The AREV core is pinned to `@staix/agent-review` 0.20.1 (`CORE_CONTRACT` 1.1.x); the record schema and ledger do not change. A room can carry a Cloudflare Access service token in `.agenthub/config.local.json` (`rooms.<name>.access`); a 0.54.0 hub refuses that block, so add it only once every hub on the project runs 0.55.0. Release N-1 for 0.55.x is 0.54.0; unlike 0.53.0, a fresh registry stage of 0.54.0 resolved one cli-output 0.1.6 for the hub, agent-mem and agent-review on 2026-12-06. That was a dependency inspection only: the stage was not run through the rollback package verifier, which also checks package identity and layout. A fresh stage resolves agent-mem inside its declared range at install time, so a later agent-mem release can change that; the N-1 fixture lock stays frozen (see `docs/operations.md`, release N-1).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.55.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.54.0

Nothing changes until you use something new, with three exceptions that apply on upgrade. A managed headless Pi peer that dies from a signal or shuts itself down now restarts once under `pi.auto_start` from its verified recorded session, even mid-turn, and its step ceiling counts a whole logical turn, so a native retry no longer resets it. `ahub doctor` warns when a project file sets `pi.max_steps` below the default. The third: once a kind declares an account, a peer of that kind with no account of its own budgets as `<kind>:default` instead of the bare kind, and its stored pauses move there at start (#1941); `ahub budget` and `ahub status --json` show the new key. A project without an explicit `pi.cmd` can pin a verified Pi with `ahub agents install pi`, and then uses that hub-owned install. Optional settings are added (`bus.hold_notice_ms`, `decision_mode = "enforce"` on an adec route, `[inference] triage_adec` in `routing.toml`); a 0.53.0 hub refuses the first two, so set them only once every hub on the project runs 0.54.0. The memory library's declared range rises to `>=0.50.0 <1.0.0` (agent-mem 0.50.0 with cli-output 0.1.6); store and sync formats do not change. Release N-1 for 0.54.x is 0.53.0; a rollback to it uses a retained runtime, because a fresh registry stage of 0.53.0 can resolve a newer agent-mem than its cli-output pin allows and is refused (see `docs/operations.md`, release N-1).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.54.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.53.0

Claude sessions see the most change. `ahub upgrade` now keeps compatible attached Claude sessions open while the hub changes versions (`--recreate` restarts them as before), and a hub tool call a Claude session makes during the replacement waits up to 30 seconds and runs on the new hub. Run `ahub setup` after the global update: the new plugin talks to the hub over the project's MCP socket and falls back to the old bridge on a hub that does not serve one. Reviews change too: a `hub_review` verdict bound to a head is now recorded in the AREV ledger, so `arev gate` answers for a hub-reviewed head without a manual `arev record`, and review briefs list files and exclusions exactly as `arev packet` does. An owner who missed a spec acknowledgement at filing adds it with `hub_spec_ack` instead of re-filing. Orca companions can read the new companion contract v2 and `ahub launch-line <kind> --json`. No setting is added, so the same `.agenthub/` files work with 0.52.0 and 0.53.0. Release N-1 for 0.53.x is 0.52.0.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.53.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.52.0

Most of what is new waits until you use it: `ahub sdlc check`, `ahub sdlc sync` and the unsettled-task view of `ahub sdlc status`, `ahub structure check`, `ahub agents presets` and `ahub agents add`, `ahub accounts import --from orca`, declared accounts, and the shared host (`host.shared`, off by default). Quota renewal now clears stale readings and warns before exhaustion, and a peer waiting in a blocked Orca pane raises an Attention item with the `orca terminal switch` command.

**Do not add the new settings until every hub that reads the file runs 0.52.0:** a 0.51.0 hub refuses to start with `[structure]` in `.agenthub/sdlc.toml`, or with `accounts`, `instances.<id>.account`, `host.shared`, `upgrade.bridge_window_days`, `upgrade.bridge_window_min` or a `transport: "pull"` kind in `.agenthub/config.local.json`.

The memory library resolves agent-mem 0.47.0 (declared range `>=0.47.0 <1.0.0`); store and sync formats do not change. On a home with active per-row sync placement, the new package bytes change the attested writer inventory, so sync reports the `writer` cause until a person renews it with `amem migrate --sync-placement` (see [automatic sync health](memory.md#automatic-sync-health-1173)). Release N-1 for 0.52.x is 0.51.0.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.52.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.51.0

**Restart Claude sessions that were started by 0.49.0, 0.49.1 or 0.50.0.** Those versions put a generated session ID ahead of the channel flag, so `ahub claude` could attach `tools-only`: the session worked, but hub messages waited until it called `hub_inbox` (#1794). 0.51.0 puts the flag first again. A session that is already running keeps its old arguments, and upgrading the hub does not change them. In each project, `ahub status` now lists such a session under Attention. Exit that Claude session and start it again with `ahub claude` in the same project. `ahub claude --continue` continues the latest conversation there.

You can now see the hub's state when you start it. `ahub up` waits up to 15 seconds (change this with `--wait <seconds>`, at most 600) for the agents it starts, then prints a `Hub check` block. Every `ahub <agent>` terminal command prints a `Hub check` before the agent starts, and Claude shows it again once its channel is verified. Kimi Code and agy show it only in the output of their `ahub` command, before the agent starts. With stderr redirected, the commands that start an agent print no check; `ahub status` shows the same state.

The hub now follows a recorded pull request's CI from draft to merge readiness, and tells the owner, the reviewer and the conductor about results, conflicts and missing runs. Automatic retries of a failed CI shard stay off unless you set `ci_shard_retries` (1 to 3) in `.agenthub/sdlc.toml`. **Do not add that field until every hub that reads the file runs 0.51.0:** a 0.50.0 hub refuses to start with it.

`ahub releases list` shows what is kept under the hub home's `releases` directory, and `ahub releases prune` previews what can be removed. It removes nothing without `--apply`. Run `ahub setup` after the upgrade to replace an older Claude profile hook with one that starts Bun only in hub sessions.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.51.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.50.0

Nothing changes until you use something new. A launcher can now read the dashboard link as data: `ahub ui --no-open --json` (with `--settings` or `--all` too) prints one JSON line with `url`, `origin`, `mode` and `settings`, and `ahub ui --all --stop --json` prints a stop receipt. Plain output is unchanged. The memory library resolves agent-mem 0.43.0, which pins mcp-stdio 0.5.0. The declared range stays `>=0.42.0 <1.0.0`, and store and sync formats do not change. Release N-1 for 0.50.x is 0.49.1.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.50.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.49.1

Fixes `ahub upgrade`, restart and conductor recovery on a fresh install. agent-mem 0.42.0 pins `@staix/cli-output` 0.1.4, and a new install of 0.49.0 or older resolves it beside a hub on 0.1.3, so recovery refuses it with `memory runtime dependency identity/version mismatch`. 0.49.1 pins cli-output 0.1.4 and needs agent-mem 0.42.0 or later; a hub that loads 0.41.0 or older refuses memory at load. Console and CLI output stay the same. agent-mem 0.42.0 keeps its Korean search index in a separate cache, so an older amem sharing the memory home keeps its own. If you use placement sync, renew the writer inventory after the upgrade as agent-mem's 0.41.0 and 0.42.0 notes describe (`amem migrate --sync-placement --writers` lists the roots and the checkpoint command).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.49.1` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.49.0

Restart the hub after upgrading; nothing needs configuring. What changes:

- Recovery and runtime pruning accept an agent-mem release that pins `@staix/mcp-stdio` and `@staix/agent-hosts` exactly, so such an agent-mem release no longer blocks `ahub upgrade` or a restart.
- Startup no longer waits for the orphan check sweep or the GitHub spec probe; `ahub status` answers once both settle.
- `ahub roadmap check` and `ahub roadmap export` read live issue states, so an export no longer reports a closed issue as open.
- Pi 1.6.1 is verified; a local `ahub agents trust pi 1.6.1` is no longer needed.
- `settings`, `agents`, `broker`, `reset`, `undo`, `kill`, `ask`, `answer`, `results` and the sdlc receipts print on the shared report layout. A script that parses their human output should use `--json` where the command offers it.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.49.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.48.4

Nothing to do beyond the upgrade. A memory status read no longer re-resolves the whole memory profile through agent-mem unless a profile metadata file changed (#1747). Memory work itself still runs the full check on every call. 0.48.4 raises no store, sync or agent-mem floor.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.48.4` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.48.3

Nothing to do beyond the upgrade. The five-minute roadmap sweep no longer blocks the daemon for about 2.5 s after its issue reads (#1741), because its notice pass reuses the milestone views across findings while the board is unchanged. 0.48.3 raises no store, sync or agent-mem floor.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.48.3` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.48.2

Nothing to do beyond the upgrade. The daemon stops stalling on roadmap checks, task lists and status (#1741). A roadmap check now runs one spec check and builds its milestone views once, unless the board changes during the check; before, it repeated both around every GitHub issue it read. A task list no longer reads the whole board for every row. Status no longer starts two git processes per request. The daemon's RSS also stays lower, because those repeats caused most of its transient allocation. 0.48.2 raises no store, sync or agent-mem floor.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.48.2` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.48.1

Nothing to do beyond the upgrade. A hub on a large board stops blocking its event loop (#1738): the supervision round check no longer reads the whole board every second, and the hub's own roadmap pass reuses one spec check for up to 60 s, so spec freshness in a roadmap finding can be up to a minute old. 0.48.1 raises no store, sync or agent-mem floor.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.48.1` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.48.0

Nothing changes until you use something new. The guidance probe pilot (#1226) stays off unless the hub is started with `AGENTHUB_LIVE_GUIDANCE_PROBE_ID` set to one registered probe id; the procedure is in [operations](operations.md#run-the-preregistered-guidance-pilot). 0.48.0 raises no store, sync or agent-mem floor.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.48.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.47.0

The declared agent-mem range rises to `>=0.39.0 <1.0.0`: on first open each populated memory profile builds a v6 derived index, a one-time startup cost plus extra disk; the v5 index stays beside it, so a 0.46.1 hub on agent-mem 0.38.0 can still share the home. No store or sync format floor is raised, and a hub that resolves agent-mem 0.38.0 or older now refuses memory at load. Human CLI views print on the shared Report layout and take `--ascii`, and stderr warnings read `ahub: warning: <what>: <why>`; `--json` output and exit codes are unchanged. A task proposal whose detail exceeds 8000 characters is refused with a pointer to a spec issue. The rest does nothing until you use it: `ahub projects move` re-keys a moved project, `ahub memory review on` schedules a memory review (off by default, both token caps required), `ahub sdlc readback start` asks for a spec read-back in `advise` or `enforce` (once one is stored, recovery refuses 0.46.1 as a target), a `[risk]` table in `sdlc.toml` sets a minimum review per risk tier, the dashboard gains an Overview view (key 9), and `"transport": "print"` in `.agenthub/config.local.json` adds a sandboxed advisory peer.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.47.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.46.1

Fixes `ahub upgrade`, restart and conductor recovery on an install that resolved agent-mem 0.37.0 or later. Those versions declare `@staix/cli-output`, and 0.46.0 refused them with `memory runtime dependency identity/version mismatch`. On such an install, the 0.46.0 `ahub upgrade` fails on that same error before it plans anything. Install 0.46.1 globally first (`bun add -g @staix/agent-hub@0.46.1`, then `ahub setup`), then run `ahub upgrade` from the new CLI. Nothing else changes, and the declared agent-mem range stays `>=0.33.0 <1.0.0`.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.46.1` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.46.0

A managed Claude session can now run hub commands on your instruction: `/agent-hub:ahub run <command>` runs the exact command you typed, and `/agent-hub:ahub <what you want>` lets the agent pick supported commands, at most ten per instruction. A project with no retained choice starts in `intent` mode; turn it off from a terminal with `ahub settings set instructed.mode off`, or narrow it with `exact`. Permission, trust, execution paths, release and merge, irreversible deletion, identity, PII tasks and private turns stay closed in every mode, and spending stays closed in intent mode (exact mode admits only the listed task spending settings) (operations guide, "Claude plugin skills"). `ahub setup` now also installs the hub's skills into the user skill directories of Codex, Kimi, Qwen, Jcode, Pi and agy behind a `.ahub-skill.json` marker, and `ahub setup --undo` removes only unmodified trees it wrote. `ahub init` creates a separate hub-owned jcode home when jcode is installed or on the roster and the project still uses your own jcode home, unless you pass `--no-jcode-home`; after the `jcode login` step it prints, rerun `ahub init` to set `jcode_home`. Automatic task offers now skip a peer at its WIP cap or with a held queue, and skip a peer that declined for capacity until it next reports idle. `ahub budget` and the Usage views forecast when each quota window would run out. Console output uses the shared `@staix/cli-output` package, pinned exactly at 0.1.3, with output unchanged. Jcode 1.0.x launches as in-line. Once a milestone is marked done or dropped through an instruction, recovery refuses 0.45.0 as a rollback target while that history entry is retained. The declared agent-mem range and the memory formats are unchanged.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.46.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.45.0

The memory library moves from an exact agent-mem pin to the range `>=0.33.0 <1.0.0` (0.33.0 in the lockfile): a newer agent-mem minor now loads without a hub release when its host API matches, and `ahub doctor` names the cause when it does not. No memory home or sync format floor is raised automatically, but a newer minor may raise a store format floor, so roll the hub back together with the store. An ACP peer (headless Kimi, Qwen, Jcode) now keeps a turn with a silent open tool call alive for up to 60 minutes instead of 30, so a long gate wait no longer cancels it; a value you set in `adapter_timing.acp_tool_ceiling_min` is kept, and the setting now accepts up to 120. When the ceiling does cancel a Jcode turn, `hub.log` says so and names the restart and queue commands. `events.jsonl` and `hub.log` now rotate by size (`docs/events.md` "Rotation"): a script of your own that reads `events.jsonl` directly should read the `events.jsonl.<offset>` segments before the live file. With `research.enabled`, research records gain a text-free `edits` block. `ahub roadmap check`, `sync` and `export` are new; nothing writes to GitHub unless you apply with a confirmation fingerprint. `ahub roadmap decompose <id>` proposes cited parts of a milestone, and `--accept <part>` holds one as an intake draft until you release it with `ahub intake approve`. The opt-in `edit_governance.arm` setting stays `baseline` unless you change it.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.45.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.44.0

The memory library moves to agent-mem 0.30.0. No memory home or sync format floor is raised automatically; coordinate any later floor change across every installation sharing the home. Sandboxed commands get writable Bun and npm caches when the caller has not set their paths. Ready reserved backlog work can now be pulled automatically when it becomes eligible.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.44.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.43.0

The memory library moves to agent-mem 0.29.0, which stops a hub memory sync from holding the daemon for minutes. If you turned the periodic sync off while waiting for that fix, turn it back on with `ahub settings set memory.sync_interval_min 10 --now` (the key now applies without a restart), or delete the `memory` block you added to `.agenthub/config.local.json`. Each memory profile rebuilds its index once on first open, so the first memory call after the upgrade can be slower on a large home; a 0.42.0 hub keeps its own index file and can still share the home. `ahub upgrade --all-stopped --to 0.43.0` retargets every stopped project without starting its hub. Nothing else changes until you use it.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.43.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.42.0

Agent sessions (Claude, Codex and the other managed peers) can now run `ahub memory` changes themselves: `forget`, `promote`, `demote`, `supersede`, `rebuild`, `sync`, `import`, `dedupe`, `decay` and `declined`. amem records each change under the agent's peer id, not under you. `graph`, `confirm`, `reject` and `profile-check` stay yours (from 0.72.0 an agent can run `profile-check` for its own running hub). The memory library moves to agent-mem 0.28.0. Your memory home and sync format are unchanged, so a 0.41.0 hub can keep sharing it, and no floor is raised until you choose to.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.42.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.41.0

Nothing changes until you use something new. The hub now pins agent-mem 0.27.1: `ahub memory search` groups hits from the same task (`--ungrouped` lists each one), the session preface orders long-term notes by observed use (`memory.preface_unused_after`, default 20, 0 keeps the store order), and `hub_checkpoint` accepts optional `done`, `in_progress`, `next`, `verified_by` and `traps` fields. GitHub milestone import stays the person's.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.41.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.40.0

This release requires Bun 1.4.4 or newer. It adds roadmap milestones and
bottom-up placement, updates the status and help presentation, and prepares
dependencies for accepted Pi task worktrees. The exact agent-mem dependency is
0.26.3. Pi's sandbox listener policy remains unchanged.

CI readbacks now select the uniquely newest run when same-name check rows have
unambiguous workflow and start-time evidence. Cancelled and draft-deferred
checks stay pending in the CI watcher while it waits for a replacement run.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.40.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.39.0

Reviewers are now admitted by quota: `review.gate` defaults to 0.8 and `review.unknown_quota` to `skip`, so a reviewer whose account usage is at or above 80%, or unknown, is skipped and the task takes the existing fallback, and `review.max_minutes` (default 20) caps each native review. To admit unknown readings run `ahub settings set review.unknown_quota pass`, or turn the floor off with `ahub settings set review.gate off`, from a person terminal ([reviewer quota admission](operations.md#reviewer-quota-accounting-and-review-caps-1446), #1446, #1467). The conductor must run interactively: a project whose `roles` give `conductor` to kimi, qwen, local or agy, or to a peer that starts headless, loses that role on upgrade with a notice naming the fix, and the person conducts from `ahub console` meanwhile; `ahub doctor` gains a `roles` row and a `shared config` row, which warns with the fixing command when `.agenthub/config.json` is not committed although the AGENTS.md block points at it (#1408, #1411). The `@staix/agent-mem` pin moves from 0.24.0 to 0.26.0: the curated index moves to `index-v4.db` and non-Claude Records spool as `hook-v4-`, which a 0.38.0 hub sharing the home leaves pending, so upgrade every hub and `amem` CLI sharing a home together, and raise its curated format floor to 0.25.0 (needed only for `preference` notes) after that. Nothing else changes until you use it: `ahub init --conductor|--planner|--reviewer` and `--track-config`, `ahub roles`, `ahub sdlc audit`, `[security]` paths in `sdlc.toml` and `ahub sdlc configure` ([roles](roles.md#choosing-who-conducts-plans-and-reviews), [lifecycle](sdlc.md)). N-1 is published 0.38.0 and control remains 16 through 17.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.39.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.38.0

After the upgrade, a command the hub prints for you (a held delivery in `ahub status`, `ahub queue show`, the hold notice) runs as printed, with the project directory, revision, action and reason filled in. `ahub doctor` shows a `hub instructions` warning when the project's AGENTS.md block is older than this release: run `ahub init --dry-run` to preview and `ahub init --yes` to refresh it, then commit AGENTS.md. Guidance probe receipts (`ahub guidance probe receipts`) change nothing until you use them.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.38.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.37.0

The `@staix/agent-mem` pin moves to 0.24.0, whose storage formats equal 0.23.1's (#1396). Raise a shared home's curated format floor to 0.24.0 only after every hub sharing that home runs 0.37.0. The Orca, Herdr and Claude Code companions are no longer in this package: install them from STAIxBWLB/ahub-orca, STAIxBWLB/ahub-herdr and STAIxBWLB/ahub-claude, which read ahub only through the companion CLI contract v1 (#1387, #1392). The replaced routing modules and their Apache notice are gone; routes, `stage` compatibility and route events behave as before (#1393). `ahub console` now shows the daemon, console, global CLI and Claude plugin versions, and an AHUB column per peer (#1386). Nothing else changes until you use it: `ahub sdlc authorize-release` can read a committed version source for a project without `package.json` (#1383), and `ahub guidance probe register|start|show|cancel` records a private probe declaration whose lifecycle runs only with test fixtures; production has no probe runner (#1391, #1395). N-1 is published 0.36.0 and control remains 16 through 17.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.37.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.36.0

The `@staix/agent-mem` pin stays at 0.23.1. In SDLC `advise` or `enforce`, a repository other than `STAIxBWLB/agent-hub` with no configured required checks now reports `required checks unknown` for review readiness and CI watches instead of assuming the native `seeded guards` floor (#1344): set `required_checks` in `.agenthub/sdlc.toml` (`ahub settings edit sdlc.toml`) and restart the hub ([required checks](sdlc.md#required-checks-at-initialization)). After a hub deny, Qwen's dual-output TUI keeps later input fenced until a new personal turn completes in the Qwen terminal or a verified fresh generation starts, and reports offline after 30 s ([Qwen TUI](operations.md#qwens-own-tui-driven-through-dual-output-286-part-3), #1371). `hub_inbox` can also show an agent its own held messages as a read-only view that settles nothing (#1359). Newly verified agent versions: Claude Code 2.1.322 as the headless implementer (#1377), the Qwen dual-output TUI on 0.27.0 and 0.27.1 (#1364, #1378) and Qwen basic ACP on 0.27.0 (#1355); the headless `qwen` ACP entry still refuses 0.27.1. Before saving a machine research default with `ahub setup --research` or `--no-research` (#1347), upgrade every hub and CLI on the machine: a version before 0.36 treats the whole `~/.agenthub/defaults.json` as untrusted, so its machine autonomy preset falls back to off ([research records](operations.md#research-records)). Nothing else changes until you use it: `supervision.mode` (machine-local, off by default) stores bounded supervision proposals in `shadow` and also shows them in the console inbox in `advisory`, where only an explicit accept or dismiss acts ([supervision proposals](operations.md#supervision-proposals), #1362, #1368); `ahub guidance create|list|show|withdraw` records advisory role variants on a task (#1363, #1367, #1376); `ahub lineage show|link` reads bounded execution lineage and admits declared references ([execution lineage](operations.md#execution-lineage-1220-t2), #1341, #1358); a `stage` route with `classifier = "decision"` asks adec only inside its ambiguity band, off or shadow only (#1370, #1373); `ahub sdlc adopt-merge <task> --pr <n>` settles a task whose PR was merged outside the hub (#1348); `ahub init` in `advise` or `enforce` proposes the repository's required checks (#1344) and takes `--research`/`--no-research` (#1347); an explicitly superseding task can carry unchanged spec consent (#1361); and the optional Claude Code companion stays fixture-only with manual session-only placement (#1349, #1365, #1369). N-1 is published 0.35.0 and control remains 16 through 17.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.36.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.35.0

The hub now exact-pins `@staix/agent-mem` 0.23.1 (0.34.x pinned 0.22.1), and managed headless peers (Codex, headless Kimi, Qwen, Jcode, Pi, `local`) start saving compact `amem:` Record lines from their final answers; the hub strips those lines from shared replies (#1320). Upgrade every hub, global `amem` CLI and native amem hook that shares a memory home together: a 0.22.1 hook drain silently discards Record format-3 spool entries, and 0.22.1 refuses the `records` key even when false. To turn Records off, set `records: false` in the amem configuration only after every install is upgraded ([agent-authored records](operations.md#agent-authored-records)). Machine memory sync now supplies amem's placement attestation on every pass (#1173); a refused writer shows as cause `writer` in `ahub status` and the dashboard, with the next step. The budget gate default is 0.99 instead of 0.9 (#1292), but a project whose tracked `.agenthub/config.json` has `"gate": 0.9` from an older `ahub init` keeps 0.9 until you remove that key or run `ahub settings set budget.gate <value>`. On Kimi 2.5.2, `ahub kimi` installs a launch-scoped plugin so turns you start in its TUI leave results (#1282), and `ahub agy` turns off agy's self-update for the run (#1286). Nothing else changes until you use it: `ahub model set|clear|list` (person only) selects a supported peer's next-turn model (#1321), peers can post bounded visuals with `hub_visual` (#1315), and `ahub research export --dataset <dir>` writes per-project research datasets (#1290). N-1 is published 0.34.1 and control remains 16 through 17.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.35.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.34.1

`ahub upgrade` reads npm 12's `npm view --json` output again; with npm 12, 0.34.0 and earlier refused both the default target and `--to`. Update the global CLI to 0.34.1 first, either `bun add -g @staix/agent-hub@0.34.1` or, if you installed with dotfiles, `dot ai family install ahub --version 0.34.1`; then run `ahub upgrade` in each project. If you must run an older CLI's upgrade on npm 12, put npm 11 first on PATH for that run (`npm i --prefix ~/.cache/npm11 npm@11`, then `PATH="$HOME/.cache/npm11/node_modules/.bin:$PATH" ahub upgrade`). Nothing else changes.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.34.1` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.34.0

After an Orca restart, `ahub upgrade` no longer stops at panes that are orphaned but still connected: the plan screen offers `[t]` to reattach exactly the panes it verified (each Orca call bounded by 5 s), and the blocker names the refresh key. `ahub setup` now writes the stable install path of a symlinked CLI (for example a dotfiles-managed `~/.local/bin/ahub`) into the marketplace and the Claude profile hook instead of a versioned one, replaces a stale managed hook in place, and a refused marketplace replacement names every blocking row and the next step; `ahub doctor` checks the profile hook of each Claude home it can see. If you installed with dotfiles, follow [Installed with dotfiles](#installed-with-dotfiles) instead of `bun add -g`. Nothing else changes until you use it; N-1 is published 0.33.0 and control remains 16 through 17.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.34.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.33.0

Rooms now show refused-frame counts, outbox depth/ages and a closed link cause with a recovery step. Store-open failures retry, receive-only work wakes after journal recovery, and selective traffic no longer produces false sequence-gap notices. For a rolling room upgrade, update the broker first, then every member, then reconnect: 0.33.0 person-inbox (`user@label`) and invocation sends to a released 0.32.0 member, or through a released 0.32.0 broker are refused before effects with the upgrade step; plain chat keeps working. Use the matching CLI for the new diagnostics: 0.32.0 `ahub room status` drops the new fields, including in its JSON output, while `ahub status --json` passes raw daemon fields through.

Orca recovery now recognizes its gone-terminal codes. The compat policy adds exactly Claude headless implementer 2.1.319, Kimi reviewer 2.5.1 and Qwen ACP 0.26.8 based on their model-free receipts. Codex reviewer 0.167.0 remains unverified after an unknown tool-call outcome, and Qwen dual-output remains at 0.26.1. These entries do not install agent CLIs or prove real-account/model behavior. N-1 is published 0.32.0 and control remains 16 through 17.

This hub pins agent-mem 0.22.1 while 0.32.0 pins 0.21.0. Placement is opt-in; inactive homes behave as before, and the common formats and `INDEX_VERSION` are unchanged. The person-only activation preview is available, but activation alone does not enable this hub's automatic v3 sync: fresh host `placementAttestation` integration remains #1173. Shared-home activation and writer renewal are separate person operations; upgrading the hub performs neither. See [memory integration](memory.md#automatic-sync-health-1173).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.33.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.32.0

Rooms on an ephemeral-capable broker now refresh signed presence every 30 seconds; three missed periods display advisory unknown without changing sending authority. A graceful stop attempts a signed offline snapshot within two seconds. Epoch-changing room commands list sealed outstanding delivery IDs before confirmation and immediately hold old-epoch work with the named cause. Upgrade the global CLI and plugin with the step below to see the new previews and advisory status: a 0.31.0 CLI ignores those additive fields, even in JSON. A broker without ephemeral support keeps state-change publication and reports liveness untracked, with no periodic aging. Protocol 16 through 17 and room v1 shapes remain; the N-1 baseline is published 0.31.0, with the same agent-mem 0.21.0 pin.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.32.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.31.0

The control protocol stays at 16 through 17 and hub.db keeps schema version 2, but this release adds the nullable `deliveries.failure_cause` diagnostic column. N-1 recovery ignores the extra snapshot key, and older rows without it remain unknown. The exact `@staix/agent-mem` pin moves from 0.20.1 to 0.21.0; upgrading does not activate placement or migrate a memory home. `ahub memory declined` now lists complete bounded physical IDs and safe rule categories when inspection succeeds. Automatic v3 sync remains unsupported until agent-mem#281 provides activation and fresh host attestation. The [N-1 statement](../CHANGELOG.md) distinguishes the hub 0.30.0 fixture from agent-mem's own 0.20.3 compatibility proof.

Two defaults are new. An accepted channel delivery that is never confirmed moves to needs-review after 10 minutes (`bus.accepted_settle_ms`). A Claude session that only inherits `AGENTHUB_CHANNEL=1`, without the native channel launch, attaches tools-only and reads its messages with `hub_inbox`; `ahub status` names the mode. A 0.30.0 hub sending a handoff here is refused when the spec issue already has an open task, until it is upgraded and passes `--duplicate-ok`.

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.31.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.30.0

The hub now exact-pins `@staix/agent-mem` 0.20.1 (#1136). A setup receipt written by 0.20.1 can be v2, which 0.20.0 refuses to apply or undo; undo a setup with the release that wrote it.

Nothing else changes until you use something new. `ahub worktrees` lists the project's live and settled worktrees (settled: its PR merged or closed with no newer work, or quiet for `worktrees.quiet_days`, default 7), and `ahub worktrees tidy` previews which settled ones are safe to remove, with the reasons for each refused row; only you remove them, with `ahub worktrees tidy --confirm <fingerprint>` in your own terminal, which runs `git worktree remove` and `git branch -d` and never forces (#1057). The dashboard's Agents panel gets a Worktrees section with Park, Pin and "Refresh PR states", and an inbox alert fires above `worktrees.alert_over` (default 10). Pi and the local worker name their own session with `hub_set_title`; `ahub title <peer> <text...>` or the console's `t` editor replaces the name (#1157). A plan's `sources` must now name registered `src:<16 hex>` ids (`ahub source list`), or the proposal or acceptance is refused (#1151). Run agy with `AGY_CLI_DISABLE_AUTO_UPDATE=1`: without it agy replaced its own binary during a launch (#1140).

`ahub upgrade` does not update the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.30.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon.

## Upgrading to 0.29.0

Upgrade every `amem` that shares your memory home together with the hub: the hub now exact-pins `@staix/agent-mem` 0.20.0, and an `amem` 0.19.0 hook or CLI cannot drain 0.20.0's new hook spool records and can retire them after seven days (#1131). Formats, shards, candidates and indexes are unchanged.

A hub-sandboxed peer (Pi, the local worker) can no longer commit, branch, tag, stash, switch, merge, rebase or reset, nor `git add` in a linked worktree: the sandbox refuses writes to refs, HEAD, packed-refs and worktree admin files (#1123). Instead the hub makes a task worktree for its write work (`implement`, `bulk_edit`) at accept and commits and pushes it at `hub_task_done` (#1115, #1129). Where the hub cannot make one (no git repository, no first commit, or a repository config that names a helper, filter or include), that work is not offered to Pi or the local worker, and an assignment to them is refused with the cause; run `git init` and make a first commit, or give the work to Claude, Codex or Kimi.

`ahub status --full` shows control-write timing counters, and a slow control write or a blocked event loop leaves a metadata-only record in `hub.log` (#1126). Set `AHUB_CONTROL_WRITE_TIMING=1` for client-side timing on stderr.

## Upgrading to 0.28.0

`ahub init` now takes flags for the main project settings (#1100, #1107): `--agents <a,b,...|none>`, `--sdlc off|advise|enforce`, `--coordination advisory|turn-free`, `--memory`/`--no-memory`, `--snapshots`/`--no-snapshots`, `--pi`/`--no-pi`, `--specs`/`--no-specs`, `--spec-review off|report|require` and, for a new project only, `--autonomy inherit|off`. On an existing project only a flag you give changes anything, `--dry-run` shows each change as old -> new, and an invalid value is refused with the allowed values. Run at a terminal on a new project with none of these flags and no `--yes`, `ahub init` asks each setting with its default in brackets and shows the plan before it writes anything; `--yes` takes the defaults, and a pipe, a peer or `--dry-run` is never asked (#1110). Design specs are new and on by default (#1097, #1102, #1107). A design spec is a Markdown file with `id` and `type` frontmatter. `ahub specs list|check|covers` reads the specs and checks their links and freshness without a daemon, agents get the read-only `hub_specs`, and `ahub status` adds a specs line when the project has specs. `ahub specs stamp` is your own record, made at a terminal, that you reviewed a spec against HEAD (see [design spec inspection](operations.md#design-spec-inspection)). The next `ahub init` in an existing project adds an `AGENT_HUB_SPECS` block to `AGENTS.md` unless the project set `specs.enabled` to false; `ahub init --no-specs` turns specs off and removes the block.

Agents now read the task board in pages: `hub_task_list` returns 50 compact rows by default with a `next` cursor, and `ids` or `detail: true` give full rows (#1083); `ahub board` from your terminal is unchanged. A task can declare `needs_network` or `needs_worktree` (`ahub task propose --needs-network|--needs-worktree`), and such work is no longer offered to a peer that cannot meet the need, such as a sandboxed Pi or local worker (#1081). An urgent task can take back offers its owner never accepted when they are all that fill its WIP limit (#1080). When the reply to a `hub_task_propose` or `hub_review` is lost, the call reports `outcome: unknown` with a `request_id` to reuse, so a retry does not file a duplicate (#1078). A busy agent can settle its own `needs_review` delivery with `hub_delivery_resolve`, and `hub_inbox` reads new messages queued behind a held one (#1079). `ahub queue discard --peer <id>` without `--state` now also clears the peer's unsettled failed deliveries, `--state failed` names failed deliveries alone, and `ahub queue list` hides rows a resolution already settled unless `--all` (#1103). Crash-recovery notices in `ahub status` clear once their condition is gone (#1082), and a start refused during a recovery hold says why and what to run (#1104). A backlog card with a planned start is not offered before that date (#1092). Agents the hub starts no longer inherit the Orca pane's routing (#1094), and their Orca terminals open in the project root's worktree (#1105). A Jcode session that recovery restarted headless gets its TUI back with `ahub stop jcode`, then `ahub jcode` (#1093). `ahub setup` keeps plugin rows it did not install (#1073, #1074). The reviewer checklist in the shipped profiles now asks that error messages state the cause and the next step; a profile override or a pack replaces that checklist and does not get the new item (#1109). Codex 0.166.0 is now a verified reviewer version (#1071), and the hub exact-pins `@staix/agent-mem` 0.19.0, which shares its index and hook records with 0.18.0 (#1072). As for 0.27.0, update the global CLI and the plugin yourself afterwards with `bun add -g @staix/agent-hub@0.28.0`, then `ahub setup`, and restart Claude sessions so they load the 0.28.0 plugin, which adds `hub_specs` and `hub_delivery_resolve`.

## Upgrading to 0.27.0

Nothing changes until you use something new. Release consent can now come from your explicit instruction to the conductor: say in its own session which release to ship (for example "release 0.27.0"), and the configured conductor runs `ahub sdlc authorize-release <version>` for you, under the same admission as `sdlc merge`; you can still run it yourself. The approval keeps every binding it had (exact commit, version, origin and fresh docs; a restart revokes it), its record names who ran it, and a hub message, task text, review note, file or another peer's relay never counts as the instruction (#1063, #1066). Research experiments gain a read and a write: `ahub study experiments` and `hub_experiment_show` read a campaign's attempts, one attempt or one comparison (#602), and an owner records protocols, plans, attempts, events and receipts with `hub_experiment_record`, refused during a private turn (#615). Concurrent starts of one project no longer fail on a `runtime.json` replaced while it was being read (#616). As for 0.26.0, update the global CLI and the plugin yourself afterwards: `bun add -g @staix/agent-hub@0.27.0`, then `ahub setup`.

## Upgrading to 0.26.0

`ahub upgrade` now upgrades one project: the one in the current directory, or the one `--project <path|id>` names; other projects keep their running version (#1039, #1045). From a 0.25.0 CLI, run it in the project directory, since 0.25.0 refuses `--project` for upgrade; it hands over to the 0.26.0 coordinator as before. It no longer updates the global CLI or the shared Claude plugin: run `bun add -g @staix/agent-hub@0.26.0` and then `ahub setup` yourself, and `ahub doctor` warns while either is older than a running daemon. The daemon speaks control protocol 17 and still accepts 16, so a 0.25.0 plugin keeps connecting. Each project keeps its verified runtime across stop and start; start it with a 0.26.0 or later CLI, because an older CLI ignores that record (#1052). A daemon refuses a `hub.db` in a newer format and names the version it needs. `ahub up` now also starts `claude` and `codex` (see [First session](#first-session)): `ahub setup` asks once which agents (`--agents <a,b>`, `none` for no agent), `ahub settings set start.agents <a,b>` changes one project, and `ahub up --no-agents` skips them for one run; a restart, recovery or upgrade relaunch starts none (#1046). An owner can re-file `hub_task_done` on an approved, unmerged task with a new head, which sends it back to review, and a reviewer can withdraw an approval with `changes_requested` (#1049). Signed external runner receipts for research attempts are opt-in: the person registers a runner under `research.runners` in untracked `.agenthub/config.local.json` (#1050). Restart Claude sessions so they load the 0.26.0 plugin.

## Upgrading to 0.25.0

Nothing changes until you use something new. `ahub setup` now also registers agent-hub as a plugin of the family console ([agent-console](https://github.com/STAIxBWLB/agent-console), `acon ui`): it writes `~/.agenthub/console/plugins/ahub.json` with the sha256 of the installed `@staix/agent-hub/ui-plugin` module, so acon shows the dashboard's views as panels for every running project, lists pending approvals (Allow once / Deny) and in-review tasks whose reviewer is you in its inbox, and asks you to confirm every outward or destructive action first (#935, #1032). The same plugin feeds acon's Space view from the dashboard's office model: peers are actors, the board columns are zones and task links and recent messages are links, with labels and states only, never bodies, details or approval titles (#1012, #1033). acon refuses a module that changed after setup, so run `ahub setup` again after this and every later upgrade. The hub exact-pins `@staix/agent-mem` 0.18.0 (was 0.15.0); since agent-mem 0.16.0 every amem writer on one memory home, hub pins included, must run 0.16.0 or later, because an older drain deletes hook-spool records a newer one staged without reading them, so upgrade the hub together with a global `amem` of 0.16.0 or later (#1035, #1042). `ahub doctor` now reads its `memory capture: codex` and `memory capture: kimi` rows from that `amem` (`amem setup <tool> --json`, a preview that writes nothing) instead of `dot ai memory status`, and names `amem setup <tool> --apply` when setup is pending (#1025). Research campaigns are new and start only when you draft one: `ahub study draft` stores a contract (question, scope, sources, units and a stop policy) as a draft, a configured planner may draft and revise it with `hub_study_draft` and `hub_study_revise`, only your `ahub study approve` creates the unit tasks as Backlog cards for the planner to offer, unit owners record their evidence with `hub_study_handoff`, and `ahub study show` reports coverage per unit, budget support and why dispatch is held; `ahub study approve-protocol` approves one exact experiment protocol hash (#1024, #1027, #1028, #1029, #1031, #1041; see [research campaigns](operations.md#research-campaigns-ahub-study-930)). While campaign or experiment records exist, a restart, upgrade or recovery onto an older release is refused. A schedule in `config.local.json` can now take a five-field `cron` expression with an optional IANA `tz` instead of `every`; while one does, a restart or recovery onto an older release is refused (#1022; see [calendar schedules](operations.md#calendar-schedules-cron-and-tz-1017)). An owner can now re-file `hub_task_done` during review with a different full commit SHA, and the reviewer gets a fresh request for the new head (#1021). Work that belongs to another project that runs agent-hub on this machine can now go onto that project's board: `ahub task handoff --project <root|id> <title...>` (you) or `hub_task_handoff` (a planner or the conductor) files it there as an ownerless proposal when that hub is running and has the `task_handoff` feature, and `ahub board --handoffs` and the requesting agent learn each state change it reaches (#1030, #1043; see [handing work to another project](operations.md#handing-work-to-another-project-604-agent-hub1030)); while a handoff record exists, a restart, upgrade or recovery onto an older release is refused. A connection that names a peer but is not that peer's current Claude session, such as a plugin that inherited another project's hub, now joins as a distinct `<peer>~<id>` sender that can send and read but holds none of that peer's roles, and every message and attach in `events.jsonl` records the sending connection; nothing that connected before is refused, this tells sessions apart without authenticating them, and while an unsettled delivery holds such a session's message, a restart, upgrade or recovery onto an older release is refused (#1036, #1037). Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.25.0 plugin.

## Upgrading to 0.24.0

Nothing changes until you opt in. `ahub autonomy on` (person only, from a terminal) previews the shipped autonomy preset for this project and applies it with one confirmation: task auto-pull and sweep switches, permission and start defaults, and `action_policy.floor: true`. `--all-projects` applies it to every registered project. `ahub autonomy status [--json]` reports each peer's effective mode, where the floor is enforced and the Claude homes. `ahub autonomy off` removes the preset keys, including hand-set values of those keys, and the retained consent (#1009, #1010; see [project autonomy](operations.md#project-autonomy-one-preset-and-one-confirmation-999-t1)). `on` also writes the machine default `~/.agenthub/defaults.json` (owner-only, 0600), which a newly initialized project inherits; `off` disables it (see [machine autonomy](operations.md#machine-autonomy-and-claude-homes-999-t2)).

The floor is off by default and set only in untracked `config.local.json`. It lets a push of a literal non-default branch to `origin`, and `gh pr create|comment|review|merge` in the project's own repository, run without asking. Force pushes, default-branch and tag pushes, releases, package publishes and anything the classifier cannot decide still ask. Where the hub does not see a call first, `ahub autonomy status` says the floor is not enforced there (#1007, #1011; see [floor policy](operations.md#floor-policy-ordinary-development-work-does-not-ask-999-t3)). While the preset, retained consent or the floor is set, a restart, upgrade or recovery onto an older release is refused; turn autonomy off first.

`ahub setup` now covers every Claude configuration home in use (`CLAUDE_CONFIG_DIR`, the default home and the homes of live registered Claude launches). After one confirmation it installs a project-neutral PreToolUse hook beside the plugin and leaves unrelated hooks and `statusLine` alone (#1010). The hub exact-pins `@staix/agent-mem` 0.15.0, which changes only the `amem` CLI, so memory homes are unchanged (#1015). Claude Code 2.1.316 joins the verified headless implementer versions; 2.1.315 stays unverified (#1014). Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.24.0 plugin.

## Upgrading to 0.23.1

The hub now exact-pins `@staix/agent-mem` 0.14.0, with no storage change for the hub. amem 0.14.0 adds an opt-in v2 public prune view (`amem migrate --public-prune-view`) that 0.13.0 and earlier readers refuse once it is activated: before a person activates it, upgrade every hub that shares the memory home to 0.23.1 or later (which bundles amem 0.14.0) and every global `amem` CLI to 0.14.0. Claude Code 2.1.314 joins the verified headless implementer versions (#996), Kimi Code 2.4.1 the fresh reviewer versions and Qwen Code 0.26.4 the ACP versions (#1002); the Qwen dual-output TUI stays on 0.26.1 and Codex 0.166.0 stays unverified (#997).

## Upgrading to 0.23.0

Nothing changes until you set something. Thirteen more operational numbers became settings in `config.local.json`, each keeping its old value when unset: three `adapter_timing.*` (at the next Kimi, ACP or Jcode launch, #982), four `model_relay.*` and `inference.backoff_min` (at the next daemon restart, #984) and five `console.*` (at the next console launch, #987). Capability sharing is new and opt-in. `ahub capabilities` (person only) lists the skills an attached Kimi 2.3.2, Qwen 0.26.1 or Codex 0.166.0 offers; nothing is offered to other agents until you pin an entry's digest under `invocation.share` in `.agenthub/config.local.json` (#985). Agents then call a shared `read` capability with `hub_invoke`. A `write` or `external` one needs an open task of the caller and your allow-once approval on every call, and one with no class is never invoked (#986, #991; see [invoking a shared capability](operations.md#invoking-a-shared-capability-445-c2c3)). Across a room, only a read capability both persons pinned crosses (#992). `ahub init --profile writing-pack|analysis|ops` applies the new shipped domain packs (#993). The `@staix/agent-mem` pin stays 0.13.0. Upgrade running hubs with `ahub upgrade` (an older hub refuses `hub_invoke`) and restart Claude sessions so they load the 0.23.0 plugin.

## Upgrading to 0.22.0

Nothing changes until you set something. Ten operational numbers became settings: five bus and delivery limits (`bus.*`, #975) and five upgrade-recovery waits (`recovery.*`, #979). Unset, each keeps the value it had. `ahub learn list|accept|reject` (#514b, person only) is your verdict on the recurring-unmet-criterion cards. The macOS PTY bridge no longer hangs under load or outlives its caller (#560). The `@staix/agent-mem` pin stays 0.13.0. Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.22.0 plugin.

## Upgrading to 0.21.0

The configured conductor may now run more operational commands from its own shell (#933): `board import`, `intake approve`, `schedule run|pause|resume`, `research backfill`, `bench run`, `source add`, `goal link`, `task unassign`, starting Jcode, and `settings set tasks.escalate_after`; the hub rechecks the role and records each run. Trust, money, attribution and interactive terminals stay the person's: `permission`, `agents trust`, `role assign`, budget changes, `--as-user`, `pet --window`, `watch`, `recovery reattach`, memory changes and every goal change except `link`. Any agent may `task label` and `task role` a task it owns and list `ahub deliverables` for the tasks it can see. A conductor's `restart --yes`, `upgrade --yes --to <exact-version>` and `recovery resume|abort` need a source-issued continuation bound to that project, and a handoff to a newer release's coordinator stays the person's (#900; see [conductor operations](operations.md#conductor-operations-812-t2-933-900)). `ahub sdlc merge` and the conductor's `ahub doctor --orphans --kill` now print readable output: a script that parses them passes `--json`, which prints what they printed before (#899). `ahub down` stops the hub like `ahub kill`. New and opt-in: `ahub source add|list` (#508), machine-local `schedules` and `folder_triggers` with `ahub schedule` (#512), `ahub intake` draft backlog cards (#511), domain packs with `ahub init --profile <pack>` (#513a), `local.web_fetch` and `local.doc_read` for the on-prem worker (#515), queue backpressure and context headroom admission for new work (#800, #802), and person-only rooms between machines through `ahub broker` and `ahub room` (#446; see [outbound room membership](operations.md#outbound-room-membership-446-x3)). `ahub turns` and `ahub undo` name a dirty git submodule instead of hiding it (#798). A `hub_send` whose `to` is one peer id given as a string now reaches only that peer instead of every peer, and any other malformed `to` is refused before anything is sent (#963). The hub now exact-pins `@staix/agent-mem` 0.13.0, with no storage change for the hub. Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.21.0 plugin. Coming from 0.19.0 or older, the notes below apply too.

## Upgrading to 0.20.0

The hub now exact-pins `@staix/agent-mem` 0.11.0. Every `amem` that shares a memory home must run 0.11.0 or later to keep consolidation review receipts, so upgrade a global `amem` CLI too. When `hub_task_done` leaves a review whose exact-head CI is not yet green, the hub watches that PR head once a minute for up to 45 minutes and tells the owner and the reviewer once with a `ci_completed:` task notice; no peer turn waits for CI (#785). The new `tasks.auto_pull` setting is opt-in and off by default, and a committed config cannot turn it on: set it in `.agenthub/config.local.json` or a settings session, and when a peer's planner slot frees the hub pulls the top backlog card explicitly reserved for that peer (#785; see [the planner](operations.md#the-planner-455)). The local worker and Pi sandbox now lets a command add only new loose objects to the shared git object store (#864): `git gc`, `repack`, `fetch` and `maintenance` no longer run inside it, so run them yourself in a terminal. A task's host-observed branch binding no longer turns a running check result into "check finished late" (#880). Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.20.0 plugin. Coming from 0.18.0 or older, the notes below apply too.

## Upgrading to 0.19.0

Pi is now a gated CLI (#843): `ahub agents` lists it, 1.4.0 is the verified version, and any other version is refused at every launch path with the exact `ahub agents trust pi <version>` command. If your Pi is not 1.4.0, trust that version (person only) or install 1.4.0 before Pi work resumes. At hub start and once a day the hub reads each gated CLI's installed version without network, tells the planner once per id and version that is not verified, and `ahub status` shows an `agent CLI drift` line until it is (#843). Newly verified: agy 1.4.7, Jcode 0.99.1, headless Qwen 0.26.1, the Kimi fresh reviewer 2.3.2 and the headless Claude implementer 2.1.310. In `ask-when-needed`, a headless Claude implementer now runs proven read-only shell commands and a closed set of task commands (`scripts/check.sh --changed`, `bun run build`, `bun test <test files>`, `git add|commit`, `git push` and `gh pr view|checks|create` on the task's bound branch) through a host-owned wrapper with single-use tickets; check, test and build run in the local worker's sandbox, any other command and any call in an enabled always-ask class still ask, and an older plugin keeps asking (#845; see [additional headless peer instances](operations.md#additional-headless-peer-instances)). It may also name its model with `"model"` on its declaration in untracked `config.local.json`, applied at the next hub daemon restart (#844). The fresh Codex and Kimi reviewers now declare review scope `code`: they review code only, a `changes_requested` with no open structured finding is recorded as evidence-only and does not count toward escalation, `ahub status` shows `review scope` on each reviewer row, and `"review_scope"` on the instance in `config.local.json` overrides it (#852). Planners get one `Planner work ready:` notice when a write frees WIP capacity or makes backlog work ready; nothing is pulled for them (#785). The remote check runner installs dependencies once per lockfile key into a read-only volume and refuses a commit whose `package.json` declares an install lifecycle script (#793). A conductor operation whose hub connection or authorization handshake is unavailable now says so instead of reporting a role refusal (#812). The hub sandbox also protects a linked worktree's submodule git dirs and `config.worktree`, and refuses writes under a modules root outside a discovered git dir (task 518, #865). A Qwen TUI background-task notice no longer ends a hub turn as uncertain (task 517). `@staix/agent-mem` is pinned at 0.10.0. Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.19.0 plugin. Coming from 0.17.0 or older, the notes below apply too.

## Upgrading to 0.18.0

The `ahub sdlc` read commands (`status`, `explain`, `queue`, `release`, `metrics`, `costs`, `authorize-release`) now print readable output by default, no longer a JSON document (#814). A script that parses their output must pass `--json`: it prints exactly what the command printed before. `sdlc export` stays JSON. `restart` and `upgrade` off a terminal (a pipe or `--dry-run`), `recovery status` and its results, `models setup|start`, `queue resolve` and `budget execution configure|disable` follow (#814): pass `--json` for the old document. `task show|cancel`, `backlog groom|return|plan|pin|split|undo|pull-ready` and `release list|show|new|plan|activate|freeze|ship|drop` follow (#814): pass `--json` for the hub tool's text. More commands follow in later releases.

Agents can now run the read-only `ahub` forms themselves (`doctor`, `projects`, `models status`, `recovery status`, `queue list`, `roster`, `settings` reads, `sdlc status|explain|queue|release`, `release show` and the `--dry-run` previews of `upgrade` and `restart`), and the configured conductor can run `stop`, `queue show|resolve|discard`, `task cancel`, `roster add|remove`, `logs`, `export`, `doctor --orphans --kill` and `settings set` on twelve live keys (#812). Nothing changes for a person's terminal. `sdlc.toml` gains `auto_merge` (`off` by default): set `dry-run` to see what the guarded merge and the one-per-verdict GitHub COMMENT review would do before setting `on` (#786). `review.same_family = "never"` keeps a same-family reviewer from being assigned (#820). In `ask-when-needed`, Pi and the local worker run proven bounded read-only shell commands without asking (#816). The isolated remote Docker check runner is opt-in through `checks.runner = "remote"` in the person's untracked `config.local.json` (#793). `@staix/agent-mem` is pinned at 0.8.0.

## Upgrading to 0.17.0

`ahub qwen --mode tui` runs Qwen Code's own TUI in your terminal, driven by the hub through its dual-output files (#286). It is opt-in: the hub never opens it by itself, `roster.qwen` stays off by default, and headless Qwen works as before. It needs Qwen Code 0.26.1 (a new `qwen-dual` compat entry; the headless entry is not widened), refuses an extra instance (`--as`) and refuses while a headless Qwen runs (`ahub stop qwen` first). It has two limits: a hub deny ends the turn without an answer (the delivery completes, so later messages still reach Qwen), and a stalled turn is never cancelled; the hub reports it and you press Esc in the Qwen terminal. `ahub stop qwen` does not end the TUI, and `ahub upgrade` and recovery do not restore it: end it in its terminal before you upgrade, then run `ahub qwen --mode tui` again, which resumes its session. The `codex-review` reviewer now approves exactly `hub_review` and `hub_task_show`, per tool: on Codex 0.164.0 `exec` refused every MCP tool call, so its reviews ended without a verdict (#783). A reviewer turn that still ends without a verdict leaves one screened `hub.log` line (exit code and the hub tools it called) and is offered on, or to you when you named that reviewer (task 453). A stale review request that the hub refuses at admission no longer marks the reviewer unavailable: a request whose binding changed is skipped, and one whose policy changed is rerouted as no verdict (#781). An unavailable reviewer slot no longer stops the agy TUI from reading its own task (#794). An `ahub recovery dispose --stop-and-archive` audit entry now keeps the error that blocked the upgrade as `cause` (#776). A task counts toward a recurring finding only where that finding was recorded open or accepted, so a fix-only record no longer files a "Review policy amendment" card (task 328), and a missing generation sync remote no longer logs a failure every sync interval (task 401). Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.17.0 plugin. Coming from 0.15.0 or older, the notes below apply too.

## Upgrading to 0.16.0

Always-ask now covers the local worker, Pi and Codex too (#636 slice 3): a local or Pi model tool call is classed before its permission mode, a `never-ask` grant, Pi's `Always allow` or `--unattended`, and a classed command approval request that Codex sends offers only allow-once, deny and the class budget. Unattended local or Pi work that publishes, installs or deletes now waits for you: answer it in the console, or change `action_policy` as in the 0.15.0 notes below. `ahub status` still lists Codex as not enforceable, because its native policy can run a command without sending a request, and Jcode as having no hub approval path. An approval whose command is cut or withheld (an ACP peer's private turn, for one) can only be denied, and a local `action_policy` that weakens the defaults is flagged on every status policy row. The classifier now reads the literal words around a shell expansion (`git push origin $B` asks) and takes the strictest class where the expansion can change it, while a `gh api graphql` call with one literal query no longer asks (#762, #756; see [security notes](security.md)). The hub no longer calls a claude-mem worker (agent-mem#13 P4): recall, briefs, `ahub ask` and the local worker's capture run in process on the exact-pinned `@staix/agent-mem` 0.7.0, `memory.worker_url` is ignored, `ahub doctor` reports the library, and `ahub ask --remember` and context checkpoints save pending candidates that only a person accepts; `ahub memory import claude-mem` stays the explicit way to copy old notes. The planner setting takes up to eight peers (`ahub settings set planner claude,codex`): each new task records one of them, only that planner or you change its planning, an agent's own plan is reviewed by another holder whenever one is online, and `ahub task assign <id> <peer> --role planner` moves it (#525-2; see [the planner](operations.md#the-planner-455)). Once a planner list is set or any task records a planner, `ahub upgrade` and recovery refuse a target release without `task_planners`, so the project cannot be moved back to 0.15.0 that way. `ahub deliverables [--task <id>] [--approved] [--check]` lists what each task delivered and a reviewer approved, and a dashboard card shows a `Deliverables n` chip (#509b). `ahub budget` prints each window's kind and source and says why a peer has no number (#285). The dashboard Memory view gains a Code neighbours toggle for a selected symbol, and `ahub doctor --stale-anchors` is a read-only report of memory symbol anchors at the current head (#684). The `codex-review` reviewer on Codex 0.164.0 no longer needs `ahub agents trust` (#757). Upgrade running hubs with `ahub upgrade` and restart Claude sessions so they load the 0.16.0 plugin. Coming from 0.14.0 or older, the notes below apply too.

## Upgrading to 0.15.0

Publish, external-write, destroy and install calls now ask a person (#636 slice 2): the Claude PreToolUse hook returns `ask` for such a call in every permission mode, `never-ask` included, and a hub-owned ACP peer such as Kimi in native `ask` mode never auto-approves one, not under `--unattended` either; it waits in the console and the dashboard as `Action approval (<classes>): <command>` and is denied when `approvals.timeout_s` passes. When a class budget is above one, the approval of a classed ACP call also offers `Allow <class> xN for this session`. Unattended work that publishes, installs or deletes now stops for you: answer it, or set `ahub settings set action_policy.enabled false` or `action_policy.budgets.<class> <n>` (the policy and its budgets live only in untracked `.agenthub/config.local.json`). `ahub status` names each peer where the hub cannot see the call before it runs: a Kimi in `yolo` or `auto`, a Claude session that has not run the hub's permission hook, an `--unattended` Claude launch, and Codex, Pi and the local worker until task 313 (see [always-ask action policy](operations.md#always-ask-action-policy-foundation-636)). A terminal Claude instance declared with `implementer` or `verifier` and its own `worktree` now owns write-class tasks once the daemon verifies its launch record and channel cwd; start it again with `ahub claude --as <id>` after the upgrade, because a launch recorded without its execution root attaches without isolation and gets no write task (#525-5). A headless Claude implementer can be declared in `.agenthub/config.local.json` (`"start_mode": "headless"`, roles `["implementer"]`, its own registered `worktree`, `permission_mode` `ask` or `ask-when-needed`; `never-ask` is refused): create and register the worktree first, then `ahub claude --as <id>` asks the hub to start it and returns. It keeps one session per task, and its writes and shell calls reach you as allow-once or deny requests in the console; no answer is a deny (#525-4; see [additional headless peer instances](operations.md#additional-headless-peer-instances)). `hub_task_done` and `hub_sdlc_record` take `deliverables: [{path, format, version?}]`: the hub hashes the files itself, a reviewer's approval is refused when a file changed since delivery, and `ahub task show` reports each file as `unchanged`, `changed`, `missing` or `unknown` (#509; see [deliverable records](sdlc.md#deliverable-records-509a)). A review request lists the task's recorded acceptance criteria by id, and an unmet item that starts with one (`AC2: what is missing`) is recorded on the verdict (#507). A peer that accepted or finished a task no longer reviews it; when no other reviewer is left, you review it, and `ahub route explain <id>` also prints the planner walk (#525-3). Instances, `review`, `snapshots.keep`, `approvals.timeout_s`, `context.gate` and the `sdlc.toml` `mode` and `required_checks` can be edited with `ahub settings edit`, the console Settings key `c` or the Structure group of an `ahub ui --settings` session: the hub validates, shows a diff and keeps a backup; a changed instance or `sdlc.toml` waits for a hub restart (console `R`), and keys that run code or locate secrets stay console only with their name typed (#689; see [structural configuration](operations.md#structural-configuration-from-the-console-and-the-dashboard-issue-689)). Kimi's token use is now counted from its session wire log, so a `budget.kimi_tokens_5h` you set pauses Kimi when it is reached (#285). `ahub backlog list` prints a table by rank; a script that read its output uses `--json` (task 399). A launcher that meets a busy hub retries for up to 15 s and prints `hub busy, retrying` once (#719). Upgrade running hubs with `ahub upgrade` before relying on deliverables: an older daemon drops them from a newer plugin's `hub_task_done` without a word. Restart Claude sessions so they load the 0.15.0 plugin, and if `ahub status` shows a fresh reviewer instance such as `codex-review` stopped after the upgrade, start it again with `ahub codex --as codex-review`. Coming from 0.13.0 or older, the notes below apply too.

## Upgrading to 0.14.0

At a terminal width `ahub board` now prints one line per task: the title is cut with `...`, dependencies move to an AFTER column, STAGE is the meter with a short next-step code (`intent: issue?`, `review: CI?`, `ready`) and a legend line explains them; `ahub board --full`, piped output without `COLUMNS` and `--json` keep the whole title and SDLC advice (#724). The dashboard's Agents view gains a Usage view under Usage budgets: lifetime totals, the last 14 UTC days of tokens per peer, the open pauses and recent limit events, and a task table in which a private task shows only as `#id [pii]` (#683 U4). A task sheet gains a Code group: the changed symbols marked `matching` or `unplanned` against the plan, the plan names nothing changed under as `untouched`, and a symbol opens the Memory tab on its node; a private task has no group (#684). `ahub sdlc metrics [--since <date>]` and the planner tool `hub_sdlc_metrics` (planner or person, read-only) report lead times, first-pass approval, rework rounds, stale-head re-reviews and stalls from board history, with `unknown` where the board cannot tell. An optional `[bands.<metric>]` table in `.agenthub/sdlc.toml` turns a breach into a hub notice, a read-only `triage` backlog task or a `plan` backlog card, once per episode, only while `mode` is `advise` or `enforce`, and never a GitHub issue (#481 S7; see [SDLC metrics and control bands](sdlc.md#sdlc-metrics-and-control-bands-481-s7)). In advise and enforce a task's issue identity is now linked when it is proposed or accepted, with no GitHub read; a title that names another repository (`agent-mem#13`) links only when `refs.repo` names it, and the propose result suggests setting it (#723). A fresh reviewer whose start fails now names a cause class (`version`, `binary`, `mcp_inventory`, `plugins_hooks_apps`, `sandbox_proof`, `credential_root`, `timeout` or `unknown`) on the `reviewer` line of `ahub status` and in `hub.log` (#722). A Claude channel instance in `.agenthub/config.local.json` may declare `implementer` or `verifier` and then needs its own `worktree`, while a planner or reviewer instance refuses one; the hub routes no code tasks to such an instance until #525-5, and a headless Claude instance stays reviewer-only. `planner` is refused on a pi, local or agy instance declaration and dropped, with a notice, from a `roles` entry for those kinds (#525-1; see [Roles per SDLC stage](operations.md#roles-per-sdlc-stage-525)). A planner pull of a reserved backlog task now assigns it to the reserved peer and offers it at once; when that peer is offline, off roster, paused, full or excluded, the pull is refused with the reason and no other peer takes it (#718). `ahub codex --as <id>` for a headless fresh reviewer instance starts it and returns (#720). Restart Claude sessions so they load the 0.14.0 plugin. Coming from 0.12.45 or older, the notes below apply too.

## Upgrading to 0.13.0

One version policy now gates the Codex and Kimi fresh reviewers, Jcode, agy and Qwen (#691): `ahub agents` lists each installed CLI with its version and verdict, a version outside the verified ones (or, for Jcode and agy, outside their compatible line) is refused with the trust command, and `ahub agents trust <id> <version>` accepts that exact version on this machine; only the person can run it, and the reviewers' isolation proofs still run. See [agent CLI versions](operations.md#agent-cli-versions). If you use Jcode, run `ahub jcode` once per project: the hub-owned `.jcode/mcp.json` entry no longer names a peer, `ahub status` and `ahub doctor` show the old entry as not ready until it is rewritten, and the hub admits Jcode's hub tools only from an owned launch (task 368). Extra Jcode instances, each with its own `jcode_home`, can be declared in `.agenthub/config.local.json` and started with `ahub jcode --as <id>` (#685; see [Jcode operations](operations.md#optional-jcode-peer)). Run `ahub init` once per project to refresh the hub block in `AGENTS.md`: it tells pull-only agents never to poll `hub_inbox` or CI on a timer and to run one heavy job per repository at a time (#681). `ahub usage` (with `limits` and `total`) and the console's Usage panel (`7`) show tokens per peer, task, issue, PR, release, day or model and the quota pause and reset history (#683); `ahub report --dogfood` prints a read-only scorecard (#687). In the console, `r` on a task in review now asks `a` (approve) or `c` (request changes, which needs a note) (#711), and a task's detail shows an overlaps block and, when ripwire 0.6.7 is on the daemon's PATH, its changed symbols, which the review brief lists too (#684). A pull-only peer now drains its queue up to 64 KiB per `hub_inbox` read, a queued delivery can be discarded while its peer is busy, and the person clears one peer's queue with `ahub queue discard --peer <id> --reason <text> --yes` (#713). `ahub sdlc authorize-release <version>` records the person's release approval, and `ahub init --release-guard` installs an optional tag pre-push guard (#481 S6; see [release approval](operations.md#release-approval-and-optional-tag-guard)). As announced since 0.12.x, `sdlc.workflow = "gsd-lite"` no longer loads and the `phase` receipt name is refused (#481): remove the setting and record a `criteria` checklist with `hub_sdlc_record`. Restart Claude sessions so they load the 0.13.0 plugin. Coming from 0.12.44 or older, the notes below apply too.

## Upgrading to 0.12.45

The dashboard is redesigned (#469): from 1024px a top bar and a left sidebar (a row of tabs below that), keys `1`-`7` switch views, `?` lists the keys and `Esc` closes a sheet; a task opens as a side sheet, and the plan, split, releases, delivery evidence and propose forms sit in a Plan sheet opened from the board toolbar. View names, ids and the view cookie are unchanged. A person can load a bundled ACP adapter module declared under `adapter_modules` (a `path` and its `sha256`) in untracked `.agenthub/config.local.json`: only the daemon imports it, at startup, so a changed declaration needs a restart; Settings and hub tools cannot write it, and a declaration in the shared `.agenthub/config.json` is ignored. A project that declares modules can be upgraded or recovered only between releases that advertise `external_adapter_modules`. See [Adding an AI tool](adding-an-ai-tool.md#5-external-adapter-modules-451-a4) (#451). `hub_review` and `ahub review ... --findings '<json>'` take structured findings, `max_nits` in `.agenthub/sdlc.toml` caps the nits per report (default 5), and in enforce an open Important finding refuses approval (#481 S3). Plans take optional `proof` and `risks`. In enforce, approval also needs every changed PR file covered by a literal `plan.paths` entry; otherwise amend the plan through `hub_task_accept` and call done again, or the person runs `ahub sdlc accept-departure <task> <head> <reason...>`, which lapses when the hub restarts (#481 S2). An unresolved review thread now settles only by resolution or a later reply from a GitHub user; any other author kind counts as a pending bot comment (#481). `ahub roster remove <peer>` also deletes the roster key of an instance no longer declared (task 225). When `ahub kimi` refuses a `kimi_cmd` with no TUI form, it now says the value is the running hub's, retained until `ahub settings reload` (#654). A Claude session no longer gets `hub_inbox` advice while a delivery hold refuses its pulls (task 221). A same-size rewrite of a large file within one filesystem timestamp tick is now told apart by its bytes (#428). Restart Claude sessions so they load the 0.12.45 plugin. Coming from 0.12.43 or older, the notes below apply too.

## Upgrading to 0.12.44

Run `ahub init` once per project to refresh the hub block in `AGENTS.md`: it tells agents in the agy TUI not to report the hub missing when no `hub_*` tool is listed on the first turn (#607). agy no longer shows Claude's context reading or Claude's transcript usage as its own (#624). When the hub itself starts Kimi or Qwen headless, it also opens `ahub watch <peer>` through its terminal provider; with no provider, or a failing one, the start still succeeds and reports the command to run (#286). When an `implement` or `bulk_edit` owner completes two turns in a row with no recorded writes or task-tool effects, the planner gets a notice, and a done report with no writes since acceptance says so in the review request; set `task_sweep.no_writes_turns` to change the count, or 0 to turn it off (#498). A declared agy extra instance is refused when the config loads, and Qwen's context occupancy shows unknown until a native source is verified (#625). A standard ACP agent can now be declared as a config-only adapter (`adapters.<kind>` in untracked `.agenthub/config.local.json`); restart the hub, then run `ahub roster add <kind>` and `ahub <kind>` (see the operations guide, #451). A project that declares adapters can be upgraded or restarted only to a release that advertises `configured_acp`. A `peers.<id>` block now accepts only `start_mode`: any other field stops the config from loading at hub start, where 0.12.43 ignored it at startup. Restart Claude sessions so they load the 0.12.44 plugin. Coming from 0.12.42 or older, the notes below apply too.

## Upgrading to 0.12.43

A busy hub no longer stalls when the checkout's HEAD moves under open turns: snapshot Git work in one burst shares a 250 ms budget, and incoming checkouts, merges and fast-forwards are told apart from a peer's own commits through the HEAD reflog, so they no longer raise false concurrent-edit warnings (#576). `ahub task assign` and `hub_task_assign` now refuse with the reason when the named peer cannot take the task (#601). `ahub completion zsh|bash|fish` prints a shell completion script (#603). The console's Peers tab shows each peer's planner WIP, and `w` edits its limit (#532). agy native file reads are recorded as peer facts on 1.4.2 and 1.4.3 (#555); 1.4.3 stays unverified, and in its TUI the hub tools appear from the second turn (task 267, #607). Coming from 0.12.41 or older, the notes below apply too.

## Upgrading to 0.12.42

0.12.42 lets `ahub agy` start again after the Antigravity CLI updated itself to 1.4.3: the launcher accepts the 1.4.x line, launching 1.4.2 (the verified version) silently and another 1.4.x patch with a warning (#589). The rest of the release is contributor tooling (#591, #593, #595). Coming from 0.12.40 or older, the notes below apply too.

## Upgrading to 0.12.41

0.12.41 fixes one 0.12.40 regression: `ahub codex` in a recorded Orca terminal stopped at `invalid remote address`, because the launcher put the terminal launch id into the `--remote` URL, which Codex accepts only as `ws://host:port`. The id now travels as the upgrade's bearer token (#586). Coming from 0.12.39 or older, the 0.12.40 notes below apply too.

## Upgrading to 0.12.40

Restart Claude sessions after upgrading: each keeps the plugin server it started with until restarted, so a restart loads the current plugin. That plugin asks Claude Code to list the hub tools again when a hub reconnect changes them (#490), and one from an older `ahub claude` launch is refused and stops reconnecting instead of reclaiming the peer (#551).

`ahub jcode` opens its TUI again; on 0.12.39 it stopped after the first hub turn (#564). A busy Jcode now takes an `important` message into its running turn (#572), and `ahub doctor` lists the extra MCP servers the hub-owned Jcode loads from its config files. See [Jcode operations](operations.md#optional-jcode-peer).

Model routing runs in process through the hub-owned route implementation, with optional adec model/effort choices. An existing `routing.toml` keeps working: its `[targets]` and `[routes]` tables are ignored and reported as retired settings, and a route without the `hub/` prefix (such as `sy/coding`) uses the fixed model with one warning. Migrate with the table in [in-process model routes](operations.md#in-process-model-routes); the hub never rewrites the file.

Run `ahub init` once per project to refresh the hub block in `AGENTS.md`: it adds the line that tells agents to report a pushed PR with `hub_task_done` and end the turn instead of waiting for CI (#572). Finishing a task now also says when the project root checkout is on a branch other than its default.

`hub_task_decline` takes `capacity: true` for "no room right now", which does not exclude the owner for good (#531). Task overlap compares only tasks in the same repository; set `refs.repo` on `hub_task_propose` or `hub_task_accept` for work in another repository (#476). Pi and the local worker report a reply stopped by the hop cap as not delivered (#550).

Live-test delegated CLI commands and terminal-recovery launch records need the upgraded daemon (`cli_audit_delegated`, `terminal_owner`): against an older running hub the first refuses with an upgrade remedy and the second leaves the launch unrecorded, so upgrade running hubs with `ahub upgrade` (#410, #482).

Upgrading from 0.12.38 or earlier, the 0.12.39 notes below also apply.

## Upgrading to 0.12.39

`ahub jcode` now opens Jcode's native TUI on the hub-owned ACP session by default (#464). The TUI opens after Jcode's first hub turn saves the session; until then the launcher prints one waiting line, and Ctrl-C ends only the wait. Hub-made starts (the dashboard's Start control, the conductor's `hub_peer_start`) follow the start mode too, so they open a terminal for Jcode through a terminal provider. To keep the old headless default, run `ahub settings set peers.jcode.start_mode headless`, or pass `--mode headless`. See [Jcode operations](operations.md#optional-jcode-peer).

Upgrading from 0.12.37 or earlier, the 0.12.38 notes below also apply.

The 0.12.38 plugin reports a reply stopped by the hop cap as not delivered instead of as sent (#546); the restart above loads it.

Antigravity (`agy`) can join as an optional pull-only implementer (#485). It is off roster by default: install the Antigravity CLI 1.4.x (1.4.2 and 1.4.7 verified; other 1.4.x patches launch with a warning; the hub tools appear from the second TUI turn), run `ahub roster add agy`, then run `ahub agy` in a terminal. Its native permissions are unmanaged and it has no hub sandbox. See [Antigravity operations](operations.md#optional-antigravity-agy-peer).

Since 0.58.0 the hub no longer rotates reviews on its own (#2004): AREV reviews on submission, and a fresh reviewer session below reviews a task only when the person or the conductor assigns it. Reviews could rotate across fresh Claude, Codex and Kimi reviewer sessions (#519, #533). Declare headless reviewer-only instances in `.agenthub/config.local.json`; Codex and Kimi join only with `review_mode: "fresh"`. Codex also needs a compat-admitted Codex (receipt-verified 0.146.0 and 0.163.0; select it with `codex_bin` when needed), and Kimi needs a compat-admitted Kimi Code on PATH (receipt-verified 2.2.0, 2.3.0, 2.3.1 and 2.3.2), signed in with its own OAuth login. Run `ahub agents` for the current version policy; every fresh reviewer still needs a passing runtime preparation. The [2.3.0](verification/2026-10-22-kimi-qwen-compat.md), [2.3.1](verification/2026-10-25-kimi-231-reviewer-compat.md) and [2.3.2](verification/2026-10-26-kimi-232-reviewer-compat.md) receipts are model-free and do not establish real login or model readiness. A headless reviewer instance without `review_mode` keeps its native behavior and stays out of the pool. agy is not a reviewer. In 0.57.x, naming it in `review.pool` showed an unavailable skip in `ahub route explain`; since 0.58.0 `review.pool` no longer changes assignment. Once a train is active or frozen, or `review.pool` is set or fresh reviewer instances are declared, `ahub upgrade` refuses a target release without that support, so an older release cannot take the project over. See [fresh reviewer pool](operations.md#fresh-reviewer-pool-519).

A guarded config edit that the hub keeps at its running value now shows as `config retained: <keys>; run ahub settings reload` in status, the console and the dashboard's Settings, and starting a peer whose launch keys are retained says it uses the running value (#542). See [settings](operations.md#settings-from-the-dashboard-and-the-terminal).

Upgrading from 0.12.36 or earlier, the 0.12.37 notes below also apply.

The restarted Claude planner gets the release-train tools (`hub_release_new`, `hub_release_assign`, `hub_release_configure`, `hub_release_cut`, `hub_release_report`); the person uses `ahub sdlc train report|configure|cut` (#481 S11). A due date asks for a cut review and never clears unfinished work; a cut freezes scope and publishes nothing. See [release scheduling](operations.md#planner-release-scheduling).

Jcode accepts the 0.98.0 to below 1.1.0 compatibility line and [exact 1.5.0](verification/2026-12-10-jcode-1.5.0-followup.md). `ahub doctor` flags a version outside these gates unless you have trusted it locally (#529). Every owned jcode process runs with `JCODE_NO_TELEMETRY=1`.

Since 0.12.37 the hub opens a split memory home through its shards (#534); the supported `@staix/agent-mem` range is in `package.json`. Before anyone runs `amem migrate --shards` on a memory home, every hub using that home must run 0.12.37 or later: an older hub does not see the split and keeps writing the old layout. `ahub memory profile-check` is split-aware and compares each hub with its own project's shard (#536). See [memory profiles and rollout](memory.md#selected-memory-profile).

From 0.12.30 or earlier, existing Jcode project MCP entries need one refresh before conductor or dashboard starts. Once per project, the person runs:

```bash
ahub jcode --mode headless
ahub init
```

The first command starts Jcode and rewrites only the hub-owned `agent-hub-jcode` entry in `.jcode/mcp.json`, adding its delivery-only marker. Foreign or overriding entries refuse instead of being overwritten. `ahub init` keeps an untracked machine-path file out of git; review a tracked file deliberately. Daemon readiness checks never rewrite this entry. See [Jcode operations](operations.md#optional-jcode-peer).

Task owners running as Pi or `local` need the isolated test capability for non-PII `implement`, `test` and `bulk_edit` work. A person sets `checks.runner` to `"container"` in untracked `.agenthub/config.local.json`; the Apple container service and pinned image must also be available. Issue-backed owners additionally need spec access. Manual messages remain available, and PII work retains its local-only routing. See [bounded check requirements](security.md#bounded-task-specs-and-isolated-checks-418) before enabling the runner.

## First session

In your project directory, one terminal each:

```bash
ahub init          # .agenthub/config.json, .agenthub/routing.toml, the marker block in AGENTS.md
ahub up            # starts the daemon, opens claude and codex in terminals (see below), then the operator console
ahub console       # use in another terminal if up used --no-console; Tab opens panels
ahub kimi          # Kimi in its own pull-only TUI; --mode headless for the hub-driven peer
```

On a new project at a terminal, `ahub init` first asks each main setting (profile, agents, who conducts, plans and reviews, whether to commit the shared hub config, specs, SDLC mode, coordination, memory, snapshots and the rest) with its default in brackets. Enter keeps a default, and nothing is written until you answer y to the plan. `ahub init --yes` takes every default without asking.

`ahub up` also starts a default set of agents, `claude` and `codex` unless you choose others, each in a terminal the hub opens (`terminal.open`, or Orca). It prints one line per agent, and an agent it cannot open is named with the command to run yourself (`ahub claude`, `ahub codex`). Choose the set once with `ahub setup --agents kimi,codex` (or answer the question in `ahub setup`), change one project with `ahub settings set start.agents <a,b>`, and skip it for a run with `ahub up --no-agents`. Without a terminal provider nothing is opened and the hub keeps running; start them by hand:

```bash
ahub codex         # Codex TUI, attached through the hub
ahub claude        # Claude Code with the hub channel
```

Then talk:

```bash
ahub say "Each of you: reply with your name."      # broadcast
ahub say @kimi "run the tests and report"          # one peer
```

## A new project with SDLC advise or enforce

This flow uses the default lifecycle in a new Git repository. `advise` reports
lifecycle gaps; `enforce` blocks the corresponding transitions until their
evidence is current. Ownership, privacy and WIP rules still apply in both modes.
SDLC defaults to off, and guarded merge has its own opt-in policy.

Run bare `ahub init` from the person's terminal in the new repository to get the
guided prompt. Choose `advise` or `enforce` when asked. Init proposes required checks
from this repository's latest completed default-branch CI run, falling back to
literal workflow job names, and the person confirms or edits the names. For an
unattended choice, `ahub init --sdlc enforce --yes` takes the discovered names.
If discovery cannot determine them, give the exact names explicitly, for example
with `--required-checks 'unit,lint'` after replacing `unit,lint` with this
repository's required jobs. Enforce without known names refuses before writing.
The mode and check names are written to `.agenthub/sdlc.toml`.
See [required checks](sdlc.md#required-checks-at-initialization) for discovery
limits and repository-specific configuration.

Initialization and `enforce` remain person-only. Once the project is initialized
and its hub is running, the person may directly instruct the uniquely configured
conductor in its own session to stage a later off/advise configuration:

```bash
ahub sdlc configure --mode advise --required-checks 'unit,lint'
```

Replace the example names with this project's checks. The command makes an
explicit, cooperative own-session instruction claim, records its actor and audit
intent, uses loader validation and a backup, and applies at the next hub start.
A task, file or peer relay is not that instruction, and `--live-test` cannot
delegate it to a person. Generic settings editing, `[security]`, `eval_check`,
`config_paths`, custom stages and any change while the running or file mode is
`enforce` stay with the person. This grants no release consent. See the
[narrow configuration contract](sdlc.md#instructed-conductor-configuration-1432).

Research recording is another init choice: `--research` or `--no-research` sets
`research.enabled` in this project's untracked `.agenthub/config.local.json`. A new project otherwise uses the trusted
machine choice saved by an explicit `ahub setup --research` or
`ahub setup --no-research`, else off. Init reads that default, never writes it.
Before saving a shared machine default, follow the
[upgrade-all-hubs caveat](operations.md#research-records). Setting flags select
values directly. `--yes` skips questions; `--dry-run` previews without questions or
writes.

Review `git status --short` and `git diff`, then commit `AGENTS.md`,
`.agenthub/config.json`, `.agenthub/routing.toml`, `.agenthub/sdlc.toml` and other
shared init changes such as `.gitignore` as applicable. With `--no-track-config`
(or answering off) the three `.agenthub` files stay ignored instead, and each
checkout holds its own roles; `ahub roles` prints them. Keep
`.agenthub/config.local.json`, `.agenthub/routing.local.toml` and runtime state
untracked. Start through `ahub up` or the dedicated launchers such as
`ahub claude` and `ahub codex`, as in [First session](#first-session), so the
managed session receives its hub integration. Pull-only surfaces use `hub_inbox`.

Use actual task/issue ids and the full lowercase commit SHA for `<head>` below.
The normal lifecycle is:

1. **Planner:** propose the work with `hub_task_propose`, including the intended
   plan and repository. Proposal/route guidance identifies the snapshot's next
   missing step; live admission rechecks currentness.
2. **Owner or task planner:** record the spec issue with `hub_sdlc_record`.
   The planner's stage-identity record contains only `stage`, `repo` and `issue`
   in its receipt, with a planner or owner/planner stage (`spec` in the default
   lifecycle). See [lifecycle commands](sdlc.md#initial-commands).
3. **Person:** read the linked issue, then run
   `ahub sdlc accept <task> --issue <n>` (add `--repo owner/repo` if needed).
   This is a person-only command, never a live-test delegation; the one
   configured conductor may run it on your explicit instruction under the
   managed AGENTS.md rule (#2269, #2702).
   An eligible replacement may reuse existing consent as described below.
4. **Planner:** read `hub_planner_groom`, then record `hub_plan_review` with the
   `revision` equal to the current `planningRevision`, a reason and appropriate
   review/CI scopes. The [plan-review contract](sdlc.md#planner-plan-review-481-s9)
   defines currentness
   and planner independence.
5. **Owner:** accept with `hub_task_accept` and the reviewed plan, then implement
   and run the project's required local checks. Acceptance re-reads spec and
   plan evidence; an offer alone is not acceptance.
6. **Owner:** commit and push, open the PR, record its identity with
   `hub_sdlc_record` (`receipt.pr`), and obtain the configured required checks
   green on that exact head. `ahub sdlc explain <task>` names missing, pending and failed checks.
7. **Owner:** call `hub_task_done` while the PR is still open, with its full
   commit in `refs.commit`, the summary and check evidence. Follow any queued
   check or readiness result before asking for a verdict.
8. **Review the filed head.** AREV reviews it automatically. For a public task,
   you or the conductor can inspect `ahub arev <id> show` and check
   `ahub arev <id> gate`. Use the pins from `show` for `run` or `record`.
   See `ahub help arev` for the exact instructions for `resolve` and `decide`.

   You can record a verdict in your terminal with `ahub review <id> approved
   --head <sha>` or `ahub review <id> changes_requested --head <sha>`.
   The current task reviewer can use `hub_review`. If another peer owns a
   public task assigned to you for review, you can also instruct the managed
   Claude conductor in intent mode. Name the task ID, one verdict and the
   full filed SHA. The conductor acts under its own name. The instruction
   is single-use. If a nonempty review brief requires coverage, use your
   terminal instead.
9. **Person or current configured conductor:** preview with
   `ahub sdlc merge <task> --dry-run`. Actual guarded merge requires an explicit
   `auto_merge = "on"` policy for the repository (default off). After applying
   that file change with a hub restart, use `ahub sdlc merge <task>`. If the policy
    was already enabled when AREV approved, the automatic path can merge
   after that verdict. See
   [guarded merge](sdlc.md#guarded-merge-786) for every evidence gate.

The [entry-gate order and exact diagnostics](sdlc.md#named-ci-and-build-entry-diagnostics-1328-t2)
identify who repairs a missing prerequisite. A plan-review hold is separate from
peer eligibility, and an owner offer can precede person spec acceptance.

Recovery uses the existing evidence boundaries:

- **PR already merged:** the person or current configured conductor uses
  `ahub sdlc adopt-merge <task> --pr <n>`. It needs the task's recorded full head,
  matching merged PR and green required checks, with clean finding/review
  coverage. Eligible states are `in_progress`, `in_review` and
  `changes_requested`; see [merge adoption](sdlc.md#adopting-a-pr-merged-outside-the-hub-1328-t3).
- **Known plan departure:** amend the plan through the owner/planner flow, or
  the person can run `ahub sdlc accept-departure <task> <head> <reason...>` for a
  currently known, complete departure on that head. Repair unknown coverage before
  departure consent; see [plan conformance](sdlc.md#plan-conformance-481-s2).
- **Obsolete work:** the configured conductor can inspect the card and cancel open public work directly with `hub_task_cancel`. Use the flow revision for started work or work with evidence. Private cards and cards that currently name the person as owner or reserved owner, or have `needsPerson` set, require the person to cancel. The conductor cannot independently remove or replace the person as owner or reserved owner. For a replacement, create the newer replacement and record the same repository
  and issue first. The person can then cancel the old task with an explicit local
  reference, for example `ahub task cancel 12 --reason "superseded work" --superseded-by "#13"`
  when task 13 replaces task 12. At the replacement's build admission, the host
  may carry the original consent only for an unchanged issue body and current
  public source/destination context. Carry does not copy plan review or head/CI
  evidence. Cancellation is not approval and releases no dependent tasks; see
  [spec acceptance](sdlc.md#spec-acceptance-481-s1).

## The local worker

`local` needs an OpenAI-compatible gateway. Put yours in `.agenthub/config.local.json`
(machine-local, kept out of git by `ahub init`):

```json
{ "omniroute": { "urls": ["http://your-gateway:20128/v1"], "api_key_file": "/path/to/key" } }
```

or set `OMNIROUTE_API_KEY`. Without an environment or project gateway setting the hub follows this machine's gateway endpoint file ([operations](operations.md)), and `ahub doctor` shows which source it uses. The `.agenthub/routing.toml` that `ahub init` writes asks the gateway for the model aliases `fast` and `coding` (the in-process `hub/stage` route, with `[local] fixed_model` as its fallback); serve those aliases or name yours there, and `ahub doctor` lists any alias the gateway does not serve. Then `ahub local`. It works only inside the project, asks before it writes or runs anything (`ahub permit <id> allow`) unless you chose a permission mode for it (`ahub permission`), and everything it executes is sandboxed. Keep `ahub console` open while it works: a request nobody answers expires, and after two in a row its turn ends.

## Commands of a working day

| Command | What for |
| --- | --- |
| `ahub say [@peer] <text>` | talk; start with `[STATUS]` to let it batch, `[FYI]` for the record only |
| `ahub task propose [--class <c>] <title>` | put work on the board; the hub picks an owner and the class if you name none, while AREV handles PR review |
| `ahub task receipt-propose` | request a [private creation receipt](operations.md#private-creation-receipts-2597-1824) for an explicit-class task. Redirect JSON and confirm in your terminal. |
| `ahub task receipt-show` | after an uncertain result, look up the same commitment before resubmitting. Redirect JSON and confirm in your terminal. |
| `ahub board` | who has what, one line per task at a terminal width; `--full` for whole titles and SDLC advice, `ahub task show <id>` for one task |
| `ahub task cancel <id> --reason <text>` | close obsolete work without approving it or stopping a native turn |
| `ahub roles` | see settled roles, planners and review policy. Worker previews show delivery readiness and launch advice without changing sessions or deciding task eligibility. |
| `ahub settings set planner <peer>[,<peer>...]` | pin up to eight planners; status reports whether they came from settings, roles or the automatic choice |
| `ahub settings reload` | apply edited config files without a restart; guarded values wait for your `y` in this terminal, and restart-only keys stay pending |
| `ahub settings edit <file> set <path> <json>` | change an instance, the review block or the `sdlc.toml` lifecycle with a validated diff and a backup; `ahub settings backups` lists the backups |
| `ahub status [--ascii]` | peers, queues, pauses; `--ascii` uses ASCII markers; `ahub budget` for quota windows |
| `ahub usage [--by peer\|task\|issue\|pr\|release\|day\|model]` | tokens per group, each number with its source; `ahub usage limits` for pauses and resets |
| `ahub worktrees` | live and settled worktrees; `ahub worktrees tidy` previews what is safe to remove, and only you confirm it with `--confirm <fingerprint>` |
| `ahub answer` | the questions agents asked you with `hub_ask`; `ahub answer <set> <question>=<option>` answers one set, or press `A` in `ahub console` |
| `ahub results [--unread]` | what the runs you started left behind, unread ones marked `*`; `--read <id>` or `--read-all` marks them read, listing never does |
| `ahub agents` | which installed agent CLI versions the hub accepts; `ahub agents trust <id> <version>` accepts an untested one on this machine |
| `ahub memory profile-check` | a local agent shell checks its own project's public status. The person checks the registry inventory before migration (Refs #2532) |
| `ahub ask <question>` | what the board, shared memory and the log say, with the ids the answer rests on |
| `ahub stop <peer>` | stop one headless peer (Kimi, headless Pi, `local`); the hub and the other peers keep running |
| `ahub kill` | stop the daemon and everything it started |
| `ahub down` | the same as `ahub kill`, named as the counterpart of `ahub up` |

More: `ahub help`. How it is built and why: [`docs/specs/2026-09-19-agent-hub-design.md`](specs/2026-09-19-agent-hub-design.md). What it protects and what it does not: [`docs/security.md`](security.md).

## Shared memory

The hub accepts the first-party `@staix/agent-mem` <!-- facts:agent-mem-pin -->>=0.70.0 <1.0.0<!-- /facts:agent-mem-pin --> core as a range below the next major: a plain release inside it with a supported host API needs no hub release, and the lockfile resolves one release. That includes deterministic capture; no claude-mem worker is needed. Existing shared-v1 memory remains the default; upgrading does not migrate it. Managed agents use screened `hub_memory_search`, `hub_memory_show` and `hub_memory_graph` tools, or propose a correction with `hub_memory_correct`; only a person accepts candidates through the supported `amem review` path. Since agent-mem 0.7.0, `amem review` also accepts candidates on a selected generation.

Before any real generation migration, upgrade every hub sharing that memory home to 0.12.30 or later and check its authenticated binding with `ahub memory profile-check` in each custom registry. Ready bindings prove compatibility, not an atomic live cutover: quiesce consumers and close their handles before migrating, then reopen through the supported session-preserving lifecycle. Invalid or changed profiles disable native memory without falling back to legacy writes; the bus and board continue. See [memory operations](operations.md#hub-memory) for the remaining rollout gates.

## Browser dashboard

After `ahub up`, run `ahub ui` to open the local dashboard. It refreshes the
conversation stream, peer queues, task board, budget windows, approvals and
benchmark runs every second. No build step, web server command or browser
extension is needed.

Use the page to pause/resume a peer, send a console message, propose/assign tasks,
allow/deny agent permission requests and mark results read. Local-worker and Pi requests show no tool
contents: inspect them with `ahub tail`, then use `ahub permit <id> <option>` to
allow. They can be denied on the page. PII task details remain available only via
`ahub task show <id>` in the terminal. The page also starts a peer in its start
mode (a TUI opens in a terminal when the hub has a terminal provider) and shows
the settings with a Reload configuration button; raising one needs `ahub ui --settings`
or `ahub settings` in a terminal (the Structure group edits instances and the
lifecycle only in such a session), and guarded values from an edited file need
`ahub settings reload` there. See the operations guide, "Settings from the dashboard and the
terminal" and "Start modes".

`ahub ui --no-open` prints a one-time link instead of launching a browser. Open it
within 60 seconds. Add `--json` for one readiness line (`url`, `origin`, `mode`,
`settings`) that a launcher can read; `ahub ui --all --stop --json` prints a stop receipt. A session expires after one hour; run `ahub ui` again. Restarting
the daemon invalidates all links and sessions. The UI listener is started only on
request, binds loopback and stops with the daemon. Remote access is not supported.

The stream retains the latest 200 events since the daemon started; it does not
load historical logs. An unopened dashboard has no listener. A paused budget
window cannot be overridden on the page; the CLI's `ahub budget resume <peer>`
remains the explicit override.

If you use the family console (`acon ui`), `ahub setup` registers the same
dashboard there as a plugin; see [the acon console plugin](operations.md#acon-console-plugin-935-1012).


## Concurrent project development (0.4.0)

Initialize and start each repository/worktree separately, or use the global
`--project <path|id>` prefix. `ahub projects` lists registered roots and live
status; `ahub status --all` includes peer/task summaries. Within a subdirectory,
commands use the nearest project inside that Git working-tree boundary.

Open `ahub ui --all` from any directory to manage all registered hubs. Use Start
to launch an initialized project, Use to view a running project, and Stop to stop
the selected hub. Stop confirmation names its root. Without a terminal provider,
agent launch is still `ahub --project <path> claude` or `ahub --project <path> codex`
in a terminal.

The manager is independent: `ahub ui --all --stop` closes its browser sessions
without stopping project hubs. One-time links and session expiry work the same
way as the project-local dashboard. For headless environments use `--no-open`.

Project data is retained after stopping and after `ahub projects remove <id>`.
To use a custom runtime directory initially, set both `AGENTHUB_PROJECT_DIR` to
the canonical project root and `AGENTHUB_STATE_DIR` to the desired directory;
subsequent explicit project selection reads the registered location.

To keep every state write out of a directory tree you own, set
`AGENTHUB_STATE_TREE` to that tree and `AGENTHUB_STATE_BASE` to a directory
outside it. Both are required, both absolute, and both must be existing
directories owned by this user, and the base must not be the tree or lie inside
it; a missing, relative, foreign-owned or nested pair is refused with a
diagnostic naming the variable and nothing else is written. A command whose
resolved project root is the tree root or lies inside it writes its state under
`<base>/<project id>`, a separate location for each resolved root, including the
`cli-audit` outbox, and `AGENTHUB_STATE_DIR` is not consulted for that root. The
declaration also outranks a registered location, so `--project <path|id>` writes
there too, and a `launch-line` resolved inside the tree hands the companion that
same directory. The read-only event export reads `events.jsonl` from that
directory instead of the tree. The per-root directory must be a real path, and a
symbolic link left at that path is refused. A root outside the tree ignores the
declaration and keeps its own project state. The declaration never joins a
process to another project's hub, audits stay on, and the ownership proof for an
inherited state directory is the same as without it. Containment is checked on
canonical paths, after symlinks are resolved. Supported from 0.67.0.

For dashboard-started model workers, put gateway URLs and credential-file
references in that project's config. The manager never copies another project's
gateway override or unattended setting. Native memory and provider accounts keep
their existing sharing rules; the dashboard marks shared native memory aliases.
