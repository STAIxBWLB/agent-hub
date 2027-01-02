---
id: task-board
type: module
title: Task Board
status: draft
parent: agent-hub-architecture
depends-on: []
references: [bus, adapters]
implements: []
covers: [task-board]
tags: [agent-hub, dogfood]
paths:
  - src/hub/checkpoint-resume.ts
  - src/hub/filing-fact.ts
  - src/hub/arev-implementer.ts
  - src/hub/ci-check-runs.ts
  - src/hub/review-decision.ts
  - src/hub/arev-command.ts
  - src/hub/arev-review.ts
  - src/cli/commands/arev.ts
  - src/hub/review-budget.ts
  - src/hub/tasks.ts
  - src/hub/agent-drift.ts
  - src/hub/private-receipts.ts
  - src/hub/control/receipt-messages.ts
  - src/cli/receipt-command.ts
  - src/hub/tasks-audit.ts
  - src/hub/tasks-backlog.ts
  - src/hub/tasks-cancel.ts
  - src/hub/tasks-experiment.ts
  - src/hub/tasks-handoff.ts
  - src/hub/handoff-triage.ts
  - src/hub/tasks-release.ts
  - src/hub/tasks-specs.ts
  - src/hub/specs.ts
  - src/hub/contract-evidence.ts
  - src/hub/criteria-receipt.ts
  - src/ui/evidence-view.ts
  - test/evidence-view.test.ts
  - src/hub/check-receipt-identity.ts
  - src/hub/attempt-plan.ts
  - src/hub/cohorts.ts
  - verification/cohort/Cohort.cfg
  - verification/cohort/Cohort.tla
  - verification/cohort/MissingTree.cfg
  - verification/cohort/README.md
  - verification/cohort/model.ts
  - verification/cohort/oracle.ts
  - verification/cohort/vectors.txt
  - src/hub/specs-telemetry.ts
  - src/hub/skill-observer.ts
  - src/hub/skill-roots.ts
  - src/hub/skills-telemetry.ts
  - src/hub/spec-report-history.ts
  - src/hub/spec-ack-tool.ts
  - src/hub/tasks-study.ts
  - src/hub/tasks-survey.ts
  - src/hub/tasks-types.ts
  - src/hub/sdlc.ts
  - src/hub/build-entry.ts
  - src/hub/sdlc-metrics.ts
  - src/hub/board.ts
  - src/hub/board-types.ts
  - src/hub/board-schema.ts
  - src/hub/board-audit.ts
  - src/hub/board-experiments.ts
  - src/hub/board-guidance.ts
  - src/hub/board-handoff.ts
  - src/hub/board-research.ts
  - src/hub/board-review.ts
  - src/hub/board-roadmap.ts
  - src/hub/board-status.ts
  - src/hub/board-survey.ts
  - src/hub/board-task-update.ts
  - src/hub/routing.ts
  - src/hub/task-sweep.ts
  - src/hub/settled-roles.ts
  - src/hub/conductor.ts
  - src/hub/conductor-peer.ts
  - src/hub/supervision.ts
  - src/hub/hub-tools.ts
  - src/hub/tool-refusal.ts
  - src/hub/review-brief.ts
  - src/hub/code-facts.ts
  - src/hub/lean-code-facts.ts
  - src/hub/lean-quality-delta.ts
  - src/hub/lean-review.ts
  - src/hub/review-scope.ts
  - src/hub/reviewer-pool.ts
  - src/hub/reviewer-pool-config.ts
  - src/hub/release-admission.ts
  - src/hub/main-checkout.ts
  - src/hub/checks.ts
  - src/hub/task-repository.ts
  - src/hub/task-pr.ts
  - src/hub/task-worktree.ts
  - src/hub/task-worktree-merge.ts
  - test/task-worktree-merge-2698.test.ts
  - src/hub/no-writes.ts
  - src/hub/review-findings.ts
  - src/hub/review-anchor.ts
  - src/hub/review-comments.ts
  - src/hub/review-material.ts
  - src/hub/workflow.ts
  - src/hub/deliverables.ts
  - src/hub/deliverable-files.ts
  - src/hub/plan-conformance.ts
  - src/hub/audit-source.ts
  - src/hub/sdlc-merge.ts
  - src/hub/sdlc-mirror.ts
  - src/hub/ci-watch.ts
  - src/hub/research-campaign.ts
  - src/hub/research-experiments.ts
  - src/hub/research-evidence.ts
  - src/hub/research-runner.ts
  - src/hub/task-approval.ts
  - src/hub/schedules.ts
  - src/hub/folder-trigger.ts
  - src/hub/handoff.ts
  - src/cli/handoff-args.ts
  - src/cli/handoff-output.ts
  - src/hub/task-list-page.ts
  - src/hub/worktree-shelf.ts
  - src/hub/worktree-prs.ts
verified-against: 8592cad91d0d18272112ee57559d8e94d9fff1d5
---

# Task Board

The task board is the shared record of work and its authority, not a transcript of peer claims. This module refines [[agent-hub-architecture]] and separates task transitions from [[bus]] delivery and [[adapters]] runtime facts. Current operational rules are in the [task area note](../agent-notes/tasks.md); the [historical ledger](../specs/2026-09-19-agent-hub-design.md) retains earlier decisions.

## Authority and state

