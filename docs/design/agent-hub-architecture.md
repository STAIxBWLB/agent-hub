---
id: agent-hub-architecture
type: architecture
title: Agent Hub Architecture
status: draft
parent: agent-hub
paths:
  - src/hub/startup-event-seeds.ts
  - src/hub/daemon.ts
  - src/hub/peers.ts
  - src/hub/envelope.ts
  - src/hub/tasks.ts
  - src/hub/board.ts
  - src/hub/routing.ts
  - src/hub/bus.ts
  - src/hub/delivery-journal.ts
  - src/hub/hub-tools.ts
  - src/hub/recovery-store.ts
  - src/hub/recovery-continuity.ts
  - src/adapters/registry.ts
  - src/adapters/registry-types.ts
  - src/omniroute/client.ts
  - src/models/route/runtime.ts
  - src/memory/client.ts
  - src/memory/capture-open.ts
  - src/local/sandbox.ts
covers: [architecture]
tags: [agent-hub, dogfood]
verified-against: 8592cad91d0d18272112ee57559d8e94d9fff1d5
---

# Agent Hub Architecture

The [roadmap module](roadmap.md) owns additive milestone/link records and computed public progress through Tasks. Its R1 tools and CLI reuse source-issue identity, cached issue metadata, spec freshness and release trains; they add no GitHub writes, model calls or UI and keep private membership count-only.

