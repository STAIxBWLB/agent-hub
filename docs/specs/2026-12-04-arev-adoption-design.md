# AREV review core and ledger adoption

Source [agent-hub issue #1874](https://github.com/STAIxBWLB/agent-hub/issues/1874).

Plan of record: entelecheia/ai-workspace#78, phase **V4 hub adoption** ("agent-hub imports the core; hub-local copies removed").

## Problem

- The hub and arev now hold two copies of the review core. arev ported `src/hub/review-findings.ts` and `src/hub/review-anchor.ts` (at 697cd2a1e) and the envelope sanitizer, and it builds its own packet beside `src/hub/review-brief.ts` (#520). The copies can drift.
- A `hub_review` verdict is not an arev record, so `arev gate` cannot answer for a hub task head. Workspaces that gate merges on `arev gate` make reviewers run arev in addition to `hub_review`, and the two answers can differ for the same head.
- `docs/addons/open-code-review.md` still describes OCR as a merge gate. The workspace that used it retired OCR for arev on 2026-12-03.

## Existing assets

- Hub: `review-brief.ts`, `review-findings.ts`, `review-anchor.ts`, `reviewer-pool.ts`, `risk-tier.ts`, `security-pass.ts`, `plan-conformance.ts`, `review-scope.ts`, `execution-reference.ts` (`EXECUTION_PRODUCERS`: ahub, ares, amem, vmem, atex).
- AREV: findings, anchors, framing, packets, reviewer ordering, ledger and gate. The CLI also supports `export --to hub` and `import --from brief`.
- Shared anchor fixture `test/fixtures/review/cases.json` (agent-review), also read by agent-console.
- Precedent: the hub imports `@staix/agent-mem` core while keeping authority and policy (plan decision 9).

## Design

- **Import, do not copy.** Depend on `@staix/agent-review` through a versioned core export (findings schema and validation, anchors, framing, packet building, ledger append and read, gate decision). The hub keeps authority: `hub_review`, head binding to tasks, reviewer peers, routing, budgets and privacy.
- **Findings and anchors.** Re-export anchors and findings through `src/hub/review-anchor.ts` and `src/hub/review-findings.ts` from AREV 0.17.3. Deleting the files requires a person decision allowing test import edits.
- **Brief.** `review_brief` builds its file list, exclusions and rule groups from the arev packet core for the same head and merge base. Hub-only sections (symbols, spec report, risk tier, structure budget, plan conformance, security pass) stay in the hub and are appended as hub sections.
- **One answer per head.** Each `hub_review` bound to a task head records through the arev core's record function (the same validation as `arev record`, never a raw `appendEvent`, never a child process) into the ledger the hub already owns (`$AGENTHUB_HOME/review/<project-id>/`): reviewer = the reviewing peer and its model family, implementer = the task owner, verdict and findings as filed. A later disposition appends an AREV resolution unless the contract 4 approval record itself answers that finding with evidence. Then `arev gate --head <task head>` and the hub verdict agree.
- **`unmet` items.** A `hub_review` whose `unmet` items have no structured finding records each item as a blocking finding with a semantic id `compliance:unmet-<item slug>` (never positional). `arev gate` ignores the verdict word and fails only on open blocking findings and its other conditions, so a verdict-only record would pass a head the hub rejected. Each item is settled with `arev resolve`. Agent-review 0.22.0 refuses an approval that carries an open blocking finding, so the ledger verdict is `approved` only when no mapped finding (structured, unmet or the rejection fallback) is open and blocking, and `changes_requested` otherwise; the board keeps the verdict the reviewer gave, and `arev gate` fails until each item is settled (#2024). A person's accepted finding is always recorded open and then resolved `accepted` after the record is written, never written as fixed. A core on contract major 4 refuses an approval while a blocking finding of the same PR is open, so on major 4 an approval answers each still-open blocker inside its own record: the hub preserves explicit `fixed` or `false_positive` dispositions and marks omitted blockers `fixed`, with evidence for each answer and no second resolution. It derives blockers by replaying the numbered PR's records and nondelegated resolutions through the core lifecycle. An open reclassification cannot discharge an earlier blocker. Below major 4 the order stays record first, then `arev resolve` per item. A major-4 core that still refuses the record refuses the verdict: nothing is added to the board, the task stays in review, and the reviewer is told the finding ids and the next step. The behaviour is chosen by the contract major the core reports, never by its version number (#2315). An approval at the head its own rejection judged takes the same path under major 4, whatever its coverage: the dropped blocker is answered by that record, never by a second resolution that would restate it without evidence, and filing that approval again writes no second record and no second resolution. A `fixed` or `false_positive` the reviewer files for a blocker reaches the core with the hub's evidence line, as `false_positive` already did, and a retry at a head whose packet holds no rejection of its own finds that answer in the standing record instead of appending a second resolution. A `pre_existing` blocker is neither carried into an approval's record nor obliged by it, because the core neither carries such debt across heads nor fails the gate on it; the reviewer's own review of that debt settles it. Known limitation: agent-review counts a head as a review round when its record has an open blocker at record time and ignores later resolutions, so a person's approval that accepts a new important finding counts as a round until agent-review counts accepted resolutions (STAIxBWLB/agent-review#205).
**Current status (since 0.58.0, #2004).** This historical reviewer-selection proposal is superseded. AREV reviews submitted PRs; a peer receives a review request only after explicit assignment as the named reviewer.

**Current status (#2306 T1-T3).** An approved record whose same-PR gate names only earlier-head blocking findings is held as `review carried` when the complete id set matches the stable ledger evidence. This is not a `changes_requested` round: the task stays in review and keeps its rejection count. The next normal pass rechecks the existing record and gate. Empty, mixed, current-head, malformed or unscoped evidence does not qualify; unknown gate lines retain the fixed fallback.

- **Reviewer selection.** Import arev's pure `chooseHost` ordering (implementer skipped, chosen only when it is the last one left). The hub supplies the candidates: peers online, within budget and allowed by the family rule. Tasks without a PR pass the task id where the PR number goes. The chosen peer and its model family go into the record. The hub keeps routing and budget authority.
- **Privacy.** A `[pii]` task or a private turn never produces a packet, record or copy outside the hub. Its head has no arev record, so `arev gate` does not pass it; the hub states that in the task view. The hub screens the filed head's changed paths against the project privacy policy before spawning and pins the checked base and head for PR reviews. A no-PR checkout can still move between that check and packet construction until agent-review#222 adds local subject pins.
- **Lineage.** Add `arev` to `EXECUTION_PRODUCERS` so a task can point at a review record (`ExecutionReferenceV1`).
- **OCR note.** Mark `docs/addons/open-code-review.md` retired. Keep `open-code-review` in the closed `ADDONS` list so stored `tooling` events still parse.
- **Reviewer role text.** The `reviewer` role is audit-only (#2004 option A): it verifies and settles `hub_audit_report` findings for a peer other than the finder and is not offered review work. A peer that lists it stays valid with no notice; `ahub doctor` says so in its own row. The person can record a verdict directly with `hub_review` after `arev resolve` or when an AREV run is unavailable. A configured conductor first names a task reviewer with `hub_task_assign` (`role: reviewer`), and that task's current reviewer records the verdict with `hub_review`; the conductor role alone does not authorize a verdict. The hub writes the arev record with its existing finding, coverage and security-pass rules. A `[classes.review]` table in `routing.toml` still loads and prints one deprecation notice and routes nothing: no peer is chosen as reviewer or as owner of a review-class card from it (#2004 follow-up). The `reviewer` role text, the non-dev profile role text and the `code-reviewer` catalog role say audit-only, and `ahub doctor` neither requires a reviewer nor warns that one cannot receive `hub_review`; the shipped template carries no such table since 0.63.0, so a default file written by an earlier release prints the notice too. `pi` and `local` own a review-class card only when `[classes.review]` sets `local_allowed = true`.

### Outstanding review rounds (#2307)

Honor both the current stop signal and the ledger's outstanding PR latch.
A later record may report only the latch. Read it in the same execution
root before starting a fresh run and again after asynchronous admission.
Persist the observed round with the board verdict. A person disposition
releases only the corresponding board stop and never rewrites the ledger.

## Upstream dependencies

- Agent-review 0.17.0 ships the versioned core export and shared fixture.
- Agent-review 0.13.0 shipped the gate against a PR's target branch (agent-review#126) and the cross-process ledger lock (agent-review#127).

## Acceptance criteria

- [x] The hub's existing review tests pass unchanged with the existing import paths backed by the AREV core. The two shared-fixture readers use the published fixture path.
- [x] One review fixture set (findings, anchors, brief file lists) runs green in both repositories.
- [x] For an approved and a changes_requested `hub_review` on a fixture repository, `arev gate --head <head>` gives the matching answer, and a later finding resolution changes it as `arev gate` defines.
- [x] A `[pii]` task review writes nothing under the arev ledger, packet or copy paths (test asserts the directory is unchanged).
- [x] A `hub_review` with `unmet` items and no findings makes `arev gate` fail until each `compliance:unmet-*` finding is resolved.
**Current status (since 0.58.0, #2004).** This historical acceptance criterion is superseded. AREV reviews submitted PRs; a peer receives a review request only after explicit assignment as the named reviewer.

- [x] Reviewer choice for a fixture pool matches `chooseHost` for the same candidates, and the record names the chosen peer and family.
- [x] `arev` is an accepted execution producer and round-trips through `parseExecutionReference`.
- [x] `docs/addons/open-code-review.md` says retired; stored `tooling` events with `open-code-review` still parse.
- [x] Tests use a temporary `AGENTHUB_HOME` and touch no network.
- [x] AC4 (narrowed, #2004 item 3): a config with `[classes.review]` loads and prints one deprecation notice naming the table, a default file from an earlier release included, and the shipped template has no such table; a peer with the `reviewer` role prints none and doctor calls it audit-only (`test/review-class-deprecation-2004.test.ts`).

## Out of scope

- arev posting GitHub statuses for hub tasks (`arev gate --post` stays a person or merge-step action).
- Moving the board, peers, routing or reviewer-pool policy into arev.
- The acon review panel (V5).

## Decisions

- 2026-12-03: The hub records through the imported arev core record function, not `appendEvent` and not an `arev record` child process. Basis: owner approved the recommendation; a child process needs a report file and packet on disk and has the same lock gap (agent-review#127).
**Current status (since 0.58.0, #2004).** This dated reviewer-ordering decision is preserved as history and superseded for current routing. AREV reviews submitted PRs; a peer receives a review request only after explicit assignment as the named reviewer.

- 2026-12-03: Reviewer ordering comes from arev `chooseHost`; the candidate list stays hub policy. Basis: owner approved the recommendation; keeps one rotation rule without moving routing out of the hub.
- 2026-12-03: `unmet` items without findings become blocking `compliance:unmet-<slug>` findings. Basis: owner approved the recommendation; `arev gate` does not read the verdict (`src/gate.ts` pass conditions in agent-review 0.12.0).

- 2026-12-04: Keep the hub's `findingsForHead` behavior for a finding already settled on the queried head. STAIxBWLB/agent-review#150 restored parity in 0.17.1 and enables the findings re-export.
- 2026-12-04: Use AREV's stricter anchor path policy. It checks trimmed paths against the deny list, so leading spacing cannot make a denied path name acceptable.

## Upstream contract

The owner approved V4 on 2026-12-04. Agent-review 0.17.1 publishes
`@staix/agent-review/core` with `CORE_CONTRACT = "1.0.0"` and
`@staix/agent-review/fixtures/review-cases.json`. The hub declares agent-review
as `>=0.37.0 <1.0.0` for decisions reported by an attested Claude conductor (core 4.3.0, #2465).
The earlier 0.25.0 floor introduced the `coreContract` package field and
the expected-version flags after the exact pins through 0.24.0 (#2024).

**Current status (since 0.58.0, #2004).** The historical reviewer-pool walk mentioned below is superseded. AREV reviews submitted PRs; a peer receives a review request only after explicit assignment as the named reviewer.

The hub checks `CORE_CONTRACT` before building review packets, writing or resolving ledger records, starting an automated review, or walking the reviewer pool. Unsupported majors refuse with `asuite update arev ahub` as the repair command. Majors 2, 3 and 4 are supported (#2131, #2315), and what each one gets is chosen by the reported major, never by the package version. Hub commands and board reads remain available. Recovery reads `coreContract` from the staged package.json (never from `src/core.ts`) and accepts an installed agent-review that is in range with a supported contract; a legacy exact pin from before 0.25.0 predates the field and keeps only its exact-version check. A new contract major is a reviewed raise. `test/arev-core-contract.test.ts` tests the range. Agent-review 1.0.0 waits for
this adoption to verify the contract.

Agent-review 0.17.3 pins `@staix/mcp-stdio` 1.3.0 and `@staix/cli-output` 0.1.6. The hub's locked
agent-mem 0.50.0 uses mcp-stdio 1.2.1 and the same cli-output 0.1.6, so the dependency tree contains both mcp-stdio versions and one cli-output.

## Delivery order

1. Hub task 1313 promotes this specification.
2. Hub task 1314 pins the core, checks the contract, adopts findings, anchors and the shared fixture, and updates the runtime dependency convention in `AGENTS.md`. Recovery captures the AREV core source and manifest with its reviewed siblings, and pruning recognizes that captured layout.
3. Hub task 1348 adopts packet data in review briefs (done in PR #1934; it replaced hub task 1315).
**Current status (since 0.58.0, #2004).** This historical delivery step is superseded for reviewer selection. AREV reviews submitted PRs; a peer receives a review request only after explicit assignment as the named reviewer.

4. Hub task 1346 adopts `chooseHost` for declared-kind rotation, adds the `arev` execution producer and retires the OCR note. Hub instance admission and reviewer continuity remain local policy. Step 4 can run alongside step 3 after step 2.
5. Hub task 1349 integrates recording and resolution with the AREV ledger and tests gate parity (done; it replaced hub tasks 1317, 1318 and 1347: `src/hub/review-ledger.ts`, `test/review-ledger.test.ts`).

Each implementation starts after its prerequisites have landed on the target branch. Each PR requires an AREV review and gate at its full head. Implementation PRs that change `review-findings.ts` or `review-brief.ts` also update `docs/design/task-board.md`.
