# #1811 T6: is the hub plugin installed in each Orca Claude profile home?

Date: 2026-12-01. Refs #1811 (T6, AC8). Read-only: `orca account list --json` on the installed Orca, then a check of each listed Claude home for the plugin entry in `plugins/installed_plugins.json` and for the plugin name in `settings.json`. No Orca state, account or home was changed. The receipt names no email, account id or home path: accounts are counted in the order Orca lists them.

## Observed

- Orca lists 2 managed Claude accounts. Both carry a `home` field.
- Account 1: its home exists. `plugins/installed_plugins.json` and `settings.json` both name the agent-hub plugin. Verified installed.
- Account 2: its home does not exist on this machine, so nothing can be read there. Unverified.
- The base `~/.claude` home also names the plugin; it is not an Orca profile home and is not counted.

## Decision

- The matrix row `tui-open.orca.tui-only` answers the plugin-in-profile question as unverified instead of unknown: one of two profile homes is verified here, and the other cannot be read on this machine.
- The row stays unverified until a machine where every listed home exists is read the same way. `ahub accounts import --from orca` (T4) lists the homes Orca carries, so a person can repeat this check per label.

## What this does not show

One machine, one Orca version, two accounts. A profile home that Orca creates later is not covered.
