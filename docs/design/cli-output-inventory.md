# CLI output inventory

Snapshot recorded 2026-11-25 for #1654 T1.

Generated from the built-in dispatch table, adapter entries and HELP. Width is measured in terminal cells on color-off help at 80 columns.
Overview summaries are recorded verbatim for the T2 grammar pass. Help-only entries include global forms.

Overview width: 79 cells. Dispatch entries: 96. Help command words: 98.

| Command | Dispatch | Help width | Overview summary (cells) | Example | Flags | Observed help deviations |
| --- | --- | ---: | --- | --- | --- | --- |
| --live-test | Help only | 76 | Projects / user-authorized, audited console delegation (43) | Yes | --project | Repeated forms |
| --project | Help only | 44 | Projects / run a command against another project (37) | Yes | - | Repeated forms |
| --version | commands/version.ts | 40 | Projects / print the installed version (27) | Yes | --version | Repeated forms |
| accounts | commands/accounts.ts | 73 | Daemon and runtime / print an accounts block from Orca (person only) (47) | No | --from | Repeated forms |
| agents | commands/agents.ts | 80 | Daemon and runtime / show each agent CLI's version and verdict (41) | Yes | --json --latest --revoke --as --pull | Repeated forms |
| agy | adapter | 80 | Agents / start optional Antigravity CLI in this terminal (47) | Yes | --print-command --dry-run | Repeated forms |
| answer | commands/answer.ts | 80 | Messages and approvals / list and answer open hub_ask questions (38) | Yes | --other --instructed --json --color | Repeated forms |
| arev | commands/arev.ts | 80 | Tasks and review / inspect or run a task-bound AREV review (39) | Yes | --json --ascii --color --head --base --record | Repeated forms |
| ask | commands/ask.ts | 78 | Tasks and review / answer from board, memory, corpus and log evidence (50) | Yes | --remember | Repeated forms |
| autonomy | commands/autonomy.ts | 80 | Messages and approvals / apply the autonomy preset (25) | Yes | --all-projects --yes --json | Repeated forms |
| backlog | commands/backlog.ts | 80 | Daemon and runtime / return accepted untouched work to the backlog (45) | Yes | --reserved --unreserve --json --color --full | Repeated forms |
| bench | commands/bench.ts | 80 | History and reports / run a benchmark suite against attached peers (44) | Yes | --arm --repeat --tasks --addon --memory --json --suite --mixed --format | Repeated forms |
| board | commands/board.ts | 78 | Tasks and review / show the task board, import open issues (39) | Yes | --label --milestone --repo --ready --columns --release --release-id --json --full --color --handoffs | Repeated forms |
| broker | commands/broker.ts | 80 | Tasks and review / run the ciphertext relay for rooms (34) | Yes | --hostname --port --public-url --owner --state-dir --yes | Repeated forms |
| budget | commands/budget.ts | 80 | Budget / quota windows per peer and why one is paused (44) | Yes | --json --full --color --reset --switched --resets-in --window --reason | Repeated forms |
| capabilities | commands/capabilities.ts | 80 | Tasks and review / list the skills each attached peer offers (41) | Yes | --json --color | Repeated forms |
| check-path | commands/check-path.ts | 80 | History and reports / other owners' open tasks that claim a file (42) | Yes | --peer --hook --compile --color | Repeated forms |
| claude | adapter | 79 | Agents / launch Claude Code with the hub channel (39) | Yes | --print-command --unattended --as | Repeated forms |
| codex | adapter | 79 | Agents / start the Codex adapter and attach the TUI (42) | Yes | --print-command --unattended --as | Repeated forms |
| completion | commands/completion.ts | 78 | Projects / print a shell completion script (31) | Yes | - | Repeated forms |
| console | commands/console.ts | 79 | Daemon and runtime / open the human console (22) | Yes | --panels --color --no-pet | Repeated forms |
| daemon | commands/daemon.ts | 74 | Daemon and runtime / internal: the detached hub process (34) | No | --unattended | Internal, Repeated forms |
| deliverables | commands/deliverables.ts | 80 | Tasks and review / what each task delivered and a reviewer approved (48) | Yes | --task --approved --check --json --color | Repeated forms |
| doctor | commands/doctor.ts | 80 | Daemon and runtime / check tools, daemon, plugin, models and memory (46) | Yes | --json --full --ascii --color --preview-managed-routes --remove-gateway-pin --stale-anchors --orphans --kill | Repeated forms |
| down | commands/down.ts | 73 | Daemon and runtime / stop this project's hub (same as kill) (38) | Yes | - | Repeated forms |
| export | commands/export.ts | 79 | History and reports / events as JSON lines (20) | Yes | --since --format --read-only --cursor --limit | Repeated forms |
| facts | commands/facts.ts | 79 | Hooks / Claude hook for turn-free facts (31) | No | --hook | Internal, Repeated forms |
| goal | commands/goal.ts | 80 | History and reports / long-term tasks and who holds them (34) | Yes | --all --json --milestone --depends --shared --force | Repeated forms |
| guidance | commands/guidance.ts | 80 | History and reports / guidance declarations and the probe lifecycle (45) | Yes | --file --json --id --revision --variant --task --task-created --cursor | Repeated forms |
| help | commands/help.ts | 57 | Projects / this overview, or one command's usage (37) | Yes | --ascii | Repeated forms |
| host | commands/host.ts | 77 | Daemon and runtime / internal: the shared per-runtime host process (45) | No | --runtime --add-current --unattended | Internal, Repeated forms |
| init | commands/init.ts | 80 | Projects / write .agenthub/config.json and the AGENTS.md block (51) | Yes | --profile --agents --sdlc --required-checks --coordination --memory --no-memory --research --no-research --snapshots --no-snapshots --pi --no-pi --specs --no-specs --alean --no-alean --arev --no-arev --spec-review --conductor --planner --reviewer --track-config --no-track-config --no-jcode-home --autonomy --shadow --release-guard --yes --dry-run --json | Repeated forms |
| instructed | commands/instructed.ts | 78 | Projects / run a confirmed exact or intent instruction (43) | Yes | - | Repeated forms |
| instruction-hook | commands/instruction-hook.ts | 76 | Projects / internal Claude prompt and Stop hook (36) | No | - | Repeated forms |
| intake | commands/intake.ts | 80 | Tasks and review / turn a plain request into a draft backlog card (46) | Yes | --source --json --color | Repeated forms |
| jcode | adapter | 80 | Agents / start optional Jcode, in its TUI or headless (44) | Yes | --mode --model --provider-profile --session-id --print-command --as | Repeated forms |
| kill | commands/kill.ts | 25 | Daemon and runtime / stop this project's hub (23) | Yes | - | Repeated forms |
| kimi | adapter | 79 | Agents / start Kimi in its own TUI, or headless over ACP (47) | Yes | --print-command --mode --model --as | Repeated forms |
| launch-line | commands/launch-line.ts | 76 | Daemon and runtime / person: print a Claude or Codex terminal join command... (56) | Yes | --json --exec --command | Repeated forms |
| learn | commands/learn.ts | 79 | Tasks and review / review recurring-criterion candidates (37) | Yes | --all --accepted --json --color | Repeated forms |
| lineage | commands/lineage.ts | 78 | History and reports / execution metadata and evidence strengths (41) | Yes | --task --attempt --root --task-scope --task-created --cursor --nodes --edges --bytes --json --revision --ref --from | Repeated forms, Bracket wraps |
| local | adapter | 79 | Agents / start the hub-native worker on self-hosted models (49) | Yes | --route --model --as | Repeated forms |
| logs | commands/logs.ts | 77 | Daemon and runtime / show the hub log (16) | Yes | -f | Repeated forms |
| manager | commands/manager.ts | 67 | Dashboard / internal: the dashboard manager process (39) | No | - | Internal, Repeated forms |
| memory | commands/memory.ts | 80 | History and reports / the hub's own project memory (28) | Yes | --tier --kind --peer --machine --since --limit --json --ungrouped --hops --history --as-of --remote --label --db --restart --apply --days | Repeated forms |
| model | commands/model.ts | 80 | Messages and approvals / select or inspect runtime models (32) | Yes | --json | Repeated forms |
| models | commands/models.ts | 74 | Agents / inspect local model state (25) | Yes | --json --color | Repeated forms |
| pause | commands/pause.ts | 54 | Messages and approvals / hold or release a peer's deliveries (35) | Yes | - | Repeated forms |
| peer | commands/peer.ts | 77 | Agents / hand the attached session to a standby (38) | Yes | --json --color | Repeated forms |
| permission | commands/permission.ts | 75 | Messages and approvals / inspect or set a peer's permission mode (39) | Yes | --yes | Repeated forms |
| permit | commands/permit.ts | 60 | Messages and approvals / answer a permission request (27) | Yes | - | Repeated forms |
| pet | commands/pet.ts | 78 | Daemon and runtime / read attention without connecting (33) | Yes | --short --window --close --palette | Repeated forms |
| pi | adapter | 80 | Agents / start Pi in a terminal, or headless (35) | Yes | --abandon-receipts --confirm --print-command --mode --headless --backend --model --session-id --session-file --replace-session --as | Repeated forms |
| projects | commands/projects.ts | 74 | Projects / list registered projects and live status (40) | Yes | --json --full --color --state --confirm | Repeated forms |
| queue | commands/queue.ts | 80 | Messages and approvals / inspect and resolve durable deliveries (38) | Yes | --peer --all --json --full --color --action --reason --revision --state --yes | Repeated forms |
| qwen | adapter | 80 | Agents / start optional Qwen Code, headless or in its TUI (48) | Yes | --mode --model --session-id --print-command --as | Repeated forms |
| recovery | commands/recovery.ts | 79 | Daemon and runtime / inspect, resume or abort a held operation (41) | Yes | --json --color --fresh-session --reason --stop-and-archive | Repeated forms |
| recovery-run | commands/recovery-run.ts | 71 | Daemon and runtime / internal: a detached recovery runner (36) | No | - | Internal, Repeated forms |
| release | commands/release.ts | 80 | Tasks and review / plan and ship releases (22) | Yes | --json --color | Repeated forms |
| releases | commands/releases.ts | 80 | Tasks and review / list and prune hub runtime copies (33) | Yes | --json --ascii --color --kind --older-than --apply | Repeated forms |
| remember | commands/remember.ts | 44 | Tasks and review / save a note to shared memory (28) | Yes | - | Repeated forms |
| report | commands/report.ts | 78 | History and reports / turns, tokens, messages and task events (39) | Yes | --since --by --json --ascii --color --person-steps --dogfood | Repeated forms |
| research | commands/research.ts | 80 | History and reports / success and rework rates per approved task (42) | Yes | --since --all --json --format --dataset | Repeated forms |
| reset | commands/reset.ts | 78 | Daemon and runtime / discard queued deliveries and clear holds (41) | Yes | --all --yes | Repeated forms |
| restart | commands/restart.ts | 80 | Daemon and runtime / recover this project's runtime (30) | Yes | --dry-run --yes --json --verbose --color | Repeated forms |
| results | commands/results.ts | 78 | Messages and approvals / list what your runs left behind (31) | Yes | --unread --read --read-all --unread-last --json --color | Repeated forms |
| resume | commands/resume.ts | 54 | Messages and approvals / hold or release a peer's deliveries (35) | Yes | - | Repeated forms |
| review | commands/review.ts | 80 | Tasks and review / give a review verdict on a task (31) | Yes | --unmet --head --findings --security-pass | Repeated forms |
| roadmap | commands/roadmap.ts | 80 | Tasks and review / milestones and their computed progress (38) | Yes | --json --title --outcome --horizon --order --target --parent --revision --repo --list --accept --publish --apply --confirm --write --issue | Repeated forms |
| role | commands/role.ts | 78 | Agents / read catalog guidance for a role (32) | Yes | --group | Repeated forms |
| roles | commands/roles.ts | 79 | Messages and approvals / each peer's flow roles, planner and reviewers (45) | Yes | --json --color | Repeated forms |
| room | commands/room.ts | 80 | Tasks and review / encrypted rooms, peers can list and read status (47) | Yes | --broker --label --accept --name --roster --confirm --frame --action --json | Repeated forms |
| roster | commands/roster.ts | 80 | Messages and approvals / every known peer and its participation (38) | Yes | --json --color --yes --now | Repeated forms |
| route | commands/route.ts | 74 | Tasks and review / why a task went where it did (28) | Yes | --class | Repeated forms |
| say | commands/say.ts | 78 | Messages and approvals / send a message as the caller (28) | Yes | - | Repeated forms |
| schedule | commands/schedule.ts | 80 | Tasks and review / list and run machine-local schedules (36) | Yes | --json --color | Repeated forms |
| sdlc | commands/sdlc.ts | 80 | Daemon and runtime / read lifecycle gates and the next action (40) | Yes | --all --json --color --write-roadmap --close-settled-issues --apply --confirm --focus --profile --since --auditor --pr --dry-run --mode --required-checks --issue --repo --review --reviewers --ci | Repeated forms |
| settings | commands/settings.ts | 80 | Messages and approvals / list, read and change settings (30) | Yes | --json --yes --preview --now --reason | Repeated forms |
| setup | commands/setup.ts | 79 | Projects / install the plugin and hooks, choose default agents (51) | Yes | --yes --agents --research --no-research --undo --action-policy-enabled | Repeated forms |
| smoke | commands/smoke.ts | 79 | Tasks and review / live smoke test in a temporary project (38) | Yes | --help --live-test --project-id --receipt --timeout-ms --json | Repeated forms |
| source | commands/source.ts | 80 | Tasks and review / register inputs as content-hashed sources (41) | Yes | --json --color | Repeated forms |
| specs | commands/specs.ts | 80 | Projects / read design specs and check their freshness (43) | Yes | --json --require-fresh --base --yes --apply | Repeated forms |
| status | commands/status.ts | 80 | Daemon and runtime / is the hub OK, and what to do next (34) | Yes | --json --full --verbose --ascii --color --all | Repeated forms |
| stop | commands/stop.ts | 80 | Agents / stop a hub-owned headless peer (30) | Yes | - | Repeated forms |
| structure | commands/structure.ts | 74 | Tasks and review / check file budgets and shared names (35) | Yes | --json --write | Repeated forms |
| study | commands/study.ts | 80 | Tasks and review / research campaign contracts (27) | Yes | --reason --json --color --revision --task --after --campaign --attempt --events-after --plan --baseline --variant | Repeated forms |
| tail | commands/tail.ts | 57 | Messages and approvals / live stream of messages and states (34) | Yes | - | Repeated forms |
| task | commands/task.ts | 80 | Tasks and review / put tasks on the board and move them along (42) | Yes | --class --owner --path --after --urgent --needs-network --needs-worktree --backlog --detail --list --sync --project --issue --task --duplicate-ok --key --json --color --full --role --revision --model --model-said --manifest --disposition --reason --superseded-by --created | Repeated forms |
| title | commands/title.ts | 77 | Messages and approvals / rename a Pi or local-worker session (35) | Yes | - | Repeated forms |
| turns | commands/turns.ts | 74 | History and reports / recent turns and the files each changed (39) | Yes | --limit --json --color | Repeated forms |
| ui | commands/ui.ts | 78 | Dashboard / open the local dashboard (24) | Yes | --no-open --json --settings --all --stop | Repeated forms |
| undo | commands/undo.ts | 77 | History and reports / put back the files a turn changed (33) | Yes | --yes --context | Repeated forms |
| up | commands/up.ts | 80 | Daemon and runtime / start the daemon and this project's default agents (50) | Yes | --unattended --no-console --no-agents --wait --json | Repeated forms |
| upgrade | commands/upgrade.ts | 80 | Daemon and runtime / review and upgrade this project (31) | Yes | --project --all-stopped --to --recreate --dry-run --yes --json --verbose --color | Repeated forms |
| usage | commands/usage.ts | 79 | History and reports / tokens per group from the roll-up (33) | Yes | --since --by --json --color --peer --limit | Repeated forms |
| version | commands/version.ts | 40 | Projects / print the installed version (27) | Yes | --version | Repeated forms |
| watch | commands/watch.ts | 77 | Messages and approvals / watch a headless ACP peer's activity (36) | Yes | --no-thoughts --color | Repeated forms |
| worktrees | commands/worktrees.ts | 78 | Projects / list worktrees, preview and confirm cleanup (43) | Yes | --json --confirm | Repeated forms |

