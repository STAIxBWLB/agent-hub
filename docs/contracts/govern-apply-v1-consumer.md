# Agent Hub consumer of govern apply v1

Agent Hub uses the apply output tagged in agent-suite v0.1.20. The schema, examples and SHA256SUMS in [govern-apply-v1](govern-apply-v1/) are copied from that tag.

The companion `ahub launch-line` stays process-free and retains its output contract. The governor applies when the returned `ahub <kind>` command runs. The native launch boundary requests `asuite govern plan <kind> --cwd <project> --apply --json -- <original arguments>`. It accepts contract 1 and validated overrides. The person's and the launcher's settings take precedence over the plan. A missing, failed or timed-out governor leaves launch settings unchanged and reports the fallback once. The deadline is 300 ms. An off governor returns no overrides.

A hub-managed Pi start passes its daemon-owned `PI_CODING_AGENT_DIR` to the governor as a preset. Pi continues to use that directory, and the hub records a suite account label only when it applies the corresponding suite account home. A managed Pi start has no suite account label.

A hub-managed Claude MCP binding takes precedence over a suite MCP profile. Agent Hub omits the strict profile arguments and keeps the remaining applicable settings. The actual launch reports the suppression on stderr or in the hub log. The suite's enforced MCP restrictions do not apply to that session. Without a hub-managed binding, the suite MCP profile arguments are retained unchanged.

Managed Kimi uses the same data home as the hub's Kimi usage reader. The governor sees that home as a preset. If a plan nevertheless names a Kimi home, the hub reports that it kept the reader's home. It records no suite account label for that start. Multiple managed Kimi homes require separate usage accounting.

Qwen's terminal start request carries only a boolean for the caller's QWEN_HOME preset. The suite home and account label apply only when the terminal explicitly reports that it has no preset. The daemon's own QWEN_HOME is excluded from TUI planning. A set or unreported preset leaves the terminal's account selection in place and reports the suppression at launch.

Managed Codex app-server and headless Qwen keep their launcher homes for resumable sessions. The governor returns no overrides on resume, so these starts suppress any suite home and account label from a fresh plan. They report the suppression and keep other supported settings. Codex uses the same launcher home for its process, activity sources and quota comparisons.

Headless Qwen requests one plan per native start and surfaces governor fallback notices.

Claude terminal launches record the suite account label with a hash of the selected home as typed and as resolved on disk. The authenticated channel hello must match that evidence before the hub can attribute quota to the suite account. The hub reads the attested launch's home-tagged statusline file, so simultaneous suite homes have independent quota readings. A standby hello stages its own account evidence and activates it only on takeover. A suite label of `default` uses the hub's default Claude budget key. A terminal Claude instance passes its declared account home as a preset before planning. The hub's account configuration takes precedence. A mismatched home or configuration conflict uses the existing account lookup and emits one notice per launch.

A headless Claude implementer keeps its launcher home for persistent task sessions from their first turn through resume. A fresh task can receive the suite's other defaults. A resumed task receives no suite overrides or suite account label, matching the tagged governor contract for an existing session. An unscoped ephemeral child can still apply a suite home and account label.
