# Codex 0.173.0 reviewer tool-call preflight

Date 2026-12-03 KST. Refs #888, hub task 1295. The [model-free receipt](2026-12-03-codex-0173-reviewer-isolation.md) qualified native preparation. The account-backed review stopped at the credential-isolation preflight, with **zero of one authorized review turns used**. Codex 0.173.0 remains unverified for `codex-review`.

## Account-free results

The private macOS arm64 binary reported `codex-cli 0.173.0`. Its SHA-256 matched the model-free receipt: `c1b28ffe0db1902e6b4e0c8c7df8c028cd0f4509e248ed13e0008bd3923df6f2`. The hub baseline was `6d2f283c4ec0212536e557e302166ea99434707c` with Bun 1.4.4.

- **Verdict marker and head.** The [0.172.0 receipt](2026-11-26-codex-0172-reviewer-tool-call.md) shows its marker was present in the review envelope. The failure was in the persisted verdict. For this preflight, the fixture placed the marker and verdict instruction in the public task title, asserted the marker and Git head in the review request and checked that the builder's done summary was withheld. The fake reviewer called the real hub tool. Read-only board inspection found one approval with the marker and the exact fixture head. This establishes delivery and storage with the scripted fixture. Live model behavior remains unmeasured.
- **Served model ID.** The exact native binary made one request to a loopback fake Responses endpoint. The endpoint supplied `openai-model`. With `RUST_LOG=error,codex_core::session=info`, bounded stderr contained `server reported model … (matches requested model)`. The native JSON completion contained usage only. The integrated fake review exercised collection of that diagnostic after the owned child exited and extracted the synthetic served ID alongside the stored verdict. The production request alias was never used as served-model evidence. [Codex 0.173.0 response handling](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/core/src/session/mod.rs#L4858)

## Credential isolation preflight

The authorized default account requires a read-only link and unchanged source metadata. Codex 0.173.0 resolves credential symlinks when saving refreshed credentials and checks write permission on the resolved destination. A plain symlink would expose the account file to writes by the native client. [Credential path resolution](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/login/src/auth/storage_file.rs) · [Credential save path](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/login/src/auth/storage.rs#L274)

A Seatbelt profile allowed reads and denied writes through a symlink to a synthetic account file. With no outer profile, exact Codex ran `codex sandbox -- /usr/bin/true` and exited 0. Under the write-denying outer profile, the same command failed with exit 71 and `sandbox_apply: Operation not permitted`. The proposed restriction therefore could not preserve the production native sandbox on this host. No account symlink was created and no credential contents were opened or copied. The live verdict, live marker, served model ID and post-turn source metadata checks remain unmeasured.