## Direct output call sites

Counts come from the dispatched command bodies. The adapter entries share one handler. These counts include machine and diagnostic branches.
A delegated call needs its own renderer or a fixture before the human-view width can be measured.

| Command | Direct output calls |
| --- | --- |
| ui | fail (7), console.log (6) |
| setup | fail (17), printOutput (1), console.log (9) |
| sdlc | printOutput (2), showToolText (3), fail (59), console.log (14), process.stdout.write (2), renderSdlcCosts (1), renderSdlcMetrics (1), renderSdlcMerge (1) |
| down | Delegated / no direct output call |
| doctor | fail (4), printOutput (3), console.log (3), formatMemoryStaleAnchors (1), renderOrphanCleanup (1), renderDoctor (1) |
| recovery | fail (14), console.error (3), console.log (15), renderOperation (1), renderBlocked (1), renderRecoveryStatus (1), renderSummary (1) |
| up | fail (1), console.error (2), process.stderr.write (1), console.log (2) |
| backlog | showToolText (1), console.log (5), printOutput (1), renderBacklog (1), fail (7), renderBacklogResult (5) |
| roadmap | fail (2), console.log (3), renderRoadmap (1) |
| structure | fail (4), printOutput (1) |
| study | fail (1), showToolText (6), renderStudyEvidence (2), renderSynthesisReadiness (1), renderExperiments (1), renderStudyShow (1), renderStudyList (1), renderStudyReceipt (1) |
| task | showToolText (3), fail (19), console.log (7), renderHandoffs (1), renderHandoffReceipt (1) |
| permission | fail (2), console.log (3) |
| autonomy | console.log (4), fail (1) |
| settings | printOutput (1), fail (17), process.stdout.write (1), console.log (2) |
| permit | fail (1) |
| answer | fail (3), console.log (2), printOutput (2), renderQuestions (1), renderAnswerReceipt (1) |
| results | fail (4), console.log (3), printOutput (3), renderAnswerReceipt (2), renderResults (1) |
| pet | fail (4), console.log (2), renderPet (1), process.stdout.write (1) |
| roles | fail (1), console.log (1), printOutput (1), renderRoles (1) |
| status | console.log (3), printOutput (2), renderStatus (1), renderStatusDefault (1), renderPet (1) |
| launch-line | fail (8), console.log (1) |
| logs | console.log (3), fail (1) |
| export | fail (1), console.log (2) |
| bench | console.log (7), formatBenchReport (2), formatRuns (2), fail (5), formatCompare (1), process.stdout.write (1) |
| memory | fail (4), console.log (2), formatMemoryProfileCheck (1) |
| goal | fail (2), console.log (1) |
| research | console.log (4), fail (3), process.stdout.write (1), formatAddons (1), formatResearch (1) |
| report | fail (2), console.log (2), formatDogfood (1), printOutput (1), renderReport (1) |
| specs | fail (1) |
| worktrees | fail (3), console.log (3), printOutput (3), renderWorktrees (1), renderTidyPreview (1), renderTidyResult (1) |
| usage | fail (5), process.stderr.write (1), console.log (1), printOutput (1), renderLimits (1), renderTotal (1), renderUsage (1) |
| instructed | fail (3), process.stdout.write (1) |
| instruction-hook | Delegated / no direct output call |
| facts | fail (1), console.log (1) |
| check-path | fail (6), console.log (2) |
| turns | console.log (1), printOutput (1), renderTurns (1) |
| undo | fail (12), printOutput (5), renderUndoPlan (1), renderLifecycleReceipt (4) |
| kill | printOutput (2), renderLifecycleReceipt (2), fail (1) |
| reset | fail (7), printOutput (3), renderLifecycleReceipt (2), renderResetPlan (1) |
| role | fail (7), console.log (3) |
| agents | Delegated / no direct output call |
| accounts | Delegated / no direct output call |
| upgrade | Delegated / no direct output call |
| restart | Delegated / no direct output call |
| recovery-run | fail (1) |
| help | renderHelp (1), fail (1), console.log (1) |
| projects | fail (4), console.log (2) |
| manager | Delegated / no direct output call |
| init | fail (6), formatActionPolicyInitPreview (2), console.log (10), console.error (1) |
| daemon | console.error (2) |
| host | process.stderr.write (1) |
| console | fail (2) |
| guidance | fail (21), console.log (10), renderGuidanceReceipt (1), renderGuidance (1) |
| lineage | fail (6), console.log (4), renderExecutionLineage (1) |
| model | fail (6), console.log (1), printOutput (1), renderRuntimeModels (1) |
| models | console.log (3), printOutput (1), renderModelsStatus (1), fail (4) |
| say | fail (2), console.log (4) |
| queue | fail (12), console.log (6), printOutput (3), renderQueue (1), renderQueueShow (2) |
| watch | fail (3), console.log (1) |
| tail | console.log (4), renderTailEvent (1) |
| budget | console.log (4), printOutput (4), fail (8), renderBudgetResult (1), renderExecutionBudgetStatus (1), renderBudget (1) |
| release | showToolText (1), fail (3) |
| releases | fail (1) |
| smoke | fail (6), console.log (2) |
| room | fail (2) |
| broker | fail (1) |
| source | console.log (2), printOutput (2), renderSourceList (1), fail (4), renderSourceAdd (1) |
| schedule | showToolText (3), renderScheduleList (1), fail (1), renderScheduleRun (1), renderScheduleChange (1) |
| capabilities | fail (1), showToolText (1), renderCapabilities (1) |
| learn | fail (2), showToolText (2), renderLearnList (1), renderLearnChange (1) |
| intake | fail (3), showToolText (2), renderIntakeChange (1), renderIntake (1) |
| deliverables | fail (2), console.log (5) |
| board | fail (8), console.log (3), showToolText (1), renderHandoffs (1), printOutput (2), renderBoardColumns (1), renderBoard (1) |
| arev | fail (3), showToolText (2) |
| review | fail (5), console.log (2) |
| remember | console.log (1) |
| ask | fail (2), printOutput (1), renderAskAnswer (1) |
| route | fail (1), console.log (1) |
| pause | Delegated / no direct output call |
| resume | Delegated / no direct output call |
| stop | fail (2), console.log (1) |
| peer | fail (7), console.log (2) |
| title | fail (3), console.log (2) |
| roster | fail (5), console.log (3), printOutput (4), renderRoster (1) |
| completion | fail (1), process.stdout.write (1) |
| --version | console.log (1) |
| version | console.log (1) |
| claude | Delegated / no direct output call |
| codex | Delegated / no direct output call |
| kimi | Delegated / no direct output call |
| pi | Delegated / no direct output call |
| local | Delegated / no direct output call |
| qwen | Delegated / no direct output call |
| jcode | Delegated / no direct output call |
| agy | Delegated / no direct output call |

