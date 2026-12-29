# Project profiles (#259)

- `dev` is the default. Existing tasks keep their stored profile and representation.
- `ahub init --profile research|writing|general` creates missing defaults and refreshes the managed instructions in `AGENTS.md`. Init reads `.agenthub/config.json` first, then `.agenthub/config.local.json`. If `--profile` conflicts with the active profile, init refuses before writing. To switch profiles, edit the config first, then rerun init.
- Profiles are shipped data at `templates/profiles/<name>.json`: class aliases, plan keys, flow-role guidance, optional catalog ids and AGENTS text. Config role/capability/permission settings still own authority.

# Classes and plans

- Research: question=plan, survey=summarize, extract=bulk_edit, analyze=implement, synthesize=summarize, draft=implement, fact_check=test, review=review, triage=triage.
- Writing: outline=plan, draft=implement, edit=bulk_edit, translate=implement, fact_check=test, format=bulk_edit, review=review, summarize=summarize.
- A writing project may configure a class check to run `atex check --json`. Selecting the profile does not install atex or run that check automatically.
- General: plan=plan, do=implement, check=test, review=review, summarize=summarize, triage=triage.
- Existing base names remain accepted in every profile. Unknown aliases and another profile's aliases refuse before proposal effects. The board stores the base plus the selected profile/class on non-dev tasks; old rows stay unchanged. Routing, reviewer choice, budgets, outcomes and checks run on the base.
- Non-dev plans accept paths, sections, sources and claims. Use full section anchors such as `report.md#methods` and explicit source ids. Equal declared anchors or source ids produce overlap notices. Two document tasks naming distinct section anchors can share a file without a broad path notice; a task without section declarations still reserves the whole path. Claims are evidence ids, not overlap claims. Dev keeps its existing four plan keys.
- A task keeps the profile it was proposed under when accepted after a project profile change. Plans are bounded through the existing Tasks normalization and PII screen. Catalog defaults are guidance, not new flow roles; explicit per-peer catalog selections replace profile defaults, including an empty list.

# Literature review example

