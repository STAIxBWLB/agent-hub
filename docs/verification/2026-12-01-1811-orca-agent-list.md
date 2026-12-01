# #1811 T2: what does `orca agent list --json` carry?

Date: 2026-12-01. Refs #1811 (T2, AC3). Read-only: `orca agent list --json` and `orca agent list --help` on the installed Orca 1.4.283 in an Orca pane. Field names and counts only; no title, message or id value is recorded here.

## Observed

- The answer is `{ id, ok, result }` with `result` keys `agents`, `hostScope` and `truncated`.
- Every `agents` row has these keys: `agent`, `hostId`, `kind`, `lastAssistantMessage`, `orcaSessionId`, `paneKey`, `repo`, `state`, `title`, `updatedAt`, `workspace`, `worktreeId`.
- `state` took the values `done`, `working` and `waiting` in the live list. `--help` names a fourth, `blocked`, and says blocked and waiting both mean the agent needs a person, which one appears depending on the agent. `kind` took `terminal` and `chat`.
- `paneKey` is the pane's `tabId:leafId`, the same value `ORCA_PANE_KEY` holds (see the 2026-12-01 pane-key receipt). `worktreeId` is the id the launch record keeps.
- `--worktree <selector>` takes `id:<repo-id>::<path>`, so `id:<worktreeId>` filters to one worktree.

## Decision

- The hub reads `orca agent list --json --worktree id:<worktreeId>` (the record's worktree id, not the workspace id the spec text names, which the list does not carry) and takes the one row whose `paneKey` equals the record's. No row, several rows, an unreadable answer, a nonzero exit or a timeout raise nothing.
- `blocked` and `waiting` both raise the item. A pane in any other state does not.

## What this does not show

The `blocked` value itself, and a pane at a permission prompt, mid-turn and idle, were not captured: the live list held no `blocked` row, and the first step the spec names (recording those three states) needs a Claude pane at a prompt. The parse accepts `blocked` by the `--help` text, and the test fakes use the row shape above.
