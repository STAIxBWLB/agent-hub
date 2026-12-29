---
id: roadmap
type: module
title: Roadmap Milestones
status: active
parent: agent-hub-architecture
depends-on: [task-board]
paths:
  - src/hub/roadmap.ts
  - src/hub/roadmap-view.ts
  - src/hub/roadmap-unplaced.ts
  - src/hub/roadmap-triage.ts
  - src/hub/roadmap-decompose.ts
  - src/hub/roadmap-check.ts
  - src/hub/roadmap-sync.ts
  - src/hub/roadmap-export.ts
  - src/hub/roadmap-issue-states.ts
  - src/hub/github-import.ts
  - src/hub/control/roadmap-instruction.ts
  - src/hub/specs-task.ts
  - src/hub/tasks-roadmap.ts
  - src/hub/tasks-roadmap-plan.ts
  - src/cli/roadmap.ts
  - src/cli/roadmap-usage.ts
  - src/cli/roadmap-write.ts
  - src/cli/commands/roadmap.ts
  - src/cli/identity.ts
  - src/ui/roadmap-model.ts
  - test/roadmap.test.ts
  - test/roadmap-board.test.ts
  - test/roadmap-daemon.test.ts
  - test/roadmap-cli.test.ts
  - test/roadmap-recovery.test.ts
  - test/roadmap-unplaced.test.ts
  - test/roadmap-triage-tasks.test.ts
  - test/roadmap-decompose.test.ts
  - test/roadmap-r3-cli.test.ts
  - test/roadmap-r3-daemon.test.ts
  - test/roadmap-check.test.ts
  - test/roadmap-sync.test.ts
  - test/roadmap-export.test.ts
  - test/roadmap-write.test.ts
  - test/roadmap-r4-daemon.test.ts
  - test/ui-roadmap.test.ts
  - test/ui-roadmap-daemon.test.ts
  - test/console-roadmap.test.ts
  - test/check-roadmap.test.ts
  - scripts/check-roadmap.mjs
verified-against: 2db80cdd539b9c7032f2ea53e905d7a5f709a7b4
---

# Roadmap milestones

