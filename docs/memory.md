# Hub memory integration

Agent-hub consumes the first-party [`@staix/agent-mem`](https://github.com/STAIxBWLB/agent-mem) library through the declared range `>=X.Y.Z <M.0.0` in [package.json](../package.json) (X.Y.Z at or above 0.33.0, M the next major; the lockfile resolves a release inside it). A plain release inside the range is accepted without a hub release when the package's `HOST_API_MIN` and `HOST_API_VERSION` are positive integers, `MIN <= VERSION`, and their range intersects the host API range this hub supports (`[1, 1]`); a package without them, or with an incompatible host API, is refused with the cause and the next step. A new major is a reviewed raise. Format-floor note: a new minor may raise the on-disk format floor, and a store written by it is not readable by an older hub or amem, so roll the hub back only together with the store, and read agent-mem's release notes for the new floor before upgrading. The package owns portable storage, tiers, graph, goals, sync, import and raw commands. Agent-hub owns caller authority, current project privacy policy, task lifecycle integration and presentation. Claude-mem is an optional, explicit import source only; runtime recall and capture make no worker HTTP requests.

The declared range is `>=0.67.0 <1.0.0`. The lockfile resolves agent-mem 0.67.0, which pins `@staix/cli-output` 0.1.6 and `@staix/mcp-stdio` 1.2.1. Recovery requires the cli-output pin to match the hub's (#1768). The range also keeps agent-mem's outstanding-task index (`MemoryStore.unsettledTaskKeys`, agent-mem#610, since 0.39.0; see [Task lifecycle and host policy](#task-lifecycle-and-host-policy)). The hub refuses an agent-mem release older than 0.67.0 at load. Since 0.39.0, each populated profile has a v6 derived index beside the v5 one, so a 0.38.0 reader (such as a 0.46.1 hub) can share the home; 0.42.0 adds a separate search cache, so older versions keep their own index. `HOST_API_VERSION` stays 1. Releases from 0.43.0 through 0.47.0 leave the store and sync format floors unchanged. Agent-mem 0.45.0 can read session-bearing notes in storage. Use 0.46.0 or later to import or promote those notes with attribution intact.

Before upgrading agent-mem from a release before 0.65.0, set the capture windows you want. Since 0.65.0 the built-in capture retention is 45 days for authored rows (Record, Recap, Compact) and 14 days for tool events, where the older default was 90 days for both. Eviction removes the oldest capture rows first, in bounded batches on each capture append, and uses the authored window, so a hub that appends capture rows deletes rows older than that window without a separate step. Tool events past the tool window leave the filtered reads (search, MCP reads and briefs) but stay on disk until `amem gc --confirm` or the authored window removes them. To keep longer windows, set `capture.retention_days` and `capture.tool_retention_days` in `settings.json` in the memory home, and keep the tool window at or below the authored window. A shard's machine-directory `config.json`, the home's `capture-config.json` and `capture` fields in `amem.config.json` override that file, and agent-mem 0.65.0 ignores it, so check the home's windows with `amem config show`. That command does not read shard overrides, so after a capacity split also check `projects/<key>/machine/<id>/config.json` in the memory home. A repository `.amem/settings.json` cannot set them. The settings file also gained `ui.*`, `skills.*` and `mcp.max_sessions` keys in 0.67.0. Per agent-mem's v0.67.0 release notes ("Compatibility with N-1"), 0.66.0 rejects the whole `settings.json` that holds them, so set them only after every install that shares the memory home runs 0.67.0. The same notes say a 0.66.0 matcher purge refuses to rebuild a capture database marked `record-holds-v1` or `held-trim-loss`, so run that purge with 0.67.0, and a 0.66.0 hook can evict a Record held by a pending candidate.

## Portable core and data directory

The [agent-mem repository](https://github.com/STAIxBWLB/agent-mem) is the reference for the data model, immutable entry IDs, append-only segments, derived SQLite index and rebuild equality, home selection, import cursors, dedupe and machine sync. Shared v1 remains the default and needs no migration: schema `agent-hub.memory/v1`, canonical hashes and log/machine/lock paths remain compatible. `memoryHome()` comes from the package and selects `AMEM_HOME`, then `$AGENTHUB_HOME/memory`, then `~/.agenthub/memory`; an explicit `StoreOptions.home` keeps its parent-directory meaning. The test preload (`test/hub-home.ts`) clears inherited `AMEM_HOME` and supplies an isolated `AGENTHUB_HOME` when none is provided.

`src/memory/` contains hub integration only: briefs, recall, the in-process amem client and deterministic capture. `src/hub/memory-policy.ts` supplies `withoutPii`, `promotionScreen` and `mentionsPrivatePath`; `src/hub/read-tools.ts` supplies screened peer reads. Deny, hardened git, realPath and process identity come from the package's Node-safe `@staix/agent-mem/platform` entry and are re-exported through the existing local/hub/Pi modules. No core implementation is vendored in agent-hub. The `0.1.1` platform subpath is required because `0.1.0` exposes only a root entry that loads `bun:sqlite`, which Node-hosted Pi extensions cannot import. This is a packaging compatibility export; the platform algorithms are unchanged.

## Selected memory profile

The memory root `M` is independent of the project state directory. The package's `M/profile.json` selects shared v1 or an explicit generation `G`; an absent selector means shared v1. The hub opens the selected profile with its current privacy screen and configured TTL. A generation uses `M/generations/G`, reads legacy prefixes through the package's readonly bridge, and writes its own rows and sync history there. The bridge does not migrate legacy bytes or use the legacy index. Exact-entry prune remains the package's person-only operation; it adds no shared-v1 operation and gives hub tools no prune authority.

A curated split (agent-mem#15 T2, `amem migrate --shards`) writes `M/shards.json`. Once it is active, the hub opens memory through the package's `openShardStore` for the project's key: `memoryProjectKey` of the hub's project, resolved through the person-reviewed alias log of the memory home, the same key the `amem` CLI binds. The daemon and `ahub memory`/`ahub goal` read and write under that key, split or not. A running hub resolves the key once at start; when `amem alias add` later maps that key elsewhere, its binding latches unavailable at the next memory entry, and a restart binds the new key. That store is this project's shard, with the user shard as its overlay. Other projects' private notes are not in it. A project first seen after the split gets its own shard on first open. The binding compares the shard identity (key, sealed generation, selector revision) at every entry. A split marker that is not active (captured, malformed, or a dangling or unreadable `shards.json`) refuses with `amem migrate --shards --resume` as the remedy and is never read as an empty or legacy store. A marker that appears under an open unsplit binding latches that binding unavailable. Without a marker, the hub opens memory exactly as before. `ahub memory profile-check` is split-aware: on a split home it compares each running hub with the shard profile of that hub's own project (alias-resolved key, sealed generation, selector revision) without opening a store, and an inactive split reports the `amem migrate --shards --resume` remedy and exits 1 (#536).

All hub consumers share that binding: Tasks notes and lifecycle operations, leases, suggestions, briefs, recall, peer read tools, dashboard, ask and automatic sync. Standalone `amem` and `ahub memory`/`ahub goal` must resolve the same root and profile to see one another's writes. An invalid selector or missing/corrupt generation disables native memory without taking down the bus or task board; it never silently opens shared v1. The daemon reports its package/profile binding and availability separately from ordinary hub health.

Person-facing status and memory output show the profile and nonzero malformed-row count. Allowed agent-shell reads retain current row screening and receive only a short profile label; full generation IDs, the memory home and home-wide skipped totals are available through authenticated person status and person CLI receipts, never the shell-readable status.json file or agent CLI output. Domain JSON shapes are unchanged; the additive `memoryProfile` receipt belongs to status, profile-check and the person-only decay object. Profile-check reports the registry scope it inspected; inventory separate custom registries too before treating zero live claims as quiescence.

A running daemon keeps its original binding. Explicit checks at hub operation entry and before sidecar writes fence later operations when the selector changes or becomes unavailable; they do not switch stores in place. A check re-reads the whole profile when its metadata changed or the last full check is 10 seconds old: an invalid or incompatible change is refused, a valid writer renewal is not, and a file rewritten inside a placement window that a checkpoint has frozen is refused by the first operation after those 10 seconds if the full check reads it (#2573). That check reads the frozen journal records only once a realm has been admitted after the placement activation; before that, damage there goes unnoticed, as it did before. These checks are not atomic with an in-flight core operation: changing selection during such an operation is outside the supported cutover contract. Before migration or a selector change, quiesce every consumer of this memory home and close its handles; reopen through the supported session-preserving lifecycle afterward. A public core pre-write hook is the upgrade path for atomic in-flight cutover. Current policy screening, PII-turn refusal, capture exclusion and fail-open task delivery remain in force.

Candidate/counter data stays at `M/candidates.db`, independently of the selected note profile, using the package's explicit sidecar home convention. It is not copied into `G`, migrated or synced. The hub fences sidecar producers with the note-profile binding. Since agent-mem 0.7.0, `amem review` lists and accepts candidates on a selected generation too, writing accepted notes into that generation; dashboard acceptance is still not added.

Source and synthetic fixture checks do not authorize migration of the person's memory home. Before real migration, every hub sharing the memory home must run 0.12.30 or later. Real rollout still needs separately approved installation, matching live package/root/profile/selector bindings, synthetic cross-write and prune readbacks, and a supported quiesce/close/reopen sequence before separately confirmed real migration. Every running hub using this home needs an authenticated receipt: a matching ready binding, or a generation-capable unbound receipt (`disabled` when native memory is off, `unavailable` when opening failed) proving it holds no memory handle. An unbound daemon and zero running hubs are quiesced for memory; a stale bound handle, unreadable registry or unknown runtime is not ready. Real account/device sync, native capture and live memory receipts remain distinct acceptance legs. See [agent-mem migration and prune](https://github.com/STAIxBWLB/agent-mem#generation-migration-and-exact-entry-prune) for the person CLI and recovery limits.

When a running hub reports memory unavailable, a local agent shell can run `ahub memory profile-check` to read its own project's public status. This diagnostic cannot establish migration readiness. For migration, the person runs the same command in each registry to check all registered projects (Refs #2532).

In the person's registry check, before suggesting a restart, the CLI checks whether its loaded agent-mem can read the home's curated format. For an authenticated hub using the same home, it checks the current project key, alias and profile with a fresh binding. On a split home it verifies the project's admission, lifecycle, seal and user overlay. This read-only check opens no store, creates no shard or lease, and leaves the running binding unchanged. It cannot prove a future store open will succeed or establish what caused the earlier failure.

The first failure of an open binding appears in the `hub native memory disabled` notice and the status receipt's `latchCause` field. The cause contains no path, project key or package error text. Check the following before reopening the hub through the supported restart procedure.

- For `home-changed`, verify the configured memory home and its symlink target.
- For `profile-changed`, confirm the selected generation and any shard cutover.
- For `alias-changed`, check the project's alias mapping before writing again.
- For `metadata-read`, check the selector, shard and alias files for readability and valid contents.
- For `metadata-stat`, check directory access and symlink resolution for the home and its metadata.
- For `store-status`, inspect store health with `amem doctor`.

**Proposal for #2523.** Keep the immediate latch even on a read failure. A failed read leaves the selected identity unverified. A later successful read cannot establish which identity was active during the gap. Reconsider bounded retries only with evidence of a transient failure that can be distinguished safely from a cutover. Confirmed changes always disable the binding immediately.

If the CLI cannot verify the selected profile, it exits with code 1 before checking individual hubs. Follow the recovery instruction for the interrupted operation. A captured split needs `amem migrate --shards --resume`. For unpublished writer renewal staging, follow the `amem migrate --sync-placement --abandon` and dry-run steps shown by agent-mem. If the selector or user shard is damaged, inspect it before rerunning `ahub memory profile-check`.

For each affected hub, the row explains the result. `--json` also reports it as `diagnosis` (#2157).

- `missing-handle` means the hub opened no handle and the project selection now verifies. The hub remains quiesced for the migration check.
- `invalidated` means the current profile, generation and selector revision match the failed binding and verify again. The old handle remains unusable and blocks migration readiness.
- `unopenable` means the current selection still fails validation. Follow the refusal shown in the row. If the format requires a newer reader, upgrade to the indicated agent-mem version or later. If the project is outside the active sync placement inventory, the row gives the admission preview command. Once the project verifies, the check stops repeating that startup refusal.
- `selection-changed` means the old binding differs from the current selection. The row and its JSON `nextStep` field give the cutover procedure. Quiesce all consumers of this home and close their handles. Confirm the intended selection, reopen consumers through the session-preserving lifecycle, then run `ahub memory profile-check` again.
- `unknown` means the check was inconclusive. If the probe could not verify the project, check that its registered directory exists and you can enter it. Restore the directory or your access if needed. If the selection changed during the check, wait for the home to stabilize. Rerun `ahub memory profile-check`.

For `missing-handle` or `invalidated`, preview a session-preserving restart in the affected project with `ahub restart --dry-run`. Review the plan before running `ahub restart --yes`, then check the binding again. The diagnosis leaves the migration readiness rules and exit code unchanged.

If the CLI cannot verify its loaded agent-mem release or host API, follow the installation guidance in the refusal before checking the profile again.

For a standalone CLI refusal, inspect the selector and generation state and run `ahub memory profile-check`. If deliberately abandoning the selected generation, use the person-only `amem migrate --deactivate` recovery path; a CLI error does not itself require restarting a hub.

## Turning it on and off

On with any project config (`.agenthub/config.json`); `"memory": { "native": false }` turns it off for a project.
`memory.short_ttl_days` (default 14, a whole number from 1 to 3650; anything else fails the config) sets how long
short-term entries live after their task is approved, and `memory.sync_interval_min` (default 10, 0 off, at most 1440) how often a running
hub syncs once a remote is set. Writing and
reading are fail-open: a store that cannot be written costs one notice, and never a tool call or a turn.

## Task lifecycle and host policy

Notes on open tasks stay short-term. Approval settles the task and can promote decision, contract and fail notes; findings stay short-term. The approval itself does not wait for the store: it makes one board transition and records the settlement, which runs after the approval's response from one entry per project and task key, so a repeated approval notification joins that entry instead of adding a second. A short note written on an approved task carries the short deadline itself, so it is never mistaken for a note still waiting for promotion. The hub injects its current project screen through `StoreOptions.screen`: another project's notes are left to that project's processes, and secret-looking text, current PII patterns and private paths keep a note local rather than promoting it. A task's current paths are screened as well as its stored nodes. Task-specific deadlines retain the existing configured TTL and package lifecycle semantics.

Each queued settlement gets at most three attempts, 100 ms and then 400 ms apart, and the hub reports it as `pending`, `settled`, `failed` or `unresolved`. `failed` means the memory profile fence refused the settle; `unresolved` means the store reported that a write may have started (agent-mem 0.65 `settleWithOutcome`) and its durable `settlementStatus` was not `complete`, so the queue stops at once and never replays it. A call the store proves wrote nothing is retried within the three attempts and ends `failed`. Only a `complete` outcome, or `complete` durable status after an unresolved one, counts as settled, so a project row without its user overlay is never counted settled and a retry cannot write the note twice. An entry whose task was replaced, left `approved`, or became PII is dropped without touching the store. Settlement stays in the hub's own process, so while another writer holds the store's mutation lock an attempt can still wait out that window, and a queued settlement can hold other work for one lock window per attempt ([#2371](https://github.com/STAIxBWLB/agent-hub/issues/2371)).

After startup, the hub repairs interrupted settlements in small batches so it can answer requests between them. It pages through outstanding task keys for this project. If the index cannot answer, it checks approved tasks individually. Before each repair it reads the current task again and checks its approval, identity, privacy and existing settlement. A concurrent approval can therefore finish the work first.

Goal notices and lease renewals can run while repairs are pending. The first automatic memory sync waits for the pass to finish. Stopping the daemon cancels further batches. Failed or interrupted repairs remain eligible at the next start.

A repair counts as settled only when the queue itself settled it. The start also pages the package's `unresolvedSettlementKeys` and shows each such key as an `unresolved` entry that is never replayed, so a partial write stays visible across restarts. The queue keeps at most 64 failed or unresolved entries, dropping failed ones first, and the snapshot's `unresolved` count keeps any it had to drop. The approval's settlement timer is held until the control reply has been written, so a slow approval cannot start settlement before its answer.

## What gets written

- `hub_remember` from any peer or `ahub remember`, after the existing checks: a note about a PII task, or one matching a
  PII pattern, is refused; the PII screen (#198) must clear it; a note that looks like it holds a secret (a private key,
  a cloud or GitHub token, `password: ...`) is refused.
- The hub's own notes on a task: the done summary (finding), the review verdict and an escalation (decision), with the
  same PII and secret rules. Nothing about a PII task is written.
- Notes go to the in-process amem store only; no note is sent to claude-mem. The other peers get the note line on their next delivery.

## Graph integration and suggestions

The hub supplies task refs, plan paths/symbols and note context when extracting deterministic nodes. Briefs and ask use the package graph; the portable node and edge model is documented in agent-mem.

Model-suggested edges are off by default (`"memory": { "suggest_edges": true }`). After a note is saved, the hub's model (the digest-condensation route) may name `contradicts` or `same_topic` between it and up to six near entries. Answers are checked against that closed list and stored as `hub-model` suggestions. They are dashed on the dashboard and excluded from briefs, recall and `ahub ask` until a person confirms one (`ahub memory confirm <id>`); a rejected suggestion disappears.

## Long-term task integration

In the configured conductor's managed session, type one exact instruction per change. For example, type
`/agent-hub:ahub run goal new Ship docs --milestone Draft outline --depends 1a2b3c4d`.
Use plain words without shell quoting. For an existing goal, replace the part after `run goal` with
`link 1a2b3c4d 12`, `state 1a2b3c4d active`, `done 1a2b3c4d` or `take 1a2b3c4d`.
Use the id in the reply. Only public board tasks and visible goals and dependencies owned by this project qualify.
The running daemon must have native memory enabled. Sharing and forced takeover remain terminal operations.

Goal storage and leases are supplied by agent-mem. The hub integrates them with board tasks:

- **Titles** and milestones are kept to one line (whatever another machine wrote), and recall lines are sanitized, so
  they cannot carry a forged message header into an agent's context.
- **Links**: a peer joins its own board task to one of this project's long-term tasks with
  `hub_task_propose(..., goal: "<id>")`; a person links any board task of the project to any long-term task with
  `ahub goal link <id> <task>` (through the running hub, so the board task is checked). Nothing about a PII task is linked.
- **Lease**: while a linked board task is in progress on this machine's hub, the hub holds the long-term task's lease
  (default 4 hours, renewed past half its time). It looks at every in-progress task at start, every 10 minutes, when
  a task changes on the board and when a person links one, so a task worked on for hours keeps its lease. It never takes a lease another machine holds: the console says who
  holds it, and a person takes it over with `ahub goal take <id> --force`, which voids every earlier claim. A lease that
  expired is free for anyone.
- **Conflicts**: sync is eventually consistent, so a lease is advisory. Two machines that claim inside one sync window
  both stand: the earlier claim holds and the other shows as a conflict everywhere (status, dashboard, `ahub goal`)
  until a person settles it with `--force`. There is no consensus; a broker would make it a real lock if concurrent
  work across machines ever needs one.
- **Where it shows**: at hub start (a console line per open long-term task of the project), in `ahub status`, in
  `ahub goal list`, on the dashboard's Long-term tasks tab, and leading the session-start recall. Briefs bring along
  the entries of the long-term task's other board tasks.

```bash
ahub goal new "native memory" --milestone "phase 1" --milestone "phase 2"   # a person's
ahub goal link 1a2b3c4d 12
ahub goal                                  # open long-term tasks, their state and lease
ahub goal show 1a2b3c4d
ahub goal take 1a2b3c4d [--force]
ahub goal state 1a2b3c4d blocked
ahub goal done 1a2b3c4d
```

## Automatic sync integration

A person configures the private remote with `ahub memory sync --remote <private-git-url>` and can sync immediately with `ahub memory sync`. Machine labels use `ahub memory machine --label <name>`.

A running hub checks whether to sync 5 seconds after start and every `memory.sync_interval_min` minutes (default 10, 0 disables it) once a remote is set. agent-mem records success at the end of a pass. Because the recent-success window equals the interval, a lone hub can skip the tick after a success; with the default interval this means roughly one completed pass every 20 minutes. Failure produces one log line and never blocks a turn; without a remote it does nothing and creates nothing. The package retains one sync per machine, public-GitHub-remote refusal and unknown-visibility warnings. Credential-helper use is restricted to the memory repository the hub creates, never a project's git repository, and never prompts. Transport, segment merge, lock and retained-history semantics belong to agent-mem.

Each daemon keeps its own retry state (#2275). While it waits, a timer tick starts no sync, changes no receipt and writes no log line. Check `memoryProfile.sync` in `ahub status --json` for either of these fields.

- `blocked: true` means a person needs to act. The causes are `bound`, `checkpoint-refused`, `checkpoint-pending`, `writer`, `policy` and `declined`. Follow `nextStep` before retrying.
- `retryAt` gives the next attempt in Unix milliseconds. After `lock`, `remote`, `unavailable`, `unknown-outcome` or `stopped`, the first retry is due one interval after the pass finishes. Each further transient failure doubles the delay up to 24 hours. A successful pass resets the delay. A busy or recent-success skip does not count as a success.

A person can still run `ahub memory sync` at any time. On success the CLI asks the running project hub to clear its pause for the same memory home. The last automatic result remains visible. The command also works offline. Restarting the hub or changing its memory sync policy version clears the pause. Other hubs that share the home keep their own retry state.

Screen identity (#2483). The periodic pass and `ahub memory sync` hand agent-mem a declared row screen, so agent-mem checks the screen identity at bind, at each 64-row slice and at the closing proof, and an unchanged store can use the placement no-op cache instead of screening every row again. The identity is one digest of everything a verdict reads: a screen revision, the agent-hub and agent-mem versions, a daemon or CLI tag, the project key and `cwd`, the host policy version (profile, generation, selector revision, `local.deny`, `pii.paths`, routing PII patterns), the content of the machine agent-mem config and of every repository `.amem/config` from `cwd` up, whether each of those directories holds a `.git` entry (it decides which repository config agent-mem reads), and the content of every task's `refs.paths` and `plan.paths`, with whether either column is over the 64 KiB screen bound. A new or edited task path therefore changes the identity: the next pass screens every row again, and a pass that is running when it happens stops with a `policy` refusal. Task paths are digested from the stored rows, not from a revision counter, so a restart, a restored database or a rollback gives the identity of the paths it holds. The daemon and the CLI keep separate screens and never share a cached result. The identity is read before the policy is built, and a later read that differs refuses the pass with category `policy` before any plan or push. The daemon then lifts its pause, so the next pass runs under the new rules. The pass keeps the plain screen, and publishes what it publishes today, when `pii.paths` is set (those verdicts depend on filesystem state), when a caller supplies its own screen, or when an input cannot be read. Identity values, paths and error text never reach logs or status.

The person can change the interval live with `ahub settings set memory.sync_interval_min 0` (or a whole number of minutes up to 1440). Turning it off stops future passes; a pass already running finishes. Enabling it schedules a first pass after 5 seconds.

## Reading it

- **Task briefs**: when a task is handed to an owner, its brief lists hub memory first (entries one or two hops from
  the task's paths, symbols, issue and task: a linked fail first, then nearer, then newer; superseded entries dropped;
  other projects' entries only when shared), then related amem curated notes, `memory.brief_items` lines in all. A peer is never
  shown the same entry twice in one hub run.
- **Session-start recall**: this project's long-term decisions, contracts and fails (and shared ones) lead the recall block; display-only filtering omits automatic approval notes, while changes-requested notes show their nonempty reasons. Lines preserve their headers and end at word boundaries with a visible marker when capped; each delivery deduplicates memory ids across prefaces and note lines. Stored notes and brief evidence are unchanged. Recent short-term amem curated notes follow; each gets half of `memory.inject_tokens` when both answer. The long-term section is ordered by observed use (#1330): the sidecar's `delivered` and `cited` counter rows are per delivery, so they are summed per entry; entries with a cited share lead (highest share first), entries with no observed use keep the store's newest-first order, and entries delivered at least `memory.preface_unused_after` times (default 20) and never cited move to the end of the section, so the display cap cuts them first. An entry with null counters, no sidecar, an unreadable sidecar or `memory.preface_unused_after = 0` keeps today's order: unknown is never read as zero. Nothing is deleted or demoted by this (demotion is proposed by agent-mem and accepted by a person), the short-term amem section keeps its store order (the client builds that text), and the setting applies at the next session start. Each preface records one `preface` event (bytes, memory lines, whether it was reordered) and `quality.json` totals them under `events.preface`.
- **`ahub ask`**: entries that match the question and the graph neighbourhood of what they are about are evidence, cited
  as `[mem:<8 hex>]` for existing native projections or `[mem:<32 hex>]` for full entry references. A question that carries PII skips them. `ahub ask --remember` writes a pending candidate, never curated evidence; a person must review it.
- **`ahub memory`** generally works offline; an agent's `profile-check` reads its own running hub. An agent shell (an honest marker such as `CLAUDECODE`, `CODEX_THREAD_ID` or `AGENTHUB_PEER_ID`) runs the whole family except the person's few forms (#1522, owner decision 2026-11-16): `list`, `search`, `show`, `suggestions`, `machine` (`--label` included), `sync` (`--remote` included), `import`, `dedupe` (`--apply` included), `promote`, `demote`, `forget`, `supersede`, `rebuild`, `decay` and `declined`. The recording forms (`sync`, `import`, `dedupe`, `promote`, `demote`, `forget`, `supersede`, `rebuild`) run inside amem's agent attribution, so amem records and shows the agent (the peer id, `actor: agent`), never the person, and applies its screened-visibility check to every target; each still runs its own preview and confirm steps and policy screens. If amem's attribution cannot be reached, or no agent identity is found, the change is refused and nothing is written, never run as the person. `decay` and `declined` are read-only and show an agent only the generation prefix, never the home path, selector or skip totals. Still the person's: `graph` (its labels are unscreened note text), `confirm` and `reject` (judging a suggested link), the full `profile-check` registry inventory for migration, `--live-test` delegation of any memory write, and every command outside `memory`: hub verdicts and authority (approvals, task review verdicts, campaign verdicts, capabilities, `learn` accept and reject, conductor actions, queue retries) are not memory commands and keep their refusals. The marker is attribution, never person intent anywhere else. `ahub goal` keeps its own rule: `new`, `state`, `done` and `take` are the person's, and `ahub goal link` is the configured conductor's, the hub recording the peer as the link's actor. Managed peers use the bounded `hub_memory_search`, `hub_memory_show` and `hub_memory_graph` tools through the daemon, with project scope, `memory_read`, PII-turn refusal and capture exclusion:

```bash
ahub memory                              # this project's entries, newest first, with tier counts
ahub memory list --tier long --kind fail --peer codex --since 2026-10-01 --json
ahub memory search parser quoting        # every word must match the title, text or nodes
ahub memory search parser quoting --ungrouped  # show individual hits from the same task
ahub memory show 1a2b3c4d                # one entry with provenance and edges (this project's or a shared one)
ahub memory graph 1a2b3c4d --hops 2      # its neighbourhood as edges, a person's (labels are unscreened); also a node: path:src/csv.ts
```

With agent-mem 0.27.1, `ahub memory search` groups visible curated hits for the same task and marks the number folded into the best-ranked hit. `--ungrouped` returns individual hits; grouping is a read-time presentation and does not rewrite memory. The daemon's `hub_memory_search` uses its own screened read path and is unchanged by this CLI grouping.

- **The dashboard** has a Memory section: short- and long-term tabs, search, filters by kind, peer, machine and time,
  the list of entries, and for a selected entry or node its neighbourhood (one or two hops, at most 200 nodes) as an
  inline SVG drawn in the page with the same edges as a text list, and its detail with provenance. It is read-only and
  stays inside the page's content security policy: no requests other than the dashboard's own snapshot.

## Changing it

`list`, `search` and `show` may run in agent shells, so they leave out notes that match the project's current PII
patterns or are about a path its `pii.paths` makes private (a shared note was accepted under another project's patterns) and say how many; the dashboard shows a person
everything. A person's, from a terminal (agent shells are refused, the conductor's too, until the hub passes an agent actor to amem):

```bash
ahub memory promote 1a2b3c4d             # a short-term entry gets a long-term copy
ahub memory demote 1a2b3c4d              # a long-term entry becomes short-term and expires
ahub memory forget 1a2b3c4d              # gone from the index here, and on other machines once synced
ahub memory supersede <old> <new>        # the old one is dropped from briefs and recall
ahub memory rebuild
ahub memory dedupe                     # inspect legacy claude-mem duplicate groups
ahub memory dedupe --apply             # append supersede relations, never rewrite log bytes
```

For storage-level forget, supersede, expiry and dedupe semantics, see [agent-mem](https://github.com/STAIxBWLB/agent-mem). A forgotten shared entry remains in log and remote git history; removing that history is a person's operation. The hub keeps current project privacy checks around every raw command callback. The standalone `amem --policy-free` choice is not available through `ahub memory` and never grants a peer extra authority.

## Importing from claude-mem

`ahub memory import claude-mem [--db <path>] [--limit N] [--restart]` is a person's command. It imports peer-tagged hub observations for the current project through the package's read-only SQLite importer. The hub supplies the current routing PII patterns and `pii.paths` screen; model answers and secret-looking text remain excluded. The source database is never changed.

The package owns deterministic import identity, text-only graph extraction, cursor bookkeeping, tuple fallback and result counts. `--restart` revisits rows skipped under an earlier policy. Claude-mem's basename namespace can still collide between unrelated repositories; a superproject's observations stay out. A repository without an origin still uses machine-local project identity. These ceilings are unchanged by the library switch.

`ahub memory dedupe [--apply] [--json]` remains console-only, including listing, because it shows unscreened note text. The package's reconciliation appends ordinary supersede operations; historical log bytes are never rewritten.

## Measuring it

Whether hub memory helps is measured, not assumed (#258 AC11, with #248):

- Each task brief writes a `memory_brief` event with counts only (hub-memory items, fails among them, supplemental
  items in the legacy `claudeMem` count field; new events identify `source: "amem"`); research records keep `briefs` (`delivered`, `withFail`), and `ahub research` splits approved tasks into
  "a fail note in its brief", "brief without a fail note" and "no brief recorded" (first pass, rework, check failures).
- `ahub bench run --memory off|claude-mem|native|both` declares an arm's memory and refuses a hub that runs with other
  settings; compare the arms with `ahub bench compare`.
- Whether an agent retried an approach a fail note had ruled out cannot be read from ids and counts. A task whose brief
  carried a fail note and was still sent back or failed a check is a candidate, to read by hand.

## Privacy

- Nothing about a PII task enters the store: the tool refuses it and the hub's own notes skip it. Text that matches a
  PII pattern, that the PII screen does not clear, or that looks like a secret is refused or skipped with a notice.
- Hub log lines about memory carry ids and counts only.


## Stage A plan guard and fail notes (#412 P7-1)

A plan's explicit paths/symbols and refs paths are matched against live, screened fail `about` nodes (the source of v1 `rules_out` graph edges). Matching fails lead the owner's brief and the review delivery's checklist; accepting a plan or claiming work returns the same current advice. Existing related-memory fails-first ordering is retained. Unrelated fails do not gain plan priority. The guard informs, never blocks or changes the task, and PII tasks never invoke it.

Curated `hub_remember` notes carry a 16-character writer session key when the daemon has the current adapter's session ID. For socket-owned peers the request must come from the current attachment. The daemon hashes the observed ID with `captureSessionKey`. Console and unbound calls omit the field, and existing notes keep their original contents.

`hub_remember` accepts optional string fields `approach`, `symptom`, `cause`, `evidence`, and `retry_when` only with `kind: "fail"`. Provided fields appear in that order with labels `Approach`, `Symptom`, `Cause`, `Evidence`, and `Retry when`, after optional plain text. A structured-only fail is valid; plain text remains valid. The completed text is validated before policy, storage or display: at most 4000 UTF-8 bytes, with actual/limit byte counts on refusal and no truncation. Every composed field passes the existing secret/PII/private-path checks.

## Decay review

`ahub memory decay [--days N] [--json]` is a read-only review listing that an agent shell may run (#1522); `--live-test` still does not delegate it to the person. Default age is 90 days. It lists this project's long-term, live, non-superseded notes strictly older than the cutoff, excluding links to open/active/blocked goals through the note's task or `about` nodes. Reads use current privacy screening and defer automatic promotions; authoritative JSONL bytes do not change. Index maintenance remains derived-only. A person or an agent acts separately through existing `demote` or `forget`, recorded under that actor. These are review rows, with no candidate-sidecar write.

## Read-time staleness hint

Recall lines, native brief items, `hub_memory_show` lines and human `ahub memory show` output mark `(stale?)` when an allowed `path:` or symbol-file path is missing. CLI `--json` keeps the v1 row unchanged. The marker is never stored or used as evidence of correctness.

Each rendered batch has a shared cache and a hard bound of 32 metadata probes. On a tree not modified during the call, no hint probe reaches a `pii.paths`/`local.deny` path: declared private paths and the common deny policy are checked lexically first, including folded spellings and globs. Absolute/escaping paths, symlinks observed by a probe, denied paths, unreadable metadata and exhausted budgets are unknown and produce no marker. A concurrent ancestor swap by a process running as you can expose one existence bit; it is outside the [security threat model](security.md), and the deterministic ceiling witness is retained in the tests. Descriptor-anchored traversal is needed before supporting that scenario. Symbol nodes are checked only through their allowed file; this hint does not parse source symbols or read file contents. Current privacy screening still precedes rendering and peer-output byte caps. No new memory operation or candidate writer is introduced.

## Scheduled review and its switch (#1329 part 1)

`memory.review` is a machine-local block in `.agenthub/config.local.json`, and a committed config cannot start it (`ALL_MACHINE_LOCAL` drops it). It is off by default, and enabling it needs both caps:

```json
{ "memory": { "review": { "enabled": true, "every": "1d", "projects": [], "peer": "claude", "max_notes": 20, "max_tokens_run": 40000, "max_tokens_week": 150000 } } }
```

`every` takes a configured schedule's spelling (`<n>m`, `<n>h`, `<n>d`, at least 15m), `projects` lists project paths or directory names and an empty list means every project this machine holds, `peer` files the card for that peer and must name an eligible, attached owner (unset means the schedule cannot run), and `max_notes` bounds what one run reads. `max_tokens_week` must be at least `max_tokens_run`, and an enable without both is refused by the config loader and by `ahub memory review on`, so no daemon schedules a review whose spend nothing bounds.

A due run proposes one `review`-class card from a fixed template through the ordinary proposal path: the privacy screen, triage, routing, the schedule marker in its detail, and no second card while one is open. `memory.review.peer` must explicitly name an eligible, attached owner; a `reviewer` role holder is never substituted. If the peer is unset or fails owner admission, the run records an error naming `memory.review.peer`, creates no card and does not advance `last_run`; set it to an eligible, attached peer, then retry with `ahub schedule run memory-review`. The template names `ahub memory stale-anchors --json` as its input, so a run reviews only the notes whose code anchors no longer resolve; until agent-mem#324 lands, that stale-anchor report is the only input the package exposes. The card changes no code and no note outside that list.

`ahub memory review on|off|status` is the person's switch, and `--live-test` does not delegate it, like the rest of the family. `off` pauses the review's schedule through the store's epoch, cancels the card a run left open through the ordinary cancel path, and writes `enabled: false`; `on` writes the key and clears a pause set with `ahub schedule pause memory-review`; `status` prints the period, the caps, the last card, the counted spend and the next due time. The key is the one switch: a schedule's row is pruned the moment its entry disappears, so `off` leaves nothing paused behind. The block is classified live, so it takes effect on the reload rather than at the next hub start.

## Review task scope, proposals, budget stop and report (#1329 part 2)

**Tool scope (AC3).** While a turn is bound to an open review card that turn's peer owns — the card the hub proposed from the schedule, identified by its `Schedule key: memory-review` line, in `in_progress` or `changes_requested` — every hub tool call is checked against `memoryReviewScope` in `src/hub/memory-review.ts` before anything is written, and a refused call throws `PreEffectToolRefusal` with the card id, the cause and the next step. Allowed: the memory reads (`hub_memory_search`, `hub_memory_show`, `hub_memory_graph`), the proposal-only writes (`hub_memory_correct`, `hub_remember`), the consolidation preview and vault reads (`amem_consolidate*`, `vmem_search|show|list|read|report|links|graph|backlinks`), and the card's own lifecycle, messaging and read tools (`hub_checkpoint`, `hub_task_done`, `hub_task_escalate`, `hub_send`, `hub_task_show`, `hub_specs`, ...). Refused by family: a memory mutation (`memory_promote|demote|forget|supersede|accept`, the `amem_*` and `hub_memory_*` spellings, `hub_learn_accept|reject`), a vault note write (`vmem_create|patch|move|delete|promote|demote|merge|rewrite|archive`), a code edit or check (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `hub_check_start`), a peer start or hold (`hub_peer_start|hold|release`), and any other `hub_*` tool. The rule matches the bare tool name, so the same call under another MCP server prefix is classified the same way.

The binding is the turn's own attribution, not the peer: `reviewCardFor(by, taskId)` answers a card only when that task is the caller's turn task and the caller owns it, so the card's reviewer keeps every tool (a reviewer reviews the card rather than running it) and the owner's work on another task is ordinary work. Without the turn binding a peer's whole session would lose its tools for the length of a review, and every note it filed elsewhere would become a proposal on the card.

The scope is keyed on the card, never on the `review` class: an audit and a code review are `review`-class and keep their memory tools, and a peer cannot widen its own scope by writing a card, because only the hub writes the schedule marker. The hub's own MCP server is the surface this rule sees; a peer's other MCP servers and its shell are outside it, and a vault write or an `ahub memory promote` run there is refused by that surface's own policy, not by this gate.

**Proposals (AC4).** On a review card `hub_remember` never writes the curated store: in the card's turn the note becomes a `memory` candidate in the machine-local sidecar, with the card in its `about` nodes (`task:<id>`) and the peer in its origin ids; a note the same peer files on another task is an ordinary note. `hub_memory_correct` already only proposes. A person accepts or rejects both with `amem review`, and the hub holds no acceptance authority.

**Budget stop (AC5).** The hub counts a review turn's own tokens (its `tokens` increments in the usage roll-up, never an estimate) and compares the card's counted spend with `memory.review.max_tokens_run` and `max_tokens_week` — the run's own tokens, and this project's review cards of the last seven days. At either cap the hub asks the owner for one checkpoint and then escalates the card with reason `budget` through the ordinary escalation path, so the board records the move and the note carries the counted spend. `status` reports the same readings while a card is open. The comparison is against the roll-up directly: the execution budget's `tokens` unit is untouched, still answering a tokens limit as `unknown_usage`, because nothing but this review counts tokens and a unit that admitted them would make every other tokens budget read an assumed zero. The stop is read from the card's own history (an `escalated` entry with reason `budget`), so it holds across a daemon restart and a second turn cannot escalate the card again; and it counts only the card's owner's turns, because a reviewer's turn that names the card spends the reviewer's tokens, not the review's. A review peer that reports no token usage cannot be counted: the reading stays unknown and no stop is claimed.

**Report.** A completion on a review card carries counts only: notes checked (the memory entries the card's turns read with `hub_memory_show`), proposals by kind (corrections and notes), origin sessions found or expired, and tokens. The line is written to the card's history as `review counts` and returned to the reviewer. Counts this hub run did not observe read as unknown, never as zero; origin sessions come from the input agent-mem exposes today, so they read unknown until agent-mem#323 lands.

## Review candidates and local usage counters

Agents propose a correction with `hub_memory_correct {id, text, reason}`. The target is an exact id or unique visible prefix, screened under this project's current policy. The tool requires `memory_correct`, refuses private turns, and records a candidate with the full target id and revision. It does not edit a note or notify the other peers with the proposed text. Arguments and results are excluded from capture.

A `changes_requested` review with unmet items can create one fail candidate. Tasks screens the public task title, unmet items and review evidence before the sidecar write; private tasks, private turns, withheld text and failed or unknown screens produce no candidate. Cause and retry conditions are explicitly unknown unless a person supplies them when reviewing.

Candidates and rendered/delivered/cited counters live only in agent-mem's machine-local `M/candidates.db` (package retention: 500 candidates/project for 30 days, 10,000 counters/project for 90 days). They are never imported or synced and are not evidence for recall, briefs, ask or graph. A person reviews them with `amem review` and accepts or rejects through that CLI's TTY and policy checks, on shared v1 and, since agent-mem 0.7.0, on a selected generation. Dashboard acceptance is a later step. Accepted results are ordinary v1 notes under the package's acceptance contract; the hub tool has no acceptance authority.

Rendered observations use the final journal payload, including memory lines in prefaces and briefs, with the real delivery id. Delivered observations require the journal's first positive transport acknowledgement (or the pull path's completed read receipt). Failed or uncertain handoffs do not establish delivery; journal-less transports leave it unknown. Citation observations resolve `mem:<id8+>` in a peer message or task completion summary against screened project-visible entries. Citations use explicit `message:<envelope-id>` or `summary:<task>:<history-index>` observation keys when the source delivery is not proven; their rendered/delivered values remain unknown. They do not establish a per-delivery causal ratio. Duplicate observations are idempotent per entry/context/observation, not cumulative usage claims. Citations are also observed from a review verdict's note (`review:<task>:<history-index>`), a `hub_remember` text (`remember:<task>:<text hash>`) and a done's `spec_ack` reasons (`spec_ack:<task>:<history-index>`), under the same PII, review-observer, withheld-text and secret exclusions as a done summary (#1279). The research record's `memory` block counts them per task from the sidecar (docs/research.md): the retry signal counts exposed fail notes the plan touches that approval did not cite, and is a reading aid, not an outcome. Unavailable task, turn or session identity and unobserved metrics remain unknown, never zero. No observation is written for a private envelope, PII task or PII turn. These are delivery and citation proxies, not proof that an agent understood or used a note correctly.

## In-process recall and capture (agent-mem#13 P4)

The exact 0.6.0 pin is the first published package with P3. It was checked directly against the cache-busting npm registry read: gitHead `2a182f2f23b7744a746b6854f9fb920df627a99f`, published 2026-10-23. The hub uses the canonical, alias-resolved project key and the selected profile; caller-written legacy project-chain labels never select a different store. `memory.worker_url` is retained only as ignored legacy configuration, not a network destination. `ahub doctor` reports the library rather than probing a worker.

Changes from the worker integration are deliberate:

- Task briefs and ask use curated amem entries with authentic `mem:` identifiers. Raw capture is not evidence. The existing native graph-neighbourhood/fails-first path is retained.
- Recent recall supplements long-term notes with short-term curated notes. It does not recreate claude-mem's model-produced observation summaries. Those historical rows require the explicit person-run import.
- Local capture deterministically appends SessionStart, tool events, Stop excerpts and SessionEnd. Host session/turn/step/invocation identity distinguishes actual executions even when a provider reuses its tool-call id; a replay of the same observation dedupes. There is no model summarizer, worker, watcher or network call. Published CaptureStore owns bounded excerpts, cap/retention, contention spool and replay. The bound handle is reused; effective R6 config is checked before each append and a change reopens it before writing. Refusal and daemon shutdown close it.
- The host excludes private turns, PII tasks, private paths, memory/tool bookkeeping and secrets before capture. Source and evidence reads (`hub_source_read`, `hub_evidence_read`), review brief file reads (`hub_review_file`), evidence records, guidance and lineage calls, and SDLC audit and survey reports (`hub_audit_report`, `hub_survey_report`) are never captured. It screens complete input/output before truncation. Whole-row privacy screening also precedes read selection and rendering.
- Native task notes are written once. Auxiliary checkpoint and model-answer writes are candidates, not another curated copy; their submitted metadata is retained in the candidate text and their note kind is preserved. The complete candidate must fit the package's 4000-character limit, or the save is unavailable. Model answers are excluded from every curated read projection even if an old import contains one.
- Supplemental reads use bounded exact-project pages with explicit coverage; see "P4 supplemental read and capture bounds" below. Published SearchIndex supplies ranking after screening, with a term-wise labelled fallback when FTS5 is absent.

The integration test uses actual temporary stores with fetch denied and verifies recall, brief and ask without a worker, local-only capture, replay dedupe, privacy before excerpts, project binding and candidate/evidence separation. Older fixture transport tests use a host-only injected FakeMemoryClient; no URL or fixture registry is accepted from production configuration.

Historical benchmark memory-arm labels are retained for old records. Their `claude-mem`/`both` names are not evidence of a live worker on this runtime; new comparisons require a new declared condition and an amem-aware benchmark plan. No benchmark collection was run for this integration.


Write screening examines both the JSON representation and literal structured keys/values before storage escaping. Authoritative tool input/output JSON is decoded once, from the complete original output before excerpt bounding; arbitrary nested JSON-as-text or other encodings are not interpreted. Host locators such as cwd are not capture content and are not persisted: treating the project root as content would falsely classify every event as mentioning every private subtree. Persisted capture fields and complete tool data remain screened, and complete custom deny paths are checked before token fallback. The test-only old-HTTP projection retains its old 4000-character response cap; production capture delegates its bound to CaptureStore after policy.


## Agent-authored records (#1320)

Managed headless Codex, Kimi, Qwen, Jcode, Pi and local turns receive the package-owned Record instruction once per owned turn. Claude sessions keep their own amem hook path; isolated reviewers and person-owned TUI prompts receive no new instruction. The public `recordsEnabled` accessor from agent-mem 0.32.1 applies the effective machine/repository `records: false` setting to instruction, capture and Record preference. An unavailable policy disables this optional path.

The hub imports the instruction and parser from agent-mem. Valid final-answer records become `Record` capture rows with project and peer attribution, not curated notes or approved evidence. Complete text and anchors clear current secret, PII, private-path and deny policy before storage. Private, PII, review-scoped, remote, unbound and incomplete turns are excluded. Owner, turn, session, profile and policy must remain current; unsafe steering excludes the rest of that turn. No model or network call is added.

`amem:`-prefixed record lines, including rejected forms, are removed before shared-answer publication, digests and the console envelope log. The existing local Stop capture omits them too. Native console output can still contain the original answer. Routing audience, priority, hop and delivery receipts retain their existing meaning.

Task briefs and recall may prefer complete, screened Record lines when an authoritative generated-note ID and raw-anchor registry proves coverage. The registry receives only successful public `Tasks.note` writes; manual remember, withheld/private/PII notes, failed saves, foreign-repository ambiguity and incomplete anchor metadata create no proof. Replacement must fit the old footprint and the existing byte budget. Unrelated notes, fails, contracts and priority guidance remain. The bounded registry is in memory: after restart or eviction, unproved old notes keep their bytes. This is a display preference, never a memory deletion or promotion.

Record reads use the package's read-only 32-candidate window. A partial window retains a visible coverage marker; individual proven replacements can use complete known rows, while unproved notes stay unchanged. Before/after byte counters describe actual rendered blocks and projected shared bodies. Capture acceptance includes acknowledged existing or spooled receipts, not a claim of newly inserted rows or permanent retention. Native/provider behavior remains a separate validation leg.

All consumers sharing a memory home need coordinated amem upgrades; see [operations](operations.md#agent-authored-records).

## P4 supplemental read and capture bounds

Session-start supplemental recall is one screened short-term curated block from every author, including the receiving peer. No adapter platform whitelist or "agent-hub" pseudo-source remains. The supplemental view uses the published `readPage` keyset API: at most 16 pages of 256 exact-project candidate bodies, plus one lookahead. It never calls the materializing `list()` path. Newest project candidates are considered first; filtering private or non-short rows may leave fewer displayed rows. A remaining page produces `memory view truncated: newest 4096 project candidates considered` in recall, search and task briefs, including when all considered rows are withheld. The control status `memoryRead` reports the last read's `truncated`, `scanned` live candidate bodies and `limit`; it is not a total corpus count.

This supplemental path deliberately excludes other projects' shared rows, which could previously crowd out the project's own short-term notes. Native shared long-term recall, graph evidence and peer read tools retain their existing scope. The package still folds relation metadata during a body page; tier/scope-aware core pages and incremental metadata snapshots are the upgrade path for that remaining cost. No total-cost bound on the core refresh is claimed.

Capture reuses one store handle per bound project/profile home and closes it on a binding error and daemon shutdown. Effective published R6 config is checked before each append; changed cap or retention reopens the handle before that append, so person settings retain next-invocation behavior. Every effect still rechecks the current binding and screens complete input/output first. Persisted path metadata contains only project-relative read/write/edit paths; bash commands, git argv and outside-root paths are omitted from that column. Legacy library callers without a host invocation id still deduplicate a native id within a summary interval; live LocalPeer supplies a separate session/turn/step/invocation id. Other hosts must supply that port before claiming cross-turn identity.

## Canonical symbol anchors (#684 phase 3)

The hub normalizes function signatures with its shared symbol normalizer and uses the existing amem `symbol:<qualified>@<path>` node format. Code-backed completion anchors require explicit file identity; an unknown or name-only resolution never invents a file. Existing non-completion notes retain normalized plan-intent associations, which are not evidence that a symbol exists or changed. Completion notes replace those guesses with verified actual symbols, or none when observations are unknown.

At an admitted completion, only the current head's screened host observations are candidates. The optional code-facts `exists` check must positively confirm an unambiguous existing symbol before its node enters the new completion note. Private tasks make no symbol queries and write no memory. Unknown observations write no symbol anchors and the completion note labels their coverage unknown. At most 16 candidates are considered; new checks stop after a shared two-second scheduling budget. An already-started call retains the code-facts boundary's own bounded execution and cleanup, so this is not a strict two-second wall-clock guarantee. Missing evidence never refuses completion.

Earlier notes stay immutable. The completion note and earlier notes share the task's reset-safe node. `related(project, [symbol], limit)` reaches the earlier notes at memory hop two; literal graph edges are symbol -> completion note -> task -> earlier note. The pinned package's `graph(..., 2)` stops at the task node. No overlay, code structure, copied note, supersede operation or new storage schema is introduced.

ponytail: the symbol -> task bridge expires with the existing short-term completion finding; afterward a long-term note is found by symbol only through its own `about`. The upgrade path is phase 4 (#367), deriving edges from recorded changed symbols at read time without storing them.

By default, ripwire 0.6.7 supplies memory lookups and a qualified-name miss stays unknown. With `[lean] mode = "advise"` (#2220), the hub uses the external alean 0.5.0 or later for anchor and neighbour lookups. A `callers` answer may carry `total` and `has_more` together (`has_more` true and `total` above the rows given): the rows left out count as hidden, and either field alone, or on `callees`, is refused. It checks the engine version, root, exact commit and query before using any evidence. An unavailable provider returns unknown.

The doctor checks Owner.name, Owner::name and Owner#name across the commit. A unique match in the anchor's file gives `present`. A match only elsewhere stays `present-path-unverified` and reveals no other path. Bare names are scoped to the anchor file. Only a `symbol-not-found` answer with all five skipped-file counts present and zero can mark a lookup stale. Both incoming and outgoing calls must identify the same single definition in the seed file. Edges remain lower bounds.

`ahub doctor --stale-anchors [--json]` is an optional read-only inspection of symbol anchors against the current head. It reports bounded coverage and unknown evidence explicitly. A positive absence establishes stale status; unavailable, private or ambiguous evidence does not. It never deletes, edits, promotes or repairs a note. The default doctor checks are unchanged.

Inspection considers at most 256 exact-project notes and starts at most 16 code-facts checks, with explicit unknown/truncated coverage. A task-linked anchor also requires a current, public, reset-safe task record in this repository; historical public text cannot override a now-private, foreign or missing task record. A missing/uninitialized selected profile or project shard remains unknown and is not created. Existing core reads may maintain derived indexes and reader leases, but the report changes no authoritative note or candidate record.

## Symbol preparation and historical query compatibility (#684 follow-ups)

A filled symbol-preparation key (execution root, head and merge base) is reused between the prepare-only and completion passes. Within one pass, ripwire shares results by name. The alean check also keys on the candidate file and requires a matching path before storing an anchor. Completion still rechecks current privacy, repository and head provenance; cached advice never grants authority.

Plan-guard and related-memory queries include both an explicit raw symbol input and its normalized form, so an older `symbol:foo(a: string)@x.ts` association remains reachable alongside `symbol:foo@x.ts`. This is query compatibility only; existing notes and their IDs are never rewritten.

The default stale report leaves unsupported `#`, `->` and `:` lookup spellings unknown. A plain name not found by the index is labelled "absent from indexed definitions", not proof that an imported package API or type was removed. The JSON state/reason fields retain their existing meaning, with an additive label only on final validated absence rows.

Code-facts queries can register transient detached Git worktrees. Interrupted cleanup, including Ctrl-C, can leave a prunable registration. Inspection does not auto-prune: inspect `git worktree list --porcelain` and clean only a confirmed abandoned entry. A repeated owned cleanup failure returns neutral unknown coverage; borrowed handles remain caller-owned. Note and candidate bytes are unchanged by inspection.

## Read-time code neighbours (#684 phase 4)

Select a symbol in the dashboard Memory view and enable Code neighbours to inspect one hop of callers and callees. Dashed `calls` edges are computed through the optional code-facts boundary at the displayed full commit SHA; they are never stored in amem. Attached notes are highlighted, fails first. Turning the toggle off returns the stored graph. An ambiguous seed or name-only relation is withheld; unavailable or partial evidence is explicitly unknown.

`hub_memory_graph` also prepares this overlay for symbol starts. Stored and derived nodes share its existing maximum 120 nodes, 240 edges and 6144-byte serialized response budget (default 60 nodes). Omitted nodes/edges contribute to truncation. Authored note associations remain ordinary `about` or `rules_out` edges; only code calls carry the derived SHA stamp.

A preparation starts at most four canonical, path-qualified seeds and no new query after two seconds. It retains at most 32 distinct neighbours, 64 call edges and 16 screened attached notes. In-flight work retains the existing code-facts timeout and cleanup bounds. The file:name selector must attest exactly one definition; ambiguous/name-only seeds are unknown even when their relation lists are empty. Queries run outside the synchronous dashboard snapshot Git budget, and current HEAD, profile, policy and caller/task privacy are rechecked across awaits. PII tasks and turns do not query code facts.

Task briefs merge direct and neighbour-attached fail/decision notes first, deduplicate IDs and retain the existing combined `brief_items` cap and line excerpts. The cap is snapshotted once before selection; a reload applies to the next brief. The console task detail's related-note line counts this bounded brief selection, not all notes in the store; unknown code coverage remains unknown. This does not persist a code index, extend completion-note TTLs, or change amem's graph API.

Code-neighbour reads are optional work: review and completion queries take priority, interrupt an in-flight optional CLI and wait for its owned cleanup before starting. Optional unknown results are retained for five seconds; known topology is cached for thirty seconds, with a shared five-second minimum between derive starts. Current attached notes are refreshed and screened at publication, so this cache does not retain a stale note selection. Direct path/title/symbol advice is independent of code eligibility or availability and keeps its existing fail-open behaviour.

Only an open, visible Memory view requests dashboard code work. Console task detail uses a cache-only overlay lookup and returns unknown on a cold cache, without starting a code query. A derive makes one hardened Git HEAD probe; cached publication checks bounded Git-owned HEAD/ref files instead of spawning Git on every poll. Unsupported ref layouts or packed-ref inventories above 1 MiB remain unknown. Dashboard note filters apply to neighbour notes as well, and selecting a non-symbol resets the toggle. Stored symbol nodes retain their authored identity when derived edges are added.

## Plain corpus evidence

Machine-local `corpus.paths` can supply public `note:<path>#heading` evidence to `ahub ask` and task briefs. It is separate from durable amem notes: the hub writes no corpus body into the index or store, never reads an Obsidian vault from disk, and applies deny/`pii.paths` before reads and full-note screening before excerpts. Native memory counts exclude corpus rows. Existing brief item caps and priority fail notes remain in force.

PII questions and private task contexts do not query the corpus or shared observers. PII ask inference requires a positive `onCampus()` result, the pinned local fixed model and `onCampusOnly: true` through dispatch; unknown locality returns evidence without a model answer. Task/privacy/policy changes across awaits discard a brief before observation. Ask answers recheck the PII and note-PII verdicts of their gathered task rows and the caller-private context before dispatch and publication; unrelated board activity does not discard an answer. Corpus paths may be enabled with memory off; they are never exported as persistent memory automatically.

## Automatic sync health (#1173)

Profile readiness and sync health are separate. `ahub status` shows the daemon's latest completed outcome: not run, not-configured, stopped, ok, or failed with a closed cause, declined count when known, and a next step. Only agent-mem's typed `skipped` outcome counts as a skip. The latest typed skipped attempt appears in `ahub status` and the logs, with only the closed reason `busy` or `recent-success`; the dashboard keeps showing the last completed outcome. A skipped pass is neither success nor failure: it preserves the prior outcome and timestamp. The hub asks agent-mem to skip a pass after a home-wide success within a window at least as long as `memory.sync_interval_min`, so another hub's recent success does not become a failure here. Upstream error text, remote URLs, row IDs and private patterns do not enter this status. This state is process-local; a restart starts at not run until its first attempt. Missing remote configuration is the neutral `not-configured` state; agent-mem 0.26.0 reads the configured transport before outbound screening, so an unconfigured home reports it without inspecting rows. The host recognizes shared-v1, generation and sharded missing-remote messages as neutral. A stop before publication is neutral `stopped`. Both keep their safe next step and produce no failure log under `quietSyncError`. A successful attempt resets the failure episode.

While a pass runs, `ahub status` shows its start time and the previous completed outcome. After a failure, check the owning daemon for the cause, whether the call returned or threw, the last successful time and the next step. When agent-mem supplies a category, phase, size limit or publication counts, the hub reports only recognized values. A stopped pass that may have published data keeps a failure record. Recheck `amem sync --status` and the private remote before retrying. If the binding changes after sync returns, the profile can be unavailable while the sync result still shows the binding failure, phase and progress. A later busy pass that completed some work keeps its counts separately. Further skips preserve both sets of counts until a successful pass clears them.

A lock refusal stays a failure. For `lock-owner-unknown`, verify that no sync is running and inspect the lock before retrying. Starting with agent-mem 0.62.0, legacy transports report a proven live holder as a typed busy skip and distinguish an unverifiable owner from a mutation lock error (agent-mem#911). Older ambiguous contention messages remain `unknown`. Error text never creates a skip. The same release makes a legacy (non-placement) sync that meets a held lock return `ok: true` with `skipped: "busy"` instead of `ok: false`. The daemon and `ahub memory sync` read `skipped` before they record a success or move the last-success time. The busy text is `sync skipped: another sync or memory write holds a lock` (agent-mem#911).

Sync uses the configured agent-mem standalone policy, narrowed by the hub's current deny paths, PII patterns and project-private paths. Direct long-term writes clear that same policy before append. The core promotion callback rechecks each authored note payload: a declined note stays short while allowed notes can promote. Source logs are not rewritten. A policy is captured per attempt; the existing profile/selector and hub policy-version fences still apply, without claiming an atomic cross-process policy transaction.

An unchanged failure emits one safe log line per episode. A complete bounded policy inspection identifies the declined ID set for failure dedupe without logging those IDs or their text. An incomplete or unavailable inspection keeps the set explicitly unknown rather than treating it as empty. Other failures use a private error hash; no raw error enters status or logs.

`ahub memory declined [--json]` is a read-only inspection that an agent shell may also run (#1522). It reports physical outbound row IDs and safe policy categories, never title, body, path nodes or literal private patterns. Reads defer promotions and recheck the profile binding. Forgotten originals still matter: `forget` changes materialized visibility but leaves the source row in append-only history. Do not use it as a promise to clear a sync refusal.

The declared agent-mem range (floor 0.67.0; `inspectSyncPolicy` arrived in 0.47.0) supplies bounded `inspectSyncPolicy` inspection for shared-v1 and generation profiles. A complete result lists the declined IDs and safe rule categories for the inspected physical outbound history, including originals hidden by a later forget. An incomplete `input-bound` result may now carry an optional `bound` receipt (`kind`, `limit`, `observed`, `nextStep`); `complete` and `reason` keep their shapes. An unavailable, stale or bounded-out inspection remains explicitly incomplete; it never proves that no declined rows exist. The hub uses the public SDK rather than private helpers, snapshots of full history or its own portable log reader.

The package also owns per-row local placement. On success, the hub reports `ok` with the verified withheld and exported counts. Since agent-mem 0.23.0 the daemon passes `placementAttestation` on every `syncMemory` pass, built by the package's own `createPlacementAttestation` for the memory home (`hostPlacementAttestation`, `src/hub/memory-sync-attestation.ts`). A legacy or shared-v1 store ignores it. The hub supplies no writer facts of its own, never fabricates the proof and builds a new one per pass, so no measurement outlives it. A refusal (`PlacementWriterContextError`) is its own closed cause `writer` in status, the dashboard and the log: the category (`running CLI`, `host package`, `setup receipt`, `declared writer`, `active locator`, `home floor`, `writer renewal`, or `unknown` for an unrecognized SDK category), the cause class (`missing`, `changed`, `unavailable`) and the next step. For `host package, missing`, the running hub root is not an admitted writer. Check the project's `runtime.json` for the exact root. Use `ahub upgrade --to <version>` in that project to select a registry release. The capture at `releases/<version>/source-<digest>` needs a matching digest in `releases/<version>/registry/verified.json`. Restarting an unpublished build cannot supply that receipt. For other writer attestation refusals, repair the amem install and its host pin, then have a person run `amem migrate --sync-placement --dry-run`. A pending writer renewal is a separate diagnosis. Follow the [renewal steps](operations.md#memory-sync-diagnosis-1173) to preview it and decide whether to resume or abandon it. The package's message, paths and versions never enter status or logs. It logs once per episode like every other cause. Count projection does not delete or rewrite notes, change policy or promote a declined row; transport failures remain failures.

Periodic hub syncs can checkpoint an active placement when the journal object size bound is reached and the memory home has `syncPlacement.checkpointOnBound: true` in `amem.config.json`. The hub passes `placementCheckpoint: true` alongside the writer attestation. The setting defaults to off in agent-mem.

If a writer changes after a batch publishes, `ahub memory sync` exits nonzero and warns that earlier batches may have published data. The JSON receipt includes aggregate progress. Neither format prints writer paths, raw errors or note text for this refusal. Since agent-mem 0.61.0 (agent-mem#864) a declared writer root that is proven removed, meaning `lstat` returns ENOENT and the nearest existing ancestor is a readable canonical directory, no longer refuses: the sync exits 0. A changed root refuses with cause `changed`. Only an unproven absence, such as a dangling symlink, refuses with cause `unavailable`. Host syncs also write their own agent-mem status record since 0.61.0 (agent-mem#868), so `amem sync --status --json` lists the daemon's successes and failures next to busy skips. That listing is telemetry read from `sync-status/` under the memory home: one record per operation, each at most 4 KiB, and only the newest 8 operations are kept, so an older pass is not listed. The daemon's own latest outcome is in `ahub status`.

Legacy stores without active per-row placement still refuse a sync containing declined rows. The native amem CLI has person-only activation from 0.22.0 ([activation documentation](https://github.com/STAIxBWLB/agent-mem/blob/v0.24.0/README.md#initial-sync-placement-activation)). A person using a CLI upgraded with the hub's declared floor (0.67.0; a 0.22.1 install sharing the home drops Record entries, see [Agent-authored records](#agent-authored-records-1320)) can preview it with every local writer installation declared, including the CLI and hub library installs:

```sh
amem migrate --sync-placement --dry-run --writer-root '<cli-install-root>' --writer-root '<host-amem-install-root>' --json
```

Declare any other local writers too, and review the package's layout and version prerequisites before a separately authorized apply. The preview writes nothing; activation does not migrate layouts, change privacy policy or automatically raise a format floor. This hub neither invokes activation nor supplies a local fallback or fabricated attestation. Complete bounded diagnostics address #1173 AC4; AC5 has result projection and the host attestation. Whether an activated store syncs on a person's machine is not established by the isolated fixtures. Source adoption and isolated fixtures do not establish activation, deployed behavior or a successful sync of the person's memory home.
