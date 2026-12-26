# Controlled upgrade and session recovery

Status: Implementation on `feat/upgrade-recovery`, issue #21
Date: 2026-09-20

## Problem and decisions

Version 0.4.0 added project isolation but upgrading still required a separate
restart script. Queued messages and manual pauses lived only in memory, and
native terminal identity was not recorded. A successful package installation
therefore did not prove that conversations or pending work survived.

Protocol 8 adds a controlled-restart contract. Package installation, daemon
readiness, native conversation recovery and queue release are separately
verified. Existing protocols 5–7 require a manual maintenance bootstrap with
their matching CLI; the new coordinator never guesses a PID to terminate.

## Commands

- `ahub upgrade [--to <exact-version>] --dry-run`: inspect the running registered
  projects, release identity, native session mappings and blockers. Without
  `--to` the target is the registry's latest release (#272).
- `ahub upgrade [--to <exact-version>] [--yes]`: review the plan, revalidate it and
  schedule an independent recovery process. `--yes` accepts the displayed scope
  and needs `--to`; it never overrides blockers. On a terminal without either
  flag the review, the apply and the progress are one interactive session (see
  "Interactive screens").
- A target newer than the running CLI is handed to that release's own
  coordinator (`bun x --package @staix/agent-hub@<version> ahub upgrade --to
  <version>` with the same flags), named on stderr first and confirmed on a
  terminal (#272).
- `ahub --project <path|id> restart [--dry-run] [--yes]`: recover one project using
  the current package, without changing the global installation or plugin.
  For a matching npm runtime the compiled CLI delegates console calls and
  exactly two agent previews to the verified Suite package coordinator:
  `restart --dry-run` and `restart --dry-run --json`. A preview changes no
  recovery operation, lock, runtime or project state. The ordinary CLI audit
  record is still written. Registry reads may create SQLite sidecars.
  The configured conductor can also request the scoped apply below.
  Other agent forms receive the person's terminal guidance (Refs #2524).
- `ahub recovery status|resume [<operation-id>]`: read redacted progress or resume
  the recorded operation after checking live ownership. Without an id every
  `recovery` command takes the operation that holds the machine's lock (#272).
- `ahub recovery abort [<operation-id>]`: cancel a preflight and release its lock
  only before a runtime has stopped or a terminal mutation has been attempted.

Conductor recovery proof failures append a fixed cause to the existing
refusal (Refs #2531). The daemon returns a code from `RECOVERY_CAUSES` in
`src/hub/recovery-refusal.ts`. The tools client checks the code against
its own list and uses `source-refused` for absent or unknown codes.
No daemon error text, path or package details enter this diagnostic.
The receipt format stays unchanged.

### Project conductor recovery (#2531)

One direct instruction in the conductor's own session names the operation and,
for an upgrade, the exact version. History records the conductor. The hub can
check the caller and the project but cannot verify what the person said.
A delegated, live-test, remote or different-project caller cannot apply the plan.

The compiled CLI delegates a package restart only to its verified same-version
Suite coordinator. A newer release supplies its own verified coordinator.
The source proves eligibility before handover and the receiving coordinator
repeats admission. Both ends require `conductor_project_lifecycle`.
The daemon retains shared issuance for legacy #900 operations. Those grants
cover the old continuation only. They cannot authorize a compiled restart,
a newer coordinator handover or a managed terminal restore.

A plan that would close the conductor's terminal fails with `own-terminal`
before any close. The ordinary busy checks, waits and session rules apply.
The coordinator checks the grant before each create. The replacement retains
the proof verified at startup. During `restored` it requires the current
same-project grant, the initiating peer, the recorded session and the sealed
roster for console `start` and `terminal_launch`. At each request the daemon
rereads the running operation, verifies the plan fingerprint and matches the
initial audit entry against the sealed actor. The project must identify this
replacement and be at `started` for native restore or `peers-restored` for
Claude restore, before release. The audit entry alone grants no authority.
Leaving `restored` drops the startup proof. The snapshot and plan supply
launch values. The pane receives no grant. Agent markers still cause
refusal. An uncertain create stays pending without a duplicate. A mismatch
or exited launcher uses the usual blockers and `recovery resume` or `abort`
where allowed.

The existing launch record is the only link between pane and process. As in a
person's run, a same-user process with the control token can forge that record.
This replaces the proposed stricter pane-to-process binding.

### Shared upgrades

An unscoped upgrade uses all affected running registrations. Stopped projects stay stopped.
An incompatible or unavailable active registration blocks apply. No global
installation, plugin changes, runtime shutdown or terminal mutation occurs in
dry-run. No lifecycle mutation is retried solely because a subprocess exited.

## Runtime and coordinator

The daemon exposes console-only `recovery` RPCs: inspect, prepare, commit, abort
and release. Mutations are pinned to the expected instance and operation. Prepare
holds deliveries while current turns and approvals finish. A ten-minute source
preparation timeout aborts the hold without stopping the source. The replacement
remains held until explicit verified release.
Budget expiry, pause and handoff transitions are held with message delivery;
in-flight budget work must settle before commit. Deferred quota readings are
evaluated after release or abort, preserving hard-limit semantics.

Commit writes a private, atomic project snapshot of queued envelopes, IDs,
parents/hops, retries, dedupe state, prefaces, manual pauses and peer descriptors.
The existing task and budget databases remain authoritative. A mismatched or
corrupt snapshot blocks startup. Snapshot restoration precedes peer attachment;
release is idempotent and retires replayable snapshot state before delivery.
Journal-backed restoration retains missing empty queue entries from the committed
bus snapshot, including peers that remain offline. The journal stays authoritative
for queued work and receipts; a non-empty snapshot queue is never replayed over it.
Release atomically moves that snapshot to a private per-operation archive before
lifting the hold. Archives retain evidence for an uncertain release and are never
automatically replayed. Preparation freezes the peer roster; a new unplanned peer
cannot attach until recovery ends.

The coordinator has an exclusive machine operation lock and an exclusive runner
claim. Lifecycle commands and the manager respect that lock. Package versions
are staged in a retained directory, with exact registry integrity and local
runtime digest checks. The coordinator runs from a preserved source tree so
replacing the global executable cannot kill its own recovery logic.
Recovery authority is removed from native agent and app-server child environments.
The reviewed fingerprint retains active-versus-offline peer membership, while
normalizing transient idle/busy/paused changes.

Projects transition sequentially. Source terminal ownership and idle state are
verified before closing only the captured terminals. New daemons restore with
delivery held, then Codex and hub-owned workers reconnect. The shared Claude
plugin is installed in a final common phase, followed by the original Claude
sessions. Verified projects release queues; the global CLI is promoted last.
There is no automatic rollback of projects that have resumed work.

An interrupted operation re-reads actual daemon identity, package digests,
terminal mappings and phase receipts. Lost commit/start replies can be reconciled.
Mutable receipts are reloaded under the exclusive runner claim, and saved terminal
bindings are checked again before release. An ordinary startup ignores a completed
operation ID inherited from a restored agent session.
An uncertain terminal creation is not repeated: the original session must be
found and verified, or the operation stays blocked for manual recovery.

## Native session boundaries

- Codex resumes the exact captured thread, with authenticated adapter readback.
- Claude resumes the captured session after the shared plugin transition.
- Kimi/local start new sessions using preserved routing selection and task context.
- Orca terminal bindings use exact project, worktree, handle and incarnation.
  Newly launched `ahub codex`/`ahub claude` wrappers record private ownership
  metadata when Orca omits session identity. Only account-home references are
  retained from their launch environment; credentials and arbitrary environment
  values are excluded.
- Orca preflight and saved-terminal absence checks share the row scope (#2403).
  A disconnected pane outside the saved identity is skipped, and a preferred
  absolute worktree path can establish that a row belongs to another project.
  An unplaceable connected row is checked. The saved handle or incarnation
  always needs full identity, and duplicates among checked rows prevent an
  absence proof. A multi-project plan reports shape blockers only for the
  scopes that include the malformed rows. A connected pane that binds takes
  priority over disconnected candidates for the same session.
- Other terminals or unverifiable bindings are `manual-required`. No terminal
  title, generic process-name match or shell-input guess authorizes a restart.

The initial coordinator supports protocol 8 source and target packages. A target
with another control protocol requires a compatible coordinator and is rejected
before shutdown. Fully general crash recovery and exactly-once external tool
effects are not claimed.

## Verification and release

Test two-project ordering, queue and pause preservation, active turns/approvals,
changed identities, stale terminal handles, PID reuse, interrupted steps,
uncertain subprocess outcomes, corrupt snapshots and post-release normal use.
Run `scripts/check.sh` on macOS and Ubuntu. Fake services and isolated detached
CLI tests are distinct from an attended real Orca/native-account smoke.

Protocol 5–7 bootstrap, real account smoke, production deployment and npm
publication remain explicit release activities; this implementation does not
silently restart the developer's currently running project sessions.
The bootstrap includes an incompatible dashboard manager, which must also be
stopped with its matching CLI before a protocol-8 manager is launched.

## Current 0.7.0 correction and recovery contract

Amended 2026-09-30: 0.7.0 shipped protocol 10 and the queue commands; protocol 10
went into production with 0.7.0 and was verified there with 0.7.1, where
`ahub queue list` read back live receipts ([smoke checklist](../smoke.md)). `ahub queue show` and `ahub queue resolve` are
covered by tests, not by a live run. The paragraphs below keep the pre-release
wording.

The earlier sections record the protocol-8 implementation history. The current
release is 0.6.4 with protocol 9; the next target is 0.7.0 with protocol 10.
This correction supersedes the earlier protocol-8 source/target statement for
the planned transition while retaining that historical evidence.

The 0.7.0 coordinator accepts a verified protocol-9 source and starts a
protocol-10 target. It must stage the exact package, preserve the source
coordinator, and promote the global CLI only after the target has passed its
readback. The transition is sequential per project and uses native managed
launchers. Claude requires manual confirmation of the captured session before
resume; the coordinator must never create a second Claude terminal when
ownership is uncertain. Kimi and local-worker sessions may start fresh with
preserved routing and task context. hwp-cli is outside this transition.

Protocol 10 adds durable delivery receipts with the states
`queued`, `dispatching`, `accepted`, `completed`, `needs_review`, `failed`,
and `discarded`. An accepted bridge handoff is not task completion. An
unsettled `dispatching` or `accepted` record after an unplanned stop becomes
`needs_review`; timeout, disconnect, cancellation, and partial effects are
uncertain and are never replayed automatically. Queue resolution records the
observed revision and operator reason. A retry closes the old record and makes
one linked attempt; stale or conflicting resolutions fail.

The target console commands are `ahub queue list [--peer <id>] [--json]`,
`ahub queue show <delivery-id>`, and `ahub queue resolve <delivery-id>
--action completed|retry|discard --reason <text>`. They are a 0.7.0 target and
remain unavailable in the released 0.6.4 CLI until implementation and live
verification complete.

The documented verification sequence is: run a dry-run, verify package and
session identity, manually confirm Claude recovery, read back version, session,
queue, task, and budget state, then release the held queues. Do not claim a
successful 0.7.0 cutover from tests, synthetic approvals, or package
installation alone. Issue [#1](https://github.com/STAIxBWLB/agent-hub/issues/1)
remains open for off-campus Access credentials and a natural near-limit budget
pause.


### Protocol 11 follow-up (0.12.1)

The target coordinator accepts authenticated protocol 9, 10 and 11 sources, then
uses protocol 11 after startup. Older supported managers are refreshed onto the
current implementation. The real 0.6.4/protocol-9 transition and the 0.12.0/protocol-10
development-hub transition are recorded in `docs/smoke.md`.

### Unmanaged Claude sessions (#206)

Amended 2026-10-09. An attached Claude session is managed when a live `ahub claude`
launcher is recorded for the running daemon instance (`terminal-recovery.json`, its
launcher identity checked with the shared `processSignature`) and the session record
(`claude-session.json`) was written by that launch. Managed sessions are closed and
resumed in a new terminal as before.

Any other attached Claude session is unmanaged: a plain `claude`, an `ahub claude`
outside Orca, or one whose launcher has ended. Its session record cannot be bound to
the attached session, so the plan drops the id (no output names it) and lists the
peer under `reconnectOnly`: no terminal is inspected, closed or relaunched, and the
source roster check compares its membership only. Before starting the target the
coordinator writes an operation-fenced waiver (`recovery-waivers.json`, mode 0600),
so the restored daemon does not require the saved session id for that peer; release
still requires it to reattach, which the coordinator waits for up to 90 seconds
(three times the plugin's longest reconnect backoff). Reconnect-only requires the
source control protocol to equal the target's; otherwise the plan names a blocker
whose next action is to end the session or relaunch it with `ahub claude` in Orca.
A live launcher whose record was written by another launch is a blocker, never a
target. Refused `upgrade --yes` and `restart --yes`, and every dry-run, print each
blocker on stderr before the final line.

The channel's hello carries no launch id, so a plain `claude` that took the peer id
from a live managed session is classified as managed. Telling them apart needs the
launch id at hello, which is a protocol change and is not claimed here. A live
upgrade with an unmanaged session attached has not been run.

### Partial operations (#215)

Amended 2026-10-09, before implementation.

Expired preparation. The source hold lapses after ten minutes. When a project is
still `prepared` (terminal effects may already be recorded) and its hold is gone,
resume re-prepares the same source instead of reporting "source is no longer
prepared". The running daemon must be the planned source instance: a replaced
daemon or a source held by another operation is refused, with nothing prepared,
closed or stopped. The coordinator prepares again under the same operation id,
waits for readiness within the preparation bound (on timeout it aborts only its
own hold) and checks the roster again. A peer whose terminal this operation
already closed must stay detached; every other peer must keep its planned
conversation. Effect receipts are never reset, so no terminal is closed twice,
and the exclusive runner claim and instance fencing are unchanged. The
re-prepared source records a closed peer as offline, so the target daemon does
not require that peer itself; the coordinator still requires every originally
attached peer back before release. A roster change while effects are recorded
names the peer and the choices below instead of asking for a new plan.

Native resume viability. A Codex thread counts as resumable only when a rollout
file naming it exists under `sessions/` of the store its restoration uses (the
launcher's captured `CODEX_HOME`, else `~/.codex`); an app-server thread id
alone proves nothing. The plan blocks a Codex peer without one, the coordinator
checks again before closing its terminal (closing nothing when it fails) and
before creating the replacement.

Launcher failure. Orca's `terminal create --command` types the command into a
login shell, which outlives it, so the terminal never exits with the launcher
and its exit is no evidence. The evidence is the hub's own: `ahub codex`,
`ahub claude` and `ahub pi --mode tui` record their launcher (pid and process
signature) in `terminal-recovery.json` for the terminal they run in, before
they start the native agent. A replacement is awaited in 5-second slices of
Orca's `tui-idle` wait (Orca 1.4.223 answers a timed-out wait with exit 1 and
`{"ok":false,"error":{"code":"timeout"}}`, which counts as not yet). Between
slices, and once the terminal reads idle (an idle terminal may be the shell the
launcher returned to), a recorded launcher that is gone means the launch failed,
recognized within one slice. A launcher whose identity cannot be read is unknown
and is waited for, never taken as gone. A handle Orca reports
`terminal_handle_stale`, `terminal_exited`, `terminal_gone` or
`no_connected_pty` (the codes Orca itself groups as gone; 1.4.250 raises
`terminal_exited` for a wait on a pane whose process ended, #1233) leads to the
launcher check: the terminal is gone only when no recorded launcher may still
run and Orca no longer lists the terminal's incarnation; otherwise the create
stays uncertain. Any other Orca failure is reported with Orca's error code and
message, and a wait Orca answers as blocked names its `blockedReason`. A launcher that died before recording
itself is not distinguished from a slow one, and whether Orca reports the bare
login shell as TUI-idle is not verified: if it does, the create stops at once as
not mappable to the session; if not, after the 10-minute readiness bound. Either
way it blocks as needing manual verification with the receipt `pending`, and the
next resume, finding no live launcher and no attached session, records `failed`.
After a new terminal becomes ready, or a `pending` or `failed` receipt finds a
verified live launcher of the current target, the coordinator saves that exact
handle, incarnation and worktree before waiting up to 600 seconds for the
planned (or accepted) session to attach. The restore receipt is an explicit
tagged union: `pending`, `waiting` with `origin` (`pending` for a new launch, or
`failed`) and `binding`, `done` with `binding`, or `failed`. A missing receipt
means no launch has been attempted. Only the compatibility decoder reads released older
string/bare-binding receipts; new writes use the tagged states. The never-released
development attachmentReceipt marker is refused rather than inferred as a state. Interruption and
timeout retain the waiting receipt, and resume waits on that binding without
adopting a replacement.
An idle terminal alone is not attachment proof. Each poll checks the selected
launcher's signed identity. Only that exact launcher being gone and the target
reporting no attached session or other live launcher exits the wait: a
pending-origin wait records `failed` and exposes the failed-restoration choices;
a failed-origin wait returns to `failed` and retries the launch. A launcher
record not written yet keeps polling within the same bound. A signed ended row
for a different handle is not a current record for the chosen terminal. An
attached session with no id keeps that same wait after all older-launcher
checks; an offline saved id does not count as attachment or bypass those
checks. A current record arriving between observations continues polling only
when its handle, incarnation and worktree match the saved binding. Unknown
records and live replacements still block. An unreadable launcher identity, changed
terminal binding or unreadable target blocks without recording failure.
Successful attachment records `done` after exact terminal/session revalidation.
A `done` receipt only revalidates its saved binding; an exited launcher cannot
turn it into `failed` or offer a fresh session. No terminal is
created while a recorded launcher for the peer may run on the target or its
session is attached.
A launch that failed, or a thread found not resumable before the launch, is
receipted `restored:<peer>` = `failed` and never counts as restored. A Codex
store that cannot be read (other than missing) is unknown and blocks the plan,
the close and the create rather than counting as not resumable. Claude's
zero-turn rule is unchanged; Pi resume viability is not checked.

Failed restoration. The operation blocks naming the peer, its session or thread
id and the choices. `resume` launches a failed peer again once its cause is
fixed; a thread that is still not resumable fails again with the same choices.

Status. `ahub recovery status <id>` reports the receipt (phase, step, update
time, error); whether a runner process holds the operation now (`runner.state`
`running` with its pid, or `none`); `stale` when the receipt says `running` but
no runner holds it; each project's phase and effect receipts (`closed:<peer>`,
`restored:<peer>` as `done`, `pending`, `waiting:pending`, `waiting:failed` or `failed`); whether the shared plugin
and the global CLI were installed; any lost continuity and disposition; and
`next`, the commands that apply now. It never contains task or message text.
`resume` does not start a second runner while one is alive.

Disposition. Two human-only choices, each with a required `--reason`, run from
an ordinary terminal (agent shells are refused by the CLI identity gate), claim
the runner (refusing while one is alive) and append to the receipt's audit:

- `ahub recovery dispose <id> --fresh-session <peer> --reason <text>` applies
  only to a Codex or Claude peer whose restoration is receipted `failed`; Pi is
  refused, because a restored hub refills a Pi start from its recorded resume.
  Like reconnect-only (#206), it needs a target that reads
  `recovery-waivers.json`: staging refuses a target without it when a
  reconnect-only session is planned, and the fresh launch is refused on one. Per affected project
  it records the lost session or thread id (`fresh`) and schedules `resume`,
  which writes an operation-fenced waiver so the restored daemon accepts a new
  session for that peer, launches the peer without a resume id in a new
  terminal, records the id the daemon then reports, and verifies everything
  else as before. The operation may then complete; its status keeps the lost
  continuity.
- `ahub recovery dispose <id> --stop-and-archive --reason <text>` abandons the
  operation. It inspects every project before acting. Every unverified project
  must read as running, stopped or missing (`disposeRefusal`): any other reading
  (unavailable, starting, stopping, incompatible, or an inspection that failed)
  refuses the whole disposition, and a project whose directory is gone is
  recorded as such (nothing to stop or archive). A
  source this operation holds and has not committed gets its hold aborted and
  keeps running. A target this operation started and has not released (a
  running daemon in phase `restored` under this operation id, other than the
  source, whether or not the receipt recorded its instance) is stopped by its
  live instance through the lifecycle stop, which verifies the instance and
  waits until its manifest and registry claim are gone, and is then inspected
  again. A daemon this operation does not own, or one already released, is left
  running. Its audit entry keeps the operation's error at that moment as
  `cause` (#776): the error itself is cleared on disposal, and without it an
  abandoned operation could not be diagnosed. Each project's outcome is recorded as it happens; a disposition that
  stops partway keeps the lock, and resume and `--fresh-session` then refuse
  until `--stop-and-archive` is run again and finishes. A stopped project's committed
  snapshot of this operation moves to `restart.abandoned.<hash>.json`, which is
  never replayed, so an ordinary `up` works again. Queued envelopes are not
  delivered from that file; a hub with a delivery journal (protocol 10 and
  later) reloads the queues it persisted in `hub.db` on its next start.
  Replacement terminals the operation created stay open, attached to nothing
  until a hub runs again. Only then is the operation
  recorded `cancelled` with its disposition (per-project outcome, plugin and CLI
  state) and the lock released. It is never recorded as completed, the global
  CLI is not promoted, and terminals it closed stay closed. A project whose
  target ran is started again with the target's CLI. The archived reset proposed
  in #214 can follow: no lock or replayable snapshot is left in its way.
- `abort` stays the escape for a preflight without effects; its refusal names
  the disposition. It also cancels a prepared project whose source still runs as
  the same instance after its hold lapsed, which was never committed. A roster
  change found while no effects are recorded offers `abort` exactly when
  `abortRefusal` allows it (this operation's lock refuses a new upgrade until it
  is cancelled).

#### Receipts, evidence and next actions

Resume, abort, dispose, the `next` list of `status` and every error follow this
table. A `failed` receipt stays `failed` until the relaunch replaces it with
`pending`, so a refusal on the way (an unreadable store, a launch found live, a
target without waivers) keeps its choices. `--fresh-session` is neither offered
nor accepted when the target cannot read recovery waivers; `status` then says
why in its own `freshSession` field, since `next` holds commands only. A runner
record that cannot be read shows as `unknown` in `status`, never as no runner;
while it reads so, resume, abort and dispose are all refused (the runner claim
cannot tell its owner), so `next` names only `status` again. The runner row
carries its runner's process signature (#226): a row whose pid now belongs to
another process (after a reboot, for example) is no runner and the next claim
replaces it; one whose process exists but cannot be identified is `unknown`, and
the claim refuses it with that reason, never a raw `kill` error. A row an older
runner wrote has no signature and is judged by its pid alone, as before. Otherwise `status` and every error that lists choices build them with one function
(`nextActions`), in this order: resume (which also launches a failed peer
again), unless it can never get past what is live (`resumeBlocked`): a
recorded final refusal (staging refused the fixed target or preserved source), a
missing project directory, a hub that speaks another control protocol, a
runtime other than the one the receipt expects (a replaced source; a target not
fenced to this operation, another instance or another version), a stopped
pending source, a prepared source of a #215 coordinator that stopped with no
commit request, a target that stopped after it started when the operation's
coordinator predates #225, or any other stopped runtime without this operation's
unreleased restart snapshot to start from (unavailable, starting or stopping is
waited for). A target that stopped after it started, with that snapshot, is
started again by resume (#225, below). Then abort where `abortRefusal` allows it; a fresh session for each failed
Codex or Claude restoration, only where resume is offered (resume launches the
new session, and dispose refuses `--fresh-session` on the same predicate); and
last stop-and-archive where `disposeRefusal` allows it, or else `wait until
<project>'s hub settles, then <c> recovery status <id>`. `test/upgrade.test.ts`
holds `next` to the commands with a fake driver for one project with no peers:
ten receipt states (pending, prepared, prepared with a sent commit, prepared by
an older coordinator, prepared with a closed terminal, stopped, started, started
with a failed Codex restoration, peers restored, a partway stop-and-archive)
crossed with ten live states (as planned, replaced, held by another operation,
crashed, crashed with the snapshot kept, unavailable, starting, stopping,
incompatible, missing); the older coordinator's operation is run there by the
current runner, and its fakes never fail start, restore or verify (terminals,
Orca and peers are covered by their own tests, not by this one). Abort, stop-and-archive and `--fresh-session codex` are offered
exactly when the command accepts them on a twin fixture, and where resume is
offered it makes progress or its error names a step a person takes first. An error gives only its own step (the
last column below) and the runner ends it with that list (`next actions: ...`),
read from the same sources as `status`, so it names abort exactly when
`abortRefusal` allows it, the same as `status`, and never
"make a new plan" alone: this operation's lock refuses a new one. `<c>` is the operation's own coordinator, printed in full as
`bun <preserved source>/src/cli/main.js`: during an upgrade the global `ahub`
may still be the older release, whose `recovery` lacks these commands.
"Effects" means any project past `prepared` or any terminal receipt in the whole
operation. Stop-and-archive (`<c> recovery dispose <id> --stop-and-archive
--reason <text>`) is offered, as the last `next` entry, exactly when
`disposeRefusal` allows it; the rows give what else applies.

A recorded launcher is the `terminal-recovery.json` row for that peer on the
target instance. It is live when its process signature matches, gone when the
pid no longer exists (ESRCH) or now belongs to another process, and unknown when
the pid exists but its identity cannot be read. Unknown is never treated as gone. At planning, an
unknown Claude launcher blocks: whether the attached session is managed cannot
be told. A row that fails validation is never dropped and never read as "no
launcher" (#228): unless its readable `peer`, `projectRoot` or `instanceId` names
another launcher, it is unknown for that peer (it blocks binding, creation and the
plan's managed check), and `ahub <peer>` writes every such row back unchanged,
replacing only its own valid row. A launcher recorded by 0.12.12 or older hashed
`ps` in its own TZ and locale (the pin came with #177): when the pinned signature
differs, the signature computed the unpinned way in the reader's environment is
compared too, and a match is live; a reader in another environment still reads
such a launcher as gone.
Restore reads this evidence in one place: the target's report, which counts only
when the target runs as the expected instance, then the recorded launcher. A
target that does not, a launcher that cannot be read, or a launcher record file
that cannot be read or parsed is unknown and blocks without changing a receipt;
the record file is written atomically (temp + rename), and a launch is not recorded
over a record file that cannot be read (that would erase the other launchers'
records). `ahub codex` and `ahub pi --mode tui` launched by the operation that
holds the lock record themselves before the hub's start round trip. Whether a
target reads waivers is one check, used by staging, restore, `next` and dispose. A truncated Orca
inventory never shows a terminal as gone. While a stop-and-archive is recorded,
`resume` is refused by the running release, whichever coordinator started the
operation, and the runner keeps the disposition's own error. Abort and `next` decide with one predicate
(`abortRefusal`). `status`, abort and the runner's errors read the same live
state: every project not yet verified, its source or its target. A manifest
whose pid no longer exists reads as stopped, whatever protocol it names; probing
it would read unavailable forever. So does a manifest whose pid now belongs to
another process (#226): from 0.12.21 `status.json` carries the daemon's process
signature (`pidSignature`, in the file only; the status reply is unchanged, so no
protocol bump), the registry claim carries it bound to the claiming instance, and
every ownership check (manifest, claim, runner, manager owner) goes through one
helper that reads live, gone or unknown. Recovery reads the claim from the
registry as it is now, never from the plan's frozen copy. Daemons no longer write
`hub.pid`; one an older daemon left is an unsigned legacy record. Records without
a signature give the answers they always did, so an unsigned claim whose pid was
reused still reads as starting: no command clears it (a hub started by 0.12.20 or
older that crashed before a reboot), and the operations guide gives the manual
clear after the process at that pid is checked. A stopped runtime also reports whose
unreleased restart snapshot its state directory holds.
An attached session is the target's report of that peer online with a thread
(Codex) or session (Claude, Pi) id.

| Receipt | Live evidence | Resume | Other actions | Next action text |
| --- | --- | --- | --- | --- |
| project `pending` or `prepared`, no effects | roster changed | blocks | abort where `abortRefusal` allows it, dispose | `end that <peer> session` or `restore <peer>'s original session` `before resuming, or end this operation: a new plan can be made once it is cancelled or ended` |
| project `prepared`, hold ours | roster as planned | roster checked again, then close and commit | abort if no effects | none (it proceeds) |
| project `prepared`, hold ours | roster changed, effects | blocks, hold kept | dispose | `end that <peer> session` (joined after the plan, or its terminal was closed) or `restore <peer>'s original session`, `then <c> recovery resume <id>` |
| project `prepared`, hold lapsed (same source instance) | roster as planned | re-prepare, check roster, close, commit | abort if no effects | none |
| project `prepared`, hold lapsed | roster changed | as the two rows above | as above | as above |
| project `pending` | source replaced, stopped or missing | blocks, nothing touched; not offered | abort if no effects, dispose | `source runtime changed` |
| project `pending` or `prepared` | source unavailable, starting or stopping | blocks until it answers | abort as `abortRefusal` decides; stop-and-archive refused until it reads | `wait until it answers` |
| project `prepared` | source replaced | blocks, nothing touched; not offered | abort if no effects (cancels and leaves that daemon alone), dispose | stop-and-archive |
| project `pending` or `prepared` | source held by another operation | blocks, nothing touched, until that operation ends | abort if no effects (leaves that hold alone), dispose | `wait until that operation ends or its hold lapses` |
| any project not verified | project directory missing | blocks; not offered | abort as `abortRefusal` decides, dispose | `the project directory is missing` |
| any project not verified | hub speaks another control protocol (incompatible) | blocks; not offered | abort as `abortRefusal` decides; stop-and-archive refused | `wait until <project>'s hub settles` (end it by hand: operations guide) |
| project `prepared` with `commitSent` (a per-project receipt flag written right before the commit request; `step` is rewritten on every resume and is not evidence) | any (the commit may have been sent) | continues from the commit; a stopped source starts the target only from this operation's snapshot, so without it resume is not offered | dispose; abort is neither offered nor accepted | `<c> recovery resume <id>` |
| project `prepared`, no `commitSent`, operation of a #215 coordinator | source stopped (crashed before any commit request) | blocks; the phase stays `prepared` (nothing was committed, so there is nothing to start from); not offered | abort if no effects, dispose | `<c> recovery abort <id>` without effects, else stop-and-archive (the lock refuses starting that hub by hand) |
| project `prepared` | source unavailable, starting, stopping or not inspected | as above when it reads again | none: abort (its hold may still stand) and stop-and-archive are refused until it reads | `<c> recovery status <id>` once it answers |
| project `prepared`, operation of an older coordinator (no `commitSent` written) | source not running, or not inspected | as its own runner does | dispose once it reads running, stopped or missing; abort neither offered nor accepted (it may have committed) | `<c> recovery status <id>` |
| project `started` or `peers-restored` | target stopped (a crash or reboot after it started), this operation's snapshot kept | records the restart (dead instance, time), retires the dead instance's done and waiting `restored:<peer>` bindings, moves the project back to `stopped` and starts the target from the snapshot; once per resume | dispose | `the target stopped after it started; resume restarts it from this operation's snapshot` (`stopped again after restart <n> in this resume` when it stops again) |
| project `started` or `peers-restored` | target stopped, snapshot gone | blocks; not offered | dispose | `this operation's restart snapshot is gone, so nothing can start it` |
| `retired:<peer>` (a done or waiting restoration of a dead target instance) | Orca lists its terminal, or cannot be read | closed under the close receipt rules (`closedRetired:<peer>` `pending` until Orca no longer lists it); an unreadable inventory changes nothing | dispose | `close Orca terminal <handle> by hand` or `check it in Orca`, `then <c> recovery resume <id>` |
| project `stopped` | target stopped without this operation's snapshot (never committed) | blocks; not offered | dispose | `the target is stopped and this operation's restart snapshot is gone` |
| project `stopped`, `started` or `peers-restored` | target running unfenced, as another instance or another version | blocks; not offered | dispose | `daemon is not owned by this recovery operation` (or `daemon instance changed`, `target daemon version mismatch`) |
| any, at staging | preserved source or staged target changed, or (first staging of these bytes only) target protocol or recovery waivers refused | blocks; recorded as `final`, so resume is never offered again | abort if no effects, dispose | the refusal |
| any, at staging | the protocol probe did not answer (killed, exit 1) before the first staging | blocks, not final | dispose; abort if no effects | `resume again once it can run`; once staged, the checks are not run again |
| disposition recorded, first act not finished | any | refused | abort refused; stop-and-archive where `disposeRefusal` allows it | as the disposition row below |
| `closed:<peer>` `pending` | Orca still lists the terminal | blocks | dispose | `close Orca terminal <handle> (the login shell it runs in) by hand, then <c> recovery resume <id>` |
| `closed:<peer>` done | peer attached again | blocks | dispose | `end that <peer> session, then <c> recovery resume <id>` |
| `restored:<peer>` `pending` or `failed` | session attached with the planned id (or an accepted new one: fresh choice, planned fresh start, zero-turn Claude) | recorded as restored | none: `--fresh-session` is neither offered nor accepted while the inspection shows the planned session attached; when it cannot tell (not inspected, target unreadable), the `failed` receipt alone decides, and a chosen fresh session whose original then attaches is cleared on resume while its audit entry stays | none |
| `restored:<peer>` `pending` or `failed` | another session attached | blocks | dispose | `end that <peer> session and close its terminal, then <c> recovery resume <id>` |
| `restored:<peer>` `pending` or `failed` | no session, verified live launcher of the current target | records `waiting {origin, binding}` with the exact binding, waits up to 600 s for authenticated attachment; timeout retains both for resume | dispose | `attachment not verified within 600 s; terminal <handle> retained; resume after it attaches` |
| `restored:<peer>` `pending` or `failed` | no session, a live launcher belongs to an older target instance | blocks, retains the original receipt; no terminal created | dispose | end that launcher and close its terminal, then `<c> recovery resume <id>` |
| `waiting {origin, binding}` | the planned or accepted session attaches | runs the ordinary settlement rules, writes a waiver for an accepted replacement or clears `fresh` when the planned session returns, exactly revalidates the selected terminal and clears the waiting origin | none while the planned session is attached | none |
| `waiting {origin, binding}` | selected launcher gone, but an older target instance's launcher remains live or unknown | blocks and retains the selected binding and waiting origin; no failure or retry is inferred | dispose | end or verify the older launcher, then `<c> recovery resume <id>` |
| `waiting {origin, binding}` | selected exact signed launcher gone, target confirms no session or other live launcher | pending origin (including a new launch): records `failed` and blocks; failed origin: records `failed` and retries the launch | fresh session (Codex, Claude), dispose | the failed-restoration choices below |
| `waiting {origin, binding}` | selected identity unreadable, replacement terminal, or target unreadable | blocks, retains exact binding and waiting origin; never adopts a replacement or treats unknown as gone | dispose | verify the saved launch or target, then `<c> recovery resume <id>` |
| `waiting {origin, binding}` | no current launcher record (including a confirmed-ended other-handle row), with no session or an id-less attachment and no older live/unknown launcher | polls within the same 600 s bound; timeout retains waiting | fresh-session only for waiting:failed (subject to ordinary choices), dispose | `waiting:<origin>`; resume uses the same exact binding |
| `done {binding}` | launcher gone or no session attached | blocks exact restoration verification, retains done and its resumable conversation; never launches again or records failed | dispose; no fresh-session | resume the recorded conversation; `done` |
| `restored:<peer>` `pending` | no session, launcher gone or never recorded | receipted `failed`, blocks | fresh session (Codex, Claude), dispose | the failed-restoration choices below |
| `restored:<peer>` `failed` | no session, launcher gone or never recorded | launches again (fresh if chosen) | fresh session (Codex, Claude), dispose | the failed-restoration choices below |
| `restored:codex` absent | rollout missing | receipted `failed`, blocks, no terminal created | fresh session, dispose | the failed-restoration choices below |
| any, before close or create | Codex store unreadable | blocks, nothing closed or created | dispose | `make <store> readable, then <c> recovery resume <id>` |
| `restored:<peer>` absent | the planned session attached | recorded as restored | none | none |
| `restored:<peer>` absent | another session attached, or a recorded launcher live | blocks, no terminal created | dispose | `end that <peer> session and close its terminal` (or `wait until it attaches, or end it and close terminal <handle>`), `then <c> recovery resume <id>` |
| any receipt being settled or launched | target hub not running as the expected instance (unavailable, starting or stopping; a stopped or other target is settled by the rows above), or a launcher or launcher record file that cannot be read | blocks; no receipt changes, nothing created | dispose once the target reads running or stopped | `wait until the target answers` (or wait for / end the launcher, or inspect the record file and move it aside), `then <c> recovery resume <id>` |
| `fresh` recorded for a peer | none live | launches it without a resume id, records the new id | dispose | none |
| disposition recorded, not finished | any | refused | stop-and-archive only | `rerun <c> recovery dispose <id> --stop-and-archive --reason <text>` where `disposeRefusal` allows it, else `wait until <project>'s hub settles, then <c> recovery status <id>` |
| `completed` or `cancelled` | any | nothing to do | none | none |

The restore transition function is `restoreTransition` in
`src/cli/upgrade-restore-state.ts`. Its generated table below is checked byte for
byte by `test/upgrade-restore-state.test.ts`; the Cartesian test separately
checks all 540 receipt/evidence/choice cells. `settle` and `revalidate` propose a
state only: the runtime commits it after authenticated session and exact
terminal validation. Fresh-session eligibility is shared by status, interactive
operation lines and refusal messages: only `failed` and `waiting:failed` expose
it, further narrowed by Pi, an existing choice, a planned fresh start, target
waiver support and the planned session already being attached.

Restore transition table (generated).

Cells show action -> next receipt status. Fresh-session eligibility is marked fresh; peer/operation-specific restrictions still apply. Exact terminal revalidation and settlement must succeed before persisting a proposed done receipt.

| Priority condition | Decision |
|---|---|
| Target stopped or changed | block -> unchanged |
| Running target, other session not allowed | block -> unchanged |
| Absent receipt | unstarted; initial launch is handled by the runtime outside this receipt table |
| Done, running target, no attached session, gone launchers and positively gone saved terminal (#463 supplemental evidence) | reattach -> failed; one recorded-session repair, no fresh-session choice |

Running target, no attached session (either allowOther value):

| Receipt | live | gone | unknown | no-record-yet | replaced | older-instance |
|---|---|---|---|---|---|---|
| pending | poll -> waiting:pending | fail -> failed; fresh | block -> pending | fail -> failed; fresh | block -> pending | block -> pending |
| waiting:pending | poll -> waiting:pending | fail -> failed; fresh | block -> waiting:pending | poll -> waiting:pending | block -> waiting:pending | block -> waiting:pending |
| waiting:failed | poll -> waiting:failed; fresh | create -> failed; fresh | block -> waiting:failed; fresh | poll -> waiting:failed; fresh | block -> waiting:failed; fresh | block -> waiting:failed; fresh |
| done | block -> done | block -> done | block -> done | block -> done | block -> done | block -> done |
| failed | poll -> waiting:failed; fresh | create -> failed; fresh | block -> failed; fresh | create -> failed; fresh | block -> failed; fresh | block -> failed; fresh |

Running target, planned session or explicitly allowed other session (different decisions are labeled):

| Receipt | live | gone | unknown | no-record-yet | replaced | older-instance |
|---|---|---|---|---|---|---|
| pending | settle -> done | settle -> done | settle -> done | settle -> done | settle -> done | settle -> done |
| waiting:pending | settle -> done | settle -> done | block -> waiting:pending | settle -> done | block -> waiting:pending | block -> waiting:pending |
| waiting:failed | settle -> done | settle -> done | block -> waiting:failed; fresh | settle -> done | block -> waiting:failed; fresh | block -> waiting:failed; fresh |
| done | planned: revalidate -> done; other: block -> done | planned: revalidate -> done; other: block -> done | planned: revalidate -> done; other: block -> done | planned: revalidate -> done; other: block -> done | planned: revalidate -> done; other: block -> done | planned: revalidate -> done; other: block -> done |
| failed | settle -> done | settle -> done | settle -> done | settle -> done | settle -> done | settle -> done |

End of generated restore transition table.

The failed-restoration choices are `<c> recovery dispose <id> --fresh-session
<peer> --reason <text>` (Codex or Claude; records the lost session and resumes;
if the original session attaches after all, the recorded loss is cleared) and
stop-and-archive. When the operation's own coordinator predates these commands
(it has no `dispose`, refuses abort and resume on a lapsed hold and prints no
`next`), `<c>` names the running release for every action: abort, status and
dispose run in that process, while resume still runs the operation's own runner
and its `next` entry says what that runner cannot do. Stop-and-archive stops a
target that speaks an older control protocol at that protocol (a `kill` fenced
by its instance), then waits for its manifest and registry claim as the
lifecycle stop does. The disposition and its audit are written before the first
act. When the operation's coordinator predates #215, that same write sets the
receipt's `schema` to 2 (#227): an older runner never reads `disposition`, and an
older global `ahub recovery resume` still runs it, but every older runner and
abort refuses a schema other than 1 before it takes the lock or claims the
runner, so it exits having written nothing (an older `resume` still prints
`scheduled`; an older `status` still prints the receipt). A #215 coordinator's
operation keeps schema 1: its runner refuses a disposition itself, and a 0.12.20
CLI can still rerun its dispose. This release accepts schema 2 only with a
disposition, and the next abort or dispose that holds the runner claim moves a
schema-1 disposition 0.12.20 recorded on an older coordinator's operation to 2. A recovery launch of `ahub codex` records its launcher before the hub's
`start` round trip; an ordinary launch records it after, so a refused start never
replaces the record of a Codex already running.

#225: a target that stopped after it started is restarted only while its state
directory holds this operation's unreleased snapshot. The runner records the restart
in the project's receipt (`restarts`: the dead instance and the time) before acting,
moves each done or waiting `restored:<peer>` binding to `retired:<peer>`, clears the instance
and moves the project back to `stopped`, whose path starts the target from the
snapshot; the journal imports the snapshot only at revision 0, so the second start
continues from what the first wrote. `closed:<peer>`, `commitSent`, `fresh`, waivers
and the install flags stay. Restore closes each retired terminal (or finds it
absent) before relaunching that peer, and a peer whose retired session was an
accepted new one (fresh choice, fresh start, zero-turn Claude) is relaunched by that
id, which the operation-fenced waiver already covers, unless it has nothing to resume
(a Codex thread with no rollout, a Claude session with no transcript): that one starts
new under the waiver. Evidence reads the launch
records of every instance the operation started for the project, the dead ones
included, and a peer attached to the new instance without a session id is a session
of unknown identity, never "nothing attached". One restart per project per resume:
a target that stops again blocks with the restart count, so a crash loop never
spins unattended. Operations whose coordinator predates #225 keep refusing (their
own runner does), with stop-and-archive as the way out.

A Codex thread with no rollout is not blocked at the plan only when the hub saw
Codex start it (`native_thread` with `fresh`, logged by the adapter when it
adopts a thread) and logged no Codex `turn_start` while it was the adopted
thread (Codex writes the rollout with the first message). The plan then lists
it under `freshStart`, says so, and it restarts as a new session with nothing to
lose. Detaching forgets nothing; a thread whose start the log does not show
(resumed, an older hub, a pruned log) is unsure and stays a plan blocker, as
does one with turns. A planned fresh start still needs the store to show the
rollout missing: an unreadable store blocks the close and the create.

### Interactive screens (#272)

`ahub upgrade`, `ahub restart` and bare `ahub recovery` on a terminal are a
front end to the commands above, never a second coordinator.

- The screens (`src/cli/upgrade-interactive.ts`) read the plan, the receipt, the
  runner claim and the live inspections, and change an operation only by running
  `recovery resume|abort|dispose` or `reset` as a child process, with the
  operation's own coordinator (`recoveryArgv`, the argv form of
  `recoveryCommand`). Each command decides its own refusal.
- The operation screen's choices are `nextChoices`, the structured form of the
  `next` list: `nextActions` is its text, and the invariant test that holds
  `next` to what the commands accept also holds the two together.
- One choice is not in `next`: cancelling while a runner only waits for its
  source (`cancellableWait`: phase `running`, step `prepare:<project>`, no
  effect receipt, no commit request). The screen stops only a runner that
  `signedRunner` names: a claim whose recorded process signature still matches.
  `recoveryRunner` answers an unsigned claim (a coordinator of 0.12.20 or older)
  from its bare pid, which is enough to wait for and never enough to signal, so
  cancel is not offered for it. The receipt is read again at the key press, and
  `recovery abort` then reads what is live once more. A runner killed after it
  recorded an effect leaves an operation that abort refuses and resume
  continues, as after any runner crash.
- The plan screen can end attached agents before the operation exists (user
  request, 2026-10-10: choose to end headless or TUI agents during an upgrade).
  A TUI agent is ended by closing the terminal the plan bound to its session; a
  headless agent by the console-role request `peer_stop` to its hub (#278),
  which an older hub answers as unknown. The plan is not acted on as it was
  drawn: `endPlannedPeer` reads again the lock, the hub instance and the peer's
  attachment, and for a TUI agent the attached session and the terminal's
  handle and incarnation (`inspectTerminals` for that one session); any
  difference ends nothing. `closeTerminal` itself compares only the terminal's
  handle, incarnation, worktree and root. An ended agent is offline in the next
  plan, so it is neither waited for nor restored. Nothing is ended once an
  operation holds the lock: the coordinator's roster check reads a planned peer
  that left as a changed source. With several projects in the plan an agent is
  named `<project id>/<peer id>`, and a bare name attached in more than one
  selects none. A Ctrl+C between two agents leaves the rest alone.
- A Ctrl+C while `apply` checks the plan again creates no operation.
- Ctrl+C leaves the screens and stops nothing; the terminal is not read again
  after it, because a parent process that died on the same signal (`bun x`, a
  hand-over) may have returned the terminal to the shell. While a progress view
  runs, a line (Enter) opens the operation screen instead. A prompt answers an
  interrupt or the end of input with no value, never with text.
- A follow that starts right after a command scheduled a runner (resume, a
  fresh session) waits for that runner's first write, up to 5 seconds: until
  then the receipt still shows the blocked state it was scheduled from. It
  starts from the receipt as the command left it (a fresh-session choice writes
  the receipt itself before it schedules the runner).
- The daemon's `recovery inspect` lists every condition `recoveryReady()` waits
  for in `blockers` (task commands, completion checks, Pi calls and a release
  in flight, an unsettled Pi, besides busy peers, approvals, startup and a
  budget transition). The roster identity comparison is not listed. A hub that
  is not ready and names no cause is shown as such.
- The progress view prints the receipt's steps and, during `prepare`, the
  source's own readiness blockers. `inspectRecovery` copies them into
  `Inspection.recovery.waiting` for display only; `planFingerprint` leaves
  `recovery` out, so they never change a plan's identity.
- Without `--to` the target is `npm view @staix/agent-hub version`. `--yes`
  keeps requiring `--to`, so an unattended apply names its release. `--to` is
  checked as an exact version before it reaches the registry or a package spec.
- The dry-run plan gains `projects[].source.recovery.waiting` when the hub
  reports something in progress; nothing else in the non-interactive output
  changes.
- Out of scope: a hub-side interrupt of a running turn (the running source may
  be older and would not know the request), and answering approvals from the
  screens.


### Post-restore detachment and recorded-session reattachment (#463)

A done restore receipt remains done for an offline peer unless both independent
proofs hold on the same running target instance: every relevant launcher is gone,
including older target instances, and the exact saved terminal is positively
orphaned or missing. Disconnection alone, an unreadable or truncated inventory,
unknown launch records, changed terminal identity and a different attached session
never authorize a replacement.

The pure restore table has one additional rule: done + running target + no attached
session + gone launchers + positively gone saved terminal proposes reattach ->
failed. The original 540 cells with no new evidence remain unchanged. Before
returning the block, the runtime saves a per-project, per-peer reattachment marker
with the accepted done binding, detection time, fixed cause `detached after restore`
and state `ready`, plus the failed restore receipt and `started` project phase.
The blocked operation identifies that project and peer structurally, never by
parsing error text.

Resume reuses the ordinary restore path with that accepted conversation, session
file, backend and model. Before any new terminal effect the marker becomes
`attempted`. Chosen waiting bindings remain durable and reuse the existing 600 s
attachment bound; an interruption cannot grant another create. A second detach or
an exhausted attempt blocks with its recorded cause. These repairs default to
recorded-session-only continuity: no automatic fresh/zero-turn replacement is
introduced. Only the explicit missing-history exception below permits a person
to select a replacement. Strict session/file checks remain for repairs;
ordinary verified-empty Pi attachments retain their pre-existing id-only rules.
When `recordRestart` retires a known done or waiting binding from a dead target,
it clears that binding's repair fence. The normal #225 relaunch preserves its
accepted conversation and a new target gets its own repair allowance. The additive
per-peer `repairedSessions: true` provenance survives this fence reset and repeated
restarts. It authorizes no creation: accepted done/retired bindings remain the
session source, and fresh-session choices and zero-turn substitutions remain
excluded automatically for that repaired conversation. A person may explicitly
choose `dispose --fresh-session` for a failed repaired Codex or Claude conversation only after
the coordinator records a typed positive missing-transcript/rollout observation
bound to the accepted session, and disposal rechecks that same recorded store as
missing before writing the loss and audit. Found, unreadable, malformed or absent
evidence never permits this choice. The choice records the accepted conversation
as lost; it does not run a terminal. The receipt also records
`freshOverride {peer, evidence, checked, at}`, exposed in person status and the
archive summary. New missing observations and overrides include `checkedPath`: the
exact Claude transcript file or recursively searched Codex sessions directory.
The lookup and display share the same captured-environment/default-home path
resolver; this is evidence of that checked location, not proof of every native
store layout. Refusals name the checked location as well. Resume retains the existing launcher fences,
close-before-create and waiver rules. An uncertain
creation with no durable selected binding does not gain a second creation by
merely losing the target. Database contention retains its typed retryable outcome.

Repaired missing-history disposal is never delegated under `--live-test`.
Because ordinary #408 fresh disposal uses the same argv and remains delegable,
the CLI first classifies the already-loaded receipt read-only. An unreadable,
unparseable or unclassifiable receipt, including a peer absent from its projects,
refuses delegation. A repaired override is refused before runner/lock acquisition
or coordinator mutation. Core repeats the trusted per-invocation delegation
check before the lock and after its under-claim read. No model/request field
can grant person authority, and no new public waiver flag is introduced.

Pi remains excluded from fresh-session under #215. For a positively missing
accepted Pi session file, blocked guidance prints the operation's
`recovery dispose <id> --stop-and-archive --reason <text>` command and then
`ahub --project <root> pi`. The normal Pi start retires a proven-unresumable
archived bookmark without falling back fresh in that same start; its notice
guides a subsequent normal start. The Pi fresh-session refusal itself prints
the same stop-and-archive and project-scoped start commands. Unreadable or invalid
evidence stays held.

The person-only `ahub recovery reattach <operation> <peer>` is admitted only for
that operation's current structured reattachment block. It claims the existing
runner fence, rechecks the held target and restores only the selected peer. It
accepts no session override, performs no release or installation, and leaves the
remaining operation for resume. Agent shells and live-test delegation cannot
invoke this person decision. Person status and block guidance list the recorded
Codex thread, Pi session file and Claude session with quoted commands from the
operation's coordinator.

Status guidance, the archive summary and the Pi continuity bookmark share one
accepted-binding resolver: restored done/waiting, then a validated reattachment
marker, then a decoded retired binding for this peer and project, then the plan.
A malformed retained binding is unavailable, never permission to fall back to an
older conversation. This includes the accepted Pi file, backend and model after
a #225 target restart.

Stop and archive retains the operation's accepted session identities. After a
confirmed owned target stop and snapshot archive, it may write one private,
project-bound Pi continuity bookmark. The next normal `pi.auto_start` passes that
recorded identity through the existing start-mode and lifecycle path; it never
falls back fresh because a bookmark is invalid or unreadable. The bookmark is
consumed only after authenticated attachment proves the same session and file,
not merely after opening a terminal. Atomic compare/consume cannot remove a newer
operation's bookmark. No global operation-directory scan or native probe is used
to discover sessions. The person summary distinguishes historical target startup,
plugin installation and the remaining global CLI installation, and continues to
say abandoned, not completed or rolled back.

A missing, expired, unreadable or foreign snapshot prevents a continuity bookmark,
not stop-and-archive itself. Disposal records a per-project continuity warning and
still releases its machine lock. An actual rename failure of this operation's own
snapshot retains the existing failure and retry path. Optional bookmark storage
failure is recorded as unavailable rather than blocking this last-resort exit.

A valid bookmark is archived with a structured reason under its exact CAS when a
different authenticated Pi session becomes the saved crash record, its recorded
session is proven unresumable, or a later recovery successfully releases the
project. Unknown I/O or provider failures do not prove an unresumable session.
Malformed or unverifiable bookmark evidence remains fail-closed. The TUI resume
argv carries `--session-file` when available, otherwise `--session-id`, never both.

### Continuity retirement follow-up (#463)

An externally retired or replaced bookmark invalidates the daemon's cached copy.
A failed compare-and-swap re-reads the private bookmark; absence drops the old
in-memory selection, while newer or unreadable evidence remains distinct from
absence. Session recording writes `sessions.json` only when its serialized peers
change. Settlement may use an already durable unchanged crash record but may not
retire continuity before that record was successfully written. No offline-Pi event
forces a redundant write. A header whose session id disagrees with the selected
bookmark is `bookmark_mismatch` (bookmark inconsistent), not evidence that the
session itself cannot resume. Archival remains non-destructive and never starts
a fresh session.

Repeated Pi continuity settlement storage failures back off for 30 seconds for
the same bookmark digest and authenticated peer generation/metadata. A new
digest or authenticated identity can retry immediately; successful settlement
clears the failure. An unchanged failure logs once, without session-file churn.

## Recovery presentation (#466)

Interactive upgrade and recovery screens reuse the console's Span tones, paint,
measured wrapping and resolveColor precedence. Auto uses TTY and environment
rules; explicit always has exactly the console's behaviour, including on a pipe.
Default and never retain existing piped, dry-run, status and dispose JSON bytes.
Raw JSON, including [j] and --json, bypasses paint and width handling. Human plan,
progress, error, menu and summary lines fit the measured terminal width.
The #272 simulated-TTY golden moves to this #466 presentation contract; its
restart identity, board and non-TTY byte assertions remain unchanged.

Only nextChoices supplies operation actions. Presentation may annotate a choice
as recommended or disabled, but cannot create an action, bypass a refusal or run
a driver. Enter defaults only to a read-only action; applying, resuming or
reattaching requires the explicit action key. Preserve the full human wait
condition from nextChoices, replacing only its retained status command in normal
output. Existing commands through io.run remain the only mutation path. A
destructive choice names its stop/abandon consequence before confirmation. Resume
really runs stage again, labelled "checking retained release"; the screen reports
only work observed on that attempt and keeps internal coordinator paths verbose.

Operation receipts may add read-only wait timing metadata with ISO waitStartedAt,
deadlineAt and waitEndedAt values. The coordinator records them at the actual
prepare and awaitAttachment wait boundaries. They do not set or extend any
deadline, change controls, alter the 540-cell transition oracle or its supplemental
matrix, or turn unknown evidence into a decision. Older receipts say "timing
unknown"; updatedAt is never substituted for the actual wait start.
Each new runner attempt clears the previous timing projection before observing
its own waits, so a resumed step cannot display a previous wait as current.

Preservation errors carry a typed cause from the exact queue, manual-pause,
task-board and budget integrity comparisons. What/Why/What-to-do is rendered from
that cause and recorded recovery guidance, never inferred by parsing a combined
error string. A read-only end-inspection port may supply current runtime state to
the human summary; a failed readback is unknown. Summary rendering performs no
lifecycle action and distinguishes recorded installation effects from current
runtime observations. Older readers ignore the optional presentation metadata.

Current native terminal, session, launcher, target and attachment-timeout guards
may record a closed presentation cause containing only the actual IDs, states
and wait window observed at that guard. A repair wrapper retains only a proven
inner presentation error. Generic errors and lookalike objects remain untyped;
their messages are never classification input. This metadata changes no guard,
error message, restoration receipt transition or permission to create a terminal.

Presentation timing writes are best-effort observations: retain their in-memory
values, log a fixed warning on a metadata write failure and continue. Ordinary
receipt/effect writes remain authoritative and fail normally. A newly observed
blocked or completed step with no measured start has unknown elapsed time, never
an invented zero. Waiting prints on a changed condition plus at most one elapsed
tick per minute. Screen-owned recovery children keep stdout quiet on capable
coordinators so the parent alone renders progress and outcome. All external
renderer values containing line breaks or controls are visibly quoted before
wrapping; they cannot become new column-zero guidance. Colour flags follow the
console grammar exactly: a single `--color=<mode>`, never a bare or repeated flag.

Recovery authorization and the presentation parser share the pure
`recoveryPresentationFlag` classifier. Authorization identifies the action after
skipping the accepted one-shot presentation flags (`--json`, `--verbose`, `--color=<mode>`). Such flags never hide
person-only reattachment from agent or live-test refusal checks; normalization
confers no authority and unknown flags still fail the command parser.


## Recovery-held hub publication amendment (#478)

2026-10-18: Keep exact carried-queue integrity equality. Every checked prepare renewal carries the verified target features stored on the operation. Ordinary post-commit observational inspection stays free of pre-commit compatibility checks.

Only an authenticated recovery operation with verified target support opts into hub deferral; a bare bus delivery fence retains its existing queue admission and does not confer daemon operation authority. The bus accepts hub-originated, deliverable notices during recovery into optional `BusSnapshot.deferredHub`, persisted by the existing private delivery journal and restart snapshot. These originals are outside delivery queues and their integrity projection. The accepted audience and envelope metadata, including private marking, are captured without new text-writing paths. FYI and hop-dropped publications keep their existing record-only behavior. Withdrawal and role/feed revocation also cover deferred originals. Backlog retention counts them as accepted work.

A target advertises `recovery_deferred_hub` beside `task_cancel`. Before a commit to a target without that verified feature, the source materializes deferred originals into normal queues; expected integrity therefore verifies those rows normally. No old target is asked to preserve a field it cannot read.

Deferred restore validation refuses malformed, non-hub, duplicate or already-accepted ids with a typed recovery error. The FIFO is capped at 2048 originals; overflow refuses admission without dropping accepted work or releasing the hold. Each release transfers an original through normal publication and checkpoints its removal from the deferred FIFO together with its queued/seen state before delivery is allowed. A crash resumes from the journal, preserving id dedupe. Failed checkpoints leave the original pending and recovery held. A retry of an already archived release still completes the bus release; a later ordinary startup also completes durable pending publication. Abort and lease expiry retain their recovery ownership until pending publication can be checkpointed.

When no typed presentation cause exists, the human blocked screen shows only the existing sanitized first recorded error line, with controls removed and a 512-code-point cap. The action is uniform: resolve the recorded error, then resume or choose an offered action. Feature compatibility is a conditional option only, never classified from an error substring. JSON and piped rendering are unchanged.


### Deferred-notice edge paths (#478 review amendment)

An expired source lease retries a failed release checkpoint on a short timer; a vanished coordinator is not required to unstick the hold once storage recovers. Reset previews count deferred recipients as pending delivery ids, and stopped-runtime reset atomically records their discard audit and removes the originals without publication. Deferred records require their captured recipient array. Flush rollback restores only publication-owned state (affected queue arrays in place, deferred and seen ids, withdrawal bookkeeping and pending outcomes); it never reloads a live bus snapshot or changes its recovery mode, prefaces or independent pauses. Advisory nudges, like publication events, run after the checkpoint.

A corrupt deferred field still refuses daemon restore. Coordinator inspection catches only the typed deferred-corruption error, keeps independently verified stopped evidence, reports an unknown snapshot binding with a static blocker, and leaves person abort/stop-and-archive exits available. It never claims that the corrupt snapshot can be resumed, repairs it or exposes rejected content.

## Bridge mismatch retry and release history

A wire mismatch (4426) leaves the bridge's MCP transport open. Tool calls
report the mismatch, and the bridge tries the project endpoint again every
five minutes. If a hub upgrade does not restore compatibility, run
`ahub setup` and restart the session. Other terminal-close cases keep
their existing behavior.

The release age and prior-protocol count determine an accepted startup
window. Use the wider window subject to the implemented floor of 16.
The default is 16–17. Protocol 15 or older needs a fresh session.
The settings accept nonnegative integers and require a restart. Status
publishes the accepted range. It reports the floor limit only when at least
one setting exceeds its default and the requested range reaches below the
implementation floor. Retain the scalar field at the accepted
minimum so published clients can still read the descriptor.


## Keep-first Claude upgrades

The package manifest declares one session contract number each for Claude and
Codex. The project runtime record copies that data from the verified package.
An unknown contract follows the legacy plan. The upgrade can compare the
target's published contract and staged manifest before committing the source.

An attached Claude session is eligible for `keep` when the reported live
session ID is available, its contract matches the target, and its bridge
fits the target window or it uses the project relay. A live session ID comes
only from the attached connection. A missing ID follows the legacy plan with
`session id unknown`. `--recreate` uses the legacy plan and sends an empty
kept roster.

Prepare validates the kept roster against the current live connections and
binds it to the operation. Only the busy-state wait for those peers is
excluded. Commit revalidates every connection's reported session ID.
Abort, release and preparation expiry clear the roster. A kept session
reconnects to the replacement without a terminal command and must report
the original ID.

Gap handling (#1807 T4): During a hub replacement the Claude bridge (`claude-channel.ts`) and relay (`claude-relay.ts`) hold each new `tools/call` for at most `GAP_HOLD_MS` (30 s, `src/adapters/claude-connection-policy.ts`, no env var or file) and release held calls in arrival order when the next connection is ready; the hold also ends on standby, detach and terminal. An expired call returns `claudeGapText`, which names the upgrade and the next step. A call already written to the closed connection is never resent. A push queued for a kept session before the hub stops stays in the delivery journal and is delivered once, with one accepted receipt, after the replacement hub starts on the same state dir and the session reattaches (`test/upgrade-keep-delivery.test.ts`).