R1 implements [#1479](https://github.com/STAIxBWLB/agent-hub/issues/1479) of the
[#1478 roadmap](https://github.com/STAIxBWLB/agent-hub/issues/1478). The board is
the source of truth. R1 adds no GitHub writes, roadmap model calls, export,
automatic task assignment, dashboard or console UI. R3 ([#1481](https://github.com/STAIxBWLB/agent-hub/issues/1481),
"Bottom-up placement" below) adds the first roadmap model call and read-only GitHub
reads; R2 part 1 ([#1480](https://github.com/STAIxBWLB/agent-hub/issues/1480), "Decomposition" below)
adds a second model call over the same read-only path. Neither adds a GitHub write.

R1 adds no generation, triage or decomposition call; those belong to R2 and R3. R2
part 1 is the read-only proposal only: nothing is intaken, linked or published, and
accepting a part or writing to GitHub is a later part.
The existing mandatory privacy screen on planner-written text stays exactly as
`Tasks.newRelease` applies it, including on milestone title and outcome. It fails
closed where newRelease does and is never bypassed.

## Storage and writes

The additive `milestones` table keeps id, title, outcome, state, horizon,
`milestone_order`, optional target date and parent, revision, history and
creation/update times. `milestone_links` records milestone, kind, ref, actor and
time, unique on milestone/kind/ref. No existing task or release column changes.

States are proposed, planned, active, done and dropped; horizons are now, next
and later. A new row defaults to proposed/later/order 0. Target dates are actual
YYYY-MM-DD calendar dates. A parent must exist at the top level; self-links,
cycles, grandchildren and moving an existing parent under another parent refuse
atomically. Parent links organize milestones; they do not silently copy child
membership into the parent's roll-up.

Every external write goes through Tasks. The configured planners, the unique
configured conductor and the person may create, edit, link, unlink and order.
Only the person records done or dropped, including through create/edit fields.
Settled milestones are final. Private turns, held review input, recovery,
shutdown, storage failure and changed caller authority refuse writes before any
effect. Text screening is followed by current role, privacy and revision checks.

Edits require the revision returned by show. Every write uses a transactional
revision compare-and-set. Link changes and their history/revision update commit
together. An identical link/unlink replay changes nothing. History contains at
most 256 metadata events: actor, time, event, field names and link kind, never
task text or the linked task id. A `done` or `dropped` verdict the person typed
through an instructed session (#1622 family 4) also carries the three keys task
history uses, `instructed: true`, `instructedPeer` and `instructionReceipt`
(spread from `instructedHistory`, never a milestone-only shape). #2254 admits the
same keys on the two writes a GitHub milestone import makes: the `created` entry
for a milestone it creates and the `linked` entry for each issue link it adds, so
the history names the peer that executed the instruction instead of the console
it arrived as. A repeat import finds the mark and the link, so it writes neither
an entry nor a slot. The parser
accepts them only together, only on one of those three entries (`state` with
fields exactly `["state"]`, `created`, or `linked` with a link kind), with a
lower-case peer id and a receipt UUID; the write path
(`Board.writeMilestone`) refuses them on any other change, including a link that
another route wrote.
They carry no prompt text, session id or transcript path. Ordinary mutations reserve the last event slot
for the person's done/dropped settlement, so reaching the ordinary-write ceiling
cannot strand an active milestone. Duplicate link/unlink replays consume no slot.

## Membership and computed progress

An explicit task link takes precedence over issue inheritance across the whole
roadmap. Without an explicit placement, a task belongs to each milestone linked
to its canonical source issue. Readbacks identify explicit placement or
`source-issue` placement with the qualified issue ref (the person renderer says
"inherited from #N"). GitHub-import identity is the existing `Task.external`;
otherwise Tasks reuses its canonical plan-issue identity, including `sdlc`.
No parallel `refs.source` field is introduced.

Progress is computed at read time, never persisted or inferred from prose:

- Tasks: approved and total public members, plus a separate withheld count.
- Issues: closed and total linked public issues; state comes only from matching
  persisted plan-review issue metadata, with its cache time. The newest matching
  receipt wins; missing evidence or conflicting equally recent receipts are
  unknown. A task's approval does not prove its issue closed. Reads do not call
  GitHub.
- Specs: fresh, stale, unverified or unknown from the existing spec graph. An
  unavailable, erroneous or truncated graph supplies no complete proof. Missing,
  ambiguous and nonancestor entries stay unknown; nonancestor provenance is
  retained. The internal host report is used without the public hub_specs
  presentation cap.
- Releases: shipped and total linked delivery trains, unknown for a missing row.
  Milestones do not alter release train scope or state rules.

Private tasks appear only in the withheld count, even for the person's roadmap
view. Task ids, titles, direct links and provenance are omitted. Current metadata
screens apply to links and inherited provenance as well as titles. A ref that
becomes private cannot remain in a task's placement. Staged backlog text stays
hidden from non-planner agents. Reads refuse private and held review contexts.
No roadmap writer emits task text to logs, events, notices or memory.

## Tools and CLI

The seven tools are `hub_roadmap_list`, `hub_roadmap_show {id}`, `hub_roadmap_check`,
`hub_roadmap_unplaced`, `hub_roadmap_triage`, `hub_roadmap_decompose` and
`hub_roadmap_edit {op, ...}`. The edit operations are new, edit, link, unlink,
order, state, accept and reject. Fields and operands are closed per operation. A schema grants
no authority: Tasks and the daemon enforce current caller and read-only limits.
Every control rid gets a response, including unknown roadmap operations.

`ahub roadmap` defaults to list. `list`, `show <id>`, `check`, `sync`, `export`, `unplaced`, `triage`, `decompose` and `import-github` support `--json`. Default output is for a person. Mutations are:

- `new --title <text> --outcome <text>` with optional horizon/order/target/parent.
- `edit <id> --revision <n>` with those optional fields; target/parent `none`
  clears the field.
- `link|unlink <id> <spec|issue|task|release> <ref>`.
- `order <id> <n>` and `state <id> <state>`.

Issue refs are qualified owner/repo#N, task/train refs are positive ids, and spec
refs are spec ids. Parsing refuses unknown flags and extra operands before a
connection. Normal agent shells keep peer identity; terminal states stay
person-only, and live-test delegation cannot write milestone content.

A caller without the planner role, the configured conductor included, gets backlog tasks only as a count in `withheld`. They
are missing from `tasks`, the links and the roll-up, and `readyToClose` names the withheld count. The planner's and the
person's views list them. The [conductor walkthrough](../operations.md#conductor-workflow-from-milestone-to-review-gate-2256)
uses this view.

## Recovery

Rows are preserved in the same hub database through restart. Retained milestone
state requires the roadmap capability on a controlled recovery target and adds
its ordered row/link digest to integrity. A daemon that predates the instructed
keys throws when it parses a history row holding them, so each shape carries its
own floor: a recovery target must advertise `roadmap_instructed` while any
`state` row holds a done or dropped verdict, and `roadmap_import_instructed`
while any `created` or `linked` row from a GitHub import holds its provenance
(`Board.hasInstructedMilestoneHistory` and `Board.hasInstructedImportHistory`).
The verdict feature covers `state` rows only, so a daemon that advertises it
still throws on an instructed import row. A feature holds a floor only while such
an entry exists; with none, the floor is unchanged and a target without it is
accepted. There is no rewrite on downgrade: dropping the keys would erase the
only record that the verdict or the import was instructed. Empty databases retain the existing
format floor and integrity shape; the additive tables do not advance the database
format marker.

## Decomposition (R2)

R2 turns a milestone into the parts of work that deliver it. Part 1 is the read-only proposal: nothing is intaken, linked,
proposed as a task or published, and it changes no board row except the saved model answer.

**Proposal.** `ahub roadmap decompose <id> [--json]` and `hub_roadmap_decompose {id}` (configured planner or unique conductor,
never during a PII or private turn) ask the hub's model how one milestone decomposes. The model sees that milestone's own title
and outcome and what the milestone already links: the summaries of its `goal` and `architecture` specs (or, when it links neither
type, of whatever spec types it links) and its linked issue refs with the titles from one bounded `readGitHubIssuePages` read.
Every spec id, title, path and issue title must pass `publicMetadataText` first: a spec that fails is not offered at all, an issue
title that fails or cannot be read is offered by its ref alone, and a milestone whose own title or outcome is withheld refuses
before any model call. The prompt asks for one JSON array of at most eight and at least one part in the `hub_backlog_split` parts
schema (`title`, `detail`, `class`) plus `needs_spec` (true: a feature or behaviour change that needs its own spec issue; false: a
mechanical chore that goes straight to a task) and `cites`.

**Reader and storage.** `parseDecomposition` (`src/hub/roadmap-decompose.ts`) keeps a part only when its title and detail are
bounded, its `class` is a `hub_task_propose` class, `needs_spec` is a boolean and at least one cite names an id the model was
shown; the answer is capped at eight parts and a repeated title is dropped. `intake` records the `needs_spec` decision as `spec`
or `task`. Each kept part is screened again at the write and stored as a pending row of `milestone_decompositions`, attributed to
`hub` as a model's answer. One pending row per milestone, so a newer run supersedes the older one in the same transaction, and
settled rows keep the newest 200. An answer that cites nothing it was shown saves nothing and is reported in `dropped`. No model,
a dead one, or a milestone that links nothing to decompose from reports `unavailable`, never a silent empty result.

**Held intake draft.** `ahub roadmap decompose <id> --accept <part>` and `hub_roadmap_decompose {id, accept}` (the same configured
planner or unique conductor, refused during a PII or private turn) accept one part of the pending answer, named by the 1-based
position the proposal printed. Accepting creates the existing intake hold rather than a new board state: a backlog task with
`draft`, so nothing offers, pulls or routes it, and the draft's text carries the part's `spec`/`task` kind and the milestone id a
person reads before releasing it. The draft is linked to the milestone as a `task` link, and every board write goes through
`Tasks`. `milestone_decomposition_accepts` keys each accepted part by its answer row and position, so accepting the same part
twice returns the draft the first accept made and the board gains no row; a superseded answer is not pending, so an accept cannot
land on it. An accept needs a pending answer and a part inside it, both refused before any write, and a milestone settled to
`done` or `dropped` while the answer waits refuses there too. One accept of a part runs at a time, so two concurrent accepts of
the same part make one draft and read the same task, and once the draft is saved the accept record, the link and the notice are
best-effort: the caller is never refused after a board write, and a retry records a link an interrupted tail lost. Release stays
the existing `ahub intake approve` by the person or the conductor acting for them, so no part reaches a peer before that approval
and this command grants no release authority of its own. The reply and its notice carry the draft's id and the part's kind only:
the result is a public view, so a part whose draft carries a PII signal reads `[withheld]` and no stored text is repeated.

**Publish.** `ahub roadmap decompose <id> --publish` and `hub_roadmap_decompose {id, publish}` (the same configured planner or
unique conductor, refused during a PII or private turn) preview what the milestone's held drafts would create on GitHub, and
write nothing: no `gh` call, no board row and no link. Only a held `spec` part creates an issue, because it is the one that needs
its own spec issue before implementation; a `task` part is already its own held draft, a draft the person already released is
skipped, and a private part is counted and never published. The plan is one `POST repos/<repo>/issues` per
held spec part, carrying the part's title, its detail, the ids it cites and a `<!-- ahub-roadmap-decompose:<project>:<milestone>:<task> -->`
marker, built by the pure `planPartPublish` (`src/hub/roadmap-decompose.ts`). The repository is the host-sampled origin
(`Tasks.roadmapRepository`), never an argument, and a part whose answer is no longer stored is counted instead of published.
The preview returns every planned `gh` argv and a fingerprint over the repository, the milestone, the GitHub milestone and those
calls. `--apply --confirm <fingerprint>` runs that exact plan and is admitted only through the existing `github_write` gate
(`Tasks.roadmapApplyAuthority`: the person, or the unique configured conductor with `roadmap.github_write = "conductor"`), the
same gate `ahub roadmap sync` uses. One apply runs per milestone at a time: a second apply that overlaps a running one (a tool
call that timed out and was retried with the same arguments) is refused with the cause and the next step, and each create
re-reads the publish record first, so a part an earlier attempt already recorded is never POSTed again. Each created issue is
recorded in `milestone_decomposition_publishes` and added to the
milestone as an `issue` link through R1's own `linkMilestone`, so `ahub roadmap sync` keeps it in the GitHub milestone
instead of detaching it. When the mirror has a binding for the milestone, the create itself carries the R4 membership field
(`milestoneMembershipField`, the one construction `planRoadmapMirror` also uses), so the issue joins the GitHub milestone in the
same call and no second link path exists; with the mirror off or no binding, the preview says the issue will join none. A `gh`
call that fails, or an answer that is not the issue it claims, refuses and names the failure: no publish row and no link are
written, the draft stays held, and the same preview applies again once GitHub answers.

`milestone_decompositions` is additive and outside the roadmap integrity digest like a suggestion: a lost answer is asked for
again, and no recovery format changes. `milestone_decomposition_accepts` is additive the same way: a lost accept row files the
part again as a second draft rather than breaking a read. `milestone_decomposition_publishes` is additive too, so a lost publish
row files the issue again; the issue's own marker names the draft it came from.

## Bottom-up placement (R3)

R3 starts from the work that exists (open GitHub issues, open board tasks, `active` and `draft` specs) and places it on the
roadmap. It adds three reads and writes through R1's own writers only.

**Unplaced work.** `ahub roadmap unplaced [--repo owner/name] [--json]` and `hub_roadmap_unplaced {repo?}` list what no live
milestone places, each row with its reason (`UNPLACED_REASONS`). A link into a `dropped` milestone does not place; a link into a
`done` one does. A task is placed by an explicit link or by its source issue through R1's inheritance, so linking an issue drops
the issue and every task that inherits from it. An issue whose imported task is open is reported once, as that task. Private tasks
are a count (`privateTasks`), never a row, and an issue behind one is not a row either. The result is a lower bound and says so:
`partial: true` when the GitHub read stopped early or a list passed its cap of 100 (`more` counts the rest), and `unavailable`
names a source that could not be read (`issues`, `specs`), so an empty list is never read as "all placed".

**GitHub reads.** `readGitHubIssuePages` and `readGitHubMilestonePages` (`src/hub/github-import.ts`) page `gh api repos/<r>/issues|milestones?state=open&per_page=100&page=N`
up to 10 pages under one 20 s deadline that also covers repository resolution. They are fixed argv GETs through `SdlcGh`; there is
no write verb, method flag or body. The first page failing is an error; a later page failing, the deadline, or a full last page
under the page limit is `partial: true` with what was read. Pull requests are left out and every row's URL must equal its
canonical identity. `readGitHubImport` (the one-page Backlog intake) is unchanged.

**Triage.** `ahub roadmap triage [--repo] [--list] [--json]` and `hub_roadmap_triage {repo?, list?}` (configured planner or unique
conductor, never during a PII or private turn) ask the hub's model, in one call for at most 25 unplaced items, where each belongs.
The model sees only text that passed `publicMetadataText`, and everything it reads is labelled data. `parseTriage`
(`src/hub/roadmap-triage.ts`) keeps an answer only when it names an item and a milestone it was shown (or a bounded new
milestone), gives exactly one of them, and quotes words (4 to 200 characters) that occur in the item text and in the milestone
title or outcome. Each kept answer is screened again before it is stored as a pending row of `milestone_suggestions`, attributed to
`hub` as a model's answer; nothing else reads that table, so a suggestion never enters `ahub ask` evidence or memory. A repeat triage
skips an item that already has a pending suggestion. `list: true` reads the pending public suggestions with no model call, for any
agent. No model, a dead one or an answer with nothing supportable reports `unavailable` or `dropped`, never a silent empty result.

`hub_roadmap_edit {op: accept|reject, suggestion}` (`ahub roadmap accept|reject <id>`) settle one suggestion. Accept applies
exactly its one link through `Board.linkMilestone` under the R1 revision compare-and-set, creating the suggested `proposed`
milestone first for "new milestone" and remembering it (`created_milestone`), so a retry after a failed link never makes a
second. A suggestion settles once: a repeat reject replays, and any other change of a settled suggestion (a second accept, an
accept after a reject) refuses naming its state. A suggestion whose text is no
longer public refuses accept and can be rejected. Nothing is linked without an accept.

**Roll-up and ready to close.** `milestoneList` and `milestoneShow` add `tree` (the milestone and its children, a task, issue,
spec or release linked twice counted once; `rollup` stays R1's own figure) and `readyToClose {ready, reasons}`. Ready needs
something linked, every task approved or cancelled, every issue closed, every release shipped or dropped, no withheld private
task, and every child `done` or `dropped`; spec freshness is not a condition. It is advice for the person: `done` and `dropped`
stay person-only and nothing sets a state from it.

**GitHub milestone import.** `ahub roadmap import-github [--repo] [--apply] [--json]`. Applying is the person's alone (console op
`roadmap_import_github`, not in `CONDUCTOR_TASK_OPS`; refused for agent shells and live-test). Without `--apply` it lists what it
would create and link. With it, each open GitHub milestone becomes one `proposed` milestone (outcome is its description, target its
due day) in one transaction with its `milestone_imports` mark, and its open issues are linked; a repeat finds the mark and each
link and changes nothing, a milestone that has since settled is not relinked, and text that fails the public screen is counted
in `withheld`. Nothing is written to GitHub. Since #2245 the listing form is a preview any agent session may run: it needs the
roadmap read fence (`roadmapReadAuthority`) and writes nothing, while `--apply` keeps the person-only refusal above. The CLI's
refusal names that preview. Since #2254 an instructed session may run the person's own exact command, `roadmap import-github
--apply` with an optional `--json` and a literal `--repo <owner>/<name>`: that child arrives as the person's console, so the
refusal above sees a person's command, and the executing peer and receipt are what the created and linked entries then record.
That form runs only as the one configured conductor (`conductorMayDelegate` in `conductor-access.ts`), re-checked before every
step of the run: a peer that does not hold the role, or a roles block that names no single conductor, is refused with the
person's terminal command, and moving the role mid-run refuses the next step with nothing written.
Beside a done or dropped verdict it is the only instructed write to milestone history. The applying child gets its own 55 s
bound rather than the shared 30 s, because it reads two GitHub page sets and screens each new milestone before writing.

`milestone_suggestions` and `milestone_imports` are additive tables outside the roadmap integrity digest: a lost suggestion is
triaged again and an import mark only prevents a duplicate, so neither changes the recovery format.

## Drift, mirror and export (R4)

`hub_roadmap_check` and `ahub roadmap check` report the eight rules in #1482. Issue state is fresh bounded GitHub metadata, never inferred from a task verdict. Up to 1,000 unique linked issues are read in batched GraphQL queries of at most 50 issues per repository, sharing a 20-second deadline; unreadable or unvisited evidence remains unknown. A merged issue is reported open only after 24 hours, so GitHub's closing lag does not become a false finding. An issue carrying the fixed GitHub label `tracking` is never reported by that rule: it is open on purpose (umbrella, program and other deliberately open issues), and the label is never a setting. The labels ride in the same bounded chunk as the state, at most 50 per issue; missing, malformed or page-truncated label data leaves the rule unknown for that issue and never reads as "not tracking". Rules 1, 3 and 6 still see a tracking issue. A public `feat:` or `feat(...)` task with no recorded spec issue is a feature finding. Missing issue identity is a separate finding. The result has at most 100 findings and says `truncated` when more exist.

Rule 5 reports covering specs left unchanged without a recorded owner
acknowledgement in the complete report for the merged head. Missing or
unusable report evidence keeps the rule unknown for that task. `roadmap.spec_ack_since`
(#2118) is an ISO-8601 UTC date (or date-time) and bounds the rule to tasks merged
at or after it; absent, every merged task is considered. It is machine-local like
`github_mirror` and `github_write`: the person sets it in `.agenthub/config.local.json`,
and a committed `.agenthub/config.json` cannot set it. It is a known leaf of the
`roadmap` block, validated by the same reader, so `ahub config set`, the effective-config
check and a reload accept it and it applies on the reload itself, while the mirror
flags in the same block stay bound at startup. A merge before that date is outside the rule: it is not reported, and
unusable report evidence there does not make the rule unknown either. Older tasks keep
their stored reports and `hub_spec_ack` still applies to them. A calendar date that
does not exist (`2026-02-30`, a 29 February in a common year, `24:00`) is a config
error, never rolled forward.

`roadmap.github_mirror` defaults to false and `roadmap.github_write` to `off`; both are machine-local. The only other write value is `conductor`. `ahub roadmap sync` reads complete bounded all-state GitHub milestone metadata, the all-state member issues of each bound or marker-recovered milestone (pull requests excluded) and batched GraphQL metadata for the remaining desired issues, without issue bodies, and previews fixed `gh api` argument arrays. `--apply --confirm <fingerprint>` re-reads and rechecks the exact plan. The person may apply; the current rostered unique conductor may apply only with `github_write: "conductor"`. The operational audit and current caller, task, configuration, privacy and recovery fences remain in force. Incomplete pages, conflicting identity or withheld milestone membership refuse a plan. GitHub writes never delete a milestone, and a write whose effect cannot be confirmed is reported as uncertain rather than a safe retry.

The scoped read never lists every repository issue. Each target milestone may hold fewer than 1000 all-state rows and at most 1,000 desired issues are resolved in chunks of 50 (#1850). A full last page, a failed page or chunk, a duplicate, a URL mismatch, or a desired number that resolves to a pull request or nothing fails closed, so the plan refuses with an incomplete membership snapshot and drift rule 7 stays unknown.

A local milestone has at most one remote number per repository. R3's `milestone_imports` marks are the durable binding, including for an imported milestone. A creation includes `<!-- ahub-roadmap:<project>:<local milestone id> -->` in its description; the response must confirm the number, repository URL, title, state and marker before binding. After a lost response, exactly one marked milestone is offered as a local binding in a new confirmed preview. Duplicate markers or a title match without the marker are refused for inspection. A new milestone's first preview creates only the milestone; a later preview binds its server-assigned number and plans issue membership. Moving an issue directly to another known milestone never follows the move with a stale unassignment.

`ahub roadmap check` and `ahub roadmap export` share one live issue-state resolver over screened roadmap references. It reads at most 1,000 unique refs in chunks of 50 issues per repository with at most four requests in flight, a 20-second shared deadline and a 10-second limit per call. Unreadable, unattempted and late results stay `unknown`. The export uses only those live states and derives its issue totals from them. Plan-review evidence remains available to its existing readers. `ahub roadmap export` renders deterministic JSON and Markdown from the screened snapshot and these live states. `--write` writes only `docs/roadmap.md` and `docs/roadmap.json` in the caller's Git worktree after proving it shares the selected repository, enforcing its current deny, read-only and PII path policy and refusing symlinks or hardlinks. A partially completed two-file write is reported. `--issue <n> --apply --confirm <fingerprint>` updates that issue body only after a matching preview, under the same person/conductor policy. The fingerprint binds repository, issue and rendered body.

The export writer owns the file-only contract (#2567). It checks the two fixed
destinations before staging and again before publication. The original docs
directory and each original leaf must retain their identities. An absent leaf
is published with an exclusive link. Existing leaves must be single-link
regular files. Staging uses a separately screened ordinary temporary name.
The writer rejects unresolved or over-budget alias discovery and reports a
partial result if only the first file was published. External processes can
still race a final check and rename on platforms without conditional rename.

Task state and merge changes schedule affected public milestones for an ids-only supervision notice. The existing five-minute merge-readback sweep rechecks unresolved findings, including the close-lag boundary. The hub's own pass reuses one working-tree spec check across its milestone reads (#1738) while the repository key (HEAD, the index file and the specs config) is unchanged, for at most an hour (#2113); without a readable key the reuse lasts 60 s. Spec freshness in a finding can therefore miss an unstaged edit in the daemon's own checkout for up to an hour. Reads by the person and peers check again, once per read: a roadmap check keeps the one spec check it started with across all of its issue reads. A durable marker suppresses a finding already delivered; an unavailable feed or evidence is retried on a later change or sweep. Private tasks are never named. `scripts/check-roadmap.mjs` is a standalone Node validator: it checks the generated JSON's schema, linked spec IDs and tracked spec paths, and compares every issue state with GitHub when a token is available. A ref recorded as `unknown` differs if GitHub resolves it to `open` or `closed`. CI blocks live drift in PRs that change either generated export. Other PRs and pushes to main use `--warn-drift`, which annotates drift and unreadable issue states. Structural errors fail in both modes, with or without a token. `scripts/check.sh` and the hosted decision job run the validator. The Node-only release docs checker exempts three records from its stamp manifest: `docs/roadmap.md`, `docs/smoke.md` and `docs/gsd-collaboration-analysis.md`. The roadmap validator covers the generated roadmap page.

## Dashboard and console surfaces (R5)

R5 ([#1483](https://github.com/STAIxBWLB/agent-hub/issues/1483)) adds reading and managing milestones from the dashboard and the
console. It adds no hub op and no write path: every dashboard write is one of R1's console ops through `ui_action`, and every console
read is one of R1 to R4's hub tools.

**The dashboard view.** `src/ui/index.html` carries the Roadmap view at key 8, listed once in `DASHBOARD_VIEWS` (`src/hub/ui.ts`) whose
`indexOf` the page's own copy must equal: the page's list is what gates `switchView` and the digit keys, so a view missing there is
unreachable however the tab reads. Cardinality comes from `src/ui/roadmap-model.ts`, injected into the page as source
(`/* ROADMAP_MODEL */`), so the module's projection and the page's are the same function and a test runs the injected text in a VM to
compare them. Three lanes (now, next, later, a horizon outside them landing in later rather than disappearing) hold one card per
milestone: title, outcome, approval progress (unknown, never zero, with no members), spec freshness, linked issues and releases. Every
text node is `textContent`.

**Fenced writes.** A card carries the `revision` it rendered, and every write payload names it: edit, state, link, unlink and move. The
daemon compares it against the current milestone (`roadmapFresh`) and refuses a stale page by name ("roadmap changed since this page
loaded; reload the dashboard before editing") with nothing written. A lane move sends the horizon and the target order and is awaited
before the lane is renumbered, so the answer describes the move it made.

**Person-only affordances.** `block.person`, from the session's own authority, gates drag and drop, the ordered move buttons and the
`done` and `dropped` states; a person-only state is shown but not offered in any other session. A private task member is a count
(`withheld`), and the unplaced tray reports the number of private items it does not list. The tray's repaint signature includes the
read's state, so an empty answer ("Everything is placed.") replaces the first paint.

**Roadmap reads and the snapshot.** The roadmap block, and the hub's last drift check with it, are part of `uiSnapshot` only when the
page asks for the roadmap view. `roadmap check` and the unplaced read run under a longer request timeout: both are bounded GitHub
metadata passes, not instant page state. A page seeds its drift note from the snapshot, so a reload or a second tab shows the check the
hub already holds instead of asking for it again.

**The console panel.** `src/cli/console.ts` and `src/cli/console-state.ts` add Roadmap as panel 9, present only while the hub reports
the `roadmap` feature. Opening it reads `hub_roadmap_list` (5 s) and adds `hub_roadmap_check` (30 s) only when no drift is held or the
held one is older than five minutes. A row is id, horizon, state, approved/total, the withheld count and title, sorted by lane and then
by the milestone's own order; Enter opens the milestone through `hub_roadmap_show` into the labelled detail.

**`ahub ui --all`.** `projectConsole` gains an opt-in `roadmap: true` summary per project (`total`, `byHorizon`, `byState`, `drift`, `partial`),
read at most once a minute per project with each read bounded. It is opt-in because the acon provider shares `projectConsole` with
fixture hubs, and only the manager passes it. A failed read marks the summary `partial: true`; the UI shows "roadmap unavailable".
