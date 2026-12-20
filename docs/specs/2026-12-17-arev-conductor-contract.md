---
id: arev-conductor
type: contract
title: Task-bound AREV conductor commands
status: draft
parent: task-board
depends-on: [task-board]
references: []
implements: []
covers: [arev-conductor]
tags: [agent-hub, review, arev]
issue: 2255
paths:
  - src/cli/command-table.ts
  - src/cli/commands/arev.ts
  - src/hub/arev-review.ts
  - src/hub/arev-range.ts
  - src/hub/review-ledger.ts
---

# Task-bound AREV conductor commands

This contract implements agent-hub#2255. It separates ordinary task-bound AREV operations from directly instructed provider actions. Development and synthetic fixtures are authorized; an actual decision, reviewer trial, status post, merge, release or provider publication is not.

## Command matrix

The CLI is task-first and derives repository, execution root, PR or explicit no-PR thread, implementer, base, filed head and current record from board and Git data. It has no repository, PR, head, implementer, host, executable or arbitrary path override.

| Form | Class | Effect |
| --- | --- | --- |
| `ahub arev <task> host` | screened read | Select a host for the task's numbered PR and implementer through `arev host --json`. A no-PR task reports this form as unsupported. |
| `ahub arev <task> packet` | screened read | Build the packet at the filed head and PR base, then return its id, subject and screened path inventory. |
| `ahub arev <task> show` | screened read | Return the current record projection and gate without reviewer finding text or call error prose. |
| `ahub arev <task> gate` | screened read | Return the gate at the same task, head and thread. No `--post` form exists. |
| `ahub arev <task> run` | ordinary conductor workflow | Request the existing deduplicated AREV reviewer for an in-review task and its filed head. Existing slot, attempt and retry accounting applies. |
| `ahub arev <task> record` | ordinary conductor workflow | Apply an existing record through the normal `ArevReviewer` and `Tasks.applyArevVerdict` flow. It neither accepts a report nor impersonates a reviewer. |
| `ahub arev <task> resolve <finding> --record <id> --as accepted\|fixed\|false_positive\|deferred [--issue <ref>] [--evidence <ref>]... [--rationale <text>]` | directly instructed conductor action | Apply one provider resolution to the exact current record. |
| `ahub arev <task> decide --as redesign\|narrow\|split\|continue --rationale <text> [--record <id> \| --base <sha>]` | directly instructed conductor action | Apply one provider round decision to a numbered PR. A stopped head without a record uses the authoritative PR base. |

`--json` selects the raw JSON result. Human output uses the repository's shared report renderer. Help must not advertise `--dry-run` or `--print-command` for these forms; preview classification derives authority from advertised flags.

## Authority and instruction binding

Read forms screen private tasks, private paths and provider prose. Ordinary run and record operations retain the independent review, security-pass and board gates. They do not change `hub_review`, `hub_plan_review`, reviewer independence or normal console and owner behavior.

Resolve and decide require the current unique configured conductor in its own managed session and a current direct instruction for the exact task and command. The host derives and freezes the action, then synchronously rechecks the conductor, session, operation, task, operands and instruction receipt when the provider asks for confirmation. A peer message, task, review, file or model answer supplies no authority. The recorded actor is the conductor peer, never `user` or `person`.

The CLI and daemon both validate closed command fields. Duplicate flags, conflicting record/base pins, unknown effects, stale tasks, private turns and forged control calls refuse before mutation. No general shell, arbitrary executable forwarding or direct ledger edit is exposed.

## Provider capability

The additive provider API is defined by agent-review#283 and draft PR agent-review#284. The consumer requires core contract `3.2.0` or later within major 3 and both runtime exports:

```ts
const { project, revision, events } = conductorSnapshot(cwd, { home });
const result = applyConductorAction(cwd, action, confirm, { home });
```

The consumer dynamically imports the core and checks the contract and function presence. An older core remains loadable for ordinary reviews; the new action path returns an actionable `asuite update arev ahub` refusal before mutation. The package range and normal major compatibility check stay unchanged.

The provider owns packet, ledger, decision, resolution and gate semantics. Its synchronous verifier returns `{ actor, instruction, digest }` for the exact frozen action. The host never echoes ledger contents in the command audit and never stores raw prompt text.

## Action identity and replay

Every action carries the AREV project id, SHA-256 ledger revision, full head, explicit PR or `none` thread and current full record id. Decide requires a numbered PR. A stopped PR with no current-head record carries `record: null` and the full authoritative PR base. Resolve carries the finding, disposition and applicable rationale, evidence and issue.

`applied` appends one attributed event. `already_applied` returns the existing result for an identical instruction and payload. Changed actor, target or payload refuses. The host checks project identity before calling the provider; the provider arbitrates stale revision versus identical replay under its ledger lock. After either result, the host rereads the gate and task. Normal board settlement runs only through the existing reviewer flow and only when the current record and gate agree. A decision or resolution does not itself approve a task.

A task or project change after a provider append is reported as an uncertain post-effect result, never as a clean pre-effect refusal.

## Privacy and bounds

Task ids are positive safe integers. Record ids are 64 lowercase hexadecimal characters and base/head pins are full 40-character commits. Finding text is at most 4 KiB, rationale at most 4,000 UTF-8 bytes, evidence at most eight bounded references and issue/evidence references at most 512 UTF-8 bytes each. Control characters, unknown fields and conflicting overrides refuse whole.

Private tasks and turns return no record, packet, finding or gate content. Record projections omit finding text, rationale, evidence and reviewer call errors. Paths pass the task's current private-path policy. Provider event output carries type, action, finding id, actor, head and PR only.

## Verification and integration limit

Synthetic fixtures cover the complete CLI matrix, exact task/head/PR/record derivation, one paid run, record application without another run, applied and identical replay, wrong task/record/finding/project/head/actor, private context, forged control input and missing capability. Existing AREV and review-ledger tests are the ordinary-review compatibility gate.

The draft provider fixtures are evidence for the host boundary only. Integrated success requires a published agent-review release with the compatible contract and a separate full handoff check at that published version. Until then, report simulated and integrated results separately and keep the integrated result unverified.