The dedicated `accept-departure` control operation (#2309) records either the
person or the one configured conductor acting on the person's instruction.
Tasks checks the live session, public turn, roster and role through the final
head read. A non-person write consumes a one-use receipt object at the board.
The stored generation authenticates the actor, task incarnation, history
position and evidence for the current host lifetime. Replaying a history
row or adding an attribution flag cannot authorize another departure.

Pi's bounded step-ceiling continuations (#1447 T1/T2) preserve task ownership
until their configured allowance is exhausted. Exhaustion records `step_limit`
with the ceiling class, steps and continuations used; ordinary model/transport
failures retain `inference_failed`. A stop or recovery abort only logs its class
and never escalates a task. An accepted-owner history binding, rather than every
metadata revision, scopes the continuation counter.

With either setting the daemon reads the current acceptance when Pi reports
a failure and checks it again after draining tool receipts. An acceptance
change during that wait stops the handoff. A plan amendment, an implicit
acceptance through `hub_task_done` or a handoff back to Pi before the failure
uses the new acceptance. If another peer still owns the task, Pi does nothing.

With `pi.continuation_recovery` enabled (#2507), the daemon reserves the
allowance by task id, creation time and owner acceptance index. Each new
acceptance starts its own count and comparison with the previous failure.
The host snapshot records the session generation, accepted spec timestamp, attempt and
remaining allowance, task head and each prerequisite's state and approved
head. Peer checkpoint text never supplies these facts. Before continuation,
the host rechecks the criteria receipt against the current head and each
declared dependency. A changed generation, an unknown input or an undeclared
dependency invalidates the affected evidence. Today's receipts declare no
dependencies, so the prompt asks for all checks again. No board verdict,
receipt or ownership changes as a result of revalidation.

An uncertain reservation blocks continuations across acceptance changes and
approval withdrawal until the owner acknowledges inspection or the task is
cancelled. Closed cards receive no requests and show no held rows in status.
Approval preserves a hold in storage in case the task reopens. Acknowledgement
leaves the slot spent. A successful ordinary turn clears only the operation
it saw at launch. Successful escalation at the cap clears only the published
rows present when escalation began. Neither clears a held delivery.

Pi worktree acceptance (#1447 T5) keeps its existing admission and board-write
rules. The async accept/self-claim reply additionally waits for bounded host
dependency preparation, then rechecks the accepted owner's identity, session
authority and privacy. A preparation failure is advisory: the accepted task stays
in progress, with fixed readiness/cause text in the accept answer and next Pi
prompt. No installer output is stored on the board or copied to peer text.
Inputs are the recorded reviewed Git base, never mutable task files; changed
inputs or unsupported install settings/layouts remain unprepared. No new public
task schema or local-worker preparation is added.

A current public owner with a hub-managed worktree may start an isolated check
before task completion (#1549 T1). After runner and request admission, the hub
commits and pushes using the same private index, path policy and recorded-tip
fence as the completion handoff. The task board records the resulting branch and
exact commit before the runner starts on that commit; an unchanged hub-committed
head is reused. Owner, session, capability, privacy and recovery authority are
rechecked across the awaited work, and a lost authority never starts a check.
Peers without a hub-managed worktree retain their existing check path.

For a public managed task with a PR, the owner or configured conductor may
explicitly prepare a merge with `hub_task_merge` (#2698). A conflict notice
names the recorded head. If the PR is behind, the owner retries the push
before preparing. A notice never starts work. The hub checks the task, branch,
clean worktree and trusted origin, then fetches the default branch. The
worktree record keeps the published task head, fetched commit, merge tree
and exact conflicted paths across restarts. Git computes this tree once.
An explicit refusal before the hub saves the checkout intent settles the Pi
receipt. If a write may have begun, the receipt stays pending. A change of
authority or privacy withholds the original detail.

Only the owner files the resolution with `hub_task_done`. The private index
must match that tree outside the conflicts and contain no remaining conflict
markers. A clean merge follows the same path. The hub uses the stored parents
in order, even when the resulting tree equals the first parent's tree. A failed
push reuses that commit. An isolated check cannot consume a prepared merge.
Undo lists what would be lost and requires confirmation for that exact snapshot.
It leaves the branch at its original head. External branch moves still go
through the existing same-patch and ancestry checks.

On a public managed-worktree completion pushed to the trusted GitHub origin
(#1549 T2), the hub finds one open same-repository PR at the exact pushed head,
or creates it as a draft and makes it ready. It rechecks owner, session, task
revision, privacy, recovery and origin around the bounded GitHub calls. The
admitted done records the host-verified PR as `task.sdlc.pr`; `TaskRefs` has no PR
field. A lost create response is resolved by lookup on retry. A failure after a
commit or push reports the prior effect and directs the owner to inspect it.
The generated PR body contains only the task number and a `Refs` link to the
same-repository spec issue when known. Untrusted or absent origins do not grant
GitHub write authority.

For a refused managed completion (#2295), a verified public owner can read a
bounded hub-authored guard explanation. Lead review readiness explanations with
the blocker so a long title cannot push it out of the receipt. Recheck dependency
approval after readiness readback. An arbitrary error leaves no guard detail.
If the local model fails after a completion with a possible effect, the delivery
requires review. A refusal proven before any effect still permits safe replay.

Pressure checkpoints remain peer/session operations, including for taskless peers.
A host waiter additionally captures its owned-work task ids, creation identities
and actual owner-history epochs (#1447 T4). Move, unassign, cancellation or a
move-away/back expires that scope before budget/context-file/memory effects;
metadata updates naming the same owner do not. The refusal names the task/cause
and directs the former owner to read the notice and `hub_task_list`. No task-id
parameter or mandatory task ownership is added to the checkpoint tool.
Host cleanup retains only the body-free refusal cause, bound to the original
peer/session and request, until that request's original deadline. A fresh request
replaces it; a different session or context request receives no prior task ids.

Visual attachments (#1058) annotate public work without changing a task's state,
outcome or evidence authority. Publication checks current role, turn, task and
privacy admission before record/bus effects and after awaited file reads. A PII
task or private turn refuses publication; a task becoming private also withholds
its retained visual from public reads and assets. A visual id is not a verdict or
deliverable receipt, and visual-only calls do not count as task progress for
no-write detection. Ordinary shared tools and the local worker can publish where
their role permits; isolated fresh-reviewer MCP keeps its exact two-tool contract.


Isolated check outcomes are distinct text-free task history events; matching-head metrics and deliverable supervision may read them without changing completion-check readers (#1555 AC3).

A commit-bound done records the requested review head independent of its cost plan. Historical metrics and research records fall back to the recorded cost head or bound spec-report head on done entries; missing evidence stays unknown (#1555 AC1).

`Tasks` mediates task proposals, planning, owner/reviewer changes, acceptance, completion and review. `Board` persists the rows, history and typed evidence in SQLite; transport, CLI and UI layers do not independently apply task transitions. The issue remains the change spec and GitHub remains authority for PR/check/tag facts. Separating these authorities prevents a chat claim or adapter callback from bypassing task policy ([#481](https://github.com/STAIxBWLB/agent-hub/issues/481)). When a screened exact instruction creates or plans a task, its existing history entry names the person and the instructed peer and receipt; the full prompt is not added to history. Exact pin and planned-pull reasons are the screened words the person typed, and their writes recheck instruction authority.

A command is authorized against the current actor, role, task state and revision. An asynchronous operation can lose authority while preparing evidence, so write boundaries recheck current scope. Console actions bind the selected task ID and its observed flow revision, rather than an unstable list position. The reason is to keep an approved action attached to the row and state the person actually saw ([#424](https://github.com/STAIxBWLB/agent-hub/issues/424), [#525](https://github.com/STAIxBWLB/agent-hub/issues/525)).

Owner, reviewer and planner are distinct responsibilities. A reservation or offer is not acceptance; a completed delivery is not task completion. A saved assignment and the attempt to notify its recipient also remain separate facts, so failed notification cannot erase a committed role change or manufacture a second one ([#297](https://github.com/STAIxBWLB/agent-hub/issues/297), [#525](https://github.com/STAIxBWLB/agent-hub/issues/525)).

## Selection and admission

An open public task exposes its effective `planningRevision` on show, detailed list rows and public grooming items (#2300). An absent stored counter reads as zero. The board notice identifies its separate board revision. A plan-review mismatch reports the current public task value without writing a receipt. Existing private projections, review authority, flow checks and revision increments are unchanged.

Cross-project handoff catch-up treats a missing control descriptor or a descriptor whose process identity is proven gone as stopped (#1550 AC2). It does not connect to that target, and reports the stopped state once until the target changes state or the observing daemon restarts. Unknown liveness is not proof of a stop. Descriptor changes still trigger catch-up when a target starts; live handoff delivery keeps its own path.

`routing.ts` selects candidates as a pure function over declared policy and current facts. `Tasks` applies admission and writes through the same selection rules used by route explanation. Roster, roles, privacy, availability, capability evidence and WIP remain explicit inputs, which prevents explanations and actual offers from becoming separate policies ([#525](https://github.com/STAIxBWLB/agent-hub/issues/525), [#418](https://github.com/STAIxBWLB/agent-hub/issues/418)).

Automatic offer and backlog paths respect `plannedStart`; a future card becomes eligible at its boundary through existing sweep/release passes. Explicit person/planner authority is separate. This avoids offering scheduled work early without taking away deliberate manual control ([#1076](https://github.com/STAIxBWLB/agent-hub/issues/1076)).

When opt-in auto-pull is enabled, a reservation or eligibility change, dependency approval, or the reserved peer's first idle attachment can queue the same guarded planner pull as a freed WIP slot. The hub rechecks current policy, capacity, eligibility and planner authority before writing; the planner or person remains responsible for manual backlog pulls (Refs #1547). Every automatic owner choice also skips a peer at its WIP cap or with a held queue. A capacity decline blocks that same task for the peer across idle and restart until a material plan change or one of the accepted task identities recorded with the decline leaves the peer's load. If the list is empty, the board records that peer's departure counter after the decline in the same transaction. A later departure of accepted work for that peer permits a fresh capacity check. Unrelated offers retain the existing in-memory busy-turn backoff (Refs #2308). Capability and stale declines remain lasting, while order declines wait for their named tasks to settle or an explicit priority, rank, dependency or planned-start revision. A capacity decline of a pulled card returns it to backlog with its reservation, and when no reserved card is ready an idle or freed peer is offered the first ready unowned task it is eligible for, one per trigger, through the ordinary routing gates. A manual planner pull of a reserved capacity-declined task keeps its existing admission checks. It does not reset the history used by automatic selectors. An explicit assignment by the person or the conductor is unchanged.

A bounded wait (#1454) is the owner's way to say an `in_progress` task is legitimately idle until a dated event. It is a `wait recorded` history entry carrying `wait: {until, owner}` and the public reason as its note, written through `Tasks.wait` only (owner, the task's planner or the person; `until` in the future and at most 14 days ahead; the reason screened like any note). It is quiet (`QUIET_EVENTS`), so it moves nothing. `taskWait` (`src/hub/task-sweep.ts`) is the only reader: the wait is in force while the latest `wait recorded` entry names the current owner and no later entry is state-changing, so done, decline, return, reassignment and cancel end it with no extra write. `nextSweep` skips `idle-owner` while `now < until` and measures the ladder from `max(last activity, until)` afterwards; the other three kinds never read it. A wait past its `until` is listed by the planner groom view (`wait-passed`).

An open question set asked by the current owner on that task also suspends only `idle-owner` (#1550 AC1). Once all such sets have settled, its ladder starts again from their latest settlement, ignoring earlier idle steps. The sweep reads only the task, asker and timing, not question text. After the question desk prunes the settled row at seven days, the ladder falls back to its own retained history; an idle threshold above seven days is unsupported.

Urgent acceptance can reclaim only enough unaccepted, unstarted, non-pinned and non-urgent offers to fit the limit. It does so after other admission checks and immediately before the accept write; if insufficient, it reclaims none. Accepted work is never displaced merely to satisfy a new urgent request, because an offer and an active commitment have different costs ([#1080](https://github.com/STAIxBWLB/agent-hub/issues/1080)).

Untouched returns may atomically update `reserved` while moving eligible proposed or accepted work back to Backlog. `Tasks` retains the existing authority, execution-evidence, pin, release and reservation gates, including post-screen rechecks. An explicit reservation patch advances planning revision and records its prior value in the same state/history write, before capacity publication can trigger auto-pull. Clearing it therefore parks the card; omitting fields preserves its planning. Assignment and auto-pull selection remain the existing rules, with no time-based suppression ([#1154](https://github.com/STAIxBWLB/agent-hub/issues/1154)).

**Plan review across pulls (#2288).** The board keeps every planning revision. A review survives a continuous sequence of release-only edits, planner or automatic pulls and the hub's untouched returns after capacity declines. A pull must record `backlog pulled`, `pull: true` and only the reservation field. A return must record `backlog returned untouched` by the hub, change only the reservation and immediately follow a capacity decline for the owner of the pulled card. The prior reservation must match that owner. An explicit reservation edit, including one on a manual return, requires a fresh review. So do gaps, mixed edits and uncertain provenance. The same proof runs after restart. It leaves spec acceptance, cost scope, issue freshness, decline exclusions and offer holds to their own checks.

## Direct task cancellation

The single configured local conductor on the roster can cancel any open public task from its own session after checking the card (#2464). This includes hub proposals, handoffs, started tasks and reviews. The conductor makes the decision. A message cannot authorize it. The conductor rule precedes the planner rule. Private cards and cards that currently name the person as owner or reserved owner, or have `needsPerson` set, require the person to cancel. The conductor cannot independently remove or replace the person as owner or reserved owner. The board checks this before assignment, unassignment, escalation, reservation changes, pull and undo. The person and a validated exact assignment instruction retain their authority. Reviewer changes are unaffected.

Cancellation uses current state only. A past unassignment, an agent reservation, a cleared person-run mark or a planner or automatic pull of a task filed by the person leaves no cancellation restriction. Routing still uses assignment history.

`Tasks.cancel` checks identity, eligibility, recovery and shutdown holds, and the flow revision again after privacy screening. Historical starts or work evidence require the current revision. An owner's budget pause or delivery hold remains in force. The board records the actor, reason, optional replacement and checked revision, then notifies the owner and reviewer. The reply reports retained refs, PR, all registered worktrees, possible running owner and blocked public dependents. Direct cancellation never removes a worktree, closes a PR, stops a native turn or releases dependent work. The separate instructed form retains its own receipt and restrictions.

## Instructed task decisions (#2252)

| Form | Authority | Recorded actor |
| --- | --- | --- |
| `ahub task claim 7 1 supported` in a terminal | Person using the ordinary console command | Person |
| `/agent-hub:ahub run task claim 7 1 supported` in a project with a conductor | Person typing the exact command in the configured conductor's managed session | Conductor, with receipt and local execution ID |
| `/agent-hub:ahub run task cancel 7 --reason duplicate --revision 2` | One exact instruction for another owner's unheld task without recorded work or a PR | Conductor, reason and receipt in task history |
| `/agent-hub:ahub run task label 8 regressed` | One exact instruction for another owner's current public approval, with research enabled | Conductor and receipt on the research label |
| Direct peer call to `claim_verdict` | Refused even for the conductor | No write |
| `/agent-hub:ahub record approved for task 7 at <full SHA>` | One review intent in the conductor's managed session for another peer's public task assigned to the person for review | Conductor, reviewed head, receipt and local execution ID |
| `/agent-hub:ahub record changes_requested for task 7 at <full SHA>` | Same checks as approval, followed by the usual rejection and reopening rules | Conductor on the verdict, hub on automatic follow-up |
| Ordinary `hub_review` or `ahub review` | The conductor role alone grants no reviewer authority | Existing reviewer or console rules |
| `/agent-hub:ahub run task assign 7 kimi` | Exact owner assignment, or a reservation while dependencies are open | Conductor and receipt |
| `/agent-hub:ahub run task assign 7 codex --role planner --revision 3` | Exact choice of a rostered planner at flow revision 3 | Conductor and receipt |
| `/agent-hub:ahub run task assign 7 kimi --role reviewer` | Existing reviewer eligibility and independence checks | Conductor and receipt |
| `/agent-hub:ahub run task unassign 7 --role owner --revision 4` | Remove the named role at flow revision 4. Owner removal also clears the reservation. | Conductor and receipt |
| `/agent-hub:ahub run task unassign 7 --role reviewer` | Remove only the reviewer | Conductor and receipt |
| `/agent-hub:ahub run task escalate 7` | Route to an eligible alternative under the class policy | Conductor and receipt |

In a project with a conductor, an instructed review consumes a fresh intent receipt for one verdict. The task ID, verdict and full SHA must appear in the person's instruction. The selected `review` command must name that commit with `--head`. The daemon checks the task revision and ownership, the person as assigned reviewer and the filed commit through the write. A linked PR must still report that head. `Tasks.review` applies the peer's review scope, coverage and lifecycle checks. The assigned reviewer stays the same. Neither exact mode nor an ordinary peer call provides this authority. Projects without a conductor keep the existing instructed console path.

The [task-bound AREV commands](../specs/2026-12-17-arev-conductor-contract.md) (#2255) inspect one public filing. The person or the configured conductor can request the existing counted run or apply its recorded result. Neither operation chooses a verdict. The receipt path binds an exact, screened `resolve` or `decide` instruction to the attested Claude conductor, task, execution root, thread, pins and ledger snapshot. Only the provider can append a disposition. The board records the actual peer and receipt, and a matching stop decision releases only that hold. The normal review path checks the record and gate separately.

The person decides how to dispose of a review stop. Only a configured Claude conductor in its own attested session may report that choice through `hub_review_decide` (#2465). The hub checks the live PR and local review again, writes any AREV decision first, then saves the quote privately and releases the matching board hold in one board transaction. A retry requires the same choice and reason and uses the original ledger receipt. A newer decision for the same PR prevents replay of an interrupted stop release. Stop notices give the terminal commands when the live session lacks launcher attestation. An acceptance checks later settlements on every head of the PR, including when retrying an interrupted board write. Other conductors and in-process callers keep the terminal route (#2579). The owner stays put. Accepting one finding or coverage skip never releases a hold. For a matching open finding on the filed head, that same transaction records the accepted disposition, the review record id and the conductor who reported the person's decision. Reopening it follows the existing reason and notification rules. Ordinary conductor escalation still leaves the hold in place. The person can instead release task 7 with `ahub task escalate 7` and settle any AREV latch separately.

Each example assumes a separate instruction in the configured conductor's managed session. For assignment and removal, use the current `flowRevision` from `ahub task show` when supplying `--revision`. The daemon also checks the revision it observed during admission, even when the flag is absent. A changed task, expired receipt or revoked role requires a fresh instruction. A successful escalation reopens work in `changes_requested` in the same write that records the new owner. An assignment grants no permission to take over a checkout.

Ordinary console commands record the person. Native conductor owner and reviewer assignment, unassignment and escalation keep their existing authority and record the peer. A handoff grants none of these rights. Only the configured conductor's session requires an exact command for a planner choice. Other managed sessions allow confirmed intent for planner assignment. Agent-selected intent retains its bounded receipt for owner and reviewer assignments and records the conductor in that session. In another managed session, a confirmed person instruction for an existing assignment or unassignment form uses the installed CLI and records the person. A change of conductor during an assignment or unassignment invalidates the current instruction.

The daemon binds the confirmed operands to the current project and session. A board change during the transcript read requires a fresh instruction because the target is still unknown during that read. The conductor cannot judge its own task or private work. The writer checks the task incarnation, flow revision, filed commit, ordered claim list, slot, verdict and live authority. The decision is a quiet history entry. It confers no review, planning, assignment or cancellation authority. The existing instructed path without a configured conductor and ordinary intent commands retain their prior checks.

Cancellation checks the flow revision, optional supersession reference, person reservations, release state, peer holds and budget pauses again after screening. A proposal, handoff receipt or shared issue cannot authorize it. The planner and unaccepted handoff rules still apply to native cancellation. A native peer can label its own work. Only the person can select a historical record with `--created`.

## Cross-project handoff authority (#2252)

A person can create and sync handoffs in a terminal. A configured planner independently uses the `hub_task_handoff` tool to create a proposal. A planner role alone gives no CLI write or manual sync. The ordinary tool gains no conductor-only authority.

| CLI form | Agent access | Recorded evidence |
| --- | --- | --- |
| `ahub task handoff --list --json` | Ordinary read of the origin's rows | The original sender appears in each row |
| `ahub task handoff --project /work/dev/other implement Raise the amem pin` | Configured conductor on the person's instruction | `task handoff`, originating peer and instruction. Exact mode also records the receipt. The target creates its own proposal and records the origin |
| `ahub task handoff --sync` | Configured conductor on a separate instruction | `task handoff sync`, originating peer and instruction, with the receipt for the exact form |

The [managed AGENTS.md rule](../../AGENTS.md#agent-hub) defines the conversation for these commands (#2702). The origin checks the conductor grant before each send, including retries. It records a direct instruction without requiring a managed launch. The latest recent prompt selects the route. A typed `run` stays exact after use or Stop, and a refusal ends that request. A non-`run` prompt uses the same checks as a direct conversation. An unclassified receipt from an older hook or equally recent prompts keep the exact route.

For the exact form the person types `/agent-hub:ahub run` followed by the command above without the leading `ahub` in the conductor's managed Claude session. The daemon screens and consumes that exact instruction once. It binds the origin, session, operation, resolved destination and all operands. Only leading and trailing presentation flags are excluded from operand matching. A sync covers the eligible outgoing rows present at admission. A missing or private source blocks instructed sync without exposing the row. The 20-second response limit ends further instructed dispatch. The person can start a separate sync in the origin terminal. Each dispatch and retry checks authority and privacy again. Once sent, the target owns the result. A lost answer can still be reconciled by key. A task, peer message, file or review cannot authorize these effects. Other task decisions keep their existing authority; the backlog forms the conductor gained are the next section.

## Receiving a handoff (#2498)

When a conductor is configured, every new incoming class starts as an unowned proposal. The target stores `handoffTriage: "pending"` on the proposal in the transaction that records its origin and key. A conductor that also holds the planner role is the initial planner. Otherwise the usual planner selection applies. Local proposals, older rows and handoffs received without a conductor keep their existing routing.

The target sends the conductor one public task notice. Key replay returns the saved task without repeating the notice. Notice failure leaves the proposal intact. The current conductor remains responsible even when offline or off the roster. When enabled, the idle sweep reminds a rostered conductor and escalates to the person. A pending handoff stays in `proposed`. The planner and console return paths refuse to move it to the backlog before changing its state or reservation. No elapsed time, restart, automatic pull or routing retry awards ownership.

An authorized owner choice or plan review by the current conductor or the person records `handoffTriage: "released"`. A different planner's review can satisfy the review requirement but cannot release triage. A build waiting on its spec or independent review retains a named owner as a reservation. Existing capability, privacy and capacity checks still apply. Cancellation ends the task under the existing cancellation rules. Removing the conductor releases pending proposals to ordinary routing, and adding a conductor later does not reopen triage.

## Board release decisions (#2257)

The configured conductor reads ordered rows through `release_list` with the
same public fields as `release_show`. The planner tool `hub_release_list` keeps
its own role check. For `new`, `plan`, `activate`, `freeze`, `ship` and `drop`, the
daemon binds the exact [typed operands](../operations.md#board-release-instructions-2257)
to one managed session and project. It screens the text, consumes one receipt,
audits the peer and receipt ID, and checks authority again at the board write.
A stale revision, a revoked instruction or a failed conductor check stops the
change. No board state authorizes a tag, publication or train cut.

## Conductor backlog decisions (#2252)

| CLI form | Conductor admission | Recorded actor |
| --- | --- | --- |
| `ahub backlog plan <id> <revision> <json> <reason...>` | The existing planning write, including the release-scope check when the patch changes `release`. A conductor that is not the release's planner is refused a `release` change, and the refusal names that limit and the person's command | Conductor |
| `ahub backlog pull <id>` / `ahub backlog return <id> [reserved]` | The existing move between Backlog and Proposed, with the untouched-return gates | Conductor |
| `ahub backlog pull-ready <id> <revision> <reason...>` | The existing planner pull, including the release, dependency, person-run and capacity gates | Conductor |
| `ahub backlog split <id> <revision> <json> <reason...>` | The existing split, including the screened note and the two-to-eight part bound | Conductor |
| `ahub backlog undo <id> <revision>` | The existing undo of that planning revision, for an agent's revision only: a revision the person wrote, and a split whose card or children are person-run (`needsPerson`), are the person's to undo, and the refusal names the person's command | Conductor |
| `ahub backlog pin` / `ahub backlog person` | Refused before connecting: the board refuses every agent write of these fields | No write |

The conductor reaches these forms through the same admission primitive as its other operations, whose classifier names the exact subcommand and whose task-op map routes it through the ordinary `Tasks` write. Each admitted command keeps its one `agent_cli` row and one conduct notice in the conductor's name. A planner that is not the conductor keeps its own tool authority and gains nothing here, and `pull`/`pull-ready` still need `assign` while `split` still needs `propose` when the peer has an explicit capabilities list. Every path records the conductor peer as the actor, never the person. `pin` and `person` keep the person's console guidance because a backlog decision that marks work person-only or pins it has no agent path at all, so admitting it would only produce a form the board refuses.

## Conductor workflow evidence (#2256)

`test/conductor-workflow.test.ts` connects the conductor operations end to end. The conductor in it holds no planner role. The [operator walkthrough](../operations.md#conductor-workflow-from-milestone-to-review-gate-2256) has the commands.

| Operation | Confirmation it needs | Evidence in the test |
| --- | --- | --- |
| List GitHub milestones | Conductor role | Production CLI and board. The listing writes nothing |
| Import a milestone, create and plan a board release, create and link a goal | The person's exact instruction, one receipt each | Production daemon and board. GitHub reads come from a local program |
| Link a spec, release or task to a milestone | Conductor role | Production CLI and board |
| Plan priority and dependencies | Conductor role and the current planning revision | Production CLI and board. A stale revision is refused |
| Set a task's release | The release's planner or the person | The conductor is refused, the planner's write is recorded |
| Review a plan | The person's instruction by rule. The hub checks only the conductor role and the current planning revision | Production CLI and board. The plan's author is refused over MCP |
| Stamp a named spec | The person's exact instruction with the plan digest | Production writer. A wrong digest changes nothing |
| Run a review | Conductor role and the filed head and base | Real packet, ledger and board. A local program stands in for the reviewer |
| Resolve a finding, decide a review stop | The person's exact instruction with every pin | CLI, board, ledger and log name the same actor, head and record |
| Read the gate | Conductor role | Exit 1 while a blocker is open, exit 0 after its resolution, no approval and no release authorization |
| Complete a milestone | The person's exact instruction or terminal | The direct conductor command is refused |

Direct board writes stand in for the implementer: they file the work, latch the review stop and approve the task for the roll-up check. The person's typed text comes from a synthetic session transcript. The test starts no real model, review or release. Support in an installed version needs its own live check.

## Source-backed plans and request intake

For a profile that supports `plan.sources`, `Tasks` validates every retained source ID against the source registry at proposal and acceptance, before board writes, admission effects or peer notices. Unknown IDs are refused with the ID and `ahub source list` guidance. Overlap notices compare the registry IDs; private task plans remain withheld by the shared public view.

Natural-language intake from the CLI or dashboard enters the same `Tasks.intake` path and creates held draft Backlog cards, not offers. Dashboard task replies use the public view, and a ticket-bound live-test session cannot create these person-attributed drafts. A roadmap decomposition part accepted through `Tasks.roadmapDecomposePart` enters that same hold: a backlog draft attributed to the configured planner or the unique conductor that accepted it and linked to its milestone, offered to nobody until the person's `ahub intake approve` releases it ([#1480](https://github.com/STAIxBWLB/agent-hub/issues/1480)). Approval and discard retain their existing authority. Read-only source snapshots carry only ID, kind, byte size, hash prefix and registration time, with no content or origin paths ([#1144](https://github.com/STAIxBWLB/agent-hub/issues/1144)).

## Review stops and escalation (#2307)

The board persists a host-authored `reviewStop` with the rejection. The
identity includes the task id, creation time, repository, PR, head, round
and observed record when available. An explicit escalation by the person
or a matching decision reported by the configured conductor can write
the corresponding `reviewRelease`. The latter sets `reportedRelease`.
A later `done` on the same task and PR
records `refiledUnderStop` with its submitted head. This allows the person
to release the original stop while that filing is current. The filing itself
leaves the stop intact. Replay ignores unrelated entries.
A held task cannot move automatically or start another automated review.

Escalation checks attachment, roster, idle state, budget, exclusions,
pending claims, in-flight offers, limits, delivery and checkout authority.
Routing still chooses among admitted peers. Recheck the binding and the
selected peer at the owner write. Never move a branch or replace a checkout.
If nobody qualifies, preserve ownership and record one `escalation waiting`
episode. Further reason changes update that item without another notice.
The last declined offer restores the earlier owner when the artifact is safe.
If checkout authority blocks the return, refuse the decline before writing.
A held owner keeps the first two sweep reminders. A wait for the owner's
budget pause ends when that owner resumes idle, with a durable `escalation
resumed` entry. A review spend cap requests one checkpoint per card and keeps
any resulting wait open for a safe transfer. Idle or resume retries consult
current facts and a successful move ends the episode. Status exposes only a
public task id as a judgment item.

An owner named by the person or a verified instructed assignment keeps
the first two sweep reminders. The sweep can suggest a replacement for an
unaccepted offer, but any owner move waits for `person_owner_min`
minutes from assignment (default 1440). A new owner has its own window.
A review escalation still checks eligibility during the pin.

## Task split reasons (#1647)

A task may carry one `reason` for why a planner split or handed it off, from the closed set `explore`, `parallel`, `context`, `verify`, `capability` and `person`. It is optional (a task without one is `unset`), stored in the `task_reason` column, and shown wherever the task is: `hub_task_show`, `hub_task_list`, `ahub task show` and the board. `Tasks.propose` validates it before any effect and refuses an unknown value naming the allowed ones. For `parallel`, siblings proposed by one planner for the same dependencies and repository must have disjoint `refs.paths` (prefix overlap); an overlap is a pre-effect refusal naming both tasks and the paths. Size, file count and token budget are never reasons and never gates. `sdlcMetrics` groups task count, review rounds and tokens by reason, with `unset` as its own group; tokens are the hub's own increments and stay unknown, never 0.

## Completion, review and evidence

Lifecycle display uses stored approval and merge identities (#2310). A reviewerless completion binds the filed commit to its matching merge readback. For older done entries without a request head, display uses the external merge reader's lookup order of `refs.commit`, `sdlc.head`, then `sdlc.localHead`. All present heads must agree. A missing review verdict alone cannot establish reviewerless completion. Only an approved task with matching repository, PR and reviewed head can display a completed merge. For an adopted merge, the last approval transition must be the host adoption event and its recorded head must match the merge readback. Conflicting live evidence prevents that projection. The display does not feed approval, release or merge checks.

Completion binds the submitted full head and any verified deliverable records. It may run a configured check before sending the task to AREV. A review records a verdict against that evidence; it does not itself merge a PR. An approval records what the review checkout held for the files in its brief, as that checkout's head plus the reviewed paths that differ from the reviewed commit or are untracked, with which checkout it was: the review checkout when the hub knows it, and otherwise the project checkout, said as such. A known checkout that cannot be read records no evidence rather than a clean one, so the stored verdict never claims a checkout nobody read, and a later count can tell when a review used other bytes from the project checkout ([#1646](https://github.com/STAIxBWLB/agent-hub/issues/1646)). An unmerged approved task can receive a new owner submission, superseding the earlier review binding rather than treating old approval as authority for changed code ([#1047](https://github.com/STAIxBWLB/agent-hub/issues/1047)). A re-file cannot silently inherit an old head after the linked PR moves, and an approval with no supplied head refuses known-stale evidence. Refusals name the recorded and supplied or read heads and direct the owner to re-file `hub_task_done` with the new full SHA in `refs.commit`; summary text is not head evidence. This prevents stale approval from being presented as review of changed code ([#1121](https://github.com/STAIxBWLB/agent-hub/issues/1121)).

In `advise` and `enforce`, a linked PR's brief and `hub_review` ledger record use the reported PR target for the reviewed head. If the target is unknown or unavailable locally, the hub withholds the brief and explains why it skipped the ledger record. The board retains the verdict. With lifecycle `off`, the hub reads no target evidence and uses the remote default branch, as it does for unlinked tasks.

The review brief takes its file list, exclusions (AREV's reason names: generated, binary, too large; denied is withheld) and per-file rule groups from the AREV packet of the same head and merge base (`@staix/agent-review/core`, #1874), and `coverageGap` is the core's. The hub keeps what only it knows: the spec report, plan conformance, code symbols, the checklist, the hub-verified CI line, the old name of a moved file, and the hub privacy policy, which withholds a path before it is named. A private or `[pii]` task builds no packet: it keeps the hub-local classification (and its own "lockfile" and "generated (linguist-generated)" labels) and writes nothing under the review home.

With `[lean] mode = "advise"` (#2190), the hub asks an external alean 0.5.0 or later (one rule for every alean call: the exact `alean X.Y.Z` output, and a facts answer's `engine` must name that same version, while a delta's `quality.engine` is a binary digest and unknown quality has none; the cache identity carries the target and stamp of a Suite's `pkgs/alean/current` link so a suite switching versions behind an unchanged launcher is not served old answers, `--version` runs in its own slot before each uncached answer, and the answering version is shown in the brief) for definitions overlapping changed lines in an eligible public review. It runs `alean facts pr-context BASE --rev HEAD --root ROOT --changed-lines` in the AREV packet root without copying the tree. The hub checks the launcher and target, caps each symbol process at 5 seconds and accepts at most 256 symbols in 256 KiB. It verifies the root, full merge base and head, query, scope, engine, lower-bound marker, spans and types. Only reviewable files and public metadata can enter the brief.

The hub checks the submitted head separately from the previous board head while a submission is in flight. It rechecks the task, owner, privacy policy and provider after asynchronous reads and requires the stored head to match before showing evidence. The cache separates providers, scopes, roots, revision pairs, tasks and reviewable file sets. A failed or cancelled query gives an unavailable result. The hub discards raw output and stderr. Skipped or hidden input cannot establish absence. Advice leaves the AREV file list, coverage and approval rules unchanged.

In advise mode the hub schedules one background `alean delta BASE..HEAD --json --quality` per eligible submitted range (#2219). It skips the direct ripwire quality invocation. After a successful computation the worker reads the producer cache with `alean delta BASE..HEAD --json`. A known Git delta with exit 3 still supplies file and line counts, with quality unknown. The worker checks the full revision pair, root, schema, counts and engine hash. It caps each list at 256 entries and each response at 256 KiB. Every listed key of `lean.delta/v1` is required and any other key, at any level of the answer, is ignored: it is never kept, shown or logged, so a provider can add fields without breaking an older hub (#2660).

Only the quality computation has a 35-second limit, allowing the producer's 30-second engine deadline to expire first. Version probes, cache reads, symbols and memory calls keep the 5-second limit. Cancellation and shutdown stop the owned process group without waiting for either deadline. Enable this in a repository only with a release containing agent-lean#129.

In advise mode, `ahub export --since 7d` includes one `lean_evidence` event per uncached logical lookup (#2543). The event carries the task id when available, query, state, elapsed milliseconds, total payload stdout bytes across calls (excluding the version probe), and the validated alean version when known. Known symbols include `n` and `complete`. Known quality includes `regressions` and `gating`. An unknown result names one of `launcher`, `version`, `timeout`, `output_limit`, `exit`, `format`, `ambiguous`, `producer`, `stale` or `busy`. A memory lookup rejected by name before launch emits nothing. When a caller or callee lookup needs a unique definition and the decoded answer has several, the lookup stays unknown and records `ambiguous` once (#2558). A public submission without an eligible range records one unknown symbols event with `not_started`, omitting timing, bytes and version. Private and PII tasks, cache hits and off mode emit nothing. Events contain no paths, symbol names, revisions or producer text. Failure to append an event cannot change the result.

The brief and `ahub sdlc check` read only cached counts. The check shows up to eight public tasks in review. Pending, missing and invalid evidence appears as unknown. The daemon keeps up to 64 ranges, keyed by provider version and identity, engine hash, policy and the state of `.ripwire_quality_acks`. It discards raw producer text. These counts cannot block review or change the check's exit code.

An absent section or `mode = "off"` keeps the existing ripwire behavior. Advise mode uses alean 0.5.0 or later to verify the defining files of changed symbols and derive one hop of call edges (#2220). A memory cache hit never suppresses a new review query. The code symbols stored for a task (`codeSymbols`) read the alean `pr-context` answer of the brief (`leanSymbols`), with the same screening, reviewable paths and limits as the review evidence. They make no second ripwire attempt, and an unknown alean answer is stored as unknown (#2485 T2). In `off` mode nothing changes. When the ripwire path cannot answer, the brief line names one fixed cause: unsupported version, shortened answer or tree too large.

With the lifecycle enabled, a reviewer may reopen a finding last marked
`false_positive` or person-`accepted` with a screened `reopen_reason` in the
new verdict. Advise reports missing reasons and saves the verdict. Enforce
requires a reason before a verdict can save. A reasoned reopening after
person acceptance produces a person notice (#1657).

For a linked PR with lifecycle enabled, the verdict pins both the target branch name and its commit, including on a ledger retry. If the branch name is missing, the hub skips the record once and reports the cause. It never queues that incomplete target for retry, even if the commit matches the default branch. The hub's secret screen can reject branch names AREV accepts. The refusal explains the difference without printing the name. A missing or invalid target leaves the board verdict in place without a default-branch ledger record.

A verdict bound to a head is recorded in the AREV ledger (`src/hub/review-ledger.ts`, through the core's `recordReview` and `resolveFinding`): reviewer and model family, implementer, findings as filed, coverage (a unit the verdict did not account for is recorded as skipped), `compliance:unmet-<slug>` blocking findings for unmet items and `compliance:changes-requested` for a rejection with neither. An open finding filed without a rationale keeps the text, path and anchor of the newest earlier record of the same id in that PR's thread; with no earlier description the verdict is refused before any write and names the id, so the next review round never reads a finding it cannot verify (#2143). On contracts 2 and 3 a later disposition of a recorded finding is an AREV resolution. On contract 4 a peer approval on a numbered PR answers open blockers with evidence in its own record (#2315). A person's approval of an existing review uses the effective state of findings in that record and appends resolutions for dropped blockers. On retry, the latest resolution in the thread takes precedence over an earlier recorded answer. An open downgrade to advisory or pre-existing leaves the original blocker in effect. The hub replays that PR's records, nondelegated resolutions and the person's reported acceptances. A reported acceptance prevents an inferred fix. It cannot answer a blocker on a new review record. It carries omitted blockers as `fixed` and preserves explicit `fixed` or `false_positive` answers without a second resolution. A private task, a private turn, a withheld verdict and a subject with a withheld path write nothing. `hub_task_show` says `arev gate` will not pass the head for a private task, and a subject with a withheld path is a skip with one notice, never retried. On contract 4 a core refusal of an approval raises `LedgerRefusal` before the board verdict. The task stays in review and the reviewer gets the finding IDs and next step. Other write failures retain the board verdict, print one notice with the cause and retry once at the next verdict.

A test card that verifies an open high-risk change at its exact PR, branch and head has no change paths to compare against that PR (#2322). The two owners must differ. The hub derives this relationship from the live filings and keeps the recorded tier. The verifier needs a reviewer. Approval of the same head preserves this rule for other verification cards already filed against it. Only approval of the verifier satisfies the extra obligation on the original change. Independent test changes retain their own plan and risk checks. Approval of the verifier never triggers a merge. A high-risk test card without its own change plan cannot serve as the target of a merge command, even after the original task is withdrawn.

For an approved record with a still-open same-PR gate, a carried review is allowed only when the gate's complete blocking-id summary exactly matches blocking findings whose open disposition is evidenced on earlier heads, and the current record reports none of those ids open. The task incarnation, repository, PR, head and ledger record are rechecked. `review carried` records ids only, leaves state and rejection count unchanged, and is deduplicated by head and id set. A later ordinary review pass rereads the existing record and gate; no refiling or new reviewer process is needed after resolution. Other gate causes continue through the ordinary rejection path. A carried task that reaches `task_sweep.review_min` adds one person judgment notice with its ids.

A verdict also enforces the review minimum the change's risk tier owes, beside the security-pass gate and before any board write. The tier is the one recorded at filing, for that one head and no other: a `high` change owes a reviewer plus a verifier card, a `test`-class card on the same repository and branch whose `refs.commit` is the filed head and whose approved owner is a peer other than the implementer, matched by repository and head when the filing recorded no branch, so the card is identified from fields the board already holds and no card shape, column or verifier field is added. In `enforce` an approving verdict without it is refused with the card to propose, `advise` records the same line and allows the approval, and a plan whose own `review` scope asks for fewer reviewers than the floor is reported at plan review and refused at the merge gate, where a tier exists. A card for an older head does not count and a tier recorded for another head is never read, so a moved head makes no tier claim, and a project with no `[risk]` table keeps today's verdicts, plan reviews and merge gates ([#1645](https://github.com/STAIxBWLB/agent-hub/issues/1645)).

Review independence and declared scope are different controls. Selection excludes conflicts using current implementation history; a `code` reviewer supplies code findings, while full test/CI proof belongs to the merger's gate. Evidence-only inability to run tests is not a code defect. This keeps valuable sandboxed review without inventing CI evidence or accepting self-review ([#744](https://github.com/STAIxBWLB/agent-hub/issues/744), [#852](https://github.com/STAIxBWLB/agent-hub/issues/852)).

A path in task references, plan paths, exclusions or section anchors can
select a directory, even if the name ends in a document extension. Missing
paths retain parent checks for future private descendants (#2567). A fixed
file export cannot transfer its proof to a task, memory entry or deliverable.

Task text and private-turn words can reach owners, reviewers, overlap notices and memory. Public views use the host's current privacy projection; PII tasks remain stubs for unauthorized observers, and private turns cannot write ordinary shared task text. The projection belongs at the shared boundary because filtering individual callers would leave another observer exposed ([#198](https://github.com/STAIxBWLB/agent-hub/issues/198), [#230](https://github.com/STAIxBWLB/agent-hub/issues/230)).

Spec-read telemetry (#1732 T2a) is advisory. Each public proposal or acceptance notice records the ids it names (up to 20) with zero reads. The first attributed `hub_specs covers` read in a turn snapshots the latest notice. Later reads in that turn keep that coverage. Each returned spec with an available SHA-256 contributes its id and the digest of the bytes that supplied it. A missing digest affects only that entry. A `check` diagnostic alone contributes no read.

The first public notice that names a spec for a task also starts one freshness measurement of that spec in the notice's checkout ([#2674](https://github.com/STAIxBWLB/agent-hub/issues/2674)). The notice and its receipt never wait. When a state is known, a second log-only receipt of the same notice carries it, and the ledger does not change. A spec is measured at first exposure only, because later states mix in the task's own edits. If the hub is busy, stopping, out of time or reading a changed configuration, or if the task has become private, no second receipt is written and the spec stays unmeasured. The same holds when the event log refused the first receipt. The state must be the one that held when the notice was answered: HEAD, the index, the shallow boundary, the set of untracked files and the file behind each id are read just before the answer. A spec is left out when one of them, the spec or a covered file changed before the measurement finished, when its id was shared with another spec, or when it has a path the hub refuses. If a Markdown file the scan should read cannot be read, no spec gets a state, because the ids are not all known. The checkout is not read at all while the worker has no place for a measurement or when no new id can get a state. A change that appears while the measurement runs and is completely undone before it ends may go unseen. This holds for a spec without a stamp too. A task with 64 recorded ids measures no more, because the ledger can no longer tell a new id from a forgotten one.

SQLite and `events.jsonl` keep simple ids of at most 160 characters (ASCII letters, digits, underscores and hyphens, starting with a letter or digit). Other ids become opaque SHA-256 tokens. For each task the ledger and research fold retain the most recent 64 distinct ids in each set. The [research and events exports](../events.md) hash read ids and compute the fraction of covering ids read. A PII task or private turn exposes counts only, with no id, content hash or turn attribution. A review observer hold suppresses both writes while leaving the tool response intact.

Skill telemetry (#1732 T2b) shares the SQLite ledger. At the start of an attributed turn the hub snapshots up to 128 direct skill directories under a known root. A scan visits at most 256 entries. Linked directories and linked manifests are excluded. An id outside the simple ASCII identifier grammar makes the inventory unobserved. A missing root, an over-limit inventory or a peer with no usable signal produces `unobserved`. A verified empty root gives a known zero. A review observer hold suppresses recording.

The read signals are completed Codex commands with a typed read action, paired Claude and agy tool hooks, and successful local reads where the bundled skill source is in the worker's project. Only an exact `<root>/<id>/SKILL.md` from the snapshot qualifies. The hub hashes at most 4 MiB per manifest. It checks that the digest agrees across hook phases or with the bytes read locally. Command text and agent prose supply no evidence. Private observations store counts only. [Events](../events.md) and [research](../research.md) explain the public projections.

### Filing facts (#2693)

An accepted `done` of a card with a linked PR carries one `filing` fact: repository, PR, full head, filer and kind. The accepted `done` entry is its only writer, and no later write touches the fact, so planning again, a new owner, another PR or a later refused or check-failed completion leaves it unchanged. `done (checking)` carries none.

- The head is the full commit the completion names in its refs. The hub never derives it from the commit the card records or from a PR read. A completion that names none, or a shortened one, leaves no fact, and the implementer of that head is unknown until the card is filed again with its full commit. The same commit can be filed again after changes were requested. While the card is in review or approved, a new filing needs a different full commit (see [operations](../operations.md)).
- The repository and PR are the ones the card carries in that `done` entry, whoever linked them and however often the link changed while the completion was under way. A PR the hub finds for the card counts, and so does a repository it completes from the card's issue link.
- A PR linked meanwhile gets a fact that answers only when that PR is at the named commit. The PR the card was linked to before gets none from that completion, so the implementer of its head is unknown until the work is filed for it again.
- The filer is the peer that called `hub_task_done`. When the console user completes a card it is the owner the card has then, or the console user without one.
- The kind is `evidence` for a test card without planned paths, else `change`.
- Without a repository or a PR there is no fact either. A private card never writes one. The fact stays out of the public task view.

The implementer of a PR head is the single peer among the `change` facts for that repository, PR and head (`Board.changeFilers`, read by `src/hub/arev-implementer.ts`). Cards in any state count. None or several means unknown. The console user is never an implementer, a card that was accepted but never filed at the head has no fact, and nothing is inferred from a card's current fields. A filing from before the fact existed is unknown, so such a PR head is held after the upgrade until a new head is filed.

### Cohort confirmation (#2506)

Consider two tasks with different owners in a silent cohort. The last owner to
call done receives an integration request. A later confirmation requires the same
owner generation, cohort revision and tree, current facts and a stopped peer.
Handing the integrating task to a new owner starts a new request budget. If the
third request still cannot be confirmed, the hub records an unresolved outcome.
A successful check still has to match the confirmed tree.

The [bounded replay](../../verification/cohort/README.md) checks this interval
against `Cohorts.completion` and tests `holds` separately. It makes no claim
about progress or other cohort sizes.

## Startup memory settlement (#1445)

The host pages agent-mem's outstanding task keys for the bound project. Each candidate must match a current approved task's full key, pass the current privacy policy, and still have an entry and no visible settlement. Legacy settlements count. The host checks that the memory profile is current before each page and each repair. A discovery refusal falls back to the approved-task point checks for that startup. A repair joins the settlement queue and is drained inside the startup walk rather than waiting for the queue's own wake, because startup is not the control loop and a memory read must not see an unsettled board; the queue's attempt rechecks the profile fence, and a key the store refuses there stays with its bounded attempts (#2371). Writes behind the page cursor are eligible at the next startup.

## Spec acceptance carry-over (#1328 T4)

`Tasks` may reuse an original person's stored acceptance at existing build-entry gates, using one host `readSpecEdit` observation for carry and the ordinary verdict. Gates return only a virtual receipt and an opaque host proof without a write. `Tasks.acceptSpec` remains USER-only; tools and lifecycle receipt fields cannot create acceptance. `assign()` remains pure and its offer/gate order is unchanged.

The source must be an older cancelled local task whose entire `supersededBy` equals `task #N`, `#N` or `N` for the destination. Both stored identities and cached effective repository scopes must agree, and the host-read `lastEditedAt` must equal the source consent (explicit null is valid; missing metadata is unknown). Caller-provided identity changes cannot authorize a carry before the destination identity is recorded. Private/withheld sources, private destinations or caller turns, ambiguous/foreign references, reverse links, changed source cancellation revision/consent metadata, destination flow/identity, roles/policy or unknown host observations cannot grant consent. Source history is not read, so unrelated historical notes are not a carry-currentness input.

`Board.specAcceptanceCandidates` reads only bounded source metadata: up to 32 rows plus a truncation sentinel, at most 64 KiB per raw JSON field and 256 KiB total. It never hydrates source tasks or scans their text, plans or history. An incomplete or malformed projection fails closed to manual acceptance. `Tasks` rechecks the projection and destination/caller fences after the host read and revalidates the final outer patch's effective issue/repository/refs scope. Only an admitted outer write consumes the opaque proof with the host Symbol capability: `Board.updateWithSpecAcceptance` uses the existing atomic transaction and deferred observers to publish the original acceptance fields, a HUB `spec acceptance carried` history note naming source/original acceptance time/cancellation revision, and the existing outer event together. A failed admission or second write leaves task, history, status revision and observers unchanged. No plan review, PR/head, local gate or review evidence is cloned; virtual admission snapshots retain the stored flow until atomic publication.

## Merged PR adoption (#1328 T3)

The person or the single current configured, rostered conductor can run
`ahub sdlc adopt-merge <task> --pr <n>` for an active task. `Tasks.adoptMerge`
binds a missing PR from the explicit command in the established task repository
only at the task's last recorded full head. For an already linked PR, it can
also adopt the merged PR's head when that full SHA was recorded in the PR
receipt or the complete GitHub PR commit list includes the task's earlier
head (#2343). The stored adoption head binds the settled lifecycle view and
later cost readback. The owner's filed head remains available in the task
refs. Configured checks must be green at
the adopted head. Open Important findings at the earlier or adopted head
block adoption. Complete known-zero review threads and pending requests are
also required, and an explicit change request refuses. No GitHub approving
verdict is invented or required. One capped GraphQL snapshot supplies the
head-commit checks and review coverage; incomplete coverage refuses. Unknown
evidence refuses with a next step. The entire task
flow and identity, current actor/session, privacy and SDLC policy are fenced
before and after each awaited GitHub read and immediately before the write.
Recovery, shutdown and storage holds refuse adoption.

Eligible task states are exactly `in_progress`, `in_review` and
`changes_requested`, with all Important findings dispositioned (an open Important marked `needs_validation` or `pre_existing` under an enabled lifecycle, #1403, is a recorded non-blocker: it is counted apart, does not carry as an obligation, and on approval yields one marker-deduplicated backlog card through `Tasks`; with the lifecycle off these fields are refused). `proposed` and
`backlog` tasks must be assigned and accepted first. `approved` and `cancelled`
are already closed. Each refusal names the state and the next step. The Board
transition is host-only and requires the current flow revision; the generic
state transition table is unchanged.

The state becomes `approved` through Tasks, with the actual actor and the
`merged outside the hub` history event. Ordinary dependent release runs after
the saved approval. The host stores external merged-PR evidence as `mergeReadback`, separate from `merge` records produced by a guarded merge. A readback has no command exit, cleanup or owner-notice fields; unreadable cost stays absent. Inline merge and adoption cost reads have an eight-second bound. Artifact relinks discard both kinds of host evidence. A host-owned five-minute settlement pass reads at most three eligible public approved tasks sequentially, at most once per task every ten minutes and only for 24 hours after approval or adoption. It also retries merged records with missing CI cost, using a 60-second bound and the same artifact and privacy fences. Closed PRs stop the schedule; open or unreadable PRs retry within that window. The in-memory schedule is lost on restart.

CI cost readback associates an explicitly linked PR run directly. If GitHub omits the association, it reads the PR branch's complete pull-request run inventory within the PR creation-to-merge interval, only for a same-repository head and a branch without another overlapping PR. Incomplete pagination, ambiguous branch ownership or failed reads keep costs unknown. Full-gate runs are split by their latest conclusion at merge, and macOS shard jobs count only non-skipped jobs with a positive GitHub `runner_id` from attempts completed before merge; zero and null are unassigned for cancelled or skipped jobs. Attempt `run_started_at` determines whether an attempt began after merge; an attempt straddling merge or sharing its timestamp leaves the evidence unknown. For first-pass CI without a hub check, use attempt 1 of the first eligible check run at the task's first submitted head. Cancelled and draft-deferred runs do not qualify. Draft state comes from complete `converted_to_draft` and `ready_for_review` timeline events compared with run `created_at`; equal timestamps or incomplete evidence stay unknown. Hub completion and isolated-check history retain precedence.

Adoption creates no reviewer verdict, review metric,
reviewed-head receipt, guarded-merge result, GitHub mutation or branch cleanup.
A prior withdrawn reviewer approval remains historical and cannot become a
current reviewer binding through adoption. Historical completion time is the first approval or adoption
settlement time, separately from reviewer verdict metrics.
Adoption updates only the GitHub-observed head; existing local and reviewed-head
metadata remain historical and cannot establish a current reviewer binding.
Origin follow-back, supervision's approved milestone, task research recording,
and release/profile settlement timing consume the actual completion. Reviewer
verdict metrics and reviewerless automatic-done counts remain separate. A later
adoption never establishes approval before an earlier release.

Private tasks and private turns refuse before any GitHub read for every actor,
including the person. The person's local review authority does not authorize
sending private task metadata to an external observer. Delegated `--live-test`
commands cannot borrow the person's authority.

## Claim evidence records (#931 T1)

The #901 owner boundary exposes one canonical `taskClaimIdentity(task, slot)`.
`claimId` is `claim:<task id>:<created>:<1-based slot>`, so a reset that reuses a
task number cannot inherit an earlier task's evidence. `claimRevision` is the
existing `claimListId(task.plan?.claims)`, the opaque 16-hex ordered-list hash
already stamped in person verdicts. `recordClaimVerdict` and the evidence writer
use that same helper; neither a second claim/verdict store nor a numeric claim
counter is introduced. Exact-list restoration retains #901's existing verdict
semantics. The list-level ceiling is conservative: any claim edit, reorder or
replacement stales every link bound to the changed list. Per-claim revisions
would be the upgrade path if that over-invalidation becomes a problem.

Existing `hub_task_show` and `ahub task show --json` views expose a research
task's current text-free `claims: [{slot, claimId, claimRevision}]` bindings,
derived only from that canonical helper. PII tasks expose none, and dev views
keep their existing shape. A caller copies the returned binding rather than
reimplementing plan hashing; a changed list requires a fresh view before record.

`EvidenceLinkV1` carries exactly `id`, `claimId`, `claimRevision`, `sourceId`,
`rawSha256`, `projectionSha256`, `projectionVersion`, `locator`, `relation`,
`recordedBy`, `taskId` and `revision`. Relations are `supports`, `contradicts` or
`context`, all declared provenance rather than an entailment decision. `locator`
stores proposed zero-based, half-open Unicode scalar-value `start`/`end` bounds
with a nonempty span of at most 4096. T1 does not convert offsets, resolve text,
accept page/section/excerpt fields or claim a projection is verified.

The flat `hub_evidence_record` input omits host-owned `recordedBy`; `revision`
defaults to 1 and `id` is optional for initial writes. A later revision names
its existing ID and the next revision number. Initial IDs are deterministic for
the same normalized input and actor. Replaying identical canonical bytes at an
existing ID/revision writes nothing; conflicting bytes or an out-of-sequence
revision refuse. Every accepted revision remains in the append-only evidence
table. #901 person-verdict history and scorecard counts remain the sole judgment
record, unaffected by evidence relation labels.

Tasks prechecks sequence and claim association before screening and immediately
before append; the Board transaction repeats them as the race fence. Ordinary
sequence/association refusals are pre-effect and name the expected next revision
when applicable. Invalid stored evidence directs the person to stop the hub,
restore a trusted project `hub.db` backup, restart and retry; T1 does not name an
unimplemented evidence-read command.

`Tasks.evidenceRecord` admits only the current in-progress owner of a stored
research-profile task, with current claim binding and registered source/raw hash.
Standalone tasks do not need a campaign, and role-catalog guidance grants no
authority. Recovery/shutdown holds, private turns, PII tasks, private sources,
unknown sources, stale claims and foreign-task writes refuse before effects.
Every awaited preparation is followed by current task/source/actor checks; the
append transaction also fences task incarnation, owner, flow and claim revision.
Current metadata privacy is checked again after asynchronous screening and immediately before append; a failed or unavailable policy refuses. Successful evidence receipts, including replay, are owner task effects for the existing no-write advisory.
Public receipts contain only link ID, revision and task ID. The tool is excluded
from argument/result capture and from read-only publication; dev-profile tool
lists retain their existing shape.

At recording, projection hashes/version remain caller-declared bindings and the
raw source hash is checked against registry metadata. T2 adds the public
`hub_evidence_read` projection through the existing task-show authority. It
re-resolves the current claim revision and screened, complete registered source
projection on every read, with fresh privacy and authorization fences. Unicode
scalar-value locators are explicitly converted from source-read ranges. Missing,
truncated, legacy-unbound or changed material is unavailable or stale; private
upgrades return IDs only, never a source ID, path/origin, excerpt or narrative.
Resolved excerpts are capped at 4096 UTF-8 bytes and never cached or captured.
Before handing a passage to a peer, the host latches its existing review-input
observer exclusion. Derived answers and completion/review prose stay out of
shared memory and public observer projections; the local worker also excludes
the whole tool batch and its retained history. Ordinary replacement input follows
the existing observer-release rules, without changing private-task authority.

The existing source registry owns an optional projection receipt bound to raw
SHA-256, complete text SHA-256 and the genuine converter fingerprint (or named
UTF-8 decoder). This adds no source registration authority or second source
store. A read does not retrofit a receipt or execute a network fetch. A bounded
latest-link inventory and current screened metadata collapse overlapping origins
into opaque connected groups; unknown/private/overflow evidence gives no group
count. Group counts are provenance, never an independence or truth verdict.
#901 keeps the sole person-judgment record. The explicit synthesis check below
consumes it without deriving a verdict from evidence relations.
Stored evidence adds a conditional `research_evidence` recovery feature and
`{links, revisions, digest}` integrity section. An absent section is the empty
store, preserving older recovery records; an empty database requires no new
feature. Provenance never manufactures a person verdict or readiness result.

### Explicit synthesis readiness (#931 T3)

`ahub study evidence --task <task>` exposes bounded authoring bindings, not
source or claim prose. `ahub study check <task> <manifest.json>` accepts only a
version-1 manifest naming the task incarnation, registered Markdown/BibTeX
deliverable IDs and SHA-256 hashes, current #901 claim identities/revisions,
complete latest-link inventory revision/hash per claim, and selected evidence
IDs/revisions with citation keys. The hash includes every latest inventory row,
including unselected counterevidence and withdrawn links. No second claim or
judgment identity/store is created.
The manifest shape permits at most 64 KiB, 50 claims, 128 selected links total
and 128 ASCII characters per citation key. The existing bounded latest-link
inventory must be complete. Guarded document/bibliography reads use 256 KiB and
4 MiB; one check refuses above 64 MiB of active registered raw source inputs.

`EvidenceLinkV1.status` may be `withdrawn` only on a later append-only revision.
Legacy omission means active and keeps its original canonical bytes/ID;
explicit active input normalizes to omission. Withdrawn rows remain in complete
inventory bindings but supply no active locator. A link that was ever
`contradicts` remains unresolved after withdrawal or reclassification: its state
is `withdrawn`, never silently `none`. Only a person's resolved/qualified
disposition bound to the current manifest clears it, whoever withdrew it. The owner or
console person uses the existing writer for withdrawal; the active task's owner
is fenced separately from the actual recorded actor. Source, claim and privacy
admission stay unchanged. The person exception permits withdrawal, not initial
active-link creation. Historical revisions retain current privacy checks.
Person withdrawal also requires an in-progress public research task. Closed
task evidence stays final: corrections require a follow-up research task and
its own manifest binding, and a refusal names that next step. The earlier task's
manifest cannot be applied to the new task incarnation.
The host verifies each retained revision's canonical hash and contiguous
sequence within 1,024 revisions per claim. Missing, corrupt or over-window
history is unknown and cannot verify readiness. Current privacy also covers
historical source references used by this observation. The history spans claim
revisions of the same claimId and contributes its verified commitment to the
existing inventory revision/hash. Moving a link to another claim revision or
restoring the exact #901 claim list cannot discard its former contradiction
or re-bind an earlier person disposition. #901 identity and verdict restoration
remain unchanged.
Recovery requires `research_evidence_withdrawal` only while a persisted
withdrawal revision needs its newer parser. Active-only legacy stores retain
their existing compatibility requirement.

The existing person-only #901 `ClaimVerdict` may carry optional
`synthesis: {manifestSha256, disposition: resolved|qualified}`. The console
`ahub task claim` takes paired `--manifest <manifest.json>` and `--disposition`
flags. The descriptor is transient. At entry, the hub independently refreshes
current bindings and recomputes its canonical manifest hash; a mismatch names
the current hash and refuses before the existing history write, inside the
final snapshot fence. No changed inventory silently re-binds an earlier
disposition. It records no claim or qualification prose. A disposition closes an open contradiction
only when its manifest hash, claim revision, full inventory and artifact/source
bindings are current. Agent/model relation labels never supply this authority.
The CLI requires `research_synthesis` from the authenticated welcome before
requesting the new study operations or sending an extended `claim_verdict`.
Without it, upgrade/restart is required before any verdict mutation is sent;
an older daemon must never silently turn a requested synthesis disposition into
a plain verdict. Ordinary #901 verdicts retain their earlier compatibility.

Tasks owns both reads. The host obtains current state; callers cannot supply
screened artifacts, provenance resolutions or person authority. Artifact reads
use the guarded #509 path/hash boundary. Every active inventory link resolves
through screened source-read/projection checks. Final raw/projection/converter
and artifact identity/stat fences run after asynchronous reads. Current task,
actor, policy, inventory and privacy are checked again. Any concurrent board
write conservatively stales the batch; a task-scoped evidence generation is the
later narrowing path. A private upgrade returns only a neutral task/status
stub. Incomplete inventories and unavailable observations cannot verify
readiness. The observer latch precedes evidence-derived inputs.

The pure offline checker reports citation resolution, source/locator freshness,
person-judgment presence, contradiction state and unchanged deliverables
separately. The person verdict class (`supported`, `unsupported`, `unclear`)
is shown independently from judgment presence. Any is a recorded assessment
for structural readiness; ready never means the person supported the claim.
Every currently declared claim must be covered. A model's relation
label or matching passage cannot certify semantic support. Offline forbids
document fetching and network source reads, while the existing configured
privacy screen may run. An unavailable or unknown screen is never clear; the
observational read cannot change source privacy because screening did not clear.
Actual source privacy upgrades still suppress the result. No earlier readiness
binding remains current after a claim, artifact, projection or inventory
change. The command runs only explicitly and preserves legacy citation-script
semantics and ordinary dev-profile completion behavior.

## Criterion evidence projection (#2504 T1)

`criterionEvidence` is a pure, read-only projection for one acceptance criterion. It joins four separate fields and never merges them: the covering rule with its rationale from the newest done row whose report matches the expected head and binding, or an explicit gap (more than one covering spec is ambiguous and lists all of them) (a cover report that errored or was cut short is unknown, never a gap); the structure of the symbol (name, signature, body, test title); the executed verifier result; and the review evidence from the existing criteria receipt. An execution result is bound to the candidate by repository, task, goal revision, owner generation, attempt, base, criterion, contract revision (name and signature, not body), head, tree, verifier and environment, and any difference makes it `stale`. The execution states are `unlinked`, `unrun`, `stale`, `zero-executed`, `failed`, `incomplete` (a declared matrix has a case that did not run and pass, so one passing negative test never satisfies it), `passed`, and `unknown` for an absent tool, an identifier outside the code allowlist, a join field left blank on either side (two blanks are not agreement), or counts that contradict each other or the per-case results. A matrix verifier with no declared matrix is `incomplete`. Verifiers are identifiers mapped in code; spec and issue text is data and is never executed. A missing receipt or criterion is shown as missing evidence and no receipt is created. A receipt that binds no head, or another head, is stale, not missing. The projection changes no receipt shape, draft rule, stamp or stored row, adds no gate, board write or network call, and is used by the attempt preview and the evidence view. It proves nothing about a candidate whose structure differs or whose run is stale: structure and test count are not behavior, and a passing run is evidence for exactly the joined candidate. Execution identity is defined in #2505 and presentation belongs to #2509.

A test title observed on only one side leaves otherwise unchanged structure
unknown. If the current symbol's name and signature yield a contract revision
different from the expected key, even a matching observation is stale.

### Task evidence in Guidance (#2509)

**Read evidence** asks for a single task on the selected project and daemon
instance. The console-only `evidence_show` read takes just `taskId`. It checks
privacy before returning anything about the task. A private response contains
only the task ID and a private marker. Public responses contain bounded IDs,
counts, hashes and fixed labels. Prompts, paths, commands and receipt refs stay
out of the response.

The producer counts owner changes across the full task history. It keeps the
submitted commit, criteria receipt head, reviewed head and isolated check
request head distinct. Only the submitted commit can make a criteria receipt
current. The board does not independently bind the goal revision, attempt,
contract revision, tree, verifier or environment to an execution. A verified
review therefore still leaves a gap in execution evidence.

For a complete comparison, each result goes through `criterionEvidence`.
Only a current pass covers a criterion. Failed runs remain observed, superseded
results count as stale and a lost result counts as unknown. At most 32 criteria
and 128 arms fit in a view. Oversized comparisons are refused in full. Missing
arm, tie, stop and usage facts remain unknown. The board records none of these
arm comparisons today. Synthetic fixtures exercise them through the same view.

## Remote run identity and receipt disposition (#2505 T2)

A remote check receipt is judged by what it is bound to, what happened to it (its disposition) and whether it may be evidence (its admission), as three separate answers. `src/hub/check-receipt-identity.ts` binds a caller-owned preflight and completion pair to the current plan: repository, task, goal revision, owner, generation, attempt, base, head, tree, lockfile, contract, verifier, selected files, effective command and image. The command and the files are kept only as digests, never as raw arguments. A field that is blank, missing or of the wrong type on any side makes the identity incomplete, and two blanks are never agreement. A change of command, checkout, image, verifier or contract makes the receipt unusable. A change of goal, owner, generation or attempt, or a cancellation, makes a receipt that arrives afterwards late and rejected. The environment identity (where it ran), the observed execution (run, exit, stop flags) and the authorization are separate fields, a shared environment id proves nothing, and a completion whose environment or grant differs from its launch is contradictory and refused even at exit 0. Dispositions are `ran`, `deferred` (exit 75, nothing ran), `prelaunch-mismatch`, `missing`, `lost`, `cancelled`, `timed-out`, `contradictory`, `late`, `unusable` and `incomplete`. A deferral and a mismatch before launch consume no corrective attempt, and a deferral that arrives late or under another identity is still refused but marked as not run, so it costs none either, a command that exits 78 is a `ran` result and not a mismatch, and only a run that exited 0 under the current identity is admitted. A native (#793) receipt carries no full identity, so the copy handed to `onResult` carries its disposition and reads as identity incomplete and not admitted as evidence for another run, while the stored receipt, its `exit` and the existing readers are unchanged. `checkOutcome` in `checks.ts` reports the same disposition for a finished check without changing its result. No production caller supplies the caller-owned pair yet: its producer needs daemon scope and a separate decision by the person.

## Offline attempt preview (#2508 T4)

The planning module exposes `previewAttempts` and `replayAttempts` for recorded
inputs. Neither operation updates a task, starts a peer, runs a command or
creates a worktree. The preview freezes its own copy of the task binding,
limits and proposed attempts. Its time ceiling sums the per-attempt limits
even when attempts could overlap. The token and attempt ceilings include
blocked alternatives too. The caller supplies the limits.

The default is one attempt. Repair requires an earlier, matching verifier
observation with one isolated failing case. A slice assigns disjoint writes
to distinct criteria. A race compares two isolated attempts at one criterion
under a fixed pass/fail rubric, contract, verifier, case list and environment.
Mixed duplicates one criterion among otherwise independent slices. Each
target name includes the attempt number. In input order, each unblocked
step reserves its declared paths and one preview slot. A held peer, an
unavailable slot or a conflicting writer blocks only the affected step.

Replay keeps every arm, including losers and missing results. A recorded
full verification adds one row with its own outcome, elapsed time and tokens,
even if the parent stays open. The total includes that run once. Missing
token usage in any row makes the total unknown. Only a current, eligible arm that
the caller explicitly selects can count. Two eligible results for one
criterion tie regardless of time. No eligible result means no winner.
Only a passed or failed result can be disqualified for exceeding its limits
or using a different rubric. Late, lost, unknown and stale results keep
their original outcomes.

With one criterion, an explicit eligible selection suffices only when the
plan declares no full check. A declared full check follows the same
recombination rules for a single attempt, a repair or a race.

Attempt numbers increase within the fixture. Recombination requires one
selection per criterion, the exact selected heads and trees, and a later
full verifier observation for the combined tree. A fragment that makes no
change can leave the combined tree identical to another selected fragment.
The full check still needs its own attempt and case list. The preview uses the
same confirmation predicate as `Cohorts.holds`. It requires an applicable
confirmation and a pass on every declared case. Passing fragments alone
leave the parent open. The existing Tasks completion path owns any actual
state change.

## Execution-reference admission (#1220 T2)

`Tasks.linkExecutionReference` admits deduplicated inert metadata using the current
local task id, creation identity, actor role and flow revision. Privacy and role
checks run before reads and again after screening, before the atomic Board write.
An identical reference replay creates no second row; stale authority never becomes
valid because the metadata already exists. Only these admitted references add
persistence. Read models reuse existing task/attempt rows and recorded evidence,
with an explicit owning-task scope for dispatch/output/deliverable roots. They
perform no whole-board scan, native probe, memory write or external resolution.
Foreign producer keys remain declared target metadata in their own namespace.
Review currency retains the exact historical head/hash and never carries to
changed output. The bounds, unavailable equivalence and source-bound cursors are
specified in [the execution-reference contract](execution-reference.md).

## Guidance-variant lifecycle (#1225 T2)

Tasks owns immutable guidance proposals, reads and terminal withdrawal through
its current task-role, actor/session and privacy fences. Snapshot bodies stay
in separate private experiment/variant tables, never on Task, refs, plan or
history. A duplicate never revives stale authority or a withdrawn record; reads
can show authorized history without declaring it currently applicable. These
operations change no live role, ownership, permission, routing or native input.
Controlled recovery retains their conditional feature floor and exact digest.
The closed payload, storage bounds, declared evidence limits and recovery
streaming ceiling are specified in [the guidance contract](guidance-experiments.md).

## Read models and policy extensions

Agent list reads return bounded, newest-updated compact pages built from public rows, with a keyset cursor and explicit detail/ID reads. Console compatibility is separate. Pagination is not a frozen snapshot during concurrent edits; its purpose is bounded communication without bypassing private-row projection ([#1083](https://github.com/STAIxBWLB/agent-hub/issues/1083)).

Lifecycle policy can be off, advisory or enforced; this is separate from always-applicable role and privacy invariants. Plans, cost/check scope, review findings and external evidence retain their own typed provenance. Research campaigns and experiments likewise distinguish declared, host-observed and runner-attested facts instead of promoting prose to a signed result ([#481](https://github.com/STAIxBWLB/agent-hub/issues/481), [#932](https://github.com/STAIxBWLB/agent-hub/issues/932), [#1018](https://github.com/STAIxBWLB/agent-hub/issues/1018)). Detailed research contracts remain in the [campaign design](../specs/2026-11-01-research-campaigns-design.md).


Enabled lifecycle plans may retain a full base commit, excluded literal paths, stop conditions and ordered steps with verification text. Exclusions override broader includes in PR conformance, including the merge queue. Accept drift compares the base with the local remote-tracking default tip resolved through `refs/remotes/origin/HEAD`, without requiring a task head. Done drift compares the base with the unique merge-base of the recorded task head and that default tip, excluding own commits. Require the base to be an ancestor of the selected endpoint, recheck the default tip, and keep missing, shallow, ambiguous, reversed, foreign or incomplete evidence unknown. Use bounded hardened local-only Git and privacy-screened names; never fetch, use checkout HEAD or guess a default branch. Drift is advisory in every lifecycle mode, independent of the existing PR conformance approval gate. Verification text grants no execution authority. Off exposes no new plan schema or drift readback ([#1403](https://github.com/STAIxBWLB/agent-hub/issues/1403)).

When the specs policy is enabled, covering design specs participate in proposal/accept notices and completion/review reports. Report mode informs; require mode needs an updated spec or a recorded acknowledgement for each applicable unchanged spec. Commitless and verified no-change work remains quiet, and private evidence is withheld rather than exposed to satisfy a report. These modes preserve owner choice while making design drift visible ([#1064](https://github.com/STAIxBWLB/agent-hub/issues/1064)). The owner or configured conductor can add missing acknowledgements with `hub_spec_ack` at the filed head of an in-review or approved task, including after merge. It uses the same public-reason screening as completion, appends an ids-only history entry and preserves the current review and approval bindings.

### Person-step evidence (#2304)

For an instructed action, the host gives all rows from the same execution a local grouping id. Separate uses of one receipt remain distinct. Neither the report nor v1 event export includes the grouping id. History retains the subject of an admitted decision and `personStep.instructed` for conductor-run SDLC steps. These are observations with no effect on authority, transition eligibility or instruction receipt checks. Reports prefer original structured evidence and recognize only fixed host-written legacy forms. A repeat requires a matching subject still in force within the same task incarnation. A carried acceptance, refusal or ordinary agent action supplies no person decision. An incomplete history cannot establish zero effort through approval.

## Worktree shelf (#1057)

The board stores facts about worktrees and never a verdict. `worktree_override` holds only a person's Park (`settled`) or Pin (`active`) per absolute path and its time; whether a worktree is settled is derived on every read by the pure `partition` from the git facts, the bound task (the open or latest task whose `refs.branch` is the worktree branch, never a PII task), the PR state and those overrides. An override counts only while no newer activity exists, and a later write removes an inert one.

The PR state has two sources and no others. The board's own evidence says `merged` only through the guarded merge's record (`sdlc.merge`); a cancelled task or a task with no record says nothing about its PR and reads `unknown`. The person's explicit refresh (`worktrees_refresh_prs`, `src/hub/worktree-prs.ts`) reads the PR through `readSdlcPr`, bounded and one at a time, and keeps `open`, `merged` or `closed` with GitHub's own change time in the daemon's memory. `worktree-shelf.ts` holds no GitHub access, so a panel read, `ahub worktrees` and the inbox alert make no GitHub call.

A worktree whose activity could not be read is live and never settled. The shelf reads git asynchronously under a total budget and answers `complete: false` when it is cut; the daemon's event loop is never held. The daemon deletes no worktree and no local branch: its git port allows three read argv shapes, and removal exists only in the person's own `ahub worktrees tidy --confirm <fingerprint>`, which is console class and issues `git worktree remove` and `git branch -d`, never `--force` or `-D`. Operations: `docs/operations.md`, "The worktree shelf (#1057)".

## Anchored review packages (#1056)

`ReviewFinding.anchor` uses the anchor types of the AREV core contract (`@staix/agent-review/core`, contract 4.3.0 in the locked 0.37.0 package), which the anchor adapter re-exports; the person's `ActionMeta` comes from the exact-pinned `@staix/agent-console` 0.4.4 DOM-free `./contract` entry through type-only imports. The generated declaration bridge is removed. The console contract also has a `page` selector for paged documents (#1632). The AREV core does not, so the hub refuses it before effects. Anchor admission checks the trimmed path against the deny list as well as applying the core repository-relative path rules. Finding disposition uses the same core, which since 0.17.1 preserves the hub's settled finding behavior for the queried head (agent-review#150). `test/acon-review-contract.test.ts` checks the published AREV fixture against both the published acon conformance functions and the hub validator; the project retains its Bun-only TypeScript libraries. Contract conformance and hub writes are separate: hub writes allow 1-4 selectors, 512 UTF-8 bytes for an exact quote, 64 each for prefix and suffix, 256 for a hunk header, 2048 for a comment body and 64 comments per task. The hub additionally caps paths at 4096 bytes, projection name/version and structural scheme at 128 each, structural ref at 512 and verified author identity at 512. These bounds keep each stored thread within its fixed read bound. Quote selector text remains exact in storage; `sanitize()` applies when it is rendered beside hub headers. The hub limits count UTF-8 bytes, independently of acon's character limits: 171 Hangul syllables exceed the 512-byte exact-quote cap. Refusals identify the field, bound and next step. Unknown fields and selectors refuse before effects. A finding path, when present, must equal its anchor path. Findings without anchors retain the existing head buckets and Important carry-over rule.

All person comment writes go through `Tasks`. The console can put or delete a draft without a peer envelope. An explicit send binds the selected immutable anchors and bodies to one package, changes their lifecycle to sent, appends one count-only task history entry and attempts one review envelope. A failed or uncertain notification never retries automatically. Its receipt distinguishes queued from unconfirmed delivery; neither means the owner read it. The saved package retains its immutable body, envelope identity, original visibility binding and versioned publication-evidence contract. Its serialized record must fit 32768 UTF-8 bytes before any sent write. A previously unpublished package is admitted only while every selected comment remains sent and its originally visible text remains public under current policy; a missing binding, dismissal or privacy change refuses without rewriting or publishing the old body. An explicit confirmed Send with `packageId` recovers only that saved package. Durable queue or delivery evidence makes this idempotent, including after restart; failed or discarded deliveries refuse with their actual state and `ahub queue` inspection guidance rather than reporting queued or replaying the effect. Unknown evidence and legacy packages refuse with inspection guidance. Person-package terminal receipts are retained alongside the package rather than pruned with ordinary delivery history. Quote-bearing reviewer requests use a distinct `reviewer-request-` marker and their terminal rows follow ordinary pruning. This retains a full receipt per package; package archival with an IDs-only tombstone is the upgrade path. Deleting a sent comment dismisses it without rewriting its anchor. Only a final successful owner completion may claim resolved comment IDs; a queued or failed check leaves them sent. That claim is not person verification or a review verdict.

The actor is the console person, not a conductor or a peer. acon authorship comes only from the server-built `ActionMeta` argument. Client body fields cannot supply an author, timestamp or authority. The standalone dashboard is read-only; acon's shared `ui.review` kit owns selection and Send. Older acon hosts without the kit retain the read-only view.

Placement is computed before reads and sends, never persisted over the stored anchor. Equal content hashes are anchored; a different hash with a uniquely matching exact quote is moved, with context breaking ties; unresolved changes are outdated. Missing, denied, private or over-budget material is unavailable. Projection identity mismatches are outdated before hash comparison. A display range from moved placement never becomes a new stored selector. An unavailable public comment retains its stored thread in the person view, labelled unavailable. Send refuses before any effect and names each unavailable selected comment. Actual PII/private comments remain count-only. Carried finding placement belongs to one asynchronous review admission. Rare synchronous role re-offers without that material report unavailable until the next refresh, rather than reusing old coordinates.

Periodic dashboard snapshots perform no comment-material Git or GitHub reads. Explicit task open or refresh requests the review section; a failed read marks only that section unavailable. Material uses the recorded task head and never substitutes the worktree HEAD for a missing commit. Material comes only from guarded immutable Git snapshots in the task's declared refs, plan paths or sections, or complete same-head verified PR paths. Every operation shares eight distinct files, eight seconds including head/PR preparation and 12000 serialized presentation bytes. Both sides share the budget. Truncated material cannot establish placement. Raw hashes bind bytes; projected hashes bind only UTF-8 projected text. The projection name is `text-projection:<extension>` and its version is the existing configured converter fingerprint. This is an opaque configuration identity, not an upstream semantic version; a converter version protocol would be the upgrade path.

PII comments remain board-local and public views expose counts only. Private paths retain only supplied lineRange or structural selectors; no coordinate is invented when unsafe selectors are removed. Public review packets carry a host-only opaque package marker so their intended owner receives the packet while logs, operational tails, incoming labels, capture and memory observers receive no quote or body. This marker does not turn an ordinary task into a PII turn. Structured anchored verdicts retain the GitHub verdict mirror with a verdict-only headline when quote provenance is present. Decision metadata, contradiction and safe recurring criteria retain their existing paths; quote-bearing finding proposals remain excluded. The configured PII screen checks reviewer prose before owner-facing publication without receiving source quote selectors. Durable open sent comments and outstanding anchored findings bind shared-memory admission only to the task a note names and its recipient, across restart and intervening chat. Sent comments hold those task-bound writes until resolution or person dismissal; resolved or dismissed comments alone do not retain reviewer history scope. They do not hold notes for an unrelated task or an untagged note after ordinary new input. Anchored-finding scope is conservatively held until the task closes, including later fixed dispositions; a persisted review-package epoch is the path to narrower closure. The metadata scope read is cached against database change stamps and fails closed above 500 role tasks or 16 MiB of UTF-8 history. This exclusion does not hide the owner's summary or check output from its reviewer or owner. Review requests retain trusted observer provenance whenever historical anchors or non-draft comments can be reflected in the completion text, including after comment resolution. Current input provenance separately holds all shared-memory writes and observer sinks for an actually delivered quote-bearing review input or a newly submitted anchored verdict, even if the verdict is refused or immediately closes the task. This exclusion is latched for the input turn until a permitted ordinary next-turn handoff replaces it; restored pull-only sessions instead require a changed native identity. Resolving comments or ending the task alone does not clear it. Bounded ID-only journal receipts preserve held session/input provenance across daemon restart. No matching held record in a complete, intact and readable store is clean; missing expected prior-session records and unreadable, corrupt or unconfirmed session coverage remain unknown. A validated matching release receipt confirms only its own identity. Restored pull-only sessions retain their hold until the native identity changes, regardless of inbox handout. An empty in-memory map alone is not replacement proof. Presence-only traffic and additional inputs within the same active turn cannot clear a latched exclusion. Committed inbox handouts carry the same current-input provenance as push input without claiming a native ACK. Local-worker batches latch before executing any tool, and their final answer and retained history obey the same exclusion. Owner-addressed review outcomes cannot be automatically settled merely because task or reviewer state moved. Original saved-package recipients retain comment scope while comments remain sent, and queued/deferred or unsettled delivery records retain their actual recipients independently of current task roles. A comment dismissal is not a delivery-consumption receipt; any separate uncertainty hold requires explicit disposition. Recovery treats an absent comment section as empty and checks the optional section's counts and digest when present.

## Repository required checks (#1328 T1)

Review admission (fresh and cached), CI watches and guarded merge resolve the same
repository-specific and top-level required names. Only `STAIxBWLB/agent-hub` has a
native fallback including `seeded guards` for fresh/cached review admission and
CI watches. Guarded merge continues to require explicit configured names. Another
repository with no names stays unknown and cannot become ready through an empty
CI set. Init discovers names in
one bounded operation of at most three capped GitHub reads, falling back to bounded
literal workflow metadata on unknown or incomplete evidence. Enforce without names
refuses before writes. Read-only settings expose running and file SDLC values
without adding writable settings or widening caller authority. See
[SDLC required checks](../sdlc.md#required-checks-at-initialization) for bounds and
unsupported workflow shapes.

A task's CI watcher starts at the first exact-head PR lifecycle record, recorded
wait or submission. It remains attached across draft work, review and
approval, with a deadline per phase, and stops on a different head, merge,
close or cancellation. Each poll is one bounded, metadata-only
`gh api graphql` read. It reads check contexts, draft and conflict state,
the latest ReadyForReview timestamp and unresolved thread flags. Missing,
errored or paginated proof is pending. A successful aggregate stays pending
while a newer run or attempt of the same workflow has an unfinished (queued,
in progress, waiting, pending or requested) shard of that check, or a finished
shard that is certainly newer and whose own run and attempt has no aggregate row
yet, until the newer aggregate row exists (#2537). A cancelled or skipped shard
never holds the pass, and neither does a shard of another workflow, an older run
or the same run. The watcher, review admission,
task PR view, merge adoption and both queue reads apply this rule before
selecting required checks. If run and attempt numbers cannot establish order,
the hub compares start times. For an unfinished shard, missing or tied times
cannot prove the aggregate is current. For a finished shard, only a strictly
later start counts, so an unknown order never holds a pass forever.
A macOS aggregate from a pre-ready workflow run cannot report a ready failure.
Draft results go to the owner,
in-review results to the owner and reviewer, and approved results to the
reviewer and conductor. Merge readiness requires exact-head required checks
and zero unresolved threads. Two consecutive conflicts notify the owner and conductor once per head.
After ten minutes, a successful empty rollup tells them that no run has been
observed if the watcher has never seen a run on that head. An unreadable
response does not establish absence. Suppress the missing-run notice while the
PR is conflicting. If the conflict clears on the same head, report a still-missing
run after a successful read. The watcher keeps running until its phase deadline.
Each notice carries identifiers and check names only. Merge remains a
separate guarded action.
When the only missing prerequisite is an attributable run still in progress, the watcher waits for completion. A reservation records the check start time. Copied shard or aggregate results cannot spend another retry or trigger a final failure notice. A confirmed retry renews its phase deadline once. The watcher reports the final result even if a failure was already reported before the retry.

On a ready PR in review or approved, a configured retry budget can rerun one
failed required shard from a verified workflow run. The hub reserves each
attempt in task history before dispatch. Reservations bind the job, run
attempt and PR head, survive hub restarts and reset for a new head. A failed
dispatch consumes its reservation because GitHub may already have accepted it.


Approving a dependency sends one `ready` task notice to the owner of each
owned, unstarted dependent with no remaining dependency or planned-start
hold. Reopening and approving the dependency again sends a new notice if the
dependent still qualifies. The planner's `Planner work ready:` notice lists
these cards as `owned_ready: #id (owner)`. Unowned dependents still use the normal
offer path.

## Entry diagnostics (#1328 T2)

GitHub owner and repository names compare case-insensitively in SDLC receipts
and build-entry checks (#2411). A case-only update keeps the stored spelling
and does not invalidate evidence. Issue, PR and head changes still invalidate
their respective evidence.

Build-entry guidance is pure snapshot data, ordered as missing issue identity,
person spec acceptance, then planner review, each with the actor and command.
Routing/explain may display it but never read GitHub or change candidate eligibility
because of it. In enforce, automatic selection reads the stored build prerequisites
before pulling a card or writing an offer. A waiting card retains its reservation and
one `ready held` entry per reason (`hold.code`). The live plan check must clear
before release records one `ready` entry and notice. If no owner can take the
card, that history keeps it eligible for a later readiness pass when capacity
returns, including after restart and with auto-pull disabled. A full reserved
owner holds the card until its slot frees. A card that returns to the same hold
reason records a new episode. A person hold pauses the idle
ladder. A new receipt wakes normal admission, which still checks dependencies,
reservations, exclusions and capacity. An explicit person assignment and a
self-claim keep their existing authority. An entry hold applies to unowned offers.
It does not prevent an existing owner from declining or being replaced. A missing
plan still blocks a replacement after a decline. Live acceptance checks spec then plan
and rechecks the original authority and snapshot (#2305). Workflow holds are not peer-ineligibility stalls.
Private projections withhold issue-specific guidance. Fresh and complete cached
CI diagnostics share named missing/pending/failed/duplicate/unknown check states,
without relaxing required checks, inventory completeness or identical-tree reuse.

Fresh GraphQL review reads retain the original success proof: a CheckRun must be
COMPLETED with conclusion SUCCESS; a StatusContext must have state SUCCESS.
Common normalization cannot turn malformed fresh proof into admission. The shared
parser and cached evidence schema retain their existing contracts.

The sole review and approval exception is this repository's proven draft macOS
deferral: [SDLC readbacks](../sdlc.md#readbacks-and-presentation) specifies the
exact-head job-step proof and the review blockers deferred until merge. It never
counts as a full-gate success or relaxes guarded merge or identical-tree reuse.

## AREV runs the review (#2004, part 1)

AREV owns the reviewer role (owner direction 2026-12-07). The daemon, started by the production host (`DaemonOptions.arevReview`; a direct `startDaemon` caller starts none), watches `board.onChange` for a `done` that leaves a task `in_review` at a full head and runs `ArevReviewer` (`src/hub/arev-review.ts`):

- **One run per head.** It starts one `arev run [--pr N] --implementer <peer> --out <scratch under the hub home>` in the execution root of the task's owner as a hub-owned child. The implementer is the peer that filed the PR head ([filing facts](#filing-facts-2693)), whichever of the PR's tasks starts the run, and the owner for a task without a PR. The child runs under the repository heavy-job slot (`ahub-heavy.lock` in the git common directory, shared with `check.sh` and the check runner). A head that already has a ledger record, or a run in flight for that task and head, starts nothing. A slot whose holder is gone is never removed: the job waits, then one notice names the lock file. The hub never writes the ledger itself; only `arev run` does, through the AREV core.
- **Two holds for a PR head (#2693).** Both leave every task at the head `in_review`, start no run by themselves, use no attempt and change no rejection count. Each sends one notice per head (and per record) while the hub runs; a restart can repeat it once.
  - *Unknown implementer:* no filing or several filings name the head's implementer. No record there gives any task a verdict, one without an owner included. The notice names the task to file and that the filing must name the full commit. While a task is in review the hub accepts only a head it does not hold yet. It holds the full commit its filing named, or the one a review is recorded for; a head that only the receipt names was never filed and is accepted (#2703). So for a task that holds this head the notice asks for a new commit, and for one filed at another head or without a full commit it asks to file this one. An approved task still refuses the head its receipt names. Several facts never clear at that head. A verdict through `hub_review` is the other way out.
  - *Dependent record:* the newest record at the head is not independent of the implementer, AREV's gate refuses it as dependent on the peer it names, or it names no implementer. The rule is the one `arev gate` applies, `[gate] same_family` included. A same-family review that `REVIEW.md` does not allow is held for a single PR task too; it used to return the task with `compliance:gate-open`. The notice names the record, the reviewer, the implementer, the independent hosts `arev host` refuses now with the reason, how to change the host the rotation picks, and the retry. If the PR's round stop is latched too, it names that decision first. When another task told the hold before the run that recorded it exited nonzero, that run reports where its output is kept in a second, separate notice. A requested run does the same when its last read of the PR fails (#2703).
- **Same repository (#2693).** For a task with a PR, the origin of the owner's checkout must be the repository the task names. Otherwise the ledger and the PR number belong to another repository, so no run or retry starts, no record is applied and one notice says so. The comparison uses the repository AREV itself resolves (`reviewProjectId` of its core), so an origin with two URLs, or a rewrite in the repository's own Git config, means the same repository to the hub and to AREV; both ignore global Git config. The PR's head and base are read from that repository too. Recorded decisions and the GitHub approval substitute use the same reading.
- **One run for a PR head (#2693).** The tasks of one PR head share its attempts. The hub reads the ledger and the lookup again after the slot wait and after each PR read, before a failure of that read is reported, and again when the verdict is written, so a record another task's run wrote is applied and not paid for twice. When the attempts are spent, the stop and its last failure belong to the head too: if the task whose run failed has left the review, the next task still in review there reports them, once. A run requested for any of these tasks (`ahub arev <id> run`) answers `running` while one of them waits for the slot or holds it, also while a retry replaces a held record; otherwise it answers for the record, then for a failed attempt. If a record lands while the requested run waits or reads the PR, the command answers for that record instead of reporting that AREV did not start (#2703).
- **Failed output (#2299).** The hub retains the last three completed nonzero runs with output per task at `<hub home>/arev-runs/failed/<project hash>/<task>-<task creation ms>-<run ms>-<id>/run/`. The notice gives the path even when applying a recorded verdict fails. Private paths, private turns, `[pii]` tasks, interrupted runs and successful runs leave no archive. The hub does no additional content screening. Treat retained transcripts and patches as sensitive. See [inspection and cleanup](../sdlc.md#inspect-a-failed-arev-run-2299).
- **One base for a PR (#2134).** For a task with a PR the hub reads the PR's `baseRefOid` from the repository `origin` names, screens the changed paths from that commit to the filed head, and pins the run to the same commit (`--expect-base`, with `--expect-head`), because AREV compares its pin with what the PR records and not with the default branch's tip. A base that cannot be read or is not in the task's checkout starts no run, uses no attempt and sends one notice with the next step. A task without a PR is screened from the remote's default branch and carries no pin.
- **AREV verdict (#2262).** Approval requires both a passing gate and an `approved` record at the submitted head. A `changes_requested` record with a passing gate returns the task to its owner with the open Important IDs, including pre-existing findings, or `record:changes_requested` if none remain. A failing gate reports its blocking IDs and any other gate causes. A failure without a finding uses `compliance:gate-open`.
- **GitHub approval policy (#2260).** The draft deferral holds under either setting, so an authorized override verdict on a proven draft is not blocked by the missing GitHub approval (#2391). With explicit `"arev"`, only GitHub's `null` or `REVIEW_REQUIRED` can be satisfied by a fresh ledger read in the owner's verified root. The origin must match the linked repository. The latest record for that PR and exact head must be approved and pass the same gate, and its reviewer must be independent of every peer that filed the head as a change (#2693; with no filing fact the gate alone decides, so a `hub_review` verdict stays possible). Its reviewed merge base must match the merge base of the head and GitHub's reported target commit in the owner's checkout. A missing or unresolved target blocks substitution in both status and approval (#2394). A missing field, stale record, change request, pending request, unresolved thread or failing required check still blocks. Status evaluates the substitution at the observed PR head before any hub verdict and keeps the separate unreviewed-head blocker (#2391). The hub accepts no caller-supplied proof and leaves merge authority unchanged.
- **Finding scope.** Open blockers carry across heads of the same PR until an explicit resolution. Reviews without a PR share findings only at the same head and never with a numbered PR. The verdict note names the reviewer host and model, the recorded verdict, the gate result and the open Important IDs. The conductor's milestone shows the recorded verdict and cleared IDs only for the matching committed review. Withheld notes disclose no IDs. Neither message includes reviewer prose.
- **Application.** `Tasks.applyArevVerdict` uses the ordinary `review()` path with `arev` as reviewer. Coverage, lifecycle checks, deliverable binding, rejection counting, `tasks.escalate_after` and the #1983 round signal from the same ledger apply. The hub does not write a second ledger record.
- **Unavailable AREV.** No `arev` executable, no host that can run, an exit without a record, or a gate that cannot answer leaves the task `in_review`, sends one console and conductor notice per cause (ids only), and retries on the hub's next pass (every five minutes, and at startup). During a daemon session, two reviewer runs without a readable record (including exit zero) stop further paid retries for that task and head. The hub notifies the owner once with the last failure reason (one printable line of at most 200 characters), the retry request and the hub_review override. Host selection refusals do not consume an attempt. A refused ledger read before launch starts no reviewer. The retry pass can still apply a record that arrives later. It never falls back to a peer reviewer. A refused application (a lifecycle gate, a moved head) is told the same way and retried.
- **Requested retry (#2124).** `arev` is no peer, so naming it as the reviewer (`ahub task assign <id> arev --role reviewer` by the person, `hub_task_assign` by the configured conductor) asks for one more counted run of a head AREV stopped on. For a held dependent record (#2693) it starts exactly one more run, with `--again`, without waiting for failed attempts. Only a newer record or a counted failure ends that request; a launch without an available host does not, and the old record is never read as its result. The request belongs to the PR head: a second task cannot ask again while it is owed or in flight, and the run counts even if the task that asked for it is cancelled meanwhile. Requests, attempt counts and sent notices live in the daemon's memory: after a restart a request no run has used is gone, the head is held again with its notice, and a new request is accepted. Another dependent record holds the tasks again with a new notice. It is refused before any write when a run is in flight, a record that counts exists, the implementer is unknown, the gate cannot answer, the head is not stopped, the task is private or not filed, the conductor is in a private turn, or the hub does not run AREV; each refusal names the next step. An admitted request adds an `arev retry` history entry with the real actor, leaves the reviewer and any open review request unchanged, and raises the head's limit by one. A start that cannot run yet (no host, a held slot) keeps that one attempt for the next pass.
- **Privacy.** A `[pii]` task, or an owner in a private turn, starts no run and writes no packet or record; `applyArevVerdict` refuses a `[pii]` task. Such a task needs a person verdict through `hub_review`.
- **Override.** The person can record a verdict directly with `hub_review`, for example after `arev resolve` or when an AREV run is unavailable. A configured conductor starts an override by explicitly naming a task reviewer with `hub_task_assign` (`role: reviewer`); that task's current reviewer records the verdict with `hub_review`. AREV handles PR review, and no peer reviewer is assigned automatically, though explicit assignment is available. The reviewer flow role is audit-only: it verifies and settles `hub_audit_report` findings for a peer other than the finder, no reviewer holder is required, and a `[classes.review]` table routes nothing, so a review-class card gets no owner from it. Hub-authored review-class work names an explicit owner and checks it with the ordinary owner-admission policy before producer effects: `ahub sdlc audit start` defaults to the configured conductor or accepts `--auditor`, and a scheduled memory review requires `memory.review.peer`. Missing or ineligible owners leave no card or run timestamp.

## Reviewer selection (#1874)

Superseded by #2004 since 0.58.0: AREV reviews submitted PRs, and the hub does not select a peer reviewer automatically. The person or configured conductor may explicitly assign a peer reviewer with `hub_task_assign`; the named-reviewer path still applies its current admission and independence checks. It does not walk the historical reviewer pool.

## Reviewer quota waits (#1446)

The automatic reviewer-pool quota wait described by #1446 is superseded by #2004 since 0.58.0. `review.max_minutes` still caps a started native reviewer child for an explicitly assigned peer. Controlled recovery still requires `reviewer_quota` when retained quota accounting or wait history, or explicit reviewer quota settings, need that state preserved by the target.

## Advisor survey and rejection ledger (#1403 T7)

Only Tasks starts a survey or changes its private ledger. The person or current
configured conductor starts one read-only planner task at a pinned repository
commit. Assigned in-progress planner reports contain closed bounded findings
and explicit code-vetting decisions. High/medium vetted confidence yields one
backlog plan card per semantic repository/pass/id key; low yields a read-only
investigation. Candidates do not produce cards. Dedupe lookup, generation/flow
fences, ledger decisions and card creation share one Board transaction after
privacy screens; no source I/O or await occurs inside it.

False-positive review dispositions, rejected audit candidates, successfully
settled false-positive audit findings and survey rejections retain immutable
considered entries. Audit entries bind the stored rejection/settlement actor and
pinned audit source; a missing verifier reason uses "reason not recorded", never
the finder rationale. Fixed audit settlements do not enter this rejection ledger.
Matching uses the same semantic
id/positional exclusion convention as review recurrence. Repository identity,
source commit and literal affected paths scope suppression. A complete diff
clears only changed paths; unknown evidence never clears rejection. Explicit
planner vetted reason records reconsideration and permits a new card without
deleting historical rejection. Dedupe covers only open host-created cards. A closed approved/cancelled marker permits a new unsuppressed vetted card, whose screened detail names the prior "hub task N" and reopening reason; a closed card never clears an active rejection. Peer-authored marker copies confer no dedupe authority. Unknown path/ref records remain historical,
never invented unchanged proof. Public projections preserve existing security
and PII boundaries; internal repository keys are not public markers. Survey
arguments/results stay out of capture. Malformed tool reports are pre-effect refusals with a fixed field/rule and resend hint, without echoing caller values or unknown key text. Successful report mutations count as native task effects; show-only reads and refused parsing do not. Stored-data parser failures retain generic storage errors. Off exposes no new tool/task fields,
and no background scanner, timer or model judge is introduced. Live pilots
require the person's separate instruction.

Survey reports accept at most 64 candidates and 64 KiB per normalized request. A candidate has at most 64 literal paths (512 bytes each) and 2048-byte narrative fields. Generated card detail, including any reopening reason, is at most 8 KiB; oversized combinations refuse with a shortening next step. Historical readback returns at most 16 reasons per key; a 1000-row history window that cannot be read completely remains unknown and suppressed. The bounded 32-key/3072-byte brief is a summary, not a complete rejection inventory. `advisor_surveys` advertises parser/recovery support independently of lifecycle mode, but survey tools and task metadata are published only when enabled. Persisted survey or considered state requires that feature and its conditional integrity proof on recovery; empty legacy stores keep their existing format floor.

## Private creation receipts (#2597, #1824)

Optional and off by default. A project opts in with an owner-only scope key file `receipt-scope.key` in its state directory (`.agenthub/state/` under the project root by default; exactly 64 lowercase hex characters, mode 0600, one link, no symlink). An absent, malformed or unsafe file reads as unavailable.

- Surface: `ahub task receipt-propose` and `ahub task receipt-show`, one JSON object on redirected stdin (`commitment, class, title, detail` and `commitment`), a typed yes on the controlling terminal, no `--yes`, nothing sensitive on argv. The daemon announces the `private_receipts` feature.
- Transport: the control messages `receipt_challenge`, `receipt_propose` and `receipt_show`, console role only and never a tool or peer. They are not `t:"task"` and not a field of `hub_task_propose`, so the write-replay registry and the public tool schema never see a commitment. Each operation answers a single-use challenge (bound to the connection, 60 s) with an HMAC keyed by the scope key over the exact request bytes.
- Creation: only the built-in development profile, an explicit valid class, the PII screen on. `Tasks.propose` is unchanged in order and model calls. A host creation hook receives the final screen verdict, the final PII answer and the explicit class, and writes the row in the task's insert transaction, so a duplicate or a failure rolls the task back with no notice. A screen verdict other than clear creates the task and stores a spent row only.
- Storage: table `receipt_rows` keyed by (sha256 of the scope key, commitment) with `v`, `createdMs` and `binding` (both null for a spent row). No task id, title, class or raw key. Rows never change. A new key starts a new scope and lookup says that rows of another scope exist.
- Binding: `sha256(JSON ["proposal-v1", scopeKey, commitment, createdMs, stateSha256, class])`, where the state hash is over `{title, detail}` as inserted.
- Limit: a process of the same OS user that can read the key file can imitate the authorization. A host administrator is out of scope. Archive copies made by a project move are private, a move keeps the scope only when the key file moves with the state directory, and restoring an older copy can forget used commitments.
- An error after the commit answers that the outcome needs a lookup, never that no task was created.

## Agent CLI drift cards (#2466 T5)

The daily local drift check files at most one unaccepted backlog card per upstream CLI while a planner is rostered. Only `Tasks` writes it, through the same privacy gates as the other hub-filed backlog cards. The card text is our own ids, versions already accepted by the version grammar, states, receipt paths and issue #888; nothing a CLI printed and no local path. Its first two detail lines are its durable key, so a repeat check and a restart find it instead of filing another. A newer version supersedes a card only while nobody has touched it (backlog, no owner, reviewer or reservation, only hub history entries): the hub withdraws it and files the new one. A version that became verified, or an uninstalled CLI, withdraws only an untouched card. A touched card is left alone and blocks a second. A CLI whose version could not be read keeps its card unchanged, and the sync writes nothing under the host holds (sweep, recovery, storage, cancellation). The card starts, assigns and accepts nothing and changes no trust.

Only the agent-hub source project files these cards (#2633): its root has a `package.json` named `@staix/agent-hub` and a `src/adapters/compat.ts`. In any other project the sweep files nothing and withdraws every untouched card with a reason that does not name a version, whatever the probe read and with or without a rostered planner (the holds still apply), while a touched card is left alone. The rule that a CLI whose version could not be read keeps its card applies in the source project only. A file that decides ownership but cannot be read makes the answer unknown: a `package.json` that is unreadable, not valid UTF-8 or JSON, not an object or larger than 1 MiB, or an unreadable compat file. Nothing is filed or withdrawn until a sweep can judge it. A valid manifest up to 1 MiB answers by its name. Outside the source project the first withdrawal of a hub start runs before the version check (#2646), and until it has ended an untouched drift card is left out of planner backlog notices and stays pending. The main tick retries only this first withdrawal, while it is owed; a later sweep withdraws before its own probe and gets no tick retry. The hold only keeps the card out of backlog notices: a planner that finds it in the backlog list can still plan it, and a card with a plan, an owner or a reservation is touched and is kept. Status lines, the planner notice and trust do not change.

Outside the source project, the hub yields between cancellations so it can answer requests during withdrawal (#2667). On resuming, it checks for shutdown, recovery and storage holds before rereading the next card. It skips cards a planner has started. A pause does not release the planner notice hold. If a hold interrupts the first withdrawal, the main tick retries it once the hold clears.

## Roadmap milestones (#1479)

The [roadmap module](roadmap.md) defines additive milestone storage, Tasks-only writes, inherited membership, public count-only private scope and computed task/issue/spec/train progress. It adds no GitHub writes or model calls and changes no release train or routing rules.