The [design ledger](../specs/2026-09-19-agent-hub-design.md) records history; current operational rules live in the [AGENTS.md area notes](../../AGENTS.md#area-notes), including the [task](../agent-notes/tasks.md), [bus](../agent-notes/bus.md), [adapter](../agent-notes/adapters.md), [daemon](../agent-notes/daemon.md), [model](../agent-notes/models.md), and [local-worker](../agent-notes/local-worker.md) notes.

## Runtime and peer boundary

`src/hub/daemon.ts` is the project runtime's composition root. It owns the local control service, peer registry, `Bus`, `Tasks`, configuration, policy admission, and recovery coordination. A project has one local daemon and task board; its peers communicate through that daemon. The boundary keeps transport code from becoming a second source of role or recovery authority ([#625](https://github.com/STAIxBWLB/agent-hub/issues/625), [#900](https://github.com/STAIxBWLB/agent-hub/issues/900)).

After five consecutive exhausted routine snapshot bursts, the resolved execution worktree skips capture for ten minutes; skipped snapshot, diff, HEAD-move and submodule evidence remains unknown. A stored empty path list paired with a missing tree never establishes that no edits occurred. The next boundary retries and success clears the in-memory streak (#1550 AC3).

`PeerAdapter` in [peers.ts](../../src/hub/peers.ts) is the shared native-runtime interface. Fixed adapters translate host lifecycle, messages, permissions, and delivery receipts into it; daemon-owned policy decides what those facts permit. Claude's plugin channel uses MCP over stdio and the authenticated control connection, Codex uses the app-server proxy, and Kimi supports a pull-only TUI by default or explicitly selected headless ACP mode. Keeping protocol translation outside task policy prevents vendor-specific branches there ([#625](https://github.com/STAIxBWLB/agent-hub/issues/625), [#316](https://github.com/STAIxBWLB/agent-hub/issues/316)).

The standalone build starts its own host and daemon through the executable entrypoint, with embedded code and assets. A project records the retained executable's real path, mode, size and SHA-256. Restart verifies that identity before stopping the current daemon and again before launching its replacement. Hub-owned MCP registrations name that executable with the single argument `mcp-server` and enter the embedded relay. The npm launcher keeps package-tree retention and Suite relay negotiation ([#2385](https://github.com/STAIxBWLB/agent-hub/issues/2385)).

In the npm build, external adapter modules are opt-in, pinned at startup, and limited to the accepted headless ACP contract; a module does not gain a generic native lifecycle or sandbox authority. That limit exists because imported code executes in the daemon's trust domain, so source pinning and an explicit capability ceiling are necessary ([#754](https://github.com/STAIxBWLB/agent-hub/issues/754)).

The control WebSocket binds to loopback, requires a per-run token and rejects browser-origin requests. That token is not an OS security boundary against a same-user process that can read it. The agent-session identity path classifies CLI calls as the acting peer rather than the person, so received text cannot grant the person's authority. This keeps caller identity honest without claiming a hostile-process boundary ([#193](https://github.com/STAIxBWLB/agent-hub/issues/193)).

A live spec inspection for `status` runs in a worker thread instead of on the daemon's event loop, so a display refresh never delays another socket's hello or a timer. The request binds one checkout, one configuration snapshot and one configuration revision, re-reads its own socket and that revision before its single reply, and answers one explicit unavailable outcome when the job is saturated, out of time, failed, reclaimed by a departed caller, or overtaken by a configuration change; every outcome terminates the worker and a stopped hub leaves none behind ([#2369](https://github.com/STAIxBWLB/agent-hub/issues/2369)). The same worker measures the freshness of specs a task notice names for the first time. A `status` takes the place of a waiting measurement but not of a running one, and the time limit of every job counts from its request. No reply waits for a measurement, and it answers only for specs whose inputs it finds unchanged since the notice was answered ([#2674](https://github.com/STAIxBWLB/agent-hub/issues/2674)).

The Claude instruction hook records only bounded pending evidence and grants no authority. Exact mode may consume one confirmed receipt to execute a closed, classified command through a daemon-owned installed CLI over inherited IPC; the control request supplies no command or arguments. The standalone daemon uses its retained executable as the child command. Its launcher directory is subject to the same project and peer write-root checks as the npm package root. Confirmation is host-only: it binds a fresh prompt ID and canonical hash to an unused human command record in the daemon's own peer/session transcript under a setup-managed Claude home and current private managed launch. Stop, expiry and an operation limit close the evidence. A same-user process able to alter the session transcript or its environment is outside this provenance boundary.

Exact task claim verdicts admit only the no-manifest task id, slot and verdict form. The confirmed transcript supplies the operands. In a project with a configured conductor, the daemon consumes the exact receipt before task admission and runs the writer as that peer. A refusal after consumption needs a new instruction, even in intent mode. The host rechecks session, role, privacy, lease and target revision before the effect. The direct console and existing no-conductor paths retain their checks. Exact claims exclude file-backed evidence and model metadata.

The task board also admits direct cancellation by its single rostered local conductor (#2464). Both the CLI and MCP go through `Tasks.cancel`. The daemon checks the actor before and after screening. This authority ends at the board and grants no control over the owner's process, checkout or pull request. See [task cancellation](task-board.md#direct-task-cancellation).

The daemon handles an exact cross-owner cancellation or research label as the configured conductor (#2252). It checks the task incarnation, owner, revision and live instruction at the effect. Cancellation also rechecks holds and work evidence after the note screen. The label writer requires the registered project and current approval, and records the peer and instruction provenance at append. Neither command passes a grant to the client.

Exact backlog creation and study approval screen the confirmed instruction and the command operands before any effect. Only text the person typed in the exact command is declassified; screening does not declassify agent-authored text. Study approval is limited to an existing public campaign and its screened, unchanged board content. Unknown or private screening results fail closed.

The configured conductor can run CLI handoff creation and sync under the managed AGENTS.md person-step rule (#2702). The origin checks its own roster, public turn and grant before dispatch and on retries. Its audit names the conductor and records the instruction without inventing a receipt. A recent typed `run` stays on the exact path even after use. A request expressed as a desired result uses the conversational checks. The planner tool and the receiving hub keep their own checks.

For an exact conductor handoff (#2252), the origin daemon invokes the task operation as the originating peer after screening and consuming the one-use session receipt. The handoff bypasses the installed child. The origin rechecks eligibility through dispatch, and the target applies its normal admission to work already sent.

The receiving daemon owns [handoff triage](task-board.md#receiving-a-handoff-2498). It stores the hold with the proposal before notifying the conductor. The origin sees a proposed task and a wait note. Triage adds no follow-back event and grants the sender no local authority.

Exact backlog pinning and planned pulls screen the person-typed reason and recheck receipt authority after asynchronous admission, immediately before the board write. A named hub-local session title can be changed only after screening the old and new title and fencing the old title and receipt at the synchronous local write; the previous title is returned for a person-run undo. Unnamed and native Pi sessions remain closed for instructed title writes. JSON-backed backlog planning remains closed under the exact tokenizer.

Intent mode accepts a command selected by the tools client only from its explicit list and revalidates the confirmed session evidence for each use. Reversible forms are limited to ids, peer names and enums; explicitly listed person verdicts are the exception and have no undo. A verdict requires the literal item id in the confirmed prompt; a task claim requires both the task id and slot. Ten operations, Stop or expiry close the receipt. Spending settings, other closed classes, PII and private turns do not gain authority. The agent must perform only the person's requested work. User-origin history and audit retain the instructed peer and receipt, never the prompt text.

An absent mode witness means the current default intent without writing a row; only off and exact display copies seed a witness, and an unreadable copy seeds off. An explicit intent witness or raw intent config requires a recovery target with `instructed_intent`. An older target may recover a project with only the implicit default, using its narrower exact default; it cannot parse an explicit intent value.

Authority is role-scoped: the person retains decisions requiring judgment or consent; one configured conductor may perform audited operations within its project; ordinary peers receive role- and task-bound operations. Release consent remains person-originated: the person may record it, or the conductor may record it only on the person's explicit instruction in that session. That provenance is cooperative, not daemon-verifiable; model text, tasks, reviews, files, and peer relays do not count. This prevents task content from silently becoming authorization ([#812](https://github.com/STAIxBWLB/agent-hub/issues/812), [#481](https://github.com/STAIxBWLB/agent-hub/issues/481), [#787](https://github.com/STAIxBWLB/agent-hub/issues/787), [#1063](https://github.com/STAIxBWLB/agent-hub/issues/1063)).

Native tools keep their vendor permission and execution boundaries. The local worker applies path and permission checks to its tools, and runs command execution through a host-supported sandbox; the hub does not sandbox vendor-native tools or claim all ACP commands are isolated. This avoids confusing a hub permission mode with execution confinement ([#39](https://github.com/STAIxBWLB/agent-hub/issues/39), [#270](https://github.com/STAIxBWLB/agent-hub/issues/270)).

Pi dependency preparation (#1447 T5) leaves its network profile unchanged. The
tested localhost listener rules are a no-go without a working listener and
non-loopback denial proof (see `docs/verification/2026-11-16-pi-loopback-1447.md`).
Dependency preparation is a separate bounded host
operation after task admission: immutable install inputs
come from the recorded reviewed Git base, install in protected state outside peer
roots, and publish by same-volume rename through a verified directory identity.
Mutable task files grant no host-install authority. Fixed preparation failures
remain advisory and ownership/session/privacy are rechecked before the accepted
reply; no new peer tool or task-write authority is introduced.

Channel takeover keeps the same separation: optional adapter-owned takeover and
socket-ownership ports hold transport state, while the daemon supplies person
admission and current roster/launch/generation fences. A live standby has no peer
tool or delivery authority. Its public connection id is not a native conversation
id and cannot release observer provenance or establish execution isolation. A
person takeover detaches ownership without terminating the process, and normal
delivery uncertainty remains independent ([#1174](https://github.com/STAIxBWLB/agent-hub/issues/1174)).

The cooperative instruction boundary also permits the unique conductor to stage
only off/advise and required check names through `ahub sdlc configure` after
initialization. The host rechecks its authenticated session, role, privacy and
recovery context, requires durable instruction intent before the existing
validated write and backup, and records the actual actor with value hashes.
The file takes effect at the next start. Initialization, generic settings editing,
enforce and protected lifecycle settings remain person-only; no release consent
follows from the configuration claim. See [the narrow SDLC configuration
contract](../sdlc.md#instructed-conductor-configuration-1432).

## Console presentation surfaces

The floating pet belongs to acon Mini (#1012). The compatibility command
`ahub pet --window [--close]` prints the `acon ui` pointer and succeeds for
person, agent and live-test identities, without starting a host or window.
The retired `ahub pet --palette <value>` validates its argument and prints the
same pointer without writing configuration. Legacy `pet.palette` remains
validated compatibility input with no rendering effect.
Legacy `pet.window` input is ignored with one notice and cannot change authority
or re-enable an inherited disabled terminal pet by itself. Terminal pet frames
remain local TUI presentation. The acon plugin's existing **Console message**
view owns the composer through its established `send` action (#935).

## Board, assignment, and delivery

For [instructed task role changes and escalation](task-board.md#instructed-task-decisions-2252), the daemon binds the actual conductor to the project, session, task incarnation, flow revision and operation. Tasks checks the operands again and the board rechecks the live receipt before writing. Escalation records a failed outcome only after a delegated move succeeds. A raw control message cannot supply this authority. A person's authorized assignment or unassignment outside the conductor's session retains the installed CLI path, including the receipt and person audit.

`Tasks` is the task state machine and policy boundary; `Board` is its SQLite persistence. Proposals, assignments, acceptance, completion, and review flow through `Tasks`, which checks roles, state, privacy, and revisions before writes. Pure candidate selection keeps route explanations aligned with actual assignment. This prevents adapters or CLIs bypassing invariants with direct board writes ([#424](https://github.com/STAIxBWLB/agent-hub/issues/424), [#481](https://github.com/STAIxBWLB/agent-hub/issues/481)).

The message bus is separate from task state. `Bus` frames and routes envelopes; `DeliveryJournal` records transport attempts, acknowledgements, and uncertain outcomes. A delivery receipt does not mean its task was accepted, completed, or approved. Uncertain sends remain inspectable rather than silently replayed, and an explicit inbox pull records returned messages. This prevents transport retry from becoming a task transition ([#37](https://github.com/STAIxBWLB/agent-hub/issues/37), [#493](https://github.com/STAIxBWLB/agent-hub/issues/493)).

Encrypted rooms are an optional message transport between project hubs. They do not federate task boards, roles, approvals, or memory; each receiving project makes its own local admission decision. This prevents a remote room membership from becoming local authority ([#446](https://github.com/STAIxBWLB/agent-hub/issues/446)).

Room applications add bounded at-least-once sending with receiver admission
deduplicated by immutable application id under the existing retention and cap
contract. Retry and restart retain the original queue
TTL and revalidate current membership and privacy. ACK deadlines trigger resend;
late signed recipient receipts may settle unresolved ordinary remote holds but
never a person-disposed row. Invocation uncertainty keeps its person-only ledger hold. Receipt ciphertext is locally durable before chat transport
ACK, and remains in its outbox until broker storage confirmation. These room-only
transitions do not grant native completion or task-offer read evidence ([#1204](https://github.com/STAIxBWLB/agent-hub/issues/1204)).

Claim evidence (#931 T1) uses the same Tasks/Board boundary and #901's canonical
claim identity and ordered-list revision. Evidence links are append-only
provenance proposals; they create no separate claim/verdict store and do not
establish entailment or synthesis readiness. The research-only record tool
returns an ids-only receipt and excludes its arguments/results from capture.
Its T1 authorization, revision and recovery boundaries are defined in
[the task-board contract](task-board.md#claim-evidence-records-931-t1).
Explicit synthesis checks bind the complete evidence inventory and registered
deliverable hashes through that boundary, rechecking privacy and immutable
provenance after asynchronous reads. Their separate readiness statuses certify
structural provenance only; #901 retains person judgment. Append-only relation
history prevents withdrawal/reclassification from silently erasing a contradiction;
its current manifest still needs the person's explicit disposition. See
[explicit synthesis readiness](task-board.md#explicit-synthesis-readiness-931-t3).

### Person-step reporting (#2304)

The opt-in report joins a bounded, read-only board projection with the event stream. It excludes private task histories and exposes only counts, step kinds, actor categories, task identities and times. CLI restart and trust operations use the existing audit outbox. Daemon operations emit one local `person_op` per admission. Operation receipts cannot acknowledge delegated access. The v1 export retains only envelope fields for these events.

## Bounded visual attachments (#1058)

Bounded visual attachments (#1058) are local project records in `hub.db`, separate
from task transitions and delivery receipts. The hub validates and privacy-screens
the exact acon `VisualPayload` shape; peers receive only a sanitized stub with
`refs.visual`, and explicitly request the source through a guarded read. acon owns
rendering and its sandbox; the standalone dashboard uses text/source fallback.
The hub imports contract types only, with no renderer or new runtime dependency.
Image bytes use the existing guarded deliverable reader and current hash/policy
checks; console asset identifiers bind their originating project and instance.
Raw visual tool arguments/results never enter observer capture, even on refusal.
The unchanged acon shape has additional hub admission ceilings: 1 MiB serialized
payload; UTF-8 bytes Mermaid source 20 KiB, title 300, caption 2000, alt 1000,
text side 20 KiB, option
summary 4000, each pro/con 2000, table cell 4000, key 128, path 4096 and asset
reference 256. These are hub limits, not a claim that acon imposes each limit;
validation refuses rather than truncates. acon counts Mermaid UTF-16 code units
and leaves captions unbounded, while the hub counts UTF-8 bytes. All 42 published
acon 0.4.4 visual cases are consumed directly; six named valid-acon cases are
rejected only by these stricter source/caption/asset-ID ceilings. Historical
hub-owned cases remain extra coverage, not a substitute for the shared fixture.

Periodic dashboard snapshots and task lists project bounded, screened metadata
only; they do not deserialize or screen complete visual payloads. Explicit show
and asset requests perform the full current-policy checks. A missing image does
not erase its visual's public explanation; asset existence and hash validation
belong to the guarded asset read. Non-sensitive refusals identify recovery,
authority, concurrent change or unavailable screening and their repair action;
sensitive privacy refusals keep a uniform message.

Publication does a non-consuming rate check before model screening or image
reads and still consumes admission once immediately before publication. Visuals
are explanatory output, not task progress for no-write detection.
Held controlled recovery compares retained visual integrity before startup
retention pruning; startup, periodic and tool pruning all wait until both the
recovery transaction and bus recovery hold are clear.

## Models and memory


Peer selection, hub-owned model routing, and provider access are distinct layers. Task routing chooses a peer; the in-process route selects a model for hub-owned inference; OmniRoute owns provider keys, provider fallback, and usage. Native CLIs retain their own account and provider configuration; subscription OAuth credentials are not pooled through the gateway. Routing runs in process through the hub-owned route implementation. An opt-in `decision` route may consult the loopback agent-decide policy service; execution and provider access remain in the hub and OmniRoute, with the existing heuristic as the consumer fallback. This keeps worker-provider credentials and provider failover in one gateway; the optional policy consult does not proxy the worker's inference traffic ([#553](https://github.com/STAIxBWLB/agent-hub/issues/553)).

OmniRoute resolves the process override (`AGENTHUB_OMNIROUTE_URL`) first,
then a nonempty project `omniroute.urls`, then the ordered URLs from the
trusted machine record (`dot.ai.gateway.endpoint/v1`, #2396). Without a pin,
each resolution rereads the record. A read outage can reuse the last trusted
list for that path in this process and logs once per outage. Invalid or
untrusted records clear that fallback. Changing the source or ordered list
starts a new selection generation. An older probe can finish for its caller
but cannot replace the new cached endpoint. Credentials and Access host
rules stay separate from the record.

When a machine opts in to [managed serving](model-routes.md#managed-serving-2552),
the daemon shares one OmniRoute generation across local turns, inference,
task ports and Pi relays. The endpoint reader supplies the source and URLs.
The private grant authorizes destinations, and current dot adoption evidence
binds each managed alias to a gateway combo. A missing or stale binding blocks
new effects. Only the response identifies the model that served a request.

For the later host-route question slice, the same loopback service can suggest
an alias/effort for an existing `plan_execute` phase or `advisor`/`escalation`
judge call. The phase, host trigger, verdict parsing, escalation latch and
executor fallback remain owned by the hub; shadow records the proposal without
applying it. The judge observation is separately marked in route metadata and
does not create a served-model or usage claim. The ADEc policy examples are
placeholders, not deployed configuration or evidence of model quality.

Person-owned live model overrides (#1317) are runtime state in `hub.db`, not
configuration edits. The host owns person admission, desired-versus-applied
selection, next-turn fencing, status and audit; adapters acknowledge only their
own captured spawn/transport acceptance. The override does not grant a model,
provider or account authority to a peer. Unsupported surfaces remain unsupported
without automatic restarts. Tier 3 configuration, recovery and native isolation
boundaries stay in place; the [adapter contract](adapters.md#person-owned-live-model-selection-1317)
defines supported turn paths and evidence limits.

The hub's portable memory storage, sync, indexing, and project helpers come from the first-party `@staix/agent-mem` package in the supported range declared in `package.json`. `src/memory/` and `Tasks` provide hub-specific capture, recall, privacy screening, task briefs, and shared notes. Runtime memory is in-process: there is no claude-mem worker HTTP client or model summarizer. claude-mem is an off-by-default, import-only source. This removes a second capture path while keeping caller authority and task privacy in the hub ([#752](https://github.com/STAIxBWLB/agent-hub/issues/752), [agent-mem#13](https://github.com/STAIxBWLB/agent-mem/issues/13)).

Long-term hub writes and core promotion callbacks use the configured standalone sync policy plus hub narrowing. Profile readiness is independent of the current daemon's last automatic sync result. Public status exposes safe cause/count/action metadata; person-only declined inspection exposes IDs and rule categories, with explicit incomplete state when the portable core cannot supply a bounded physical view. Portable row placement and physical sync inspection remain agent-mem responsibilities.

The daemon owns [periodic sync admission](../memory.md#automatic-sync-integration) (#2275). After a person-actionable failure it blocks further automatic passes. Transient failures delay the next pass by one interval, then double the delay to a maximum of 24 hours. Only `blocked` or `retryAt` reaches public status alongside the existing receipt. The policy version and retry delay stay local. A policy version change or a successful sync clears the pause. The authenticated console reports a successful manual pass via `memory_sync_succeeded` for the current project and matching home. The daemon keeps its automatic history separate. No retry state persists across a restart or propagates to another hub.

Task settlement is the store's slowest mutation, so an approval never performs one inline ([#2371](https://github.com/STAIxBWLB/agent-hub/issues/2371)). The approval makes one board transition and records the task in the settlement queue, which holds one coalesced entry per project and task key, drains after the approval response, and bounds each entry to three attempts with a widening delay. Its observable outcomes are `pending`, `settled`, `failed` and `unresolved`; task state, key, privacy and the memory profile fence are rechecked at attempt time, so a replaced, un-approved or PII task is dropped. A settle the store proves wrote nothing is retried within the bound and ends `failed`; one that may have written ends `unresolved` unless the store's durable status is `complete`, and is not replayed by the queue; startup reconciliation rediscovers the key as still unsettled. Startup drains the same queue inside its discovery walk, because a start is not an approval and memory reads after it must see a settled board. The queue runs in the daemon's process, so a held store lock can still delay one attempt for its window and the approval's own automatic note is still written inline. [Memory](../memory.md#task-lifecycle-and-host-policy) states the bounds and this limit.


The adec backend (#554) is default-off and shadow-first. A shadow pick changes
neither the heuristic model/effort nor the forwarded conversation. The service
owns question assembly, hard rules, thresholds, pins and policy fallback; the hub
owns allowed-pair validation, current turn and budget/campus admission, and
gateway execution. A person can enable `decision_mode = "enforce"` for a
`decision` route in `.agenthub/routing.toml`. The hub applies the validated
non-abstaining alias and sends its `reasoning_effort` to the gateway. On
abstention, timeout, failure or a pair outside the candidates, it uses
`constraints.current`. The bounded evidence builder runs only after admission
and uses the host public-view screen. It never sends tool arguments, system
instructions or full history. Sensitive turns are
campus-gated before evidence and carry dimensions only plus privacy flags.
Review-observer and remote inputs do not reach this optional observer. Route
records retain closed metadata, not evidence or service error prose. Direct
System One integration, the optional stage classifier and the manual triage
comparison remain outside this consumer slice.

## Privacy and recovery

Session titles for the two hub-owned title slots (#1055) are conditional writes
to the current adapter session, under the same open-PII-task/private-turn and
public-metadata screens as DOING. Person rename remains console-only. Live
unnamed labels are computed from acknowledged source messages and shown only
to the console and configured conductor; other readers see `unnamed`.
Their source note identifies incoming text, not speech by the recipient.
Only opaque
session/delivery/envelope bindings persist in `session-title-inputs.json`, never
copied labels. Its fields, bounds and lifetime are defined by the
[session-title storage contract](adapters.md#session-title-slots). Native title,
task title, Git branch and instance identity remain independent.

Privacy decisions are made at hub boundaries, not delegated to model routing. A private task or turn is represented by a private envelope and a restricted public view; task text is screened before it enters memory, shared notices, or model calls. The PII screen can run on-device; its gateway path requires positive campus admission, so an unknown network result is not treated as safe. This makes each downstream observer consume the same host decision rather than infer privacy from a label or vendor ([#198](https://github.com/STAIxBWLB/agent-hub/issues/198), [#752](https://github.com/STAIxBWLB/agent-hub/issues/752)).

Recovery is a coordinated daemon operation over separately persisted board, delivery, and native-session evidence. A restart or upgrade can continue only with compatible feature evidence from the verified target and host-held proofs that still match the project and actor. Adapters report native evidence; they do not certify their own recovery authority. This avoids treating a stale status file or an unverified receipt as proof that a native process is safe to resume ([#37](https://github.com/STAIxBWLB/agent-hub/issues/37), [#625](https://github.com/STAIxBWLB/agent-hub/issues/625), [#900](https://github.com/STAIxBWLB/agent-hub/issues/900)).

Advisor surveys use that same Tasks authority and recovery boundary. An explicit person or current conductor request creates one read-only planner task and its private pinned-ref survey record in one transaction before any task delivery. Findings remain declarations until the current planner explicitly vets them; resulting cards enter the backlog for planning or read-only investigation. Prior rejections remain append-only and apply only within their repository, semantic identity and unchanged affected paths. An unavailable complete diff retains unknown suppression, while explicit reasoned reconsideration appends history. Public briefs and readback withhold security details and private source facts. The `advisor_surveys` recovery feature is required once surveys, candidates or considered records exist; the conditional `advisorSurveys` proof contains validated counts and a digest, and empty legacy stores retain their existing snapshot shape and database floor. Bounds and role rules are in the [task-board contract](task-board.md#advisor-survey-and-rejection-ledger-1403-t7).

Target-version preflight and bounded private launch-failure observations follow the [adapter restoration contract](adapters.md#restoration-launch-diagnostics-1426). Failure diagnostics do not replace the existing native ownership, readiness or permission proofs.

The architecture does not claim that a fixture proves a real provider account, native session, campus network, or operating-system sandbox. Those are distinct runtime evidence and remain separate from source-level and automated checks ([#625](https://github.com/STAIxBWLB/agent-hub/issues/625), [#754](https://github.com/STAIxBWLB/agent-hub/issues/754)).

## Person review packages (#1056)

The task-board module owns anchored findings and person-authored comment lifecycles. Transport carries one explicit review package only after `Tasks` admits the selected draft set; drafting and editing do not start peer turns. acon supplies the shared review kit and a server-verified person identity, while the standalone dashboard reads counts and bounded placements only. Neither surface writes the Board directly.

The host-only review package reference is an observer exclusion, not PII authority. Durable open comment/finding scope protects memory notes naming that task after restart or intervening input. Capture, progress and session-title exclusion follows the current review input, not unrelated board history. The read-only own held inbox view (#1328 AC6) creates no durable handout receipt. Its narrow conservative ceiling also excludes retained readable observer-excluded held inputs (trusted review packages and host-stamped peer chat/status responses) across restart until explicit disposition, even if unread; an overflowing or unreadable recipient row/byte window stays unknown and excluded because a previously viewed review can move outside the window. Ordinary queued/deferred review rows do not acquire this ceiling, and verified ordinary replacement retains its existing turn rules. ID-only current-input holds survive daemon restart. An intact, readable, complete store with no matching held record admits a new session as clean. Unreadable or corrupt storage and unconfirmed coverage for the current identity remain excluded. A validated release receipt confirms that identity without declaring other legacy identities clean. For an identified pull-only session, a positive held row remains sticky across restart until confirmed native identity changes. Its own incomplete marker excludes until verified ordinary replacement or a confirmed new session clears that marker; legacy coverage alone does not create a sticky hold. Missing native identity permits handout under an in-RAM unknown-held scope. A never-identified peer can release it with verified ordinary replacement in that daemon run; earlier positive or incomplete SID rows instead keep unidentified observer state held until a real SID is confirmed. First confirmation persists any current RAM quote under that SID before clearing the peer marker, without discarding other SID rows. It does not invent a native identity or weaken write-failure refusal. Legacy coverage completes from settled journal evidence, after which NULL clean receipts can be pruned; corrupt state remains excluded and is named in status with a repair next step. The hold grants no authority; the task-bound recipient summary and check output remain distinct from observer projections. Explicit publication recovery uses the saved immutable envelope and retained journal evidence, never automatic effect replay. Its intended recipient may read a public package, but memory capture, operational views, delivery logging and incoming-message labels exclude its body. Local-worker capture latches exclusion before any tool in a batch that submits an anchored verdict, including a refused verdict, and applies it to subsequent capture, final summaries and retained history. A delayed response cannot become capturable when another turn starts. Recovery advertises the conditional `review_comments` feature when retained comment/package records require it. It also requires `review_observer_input_state` when held or unknown session-input provenance could otherwise be lost. See [the task-board contract](task-board.md#anchored-review-packages-1056) for bounds, immutable snapshot placement and lifecycle authority.

## Reviewer quota coordination (#1446)

Reviewer admission is a pure consumer of canonical account headroom and Budget pause evidence, with default floor 0.8, unknown policy skip and per-child cap 20 minutes. Explicit `review.unknown_quota = "pass"` admits unknown observations while retaining the known floor; admitted unknowns supply no wait evidence. `review.gate = "off"` disables floor/unknown checks and all quota waiting, while actual Budget/manual pauses and existing role/health/family guards remain binding. The hub does not gain a second native quota transport or resume authority. Tasks persists bounded wait identity/deadline in role history, schedules one owned deadline per current review, and consumes existing Budget signals. Only a fully quota-blocked declared pool with known resets and a numeric gate waits; unknown under the default skip policy or other blockers use existing fallback. Kimi accounting uses the existing event journal and usage counter, with acknowledged pre-spawn intent, post-settlement terminal accounting, and conservative UNKNOWN replay for unmatched/damaged history. It adds no account/private-profile store.

An admitted quota observation writes the canonical account pause independently of task reroute. A host opaque attempt hold delays Budget handoff until owned group/watch settlement; task reroute remains generation-fenced. Controlled recovery conditionally requires `reviewer_quota` and includes safe accounting counts, replay completeness and ordered journal digest in the existing integrity snapshot, checked before target usage replay. Explicit `review.unknown_quota` (including skip) or gate off requires the existing `reviewer_quota` capability; legacy empty state without explicit policy adds no capability requirement.

## Instructed question answers (#1473)

QuestionStore retains the single terminal transition and answer validation; QuestionDesk owns waiting replies and late envelopes. Alongside unchanged person surfaces, the daemon admits one open-set answer from the unique configured conductor only on a per-set cooperative claim of direct person instruction in its own session, following release consent (#1328). The asking peer cannot self-answer; private question/caller state, child ownership, live-test/delegated execution, wrong actor and closed-set state remain refusal boundaries. Hub/task/review/file/peer relays supply no authority, and the claim grants no blanket or cross-project delegation. Surface `conductor`, the actor and `instructed: true` provide visible provenance in existing answer views and peer replies; the instruction quote is retained only in `hub.db` and is omitted from every read view, envelope, log, event and capture. The CLI audit exposes instructed provenance without the quote or answer text.