## Inline literal output

Widths for single literal strings emitted directly from CLI handlers. No wrapping is applied by these call sites.
Interpolated and daemon-supplied strings require runtime fixtures. They are counted above but have no width here.

| Command | Text source | Stream | Literal width |
| --- | --- | --- | ---: |
| ui | src/cli/commands/ui.ts:23 | stdout | 57 |
| ui | src/cli/commands/ui.ts:46 | stdout | 76 |
| recovery | src/cli/commands/recovery.ts:64 | stdout | 29 |
| recovery | src/cli/commands/recovery.ts:100 | stdout | 60 |
| roadmap | src/cli/commands/roadmap.ts:17 | stdout | 46 |
| autonomy | src/cli/commands/autonomy.ts:66 | stdout | 75 |
| bench | src/cli/commands/bench.ts:18 | stdout | 107 |
| usage | src/cli/commands/usage.ts:30 | stderr | 121 |
| projects | src/cli/commands/projects.ts:43 | stdout | 45 |
| models | src/cli/commands/models.ts:35 | stdout | 11 |
| say | src/cli/commands/say.ts:17 | stdout | 46 |
| deliverables | src/cli/commands/deliverables.ts:24 | stdout | 70 |
| roster | src/cli/commands/roster.ts:36 | stdout | 19 |
| roster | src/cli/commands/roster.ts:43 | stdout | 19 |

