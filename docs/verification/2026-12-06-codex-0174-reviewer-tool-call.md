# Codex 0.174.0 reviewer tool-call receipt

Date 2026-12-06 KST. Refs #888, hub task 1368. The [model-free receipt](2026-12-06-codex-0174-reviewer-isolation.md) qualified native preparation. **The model-backed hub tool-call leg was not run, so 0.174.0 remains unverified for `codex-review` and `verified` is unchanged.**

## Why it was not run

The 0.169.0 [tool-call receipt](2026-11-14-codex-0169-reviewer-tool-call.md) and the 0.172.0 and 0.173.0 receipts each spent one account-backed review turn that the person authorized for that run. The hub message for this task relays a request to file the receipt. It does not name an account turn, the default Codex home or its quota, and a hub message is not authorization to spend them. The scratch harness the earlier runs used (daemon, fresh reviewer, synthetic fixture, one-attempt fence) is also not committed, so the leg cannot be repeated from the repository alone. Nothing was run against an account.

## Do the 0.172.0 and 0.173.0 causes recur?

Not known, and this run cannot say. Both earlier versions passed every model-free leg, as 0.174.0 does, so the model-free result predicts nothing about them. Their failures sat in the model-backed leg only:

- **0.172.0** ([receipt](2026-11-26-codex-0172-reviewer-tool-call.md)): `hub_review` was called and an approval persisted at the exact head, but the stored verdict lacked the synthetic marker, and the served model ID was unavailable from the turn metadata.
- **0.173.0** ([receipt](2026-12-03-codex-0173-reviewer-tool-call.md)): the marker was stored and matched, resolving the first failure, but the served model ID was again missing from the complete native diagnostic stream. The same receipt notes the scoped diagnostic worked against an account-free response carrying the model header, so the cause may be the live account route and not the client.

For 0.174.0 the changed `core/src/session/mod.rs` is the file that carries the server-model diagnostic, so a repeat of the served-model check is the leg most likely to decide this. Only a model turn can show it.

## What the person must authorize to finish this

One review turn on the default Codex home with the scratch-HOME harness, as for 0.173.0 (hub task 1299). Pass needs a successful `hub_review`, a persisted approval at the fixture head with the marker, and the served model ID observed. If either the marker or the served ID is missing, 0.174.0 stays unverified, as 0.172.0 and 0.173.0 did.
