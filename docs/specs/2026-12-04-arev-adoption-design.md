# AREV review core and ledger adoption

Source [agent-hub issue #1874](https://github.com/STAIxBWLB/agent-hub/issues/1874).

Plan of record: entelecheia/ai-workspace#78, phase **V4 hub adoption** ("agent-hub imports the core; hub-local copies removed"). Large, multi-PR and contract-changing: promote this body to `docs/specs/<date>-arev-adoption-design.md` at go-ahead and keep this issue as the summary and link.

## Problem

- The hub and arev now hold two copies of the review core. arev ported `src/hub/review-findings.ts` and `src/hub/review-anchor.ts` (at 697cd2a1e) and the envelope sanitizer, and it builds its own packet beside `src/hub/review-brief.ts` (#520). The copies can drift.
- A `hub_review` verdict is not an arev record, so `arev gate` cannot answer for a hub task head. Workspaces that gate merges on `arev gate` make reviewers run arev in addition to `hub_review`, and the two answers can differ for the same head.
- `docs/addons/open-code-review.md` still describes OCR as a merge gate. The workspace that used it retired OCR for arev on 2026-12-03.

## Existing assets

- Hub: `review-brief.ts`, `review-findings.ts`, `review-anchor.ts`, `reviewer-pool.ts`, `risk-tier.ts`, `security-pass.ts`, `plan-conformance.ts`, `review-scope.ts`, `execution-reference.ts` (`EXECUTION_PRODUCERS`: ahub, ares, amem, vmem, atex).
- arev 0.12.0: `findings.ts`, `anchor.ts`, `frame.ts`, `packet.ts`, `host.ts`, `ledger.ts`, `gate.ts`, `export --to hub`, `import --from brief` (wrapping `hub_review` arguments). Package exports today: `./ui-plugin` only.
- Shared anchor fixture `test/fixtures/review/cases.json` (agent-review), also read by agent-console.
- Precedent: the hub imports `@staix/agent-mem` core while keeping authority and policy (plan decision 9).

## Design

- **Import, do not copy.** Depend on `@staix/agent-review` through a versioned core export (findings schema and validation, anchors, framing, packet building, ledger append and read, gate decision). The hub keeps authority: `hub_review`, head binding to tasks, reviewer peers, routing, budgets and privacy.
- **Findings and anchors.** `hub_review` `findings` validate through the arev core. Delete `src/hub/review-findings.ts` and `src/hub/review-anchor.ts` once their tests pass unchanged against the import.
- **Brief.** `review_brief` builds its file list, exclusions and rule groups from the arev packet core for the same head and merge base. Hub-only sections (symbols, spec report, risk tier, structure budget, plan conformance, security pass) stay in the hub and are appended as hub sections.
- **One answer per head.** Each `hub_review` bound to a task head records through the arev core's record function (the same validation as `arev record`, never a raw `appendEvent`, never a child process) into the ledger the hub already owns (`$AGENTHUB_HOME/review/<project-id>/`): reviewer = the reviewing peer and its model family, implementer = the task owner, verdict and findings as filed. A later disposition of a hub finding appends an arev resolution event, never a rewrite. Then `arev gate --head <task head>` and the hub verdict agree.
- **`unmet` items.** A `hub_review` whose `unmet` items have no structured finding records each item as a blocking finding with a semantic id `compliance:unmet-<item slug>` (never positional). `arev gate` ignores the verdict word and fails only on open blocking findings and its other conditions, so a verdict-only record would pass a head the hub rejected. Each item is settled with `arev resolve`.
- **Reviewer selection.** Import arev's pure `chooseHost` ordering (implementer skipped, chosen only when it is the last one left). The hub supplies the candidates: peers online, within budget and allowed by the family rule. Tasks without a PR pass the task id where the PR number goes. The chosen peer and its model family go into the record. The hub keeps routing and budget authority.
- **Privacy.** A `[pii]` task or a private turn never produces a packet, record or copy outside the hub. Its head has no arev record, so `arev gate` does not pass it; the hub states that in the task view.
- **Lineage.** Add `arev` to `EXECUTION_PRODUCERS` so a task can point at a review record (`ExecutionReferenceV1`).
- **OCR note.** Mark `docs/addons/open-code-review.md` retired. Keep `open-code-review` in the closed `ADDONS` list so stored `tooling` events still parse.
- **Reviewer role text.** Unchanged: reviewers keep calling `hub_review`; the hub writes the arev record.

## Dependencies

- agent-review: a stable core export with a contract version (the plan's "arev 1.0 contract"), filed in that repository at go-ahead.
- STAIxBWLB/agent-review#126 (gate measured against the PR target branch), so hub task PRs to non-default branches gate correctly.
- STAIxBWLB/agent-review#127 (ledger lock across processes), because the hub daemon and a person's `arev resolve` can write the same ledger.

## Acceptance criteria

- [ ] The hub's existing review tests pass unchanged with the arev imports in place of the removed copies.
- [ ] One review fixture set (findings, anchors, brief file lists) runs green in both repositories.
- [ ] For an approved and a changes_requested `hub_review` on a fixture repository, `arev gate --head <head>` gives the matching answer, and a later finding resolution changes it as `arev gate` defines.
- [ ] A `[pii]` task review writes nothing under the arev ledger, packet or copy paths (test asserts the directory is unchanged).
- [ ] A `hub_review` with `unmet` items and no findings makes `arev gate` fail until each `compliance:unmet-*` finding is resolved.
- [ ] Reviewer choice for a fixture pool matches `chooseHost` for the same candidates, and the record names the chosen peer and family.
- [ ] `arev` is an accepted execution producer and round-trips through `parseExecutionReference`.
- [ ] `docs/addons/open-code-review.md` says retired; stored `tooling` events with `open-code-review` still parse.
- [ ] Tests use a temporary `AGENTHUB_HOME` and touch no network.

## Out of scope

- arev posting GitHub statuses for hub tasks (`arev gate --post` stays a person or merge-step action).
- Moving the board, peers, routing or reviewer-pool policy into arev.
- The acon review panel (V5).

## Decisions

- 2026-12-03: The hub records through the imported arev core record function, not `appendEvent` and not an `arev record` child process. Basis: owner approved the recommendation; a child process needs a report file and packet on disk and has the same lock gap (agent-review#127).
- 2026-12-03: Reviewer ordering comes from arev `chooseHost`; the candidate list stays hub policy. Basis: owner approved the recommendation; keeps one rotation rule without moving routing out of the hub.
- 2026-12-03: `unmet` items without findings become blocking `compliance:unmet-<slug>` findings. Basis: owner approved the recommendation; `arev gate` does not read the verdict (`src/gate.ts` pass conditions in agent-review 0.12.0).

## Upstream contract

The owner approved V4 on 2026-12-04. Agent-review 0.17.0 publishes
`@staix/agent-review/core` with `CORE_CONTRACT = "1.0.0"` and
`@staix/agent-review/fixtures/review-cases.json`. Pin 0.17.0 exactly and
assert the contract at startup or in a test. Agent-review 1.0.0 waits for
this adoption to verify the contract. The PR-target gate and shared ledger
lock shipped in agent-review 0.13.0.

## Delivery order

1. Hub task 1313 promotes this specification.
2. Hub task 1314 pins the core, checks the contract, and adopts findings, anchors and the shared fixture.
3. Hub task 1315 adopts packet data in review briefs.
4. Hub task 1316 adopts reviewer ordering, adds execution references and retires the OCR note.
5. Hub task 1317 integrates recording and resolution with the AREV ledger and tests gate parity.

Each implementation starts after the preceding prerequisite has landed on the target branch. Each PR requires an AREV review and gate at its full head.
