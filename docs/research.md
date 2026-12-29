# Research records

Opt-in records of how each task went, kept across projects for management and research (#247). They are built from a
project's `events.jsonl` and, since schema v2 (#1277), from read-only views of its board history and delivery journal
that are reduced to closed values on the way in, so they hold ids, states, counts, tokens, times and closed vocabularies,
never a title, detail, plan, note, path, message body or check output.

## Turning them on

In a project's `.agenthub/config.json`:

```json
{ "research": { "enabled": true } }
```

Off by default; anything but `true` is off. While it is off the hub writes nothing and creates no file. The setting is
applied live: a config reload takes it without a restart. `ahub init --research` or `--no-research` writes it to the untracked
`.agenthub/config.local.json` instead; a new project takes the machine default a person saved with `ahub setup --research`
or `--no-research`, else off (#1347).

## Where they go

`~/.agenthub/research/<project key>.jsonl` (the directory 0700, the file 0600), where the key is the first 16 hex
characters of the SHA-256 of the project's registry id. Every project on the machine that opts in writes to the same
directory, so `ahub research --all` can compare them. `ahub reset --all` does not touch it.

## When a record is written

When a task reaches a terminal board state (a review approves it, its owner reports a task without a reviewer done, `ahub sdlc adopt-merge` adopts its PR merged outside the hub (#1348), or it is cancelled), the hub waits
until no open turn is attributed to the task (the turn that approved it ends after the approval, and its usage arrives
later still), checking every 10 s for at most 30 minutes, then appends one task record built from that project's
events and the board. A hub that stops first writes it once its peers have stopped.
An approved task can reopen while its linked PR remains unmerged. Research retains an observed
approval even if the board reopens the task. It records cancellation only when it
has seen no approval and the last task state is cancelled.

Readers keep the latest row for each project, task ID and proposal time. A v2 row
replaces a v1 row. A later pass can append missing merge figures after a guarded
merge, or fill an older v2 row's missing `ownerModels` field (#1402) when the
surviving events identify an owner model. `ahub research backfill` can also fill
that field. A failed write logs one line in `hub.log` per hub run and leaves
the task flow unchanged.

The live writer does not read `events.jsonl` from byte 0 at each closure (#1555 AC5). One catch-up pass over the bytes appended since the last closure (the first closure after a hub start reads the file once) keeps, for each task id, the byte offset of its latest proposal and the cross-task state as of that offset: which peers are attached, their add-on fingerprints, whether the log reports briefs at all, and the first hub run that attributes person events. A closing task then reads only its own slice from that offset, skips `quota` rows (no record field reads one), and ignores a usage row whose key the log counted before the slice. A task whose proposal the tail does not hold, or an id the log started more than once, is read whole, as before. The row is the same one the whole-file fold gives for that task, byte for byte (`test/research-slice.test.ts`); a difference is a defect.

`ahub research backfill` builds the same records from a project's existing `events.jsonl` (marked
`writer.source: "backfill"`), reading every event attributed to a task, and appends those the store does not hold yet.
It is for tasks approved before research was on: a record it writes is final, so running it while a live record still
waits for its turns freezes that record without them.
A task is identified by project, id and proposal time (`createdAt`), because `ahub reset --all` starts the ids again
while the store keeps the older records.

## Task record (`agent-hub.research/v2`, `kind: "task"`)

Schema v2 is additive: a v1 file still loads (a v1 row reads as `outcome: "approved"`, and the file is never rewritten), and
`ahub research` and `ahub research addons` read both. Every statistic about approved tasks filters on `outcome`.

| Field | Meaning |
| --- | --- |
| `project` | the project key above |
| `task` | the board's task id |
| `class`, `pii` | the task's class; whether it was a PII task (its record holds counts only, like any other) |
| `outcome` | `approved` if the writer observed approval, otherwise `cancelled` for a task that ended cancelled. A v1 row is always `approved`. |
| `createdAt`, `startedAt`, `approvedAt` | proposal, first `in_progress`, approval (ISO); `approvedAt` is null on a cancelled record |
| `closedAt` | v2 time of the recorded approval or cancellation |
| `wallMs` | from `startedAt` to the terminal state, null when the start is not in the events |
| `activeMs`, `turns`, `filesChanged` | sums over the turns attributed to the task (`turn_end`), the ones ending after the approval included |
| `sessionRoles` | optional attributed-turn preamble preparations: peer, turn id, role ids/layers/hashes; `roles: []` means prepared without catalog guidance, `roles: null` means unknown; older events leave the field absent. No role bodies or proof of model consumption |
| `owners`, `reviewer` | the owners in the order they held the task (an owner who gets it back appears again; reports by owner count the task once per owner); the last reviewer |
| `reviewRounds`, `changesRequested`, `dones` | times it went to review, was sent back, was reported done |
| `checkPassed`, `checkFailed` | check results; a check that fails produces no done, so dones without a check are `dones - checkPassed` |
| `reassignments`, `reassignedBy` | owner changes after the first owner, and the same by the board's move reason (`declined`, `idle`, `offline`, `budget`, `rejections`, `manual`, ...; `none` when the board recorded no reason) |
| `firstPass` | approved with zero or one review round, no failed check and no changes requested |
| `stuck`, `overlaps`, `conflicts` | escalation verdicts, overlap warnings and file conflicts about the task |
| `tests` | route outcomes that ran tests: `pass`, `fail` counts |
| `tokens` | attributed tokens: `total`, `byPeer`, and `byAttribution` (`delivery`, `launch_env`, `single_open`, see [events](events.md)); unattributed tokens are in no record |
| `usage` | provider usage per peer: `input`, `output`, `cacheRead`, `total` (null when never reported) |
| `usageByModel` | provider-reported total tokens per served (else requested) model |
| `models` | model routes and served models of the attributed requests; a judge model-choice observation (a `route` event with `decisionTarget: "judge"`, #1389) is skipped before any accumulation, so it adds no route, peer or attribution |
| `ownerModels` | #1402 (every surface reports its model from T2 to T4; the share of tasks with a `served` or `session` one is printed by `ahub research`, and `ahub status` shows the last observed model): `[{ model, evidence }]`, the models of the turns attributed to the task's owners: the owner's own `turn_end` `model`, then the `servedModel` (`served`) or `requestedModel` (`configured`) of its `usage` events, with the strongest grade seen per model (`served`, `session`, `configured`). A reviewer's model is never in it. `[]` when nothing was observed, and a record written before #1402 has no field: both read as `unknown` |
| `writer` | the release and `live` or `backfill` |
| `tooling` | #248: for each peer that worked on the task (owner, reviewer, a peer with attributed turns or tokens), the add-ons from the `tooling` event of the attachment it last worked in (an attachment runs from a `state` event that brings the peer online to the next `offline`; detection may settle after the work started): `{ name, version }` from the closed list `claude-mem`, `ponytail`, `ripwire`, `open-code-review`, `codex-plugin`, `dot-admit`, `lean` (the `alean@agent-lean` Claude plugin or the first `alean` on PATH answering `alean <version>`); version null when unknown. A peer missing here is unknown; records built from events written before #248 have no field |
| `briefs` | #258: task briefs handed over for the task (`delivered`) and how many carried a hub-memory fail note (`withFail`), from `memory_brief` events; absent when none was recorded |
| `peers` | with `tooling`: every peer with an event attributed to the task (a turn, tokens, a route), fingerprinted or not, so a peer without a fingerprint makes the task unknown for an add-on rather than off |

### v2 blocks (#1277)

Every value is a count, a duration or a member of a closed vocabulary. A value that cannot be derived is `null`, never 0,
and `quality.json` counts it as unknown. Journal-derived fields are null unless the journal is known to hold every delivery from the
task's proposal on: the journal prunes its oldest-updated terminal rows beyond a cap and keeps unresolved rows, review-package receipts and retry parents, so the
oldest surviving row proves nothing. The record uses the oldest-updated unprotected terminal row that survived as its bound (every pruned row is no newer than it, and a
delivery is created no later than it is updated), and treats the journal as unknown when its own review-input coverage is incomplete; board-derived fields are null when `hub.db` could not be read.

| Field | Meaning |
| --- | --- |
| `cancelCause` | only on a cancelled record: `cancelled`, `declined`, `escalated`, `stale` or `unknown`, taken only from an explicit closed `cause` the board retains on the cancellation. The board keeps only a free-text note today, so it reads `unknown`; a cause is never inferred from the note, from an earlier decline or escalation, or from who cancelled |
| `declines`, `escalations` | intermediate declines and escalations (history events, not terminal), counted next to `reassignments` |
| `review` | `rounds` (verdicts that are not evidence-only), `firstPass`, `findings` by pass (`bugs`, `security`, `compliance`) each with `important`, `nit`, `open`, `fixed`, `falsePositive`, `accepted` (distinct findings at their last disposition; null when no verdict carried a structured report or the task is `[pii]`), `reviewerFamily`, `ownerFamily`, `scope` (`code`, `full`, `delta`, `none`, `unknown`), `evidenceOnly`, `context` (`fresh`, `continuing`, `unknown`), `staleHeadReReviews` |
| `delivery` | `count` (envelopes that named the task), `firstDeliveryMs` (`p50`, `p95` of the journal's completed deliveries), `needsReview`, `failed`, `discarded` (journal states), `dropped` (`fyi`, `hop`) |
| `merge` | `ciRuns`, `ciReruns`, `githubReviews` and `approvedToMergedMs` from the receipt the guarded merge wrote, `doneToApprovedMs` from the events' own times |
| `skills` | Available and read skills from `skill_read` events. Absent for tasks with no recorded skill observations. |
| `specs` | The latest spec report at done supplies `covering`, `unchanged`, `acked` and `errors` when complete. An incomplete report is unknown. The optional read figures below come from `spec_read` events. |
| `memory` | `briefs`, `briefNotes`, `fails` from `memory_brief` events (a known 0 when briefs were being reported in the log and the task got none, null when the log shows none at all); `rendered`, `delivered`, `cited`, `failsExposed`, `failsCited`, `failRetrySignal` (#1279) are counts of distinct entries from agent-mem's own machine-local counters for the task, never an id: `rendered` entries put into a delivery attributed to the task, `delivered` of those whose delivery the journal acknowledged, `cited` of those that a hub-screened done summary, review note, `spec_ack` reason, message or `hub_remember` text named by `mem:<id>` (exact match, no judgment), `failsExposed` and `failsCited` the same over fail notes, `failRetrySignal` the exposed fail notes the plan's paths or symbols touch that were not cited by approval: a signal for a reviewer to read, never an outcome, since it does not say the approach was retried. All six are null with no counter row for the task (sidecar off, a private task, rows aged out of the sidecar's 90 days), `delivered` is null while no delivery is known to have completed, and the fail figures are null when a rendered entry can no longer be read |
| `person` | #1278: what the person was asked and did for the task, from the four events above. `permissions` (`asked`, `allowed`, `denied`, `expired`), `questions` (`asked`, `answered`, `expired`), `completions`, `cliRefusals`, `latencyMs` (`sum`, `n`, `unknown`) and `consoleConfirmations`. An interaction counts for a task only when its event names one; `unattributed` is counted apart (in `ahub report --by task`) and never folded into a task. `latencyMs.sum` adds only recorded latencies of PERSON-answered permissions and questions (an answer with a `surface`); a person answer without a latency reading raises `n` and `unknown` and adds nothing to `sum`, and an automatic answer, an expiry and a cancellation are not the person's minutes. Every part is null for a task that began before the first `hub_start` with `personAttribution` (the log cannot say), and a known 0 after it when no interaction happened, in the record and in `ahub report --by task` alike (one function decides, `src/hub/person-figures.ts`). `consoleConfirmations` stays null: the hub records no event for a console confirmation, whose approval arrives as the permission's `answered`. Not observed: an interaction inside a vendor TUI the hub cannot see |
| `stalls` | persisted idle-ladder entries on the task's history (the stall table itself is cleared when a task closes); null without the board |
| `handoffs` | `in`, `out` from the handoff tables |
| `cohort` | `silent`, `advisory` or `none` |
| `edits` | #1556 T2, text-free counts folded from `turn_end.edits` of the owner turns of a non-PII task: `observability` (`hook_and_tree`, `stream_and_tree`, `tree_only`, `unknown`), `policyArm`, `editTool` and `shellRoute` (`total`, `verifiedFullRead`, `partialReadOnly`, `blindOrStale`, and `occRejected` or `blockedByGuard`), `unattributedTreeWrites`, `postEdit`. `editTool` and `shellRoute` are null, never 0, when no hook or stream saw the task's tool calls (`tree_only`) or the log holds no edit evidence; `quality.json` then counts each of their leaves as unknown. Live writer and `ahub research backfill` fold the same events with one function, so the rows are byte-identical. A row written before this has no block and reads as unknown |

When a write's pre-image is unavailable, its route total remains known but all three read-grade fields are null. A task mixing observability kinds has unknown route totals instead of partial counts. A tree-write or post-edit total is null when any contributing turn lacks that evidence.

### Covering spec reads

The live writer and `ahub research backfill` combine the public covering notices
returned at proposal and acceptance with attributed `hub_specs covers` results
in log order. A notice counts only the ids it names, up to 20. A `check`
diagnostic contributes no read. The `specs` block omits the read figures when
the log has no valid observation.

`specsCoveringCount` and `specsReadCount` count distinct ids in two sets, each
keeping the most recent 64. A repeated read replaces the previous digest for
that id. `specsRead` pairs the SHA-256 of each recorded id with the SHA-256 of
the spec bytes. `specsReadRatio` divides the size of the intersection by
`specsCoveringCount`. A task with coverage and no reads has ratio zero.
With no covering ids the ratio is null.

For a PII task or a task with a private observation, the record omits
`specsRead` and sets the ratio to null. Private observations carry no ids to
deduplicate. Their read counts add to the public distinct count up to 64,
and the covering count is the larger of the public set size and the largest
private covering count.

### Skill reads

The optional `skills` block combines task-bound turn snapshots. Public
`skillsAvailable` and `skillsRead` use hashed ids. Distinct ids count once
across turns, with the latest observed SHA-256 for each read. For a nonempty
inventory, `skillsReadRatio` is `skillsReadCount / skillsAvailableCount`.
A read signal can cover part of a file and says nothing about whether the
peer followed the guidance.

If any turn reports `unobserved` or the task union exceeds 128 ids, both
counts are `unobserved`. Consult the per-turn events for partial coverage.
For private observations the counts are lower bounds, taking the larger
count when overlap cannot be established. Any private task or turn
withholds the arrays and digests. Empty, unobserved and private inventories
have a null ratio.

### Edit-governance factorial analysis

`groupEditRates` reads the latest task records and groups only an unambiguous single owner, owner model, family and recorded arm. Private records are withheld; missing or ambiguous identity and unknown arms are counted as unknown. `policyArm` is the last recorded turn arm, not proof that all turns used that arm; model evidence grades remain visible.

The five labels are `baseline`, `soft_guidance`, `route_guard`, `occ_guard` and `combined_guard`. For each group, `p = S / (E + S)`, `b_E = E_blind_or_stale / E`, `b_S = S_blind_or_stale / S`, and `B = (1-p)b_E + p b_S`. Partial reads are reported separately and are not silently added to blind or stale. The sensitivities are `b_S - b_E` and `p`. Missing counts, invalid counts, a zero denominator, or unknown or nonzero unattributed tree writes make the affected result null, never zero.

`editFactorial` compares baseline, route, OCC and combined rates as descriptive arithmetic; `editFactorialGroup` also requires the same family, owner model and task class on all four groups. Neither result establishes causal comparability; a separately preregistered and evidenced design is needed. `editMarginalBenefit` computes the declared formula only from caller-supplied costs, deltas and penalties and never selects a live arm.

`C_success` stays unknown until a later spec defines measured, unit-consistent cost components; `quality.json` reports `fields["edits.costPerVerifiedSuccess"]` as null and counts every v2 task as unknown. `editSuccessCost` accepts caller-supplied component totals only when execution, verification, rework and human costs have separate evidence, the same unit and identical task sets, and the caller supplies an evidenced nonempty verified-success subset. These are declared inputs, not a host verification; aggregate TaskRecord tokens or time are never substituted.


The record reads the board through a read-only handle (`readEvidence`): titles, details, plans, refs and notes are never
decoded, and the journal's envelope bodies are never read.

## Dataset export (`ahub research export --dataset <dir> [--since] [--all]`)

Writes `<dir>/<project key>/tasks.jsonl`, `manifest.json` and `quality.json` for this project, or for every registered
project that has research records with `--all` (read-only, on this machine, with the same project-key hashing as the
record file names). It is built to leave the machine, so it is an allowlist:

- a peer is only a family name (`claude`, `codex`, `kimi`, ...), resolved through the project's own config for an instance
  id, and `unknown` when none is known (never guessed from the id's spelling); `profile`, `role`, `roleIdentity` and
  `sessionRoles`, which carry project-chosen names, are dropped;
- the target must be inside your home directory, not the home itself, and outside every registered project and its state
  directory (compared as real paths, so a symlink out of the home or into a project does not pass); a project directory
  that is a symbolic link is refused;
- files are written whole (a temporary file, then a rename), owner-only, and the manifest last, so a directory with a
  manifest is complete.

`manifest.json`: `schema`, `hubVersion`, `projectKeyHash`, `window` (`since`, `until`), `peers` (families), `counts`
(`tasks`, `approved`, `cancelled`, `labels`), `recordedAt`. `--format` and `--dataset` exclude each other.

`quality.json` (#44 AC0, `agent-hub.research-quality/v1`): `fields` (per v2 field: `n` records and how many are
`unknown`, null or the vocabulary's own `unknown`), `quota` per family (`readings`, `gaps` over one hour, their total
`gapMs`, `stalenessP95Ms` between readings, and `clock`: how many readings used the event's time or their own
`measuredAt`), `budget` (pauses and resumes per family, and `handoffs`: the owner moves a budget pause drove, counted from the `reassigned` task events whose board reason is `budget`, once per move; null when the window holds no task event at all, never 0), `outcomes` per family of the last owner and class, `events`
(the types present with counts, and the ones the report expects that did not occur, plus `preface` (#1330): how many session prefaces were injected in the window, their total `bytes` and memory `lines`, and how many were `ordered` by observed use; null when none was recorded), `checkpoints` (#1331): how many `hub_checkpoint` calls the hub accepted in the window (`total`), how many carried 0, 1 and up to 5 of the structured fields (`byFieldCount`, keyed by that number) and how many carried each field (`byField`, keyed `done`, `in_progress`, `next`, `verified_by`, `traps`); field names only, never checkpoint text; null when none was saved), and `tokenAttribution` (`total` and the
share by `delivery`, `launch_env` when present, `single_open` and `unattributed`, with null shares when nothing was counted). The 2026-10-21 field analysis found
40.2% of token increments unattributed: a dataset now says so itself.

## Label record (`kind: "label"`)

`ahub task label <id> ok|regressed|reverted|incomplete|wrong|abandoned [--created <time>]` appends
`{ project, task, createdAt, label, at }`: a person's later verdict (a revert next week, a regression found later, work
given up). It labels the current board's task with that id (its proposal in `events.jsonl` pins `createdAt`), so a
later task with the same id after a reset does not inherit it. A task from before `ahub reset --all` is not on the board
any more: it is the store's only record with that id, or, when there are several or the id is in use again, the one
`--created` names (the `createdAt` that `ahub research export` shows; a record without one takes no label). A task with no record yet (not approved, its record still waiting for
the turns that approved it, or approved while research was off) is refused; labels mark approved tasks only. A person
can label any task. A native agent labels only a task it owns (#933). A person may type
`/agent-hub:ahub run task label 8 regressed` in the configured conductor's managed session for another owner's
current approved task (#2252). The daemon verifies the project registration and proposal time. Both agent paths
record `by`. The instructed record also includes `instructed`, `instructedPeer`, `instructionReceipt` and `instructionUse`.
Labels require research to be enabled. A person's latest label for a record always wins, whatever an agent labelled
after it; an agent's latest label counts only where the person never labelled that record. The CSV's `labelBy` column
names the agent (empty for the person).

## Measures

`ahub research [--since 30d] [--all] [--json]` reports, overall and by class, owner, model and project:

- success rate: approved tasks whose latest label is none or `ok`, over approved tasks;
- first-pass rate: `firstPass` over approved tasks;
- rework: changes requested per approved task;
- check-failure rate: failed checks over checks run (`checkFailed / (checkFailed + checkPassed)`);
- tokens and wall time per approved task, median and p90 (linear interpolation between ranks);
- by memory brief (#258): the same measures for tasks whose brief carried a hub-memory fail note, a brief without one,
  and no brief recorded (shown once any record has a brief).
- by model (#1402): grouped on `ownerModels`, so a Codex task reviewed by Claude counts under the Codex model only, and a task whose owner used two models counts under each. A row is labelled with the weakest grade behind it when that is not `served` (`gpt-5.5 (session)`); tasks with no owner model are the `unknown` row, and the report prints one line saying how many and why they cannot be filled in (events written before #1402 carry no model, and a native surface that reports none stays unknown). `models` stays the union over every peer, for compatibility.

They are computed each time from the records; nothing derived is stored. `ahub research export [--format jsonl|csv]
[--since] [--all]` writes the records for outside analysis (`--dataset <dir>` writes the per-project dataset below); the CSV columns are, in order: project, task, class, pii,
outcome, createdAt, startedAt, approvedAt, wallMs, activeMs, owners, reviewer, reviewRounds, changesRequested, checkPassed,
checkFailed, dones, reassignments, firstPass, stuck, overlaps, conflicts, testsPass, testsFail, tokens, turns,
filesChanged, models, label, labelBy, writerVersion, writerSource, ownerModels (`model:evidence`, space separated; added last, #1402). The CSV is a flat subset; JSONL carries every field.
Another project's measures: `ahub --project <dir> research`.

## Add-ons (#248)

The hub writes a `tooling` event each time a peer attaches: the add-ons it works with, by name and version only, read
from this machine's inventory (Claude Code's root is `CLAUDE_CONFIG_DIR` when the hub's environment sets it, else
`~/.claude`; Codex's is `CODEX_HOME`, else `~/.codex`). Claude Code: `enabledPlugins` in its `settings.json` and the project's
`.claude/settings.json` and `.claude/settings.local.json` (later wins), with the version from
`plugins/installed_plugins.json` (a user install, or one for this project). Codex: `[plugins."<name>@..."]`
sections in its `config.toml` that are not `enabled = false`, and plugins whose hooks it trusts, with the version
from its plugin cache when there is exactly one.

For every peer, the hub checks for `ripwire` on PATH without running it. Its version
stays unknown. The hub probes the first `dot` and `alean` on PATH with `--version`
unless the executable is inside the project. It recognizes `dot version X` as
`dot-admit` and `alean X` as `lean`. Each background probe has a two-second limit,
takes no input and uses only HOME, the C locale and absolute PATH entries outside
the project. Results are cached by executable path and modification time for the
life of the process. The event excludes plugin content, settings values, hook
commands and paths. The inventory describes the machine. A session started with
its own settings or plugin flags can differ.

`ahub research addons [--since 30d] [--all] [--json]` splits approved tasks per add-on: `on` when a peer that worked on
the task had it, `off` when every such peer's fingerprint is known and none had it, `unknown` otherwise. For success,
first-pass, rework and check-failure rates, tokens and wall time (medians) and collisions (overlaps plus conflicts per
task) it gives on, off, the difference and a 95% bootstrap interval (1000 resamples, fixed seed); below 5 tasks on
either side a difference is inconclusive. This is field data: the sides differ in peers, task mix and time, so it shows
association, not cause. Controlled arms are `ahub bench run --addon <name>=on|off` (docs/bench.md), and the decisions
taken from both are in `docs/addons/`.

Agents may read the measures and export (ids and counts only), `--dataset` included; `backfill` is the person's or the configured conductor's (#933), and native label commands are limited to the agent's own task. The exact conductor path is described under Label record.

Quota rows are windowed by reading time (`measuredAt` when available, otherwise event time).
The recorder keeps changes and records a steady reading once at least 15 minutes
have passed since the last recorded sample.
With in-order readings it preserves silences of at least 15 minutes by retaining
the last sample before a break. The quality report sorts recorded readings by
time within each peer family. `readings` counts these rows. Only intervals
**longer than one hour** count toward `gaps` and `gapMs`. `stalenessP95Ms` uses
all intervals in the family.
