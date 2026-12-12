# Pi with DGX and MLX

Issue: #25. Pi is a managed project peer for implementation, edits, tests, summaries and triage. Claude/Codex retain planning and final review. Existing local-worker PII ownership does not change.

## Runtime boundary

- One managed Pi session owns each project, in headless RPC or native TUI mode.
- Mode changes preserve the session ID/file and stop the previous owner before starting a replacement.
- Only `agent_settled` completes a turn. Important chat can steer; task/review and private envelopes queue.
- Native tools, extension discovery, skills and prompt templates are disabled. The explicit hub extension delegates file, shell and task tools back to the daemon.
- The daemon retains existing path guards, sandbox and terminal approvals. A session/tool-call ledger records pending effects before execution and cached results afterward. Uncertain effects are never automatically replayed.
- Native process identities and bridge credentials are separate from model credentials. Pi receives only the relay token, not gateway credentials.

## Inference

- `dgx/coding` and `dgx/fast` resolve through the project's existing OmniRoute configuration.
- `mlx/fast` resolves to the machine-shared loopback MLX server.
- Apple Silicon setup pins Python 3.12, `mlx-lm==0.31.3`, and `Qwen/Qwen3-8B-MLX-4bit` revision `383413e909f3bc5303ce195ebbdf0339c5a1a2a3`.
- The MLX input estimate is capped at 16,000 tokens; decode and prompt concurrency are one. DGX's default input estimate cap is 262,144 tokens.
- The relay authenticates every call, rejects browser origins and unknown model aliases, and preserves streamed bytes. It records the requested route and model reported by the backend. Per request it also journals sanitized identity and lifecycle evidence (#139): resolved alias, upstream-configured model, observed provider and served model with their source (gateway header, generation SSE event, or local MLX configuration), outcome (completed, cancelled, failed), duration, and a confirmed-mismatch flag. A request cancelled before any identification stays explicitly unidentified; a backend's mutable last-served label is never a request's own evidence, and a primary/auxiliary role stays unknown without native evidence. Records carry no prompts, tools, keys or Access headers.
- Pre-offer route check (Refs #1973, narrowed 2026-12-12; re-offer restored the same day). A Pi implementer offer uses the same class, launch backend and model override resolution as delivery (`resolvePiLaunchAlias`). At offer time a route needs a fresh success; a fixed alias checks its one concrete route and `hub/auto` checks every route the relay serves. With none yet, a failure or an expired success, Pi is not eligible for that offer, the check starts a probe, and assignment moves to the next eligible owner or reports the stall `route_unavailable` through the existing stall path. The release pass and `ahub route explain` run the same check; a status read never probes and shows the peers the stall recorded. Verdicts are keyed by route and kept in memory only: there is no stored hold, retry marker or queue hold. After a probe succeeds, the 60 s release pass offers a task whose current stall is `route_unavailable` again, without the idle sweep: to its reserved or named owner when it has one, otherwise to any eligible owner. The existing stall is the only record of the hold, so a task that a person unassigned is not offered again, and a task whose stall has meanwhile taken another cause follows that cause. A success counts for four minutes so that it outlives several passes and the routes of `hub/auto` can all be fresh at once; a route that fails within that time is noticed at delivery. A probe settlement writes nothing to the board, so a recovery hold is never written through. No configured gateway URL or key skips the probe; an outage of a configured gateway is a failure.
- Load and cooldowns (#199, amended 2026-10-09). A `hub/auto` request bound for MLX keeps exactly its two candidates, MLX then its DGX fallback; load and cooldowns only reorder them, and a fixed alias (`mlx/fast`, `pi_backend = "mlx"`) is never reordered. The fallback goes first when MLX is cooling down, unless the fallback is cooling down or its own last dispatch failed in any way (an error status or a failed stream included) within 30 s and it has not succeeded since. Load moves are opt-in: with `[pi] efficient_wait_ms` set (below the 120 s slot wait; read when the hub first starts Pi), a movable request whose MLX slot is still busy after it, and an enforced tool loop pinned to the fallback, put the fallback first under the same health rule, and only while the request runs under no execution budget, where a move could spend the model call or the time MLX needs (budget-aware moves from the admission's remaining units are the upgrade path). Under #197 `enforce` a load move happens only at a user turn. A moved attempt gets a 15 s deadline to its response headers, after the gateway lookup, and is then abandoned for MLX; a reorder for a cooling MLX keeps the full request deadline. The bound ends with the headers: a stream that stalls or fails after them cannot fall back to MLX, and a failed one marks the fallback failing so later requests do not move. Each relay alias cools down after three consecutive transport or startup failures outside a cooldown (a failure more than twice the cap after the last counted one starts the count over), for 30 s doubling up to 5 min; a busy MLX slot and timeouts cut short by the execution budget never count, and any HTTP answer, a success or an error status, proves the transport works and clears the streak and the cooldown. A cooling DGX alias with no alternative is still tried. An alias that fails before it has a status row (gateway or key unavailable) gets one, so its cooldown shows. Both reorders are invisible to PII, which never reaches the relay (Pi refuses PII work). A load move journals no MLX attempt unless MLX then serves as the fallback. Route events record `source: "load"` or `"cooldown"` and `stateless` for a request without a session key; `events.jsonl` records `cooldown` start and end, and `ahub status` shows the cooldown on the backend line. Before the relay first starts MLX, startup decides as before. The live wait-time measurement on a mixed workload (#199 AC5) is open.
- Decision, 2026-10-09: load moves are off unless `efficient_wait_ms` is set, a deviation from the issue's "default about 500 ms". Reason: the move is unmeasured (AC5 is open), its bound covers only the response headers, and each review round found another way an unmeasured move could make a request worse than main. Revisit with the AC5 measurement.
- MLX may fall back to DGX before response streaming begins. Failed non-PII tasks can escalate to configured cloud peers with an explicit warning to reconcile partial effects.
- Runtime ownership includes process start identity. Project shutdown releases its relay, while explicit `ahub models stop` controls the shared MLX process.

## Recovery and rollout

Protocol 9 carries Pi session/launch metadata. Supported controlled upgrades read protocol-8 source contracts and restore protocol-9 targets. Legacy protocols 5-7 still require a matching CLI and attended bootstrap. No active session is forcibly interrupted to satisfy a deployment deadline.

Public templates keep Pi disabled until the optional executable and model runtime are configured. Existing custom routing files remain authoritative and require explicit Pi class preferences when adopting this feature.

## Verification

The release gate is `scripts/check.sh`. Live acceptance additionally requires Pi tool roundtrips through DGX and MLX, native/RPC session handover, and canonical runtime status readback. Unit tests alone do not prove operational cutover.

## Empty session handover (#27)

Pi may report a session file before writing it. Before stopping an idle source,
the hub queries its live session state. Only a verified empty source with no
observed activity or persisted history may resume by exact session ID alone.
Persisted conversations retain their exact file; missing nonempty history blocks
handover. A failed target launch retains the verified resume identity for retry.
