---
id: adapters
type: module
title: Native Adapters and Spawned Agents
status: draft
parent: agent-hub-architecture
paths:
  - src/adapters/**
  - src/pi/**
  - src/hub/pi-continuation-recovery.ts
  - src/hub/peers.ts
  - src/hub/permission-mode.ts
  - src/hub/tool-refusal.ts
  - src/hub/child-process.ts
  - src/hub/turn-attribution.ts
  - src/hub/lifecycle.ts
  - src/hub/start-mode.ts
  - src/hub/terminal-open.ts
  - src/memory/capture.ts
  - src/hub/native-hook-launch.ts
  - src/hub/peer-catalog.ts
  - src/cli/configured-acp-entry.ts
  - src/cli/agy-mcp.ts
  - src/cli/kimi-mcp.ts
  - src/cli/jcode-mcp.ts
  - scripts/benchmarks/teardown.ts
  - src/hub/action-enforce.ts
  - src/hub/read-only-shell.ts
  - src/hub/read-only-shell-proof.ts
  - src/hub/operational-authority.ts
  - src/hub/permission-payload.ts
  - src/hub/claude-shell-wrapper.ts
  - src/hub/task-shell-command.ts
  - src/hub/task-shell-default.ts
  - src/hub/task-shell-proof.ts
  - src/hub/task-shell-sandbox.ts
  - src/cli/claude-shell-wrapper.ts
covers: [adapters]
tags: [agent-hub, dogfood]
verified-against: 8592cad91d0d18272112ee57559d8e94d9fff1d5
---

# Native Adapters and Spawned Agents

This module records how vendor protocols meet the hub. For operational rules see the [adapter](../agent-notes/adapters.md), [daemon](../agent-notes/daemon.md), [local-worker](../agent-notes/local-worker.md), and [model](../agent-notes/models.md) notes, and the [new-adapter guide](../adding-an-ai-tool.md).

## Registry and host boundary

Each peer kind is described by an `AdapterDefinition` in the registry. Per-kind launch, protocol, and permission details stay with that definition; the daemon consumes registry fields rather than spreading vendor-name branches through policy. `PeerAdapter` is the runtime interface for delivery, turn state, permission acknowledgement, lifecycle, and optional host evidence. The host owns identity, admission, audits, task role checks, and effects; an adapter reports facts but cannot certify its own authority. This keeps a new transport from changing common policy accidentally ([#451](https://github.com/STAIxBWLB/agent-hub/issues/451), [#625](https://github.com/STAIxBWLB/agent-hub/issues/625)).

Optional ports have explicit meaning: absent keeps the generic path, while present-but-unknown refuses where the port gates a safety decision. Native evidence stays with the party that can observe it: the daemon retains host launch and socket-generation records, while a protocol adapter retains in-protocol evidence such as a thread's native sandbox or approval state. This prevents a configured adapter from asserting proof it does not possess ([#625](https://github.com/STAIxBWLB/agent-hub/issues/625)).

Adapters translate different interaction surfaces without changing the peer's task identity. Claude's plugin channel connects through MCP and the hub control service; Codex is proxied through app-server; ACP peers share an ACP transport; Pi uses its extension bridge. Kimi defaults to a pull-only TUI, with headless ACP as a separate selected form under the same peer id. The TUI does not inherit headless push, session, or recovery behavior. Keeping forms distinct lets the hub preserve the native user interaction model while enforcing one role and delivery policy ([#316](https://github.com/STAIxBWLB/agent-hub/issues/316), [#625](https://github.com/STAIxBWLB/agent-hub/issues/625)).

## Exact instructed CLI authority

In a configured conductor's session, the daemon handles [task role changes and escalation](task-board.md#instructed-task-decisions-2252) directly under the calling peer's identity. Only the confirmed exact command can select a planner, unassign or escalate through this path. An agent-selected owner or reviewer assignment uses the existing intent allowance. Both routes recheck live authority and bind the task and operands through the write. In other managed sessions, previously supported assignment and unassignment use the installed CLI under the person's independently verified instruction. A conductor change during either path invalidates the instruction.

A managed Claude session may request one exact command from a confirmed instruction receipt. The daemon derives the command from the session transcript, never from the tools client's request. It admits only explicitly classified console or conductor forms outside the closed trust, permission, machine-local path, irreversible deletion, release, identity and PII classes. Unknown forms stay closed. Exact mode consumes the receipt before execution; Stop, expiry, a session replacement, privacy changes or loss of managed-launch proof revoke an in-flight operation.

Exact project goal instructions (#2321) run within the daemon. They never delegate a goal write to the CLI child. The [goal rules](../memory.md#long-term-task-integration) apply under the live receipt and the configured conductor's identity.

For a reviewed stamp (#2253), the unique configured conductor's exact receipt
binds the digest and ordered targets. The installed child uses one inherited
channel for admission and commit. The daemon uses only the receipt's targets in
its own worktree. It checks the current plan, the still-live session and role,
and all reviewed bytes in one synchronous operation before writing. A retry
needs a fresh instruction and a matching result. Neither a terminal flag nor an
agent-selected intent can authorize this operation.

A person can type an exact task cancellation or label for another owner's work in the configured conductor's managed session (#2252). The daemon takes all arguments from the transcript, screens cancellation text, consumes one receipt and writes as the conductor. The agent cannot select these operations in intent mode. Native task cancellation and label checks keep their separate permissions.

The exact list includes a no-manifest task claim verdict with a task id, slot and closed verdict value. The confirmed command supplies all three. With a configured conductor, the daemon consumes the exact receipt once and uses the conductor's identity directly. In a project without a conductor the installed child still executes the confirmed command. File-backed claim verdicts and extra model metadata remain closed.

Exact backlog creation accepts only the title typed by the person in the confirmed command. Exact study approval names an existing campaign and revision; its created content comes from the public board contract. The daemon screens the instruction, operands and any study contract before the effect and rechecks the receipt and referenced state. The screen is not declassification: agent-authored public text remains closed.

Exact `backlog pin` and `pull-ready` use the person-typed reason after screening the confirmed instruction and operands. The board rechecks instruction authority after its own asynchronous screen and records the receipt in planning history. Exact `title` is restricted to a named hub-local session: the confirmed command, operands and previous title are screened, the receipt and previous title are checked at the local write, and the result supplies the person-run undo. Unnamed sessions and native Pi title writes stay closed; their undo or revocation fence is not proven. `backlog plan` stays closed because its JSON fields require quotes refused by the exact tokenizer.

In intent mode the tools client selects a command, and the daemon admits only the closed intent forms against that session's confirmed receipt. The receipt admits at most ten operations; a person verdict also requires its literal item id in the person's confirmed prompt, and a task claim verdict requires both task id and slot. Person verdicts are an explicit exception to reversibility and have no undo. An operation is reserved before execution and Stop, expiry, session replacement, privacy changes or loss of launch proof revoke its in-flight authority. Spending settings and the same dangerous classes remain closed. Fresh mode witnesses default to intent; retained off and exact witnesses keep their values.

For an instructed task review in a project with a conductor, only the configured conductor's managed session may act. This form consumes a fresh receipt once. The confirmed intent must name the task ID, one verdict (`approved` or `changes_requested`) and the full commit selected with `--head`. The daemon calls the existing task review writer as that peer and rechecks the receipt after PR readback. See [instructed task decisions](task-board.md#instructed-task-decisions-2252).

Intent does not admit role settings, which are trust settings, or file-backed claim verdicts. Intent task creation, splitting, study approval and free-text forms remain deferred pending a person-approved declassification design. Exact backlog split remains closed because the exact tokenizer rejects the quotes required by its JSON operand. The generic instructed child and agent-selected intent cannot create or sync a cross-project handoff. For an exact person-typed handoff the origin daemon directly checks the conductor, session, one-use receipt, registered targets and privacy through dispatch (#2252). The target owns work already sent and cannot observe later revocation. Roadmap settlement is admitted for `roadmap state <id> done|dropped` only (#1622 family 4): the milestone id must be written literally in the person's prompt, exact mode admits the same form, and the history entry records the instructed provenance (`docs/design/roadmap.md`). Other roadmap states stay with the person. #2254 similarly admits one import form in exact mode alone, `roadmap import-github --apply` with an optional `--json` and a literal `--repo <owner>/<name>`; intent refuses it because the milestones it creates are GitHub's, not ids the person's prompt names, and its created and linked history entries carry the same provenance. Only the configured conductor may run that applying form, re-checked before each step, so a peer without the role or a roles block naming no single conductor is refused. The listing form writes nothing and needs no instruction.

The daemon starts its own captured installed CLI using Bun IPC and routes that child's messages through the existing control handler with host-owned receipt and peer provenance. The child never opens a WebSocket. A runtime in any checkout, project root or peer write root is refused. Same-user debugging, socket duplication, or modification of the installed package remains outside this proof.

## Qwen deny input fence (#888)

A successfully appended `allowed: false` has a known delivery disposition, but
no native completion ACK. The delivery remains `completed` without an answer;
the adapter stays non-ready with a host-persisted `denyPending: true` latch in
its existing state file. Persistence must succeed before the append. No BasePeer
settlement policy or other adapter's readiness behavior changes.

The denied turn's assistant/Stop, orphan Stop, result, approval response and
elapsed silence cannot release the latch. Release requires either a newly
observed same-session personal USER followed by that personal turn's normal
`end_turn` assistant and `message_stop`, with uninterrupted generation and verified
owner identity, or a verified fresh launch generation with native session/version
and a new verified owner. The event-file byte watermark uses raw newline offsets
to exclude pre-deny frames. A recovery USER must begin wholly at or after the
deny/adoption EOF boundary; finishing an older partial line never qualifies.
Malformed, invalid UTF8, oversized or unsupported
evidence invalidates unfinished proof; control/tool frames cannot preserve a
candidate final assistant for a later orphan Stop. A failed persisted clear
restores the latch and goes offline before advisory callbacks, with a storage
and permissions cause that remains until a successful clear, even if a logger
or notice throws.
For a fenced fresh launch, a host process-table baseline must positively show
no existing process naming the exact input path before any rotation, truncation
or launch preparation. An unknown table or unverified existing root leaves
those files unchanged and produces no launcher; a missing saved owner is never
evidence of absence. Ordinary trusted-owner adoption retains its prior behavior.
The fenced path also requires a positively verified empty event file before
input truncation or launch preparation. Failed event rotation or empty-file
verification leaves input unchanged and produces no launcher; old session_start
bytes cannot bind a later owner as fresh generation proof.
Detach, changed file/session/owner and adoption invalidate an unfinished personal
proof; restored buffered frames cannot supply a new personal USER. Same-generation
readability and replayed session_start never supply fresh launch proof.
Every fenced reattachment moves the watermark to restored EOF, including when
the inode is unchanged. A buffered partial USER completed after reattachment is
also excluded. Use a plain, tool-free clearing prompt and wait for its final
Stop: tool/control activity can invalidate the pending final-assistant candidate;
recovery through a tool-assisted turn is not promised.
Fenced personal and fresh-generation recovery only mark a RAM completion
candidate; neither the parser nor the owner monitor reopens input. Release waits
until the whole observed read frontier has been processed, no partial/discarded frame
remains, fresh FD EOF equals the consumed offset, the named file still matches
that FD, and owner/session/generation remain current. A later USER/tool/control
or lost frame invalidates or replaces the candidate before release. This proves
only the observed frontier: a future personal input after the final observation
would require an explicit serialized native idle ACK for an atomic guarantee,
which this protocol does not provide.
Fresh candidates bind the actual new launch generation, verified empty source,
first accepted session header and new owner. A replayed header cannot reset
activity or manufacture fresh idle proof after a later USER/tool/control frame.

`QWEN_DENY_QUIESCENCE_MS` is a 30 s operational wait. Expiry reports offline,
keeps the latch and queued messages unsubmitted, and directs the person to their
terminal or `ahub qwen --mode tui`. Passive recovery remains possible after expiry.
General adoption of an unknown running turn outside this latch retains its prior
ceiling. These source/fake controls do not qualify a new native completion signal.

Every append writes one complete UTF8 Buffer once and checks its byte count.
A short count or writer exception retains the delivery as `needs_review` and
goes offline without retrying a remainder. Errors after the writer call,
including close failure after a full byte count, retain the same uncertainty.
A non-newline input tail, checked
before append and attachment/readback, likewise fences input. Personal completion
cannot reopen this file: a verified fresh generation must start with fresh input.
The live ambiguous-write latch is RAM-only; after a crash the actual tail is the
guard. A torn prefix that happens to end with newline remains undetected. The
upgrade path if that failure is observed is a durable per-write intent record,
not a synthetic native ACK or an automatic remainder write.

## Channel attachment evidence (#1171)

For a Claude relay, the hub checks the same direct parent before and after reading its command. The [MCP endpoint](../specs/mcp-endpoint.md#channel-pushes-and-the-buffer-t2b) defines the single-PID reads, retry budget and failure logging (#2593).

The Claude plugin's inherited launcher marker is insufficient to enable push. In the inspected Claude Code 2.1.318 client path, MCP initialization advertises no usable channel opt-in; the plugin's server capability is not client evidence. The fallback checks the direct parent's bounded process row for the existing launcher's exact leading development-channel flag and supported target. Unknown, malformed, truncated or changed-parent evidence, print/background forms and repeated flags keep the plugin tools-only, with messages waiting for `hub_inbox`. The check does not walk ancestors or treat the marker as an authorization token.

The flattened process row is a conservative launch observation, not authentication or proof of registration or model consumption. Unsupported invocation layouts remain pull-only. An attached peer's status reports its mode and a closed evidence label without command text. Evidence belongs to that socket's attachment and is omitted when no current attachment exists. Older clients that omit the optional evidence field retain their prior behavior and report `unreported`; no control protocol version changes. The separate delivery-settlement contract handles an accepted notification that remains unconfirmed. The [investigation report](../verification/2026-11-04-1171-channel-client-evidence.md) distinguishes static client inspection, passive process observation and synthetic fixtures.

## Hub check at an agent's start (#1798 T3)

Every `ahub <agent>` TUI wrapper (claude, codex, kimi, jcode, pi, qwen, agy; not `local`, not a hub-started headless path, not `--print-command` or `--dry-run`) prints a short `Hub check` to stderr, only when stderr is a terminal (`process.stderr.isTTY === true`, checked in `printLaunchCheck` and again in the Claude `beforeSpawn` callback, which then makes no connection; with stderr redirected `ahub status` shows the same state), before it execs or spawns the agent, from the `hubCheck` the daemon returned in the status read the wrapper already makes for this launch. The Claude TUI path has none, so it makes one connection attempt at the spawn boundary (`runClaudeLaunch`'s `beforeSpawn`, through the entry context's `connectOnce`): no retry, no instance check, one 3-second deadline for connect and request, and a late connection is closed with no request sent. The agent has not started, so the line is neutral, never a mark: `<agent>: starting, expected link <push|pull>, <n> queued` (or `queue unknown` with no row) and `ahub status` to check again after it starts. The expected link comes from the row, else from `expectedHubLink` for the wrapper's definition and form. A row that is not offline adds `state before this launch: <state>` with its cause, without its mark or next step, and never claims that an earlier session is still attached. The only warning is a check that could not be read, or a snapshot with no `hubCheck`, with `ahub status` as its next step; it never blocks the launch. Every printed line is cleaned (`plain` from `warn-line.ts`, line breaks replaced by a space).

| Agent | Before launch | Inside the session |
|---|---|---|
| Claude | wrapper line | `SessionStart` entry (startup and resume only), verified for this session through the daemon's `thisLaunch` display hint |
| Codex, jcode, Pi, Qwen | wrapper line (TUI launches only) | none |
| Kimi | wrapper line | none: our managed plugin registers no `SessionStart` event (`src/cli/kimi-plugin.ts`), and no user-visible start output is confirmed |
| agy | wrapper line | none the person reads: `SessionStart` and `PreInvocation` add a nested `systemMessage` step for the model and `PreToolUse` can return a `deny`/`force_ask` policy decision, but the output visible to the person and how often it fires are not confirmed, so only the wrapper shows the check |

Claude's session-start entry is opt-in (`FactsHook.startCheck`, set only by the interactive `ahub claude` entry and its preview) and is its own command: the same `facts-hook.ts` run with `AGENTHUB_HOOK_PURPOSE='start-check'`, which only that exact value selects before `factsHook` is called and which never falls through to it. It sends no `facts` or `native_facts` request, records no native session or turn and turns on no idle, facts or sweep behavior. Where the observation entry also fires on `SessionStart`, the check is a second, separate entry. Its total time (process start included) stays clearly below the entry's 5-second timeout, a read failure or timeout prints a warning payload with its next step and exits 0 with a valid document, and an unanswered check is never shown as OK. `clear` and `compact` print nothing. Its lines are cleaned before they are joined.

The daemon answers one optional boolean on the existing plain `status` request, `thisLaunch`, only to a tools connection that acts as its own named Claude channel peer (not a minted session, not a hub-owned child) and carries a non-empty launch id. It is true only if that peer is attached and its current socket (not a standby) holds the same launch id, and false otherwise; everyone else gets no field. It is computed per request, never cached, never part of `hubCheck` or the status file, and the launch id is never returned or logged. It is a display hint: anyone who holds the control token can send any launch id, so it never decides admission, routing, delivery or permissions. The hook shows OK only when `thisLaunch` is true and its `hubCheck` row is OK in the same reply; false re-reads within the bound and then shows `pending`; a missing field (an older hub) reads `this session's link could not be verified`.

Unmet on purpose: AC4's in-session check inside Kimi and inside agy. #1798 stays open.

## Person takeover of a channel peer (#1174)

An opted-in channel process may retain a live, non-owning standby connection when
a current session holds the peer. The adapter keeps a bounded standby registry;
status exposes only its server-generated connection id, reported PID when present,
and arrival time. These values are display metadata, never native session ids,
launch/isolation evidence or caller authority. Every standby peer operation is
refused centrally until that exact socket owns the attachment.

The person's `peer_takeover` control request, used by `ahub peer takeover <peer>`
and the console, selects an explicit live standby id or the oldest eligible one.
The host checks person authority, current membership and lifecycle fences before
detaching the old ownership; the selected claim/preface reuses normal admission
and generation checks. A `requested` result means attachment is pending, not
completed. Socket detachment never stops the native process, grants no delivery
receipt and replays no work. Unconfirmed deliveries keep ordinary settlement.

The old plugin reports a fixed person-detachment cause and stops reconnecting.
A legacy plugin receives an already-terminal refusal so it cannot undo the
handover, but may report its older generic admission message until upgraded.
Older daemons retain their existing close-and-retry standby behavior. An ordinary
owner departure may release an eligible standby through normal claim admission;
a standby never evicts a live owner without the person's takeover operation.

The detailed status the console reads also names the current owner (#1310), so it is never
inferred from standby rows, process start times or attach order. `ownerAttachment` holds the
current socket's bounded `ownerPid` when it reported one, `attachedAt` (when the asynchronous
attach completed, not the earlier hello), and `nativeSessionId` only after the host bound a native
session through its verified native-facts path and only when it is a short plain token. It is
absent while a newer hello is claiming, while offline, and after a detach, roster removal or stop,
and a new attach replaces every field in one step, so a previous owner's pid, time or native
session never sits beside the new socket. It is display metadata, never authentication, delivery,
takeover or permission evidence. It carries no environment, argv, cwd, credential, prompt, title
or text, adds no event, log or memory payload, and is withheld from `status.json` and every
non-console reader. The field is additive and optional; no control protocol version changes.

Status `peerVersions` says, per peer, which agent-hub code that peer has loaded (#1385). It sits
beside `peers`, as `roleInfo` does, so the legacy peer row keeps its shape (#295). The optional
`hubClient` port belongs to an adapter whose agent-hub code runs in another process (the Claude
channel's `WsPeer`); an adapter without it runs inside the daemon and reports
`ahub: { runs: "daemon", version }`. With the port, the entry reports `runs: "client"` and the version
the attached socket's hello sent as `clientVersion`, `unreported` for a hello without one, and no
`ahub` field while nothing is attached. `ahubTools` lists the sorted distinct versions the peer's
open `tools` connections reported. The daemon keeps a reported version only when it is a plain
semver of at most 64 characters (`displayVersion`, `src/version.ts`); anything else is unreported.
The fields are display only, never compatibility, admission or protocol evidence, and are
additive: an older daemon ignores `clientVersion`, and an older console ignores both fields.

## Accepted channel delivery settlement (#1172)

Only an attached push channel opts into explicit disposition of its own accepted delivery. An `accepted` receipt acknowledges that the notification was accepted by the channel transport; it is not a native handling or task-completion signal. The host reads `bus.accepted_settle_ms` from accepted configuration on its existing maintenance sweep, defaulting to ten minutes. A row that remains unconfirmed becomes `needs_review` with no replay. `hub_inbox` returns bounded id/revision metadata for the channel's accepted and held rows, including when an accepted push prevents the pull itself. The plugin renders that metadata and avoids both an empty-inbox claim and polling advice while there is an actionable row. Important, task and review timeouts produce one durable status-kind, status-priority conductor message containing ids only when the existing `conductor.feed` policy is on; `feed: off` remains an opt-out. Pull-only sessions do not gain the explicit accepted-disposition port.

The channel's `hub_inbox` also renders the authenticated caller's bounded public held-body view (#1328 AC6), labelled read-only and uncertain. It occupies a separate MCP text content block, preserving the first block for queued/local messages, notices and existing held hints. It does not confirm, retry or resolve the earlier attempt. Malformed or unavailable additive held data produces a fixed warning while preserving normal pulled text, local failed-push messages and queue counts. A foreign peer argument grants no access; other-peer inspection remains with the person or configured conductor through queue diagnostics. Current privacy and owned task/session fences are checked by the daemon before exposure.

## Permissions, execution, and process ownership

Permission modes control whether native actions prompt; they do not widen a sandbox or path grant. The local worker's file tools use path guards, and its command tools run through the host's OS sandbox. Vendor-native tools use their vendor/runtime permission and isolation boundaries; the hub does not claim to confine every ACP or TUI tool. This distinction prevents an approval-mode setting from being mistaken for filesystem or network confinement ([#242](https://github.com/STAIxBWLB/agent-hub/issues/242), [#39](https://github.com/STAIxBWLB/agent-hub/issues/39), [#270](https://github.com/STAIxBWLB/agent-hub/issues/270)).

Status carries a turn's own clocks and names what it observed rather than what it assumed (#2274). The reply states when the turn started, the last activity this daemon observed for it, the oldest message it has not taken, and the oldest unexpired approval request. They are observations, not progress. Activity is keyed to the turn that produced it, so a new turn, a reconnect or a late event cannot inherit the previous turn's row and an unobserved turn reads as unknown rather than as silence; the peer reports its own busy-stretch count with each observation, and one that names a stretch other than the open turn's is dropped rather than bound to the turn open at receipt. Watch renders these facts from that single status reply and subscribes to nothing else, so neither view approves a tool, starts a process, mutates a delivery or changes a mode, and elapsed time alone is never treated as evidence of a stall.

When the hub starts a child, the host constructs its environment, binds its launch and generation, and owns its process-group lifecycle. Stop and recovery require current evidence for the process actually started; a PID, adapter label, successful start call, or stale session record is not enough. This keeps teardown from signaling a person's unrelated process and prevents a late native callback from acquiring a replaced session's authority ([#115](https://github.com/STAIxBWLB/agent-hub/issues/115), [#625](https://github.com/STAIxBWLB/agent-hub/issues/625)).

Per-turn print children and local/Pi sandbox tools may receive the host's task ID and trigger as environment hints (#1516). A research attempt ID is set only when the host knows the `ra-<12 hex>` identity for that turn; dispatch currently has no persisted attempt link. Missing, invalid, ambiguous or private cloud task context leaves the corresponding value unset. The host removes inherited or configured values before setting its own. These hints confer no identity or authority, and long-lived session environments do not gain per-turn values.

For accounting (#1732), the local worker, Pi and print adapters expose a validated task through `PeerAdapter.launchHintTask` when they enter `busy`. The daemon snapshots attribution at that transition. Pi, the local worker and print reviewers derive the hint from the original delivery, so a unique delivery task wins as `delivery`. Only the Claude implementer can currently record `launch_env`. Its host can supply a validated chat task when the original delivery contains no task reference. Later tool calls cannot change the snapshot, and leaving `busy` clears the hint.

Fresh Kimi reviews keep the complete synchronous isolation fence before spawn and
at verdict/task-MCP authority boundaries. Periodic full checks use one review-owned
worker with expected paths and fingerprints, no serialized task text or inherited
environment, and boolean replies. A serialized 100 ms absolute cadence coalesces
missed ticks without overlapping checks or adding a fixed delay after a slow check.
Worker results cannot grant or restore authority. Revocation fences the exact
child/review sequence; worker termination and join precede private-profile removal
and confirmed input cleanup, including failed native teardown. An unconfirmed join
retains ownership and the profile for an explicit stop retry ([#1284](https://github.com/STAIxBWLB/agent-hub/issues/1284)).

Permission decisions are bound to the authenticated caller and current session. A hub CLI call inside an agent session acts as that peer, not as the person; role and task checks still apply at each tool boundary. Permission modes are person-controlled, and a conductor role does not grant them. This avoids turning a received message into user consent ([#193](https://github.com/STAIxBWLB/agent-hub/issues/193), [#242](https://github.com/STAIxBWLB/agent-hub/issues/242)).

## Project-owned Jcode home (#2293)

Init, daemon start and upgrade after recovery release prepare the base Jcode peer's project home. The hub copies only allowed MCP entries and provider/model defaults, installs skills and checks the separate login through bounded Jcode status. It never inspects or transfers credentials. An explicit other home, named instances and the local opt-out keep their settings.

Provisioning, idle preflight and first launch use the same provider resolver. Launch options take precedence over `jcode_cmd`, then the project home's saved default. A profile or unknown provider keeps the previous home. The [provider mapping evidence](../verification/2026-12-18-jcode-home.md#launch-provider-resolution) identifies which login each built-in requires.

The switch stages the local home only after readiness. Before stopping a headless owner, the hub rechecks the command, version, login and MCP prerequisites for the handoff. After the asynchronous checks the same owner must still be idle with no delivery in flight. A successful TUI start or waiting launch poll protects that owner until the waiting console disconnects. With multiple waiters the switch waits for the last one to close. Once a launch has served a TUI, only an independently requested restart can move it. Disabling automatic switching cancels a pending move. A failed first launch rolls back before starting the previous home. If the guarded file update fails, the daemon restores the previous home in memory and leaves the local file untouched. A new init or daemon start is required to retry the switch.

If stopping the working owner or cleaning up a failed launch leaves exit unconfirmed, Jcode stays stopped. The daemon retains that owner, blocks competing starts and holds deliveries while checking only that owner's exit. After confirmation of exit during a switch it restores the previous setting, starts the previous home under the same fence and drains the queue once. After an ordinary failed start it releases the fence and leaves the peer stopped with deliveries queued until a successful start. Doctor and status show the reason and the guarded headless start command.

## Confined guidance probe lifecycle (#1226 T2)

The host-only `LocalPeer.runProbe` / `stopProbe` path reuses the local model/tool
loop on a fresh private peer that never joins Bus or ordinary recovery. Ordinary
`deliver` retains its existing behavior. Probe purpose suppresses ordinary
capture, history, messaging, titles, route/usage/progress observers and learning;
private correlated admissions and usage records remain separate. Stop closes
new admissions and joins the actual run and owned cleanup before claiming
quiescence. Unknown work retains its handle and hold.

The [guidance probe contract](guidance-probes.md#t2-confined-adapter-contract)
owns the complete-request binding, role input matrix, fixed model, resource
reservations, path guards and verified deny-only sandbox. Its v1 tool capability
is read/write/edit only. No arbitrary subprocess, hub, memory, package or network
tool is available. The daemon wires the adapter only for the exact content ID selected for the live worker pilot at startup. Fake-model checks and the model-free macOS boundary canary exercise their own boundaries. The pilot admission and receipt rules are in [Guidance probes](guidance-probes.md#conductor-selected-live-worker-pilot).

## Model, account, and memory boundaries

Subscription-based native CLIs keep their own account authentication; those credentials are not pooled through the hub. Hub-owned inference, including internal summaries and local-worker model calls, uses the in-process model route and OmniRoute provider boundary. Prompt text may inform configured routing, but it cannot grant credential access or replace host routing policy. The optional local-worker adec consumer (#554) releases only bounded host-screened evidence, after campus/privacy and observer admission; native account, TUI, reviewer and task-assignment authority are unchanged. The decision route defaults off. Shadow preserves the gateway model, effort and conversation. A person can enable enforce on a decision route in `.agenthub/routing.toml`. The hub sends a validated, non-abstaining alias and its `reasoning_effort` through the existing gateway. Abstention, timeout, failure or a pair outside the candidates uses `constraints.current`. An explicit live model override bypasses the decision service. Current board and turn privacy and observer authority fence the optional request across waits, the proposal before telemetry, and enforced execution before transport. The hub refuses a stale turn if authority changes. Native turn and spawn effort handling is unchanged. This separates native subscription identity from hub service credentials ([#553](https://github.com/STAIxBWLB/agent-hub/issues/553)).

R2 uses that same separation for `plan_execute` phase and `advisor`/`escalation`
judge model/effort suggestions. The hub retains phase transitions, judge
triggers and verdicts, escalation confirmation and actual fallback execution;
the service has no authority over native account identity, peer assignment or
provider calls. A `decisionTarget: "judge"` event is bounded metadata, not a
served-model or usage record.

The PII screen is distinct from ordinary optional inference. It may use an on-device model; a gateway screen requires positive on-campus admission and `onCampusOnly`. If no allowed path returns a closed `clear` or PII verdict before the deadline, the result is unknown and handled as private. This keeps network and model uncertainty from becoming a disclosure ([#198](https://github.com/STAIxBWLB/agent-hub/issues/198)).

Runtime memory capture and recall use the in-process `@staix/agent-mem` package, screened and invoked by host integration. claude-mem is off by default and import-only; there is no worker HTTP or model-summary path in the runtime. This avoids a parallel capture route with different privacy checks ([#752](https://github.com/STAIxBWLB/agent-hub/issues/752), [agent-mem#13](https://github.com/STAIxBWLB/agent-mem/issues/13)).

## Codex quota observation (#1440)

Codex reads `account/rateLimits/read` through its current authenticated TUI link
using hidden negative request IDs. Normal cadence remains `usagePollMs` (ten
minutes by default). While the canonical Budget account has an open pause,
Budget's observational subscription re-arms the adapter at the fixed 60-second
cadence. The subscription and all usage timers/requests are revoked on detach,
stop or input replacement; a late callback cannot poll or retime a new link.
The adapter never redeems a credit or resumes a peer. Budget.evaluate retains
its existing native-window/reset-time resume path and manual pause boundaries.

The native-to-host callback contains only window fields and a separate allowlist
of account diagnostics: reset-credit count, proven earliest expiry, expiry-known
flag, ordinaryUsageAllowed, hasCredits and unlimited. Native balances, account
identifiers, credit identifiers, titles and descriptions are discarded at that
boundary. `availableCount` is authoritative; the detail list can be capped, so a
partial or unavailable list leaves global earliest expiry unknown. Nullable or
malformed Boolean fields remain unknown, preserving explicit false values.

Diagnostics are timestamped RAM-only data keyed by the existing canonical hub
account. Paused-account budget text/JSON shows their freshness and permitted
fields. A fresh snapshot reporting ordinary usage unavailable and paid credits
available labels that turns would use paid credits; no financial flag changes
quota admission, pause or resume. A restart leaves these diagnostics unknown
until another native read. Older clients may omit the additive accountUsage
projection. Native/account effectiveness remains separate from fake-clock and
fake app-server fixtures.

## Quota ports (#1806)

`PeerAdapter.compareQuotaHome` (a synchronous comparison of two members' quota homes before and at the save of an explicit renewal) and `PeerAdapter.readQuotaNow` (an immediate quota read after the renewal is saved) are optional ports. Only fixed builtin definitions may provide either; the hub checks definition identity before it reads either member. The behavior is in the #1806 text of [docs/specs/2026-09-19-agent-hub-design.md](../specs/2026-09-19-agent-hub-design.md) ("Budget relay") and is not repeated here.

## Observed turn model (#1402)

An optional `PeerAdapter.onActivity` callback reports a closed category for the
current native tool start. Codex, the ACP family and the local worker classify
only the native item or tool kind and configured server identity. The bus binds
the callback to the current owner and clears it on lifecycle transitions. The
daemon suppresses private and PII activity and exposes the remaining row only
on explicit live console status. Events, snapshots and prompts never carry it.

An adapter may implement `PeerAdapter.observedModel()`: the model its native surface reported for the turn that just ended, as `{ model, evidence }`. The daemon reads it once, when it writes the peer's `turn_end`, and passes it through `turnModelFields`: the event carries `model` (the id exactly as reported, through `safeModelLabel`) and `modelEvidence` (`served`, `session` or `configured`, strongest first) or neither. A label `safeModelLabel` refuses is dropped whole, never truncated, and an alias (`opus`, `default`) is never expanded. An adapter that reports nothing, or throws, records nothing: unknown stays unknown. Codex and Claude print (#1402 T2), ACP peers (#1402 T3), Pi and Antigravity (#1402 T4) all report model evidence. Codex: the model in the `thread/start` or `thread/resume` reply, or the model the hub or the TUI started a turn with once Codex accepted it, is `session`; a `model/rerouted` notification names the model it moved the running turn to, `served` for that turn only. Neither reply nor `turn/start` carries a per-response model, so Codex is never `served` unless it said so (schema of codex-cli 0.167.2). Claude print (reviewer and implementer): the `modelUsage` keys of the `result` row are `served`; several keys name the one with strictly more usage tokens, and a tie or a breakdown with no counts names none (`src/adapters/print-result-model.ts`). Claude channel and TUI sessions are unchanged (their transcript usage already carries `servedModel`). research builds `ownerModels` from the owner's turns only (`docs/research.md`).

ACP peers (Qwen, Jcode, headless Kimi; #1402 T3) report the session's current model as `session` evidence, whatever the override policy (`src/adapters/acp-session-model.ts`). The id is read from `models.currentModelId` or the `model` select's `currentValue` of the `session/new` or `session/load` result, and moved by `current_model_update`, `config_option_update` and Qwen's `session/model-update` notices for the current session only. It is the value when the turn's prompt was sent, read once at the turn end, so a change that arrives mid-turn belongs to the next one. Qwen's `id(openai)` wire id goes through its receipt codec; an id `safeModelLabel` refuses, the placeholder `unknown` or an absent field names no model. This is the agent's own current model, not a per-response one, so it is never `served`.

Pi and Antigravity (#1402 T4). A headless Pi reads `get_state` when a turn starts: `data.model.id` is `session` evidence (`src/adapters/pi-state-model.ts`); Pi 1.5.2 reports the placeholder id `unknown` when no model is selected, which names none. The model the hub set with `set_model` that Pi acknowledged is `configured` and only used when `get_state` names none. The Pi TUI snapshot (`get_session_state`) carries no model, so a TUI Pi reports only a `configured` one. Antigravity's hook payloads carry `modelName` (verified in the 1.4.3 to 1.5.3 receipts); `decodeAgyHook` keeps it as `NativeFactsInput.model` through `safeModelLabel`, and the daemon holds the latest one per peer and uses it, as `session` evidence, for the turn that ends next, dropping it when the peer goes offline. The Antigravity transcript rows the usage reader parses carry no model, so the hook is the only source. An alias such as `default` is kept as reported, never expanded.

## Person-owned live model selection (#1317)

A person may store a per-peer model override in `hub.db` with `ahub model set`,
clear it with `ahub model clear`, or inspect it with `ahub model list`. The CLI
uses the settings command's identity boundary, but all model subcommands are
person-only, including list. Dashboard changes use the existing person settings
session and preview/confirm flow. No hub tool, conductor role or agent shell
receives this authority. Provider, account, native home and executable changes
remain on their existing machine-local configuration paths.

The host stores desired state independently of an active turn. A model selection
is captured once at the next supported turn/review boundary and stays unchanged
through steering and local tool rounds. Captured application callbacks bind the
exact adapter owner and turn; they cannot mark a newer desired revision applied.
Two changes before a turn leave the last desired value. Status distinguishes the
effective selection, its source, a pending next-turn value and unsupported live
selection; a desired row alone is never evidence that a native model accepted it.
The precedence is override, instance model, launch model, suite model default (#2086), then native default,
where the surface already supports that source. When none of these sources has a model, status may show the last finished turn's `observed (served)` or `observed (session)` evidence. With no such observation, the model stays unknown.

Claude headless implementers select `--model` per spawned turn; codex-review
selects `-m` per isolated review spawn. Supported Codex app-server `turn/start`
requests carry `model` only for an override, alongside the existing permission
policy. Both hub-delivered and client-forwarded app-server `turn/start` paths
support it, but an explicit client model (for example the person's native
`/model` choice) wins and is never rewritten. The app-server retains a
`turn/start` model as its thread default. Clearing the hub override returns
selection to that current native default; it does not reconstruct an earlier
thread model. Native client acceptance does not certify a conflicting hub
override as applied. Raw or pull-only `WsPeer` TUI attachments remain unsupported.
When clear retains an acknowledged former override as the thread default,
status labels its source `native thread default (was override)`. A rejected
start retires its unused capture so a later start can sample a corrected choice;
an older rejection cannot retire a newer accepted or pending start.
`turn/steer` never acquires a model field. Local uses the existing direct
OmniRoute model path for an explicit override while retaining budget, campus,
observer and generation guards. Pi reuses its model-selection path at the next
turn and retains a separate baseline so clear can restore normal selection.
Existing no-override behavior and native permission/isolation proofs stay intact.

Live ACP selection requires two independent facts: the existing native admission
and an exact-version model-free setter receipt. Qwen and Jcode compatibility
admission includes the person's existing exact-version trust; Kimi headless uses
its existing native-identity admission, independently of Kimi reviewer isolation
compatibility. Only Kimi Code CLI 2.5.2 headless is currently enabled, through
`session/set_config_option` with `configId: model` and the
[model-free setter receipt](../verification/2026-11-08-kimi-252-model-setter-1317.md).
Qwen remains unavailable pending a separate setter admission. Its historical
A/B/B evidence did not retain the third request's purpose. The
[suggestions-off receipt](../verification/2026-11-11-qwen-setter-suggestions-off.md)
records ordinary A/B/A on exact 0.26.9 and 0.27.0 under isolated normal settings;
this adds candidate evidence, without enabling a production setter or qualifying
real accounts, default-on suggestions, TUI or Linux. Jcode headless A/B/A passed, but its shared-TUI turn fence
across failover remains unqualified; its production setter stays unavailable. A native TUI or external adapter cannot acquire a setter from an
advertisement or a registry label.

The host captures one selection before awaiting a setter, validates bounded
current-session model choices and owned process identity, then sends the prompt.
Setter acknowledgement and model/config notifications are not prompt admission:
only current prompt activity or successful completion acknowledges application.
An unanswered setter leaves native selection unknown and takes the peer offline
through its owned stop path. Trust revocation is rechecked before the prompt.
Clear restores the validated pre-override session baseline, with instance and
launch precedence retained; status does not expose a pending setter target as
that baseline. Unsupported no-override delivery retains its ordinary behavior;
a retained override instead refuses before a prompt until the person clears it
or starts a supported owner.

Fresh reviewer variants explicitly strip inherited model capability. Only an
explicit per-spawn capability, such as codex-review, receives a model getter;
a long-lived ACP policy never enables the reviewer print path. Unsupported
surfaces refuse a live set with a cause and `ahub restart <peer>` as the next
step, without storing a newly refused override or restarting anything.

Overrides survive daemon restart and are cleared by runtime reset. Retained
state must remain protected by recovery feature/integrity admission. Model ids
use the existing #844 bounded token rule, with no spaces or leading dash.
`model_change` records only peer, previous/new ids, person surface and a next-turn
boundary, never prompts or credentials. A future native turn id is not invented;
`appliesFrom: next_turn` and an existing `afterTurn` identify the boundary.

## Compatibility and external modules

Configured print peers (#1515) use the machine-local adapter catalog and a
whole-output version pin. Each public advisory delivery runs one child through
the owned print runner inside the read-only hub sandbox. The host caps stdout,
reports failure with a screened stderr tail, and denies task ownership and
verdict authority even when the declaration lists the `reviewer` role. A print
declaration has no MCP channel, session resume, quota reader or context reader.

Native CLI compatibility is centralized in `compat.ts`. Each gated operation asks that policy for a verified, in-contract, person-trusted, or refused result; person trust for one exact version does not skip a separate isolation or runtime proof. This lets upstream versions change without turning an untested protocol assumption into support ([#691](https://github.com/STAIxBWLB/agent-hub/issues/691)).

The `observe` gate never blocks launch or restore. A passing Kimi ACP handshake can now join the verification PR for that release ([#2473](https://github.com/STAIxBWLB/agent-hub/issues/2473)). Verification covers initialization and session creation only. Capability listing and reviewer checks remain independent. A shared PR still requires every applicable source review.

A built-in headless ACP peer receives the daemon's MCP launcher and its existing delivery-only peer environment. In the standalone build the launcher is the retained executable with the argument `mcp-server` (#2385). The single-use host shell grant uses the same supervisor protocol in both builds: the descriptor arrives on fd4, the target status returns on fd3, and the original group leader stays alive until the host settles the group.

External adapter modules are an explicit, person-owned, machine-local opt-in for the npm build. The standalone executable refuses module loading because it cannot compile and import adapter source at startup (#2385). The daemon verifies and pins the captured bundle at startup, then admits only the bounded headless ACP instance contract through host-managed launch and current-owner checks. Module code runs in the daemon trust domain; pinning is integrity evidence, not a sandbox. Modules cannot supply native reviewer engines, proof ports, permission callbacks, provider selectors, or arbitrary recovery authority. This ceiling limits what imported code can claim and prevents live reload from replacing the executable catalog ([#754](https://github.com/STAIxBWLB/agent-hub/issues/754)).

`questionWaitMs` (#1053) is the time a `hub_ask` call waits for the person before it answers `pending`. It is a fixed-builtin field like `title`: `assertNativeCapabilityScope` refuses it on a configured or external definition, and the person overrides it per kind with `questions.wait_ms.<kind>`, never the caller. MCP peers carry 45 s, Pi and the local worker 300 s, provisional until the live timeout measurements of #1053 T1.

`taskModelObservation` (#554 H4a) marks the native kinds whose task turns the hub may observe with one shadow `ahub.task-model` question; Claude, its headless implementer variant, Codex and Jcode declare it. The flag never changes a model or effort: the observation is recorded as a `route` event and the pick is not applied until H4c. It is a fixed-builtin field like `questionWaitMs`: `assertNativeCapabilityScope` refuses it on a configured or external definition.

`settle` (#1054) is the code-verified signal that ends a peer's logical run, so the hub can create a completion for a run a person started. It is a fixed-builtin field like `questionWaitMs`: `assertNativeCapabilityScope` refuses it on a configured or external definition. **Owner decision 2026-11-04 (issue #1054):** completions exist only for adapters whose signal the T1 audit verified in code. Claude's TUI (`native-stop`: the transcript-verified Stop, never a lost channel or watchdog) and headless implementer, Codex (`turn-completed`), Pi (`agent-settled`, its own event: the `agent_end` plus retry/compaction fallback is not implemented), the local worker (`route-outcome`), ACP Kimi and Jcode headless (`prompt-response`) and the Qwen TUI (`message-stop`) declare one. **Absent means no completions:** agy (its declared `native-hook` signal is not verified end to end) and phase-2 person-typed Codex turns declare none, and an unattached pull-only peer starts no run. agy joins after a live receipt verifies its Stop readback and completion row; Codex person-typed turns after an origin receipt. The settle rule, outcomes and restart reconstruction live in `src/hub/completions.ts` and `src/hub/completions-store.ts`; a run settles only when the adapter signal fired AND no queued continuation, open permission or question, owned child, running check or held delivery remains.

Kimi 2.5.2's own TUI also earns completions, but only through the `ahub kimi` launcher's ephemeral `native_hook_launch` and local plugin (#1282). The plugin record binds the launch to its owner pid and process signature. A different launch may replace it only when that owner is proven gone; an active or unknown owner, including one from another project sharing the native home, is left unchanged. Replacement and cleanup share one fail-closed lock per native home, with no automatic stale-lock deletion. If begin or setup fails, the launcher reports the cause and starts the plain TUI without completion receipts. Quiet background/final-turn re-reads back off from 250 ms to 1 s, and the 2 s Stop deadline also arms them. A hook is a candidate observation, never proof. The daemon admits only the exact `kimi-tui` compat version and binds the observation to daemon, launch, native home, native session, project and current socket generation. The transcript's `turn.prompt` supplies the origin and turn id; its final `turn.ended` supplies the outcome. `prompt.completed` and `prompt.aborted`, when present, must agree with that turn; a notification may omit both id forms, so the native notification id or turn id is the fallback identity. A blocked Stop has no final row, so it cannot settle. StopFailure needs `failed`, Interrupt stays quiet with no result, and launcher loss or daemon reconstruction creates at most one `interrupted`. Every native-person result is private because the hook path cannot prove it is public. Headless ACP keeps `prompt-response`; an unverified TUI version or a launch without these readbacks keeps the old no-completion behavior. Native background task files supply the count or an explicit unknown; work or an unreadable inventory never settles. A 250 ms re-read covers missing TaskStarted/Notification hooks without turning elapsed time into evidence. No prompt, answer, error, task command or title reaches completion rows, events, logs or memory. The exact-version receipt is `docs/verification/2026-11-08-kimi-tui-completion-1282.md`.

## Offline Pi receipt abandonment (#2247)

A pending receipt means that a tool may already have taken effect. The console can list and confirm abandonment for the built-in Pi TUI only after the adapter proves the terminal process has exited. The same owner, tool and approval checks apply to both requests. The host rejects delegated commands, missing process identity, lifecycle changes and recovery holds.

Each claim stores the registered tool name when available. The listing groups pending calls across sessions by session ID and shows counts and distinct tool names. Older and unregistered labels appear as `unknown`. A fingerprint binds the ordered selection to the current project and peer ledger. Confirmation rechecks that selection under a SQLite write transaction. It records `abandoned` and a per-session audit together, then logs the actor, time, session ID and count. No tool arguments or results enter the summary or audit.

Only `done` and `abandoned` settle a receipt. An abandoned session and call ID always return a fixed error, including after restart or a change of arguments. The action neither runs a tool nor starts Pi. History replacement still requires its own explicit request.

If the reply to a confirmation is lost, the client reports an unknown write outcome. It directs the person to inspect the pending selection and the audit before retrying. The client sends no replay key and never repeats the confirmation. A preview is read-only. A refusal received from the hub remains a refusal.

## Pi accepted-worktree dependencies (#1447 T5)

The localhost listener leg is a no-go under the two tested Seatbelt rules: neither
proved a usable listener restricted to loopback peers. Pi's network profile and
proxy environment remain unchanged. Listener tests are not claimed as Pi-local
focused checks. The opt-in `hub_check_start` runner can run permitted tests in
an isolated Linux container; that receipt is Linux evidence, not a macOS Pi
sandbox proof. The native observations and limits are recorded in
`docs/verification/2026-11-16-pi-loopback-1447.md`. Full verification stays with
CI and the remote runner.

Dependency preparation completes before the accept/self-claim reply and first
accepted-worktree use. The earlier assignment turn is metadata-only. Existing
acceptance admission runs before preparation, and ownership, acceptance identity,
session authority and privacy are rechecked after the await. Failure leaves the
task accepted and returns fixed not-prepared guidance in the accept result and
the next Pi prompt, never installer stdout or stderr.

The host snapshots install inputs from the worktree's recorded reviewed base
commit, not its writable files. Changed task inputs, missing lockfiles, malformed
manifests, install lifecycle hooks, declared trusted dependencies and installer
preload/script configuration refuse preparation. Test-only Bun preload is not an
installer preload. The fixed command is `bun install --frozen-lockfile`, using an
isolated HOME, explicit shared Bun cache and a bounded deadline. It runs in a
private host-state snapshot, then publishes root `node_modules` by same-volume
rename only to an absent target. Existing directories/symlinks, unsupported
workspace layouts and cross-device publication refuse; no module-tree copy or
script-skipping fallback is used. Temporary inputs are removed on every outcome.
Before publication a bounded, non-following walk rejects regular dependency files
with multiple hardlinks, so a peer cannot write through into the shared cache.
A hardlink-producing backend remains unprepared; it is never rewritten or copied
to bypass that refusal.

## Pi task-move ordering (#1447 T4)

A late important task notice published during Bus condensation joins the next
host turn before chat. Host turn start is the adapter's busy transition. Pi's
later asynchronous model preflight can still precede native prompt insertion;
workflow notices arriving in that window remain queued for the following host
turn. Closing it requires an explicit prepare/commit or deferred-fold protocol
with current privacy and durable ACK semantics. Its duration is not measured;
fake barriers establish only the interleaving. Former-owner done/checkpoint
refusals remain effective there.

## Pi ceiling settlement and continuation evidence (#1447)

Pi's per-turn managed tool-step default is 100 (#1447 T3), including in this
repository's tracked config, init template, omitted-option launcher and unset-env extension fallbacks.
An existing project's explicit 30 remains an override until the person edits it.
A configured ceiling still rejects the next
attempt before its tool effect. Local-worker step defaults are unchanged.

The extension's structured tool-step ceiling is evidence only for its current
native session and turn generation. The adapter retains the first valid signal
and latches whether any managed tool was unsettled when it arrived. A later
`agent_settled` with an error completes the delivery with
`ceiling steps <count>/<limit>` only when neither that latch nor a current tool,
cancellation, stop/recovery, roster/personal withdrawal, approval stop or shared
execution-budget stop makes settlement uncertain. The failure callback retains
the ceiling and reports `settledCeiling: true` for this case. It is a limit,
not success. The host may then offer its separately bounded continuation; the
adapter never replays an existing delivery or changes a previously held row.
Unsafe ceiling and ordinary error deliveries remain `needs_review`.

The host grants `pi.max_continuations` extra turns after the first safe ceiling
stop (default 2, range 0..10, sampled at peer start). The stop after the last
continuation escalates with task move reason `step_limit`, the same `ceiling`
class, steps and continuations used. Model/transport failures retain
`inference_failed` with class `model_error`. By default continuation state is scoped to the
current accepted owner binding and native session and resets on a turn without
a ceiling stop, task movement or session replacement. Every per-task effect
rechecks ownership, privacy, stop/recovery and turn identity after awaited work.
Private or uncertain turns never continue. The new prompt requests a checkpoint
and inspection of prior effects without replaying uncertain writes. Logs emit
one failure class per turn; public diagnostics are screened before clipping and
PII/private turns carry only the class.

Optional `pi.continuation_recovery` (#2507, default off) persists the count
across session changes. In both modes the host reads the acceptance at
failure and checks it again after the tool receipts drain. A change before
failure starts a new count. A change during the drain stops the handoff.
At launch the host records the native session, task identity and the operation
that a successful turn may clear.

Before calling the bus the daemon replaces the task's published rows with
a private reservation containing the new operation and envelope ids.
Known non-delivery restores those rows. On startup the delivery journal owns a matching envelope,
and an unmatched reservation stays held. No automatic retry follows a hold,
an exhausted allowance or the same ceiling without new recorded evidence.
A successful ordinary turn clears only the operation it started with, even
if the bus started that turn before publication returned. A turn that began
with a hold cannot clear the slot by acknowledging it. A delivery in
`needs_review` still reports a model error as `inference_failed` or an
unsafe ceiling as `step_limit` while Pi is online. Failure handoff respects
an explicit pause or stop and leaves the delivery held. Offline Pi can
report failure but cannot start a continuation.

For each held row the idle Pi owner receives an inspection request bound to
the task incarnation, held and current acceptances, operation and native
session. The host accepts its `hub_checkpoint` answer once, in a public turn,
only while those bindings still match. The tool ledger excludes only that
active bridge call by session and call id. Other unsettled calls or a
`needs_review` delivery block acknowledgement. An inspection turn grants no
additional allowance and the summary has no authority over effects.

Observation-only `onTurnAborted` reports explicit stop/recovery, withdrawal or
cancelled settlement once per active logical turn. These paths do not invoke
failure handoff. Internal model-error teardown retains its failure class and
suppresses a second aborted observation. Internal failure teardown and unexpected
session shutdown may hand a model/transport failure back after going offline,
while tool admission remains fenced. A later explicit stop revokes that handoff
synchronously and dominates later failure/shutdown signals. Only an actual nonerror, noncancelled
settlement calls `onTurnSuccess`, allowing the host to reset continuation state.
Numbered terminal events for a settled generation cannot be observed again or
settle a newly delivered prompt before its next native start. Legacy unnumbered
failure observations also remain once per logical turn.
These source/fake receipt checks do not establish the person-run live acceptance
leg in #1447.

## Session title slots

Only fixed Pi and local definitions opt into `title: "hub"` (#1055). Their
standalone `hub_set_title` schema is excluded from native-peer tool lists, and
the daemon independently checks the resolved definition and current owner.
An agent fills only an unnamed slot; a person's console rename replaces it.
Pi's native session name is canonical and its bridge rechecks the native name,
owner, session and generation before writing. Local keeps its name in the
worker's existing in-memory session. Both expose a separate `titleSession`
identity for display continuity; Local's native-session/provenance authority
does not change. Titles pass the current metadata/privacy screen at write and
display. No helper inference or task/Git/instance naming path is involved.

Refusals keep the `already_named`, `private` and `invalid` reason codes and
include a public `error` explaining the cause and next step. Errors identify
length, offline/owner, session/generation and confirmation failures without
copying the supplied title or private details. If a write might have landed,
the result says it may have been applied and directs the caller to inspect
`ahub status` before retrying.

An unnamed label is derived from the first positively acknowledged original,
never stored as a name. The #1055 restart-recomputation design is amended with
`session-title-inputs.json` under the daemon state directory: the journal does
not itself bind an original delivery to the recipient's native session.
Only fixed definitions declaring `titlePersistence: "native"` retain restart
bindings. This private, atomically replaced file maps each retained peer ID
to exactly three opaque IDs, `session`, `delivery` and `envelope`. It contains no source body,
session title or derived label. Only the first positive delivery acknowledgement
for a peer's current title-session can create or replace its entry;
`hub_set_title` and person rename never write it.

The file is limited to 128 peer entries and 64 KiB of serialized UTF-8,
including JSON formatting and the final newline. Each stored ID is nonempty,
at most 512 UTF-16 code units, and excludes control and format characters.
An unreadable, malformed, oversized, symlinked or multiply linked input is
ignored. Capacity or write failure leaves delivery successful and makes that
new restart binding unavailable.

Native-session bindings survive daemon stop/restart until replaced by the
first acknowledged delivery of a later session for that peer, or until the
state directory is removed. Entries for removed instances are dropped when
their removal applies. Local's session exists only in daemon memory and gets
a fresh ID each start, so its binding is not retained on disk; startup removes
legacy Local entries. A stale native-session entry grants no display value: restore
requires the same title-session ID and the original still retained in that
project's journal. A different session or pruned original yields no inherited
label. There is no separate retention of message text and no timer or automatic
replay. The derived label remains absent from disk status, events, logs,
capture and rooms.

Incoming-message labels are visible only to the console and the configured
conductor. Other status readers receive `unnamed`. A label has its own source
tag and explanation: its text comes from an incoming message and is never
attributed as speech written by the session's peer. Public-metadata screening
and private stubs still apply to authorized label viewers.

## Evidence boundary

A configured ACP adapter can open a fresh session without proving that it can resume one. A fresh-only preset receipt applies only to the tested version, leaves the preset `untested` and grants no authority. To resume, the native `session/load` response must contain a `sessionId` equal to the requested ID. A missing, empty or different ID ends startup before a prompt, a replacement session or a restored claim. The daemon can explain this failure using fixed text while keeping both IDs and native diagnostics private ([OpenCode receipt](../verification/2026-12-18-opencode-acp-2270.md), #2270).

Compatibility probes and fake transports verify source contracts, not an account login, live model turn, native permission prompt, or operating-system isolation. Those receipts remain separate because protocol inventory alone cannot prove runtime behavior ([#625](https://github.com/STAIxBWLB/agent-hub/issues/625), [#754](https://github.com/STAIxBWLB/agent-hub/issues/754)).

## Owned print input admission (#1056)

A trusted owned adapter can accept an envelope before it has chosen the actual model-input session. Reviewer print children choose a fresh isolated context per review; the Claude implementer selects a persisted task-session UUID and may replace it after verified missing-transcript evidence. Their host-only input guard runs with that final target identity before prompt data can reach the backend or native child. It persists quote-bearing provenance before exposure. A failed guard releases no prompt and retains the adapter's owned teardown rules.

Owned observer-context IDs identify the history the host controls. They do not populate `nativeSession` or grant budget, resume, permission or task authority; an unrelated title or socket identity is not a substitute. Local's observer identity belongs to its in-memory history. Retained external native sessions keep their confirmed native identity, including across a launch change. Persistent implementer input keeps the same observer identity when its task session is resumed.

A successful stdin handout may confirm ordinary-input replacement for the matching context and input token. This is metadata about handing over bytes, not native handling, task completion or a new transport ACK. Old callbacks cannot release a newer input hold. The bus journal keeps its original transport receipts separately from this actual native-input observation. A fresh reviewer context may discard its own observer receipt only after its process group is confirmed gone, its task MCP bridge is closed and launch cleanup succeeds. The host retains the turn exclusion through remaining diagnostics. Persistent implementer and retained native histories do not acquire that disposal rule.

When a quote-bearing review reaches a peer without a stable native session ID, the host commits a peer-scoped incomplete marker before handoff and keeps the observer exclusion in daemon memory. A failed marker write refuses the handoff. An ordinary input within the review's active turn is staged and cannot release that turn's final outputs; the host clears only the peer marker at the next turn boundary while that ordinary input remains current. An ordinary input in a later turn, or while no turn is active, clears only that peer marker after verified handoff when the peer has no earlier SID-specific hold or incomplete record. If any earlier positive hold or SID-specific incomplete marker exists and the current SID is unknown, ordinary input cannot release the hold; status asks the person to reconnect so the native session ID can be confirmed. A confirmed native session change clears only the peer marker, then the host checks the exact-session receipt. If the current daemon has RAM evidence of a quote handed out while unbound, it first stores a positive receipt under the newly confirmed SID. Other SID receipts remain intact. The daemon keeps the quote's admission-turn fence in RAM separately from the active turn id, which adapters may rebind. No launch, attachment, socket or runtime UUID is persisted as a substitute session ID. Positive held receipts for a known pull-only session remain sticky until a confirmed session change. Positive held receipts are expected state, not a health failure. Status reports incomplete or corrupt provenance with a bounded cause and next step; repair guidance preserves delivery and task state.

## Local review turns (#1056)

The local worker binds review observer exclusion to its actual input envelopes before awaiting model or tool work. An anchored `hub_review` submission latches that exclusion for the rest of the batch/turn, including sibling and later tool calls. While latched, `hub_remember` and `hub_task_propose` are refused before reaching the host task tools; the caller can retry them in a later ordinary turn. Such turns do not call capture, commit review messages into later model history, or put provider error text and partial model text in failure logs. A later ordinary local turn resumes ordinary history and capture without inheriting the review payload. This is distinct from the PII policy: a public review package retains ordinary task authority and does not acquire an on-campus-only model route. Vendor-native histories remain owned by their adapters; the hub's current-turn and named-parent observer provenance is described in [the bus contract](bus.md#review-observer-provenance-1056).

## Owned Record boundaries (#1320, #1549)

Only a host-owned getter supplies the imported agent-mem instruction at an admitted headless turn boundary or a verified Pi TUI hub-delivered turn boundary, after owned input and busy state exist and before the native prompt/model request. Pi TUI binding requires a current verified process and session, and keeps the same turn, owner, privacy and policy fences as headless. Multi-call local turns keep one fixed prompt. Native-client prompts, steer, Claude hooks and isolated reviewers keep their separate surfaces. A getter failure omits optional Record guidance and does not change ordinary routing. The production getter reads the public `recordsEnabled(activeHome, executionCwd)` accessor from the supported amem version range declared in `package.json`; either machine or repository false disables the optional Record path. Its boolean revision is not a privacy-policy fingerprint: current package and hub screens are rechecked separately before effects.

Model final output uses a host-only final-answer callback distinct from explicit send tools and diagnostic messages. Only normal completion can append Record rows; partial output is stripped for sharing without certifying a settled record. Capture binds immutable owner, turn, session/generation, execution cwd, profile and policy identity. Replacement, exclusion or unsafe steering revokes the frame before any later append. This grants no task, permission, native consumption or model acceptance authority.

Pi context occupancy is the last assistant prompt's input plus cache read and cache write counters against the current native model's context window, never cumulative consumption. The extension reports model and occupancy through the authenticated owner bridge; the adapter admits readings only for the current verified session and turn. Missing or invalid components remain unknown. The verified TUI session's native model is session evidence, while a configured choice without native observation remains configured evidence.


## Restoration launch diagnostics (#1426)

Recovery keeps terminal descriptors and native ownership/session proofs intact. A private per-attempt launch observation binds its nonce and peer, records only a nonzero exit and bounded screened hub diagnostic, and is consumed between readiness slices. It is failure evidence only: it cannot settle a session, waive a hold or grant startup authority. Late outcomes cannot replace another attempt. Restore receipts/status retain typed `version_refused` or `launch_exit` causes and the existing coordinator resume command; legacy receipts remain readable.

Before source commit, the verified target's compatibility assessor and current machine trust decide the configured versions of semantically version-gated restored peers. Unknown is not accepted. Fixed native definitions declare those gates; ordinary Codex does not inherit its reviewer-only gate. Cached uncommitted stages recheck mutable observations, while committed or commit-sent sources retain their recovery evidence rather than gaining a retroactive gate. Tests use fake executable/transport observations; these fixtures do not attest a live account or terminal restoration.

## Reviewer quota and owned accounting (#1446)

Native definitions admit only pinned outer refusal envelopes, returning safe window/reset metadata and no raw message. Codex exec 0.166.0 has a message-only error schema; only pinned native refusal prefixes inside outer `error`/`turn.failed` are recognized, with UNKNOWN reset. Kimi has no typed frame: the exception is a nonzero owned child with complete bounded own-stderr beginning `error: failed to run prompt: provider.` and containing `usage limit`, observed on 2.2.0 and unverified on 2.5.2. This exception always has UNKNOWN reset. Never inspect stdout/model/tool prose or wire error records. Source pointers and the diagnostic receipt are in [operations](../operations.md#reviewer-quota-accounting-and-review-caps-1446).

Reviewer quotas use canonical Budget fanout; attached account siblings remain the only native rate-limit observation source. A reviewer-only child adds no account transport and cannot prove an early reset. The wall cap samples once per child and uses the same owned teardown. Kimi usage-only reads reuse the existing session-index/wire counter in the private profile after group settlement, before cleanup. A host opaque journal intent must ACK before spawn; a complete/unknown terminal must ACK after usage read. Incomplete profiles remain held, and unmatched/unknown attempts make the account soft count unknown across restart without inventing an expiry. No native session/home/prompt/stderr leaves the owned read boundary.

The host receives admitted quota observations before task fallback, so explicit stop/cleanup failure cannot erase a hard pause. Only settlement of that owned attempt releases the handoff hold. Kimi's stderr callback remains after nonzero owned settlement; no earlier diagnostic gains authority.