- Initialize a new folder with `ahub init --profile research`.
- Propose a survey task for three declared sources; its base is summarize. Propose extract tasks with source ids and section anchors, then synthesize after those tasks are approved.
- Propose fact_check with the claim ids and source map. A model labels each claim supported, unsupported or unclear. A person or deterministic check decides whether it passed; a model judgment alone never establishes verification.
- Configure an explicit machine-local `checks.fact_check` command if desired. Alias checks take precedence over a base `checks.test`; no check runs merely because a profile was selected.
- Example deterministic check: `bun /path/to/agent-hub/scripts/check-citations.ts report.md references.bib`. It checks bracketed Markdown `[@key; @other]` keys against BibTeX entry keys, with 256 KiB/4 MiB input caps. It performs no fetch, validates no source quality and is not a full Markdown/BibTeX parser. A missing key exits 1. A resolved bibliography is one check, not proof that claims are supported.
- Keep a person's sign-off as the final review. The live three-source/two-agent example remains unverified and was not run during solo implementation.
- For a multi-unit study (#930, #601), the person or a configured planner (`hub_study_draft` / `hub_study_revise`) drafts the contract. Only the person can approve the study. Running `ahub study approve <id> <revision>` in a terminal creates one task per unit. For an unchanged public campaign with public tasks and sources, the person can also type `/agent-hub:ahub run study approve <id> <revision>` in a managed Claude session. Private work requires the terminal. Anyone can read coverage with `ahub study show [<id>]` or `hub_study_show`. A unit owner records `hub_study_handoff` with evidence for every source the unit names, or `insufficientEvidence`; a done task is not a handoff, and an incomplete handoff does not close a discovery round. A private campaign, task or source shows ids, counts and states only.
- Experiment attempts recorded on a study unit are read with `ahub study experiments --campaign <id>` (or `--attempt`, or `--plan` with `--baseline` and `--variant`) and `hub_experiment_show`. Each value shows its source: `declared` is the agent's own word, and only `host-observed`, `runner-attested` or `person-attested` rows are evidence, none of which proves the science. A rerun by a person attaches through an existing check, a hashed output file or a registered runner's signed receipt, as the checklist in `docs/operations.md` ("Experiment readback") says; without one the experiment stays declared and its sealing unverified. The synthetic CPU-only fixture is `test/research-experiments-fixture.test.ts`; no account, GPU or native model has run an experiment here.
- The deterministic three-source, two-peer example (`test/study-daemon.test.ts`, "three-source, two-peer example"): one contract names sources S0, S1 and S2 and two discovery units, `alpha` (S0 and S1, owned by codex) and `beta` (S2, an independent check, owned by kimi). After `ahub study approve` both units read `none` and `0/2 covered`, `0/1 covered`. A handoff for S0 only moves `alpha` to `incomplete` with `1/2 covered`. A handoff for both S0 and S1, and one for S2, make both `complete` and the discovery round complete. Another peer's handoff for `alpha` is refused. This runs with fake peers: it shows the hub's rules, not that a native model follows the guidance.

# Claim evidence links and synthesis readiness (#931 T1-T3)

An active owner of an in-progress research-profile task can record
`hub_evidence_record`. The task need not belong to a campaign. Researcher role
guidance grants no extra authority, and the tool is absent from dev-profile and
read-only publication. T1 refuses private-turn, PII-task and private-source writes.

Read the task with `hub_task_show` or `ahub task show <id> --json`, then copy its
text-free `claims[].claimId` and `claims[].claimRevision` into the record. The
view also gives each slot. Refresh that view after claims change; clients never
need to reproduce the internal plan encoding or hash. PII and dev tasks expose
no such bindings.

Claim references use #901's canonical identity: `claim:<task id>:<created>:<slot>`
with a 1-based slot, and `claimRevision` equal to the plan's existing ordered-list
hash (`claimListId`). Any edit or reordering of that list stales every bound link;
restoring the exact list keeps #901's existing semantics. No second claim or
verdict store is introduced. A per-claim revision is a later upgrade if the
conservative list-level binding invalidates too much work.

The flat record carries task/claim/source IDs, raw and projection SHA-256 hashes,
projection version, `locator: {start, end}` and `relation` (`supports`,
`contradicts` or `context`). The host stamps `recordedBy`. Initial revision is 1;
an identical replay writes nothing, while a changed link names its ID and next
revision. Revisions remain append-only. The public receipt contains only link ID,
revision and task ID; arguments and results are excluded from memory capture.

Recording checks registered source identity/raw hash and stores a proposed
zero-based, half-open Unicode scalar-value range of at most 4096. It stores no
claim text, excerpt, origin/path or invented page coordinates. Relation labels
remain proposals, not entailment or source-quality judgments.

`hub_evidence_read {id, revision?}` resolves the latest link by default, or a named
immutable revision, under the existing task-show authority. Dev-profile tool
publication remains unchanged. Each read rechecks the current claim list,
registered source, full screened projection and privacy after asynchronous work.
The result is `resolved`, `stale`, `unavailable` or `private`; only `resolved`
returns the declared link and a sanitized excerpt of at most 4096 UTF-8 bytes.
The other states carry link/revision/task IDs only. A later private upgrade
withholds the source ID, hashes, locator, excerpt, origin/path and derived text,
including from a formerly public link. No excerpt is cached or captured to memory.

Offsets count Unicode scalar values, not UTF-8 bytes, UTF-16 units or sanitized
presentation characters. The source-read range already counts code points;
conversion validates scalar boundaries explicitly against the complete immutable
text, never against its bounded public `[cut]` presentation. Missing, truncated
or changed projections cannot resolve a link. A converter-backed registration
binds its actual configured converter fingerprint and full output hash. Plain
UTF-8 uses a named decoder algorithm. Legacy sources without that receipt remain
unavailable until an explicit re-registration can bind the same stored bytes and
text; reads never invent a converter version or page coordinates. An already bound receipt and its stored text remain immutable: re-registering identical bytes does not refresh a changed converter fingerprint. Use the retained matching converter or a genuinely new input snapshot; versioned projection retention is the later upgrade path.

`origins` reports connected groups of overlapping registered origins through
opaque IDs. Private, unknown or over-bound inventories, or an inventory that
changed during the read, make that result unknown; damaged evidence storage still fails.
Repeated copies or a shared origin do not supply another group. These are
provenance groups, not proof of independent corroboration, semantic support or
truth. Source revalidation is offline and performs no download. A matching
citation key, resolved passage or evidence relation never creates a #901 person verdict.

Use `ahub study evidence <ev-id> [--revision <n>]` to re-read a link through
current task/source privacy and projection checks. The person can run
`ahub study evidence --task <task>` for authoring bindings: task incarnation,
claim identities/revisions, complete-inventory hashes, evidence IDs/revisions
and registered deliverable IDs/hashes. This view includes no claim prose,
document, path or origin.

`ahub study check <task> <manifest.json>` explicitly checks a bounded version-1
manifest naming the task incarnation, registered Markdown and BibTeX
deliverable IDs/hashes, each current claim's revision and complete latest-link
inventory revision/hash, and selected evidence IDs/revisions with citation
keys. It reads local snapshots and guarded artifacts without fetching documents
or running a semantic judge. It may invoke the existing configured privacy
screen, including its model: that is privacy policy, not source retrieval.
Unavailable or unknown screening makes provenance unavailable and never ready;
the observational check does not upgrade or downgrade source privacy because
screening did not clear.

The result separately reports citation resolution, source/locator provenance,
person judgment, open contradictions and unchanged artifacts. `ready` means
structural/provenance readiness for the complete declared claim list, not
truth, entailment, source quality or independent corroboration. Changing a
claim, artifact, projection/converter or any inventory link invalidates the
earlier binding, including unselected counterevidence. Missing, private,
truncated or unavailable inputs cannot produce ready. Non-ready exits 1.
The report shows the person verdict class (`supported`, `unsupported`,
`unclear`) separately. All count as a recorded assessment; ready does not mean
supported. JSON and text report the same statuses. This check runs only on explicit
invocation. The existing `scripts/check-citations.ts` mode is unchanged.
The manifest is capped at 64 KiB, 50 claims, 128 selected links total and
128 ASCII characters per citation key. Existing latest-inventory reads use a
128-row task window; overflow is incomplete, never a truncated success.
Guarded Markdown/BibTeX reads retain 256 KiB/4 MiB caps. Active registered raw
inputs have a 64 MiB aggregate ceiling for one check.

To withdraw a link, its owner or the console person records the next revision with the same link ID
and `status: "withdrawn"` through `hub_evidence_record`. Omitting status means
active; an explicit `active` normalizes to omission. Prior revisions remain
retained. Latest readback names withdrawal without returning a passage. A
withdrawal remains part of the complete inventory hash.
A former `contradicts` link stays a `withdrawn` contradiction after withdrawal
or reclassification. An earlier plain verdict cannot clear it: a person must
resolve or qualify the current manifest. History is verified within 1,024 rows
per claim; incomplete or unavailable history cannot establish ready. Historical
source privacy is rechecked too. History across claim versions of the same
claimId is committed into the inventory hash; restoring an older claim list
cannot hide counterevidence moved to another version.
The task must still be in progress and public, including for a person. A closed
task's evidence stays final; open a follow-up research task for corrections and
create its own manifest instead of reusing the earlier task's binding.

For an adjudicated or explicitly qualified conclusion with open counterevidence,
the person uses the existing verdict record:
`ahub task claim <task> <slot> <supported|unsupported|unclear> --manifest <manifest.json> --disposition <resolved|qualified>`.
The CLI computes the file's canonical SHA-256; the hub independently refreshes
current claim, link/inventory and guarded artifact bindings before recording
the verdict. A mismatch refuses before writing and names the current
`manifestSha256`. The descriptor is never stored, and a later inventory change
never silently re-binds the person's earlier disposition. Both flags are
required together, only on a research task/profile. This is the person's assessment of
that exact manifest, not an agent's permission to certify truth. Any changed
manifest binding requires a new disposition. The existing #901 verdict and its
claim-list revision remain the only judgment record.
These new forms require the running hub's authenticated `research_synthesis`
capability. Upgrade and restart an older hub first; the CLI refuses before
sending a manifest-bound verdict that an older hub could silently downgrade.

# General project example

- Initialize with `ahub init --profile general`.
- Propose plan for an event checklist, do for the agreed deliverable, and check for the declared acceptance criteria. Their bases are plan, implement and test.
- Name deliverable paths and section anchors before starting, then report observed outcomes and unknowns. When a person needs to override the review, they can record a verdict with `hub_review`.

# Current scope and remaining slices

- Peer guidance and profile-specific task schemas use existing MCP/native/local paths. Research defaults use the #295 dev/research catalog, with bases already held. Writing and ops catalog groups are available through the domain packs below; profile defaults do not automatically assign them to peers.
- Board/public projections, route explain, terminal/dashboard cards and #247 events/records carry the profile alias and base. Native model ingestion and context retention remain unverified.
- Project profile overrides, rich-document projections for facts, review and undo, and bounded project-relative globs in `pii.paths` and `data.readonly` are supported. Non-Git folders can opt into shadow Git. Deeper lifecycle integration is tracked in #259. Native ingestion and research measurement remain unverified.

- Accept schemas expose all supported plan fields because an open task keeps its stored profile across a project profile change. Tasks still normalizes by that stored profile; no new plan field changes authority.

- Private and read-only data path policy is now a separate source slice: [data policy](data-policy.md). It applies to declared task paths and managed local/Pi tools. Bounded globs share the same private/read-only matcher; native/live follow-ups remain open.

- Optional machine-local [text projections](text-projection.md) supply bounded rich-document facts diffs. Converter output is presentation evidence and cannot prove raw-file attribution.

# Non-git folders

- Use `ahub init --profile research --shadow` to create `.agenthub/shadow.git` without a `.git` entry. `--dry-run --json` previews the same action without writes. Existing Git projects are refused for shadow opt-in; ordinary init does not select it.
- `.agenthub/ignore` contains owner-managed patterns for large/raw data (`data/raw/` initially). Hub snapshots and facts honor it, while runtime/local config and shadow metadata remain excluded. Models gain no permission to write hub metadata.
- Research/writing/general projects without Git or shadow run the hub with facts/snapshots/undo off and one notice. Legacy dev named-file facts remain supported; Git directory facts, snapshots and undo require a repository.
- Shadow HEAD/index are not changed by hub snapshots or raw undo. Later-edit and concurrent/unknown-turn guards still apply. Linked/shared/malformed shadow metadata is refused. Each shadow Git call revalidates descendants without following links (at most 20000 entries and 32 levels), including cached repository handles. Native model/account research runs remain unverified.
- Git submodules (#798): a submodule's own edits never move the superproject's gitlink, so snapshots, turn facts, overlap and undo cannot observe inside one (observing contents stays out of scope). The hub says so instead of reporting nothing. A project without `.gitmodules` pays no extra git call; with one, a turn end spends one bounded `git status` probe inside the existing snapshot budget. (1) A turn that leaves a submodule dirty (modified, untracked or new commits) lists its path as `changed (contents unobserved)` in `ahub turns` (and `unobserved` in `--json`), apart from the changed files. A turn whose probe failed, or an older turn, has no list at all: unknown, never none. (2) A task that declares a path inside a submodule (refs, plan paths, the file part of a section anchor) gets `inside submodule <path>: facts, overlap and undo do not observe it` at `hub_task_propose` and `hub_task_accept`. It is a notice, never a refusal; a PII task gets none, and a task that names another repository is not judged against this project's `.gitmodules`. (3) `ahub undo` for such a turn says its contents cannot be restored and names them; it restores the observed files as before and never reports only "changed no files" or "already undone".

# Project profile overrides

- Acceptance criteria are profile-independent (#507b): a task's recorded criteria checklist (docs/sdlc.md, Acceptance-criteria checklist) is listed in every profile's review request, ahead of the profile's `review_checklist` lines, and an unmet item that starts with a criterion id names it; a profile only changes the wording of its checklist, never the criteria or their ids.
- Every shipped profile's `review_checklist` carries one error-message item (#1095): the reviewer names each new or changed error, refusal or failure message that lacks its cause or its next step. Because `review_checklist` replaces as a unit, a project that sets its own `profile_overrides.review_checklist`, and a pack (whose rubric lines become that override), does not get the item unless it adds one. The shipped lists are what a project without an override sees.
- Recurring unmet criteria become a candidate, never a change (#514a): when reviews name the same criterion id unmet on at least 3 tasks of one profile and class within 30 days, and those tasks make up at least 2 separate pieces of work (tasks sharing a PR or a branch count once), the hub files one backlog card with the `profile_overrides.review_checklist` line to consider. The line is text, and nothing applies it on its own. By hand: `profile_overrides` is not machine-local, so you choose the shared `.agenthub/config.json` (every checkout) or `config.local.json` (this machine), and add the line to your current checklist because `review_checklist` replaces as a unit. With the command (#514b): `ahub learn list` shows the open cards, `ahub learn accept <id>` adds that one line to your current checklist in `.agenthub/config.local.json` (this machine only, never the shared or any tracked file) through the settings writer, closes the card, and says it applies after a restart; `ahub settings undo` puts the previous file back; `ahub learn reject <id>` only closes the card. The line is rebuilt from the key line of the card and the board's own evidence, never parsed from the card text. Person only: an agent shell and the configured conductor are refused. PII tasks and evidence-only verdicts never count.
- A followed line is measured, and proposed for removal when it stops helping (#1642): `ahub learn accept` on an addition card records the acceptance (the line's profile, class and criterion, the time, and the rate of unmet criteria over the 30 days before it) as a fixed suffix on the card's own note, and a card accepted before that record exists has its before rate recomputed from the board. `ahub learn list --accepted` shows every followed line with the checklist size (lines of 16, characters) and a status from the reviews since: `insufficient` below 5 reviewed tasks, then `helping`, `no-change` or `worse` against the before rate. A line with at least 5 reviewed tasks in its window and `no-change` or `worse` gets one removal backlog card, and `ahub learn accept <id>` on it (person only, as above) removes only that line through the same settings writer, so `ahub settings undo` puts the previous file back and the change applies after a restart; `ahub learn reject <id>` closes the card and starts its window again, so a later window can file its own. When no checklist line, or more than one, starts with the card's generated marker, the accept removes nothing and refuses: with no match it names `ahub learn reject <id>` for that card, and with several it asks you to remove the one you mean in `.agenthub/config.local.json`, then reject the card. The line is the unit: a generated line is followed only while the checklist still carries its generated prefix, and a hand-written or edited line is listed `untracked` and never removed. PII tasks and evidence-only verdicts never count on either side. At the 16-line cap, a new candidate's card names the weakest followed line.
- `profile_overrides` in shared/local config selects project data over the chosen shipped profile. `classes`, `role_text` and `catalog_roles` maps merge by key across layers; `plan_keys`, `agents`, `example_checks` and `review_checklist` replace as units. A local `profile` selects the active base for both init and native contracts.
- Classes may add or remap profile aliases to existing base classes. Existing base names keep their meanings; class maps are bounded to 32 override entries. Task storage and route explanations preserve the alias, including a dev custom alias, while routing/budgets/checks use its base. Other tasks under custom dev data retain the selected profile semantics too, so document sections do not become whole-path overlaps. Unmodified dev rows retain their old shape.
- `plan_keys` selects distinct existing plan fields, not new board fields. Task proposals and their schemas use the selection. Accept schemas retain legacy fields for already existing tasks/profile changes.
- `role_text` is bounded guidance for existing flow roles (2000 characters each); it grants no authority. `catalog_roles` supplies bounded compatible guidance ids; the existing explicit catalog selections take precedence. Actual flow maps remain in `roles` and retain their existing validation.
- A shipped profile's `agents` is its own paragraph, appended to the shared `templates/AGENTS.block.md` inside the main hub block (#1399). `profile_overrides.agents` replaces only that block (16000 characters maximum). Surrounding instructions and separate managed blocks stay independent.
- The optional `alean` and `arev` guides have separate blocks in `AGENTS.md`. Both default to off. Set `tools.alean.enabled` or `tools.arev.enabled`, or use `ahub init` with `--alean` / `--no-alean` or `--arev` / `--no-arev`. Guided init shows which tools it found. If you ask init to enable a missing tool, it prints an install hint. Init installs neither tool.
- Preview and apply both refuse before writing if guide markers overlap or are malformed, a config layer has invalid guide settings, or a flag conflicts with a local value. Repair the markers or the named config layer. For a conflict, change or remove the local value before retrying.
- `ahub init --dry-run` lists each action, path, reason and any managed-block details. With `--json`, the output can also include requested settings and a machine action-policy preview.
- `example_checks` is at most 16 display strings of 2000 characters, shown as advisory examples by init and never selected as executable checks. `review_checklist` is at most 16 non-empty strings of 500 characters, customizing the checklist items in review requests with `{target}` and `{check}` interpolations. Existing `checks` trust remains authoritative.
- No override mutates shipped profile data or another project. Unknown fields, base remapping and invalid/oversized data are refused. Headers are quoted. Restart the daemon and MCP sessions after changing the profile or its overrides. Guide settings can reload without a restart. Rerun `ahub init` to refresh their text.

# Domain packs (#513a)

A pack bundles a profile with the roles it expects, a review rubric and example checks in one file, so a project can adopt a way of working with one command. The shipped writing, analysis and ops packs use this format (#513b).

- A pack comes from two layers: the shipped one (`templates/packs/`, bundled; `example`, `writing-pack`, `analysis` and `ops`), and the project one, `.agenthub/roles/<name>.pack.json`, which replaces a shipped pack of the same name. The project layer is in the directory the role catalog already reads (the catalog takes only `.md`, so the two never collide). At most 16 packs of 8192 bytes each, plain regular files that are not links, in a directory that is not a link. A pack that is oversize, malformed or names a role that is not in the catalog (shipped or project) is refused with the reason, never loaded half usable.
- The file holds exactly `name` (equal to the file name, and never a profile's name), `profile` (one of dev, research, writing, general), `summary` (160 characters), `roles` (at most 8 distinct role ids), `rubric` (1 to 12 criteria, each `id`, `text` of at most 300 characters and `required`) and `checks` (at most 8, each `id` and a `note` of at most 500 characters). Any other field is refused. Text is plain ASCII punctuation with no control characters.
- Rubric ids are #507's criterion ids (a letter, then letters, digits or `-`, at most 48 characters), the same shape a task's recorded criteria use, so a reviewer names an unmet item with the id at the start of the line. The rubric only changes the wording of the review checklist; it never adds or removes a task's recorded criteria.
- A pack is data, never authority. A check is display text exactly like `example_checks`: nothing selects, runs or trusts a command from a pack, and there is no field that could. Roles are named, not created: the pack asks for catalog roles by id and the project assigns them with `catalog_roles` as before.
- `ahub init --profile <profile|pack>` accepts a shipped profile, a shipped pack or a project pack. `--dry-run` (add `--json` for rows) previews the config row with the pack's id, base profile, rubric criterion ids, check ids and expected role ids, and never their text. The apply writes the pack's rubric as `profile_overrides.review_checklist` (each line `<id>: <text>`, optional criteria marked, then the `{check}` line) and its checks as `profile_overrides.example_checks`, into a new `.agenthub/config.json` or the existing one, keeping every other key. Applying the same pack again changes nothing. A project whose `profile` differs from the pack's, or whose `profile_overrides` already hold different data (compared with sorted keys, so key order never matters), is refused with the reason rather than overwritten. Init does not copy role files and a check is a note, not a command: the spec amendment "domain packs (#513a)" records why.

# Shipped domain packs and checks (#513b)

| Pack | Base profile | Catalog roles | Deterministic check |
| --- | --- | --- | --- |
| `writing-pack` | writing | editor, translator, style-checker, terminology-checker | writing-metadata, writing-terms, writing-style |
| `analysis` | research | analyst | analysis-reproduce |
| `ops` | general | project-manager, meeting-actions-owner | ops-records |

Use `ahub init --profile writing-pack --dry-run` (or `analysis`/`ops`) to preview, then omit `--dry-run` to apply. `writing` remains the existing plain profile; the pack uses `writing-pack` because pack names cannot shadow profiles. Expected roles are already in the shipped catalog; assign them deliberately through the existing role flow. Neither init nor pack loading copies or executes a checker, adds trusted `checks` commands, or grants permissions.

From an agent-hub source checkout, these commands run the shipped synthetic examples:

```sh
bun templates/checks/writing.mjs templates/checks/fixtures/writing.json templates/checks/fixtures/writing-rules.json
bun templates/checks/analysis.mjs templates/checks/fixtures/analysis.mjs templates/checks/fixtures/analysis-input.json templates/checks/fixtures/analysis-expected.json
bun templates/checks/ops.mjs templates/checks/fixtures/ops.json
```

The npm package includes these files under `templates/checks/`; when installed, use their absolute installed-package paths or copy the reviewed examples into the project. Only an explicitly selected, trusted analysis program is executed. A project that wants an automatic task check must separately review and configure a command through the existing `checks` policy. A pack note remains advisory.

- Writing takes a JSON document with nonempty `title`, `language` and `text`, and JSON rules with literal `requiredTerms` and `bannedPhrases` arrays. Required terms must occur in text; banned phrases are absent from title/text. The mechanical style check refuses TODO/TBD placeholders and trailing whitespace. These checks do not assess translation fidelity, source support, readability or audience fit.
- Analysis takes a program, JSON input and an exact expected stdout file. It invokes the selected program twice with the input path as its first argument, without a shell, compares stdout bytes including the final newline, and refuses changes to any declared file after either run. Each run has a 5-second/1-MiB stdout bound; its stderr is withheld. Equality does not prove method suitability, input provenance or reproducibility of undeclared environment/dependencies.
- Ops takes an array of exact `{id, owner, due, status}` records. IDs must be unique and nonempty, owners nonempty, due dates real `YYYY-MM-DD` values, and status one of `open`, `in_progress`, `blocked`, `done`. It does not compare to the current clock. An empty array passes structure only; it does not establish that a meeting had no actions or that all actions were captured.
- All input files are bounded to 1 MiB. JSON inputs must be valid UTF-8/JSON; symbolic links and missing files refuse. Analysis expected output is compared as raw bytes rather than parsed JSON. Results contain stable criterion ids and a final `writing: OK`, `analysis: OK` or `ops: OK` (or FAIL), never artifact text. Exit codes are 0 for pass, 1 for refusal and 2 for incorrect arguments. Human rubric items remain separate from these mechanical results. Fixture success is not live workflow or publication approval.

# Profile scorecard (#799)

The existing ahub report --dogfood command adds a profile section when the selected profile is non-dev, or bound non-dev tasks have evidence in the requested window. Dev-only JSON and readable output retain their prior bytes. Existing flow, quality, cost and other fields keep their meanings; the profile section does not require merged PRs.

Rows include profile totals and class-alias groups with the stored base class. A task keeps its recorded profile across later configuration changes. Public custom aliases remain bounded identifiers; private custom aliases are withheld. Task titles, paths, notes, checklist prose and model text are not exported. Private pii/pii_path tasks are counted by id and number.

A missing, incomplete or unsupported source produces JSON null, rendered as unknown in the readable report. A complete source can prove zero recorded events; it cannot prove zero events for a category that has no recorder. Source completeness and flow scope distinguish history-backed totals from recorded-window observations. Profile bindings, including event-only fallback, are capped at 500; a capped window reports incomplete/unknown totals rather than extrapolating. Automatic approvals and merge adoptions (`merged outside the hub`, #1348) are flow transitions, not reviewer rounds or first-pass review samples.

| Row group | Existing evidence | Unmeasured ceiling |
| --- | --- | --- |
| Flow | Bound task history and complete task-event windows; observed automatic approvals and merge adoptions | Undated approvals, incomplete history and first-pass review without history remain unknown |
| Review | Explicit verdicts and structured public unmet-criteria ids | Profile checklist prose has no item-id recorder; private criterion ids are withheld |
| Overlap | Recorded path/section notices and later matching pair/path edit facts | Observed path-edit pairs imply no authorship or causation; section edit confirmation remains unknown |
| Deliverables | Deduplicated ids in recorded deliverable histories | No new file reads; changed-since-approval and current unknown states remain unknown |
| Privacy | Private task flags and generic attributed PII note-screen records | Screen records do not identify the operation; memory drops, refusals and capture totals remain unknown without operation-specific counters |
| Undo | No additional recorder introduced | Request, completion and guard-refusal totals remain unknown |
| Snapshots | Already-recorded, attributed snapshot durations | No new recording; budget exhaustion and absent durations remain unknown |
| Profile errors | No additional recorder introduced | Unknown/foreign alias-refusal totals remain unknown |
| Cost | Existing task-attributed token/usage summaries | Missing usage and attribution remain unknown; no provider/model prose is exported |

Research rows also expose bounded current-plan source and claim counts per task. Claim slots are anonymous ordinal numbers; declaration text and identifiers are never exported. In a stored board plan a key the plan omits counts as zero declarations, as an explicit empty list does; a cut or malformed plan leaves that one task's declarations unknown without affecting the rest of the board. These are current-plan counts, not a reconstruction of past plans.

Each research class alias retains its own recorded task-check pass/fail counts under `observedCheckOutcomes`. Since #901 the hub also stamps `checkKey` (the `checks` entry whose command ran: the profile class alias, else the class) on its own `check passed` and `check failed` entries, taken from the same lookup that chose the command and never from output or an owner's words, and `missingKeys` when the check's last line is exactly the example check's `citations: N declared keys, M missing`. `factCheck` selection, pass/fail and `missingKeysPerRun` are values only when the group has at least one `fact_check` check entry and every check entry of the group carries a key (an older entry has none, which makes them unknown, not a quiet subset); `missingKeysPerRun` is a list only when every such run printed a count.

The person can record a verdict at the console with `ahub task claim <id> <slot> <supported|unsupported|unclear> [--model <label>] [--model-said <supported|unsupported|unclear>]`. Identify the claim by its 1-based slot in the current plan. The verdict records no claim text. For a public task the conductor does not own, the person can type `/agent-hub:ahub run task claim <id> <slot> <verdict>` in the configured conductor's managed Claude session. The conductor records that exact verdict once under its own name. Use the terminal for model fields or a manifest-bound synthesis disposition.

Each verdict is a `claim verdict` history entry holding the slot, the verdict, an optional bounded model label and the verdict the model gave; a later verdict for the slot replaces the earlier one. The hub binds each verdict to the claim list it evaluated, as an opaque 16-hex id of the plan's ordered claims (never their text): after the owner replaces or reorders the claims the earlier verdict names no claim of the new list and the slot reads unknown again (restoring the exact list brings it back), and a verdict recorded before binding existed counts for nothing. Recording a verdict is quiet task history, so it never turns a running completion check into `check finished late`. `reachedPersonVerdict`, and a slot's `modelLabel` and `personVerdict` come from those entries; a slot's `agreement` is true or false only when the model's own verdict was entered and is null otherwise, and `factCheck.agreement` counts per label only the slots where the model's verdict was entered and equals the person's (a slot without the model's verdict counts for nothing, a disagreement counts for no label, and with no comparable slot every label is null). A PII task counts its verdicts but names no model label. With no recorded verdict or no keyed check every row stays null, never zero, and no new telemetry is collected. Task approval never supplies a claim verdict. Research uses the same recorded section-overlap rows as writing.

The weekly writing, general and research receipt templates are in the verification/profiles directory. Copy only the emitted profile subsection, preserve null values, and include no project/person names or paths. A template is not a completed measurement or a live acceptance claim.

The following verification claim ids collect the still-unverified statements above. A weekly receipt gives each a verdict of supported, partly supported or not supported, tied to recorded ids and remaining unknowns. Profile counts alone do not prove native ingestion, context retention or account acceptance; those verdicts need corresponding native/account receipt ids and independent judgment. None becomes verified merely because this reporting section exists:

- writing-live-example: an observed writing workflow.
- general-live-example: an observed general workflow.
- research-live-example: the live three-source/two-agent research example.
- native-model-ingestion: native peers consuming profile guidance and tasks.
- context-retention: profile/task context retained through the relevant native turns.
- native-account-research: a real native/model/account research workflow.
- research-measurement: observed research-profile measurements.