## Renderer candidates

Source scan for top-level render and format functions. The file shows where the text originates. Layout references are direct, and indirect composition needs manual review.
Fixture widths are color-off at 80 columns. Unmeasured entries need fixtures before T3 or T4 makes a conformance claim.
The separate report-by-task fixture measures 79 cells.

| File and renderer | Text source | Report | Direct layout references | Fixture width or scope |
| --- | --- | --- | --- | --- |
| src/cli/accounts-import.ts:renderBlock | CLI | - | Inline / indirect | Unmeasured |
| src/cli/agents-output.ts:renderAgents | CLI | Direct | Report, grid | Unmeasured |
| src/cli/agents-output.ts:renderAgentsLatest | CLI | Direct | Report, grid | Unmeasured |
| src/cli/answer-output.ts:renderAskAnswer | CLI | Direct | Report | Unmeasured |
| src/cli/answer-output.ts:renderQuestions | CLI | Direct | Report | Unmeasured |
| src/cli/answer-output.ts:renderAnswerReceipt | CLI | Direct | Report | Unmeasured |
| src/cli/answer-output.ts:renderResults | CLI | Direct | Report | Unmeasured |
| src/cli/autonomy.ts:renderAutonomyStatus | CLI | - | Inline / indirect | 77 |
| src/cli/capabilities-output.ts:renderCapabilities | CLI | Direct | Report, grid | 77 |
| src/cli/console-state.ts:renderConsole | CLI | - | paint | Full-screen console |
| src/cli/console-state.ts:renderConsoleLines | CLI | - | table, wrap | Full-screen console |
| src/cli/handoff-output.ts:renderHandoffReceipt | CLI | Direct | Report | 77 |
| src/cli/handoff-output.ts:renderHandoffs | CLI | Direct | Report, grid | 110 |
| src/cli/help.ts:renderCommandHelp | CLI | Direct | LayoutReport, wrap | 80 |
| src/cli/help.ts:renderHelp | CLI | - | paint | 79 |
| src/cli/help.ts:renderOverview | CLI | Direct | LayoutReport, blank, paint, wrap | 79 |
| src/cli/init.ts:formatActionPolicyInitPreview | CLI | - | Inline / indirect | Unmeasured |
| src/cli/intake-output.ts:renderIntake | CLI | Direct | Report, grid | 76 |
| src/cli/intake-output.ts:renderIntakeChange | CLI | Direct | Report, grid | 54 |
| src/cli/launch-check.ts:renderLaunchCheck | CLI | - | Inline / indirect | Unmeasured |
| src/cli/learn-output.ts:renderLearnList | CLI | Direct | Report, grid | 55 |
| src/cli/learn-output.ts:renderLearnAccepted | CLI | Direct | Report, grid | Unmeasured |
| src/cli/learn-output.ts:renderLearnChange | CLI | Direct | Report | 70 |
| src/cli/output.ts:renderRuntimeModels | CLI | - | Inline / indirect | 0 |
| src/cli/output.ts:renderRoster | CLI | - | Inline / indirect | 0 |
| src/cli/output.ts:renderRoles | CLI | - | Inline / indirect | 76 |
| src/cli/output.ts:renderStatus | CLI | Direct | LayoutReport | 60 |
| src/cli/output.ts:renderStatusDefault | CLI | Direct | LayoutReport, heading | 65 |
| src/cli/output.ts:renderBacklog | CLI | - | table | 52 |
| src/cli/output.ts:renderBoard | CLI | - | Inline / indirect | 80 |
| src/cli/output.ts:renderBudget | CLI | - | Inline / indirect | 74 |
| src/cli/output.ts:renderBoardColumns | CLI | - | Inline / indirect | 80 |
| src/cli/output.ts:renderDoctor | CLI | Direct | LayoutReport | 15 |
| src/cli/output.ts:renderProjects | CLI | - | Inline / indirect | 37 |
| src/cli/output.ts:renderQueue | CLI | - | table | 22 |
| src/cli/output.ts:renderTurns | CLI | - | moment | 67 |
| src/cli/output.ts:renderOrphans | CLI | - | table | 68 |
| src/cli/output.ts:renderOrphanCleanup | CLI | - | Inline / indirect | 30 |
| src/cli/output.ts:renderQueueShow | CLI | - | Inline / indirect | 17 |
| src/cli/output.ts:renderModelsStatus | CLI | - | Inline / indirect | 12 |
| src/cli/output.ts:renderExecutionBudgetStatus | CLI | - | Inline / indirect | 16 |
| src/cli/output.ts:renderReport | CLI | Direct | LayoutReport, Report, moment | 79 |
| src/cli/output.ts:renderUsage | CLI | - | Inline / indirect | 61 |
| src/cli/output.ts:renderLimits | CLI | - | Inline / indirect | 38 |
| src/cli/output.ts:renderTotal | CLI | - | table | 78 |
| src/cli/pet.ts:renderPet | CLI | - | Inline / indirect | 21 |
| src/cli/reset-output.ts:renderResetPlan | CLI | Direct | Report | Unmeasured |
| src/cli/reset-output.ts:renderUndoPlan | CLI | Direct | Report | Unmeasured |
| src/cli/reset-output.ts:renderLifecycleReceipt | CLI | Direct | Report | Unmeasured |
| src/cli/roadmap.ts:renderRoadmap | CLI | - | wrap | 23 |
| src/cli/room-output.ts:renderRooms | CLI | Direct | Report | Unmeasured |
| src/cli/room-output.ts:renderRoomInbox | CLI | Direct | Report, moment | Unmeasured |
| src/cli/room-output.ts:renderRoomInboxResult | CLI | Direct | Report | Unmeasured |
| src/cli/room-output.ts:renderRoomPreview | CLI | Direct | Report | Unmeasured |
| src/cli/room-output.ts:renderRoomResult | CLI | Direct | Report | Unmeasured |
| src/cli/schedule-output.ts:renderScheduleList | CLI | Direct | Report, grid, moment | 82 |
| src/cli/schedule-output.ts:renderScheduleRun | CLI | Direct | Report | 33 |
| src/cli/schedule-output.ts:renderScheduleChange | CLI | Direct | Report | 23 |
| src/cli/sdlc-output.ts:renderSdlcConfiguration | CLI | Direct | LayoutReport | 70 |
| src/cli/sdlc-output.ts:renderSdlcCheck | CLI | Direct | LayoutReport | Unmeasured |
| src/cli/sdlc-output.ts:renderSdlcSync | CLI | Direct | LayoutReport | Unmeasured |
| src/cli/sdlc-output.ts:renderSdlcSurvey | CLI | Direct | LayoutReport | 29 |
| src/cli/sdlc-output.ts:renderSdlcQueue | CLI | Direct | LayoutReport, grid | 36 |
| src/cli/sdlc-output.ts:renderSdlcAudit | CLI | Direct | LayoutReport | 50 |
| src/cli/sdlc-output.ts:renderSdlcRelease | CLI | Direct | LayoutReport, grid, moment | 78 |
| src/cli/sdlc-output.ts:renderSdlcMetrics | CLI | Direct | LayoutReport, grid, moment | 80 |
| src/cli/sdlc-output.ts:renderSdlcCosts | CLI | Direct | LayoutReport, grid | 39 |
| src/cli/sdlc-output.ts:renderAuthorization | CLI | Direct | LayoutReport, moment | 46 |
| src/cli/sdlc-output.ts:renderSdlcMerge | CLI | Direct | LayoutReport | 36 |
| src/cli/sdlc-output.ts:renderSdlcReceipt | CLI | Direct | LayoutReport | Unmeasured |
| src/cli/sdlc-output.ts:renderSdlcReadback | CLI | Direct | LayoutReport, Report | Unmeasured |
| src/cli/sdlc-output.ts:renderSdlcTrain | CLI | Direct | LayoutReport, moment | Unmeasured |
| src/cli/settings-edit.ts:renderEditPreview | CLI | - | Inline / indirect | 29 |
| src/cli/settings-output.ts:renderSettingsRows | CLI | Direct | Report | Unmeasured |
| src/cli/settings-output.ts:renderSdlcSetting | CLI | Direct | Report | Unmeasured |
| src/cli/settings-output.ts:renderSettingsConfirmation | CLI | Direct | Report | Unmeasured |
| src/cli/settings-output.ts:renderSettingsPreview | CLI | Direct | Report, heading | Unmeasured |
| src/cli/settings-output.ts:renderSettingsReceipt | CLI | Direct | Report | Unmeasured |
| src/cli/settings-output.ts:renderSettingsRejected | CLI | Direct | Report | Unmeasured |
| src/cli/source-output.ts:renderSourceAdd | CLI | Direct | Report | 51 |
| src/cli/source-output.ts:renderSourceList | CLI | Direct | Report, grid, moment | 62 |
| src/cli/study-output.ts:renderStudyList | CLI | Direct | Report, grid | 114 |
| src/cli/study-output.ts:renderStudyShow | CLI | Direct | Report, grid | 37 |
| src/cli/study-output.ts:renderStudyReceipt | CLI | Direct | Report, grid | 73 |
| src/cli/study-output.ts:renderExperiments | CLI | Direct | Report, grid, pair, wrap | 76 |
| src/cli/study-output.ts:renderStudyEvidence | CLI | Direct | Report | 73 |
| src/cli/study-output.ts:renderSynthesisReadiness | CLI | Direct | Report | 78 |
| src/cli/tail-render.ts:renderTailEvent | CLI | - | Inline / indirect | 17 |
| src/cli/task-output.ts:renderTaskShow | CLI | Direct | Report | 60 |
| src/cli/task-output.ts:renderReviewDecision | CLI | Direct | Report | Unmeasured |
| src/cli/task-output.ts:renderTaskCancel | CLI | Direct | Report | 60 |
| src/cli/task-output.ts:renderBacklogResult | CLI | Direct | Report, grid | 60 |
| src/cli/task-output.ts:renderGroom | CLI | Direct | Report, grid | 50 |
| src/cli/task-output.ts:renderReleaseList | CLI | Direct | Report | 41 |
| src/cli/task-output.ts:renderReleaseShow | CLI | Direct | Report | 41 |
| src/cli/upgrade-output.ts:renderUpgradePlan | CLI | - | Inline / indirect | 55 |
| src/cli/upgrade-output.ts:renderStoppedPlan | CLI | - | Inline / indirect | 56 |
| src/cli/upgrade-output.ts:renderStoppedResults | CLI | - | Inline / indirect | 60 |
| src/cli/upgrade-output.ts:renderRecoveryStatus | CLI | - | Inline / indirect | 46 |
| src/cli/upgrade-output.ts:renderBudgetResult | CLI | - | Inline / indirect | 27 |
| src/cli/upgrade-presentation.ts:renderStep | CLI | - | Inline / indirect | 50 |
| src/cli/upgrade-presentation.ts:renderPlan | CLI | - | Inline / indirect | 26 |
| src/cli/upgrade-presentation.ts:renderOperation | CLI | - | Inline / indirect | 46 |
| src/cli/upgrade-presentation.ts:renderBlocked | CLI | - | Inline / indirect | 76 |
| src/cli/upgrade-presentation.ts:renderMenu | CLI | - | Inline / indirect | 17 |
| src/cli/upgrade-presentation.ts:renderWait | CLI | - | Inline / indirect | 80 |
| src/cli/upgrade-presentation.ts:renderSummary | CLI | - | Inline / indirect | 75 |
| src/cli/upgrade-restore-state.ts:renderRestoreTransitionTable | CLI | - | table | 320 |
| src/cli/watch.ts:renderActivity | CLI | - | paint, wrap | 31 |
| src/cli/worktrees-output.ts:renderWorktrees | CLI | Direct | Report, grid, moment | 34 |
| src/cli/worktrees-output.ts:renderTidyPreview | CLI | Direct | Report, grid | 47 |
| src/cli/worktrees-output.ts:renderTidyResult | CLI | Direct | Report, grid | 30 |
| src/hub/bench.ts:formatRuns | Hub | - | Inline / indirect | 77 |
| src/hub/bench.ts:formatReport | Hub | - | Inline / indirect | 99 |
| src/hub/bench.ts:formatCompare | Hub | - | Inline / indirect | 99 |
| src/hub/checkpoint-fields.ts:renderCheckpoint | Hub | - | Inline / indirect | 19 |
| src/hub/claude-failure-stage.ts:formatClaudeFailure | Hub | - | Inline / indirect | 51 |
| src/hub/delivery-hints.ts:renderHeldHint | Hub | - | Inline / indirect | 43 |
| src/hub/delivery-public.ts:renderHeldInbox | Hub | - | Inline / indirect | 0 |
| src/hub/dogfood.ts:formatDogfood | Hub | - | Inline / indirect | 43 |
| src/hub/envelope.ts:renderDigest | Hub | - | Inline / indirect | 2002 |
| src/hub/guidance-variants.ts:renderGuidanceVariantV1 | Hub | - | Inline / indirect | Guidance payload for agents |
| src/hub/hub-check.ts:renderHubCheck | Hub | - | Inline / indirect | Unmeasured |
| src/hub/hub-check.ts:renderHubCheckUnavailable | Hub | - | Inline / indirect | Unmeasured |
| src/hub/invocations.ts:renderInvocationResult | Hub | - | Inline / indirect | 109 |
| src/hub/lean-quality-delta.ts:renderLeanDelta | Hub | - | Inline / indirect | Unmeasured |
| src/hub/memory-profile-check.ts:formatMemoryProfileCheck | Hub | - | Inline / indirect | 27 |
| src/hub/memory-stale-anchors.ts:formatMemoryStaleAnchors | Hub | - | Inline / indirect | 59 |
| src/hub/person-steps.ts:formatPersonSteps | Hub | - | Inline / indirect | Unmeasured |
| src/hub/report.ts:formatUsage | Hub | - | Inline / indirect | Internal report section, no separate view |
| src/hub/report.ts:formatReport | Hub | - | Inline / indirect | 81 |
| src/hub/report.ts:formatPerson | Hub | - | Inline / indirect | 14 |
| src/hub/report.ts:formatTaskReport | Hub | - | Inline / indirect | 116 |
| src/hub/research.ts:formatResearch | Hub | - | Inline / indirect | 106 |
| src/hub/research.ts:formatAddons | Hub | - | Inline / indirect | 108 |
| src/hub/review-brief.ts:renderFindingAnchor | Hub | - | Inline / indirect | 32 |
| src/hub/review-brief.ts:renderSpecTaskReport | Hub | - | Inline / indirect | 57 |
| src/hub/review-brief.ts:renderCodeSymbols | Hub | - | Inline / indirect | Measured within review brief |
| src/hub/review-brief.ts:renderReviewBrief | Hub | - | Inline / indirect | 179 |
| src/hub/review-comments.ts:renderReviewComment | Hub | - | Inline / indirect | Owner-facing hub delivery |
| src/hub/schedules.ts:formatInZone | Hub | - | Inline / indirect | 16 |
| src/hub/ui.ts:renderDashboard | Hub | - | Inline / indirect | Web dashboard |
