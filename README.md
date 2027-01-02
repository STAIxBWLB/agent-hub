# agent-hub

A hub on your own machine where coding agents work together as one team. Claude
Code, Codex, Kimi Code, Pi and a hub-owned local worker (plus Qwen Code, Jcode and
Antigravity if you want them) share a message bus, a task board and a memory, each
connected through its own native interface.

Status: 0.76.0, control protocol 17 (accepts 16). Bun + TypeScript, one loopback daemon per
project. Site: [agent-hub.staix.net](https://agent-hub.staix.net).

Inspect bounded task and attempt metadata with `ahub lineage show`; admit external
references through the current task role with `ahub lineage link`. References remain
declared and never cause an external fetch. See [execution lineage](docs/operations.md#execution-lineage-1220-t2).

## Quick start

Choose one way to install the CLI.

### Standalone install

The npm launcher needs [Bun](https://bun.sh) <!-- facts:bun-floor -->1.5.0<!-- /facts:bun-floor --> or later on PATH.

Keep the directory printed by `bun pm bin -g` on `PATH` in new shells.

```sh
bun add -g @staix/agent-hub
ahub version
```

### Install with asuite

With [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) on macOS or Linux, preview the selection, then install and check which executable your shell finds.

```sh
export PATH="$HOME/.local/bin:$PATH"
asuite install ahub --dry-run
asuite install ahub
command -v ahub
ahub version
```

Release builds include a standalone executable with an embedded runtime for macOS arm64 and Linux x64. Check the installer preview for the artifact selected on your machine. The npm launcher remains available for other targets and source-based features.

Keep `$HOME/.local/bin` first on `PATH` in new shells. If you have a standalone Bun copy, [switch to the managed launcher](docs/quickstart.md#switch-from-a-standalone-bun-install) before running `ahub setup`. Use `asuite update ahub` for the Suite-managed copy.

### Set up the hub

Run `ahub setup` explicitly to install the Claude plugin and hooks. The Suite executable of 0.71.0 or later runs it through Bun and its matching npm package. With the compiled 0.70.0 CLI, use `bun x --package @staix/agent-hub@0.70.0 ahub setup`. `asuite sync` only places Suite-managed registrations. Then run these project commands from the directory you want to initialize.

```sh
ahub setup
ahub init
ahub up
```

`ahub up` opens the default agents (claude and codex; choose them at `ahub setup`,
skip them with `--no-agents`) through `terminal.open` or Orca. Where it cannot, it
names the command; run the agents you use by hand, one terminal each, and talk to them:

```bash
ahub claude                                  # Claude Code with the hub channel
ahub codex                                   # Codex TUI, attached through the hub
ahub say "Each of you: reply with your name."
ahub ui                                      # the web dashboard
```

If a verified daemon child is still starting after 12 seconds, `ahub up` reports
its PID and keeps waiting for readiness. Completed starts write phase timings to
`hub.log`; [startup diagnostics](docs/operations.md#install-and-start) explains
the 120-second outer bound and the next step for unconfirmed readiness. The log also names
what blocked the daemon when it can; see [loop delay](docs/operations.md#control-write-timing-and-loop-delay-1126).

`ahub setup` also installs the hub's own skills for Codex, Kimi, Qwen, Jcode, Pi and agy behind a
`.ahub-skill.json` marker (`ahub setup --undo` removes only unmodified trees it wrote; on an agent-suite
install the skills are suite-owned links that setup leaves alone and `ahub doctor` grades by package
version, see [hub skills on other hosts](docs/operations.md#hub-skills-on-other-hosts-1622)), and registers
agent-hub as a plugin of the family console
([agent-console](https://github.com/STAIxBWLB/agent-console), `acon ui`): the same dashboard
appears there as **Hub**, with a panel for every registered project, and pending approvals, reviews assigned
to you, questions agents ask you and, where acon supports them, unread results reach the
console inbox. The plugin is `@staix/agent-hub/ui-plugin`; it uses the dashboard manager's
own listing and forwarding, and an answer, a result receipt or a review comment sent from
acon goes through a manager port of its own that needs acon's verified person.
The plugin also feeds the console's Space view (Flat, Room and 3D): each project is its
own group, agents become actors at their desks, the task board's columns become zones,
and task links and recent messages become links. The scene carries labels and states only, never message bodies or details.

`ahub init --dry-run --json` shows what init would write. On a new project at a
terminal, `ahub init` asks each main setting with its default before writing; flags
such as `--agents`, `--sdlc`, `--conductor` or `--no-specs` set them directly, and `--yes` takes the
defaults. The
[Quickstart](docs/quickstart.md) walks through a first session and a working day,
including [a new project with SDLC advise or enforce](docs/quickstart.md#a-new-project-with-sdlc-advise-or-enforce).

## What you get

- **Bounded visual explanations.** Ordinary local peers can post a diagram,
  comparison, table or before/after view with `hub_visual`. acon renders the
  screened record; the standalone dashboard shows text/source, and peers receive
  only a stub. [Limits and privacy](docs/operations.md#bounded-visual-attachments-1058).
- **Peers, not a pipeline.** Any agent can message the others. Messages are batched
  into digests, priorities decide what interrupts a turn, and delivery survives
  restarts.
- **Optional decision routing.** Hub-owned decision routes can consult a loopback
  adec policy. Shadow records the proposal while keeping the current model and
  effort. A person can enable enforce to apply a validated model and effort.
  Stage routes use bounded numeric evidence and a deterministic fallback;
  whole-wire sizing conservatively counts UTF-8 JSON bytes, including Unicode.
  A local decision route can also carry an activity and tier profile: a Table
  maps both to a model, Shadow compares an adec proposal without blocking the
  turn, and Auto lets adec choose among the eligible targets. See the
  [operator section](docs/operations.md#optional-activity-profile-2196).
  See the [stage contract](docs/design/model-routes.md) and
  [configuration and privacy limits](docs/operations.md#optional-adec-decision-route-554).
- **Live model selection.** A person can set a supported peer's next-turn model
  with `ahub model set`, without restart or reload. Headless Kimi 2.5.2 has an
  exact-version ACP setter receipt; other ACP kinds remain unsupported.
  Active turns stay unchanged;
  [status distinguishes pending and unsupported selection](docs/operations.md#live-peer-model-overrides-1317).
  When no model is configured, `ahub status` shows the last model a peer's finished
  turn reported, graded `observed (served)` or `observed (session)`.
- **A shared task board.** Work is proposed, accepted, done and reviewed through hub
  tools. Roles cover planning and implementation; the reviewer role is audit-only.
  Up to eight planners can serve, each task bound to one; `routing.toml` picks
  owners by task class (among adjacent same-kind peers of one preference rank that
  tie on workload and quota, and all report a quota pace, the account burning its
  window slowest goes first), and owners of overlapping work are told what changed. A
  peer that accepted or finished a task never reviews it. When AREV stops after two
  failed runs of a head, the person (`ahub task assign <id> arev --role reviewer`) or
  the conductor (`hub_task_assign`) can ask for one more run. Before retrying,
  [inspect the retained output](docs/sdlc.md#inspect-a-failed-arev-run-2299)
  at the path in the notice. Treat the transcript as sensitive. AREV approval requires
  a passing gate and an approving record. With `github_review = "arev"`, that
  record satisfies the GitHub approval requirement for the same PR, head and
  merge base, if its reviewer is also independent of every peer that filed the
  head as a change. Check `ahub sdlc status <id>` before the hub verdict.
  If the gate names only verified
  blockers carried from earlier heads of the same PR, the approved record
  stays in review without another rejection. Once those findings are
  settled, the hub checks the record again without a new run or submission.
  A `changes_requested` record returns
  the task with its open Important IDs even when the gate passes. A review request lists
  the task's acceptance criteria by id, and a done report can name deliverable
  files that the hub hashes itself, so an approval binds the bytes reviewed, and
  `ahub deliverables` lists them. Extra
  Claude Code instances can implement in their own worktree, in a terminal or
  headless with one session per task. `ahub sdlc metrics` reads lead times,
  rework and stalls from board history, and
  optional control bands turn a breach into a backlog card. `ahub roadmap` groups
  work into board-backed milestones with computed task, cached issue, spec and
  train progress; private tasks appear only as counts. Planner/conductor edits
  are separate from the person's done/dropped decisions ([roadmap](docs/design/roadmap.md)). `ahub roadmap check` reports drift:
  an issue the repository keeps open on purpose is skipped by its fixed `tracking` label, and `roadmap.spec_ack_since` bounds the
  merged-change rule to work merged at or after that date. The dashboard's Roadmap view and the
  console's Roadmap panel show its lanes and progress. Work that belongs to
  another project running agent-hub on this machine goes onto that project's board
  with `ahub task handoff` (agents: `hub_task_handoff`), and its state changes come
  back as task messages.
  Who conducts and plans, and which peers hold the audit-only reviewer role, is chosen at
  `ahub init` (`--conductor`, `--planner`, `--reviewer`). Use `ahub roles` for the
  running hub. Its worker previews show delivery readiness and advice for the
  next launch without changing sessions or deciding task eligibility.
  `ahub doctor` checks roles and local planner settings even when the hub is stopped.
  AREV reviews submitted tasks. For a PR, every filing names its full 40-character head
  commit in `refs.commit`, the first one included. The person may record an override directly with
  `hub_review`. A configured conductor can assign a task reviewer with
  `hub_task_assign` (`role: reviewer`). If you are the assigned reviewer of
  another peer's public task, you can also [instruct the managed Claude
  conductor](docs/design/task-board.md#instructed-task-decisions-2252) in
  intent mode. Name the task ID, one verdict and the full filed SHA. The hub
  records the conductor as actor. Each instruction is valid once. Use your
  terminal when the verdict requires review coverage.
  `ahub arev <id> show` reads a task's review, `run` requests one, `record`
  applies a finished one to the board and `gate` checks the result. Each
  `resolve` or `decide` needs its own exact instruction in the managed
  Claude conductor session
  ([command contract](docs/specs/2026-12-17-arev-conductor-contract.md)). The
  conductor must run interactively, and a project without one is conducted by
  the person from `ahub console`
  ([choosing roles](docs/roles.md#choosing-who-conducts-plans-and-reviews)).
  To [record a project goal](docs/memory.md#long-term-task-integration), type
  `/agent-hub:ahub run goal new Ship public docs` in the conductor's managed Claude session.
  Each link, state change, completion or lease claim needs its own exact instruction.
  Only the person can override another machine's lease in a terminal.
  The conductor can read public board releases with `ahub release list`. For
  a write, type an [exact release instruction](docs/operations.md#board-release-instructions-2257)
  in its managed Claude session. Recording shipment on the board grants no
  permission to tag or publish.
  On the person's instruction, under the managed `AGENTS.md` rule, that conductor may
  also run the person's SDLC steps (`ahub sdlc accept`, `accept-departure`, `record`,
  `release-assign`, `train` (not `report`) and `plan-review`), recorded under the
  conductor's name. `record`, `release-assign`, `train cut`, `train configure` and
  `plan-review` need a hub which announces `sdlc_person_steps`; on an older one
  (0.66.0 included) the person runs them from a terminal and a conductor on the
  newer CLI is refused before sending, so upgrade the hub first. `accept` and
  `accept-departure` send their own requests. Starting in 0.67.0, the hub
  records an instructed departure under the conductor's name for the current PR
  head. On 0.66.0 the person records it from a terminal. `train report` is a
  console read outside the grant
  ([person steps](docs/sdlc.md#spec-acceptance-481-s1)).
  With the lifecycle on, changes under `[security]` paths need a recorded security
  pass, and `ahub sdlc audit start|show` runs a read-only security audit with a
  coverage ledger ([security pass and audit](docs/sdlc.md#security-pass-for-sensitive-paths-hub-task-895-1403-a2)).
  For a PR already merged outside the hub, [merged PR adoption](docs/sdlc.md#adopting-a-pr-merged-outside-the-hub-1328-t3) verifies its recorded head and releases dependents: `ahub sdlc adopt-merge <task> --pr <n>`.
  An explicitly superseding task may [carry existing spec consent](docs/sdlc.md#spec-acceptance-481-s1) for the same repository and issue when the host verifies an unchanged body.
  A case-only difference in a GitHub owner or repository name keeps the same identity in SDLC receipts and build-entry checks and does not invalidate evidence ([entry diagnostics](docs/design/task-board.md#entry-diagnostics-1328-t2)).
  `ahub sdlc readback start|show` asks a fresh reader to state a spec issue back before you accept it, as a report and never a gate ([spec read-back](docs/sdlc.md#spec-read-back-1658)), and an optional `[risk]` table sets the minimum review a change owes ([risk tier](docs/sdlc.md#minimum-review-by-risk-tier-1645)).
  Fresh Kimi reviews run periodic isolation checks off the hub event loop;
  verdict and task-tool authority still require the complete synchronous fence
  ([measurements and limits](docs/verification/2026-11-07-kimi-review-watch-1284.md)).
- **Research campaigns.** `ahub study` keeps a multi-unit study contract as a draft
  (a planner drafts it with `hub_study_draft`); only the person approves it, which
  creates one task per unit, and `ahub study show` reads coverage per unit and
  source. A unit is covered by its owner's `hub_study_handoff` with evidence, not by
  a done task. Experiment attempts are recorded with `hub_experiment_record` and read
  with `ahub study experiments`, each value naming where it came from. Covered by
  source and fixture tests only so far: no real campaign has run on this repository
  ([dogfood](docs/dogfood.md#operations)).
- **Design specs.** Markdown specs with `id` and `type` frontmatter name the paths
  they govern. `ahub specs check` validates their links and reports specs that are
  stale against their covered sources, the hub names the specs covering a task, and
  agents read them with `hub_specs`. The hub records the ids it announces and
  the spec digests returned by attributed `covers` calls. The [research export](docs/research.md#covering-spec-reads)
  distinguishes unread guidance from missing observations and withholds private ids.
  A person can stamp a review offline with `ahub specs stamp` or confirm one
  [previewed plan](docs/operations.md#design-spec-inspection) to the configured conductor
  in its managed Claude session. Fixture-tested only so far: this repository's own specs in
  `docs/design/` are unstamped drafts ([dogfood](docs/dogfood.md#operations)).
  The [guidance variant contract](docs/design/guidance-experiments.md) defines
  immutable advisory role proposals and private task-local lifecycle storage.
  `ahub guidance create|list|show|withdraw` and the MCP tools share task authority
  and public projections; the producer console's Guidance panel is read-only.
  Its **Read lineage** button shows a selected task's
  [execution lineage](docs/operations.md#execution-lineage-1220-t2) in agent-console 0.4.4.
  Section diffs remain advisory, without activation, permissions or probes.
  `ahub guidance probe register|start|show|cancel` (the person or the configured
  conductor) records a bounded private probe declaration. Live start is off by
  default: a hub started with `AGENTHUB_LIVE_GUIDANCE_PROBE_ID` runs that one
  preregistered pilot, started only by the configured conductor, on the pinned
  campus model with per-run limits
  ([guidance probes](docs/design/guidance-probes.md)).
- **Shared memory.** Decisions, contracts, fails and findings are kept through the
  first-party [`@staix/agent-mem`](https://github.com/STAIxBWLB/agent-mem) library,
  in process (short- and long-term tiers, a typed graph,
  git sync between machines). Agents get
  it as a recall preface, as briefs on a task, and through bounded search tools.
  Captured tool events expire after 14 days by default, and new captures can delete
  them from disk ([retention windows](docs/memory.md#hub-memory-integration)).
  Managed headless peers can save compact `amem:` records from final answers; the
  hub follows amem's `records` policy and removes record lines from shared replies
  ([details](docs/memory.md#agent-authored-records-1320)). A scheduled memory review,
  off by default, is the person's switch: `ahub memory review on|off|status`
  ([scheduled review](docs/memory.md#scheduled-review-and-its-switch-1329-part-1)).
- **Local and on-prem models.** Pi and the local worker can run on DGX or local MLX
  through an authenticated relay. Tasks marked as PII stay on the on-prem worker.
  Pi can checkpoint and continue after a tool-step ceiling, within a configured
  continuation allowance; exhausted ceilings and model failures have distinct
  task-move reasons ([Pi operations](docs/operations.md#pi-with-dgx-and-mlx)).
  For Pi or local-worker completion refusals after a managed commit, see
  [tool refusal diagnostics](docs/operations.md#pi-tool-refusals-exit-causes-and-idle-automatic-restart)
  and check the task and pull request before re-filing.
- **Guard rails.** The local worker and Pi run in a sandbox, and peer-issued writes
  and shell commands wait for your approval unless you choose a looser permission mode.
  Peer-issued publish, external-write, destroy and install calls ask a person in every mode for
  Claude Code, the local worker, Pi, hub-owned ACP peers such as Kimi and the
  approval requests Codex sends, wherever the hub sees the call before it runs;
  `ahub status` names each peer where it cannot. The opt-in floor
  (`action_policy.floor`, which `ahub autonomy on` sets) lets a push of a non-default
  branch to `origin` and `gh pr create|comment|review|merge` in the project's own
  repository run without asking; force, default-branch and tag pushes and releases
  still ask. A person can opt out of always-ask prompts for new projects with
  `ahub setup --action-policy-enabled false`; existing projects and other
  safeguards are unchanged. Every message records its sender's origin, and a
  session that is not the project's own peer appears as `<peer>~<origin>` with
  none of that peer's roles: sessions are distinguishable, which is provenance,
  not authentication.
  A managed Claude session can run hub commands on the person's typed instruction
  (`/agent-hub:ahub`); a project with no retained choice starts in `intent` mode, and the
  person changes it from a terminal with `ahub settings set instructed.mode off|exact|intent`.
  The configured conductor needs an exact `task assign <id> <peer> --role planner`,
  `task unassign <id>` or `task escalate <id>` instruction for those operations.
  If a move was saved but delivery is unconfirmed, inspect the task and queue before
  issuing another instruction. See the [instructed task examples](docs/design/task-board.md#instructed-task-decisions-2252).
  Budgets forecast when each quota window would reach its limit (`ahub budget`) and pause an
  agent before it runs out of quota (at 99% of a window by default, the
  `budget.gate` setting; the opt-in `budget.rotate` for hub-owned sessions is off by default, and its `shadow` mode only reports when a session would rotate). AREV reviews PRs. A peer needs explicit assignment to act as reviewer. An instructed conductor records your verdict without taking your reviewer role. `review.max_minutes` caps the native review child. The former reviewer-pool quota filter is no longer used. Recovery never
  replays an effect whose outcome is unknown.
- **Operations.** A terminal console and a local dashboard, one hub per repository or
  worktree with a machine-wide view, live settings reload, machine-local schedules
  that propose tasks by interval or by a `cron` expression in a time zone
  (`ahub schedule list`), a one-confirmation autonomy
  preset (`ahub autonomy on|off|status`), a worktree shelf that lists live and
  settled worktrees and removes the safe ones only on your confirmation
  (`ahub worktrees`), questions an agent asks you with `hub_ask` (answered with
  `ahub answer`, the console's `A` or the acon inbox), the results of runs you
  started (`ahub results`), a person-requested handover of a peer to a waiting
  standby session (`ahub peer takeover`), structural config
  (instances, review, lifecycle) edited with a validated diff and a backup from the
  console or a dashboard settings session, token usage and quota
  history (`ahub usage` and the dashboard's Usage view), the dashboard's Overview of
  throughput, board pulse and peer health, `ahub projects move` for a repository
  you moved, and `ahub upgrade`, which carries running sessions across versions.

## Upgrading

Background: on 2026-12-07 the hub pinned agent-review 0.20.1 (contract 1.1.0) while the installed arev 0.21.0 (contract 1.2.0) wrote to the same ledger. The hub now declares agent-review as `>=0.37.0 <1.0.0` and loads its core only at a supported contract major (#2024).

Run `ahub upgrade` in a project while its hub is running (`--project` selects
another); other projects keep their version. Update the CLI with `asuite update ahub` for a Suite installation or
`bun add -g @staix/agent-hub@<version>` for a standalone Bun installation.
Follow the plugin repair command in `ahub doctor` to refresh the installed plugin separately. From 0.71.0 the
Suite executable runs project upgrades through its matching npm package with Bun on PATH. The compiled
0.70.0 CLI refuses them: update it first, or run
`bun x --package @staix/agent-hub@<version> ahub upgrade --to <version>` in the project. `ahub upgrade` names the
required step when either is older than the daemon it installed. Read the notes for your version in
the [Quickstart](docs/quickstart.md) ("Upgrading to ...") and the
[Changelog](CHANGELOG.md) first: some releases need a one-time step, such as
refreshing an agent's MCP entry.
The Orca preflight checks connected panes within the selected projects and
reports malformed inventory on the projects it affects.

The Claude plugin and the Codex and Jcode hub tools prefer a native agent-suite
relay that advertises MCP relay contract v1 and fall back to the bundled relay
otherwise; see
[the relay contract](docs/specs/relay-contract.md).

Agent CLIs update themselves. `ahub agents` shows which installed versions the hub
accepts, `ahub agents trust <id> <version>` accepts an untested one on this
machine, and the hub tells the planner when an installed version is not verified.
Only the agent-hub source project files backlog cards for CLI drift.
Before trusting Kimi Code 2.11.0 for `kimi-review`, read [what an organization
account adds to the reviewer
prompt](docs/verification/2026-12-26-kimi-2110-client-configs.md).
`ahub agents install pi` pins a verified Pi and reports whether the running
project can use it on the next start. See [Pi overrides and live drift
checks](docs/operations.md#pi-with-dgx-and-mlx).

Qwen Code dual-output 0.27.0 and 0.27.1 are qualified by source and account-free macOS arm64 checks ([0.27.0](docs/verification/2026-11-10-qwen-0270-dual-output.md), [0.27.1](docs/verification/2026-11-10-qwen-0271-dual-output.md)) (supported from 0.36.0 once a hub is upgraded); real-model turns and live TUI use here remain unverified. A hub deny keeps later input fenced until a new personal turn completes or a verified fresh generation starts; see [Qwen TUI operations](docs/operations.md#qwens-own-tui-driven-through-dual-output-286-part-3).

Before you migrate a memory home with `amem`, read
[memory profiles and rollout](docs/memory.md#selected-memory-profile). Every hub that
uses the home must run a version that understands the new layout.
Machine sync uses amem's public writer attestation; status and the dashboard
show an unverified writer's cause and the person-run next step.

## Where it is going

- **Curated memory** ([#412](https://github.com/STAIxBWLB/agent-hub/issues/412)):
  compression, removal, correction and failure-driven management, each shipped only
  after its contract and a measurement.
- **Every agent able to do its share** ([#418](https://github.com/STAIxBWLB/agent-hub/issues/418)).
- **Measured, not assumed.** Add-ons and memory are kept or dropped by controlled
  comparisons ([#248](https://github.com/STAIxBWLB/agent-hub/issues/248),
  [#258](https://github.com/STAIxBWLB/agent-hub/issues/258)).

Live checks that still need a real account or a person are listed in the
[release verification report](docs/verification/2026-11-11-0.37.0.md) and the
[smoke checklist](docs/smoke.md).

## Documentation

Use `ahub export --format jsonl --read-only` to export the current project's event metadata while its hub is stopped. Pass the returned cursor to resume. Task rows say what happened (event, state, class) and usage rows name the provider and served model when the hub recorded them; PII rows carry neither. If you push the export to agent-server, update the server and the `asrv` CLI on every pushing machine to 0.7.8 or later first; older ones refuse rows with `specsFreshness`. [Event export and cursor recovery](docs/events.md#read-only-event-export)

| Read | For |
| --- | --- |
| [Quickstart](docs/quickstart.md) | install, the first session, a working day, upgrade notes |
| [Managed model routes](docs/operations.md#follow-dot-serving-decisions-2552) | Preview pins offline and opt in to following adopted dot combos and gateway changes without restarting the relay |
| [Operations guide](docs/operations.md) | console, task flow, Pi and models, dashboard, projects, upgrade and recovery |
| [Jcode MCP isolation check](docs/operations.md) | `ahub doctor`, the roster preflight and the `ahub init` preview list every extra MCP server a hub-owned Jcode would load, with its source file (search the operations guide for "Isolation check") |
| [Private creation receipts](docs/operations.md#private-creation-receipts-2597-1824) | optional and off by default: a receipt for a task you create with an explicit class, with a lookup if the reply is lost |
| [Hub memory](docs/memory.md) | how memory is stored, shared and recalled |
| [Security notes](docs/security.md) | what the hub defends and what it does not |
| [Design spec](docs/specs/2026-09-19-agent-hub-design.md) | how it is built and why |
| [Smoke checklist](docs/smoke.md) | what has been verified against real agents |
| [Influences](docs/influences.md) | projects whose features informed agent-hub |
| [Changelog](CHANGELOG.md), [Contributing](CONTRIBUTING.md) | releases and how to contribute |

Coding agents that work on this repository follow [`AGENTS.md`](AGENTS.md) and
[`docs/agent-notes/`](docs/agent-notes/).
The managed agent guidance explains the marker-only no-reply path for a delivery that needs no answer (#1550).

## License

MIT
